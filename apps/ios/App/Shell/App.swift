import SwiftUI

@main
struct OpenSquadronApp: App {
    @UIApplicationDelegateAdaptor(MemberAlertDelegate.self) private var alerts
    private let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)

    init() {
        #if DEBUG
        ShellFixtures.install()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            ShellView(layout: layout)
                .tint(KitAccent.accent)
                .modifier(AppLock())
        }
    }
}
