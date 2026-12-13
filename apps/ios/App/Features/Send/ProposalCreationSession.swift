import ChainCore
import Foundation
import SwiftUI

/// A signature always refers to creation of the proposal, never to execution of
/// the imported instructions. Only settled or durable outcomes carry a signature.
public enum NativeProposalOutcome: Equatable, Sendable {
    case submitted(signature: String, index: String, proposal: String)
    case pending(signature: String, index: String, proposal: String)
    case cancelled
    case failed(String)
}

enum CreationIntent: Sendable, Equatable {
    case payments(VaultPaymentRequest)
    case swap(SwapRequest)
    case jupiter(JupiterProposalRequest)
    case imported(VaultProposalRequest, source: String)
    case website(WebsiteRequest, source: String)
    case configuration(ConfigProposalRequest)

    var multisig: String {
        switch self {
        case .payments(let input): return input.balance.multisig
        case .swap(let request): return request.quote.input.multisig
        case .jupiter(let request): return request.multisig
        case .imported(let request, _): return request.multisig
        case .website(let request, _): return request.multisig
        case .configuration(let request): return request.multisig
        }
    }

    var creator: String {
        switch self {
        case .payments(let input): return input.creator
        case .swap(let request): return request.creator
        case .jupiter(let request): return request.creator
        case .imported(let request, _): return request.creator
        case .website(let request, _): return request.creator
        case .configuration(let request): return request.creator
        }
    }

    /// Display a canonical HTTPS origin. Do not let page titles or bidi controls imitate a site.
    var origin: String? {
        let text: String
        switch self {
        case .website(_, let source):
            guard source.hasPrefix("https://"), source == source.lowercased(),
                  !source.dropFirst(8).contains(":"), !source.dropFirst(8).contains("/"),
                  !source.contains("xn--") else { return nil }
            text = source
        case .imported(_, let source): text = source
        default: return nil
        }
        guard !text.isEmpty,
              text.utf8.count <= 320, text.utf8.allSatisfy({ (33...126).contains($0) }),
              !text.contains("%"), !text.contains("\\") else { return nil }
        let value = text.contains("://") ? text : "https://" + text
        guard let parts = URLComponents(string: value), parts.scheme?.lowercased() == "https",
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/", let host = parts.host?.lowercased(),
              !host.isEmpty, host.contains("."), !host.hasSuffix("."),
              host.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46 }),
              parts.port.map({ (1...65_535).contains($0) }) ?? true
        else { return nil }
        return "https://" + host + (parts.port.map { ":\($0)" } ?? "")
    }
}

enum PreparedCreation: Equatable, Sendable {
    case vault(ReviewedVaultProposal)
    case swap(ReviewedSwapProposal)
    case jupiter(ReviewedJupiterProposal)
    case website(ReviewedWebsiteProposal)
    case configuration(ReviewedConfigProposal)

    var transaction: UnsignedTransaction {
        switch self {
        case .vault(let review): return review.transaction
        case .swap(let review): return review.proposal.transaction
        case .jupiter(let review): return review.proposal.transaction
        case .website(let review): return review.proposal.transaction
        case .configuration(let review): return review.transaction
        }
    }

    func revalidate(rpc: SolanaRpcClient, swaps: JupiterBuildClient) async throws {
        switch self {
        case .vault(let review): try await VaultProposalComposer(rpc: rpc).revalidate(review)
        case .swap(let review): try await SwapProposalComposer(rpc: rpc, client: swaps).revalidate(review)
        case .jupiter(let review): try await JupiterProposalComposer(rpc: rpc).revalidate(review)
        case .website(let review): try await review.revalidate(rpc: rpc, client: swaps)
        case .configuration(let review): try await ConfigProposalComposer(rpc: rpc).revalidate(review)
        }
    }
}

enum CreationPhase: Equatable {
    case idle, preparing, ready, checking, wallet, unlocking, sending
    case confirmed(CreationReceipt), pending(CreationReceipt), failed(String), cancelled

    var busy: Bool {
        switch self {
        case .preparing, .checking, .wallet, .unlocking, .sending: return true
        default: return false
        }
    }

    var outcome: NativeProposalOutcome? {
        switch self {
        case .confirmed(let entry), .pending(let entry):
            guard let signature = entry.signature else { return .failed(CreationError.storage.localizedDescription) }
            if case .confirmed = self {
                return .submitted(signature: signature, index: entry.index, proposal: entry.proposal)
            }
            return .pending(signature: signature, index: entry.index, proposal: entry.proposal)
        case .failed(let message): return .failed(message)
        case .cancelled: return .cancelled
        default: return nil
        }
    }
}

/// A wallet redirect can arrive while iOS still covers the app. No polling or timeout
/// can turn a locked foreground into consent. Closing the review wakes any waiter.
@MainActor
final class CreationForeground {
    private var waiter: CheckedContinuation<Void, Never>?
    private(set) var allowed = false
    private(set) var cancelled = false

    func update(_ value: Bool) {
        allowed = value && !cancelled
        if allowed || cancelled {
            let continuation = waiter
            waiter = nil
            continuation?.resume()
        }
    }

    func cancel() {
        cancelled = true
        update(false)
    }

    func wait() async throws {
        while !allowed && !cancelled {
            try Task.checkCancellation()
            guard waiter == nil else { throw CreationError.conflict }
            await withCheckedContinuation { waiter = $0 }
        }
        try Task.checkCancellation()
        if cancelled { throw CancellationError() }
    }
}

struct CreationEnvironment {
    let scope: UUID
    let multisig: String?
    let mode: IdentityMode
    let settings: AppSettings
    let transport: (any RpcTransport)?

    @MainActor static var live: Self {
        Self(scope: ProposalsStore.shared.scopeID, multisig: SquadronsStore.shared.currentMultisig,
             mode: IdentityStore.shared.mode, settings: SettingsStore.shared.settings, transport: nil)
    }
}

@MainActor
final class ProposalCreationSession: ObservableObject {
    let intent: CreationIntent
    let foreground = CreationForeground()
    @Published private(set) var phase: CreationPhase = .idle
    @Published private(set) var prepared: PreparedCreation?
    var review: ReviewedVaultProposal? {
        if case .vault(let value) = prepared { return value }
        if case .jupiter(let value) = prepared { return value.proposal }
        if case .website(let value) = prepared { return value.proposal }
        return swapReview?.proposal
    }
    var swapReview: ReviewedSwapProposal? {
        if case .swap(let value) = prepared { return value }
        if case .website(let value) = prepared { return value.swap }
        return nil
    }
    var jupiterReview: ReviewedJupiterProposal? {
        if case .jupiter(let value) = prepared { return value }
        return nil
    }
    var website: WebsiteRequest? {
        if case .website(let value) = prepared { return value.request }
        return nil
    }
    @Published private(set) var walletName = ""
    private(set) var proposalHistory: URL?

    private let wallet: any SignWallet
    private let journal: CreationJournal
    private let swaps: JupiterBuildClient
    private var settings: AppSettings?
    private let current: @MainActor () -> Bool
    private let walletHandoff: @MainActor (Bool) -> Void
    private let environment: @MainActor () -> CreationEnvironment
    private var rpc: SolanaRpcClient?
    private var scope: UUID?
    private var identity: SignWalletIdentity?
    private var claim: CreationReceipt?
    private(set) var task: Task<Void, Never>?

    init(
        intent: CreationIntent, wallet: any SignWallet = DeeplinkWalletManager.shared,
        journal: CreationJournal? = nil, environment: @escaping @MainActor () -> CreationEnvironment = { .live },
        swaps: JupiterBuildClient = JupiterBuildClient(),
        walletHandoff: @escaping @MainActor (Bool) -> Void = { _ in },
        isCurrent: @escaping @MainActor () -> Bool
    ) {
        self.intent = intent
        self.wallet = wallet
        self.journal = journal ?? .shared
        self.environment = environment
        self.swaps = swaps
        self.walletHandoff = walletHandoff
        current = isCurrent
    }

    static func explain(_ error: Error) -> String {
        switch error {
        case let error as MainnetVerificationError: return error.localizedDescription
        case let error as VaultProposalError: return error.localizedDescription
        case let error as SwapError: return error.localizedDescription
        case let error as JupiterPositionError: return error.localizedDescription
        case let error as WebsiteRequestError: return error.localizedDescription
        case let error as GovernanceError: return error.localizedDescription
        case let error as CreationError: return error.localizedDescription
        case let error as LiveCompositionError: return error.localizedDescription
        case let error as SignWalletError:
            switch error {
            case .notConnected, .sessionBusy, .declined: return error.localizedDescription
            case .linkTooLarge, .payloadTooLarge:
                return error.localizedDescription +
                    " Check Proposals on \(ShellRegistry.webHost) for an earlier submission. If none landed, rebuild and review the full proposal there with a browser wallet."
            case .invalidReturn: return "The returned signature or transaction did not match this review."
            case .failed: return "The wallet request failed. Reconnect and start a new review."
            }
        case is VerificationMismatchError: return "The two providers disagree. Wait and refresh before trying again."
        case is TransactionBuildError: return "These instructions cannot be proposed safely in one transaction."
        default: return "Couldn’t verify the proposal on both providers. Check your connection and RPC settings."
        }
    }

    private func fail(_ error: Error) {
        if let walletError = error as? SignWalletError, (try? Base58.decodePublicKey(intent.multisig)) != nil {
            switch walletError {
            case .linkTooLarge, .payloadTooLarge:
                // Send neither a draft nor any signature to the web app.
                var link = URLComponents()
                link.scheme = "https"
                link.host = ShellRegistry.webHost
                link.path = "/s/\(intent.multisig)/proposals"
                proposalHistory = link.url
            default: break
            }
        }
        phase = .failed(Self.explain(error))
    }

    private func checkScope() throws {
        try Task.checkCancellation()
        let context = environment()
        guard !foreground.cancelled, current(),
              scope == context.scope, context.multisig == intent.multisig,
              case .wallet(let app, let key) = context.mode,
              key == intent.creator, let identity, identity.publicKey == key, identity.walletName == app.displayName,
              wallet.identity == identity else { throw CreationError.stale }
        if case .payments = intent, settings != context.settings { throw CreationError.stale }
        if case .jupiter(let request) = intent {
            guard settings == context.settings else { throw CreationError.stale }
            guard request.plan.isCurrent(now: Int64(Date().timeIntervalSince1970 * 1_000))
            else { throw JupiterPositionError.stale }
        }
        if case .swap(let request) = intent {
            guard settings == context.settings else { throw CreationError.stale }
            guard request.quote.isFresh() else { throw SwapError.expired }
        }
        if case .website(let request, _) = intent {
            guard !request.hasBudget else { throw WebsiteRequestError.budget }
            guard settings == context.settings else { throw CreationError.stale }
            if let trade = swapReview, !trade.request.quote.isFresh() { throw SwapError.expired }
        }
    }

    func start() async {
        guard phase == .idle, foreground.allowed else { return }
        phase = .preparing
        do {
            if case .imported = intent, intent.origin == nil { throw CreationError.invalidSource }
            if case .website(_, let source) = intent, intent.origin != source { throw CreationError.invalidSource }
            let context = environment()
            scope = context.scope
            settings = context.settings
            identity = wallet.identity
            guard let identity else { throw CreationError.disconnected }
            walletName = identity.walletName
            try checkScope()
            if let previous = try journal.load(multisig: intent.multisig, creator: intent.creator) {
                // Never attribute an older submission to a new browser request.
                if previous.signature == nil, !journal.owns(previous) {
                    try journal.clear(previous)
                    throw CreationError.interrupted
                }
                throw CreationError.conflict
            }
            let client = try LiveChainComposition.makeRpcClient(settings: context.settings, transport: context.transport)
            let composer = VaultProposalComposer(rpc: client)
            let checked: PreparedCreation
            switch intent {
            case .payments(let input): checked = .vault(try await composer.preparePayments(input))
            case .swap(let request):
                checked = .swap(try await SwapProposalComposer(rpc: client, client: swaps).prepare(request))
            case .jupiter(let request):
                checked = .jupiter(try await JupiterProposalComposer(rpc: client).prepare(request))
            case .imported(let request, _): checked = .vault(try await composer.prepare(request))
            case .website(let request, _):
                checked = .website(try await request.prepare(rpc: client, client: swaps))
            case .configuration(let request):
                checked = .configuration(try await ConfigProposalComposer(rpc: client).prepare(request))
            }
            try checkScope()
            try wallet.preflightPayloadSize(checked.transaction)
            self.rpc = client
            prepared = checked
            phase = .ready
        } catch {
            if !foreground.cancelled { fail(error) }
        }
    }

    /// The hold is the only entry point for a wallet session. Leave .ready synchronously,
    /// before launching work, so repeated gestures cannot create a second request.
    func confirm() {
        guard phase == .ready, foreground.allowed, let prepared, let rpc else { return }
        phase = .checking
        task = Task { await submit(prepared, rpc: rpc) }
    }

    private func submit(_ review: PreparedCreation, rpc: SolanaRpcClient) async {
        var redirect = false
        defer { if redirect { walletHandoff(false) } }
        do {
            try checkScope()
            try await review.revalidate(rpc: rpc, swaps: swaps)
            try checkScope()
            guard foreground.allowed else { throw CreationError.stale }
            try wallet.preflightPayloadSize(review.transaction)
            let entry = try CreationReceipt.make(review)
            try journal.begin(entry)
            claim = entry
            try checkScope()
            phase = .wallet
            // A browser grant may survive this one deliberate sign-only
            // redirect. Ordinary background changes still end the grant.
            if case .website = intent {
                redirect = true
                walletHandoff(true)
                try checkScope()
            }
            let signed = try await wallet.signTransaction(review.transaction)
            try checkScope()
            let signature = try SignedTransactionVerifier.verify(
                unsigned: review.transaction, returned: signed, expectedMemberKey: entry.creator
            )
            // Keep signed bytes only in this task. If the app locks during revalidation,
            // wait for the next unlock and repeat the full read before proceeding.
            repeat {
                if !foreground.allowed { phase = .unlocking }
                try await foreground.wait()
                try checkScope()
                if redirect {
                    redirect = false
                    walletHandoff(false)
                    try checkScope()
                }
                phase = .checking
                try await review.revalidate(rpc: rpc, swaps: swaps)
                try checkScope()
            } while !foreground.allowed
            let pending = try journal.attach(signature: signature, to: entry)
            claim = pending
            try checkScope()
            phase = .sending
            let sender = TransactionSender(rpc: rpc)
            let reported = try await sender.broadcastFirstRound(signedB64: signed.signedTransactionB64)
            // A mismatched reply never replaces the locally verified signature or starts a resend.
            guard reported == signature else { throw CreationError.conflict }
            let result = try await sender.confirm(
                signature: signature, lastValidBlockHeight: pending.lastValidBlockHeight,
                signedB64: signed.signedTransactionB64
            )
            let resolution = try await CreationStatus(rpc: rpc).resolve(result.outcome, entry: pending)
            try Task.checkCancellation()
            guard !foreground.cancelled else { return }
            try finish(resolution, entry: pending)
        } catch {
            guard !foreground.cancelled else { return }
            if let entry = claim, entry.signature != nil {
                journal.release(entry)
                claim = nil
                phase = .pending(entry)
            } else {
                if let entry = claim {
                    try? journal.clear(entry)
                    journal.release(entry)
                    claim = nil
                }
                if let walletError = error as? SignWalletError, walletError == .declined {
                    phase = .cancelled
                } else {
                    fail(error)
                }
            }
        }
    }

    private func finish(_ resolution: CreationResolution, entry: CreationReceipt) throws {
        if resolution == .pending {
            journal.release(entry)
        } else {
            try journal.clear(entry)
        }
        claim = nil
        switch resolution {
        case .confirmed:
            phase = .confirmed(entry)
            Task { await ProposalsStore.shared.reload() }
        case .pending: phase = .pending(entry)
        case .failed: phase = .failed(CreationError.failed.localizedDescription)
        case .expired: phase = .failed(CreationError.expired.localizedDescription)
        }
    }

    func close() {
        guard !foreground.cancelled else { return }
        foreground.cancel()
        task?.cancel()
        if let entry = claim {
            if phase == .wallet && journal.owns(entry) { wallet.cancelPendingSign() }
            if entry.signature == nil {
                try? journal.clear(entry)
            } else {
                phase = .pending(entry)
            }
            journal.release(entry)
            claim = nil
        }
        if phase.outcome == nil { phase = .cancelled }
    }
}
