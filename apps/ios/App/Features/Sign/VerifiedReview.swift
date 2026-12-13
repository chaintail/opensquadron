import ChainCore
import SwiftUI

struct VerifiedReview: View {
    let read: VerifiedSigningRead
    let signer: SignWalletIdentity?

    var body: some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            Label("Verified on two endpoints", systemImage: "checkmark.shield.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(TreasuryStyle.accent)
            Text("\(read.approved.count) of \(read.threshold) approvals  ·  Slot \(String(read.slot))")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(TreasuryStyle.muted)
            Divider()
            if let signer { ReviewKey("Signer · \(signer.walletName)", signer.publicKey) }
            ReviewKey("Squadron", read.multisig)
            if let address = read.vaultAddress, let index = read.vaultIndex {
                ReviewKey("Vault \(index)", address)
            }
            DisclosureGroup("Verification details") {
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    ForEach(Array(read.endpoints.enumerated()), id: \.offset) { index, endpoint in
                        ReviewKey("Endpoint \(index + 1)", URL(string: endpoint)?.host ?? "Verified endpoint")
                    }
                    ReviewKey("Proposal data hash", read.payloadHashHex)
                    if let state = read.verifiedState {
                        ReviewKey("Proposal account", state.proposalPda)
                        ReviewKey("Transaction account", state.transactionPda)
                        ForEach(Array(state.resolvedInstructions.enumerated()), id: \.offset) { index, instruction in
                            ReviewKey("Program \(index + 1)", instruction.programId)
                            ReviewKey("Instruction bytes", instruction.dataHex)
                            if read.paymentReview != nil {
                                ForEach(Array(instruction.accounts.enumerated()), id: \.offset) { row, key in
                                    ReviewKey("Account \(row + 1) · \(key.isWritable ? "writable" : "read only")\(key.isSigner ? " · signer" : "")",
                                              key.pubkey)
                                }
                            }
                        }
                    }
                }
                .padding(.vertical, TreasuryStyle.gap)
            }
            .font(.subheadline.weight(.medium))
            .frame(minHeight: TreasuryStyle.target)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(TreasuryStyle.inset)
        .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius, style: .continuous))
        .kitTestId("s11-verification")
    }
}

struct ReviewKey: View {
    let title: String
    let value: String

    init(_ title: String, _ value: String) {
        self.title = title
        self.value = value
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(TreasuryStyle.muted)
            Text(value)
                .font(.footnote.monospaced())
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// Shared by the proposal and signing screens. Never infer a recipient from
/// the wallet that proposed a configuration or paid the original account rent.
struct RentCollectionChange: Equatable {
    let before: String
    let after: String
    let effect: String

    init(_ change: DecodedActionConfig) {
        func recipient(_ value: String) -> String {
            if value == ConfigDecoder.disabledRentCollection { return value }
            return (try? Base58.decodePublicKey(value)) == nil ? "Unverified collector" : value
        }
        before = recipient(change.before)
        after = recipient(change.after)
        if after == ConfigDecoder.disabledRentCollection {
            effect = "Rent for proposal and transaction accounts cannot be reclaimed until a collector is set."
        } else if after == change.after, (try? Base58.decodePublicKey(after)) != nil {
            effect = "Closed proposal and transaction accounts can return rent to this address, including accounts created earlier."
        } else {
            effect = "The next rent collector could not be verified."
        }
    }
}

struct RentCollectionReview: View {
    let change: DecodedActionConfig

    var body: some View {
        let review = RentCollectionChange(change)
        ReviewKey("Current collector", review.before)
        ReviewKey("After execution", review.after)
        Text(review.effect).font(.subheadline).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct ExactActionReview: View {
    let action: DecodedAction

    @ViewBuilder var body: some View {
        switch action {
        case .transfer(let item):
            ReviewKey(item.asset.mint.value == "SOL" ? "Destination" : "Destination token account", item.to.value)
            ReviewKey("Source account", item.from.value)
            if item.asset.mint.value != "SOL" { ReviewKey("Mint", item.asset.mint.value) }
        case .swap(let item):
            ReviewKey("Route", item.route)
            ReviewKey("Sell", "\(item.sellAmount.value) \(item.sell.symbol ?? "") · \(item.sell.mint.value)")
            ReviewKey("Minimum received", "\(item.minBuyAmount.value) \(item.buy.symbol ?? "") · \(item.buy.mint.value)")
        case .perpOpen(let item):
            ReviewKey("Position account", item.account.value)
            ReviewKey("Limit price", item.limitPrice.value)
        case .perpClose(let item):
            ReviewKey("Position account", item.account.value)
            ReviewKey("Limit price", item.limitPrice.value)
        case .perpCollateral(let item):
            ReviewKey("Position account", item.account.value)
            ReviewKey("Collateral", "\(item.amount.value) · \(item.asset.mint.value)")
        default:
            EmptyView()
        }
    }
}
