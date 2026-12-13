@testable import ChainCore
import CryptoKit
import Foundation
import XCTest

private typealias Fixture = SquadronSDKVectors

private func member(_ key: String, _ mask: UInt8 = 7) -> StoredMember {
    StoredMember(key: key, permissions: StoredPermissions(mask: mask))
}

private func squadRequest(
    _ creator: String = Fixture.members[0], reclaim: Bool = true
) throws -> SquadronCreationRequest {
    try SquadronCreationRequest(
        creator: creator, members: [member(creator), member(Fixture.members[1], 6)],
        threshold: 2, timeLock: 3_600, returnRentToVault: reclaim
    )
}

private actor SquadRPC: RpcTransport {
    enum Fault: CaseIterable {
        case wrongNetwork, invalidProgram, changedProgram, walletOwner, usedSquad, usedVault
        case insufficient, balanceChange, feeMismatch, rentMismatch, oldSlot, failure, expired
        case differentPayers, extraDebit, badRevenue, changedThreshold, hiddenAuthority, wrongCollector
    }
    private var fault: Fault?
    private let request: SquadronCreationRequest
    private var lastCreated: (address: String, data: Data, rent: UInt64)?
    private var confirmation: Bool?
    private var history: Data?
    private var secondaryVersion = 0
    func mislabelHistory(_ enabled: Bool) { secondaryVersion = enabled ? 1 : 0 }
    private var changedSinceSigning = false
    private(set) var methods: [String] = []

    init(_ request: SquadronCreationRequest) { self.request = request }
    func change(_ fault: Fault?) { self.fault = fault }
    func confirm(showAccount: Bool, changed: Bool = false, history: Data? = nil) {
        confirmation = showAccount
        changedSinceSigning = changed
        self.history = history
    }
    nonisolated func composer(second: String = "https://rpc.secondary.test") throws -> SquadronCreationComposer {
        try SquadronCreationComposer(rpc: SolanaRpcClient(
            endpoint: "https://rpc.primary.example", verificationEndpoint: second, transport: self
        ))
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let input = try StrictJSON.parse(body)
        let method = input["method"]?.stringValue ?? ""
        methods.append(method)
        let second = endpoint.host == "rpc.secondary.test"
        let params = input["params"]?.arrayValue ?? []
        func reply(_ value: JSONValue) -> Data {
            StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"), "id": input["id"] ?? .null, "result": value
            ]), sortedKeys: false)
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(1_200)]), "value": value]))
        }
        func account(_ amount: UInt64, _ bytes: Data? = nil) -> JSONValue {
            .object([
                "owner": .string(bytes == nil ? SquadsPda.systemProgramId : SquadsPda.programId),
                "data": .array([.string((bytes ?? Data()).base64EncodedString()), .string("base64")]),
                "lamports": .uint64(amount), "executable": .bool(false)
            ])
        }
        func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
        let wallet: UInt64 = fault == .insufficient ? 1 : (fault == .balanceChange ? 20_000_001 : 20_000_000)
        let charge: UInt64 = fault == .changedProgram ? 1_000_001 : 1_000_000
        let treasury: UInt64 = 5_000_000
        switch method {
        case "getGenesisHash":
            return reply(.string(second && fault == .wrongNetwork ? "dev" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(fault == .expired ? 1_160 : 1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(Fixture.blockhash), "lastValidBlockHeight": .int(1_150)]))
        case "getFeeForMessage": return context(.int(second && fault == .feeMismatch ? 9_999 : 10_000))
        case "getMinimumBalanceForRentExemption":
            let size = try XCTUnwrap(params.first?.numberLexeme.flatMap(Int.init))
            return reply(.uint64(rent(size) + (fault == .rentMismatch && second ? 1 : 0)))
        case "getMultipleAccounts":
            let config = try SquadsPda.programConfig().address
            var program = Data([196, 210, 90, 231, 144, 149, 140, 63])
            program.append(try Base58.decodePublicKey(Fixture.members[3]))
            withUnsafeBytes(of: charge.littleEndian) { program.append(contentsOf: $0) }
            program.append(try Base58.decodePublicKey(Fixture.treasury))
            program.append(Data(repeating: 0, count: 64))
            if fault == .invalidProgram { program[0] ^= 1 }
            let rows = (params.first?.arrayValue ?? []).enumerated().map { index, item -> JSONValue in
                if item.stringValue == config { return account(2_000_000, program) }
                if item.stringValue == request.creator { return account(wallet, fault == .walletOwner ? Data() : nil) }
                if item.stringValue == Fixture.treasury { return account(treasury) }
                if index == 2 && fault == .usedSquad || index == 3 && fault == .usedVault { return account(1) }
                if confirmation == true, let lastCreated, item.stringValue == lastCreated.address {
                    var data = lastCreated.data
                    if changedSinceSigning { data[78] = 1 }
                    return account(lastCreated.rent, data)
                }
                return .null
            }
            return context(.array(rows))
        case "simulateTransaction":
            guard let encoded = params.first?.stringValue,
                  params[1]["replaceRecentBlockhash"] == .bool(false),
                  params[1]["sigVerify"] == .bool(false) else { throw SquadronCreationError.transaction }
            let wire = try ByteCodec.decodeCanonicalBase64(encoded)
            guard wire.first == 2, wire[1..<65].allSatisfy({ $0 == 0 }) else { throw SquadronCreationError.signature }
            let createKey = Data(wire[(129 + 37)..<(129 + 69)])
            guard try Curve25519.Signing.PublicKey(rawRepresentation: createKey)
                .isValidSignature(wire[65..<129], for: Data(wire.dropFirst(129))) else { throw SquadronCreationError.signature }
            let group = try SquadsPda.multisig(createKey: Base58.encode(createKey))
            let vault = try SquadsPda.vault(multisig: group.address, index: 0)
            let keys = params[1]["accounts"]?["addresses"]?.arrayValue?.compactMap(\.stringValue)
            guard keys == [request.creator, group.address, Fixture.treasury] else { throw SquadronCreationError.transaction }
            var data = Data([224, 116, 121, 186, 68, 161, 79, 236]) + createKey
            data.append(Data(repeating: fault == .hiddenAuthority ? 1 : 0, count: 32))
            data.append(contentsOf: [fault == .changedThreshold ? 1 : 2, 0, 16, 14, 0, 0])
            data.append(Data(repeating: 0, count: 16))
            data.append(request.returnRentToVault ? 1 : 0)
            if request.returnRentToVault {
                data.append(try Base58.decodePublicKey(fault == .wrongCollector ? request.creator : vault.address))
            }
            data.append(contentsOf: [group.bump, 2, 0, 0, 0])
            for signer in try request.sortedMembers() {
                data.append(try Base58.decodePublicKey(signer.key))
                data.append(signer.permissions.mask)
            }
            if !request.returnRentToVault { data.append(Data(repeating: 0, count: 32)) }
            let cost = rent(data.count)
            lastCreated = (group.address, data, cost)
            let extra: UInt64 = fault == .extraDebit || (fault == .differentPayers && second) ? 1 : 0
            let effect: JSONValue = .object([
                "err": fault == .failure ? .string("failed") : .null, "logs": .array([]),
                "accounts": .array([
                    account(wallet - charge - cost - 10_000 - extra), account(cost, data),
                    account(treasury + charge + (fault == .badRevenue ? 1 : 0))
                ])
            ])
            if fault == .oldSlot {
                return reply(.object(["context": .object(["slot": .int(1_199)]), "value": effect]))
            }
            return context(effect)
        case "getSignatureStatuses":
            let found: JSONValue = .object([
                "slot": .int(1_200), "err": .null, "confirmations": .int(2), "confirmationStatus": .string("confirmed")
            ])
            return context(.array([confirmation == nil ? .null : found]))
        case "getTransaction":
            guard let history else { return reply(.null) }
            guard params.last?["maxSupportedTransactionVersion"] == .int(0) else { throw ActivityReadError.malformed }
            return reply(.object([
                "meta": .object(["err": .null]), "slot": .int(1_200), "version": .int(second ? secondaryVersion : 0),
                "transaction": .array([.string(history.base64EncodedString()), .string("base64")])
            ]))
        default: throw RpcError.protocolViolation("Unexpected creation request")
        }
    }
}

final class SquadronCreationTests: XCTestCase {
    func testSDKCreationWiresMatchOneTwoAndSixteenMembersWithEitherCollector() throws {
        for vector in Fixture.cases {
            let request = try SquadronCreationRequest(
                creator: Fixture.members[0], members: Fixture.members.prefix(vector.count).enumerated().map {
                    member($0.element, $0.offset == 0 ? 7 : 6)
                },
                threshold: UInt16(vector.count), timeLock: 3_600, returnRentToVault: vector.reclaim
            )
            let builder = try SquadronCreationBuilder(request, treasury: Fixture.treasury, createKey: Fixture.createKey)
            let wire = try builder.unsigned(blockhash: Fixture.blockhash)
            XCTAssertEqual(try ByteCodec.sha256Hex(ByteCodec.hexDecode(wire.wireHex)), vector.digest)
            XCTAssertEqual(wire.requiredSigners, [request.creator, Fixture.createKey])
            XCTAssertEqual(wire.squadsInstructions, ["multisig_create_v2"])
            XCTAssertLessThanOrEqual(wire.byteLength, 1_232)
            XCTAssertEqual(request.allocation, 132 + 33 * vector.count)
        }
    }

    func testWalletPointAndGovernanceValidation() throws {
        let one = Fixture.members[0]
        let other = Fixture.members[1]
        let offCurve = try SquadsPda.multisig(createKey: Fixture.createKey).address
        for key in ["", " " + one, "0", SquadsPda.systemProgramId, offCurve, Fixture.mixedOrder,
                    Base58.encode(Data([1]) + Data(repeating: 0, count: 31))] {
            XCTAssertFalse(SigningWalletKey.isValid(key))
        }
        func check(
            _ members: [StoredMember], _ reason: SquadronCreationError, count: UInt16 = 1, lock: UInt32 = 0
        ) {
            XCTAssertThrowsError(try SquadronCreationRequest(
                creator: one, members: members, threshold: count, timeLock: lock, returnRentToVault: false
            )) { XCTAssertEqual($0 as? SquadronCreationError, reason) }
        }
        check([], .memberCount)
        check(Array(repeating: member(one), count: 17), .memberCount)
        check([member(other)], .creator)
        check([member(one), member(one)], .duplicate)
        check([member(one), member(Fixture.mixedOrder)], .invalidMember)
        check([member(one, 0)], .permissions)
        check([member(one, 8)], .permissions)
        check([member(one, 6)], .proposer)
        check([member(one, 3)], .executor)
        check([member(one)], .threshold, count: 0)
        check([member(one), member(other, 4)], .threshold, count: 2)
        check([member(one)], .timeLock, lock: 7_776_001)
        let valid = try squadRequest()
        XCTAssertThrowsError(try SquadronCreationBuilder(valid, treasury: Fixture.treasury, createKey: one))
        XCTAssertThrowsError(try SquadronCreationBuilder(valid, treasury: one, createKey: Fixture.createKey))
    }

    func testExactFundingIncludingWalletReserveAndOverflow() throws {
        let amount: UInt64 = 9_007_199_254_740_993
        let quote = try SquadronCreationCosts(fee: amount, rent: 8, network: 3, reserve: 9, balance: amount + 20)
        XCTAssertEqual(quote.remaining, 9)
        XCTAssertEqual(quote.total, amount + 11)
        XCTAssertThrowsError(try SquadronCreationCosts(fee: amount, rent: 8, network: 3, reserve: 9, balance: amount + 19)) {
            XCTAssertEqual($0 as? SquadronCreationError, .insufficient(missingLamports: 1))
        }
        XCTAssertThrowsError(try SquadronCreationCosts(fee: .max, rent: 8, network: 3, reserve: 9, balance: .max))
    }

    func testDynamicFeeSimulationsAndNoRecoveryMaterial() async throws {
        for reclaim in [true, false] {
            let request = try squadRequest(reclaim: reclaim)
            let transport = SquadRPC(request)
            let client = try transport.composer()
            let review = try await client.prepare(request)
            XCTAssertEqual(review.costs.creationFee, 1_000_000)
            XCTAssertEqual(review.costs.accountRent, 326 * 6_960)
            XCTAssertEqual(review.costs.networkFee, 10_000)
            XCTAssertEqual(review.costs.balance, 20_000_000)
            XCTAssertEqual(review.costs.walletReserve, 128 * 6_960)
            XCTAssertEqual(review.transaction.requiredSigners, [request.creator, review.proof.createKey])
            XCTAssertEqual(review.transaction.signatures[0], String(repeating: "0", count: 128))
            XCTAssertNotEqual(review.transaction.signatures[1], review.transaction.signatures[0])
            let bytes = try JSONEncoder().encode(review.proof)
            let encoded = String(decoding: bytes, as: UTF8.self)
            for blocked in ["https://", "wire", "private", "members", review.transaction.signatures[1]] {
                XCTAssertFalse(encoded.contains(blocked))
            }
            try JSONDecoder().decode(SquadronCreationProof.self, from: bytes).validate()
            try await client.revalidate(review)
            let another = try await client.prepare(request)
            XCTAssertNotEqual(another.proof.createKey, review.proof.createKey)
            XCTAssertNotEqual(another.proof.multisig, review.proof.multisig)
        }
    }

    func testRejectsChangesAtEveryFreshReview() async throws {
        let request = try squadRequest()
        let transport = SquadRPC(request)
        let composer = try transport.composer()
        let review = try await composer.prepare(request)
        for fault in SquadRPC.Fault.allCases {
            await transport.change(fault)
            do {
                try await composer.revalidate(review)
                XCTFail("Should refuse \(fault)")
            } catch { /* stops before signing or sending */ }
        }
        await transport.change(nil)
        do {
            try await transport.composer(second: "https://rpc.changed.example").revalidate(review)
            XCTFail("A replacement provider requires a fresh review")
        } catch { XCTAssertEqual(error as? SquadronCreationError, .changed) }
        let methods = await transport.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
    }

    func testTwoSlotsVerifiedAndSavedCreationNeedsPairedProof() async throws {
        let creator = Curve25519.Signing.PrivateKey()
        let request = try squadRequest(Base58.encode(creator.publicKey.rawRepresentation))
        let transport = SquadRPC(request)
        let composer = try transport.composer()
        let review = try await composer.prepare(request)
        var signed = try ByteCodec.decodeCanonicalBase64(review.transaction.wireB64)
        let sig = try creator.signature(for: Data(signed.dropFirst(129)))
        signed.replaceSubrange(1..<65, with: sig)
        let signature = Base58.encode(sig)
        try review.verifyWalletResponse(signed.base64EncodedString(), reported: signature)
        XCTAssertThrowsError(try review.verifyWalletResponse(signed.base64EncodedString(), reported: Fixture.members[1]))
        for offset in [0, 1, 65, 129, 200, signed.count - 1] {
            var wrong = signed
            wrong[offset] ^= 1
            XCTAssertThrowsError(try review.verifyWalletResponse(wrong.base64EncodedString(), reported: signature))
        }
        var result = try await composer.check(review.proof, signature: signature)
        XCTAssertEqual(result, .pending)
        await transport.confirm(showAccount: false)
        result = try await composer.check(review.proof, signature: signature)
        XCTAssertEqual(result, .pending)
        await transport.confirm(showAccount: true)
        result = try await composer.check(review.proof, signature: signature)
        XCTAssertEqual(result, .confirmed)
        await transport.confirm(showAccount: true, changed: true)
        result = try await composer.check(review.proof, signature: signature)
        XCTAssertEqual(result, .pending)
        await transport.confirm(showAccount: true, changed: true, history: signed)
        await transport.mislabelHistory(true)
        result = try await composer.check(review.proof, signature: signature)
        XCTAssertEqual(result, .pending)
        await transport.mislabelHistory(false)
        result = try await composer.check(review.proof, signature: signature)
        XCTAssertEqual(result, .confirmed)
        let methods = await transport.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
    }
}
