import ChainCore
import SwiftUI

struct AgentFact: View {
    let name: String
    let value: String

    init(_ name: String, _ value: String) {
        self.name = name
        self.value = value
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: TreasuryStyle.gap) {
                Text(name).foregroundStyle(TreasuryStyle.muted).fixedSize()
                Spacer(minLength: 6)
                Text(verbatim: value).fixedSize()
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(name).foregroundStyle(TreasuryStyle.muted)
                Text(verbatim: value).fixedSize(horizontal: false, vertical: true)
            }
        }
        .monospacedDigit()
        .accessibilityElement(children: .combine)
    }
}

struct AgentOverview: View {
    let snapshot: AgentSnapshot
    private var profile: AgentProfile { snapshot.profile }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Label(AgentText.display(profile.label), systemImage: "cpu").font(.title2.bold())
                HStack(spacing: TreasuryStyle.gap) {
                    Image(systemName: profile.state == .paused ? "pause.circle" : "circle.dotted")
                    Text(state).font(.headline)
                }
                .foregroundStyle(TreasuryStyle.accent)
                Text("Mainnet · \(AgentText.short(profile.multisig))").font(.subheadline)
                    .foregroundStyle(TreasuryStyle.muted)
            }
            .padding(.vertical, 6)
            .accessibilityElement(children: .combine)
            .kitTestId("s22-status")
            .listRowBackground(TreasuryStyle.wash)
            if snapshot.proposeOnly {
                Label("Propose only", systemImage: "checkmark.shield").font(.headline)
                    .kitTestId("s22-role")
                Text("This key can submit proposals. It can’t approve or execute them.")
                    .font(.subheadline)
            } else {
                Label(roleProblem, systemImage: "exclamationmark.triangle")
                    .font(.headline).kitTestId("s22-role-warning")
                if let mask = snapshot.mask {
                    AgentFact("Current permissions", permissions(mask))
                }
            }
            DisclosureGroup("Agent details") {
                KeyText(profile.key, full: true)
                AgentFact("Duties", profile.duties.isEmpty ? "None" : profile.duties.map(duty).joined(separator: ", "))
                AgentFact("Selection", profile.mode == "rule" ? "Rule order" : "Model")
                if profile.mode == "model" {
                    AgentFact("Provider", profile.provider)
                    if let model = profile.model { AgentFact("Model", AgentText.display(model)) }
                }
                AgentFact("Proposals reported", String(profile.proposalsCreated))
                AgentFact("Rent and fee balance", profile.rentLamports.value + " lamports")
                AgentFact("Registered", AgentDate.string(profile.createdAt))
                if let date = profile.lastRunAt { AgentFact("Last run", AgentDate.string(date)) }
                AgentFact("Roster slot", String(snapshot.roster.slot))
            }
        } footer: {
            Text("Service status from api.opensquadron.com. Permissions checked on both Mainnet providers at \(snapshot.readAt.formatted(date: .abbreviated, time: .standard)). Pull to refresh.")
        }
        AgentPolicyView(snapshot: snapshot)
    }

    private var state: String {
        switch profile.state {
        case .active: return snapshot.proposeOnly ? "Active" : "Check permissions"
        case .paused: return "Paused"
        case .notMember: return "Setup incomplete"
        }
    }

    private var roleProblem: String {
        switch snapshot.mask {
        case nil: return "The agent key isn’t a current member."
        case 1: return "The service and on-chain membership disagree."
        case 0: return "The key can’t propose."
        default: return "This key has more permissions than an agent should have."
        }
    }

    private func duty(_ value: String) -> String {
        switch value {
        case "watch": return "Monitor"
        case "audit": return "Review proposals"
        default: return "Briefings"
        }
    }

    private func permissions(_ mask: UInt8) -> String {
        var labels: [String] = []
        if mask & 1 != 0 { labels.append("Propose") }
        if mask & 2 != 0 { labels.append("Vote") }
        if mask & 4 != 0 { labels.append("Execute") }
        return labels.isEmpty ? "None" : labels.joined(separator: ", ")
    }
}

private struct AgentPolicyView: View {
    let snapshot: AgentSnapshot

    var body: some View {
        Section {
            switch snapshot.policy {
            case .active(let policy):
                DisclosureGroup {
                    AgentFact("Proposals per day", String(policy.agent.maxProposalsPerDay))
                    AgentFact("Actions", policy.agent.actions.isEmpty ? "None" : policy.agent.actions.joined(separator: ", "))
                    AgentFact("Monthly spending", policy.monthlySpendUsd.value + " USD")
                    AgentFact("Minimum runway", "\(policy.minRunwayMonths) months")
                    AgentFact("Single asset", "\(policy.maxSingleAssetPct)%")
                    AgentFact("Execution discount", "\(policy.maxExecutionDiscountBps) bps")
                    AgentFact("Price spread", "\(policy.maxProviderSpreadBps) bps")
                    AgentFact("Pool impact", "\(policy.maxPoolImpactBps) bps")
                    AgentFact("Leverage", policy.maxLeverage.value + "×")
                    ForEach(policy.hedgeBandPct, id: \.symbol) { band in
                        AgentFact("\(band.symbol) hedge", "\(band.min)–\(band.max)%")
                    }
                    if let programs = policy.allowedPrograms {
                        AgentFact("Allowed programs", String(programs.count))
                        ForEach(Array(programs.enumerated()), id: \.offset) { _, address in
                            KeyText(address.value, full: true)
                        }
                    }
                    Text("Signed by").font(.subheadline)
                    KeyText(policy.signedBy, full: true)
                    Text("Policy hash").font(.subheadline)
                    Text(verbatim: policy.hash).kitText(OSType.monoSmall).textSelection(.enabled)
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Version \(policy.version)").font(.headline)
                        Text(policy.agent.mayPropose ? "Agent proposals enabled in policy" : "Agent proposals off in policy")
                            .font(.subheadline)
                    }
                }.kitTestId("s22-policy")
            case .absent: Text("No active policy was returned.")
            case .changed:
                Label("A previously verified policy is missing or changed. Check the dashboard.", systemImage: "exclamationmark.triangle")
            case .unverified: Label(AgentIssue.policy.localizedDescription, systemImage: "questionmark.circle")
            }
            if let version = snapshot.profile.policySummary?.pendingVersion, version > 0 {
                AgentFact("Pending on the server", "Version \(version)")
            }
        } header: { Text("Policy") } footer: {
            if snapshot.policy.active != nil {
                Text(snapshot.roster.threshold == 1
                     ? "The policy hash and a current voter’s signature match. Policy rules are advisory."
                     : "The author’s signature matches a current voter. The service reports the other approvals. The app checked those voters’ current permissions.")
            }
        }
    }
}

struct AgentHistoryView: View {
    @ObservedObject var store: AgentReviewStore
    let destination: AgentDestination

    var body: some View {
        if let index = destination.index {
            Section {
                if let creator = destination.creator, creator != store.snapshot?.profile.key {
                    Text("The current agent key differs from the proposal creator.")
                } else {
                    let records = store.runs.filter { $0.proposal?.index.value == index }
                    if records.isEmpty {
                        Text(store.moreRuns ? "No match on these pages. Check older runs." : "No run in this history refers to the proposal.")
                    } else {
                        ForEach(records) { row in runButton(row) }
                    }
                    nextRuns
                }
            } header: { Text("Proposal #\(index)") } footer: {
                Text("Each reference needs a separate on-chain check.")
            }
        }
        Section {
            if let issue = store.briefingIssue { Text(issue.localizedDescription) }
            if !store.busy && store.briefings.isEmpty && store.briefingIssue == nil {
                Text("No briefings yet.").foregroundStyle(TreasuryStyle.muted)
            }
            ForEach(store.briefings, id: \.id) { row in
                Button { store.openBriefing(row) } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(AgentDate.string(row.at)).font(.headline)
                        Text("\(row.changes.count) changes · \(row.pending.count) pending · \(row.breaches.count) flags")
                            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                }
                .kitTestId("s25-briefing-\(row.id)").disabled(store.busy)
            }
            if store.moreBriefings || store.briefingIssue != nil {
                Button(store.briefingIssue == nil ? "Older briefings" : "Retry briefings") {
                    store.page(runs: false)
                }.disabled(store.busy).frame(minHeight: TreasuryStyle.target)
            }
        } header: { Text("Briefings") }
        Section {
            if let issue = store.runIssue { Text(issue.localizedDescription) }
            if !store.busy && store.runs.isEmpty && store.runIssue == nil {
                Text("No runs yet.").foregroundStyle(TreasuryStyle.muted)
            }
            ForEach(store.runs) { run in runButton(run) }
            if destination.index == nil { nextRuns }
        } header: { Text("Run history") } footer: {
            Text("Reports from the service. Open a run to check a proposal against Mainnet.")
        }
    }

    @ViewBuilder private var nextRuns: some View {
        if store.moreRuns || store.runIssue != nil {
            Button(store.runIssue == nil ? "Older runs" : "Retry runs") { store.page(runs: true) }
                .disabled(store.busy).frame(minHeight: TreasuryStyle.target)
        }
    }

    private func runButton(_ row: AgentRun) -> some View {
        Button { store.openRun(row.id) } label: {
            VStack(alignment: .leading, spacing: 5) {
                Text(row.outcome).font(.headline)
                Text(AgentDate.string(row.at)).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                Text(verbatim: AgentText.display(row.trigger)).font(.caption).foregroundStyle(.primary)
            }
            .frame(minHeight: TreasuryStyle.target)
            .accessibilityElement(children: .combine)
        }
        .disabled(store.busy)
        .kitTestId("s23-run-\(row.id)")
    }
}

extension AgentRun {
    var outcome: String {
        switch status {
        case .advised: return "Advice only"
        case .proposed: return "Reported proposal #\(proposal?.index.value ?? "–")"
        case .refused: return "Stopped by a guard"
        case .error: return "Run interrupted"
        }
    }
}
