"""Local checks for one iPhone archive or internal-only exported app."""

from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
import plistlib
import re
import stat
import tempfile
import zipfile

APP = "OpenSquadron"
BUNDLE = "com.opensquadron.app"
IDENTITY = "application-identifier"
TEAM = "com.apple.developer.team-identifier"
PUSH = "aps-environment"
BETA = "beta-reports-active"
DEBUG = "get-task-allow"
GROUPS = "keychain-access-groups"


class Stop(Exception):
    """An operator-facing error with no raw tool output."""


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def check_properties(info, bundle):
    require(info.get("ITSAppUsesNonExemptEncryption") is False,
            "Review the encryption declaration with the owner")
    require(info.get("CFBundleURLTypes") == [
        {"CFBundleURLName": bundle, "CFBundleURLSchemes": ["opensquadron"]}
    ], "Unexpected callback scheme")
    require(sorted(info.get("LSApplicationQueriesSchemes", [])) == ["phantom", "solflare"],
            "Unexpected wallet schemes")
    require(info.get("NSAppTransportSecurity") == {"NSAllowsLocalNetworking": True},
            "Review transport exceptions")
    for key in ("NSCameraUsageDescription", "NSFaceIDUsageDescription"):
        require(bool(info.get(key, "").strip()), "Missing privacy usage description")


def check_info(info, plan):
    expected = {
        "CFBundleIdentifier": BUNDLE, "CFBundleExecutable": APP, "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": plan["version"], "CFBundleVersion": plan["build"],
        "CFBundleSupportedPlatforms": ["iPhoneOS"], "UIDeviceFamily": [1], "MinimumOSVersion": "16.0",
        "DTPlatformName": "iphoneos",
    }
    for key, value in expected.items():
        require(info.get(key) == value, f"Artifact disagrees with release plan for {key}")
    require(info.get("DTSDKName") == "iphoneos" + plan["sdk"], "Unexpected SDK")
    check_properties(info, BUNDLE)


def check_signing(signed, profile, leaf, plan, *, exported):
    allowed = profile["Entitlements"]
    team = plan["team"]
    require(profile["TeamIdentifier"] == [team] and "iOS" in profile["Platform"],
            "Wrong profile team or platform")
    require(len(profile["ApplicationIdentifierPrefix"]) == 1, "Ambiguous application prefix")
    prefix, = profile["ApplicationIdentifierPrefix"]
    require(re.fullmatch("[A-Z0-9]{10}", prefix), "Invalid application prefix")
    app_id = prefix + "." + BUNDLE
    expiry = profile["ExpirationDate"].replace(tzinfo=timezone.utc)
    require(expiry > datetime.now(timezone.utc), "Provisioning profile expired")
    require(leaf and leaf in profile["DeveloperCertificates"], "Signer missing from profile")
    require(not profile.get("ProvisionsAllDevices"), "Enterprise profile is unsuitable")
    require(set(signed) <= {IDENTITY, TEAM, GROUPS, DEBUG, BETA, PUSH},
            "Unexpected signed capability, review before release")
    for entitlements in (signed, allowed):
        require(entitlements.get(TEAM) == team and entitlements.get(IDENTITY) == app_id,
                "Expected exact team and explicit app identifier")
        if exported:
            require(entitlements.get(DEBUG, False) is False and entitlements.get(BETA) is True,
                    "Expected App Store distribution entitlements")
        if plan["notifications"] == "absent":
            require(PUSH not in entitlements, "Unexpected push capability")
        else:
            require(entitlements.get(PUSH) in ({"production"} if exported else {"development", "production"}),
                    "Missing or incorrect APNs entitlement")
    require(signed.get(PUSH) == allowed.get(PUSH), "Push environment differs from profile")
    for key in (DEBUG, BETA):
        require(signed.get(key, False) is False or
                (signed[key] is True and allowed.get(key) is True), "Unauthorized signing entitlement")
    groups = signed.get(GROUPS, [app_id])
    require(groups == [app_id] and any(
        group in (app_id, prefix + ".*") for group in allowed.get(GROUPS, [])
    ), "Unexpected keychain access group")
    if exported:
        require("ProvisionedDevices" not in profile, "Development or ad hoc profile in export")
    return {key: value for key, value in signed.items() if key not in (DEBUG, BETA, PUSH)}


def verify_app(app, plan, runner, *, exported):
    require(app.is_dir() and app.name == APP + ".app" and not app.is_symlink(), "Missing app")
    for path in app.rglob("*"):
        require(not path.is_symlink(), "Unexpected symlink in app")
        require(path.name.casefold() not in {"fixtures", "tests", "integration"}
                and path.suffix.casefold() not in {".xctest", ".app", ".appex", ".swift"},
                "Test content or unexpected nested target")
    require((app / APP).is_file(), "App executable missing")
    check_info(plistlib.loads((app / "Info.plist").read_bytes()), plan)
    runner(["codesign", "--verify", "--deep", "--strict", str(app)])
    requirement = (f'=anchor apple generic and identifier "{BUNDLE}" and '
                   f'certificate leaf[subject.OU] = "{plan["team"]}"')
    runner(["codesign", "--verify", "--strict", "-R", requirement, str(app)])
    signed = plistlib.loads(runner(["codesign", "-d", "--entitlements", "-", str(app)]))
    profile = plistlib.loads(runner(["security", "cms", "-D", "-i", str(app / "embedded.mobileprovision")]))
    with tempfile.TemporaryDirectory() as folder:
        runner(["codesign", "--display", "--extract-certificates", str(app)], cwd=Path(folder))
        leaf = (Path(folder) / "codesign0").read_bytes()
    stable = check_signing(signed, profile, leaf, plan, exported=exported)
    runner(["scripts/guards/text-gate", "--base", plan["source"], "--head", plan["source"],
            "--release", str(app)])
    return stable


def unpack(ipa, directory):
    """Accept a single app. Preserve executable bits without trusting archive paths."""
    seen = set()
    total = 0
    with zipfile.ZipFile(ipa) as archive:
        for item in archive.infolist():
            path = PurePosixPath(item.filename)
            name = str(path)
            key = name.casefold()
            mode = item.external_attr >> 16
            total += item.file_size
            require(item.orig_filename == item.filename and name == item.filename.rstrip("/")
                    and not path.is_absolute() and ".." not in path.parts and "\\" not in name
                    and key not in seen and len(seen) < 50000 and total <= 2**31,
                    "Ambiguous, unsafe or unexpectedly large export")
            require(path.parts and path.parts[0] in {"Payload", "SwiftSupport", "Symbols"},
                    "Unexpected IPA content")
            if path.parts[0] == "Payload":
                require(path.parts[1:2] == (APP + ".app",) or (len(path.parts) == 1 and item.is_dir()),
                        "Unexpected app in Payload")
            require(stat.S_IFMT(mode) in {0, stat.S_IFREG, stat.S_IFDIR}, "Unsafe ZIP entry")
            seen.add(key)
            if item.is_dir():
                continue
            destination = directory / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open("xb") as output, archive.open(item) as source:
                while block := source.read(1024 * 1024):
                    output.write(block)
            destination.chmod(0o700 if mode & 0o111 else 0o600)
    return directory / "Payload" / (APP + ".app")
