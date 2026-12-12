import ChainCore
@testable import OpenSquadron
import XCTest

final class NotificationChoicesTests: XCTestCase {
    func testEverySupportedEventHasExactlyOneClearlyNamedSwitch() {
        let events = NotificationChoices.proposals + NotificationChoices.monitoring
        XCTAssertEqual(events.count, PushType.allCases.count)
        XCTAssertEqual(Set(events), Set(PushType.allCases))
        let labels = events.map(NotificationChoices.label)
        XCTAssertEqual(Set(labels).count, labels.count)
        XCTAssertTrue(labels.allSatisfy { !$0.isEmpty && !$0.contains(".") })
    }

    func testScreenNeverDescribesPendingOrUnauthenticatedSettingsAsRegistered() throws {
        let token = try XCTUnwrap(AppleAlertToken(Data([0x0a, 0x90])))
        var state = AlertRegistration()
        XCTAssertEqual(NotificationChoices.title(state, issue: nil), "Alerts are off")
        state.desired = [.proposalNew]
        state.prepareUpload(token)
        XCTAssertNotEqual(NotificationChoices.title(state, issue: nil), "Alerts registered")
        state.completeUpload(token, id: UUID())
        XCTAssertEqual(NotificationChoices.title(state, issue: nil), "Alerts registered")
        for issue in [MemberAlertError.server, .expired, .notMember, .permission, .offline, .storage, .invalid, .rejected] {
            XCTAssertNotEqual(NotificationChoices.title(state, issue: issue), "Alerts registered")
            XCTAssertFalse(NotificationChoices.message(issue).isEmpty)
        }
        state.desired = []
        XCTAssertEqual(NotificationChoices.title(state, issue: nil), "Removal pending")
    }

    func testMoreCanResolveTheOptInScreenWithoutAnExternalLink() {
        let route = NotificationsFeature()
        XCTAssertEqual(route.route, "notifications")
        XCTAssertEqual(route.screenId, "s26")
        XCTAssertTrue(route.links.isEmpty)
        XCTAssertTrue(ShellRegistry.features.contains { $0.route == route.route })
        XCTAssertEqual(KitLogic.holdLabels(.signIn, object: "for member alerts").accessible,
                       "Hold to sign in for member alerts")
    }
}
