import ChainCore
import CryptoKit
import Foundation
@testable import OpenSquadron
import XCTest

actor RegistrationWalletDouble: SignWallet {
    enum Behavior { case sign, decline, missingCreateSignature, alteredMessage, wrongSigner, wrongReport }

    nonisolated let identity: SignWalletIdentity?
    nonisolated let key: String
    private let signingKey: Curve25519.Signing.PrivateKey
    private let behavior: Behavior
    private var callback: (@Sendable () async -> Void)?
    private(set) var calls: [UnsignedTransaction] = []

    init(_ behavior: Behavior = .sign, walletName: String = "Phantom", limit: Int = 1_232) {
        let pair = Curve25519.Signing.PrivateKey()
        key = Base58.encode(pair.publicKey.rawRepresentation)
        identity = SignWalletIdentity(walletName: walletName, publicKey: key, maxDeeplinkBytes: limit)
        signingKey = pair
        self.behavior = behavior
    }

    func duringSign(_ callback: @escaping @Sendable () async -> Void) { self.callback = callback }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        calls.append(transaction)
        await callback?()
        if behavior == .decline { throw SignWalletError.declined }
        var wire = try ByteCodec.decodeCanonicalBase64(transaction.wireB64)
        guard wire.count >= 200, wire.first == 2 else { throw SignWalletError.failed("invalid transaction") }
        if behavior == .missingCreateSignature { wire.replaceSubrange(65..<129, with: Data(repeating: 0, count: 64)) }
        if behavior == .alteredMessage { wire[wire.count - 1] ^= 1 }
        let pair = behavior == .wrongSigner ? Curve25519.Signing.PrivateKey() : signingKey
        let signature = try pair.signature(for: Data(wire.dropFirst(129)))
        wire.replaceSubrange(1..<65, with: signature)
        return SignWalletResult(
            signedTransactionB64: wire.base64EncodedString(),
            signature: Base58.encode(behavior == .wrongReport ? Data(repeating: 9, count: 64) : signature)
        )
    }
}

actor RegistrationTransport: RpcTransport {
    enum Fault { case wrongNetwork, lostReplies, insufficient, missingAccount, partialStatus, expired, changedCharge }
    private let creator: String
    private let treasury = Base58.encode(Data(repeating: 0x74, count: 32))
    private let hash = Base58.encode(Data(repeating: 0x11, count: 32))
    private var fault: Fault?
    private var group: (key: String, data: Data)?
    private(set) var wires: [String] = []
    private(set) var methods: [String] = []
    private(set) var simulations: [String] = []

    init(creator: String) { self.creator = creator }
    func change(_ fault: Fault?) { self.fault = fault }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let input = try StrictJSON.parse(body)
        let method = input["method"]?.stringValue ?? ""
        let params = input["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "rpc.secondary.test"
        methods.append(method)
        func reply(_ value: JSONValue) -> Data {
            StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"), "id": input["id"] ?? .null, "result": value
            ]), sortedKeys: false)
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(1_200)]), "value": value]))
        }
        func account(_ lamports: UInt64, _ data: Data? = nil) -> JSONValue {
            .object([
                "owner": .string(data == nil ? SquadsPda.systemProgramId : SquadsPda.programId),
                "lamports": .uint64(lamports), "executable": .bool(false),
                "data": .array([.string((data ?? Data()).base64EncodedString()), .string("base64")])
            ])
        }
        func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
        let fee: UInt64 = fault == .changedCharge ? 1_000_001 : 1_000_000
        let ready = !wires.isEmpty && fault != .lostReplies && fault != .expired
        switch method {
        case "getGenesisHash":
            return reply(.string(secondary && fault == .wrongNetwork ? "wrong" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(hash), "lastValidBlockHeight": .int(1_150)]))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(fault == .expired ? 1_160 : 1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getFeeForMessage": return context(.int(10_000))
        case "getMinimumBalanceForRentExemption":
            return reply(.uint64(rent(try XCTUnwrap(params.first?.numberLexeme.flatMap(Int.init)))))
        case "getMultipleAccounts":
            var program = Data([196, 210, 90, 231, 144, 149, 140, 63])
            program.append(Data(repeating: 0x65, count: 32))
            withUnsafeBytes(of: fee.littleEndian) { program.append(contentsOf: $0) }
            program.append(try Base58.decodePublicKey(treasury))
            program.append(Data(repeating: 0, count: 64))
            let config = try SquadsPda.programConfig().address
            let rows = (params.first?.arrayValue ?? []).map { row -> JSONValue in
                if row.stringValue == config { return account(2_000_000, program) }
                if row.stringValue == creator { return account(fault == .insufficient ? 1 : 20_000_000) }
                if row.stringValue == treasury { return account(4_000_000) }
                if let group, ready, row.stringValue == group.key, fault != .missingAccount {
                    return account(rent(group.data.count), group.data)
                }
                return .null
            }
            return context(.array(rows))
        case "simulateTransaction":
            let encoded = try XCTUnwrap(params.first?.stringValue)
            simulations.append(encoded)
            let wire = try ByteCodec.decodeCanonicalBase64(encoded)
            guard wire.count >= 198, wire.first == 2, wire[1..<65].allSatisfy({ $0 == 0 }),
                  wire[65..<129].contains(where: { $0 != 0 }) else { throw SquadronCreationError.signature }
            let key = Data(wire[166..<198])
            let squad = try SquadsPda.multisig(createKey: Base58.encode(key))
            let vault = try SquadsPda.vault(multisig: squad.address, index: 0)
            var data = Data([224, 116, 121, 186, 68, 161, 79, 236]) + key
            data.append(Data(repeating: 0, count: 32))
            data.append(contentsOf: [1, 0, 16, 14, 0, 0])
            data.append(Data(repeating: 0, count: 16))
            data.append(1)
            data.append(try Base58.decodePublicKey(vault.address))
            data.append(contentsOf: [squad.bump, 1, 0, 0, 0])
            data.append(try Base58.decodePublicKey(creator))
            data.append(7)
            group = (squad.address, data)
            return context(.object([
                "err": .null, "logs": .array([]), "accounts": .array([
                    account(20_000_000 - rent(data.count) - fee - 10_000), account(rent(data.count), data),
                    account(4_000_000 + fee)
                ])
            ]))
        case "sendTransaction":
            let wire = try XCTUnwrap(params.first?.stringValue)
            wires.append(wire)
            if fault == .lostReplies { throw RpcError.transport("offline") }
            let bytes = try ByteCodec.decodeCanonicalBase64(wire)
            return reply(.string(Base58.encode(bytes[1..<65])))
        case "getSignatureStatuses":
            let landed = ready && !(secondary && fault == .partialStatus)
            let observed: JSONValue = .object([
                "slot": .int(1_200), "confirmations": .int(1), "err": .null, "confirmationStatus": .string("confirmed")
            ])
            return context(.array([landed ? observed : .null]))
        default: throw RpcError.protocolViolation("Unexpected creation RPC call")
        }
    }
}
