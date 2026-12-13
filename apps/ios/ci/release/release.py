#!/usr/bin/env python3
"""One explicit step of the iPhone internal TestFlight workflow."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import subprocess
import sys
import tarfile
import tempfile
import uuid

import yaml

sys.dont_write_bytecode = True
from bundle import APP, BUNDLE, PUSH, Stop, check_properties, require, unpack, verify_app

ROOT = Path(__file__).resolve().parents[4]
IOS = Path("apps/ios")
ENTITLEMENTS = "ci/release/APNs.entitlements"
INPUTS = [
    IOS / "App", IOS / "ChainCore", IOS / "project.yml", IOS / ENTITLEMENTS,
    "docs/decisions/owner.json", "packages/contracts/schema/core/DetailPanelId.json",
    "packages/ui-tokens/brand",
]
SODIUM = "https://github.com/jedisct1/swift-sodium.git"
VERSION = "0.9.1"
REVISION = "4f9164a0a2c9a6a7ff53a2833d54a5c79c957342"


def sha(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def tree_hash(folder):
    digest = hashlib.sha256()
    require(folder.is_dir() and not folder.is_symlink(), "Missing archive directory")
    for path in sorted(folder.rglob("*")):
        require(not path.is_symlink(), "Unexpected archive symlink")
        if path.is_file():
            digest.update(f"{sha(path)} {path.relative_to(folder)}\n".encode())
    return digest.hexdigest()


def run(cmd, cwd=ROOT, *, combined=False):
    # Pass no private key contents, passphrases, provisioning update options or
    # raw tool output through this process's command line or receipts.
    result = subprocess.run(cmd, cwd=cwd, check=False, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT if combined else subprocess.DEVNULL)
    require(result.returncode == 0, f"{cmd[0]} failed during {cmd[1]} (exit {result.returncode})")
    return result.stdout


def check_repo(source):
    require(re.fullmatch(r"[a-f0-9]{40}", source), "Use the full approved commit SHA")
    require(run(["git", "rev-parse", "HEAD"]).decode().strip() == source,
            "Wrong source revision")
    require(not run(["git", "status", "--porcelain", "--untracked-files=all"]),
            "Release requires a clean checkout")
    require(not any(k in os.environ for k in ("XCODE_XCCONFIG_FILE", "SDKROOT", "TOOLCHAINS")),
            "Remove local build overrides")


def stage_source(source, out):
    with tempfile.TemporaryFile() as archive:
        status = subprocess.run(["git", "archive", source, "--", *INPUTS], cwd=ROOT,
                                stdout=archive, stderr=subprocess.DEVNULL)
        require(status.returncode == 0, "Could not stage release inputs")
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            for member in tar:
                require(member.isdir() or member.isfile(), "Unexpected source symlink")
                tar.extract(member, out, filter="data")


def check_spec(spec, owner, plan):
    decisions = [i for i in owner["decisions"] if i["key"] == "appId"]
    require(len(decisions) == 1 and decisions[0]["answered"] is True
            and decisions[0]["answer"]["iosBundleId"] == BUNDLE, "Unconfirmed owner bundle ID")
    require(spec["name"] == APP and set(spec["targets"]) == {APP, APP + "Tests"}
            and spec["schemes"][APP]["archive"]["config"] == "Release",
            "Expected a Release archive of the single iPhone app")
    require(spec["packages"] == {
        "ChainCore": {"path": "ChainCore"},
        "swift-sodium": {"url": SODIUM, "exactVersion": VERSION},
    }, "Review changed package dependencies")
    target = spec["targets"][APP]
    base = target["settings"]["base"]
    require(target["type"] == "application" and target["platform"] == "iOS"
            and target["deploymentTarget"] == "16.0" and base["TARGETED_DEVICE_FAMILY"] == "1"
            and base["CODE_SIGN_STYLE"] == "Automatic" and base["PRODUCT_NAME"] == APP
            and base["PRODUCT_BUNDLE_IDENTIFIER"] == BUNDLE, "Unexpected iPhone target")
    require(target["dependencies"] == [{"package": "ChainCore"},
            {"package": "swift-sodium", "product": "Sodium"}], "Unexpected app dependency")
    require(target["sources"][0]["path"] == "App"
            and "**/Tests/**" in target["sources"][0]["excludes"],
            "Review app source membership")
    require("entitlements" not in target and all(
        name not in str(spec) for name in
        ("CODE_SIGN_ENTITLEMENTS", "DEVELOPMENT_TEAM", "PROVISIONING_PROFILE",
         "CODE_SIGN_IDENTITY", "SWIFT_ACTIVE_COMPILATION_CONDITIONS")
    ), "Existing signing or compilation settings need explicit reconciliation")
    version = spec["settings"]["base"]["MARKETING_VERSION"]
    require(re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", version),
            "Expected a three-part marketing version")
    props = target["info"]["properties"]
    require(props["CFBundleVersion"] == "$(CURRENT_PROJECT_VERSION)" and
            props["CFBundleShortVersionString"] == "$(MARKETING_VERSION)", "Version override in plist")
    check_properties(props, BUNDLE)
    plan["version"] = version


def prepare(out, plan, runner=run):
    ios = out / IOS
    spec_file = ios / "project.yml"
    original = spec_file.read_text()
    spec = yaml.safe_load(original)
    check_spec(spec, json.loads((out / "docs/decisions/owner.json").read_text()), plan)
    require("dependencies: []" in (ios / "ChainCore/Package.swift").read_text(),
            "Review new ChainCore dependencies")
    require(plistlib.loads((ios / ENTITLEMENTS).read_bytes()) == {PUSH: "development"},
            "Review the APNs capability template")
    # The temporary project is the only place that receives team or entitlements.
    # Leave Debug, tests and the committed app specification unchanged.
    release = {"DEVELOPMENT_TEAM": plan["team"], "CURRENT_PROJECT_VERSION": plan["build"]}
    if plan["notifications"] == "production":
        release["CODE_SIGN_ENTITLEMENTS"] = ENTITLEMENTS
    target = spec["targets"][APP]
    require("configs" not in target["settings"], "Review existing per-configuration settings")
    target["settings"]["configs"] = {"Release": release}
    anchor = "      base:\n        PRODUCT_NAME: OpenSquadron\n"
    require(original.count(anchor) == 1, "Unexpected project layout")
    extra = "      configs:\n        Release:\n" + "".join(
        f"          {name}: {json.dumps(value)}\n" for name, value in release.items())
    modified = original.replace(anchor, extra + anchor)
    require(yaml.safe_load(modified) == spec, "The release override changed another target")
    spec_file.write_text(modified)
    for action in ("generate", "check"):
        runner([sys.executable, "App/Shell/Scripts/registry.py", action], cwd=ios)
    return ios


def toolchain(runner=run):
    require(platform.system() == "Darwin", "This stage requires the authorized macOS build VM")
    xcode = runner(["xcodebuild", "-version"]).decode().strip()
    sdk = runner(["xcrun", "--sdk", "iphoneos", "--show-sdk-version"]).decode().strip()
    gen = runner(["xcodegen", "--version"]).decode().strip()
    major = re.match(r"Xcode (\d+)", xcode)
    require(major and int(major[1]) >= 26 and re.fullmatch(r"\d+(?:\.\d+){0,2}", sdk)
            and int(sdk.split(".")[0]) >= 26, "Use Xcode 26 and iOS SDK 26 or later")
    require(gen and runner(["node", "--version"]).startswith(b"v24."), "Need XcodeGen and Node 24")
    help_text = runner(["xcodebuild", "-help"], combined=True)
    for option in (b"app-store-connect", b"testFlightInternalTestingOnly",
                   b"manageAppVersionAndBuildNumber", b"-onlyUsePackageVersionsFromResolvedFile"):
        require(option in help_text, "Check this Xcode version's distribution and resolution options")
    return {"sdk": sdk, "xcode": xcode, "xcodegen": gen}


def pin():
    return {
        "identity": "swift-sodium", "kind": "remoteSourceControl", "location": SODIUM,
        "state": {"revision": REVISION, "version": VERSION},
    }


def generate(ios, runner):
    runner(["xcodegen", "generate", "--spec", "project.yml"], cwd=ios)
    project = ios / (APP + ".xcodeproj")
    require((project / "project.pbxproj").is_file(), "XcodeGen produced no project")
    lock = project / "project.xcworkspace/xcshareddata/swiftpm/Package.resolved"
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open("x") as file:
        json.dump({"version": 2, "pins": [pin()]}, file)
    return lock


def options(plan):
    return {
        "method": "app-store-connect", "destination": "export", "teamID": plan["team"],
        "signingStyle": "automatic", "testFlightInternalTestingOnly": True,
        "manageAppVersionAndBuildNumber": False,
    }


def write_json(path, value):
    with path.open("x") as file:
        json.dump(value, file, sort_keys=True, indent=2)
        file.write("\n")


def archive(out, ios, plan, runner=run):
    lock = generate(ios, runner)
    path = out / (APP + ".xcarchive")
    command = ["xcodebuild", "-project", APP + ".xcodeproj", "-scheme", APP,
               "-configuration", "Release", "-destination", "generic/platform=iOS",
               "-clonedSourcePackagesDirPath", str(out / "packages"),
               "-derivedDataPath", str(out / "derived"),
               "-disableAutomaticPackageResolution", "-onlyUsePackageVersionsFromResolvedFile"]
    runner([*command, "-resolvePackageDependencies"], cwd=ios)
    require(json.loads(lock.read_bytes())["pins"] == [pin()], "Unexpected package resolution")
    runner([*command, "-archivePath", str(path), "clean", "archive"], cwd=ios)
    require(json.loads(lock.read_bytes())["pins"] == [pin()], "Package lock drifted during archive")
    app = path / "Products/Applications" / (APP + ".app")
    props = plistlib.loads((path / "Info.plist").read_bytes())["ApplicationProperties"]
    require(props["ApplicationPath"] == "Applications/" + app.name
            and props["CFBundleIdentifier"] == BUNDLE and props["Team"] == plan["team"]
            and props["CFBundleVersion"] == plan["build"]
            and props["CFBundleShortVersionString"] == plan["version"], "Wrong archive identity")
    stable = verify_app(app, plan, runner, exported=False)
    manifest = {"plan": plan, "archiveSha256": tree_hash(path), "requiredEntitlements": stable}
    write_json(out / "archive.json", manifest)
    return manifest


def verify_export(out, manifest, runner=run):
    plan = manifest["plan"]
    output = out / "export"
    ipa = output / (APP + ".ipa")
    require(list(output.glob("*.ipa")) == [ipa] and ipa.is_file() and not ipa.is_symlink(),
            "Expected one exported iPhone package")
    intended = options(plan)
    require(plistlib.loads((out / "ExportOptions.plist").read_bytes()) == intended,
            "Export options changed")
    actual = plistlib.loads((output / "ExportOptions.plist").read_bytes())
    for key in ("method", "teamID", "testFlightInternalTestingOnly", "manageAppVersionAndBuildNumber"):
        require(actual.get(key) == intended[key], "Xcode did not confirm internal-only export settings")
    before = sha(ipa)
    with tempfile.TemporaryDirectory() as folder:
        app = unpack(ipa, Path(folder))
        stable = verify_app(app, plan, runner, exported=True)
        require(stable == manifest["requiredEntitlements"], "Signed app capabilities changed")
    require(sha(ipa) == before, "Export changed during inspection")
    return {**manifest, "ipaSha256": before, "exportOptionsSha256": sha(output / "ExportOptions.plist")}


def export(out, manifest, runner=run):
    path = out / (APP + ".xcarchive")
    require(tree_hash(path) == manifest["archiveSha256"], "Archive changed after verification")
    output = out / "export"
    require(not output.exists(), "Use a fresh export path")
    plist = out / "ExportOptions.plist"
    with plist.open("xb") as file:
        plistlib.dump(options(manifest["plan"]), file)
    runner(["xcodebuild", "-exportArchive", "-archivePath", str(path),
            "-exportPath", str(output), "-exportOptionsPlist", str(plist)], cwd=out)
    verified = verify_export(out, manifest, runner)
    write_json(out / "export.json", verified)
    return verified


def submit(command, out, verified, key, issuer, confirmation, runner=run):
    require(command in ("validate", "upload"), "Unknown remote stage")
    require(re.fullmatch("[A-Z0-9]{10}", key) and str(uuid.UUID(issuer)) == issuer.lower(),
            "Supply the public team key ID and issuer UUID only")
    require(re.fullmatch("[a-f0-9]{64}", confirmation) and confirmation == verified["ipaSha256"],
            "Confirm the exact IPA SHA-256 for this stage")
    ipa = out / "export" / (APP + ".ipa")
    require(sha(ipa) == confirmation, "The package changed")
    approval = {**verified, "account": hashlib.sha256((key + issuer.lower()).encode()).hexdigest()}
    require(not (out / "upload-attempt.json").exists(), "Prior upload attempt, reconcile with Apple")
    if command == "upload":
        require(json.loads((out / "validated.json").read_bytes()) == approval,
                "Validate this exact package and account before upload")
    else:
        require(not (out / "validated.json").exists(), "Validation already recorded")
    operation = "--" + command + "-app"
    help_text = runner(["xcrun", "altool", "--help"], combined=True)
    for flag in (operation, "--apiKey", "--apiIssuer", "--output-format"):
        require(flag.encode() in help_text, "Review local altool support before using Apple services")
    if command == "upload":
        # Exclusive creation prevents duplicate attempts even on concurrent invocations.
        write_json(out / "upload-attempt.json", {"ipaSha256": confirmation})
    response = runner(["xcrun", "altool", operation, "-f", str(ipa), "-t", "ios",
                       "--apiKey", key, "--apiIssuer", issuer, "--output-format", "xml"], cwd=out)
    result = plistlib.loads(response)
    require(result.get("success-message") and not any(
        result.get(field) for field in ("product-errors", "product-warnings", "errors", "warnings")
    ), "Apple response needs review, do not retry an uncertain delivery")
    require(sha(ipa) == confirmation, "The package changed during the remote stage")
    name = "validated.json" if command == "validate" else "upload-returned.json"
    write_json(out / name, approval)


def parse(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    sub = parser.add_subparsers(required=True, dest="command")
    for command in ("dry-run", "preflight", "archive", "export", "verify", "validate", "upload"):
        p = sub.add_parser(command, allow_abbrev=False)
        p.add_argument("--source", required=True, help="Full approved Git commit")
        p.add_argument("--team", required=True, help="Apple developer team ID")
        p.add_argument("--build", required=True, help="Unused positive integer build number")
        p.add_argument("--notifications", required=True, choices=("absent", "production"))
        if command not in ("dry-run", "preflight"):
            p.add_argument("--out", type=Path, required=True, help="Private directory outside the checkout")
        if command in ("validate", "upload"):
            p.add_argument("--key-id", required=True, help="Public identifier of the authorized team key")
            p.add_argument("--issuer", required=True, help="App Store Connect team issuer UUID")
            p.add_argument("--confirm-" + command, required=True, dest="confirmation",
                           help="SHA-256 of the locally verified IPA")
    return parser.parse_args(argv)


def execute(args, runner=run, stage=stage_source):
    require(re.fullmatch(r"[A-Z0-9]{10}", args.team), "Invalid team ID")
    require(re.fullmatch(r"[1-9][0-9]{0,3}", args.build), "Use an unpadded build between 1 and 9999")
    check_repo(args.source)
    command = args.command
    plan = {"source": args.source, "team": args.team, "build": args.build,
            "notifications": args.notifications, "bundle": BUNDLE, "sodium": pin()}
    if command != "dry-run":
        plan.update(toolchain(runner))
    if command not in ("dry-run", "preflight"):
        require(args.out.is_absolute() and not args.out.is_symlink()
                and not args.out.resolve().is_relative_to(ROOT), "Use a private external output directory")
        out = args.out.resolve()
        if command == "archive":
            out.mkdir(mode=0o700)
        require(out.is_dir() and out.stat().st_uid == os.getuid() and out.stat().st_mode & 0o077 == 0,
                "The output directory must be owned by this user and private")
    with tempfile.TemporaryDirectory() as folder:
        tree = Path(folder)
        stage(args.source, tree)
        ios = prepare(tree, plan, runner)
        if command == "preflight":
            generate(ios, runner)
        if command in ("dry-run", "preflight"):
            print(json.dumps({"stage": command, **plan, "options": options(plan),
                              "signing": "unchecked", "distribution": "unchecked"}, sort_keys=True))
            return
        if command == "archive":
            result = archive(out, ios, plan, runner)
            print(f"Local archive SHA-256 {result['archiveSha256']}")
            return
    manifest = json.loads((out / "archive.json").read_bytes())
    require(manifest["plan"] == plan, "Source, build, team, toolchain or capabilities changed")
    if command == "export":
        result = export(out, manifest, runner)
        print(f"Local internal export SHA-256 {result['ipaSha256']}")
        return
    verified = verify_export(out, manifest, runner)
    require(verified == json.loads((out / "export.json").read_bytes()), "Export verification drift")
    if command == "verify":
        print(f"Local checks passed for IPA SHA-256 {verified['ipaSha256']}")
        return
    submit(command, out, verified, args.key_id, args.issuer, args.confirmation, runner)
    if command == "validate":
        print("Apple validation returned success. Upload requires a separate invocation.")
    else:
        print("Upload returned success. Confirm processing, internal-only scope and tester access in Apple.")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        execute(parse(sys.argv[1:]))
    except Stop as error:
        sys.exit(f"STOP {error}")
    except Exception as error:
        sys.exit(f"STOP {type(error).__name__}. Inspect local prerequisites and stage records privately.")
