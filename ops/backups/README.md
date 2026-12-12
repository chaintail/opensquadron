# Back up and restore the server database

Run `node --test ops/backups/*.test.ts` from the repository root. The offline tests use the real server Store with a temporary SQLite database, an open WAL writer and throwaway certificates. Requirements are Node 24 for tests, Python 3.11+ with SQLite 3.37+, OpenSSL 3.5 with authenticated CMS support, and a local Unix filesystem with hard links. No scheduler, upload or deletion is performed.

## Prepare once

- Pin the SHA-256 of a dedicated RSA recipient certificate in DER format through an independent channel. Use a current certificate with a 3072-bit or stronger key. Only the public PEM certificate belongs on the backup host. Keep the matching private key offline and preserve older keys through their last retention date.
- Use the database owner's account and a private source directory. Choose two **separate** local 0700 directories for plaintext scratch and encrypted output. Prefer an encrypted scratch filesystem or dedicated private tmpfs. Disable core dumps. Use `umask 077`. The tool rejects symlinks, existing output names, shared paths and group-readable databases.
- Leave space for a full plaintext snapshot and an encrypted copy. This tool deliberately caps a database at 256 MiB and limits snapshot work to 90 seconds. Plan a larger audited recovery path before hitting that size.

## Take an authorized snapshot

```sh
python3 ops/backups/snapshot.py backup \
  --database "$DB" --scratch "$PRIVATE_SCRATCH" --archive "$NEW_ARCHIVE" \
  --recipient "$PUBLIC_CERT" --recipient-sha256 "$CERT_SHA256"
```

`DB` is the mounted `opensquadron.sqlite`. The online backup API reads a pinned SQLite transaction including committed WAL data. Never copy a running database file alone. SQLite may need access to the adjacent WAL and shared-memory files. The temporary copy is closed without sidecars and checked for consistency, foreign keys, schema version 1 and required core columns. CMS encrypts it with AES-256-GCM and RSA-OAEP with SHA-256. A complete archive is published as a new 0600 file.

Save the one-line successful JSON receipt independently. It pins the archive, plaintext and certificate hashes. Store it with authenticated, access-controlled retention. Anyone with the public certificate can encrypt data, so an untrusted matching receipt cannot establish provenance. A failed or interrupted run is unverified even if a file exists. Inspect abandoned private scratch after a crash before reusing it.

## Verify and rehearse restoration

On an isolated recovery host, stage the archive in its own private directory and provide the matching 0600 private key. Use `--key-password-stdin` when the encrypted key's passphrase is supplied on a protected input stream. Never put that passphrase in an argument. Read the three hashes from the independently retained receipt.

```sh
python3 ops/backups/snapshot.py verify \
  --archive "$ARCHIVE" --archive-sha256 "$ARCHIVE_SHA256" \
  --database-sha256 "$DATABASE_SHA256" --scratch "$PRIVATE_SCRATCH" \
  --recipient "$PUBLIC_CERT" --recipient-sha256 "$CERT_SHA256" --key "$OFFLINE_KEY"
```

For a restore drill change `verify` to `restore` and replace `--scratch "$PRIVATE_SCRATCH"` with `--into "$NEW_DIRECTORY"`. Use an absent child of a private local directory separate from archive storage. Only verified data can become `NEW_DIRECTORY/opensquadron.sqlite`. Confirm the receipt hashes, reopen under the intended server version in isolation, and record elapsed time. Never pair it with old `-wal` or `-shm` files. A failed drill blocks reliance on that copy.

A successful database drill covers SQLite only. It excludes server configuration, agent key material and briefing files. Restore those separately under owner control if required. Before any authorized cutover, quarantine old state, review session invalidation, replay-sensitive grants, pending deliveries and agent actions against current state. Keep outbound workers disabled during validation. A database rollback cannot reverse on-chain activity.

For nightly protection, retain at least one independently verified off-host copy and its matching key. An example policy keeps seven daily and four weekly versions, and performs a monthly isolated restore. Choose retention with the owner before enabling any pruning. Verify the off-host digest after transfer. A local archive alone gives no host-loss protection.
