import ChainCore
import SwiftUI

/// Optional, explicit service reads. The on-device decision and the signing
/// dock work with no connection to the agent or intelligence service.
struct ProposalAdvisorySection: View {
    let proposal: ProposalView
    let snapshot: SquadronSnapshot
    let nav: ShellNavigator
    let showWhy: Bool
    @ObservedObject private var access = AdvisoryAccess.shared
    @ObservedObject private var settings = SettingsStore.shared
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var book = SquadronsStore.shared
    @Environment(\.proposalHandoffAllowed) private var unlocked
    @State private var requested: Request?
    @State private var pending = false
    @State private var response: ProposalAdvisory?
    @State private var failure: AgentIssue?

    private struct Request: Equatable {
        let context: AlertContext
        let proposal: ProposalView
        let id = UUID()
    }

    private var current: AlertContext? {
        guard unlocked, access.active, let context = access.context,
              context.settings == settings.settings, context.scope.member == identity.mode.key,
              context.scope.multisig == book.currentMultisig, context == AlertContext.current(),
              context.scope.multisig == proposal.multisig.value, proposal.multisig == snapshot.multisig,
              snapshot.members.contains(where: { $0.key.value == context.scope.member })
        else { return nil }
        return context
    }

    private var liveRequest: Request? {
        guard let requested, requested.context == current, requested.proposal == proposal else { return nil }
        return requested
    }

    @ViewBuilder var body: some View {
        if let context = current, proposal.read.match {
            Section {
                if proposal.kind == .batch {
                    Text(AgentIssue.unsupported.localizedDescription)
                } else if proposal.stale {
                    Text("This proposal is stale. Current market checks wouldn’t describe its original conditions.")
                } else if !context.trusted {
                    Text("Additional checks are off. They require Mainnet and api.opensquadron.com.")
                        .font(.subheadline)
                    Button("Connection settings") { nav.open("settings") }
                        .frame(minHeight: TreasuryStyle.target)
                } else {
                    results(context)
                }
                if showWhy, let values = ProposalAdvisory.why(proposal, snapshot),
                   nav.layout.resolve("agents") != nil {
                    Button {
                        guard current == context else { return }
                        nav.open(AgentsFeature(), values)
                    } label: {
                        Label("Check for a matching agent run", systemImage: "doc.text.magnifyingglass")
                            .frame(minHeight: TreasuryStyle.target)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .kitTestId("s10-why")
                }
            } header: { Text("Additional checks") } footer: {
                if context.trusted && !proposal.stale && proposal.kind != .batch {
                    Text("The service sees this squadron and proposal number. Its findings are advisory. Signing checks still run on this device.")
                }
            }
            .kitTestId("s18")
            .task(id: liveRequest) {
                guard let request = liveRequest, !Task.isCancelled else { return }
                do {
                    let report = try await ProposalAdvisory.read(proposal, context: context) {
                        liveRequest == request && AlertContext.current() == context
                    }
                    guard !Task.isCancelled, liveRequest == request else { return }
                    response = report
                } catch {
                    guard !Task.isCancelled, liveRequest == request else { return }
                    failure = AgentIssue.from(error)
                }
                pending = false
            }
            .onChange(of: proposal) { _ in reset() }
            .onDisappear { reset() }
        }
    }

    @ViewBuilder private func results(_ context: AlertContext) -> some View {
        if let report = response, report.context == context, report.proposal == proposal {
            TimelineView(.periodic(from: .now, by: 10)) { clock in
                ProposalFindingsView(report: report, now: KitTime.unixMs(clock.date))
            }
        }
        if let failure {
            Text(failure == .changed ? "This proposal or its permissions changed. Pull to refresh before checking again." : failure.localizedDescription)
                .fixedSize(horizontal: false, vertical: true).kitTestId("s18-unavailable")
        }
        if pending {
            ProgressView("Checking both providers and the service")
            Button("Cancel checks") { reset() }.frame(minHeight: TreasuryStyle.target)
        } else {
            Button {
                guard current == context else { return }
                pending = true
                failure = nil
                response = nil
                requested = Request(context: context, proposal: proposal)
            } label: {
                Label(response == nil ? "Run additional checks" : "Refresh checks", systemImage: "list.bullet.clipboard")
                    .frame(minHeight: TreasuryStyle.target)
            }
            .kitTestId("s18-run")
        }
    }

    private func reset() {
        requested = nil
        response = nil
        failure = nil
        pending = false
    }
}

struct ProposalFindingsView: View {
    let report: ProposalAdvisory
    let now: Int64

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            let verdict = report.overall(now: now)
            Label(title(verdict), systemImage: symbol(verdict)).font(.headline)
                .kitTestId("s18-outcome")
            Text(report.proposal.status == .approved ? "Execution review · 50 bps tolerance" : "Vault review · 50 bps tolerance")
                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            ForEach(Array(report.findings.enumerated()), id: \.offset) { _, finding in
                Divider()
                findingDetails(finding)
            }
            Text("Returned \(AgentDate.string(report.received)). Readings older than two minutes need a fresh check.")
                .font(.footnote).foregroundStyle(TreasuryStyle.muted)
        }
    }

    private func title(_ verdict: FindingVerdict) -> String {
        switch verdict {
        case .stop: return "The service flagged a serious risk"
        case .review: return "Checks need review"
        case .pass: return "No flags in these checks"
        }
    }

    private func symbol(_ verdict: FindingVerdict) -> String {
        switch verdict {
        case .stop: return "exclamationmark.octagon"
        case .review: return "exclamationmark.triangle"
        case .pass: return "checkmark.circle"
        }
    }

    private func findingDetails(_ finding: Finding) -> some View {
        let verdict = report.verdict(finding, now: now)
        let age = report.age(of: finding, now: now)
        let title = finding.verdict == .pass && age != .current
            ? "Needs a new check · " + AgentText.display(finding.check)
            : AgentText.display(finding.title)
        return DisclosureGroup {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                AgentFact("Check", AgentText.display(finding.check))
                if let code = finding.code { AgentFact("Risk", code.rawValue) }
                ForEach(finding.inputs.keys.sorted(), id: \.self) { key in
                    AgentFact(AgentText.display(key), AgentText.display(finding.inputs[key] ?? ""))
                }
                ForEach(Array(finding.sources.enumerated()), id: \.offset) { _, source in
                    let at = source.sourceAt ?? source.observedAt
                    VStack(alignment: .leading, spacing: 4) {
                        AgentFact(AgentDate.source(source.source), AgentText.display(source.value))
                        if at > 0 && at <= source.observedAt && source.observedAt <= now {
                            Text("\(AgentDate.string(at)) · \(KitTime.age(ms: now - at)) ago")
                                .font(.footnote)
                        } else {
                            Text("Source time unavailable").font(.footnote)
                        }
                        if let slot = source.slot { Text("Slot \(String(slot))").font(.footnote) }
                        if source.stale { Text("Reported stale").font(.footnote.bold()) }
                    }
                }
            }
            .font(.subheadline).padding(.top, 6)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Label(title, systemImage: symbol(verdict))
                    .fixedSize(horizontal: false, vertical: true)
                Text(state(verdict, age)).font(.footnote).foregroundStyle(TreasuryStyle.muted)
            }
            .frame(minHeight: TreasuryStyle.target)
        }
    }

    private func state(_ verdict: FindingVerdict, _ age: ProposalAdvisory.Age) -> String {
        let result = verdict == .stop ? "Stop" : (verdict == .pass ? "No flag" : "Review")
        switch age {
        case .current: return result
        case .old: return result + " · Stale data"
        case .unknown: return result + " · Unverified timing"
        }
    }
}
