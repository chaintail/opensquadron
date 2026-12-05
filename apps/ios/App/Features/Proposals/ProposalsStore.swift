import ChainCore
import Combine
import CryptoKit
import Foundation
import SwiftUI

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
    public static let shared: ProposalsStore = {
        #if DEBUG
        return ProposalsStore.debugDefault()
        #else
        return ProposalsStore.live()
        #endif
    }()

    @Published public var snapshot: SquadronSnapshot?
    @Published public var proposals: [ProposalView] = []
    @Published public var positions: [PerpPosition] = []
    @Published public var settlements: [String: Settlement] = [:]
    @Published public var venueContexts: [String: ProposalVenueContext] = [:]
    @Published public var loadState: ProposalsLoadState = .loading
    @Published public var viewer: ProposalViewer

    #if DEBUG
    @Published public var debugPresentedSignRequest: ActiveSignRequest? = nil
    @Published public var debugHoldProgressOverride: CGFloat? = nil
    public weak var debugActiveSignController: SignSessionController? = nil
    #endif

    public let nowOverrideMs: Int64?
    public var wallet: (any SignWallet)?
    public var signBackend: (any SignChainBackend)?
    public private(set) var signCompositionError: String?
    public let reloadHandler: (() async -> Void)?

    private var liveReloadHandler: (() async -> Void)?
    private var cancellables: Set<AnyCancellable> = []

    /// Release composition wired to the real deeplink wallet (`DeeplinkWalletManager.shared`),
    /// real two-endpoint `ChainCoreSignBackend`, live identity state, and two-endpoint verified
    /// chain reads. Never falls back silently to a stub wallet or fixture backend: if the real
    /// composition cannot be built, the store surfaces the existing error state.
    public static func live(
        identity: IdentityStore = .shared,
        settings: SettingsStore = .shared,
        squadrons: SquadronsStore = .shared,
        wallet: any SignWallet = DeeplinkWalletManager.shared,
        rpcTransport: (any RpcTransport)? = nil,
        nowOverrideMs: Int64? = nil
    ) -> ProposalsStore {
        let store = ProposalsStore(
            loadState: .loading,
            viewer: Self.viewer(for: identity.mode),
            nowOverrideMs: nowOverrideMs,
            wallet: wallet,
            signBackend: nil
        )
        store.attachLiveBindings(
            identity: identity,
            settings: settings,
            squadrons: squadrons,
            rpcTransport: rpcTransport
        )
        return store
    }

    public static func viewer(for mode: IdentityMode) -> ProposalViewer {
        switch mode {
        case .wallet(let app, let key):
            return ProposalViewer(key: key, canSign: true, walletName: app.displayName)
        case .watch(let key):
            return ProposalViewer(key: key, canSign: false, walletName: nil)
        case .none:
            return ProposalViewer(key: nil, canSign: false, walletName: nil)
        }
    }

    private func attachLiveBindings(
        identity: IdentityStore,
        settings: SettingsStore,
        squadrons: SquadronsStore,
        rpcTransport: (any RpcTransport)?
    ) {
        rebuildLiveSignBackend(settings: settings.settings, transport: rpcTransport)

        settings.$settings
            .dropFirst()
            .sink { [weak self] next in
                self?.rebuildLiveSignBackend(settings: next, transport: rpcTransport)
            }
            .store(in: &cancellables)

        identity.$mode
            .dropFirst()
            .sink { [weak self] next in
                self?.viewer = Self.viewer(for: next)
            }
            .store(in: &cancellables)

        liveReloadHandler = { [weak self, weak settings, weak squadrons] in
            guard let self, let settings else { return }
            self.rebuildLiveSignBackend(settings: settings.settings, transport: rpcTransport)
            if let err = self.signCompositionError {
                self.loadState = .error(err)
                return
            }
            guard let multisig = squadrons?.currentMultisig, !multisig.isEmpty else {
                self.snapshot = nil
                self.proposals = []
                self.loadState = .loaded
                return
            }
            self.loadState = self.proposals.isEmpty ? .loading : self.loadState
            do {
                let reader = try LiveChainComposition.makeReader(
                    settings: settings.settings,
                    transport: rpcTransport,
                    nowProvider: { [nowOverrideMs = self.nowOverrideMs] in nowOverrideMs ?? KitTime.unixMs(Date()) }
                )
                let loaded = try await reader.loadSquadronHomeAndProposals(multisig: multisig)
                self.snapshot = loaded.snapshot
                self.proposals = loaded.proposals
                self.loadState = .loaded
            } catch let mismatch as VerificationMismatchError {
                _ = mismatch
                self.loadState = .error(ProposalWords.mismatchTitle)
            } catch {
                self.loadState = .error(error.localizedDescription.isEmpty ? ProposalWords.readError : error.localizedDescription)
            }
        }
    }

    private func rebuildLiveSignBackend(settings: AppSettings, transport: (any RpcTransport)?) {
        do {
            let backend = try LiveChainComposition.makeSignBackend(
                settings: settings,
                transport: transport
            )
            self.signBackend = backend
            self.signCompositionError = nil
        } catch {
            self.signBackend = nil
            self.signCompositionError = error.localizedDescription
            if proposals.isEmpty {
                self.loadState = .error(error.localizedDescription)
            }
        }
    }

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
        if let liveReloadHandler {
            await liveReloadHandler()
            return
        }
        #if DEBUG
        loadBundledDebugData()
        #else
        if proposals.isEmpty {
            loadState = .error(signCompositionError ?? ProposalWords.readError)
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

    public func makeSignController(
        multisig: String,
        index: String,
        action: SignSheetAction,
        projection: ProposalView? = nil,
        pendingSubmissionStore: any PendingSubmissionStoring = FilePendingSubmissionStore.shared
    ) -> SignSessionController {
        let backend: any SignChainBackend = signBackend
            ?? ProposalUnconfiguredBackend(message: signCompositionError)
        return SignSessionController(
            multisig: multisig,
            index: index,
            action: action,
            projection: projection,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: pendingSubmissionStore,
            nowProvider: { [nowOverrideMs] in nowOverrideMs ?? KitTime.unixMs(Date()) },
            onCompleted: { [weak self] after, _ in
                Task { @MainActor in
                    self?.applyCompletedRead(after)
                }
            }
        )
    }

    public func makeSignController(for request: ActiveSignRequest) -> SignSessionController {
        makeSignController(
            multisig: request.proposal.multisig.value,
            index: request.proposal.index.value,
            action: request.action,
            projection: request.proposal
        )
    }

    #if DEBUG
    /// Fixed fixture clock aligned with the bundled `core` fixtures so relative ages and lock
    /// countdowns stay realistic during Debug runs and simulator walkthroughs.
    public static let debugNowMs: Int64 = 1_796_385_500_000

    /// Loads Debug-bundle contract files via `ShellFixtures` with an ephemeral in-memory Ed25519
    /// signer and fixture signing backend so S09 -> S10 -> S11 works end-to-end without embedding
    /// fixture data or keys in Release builds.
    public static func debugDefault() -> ProposalsStore {
        let store = ProposalsStore(loadState: .loading, nowOverrideMs: debugNowMs)
        store.loadBundledDebugData()
        return store
    }

    public func resetDebugFixtures() {
        debugPresentedSignRequest = nil
        debugHoldProgressOverride = nil
        debugActiveSignController = nil
        loadBundledDebugData()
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

            // Bind the Controller member key in Debug fixtures to a fresh ephemeral Ed25519 key so
            // S11 runs real local transaction construction + CryptoKit Ed25519 verification.
            let ephemeralKey = Curve25519.Signing.PrivateKey()
            let ephemeralPubKey = Base58.encode(ephemeralKey.publicKey.rawRepresentation)
            let ephemeralAddr = try Address(ephemeralPubKey)

            let targetOldKey = set.snapshot.members.dropFirst().first(where: \.vote)?.key
                ?? set.snapshot.members.first(where: \.vote)?.key

            func remap(_ addr: Address) -> Address {
                if let targetOldKey, addr == targetOldKey {
                    return ephemeralAddr
                }
                return addr
            }

            let remappedMembers: [Member] = set.snapshot.members.map { member in
                guard let targetOldKey, member.key == targetOldKey else { return member }
                return Member(
                    key: ephemeralAddr,
                    initiate: member.initiate,
                    vote: member.vote,
                    execute: member.execute,
                    label: member.label,
                    kind: member.kind
                )
            }
            let remappedSnapshot = SquadronSnapshot(
                multisig: set.snapshot.multisig,
                createKey: set.snapshot.createKey,
                configAuthority: set.snapshot.configAuthority,
                threshold: set.snapshot.threshold,
                timeLockSec: set.snapshot.timeLockSec,
                transactionIndex: set.snapshot.transactionIndex,
                staleTransactionIndex: set.snapshot.staleTransactionIndex,
                rentCollector: set.snapshot.rentCollector,
                members: remappedMembers,
                vaults: set.snapshot.vaults,
                spendingLimits: set.snapshot.spendingLimits,
                slot: set.snapshot.slot
            )
            let remappedProposals: [ProposalView] = set.proposals.map { p in
                ProposalView(
                    multisig: p.multisig,
                    index: p.index,
                    kind: p.kind,
                    status: p.status,
                    stale: p.stale,
                    statusAt: p.statusAt,
                    executableAt: p.executableAt,
                    threshold: p.threshold,
                    rejectCutoff: p.rejectCutoff,
                    approved: p.approved.map(remap),
                    rejected: p.rejected.map(remap),
                    cancelled: p.cancelled.map(remap),
                    creator: remap(p.creator),
                    vaultIndex: p.vaultIndex,
                    memo: p.memo,
                    actions: p.actions,
                    flags: p.flags,
                    simulation: p.simulation,
                    executeCheck: p.executeCheck,
                    read: p.read,
                    pdas: p.pdas,
                    innerMessageB64: p.innerMessageB64
                )
            }

            self.snapshot = remappedSnapshot
            self.proposals = remappedProposals
            self.positions = set.positions
            if let projection = TreasuryDataStore.buildDebugProjection() {
                var contexts: [String: ProposalVenueContext] = [:]
                let solExposure = projection.overview.exposure.first(where: { $0.asset == "SOL" })
                for proposal in remappedProposals {
                    let matchingPos = set.positions.first { pos in
                        proposal.actions.contains { action in
                            switch action {
                            case .perpOpen(let payload): return payload.account == pos.account && payload.venue == pos.venue
                            case .perpClose(let payload): return payload.account == pos.account && payload.venue == pos.venue
                            default: return false
                            }
                        }
                    }
                    if matchingPos != nil || ProposalModel.isKeeper(proposal) {
                        contexts[proposal.index.value] = ProposalVenueContext(
                            markPrice: projection.solPrice,
                            position: matchingPos,
                            exposureLine: solExposure
                        )
                    }
                }
                self.venueContexts = contexts
            }
            let debugWallet = DebugFixtureSignWallet(walletName: "Phantom", privateKey: ephemeralKey)
            self.wallet = debugWallet
            self.signBackend = DebugFixtureSignBackend(
                snapshot: remappedSnapshot,
                proposals: remappedProposals,
                nowMs: nowOverrideMs ?? Self.debugNowMs
            )
            self.viewer = ProposalViewer(key: ephemeralPubKey, canSign: true, walletName: "Phantom")
            self.loadState = .loaded
        } catch {
            self.loadState = .error(ProposalWords.readError)
        }
    }
    #endif
}

#if DEBUG
/// Ephemeral in-memory Ed25519 signer used solely by Debug fixture sessions so S11 executes real
/// local transaction building and CryptoKit Ed25519 signature verification without hardcoded keys.
private actor DebugFixtureSignWallet: SignWallet {
    nonisolated let identity: SignWalletIdentity?
    private let privateKey: Curve25519.Signing.PrivateKey

    init(walletName: String, privateKey: Curve25519.Signing.PrivateKey) {
        self.privateKey = privateKey
        self.identity = SignWalletIdentity(
            walletName: walletName,
            publicKey: Base58.encode(privateKey.publicKey.rawRepresentation)
        )
    }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        let message = try ByteCodec.hexDecode(transaction.messageHex)
        let signature = try privateKey.signature(for: message)
        var wire = Data([1])
        wire.append(signature)
        wire.append(message)
        return SignWalletResult(
            signedTransactionB64: wire.base64EncodedString(),
            signature: Base58.encode(signature)
        )
    }
}

/// Offline Debug signing backend over bundled `core` fixtures. Builds real Squads v4 vote
/// transactions via `VoteTransactionBuilder` so S11 runs full local verification end to end.
private final class DebugFixtureSignBackend: SignChainBackend, @unchecked Sendable {
    private let lock = NSLock()
    private let snapshot: SquadronSnapshot
    private var proposalsByIndex: [String: ProposalView]
    private var lastActionBySig: [String: (index: String, action: SignSheetAction, member: String)] = [:]
    private let nowMs: Int64
    private let blockhash: String

    init(snapshot: SquadronSnapshot, proposals: [ProposalView], nowMs: Int64) {
        self.snapshot = snapshot
        self.proposalsByIndex = Dictionary(uniqueKeysWithValues: proposals.map { ($0.index.value, $0) })
        self.nowMs = nowMs
        self.blockhash = Base58.encode(Data(repeating: 0x55, count: 32))
    }

    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome {
        let proposal: ProposalView? = lock.withLock { proposalsByIndex[index] }
        guard let proposal else {
            throw SignPrepareError.failed("Proposal #\(index) not found.")
        }
        if !proposal.read.match {
            return .endpointMismatch(endpoints: proposal.read.endpoints)
        }
        let voters = snapshot.members.filter(\.vote).map(\.key.value)
        let executors = snapshot.members.filter(\.execute).map(\.key.value)
        let vaultAddr = proposal.vaultIndex.flatMap { idx in
            snapshot.vaults.first(where: { $0.index == idx })?.address.value
        }
        let payloadHash = ByteCodec.sha256Hex(Data((proposal.innerMessageB64 ?? proposal.index.value).utf8))
        return .verified(
            VerifiedSigningRead(
                endpoints: proposal.read.endpoints,
                slot: UInt64(proposal.read.accounts.map(\.slot).max() ?? snapshot.slot),
                multisig: proposal.multisig.value,
                index: proposal.index.value,
                txKind: proposal.kind,
                status: proposal.status,
                stale: proposal.stale,
                statusAtMs: proposal.statusAt,
                executableAtMs: proposal.executableAt,
                threshold: Int(proposal.threshold),
                timeLockSec: snapshot.timeLockSec,
                rejectCutoff: Int(proposal.rejectCutoff),
                voters: voters,
                executors: executors,
                approved: proposal.approved.map(\.value),
                rejected: proposal.rejected.map(\.value),
                cancelled: proposal.cancelled.map(\.value),
                vaultIndex: proposal.vaultIndex.map(Int.init),
                vaultAddress: vaultAddr,
                actions: proposal.actions,
                flags: proposal.flags,
                payloadHashHex: payloadHash,
                chainNowMs: nowMs,
                readAtMs: nowMs
            )
        )
    }

    func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool) {
        let vote: ProposalVote
        switch action {
        case .approve, .approveAndExecute, .execute: vote = .approve
        case .reject: vote = .reject
        case .cancel: vote = .cancel
        }
        let tx = try VoteTransactionBuilder.build(
            multisig: read.multisig,
            transactionIndex: read.index,
            member: member,
            vote: vote,
            blockhash: blockhash
        )
        lock.withLock {
            lastActionBySig["pending"] = (read.index, action, member)
        }
        return (tx, action == .execute || action == .approveAndExecute)
    }

    func sendSignedTransaction(_ signedB64: String) async throws -> String {
        let raw = try ByteCodec.decodeCanonicalBase64(signedB64)
        guard raw.count >= 65 else {
            throw SignPrepareError.failed("Invalid signed transaction.")
        }
        let sig = Base58.encode(raw.subdata(in: 1..<65))
        lock.withLock {
            if let pending = lastActionBySig["pending"],
               let old = proposalsByIndex[pending.index],
               let memberAddr = Address(rawValue: pending.member)
            {
                var approved = old.approved
                var rejected = old.rejected
                var cancelled = old.cancelled
                var status = old.status
                var executableAt = old.executableAt

                switch pending.action {
                case .approve:
                    if !approved.contains(memberAddr) { approved.append(memberAddr) }
                    if approved.count >= Int(old.threshold) {
                        status = .approved
                        executableAt = nowMs + snapshot.timeLockSec * 1000
                    }
                case .reject:
                    if !rejected.contains(memberAddr) { rejected.append(memberAddr) }
                    if rejected.count >= Int(old.rejectCutoff) {
                        status = .rejected
                    }
                case .cancel:
                    if !cancelled.contains(memberAddr) { cancelled.append(memberAddr) }
                    status = .cancelled
                case .execute, .approveAndExecute:
                    status = .executed
                }

                proposalsByIndex[pending.index] = ProposalView(
                    multisig: old.multisig,
                    index: old.index,
                    kind: old.kind,
                    status: status,
                    stale: old.stale,
                    statusAt: nowMs,
                    executableAt: executableAt,
                    threshold: old.threshold,
                    rejectCutoff: old.rejectCutoff,
                    approved: approved,
                    rejected: rejected,
                    cancelled: cancelled,
                    creator: old.creator,
                    vaultIndex: old.vaultIndex,
                    memo: old.memo,
                    actions: old.actions,
                    flags: old.flags,
                    simulation: old.simulation,
                    executeCheck: old.executeCheck,
                    read: old.read,
                    pdas: old.pdas,
                    innerMessageB64: old.innerMessageB64
                )
            }
        }
        return sig
    }

    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        RpcSignatureStatus(signature: signature, slot: UInt64(snapshot.slot + 1), confirmationStatus: .confirmed, err: nil)
    }
}
#endif

private struct ProposalUnconfiguredBackend: SignChainBackend {
    let message: String

    init(message: String? = nil) {
        self.message = message ?? LiveCompositionError.missingSecondaryEndpoint.localizedDescription
    }

    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome {
        throw SignPrepareError.failed(message)
    }

    func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool) {
        throw SignPrepareError.failed(message)
    }

    func sendSignedTransaction(_ signedB64: String) async throws -> String {
        throw SignPrepareError.failed(message)
    }

    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        throw SignPrepareError.failed(message)
    }
}
