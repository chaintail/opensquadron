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

    func testIndependentVaultDiscoveryAndFullCloseRequireNoPortfolioServer() async throws {
        let bank = try PositionAppBank(opening: false)
        let check = PositionCheck()
        await check.load(key(.inventory), transport: bank)
        let inventory = try XCTUnwrap(check.inventory)
        XCTAssertEqual(inventory.positions.map(\.symbol), ["SOL"])
        let row = try XCTUnwrap(inventory.positions.first)
        XCTAssertEqual(row.account, bank.position.account.value)
        XCTAssertEqual(row.collateralUnit, "USDC")
        let target = try XCTUnwrap(row.target)
        let selected = key(.close(target))
        await check.load(selected, transport: bank)
        XCTAssertNil(check.issue)
        XCTAssertNil(check.conflict)
        XCTAssertNil(check.inventory)
        let desk = try XCTUnwrap(check.desk)
        let draft = PositionDraft(slippage: 100)
        let close = try draft.plan(desk)
        XCTAssertTrue(close.maximumPrice)
        XCTAssertEqual(close.economics.notionalUSD, row.notionalUSD)
        XCTAssertEqual(close.ratio, 0)
        await bank.queue()
        await check.load(selected, transport: bank)
        XCTAssertEqual(check.conflict, JupiterPositionError.waiting.localizedDescription)
        let held = try XCTUnwrap(check.desk)
        check.begin(try draft.plan(held), key: selected, draft: draft, environment: environment(bank),
                    now: held.observedAt, blocked: false)
        XCTAssertNil(check.review)
        await bank.stale()
        await check.load(selected, transport: bank)
        XCTAssertEqual(check.issue, JupiterPositionError.oracle.localizedDescription)
        XCTAssertNil(check.desk)
        await check.load(key(.close(target), index: 1), transport: bank)
        XCTAssertEqual(check.issue, JupiterPositionError.changed.localizedDescription)
        await check.load(key(.inventory, live: false), transport: bank)
        XCTAssertNil(check.issue)
        XCTAssertNil(check.key)
        XCTAssertNil(check.desk)
    }

    func testSOLExposureRoundsToExecutableSizeAndContrastsBothPriceMoves() async throws {
        let bank = try PositionAppBank(opening: true)
        let check = PositionCheck()
        await check.load(key(.hedge), transport: bank)
        let desk = try XCTUnwrap(check.desk)
        XCTAssertThrowsError(try PositionDraft().plan(desk))
        XCTAssertThrowsError(try PositionDraft(ratio: 50, leverageSteps: 4, slippage: 100).plan(desk))
        XCTAssertThrowsError(try PositionDraft(ratio: 50, leverageSteps: 7).plan(desk))
        let draft = PositionDraft(ratio: 50, leverageSteps: 4)
        XCTAssertEqual(draft.leverage, "2×")
        XCTAssertEqual(PositionDraft.leverageLabel(1), "0.5×")
        let plan = try draft.plan(desk)
        let result = JupiterExposure(plan)
        XCTAssertEqual(result.spotUSD, "1316.88602")
        XCTAssertEqual(result.hedgedUSD, "658.44301")
        XCTAssertEqual(result.currentShare, "50")
        XCTAssertEqual(result.remainingSOL, "10")
        XCTAssertEqual(result.remainingUSDC, "1670.5")
        XCTAssertEqual(result.uncoveredDecline, "-263.377204")
        XCTAssertEqual(result.uncoveredRise, "263.377204")
        XCTAssertGreaterThan(ExactMath.compare(result.declines, result.uncoveredDecline), 0)
        XCTAssertLessThan(ExactMath.compare(result.rises, result.uncoveredRise), 0)
        XCTAssertEqual(ExactMath.sum([result.declines, result.rises]), ExactMath.multiply(plan.economics.tradingFeeUSD, "-2"))
        let views = VStack {
            JupiterFigure("Available after lock", "1,670.5 USDC")
            JupiterFigure("SOL plus short", result.declines + " USD")
            JupiterFigure("Net exposure at this price", "10 SOL")
        }
        let offer = CGSize(width: 248, height: 12_000)
        let ordinary = UIHostingController(rootView: views.dynamicTypeSize(.large)).sizeThatFits(in: offer)
        let accessible = UIHostingController(rootView: views.dynamicTypeSize(.accessibility3)).sizeThatFits(in: offer)
        XCTAssertLessThanOrEqual(ordinary.width, 249)
        XCTAssertLessThanOrEqual(accessible.width, 249)
        XCTAssertGreaterThan(accessible.height, ordinary.height)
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

    func testNoImplicitVaultOrUnsupportedCloseAndOnlyCanonicalWebLinks() throws {
        for value in ["", "00", "256", "-1", "1 ", "+2", "０"] { XCTAssertNil(PositionDraft.vaultIndex(value)) }
        XCTAssertEqual(PositionDraft.vaultIndex("255"), 255)
        let site = try XCTUnwrap(PositionTrip.website(F.multisig))
        XCTAssertEqual(site.absoluteString, "https://\(ShellRegistry.webHost)/s/\(F.multisig)/positions")
        XCTAssertNil(PositionTrip.website(F.multisig + "?next=/"))
        let usdt = try MarketFixture.book([MarketFixture.position(PositionWire.solUSDT)])
        XCTAssertTrue(usdt.rows.first?.closeIssue?.contains("USDT") == true)
        let pending = try MarketFixture.book([MarketFixture.position()], proposals: [
            MarketFixture.close(index: "5", status: .active)
        ])
        XCTAssertTrue(pending.rows.first?.closeIssue?.contains("#5") == true)
        let settled = try MarketFixture.book([MarketFixture.position()])
        XCTAssertNil(settled.rows.first?.closeIssue)
    }
}
