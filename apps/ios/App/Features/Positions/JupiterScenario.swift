import ChainCore
import SwiftUI

struct JupiterChoices: View {
    @Binding var draft: PositionDraft
    let opening: Bool

    var body: some View {
        Section {
            if opening {
                Menu {
                    ForEach([10, 25, 50, 75, 100], id: \.self) { value in
                        Button("\(value)%") { draft.ratio = value }
                    }
                } label: {
                    JupiterFigure("Share of SOL", draft.ratio == 0 ? "Choose" : "\(draft.ratio)%")
                        .frame(minHeight: TreasuryStyle.target)
                        .contentShape(Rectangle())
                }
                .kitTestId("position-share")
                if draft.ratio > 0 {
                    Stepper(value: $draft.ratio, in: 1...100) {
                        Text("Adjust by 1%").font(.subheadline)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                    .accessibilityValue("\(draft.ratio)%")
                }
                Menu {
                    ForEach(1...6, id: \.self) { steps in
                        Button(PositionDraft.leverageLabel(steps)) { draft.leverageSteps = steps }
                    }
                } label: {
                    JupiterFigure("Target leverage", draft.leverageSteps == 0 ? "Choose" : draft.leverage)
                        .frame(minHeight: TreasuryStyle.target)
                        .contentShape(Rectangle())
                }
                .kitTestId("position-leverage")
            }
            Menu {
                ForEach(opening ? [10, 25, 50] : [10, 25, 50, 100], id: \.self) { value in
                    Button("\(value) basis points") { draft.slippage = UInt16(value) }
                }
            } label: {
                JupiterFigure("Slippage limit", "\(draft.slippage) bps")
                    .frame(minHeight: TreasuryStyle.target)
                    .contentShape(Rectangle())
            }
            .kitTestId("position-slippage")
        } header: {
            Text(opening ? "Hedge terms" : "Close terms")
        } footer: {
            Text(opening
                 ? "100 basis points is 1%. Size rounds to 0.01 SOL and collateral rounds up to 0.5 USDC. Higher leverage brings liquidation closer."
                 : "100 basis points is 1%. The proposal closes the full position at the time of the fill.")
        }
    }
}

struct JupiterScenario: View {
    let plan: JupiterPlan

    var body: some View {
        let result = JupiterExposure(plan)
        Section {
            JupiterFigure("SOL value", result.spotUSD + " USD")
            JupiterFigure("Short value", result.hedgedUSD + " USD")
            JupiterFigure("Share after rounding", result.currentShare + "%")
            JupiterFigure("Net exposure at this price", result.remainingSOL + " SOL")
            if let remaining = result.remainingUSDC {
                JupiterFigure("Available after lock", remaining + " USDC")
            }
            DisclosureGroup("If SOL moves 20%") {
                VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                    Text("SOL falls 20%").font(.headline)
                    JupiterFigure("SOL alone", result.uncoveredDecline + " USD")
                    JupiterFigure("SOL plus short", result.declines + " USD")
                    Divider()
                    Text("SOL rises 20%").font(.headline)
                    JupiterFigure("SOL alone", result.uncoveredRise + " USD")
                    JupiterFigure("SOL plus short", result.rises + " USD")
                    Text("Illustrative change at this mark, including the estimated opening fee. This omits borrowing, closing fees, rent, slippage, collateral price changes and liquidation.")
                        .font(.footnote)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, TreasuryStyle.inset)
                .kitTestId("position-scenario")
            }
        } header: {
            Text("Vault \(plan.desk.target.vaultIndex) · SOL exposure")
        } footer: {
            Text("Only this vault’s native SOL and the new short are counted. Other vaults, wrapped SOL and other venues are outside this estimate.")
        }
    }
}
