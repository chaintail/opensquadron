import ChainCore
import SwiftUI

/// This is a one-way copy of display terms. It carries no transaction,
/// lookup contents, signature, wallet grant or website callback.
struct DeclinedSwap: Equatable {
    let origin: String
    let multisig: String
    let creator: String
    let scope: UUID
    let vault: String
    let index: UInt8
    let sell: SwapAsset
    let buy: SwapAsset
    let amount: UInt64
    let output: UInt64
    let minimum: UInt64
    let slippage: UInt16
    let route: [SwapVenue]

    static func start(_ request: WebsiteRequest, origin: String, context: CreationEnvironment) -> Self? {
        guard case .swap(let swap) = request.action, context.mode.canSign,
              context.mode.key == request.creator, context.multisig == request.multisig,
              CreationIntent.website(request, source: origin).origin == origin else { return nil }
        return Self(
            origin: origin, multisig: request.multisig, creator: request.creator, scope: context.scope,
            vault: swap.vault, index: request.vaultIndex, sell: swap.sell, buy: swap.buy, amount: swap.amount,
            output: swap.quoted, minimum: swap.minimum, slippage: swap.slippageBps, route: swap.venues
        )
    }

    /// Local shell arguments only. SwapFeature exposes no URL patterns.
    var arguments: [String: String] {
        [
            "declined": origin, "multisig": multisig, "creator": creator, "scope": scope.uuidString,
            "address": vault, "vault": String(index), "mint": sell.mint, "receive": buy.mint,
            "raw": String(amount), "quoted": String(output), "minimum": String(minimum),
            "tolerance": String(slippage), "venues": route.map(\.rawValue).joined(separator: "|")
        ]
    }

    static func read(_ args: RouteArgs) -> Self? {
        let origin = args["declined"]
        guard origin.hasPrefix("https://"), let url = URLComponents(string: origin),
              let host = url.host, origin == "https://" + host.lowercased(), host.utf8.count <= 253,
              host.contains("."), !host.contains("xn--"),
              host.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46 }),
              let scope = UUID(uuidString: args["scope"]), let index = UInt8(args["vault"]),
              let sell = SwapAsset.allCases.first(where: { $0.mint == args["mint"] }),
              let buy = SwapAsset.allCases.first(where: { $0.mint == args["receive"] }),
              sell.tokenMint != buy.tokenMint, let amount = UInt64(args["raw"]), amount > 0,
              let output = UInt64(args["quoted"]), let minimum = UInt64(args["minimum"]),
              let tolerance = UInt16(args["tolerance"]), (1...200).contains(tolerance),
              (try? JupiterSwap.floor(output, bps: tolerance)) == minimum,
              (try? Base58.decodePublicKey(args["creator"])) != nil,
              (try? SquadsPda.vault(multisig: args["multisig"], index: index).address) == args["address"]
        else { return nil }
        let venues = args["venues"].split(separator: "|").compactMap { SwapVenue(rawValue: String($0)) }
        guard (1...2).contains(venues.count), Set(venues.map(\.pool)).count == venues.count else { return nil }
        var asset = sell
        for venue in venues {
            guard let next = try? venue.output(for: asset) else { return nil }
            asset = next
        }
        guard asset.tokenMint == buy.tokenMint else { return nil }
        let value = Self(
            origin: origin, multisig: args["multisig"], creator: args["creator"], scope: scope,
            vault: args["address"], index: index, sell: sell, buy: buy, amount: amount, output: output,
            minimum: minimum, slippage: tolerance, route: venues
        )
        return value.arguments == args.values ? value : nil
    }

    func matches(_ context: CreationEnvironment) -> Bool {
        context.scope == scope && context.multisig == multisig && context.mode.canSign && context.mode.key == creator
    }

    var draft: SwapDraft {
        var fields = SwapDraft(vault: String(index), sell: sell)
        fields.buy = buy
        fields.amount = sell.text(amount)
        fields.slippage = SwapInput.slippageChoices.contains(slippage) ? slippage : 0
        return fields
    }
}

struct DeclinedSwapSection: View {
    let terms: DeclinedSwap

    var body: some View {
        Section {
            Label("New swap", systemImage: "arrow.left.arrow.right")
                .font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Text("The website request was declined and the vault disconnected. Edit this separate swap and get a fresh quote.")
                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            ReviewKey("Disconnected site", terms.origin)
            DisclosureGroup("Compare website terms") {
                ReviewKey("Vault \(terms.index)", terms.vault)
                ReviewKey("Sell", terms.sell.text(terms.amount) + " " + terms.sell.rawValue)
                ReviewKey("Website quote", terms.buy.text(terms.output) + " " + terms.buy.rawValue)
                ReviewKey("Website minimum", terms.buy.text(terms.minimum) + " " + terms.buy.rawValue)
                ReviewKey("Route", terms.route.map(\.label).joined(separator: " → "))
                ReviewKey("Slippage", SwapCopy.percent(terms.slippage))
            }
            .frame(minHeight: TreasuryStyle.target)
        }
        .kitTestId("apps-new-swap")
    }
}
