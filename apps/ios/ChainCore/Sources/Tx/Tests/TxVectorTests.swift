import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

private final class FlowStubTransport: RpcTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URL, JSONValue) throws -> Data

    private let lock = NSLock()
    private var handler: Handler

    init(_ handler: @escaping Handler) {
        self.handler = handler
    }

    func setHandler(_ handler: @escaping Handler) {
        lock.lock()
        defer { lock.unlock() }
        self.handler = handler
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let parsed = try StrictJSON.parse(body)
        let current: Handler = lock.withLock { handler }
        return try current(endpoint, parsed)
    }
}

final class TxVectorTests: XCTestCase {
    private struct VectorLookupTable: Decodable {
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

    private struct IxVectorDocument: Decodable {
        struct Case: Decodable {
            struct Input: Decodable {
                let builder: String
                let accounts: JSONValue?
                let args: JSONValue?
                let multisig: String?
                let transactionIndex: String?
                let member: String?
                let vaultTransactionDataHex: String?
                let lookupTables: [VectorLookupTable]?
            }
            let name: String
            let input: Input
            let expected: TransactionInstruction
        }
        let format: String
        let cases: [Case]
    }

    private struct TxVectorDocument: Decodable {
        struct Case: Decodable {
            struct Input: Decodable {
                let feePayer: String?
                let blockhash: String
                let multisig: String?
                let transactionIndex: String?
                let member: String?
                let vaultTransactionDataHex: String?
                let lookupTables: [VectorLookupTable]?
                // multisig_create_v2 fields
                let treasury: String?
                let configAuthority: String?
                let createKey: String?
                let creator: String?
                let multisigPda: String?
                let threshold: UInt16?
                let members: [StoredMember]?
                let timeLock: UInt32?
                let rentCollector: String?
            }
            struct Expected: Decodable {
                let version: TransactionVersion
                let wireHex: String
                let messageHex: String
                let byteLength: Int
                let requiredSigners: [String]
                let signatures: [String]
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
        }
        let cases: [Case]
    }

    func testAllInstructionVectorsPass() throws {
        let loader = try VectorLoader()
        let doc = try loader.decode("squads/ix.json", as: IxVectorDocument.self)
        XCTAssertEqual(doc.format, "vectors-v1")
        XCTAssertEqual(doc.cases.count, 53)

        var sawApprove = false
        for vector in doc.cases {
            let actual: TransactionInstruction
            switch vector.input.builder {
            case "instructions.vaultTransactionExecute":
                let multisig = try XCTUnwrap(vector.input.multisig, vector.name)
                let index = try XCTUnwrap(vector.input.transactionIndex, vector.name)
                let member = try XCTUnwrap(vector.input.member, vector.name)
                let dataHex = try XCTUnwrap(vector.input.vaultTransactionDataHex, vector.name)
                let tables = (vector.input.lookupTables ?? []).map { $0.toLookupTableAccount() }
                actual = try SquadsInstructions.vaultTransactionExecute(
                    multisig: multisig,
                    transactionIndex: index,
                    member: member,
                    vaultTransactionData: try ByteCodec.hexDecode(dataHex),
                    lookupTables: tables
                )
            case "ComputeBudgetProgram.setComputeUnitLimit":
                let units = try XCTUnwrap(vector.input.args?["units"]?.numberLexeme.flatMap(UInt32.init), vector.name)
                actual = try SquadsInstructions.setComputeUnitLimit(units)
            case "ComputeBudgetProgram.requestHeapFrame":
                let bytes = try XCTUnwrap(vector.input.args?["bytes"]?.numberLexeme.flatMap(UInt32.init), vector.name)
                actual = try SquadsInstructions.requestHeapFrame(bytes)
            default:
                actual = try SquadsInstructions.build(
                    builder: vector.input.builder,
                    accounts: vector.input.accounts,
                    args: vector.input.args
                )
            }

            XCTAssertEqual(actual, vector.expected, vector.name)

            if vector.name == "proposal_approve" {
                sawApprove = true
                XCTAssertEqual(actual.discriminator, [144, 37, 164, 136, 188, 216, 42, 248])
            }

            // Also verify the typed approver vote helpers match the vote vectors identically.
            if vector.name.hasPrefix("proposal_approve")
                || vector.name.hasPrefix("proposal_reject")
                || vector.name.hasPrefix("proposal_cancel")
            {
                let accounts = try XCTUnwrap(vector.input.accounts, vector.name)
                let multisig = try XCTUnwrap(
                    accounts["multisig"]?.stringValue ?? accounts["proposalVoteItemMultisig"]?.stringValue,
                    vector.name
                )
                let member = try XCTUnwrap(
                    accounts["member"]?.stringValue ?? accounts["proposalVoteItemMember"]?.stringValue,
                    vector.name
                )
                let memo = vector.input.args?["args"]?["memo"]?.stringValue
                let txIndex = "9007199254740993"
                let typed: TransactionInstruction
                if vector.name.hasPrefix("proposal_approve") {
                    typed = try SquadsInstructions.proposalApprove(multisig: multisig, transactionIndex: txIndex, member: member, memo: memo)
                } else if vector.name.hasPrefix("proposal_reject") {
                    typed = try SquadsInstructions.proposalReject(multisig: multisig, transactionIndex: txIndex, member: member, memo: memo)
                } else if vector.name.hasPrefix("proposal_cancel_v2") {
                    typed = try SquadsInstructions.proposalCancelV2(multisig: multisig, transactionIndex: txIndex, member: member, memo: memo)
                } else {
                    typed = try SquadsInstructions.proposalCancel(multisig: multisig, transactionIndex: txIndex, member: member, memo: memo)
                }
                XCTAssertEqual(typed, vector.expected, "\(vector.name) typed helper")
            }
        }
        XCTAssertTrue(sawApprove)
    }

    func testAllTransactionVectorsPass() throws {
        let loader = try VectorLoader()
        let doc = try loader.decode("squads/tx.json", as: TxVectorDocument.self)
        XCTAssertEqual(doc.format, "vectors-v1")
        XCTAssertEqual(doc.cases.count, 6)

        for vector in doc.cases {
            let actual: UnsignedTransaction
            if vector.name == "approve_legacy" {
                actual = try VoteTransactionBuilder.build(
                    multisig: try XCTUnwrap(vector.input.multisig),
                    transactionIndex: try XCTUnwrap(vector.input.transactionIndex),
                    member: try XCTUnwrap(vector.input.member),
                    vote: .approve,
                    blockhash: vector.input.blockhash
                )
                XCTAssertEqual(actual.squadsInstructions, ["proposal_approve"])
            } else if vector.name.hasPrefix("execute_") {
                let data = try ByteCodec.hexDecode(try XCTUnwrap(vector.input.vaultTransactionDataHex))
                let tables = (vector.input.lookupTables ?? []).map { $0.toLookupTableAccount() }
                actual = try ExecuteTransactionBuilder.build(
                    multisig: try XCTUnwrap(vector.input.multisig),
                    transactionIndex: try XCTUnwrap(vector.input.transactionIndex),
                    member: try XCTUnwrap(vector.input.member),
                    blockhash: vector.input.blockhash,
                    vaultTransactionData: data,
                    lookupTables: tables
                )
                XCTAssertEqual(actual.squadsInstructions, ["vault_transaction_execute"])
            } else if vector.name == "create_v0_with_create_key" {
                actual = try ExecuteTransactionBuilder.buildMultisigCreateV2(
                    blockhash: vector.input.blockhash,
                    treasury: try XCTUnwrap(vector.input.treasury),
                    configAuthority: vector.input.configAuthority,
                    createKey: try XCTUnwrap(vector.input.createKey),
                    creator: try XCTUnwrap(vector.input.creator),
                    multisigPda: try XCTUnwrap(vector.input.multisigPda),
                    threshold: try XCTUnwrap(vector.input.threshold),
                    members: try XCTUnwrap(vector.input.members),
                    timeLock: try XCTUnwrap(vector.input.timeLock),
                    rentCollector: vector.input.rentCollector
                )
                XCTAssertEqual(actual.squadsInstructions, ["multisig_create_v2"])
            } else {
                XCTFail("Unhandled tx vector \(vector.name)")
                return
            }

            XCTAssertEqual(actual.version, vector.expected.version, vector.name)
            XCTAssertEqual(actual.wireHex, vector.expected.wireHex, vector.name)
            XCTAssertEqual(actual.messageHex, vector.expected.messageHex, vector.name)
            XCTAssertEqual(actual.byteLength, vector.expected.byteLength, vector.name)
            XCTAssertEqual(actual.requiredSigners, vector.expected.requiredSigners, vector.name)
            XCTAssertEqual(actual.signatures, vector.expected.signatures, vector.name)
            XCTAssertEqual(
                actual.wireB64,
                try ByteCodec.hexDecode(vector.expected.wireHex).base64EncodedString(),
                vector.name
            )
        }
    }

    func testApproverSafetyInvariantsForVoteAndExecuteBuilders() throws {
        let loader = try VectorLoader()
        let txDoc = try loader.decode("squads/tx.json", as: TxVectorDocument.self)
        let execVec = try XCTUnwrap(txDoc.cases.first { $0.name == "execute_v0_1_tables" })
        let multisig = try XCTUnwrap(execVec.input.multisig)
        let index = try XCTUnwrap(execVec.input.transactionIndex)
        let member = try XCTUnwrap(execVec.input.member)
        let blockhash = execVec.input.blockhash
        let vtBytes = try ByteCodec.hexDecode(try XCTUnwrap(execVec.input.vaultTransactionDataHex))
        let tables = (execVec.input.lookupTables ?? []).map { $0.toLookupTableAccount() }

        // Cancel always compiles to proposal_cancel_v2 and includes SystemProgram.
        let cancelTx = try VoteTransactionBuilder.build(
            multisig: multisig,
            transactionIndex: index,
            member: member,
            vote: .cancel,
            blockhash: blockhash,
            computeBudget: ComputeBudgetOptions(computeUnitLimit: 200_000, microLamports: "1000")
        )
        XCTAssertEqual(cancelTx.version, .legacy)
        XCTAssertEqual(cancelTx.squadsInstructions, ["proposal_cancel_v2"])
        XCTAssertEqual(cancelTx.requiredSigners, [member])
        XCTAssertTrue(cancelTx.wireHex.contains("cd29c23ddc8b10f7"), "proposal_cancel_v2 discriminator must be present")

        // Reject vote works cleanly too.
        let rejectTx = try VoteTransactionBuilder.build(
            multisig: multisig,
            transactionIndex: index,
            member: member,
            vote: .reject,
            blockhash: blockhash,
            memo: "declined"
        )
        XCTAssertEqual(rejectTx.squadsInstructions, ["proposal_reject"])
        XCTAssertTrue(rejectTx.wireHex.contains("f33e869ce66af687"))

        // Oversized memo rejected.
        XCTAssertThrowsError(try VoteTransactionBuilder.build(
            multisig: multisig,
            transactionIndex: index,
            member: member,
            vote: .approve,
            blockhash: blockhash,
            memo: String(repeating: "a", count: 1233)
        ))

        // Execute rejects unsafe preludes (Squads, ComputeBudget, System, signer, or member reference).
        let unsafePreludes: [TransactionInstruction] = [
            TransactionInstruction(programId: SquadsPda.programId, accounts: [], dataHex: "00"),
            TransactionInstruction(programId: SquadsInstructions.computeBudgetProgramId, accounts: [], dataHex: "00"),
            TransactionInstruction(programId: SquadsPda.systemProgramId, accounts: [], dataHex: "00"),
            TransactionInstruction(
                programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
                accounts: [AccountMeta(pubkey: member, isWritable: false, isSigner: false)],
                dataHex: "01"
            ),
            TransactionInstruction(
                programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
                accounts: [AccountMeta(pubkey: multisig, isWritable: false, isSigner: true)],
                dataHex: "01"
            ),
        ]
        for badPrelude in unsafePreludes {
            XCTAssertThrowsError(try ExecuteTransactionBuilder.build(
                multisig: multisig,
                transactionIndex: index,
                member: member,
                blockhash: blockhash,
                vaultTransactionData: vtBytes,
                lookupTables: tables,
                prelude: [badPrelude]
            )) { error in
                guard case TransactionBuildError.unsafePrelude = error else {
                    return XCTFail("Expected unsafePrelude, got \(error)")
                }
            }
        }

        // Missing lookup table fails closed.
        XCTAssertThrowsError(try ExecuteTransactionBuilder.build(
            multisig: multisig,
            transactionIndex: index,
            member: member,
            blockhash: blockhash,
            vaultTransactionData: vtBytes,
            lookupTables: []
        ))

        // Execute with compute budget + heap frame fits within 1,232 bytes.
        let budgeted = try ExecuteTransactionBuilder.build(
            multisig: multisig,
            transactionIndex: index,
            member: member,
            blockhash: blockhash,
            vaultTransactionData: vtBytes,
            lookupTables: tables,
            computeBudget: ComputeBudgetOptions(computeUnitLimit: 300_000, heapBytes: 262_144, microLamports: "5000")
        )
        XCTAssertEqual(budgeted.version, .v0)
        XCTAssertEqual(budgeted.requiredSigners, [member])
        XCTAssertLessThanOrEqual(budgeted.byteLength, 1232)

        // Tampered VaultTransaction index or multisig fails closed.
        XCTAssertThrowsError(try ExecuteTransactionBuilder.build(
            multisig: multisig,
            transactionIndex: "1",
            member: member,
            blockhash: blockhash,
            vaultTransactionData: vtBytes,
            lookupTables: tables
        ))
    }

    func testApproverFlowEndToEndTwoEndpointVerificationAndExecuteSimulation() async throws {
        let loader = try VectorLoader()
        let accDoc = try loader.decode("squads/accounts.json", as: AccountVectorDocument.self)
        let txDoc = try loader.decode("squads/tx.json", as: TxVectorDocument.self)

        let msVec = try XCTUnwrap(accDoc.cases.first { $0.name == "multisig_rent_none" })
        let propVec = try XCTUnwrap(accDoc.cases.first { $0.name == "proposal_approved" })
        let execVec = try XCTUnwrap(txDoc.cases.first { $0.name == "execute_v0_2_tables" })

        let multisigAddr = try XCTUnwrap(execVec.input.multisig)
        let txIndex = try XCTUnwrap(execVec.input.transactionIndex)
        let memberAddr = try XCTUnwrap(execVec.input.member)
        let txPda = try SquadsPda.transaction(multisig: multisigAddr, index: txIndex).address
        let propPda = try SquadsPda.proposal(multisig: multisigAddr, index: txIndex).address

        let msData = try ByteCodec.hexDecode(msVec.input.dataHex)
        let propData = try ByteCodec.hexDecode(propVec.input.dataHex)
        let vtData = try ByteCodec.hexDecode(try XCTUnwrap(execVec.input.vaultTransactionDataHex))
        let vecTables = try XCTUnwrap(execVec.input.lookupTables)

        // Build binary Solana AddressLookupTable accounts for both vector tables.
        func encodeLutBytes(_ lut: VectorLookupTable) throws -> Data {
            var data = Data(repeating: 0, count: 56 + lut.addresses.count * 32)
            data[0] = 1
            for i in 4..<12 { data[i] = 0xff } // deactivationSlot = u64 max
            data[20] = lut.lastExtendedSlotStartIndex
            data[21] = 0 // authority = None
            for (idx, addr) in lut.addresses.enumerated() {
                let raw = try Base58.decodePublicKey(addr)
                data.replaceSubrange((56 + idx * 32)..<(56 + (idx + 1) * 32), with: raw)
            }
            return data
        }

        var store: [String: (owner: String, data: Data)] = [
            multisigAddr: (SquadsPda.programId, msData),
            propPda: (SquadsPda.programId, propData),
            txPda: (SquadsPda.programId, vtData),
        ]
        for lut in vecTables {
            store[lut.key] = (LookupTables.programId, try encodeLutBytes(lut))
        }
        let immutableStore = store

        let transport = FlowStubTransport { _, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            if method == "getMultipleAccounts" {
                let keys = body["params"]?.arrayValue?.first?.arrayValue ?? []
                let rows: [JSONValue] = keys.map { keyVal in
                    guard let addr = keyVal.stringValue, let entry = immutableStore[addr] else { return .null }
                    return .object([
                        "data": .array([.string(entry.data.base64EncodedString()), .string("base64")]),
                        "owner": .string(entry.owner),
                        "lamports": .number("2000000"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("700")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)
            }
            if method == "simulateTransaction" {
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("701")]),
                        "value": .object([
                            "err": .null,
                            "logs": .array([.string("Program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf success")]),
                            "unitsConsumed": .number("48000"),
                        ]),
                    ]),
                ]), sortedKeys: false)
            }
            throw RpcError.protocolViolation("Unexpected method \(method)")
        }

        let rpc = try SolanaRpcClient(
            endpoint: "https://rpc.primary.example/rpc",
            verificationEndpoint: "https://rpc.secondary.test/rpc",
            transport: transport
        )

        let state = try await ApproverFlow.loadVerifiedProposal(
            rpc: rpc,
            multisig: multisigAddr,
            transactionIndex: txIndex
        )
        XCTAssertTrue(state.accountRead.match)
        XCTAssertEqual(state.lookupTableRead?.match, true)
        XCTAssertEqual(state.lookupTables.count, 2)
        XCTAssertEqual(state.resolvedInstructions.count, 2)

        let (execTx, sim) = try await ApproverFlow.buildAndSimulateExecute(
            rpc: rpc,
            state: state,
            member: memberAddr,
            blockhash: execVec.input.blockhash
        )
        XCTAssertEqual(execTx.wireHex, execVec.expected.wireHex)
        XCTAssertNil(sim.err)
        XCTAssertEqual(sim.unitsConsumed, 48_000)

        // Failed execute simulation must gate execute.
        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            return StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"),
                "id": id,
                "result": .object([
                    "context": .object(["slot": .number("702")]),
                    "value": .object([
                        "err": .string("TimeLockNotReleased"),
                        "logs": .array([]),
                    ]),
                ]),
            ]), sortedKeys: false)
        }
        do {
            _ = try await ApproverFlow.buildAndSimulateExecute(
                rpc: rpc,
                state: state,
                member: memberAddr,
                blockhash: execVec.input.blockhash
            )
            XCTFail("Expected simulationFailed")
        } catch TransactionBuildError.simulationFailed(let err) {
            XCTAssertEqual(err, #""TimeLockNotReleased""#)
        }

        // Endpoint disagreement on secondary must stop ApproverFlow with VerificationMismatchError.
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let keys = body["params"]?.arrayValue?.first?.arrayValue ?? []
            let rows: [JSONValue] = keys.map { keyVal in
                guard let addr = keyVal.stringValue, let entry = immutableStore[addr] else { return .null }
                var data = entry.data
                if endpoint.host == "rpc.secondary.test" && addr == txPda && !data.isEmpty {
                    data[data.count - 1] ^= 0xff
                }
                return .object([
                    "data": .array([.string(data.base64EncodedString()), .string("base64")]),
                    "owner": .string(entry.owner),
                    "lamports": .number("2000000"),
                    "executable": .bool(false),
                    "rentEpoch": .number("0"),
                ])
            }
            return StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"),
                "id": id,
                "result": .object([
                    "context": .object(["slot": .number("700")]),
                    "value": .array(rows),
                ]),
            ]), sortedKeys: false)
        }
        do {
            _ = try await ApproverFlow.loadVerifiedProposal(
                rpc: rpc,
                multisig: multisigAddr,
                transactionIndex: txIndex
            )
            XCTFail("Expected VerificationMismatchError")
        } catch is VerificationMismatchError {
            // Expected non-acknowledgeable stop.
        }
    }

    func testApproverFlowTimeLockUsesClockAgreement() async throws {
        let loader = try VectorLoader()
        let accDoc = try loader.decode("squads/accounts.json", as: AccountVectorDocument.self)
        let txDoc = try loader.decode("squads/tx.json", as: TxVectorDocument.self)

        let msVec = try XCTUnwrap(accDoc.cases.first { $0.name == "multisig_rent_none" })
        let propVec = try XCTUnwrap(accDoc.cases.first { $0.name == "proposal_approved" })
        let execVec = try XCTUnwrap(txDoc.cases.first { $0.name == "execute_v0_2_tables" })

        let multisigAddr = try XCTUnwrap(execVec.input.multisig)
        let txIndex = try XCTUnwrap(execVec.input.transactionIndex)
        let memberAddr = try XCTUnwrap(execVec.input.member)
        let txPda = try SquadsPda.transaction(multisig: multisigAddr, index: txIndex).address
        let propPda = try SquadsPda.proposal(multisig: multisigAddr, index: txIndex).address

        let msData = try ByteCodec.hexDecode(msVec.input.dataHex)
        let propData = try ByteCodec.hexDecode(propVec.input.dataHex)
        let vtData = try ByteCodec.hexDecode(try XCTUnwrap(execVec.input.vaultTransactionDataHex))
        let vecTables = try XCTUnwrap(execVec.input.lookupTables)

        func encodeClock(slot: UInt64, unix: Int64, epoch: UInt64 = 700) -> Data {
            var data = Data(count: 40)
            var s = slot.littleEndian
            var epochStart = (unix &- 100).littleEndian
            var ep = epoch.littleEndian
            var leaderEp = (epoch &+ 1).littleEndian
            var ts = unix.littleEndian
            withUnsafeBytes(of: &s) { data.replaceSubrange(0..<8, with: $0) }
            withUnsafeBytes(of: &epochStart) { data.replaceSubrange(8..<16, with: $0) }
            withUnsafeBytes(of: &ep) { data.replaceSubrange(16..<24, with: $0) }
            withUnsafeBytes(of: &leaderEp) { data.replaceSubrange(24..<32, with: $0) }
            withUnsafeBytes(of: &ts) { data.replaceSubrange(32..<40, with: $0) }
            return data
        }

        let decodedMs = try SquadsAccounts.decodeVerifiedMultisig(
            RpcAccountInfo(
                address: multisigAddr,
                owner: SquadsPda.programId,
                lamports: "2000000",
                executable: false,
                dataB64: msData.base64EncodedString(),
                slot: 700
            )
        )
        let decodedProp = try SquadsAccounts.decodeVerifiedProposal(
            RpcAccountInfo(
                address: propPda,
                owner: SquadsPda.programId,
                lamports: "2000000",
                executable: false,
                dataB64: propData.base64EncodedString(),
                slot: 700
            ),
            multisig: multisigAddr,
            index: txIndex
        )
        let decodedVt = try SquadsAccounts.decodeVerifiedVaultTransaction(
            RpcAccountInfo(
                address: txPda,
                owner: SquadsPda.programId,
                lamports: "2000000",
                executable: false,
                dataB64: vtData.base64EncodedString(),
                slot: 700
            ),
            multisig: multisigAddr,
            index: txIndex
        )

        guard case .approved(let approvedTsStr) = decodedProp.status,
              let approvedTs = Int64(approvedTsStr)
        else {
            return XCTFail("Expected approved proposal vector")
        }
        let timeLock: UInt32 = 600
        let releaseTs = approvedTs + Int64(timeLock)

        let timeLockedMs = MultisigAccount(
            createKey: decodedMs.createKey,
            configAuthority: decodedMs.configAuthority,
            threshold: decodedMs.threshold,
            timeLock: timeLock,
            transactionIndex: decodedMs.transactionIndex,
            staleTransactionIndex: decodedMs.staleTransactionIndex,
            rentCollector: decodedMs.rentCollector,
            bump: decodedMs.bump,
            members: decodedMs.members
        )
        let tables = vecTables.map { $0.toLookupTableAccount() }
        let resolved = try StoredMessageCodec.decompile(decodedVt.message, lookupTables: tables)
        let state = VerifiedProposalState(
            multisigAddress: multisigAddr,
            transactionIndex: txIndex,
            transactionPda: txPda,
            proposalPda: propPda,
            multisig: timeLockedMs,
            proposal: decodedProp,
            vaultTransaction: decodedVt,
            vaultTransactionData: vtData,
            lookupTables: tables,
            resolvedInstructions: resolved,
            accountRead: RpcVerifiedRead(accounts: [], endpoints: ["https://rpc.primary.example/rpc", "https://rpc.secondary.test/rpc"], match: true),
            lookupTableRead: nil
        )

        func makeClockTransport(
            primaryClock: (slot: UInt64, unix: Int64),
            secondaryClock: (slot: UInt64, unix: Int64)
        ) -> FlowStubTransport {
            FlowStubTransport { endpoint, body in
                let id = body["id"] ?? .null
                let method = body["method"]?.stringValue ?? ""
                if method == "getMultipleAccounts" {
                    let leg = endpoint.host == "rpc.primary.example" ? primaryClock : secondaryClock
                    let row: JSONValue = .object([
                        "data": .array([.string(encodeClock(slot: leg.slot, unix: leg.unix).base64EncodedString()), .string("base64")]),
                        "owner": .string(ApproverFlow.sysvarProgramId),
                        "lamports": .number("1169280"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ])
                    return StrictJSON.encodeData(.object([
                        "jsonrpc": .string("2.0"),
                        "id": id,
                        "result": .object([
                            "context": .object(["slot": .uint64(leg.slot)]),
                            "value": .array([row]),
                        ]),
                    ]), sortedKeys: false)
                }
                if method == "simulateTransaction" {
                    return StrictJSON.encodeData(.object([
                        "jsonrpc": .string("2.0"),
                        "id": id,
                        "result": .object([
                            "context": .object(["slot": .number("1005")]),
                            "value": .object([
                                "err": .null,
                                "logs": .array([]),
                                "unitsConsumed": .number("48000"),
                            ]),
                        ]),
                    ]), sortedKeys: false)
                }
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }

        // 1. Two honest endpoints 1 slot / 1 s apart (both orders) past release -> succeeds.
        for (a, b) in [((UInt64(1000), releaseTs), (UInt64(1001), releaseTs + 1)), ((UInt64(1001), releaseTs + 1), (UInt64(1000), releaseTs))] {
            let rpc = try SolanaRpcClient(
                endpoint: "https://rpc.primary.example/rpc",
                verificationEndpoint: "https://rpc.secondary.test/rpc",
                transport: makeClockTransport(primaryClock: a, secondaryClock: b)
            )
            let (tx, sim) = try await ApproverFlow.buildAndSimulateExecute(
                rpc: rpc,
                state: state,
                member: memberAddr,
                blockhash: execVec.input.blockhash
            )
            XCTAssertEqual(tx.wireHex, execVec.expected.wireHex)
            XCTAssertNil(sim.err)
        }

        // 2. Straddling the release boundary (both orders) -> picks earlier timestamp and refuses early unlock.
        for (a, b) in [((UInt64(1000), releaseTs - 1), (UInt64(1001), releaseTs + 2)), ((UInt64(1001), releaseTs + 2), (UInt64(1000), releaseTs - 1))] {
            let rpc = try SolanaRpcClient(
                endpoint: "https://rpc.primary.example/rpc",
                verificationEndpoint: "https://rpc.secondary.test/rpc",
                transport: makeClockTransport(primaryClock: a, secondaryClock: b)
            )
            do {
                _ = try await ApproverFlow.buildAndSimulateExecute(
                    rpc: rpc,
                    state: state,
                    member: memberAddr,
                    blockhash: execVec.input.blockhash
                )
                XCTFail("Expected timeLockNotReleased when earlier endpoint is before release")
            } catch TransactionBuildError.timeLockNotReleased(let expectedRelease) {
                XCTAssertEqual(expectedRelease, releaseTs)
            }
        }

        // 3. Clock gap beyond tolerance (>150 s) -> stops with VerificationMismatchError.
        let skewRpc = try SolanaRpcClient(
            endpoint: "https://rpc.primary.example/rpc",
            verificationEndpoint: "https://rpc.secondary.test/rpc",
            transport: makeClockTransport(primaryClock: (1000, releaseTs), secondaryClock: (1001, releaseTs + 151))
        )
        do {
            _ = try await ApproverFlow.buildAndSimulateExecute(
                rpc: skewRpc,
                state: state,
                member: memberAddr,
                blockhash: execVec.input.blockhash
            )
            XCTFail("Expected VerificationMismatchError when Clock skew exceeds 150 s")
        } catch let mismatch as VerificationMismatchError {
            XCTAssertFalse(mismatch.read.match)
            XCTAssertEqual(mismatch.read.endpoints, ["https://rpc.primary.example/rpc", "https://rpc.secondary.test/rpc"])
        }
    }
}
