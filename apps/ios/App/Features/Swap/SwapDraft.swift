import ChainCore
import SwiftUI

/// A change to any field invalidates the entire candidate, including its ALT
/// set. Native SOL and funded wrapped SOL are separate balances.
struct SwapDraft: Equatable {
    var vault: String
    var sell: SwapAsset
    var buy: SwapAsset
    var amount = ""
    var slippage: UInt16 = 50

    init(vault: String = "0", sell: SwapAsset = .usdc) {
        self.vault = vault
        self.sell = sell
        buy = sell.tokenMint == SwapAsset.sol.tokenMint ? .usdc : .sol
    }

    var index: UInt8? {
        guard let raw = UInt8(vault), String(raw) == vault else { return nil }
        return raw
    }

    var destinations: [SwapAsset] { SwapAsset.allCases.filter { $0.tokenMint != sell.tokenMint } }

    mutating func changeSource(_ asset: SwapAsset) {
        guard sell != asset else { return }
        let previous = sell
        sell = asset
        if asset.tokenMint == buy.tokenMint { buy = previous }
        amount = ""
    }

    mutating func reverse() {
        (sell, buy) = (buy, sell)
        amount = ""
    }

    func input(multisig: String, separator: String, available: UInt64) throws -> SwapInput {
        guard let index else { throw VaultProposalError.vault }
        let request = try SwapInput(
            multisig: multisig, vaultIndex: index, sell: sell, buy: buy,
            amount: SendAmount.canonical(amount, separator: separator), slippageBps: slippage
        )
        guard request.amount <= available else { throw VaultProposalError.balance }
        return request
    }

    func matches(_ funds: SwapFunds, multisig: String) -> Bool {
        guard sell == funds.sell, buy == funds.buy, let index,
              let expected = try? SquadsPda.vault(multisig: multisig, index: index) else { return false }
        return funds.vault == expected.address
    }
}

struct SwapTicket: Identifiable, Equatable {
    let id = UUID()
    let request: SwapRequest
    let settings: AppSettings
    let scope: UUID

    @MainActor
    func matches(_ current: CreationEnvironment) -> Bool {
        current.scope == scope && current.settings == settings &&
        current.multisig == request.quote.input.multisig &&
        current.mode.canSign && current.mode.key == request.creator
    }
}

/// Only the current request can publish a quote. Neither a late response nor
/// a timer firing under a review may change the bytes shown to the signer.
@MainActor
final class SwapCandidates: ObservableObject {
    @Published private(set) var quote: SwapQuote?
    @Published private(set) var issue: String?
    @Published private(set) var loading = false
    @Published private(set) var token: UUID?
    @Published var review: SwapTicket?

    func clear() {
        token = nil
        quote = nil
        issue = nil
        loading = false
    }

    func request() {
        guard review == nil else { return }
        clear()
        token = UUID()
    }

    func fetch(_ input: SwapInput, token id: UUID, client: JupiterBuildClient) async {
        guard token == id, review == nil, !loading, !Task.isCancelled else { return }
        loading = true
        defer { if token == id { loading = false } }
        do {
            let result = try await client.quote(input)
            guard token == id, review == nil, !Task.isCancelled else { return }
            guard result.input == input, result.isFresh() else { throw SwapError.expired }
            quote = result
            issue = nil
        } catch {
            guard token == id, review == nil, !Task.isCancelled else { return }
            clear()
            issue = (error as? SwapError)?.localizedDescription ?? SwapError.provider.localizedDescription
        }
    }

    func present(_ input: SwapInput, context: CreationEnvironment, at now: Date = Date()) {
        guard let current = quote, current.input == input, current.isFresh(at: now),
              !loading, review == nil, context.multisig == input.multisig,
              case .wallet(_, let creator) = context.mode else { return }
        token = nil
        review = SwapTicket(
            request: SwapRequest(quote: current, creator: creator), settings: context.settings, scope: context.scope
        )
    }
}
