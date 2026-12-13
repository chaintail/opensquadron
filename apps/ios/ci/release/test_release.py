#!/usr/bin/env python3
"""Offline red/green controls for release bundle signing and archive safety."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import stat
import sys
import tempfile
import unittest
import zipfile

sys.dont_write_bytecode = True
import bundle
from bundle import BETA, BUNDLE, DEBUG, GROUPS, IDENTITY, PUSH, TEAM, Stop

TEAM_ID = "AAAAA12345"
PREFIX = "BBBBB12345"
ID = PREFIX + "." + BUNDLE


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


class BundleSafety(unittest.TestCase):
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
