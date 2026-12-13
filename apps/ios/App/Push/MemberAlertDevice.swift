import Foundation
import UIKit
import UserNotifications

@MainActor
protocol MemberAlertDevice: AnyObject {
    var supported: Bool { get }
    func token(ask: Bool) async throws -> AppleAlertToken
    func stop()
}

/// APNs itself checks the provisioning entitlement. In an unsigned or unprovisioned
/// build, registration fails before any notification permission dialog or wallet prompt.
@MainActor
final class AppleAlertDevice: MemberAlertDevice {
    static let shared = AppleAlertDevice()
    private var waiting: (UUID, CheckedContinuation<AppleAlertToken, Error>)?
    var supported: Bool {
        #if targetEnvironment(simulator)
        return false
        #else
        return true
        #endif
    }

    func token(ask: Bool) async throws -> AppleAlertToken {
        guard supported else { throw MemberAlertError.unavailable }
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        let status = settings.authorizationStatus
        guard status == .authorized || status == .provisional || (ask && status == .notDetermined)
        else { throw MemberAlertError.permission }
        try Task.checkCancellation()
        let id = UUID()
        let token = try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<AppleAlertToken, Error>) in
                guard waiting == nil else {
                    continuation.resume(throwing: MemberAlertError.changed)
                    return
                }
                waiting = (id, continuation)
                UIApplication.shared.registerForRemoteNotifications()
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 15_000_000_000)
                    if self?.waiting?.0 == id { self?.failed(.offline) }
                }
            }
        }, onCancel: { [weak self] in
            Task { @MainActor in if self?.waiting?.0 == id { self?.failed(.changed) } }
        })
        try Task.checkCancellation()
        if status == .notDetermined {
            guard ask, UIApplication.shared.applicationState == .active,
                  try await center.requestAuthorization(options: [.alert])
            else {
                stop()
                throw MemberAlertError.permission
            }
        }
        return token
    }

    func registered(_ bytes: Data) {
        guard let token = AppleAlertToken(bytes) else { failed(.invalid); return }
        if let (_, continuation) = waiting {
            waiting = nil
            continuation.resume(returning: token)
        } else {
            MemberAlertStore.shared.tokenChanged(token)
        }
    }

    func failed(_ error: MemberAlertError) {
        let pending = waiting
        waiting = nil
        pending?.1.resume(throwing: error)
    }

    func stop() {
        failed(.changed)
        if supported && UIApplication.shared.isRegisteredForRemoteNotifications {
            UIApplication.shared.unregisterForRemoteNotifications()
        }
    }
}

/// No system permission prompt, APNs registration or server call on installation.
@MainActor
final class MemberAlertDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        AppleAlertDevice.shared.registered(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        let problem = error as NSError
        AppleAlertDevice.shared.failed(problem.domain == NSCocoaErrorDomain && problem.code == 3000 ? .capability : .offline)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        guard let alert = MemberAlert(notification.request.content.userInfo) else { completionHandler([]); return }
        Task { @MainActor in
            completionHandler(MemberAlertStore.shared.accepts(alert) ? [.banner, .list] : [])
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let alert = MemberAlert(response.notification.request.content.userInfo)
        else { completionHandler(); return }
        Task { @MainActor in
            MemberAlertStore.shared.tap(alert)
            completionHandler()
        }
    }
}
