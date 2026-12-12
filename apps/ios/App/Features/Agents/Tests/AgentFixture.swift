import ChainCore
import CryptoKit
import Foundation
@testable import OpenSquadron
import XCTest

let agentNow: Int64 = 1_777_777_777_000
let agentSquad = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
let agentKey = "Ea7xtAAqsG7dT5vCQwGK18NUMSJFwavDDphEfaF3Nfe1"
let otherAgent = "6x5SYnLroiN7WYq8NQYU9KHcH4YjpBbwpUfVu3EB7ieH"

/// Closed fixture for the registered service routes. Any unexpected request,
/// token on a public endpoint or mutation other than pure pause fails the test.
@MainActor
final class AgentFixture {
    let wallet = Curve25519.Signing.PrivateKey()
    let context: AlertContext
    let defaults: UserDefaults
    let suite = "agent-review-" + UUID().uuidString
    let token = String(repeating: "t", count: 43)
    var requests: [URLRequest] = []
    var signed = 0
    var connected = true
    var member = true
    var mask: UInt8 = 1
    var profileKey = agentKey
    var state = "active"
    var wrongDetail = false
    var lostScopeAt: String?
    var expireRuns = false
    var invalidBrief = false
    var pausedKeyChanged = false
    var noAgent = false
    var notOffered = false
    var loseRoleOnRead = false
    var verifiedProposals: [String] = []
    var proofReads = 0

    init() {
        let member = Base58.encode(wallet.publicKey.rawRepresentation)
        context = AlertContext(scope: AlertScope(member: member, multisig: agentSquad)!, wallet: .phantom,
                               settings: AppSettings(serverUrl: MemberAlertSignIn.apiOrigin))
        defaults = UserDefaults(suiteName: suite)!
    }

    lazy var api = AgentAPI(transport: { try await self.send($0) }, now: { agentNow })
    lazy var references = AgentPolicyReferences(defaults: defaults)
    lazy var access = AdvisoryAccess(
        api: MemberAlertAPI(transport: { try await self.send($0) }),
        current: { self.connected ? self.context : nil }, now: { agentNow },
        read: { _ in if !self.member { throw MemberAlertError.notMember } },
        sign: { proof in
            self.signed += 1
            return Base58.encode(try self.wallet.signature(for: Data(proof.message.utf8)))
        }
    )

    func clean() {
        access.end()
        defaults.removePersistentDomain(forName: suite)
    }

    func store() -> AgentReviewStore {
        access.activate(context, active: true)
        return AgentReviewStore(
            api: api, access: access, references: references,
            current: { self.connected ? self.context : nil },
            roster: { _ in try await self.readRoster() },
            verify: { _, _, _ in try await self.unproven() },
            proposalRead: { _, index in await self.record(index) }
        )
    }

    private func unproven() throws -> AgentProposalEvidence {
        proofReads += 1
        throw AgentIssue.history
    }

    private func record(_ index: String) { verifiedProposals.append(index) }

    func readRoster() throws -> AgentRoster {
        if !member { throw AgentIssue.membership }
        return AgentRoster(scope: context.scope, threshold: 1,
                           permissions: [context.scope.member: 7, profileKey: loseRoleOnRead ? 7 : mask], slot: 100)
    }

    func wait() async throws {
        for _ in 0..<500 {
            if !access.busy { return }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTFail("Consent timeout")
    }

    func consent() async throws {
        access.activate(context, active: true)
        access.prepare()
        try await wait()
        access.confirm(try XCTUnwrap(access.review))
        try await wait()
        XCTAssertNotNil(access.grant)
    }

    func policy(version: Int = 3, spending: String = "1234567890123456789.012345", squad: String = agentSquad) throws -> JSONValue {
        var body: [String: JSONValue] = [
            "version": .int(version), "monthlySpendUsd": .string(spending), "minRunwayMonths": .int(2),
            "maxSingleAssetPct": .int(80), "maxExecutionDiscountBps": .int(50), "maxProviderSpreadBps": .int(20),
            "maxPoolImpactBps": .int(200), "hedgeBandPct": .array([]), "maxLeverage": .string("2"),
            "agent": .object(["mayPropose": .bool(true), "maxProposalsPerDay": .int(1),
                              "actions": .array([.string("swap")])])
        ]
        let hash = ByteCodec.sha256Hex(StrictJSON.encodeData(.object(body)))
        let message = "OpenSquadron policy\nmultisig: \(squad)\nversion: \(version)\nhash: \(hash)"
        body["hash"] = .string(hash)
        body["signedBy"] = .string(context.scope.member)
        body["sig"] = .string(Base58.encode(try wallet.signature(for: Data(message.utf8))))
        return .object(body)
    }

    func profile(policy: JSONValue, voters: [String]? = nil) throws -> JSONValue {
        let key = pausedKeyChanged && state == "paused" ? otherAgent : profileKey
        let signers = voters ?? [context.scope.member]
        let approval: JSONValue = .object([
            "state": .string("approved"), "policyHash": policy["hash"] ?? .null, "version": policy["version"] ?? .null,
            "threshold": .int(1), "validSignatures": .int(signers.count), "remainingSignatures": .int(0),
            "signers": .array(signers.map(JSONValue.string))
        ])
        return .object([
            "multisig": .string(agentSquad), "key": .string(key), "state": .string(state),
            "label": .string("Watch squadron"), "mode": .string("rule"), "provider": .string("none"),
            "duties": .array([.string("watch")]), "rentLamports": .string("9007199254740993"),
            "createdAt": .int(1_000), "proposalsCreated": .int(1), "policyApproval": approval
        ])
    }

    func run(id: String = "run-1") throws -> JSONValue {
        let inputs: JSONValue = .array([.object([
            "name": .string("price.SOL"), "value": .string("3.125"), "source": .string("coingecko"),
            "observedAt": .int(1_000), "stale": .bool(false)
        ])])
        let plan: JSONValue = .object([
            "vaultIndex": .int(0), "instructions": .array([]), "lookupTables": .array([]), "ephemeralSigners": .int(0),
            "actions": .array([]), "memo": .string("agent:" + id)
        ])
        return .object([
            "runId": .string(id), "multisig": .string(agentSquad), "trigger": .string("watcher.position"), "at": .int(2_000),
            "policyHash": try policy()["hash"] ?? .null, "inputs": inputs,
            "inputsHash": .string(ByteCodec.sha256Hex(StrictJSON.encodeData(inputs))),
            "evaluations": .array([]), "options": .array([.object([
                "id": .string("choice"), "summary": .string("Rebalance"), "plan": plan, "effect": .object([:])
            ])]),
            "chosen": .object(["id": .string("choice"), "by": .string("rule"), "reason": .string("Review limits")]),
            "proposal": .object(["index": .string("11"), "sig": .string(Base58.encode(Data(repeating: 3, count: 64)))]),
            "status": .string("proposed")
        ])
    }

    func briefing() -> JSONValue {
        .object([
            "id": .string("brief-1"), "multisig": .string(invalidBrief ? agentKey : agentSquad),
            "at": .int(2_000), "previousAt": .null,
            "nav": .object(["navUsd": .string("100.12"), "changeUsd": .null, "priceSources": .array([.string("coingecko")])]),
            "changes": .array([]), "breaches": .array([]), "agent": .array([]), "summary": .null,
            "pending": .array([.object([
                "transactionIndex": .string("11"), "status": .string("active"),
                "link": .object(["to": .string("proposal"), "transactionIndex": .string("11")])
            ])])
        ])
    }

    func send(_ request: URLRequest) throws -> (Int, Data) {
        requests.append(request)
        let url = try XCTUnwrap(request.url)
        XCTAssertEqual(url.scheme, "https")
        XCTAssertEqual(url.host, "api.opensquadron.com")
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        let auth = request.value(forHTTPHeaderField: "Authorization")
        let root = "/v1/squadrons/" + agentSquad
        if url.path == "/v1/session" {
            XCTAssertNil(auth)
            let session = try SessionResponse(token: token, address: Address(context.scope.member), expiresAt: agentNow + 500_000)
            return (200, try JSONEncoder().encode(session))
        }
        guard url.path.hasPrefix(root) else { throw AgentIssue.rejected }
        let path = String(url.path.dropFirst(root.count))
        if path == lostScopeAt { connected = false }
        let patch = request.httpMethod == "PATCH"
        if patch || path.hasPrefix("/agent/") { XCTAssertEqual(auth, "Bearer " + token) }
        else { XCTAssertNil(auth) }
        func failure(_ code: String) -> (Int, Data) {
            (404, StrictJSON.encodeData(.object(["error": .object(["code": .string(code)])])))
        }
        if patch {
            XCTAssertEqual(path, "/agent")
            XCTAssertEqual(request.httpBody, Data("{\"paused\":true}".utf8))
            XCTAssertNil(url.query)
            state = "paused"
        } else {
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertNil(request.httpBody)
        }
        let result: JSONValue
        switch path {
        case "/agent":
            if noAgent { return failure("AGENT_NOT_FOUND") }
            if notOffered { return failure("AGENT_NOT_OFFERED") }
            result = try profile(policy: policy())
        case "/policy": result = try policy()
        case "/agent/runs":
            if expireRuns { return (401, Data()) }
            XCTAssertEqual(url.query, "limit=10")
            result = .array([try run()])
        case "/agent/briefings":
            XCTAssertEqual(url.query, "limit=5")
            result = .array([briefing()])
        case "/agent/runs/run-1": result = try run(id: wrongDetail ? "run-2" : "run-1")
        default:
            XCTFail("Unexpected agent operation")
            throw AgentIssue.rejected
        }
        return (200, StrictJSON.encodeData(result))
    }
}
