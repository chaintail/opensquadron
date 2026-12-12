import SwiftUI
import UIKit

/// Propagates through sheets too. A wallet callback never resumes work under the privacy cover.
private enum ProposalHandoffKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var proposalHandoffAllowed: Bool {
        get { self[ProposalHandoffKey.self] }
        set { self[ProposalHandoffKey.self] = newValue }
    }
}

/// A cancelled attempt waits for a tap. An interruption by the authentication prompt is
/// not a trip to the background. Never accept the result of an earlier foreground session.
struct AppLockState {
    private(set) var unlocked = false
    private(set) var request: UUID?
    private(set) var failed = false

    func mayResume(enabled: Bool, active: Bool) -> Bool {
        active && (!enabled || unlocked)
    }

    mutating func background() {
        self = AppLockState()
    }

    mutating func start(manual: Bool) -> UUID? {
        guard !unlocked, request == nil, manual || !failed else { return nil }
        let id = UUID()
        request = id
        failed = false
        return id
    }

    mutating func finish(_ id: UUID, success: Bool) {
        guard request == id else { return }
        request = nil
        unlocked = success
        failed = !success
    }
}

@MainActor
struct AppLock: ViewModifier {
    @ObservedObject private var settings = SettingsStore.shared
    @Environment(\.scenePhase) private var phase
    @State private var lock = AppLockState()

    private var enabled: Bool { settings.settings.appLockEnabled }
    private var covered: Bool { enabled && (!lock.unlocked || phase != .active) }

    private func unlock(manual: Bool) {
        guard enabled, phase == .active, let id = lock.start(manual: manual) else { return }
        Task { @MainActor in
            let ok = await settings.biometrics.authenticate(reason: "Unlock OpenSquadron")
            lock.finish(id, success: ok)
        }
    }

    func body(content: Content) -> some View {
        let canResume = lock.mayResume(enabled: enabled, active: phase == .active)
        content
            .environment(\.proposalHandoffAllowed, canResume)
            // Keep navigation, drafts and wallet callbacks alive. Do not put the lock inside a sheet.
            .accessibilityHidden(covered)
            .allowsHitTesting(!covered)
            .opacity(covered ? 0 : 1)
            .background {
                PrivacyCover(prompt: covered ? UnlockPrompt(
                    busy: lock.request != nil, failed: lock.failed,
                    unlock: { unlock(manual: true) }
                ) : nil)
            }
            // Instantiate the status reader at the first visible foreground,
            // including a cold launch. It only checks existing signatures.
            .task(id: canResume) { @MainActor in
                guard canResume, !Task.isCancelled else { return }
                await ProposalsStore.shared.resumePending()
            }
            .onAppear { unlock(manual: false) }
            .onChange(of: enabled) { isEnabled in
                lock.background()
                // Settings authenticates before enabling the lock. Avoid immediately asking twice.
                if isEnabled && phase != .background, let id = lock.start(manual: true) {
                    lock.finish(id, success: true)
                }
            }
            .onChange(of: phase) { next in
                if next == .background { lock.background() }
                if next == .active { unlock(manual: false) }
            }
    }
}

private struct UnlockPrompt: View {
    let busy: Bool
    let failed: Bool
    let unlock: () -> Void

    var body: some View {
        VStack(spacing: 20) {
            KitMark(color: KitAccent.accent).frame(width: 52, height: 52).accessibilityHidden(true)
            Text("OpenSquadron is locked").font(.title2.bold()).multilineTextAlignment(.center)
            if busy {
                ProgressView().accessibilityLabel("Unlocking")
            } else {
                Button(action: unlock) { Label(failed ? "Try again" : "Unlock", systemImage: "lock.open") }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .tint(KitAccent.accent)
                    .accessibilityIdentifier("app-unlock")
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground).ignoresSafeArea())
    }
}

/// Use a separate window in this scene so presented sheets are also hidden in the app switcher.
/// It never becomes key, and is discarded entirely once the user returns and authenticates.
private struct PrivacyCover: UIViewRepresentable {
    let prompt: UnlockPrompt?

    func makeUIView(context: Context) -> Anchor { Anchor() }
    func updateUIView(_ view: Anchor, context: Context) { view.prompt = prompt }
    static func dismantleUIView(_ view: Anchor, coordinator: ()) { view.prompt = nil }

    final class Anchor: UIView {
        private var cover: UIWindow?
        var prompt: UnlockPrompt? { didSet { refresh() } }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            refresh()
        }

        private func refresh() {
            guard let scene = window?.windowScene, let prompt else {
                cover?.isHidden = true
                cover = nil
                return
            }
            if let cover, cover.windowScene === scene,
               let host = cover.rootViewController as? UIHostingController<UnlockPrompt> {
                host.rootView = prompt
                return
            }
            window?.endEditing(true)
            cover?.isHidden = true
            let shield = UIWindow(windowScene: scene)
            shield.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.alert.rawValue + 1)
            shield.backgroundColor = .systemBackground
            shield.rootViewController = UIHostingController(rootView: prompt)
            shield.accessibilityViewIsModal = true
            shield.isHidden = false
            cover = shield
        }
    }
}
