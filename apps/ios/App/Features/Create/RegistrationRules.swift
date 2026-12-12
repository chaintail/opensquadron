import ChainCore
import SwiftUI

struct RegistrationRules: View {
    @Binding var draft: RegistrationDraft
    let notice: String?
    let previous: () -> Void
    let proceed: (SquadronCreationRequest) -> Void
    @FocusState private var entering: Bool

    private var issue: String? {
        do { _ = try draft.request(); return nil }
        catch { return error.localizedDescription }
    }

    var body: some View {
        List {
            Section {
                RegistrationStep(
                    number: 2, title: "Set the rules",
                    detail: "Members control this squadron. Changing its rules later takes a proposal and enough votes."
                )
                if let notice { RegistrationNotice(text: notice) }
                Button(action: previous) {
                    Label("Edit members and roles", systemImage: "person.2")
                        .frame(minHeight: TreasuryStyle.target)
                }
            }
            Section {
                Menu {
                    Button("Use a majority (\(draft.majority))") { draft.threshold = nil }
                    ForEach(1...max(1, draft.voters), id: \.self) { count in
                        Button("\(count) of \(draft.voters)") { draft.threshold = count }
                    }
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("\(draft.approvals) of \(draft.voters) voters")
                                .font(.title2.bold()).monospacedDigit()
                            Text(draft.threshold == nil ? "Majority" : "Custom threshold")
                                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                        }
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").accessibilityHidden(true)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                }
                .accessibilityHint("Choose the number of votes needed to approve a proposal.")
                .kitTestId("create-threshold")
                if draft.approvals <= draft.voters {
                    Text(thresholdExplanation)
                        .font(.subheadline)
                        .foregroundStyle(TreasuryStyle.muted)
                }
            } header: { Text("Approvals required") }
            Section {
                Picker("After approval", selection: $draft.delay) {
                    ForEach(RegistrationDelay.allCases, id: \.self) { value in
                        Text(value.rawValue).tag(value)
                    }
                }
                .kitTestId("create-delay")
                if draft.delay == .custom {
                    TextField("Delay in seconds", text: $draft.seconds)
                        .keyboardType(.numberPad)
                        .focused($entering)
                        .frame(minHeight: TreasuryStyle.target)
                        .kitTestId("create-custom-seconds")
                }
            } header: { Text("Time lock") }
            footer: {
                Text(draft.delay == .off
                     ? "An executor can act as soon as enough people approve."
                     : "Executors must wait after approval. Use up to 90 days to allow time for a cancellation vote.")
            }
            Section {
                Toggle(isOn: $draft.returnRentToVault) {
                    Label("Return rent to Vault 0", systemImage: "banknote")
                        .frame(minHeight: TreasuryStyle.target)
                }
                .kitTestId("create-rent")
            } header: { Text("Rent collector") }
            footer: {
                Text(draft.returnRentToVault
                     ? "Closing eligible transaction and proposal accounts returns their rent to the team’s first vault."
                     : "Rent reclamation stays disabled until the team sets a collector.")
            }
            Section {
                if let issue { RegistrationNotice(text: issue) }
                RegistrationButton(title: "Check costs and review", symbol: "checkmark.shield") {
                    entering = false
                    if let request = try? draft.request() { proceed(request) }
                }
                .disabled(issue != nil)
                .kitTestId("create-review")
            } footer: { Text("Checks use two mainnet providers. You’ll sign only after reviewing the results.") }
        }
        .treasuryList()
        .scrollDismissesKeyboard(.interactively)
    }

    private var thresholdExplanation: String {
        if draft.approvals == 1 { return "A single voter can approve a proposal." }
        let spare = draft.voters - draft.approvals
        if spare == 0 { return "All voters must approve. One unavailable wallet can prevent approval." }
        return "Approval is possible with \(spare) \(spare == 1 ? "voter" : "voters") unavailable."
    }
}
