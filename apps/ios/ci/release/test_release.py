#!/usr/bin/env python3
"""Offline red/green controls. The fake runner never invokes an Apple program."""

from datetime import datetime, timedelta, timezone
import io
import json
from pathlib import Path
import plistlib
import shutil
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.dont_write_bytecode = True
import bundle
import release
from bundle import APP, BETA, BUNDLE, DEBUG, GROUPS, IDENTITY, PUSH, TEAM, Stop

TEAM_ID = "AAAAA12345"
PREFIX = "BBBBB12345"
ID = PREFIX + "." + BUNDLE
SOURCE = "1" * 40
KEY_ID = "FAKEK00000"
ISSUER = "11111111-1111-1111-1111-111111111111"


def staged_inputs(source, target):
    assert source == SOURCE
    for item in release.INPUTS:
        destination = target / item
        original = release.ROOT / item
        if original.is_dir():
            shutil.copytree(original, destination, ignore=shutil.ignore_patterns(".build", ".swiftpm"))
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(original, destination)


def credentials(exported=True, push=True):
    signed = {IDENTITY: ID, TEAM: TEAM_ID, GROUPS: [ID], DEBUG: not exported}
    if push:
        signed[PUSH] = "production" if exported else "development"
    if exported:
        signed[BETA] = True
    profile = {
        "TeamIdentifier": [TEAM_ID], "ApplicationIdentifierPrefix": [PREFIX],
        "Platform": ["iOS"], "DeveloperCertificates": [b"synthetic leaf"],
        "ExpirationDate": datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=1),
        "Entitlements": {**signed, GROUPS: [PREFIX + ".*"]},
    }
    if not exported:
        profile["ProvisionedDevices"] = ["synthetic"]
    return signed, profile


def info():
    return {
        "CFBundleIdentifier": BUNDLE, "CFBundleExecutable": APP, "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": "0.1.0", "CFBundleVersion": "12", "UIDeviceFamily": [1],
        "CFBundleSupportedPlatforms": ["iPhoneOS"], "MinimumOSVersion": "16.0",
        "DTPlatformName": "iphoneos", "DTSDKName": "iphoneos26.2",
        "ITSAppUsesNonExemptEncryption": False,
        "CFBundleURLTypes": [{"CFBundleURLName": BUNDLE, "CFBundleURLSchemes": ["opensquadron"]}],
        "LSApplicationQueriesSchemes": ["phantom", "solflare"],
        "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
        "NSCameraUsageDescription": "Camera", "NSFaceIDUsageDescription": "Unlock",
    }


class FakeTools:
    def __init__(self, push):
        self.calls = []
        self.push = push
        self.exported = False
        self.upload_fails = False
        self.reject = False
        self.drop_internal = False
        self.lock_changed = False

    def __call__(self, cmd, cwd=None, **opts):
        self.calls.append(cmd)
        name, flag = cmd[:2]
        if name == sys.executable:
            assert flag == "App/Shell/Scripts/registry.py" and cmd[2] in ("generate", "check")
            return release.run(cmd, cwd=cwd)
        if name == "xcodegen":
            if flag == "--version":
                return b"Version: 2.42"
            spec = release.yaml.safe_load((cwd / "project.yml").read_text())
            release_settings = spec["targets"][APP]["settings"]["configs"]["Release"]
            expected = {"CURRENT_PROJECT_VERSION": "12", "DEVELOPMENT_TEAM": TEAM_ID}
            if self.push:
                expected["CODE_SIGN_ENTITLEMENTS"] = release.ENTITLEMENTS
            assert expected == release_settings
            for key in ("DEVELOPMENT_TEAM", "CODE_SIGN_ENTITLEMENTS"):
                assert key not in str(spec["targets"][APP + "Tests"])
            project = cwd / (APP + ".xcodeproj")
            project.mkdir()
            (project / "project.pbxproj").write_text("synthetic project")
        elif name == "xcodebuild":
            if flag == "-version":
                return b"Xcode 26.2"
            if flag == "-help":
                return b"app-store-connect testFlightInternalTestingOnly manageAppVersionAndBuildNumber -onlyUsePackageVersionsFromResolvedFile"
            if flag == "-project":
                assert "-disableAutomaticPackageResolution" in cmd
                assert "-onlyUsePackageVersionsFromResolvedFile" in cmd
                assert cmd[cmd.index("-configuration") + 1] == "Release"
                if cmd[-1] == "-resolvePackageDependencies":
                    if self.lock_changed:
                        next(cwd.rglob("Package.resolved")).write_text('{"pins":[]}')
                    return b""
                assert cmd[-2:] == ["clean", "archive"]
                archive = Path(cmd[cmd.index("-archivePath") + 1])
                app = archive / "Products/Applications" / (APP + ".app")
                app.mkdir(parents=True)
                (app / APP).write_bytes(b"synthetic executable")
                (app / "Info.plist").write_bytes(plistlib.dumps(info()))
                (app / "embedded.mobileprovision").write_bytes(b"synthetic profile")
                props = {**info(), "ApplicationPath": "Applications/" + APP + ".app", "Team": TEAM_ID}
                (archive / "Info.plist").write_bytes(plistlib.dumps({"ApplicationProperties": props}))
                self.exported = False
            else:
                assert flag == "-exportArchive"
                output = Path(cmd[cmd.index("-exportPath") + 1])
                output.mkdir()
                options = plistlib.loads(Path(cmd[cmd.index("-exportOptionsPlist") + 1]).read_bytes())
                assert options["destination"] == "export"
                assert options["testFlightInternalTestingOnly"] is True
                assert options["manageAppVersionAndBuildNumber"] is False
                if self.drop_internal:
                    del options["testFlightInternalTestingOnly"]
                (output / "ExportOptions.plist").write_bytes(plistlib.dumps(options))
                path = Path(cmd[cmd.index("-archivePath") + 1]) / "Products/Applications"
                with zipfile.ZipFile(output / (APP + ".ipa"), "w") as archive:
                    for file in path.rglob("*"):
                        archive.write(file, "Payload/" + str(file.relative_to(path)))
                self.exported = True
        elif name == "node":
            return b"v24.13.1"
        elif name == "xcrun":
            if flag == "--sdk":
                return b"26.2"
            assert flag == "altool"
            if "--help" in cmd:
                return b"--validate-app --upload-app --apiKey --apiIssuer --output-format"
            assert cmd[2] in ("--validate-app", "--upload-app")
            if self.upload_fails and cmd[2] == "--upload-app":
                raise Stop("uncertain transport")
            if self.reject:
                return plistlib.dumps({"product-errors": ["rejected"]})
            return plistlib.dumps({"success-message": "synthetic success"})
        elif name == "security":
            return plistlib.dumps(credentials(self.exported, self.push)[1])
        elif name == "codesign":
            if "--entitlements" in cmd:
                return plistlib.dumps(credentials(self.exported, self.push)[0])
            if "--extract-certificates" in cmd:
                (cwd / "codesign0").write_bytes(b"synthetic leaf")
            else:
                assert "--strict" in cmd and "--verify" in cmd
        else:
            assert name == "scripts/guards/text-gate" and "--release" in cmd
        return b""


class Workflow(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.out = Path(temp.name) / "build"
        self.tools = FakeTools(True)

    def invoke(self, command, digest=None, **override):
        flags = [command, "--source", SOURCE, "--team", TEAM_ID, "--build", "12",
                 "--notifications", "production" if self.tools.push else "absent"]
        if command not in ("dry-run", "preflight"):
            flags += ["--out", str(self.out)]
        if digest is not None:
            flags += ["--key-id", KEY_ID, "--issuer", ISSUER, "--confirm-" + command, digest]
        args = release.parse(flags)
        for name, value in override.items():
            setattr(args, name, value)
        with patch.object(release, "check_repo"), patch.object(release.platform, "system", return_value="Darwin"):
            with patch("sys.stdout", new=io.StringIO()):
                release.execute(args, self.tools, staged_inputs)
        self.assertFalse(any("-allowProvisioningUpdates" in cmd for cmd in self.tools.calls))

    def exported(self):
        self.invoke("archive")
        self.invoke("export")
        return release.sha(self.out / "export" / (APP + ".ipa"))

    def test_offline_calls_registry_only(self):
        self.invoke("dry-run")
        self.assertEqual([cmd[2] for cmd in self.tools.calls], ["generate", "check"])
        self.invoke("preflight")
        self.assertFalse(self.out.exists())
        self.assertFalse(any("archive" in cmd or "altool" in cmd for cmd in self.tools.calls))

    def test_push_internal_stages_are_separate(self):
        digest = self.exported()
        self.invoke("verify")
        self.assertFalse(any("altool" in cmd for cmd in self.tools.calls))
        self.invoke("validate", digest)
        self.assertFalse(any("--upload-app" in cmd for cmd in self.tools.calls))
        self.invoke("upload", digest)
        self.assertTrue((self.out / "upload-returned.json").is_file())
        with self.assertRaises(Stop):
            self.invoke("upload", digest)
        self.assertEqual(sum("--upload-app" in cmd for cmd in self.tools.calls), 1)

    def test_no_push_omits_entitlement(self):
        self.tools.push = False
        self.exported()
        self.invoke("verify")

    def test_wrong_source_dirty_checkout_or_overrides(self):
        with self.assertRaises(Stop):
            release.check_repo("HEAD")
        for output in ([b"2" * 40], [SOURCE.encode(), b"dirty"]):
            with patch.object(release, "run", side_effect=output), self.assertRaises(Stop):
                release.check_repo(SOURCE)
        with self.assertRaises(Stop):
            self.invoke("dry-run", build="012")
        with self.assertRaises(Stop):
            self.invoke("dry-run", team="untrusted")

    def test_dependency_drift_blocks_archive(self):
        self.tools.lock_changed = True
        with self.assertRaisesRegex(Stop, "package resolution"):
            self.invoke("archive")
        self.assertFalse(any("archive" in cmd for cmd in self.tools.calls))

    def test_preflight_requires_sdk_and_internal_export_support(self):
        for field, replacement in [("-version", b"Xcode 25.4"), ("--sdk", b"18.0"), ("-help", b"")]:
            def older(cmd, **opts):
                return replacement if cmd[1] == field else self.tools(cmd, **opts)

            with self.subTest(field=field), patch.object(release.platform, "system", return_value="Darwin"):
                with self.assertRaises(Stop):
                    release.toolchain(older)

    def test_refuse_changed_owner_and_unreviewed_prior_capabilities(self):
        spec = release.yaml.safe_load((release.ROOT / release.IOS / "project.yml").read_text())
        owner = json.loads((release.ROOT / "docs/decisions/owner.json").read_bytes())
        spec["targets"][APP]["entitlements"] = {"path": "old.entitlements"}
        with self.assertRaisesRegex(Stop, "explicit reconciliation"):
            release.check_spec(spec, owner, {})
        owner["decisions"] = []
        with self.assertRaisesRegex(Stop, "owner bundle"):
            release.check_spec(spec, owner, {})

    def test_reject_dropped_archive_capabilities_and_test_payloads(self):
        self.exported()
        archive = json.loads((self.out / "archive.json").read_bytes())
        archive["requiredEntitlements"]["additional"] = True
        with self.assertRaisesRegex(Stop, "capabilities changed"):
            release.verify_export(self.out, archive, self.tools)
        with zipfile.ZipFile(self.out / "export" / (APP + ".ipa"), "a") as ipa:
            ipa.writestr("Payload/OpenSquadron.app/fixtures/anything", b"anything")
        with self.assertRaisesRegex(Stop, "Test content"):
            release.verify_export(self.out, archive, self.tools)

    def test_tampered_archive_and_wrong_team(self):
        self.invoke("archive")
        with self.assertRaises(Stop):
            self.invoke("export", team="ABCDE12345")
        (self.out / (APP + ".xcarchive") / "Info.plist").write_bytes(b"other")
        with self.assertRaisesRegex(Stop, "Archive changed"):
            self.invoke("export")

    def test_internal_only_confirmation_is_mandatory(self):
        self.invoke("archive")
        self.tools.drop_internal = True
        with self.assertRaisesRegex(Stop, "internal-only"):
            self.invoke("export")

    def test_upload_without_validation_or_with_wrong_digest_or_account(self):
        digest = self.exported()
        with self.assertRaises((Stop, FileNotFoundError)):
            self.invoke("upload", digest)
        with self.assertRaises(Stop):
            self.invoke("validate", "0" * 64)
        self.invoke("validate", digest)
        with self.assertRaises(Stop):
            self.invoke("upload", digest, key_id="OTHER00000")
        with self.assertRaises(Stop):
            self.invoke("upload", "1" * 64)
        self.assertFalse(any("--upload-app" in cmd for cmd in self.tools.calls))

    def test_ipa_mutation_after_validation(self):
        digest = self.exported()
        self.invoke("validate", digest)
        with (self.out / "export" / (APP + ".ipa")).open("ab") as ipa:
            ipa.write(b"extra")
        with self.assertRaises(Stop):
            self.invoke("upload", digest)
        self.assertFalse(any("--upload-app" in cmd for cmd in self.tools.calls))

    def test_uncertain_delivery_does_not_retry(self):
        digest = self.exported()
        self.tools.reject = True
        with self.assertRaises(Stop):
            self.invoke("validate", digest)
        self.assertFalse((self.out / "validated.json").exists())
        self.tools.reject = False
        self.invoke("validate", digest)
        self.tools.upload_fails = True
        with self.assertRaisesRegex(Stop, "uncertain transport"):
            self.invoke("upload", digest)
        with self.assertRaisesRegex(Stop, "Prior upload"):
            self.invoke("upload", digest)
        self.assertEqual(sum("--upload-app" in cmd for cmd in self.tools.calls), 1)

    def test_invalid_identity_platform_or_privacy_declaration(self):
        for key, value in {"DTPlatformName": "iphonesimulator", "CFBundleVersion": "13",
                           "CFBundleIdentifier": "other", "DTSDKName": "iphoneos17.0",
                           "ITSAppUsesNonExemptEncryption": True, "CFBundleURLTypes": []}.items():
            with self.subTest(key=key), self.assertRaises(Stop):
                bundle.check_info({**info(), key: value}, {"version": "0.1.0", "build": "12", "sdk": "26.2"})

    def test_invalid_distribution_profile_or_entitlements(self):
        signed, profile = credentials()
        plan = {"team": TEAM_ID, "notifications": "production"}
        for wrong in ({DEBUG: True}, {BETA: False}, {PUSH: "development"}, {IDENTITY: "other"},
                      {"unexpected": True}, {GROUPS: [ID, "extra"]}, {TEAM: "wrong"}):
            with self.subTest(signed=wrong), self.assertRaises(Stop):
                bundle.check_signing({**signed, **wrong}, profile, b"synthetic leaf", plan, exported=True)
        for wrong in ({"ExpirationDate": datetime(2001, 1, 1)}, {"DeveloperCertificates": [b"other"]},
                      {"ProvisionsAllDevices": True}, {"ProvisionedDevices": []},
                      {"Entitlements": {**profile["Entitlements"], PUSH: "development"}}):
            with self.subTest(profile=wrong), self.assertRaises(Stop):
                bundle.check_signing(signed, {**profile, **wrong}, b"synthetic leaf", plan, exported=True)
        with self.assertRaises(Stop):
            bundle.check_signing(signed, profile, b"synthetic leaf", {**plan, "notifications": "absent"},
                                 exported=True)

    def test_unsafe_or_multiple_apps(self):
        for name, mode in [("Payload/../escape", stat.S_IFREG), ("Payload/Other.app/file", stat.S_IFREG),
                           ("Payload/OpenSquadron.app/link", stat.S_IFLNK)]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "archive.ipa"
                item = zipfile.ZipInfo(name)
                item.external_attr = mode << 16
                with zipfile.ZipFile(path, "w") as archive:
                    archive.writestr(item, b"bad")
                with self.assertRaises(Stop):
                    bundle.unpack(path, Path(folder))


class Result(unittest.TextTestResult):
    def addSuccess(self, test):
        super().addSuccess(test)
        print("ok", test.id())


if __name__ == "__main__":
    unittest.main(testRunner=unittest.TextTestRunner(resultclass=Result))
