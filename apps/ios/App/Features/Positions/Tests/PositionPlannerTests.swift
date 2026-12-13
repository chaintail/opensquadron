import ChainCore
import Foundation
@testable import OpenSquadron
import SwiftUI
import XCTest

@MainActor
final class PositionPlannerTests: XCTestCase {
    private typealias F = SendFixture
    private let scope = UUID()

    private func key(_ mode: JupiterMode, index: UInt8? = 0, live: Bool = true) -> PositionReadKey {
        PositionReadKey(mode: mode, index: index, multisig: F.multisig, settings: F.settings,
                        identity: .wallet(.phantom, F.creator), scope: scope, live: live, retry: UUID())
    }

    private func environment(_ bank: PositionAppBank, mode: IdentityMode = .wallet(.phantom, F.creator),
                             settings: AppSettings = F.settings, scope replacement: UUID? = nil) -> CreationEnvironment {
        CreationEnvironment(scope: replacement ?? scope, multisig: F.multisig, mode: mode,
                            settings: settings, transport: bank)
    }

    func testOnlyOneCurrentReviewMayEnterCreationAndWalletScopeCannotDrift() async throws {
        let bank = try PositionAppBank(opening: true)
        let check = PositionCheck(), chosen = key(.hedge)
        await check.load(chosen, transport: bank)
        let desk = try XCTUnwrap(check.desk)
        var draft = PositionDraft(ratio: 50, leverageSteps: 4)
        let plan = try draft.plan(desk), env = environment(bank)
        let now = desk.observedAt
        XCTAssertThrowsError(try PositionReviewTicket(plan: plan, draft: draft, environment: env, now: now + 60_001, blocked: false))
        XCTAssertThrowsError(try PositionReviewTicket(plan: plan, draft: draft, environment: environment(bank, mode: .watch(F.creator)),
                                                      now: now, blocked: false))
        check.begin(plan, key: chosen, draft: draft, environment: env, now: now, blocked: true)
        check.begin(plan, key: key(.hedge), draft: draft, environment: env, now: now, blocked: false)
        XCTAssertNil(check.review)
        check.begin(plan, key: chosen, draft: draft, environment: env, now: now, blocked: false)
        let ticket = try XCTUnwrap(check.review)
        check.begin(plan, key: chosen, draft: draft, environment: env, now: now, blocked: false)
        await check.load(key(.inventory), transport: bank)
        XCTAssertEqual(check.review?.id, ticket.id)
        XCTAssertTrue(ticket.matches(env, draft: draft))
        XCTAssertFalse(ticket.matches(environment(bank, scope: UUID()), draft: draft))
        var changed = F.settings
        changed.rpcPrimary = "https://changed.invalid"
        XCTAssertFalse(ticket.matches(environment(bank, settings: changed), draft: draft))
        XCTAssertFalse(ticket.matches(environment(bank, mode: .watch(F.creator)), draft: draft))
        draft.slippage = 10
        XCTAssertFalse(ticket.matches(env, draft: draft))
        XCTAssertThrowsError(try PositionReviewTicket(plan: plan, draft: draft, environment: env, now: now, blocked: false))
        let sent = await bank.sends
        XCTAssertTrue(sent.isEmpty)
    }

}
