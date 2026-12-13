import ChainCore
import Foundation
import SwiftUI

enum RegistrationPhase: Equatable {
    case idle, restoring, editing, preparing, ready, checking, wallet, unlocking, sending
    case pending, blocked, confirmed
}

@MainActor
final class RegistrationSession: ObservableObject {
    typealias Install = @MainActor (RegistrationRecord, SquadronPreview) -> Void

    @Published private(set) var phase = RegistrationPhase.idle
    @Published private(set) var review: ReviewedSquadronCreation?
    @Published private(set) var receipt: RegistrationRecord?
    @Published private(set) var message: String?
    private(set) var task: Task<Void, Never>?
    private(set) var name = ""
    private(set) var walletName = ""

    private let creator: String
    private let wallet: any SignWallet
    private let journal: RegistrationJournal
    private let environment: @MainActor () -> CreationEnvironment
    private let install: Install
    private var foreground = CreationForeground()
    private var verifiedIdentity: SignWalletIdentity?
    private var reviewedContext: CreationEnvironment?
    private var client: SquadronCreationComposer?
    private var claim: RegistrationRecord?
    private var run = UUID()

    init(
        creator: String, wallet: any SignWallet = DeeplinkWalletManager.shared,
        journal: RegistrationJournal? = nil, environment: @escaping @MainActor () -> CreationEnvironment = { .live },
        install: Install? = nil
    ) {
        self.creator = creator
        self.wallet = wallet
        self.journal = journal ?? .shared
        self.environment = environment
        self.install = install ?? { record, preview in
            Self.save(record, preview: preview, to: SquadronsStore.shared)
        }
    }

    static func save(_ record: RegistrationRecord, preview: SquadronPreview, to store: SquadronsStore) {
        let address = record.proof.multisig
        store.addSquadron(address, preview: preview)
        if !record.name.isEmpty { store.renameSquadron(address, to: record.name) }
        store.openSquadron(address)
    }

    private func scope(_ context: CreationEnvironment, signing: Bool) throws {
        try Task.checkCancellation()
        let current = environment()
        guard !foreground.cancelled, context.scope == current.scope, context.mode == current.mode,
              context.settings.primaryEndpoint == current.settings.primaryEndpoint,
              context.settings.secondaryEndpoint == current.settings.secondaryEndpoint,
              case .wallet(let app, let key) = current.mode, creator == key
        else { throw RegistrationError.changed }
        if signing {
            guard let identity = verifiedIdentity, identity.publicKey == key,
                  identity.walletName == app.displayName, wallet.identity == identity
            else { throw RegistrationError.unsupported }
        }
    }

    func appear(allowed: Bool) {
        if foreground.cancelled { foreground = CreationForeground() }
        foreground.update(allowed)
        if allowed, phase == .idle || phase == .pending { refresh() }
    }

    func refresh() {
        guard foreground.allowed, phase == .idle || phase == .pending || phase == .blocked else { return }
        let token = UUID()
        run = token
        phase = .restoring
        message = nil
        task = Task { await restore(token) }
    }

    private func restore(_ token: UUID) async {
        guard token == run else { return }
        do {
            let context = environment()
            try scope(context, signing: false)
            guard let entry = try journal.load(creator: creator) else {
                receipt = nil
                phase = .editing
                return
            }
            receipt = entry
            guard !journal.owns(entry) else { throw RegistrationError.conflict }
            guard let signature = entry.signature else {
                // Sign-only handoff never sends. No durable signature means
                // broadcast could not yet have begun on this device.
                try journal.clear(entry)
                receipt = nil
                message = RegistrationError.interrupted.localizedDescription
                phase = .editing
                return
            }
            let rpc = try LiveChainComposition.makeRpcClient(settings: context.settings, transport: context.transport)
            let outcome = try await SquadronCreationComposer(rpc: rpc).check(entry.proof, signature: signature)
            try await finish(outcome, entry: entry, context: context, rpc: rpc, token: token)
        } catch {
            guard run == token else { return }
            phase = receipt?.signature == nil ? .blocked : .pending
            message = Self.explain(error)
        }
    }

    func prepare(_ request: SquadronCreationRequest, name: String) {
        guard foreground.allowed, phase == .editing else { return }
        let token = UUID()
        run = token
        phase = .preparing
        message = nil
        task = Task {
            guard self.run == token else { return }
            do {
                let context = environment()
                verifiedIdentity = wallet.identity
                try scope(context, signing: true)
                guard request.creator == creator, RegistrationDraft.accepts(name: name) else { throw RegistrationError.changed }
                guard try journal.load(creator: creator) == nil else { throw RegistrationError.conflict }
                let rpc = try LiveChainComposition.makeRpcClient(settings: context.settings, transport: context.transport)
                let client = SquadronCreationComposer(rpc: rpc)
                let review = try await client.prepare(request)
                guard run == token else { return }
                try scope(context, signing: true)
                try wallet.preflightPayloadSize(review.transaction)
                self.name = name
                walletName = verifiedIdentity?.walletName ?? ""
                self.client = client
                reviewedContext = context
                self.review = review
                phase = .ready
            } catch {
                guard run == token else { return }
                failBeforeSending(error)
            }
        }
    }

    func edit() {
        guard phase == .ready || phase == .preparing else { return }
        run = UUID()
        task?.cancel()
        review = nil
        client = nil
        reviewedContext = nil
        phase = .editing
    }

    /// The only entry point to a wallet. Claim the state synchronously so
    /// overlapping gestures cannot launch another request for this review.
    func confirm() {
        guard foreground.allowed, phase == .ready, let review, let client, let context = reviewedContext else { return }
        let token = UUID()
        run = token
        phase = .checking
        task = Task { await submit(review, client: client, context: context, token: token) }
    }

    private func submit(
        _ review: ReviewedSquadronCreation, client: SquadronCreationComposer,
        context: CreationEnvironment, token: UUID
    ) async {
        guard token == run else { return }
        do {
            try scope(context, signing: true)
            try await client.revalidate(review)
            try scope(context, signing: true)
            guard run == token, foreground.allowed else { throw RegistrationError.changed }
            try wallet.preflightPayloadSize(review.transaction)
            let entry = RegistrationRecord(proof: review.proof, name: name)
            try journal.begin(entry)
            claim = entry
            phase = .wallet
            let response = try await wallet.signTransaction(review.transaction)
            guard run == token else { return }
            try scope(context, signing: true)
            let signature = try SignedTransactionVerifier.verify(
                unsigned: review.transaction, returned: response, expectedMemberKey: creator
            )
            try review.verifyWalletResponse(response.signedTransactionB64, reported: signature)
            repeat {
                if !foreground.allowed { phase = .unlocking }
                try await foreground.wait()
                try scope(context, signing: true)
                phase = .checking
                try await client.revalidate(review)
                try scope(context, signing: true)
            } while !foreground.allowed
            guard token == run else { return }
            let signed = try journal.attach(signature: signature, to: entry)
            claim = signed
            receipt = signed
            phase = .sending
            let sender = TransactionSender(rpc: client.rpc)
            let reported = try await sender.broadcastFirstRound(signedB64: response.signedTransactionB64)
            guard reported == signature else { throw RegistrationError.conflict }
            try scope(context, signing: false)
            let confirmation = try await sender.confirm(
                signature: signature, lastValidBlockHeight: signed.proof.lastValidBlockHeight,
                signedB64: nil
            )
            try scope(context, signing: false)
            let status = try await client.resolve(confirmation.outcome, proof: signed.proof, signature: signature)
            try await finish(status, entry: signed, context: context, rpc: client.rpc, token: token)
        } catch {
            guard run == token else { return }
            if let claim, claim.signature != nil {
                journal.release(claim)
                self.claim = nil
                self.review = nil
                phase = .pending
                message = "The request may have reached the network. Check this signature before creating another squadron."
            } else { failBeforeSending(error) }
        }
    }

    private func finish(
        _ status: SquadronRegistrationStatus, entry: RegistrationRecord, context: CreationEnvironment,
        rpc: SolanaRpcClient, token: UUID
    ) async throws {
        guard token == run else { return }
        try scope(context, signing: false)
        guard try journal.load(creator: creator) == entry else { throw RegistrationError.conflict }
        switch status {
        case .confirmed:
            // Install the current verified threshold, including after a relaunch
            // where another member may already have updated the configuration.
            let read = try await rpc.readVerified([entry.proof.multisig], commitment: .confirmed, minContextSlot: entry.proof.slot)
            guard let account = read.accounts[0], !account.executable else { throw SquadronCreationError.receipt }
            let group = try SquadsAccounts.decodeVerifiedMultisig(account)
            guard group.createKey == entry.proof.createKey else { throw SquadronCreationError.receipt }
            let preview = SquadronPreview(
                multisig: entry.proof.multisig, threshold: Int(group.threshold),
                memberCount: group.members.filter { $0.permissions.canVote }.count, vaultCount: 1
            )
            try await foreground.wait()
            try scope(context, signing: false)
            guard token == run, try journal.load(creator: creator) == entry else { throw RegistrationError.conflict }
            install(entry, preview)
            try journal.clear(entry)
            receipt = entry
            phase = .confirmed
        case .expired, .failed:
            try journal.clear(entry)
            receipt = nil
            message = status == .expired
                ? "The transaction expired. Both providers checked that the squadron was never created."
                : "The network reported a failed transaction. Review the details before trying again."
            phase = .editing
        case .pending:
            journal.release(entry)
            message = "Waiting for both providers to confirm the creation and the new account."
            phase = .pending
        }
        review = nil
        claim = nil
    }

    private func failBeforeSending(_ error: Error) {
        if let claim {
            try? journal.clear(claim)
            journal.release(claim)
            self.claim = nil
        }
        review = nil
        message = Self.explain(error)
        if (error as? RegistrationError) == .conflict {
            phase = .blocked
        } else {
            phase = .editing
        }
    }

    /// Leaving the screen cancels an unsubmitted request. Once a signature
    /// has been persisted, only status recovery can clear the claim.
    func leave() {
        run = UUID()
        foreground.cancel()
        task?.cancel()
        if phase == .wallet, wallet.identity == verifiedIdentity { wallet.cancelPendingSign() }
        if let claim {
            if claim.signature == nil { try? journal.clear(claim) }
            journal.release(claim)
            self.claim = nil
        }
        review = nil
        client = nil
        reviewedContext = nil
        if phase != .confirmed { phase = .idle }
    }

    static func explain(_ error: Error) -> String {
        switch error {
        case let error as SquadronCreationError:
            if case .insufficient(let shortfall) = error {
                return "Add \(SendAmount.sol(shortfall)) to the connected wallet to cover creation and keep its rent reserve."
            }
            return error.localizedDescription
        case let error as RegistrationError: return error.localizedDescription
        case let error as RegistrationInputError: return error.localizedDescription
        case let error as MainnetVerificationError: return error.localizedDescription
        case let error as LiveCompositionError: return error.localizedDescription
        case let error as SignWalletError:
            switch error {
            case .declined: return "You closed the wallet. Nothing was sent."
            case .notConnected, .sessionBusy: return error.localizedDescription
            case .linkTooLarge, .payloadTooLarge:
                return error.localizedDescription +
                    " Check your wallet history for an earlier creation. If none landed, review the same members and threshold at \(ShellRegistry.webHost)/create with a browser wallet."
            case .invalidReturn: return SquadronCreationError.signature.localizedDescription
            case .failed: return "The wallet request failed. Reconnect your wallet and review again."
            }
        case is VerificationMismatchError: return "The two providers disagree. Refresh before trying again."
        case let error as VaultProposalError where error == .expired:
            return "This transaction expired. Review the costs again for a fresh transaction."
        default: return "Couldn’t verify creation with both providers. Check your connection and RPC settings."
        }
    }
}
