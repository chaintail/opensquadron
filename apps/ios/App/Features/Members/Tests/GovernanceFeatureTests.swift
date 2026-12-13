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

}
