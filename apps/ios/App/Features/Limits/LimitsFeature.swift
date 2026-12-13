import ChainCore
import SwiftUI

struct LimitsFeature: Feature {
    var route: String { "limits" }
    var title: String { "Spending limits" }
    var placement: Placement { .pushed }
    var screenId: String { "limits" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            if let target = data.target {
                GovernanceSurface(page: .limits, nav: nav, target: target, overview: data.overview)
            }
        }
    }
}

struct LimitSections: View {
    let group: VerifiedGovernance
    let mode: IdentityMode
    let canEdit: Bool
    let nav: ShellNavigator
    let lookup: String?
    let refreshing: Bool
    let edit: (PolicyEdit) -> Void
    let verify: (String) -> Void

    @State private var address = ""
    @FocusState private var focused: Bool
    private var key: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var valid: Bool { SendContact.validAddress(key) && key != group.multisig }
    private var ordered: [VerifiedSpendingLimit] {
        group.limits.filter { $0.id == lookup } + group.limits.filter { $0.id != lookup }
    }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text(summary).font(.title2.weight(.semibold)).foregroundStyle(TreasuryStyle.accent)
                    .fixedSize(horizontal: false, vertical: true)
                Text("A spender can move funds without a proposal or time lock. Everyone listed shares one allowance.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            }
            .padding(.vertical, TreasuryStyle.gap)
            .listRowBackground(TreasuryStyle.wash)
            .kitTestId("limits-summary")
            if let note = PolicyAccess.status(group.discovery) {
                Label(note, systemImage: "exclamationmark.triangle")
                    .font(.subheadline.weight(.medium)).fixedSize(horizontal: false, vertical: true)
            }
            if canEdit {
                Button { edit(.addLimit) } label: {
                    Label("New spending limit", systemImage: "plus.circle.fill")
                        .font(.headline).frame(minHeight: TreasuryStyle.target)
                }.kitTestId("limits-add")
            }
        }
        if lookup != nil && !refreshing && !group.limits.contains(where: { $0.id == lookup }) {
            Section {
                Label("That limit account could not be verified for this squadron.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
            }
        }
        ForEach(ordered) { limit in
            LimitCard(
                limit: limit, members: group.account.members, mode: mode, canEdit: canEdit, nav: nav,
                revoke: { edit(.revoke(limit)) }
            )
        }
        Section {
            DisclosureGroup("Verify a limit address") {
                TextField("Spending limit account", text: $address, axis: .vertical)
                    .font(.body.monospaced()).autocorrectionDisabled().textInputAutocapitalization(.never)
                    .focused($focused).frame(minHeight: TreasuryStyle.target)
                    .kitTestId("limits-lookup")
                if !key.isEmpty && !valid {
                    Text("Enter a full Solana account address.").foregroundStyle(TreasuryStyle.muted).font(.footnote)
                }
                Button("Check both providers") { focused = false; verify(key) }
                    .frame(minHeight: TreasuryStyle.target).disabled(!valid || refreshing)
            }
            .frame(minHeight: TreasuryStyle.target)
            Button { nav.open("members") } label: {
                Label("View member access", systemImage: "person.2").frame(minHeight: TreasuryStyle.target)
            }
        } footer: {
            Text("Limits have no expiration date. A recurring allowance refills on the first use after its period, including after a period of inactivity.")
        }
    }

    private var summary: String {
        if group.limits.isEmpty {
            return group.discovery == .complete ? "No spending limits found" : "Spending access unknown"
        }
        return "\(group.limits.count) verified \(group.limits.count == 1 ? "limit" : "limits")"
    }
}

struct LimitCard: View {
    let limit: VerifiedSpendingLimit
    let members: [StoredMember]
    let mode: IdentityMode
    let canEdit: Bool
    let nav: ShellNavigator
    let revoke: () -> Void

    private var unit: String { SendSelection.label(limit.mint) }
    private var participants: [String] { limit.account.members }
    private var outside: Bool { participants.contains { key in !members.contains { $0.key == key } } }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("Vault \(limit.account.vaultIndex) · \(PolicyWording.period(limit.period))")
                    .font(.subheadline.weight(.medium)).foregroundStyle(TreasuryStyle.muted)
                if let remaining = limit.effectiveRemaining {
                    Text("\(limit.display(remaining)) \(unit)").font(.title2.weight(.semibold)).monospacedDigit()
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Remaining from \(limit.display(limit.cap)) \(unit)").font(.subheadline)
                } else {
                    Text("\(limit.display(limit.cap)) \(unit) cap").font(.title2.weight(.semibold)).monospacedDigit()
                    Text("Current allowance unknown. The chain clock could not be verified.").font(.subheadline)
                }
                Text(KitTime.shortKey(limit.id)).font(.caption.monospaced()).foregroundStyle(TreasuryStyle.muted)
            }
            .padding(.vertical, 6)
            .accessibilityElement(children: .combine)
            if let key = mode.key, participants.contains(key), let role = PolicyAccess.role(of: key, mode: mode) {
                Label(role + " · Listed spender", systemImage: "person.crop.circle")
                    .foregroundStyle(TreasuryStyle.accent).font(.subheadline.weight(.medium))
            }
            if outside {
                Label("A spender is outside this squadron. Their spending access is independent of membership.",
                      systemImage: "exclamationmark.triangle").font(.subheadline)
            }
            if limit.decimals == nil {
                Label("Token precision is unverified. Amounts are shown in raw units.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
            }
            SpendingTermsReview(spenders: participants, destinations: limit.account.destinations, members: members)
            timing
            proof
            if canEdit {
                Button("Propose revocation", role: .destructive, action: revoke)
                    .frame(minHeight: TreasuryStyle.target)
            }
        }
    }

    @ViewBuilder private var timing: some View {
        if let reset = limit.resetAfter {
            if limit.refillsOnNextUse == true {
                Label("Ready to refill on next use", systemImage: "arrow.clockwise")
                    .font(.subheadline.weight(.medium)).foregroundStyle(TreasuryStyle.accent)
            } else if limit.refillsOnNextUse == false {
                LabeledContent("Refills after", value: PolicyAccess.timestamp(reset))
            }
        } else if limit.remaining == 0 {
            Text("Allowance exhausted").font(.subheadline)
        }
    }

    private var proof: some View {
        DisclosureGroup("Amounts and account details") {
            ReviewKey("Limit account", limit.id)
            ReviewKey("Vault \(limit.account.vaultIndex)", limit.vault)
            if limit.mint != "SOL" {
                ReviewKey("Mint", limit.mint)
                if let program = limit.tokenProgram { ReviewKey("Token program", program) }
            }
            if let decimals = limit.decimals { LabeledContent("Decimals", value: String(decimals)) }
            ReviewKey("Raw cap", limit.account.amount)
            ReviewKey("Stored remaining in raw units", limit.account.remainingAmount)
            if let effective = limit.effectiveRemaining { ReviewKey("Raw allowance on next use", String(effective)) }
            LabeledContent("Last reset or creation", value: PolicyAccess.timestamp(limit.lastReset))
            if let clock = limit.clock { LabeledContent("Verified chain time", value: PolicyAccess.timestamp(clock)) }
            LabeledContent("Expiration", value: "None")
            if limit.period != .oneTime {
                Text("Unused amounts do not roll over. The stored value updates when the limit is used.")
                    .font(.footnote).foregroundStyle(TreasuryStyle.muted)
            }
            Button {
                nav.open(ActivityFeature(), ["vault": String(limit.account.vaultIndex), "mint": limit.mint])
            } label: {
                Label("View vault activity", systemImage: "clock.arrow.circlepath").frame(minHeight: TreasuryStyle.target)
            }
        }
        .frame(minHeight: TreasuryStyle.target)
    }
}
