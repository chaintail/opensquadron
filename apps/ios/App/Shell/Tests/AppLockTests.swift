@testable import OpenSquadron
import SwiftUI
import XCTest

final class AppLockTests: XCTestCase {
    func testHandoffRequiresAnExplicitForegroundHost() {
        var environment = EnvironmentValues()
        XCTAssertFalse(environment.proposalHandoffAllowed)
        environment.proposalHandoffAllowed = true
        XCTAssertTrue(environment.proposalHandoffAllowed)
    }

    func testResumeOnlyInAnActiveVisibleSession() throws {
        var lock = AppLockState()
        XCTAssertFalse(lock.mayResume(enabled: false, active: false))
        XCTAssertTrue(lock.mayResume(enabled: false, active: true))
        XCTAssertFalse(lock.mayResume(enabled: true, active: true))
        let request = try XCTUnwrap(lock.start(manual: false))
        XCTAssertFalse(lock.mayResume(enabled: true, active: true))
        lock.finish(request, success: true)
        XCTAssertTrue(lock.mayResume(enabled: true, active: true))
        XCTAssertFalse(lock.mayResume(enabled: true, active: false))
        lock.background()
        XCTAssertFalse(lock.mayResume(enabled: true, active: true))
    }

    func testCancellationWaitsForExplicitRetryAndDoesNotStackPrompts() throws {
        var lock = AppLockState()
        XCTAssertFalse(lock.unlocked)
        let first = try XCTUnwrap(lock.start(manual: false))
        XCTAssertNil(lock.start(manual: true))
        lock.finish(first, success: false)
        XCTAssertFalse(lock.unlocked)
        XCTAssertTrue(lock.failed)
        XCTAssertNil(lock.start(manual: false))
        let retry = try XCTUnwrap(lock.start(manual: true))
        lock.finish(retry, success: true)
        XCTAssertTrue(lock.unlocked)
        XCTAssertFalse(lock.failed)
        XCTAssertNil(lock.start(manual: false))
        lock.background()
        XCTAssertFalse(lock.unlocked)
    }

    func testPriorPromptCannotUnlockANewSession() throws {
        var lock = AppLockState()
        let old = try XCTUnwrap(lock.start(manual: false))
        lock.background()
        let current = try XCTUnwrap(lock.start(manual: false))
        lock.finish(old, success: true)
        XCTAssertFalse(lock.unlocked)
        XCTAssertEqual(lock.request, current)
        lock.finish(current, success: true)
        XCTAssertTrue(lock.unlocked)
    }
}
