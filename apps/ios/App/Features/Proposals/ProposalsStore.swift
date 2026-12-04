import ChainCore
import Foundation

public enum ProposalsLoadState: Equatable, Sendable {
    case loading
    case loaded
    case error(String)
}

/// Active sign sheet request opened from S10.
public struct ActiveSignRequest: Identifiable, Equatable {
    public let id: String
    public let proposal: ProposalView
    public let action: SignSheetAction

    public init(proposal: ProposalView, action: SignSheetAction) {
        self.id = "\(proposal.multisig.value)-\(proposal.index.value)-\(action.rawValue)"
        self.proposal = proposal
        self.action = action
    }
}

/// Holds the squadron's proposal list, snapshot, optional read-path venue context, and signing
/// dependencies for S09 and S10.
@MainActor
public final class ProposalsStore: ObservableObject {
    @Published public var snapshot: SquadronSnapshot?
    @Published public var proposals: [ProposalView] = []
    @Published public var positions: [PerpPosition] = []
    @Published public var settlements: [String: Settlement] = [:]
    @Published public var venueContexts: [String: ProposalVenueContext] = [:]
    @Published public var loadState: ProposalsLoadState = .loading
    @Published public var viewer: ProposalViewer

    public let nowOverrideMs: Int64?
    public let wallet: (any SignWallet)?
    public let signBackend: (any SignChainBackend)?
    public let reloadHandler: (() async -> Void)?

    public init(
        snapshot: SquadronSnapshot? = nil,
        proposals: [ProposalView] = [],
        positions: [PerpPosition] = [],
        settlements: [String: Settlement] = [:],
        venueContexts: [String: ProposalVenueContext] = [:],
        loadState: ProposalsLoadState = .loaded,
        viewer: ProposalViewer = ProposalViewer(),
        nowOverrideMs: Int64? = nil,
        wallet: (any SignWallet)? = nil,
        signBackend: (any SignChainBackend)? = nil,
        reloadHandler: (() async -> Void)? = nil
    ) {
        self.snapshot = snapshot
        self.proposals = proposals
        self.positions = positions
        self.settlements = settlements
        self.venueContexts = venueContexts
        self.loadState = loadState
        self.viewer = viewer
        self.nowOverrideMs = nowOverrideMs
        self.wallet = wallet
        self.signBackend = signBackend
        self.reloadHandler = reloadHandler
    }

    public var currentNowMs: Int64 {
        nowOverrideMs ?? KitTime.unixMs(Date())
    }

    public func proposal(multisig: String, index: String) -> ProposalView? {
        proposals.first { $0.multisig.value == multisig && $0.index.value == index }
    }

    public func proposal(index: String) -> ProposalView? {
        proposals.first { $0.index.value == index }
    }

    public func venueContext(for proposal: ProposalView) -> ProposalVenueContext {
        if let explicit = venueContexts[proposal.index.value] {
            return explicit
        }
        let matchingPosition: PerpPosition? = {
            for action in proposal.actions {
                switch action {
                case .perpOpen(let payload):
                    return positions.first { $0.account == payload.account && $0.venue == payload.venue }
                case .perpClose(let payload):
                    return positions.first { $0.account == payload.account && $0.venue == payload.venue }
                default:
                    continue
                }
            }
            return nil
        }()
        return ProposalVenueContext(position: matchingPosition)
    }

    public func needsYouCount() -> Int {
        guard let snapshot else { return 0 }
        let now = currentNowMs
        return proposals.filter { ProposalModel.needsYou($0, snapshot: snapshot, viewer: viewer, nowMs: now) }.count
    }

    public func reload() async {
        if let reloadHandler {
            await reloadHandler()
            return
        }
        #if DEBUG
        loadBundledDebugData()
        #else
        if proposals.isEmpty {
            loadState = .error(ProposalWords.readError)
        }
        #endif
    }

    /// Updates a proposal row in place after a verified signing read completes, preserving list identity.
    public func applyCompletedRead(_ read: VerifiedSigningRead) {
        guard let idx = proposals.firstIndex(where: { $0.multisig.value == read.multisig && $0.index.value == read.index }) else {
            return
        }
        let old = proposals[idx]
        let approvedAddrs = read.approved.compactMap { Address(rawValue: $0) }
        let rejectedAddrs = read.rejected.compactMap { Address(rawValue: $0) }
        let cancelledAddrs = read.cancelled.compactMap { Address(rawValue: $0) }
        let updated = ProposalView(
            multisig: old.multisig,
            index: old.index,
            kind: old.kind,
            status: read.status,
            stale: read.stale,
            statusAt: read.statusAtMs,
            executableAt: read.executableAtMs,
            threshold: Int64(read.threshold),
            rejectCutoff: Int64(read.rejectCutoff),
            approved: approvedAddrs,
            rejected: rejectedAddrs,
            cancelled: cancelledAddrs,
            creator: old.creator,
            vaultIndex: old.vaultIndex,
            memo: old.memo,
            actions: read.actions.isEmpty ? old.actions : read.actions,
            flags: read.flags.isEmpty ? old.flags : read.flags,
            simulation: old.simulation,
            executeCheck: old.executeCheck,
            read: old.read,
            pdas: old.pdas,
            innerMessageB64: old.innerMessageB64
        )
        proposals[idx] = updated
    }

    public func makeSignController(for request: ActiveSignRequest) -> SignSessionController {
        let backend: any SignChainBackend = signBackend ?? ProposalUnconfiguredBackend()
        return SignSessionController(
            multisig: request.proposal.multisig.value,
            index: request.proposal.index.value,
            action: request.action,
            projection: request.proposal,
            wallet: wallet,
            backend: backend,
            nowProvider: { [nowOverrideMs] in nowOverrideMs ?? KitTime.unixMs(Date()) },
            onCompleted: { [weak self] after, _ in
                Task { @MainActor in
                    self?.applyCompletedRead(after)
                }
            }
        )
    }

    #if DEBUG
    /// Loads Debug-bundle contract files via `ShellFixtures` without embedding data in Release builds.
    public static func debugDefault() -> ProposalsStore {
        let store = ProposalsStore(loadState: .loading)
        store.loadBundledDebugData()
        return store
    }

    public func loadBundledDebugData() {
        do {
            let loader = try CoreFixtureLoader { name in
                guard let data = ShellFixtures.data("core", name) else {
                    throw NSError(domain: "OpenSquadron.Proposals", code: 1, userInfo: [
                        NSLocalizedDescriptionKey: ProposalWords.readError,
                    ])
                }
                return data
            }
            let set = try loader.loadAll()
            self.snapshot = set.snapshot
            self.proposals = set.proposals
            self.positions = set.positions
            if viewer.key == nil, let signerMember = set.snapshot.members.dropFirst().first(where: \.vote) ?? set.snapshot.members.first(where: \.vote) {
                self.viewer = ProposalViewer(key: signerMember.key.value, canSign: true, walletName: "Phantom")
            }
            self.loadState = .loaded
        } catch {
            self.loadState = .error(ProposalWords.readError)
        }
    }
    #endif
}

private struct ProposalUnconfiguredBackend: SignChainBackend {
    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }

    func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool) {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }

    func sendSignedTransaction(_ signedB64: String) async throws -> String {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }

    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }
}
