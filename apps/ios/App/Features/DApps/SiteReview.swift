import ChainCore
import SwiftUI

@MainActor
struct SitePermissions: View {
    @ObservedObject var browser: BrowserSession
    let request: BrowserPrompt?
    @Environment(\.proposalHandoffAllowed) private var allowed

    private var title: String {
        if request != nil { return "Connect Vault \(browser.scope.vault.index)?" }
        return browser.connected ? "Connected vault" : "Site permissions"
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                SiteHeading(title: title, origin: request?.origin ?? browser.origin)
                SiteVault(scope: browser.scope)
                VStack(alignment: .leading, spacing: 14) {
                    Label("A connected site sees your vault address and public balances.", systemImage: "eye")
                    if browser.canPropose {
                        Label("It can request up to four payments in one proposal or a supported Jupiter swap.", systemImage: "doc.text")
                    } else {
                        Label("View only. A member with permission to propose can review requests.", systemImage: "person")
                    }
                    Label("Only the squadron controls the funds. A website can’t sign, vote or execute.", systemImage: "lock")
                }
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
                Text("Closing or reloading this page ends the connection. Leaving the app also disconnects it, except during your wallet confirmation.")
                    .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                if let request {
                    Button { browser.allow(request) } label: {
                        Text("Connect this vault").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.borderedProminent).tint(TreasuryStyle.solid)
                    .disabled(!allowed || !browser.current(request)).accessibilityIdentifier("apps-connect")
                    Button("Cancel") { browser.cancel(request.id) }.frame(maxWidth: .infinity, minHeight: 44)
                } else {
                    if browser.connected {
                        Button(role: .destructive) {
                            browser.disconnect()
                            browser.showingDetails = false
                        } label: {
                            Text("Disconnect vault").frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .buttonStyle(.bordered)
                    } else {
                        Text("This site is disconnected. Choose OpenSquadron in its wallet menu to request a connection.")
                            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    }
                    Button("Done") { browser.showingDetails = false }.frame(maxWidth: .infinity, minHeight: 44)
                }
            }
            .padding(.horizontal, 22).padding(.vertical, 28)
        }
        .background(TreasuryStyle.paper)
        .presentationDragIndicator(.visible)
    }
}

private struct SiteHeading: View {
    let title: String
    let origin: String

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Label("OpenSquadron", systemImage: "building.columns").font(.headline).foregroundStyle(TreasuryStyle.accent)
            Text(title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Text(origin).font(.headline).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct SiteVault: View {
    let scope: BrowserScope

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ReviewKey("Vault \(scope.vault.index) · Solana Mainnet", scope.vault.address)
            DisclosureGroup("Squadron and wallet") {
                ReviewKey("Squadron", scope.vault.multisig)
                if case let .wallet(wallet, creator) = scope.mode {
                    ReviewKey("\(wallet.displayName) · Personal wallet", creator)
                }
            }
            .font(.subheadline.weight(.medium))
            .frame(minHeight: 44)
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: 16))
    }
}

@MainActor
struct SiteProposalPreview: View {
    @ObservedObject var browser: BrowserSession
    let item: BrowserPrompt
    let request: WebsiteRequest
    @Environment(\.proposalHandoffAllowed) private var allowed
    @State private var reviewing = false

    var body: some View {
        if reviewing {
            NativeProposalReview(
                website: request, source: item.origin,
                walletHandoff: { browser.walletHandoff(item, inFlight: $0, unlocked: allowed) },
                isCurrent: { browser.current(item) },
                onResult: resolve
            )
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    SiteHeading(title: "Website request", origin: item.origin)
                    SiteVault(scope: browser.scope)
                    action
                    WebsiteRequestDetails(request: request)
                    Text("Your wallet signs a proposal to the squadron. The website never receives a signature. Members vote and execute separately.")
                        .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    Button {
                        guard allowed, browser.current(item) else { browser.cancel(item.id); return }
                        reviewing = true
                    } label: {
                        Text("Verify and review").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .disabled(!allowed || !browser.current(item))
                    .buttonStyle(.borderedProminent).tint(TreasuryStyle.solid)
                    .accessibilityIdentifier("apps-review")
                    if case .swap = request.action {
                        Button("Decline and start a separate swap") {
                            browser.reject(item, message: "You chose to start a new swap with a fresh quote.")
                        }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(!allowed || !browser.current(item))
                    }
                    Button("Cancel request") { browser.cancel(item.id) }
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .padding(.horizontal, 22).padding(.vertical, 28)
            }
            .background(TreasuryStyle.paper)
            .presentationDragIndicator(.visible)
        }
    }

    @ViewBuilder private var action: some View {
        switch request.action {
        case .swap(let swap):
            WebsiteTerms(
                sell: swap.sell, buy: swap.buy, amount: swap.amount, output: swap.quoted,
                minimum: swap.minimum, slippage: swap.slippageBps, venues: swap.venues
            )
            Text("We’ll request a fresh Jupiter quote for this vault, check the route and simulate the swap before your wallet opens.")
                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
        case .payments(let list):
            SitePaymentRows(summary: list, review: nil)
        case .transfer(let transfer):
            VStack(alignment: .leading, spacing: 12) {
                Text("Send \(transfer.amount.value) \(transfer.asset.symbol ?? "tokens")")
                    .font(.title3.bold()).accessibilityAddTraits(.isHeader)
                ReviewKey("Asset", transfer.asset.mint.value)
                ReviewKey("From account", transfer.from.value)
                ReviewKey("Destination account", transfer.to.value)
            }
        }
    }

    private func resolve(_ result: NativeProposalOutcome) {
        switch result {
        case .submitted(_, let index, let proposal):
            browser.complete(item, index: index, proposal: proposal, confirmed: true)
        case .pending(_, let index, let proposal):
            browser.complete(item, index: index, proposal: proposal, confirmed: false)
        case .cancelled: browser.cancel(item.id)
        case .failed(let message): browser.reject(item, message: message)
        }
    }
}

private struct WebsiteTerms: View {
    let sell: SwapAsset
    let buy: SwapAsset
    let amount: UInt64
    let output: UInt64
    let minimum: UInt64
    let slippage: UInt16
    let venues: [SwapVenue]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Swap \(sell.text(amount)) \(sell.rawValue) for \(buy.rawValue)")
                .font(.title3.bold()).accessibilityAddTraits(.isHeader)
            ReviewKey("Site quote", "\(buy.text(output)) \(buy.rawValue)")
            ReviewKey("Minimum received", "\(buy.text(minimum)) \(buy.rawValue)")
            ReviewKey("Maximum slippage", SwapCopy.percent(slippage))
            ReviewKey("Route", venues.map(\.label).joined(separator: " → "))
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: 16))
    }
}

struct SeparateSwapOffer: View {
    let offer: BrowserDecline
    let cancel: () -> Void
    let start: () -> Void
    @Environment(\.proposalHandoffAllowed) private var allowed

    var body: some View {
        let terms = offer.terms
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                SiteHeading(title: "Site request declined", origin: terms.origin)
                Text(offer.message).font(.subheadline)
                if let units = offer.unitLimit { ReviewKey("Requested compute units", String(units)) }
                if let price = offer.unitPrice { ReviewKey("Requested micro-lamports per unit", String(price)) }
                Label("Vault \(terms.index) disconnected", systemImage: "lock")
                    .font(.subheadline.weight(.medium)).foregroundStyle(TreasuryStyle.accent)
                WebsiteTerms(
                    sell: terms.sell, buy: terms.buy, amount: terms.amount, output: terms.output,
                    minimum: terms.minimum, slippage: terms.slippage, venues: terms.route
                )
                Text("You can close the site and edit a new swap in OpenSquadron. Check the new quote and minimum before proposing. The site won’t receive a result.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                Button(action: start) {
                    Text("Edit a new swap").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.borderedProminent).tint(TreasuryStyle.solid)
                .disabled(!allowed).accessibilityIdentifier("apps-edit-swap")
                Button("Return to site", action: cancel).frame(maxWidth: .infinity, minHeight: 44)
            }
            .padding(20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
