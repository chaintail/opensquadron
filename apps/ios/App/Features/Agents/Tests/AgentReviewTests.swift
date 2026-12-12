import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

final class AgentReviewTests: XCTestCase {
    @MainActor
    func testDirectoryIsAnonymousAndPermissionIsFromBothProviders() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let store = f.store()
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        XCTAssertEqual(f.signed, 0)
        XCTAssertEqual(f.requests.count, 2)
        XCTAssertTrue(f.requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == nil })
        XCTAssertTrue(store.runs.isEmpty)
        XCTAssertTrue(store.briefings.isEmpty)
        XCTAssertEqual(store.snapshot?.policy.active?.monthlySpendUsd.value, "1234567890123456789.012345")
        XCTAssertEqual(store.snapshot?.proposeOnly, true)
        f.mask = 3
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        XCTAssertEqual(store.snapshot?.proposeOnly, false)
        f.member = false
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        XCTAssertEqual(store.issue, .membership)
        XCTAssertNil(store.snapshot)
        XCTAssertEqual(f.requests.count, 4)
    }

    @MainActor
    func testMissingAgentAndUnlistedSquadronAreDifferent() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let store = f.store()
        f.noAgent = true
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        XCTAssertEqual(store.issue, .missing)
        f.noAgent = false
        f.notOffered = true
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        XCTAssertEqual(store.issue, .unavailable)
        XCTAssertEqual(f.signed, 0)
    }

    @MainActor
    func testSignedPolicyCurrentVotersAndRollbackReferenceSurviveRestart() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let scope = f.context.scope
        let roster = try f.readRoster()
        func verify(_ policy: JSONValue, voters: [String]? = nil) throws -> AgentPolicy {
            let profile = try AgentProfile.parse(f.profile(policy: policy, voters: voters), scope: scope, now: agentNow)
            return try AgentPolicy.verified(policy, profile: profile, roster: roster)
        }
        let active = try verify(f.policy())
        XCTAssertThrowsError(try verify(f.policy(squad: agentKey)))
        XCTAssertThrowsError(try verify(f.policy(), voters: [scope.member, scope.member]))
        XCTAssertThrowsError(try verify(f.policy(), voters: [scope.member, agentKey]))
        XCTAssertThrowsError(try verify(f.policy(), voters: [otherAgent]))
        XCTAssertThrowsError(try verify(f.policy(spending: "-1")))
        var altered = try XCTUnwrap(f.policy().objectValue)
        altered["minRunwayMonths"] = .int(3)
        XCTAssertThrowsError(try verify(.object(altered)))
        altered["extra"] = .bool(true)
        XCTAssertThrowsError(try verify(.object(altered)))
        XCTAssertEqual(f.references.check(.active(active), scope: scope), .active(active))
        let restored = AgentPolicyReferences(defaults: f.defaults)
        XCTAssertEqual(restored.check(.absent, scope: scope), .changed)
        XCTAssertEqual(restored.check(.active(try verify(f.policy(version: 2))), scope: scope), .changed)
        XCTAssertEqual(restored.check(.active(try verify(f.policy(spending: "11"))), scope: scope), .changed)
        XCTAssertEqual(restored.check(.active(active), scope: scope), .active(active))
        let next = try verify(f.policy(version: 4))
        XCTAssertEqual(restored.check(.active(next), scope: scope), .active(next))
        XCTAssertEqual(f.references.check(.active(active), scope: scope), .changed)
    }

    @MainActor
    func testRoutesScopeAndDashboardCannotBecomeArbitraryBearerTargets() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        XCTAssertEqual(AgentAPI.dashboard(f.context)?.absoluteString, "https://app.opensquadron.com/s/\(agentSquad)/agents")
        let unknown = AlertContext(scope: f.context.scope, wallet: .phantom, settings: AppSettings(serverUrl: "https://other.example"))
        XCTAssertNil(AgentAPI.dashboard(unknown))
        do { _ = try await f.api.profile(unknown); XCTFail("Untrusted origin") }
        catch { XCTAssertEqual(error as? AgentIssue, .origin) }
        for text in ["../agent", " /", "abc&x=1", "A%2FB", "1\n", "id#", "", String(repeating: "A", count: 65)] {
            XCTAssertThrowsError(try AgentAPI.Endpoint.run(text).path())
            XCTAssertThrowsError(try AgentAPI.Endpoint.runs(before: text).path())
            XCTAssertThrowsError(try AgentAPI.Endpoint.briefings(before: text).path())
        }
        XCTAssertEqual(try AgentAPI.Endpoint.runs(before: "A_9").path(), "/agent/runs?limit=10&before=A_9")
        XCTAssertEqual(try AgentAPI.Endpoint.briefings(before: "brief:2026.12").path(), "/agent/briefings?limit=5&before=brief:2026.12")
        let store = f.store()
        store.refresh(f.context, destination: AgentDestination(RouteArgs(["multisig": otherAgent, "runId": "run-1"])))
        XCTAssertEqual(store.issue, .scope)
        store.refresh(f.context, destination: AgentDestination(RouteArgs(["multisig": agentSquad, "index": "01"])))
        XCTAssertEqual(store.issue, .scope)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testHistoryAfterConsentUnprovenClaimAndCheckedBriefingLink() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let store = f.store()
        try await f.consent()
        store.refresh(f.context, destination: AgentDestination(RouteArgs([
            "multisig": agentSquad, "index": "11", "creator": agentKey
        ])))
        await store.settle()
        XCTAssertNil(store.issue)
        XCTAssertNil(store.runIssue)
        XCTAssertNil(store.briefingIssue)
        XCTAssertEqual(f.signed, 1)
        XCTAssertEqual(store.runs.first?.chosen?.reason, "Review limits")
        XCTAssertEqual(store.briefings.first?.nav.navUsd.value, "100.12")
        XCTAssertEqual(f.proofReads, 1)
        XCTAssertNil(store.evidence)
        XCTAssertEqual(store.detailIssue, .history)
        var routes: [String] = []
        store.openProposal("11") { routes.append($0) }
        await store.settle()
        XCTAssertTrue(routes.isEmpty)
        store.dismissDetail()
        store.openBriefing(try XCTUnwrap(store.briefings.first))
        store.openProposal("12") { routes.append($0) }
        store.openProposal("11") { routes.append($0) }
        await store.settle()
        XCTAssertEqual(f.verifiedProposals, ["11"])
        XCTAssertEqual(routes, ["proposal/\(agentSquad)/11"])
    }

    @MainActor
    func testStaleRoleOrDifferentRunCannotOpenAnAttributedProposal() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let store = f.store()
        try await f.consent()
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        f.loseRoleOnRead = true
        store.openRun("run-1")
        await store.settle()
        XCTAssertEqual(store.detailIssue, .history)
        XCTAssertEqual(f.proofReads, 0)
        store.dismissDetail()
        f.wrongDetail = true
        store.openRun("run-1")
        await store.settle()
        XCTAssertNil(store.detail)
        XCTAssertEqual(store.issue, .malformed)
        XCTAssertEqual(f.proofReads, 0)
    }

    @MainActor
    func testRunScopeInputDigestAndSelectionAreCheckedBeforeDisplay() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let fields = try XCTUnwrap(f.run().objectValue)
        let invalid: [String: JSONValue] = [
            "multisig": .string(agentKey), "at": .uint64(UInt64(agentNow + 1)), "trigger": .string(""),
            "runId": .string("bad/url"), "inputs": .array([]), "policyHash": .string("hash"),
            "options": .array([]), "status": .string("advised"),
            "proposal": .object(["index": .string("01"), "sig": .string("signature")])
        ]
        for (name, value) in invalid {
            var changed = fields
            changed[name] = value
            XCTAssertThrowsError(try AgentRun.parse(.object(changed), scope: f.context.scope, now: agentNow), name)
        }
        XCTAssertEqual(AgentText.display("A\u{202E}B\u{2066}C"), "A B C")
    }

    @MainActor
    func testExpiredSessionOrLostWalletClearEveryPrivateRow() async throws {
        for expired in [true, false] {
            let f = AgentFixture()
            defer { f.clean() }
            let store = f.store()
            try await f.consent()
            f.expireRuns = expired
            if !expired { f.lostScopeAt = "/agent/briefings" }
            store.refresh(f.context, destination: AgentDestination(.none))
            await store.settle()
            XCTAssertNil(store.grant)
            XCTAssertTrue(store.runs.isEmpty)
            XCTAssertTrue(store.briefings.isEmpty)
            XCTAssertEqual(store.issue, expired ? .session : .changed)
            if expired { XCTAssertNil(f.access.grant) }
        }
    }

    @MainActor
    func testDifferentSquadronBriefingFailsWithoutDiscardingMatchedRunPage() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let store = f.store()
        try await f.consent()
        f.invalidBrief = true
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        XCTAssertEqual(store.runs.count, 1)
        XCTAssertTrue(store.briefings.isEmpty)
        XCTAssertEqual(store.briefingIssue, .malformed)
        f.invalidBrief = false
        store.page(runs: false)
        await store.settle()
        XCTAssertEqual(store.briefings.count, 1)
        XCTAssertNil(store.briefingIssue)
    }

    @MainActor
    func testPurePauseNeedsConfirmationAndDoesNotRepeat() async throws {
        let f = AgentFixture()
        defer { f.clean() }
        let store = f.store()
        try await f.consent()
        store.refresh(f.context, destination: AgentDestination(.none))
        await store.settle()
        store.preparePause()
        let cancelled = try XCTUnwrap(store.pauseReview)
        store.cancelPause()
        store.confirmPause(cancelled)
        XCTAssertFalse(f.requests.contains { $0.httpMethod == "PATCH" })
        store.preparePause()
        let review = try XCTUnwrap(store.pauseReview)
        store.confirmPause(review)
        store.confirmPause(review)
        await store.settle()
        XCTAssertEqual(store.snapshot?.profile.state, .paused)
        XCTAssertEqual(f.requests.filter { $0.httpMethod == "PATCH" }.count, 1)
        XCTAssertEqual(f.signed, 1)
        store.preparePause()
        XCTAssertNil(store.pauseReview)
    }

    @MainActor
    func testPauseRejectsChangedKeyRevokedMembershipRelockAndUncertainResponse() async throws {
        for scenario in 0...3 {
            let f = AgentFixture()
            defer { f.clean() }
            let store = f.store()
            try await f.consent()
            store.refresh(f.context, destination: AgentDestination(.none))
            await store.settle()
            store.preparePause()
            let review = try XCTUnwrap(store.pauseReview)
            switch scenario {
            case 0: f.profileKey = otherAgent
            case 1: f.member = false
            case 2: f.access.activate(f.context, active: false)
            default: f.pausedKeyChanged = true
            }
            store.confirmPause(review)
            await store.settle()
            XCTAssertNil(store.snapshot)
            XCTAssertEqual(f.requests.filter { $0.httpMethod == "PATCH" }.count, scenario == 3 ? 1 : 0)
            XCTAssertEqual(store.issue, scenario == 1 ? .membership : (scenario == 3 ? .pausedUnknown : .changed))
        }
    }
}
