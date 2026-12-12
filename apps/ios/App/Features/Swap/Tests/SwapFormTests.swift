import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

private actor DeferredQuote: SwapBuildTransport {
    private var started = false
    private var announce: CheckedContinuation<Void, Never>?
    private var blocked: CheckedContinuation<Void, Never>?

    func fetch(_ url: URL) async throws -> Data {
        started = true
        announce?.resume()
        await withCheckedContinuation { blocked = $0 }
        return try await SwapQuoteFixture(vault: PositionWire.vault).fetch(url)
    }

    func wait() async {
        if !started { await withCheckedContinuation { announce = $0 } }
    }

    func release() { blocked?.resume() }
}

@MainActor
final class SwapFormTests: XCTestCase {
    private let member = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"

    private func input() throws -> SwapInput {
        var draft = SwapDraft()
        draft.amount = "2"
        return try draft.input(multisig: PositionWire.squad, separator: ".", available: 2_000_000)
    }

    func testDeclinedTermsOpenOnlyAnEditableFormWithNoPriorRequestOrSignature() throws {
        let scope = UUID()
        let old = DeclinedSwap(
            origin: "https://swap.example", multisig: PositionWire.squad, creator: member, scope: scope,
            vault: PositionWire.vault, index: 0, sell: .usdc, buy: .sol,
            amount: 9_007_199_254_740_993, output: 34_737_528, minimum: 34_563_840, slippage: 50, route: [.one]
        )
        let local = try XCTUnwrap(DeclinedSwap.read(RouteArgs(old.arguments)))
        XCTAssertEqual(old, local)
        XCTAssertTrue(SwapFeature().links.isEmpty)
        var draft = local.draft
        XCTAssertEqual(try draft.input(multisig: old.multisig, separator: ",", available: .max).amount, old.amount)
        draft.amount = "1.234567"
        XCTAssertEqual(try draft.input(multisig: old.multisig, separator: ".", available: .max).amount, 1_234_567)
        XCTAssertEqual(local.amount, old.amount)
        for (key, value) in [
            ("raw", "1.2"), ("vault", "1"), ("address", member), ("signature", "unexpected"),
            ("venues", "unknown"), ("minimum", "1"), ("declined", "https://swap.example/elsewhere")
        ] {
            var args = old.arguments
            args[key] = value
            XCTAssertNil(DeclinedSwap.read(RouteArgs(args)))
        }
        func environment(_ id: UUID, _ mode: IdentityMode) -> CreationEnvironment {
            CreationEnvironment(scope: id, multisig: PositionWire.squad, mode: mode, settings: AppSettings(), transport: nil)
        }
        XCTAssertTrue(local.matches(environment(scope, .wallet(.phantom, member))))
        XCTAssertFalse(local.matches(environment(UUID(), .wallet(.phantom, member))))
        XCTAssertFalse(local.matches(environment(scope, .watch(member))))
        XCTAssertFalse(local.matches(environment(scope, .wallet(.phantom, PositionWire.vault))))
    }

    func testUnsupportedSiteToleranceRequiresASeparateChoice() throws {
        let old = DeclinedSwap(
            origin: "https://swap.example", multisig: PositionWire.squad, creator: member, scope: UUID(),
            vault: PositionWire.vault, index: 0, sell: .usdc, buy: .sol,
            amount: 2_000_000, output: 10_000, minimum: 9_975, slippage: 25, route: [.one]
        )
        var local = try XCTUnwrap(DeclinedSwap.read(RouteArgs(old.arguments))).draft
        XCTAssertEqual(local.slippage, 0)
        XCTAssertThrowsError(try local.input(multisig: old.multisig, separator: ".", available: .max))
        local.slippage = 10
        XCTAssertEqual(try local.input(multisig: old.multisig, separator: ".", available: .max).slippageBps, 10)
    }

    func testExactVaultPairAmountAndToleranceBoundaries() throws {
        var draft = SwapDraft()
        draft.amount = "2,000001"
        func parse() throws -> SwapInput {
            try draft.input(multisig: PositionWire.squad, separator: ",", available: 2_000_001)
        }
        XCTAssertEqual(try parse().vault, PositionWire.vault)
        XCTAssertEqual(try parse().amount, 2_000_001)
        for bad in ["2,000002", "2.0000000", " 2", "1e3", "0", "-1", "00.01"] {
            draft.amount = bad
            XCTAssertThrowsError(try parse())
        }
        draft.amount = "2"
        for invalid in ["-1", "00", "", "256", " 0"] {
            draft.vault = invalid
            XCTAssertThrowsError(try parse())
        }
        draft.vault = "255"
        for bps in [10, 50, 100, 200] as [UInt16] {
            draft.slippage = bps
            XCTAssertEqual(try parse().slippageBps, bps)
        }
        draft.slippage = 51
        XCTAssertThrowsError(try parse())
        draft.reverse()
        XCTAssertEqual(draft.sell, .sol)
        XCTAssertEqual(draft.buy, .usdc)
        XCTAssertTrue(draft.amount.isEmpty)
        XCTAssertFalse(draft.destinations.contains(.wrapped))
        draft.changeSource(.usdc)
        XCTAssertEqual(draft.buy, .sol)
        draft.changeSource(.wrapped)
        XCTAssertEqual(draft.buy, .usdc)
        XCTAssertFalse(draft.destinations.contains(.sol))
    }

    func testLateQuoteCannotReplaceAnEditedAmountOrRestartTheTimer() async throws {
        let expected = try input()
        let transport = DeferredQuote()
        let model = SwapCandidates()
        model.request()
        let token = try XCTUnwrap(model.token)
        let task = Task {
            await model.fetch(expected, token: token, client: JupiterBuildClient(transport: transport))
        }
        await transport.wait()
        model.clear()
        model.request()
        let newToken = model.token
        await transport.release()
        await task.value
        XCTAssertNil(model.quote)
        XCTAssertFalse(model.loading)
        XCTAssertEqual(model.token, newToken)
        XCTAssertNotEqual(newToken, token)
    }

    func testQuoteBindsToUserSelectionWalletSettingsAndExactThirtySecondBoundary() async throws {
        let expected = try input()
        let model = SwapCandidates()
        model.request()
        let client = JupiterBuildClient(transport: SwapQuoteFixture(vault: expected.vault))
        await model.fetch(expected, token: try XCTUnwrap(model.token), client: client)
        let quote = try XCTUnwrap(model.quote)
        let scope = UUID()
        func environment(_ mode: IdentityMode, _ settings: AppSettings = AppSettings()) -> CreationEnvironment {
            CreationEnvironment(scope: scope, multisig: PositionWire.squad, mode: mode, settings: settings, transport: nil)
        }
        let live = environment(.wallet(.phantom, member))
        model.present(expected, context: environment(.watch(member)))
        XCTAssertNil(model.review)
        model.present(expected, context: live, at: quote.started.addingTimeInterval(30))
        XCTAssertNil(model.review)
        let different = try SwapInput(
            multisig: PositionWire.squad, vaultIndex: 0, sell: .usdc, buy: .sol, amount: "2", slippageBps: 10
        )
        model.present(different, context: live)
        XCTAssertNil(model.review)
        model.present(expected, context: live)
        let ticket = try XCTUnwrap(model.review)
        XCTAssertEqual(ticket.request.quote, quote)
        XCTAssertTrue(ticket.matches(live))
        XCTAssertFalse(ticket.matches(environment(.watch(member))))
        XCTAssertFalse(ticket.matches(environment(.wallet(.phantom, PositionWire.vault))))
        XCTAssertFalse(ticket.matches(environment(.wallet(.phantom, member), AppSettings(serverUrl: "https://other.example"))))
        model.request()
        XCTAssertNil(model.token)
        XCTAssertEqual(model.review, ticket)
        XCTAssertEqual(quote.swap.minimum, 34_563_840)
    }
}
