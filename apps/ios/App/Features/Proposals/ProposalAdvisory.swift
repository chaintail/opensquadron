import ChainCore
import Foundation

/// The server offers observations, never authorization. Use the exact proposal
/// the member opened and discard the result if the on-device receipt changes.
struct ProposalAdvisory: Equatable, Sendable {
    let proposal: ProposalView
    let context: AlertContext
    let findings: [Finding]
    let received: Int64
    private let clock: ContinuousClock.Instant

    init(proposal: ProposalView, context: AlertContext, findings: [Finding], received: Int64) {
        self.proposal = proposal
        self.context = context
        self.findings = findings
        self.received = received
        clock = .now
    }

    static func read(
        _ proposal: ProposalView, context: AlertContext, api: AgentAPI = AgentAPI(),
        rpcTransport: (any RpcTransport)? = nil,
        live: @escaping @MainActor () -> Bool
    ) async throws -> Self {
        guard context.trusted, proposal.read.match, context.scope.multisig == proposal.multisig.value,
              !proposal.stale, proposal.kind != .batch, proposal.index.value != "0", await live()
        else { throw AgentIssue.changed }
        try Task.checkCancellation()
        try await match(context, proposal: proposal, transport: rpcTransport)
        try Task.checkCancellation()
        guard await live() else { throw AgentIssue.changed }
        let findings = try await api.findings(
            context, index: proposal.index.value, execution: proposal.status == .approved
        )
        try Task.checkCancellation()
        guard await live() else { throw AgentIssue.changed }
        try await match(context, proposal: proposal, transport: rpcTransport)
        try Task.checkCancellation()
        guard await live() else { throw AgentIssue.changed }
        return Self(proposal: proposal, context: context, findings: findings, received: KitTime.unixMs(Date()))
    }

    private static func match(_ context: AlertContext, proposal: ProposalView, transport: (any RpcTransport)?) async throws {
        do {
            let scope = context.scope
            let index = proposal.index.value
            let rows = proposal.read.accounts
            let keys = rows.map(\.address.value)
            let transactionPDA = try SquadsPda.transaction(multisig: scope.multisig, index: index)
            let tx = transactionPDA.address
            let pda = try SquadsPda.proposal(multisig: scope.multisig, index: index).address
            guard proposal.multisig.value == scope.multisig, proposal.pdas.transaction.value == tx,
                  proposal.pdas.proposal.value == pda, (3...64).contains(keys.count),
                  Set(keys).count == keys.count, Set(keys).isSuperset(of: [scope.multisig, tx, pda]),
                  proposal.read.match else { throw AgentIssue.changed }
            let reader = try LiveChainComposition.makeReader(settings: context.settings, transport: transport)
            try await reader.dualRpc.verifyMainnet()
            let latest = try await reader.readVerifiedAccounts(keys)
            guard latest.read.match, latest.read.accounts.count == rows.count,
                  latest.accounts.count == rows.count, latest.accounts.allSatisfy({ $0 != nil }),
                  latest.read.endpoints == proposal.read.endpoints else { throw AgentIssue.verification }
            for (was, now) in zip(rows, latest.read.accounts) {
                guard was.address.value == now.address, was.slot > 0, now.slot >= UInt64(was.slot),
                      was.dataHash == now.dataHash else { throw AgentIssue.changed }
            }
            let accounts = latest.accounts.compactMap { $0 }
            guard let multisig = accounts.first(where: { $0.address == scope.multisig }),
                  let transaction = accounts.first(where: { $0.address == tx }),
                  let record = accounts.first(where: { $0.address == pda }),
                  transaction.owner == SquadsPda.programId, !transaction.executable
            else { throw AgentIssue.verification }
            let roster = try SquadsAccounts.decodeVerifiedMultisig(multisig)
            guard roster.members.contains(where: { $0.key == scope.member }) else { throw AgentIssue.membership }
            let fresh = try SquadsAccounts.decodeVerifiedProposal(record, multisig: scope.multisig, index: index)
            guard VerifiedDualEndpointReader.mapStatus(fresh.status).0 == proposal.status,
                  fresh.approved == proposal.approved.map(\.value),
                  fresh.rejected == proposal.rejected.map(\.value),
                  fresh.cancelled == proposal.cancelled.map(\.value) else { throw AgentIssue.changed }
            if proposal.kind == .vault {
                let stored = try SquadsAccounts.decodeVerifiedVaultTransaction(transaction, multisig: scope.multisig, index: index)
                guard stored.creator == proposal.creator.value, Int64(stored.vaultIndex) == proposal.vaultIndex else {
                    throw AgentIssue.changed
                }
            } else {
                guard case .configTransaction(let stored) = try SquadsAccounts.decode(transaction),
                      stored.multisig == scope.multisig, stored.index == index, stored.bump == transactionPDA.bump,
                      stored.creator == proposal.creator.value else { throw AgentIssue.changed }
            }
        } catch let issue as AgentIssue { throw issue }
        catch { throw AgentIssue.verification }
    }

    /// A limited permission may make the run log worth checking. Never infer
    /// identity from a mask, label or untrusted memo on the proposal itself.
    static func why(_ proposal: ProposalView, _ snapshot: SquadronSnapshot) -> [String: String]? {
        guard proposal.multisig == snapshot.multisig, proposal.read.match, proposal.kind == .vault,
              ProposalModel.proposeOnly(ProposalModel.member(in: snapshot, key: proposal.creator.value))
        else { return nil }
        return ["multisig": proposal.multisig.value, "index": proposal.index.value, "creator": proposal.creator.value]
    }

    enum Age: Equatable { case current, old, unknown }
    static let sourceAgeLimit: Int64 = 120_000

    func age(of item: Finding, now: Int64) -> Age {
        if item.code == .DATA_STALE || item.sources.contains(where: \.stale) { return .old }
        guard !item.sources.isEmpty, received > 0, now >= received else { return .unknown }
        if now - received > Self.sourceAgeLimit || clock.duration(to: .now) > .seconds(120) { return .old }
        for source in item.sources {
            let at = source.sourceAt ?? source.observedAt
            guard at > 0, source.observedAt >= at, source.observedAt <= now else { return .unknown }
            if now - at > Self.sourceAgeLimit { return .old }
        }
        return .current
    }

    func verdict(_ item: Finding, now: Int64) -> FindingVerdict {
        item.verdict == .pass && age(of: item, now: now) != .current ? .review : item.verdict
    }

    func overall(now: Int64) -> FindingVerdict {
        if findings.contains(where: { $0.verdict == .stop }) { return .stop }
        if findings.isEmpty || findings.contains(where: { verdict($0, now: now) == .review }) { return .review }
        return .pass
    }
}
