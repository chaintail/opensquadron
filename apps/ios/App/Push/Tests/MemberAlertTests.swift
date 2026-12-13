import ChainCore
import CryptoKit
import Foundation
@testable import OpenSquadron
import XCTest

private let alertTime: Int64 = 1_777_777_777_000
private let alertSquadron = Base58.encode(Data(repeating: 3, count: 32))
private let maximumIndex = "18446744073709551615"

private func payload(index: Any? = maximumIndex) -> [AnyHashable: Any] {
    var fields: [String: Any] = ["type": "proposal.new", "multisig": alertSquadron]
    fields["index"] = index
    return [
        "aps": ["alert": ["title": "OpenSquadron", "body": "Open the app to review an update."]],
        "osq": fields,
    ]
}

@MainActor
private final class TestAppleDevice: MemberAlertDevice {
    var supported = true
    var asks: [Bool] = []
    var stops = 0
    var error: MemberAlertError?
    var current = AppleAlertToken(Data([0x0a, 0xff, 0x00, 0x3c]))!
    func token(ask: Bool) async throws -> AppleAlertToken {
        asks.append(ask)
        if let error { throw error }
        return current
    }
    func stop() { stops += 1 }
}

private actor TestAlertService {
    let member: String
    let bearer = String(repeating: "a", count: 43)
    var requests: [URLRequest] = []
    var failUpload = false
    var expire = false
    init(member: String) { self.member = member }

    func change(upload: Bool = false, expired: Bool = false) {
        failUpload = upload
        expire = expired
    }

    func send(_ request: URLRequest) throws -> (Int, Data) {
        requests.append(request)
        guard request.url?.scheme == "https", request.url?.host == "api.opensquadron.com",
              !request.httpShouldHandleCookies, request.url?.query == nil else { throw MemberAlertError.invalid }
        if request.url?.path == "/v1/session" {
            let body = try JSONDecoder().decode(SessionRequest.self, from: XCTUnwrap(request.httpBody))
            let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base58.decode(member))
            guard request.httpMethod == "POST", request.value(forHTTPHeaderField: "Authorization") == nil,
                  body.address.value == member, key.isValidSignature(try Base58.decode(body.signature.value), for: Data(body.message.utf8))
            else { throw MemberAlertError.invalid }
            let reply = try SessionResponse(token: bearer, address: Address(member), expiresAt: alertTime + 500_000)
            return (200, try JSONEncoder().encode(reply))
        }
        guard request.value(forHTTPHeaderField: "Authorization") == "Bearer " + bearer else { throw MemberAlertError.invalid }
        if expire { return (401, Data()) }
        if request.url?.path == "/v1/devices" {
            let body = try JSONDecoder().decode(DeviceRegistration.self, from: XCTUnwrap(request.httpBody))
            guard request.httpMethod == "POST", body.channel == .apns, body.multisig.value == alertSquadron, !body.events.isEmpty
            else { throw MemberAlertError.invalid }
            if failUpload { throw URLError(.timedOut) }
            return (201, try JSONEncoder().encode(DeviceRegistered(id: UUID().uuidString.lowercased())))
        }
        if request.url?.path == "/v1/devices/revoke" {
            guard request.httpMethod == "POST" else { throw MemberAlertError.invalid }
            return (204, Data())
        }
        guard request.httpMethod == "DELETE", UUID(uuidString: request.url?.lastPathComponent ?? "") != nil
        else { throw MemberAlertError.invalid }
        return (204, Data())
    }
}

@MainActor
private final class AlertFixture {
    let wallet: Curve25519.Signing.PrivateKey
    let device = TestAppleDevice()
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let context: AlertContext
    let service: TestAlertService
    var connected = true
    var member = true
    var checked: [String?] = []
    var signed = 0
    var signSwitch = false
    var onSign: (() -> Void)?
    var time = alertTime

    init() {
        let pair = Curve25519.Signing.PrivateKey()
        wallet = pair
        let address = Base58.encode(pair.publicKey.rawRepresentation)
        context = AlertContext(scope: AlertScope(member: address, multisig: alertSquadron)!, wallet: .phantom,
                               settings: AppSettings(serverUrl: MemberAlertSignIn.apiOrigin))
        service = TestAlertService(member: address)
    }

    var journal: AlertJournal { AlertJournal(directory: directory) }

    func access() -> AdvisoryAccess {
        let service = service
        let access = AdvisoryAccess(
            api: MemberAlertAPI(transport: { try await service.send($0) }),
            current: { self.connected ? self.context : nil }, now: { self.time },
            read: { _ in
                self.checked.append(nil)
                if !self.member { throw MemberAlertError.notMember }
            }, sign: { proof in
                self.signed += 1
                self.onSign?()
                if self.signSwitch { self.connected = false }
                return Base58.encode(try self.wallet.signature(for: Data(proof.message.utf8)))
            }
        )
        access.activate(context, active: true)
        return access
    }

    func settle(_ access: AdvisoryAccess) async throws {
        for _ in 0..<500 {
            if !access.busy { return }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTFail("Agent consent did not finish")
    }

    func store() -> MemberAlertStore {
        let service = service
        let store = MemberAlertStore(
            device: device, journal: journal, api: MemberAlertAPI(transport: { try await service.send($0) }),
            current: { self.connected ? self.context : nil }, now: { self.time },
            read: { _, required, index in
                self.checked.append(index)
                if required && !self.member { throw MemberAlertError.notMember }
            }, sign: { proof in
                self.signed += 1
                if self.signSwitch { self.connected = false }
                return Base58.encode(try self.wallet.signature(for: Data(proof.message.utf8)))
            }
        )
        store.activate(context, active: true)
        return store
    }

    func settle(_ store: MemberAlertStore) async throws {
        for _ in 0..<500 {
            if !store.busy { return }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTFail("An alert operation did not finish")
    }

    func enroll(_ store: MemberAlertStore) async throws {
        store.prepare([.proposalNew, .proposalExecuted])
        try await settle(store)
        let review = try XCTUnwrap(store.review)
        XCTAssertEqual(signed, 0)
        store.confirm(review)
        store.confirm(review)
        try await settle(store)
    }

    func clean() { try? FileManager.default.removeItem(at: directory) }
}

final class MemberAlertTests: XCTestCase {
    @MainActor
    func testAdvisoryGrantOnlyAfterScopedConsentAndNeverForAPNs() async throws {
        let f = AlertFixture()
        let access = f.access()
        defer { access.end() }
        XCTAssertNil(access.review)
        access.prepare()
        access.prepare()
        try await f.settle(access)
        let review = try XCTUnwrap(access.review)
        XCTAssertEqual(review.proof.purpose, .advisory)
        XCTAssertEqual(f.signed, 0)
        access.confirm(review)
        access.confirm(review)
        try await f.settle(access)
        XCTAssertEqual(f.signed, 1)
        XCTAssertEqual(f.checked.count, 3)
        let handle = try XCTUnwrap(access.grant)
        let session = try access.authorized(handle)
        XCTAssertFalse(session.matches(f.context, now: f.time))
        XCTAssertFalse(session.matches(f.context, now: f.time - 1, purpose: .advisory))
        XCTAssertTrue(session.matches(f.context, now: f.time, purpose: .advisory))
        access.prepare()
        XCTAssertFalse(access.busy)
        let requests = await f.service.requests
        XCTAssertEqual(requests.map { $0.url?.path }, ["/v1/session"])
        access.activate(f.context, active: false)
        XCTAssertNil(access.grant)
        XCTAssertThrowsError(try access.authorized(handle))
        access.activate(f.context, active: true)
        let resumed = try XCTUnwrap(access.grant)
        XCTAssertNotEqual(handle.id, resumed.id)
        XCTAssertThrowsError(try access.authorized(handle))
        XCTAssertNoThrow(try access.authorized(resumed))
        f.time = session.expiresAt
        XCTAssertThrowsError(try access.authorized(resumed))
        XCTAssertNil(access.grant)
        XCTAssertEqual(access.issue, .expired)
    }

    @MainActor
    func testAdvisoryWalletReturnWaitsForUnlockAndDropsLostMember() async throws {
        let f = AlertFixture()
        let access = f.access()
        defer { f.onSign = nil; access.end() }
        f.onSign = { access.activate(f.context, active: false) }
        access.prepare()
        try await f.settle(access)
        access.confirm(try XCTUnwrap(access.review))
        for _ in 0..<500 where access.active { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertFalse(access.active)
        XCTAssertTrue(access.busy)
        XCTAssertEqual(f.checked.count, 2)
        f.member = false
        access.activate(f.context, active: true)
        try await f.settle(access)
        XCTAssertNil(access.grant)
        XCTAssertEqual(access.issue, .notMember)
        let requests = await f.service.requests
        XCTAssertTrue(requests.isEmpty)
    }

    @MainActor
    func testAdvisoryDisconnectedWalletStaleConsentAndCancellationNeverExchange() async throws {
        let f = AlertFixture()
        let access = f.access()
        defer { access.end() }
        access.prepare()
        try await f.settle(access)
        let old = try XCTUnwrap(access.review)
        access.activate(nil, active: true)
        access.activate(f.context, active: true)
        access.confirm(old)
        access.prepare()
        try await f.settle(access)
        access.confirm(old)
        f.time += 300_000
        access.confirm(try XCTUnwrap(access.review))
        try await f.settle(access)
        XCTAssertEqual(access.issue, .expired)
        XCTAssertEqual(f.signed, 0)
        f.signSwitch = true
        access.prepare()
        try await f.settle(access)
        access.confirm(try XCTUnwrap(access.review))
        try await f.settle(access)
        XCTAssertEqual(access.issue, .changed)
        XCTAssertNil(access.grant)
        XCTAssertEqual(f.signed, 1)
        let requests = await f.service.requests
        XCTAssertTrue(requests.isEmpty)
    }

    func testExactGenericPayloadAndCanonicalU64Only() throws {
        let alert = try XCTUnwrap(MemberAlert(payload()))
        XCTAssertEqual(alert.link?.absoluteString, "opensquadron://s/\(alertSquadron)/p/\(maximumIndex)")
        XCTAssertEqual(MemberAlert(payload(index: nil))?.multisig, alertSquadron)
        XCTAssertNil(MemberAlert(payload(index: nil))?.link)
        for index: Any in ["18446744073709551616", "01", "-1", "+1", "1.0", "1?redirect", 1, 9.0, NSNull()] {
            XCTAssertNil(MemberAlert(payload(index: index)))
        }
        var bad = payload()
        bad["url"] = "opensquadron://wallet/phantom/sign/123"
        XCTAssertNil(MemberAlert(bad))
        bad = payload()
        bad["aps"] = ["alert": ["title": "Names", "body": "Unexpected detail"]]
        XCTAssertNil(MemberAlert(bad))
        for fields in [
            ["multisig": "invalid", "type": "proposal.new"],
            ["multisig": alertSquadron, "type": "openURL"],
            ["multisig": alertSquadron, "type": "proposal.new", "link": "https://untrusted.example"],
        ] {
            bad = payload()
            bad["osq"] = fields
            XCTAssertNil(MemberAlert(bad))
        }
        for event in PushType.allCases {
            var push = payload()
            push["osq"] = ["type": event.rawValue, "multisig": alertSquadron]
            XCTAssertEqual(MemberAlert(push)?.event, event)
        }
    }

    func testTokenBoundariesAndPrivateDigest() {
        XCTAssertNil(AppleAlertToken(Data()))
        XCTAssertNil(AppleAlertToken(Data(repeating: 1, count: 513)))
        XCTAssertEqual(AppleAlertToken(Data([0, 255, 7]))?.target, "00ff07")
        XCTAssertEqual(AppleAlertToken(Data([0, 255, 7]))?.digest, ByteCodec.sha256Hex(Data("00ff07".utf8)))
        XCTAssertEqual(AppleAlertToken(Data(repeating: 255, count: 512))?.target.count, 1024)
    }

    @MainActor func testOptInConsentWalletRegistrationRotationAndOfflineRemoval() async throws {
        let fixture = AlertFixture()
        defer { fixture.clean() }
        let store = fixture.store()
        XCTAssertTrue(fixture.device.asks.isEmpty)
        XCTAssertTrue(fixture.checked.isEmpty)
        try await fixture.enroll(store)
        XCTAssertEqual(fixture.signed, 1)
        XCTAssertTrue(store.registration.confirmed)
        let requests = await fixture.service.requests
        XCTAssertEqual(requests.count, 2)
        let body = try JSONDecoder().decode(DeviceRegistration.self, from: XCTUnwrap(requests.last?.httpBody))
        XCTAssertEqual(body.events, [.proposalNew, .proposalExecuted])
        XCTAssertEqual(body.target, "0aff003c")
        let saved = try Data(contentsOf: fixture.directory.appendingPathComponent(fixture.context.scope.key))
        let text = try XCTUnwrap(String(data: saved, encoding: .utf8))
        XCTAssertFalse(text.contains(body.target))
        XCTAssertFalse(text.contains(String(repeating: "a", count: 43)))
        XCTAssertFalse(text.contains(fixture.context.scope.member))
        let replacement = try XCTUnwrap(AppleAlertToken(Data(repeating: 0xf3, count: 34)))
        store.tokenChanged(replacement)
        try await fixture.settle(store)
        XCTAssertEqual(Set(store.registration.targets.keys), [replacement.digest])
        XCTAssertTrue(store.registration.confirmed)
        let history = await fixture.service.requests
        XCTAssertEqual(history.compactMap(\.httpMethod), ["POST", "POST", "POST", "DELETE"])
        await fixture.service.change(expired: true)
        store.turnOff()
        try await fixture.settle(store)
        XCTAssertEqual(store.problem, .expired)
        XCTAssertTrue(store.registration.desired.isEmpty)
        XCTAssertFalse(store.registration.empty)
        XCTAssertFalse(store.accepts(try XCTUnwrap(MemberAlert(payload()))))
        fixture.member = false // Offboarding must not take away the ability to unsubscribe.
        await fixture.service.change()
        let resumed = fixture.store()
        XCTAssertEqual(resumed.problem, .expired)
        resumed.prepare([])
        try await fixture.settle(resumed)
        resumed.confirm(try XCTUnwrap(resumed.review))
        try await fixture.settle(resumed)
        XCTAssertTrue(resumed.registration.empty)
        XCTAssertTrue(try fixture.journal.read(fixture.context.scope).empty)
    }

    @MainActor func testUnknownRegistrationCanBeRevokedByDigestAfterTokenLoss() async throws {
        let fixture = AlertFixture()
        defer { fixture.clean() }
        await fixture.service.change(upload: true)
        let store = fixture.store()
        try await fixture.enroll(store)
        XCTAssertEqual(store.problem, .offline)
        XCTAssertNil(store.registration.targets.values.first?.id)
        XCTAssertFalse(store.registration.confirmed)
        store.turnOff()
        try await fixture.settle(store)
        let history = await fixture.service.requests
        let request = try XCTUnwrap(history.last)
        XCTAssertEqual(request.url?.path, "/v1/devices/revoke")
        let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
        XCTAssertEqual(body, ["targetSha256": fixture.device.current.digest, "channel": "apns", "multisig": alertSquadron])
        XCTAssertTrue(store.registration.empty)
    }

    @MainActor func testBlockedPermissionsChangedIdentityAndStaleProofDoNotRegister() async throws {
        for condition in ["unsupported", "denied", "membership", "cancelled", "stale", "switch"] {
            let fixture = AlertFixture()
            defer { fixture.clean() }
            if condition == "unsupported" { fixture.device.supported = false }
            if condition == "denied" { fixture.device.error = .permission }
            if condition == "membership" { fixture.member = false }
            let store = fixture.store()
            store.prepare([.proposalNew])
            try await fixture.settle(store)
            if let review = store.review {
                if condition == "cancelled" { store.cancel() }
                if condition == "stale" { fixture.time += 301_000 }
                if condition == "switch" { fixture.signSwitch = true }
                store.confirm(review)
                try await fixture.settle(store)
            }
            XCTAssertEqual(fixture.signed, condition == "switch" ? 1 : 0)
            let calls = await fixture.service.requests
            XCTAssertTrue(calls.isEmpty)
            XCTAssertTrue(store.registration.empty)
        }
    }

    @MainActor func testTapWaitsForAnUnlockedVerifiedMemberAndChecksTheStoredProposal() async throws {
        let fixture = AlertFixture()
        defer { fixture.clean() }
        let store = fixture.store()
        try await fixture.enroll(store)
        let layout = ShellLayout(features: [ProposalsFeature(), ProposalDetailFeature()], webHost: "app.opensquadron.com")
        let navigator = ShellNavigator(layout: layout)
        let alert = try XCTUnwrap(MemberAlert(payload()))
        store.activate(fixture.context, active: false)
        store.tap(alert)
        await store.consumeTap(navigator)
        XCTAssertTrue(navigator.paths["proposals", default: []].isEmpty)
        store.activate(fixture.context, active: true)
        try await fixture.settle(store)
        await store.consumeTap(navigator)
        XCTAssertEqual(navigator.paths["proposals"]?.last?.args["index"], maximumIndex)
        XCTAssertEqual(navigator.paths["proposals"]?.last?.args["multisig"], alertSquadron)
        XCTAssertEqual(fixture.checked.last ?? nil, maximumIndex)
        navigator.back()
        fixture.member = false
        store.tap(alert)
        await store.consumeTap(navigator)
        XCTAssertTrue(navigator.paths["proposals", default: []].isEmpty)
        XCTAssertEqual(store.problem, .notMember)
        store.activate(nil, active: true)
        XCTAssertFalse(store.accepts(alert))
    }
}
