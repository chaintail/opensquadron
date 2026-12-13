import ChainCore
import SwiftUI

/// Repeat the exact USD6 terms in the plan, creation review and stored order.
struct JupiterFigure: View {
    let title: String
    let amount: String

    init(_ title: String, _ amount: String) {
        self.title = title
        self.amount = amount
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: TreasuryStyle.inset) {
                Text(title).fixedSize().foregroundStyle(TreasuryStyle.muted)
                Spacer(minLength: 0)
                Text(amount).monospacedDigit().fixedSize()
            }
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text(title).foregroundStyle(TreasuryStyle.muted)
                Text(amount).monospacedDigit()
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        .font(.subheadline)
    }
}

struct JupiterTermsSummary: View {
    let desk: JupiterDesk
    let economics: JupiterEconomics
    let maximumPrice: Bool
    let limit: String

    var body: some View {
        let target = desk.target
        VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
            Text(target.opening ? "Open SOL short" : "Close entire \(target.symbol) \(target.side == .long ? "long" : "short")")
                .font(.headline)
            JupiterFigure("Position value", economics.notionalUSD + " USD")
            JupiterFigure(target.opening ? "Estimated exposure" : "Size at entry", economics.sizeBase + " " + target.symbol)
            JupiterFigure(target.opening ? "USDC to lock" : "Collateral",
                          economics.collateralUSD + (target.opening ? " USDC" : " USD"))
            JupiterFigure("Reference price", desk.mark + " USD")
            JupiterFigure(maximumPrice ? "Maximum price" : "Minimum price", limit + " USD")
                .fontWeight(.semibold)
            Text(target.opening
                 ? "The USD amount and price floor are fixed. The amount of SOL hedged depends on the fill price."
                 : "The keeper can fill only within this price limit. The position size and proceeds can change before a fill.")
                .font(.footnote).foregroundStyle(TreasuryStyle.muted)
            Divider()
            if !target.opening {
                JupiterFigure("Entry price", economics.entryPrice + " USD")
                JupiterFigure("Unrealized P&L", economics.pnlUSD + " USD")
                JupiterFigure("Borrowing accrued", economics.accruedUSD + " USD")
            }
            JupiterFigure(target.opening ? "Estimated opening fee" : "Estimated closing fee", economics.tradingFeeUSD + " USD")
            JupiterFigure(target.opening ? "Estimated equity after fee" : "Estimated close value",
                          economics.afterFeeUSD + " USD").fontWeight(.semibold)
            if target.opening {
                JupiterFigure("Annual borrowing rate", economics.borrowingAPR + "%")
                JupiterFigure("One year at this rate", economics.yearlyBorrowUSD + " USD")
                JupiterFigure("Estimated liquidation price", economics.estimatedLiquidation + " USD")
            }
            JupiterFigure("Backing price · \(target.collateralUnit)", desk.collateralPrice + " USD")
            if desk.minimumInterestBps > 0 {
                Text("Jupiter may apply minimum interest of \(desk.minimumInterestBps) basis points after \(desk.graceSeconds) seconds.")
                    .font(.footnote)
            }
            Text("The oracle price, fees and proceeds are estimates. Borrowing rates can change.")
                .font(.footnote).foregroundStyle(TreasuryStyle.muted)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct JupiterSimulationDetails: View {
    let desk: JupiterDesk
    let rent: JupiterRent
    let request: String
    let escrow: String

    var body: some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
            JupiterFigure("Vault rent at execution", SendAmount.sol(rent.total))
                .fontWeight(.semibold)
            JupiterFigure("Request account", SendAmount.sol(rent.request))
            JupiterFigure("Escrow account", SendAmount.sol(rent.token))
            if rent.createsPosition { JupiterFigure("Position account", SendAmount.sol(rent.position)) }
            if rent.createsDestination { JupiterFigure("New receiving account", SendAmount.sol(rent.token)) }
            if desk.vaultLamports >= rent.total {
                JupiterFigure("Vault after rent", SendAmount.sol(desk.vaultLamports - rent.total))
            }
            Text("Execution queues a market request for up to \(desk.lifetime) seconds. After that, a refund or cancellation may still be pending. Check Positions before proposing again.")
                .font(.subheadline)
            DisclosureGroup("Affected accounts") {
                VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                    ReviewKey("Vault \(desk.target.vaultIndex)", desk.target.vault)
                    ReviewKey("Position", desk.target.account)
                    ReviewKey(desk.target.opening ? "Collateral source" : "Receiving account", desk.tokenAccount)
                    ReviewKey("Collateral mint · \(desk.target.collateralUnit)", desk.collateralMint)
                    ReviewKey("Jupiter request", request)
                    ReviewKey("Escrow", escrow)
                }.padding(.vertical, TreasuryStyle.gap)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct JupiterReviewDetails: View {
    let review: ReviewedJupiterProposal

    var body: some View {
        let plan = review.request.plan
        Section("Jupiter · Vault \(plan.desk.target.vaultIndex)") {
            if plan.desk.target.opening {
                JupiterFigure("Share of vault SOL", "\(plan.ratio)%")
                JupiterFigure("Target leverage", plan.leverage + "×")
            }
            JupiterFigure("Slippage", "\(plan.slippageBps) basis points")
            JupiterTermsSummary(desk: plan.desk, economics: plan.economics, maximumPrice: plan.maximumPrice, limit: plan.limitPrice)
            JupiterFigure("Rechecked mark", review.checked.mark + " USD")
            JupiterSourceAge(desk: review.checked)
        }
        Section("Simulated execution") {
            JupiterSimulationDetails(desk: review.checked, rent: review.rent, request: review.requestAddress, escrow: review.escrow)
        }
    }
}

struct JupiterSourceAge: View {
    let desk: JupiterDesk

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let time = Int64(context.date.timeIntervalSince1970 * 1_000)
            let seconds = max(0, time - desk.sourceAt) / 1_000
            let fresh = desk.hasFreshMarks(now: time)
            Label(fresh ? "Oldest Jupiter price · \(seconds)s ago" : "Oracle snapshot · \(seconds)s old. A fresh price is required before signing.",
                  systemImage: fresh ? "checkmark.shield" : "clock")
                .font(.footnote).foregroundStyle(fresh ? TreasuryStyle.accent : TreasuryStyle.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
