import ChainCore
import Combine
import Foundation

/// Only this opaque handle crosses into the view hierarchy. Even a retained
/// handle is worthless after expiry, a scope change, a lock or an explicit end.
struct AdvisoryGrant: Identifiable, Equatable, Sendable {
    let id = UUID()
    let context: AlertContext
    let expiresAt: Int64
}

struct AdvisoryConsent: Identifiable, Sendable {
    let id = UUID()
    let context: AlertContext
    let proof: MemberAlertSignIn
}

/// The member API issues a bearer session for a verified address. Its use is
/// deliberately narrower here. Alerts and private agent history have separate
/// consent, never share a bearer, and never cause one another to open a wallet.
@MainActor
final class AdvisoryAccess: ObservableObject {
    static let shared = AdvisoryAccess()

    @Published private(set) var context: AlertContext?
    @Published private(set) var active = false
    @Published private(set) var grant: AdvisoryGrant?
    @Published private(set) var review: AdvisoryConsent?
    @Published private(set) var busy = false
    @Published private(set) var issue: MemberAlertError?

    private let api: MemberAlertAPI
    private let current: @MainActor () -> AlertContext?
    private let now: () -> Int64
    private let read: @MainActor (AlertContext) async throws -> Void
    private let sign: @MainActor (MemberAlertSignIn) async throws -> String
    private var session: MemberAlertSession?
    private var foreground: CreationForeground?
    private var operation: UUID?
    private var task: Task<Void, Never>?
    private var expiry: Task<Void, Never>?

    init(
        api: MemberAlertAPI = MemberAlertAPI(),
        current: @escaping @MainActor () -> AlertContext? = { AlertContext.current() },
        now: @escaping () -> Int64 = { KitTime.unixMs(Date()) },
        read: @escaping @MainActor (AlertContext) async throws -> Void = {
            try await MemberAlertVerification.read($0, requireMember: true, index: nil)
        },
        sign: @escaping @MainActor (MemberAlertSignIn) async throws -> String = {
            try await DeeplinkWalletManager.shared.signAgentReview($0)
        }
    ) {
        self.api = api
        self.current = current
        self.now = now
        self.read = read
        self.sign = sign
    }

    func activate(_ next: AlertContext?, active: Bool) {
        if next != context {
            end()
            context = next
        }
        if self.active != active { self.active = active }
        foreground?.update(active)
        if !active {
            if grant != nil { grant = nil }
            if !busy { review = nil }
        } else if let context, let session {
            if !session.matches(context, now: now(), purpose: .advisory) {
                end(.expired)
            } else if grant == nil {
                grant = AdvisoryGrant(context: context, expiresAt: session.expiresAt)
            }
        }
    }

    func authorized(_ handle: AdvisoryGrant) throws -> MemberAlertSession {
        guard active, let context, context == current(), grant == handle, context == handle.context
        else { throw MemberAlertError.changed }
        guard let session, session.matches(context, now: now(), purpose: .advisory) else {
            end(.expired)
            throw MemberAlertError.expired
        }
        return session
    }

    func end(_ issue: MemberAlertError? = nil) {
        operation = nil
        task?.cancel()
        task = nil
        foreground?.cancel()
        foreground = nil
        expiry?.cancel()
        expiry = nil
        grant = nil
        session = nil
        review = nil
        busy = false
        self.issue = issue
    }

    func prepare() {
        guard !busy, review == nil, grant == nil, active,
              let context, context.trusted, context == current() else { return }
        run { id in
            try await self.read(context)
            try self.check(context, id: id)
            let proof = try MemberAlertSignIn(
                address: context.scope.member, multisig: context.scope.multisig,
                apiOrigin: MemberAlertSignIn.apiOrigin, now: self.now(), purpose: .advisory
            )
            self.review = AdvisoryConsent(context: context, proof: proof)
        }
    }

    func confirm(_ selected: AdvisoryConsent) {
        guard !busy, active, let review, selected.id == review.id else { return }
        self.review = nil
        let context = review.context
        let foreground = CreationForeground()
        foreground.update(true)
        self.foreground = foreground
        run { id in
            try self.check(context, id: id)
            try await self.read(context)
            try self.check(context, id: id)
            guard review.proof.canSign(now: self.now()) else { throw MemberAlertError.expired }
            let signature = try await self.sign(review.proof)
            try await foreground.wait()
            try self.check(context, id: id)
            try await self.read(context)
            try self.check(context, id: id)
            guard review.proof.canSign(now: self.now()) else { throw MemberAlertError.expired }
            let session = try await self.api.signIn(review.proof, signature: signature, context: context, now: self.now())
            try self.check(context, id: id)
            let timestamp = self.now()
            guard session.matches(context, now: timestamp, purpose: .advisory)
            else { throw MemberAlertError.expired }
            self.session = session
            self.grant = AdvisoryGrant(context: context, expiresAt: session.expiresAt)
            self.expiry = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(session.expiresAt - timestamp)) }
                catch { return }
                self?.end(.expired)
            }
        }
    }

    private func check(_ expected: AlertContext, id: UUID) throws {
        try Task.checkCancellation()
        guard active, operation == id, expected.trusted, context == expected, current() == expected
        else { throw MemberAlertError.changed }
    }

    private func run(_ work: @escaping @MainActor (UUID) async throws -> Void) {
        let id = UUID()
        operation = id
        busy = true
        issue = nil
        task = Task {
            var failure: MemberAlertError?
            do { try await work(id) }
            catch { failure = error as? MemberAlertError ?? .rejected }
            guard operation == id else { return }
            operation = nil
            foreground = nil
            task = nil
            busy = false
            issue = failure
        }
    }
}
