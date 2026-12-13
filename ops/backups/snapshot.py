"""Single-file online SQLite snapshots and isolated restore, with no deployment or network code."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import closing

MAX_DATABASE = 256 * 1024 ** 2
MAX_ARCHIVE = MAX_DATABASE + 2 * 1024 ** 2
CORE = {
    "sessions": ("token_hash", "address", "expires_at"),
    "siws_nonces": ("address", "nonce", "expires_at"),
    "rate_limits": ("key", "count", "expires_at"),
}


class Stop(Exception):
    """Only constant, non-sensitive reason codes reach the caller."""


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o700 and path.resolve() == path.absolute(), "private-directory")


def regular(path, limit, public=False):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and path.absolute() == path.resolve()
            and st.st_nlink == 1 and 0 < st.st_size <= limit, "file-type-or-size")
    if public:
        require(not st.st_mode & 0o022, "certificate-permissions")
    else:
        require(st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) in (0o600, 0o400), "private-file")
    return st.st_size


def openssl(args, reason, *, output=subprocess.PIPE, password=False):
    # All cryptographic operations use the OpenSSL CMS implementation. Never log its diagnostics.
    # OpenSSL requires a line even for an unencrypted key when -passin stdin is explicit.
    result = subprocess.run(["openssl", *args], input=None if password else b"\n",
                            stdout=output, stderr=subprocess.DEVNULL, timeout=120, check=False)
    require(result.returncode == 0, reason)
    return result.stdout


def recipient(path, expected, for_backup):
    regular(path, 128 * 1024, public=True)
    data = openssl(["x509", "-in", path, "-outform", "DER"], "certificate")
    actual = hashlib.sha256(data).hexdigest()
    require(actual == expected, "recipient-mismatch")
    if for_backup:
        # An expired recipient must remain usable to recover older archives.
        details = openssl(["x509", "-in", path, "-noout", "-text", "-checkend", "0"], "certificate-expired")
        bits = re.search(rb"Public-Key:\s*\((\d+) bit\)", details)
        require(bits and int(bits[1]) >= 3072 and b"Public Key Algorithm: rsaEncryption" in details, "recipient-key")
    return actual


def inspect(path):
    size = regular(path, MAX_DATABASE)
    # The snapshot is closed and standalone. Never use immutable mode to read the active database.
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        deadline = time.monotonic() + 120
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
        require(db.execute("PRAGMA integrity_check").fetchmany(2) == [("ok",)], "integrity-check")
        require(db.execute("PRAGMA foreign_key_check").fetchone() is None, "foreign-key-check")
        require(db.execute("PRAGMA user_version").fetchone() == (1,), "unsupported-schema")
        tables = {row[1] for row in db.execute("PRAGMA table_list")
                  if row[0] == "main" and row[2] == "table" and row[5] == 1}
        for table, columns in CORE.items():
            require(table in tables, "core-schema")
            names = tuple(row[1] for row in db.execute(f"PRAGMA table_info({table})"))
            require(names == columns, "core-schema")
    return {"databaseSha256": digest(path), "databaseBytes": size, "sqliteSchema": 1}


def snapshot(src, dest):
    directory(src.parent)
    regular(src, MAX_DATABASE)
    for suffix in ("-wal", "-shm", "-journal"):
        side = src.with_name(src.name + suffix)
        if os.path.lexists(side):
            info = side.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                    and not info.st_mode & 0o077, "unsafe-sidecar")
    deadline = time.monotonic() + 90

    def progress(_status, _remaining, pages):
        require(time.monotonic() <= deadline, "snapshot-timeout")
        require(pages * page_size <= MAX_DATABASE, "database-too-large")

    # SQLite's backup API includes committed WAL frames in one pinned read transaction.
    with closing(sqlite3.connect(src.as_uri() + "?mode=ro", uri=True, timeout=5)) as source:
        source.execute("PRAGMA trusted_schema=OFF")
        source.execute("PRAGMA query_only=ON")
        source.execute("BEGIN")
        page_size = source.execute("PRAGMA page_size").fetchone()[0]
        pages = source.execute("PRAGMA page_count").fetchone()[0]
        require(0 < pages * page_size <= MAX_DATABASE, "database-too-large")
        with closing(sqlite3.connect(dest)) as target:
            source.backup(target, pages=128, progress=progress, sleep=0.05)
            source.rollback()
            require(target.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",), "incomplete-snapshot")
    require(not any(os.path.lexists(str(dest) + suffix) for suffix in ("-wal", "-shm", "-journal")),
            "incomplete-snapshot")
    return inspect(dest)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(temp, destination):
    # Link within the same private filesystem. Existing names, including dangling symlinks, always win.
    with temp.open("rb") as file:
        os.fsync(file.fileno())
    os.link(temp, destination)
    temp.unlink()
    sync_dir(destination.parent)


def backup(args, tmp):
    database = tmp / "snapshot.sqlite"
    details = snapshot(args.database, database)
    with tempfile.TemporaryDirectory(prefix=".encrypted-", dir=args.archive.parent) as stage:
        archive = Path(stage) / "backup.cms"
        with archive.open("xb") as output:
            openssl(["cms", "-encrypt", "-binary", "-stream", "-outform", "DER", "-aes-256-gcm",
                     "-recip", args.recipient, "-keyopt", "rsa_padding_mode:oaep", "-keyopt",
                     "rsa_oaep_md:sha256", "-keyopt", "rsa_mgf1_md:sha256", "-in", database],
                    "encryption", output=output)
        details.update(archiveBytes=regular(archive, MAX_ARCHIVE), archiveSha256=digest(archive))
        publish(archive, args.archive)
    return details


def recover(args, tmp):
    regular(args.key, 256 * 1024)
    size = regular(args.archive, MAX_ARCHIVE)
    # Verify an independently retained receipt before passing a single byte to the decryption tool.
    require(digest(args.archive) == args.archive_sha256, "archive-mismatch")
    database = tmp / "restored.sqlite"
    with database.open("xb") as output:
        openssl(["cms", "-decrypt", "-binary", "-inform", "DER", "-recip", args.recipient, "-inkey",
                 args.key, "-passin", "stdin", "-in", args.archive], "decryption", output=output,
                password=args.key_password_stdin)
    details = inspect(database)
    require(details["databaseSha256"] == args.database_sha256, "database-mismatch")
    if args.action == "restore":
        args.into.mkdir(mode=0o700)
        publish(database, args.into / "opensquadron.sqlite")
        sync_dir(args.into.parent)
    return {**details, "archiveBytes": size, "archiveSha256": args.archive_sha256}


class Parser(argparse.ArgumentParser):
    def error(self, _message):
        raise Stop("arguments")


def parse(argv):
    parser = Parser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    for name in ("backup", "verify", "restore"):
        action = actions.add_parser(name, allow_abbrev=False)
        action.add_argument("--archive", type=Path, required=True)
        action.add_argument("--recipient", type=Path, required=True)
        action.add_argument("--recipient-sha256", required=True, help="SHA-256 of the DER certificate")
        if name == "backup":
            action.add_argument("--database", type=Path, required=True)
            action.add_argument("--scratch", type=Path, required=True)
        else:
            action.add_argument("--key", type=Path, required=True)
            action.add_argument("--key-password-stdin", action="store_true")
            action.add_argument("--archive-sha256", required=True)
            action.add_argument("--database-sha256", required=True)
            action.add_argument("--into" if name == "restore" else "--scratch", required=True, type=Path)
    args = parser.parse_args(argv)
    for name, item in vars(args).items():
        if isinstance(item, Path):
            setattr(args, name, item.absolute())
        if name.endswith("_sha256"):
            require(re.fullmatch("[0-9a-f]{64}", item), "digest-format")
    return args


def run(args):
    backup_mode = args.action == "backup"
    parent = args.into.parent if args.action == "restore" else args.scratch
    directory(parent)
    directory(args.archive.parent)
    if args.action == "restore":
        require(not os.path.lexists(args.into), "output-exists")

    def separate(a, b):
        return not a.is_relative_to(b) and not b.is_relative_to(a)
    require(separate(parent, args.archive.parent), "separate-scratch")
    if backup_mode:
        require(not os.path.lexists(args.archive), "output-exists")
        require(separate(args.database.parent, parent) and separate(args.database.parent, args.archive.parent),
                "separate-backup-directory")
    fingerprint = recipient(args.recipient, args.recipient_sha256, backup_mode)
    with tempfile.TemporaryDirectory(prefix=".snapshot-", dir=parent) as temp:
        details = (backup if backup_mode else recover)(args, Path(temp))
    return {"schema": "sqlite/1", "action": args.action, "ok": True, "completedAt": time.time_ns() // 1_000_000,
            "recipientSha256": fingerprint, **details}


def main():
    os.umask(0o077)
    try:
        report = run(parse(sys.argv[1:]))
    except Stop as exc:
        report = {"ok": False, "error": str(exc)}
    except (OSError, sqlite3.Error, subprocess.SubprocessError, ValueError, OverflowError):
        report = {"ok": False, "error": "storage-sqlite-or-tool"}
    print(json.dumps(report, separators=(",", ":")))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
