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

private struct ProposalScope: Equatable {
    let multisig: String?
    let viewer: ProposalViewer
    let primary: String
    let secondary: String?
}

struct SubmissionStatus: Equatable, Identifiable {
    enum State: Equatable {
        case interrupted, pending, checking, confirmed, failed, expired

        var isSettled: Bool {
            self == .confirmed || self == .failed || self == .expired
        }
    }

    let record: PendingSubmissionRecord
    var state: State
    var id: String { "\(record.index)/\(record.action.rawValue)/\(record.signature ?? "wallet")" }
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

    /// Public reviews always use the phone's actual providers and current
    /// identity. Even a Debug walkthrough's fixture store stays isolated.
    #if DEBUG
    static let publicReviews = ProposalsStore.live()
    #else
    static var publicReviews: ProposalsStore { shared }
    #endif

    @Published private(set) var acceptedReview: UUID?

    @Published public var snapshot: SquadronSnapshot?
    @Published public var proposals: [ProposalView] = []
    @Published public var positions: [PerpPosition] = []
    @Published public var settlements: [String: Settlement] = [:]
    @Published public var venueContexts: [String: ProposalVenueContext] = [:]
    @Published public var loadState: ProposalsLoadState = .loading
    @Published public var viewer: ProposalViewer
    @Published private(set) var scopeID = UUID()
    @Published private(set) var submissions: [SubmissionStatus] = []
    private let pendingStore: any PendingSubmissionStoring
    private var liveScope: ProposalScope?
    private var readID = UUID()
    private var statusRun: UUID?
    private var signingControllers = NSHashTable<SignSessionController>.weakObjects()

    var selectedMultisig: String? { liveScope?.multisig ?? snapshot?.multisig.value }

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

    private var liveReloadHandler: ((String?) async -> Void)?
    private var detailIndex: String?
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
        pendingStore: any PendingSubmissionStoring = FilePendingSubmissionStore.shared,
        nowOverrideMs: Int64? = nil
    ) -> ProposalsStore {
        let store = ProposalsStore(
            loadState: .loading,
            viewer: Self.viewer(for: identity.mode),
            nowOverrideMs: nowOverrideMs,
            wallet: wallet,
            signBackend: nil,
            pendingStore: pendingStore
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
        // Use the emitted values. @Published delivers to subscribers before the property is set.
        Publishers.CombineLatest4(settings.$settings, identity.$mode, squadrons.$book, squadrons.$listedItems)
            .sink { [weak self] settings, mode, book, items in
                guard let self else { return }
                let keys = book.roster(listed: items.map(\.multisig.value)).active
                let selection = book.current.flatMap { keys.contains($0) ? $0 : nil } ?? keys.first
                let scope = ProposalScope(
                    multisig: selection, viewer: Self.viewer(for: mode),
                    primary: settings.primaryEndpoint, secondary: settings.secondaryEndpoint
                )
                guard scope != self.liveScope else { return }
                self.liveScope = scope
                self.scopeID = UUID()
                self.acceptedReview = nil
                self.statusRun = nil
                self.readID = UUID()
                self.detailIndex = nil
                for controller in self.signingControllers.allObjects { controller.invalidate() }
                self.signingControllers.removeAllObjects()
                self.viewer = scope.viewer
                self.snapshot = nil
                self.proposals = []
                self.settlements = [:]
                self.venueContexts = [:]
                self.positions = []
                self.submissions = []
                self.loadState = selection == nil ? .loaded : .loading
                self.rebuildLiveSignBackend(settings: settings, transport: rpcTransport)
                self.restoreSubmissions()
            }
            .store(in: &cancellables)

        liveReloadHandler = { [weak self, settings] index in
            guard let self else { return }
            if let err = self.signCompositionError {
                self.loadState = .error(err)
                return
            }
            guard let multisig = self.liveScope?.multisig, !multisig.isEmpty else {
                self.loadState = .loaded
                return
            }
            let request = UUID()
            self.readID = request
            if self.proposals.isEmpty { self.loadState = .loading }
            do {
                let reader = try LiveChainComposition.makeReader(
                    settings: settings.settings,
                    transport: rpcTransport,
                    nowProvider: { [nowOverrideMs = self.nowOverrideMs] in nowOverrideMs ?? KitTime.unixMs(Date()) }
                )
                if self.acceptedReview != nil {
                    try await reader.dualRpc.verifyMainnet()
                }
                let loaded = try await reader.loadSquadronHomeAndProposals(multisig: multisig, includingIndex: index)
                guard request == self.readID, !Task.isCancelled else { return }
                guard loaded.snapshot.multisig.value == multisig,
                      loaded.proposals.allSatisfy({ $0.multisig.value == multisig && $0.read.match })
                else {
                    self.failLiveRead(ProposalWords.mismatchTitle)
                    return
                }
                self.snapshot = loaded.snapshot
                self.proposals = loaded.proposals
                self.loadState = .loaded
            } catch {
                guard request == self.readID, !Task.isCancelled else { return }
                self.failLiveRead(error is VerificationMismatchError ? ProposalWords.mismatchTitle : ProposalWords.readError)
            }
        }
    }

    /// Called only by the confirmation button. A changed account, provider,
    /// import, lock state or selection invalidates the entire preview.
    func acceptReview(
        _ checked: VerifiedProposalLookup, request: ProposalLookup,
        squadrons: SquadronsStore, foreground: Bool
    ) -> Bool {
        guard foreground, checked.request == request, request.scope == scopeID, acceptedReview != request.id,
              let scope = liveScope, scope.multisig == request.currentSquadron,
              squadrons.currentMultisig == request.currentSquadron,
              scope.primary == request.settings.primaryEndpoint,
              scope.secondary == request.settings.secondaryEndpoint,
              scope.viewer == Self.viewer(for: request.mode) else { return false }
        let multisig = request.link.multisig
        if !squadrons.activeRows.contains(where: { $0.multisig == multisig }) {
            squadrons.addSquadron(multisig, preview: checked.preview)
        }
        squadrons.openSquadron(multisig)
        guard selectedMultisig == multisig, squadrons.currentMultisig == multisig else { return false }
        squadrons.updateVerifiedThreshold(checked.snapshot)
        readID = UUID()
        detailIndex = request.link.index
        snapshot = checked.snapshot
        proposals = [checked.proposal]
        loadState = .loaded
        acceptedReview = request.id
        return true
    }

    private func failLiveRead(_ message: String) {
        snapshot = nil
        proposals = []
        loadState = .error(message)
        for controller in signingControllers.allObjects { controller.invalidate() }
        signingControllers.removeAllObjects()
    }

    private func rebuildLiveSignBackend(settings: AppSettings, transport: (any RpcTransport)?) {
        do {
            let backend = try LiveChainComposition.makeSignBackend(
                settings: settings,
                transport: transport,
                nowProvider: { [nowOverrideMs] in nowOverrideMs ?? KitTime.unixMs(Date()) }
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
        pendingStore: any PendingSubmissionStoring = InMemoryPendingSubmissionStore(),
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
        self.pendingStore = pendingStore
        self.reloadHandler = reloadHandler
    }

    public var currentNowMs: Int64 {
        nowOverrideMs ?? KitTime.unixMs(Date())
    }

    private var currentSigner: String? {
        guard viewer.canSign, let key = viewer.key, let identity = wallet?.identity,
              identity.publicKey == key, identity.walletName == viewer.walletName else { return nil }
        return key
    }

    private func restoreSubmissions() {
        guard let multisig = selectedMultisig, let signer = currentSigner else {
            submissions = []
            return
        }
        let records = pendingStore.loadPending(multisig: multisig, signer: signer)
        let settled = submissions.filter { row in
            row.state.isSettled && row.record.multisig == multisig && row.record.signer == signer
                && !records.contains { $0.index == row.record.index && $0.action == row.record.action }
        }
        submissions = records.map { record in
            SubmissionStatus(record: record, state: record.stage == .awaitingWallet ? .interrupted : .pending)
        } + settled
    }

    private func isOwned(_ record: PendingSubmissionRecord) -> Bool {
        signingControllers.allObjects.contains { $0.owns(record) }
    }

    /// Called on startup, foreground unlock and list re-entry. Only read status for saved
    /// signatures. A wallet callback without the in-memory review can never authorize a send.
    public func resumePending() async {
        guard statusRun == nil, !Task.isCancelled else { return }
        restoreSubmissions()
        guard let backend = signBackend, let signer = currentSigner else { return }
        let run = UUID()
        statusRun = run
        defer {
            if statusRun == run {
                statusRun = nil
                restoreSubmissions()
            }
        }
        var settled = false
        for row in submissions where row.state == .pending {
            let record = row.record
            guard statusRun == run, !Task.isCancelled, signer == currentSigner else { return }
            guard let signature = record.signature, !isOwned(record),
                  let index = submissions.firstIndex(of: row)
            else { continue }
            submissions[index].state = .checking
            let outcome = try? await backend.checkSignatureStatus(
                signature, lastValidBlockHeight: record.lastValidBlockHeight
            )
            guard statusRun == run, !Task.isCancelled, signer == currentSigner else { return }
            guard !isOwned(record), let position = submissions.firstIndex(where: { $0.record == record }) else {
                continue
            }
            let state: SubmissionStatus.State
            switch outcome {
            case .landed(let status) where status.signature == signature: state = .confirmed
            case .failedOnChain(_, let status) where status.signature == signature: state = .failed
            case .expired: state = .expired
            default: state = .pending
            }
            if state.isSettled, pendingStore.clearIfMatching(record) {
                submissions[position].state = state
                settled = true
            } else {
                submissions[position].state = .pending
            }
        }
        if settled, statusRun == run, !Task.isCancelled { await liveReloadHandler?(detailIndex) }
    }

    func dismissSubmission(_ row: SubmissionStatus) {
        guard submissions.contains(row), row.record.signer == currentSigner,
              row.record.multisig == selectedMultisig, !isOwned(row.record) else { return }
        if row.state == .interrupted {
            guard row.record.stage == .awaitingWallet, pendingStore.clearIfMatching(row.record) else { return }
        } else if !row.state.isSettled {
            return
        }
        submissions.removeAll { $0 == row }
    }

    public func proposal(multisig: String, index: String) -> ProposalView? {
        guard selectedMultisig == multisig, snapshot?.multisig.value == multisig, loadState == .loaded else {
            return nil
        }
        return proposals.first { $0.multisig.value == multisig && $0.index.value == index }
    }

    public func proposal(index: String) -> ProposalView? {
        guard let multisig = selectedMultisig else { return nil }
        return proposal(multisig: multisig, index: index)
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

    func openProposals(index: String? = nil) async {
        detailIndex = index
        await resumePending()
        guard !Task.isCancelled else { return }
        if liveReloadHandler != nil || loadState == .loading { await reload() }
    }

    public func reload() async {
        if let reloadHandler {
            await reloadHandler()
            return
        }
        if let liveReloadHandler {
            await liveReloadHandler(detailIndex)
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
        guard selectedMultisig == read.multisig, snapshot?.multisig.value == read.multisig,
              let idx = proposals.firstIndex(where: { $0.multisig.value == read.multisig && $0.index.value == read.index }) else {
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
            actions: read.actions,
            flags: read.flags,
            simulation: nil,
            executeCheck: nil,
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
        pendingSubmissionStore: (any PendingSubmissionStoring)? = nil
    ) -> SignSessionController {
        let backend: any SignChainBackend = signBackend
            ?? ProposalUnconfiguredBackend(message: signCompositionError)
        let scope = scopeID
        let controller = SignSessionController(
            multisig: multisig,
            index: index,
            action: action,
            projection: projection,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: pendingSubmissionStore ?? pendingStore,
            nowProvider: { [nowOverrideMs] in nowOverrideMs ?? KitTime.unixMs(Date()) },
            onCompleted: { [weak self] after, _ in
                Task { @MainActor in
                    guard let self, self.scopeID == scope else { return }
                    self.applyCompletedRead(after)
                    await self.liveReloadHandler?(after.index)
                }
            }
        )
        controller.isCurrentScope = { [weak self] in
            guard let self, self.scopeID == scope else { return false }
            if self.signCompositionError != nil { return true } // The unavailable backend reports its setup error.
            guard self.selectedMultisig == multisig, self.currentSigner != nil else { return false }
            if let projection {
                return projection.multisig.value == multisig && projection.index.value == index
                    && self.proposal(multisig: multisig, index: index) != nil
            }
            return true
        }
        controller.onSubmissionChange = { [weak self] in
            guard let self, self.scopeID == scope else { return }
            self.restoreSubmissions()
        }
        signingControllers.add(controller)
        return controller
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

    public func resetDebugFixtures(replayTransfer: Bool = false) {
        debugPresentedSignRequest = nil
        debugHoldProgressOverride = nil
        debugActiveSignController = nil
        loadBundledDebugData(replayTransfer: replayTransfer)
    }

    public func loadBundledDebugData(replayTransfer: Bool = false) {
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
                // The walkthrough replays the invoice at its first vote, before cancellation.
                // Keep #6 unchanged so the real partial-close restriction is exercised.
                let replay = replayTransfer && p.index.value == "2" && p.status == .cancelled
                    && p.actions.first?.kind == "transfer"
                let approved = p.approved.map(remap)
                return ProposalView(
                    multisig: p.multisig,
                    index: p.index,
                    kind: p.kind,
                    status: replay ? .active : p.status,
                    stale: p.stale,
                    statusAt: p.statusAt,
                    executableAt: replay ? nil : p.executableAt,
                    threshold: p.threshold,
                    rejectCutoff: p.rejectCutoff,
                    approved: replay ? Array(approved.filter { $0 != ephemeralAddr }.prefix(1)) : approved,
                    rejected: replay ? [] : p.rejected.map(remap),
                    cancelled: replay ? [] : p.cancelled.map(remap),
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
    // This offline Debug scenario owns both the fixture wallet and the simulated ledger.
    func verifyMainnet() async throws { try Task.checkCancellation() }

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
