import ChainCore
import Foundation

/// Input to one device-local lookup. The UUID belongs to the navigation or
/// paste session. The link itself contributes only an address and an index.
struct ProposalLookup: Equatable, Sendable {
    let id: UUID
    let link: PublicProposalLink
    let settings: AppSettings
    let mode: IdentityMode
    let scope: UUID
    let currentSquadron: String?
}

enum ProposalLookupError: Error, Equatable {
    case missing, invalidSquadron
}

/// Only a successful two-provider read can produce an import. The exact
/// proposal is fetched directly, even when it is older than the recent list.
struct VerifiedProposalLookup: Sendable {
    let request: ProposalLookup
    let snapshot: SquadronSnapshot
    let proposal: ProposalView
    let preview: SquadronPreview

    private init(request: ProposalLookup, read: VerifiedSquadronHomeRead) throws {
        let link = request.link
        let snapshot = read.snapshot
        let voters = snapshot.members.filter(\.vote).count
        guard snapshot.multisig.value == link.multisig, snapshot.threshold > 0,
              snapshot.threshold <= Int64(voters) else { throw ProposalLookupError.invalidSquadron }
        guard read.proposals.count == 1, let proposal = read.proposals.first,
              proposal.multisig.value == link.multisig, proposal.index.value == link.index,
              proposal.read.match,
              proposal.pdas.proposal.value == (try SquadsPda.proposal(multisig: link.multisig, index: link.index)).address,
              proposal.pdas.transaction.value == (try SquadsPda.transaction(multisig: link.multisig, index: link.index)).address
        else { throw ProposalLookupError.missing }
        self.request = request
        self.snapshot = snapshot
        self.proposal = proposal
        preview = SquadronPreview(multisig: link.multisig, threshold: Int(snapshot.threshold),
                                  memberCount: voters, vaultCount: 0)
    }

    static func read(_ request: ProposalLookup, transport: (any RpcTransport)? = nil) async throws -> Self {
        let reader = try LiveChainComposition.makeReader(settings: request.settings, transport: transport)
        try await reader.dualRpc.verifyMainnet()
        try Task.checkCancellation()
        let read = try await reader.loadSquadronHomeAndProposals(
            multisig: request.link.multisig, maxProposals: 0, includingIndex: request.link.index
        )
        try Task.checkCancellation()
        return try Self(request: request, read: read)
    }
}
