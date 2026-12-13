import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

final class AgentReviewTests: XCTestCase {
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
