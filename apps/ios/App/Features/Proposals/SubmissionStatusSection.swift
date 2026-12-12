import SwiftUI

/// Saved transactions stay visible even outside the most recent proposals or during a read failure.
struct SubmissionStatusSection: View {
    @ObservedObject var store: ProposalsStore
    var index: String? = nil
    var nav: ShellNavigator? = nil

    var body: some View {
        let rows = store.submissions.filter { index == nil || $0.record.index == index }
        if !rows.isEmpty {
            Section("Recent submissions") {
                ForEach(rows) { row in
                    VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                        Text("#\(row.record.index)  ·  \(row.record.action.placard)")
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                        Label(title(row.state), systemImage: icon(row.state))
                            .font(.headline)
                            .foregroundStyle(row.state == .confirmed ? TreasuryStyle.accent : Color.primary)
                            .fixedSize(horizontal: false, vertical: true)
                        if row.state == .pending || row.state == .interrupted {
                            Text(row.state == .pending
                                 ? "This transaction may still land. Check both endpoints before trying again."
                                 : "No transaction was sent. Dismiss this request to start a new review.")
                                .font(.subheadline)
                                .foregroundStyle(TreasuryStyle.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let signature = row.record.signature {
                            Text(signature)
                                .font(.caption.monospaced())
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityLabel("Transaction signature \(signature)")
                        }
                        KitFlow(spacing: TreasuryStyle.inset, rowSpacing: TreasuryStyle.gap) {
                            if row.state == .pending || row.state == .checking {
                                Button("Check status") { Task { await store.resumePending() } }
                                    .disabled(row.state == .checking)
                                    .frame(minHeight: TreasuryStyle.target)
                                    .kitTestId("proposal-status-check-\(row.record.index)")
                            } else {
                                Button("Dismiss") { store.dismissSubmission(row) }
                                    .frame(minHeight: TreasuryStyle.target)
                            }
                            if let nav, index == nil {
                                Button("View proposal") {
                                    nav.open("proposal/\(row.record.multisig)/\(row.record.index)")
                                }
                                .frame(minHeight: TreasuryStyle.target)
                            }
                        }
                        .buttonStyle(.borderless)
                        .font(.subheadline.weight(.semibold))
                    }
                    .padding(.top, TreasuryStyle.gap)
                    .listRowBackground(TreasuryStyle.raised)
                    .kitTestId("proposal-status-\(row.record.index)")
                }
            }
        }
    }

    private func title(_ state: SubmissionStatus.State) -> String {
        switch state {
        case .checking: return "Checking both endpoints"
        case .pending: return "Confirmation pending"
        case .interrupted: return "Wallet review interrupted"
        case .confirmed: return "Confirmed on chain"
        case .failed: return "Transaction failed"
        case .expired: return "Transaction expired"
        }
    }

    private func icon(_ state: SubmissionStatus.State) -> String {
        switch state {
        case .checking, .pending: return "clock"
        case .interrupted: return "arrow.counterclockwise"
        case .confirmed: return "checkmark.circle.fill"
        case .failed: return "xmark.octagon"
        case .expired: return "clock.badge.exclamationmark"
        }
    }
}
