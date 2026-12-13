import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

/// The public multisig and spending_limit_1 fixtures are copied from the frozen
/// Squads accounts.json corpus. Every RPC method outside these reads is refused.
private actor GovernanceAppRPC: RpcTransport {
    static let multisig = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    static let wallet = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"
    static let voter = "HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz"
    static let limit = "6o236GfdaRQC5U4nTv4zYaVhFZyjyiAGoM4fSNTDQyq6"
    static let settings = AppSettings(rpcPrimary: "https://rpc.alpha.example", rpcSecondary: "https://rpc.beta.test")
    static let group = "e07479ba44a14fec48f6d659cd5d0d30fc4157a3ba6f0cb3cc62b69bca3b35d5eb56fd012443537700000000000000000000000000000000000000000000000000000000000000000200000000000100000000002000010000000000000000ff0200000039a03501e6d4d55185dd0d5fd847eb3b979bb72a334606a33771d81b63f4b01607f65c2861d474a7610c23fc20d73a2d52f356ddad1fbfb7b3b49572c1c0e9c80b06"
    static let allowance = "0ac91ba0dac3de98915ee17b66d49034efa32b49360e65a18c67f321bfb7d6111646dfda99b8c2d748f6d659cd5d0d30fc4157a3ba6f0cb3cc62b69bca3b35d5eb56fd0124435377ff9a8a26b1dd0bf4edaa9d3a0d0926f66e562a57b1e15961a15fcb5e291f7ba0b8ffffffffffffffff01010000000000200000f1536500000000fe01000000f65c2861d474a7610c23fc20d73a2d52f356ddad1fbfb7b3b49572c1c0e9c80b01000000c024914d850627542c5ab73b1166a1616fc602ca90dfe22ab22ce4eb23f869c7"

    enum Variant { case normal, controlled, agent, noScan, disagreement }
    private var variant: Variant = .normal
    private(set) var calls: [String] = []

    func change(_ value: Variant) { variant = value }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let input = try StrictJSON.parse(body)
        let method = input["method"]?.stringValue ?? ""
        let params = input["params"]?.arrayValue ?? []
        let second = endpoint.host == "rpc.beta.test"
        calls.append(method)
        func reply(_ result: JSONValue) -> Data {
            StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"), "id": input["id"] ?? .null, "result": result
            ]))
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(1_200)]), "value": value]))
        }
        func account(_ data: Data) -> JSONValue {
            .object([
                "lamports": .int(9_000_000), "owner": .string(SquadsPda.programId), "executable": .bool(false),
                "data": .array([.string(data.base64EncodedString()), .string("base64")])
            ])
        }
        let allowance = account(try ByteCodec.hexDecode(Self.allowance))
        switch method {
        case "getMultipleAccounts":
            var group = try ByteCodec.hexDecode(Self.group)
            if variant == .controlled { group[40] = 1 }
            if variant == .agent { group[72] = 1; group[132] = 1 }
            if variant == .disagreement && second { group[72] = 1 }
            let rows = (params.first?.arrayValue ?? []).map { key -> JSONValue in
                switch key.stringValue {
                case Self.multisig: return account(group)
                case Self.limit: return allowance
                default: return .null
                }
            }
            return context(.array(rows))
        case "getProgramAccounts":
            if variant == .noScan { throw VaultProposalError.changed }
            return context(.array([.object(["pubkey": .string(Self.limit), "account": allowance])]))
        case "getSignaturesForAddress":
            guard params.last?["commitment"] == .string("finalized") else { throw ActivityReadError.malformed }
            let numbers = params.last?["before"] == nil ? Array(1...20) : [21]
            return reply(.array(numbers.map { value in
                .object([
                    "signature": .string(Base58.encode(Data(repeating: UInt8(value), count: 64))),
                    "slot": .int(1_200 - value), "err": .null, "confirmationStatus": .string("finalized"), "blockTime": .null
                ])
            }))
        case "getTransaction":
            guard params.last?["maxSupportedTransactionVersion"] == .int(1),
                  let signature = params.first?.stringValue,
                  let n = try Base58.decodeSignature(signature).first else { throw ActivityReadError.malformed }
            let vault = try SquadsPda.vault(multisig: Self.multisig, index: 0).address
            let keys = [Self.wallet, vault, DecodePrograms.system].map(JSONValue.string)
            let message: JSONValue = .object([
                "header": .object(["numRequiredSignatures": .int(1), "numReadonlySignedAccounts": .int(0),
                                  "numReadonlyUnsignedAccounts": .int(1)]),
                "accountKeys": .array(keys), "recentBlockhash": .string(DecodePrograms.system),
                "instructions": .array([.object(["programIdIndex": .int(2), "accounts": .array([.int(0), .int(1)]),
                    "data": .string(Base58.encode(Data([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0])))])])
            ])
            let meta: JSONValue = .object([
                "err": .null, "fee": .int(5_000),
                "preBalances": .array([.int(1_000_000), .int(100_000), .int(0)]),
                "postBalances": .array([.int(994_999), .int(100_001), .int(0)])
            ])
            return reply(.object([
                "transaction": .object(["signatures": .array([.string(signature)]), "message": message]),
                "meta": meta, "slot": .int(1_200 - Int(n)), "blockTime": .null, "version": .string("legacy")
            ]))
        default: throw RpcError.protocolViolation("Only read-only RPC calls are supported")
        }
    }
}

@MainActor
final class GovernanceFeatureTests: XCTestCase {
    private typealias RPC = GovernanceAppRPC
    private let target = TreasuryTarget(RPC.multisig, settings: RPC.settings)

    private func read(_ transport: RPC, hints: [String] = []) async throws -> VerifiedGovernance {
        let model = GovernanceModel()
        await model.load(target: target, settings: RPC.settings, hints: hints, transport: transport)
        return try XCTUnwrap(model.group)
    }

    func testNativeRoutesArePushed() {
        XCTAssertEqual([MembersFeature().route, LimitsFeature().route, ActivityFeature().route], ["members", "limits", "activity"])
        for placement in [MembersFeature().placement, LimitsFeature().placement, ActivityFeature().placement] {
            guard case .pushed = placement else { return XCTFail("Expected a pushed screen") }
        }
    }

    func testWatchNeverInheritsWalletAccessAndVoterCannotPropose() async throws {
        let rpc = RPC()
        let group = try await read(rpc)
        XCTAssertNil(PolicyAccess.proposer(.none, in: group))
        XCTAssertNil(PolicyAccess.proposer(.watch(RPC.wallet), in: group))
        XCTAssertEqual(PolicyAccess.proposer(.wallet(.phantom, RPC.wallet), in: group), RPC.wallet)
        XCTAssertNil(PolicyAccess.proposer(.wallet(.phantom, RPC.voter), in: group))
        XCTAssertEqual(PolicyAccess.role(of: RPC.wallet, mode: .watch(RPC.wallet)), "Watching")
        XCTAssertNil(PolicyAccess.role(of: RPC.voter, mode: .watch(RPC.wallet)))
        XCTAssertFalse(PolicyAccess.warnings(group).isEmpty)
        let calls = await rpc.calls
        XCTAssertEqual(Set(calls), ["getMultipleAccounts", "getProgramAccounts"])
    }

    func testControlledAndProposeOnlyKeysHaveNoPolicyEditor() async throws {
        let rpc = RPC()
        let mode = IdentityMode.wallet(.phantom, RPC.wallet)
        for variant: RPC.Variant in [.controlled, .agent] {
            await rpc.change(variant)
            let group = try await read(rpc)
            XCTAssertNil(PolicyAccess.proposer(mode, in: group))
            XCTAssertNotNil(PolicyAccess.note(mode, in: group))
            XCTAssertThrowsError(try ConfigProposalRequest(governance: group, creator: RPC.wallet, change: .setTimeLock(60)))
        }
    }

    func testUnknownLimitCoverageIsNeverEmptyAuthorityAndManualHintIsVerified() async throws {
        let rpc = RPC()
        await rpc.change(.noScan)
        let initial = try await read(rpc)
        XCTAssertTrue(initial.limits.isEmpty)
        XCTAssertNotNil(PolicyAccess.status(initial.discovery))
        let result = try await read(rpc, hints: [RPC.limit])
        XCTAssertEqual(result.discovery, .unavailable)
        let recovered = try XCTUnwrap(PolicyAccess.limits(result, for: RPC.voter).first)
        XCTAssertEqual(recovered.id, RPC.limit)
        XCTAssertNil(recovered.effectiveRemaining)
        XCTAssertNil(recovered.decimals)
        XCTAssertEqual(recovered.display(recovered.remaining), "9007199254740993 raw units")
        XCTAssertThrowsError(try ConfigProposalRequest(
            governance: result, creator: RPC.wallet, change: .removeMember(RPC.voter, threshold: 1)
        ))
    }

    func testRefreshDisagreementClearsOldAuthority() async {
        let rpc = RPC()
        let model = GovernanceModel()
        await model.load(target: target, settings: RPC.settings, hints: [], transport: rpc)
        XCTAssertNotNil(model.group)
        await rpc.change(.disagreement)
        await model.load(target: target, settings: RPC.settings, hints: [], transport: rpc)
        XCTAssertNil(model.group)
        XCTAssertNotNil(model.issue)
        XCTAssertFalse(model.loading)
    }

    func testRemovingMemberDisclosesSharedRevocationAndThresholdReduction() async throws {
        let group = try await read(RPC())
        let request = try ConfigProposalRequest(
            governance: group, creator: RPC.wallet, change: .removeMember(RPC.voter, threshold: 1)
        )
        XCTAssertEqual(request.affectedLimits.map(\.id), [RPC.limit])
        let warnings = PolicyWording.warnings(request)
        XCTAssertTrue(warnings.contains { $0.contains("shared limit") })
        XCTAssertTrue(warnings.contains { $0.contains("One voter") })
        XCTAssertTrue(warnings.contains { $0.contains("approved vault") })
    }

    func testThresholdTimeLockAndPermissionEdges() {
        XCTAssertEqual(PolicyAccess.threshold("2", voters: 2), 2)
        for text in ["0", "01", "3", "1.0", "65536", "-1"] { XCTAssertNil(PolicyAccess.threshold(text, voters: 2)) }
        XCTAssertEqual(PolicyAccess.delay("90", multiplier: 86_400), 7_776_000)
        XCTAssertEqual(PolicyAccess.delay("0", multiplier: 1), 0)
        XCTAssertNil(PolicyAccess.delay("91", multiplier: 86_400))
        XCTAssertNil(PolicyAccess.delay("4294967295", multiplier: 60))
        XCTAssertNil(PolicyAccess.delay("10", multiplier: 0))
        XCTAssertEqual(PolicyWording.period(.month), "Every 30 days")
        XCTAssertEqual(PolicyWording.permissions(StoredPermissions(mask: 6)), "Vote · Execute")
    }

    func testUnfinishedRecipientNeverBecomesUnrestricted() {
        var list = LimitRecipients()
        XCTAssertNil(list.verifiedInput)
        list.pending = RPC.wallet
        XCTAssertNil(list.verifiedInput)
        list.append()
        XCTAssertEqual(list.verifiedInput, [RPC.wallet])
        list.pending = RPC.wallet
        XCTAssertFalse(list.canAdd)
        XCTAssertNil(list.verifiedInput)
        list.pending = ""
        list.unrestricted = true
        XCTAssertNil(list.verifiedInput)
        list.addresses = []
        XCTAssertEqual(list.verifiedInput, [])
    }

    func testHistoryPaginatesWithExactAmountsAndBoundedPreviews() async throws {
        let rpc = RPC()
        let model = ActivityFeed()
        let scope = ActivityScope(target: target, selection: SendSelection(vaultIndex: 0, mint: "SOL"))
        await model.load(scope, settings: RPC.settings, transport: rpc)
        XCTAssertTrue(model.hasMore)
        XCTAssertEqual(model.entries.count, 20)
        await model.preview()
        XCTAssertEqual(model.details.count, 4)
        let first = try XCTUnwrap(model.entries.first)
        let detail = try await model.detail(first)
        XCTAssertEqual(detail.format, .legacy)
        XCTAssertNil(detail.config)
        XCTAssertEqual(ActivitySummary.title(detail, mint: "SOL"), "+0.000000001 SOL")
        XCTAssertEqual(ActivitySummary.title(detail, mint: RPC.limit), "Token balance unavailable")
        let requests = await rpc.calls
        XCTAssertEqual(requests.filter { $0 == "getTransaction" }.count, 8)
        await model.load(scope, settings: RPC.settings, more: true, transport: rpc)
        XCTAssertEqual(model.entries.count, 21)
        XCTAssertFalse(model.hasMore)
        XCTAssertFalse(model.incomplete)
        await model.load(ActivityScope(target: target, selection: nil), settings: RPC.settings, transport: rpc)
        XCTAssertEqual(model.address, RPC.multisig)
        XCTAssertTrue(model.details.isEmpty)
    }

    func testProposalNumberIsPositiveCanonicalAndExact() {
        XCTAssertEqual(ActivitySummary.index("18446744073709551615"), "18446744073709551615")
        for value in ["0", "01", "-1", "+2", "1.0", "1e3", "18446744073709551616"] {
            XCTAssertNil(ActivitySummary.index(value))
        }
    }
}
