#!/usr/bin/env python3
"""Prepare and attest a disposable copy for the existing unsigned iOS simulator gate."""

import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
INPUTS = (
    "apps/ios", "packages/vectors/out", "packages/contracts/schema",
    "packages/contracts/fixtures", "packages/ui-tokens/out", "packages/ui-tokens/fonts",
    "packages/ui-tokens/brand", "packages/decode/src/words", "docs/decisions/owner.json",
    "proof/gates/js0.json", "tools/proof/diff", "tools/proof/diff-swift",
)
TESTS = {
    "Shell/Tests/I09RehearsalTests.swift": (
        "testFrozenVaultProposalMatchesWebTitleAndEveryWarningLine",
        "testWebPaymentBytesMatchEveryOrderedAccountAmountAndMint",
    ),
    "Features/Sign/Tests/SignFlowTests.swift": (
        "testApproveAndExecuteWebPaymentListsWithEveryAddressAndRent",
        "testSecondDestinationChangesBeforeAndDuringWalletStopTheOriginalSubmission",
        "testSecondTokenAccountDisagreementBlocksApprovalButNotRejection",
        "testInterruptedWalletRequiresExplicitDismissalAndNewReview",
        "testWalletReturnAfterScopeChangeNeverSendsOrSignsTwice",
        "testWalletSignatureVerificationRejectsMissingExtraWrongAndModifiedBeforeSend",
        "testNetworkChangeBeforeReviewHoldOrBroadcastNeverSends",
        "testWalletDeclineLeavesProposalUnchanged",
        "testAnd08BroadcastTransportFailureSurvivesRestartAndBlocksSecondWalletSession",
    ),
    "Features/Sign/Tests/SignResendTests.swift": (
        "testAppFirstSendDroppedLandsOnResendThreeWithoutResigning",
        "testAppNoResendAfterCancelOrWhenViewGoesAwayAndRelaunchWatchesSameSignature",
        "testAppEveryFirstRoundSendFailsShowsNotSentWithZeroResends",
        "testAppExpiryOnBothEndpointsStopsResendingAndShowsExpired",
    ),
}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def run(*args, cwd=ROOT):
    return subprocess.check_output(args, cwd=cwd)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def inventory(root):
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), "Unexpected symlink in staged source")
        if path.is_file():
            digest.update(f"{sha(path.read_bytes())} {path.relative_to(root)}\n".encode())
    return digest.hexdigest()


def check_sources(ios, test):
    # Catch missing test cases before taking a shared Mac slot. The simulator
    # remains the authority on discovery, compilation and execution.
    cases = {}
    skips = set()
    for path in (ios / "App").glob("**/Tests/**/*.swift"):
        source = path.read_text()
        name = str(path.relative_to(ios / "App"))
        cases[name] = re.findall(r"^\s*(?:@MainActor\s+)?func (test\w+)\(\)", source, re.M)
        if "XCTSkip" in source:
            skips.add(path.name)
    if test:
        cases["Shell/Tests/I09RehearsalTests.swift"] = re.findall(
            r"^\s*func (test\w+)\(\)", test.read_text(), re.M
        )
    for name, required in TESTS.items():
        for item in required:
            require(cases.get(name, []).count(item) == 1, f"Missing or ambiguous {item}")
            print(f"ok preflight {item}")
    require(skips == {"LiveEndpointCheckTests.swift", "LiveClockCheckTests.swift"},
            "Recheck the offline XCTest skip list")
    project = (ios / "project.yml").read_text()
    require('"**/Tests/*.swift"' in project and "OpenSquadronTests: [test]" in project
            and 'packages/contracts/fixtures' in project, "Review test target and fixture inclusion")
    required = {
        "App/Features/Proposals/ProposalModel.swift": ["static func title("],
        "App/Features/Sign/SignModels.swift": [
            "static func describeAction(", "static func amount(", "static func summary(",
        ],
        "App/Shell/Fixtures/ShellFixtures.swift": ["static func data("],
        "App/Features/Sign/Tests/WebPaymentExamples.swift": ["static let sol", "static let spl"],
        "ChainCore/Sources/Tx/VaultPaymentSummary.swift": [
            "public let total:", "public let payments:", "public let accountSetups:",
        ],
    }
    for name, symbols in required.items():
        body = (ios / name).read_text()
        require(all(item in body for item in symbols), f"Check Swift API in {name}")
    print("ok preflight fixture access, Swift APIs and target paths")
    return sum(map(len, cases.values()))


def reference():
    require(run("node", "--version").startswith(b"v24."), "Use the repository's Node 24")
    result = run("node", HERE / "oracle.mjs")
    decoded = json.loads(result)
    require(len(decoded["payments"]) == 2 and len(decoded["lines"]) == 3, "Incomplete web reference")
    print(f"ok web reference, 1 proposal and 2 messages sha256={sha(result)}")
    return result


def stage(out, source):
    require(not run("git", "status", "--porcelain"), "Stage only a clean committed worktree")
    require(out.is_absolute() and not out.resolve().is_relative_to(ROOT),
            "Use a new absolute output directory outside the checkout")
    out.mkdir(mode=0o700)
    tree = out / "src"
    tree.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", source, "--", *INPUTS], cwd=ROOT, stdout=archive, check=True)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as files:
            for member in files:
                require(member.isdir() or member.isfile(), "Only regular source inputs are allowed")
                files.extract(member, tree, filter="data")
    ios = tree / "apps/ios"
    test = ios / "App/Shell/Tests/I09RehearsalTests.swift"
    require(not test.exists(), "Rehearsal output already present")
    template = (ios / "integration" / test.name).read_bytes()
    marker = b"__I09_WEB_REFERENCE__"
    require(template.count(marker) == 1, "Missing or ambiguous web oracle insertion point")
    result = reference()
    test.write_bytes(template.replace(marker, base64.b64encode(result)))
    require(run("git", "rev-parse", "HEAD").decode().strip() == source
            and not run("git", "status", "--porcelain"), "Inputs changed during staging")
    total = check_sources(ios, None)
    for command in ("generate", "check"):
        run(sys.executable, "App/Shell/Scripts/registry.py", command, cwd=ios)
    for script in ("ios-gate", "ios-gate-remote", "ios-app-tests"):
        run("bash", "-n", f"ops/dev-mac/{script}.sh")
    plan = {"source": source, "treeSha256": inventory(tree), "testSha256": sha(test.read_bytes()),
            "referenceSha256": sha(result), "total": total, "skipped": 2, "cases": TESTS}
    (out / "plan.json").write_text(json.dumps(plan, indent=2, sort_keys=True) + "\n")
    print(f"ok staged source={source} tree={plan['treeSha256']} tests={total} root={tree}")


def verify(out, receipt, digest, expected_source=None):
    plan = json.loads((out / "plan.json").read_bytes())
    require(plan["treeSha256"] == inventory(out / "src"), "Staged source changed")
    source = expected_source or run("git", "rev-parse", "HEAD").decode().strip()
    require(re.fullmatch(r"[0-9a-f]{40}", source) and plan["source"] == source, "Source changed")
    require(plan["total"] == check_sources(out / "src/apps/ios", None)
            and plan["skipped"] == 2, "Wrong expected counts")
    data = receipt.read_bytes()
    require(sha(data) == digest, "Simulator receipt digest mismatch")
    match = re.fullmatch(
        rb"IOS-GATE PASS chaincore=(\d+)/\1 app=OK tests=(\d+)/(\d+) failed=0 skipped=(\d+) "
        rb"duration=\d+ log=/Volumes/Work/opensquadron-ci/osq-codex-rehearsal-"
        + plan["source"][:8].encode() + rb"/gate.log\n?", data
    )
    require(match, "Expected a single, passing simulator result from this run")
    core, passed, total, skipped = map(int, match.groups())
    require(core > 0 and total == plan["total"] and skipped == plan["skipped"]
            and passed == total - skipped, "Unexpected test counts")
    print(f"ok receipt sha256={digest} core={core}/{core} app={passed}/{total} skipped={skipped}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(required=True, dest="command")
    sub.add_parser("check")
    for cmd in ("stage", "verify"):
        command = sub.add_parser(cmd)
        command.add_argument("out", type=Path)
        if cmd == "verify":
            command.add_argument("receipt", type=Path)
            command.add_argument("sha256")
            command.add_argument("--source", help="Full tested commit if different from HEAD")
    args = parser.parse_args()
    if args.command == "stage":
        stage(args.out, run("git", "rev-parse", "HEAD").decode().strip())
    elif args.command == "verify":
        verify(args.out, args.receipt, args.sha256, args.source)
    else:
        reference()
        total = check_sources(HERE.parent, HERE / "I09RehearsalTests.swift")
        print(f"ok expected simulator discovery count={total}")


if __name__ == "__main__":
    main()
