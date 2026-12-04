import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class AccountsVectorTests: XCTestCase {
    private struct PdaVectorDocument: Decodable {
        struct Case: Decodable {
            struct Input: Decodable {
                let derivation: String
                let parameters: [String: JSONValue]
                let programId: String
                let seedsHex: [String]
            }
            struct Expected: Decodable {
                let address: String
                let bump: UInt8
            }
            let name: String
            let input: Input
            let expected: Expected
        }
        let format: String
        let cases: [Case]
    }

    private struct AccountVectorDocument: Decodable {
        struct Case: Decodable {
            struct Input: Decodable {
                let accountType: String
                let address: String
                let owner: String
                let dataHex: String
            }
            let name: String
            let input: Input
            let expected: JSONValue
        }
        let format: String
        let cases: [Case]
    }

    private struct MessageVectorDocument: Decodable {
        struct VectorLookupTable: Decodable {
            let key: String
            let authority: String?
            let deactivationSlot: String
            let lastExtendedSlot: UInt64
            let lastExtendedSlotStartIndex: UInt8
            let addresses: [String]

            func toLookupTableAccount() -> LookupTableAccount {
                LookupTableAccount(
                    address: key,
                    authority: authority,
                    deactivationSlot: deactivationSlot,
                    lastExtendedSlot: lastExtendedSlot,
                    lastExtendedSlotStartIndex: lastExtendedSlotStartIndex,
                    addresses: addresses
                )
            }
        }

        struct VectorInstruction: Decodable {
            let programId: String
            let accounts: [ResolvedAccountMeta]
            let dataHex: String

            func toResolvedInstruction() -> ResolvedInstruction {
                ResolvedInstruction(programId: programId, accounts: accounts, dataHex: dataHex)
            }
        }

        struct Case: Decodable {
            struct Input: Decodable {
                let vault: String
                let blockhash: String
                let instructions: [VectorInstruction]
                let lookupTables: [VectorLookupTable]
            }
            struct Expected: Decodable {
                let compactHex: String
                let storedBorshHex: String
                let message: StoredMessage
                let resolvedInstructions: [VectorInstruction]
            }
            let name: String
            let input: Input
            let expected: Expected
        }
        let format: String
        let cases: [Case]
    }

    func testAllPdaVectorsPass() throws {
        let loader = try VectorLoader()
        let doc = try loader.decode("squads/pda.json", as: PdaVectorDocument.self)
        XCTAssertEqual(doc.format, "vectors-v1")
        XCTAssertEqual(doc.cases.count, 21)

        for vector in doc.cases {
            let params = vector.input.parameters
            let programId = vector.input.programId
            let derived: DerivedAddress

            switch vector.input.derivation {
            case "getProgramConfigPda":
                derived = try SquadsPda.programConfig(programId: programId)
            case "getMultisigPda":
                let createKey = try XCTUnwrap(params["createKey"]?.stringValue, vector.name)
                derived = try SquadsPda.multisig(createKey: createKey, programId: programId)
            case "getVaultPda":
                let multisig = try XCTUnwrap(params["multisigPda"]?.stringValue, vector.name)
                let index = try XCTUnwrap(params["index"]?.numberLexeme.flatMap(UInt8.init), vector.name)
                derived = try SquadsPda.vault(multisig: multisig, index: index, programId: programId)
            case "getEphemeralSignerPda":
                let tx = try XCTUnwrap(params["transactionPda"]?.stringValue, vector.name)
                let index = try XCTUnwrap(params["ephemeralSignerIndex"]?.numberLexeme.flatMap(UInt8.init), vector.name)
                derived = try SquadsPda.ephemeralSigner(transaction: tx, index: index, programId: programId)
            case "getTransactionPda":
                let multisig = try XCTUnwrap(params["multisigPda"]?.stringValue, vector.name)
                let index = try XCTUnwrap(params["index"]?.stringValue, vector.name)
                derived = try SquadsPda.transaction(multisig: multisig, index: index, programId: programId)
            case "getProposalPda":
                let multisig = try XCTUnwrap(params["multisigPda"]?.stringValue, vector.name)
                let index = try XCTUnwrap(params["transactionIndex"]?.stringValue, vector.name)
                derived = try SquadsPda.proposal(multisig: multisig, index: index, programId: programId)
            case "getBatchTransactionPda":
                let multisig = try XCTUnwrap(params["multisigPda"]?.stringValue, vector.name)
                let batchIndex = try XCTUnwrap(params["batchIndex"]?.stringValue, vector.name)
                let txIndex = try XCTUnwrap(params["transactionIndex"]?.numberLexeme.flatMap(UInt32.init), vector.name)
                derived = try SquadsPda.batchTransaction(
                    multisig: multisig,
                    batchIndex: batchIndex,
                    transactionIndex: txIndex,
                    programId: programId
                )
            case "getSpendingLimitPda":
                let multisig = try XCTUnwrap(params["multisigPda"]?.stringValue, vector.name)
                let createKey = try XCTUnwrap(params["createKey"]?.stringValue, vector.name)
                derived = try SquadsPda.spendingLimit(multisig: multisig, createKey: createKey, programId: programId)
            case "PublicKey.findProgramAddressSync":
                let multisig = try XCTUnwrap(params["multisig"]?.stringValue, vector.name)
                let creator = try XCTUnwrap(params["creator"]?.stringValue, vector.name)
                let bufferIndex = try XCTUnwrap(params["bufferIndex"]?.numberLexeme.flatMap(UInt8.init), vector.name)
                derived = try SquadsPda.transactionBuffer(
                    multisig: multisig,
                    creator: creator,
                    bufferIndex: bufferIndex,
                    programId: programId
                )
            default:
                XCTFail("Unhandled derivation \(vector.input.derivation)")
                return
            }

            XCTAssertEqual(derived.address, vector.expected.address, vector.name)
            XCTAssertEqual(derived.bump, vector.expected.bump, vector.name)
            XCTAssertFalse(try SquadsPda.isOnCurve(address: derived.address), vector.name)

            // Also verify direct seed derivation and skipped-bump curve checks.
            let rawSeeds = try vector.input.seedsHex.map { try ByteCodec.hexDecode($0) }
            let direct = try SquadsPda.findProgramAddress(seeds: rawSeeds, programId: programId, verifySkippedBumps: true)
            XCTAssertEqual(direct, derived, "\(vector.name) direct seed check")

            let created = try SquadsPda.createProgramAddress(seeds: rawSeeds + [Data([derived.bump])], programId: programId)
            XCTAssertEqual(created, derived.address, "\(vector.name) createProgramAddress")
        }
    }

    func testAllAccountVectorsPassWithRoundTripAndExactJSON() throws {
        let loader = try VectorLoader()
        let doc = try loader.decode("squads/accounts.json", as: AccountVectorDocument.self)
        XCTAssertEqual(doc.format, "vectors-v1")
        XCTAssertEqual(doc.cases.count, 30)

        for vector in doc.cases {
            let expectedKind = try XCTUnwrap(SquadsAccountKind(rawValue: vector.input.accountType), vector.name)
            let bytes = try ByteCodec.hexDecode(vector.input.dataHex)

            let decoded = try SquadsAccounts.decode(
                owner: vector.input.owner,
                data: bytes,
                expectedType: expectedKind,
                strictLength: true,
                verifyRoundTrip: true
            )
            XCTAssertEqual(decoded.kind, expectedKind, vector.name)

            let actualCanonical = StrictJSON.stringify(try decoded.toJSONValue(), sortedKeys: true)
            let expectedCanonical = StrictJSON.stringify(vector.expected, sortedKeys: true)
            XCTAssertEqual(actualCanonical, expectedCanonical, vector.name)

            // Also verify auto-detection without expectedType matches.
            let autoDetected = try SquadsAccounts.decode(owner: vector.input.owner, data: bytes)
            XCTAssertEqual(autoDetected, decoded, "\(vector.name) auto-detect")
        }
    }

    func testAccountDecodeSafetyAndVerifiedDecoders() throws {
        let loader = try VectorLoader()
        let doc = try loader.decode("squads/accounts.json", as: AccountVectorDocument.self)
        let msVec = try XCTUnwrap(doc.cases.first { $0.name == "multisig_rent_none" })
        let propVec = try XCTUnwrap(doc.cases.first { $0.name == "proposal_approved" })
        let vtVec = try XCTUnwrap(doc.cases.first { $0.name == "vault_transaction_ephemeral_signer" })

        let msData = try ByteCodec.hexDecode(msVec.input.dataHex)

        // Wrong owner rejected.
        XCTAssertThrowsError(try SquadsAccounts.decode(owner: SquadsPda.systemProgramId, data: msData)) { error in
            guard case AccountDecodeError.invalidOwner = error else {
                return XCTFail("Expected invalidOwner, got \(error)")
            }
        }

        // Wrong expectedType rejected (type substitution attack).
        XCTAssertThrowsError(try SquadsAccounts.decode(owner: SquadsPda.programId, data: msData, expectedType: .proposal)) { error in
            guard case AccountDecodeError.unexpectedAccountType(.proposal, .multisig) = error else {
                return XCTFail("Expected unexpectedAccountType, got \(error)")
            }
        }

        // Unknown discriminator rejected.
        XCTAssertThrowsError(try SquadsAccounts.decode(owner: SquadsPda.programId, data: Data(repeating: 0, count: 64))) { error in
            guard case AccountDecodeError.unknownDiscriminator = error else {
                return XCTFail("Expected unknownDiscriminator, got \(error)")
            }
        }

        // Truncated data rejected.
        XCTAssertThrowsError(try SquadsAccounts.decode(owner: SquadsPda.programId, data: msData.prefix(20)))

        // Executable account rejected.
        let execAccount = RpcAccountInfo(
            address: msVec.input.address,
            owner: msVec.input.owner,
            lamports: "1000000",
            executable: true,
            dataB64: msData.base64EncodedString(),
            slot: 100
        )
        XCTAssertThrowsError(try SquadsAccounts.decode(execAccount)) { error in
            guard case AccountDecodeError.executableAccount = error else {
                return XCTFail("Expected executableAccount, got \(error)")
            }
        }

        // Trailing padding allowed when strictLength is false (mainnet realloc behavior).
        var padded = msData
        padded.append(Data(repeating: 0, count: 32))
        let paddedDecoded = try SquadsAccounts.decode(owner: SquadsPda.programId, data: padded, expectedType: .multisig)
        XCTAssertEqual(paddedDecoded.kind, .multisig)

        // Verified decoders check PDA derivation and identity bindings.
        let msInfo = RpcAccountInfo(
            address: msVec.input.address,
            owner: msVec.input.owner,
            lamports: "1000000",
            executable: false,
            dataB64: msData.base64EncodedString(),
            slot: 100
        )
        let verifiedMs = try SquadsAccounts.decodeVerifiedMultisig(msInfo)
        XCTAssertEqual(verifiedMs.threshold, 2)

        let wrongAddrMs = RpcAccountInfo(
            address: SquadsPda.systemProgramId,
            owner: msVec.input.owner,
            lamports: "1000000",
            executable: false,
            dataB64: msData.base64EncodedString(),
            slot: 100
        )
        XCTAssertThrowsError(try SquadsAccounts.decodeVerifiedMultisig(wrongAddrMs)) { error in
            guard case AccountDecodeError.identityMismatch = error else {
                return XCTFail("Expected identityMismatch, got \(error)")
            }
        }

        let propData = try ByteCodec.hexDecode(propVec.input.dataHex)
        let propInfo = RpcAccountInfo(
            address: propVec.input.address,
            owner: propVec.input.owner,
            lamports: "1000000",
            executable: false,
            dataB64: propData.base64EncodedString(),
            slot: 100
        )
        let verifiedProp = try SquadsAccounts.decodeVerifiedProposal(
            propInfo,
            multisig: msVec.input.address,
            index: "9007199254740993"
        )
        XCTAssertEqual(verifiedProp.status, .approved(timestamp: "1700000002"))

        let vtData = try ByteCodec.hexDecode(vtVec.input.dataHex)
        let vtInfo = RpcAccountInfo(
            address: vtVec.input.address,
            owner: vtVec.input.owner,
            lamports: "1000000",
            executable: false,
            dataB64: vtData.base64EncodedString(),
            slot: 100
        )
        let verifiedVt = try SquadsAccounts.decodeVerifiedVaultTransaction(
            vtInfo,
            multisig: msVec.input.address,
            index: "9007199254740993"
        )
        XCTAssertEqual(verifiedVt.ephemeralSignerBumps, [252])
    }

    func testAllMessageVectorsPassAndDecompileLoadedProgramIds() throws {
        let loader = try VectorLoader()
        let doc = try loader.decode("squads/message.json", as: MessageVectorDocument.self)
        XCTAssertEqual(doc.format, "vectors-v1")
        XCTAssertEqual(doc.cases.count, 5)

        for vector in doc.cases {
            let tables = vector.input.lookupTables.map { $0.toLookupTableAccount() }
            let inputIxs = vector.input.instructions.map { $0.toResolvedInstruction() }

            // 1. Compile instructions + lookup tables -> compact SmallVec and stored Borsh.
            let compiled = try StoredMessageCodec.compile(
                vault: vector.input.vault,
                blockhash: vector.input.blockhash,
                instructions: inputIxs,
                lookupTables: tables
            )
            XCTAssertEqual(compiled.compactHex, vector.expected.compactHex, "\(vector.name) compactHex")
            XCTAssertEqual(compiled.storedBorshHex, vector.expected.storedBorshHex, "\(vector.name) storedBorshHex")
            XCTAssertEqual(compiled.message, vector.expected.message, "\(vector.name) compiled message")

            // 2. Decode the immutable oracle's stored Borsh bytes.
            let storedBytes = try ByteCodec.hexDecode(vector.expected.storedBorshHex)
            let fromStored = try StoredMessageCodec.decodeStoredBorsh(storedBytes, lookupTables: tables)
            XCTAssertEqual(fromStored.storedBorshHex, vector.expected.storedBorshHex, "\(vector.name) stored round trip")
            XCTAssertEqual(fromStored.message, vector.expected.message, "\(vector.name) stored message")

            // 3. Decode the compact SmallVec bytes directly.
            let compactBytes = try ByteCodec.hexDecode(vector.expected.compactHex)
            let fromCompact = try StoredMessageCodec.decodeCompact(compactBytes, lookupTables: tables)
            XCTAssertEqual(fromCompact.storedBorshHex, vector.expected.storedBorshHex, "\(vector.name) compact -> stored")
            XCTAssertEqual(fromCompact.message, vector.expected.message, "\(vector.name) compact message")

            // 4. Decompile StoredMessage struct directly and compare resolved instructions.
            let decompiled = try StoredMessageCodec.decompile(vector.expected.message, lookupTables: tables)
            XCTAssertEqual(decompiled.count, vector.expected.resolvedInstructions.count, vector.name)
            for (actualIx, expectedIx) in zip(decompiled, vector.expected.resolvedInstructions) {
                XCTAssertEqual(actualIx.programId, expectedIx.programId, vector.name)
                XCTAssertEqual(actualIx.accounts, expectedIx.accounts, vector.name)
                XCTAssertEqual(actualIx.dataHex, expectedIx.dataHex, vector.name)
                let expectedB64 = try ByteCodec.hexDecode(expectedIx.dataHex).base64EncodedString()
                XCTAssertEqual(actualIx.dataB64, expectedB64, vector.name)
            }

            // Missing lookup table must fail closed when message references one.
            if !tables.isEmpty {
                XCTAssertThrowsError(try StoredMessageCodec.decodeStoredBorsh(storedBytes, lookupTables: []), "\(vector.name) missing LUT")
            }

            // Trailing garbage bytes must be rejected.
            var withTrailing = storedBytes
            withTrailing.append(0x00)
            XCTAssertThrowsError(try StoredMessageCodec.decodeStoredBorsh(withTrailing, lookupTables: tables), "\(vector.name) trailing bytes")
        }
    }
}
