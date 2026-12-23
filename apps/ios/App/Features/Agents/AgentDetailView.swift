import ChainCore
import SwiftUI

struct AgentDetailView: View {
    @ObservedObject var store: AgentReviewStore
    @ObservedObject var access: AdvisoryAccess
    let nav: ShellNavigator
    @Environment(\.proposalHandoffAllowed) private var unlocked

    var body: some View {
        NavigationStack {
            List {
                if unlocked, let grant = store.grant, access.grant == grant, access.active,
                   grant.context == AlertContext.current(), let detail = store.detail {
                    if let issue = store.detailIssue {
                        Section {
                            Label(issue.localizedDescription, systemImage: "questionmark.circle")
                                .kitTestId("s24-unverified")
                        }
                    }
                    switch detail {
                    case .run(let row):
                        AgentRunDetail(run: row, store: store, nav: nav)
                    case .briefing(let row):
                        AgentBriefingDetail(briefing: row, store: store, nav: nav)
                    }
                }
            }
            .treasuryList()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { store.dismissDetail() }
                }
            }
        }
    }

    private var title: String {
        switch store.detail {
        case .run: return "Run detail"
        case .briefing: return "Briefing"
        case nil: return ""
        }
    }
}

private struct AgentRunDetail: View {
    let run: AgentRun
    @ObservedObject var store: AgentReviewStore
    let nav: ShellNavigator

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text(run.outcome).font(.title2.bold())
                Text(AgentDate.string(run.at)).font(.subheadline)
                Text(verbatim: AgentText.display(run.trigger)).foregroundStyle(TreasuryStyle.muted)
            }
            .accessibilityElement(children: .combine)
            .kitTestId("s24-outcome")
            .listRowBackground(TreasuryStyle.wash)
            if let error = run.error, !error.isEmpty {
                Text(verbatim: AgentText.display(error))
            }
        } footer: {
            Text("The service recorded this run. Its reasoning, readings and projected effects are advisory.")
        }

        if let proposal = run.proposal { provenance(proposal) }
        if let choice = run.chosen, let selected = run.selected {
            Section {
                Text(verbatim: AgentText.display(selected.summary)).font(.headline)
                Text(verbatim: AgentText.display(choice.reason)).kitTestId("s24-reason")
                AgentFact("Selected by", choice.by == "rule" ? "Rule order" : "Model")
                if let model = choice.model { AgentFact("Model", AgentText.display(model)) }
                if !selected.effect.isEmpty {
                    DisclosureGroup("Projected effects") {
                        ForEach(selected.effect.keys.sorted(), id: \.self) { name in
                            AgentFact(AgentText.display(name), selected.effect[name]?.value ?? "–")
                        }
                    }
                }
            } header: { Text("Why this option") }
        }
        if !run.options.isEmpty {
            Section("Options considered") {
                ForEach(run.options, id: \.id) { option in
                    VStack(alignment: .leading, spacing: 5) {
                        Label(option.id, systemImage: run.chosen?.id == option.id ? "checkmark.circle" : "circle")
                            .font(.headline)
                        Text(verbatim: AgentText.display(option.summary))
                        Text("Vault \(option.plan.vaultIndex) · \(option.plan.instructions.count) instructions")
                            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    }
                }
            }
        }
        assessments
        readings
        Section("Audit record") {
            AgentFact("Run", run.id)
            Text(store.snapshot?.policy.active?.hash == run.policyHash
                 ? "The run references the current policy hash."
                 : "Couldn’t match the run to the current policy. It may refer to a different version.")
            DisclosureGroup("Recorded hashes") {
                Text("Policy").font(.subheadline)
                KeyText(run.policyHash, full: true)
                Text("Inputs").font(.subheadline)
                KeyText(run.inputsHash, full: true)
            }
        }
    }

    private func provenance(_ proposal: AgentRun.Proposal) -> some View {
        Section {
            if let evidence = store.evidence {
                Label("Creation verified on Mainnet", systemImage: "checkmark.shield").font(.headline)
                    .kitTestId("s24-verified")
                Text("Both providers returned the same signed creation. The creator, run memo and stored instructions match.")
                AgentFact("Created at slot", String(evidence.createdAtSlot))
                AgentFact("Propose-only role at slot", String(evidence.readAtSlot))
                DisclosureGroup("Creator and signature") {
                    KeyText(evidence.agent, full: true)
                    KeyText(evidence.signature, full: true)
                }
                KitButton("Open proposal #\(evidence.index)", wide: true, testId: "s24-proposal") {
                    store.openProposal(evidence.index) { nav.open($0) }
                }.disabled(store.busy)
            } else if store.busy {
                ProgressView("Verifying proposal #\(proposal.index.value)")
            } else {
                Text("The record’s proposal link is unverified. Use the proposal queue to inspect the on-chain transaction independently.")
                Button("Open proposal queue") {
                    store.dismissDetail()
                    nav.open("proposals")
                }.frame(minHeight: TreasuryStyle.target)
            }
        } header: { Text("Proposal evidence") } footer: {
            Text("A matching creation doesn’t establish a safe outcome or a member vote.")
        }
    }

    @ViewBuilder private var assessments: some View {
        if !run.evaluations.isEmpty {
            Section("Reported checks") {
                ForEach(Array(run.evaluations.enumerated()), id: \.offset) { _, check in
                    AgentRuleRow(rule: check.rule, current: check.current.value, limit: check.limit.value,
                                 onChain: check.onChain, flagged: check.state == "breach")
                }
            }
        }
    }

    @ViewBuilder private var readings: some View {
        if !run.inputs.isEmpty {
            Section {
                ForEach(Array(run.inputs.enumerated()), id: \.offset) { _, value in
                    VStack(alignment: .leading, spacing: 6) {
                        AgentFact(AgentText.display(value.name), AgentText.display(value.value))
                        Text("\(AgentDate.source(value.source)) · \(AgentDate.string(value.sourceAt ?? value.observedAt))")
                            .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                        if value.stale {
                            Label("Already stale at the run", systemImage: "clock").font(.subheadline)
                        }
                        if let slot = value.slot { Text("Slot \(String(slot))").font(.caption) }
                    }
                }
            } header: { Text("Inputs at run time") } footer: {
                Text("The input digest matches these records. Prices and balances can change.")
            }
        }
    }
}

private struct AgentRuleRow: View {
    let rule: String
    let current: String
    let limit: String
    let onChain: Bool
    let flagged: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(AgentText.display(rule), systemImage: flagged ? "flag" : "checkmark").font(.headline)
            Text("\(current) · Limit \(limit)").monospacedDigit()
            Text((flagged ? "Flagged" : "Within limit") + (onChain ? " · On-chain rule" : " · Policy rule"))
                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct AgentBriefingDetail: View {
    let briefing: Briefing
    @ObservedObject var store: AgentReviewStore
    let nav: ShellNavigator

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("Net asset value").font(.subheadline)
                Text(briefing.nav.navUsd.value + " USD").font(.title.bold().monospacedDigit())
                Text(AgentDate.string(briefing.at)).foregroundStyle(TreasuryStyle.muted)
            }
            .listRowBackground(TreasuryStyle.wash)
            .kitTestId("s25-net-value")
            if let delta = briefing.nav.changeUsd { AgentFact("Change", delta.value + " USD") }
            if let runway = briefing.nav.runwayMonths { AgentFact("Runway", runway.value + " months") }
            if !briefing.nav.priceSources.isEmpty {
                AgentFact("Price sources", briefing.nav.priceSources.map(AgentDate.source).joined(separator: ", "))
            }
            if let summary = briefing.summary {
                Text(verbatim: AgentText.display(summary.text))
                Text(summary.writer == .model ? "Model summary" : "Template summary")
                    .font(.caption).foregroundStyle(TreasuryStyle.muted)
            }
        } footer: {
            Text("This historical briefing uses service estimates. Open Assets to check current balances.")
        }
        if !briefing.changes.isEmpty {
            Section("What changed") {
                ForEach(Array(briefing.changes.enumerated()), id: \.offset) { _, change in
                    switch change {
                    case .price(let row):
                        AgentFact("Price · " + asset(row.asset), row.changePct.value + "%")
                    case .balance(let row):
                        AgentFact("Vault \(row.vaultIndex) · " + asset(row.asset), row.amount.value)
                    case .position(let row):
                        AgentFact("\(row.venue.rawValue) · \(AgentText.display(row.symbol)) \(row.side.rawValue)", row.event.rawValue)
                    case .proposal(let row):
                        AgentFact("Proposal #\(row.transactionIndex.value)", row.status.rawValue)
                    }
                }
            }
        }
        if !briefing.breaches.isEmpty {
            Section("Reported flags") {
                ForEach(Array(briefing.breaches.enumerated()), id: \.offset) { _, row in
                    AgentRuleRow(rule: row.rule, current: row.current.value, limit: row.limit.value,
                                 onChain: row.onChain, flagged: true)
                }
            }
        }
        links
    }

    @ViewBuilder private var links: some View {
        if !briefing.pending.isEmpty {
            Section("Pending at the time") {
                ForEach(Array(briefing.pending.enumerated()), id: \.offset) { _, row in
                    let index = row.transactionIndex.value
                    if case .proposal(let link) = row.link, link.transactionIndex == row.transactionIndex, index != "0" {
                        Button("Proposal #\(index) · \(row.status.rawValue)") {
                            store.openProposal(index) { nav.open($0) }
                        }.disabled(store.busy).frame(minHeight: TreasuryStyle.target)
                    } else {
                        Text("The proposal reference couldn’t be verified.")
                    }
                }
            }
        }
        if !briefing.agent.isEmpty {
            Section("Run references") {
                ForEach(Array(briefing.agent.enumerated()), id: \.offset) { _, row in
                    if case .run(let link) = row.link, link.runId == row.runId, AgentText.runID(row.runId) {
                        Button("Inspect run · \(AgentDate.string(row.at))") { store.openRun(row.runId) }
                            .disabled(store.busy).frame(minHeight: TreasuryStyle.target)
                    } else {
                        Text("The run reference couldn’t be verified.")
                    }
                }
            }
        }
        if store.busy { ProgressView("Checking the reference") }
    }

    private func asset(_ value: AssetRef) -> String {
        let mint = AgentText.short(value.mint.value)
        guard let symbol = value.symbol else { return mint }
        let text = AgentText.display(symbol)
        return text == mint ? mint : text + " · " + mint
    }
}

extension AgentDate {
    static func source(_ source: Source) -> String {
        switch source {
        case .coingecko: return "CoinGecko"
        case .cmc: return "CoinMarketCap"
        case .dexscreener: return "DexScreener"
        case .chain: return "On-chain"
        default: return source.rawValue.capitalized
        }
    }
}
