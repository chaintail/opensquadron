import ChainCore
import SwiftUI

struct RegistrationReview: View {
    let review: ReviewedSquadronCreation
    let name: String
    let wallet: String
    let edit: () -> Void
    let confirm: () -> Void
    @Environment(\.proposalHandoffAllowed) private var allowed
    @State private var acknowledged = false

    private var request: SquadronCreationRequest { review.request }
    private var proof: SquadronCreationProof { review.proof }
    private var warnings: [String] { RegistrationDraft.warnings(request) }

    var body: some View {
        List {
            Section {
                RegistrationStep(
                    number: 3, title: "Review before signing",
                    detail: "Create one squadron on Solana mainnet. Vault 0 will start empty."
                )
                if !name.isEmpty { LabeledContent("Name on this device", value: name) }
                ReviewKey("Paying wallet · \(wallet)", request.creator)
                Button(action: edit) {
                    Label("Edit details", systemImage: "pencil").frame(minHeight: TreasuryStyle.target)
                }
                .kitTestId("create-edit")
            }
            rules
            roster
            costs
            checks
            authorization
        }
        .treasuryList()
    }

    private var rules: some View {
        Section {
            LabeledContent("Approvals", value: "\(request.threshold) of \(request.members.filter { $0.permissions.canVote }.count) voters")
            LabeledContent("Time lock", value: RegistrationDelay.label(request.timeLock))
            LabeledContent("Rent collector", value: request.returnRentToVault ? "Vault 0" : "Disabled")
            LabeledContent("Rule changes", value: "Member proposals")
        } header: { Text("Rules") }
        footer: { Text("No outside wallet has permission to change members or rules.") }
    }

    private var roster: some View {
        Section {
            ForEach(Array(request.members.enumerated()), id: \.element.key) { index, member in
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text(RegistrationMember.roles(member.permissions))
                        .font(.subheadline.weight(.medium)).foregroundStyle(TreasuryStyle.accent)
                    ReviewKey(member.key == request.creator ? "You" : "Member \(index + 1)", member.key)
                }
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
            }
        } header: { Text("Members · \(request.members.count)") }
    }

    private var costs: some View {
        Section {
            amount("Squads creation fee", review.costs.creationFee)
            amount("Squadron account rent", review.costs.accountRent)
            amount("Network fee", review.costs.networkFee)
            amount("Total from your wallet", review.costs.total).fontWeight(.semibold)
            amount("Wallet balance", review.costs.balance)
            amount("Remaining after creation", review.costs.remaining)
        } header: { Text("Cost to create") }
        footer: {
            Text("The remaining balance includes your wallet’s \(SendAmount.sol(review.costs.walletReserve)) rent reserve. The squadron account’s rent stays on that account.")
        }
    }

    private func amount(_ label: String, _ lamports: UInt64) -> some View {
        LabeledContent(label) {
            Text(SendAmount.sol(lamports)).monospacedDigit()
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.trailing)
        }
        .accessibilityElement(children: .combine)
    }

    private var checks: some View {
        Section {
            Label("Two mainnet providers verified the costs and simulated this creation.", systemImage: "checkmark.shield")
                .foregroundStyle(TreasuryStyle.accent)
                .font(.subheadline.weight(.medium))
            ReviewKey("New squadron", proof.multisig)
            ReviewKey("Vault 0", proof.vault)
            Text("The app used a one-time key to sign for this new address. That key has no permission to move funds or change rules.")
                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            DisclosureGroup("Transaction details") {
                ReviewKey("One-time public key", proof.createKey)
                ReviewKey("Squads v4 program", SquadsPda.programId)
                ReviewKey("Squads fee recipient", review.treasury)
                ForEach(Array(review.blockhash.endpoints.enumerated()), id: \.offset) { index, url in
                    ReviewKey("Provider \(index + 1)", URL(string: url)?.host ?? "Verified provider")
                }
                ReviewKey("Verified slot", String(proof.slot))
                ReviewKey("Last valid block height", String(proof.lastValidBlockHeight))
                ReviewKey("Wallet message SHA-256", proof.messageDigest)
            }
        } header: { Text("Verification") }
    }

    private var authorization: some View {
        Section {
            ForEach(warnings, id: \.self) { RegistrationNotice(text: $0) }
            Toggle("I checked the full wallet addresses, permissions and costs.", isOn: $acknowledged)
                .frame(minHeight: TreasuryStyle.target)
                .kitTestId("create-acknowledge")
            VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                Text("Create this squadron for \(SendAmount.sol(review.costs.total))")
                    .font(.headline)
                Text("After a final check, \(wallet) will ask you to sign.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                HoldToConfirm(
                    .create, object: "a squadron", long: true, done: "Checking transaction",
                    testId: "create-hold", onConfirm: confirm
                )
                .disabled(!allowed || !acknowledged)
            }
            .padding(.vertical, TreasuryStyle.gap)
        } header: { Text("Before signing") }
    }
}
