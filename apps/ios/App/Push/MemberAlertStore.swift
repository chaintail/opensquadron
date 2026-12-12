import ChainCore
import SwiftUI

struct AlertReview: Identifiable {
    let id = UUID()
    let context: AlertContext
    let events: Set<PushType>
    let proof: MemberAlertSignIn
    let token: AppleAlertToken?
}

/// Single-writer coordinator. A wallet response, APNs callback or network reply is
/// useful only while the original context and operation still own the screen.
@MainActor
final class MemberAlertStore: ObservableObject {
    static let shared = MemberAlertStore(device: AppleAlertDevice.shared)
    @Published private(set) var context: AlertContext?
    @Published private(set) var registration = AlertRegistration()
    @Published private(set) var problem: MemberAlertError?
    @Published private(set) var review: AlertReview?
    @Published private(set) var action: String?
    @Published private(set) var tapID: UUID?

    private let api: MemberAlertAPI
    private let device: any MemberAlertDevice
    private let journal: AlertJournal
    private let read: @MainActor (AlertContext, Bool, String?) async throws -> Void
    private let sign: @MainActor (MemberAlertSignIn) async throws -> String
    private let current: @MainActor () -> AlertContext?
    private let now: () -> Int64
    private var active = false
    private var session: MemberAlertSession?
    private var job: Task<Void, Never>?
    private var jobID: UUID?
    private var pendingTap: (alert: MemberAlert, time: Int64)?
    private var deviceToken: AppleAlertToken?
    private var deferredToken: AppleAlertToken?

    init(
        device: any MemberAlertDevice, journal: AlertJournal = AlertJournal(), api: MemberAlertAPI = MemberAlertAPI(),
        current: @escaping @MainActor () -> AlertContext? = { AlertContext.current() },
        now: @escaping () -> Int64 = { KitTime.unixMs(Date()) },
        read: @escaping @MainActor (AlertContext, Bool, String?) async throws -> Void = {
            try await MemberAlertVerification.read($0, requireMember: $1, index: $2)
        },
        sign: @escaping @MainActor (MemberAlertSignIn) async throws -> String = {
            try await DeeplinkWalletManager.shared.signMemberAlert($0)
        }
    ) {
        self.device = device
        self.journal = journal
        self.api = api
        self.current = current
        self.now = now
        self.read = read
        self.sign = sign
    }

    var supported: Bool { device.supported }
    var busy: Bool { jobID != nil }

    func activate(_ next: AlertContext?, active: Bool) {
        let changed = context != next
        let becameActive = active && !self.active
        self.active = active
        if changed {
            if let previous = context {
                pendingTap = nil
                tapID = nil
                if !registration.desired.isEmpty && (previous.scope.member != next?.scope.member || next?.trusted != true) {
                    device.stop()
                }
            }
            cancel()
            session = nil
            deviceToken = nil
            deferredToken = nil
            context = next
            registration = AlertRegistration()
            problem = nil
        }
        guard active, let next, !busy, review == nil, changed || becameActive else { return }
        do {
            registration = try journal.read(next.scope)
            problem = nil
        } catch {
            problem = .storage
            return
        }
        // Never request consent automatically. Only renew an existing, explicit choice.
        guard next.trusted, !registration.empty else { return }
        if registration.desired.isEmpty {
            retryRemoval()
        } else if supported {
            run("Checking alerts") { id, context in
                let token = try await self.device.token(ask: false)
                try self.require(id, context)
                self.deviceToken = token
                try await self.sync(id: id, context: context, token: token)
            }
        }
    }

    func cancel() {
        jobID = nil
        job?.cancel()
        job = nil
        action = nil
        review = nil
        deferredToken = nil
    }

    private func require(_ id: UUID, _ expected: AlertContext) throws {
        guard !Task.isCancelled, jobID == id, context == expected, current() == expected, expected.trusted
        else { throw MemberAlertError.changed }
    }

    private func awaitUnlock(_ id: UUID, _ expected: AlertContext) async throws {
        // A wallet return can arrive just before Face ID or the system alert finishes.
        for _ in 0..<120 {
            try require(id, expected)
            if active { return }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        throw MemberAlertError.changed
    }

    private func run(_ caption: String, operation: @escaping @MainActor (UUID, AlertContext) async throws -> Void) {
        guard !busy, active, let context, context.trusted, context == current() else { return }
        let id = UUID()
        jobID = id
        action = caption
        problem = nil
        job = Task { @MainActor in
            do {
                try self.require(id, context)
                try await operation(id, context)
            } catch {
                guard self.jobID == id else { return }
                let failure = (error as? MemberAlertError) ?? .rejected
                if failure == .expired || failure == .changed || failure == .notMember { self.session = nil }
                self.problem = failure
            }
            guard self.jobID == id else { return }
            self.jobID = nil
            self.job = nil
            self.action = nil
            if let token = self.deferredToken {
                self.deferredToken = nil
                self.deviceToken = nil
                self.tokenChanged(token)
            }
        }
    }

    private func persist(_ registration: AlertRegistration, _ context: AlertContext) throws {
        try journal.write(registration, scope: context.scope)
        self.registration = registration
    }

    /// The first user gesture is the only path which can cause Apple's permission prompt.
    /// No wallet handoff begins until the user reviews and holds on the exact sign-in text.
    func prepare(_ events: Set<PushType>) {
        guard review == nil, problem != .storage else { return }
        if events.isEmpty {
            guard registration.desired.isEmpty, !registration.targets.isEmpty else { return }
        } else if !supported {
            problem = .unavailable
            return
        }
        run("Checking your squadron") { id, context in
            try await self.read(context, !events.isEmpty, nil)
            try self.require(id, context)
            var token: AppleAlertToken?
            if !events.isEmpty {
                self.action = "Checking permission"
                token = try await self.device.token(ask: true)
                try await self.awaitUnlock(id, context)
                self.deviceToken = token
            }
            let proof = try MemberAlertSignIn(
                address: context.scope.member, multisig: context.scope.multisig,
                apiOrigin: context.settings.serverUrl, now: self.now()
            )
            self.review = AlertReview(context: context, events: events, proof: proof, token: token)
        }
    }

    func confirm(_ selected: AlertReview) {
        guard active, !busy, let review, selected.id == review.id, review.context == context else { return }
        self.review = nil
        run("Checking membership") { id, context in
            try await self.read(context, !review.events.isEmpty, nil)
            try self.require(id, context)
            guard self.active, review.proof.canSign(now: self.now()), review.token == nil || self.deviceToken == review.token
            else { throw MemberAlertError.changed }
            self.action = "Confirm in your wallet"
            let signature = try await self.sign(review.proof)
            try await self.awaitUnlock(id, context)
            self.action = "Verifying sign-in"
            try await self.read(context, !review.events.isEmpty, nil)
            try self.require(id, context)
            guard self.active, review.token == nil || self.deviceToken == review.token else { throw MemberAlertError.changed }
            let session = try await self.api.signIn(review.proof, signature: signature, context: context, now: self.now())
            try self.require(id, context)
            guard session.matches(context, now: self.now()) else { throw MemberAlertError.expired }
            self.session = session
            var next = self.registration
            next.desired = review.events
            try self.persist(next, context)
            try await self.sync(id: id, context: context, token: review.token)
        }
    }

    func tokenChanged(_ token: AppleAlertToken) {
        guard active, context?.trusted == true, context == current(), deviceToken != token else { return }
        deviceToken = token
        if review != nil {
            review = nil
            problem = .changed
        }
        if busy {
            deferredToken = token
            return
        }
        guard !registration.desired.isEmpty else { return }
        run("Updating this device") { id, context in
            try await self.sync(id: id, context: context, token: token)
        }
    }

    /// Stops presentation immediately. A failed or unauthenticated server removal
    /// remains visible until this same member completes it, including after offboarding.
    func turnOff() {
        guard !busy, let context, context == current(), !registration.empty else { return }
        device.stop()
        deviceToken = nil
        review = nil
        var next = registration
        next.desired = []
        do {
            try persist(next, context)
            problem = nil
            retryRemoval()
        } catch {
            problem = .storage
        }
    }

    private func retryRemoval() {
        guard !registration.targets.isEmpty, registration.desired.isEmpty, let context, context.trusted else { return }
        guard session?.matches(context, now: now()) == true else { problem = .expired; return }
        run("Removing alerts") { id, context in
            try await self.sync(id: id, context: context, token: nil)
        }
    }

    private func sync(id: UUID, context: AlertContext, token: AppleAlertToken?) async throws {
        try require(id, context)
        var next = registration
        guard (token == nil) == next.desired.isEmpty else { throw MemberAlertError.changed }
        if let token, !next.needsUpload(token), next.targets.count == 1 { return }
        guard let session, session.matches(context, now: now()) else { throw MemberAlertError.expired }
        let keep = token?.digest
        if let token, next.needsUpload(token) {
            action = "Saving alerts"
            try await read(context, true, nil)
            try require(id, context)
            guard active, token == deviceToken else { throw MemberAlertError.changed }
            next.prepareUpload(token)
            try persist(next, context)
            let newID = try await api.register(token, events: next.desired, context: context, session: session, now: now())
            try require(id, context)
            next.completeUpload(token, id: newID)
            try persist(next, context)
        }
        for (digest, target) in next.targets where digest != keep {
            try require(id, context)
            guard active, token == nil || token == deviceToken else { throw MemberAlertError.changed }
            try await api.revoke(digest, id: target.id, context: context, session: session, now: now())
            try require(id, context)
            next.targets.removeValue(forKey: digest)
            try persist(next, context)
        }
    }

    func accepts(_ alert: MemberAlert) -> Bool {
        guard active, let context, context.trusted, context == current() else { return false }
        return registration.accepts(alert, in: context.scope)
    }

    func tap(_ alert: MemberAlert) {
        pendingTap = (alert, now())
        tapID = UUID()
    }

    /// Cold taps wait behind AppLock. Navigation never switches identities or squadrons.
    func consumeTap(_ navigator: ShellNavigator) async {
        guard active, let context, let (alert, timestamp) = pendingTap, let id = tapID else { return }
        guard accepts(alert), timestamp <= now(), now() - timestamp < 300_000 else {
            pendingTap = nil
            tapID = nil
            return
        }
        do {
            try await read(context, true, alert.index)
            guard !Task.isCancelled, id == tapID, self.context == context, accepts(alert),
                  now() - timestamp < 300_000 else { return }
            pendingTap = nil
            tapID = nil
            if let url = alert.link { _ = navigator.openLink(url) }
            else { navigator.open("notifications") }
        } catch {
            guard id == tapID, !Task.isCancelled, self.context == context, accepts(alert) else { return }
            pendingTap = nil
            tapID = nil
            problem = (error as? MemberAlertError) ?? .verification
            navigator.open("notifications")
        }
    }
}

private struct AlertActivation: Equatable {
    let identity: IdentityMode
    let multisig: String?
    let settings: AppSettings
    let unlocked: Bool
    let tap: UUID?
}

struct MemberAlertLifecycle: ViewModifier {
    let navigator: ShellNavigator
    @ObservedObject private var store = MemberAlertStore.shared
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var squadrons = SquadronsStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @Environment(\.proposalHandoffAllowed) private var unlocked

    func body(content: Content) -> some View {
        let key = AlertActivation(identity: identity.mode, multisig: squadrons.currentMultisig,
                                  settings: settings.settings, unlocked: unlocked, tap: store.tapID)
        content.task(id: key) { @MainActor in
            guard !Task.isCancelled else { return }
            let context = AlertContext.current()
            store.activate(context, active: unlocked)
            AdvisoryAccess.shared.activate(context, active: unlocked)
            if unlocked { await store.consumeTap(navigator) }
        }
    }
}
