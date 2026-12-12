@testable import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

/// Public keys, transaction index, transfer and account layouts from the frozen v1 Squads vectors.
private enum ProposalSample {
    static let squad = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    static let creator = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"
    static let vault = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE"
    static let recipient = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"
    static let tx = "GMKDDMKJFLbyrQnnjDJMZk9CWzP7irnFgqn9UsfyoCy"
    static let proposal = "9LqPDYrsm5v7S4mwhw4YdzmHMdgN8KZcDfi1n9pMeanw"
    static let hash = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA"
    static let index = "9007199254740993"
    static let amount: UInt64 = 9_007_199_254_740_993
    static let lamports: UInt64 = 10_000_000_000_000_000
    static let mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    static let sol = ResolvedInstruction(
        programId: DecodePrograms.system,
        accounts: [
            ResolvedAccountMeta(pubkey: vault, isSigner: true, isWritable: true),
            ResolvedAccountMeta(pubkey: recipient, isSigner: false, isWritable: true)
        ], dataHex: "020000000100000000002000"
    )

    static func request(_ instructions: [ResolvedInstruction], memo: String? = nil) -> VaultProposalRequest {
        VaultProposalRequest(multisig: squad, creator: creator, vaultIndex: 0, instructions: instructions, memo: memo)
    }

    static func build(_ request: VaultProposalRequest) throws -> BuiltVaultProposal {
        try VaultProposalBuilder.build(request, transactionIndex: index, blockhash: hash)
    }

    static func info(_ key: String, _ owner: String, _ amount: UInt64, _ data: Data = Data()) -> RpcAccountInfo {
        RpcAccountInfo(address: key, owner: owner, lamports: String(amount), executable: false,
                       dataB64: data.base64EncodedString(), slot: 1_200)
    }

    static func tokenData(owner: String, program: String, amount: UInt64) throws -> Data {
        var bytes = Data(repeating: 0, count: 165)
        bytes.replaceSubrange(0..<32, with: try Base58.decodePublicKey(mint))
        bytes.replaceSubrange(32..<64, with: try Base58.decodePublicKey(owner))
        var raw = amount.littleEndian
        withUnsafeBytes(of: &raw) { bytes.replaceSubrange(64..<72, with: $0) }
        bytes[108] = 1
        if program == DecodePrograms.token2022 { bytes.append(contentsOf: [2, 7, 0, 0, 0]) }
        return bytes
    }

    static func tokenAccounts(program: String, existing: Bool) throws -> [String: RpcAccountInfo] {
        var bytes = Data(repeating: 0, count: 82)
        bytes[44] = 6
        bytes[45] = 1
        let source = try VaultTransferPlanner.associated(owner: vault, mint: mint, program: program)
        let target = try VaultTransferPlanner.associated(owner: recipient, mint: mint, program: program)
        var accounts = [
            vault: info(vault, DecodePrograms.system, 4_000_000),
            mint: info(mint, program, 1_461_600, bytes),
            source: info(source, program, 2_100_000, try tokenData(owner: vault, program: program, amount: 1_250_000))
        ]
        if existing {
            accounts[target] = info(
                target, program, 2_100_000, try tokenData(owner: recipient, program: program, amount: 450_000)
            )
        }
        return accounts
    }
}

private typealias Sample = ProposalSample

/// Independently scripted dual RPC responses using the committed account vectors.
/// No wallet, send method or network transport is reachable from these tests.
private actor ProposalRPC: RpcTransport {
    enum Fault: CaseIterable {
        case none, staleIndex, memberRemoved, occupied, differentBalance, recipientReassigned
        case feeDisagrees, rentDisagrees, insufficientPayer, wrongPayment, changedInstruction
        case proposalAlreadyApproved, simulationFailed, missingSimulation, staleSlot, expired, changedNetwork
    }

    private var fault = Fault.none
    private let squad: Data
    private let tx: Data
    private let proposal: Data
    private let approved: Data
    private let built: BuiltVaultProposal
    private var simulations: Set<String> = []

    init() throws {
        let rows = try StrictJSON.parse(VectorLoader().data("squads/accounts.json"))["cases"]?.arrayValue ?? []
        func bytes(_ name: String) throws -> Data {
            guard let row = rows.first(where: { $0["name"]?.stringValue == name }),
                  let hex = row["input"]?["dataHex"]?.stringValue else {
                throw RpcError.protocolViolation("Missing account fixture")
            }
            return try ByteCodec.hexDecode(hex)
        }
        squad = try bytes("multisig_rent_none")
        tx = try bytes("vault_transaction_transfer_no_lookup")
        proposal = try bytes("proposal_active")
        approved = try bytes("proposal_approved")
        built = try Sample.build(Sample.request([Sample.sol]))
    }

    func change(_ value: Fault) { fault = value }
    func coverage() -> Int { simulations.count }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let json = try StrictJSON.parse(body)
        let id = json["id"] ?? .null
        let params = json["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "rpc.beta.test"
        func reply(_ result: JSONValue) -> Data {
            StrictJSON.encodeData(.object(["jsonrpc": .string("2.0"), "id": id, "result": result]), sortedKeys: false)
        }
        func context(_ value: JSONValue, slot: UInt64 = 1_200) -> Data {
            reply(.object(["context": .object(["slot": .uint64(slot)]), "value": value]))
        }
        func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
        func account(_ units: UInt64, _ data: Data = Data(), owner: String = DecodePrograms.system) -> JSONValue {
            .object([
                "lamports": .uint64(units), "executable": .bool(false), "owner": .string(owner),
                "data": .array([.string(data.base64EncodedString()), .string("base64")])
            ])
        }
        let wallet: UInt64 = 20_000_000
        let method = json["method"]?.stringValue
        switch method {
        case "getGenesisHash":
            return reply(.string(secondary && fault == .changedNetwork ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(fault == .expired ? 1_160 : 1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(Sample.hash), "lastValidBlockHeight": .int(1_150)]))
        case "getFeeForMessage":
            guard try params.first?.stringValue == ByteCodec.hexDecode(built.transaction.messageHex).base64EncodedString()
            else { throw RpcError.protocolViolation("Fee requested for another message") }
            return context(.int(secondary && fault == .feeDisagrees ? 5_001 : 5_000))
        case "getMinimumBalanceForRentExemption":
            guard let size = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(size) + (secondary && fault == .rentDisagrees ? 1 : 0)))
        case "getMultipleAccounts":
            var data = squad
            if fault != .staleIndex { data[78] = 0 }
            if fault == .memberRemoved { data[132] = 6 }
            let keys = params.first?.arrayValue ?? []
            let rows: [JSONValue] = keys.map { key in
                switch key.stringValue {
                case Sample.squad: return account(9_000_000, data, owner: SquadsPda.programId)
                case Sample.creator: return account(fault == .insufficientPayer ? 5_000 : wallet)
                case Sample.vault: return account(Sample.lamports + (secondary && fault == .differentBalance ? 1 : 0))
                case Sample.recipient where fault == .recipientReassigned: return account(1, owner: DecodePrograms.token)
                case Sample.tx where fault == .occupied: return account(1)
                default: return .null
                }
            }
            return context(.array(rows))
        case "simulateTransaction":
            let payload = params.first?.stringValue
            let outer = payload == built.transaction.wireB64
            let options = params.last
            guard outer || payload == built.simulation.wireB64,
                  options?["commitment"] == .string("confirmed"), options?["sigVerify"] == .bool(false),
                  options?["replaceRecentBlockhash"] == .bool(false), options?["minContextSlot"] == .int(1_200),
                  let addresses = options?["accounts"]?["addresses"]?.arrayValue
            else { throw RpcError.protocolViolation("Unexpected simulation transaction or options") }
            simulations.insert((secondary ? "b" : "a") + (outer ? "outer" : "inner"))
            var stored = tx
            if fault == .changedInstruction { stored[209] ^= 1 }
            var record = fault == .proposalAlreadyApproved ? approved : proposal
            if secondary { record[49] ^= 1 }
            let cost = rent(tx.count) + rent(record.count) + 5_000
            let rows: [JSONValue] = addresses.map { key in
                switch key.stringValue {
                case Sample.creator: return account(wallet - cost)
                case Sample.tx: return account(rent(stored.count), stored, owner: SquadsPda.programId)
                case Sample.proposal: return account(rent(record.count), record, owner: SquadsPda.programId)
                case Sample.squad: return account(9_000_000, squad, owner: SquadsPda.programId)
                case Sample.vault: return account(Sample.lamports - Sample.amount)
                case Sample.recipient: return account(Sample.amount + (fault == .wrongPayment ? 1 : 0))
                default: return .null
                }
            }
            return context(.object([
                "err": secondary && fault == .simulationFailed ? .string("declined") : .null,
                "logs": .array([]), "accounts": fault == .missingSimulation ? .null : .array(rows)
            ]), slot: fault == .staleSlot ? 1_199 : 1_200)
        default: throw RpcError.protocolViolation("Unexpected RPC method")
        }
    }

    nonisolated func composer(second: String = "https://rpc.beta.test") throws -> VaultProposalComposer {
        VaultProposalComposer(rpc: try SolanaRpcClient(
            endpoint: "https://rpc.alpha.example", verificationEndpoint: second, transport: self
        ))
    }
}

final class VaultProposalTests: XCTestCase {
    func testIndependentReviewVerifiesStoredMessagePaymentCostsAndSimulationOnBothProviders() async throws {
        let transport = try ProposalRPC()
        let composer = try transport.composer()
        let balance = try await composer.balance(multisig: Sample.squad, vaultIndex: 0, mint: "SOL")
        let input = VaultTransferRequest(
            balance: balance, creator: Sample.creator, recipient: Sample.recipient, amount: "9007199.254740993"
        )
        let review = try await composer.prepareTransfer(input)
        let count = await transport.coverage()
        XCTAssertEqual(count, 4)
        XCTAssertEqual(review.transfer?.raw, Sample.amount)
        XCTAssertEqual(review.transfer?.remaining, Sample.lamports - Sample.amount)
        XCTAssertEqual(review.transfer?.recipientExists, false)
        XCTAssertEqual(review.walletCostLamports, 5_000 + (221 + 70 + 256) * 6_960)
        XCTAssertEqual(review.threshold, 2)
        XCTAssertEqual(review.blockhash.lastValidBlockHeight, 1_150)
        try await composer.revalidate(review)
        let imported = try await composer.prepare(Sample.request([Sample.sol]))
        XCTAssertEqual(imported, review)
    }

    func testRevalidationFailsClosedAcrossAccountPermissionSimulationAndExpiryChanges() async throws {
        let transport = try ProposalRPC()
        let composer = try transport.composer()
        let review = try await composer.prepare(Sample.request([Sample.sol]))
        for fault in ProposalRPC.Fault.allCases where fault != .none {
            await transport.change(fault)
            do {
                try await composer.revalidate(review)
                XCTFail("Unexpected success for \(fault)")
            } catch { /* each disagreement must prevent handoff */ }
        }
        await transport.change(.none)
        do {
            let other = try transport.composer(second: "https://rpc.changed.test")
            try await other.revalidate(review)
            XCTFail("Changing providers requires a new review")
        } catch { XCTAssertEqual(error as? VaultProposalError, .changed) }
    }

    func testCannotImportExtraPaymentAsSingleTransfer() async throws {
        let composer = try ProposalRPC().composer()
        do {
            _ = try await composer.prepare(Sample.request([Sample.sol, Sample.sol]))
            XCTFail("Never replace a two-payment request with a one-payment proposal")
        } catch { XCTAssertEqual(error as? VaultProposalError, .importedTransfer) }
    }

    func testPinnedSDKUnsignedV0ExactBytesAndNoApproval() throws {
        let built = try Sample.build(Sample.request([Sample.sol]))
        // @sqds/multisig generated proposalCreate (u64 string), vaultTransactionCreate
        // and @solana/web3.js compileToV0Message with one zeroed creator signature.
        let bytes = try ByteCodec.hexDecode(built.transaction.wireHex)
        XCTAssertEqual(ByteCodec.sha256Hex(bytes), "435cbedde6b03eef321fbe65bae137edbee4cc37c7dfb73a811d68c3211df617")
        XCTAssertEqual(bytes.count, 517)
        XCTAssertEqual(built.transaction.requiredSigners, [Sample.creator])
        XCTAssertEqual(built.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        XCTAssertEqual(built.transactionAddress, Sample.tx)
        XCTAssertEqual(built.proposalAddress, Sample.proposal)
        XCTAssertEqual(built.simulation.requiredSigners, [Sample.creator, Sample.vault])
        XCTAssertNotEqual(built.simulation.wireB64, built.transaction.wireB64)
        guard case .transfer(let transfer) = built.decoded.actions.first else { return XCTFail("Missing transfer") }
        XCTAssertEqual(transfer.amount.value, "9007199.254740993")
        XCTAssertEqual(transfer.to.value, Sample.recipient)
        XCTAssertNotEqual(try Sample.build(Sample.request([Sample.sol], memo: "Rent")).transaction, built.transaction)
    }

    func testRefusesAlteredInstructionsAdditionalSignerNestedProgramsAndOversizedPayloads() throws {
        let ix = Sample.sol
        let unauthorized = ResolvedAccountMeta(pubkey: Sample.recipient, isSigner: true, isWritable: true)
        let candidates: [[ResolvedInstruction]] = [
            [], [ResolvedInstruction(programId: ix.programId, accounts: [ix.accounts[0], unauthorized], dataHex: ix.dataHex)],
            [ResolvedInstruction(programId: ix.programId, accounts: ix.accounts, dataHex: ix.dataHex, dataB64: "AQ==")],
            [ResolvedInstruction(programId: ix.programId, accounts: ix.accounts, dataHex: ix.dataHex + "00")],
            [ResolvedInstruction(programId: SquadsPda.programId, accounts: ix.accounts, dataHex: ix.dataHex)],
            [ResolvedInstruction(programId: DecodePrograms.computeBudget, accounts: ix.accounts, dataHex: "0200000000")],
            [ResolvedInstruction(programId: Sample.hash, accounts: ix.accounts, dataHex: ix.dataHex)],
            Array(repeating: ix, count: 33)
        ]
        for list in candidates { XCTAssertThrowsError(try Sample.build(Sample.request(list))) }
        for memo in ["", "two\nlines", String(repeating: "x", count: 129)] {
            XCTAssertThrowsError(try Sample.build(Sample.request([ix], memo: memo)))
        }
        for index in ["0", "-1", "01", "18446744073709551616"] {
            XCTAssertThrowsError(try VaultProposalBuilder.build(
                Sample.request([ix]), transactionIndex: index, blockhash: Sample.hash
            ))
        }
    }

    func testAmountBoundariesAreLosslessAndNeverRounded() throws {
        for places: UInt8 in [0, 1, 6, 9, 18, 19, 20, 255] {
            for amount: UInt64 in [1, 100, Sample.amount, UInt64.max] {
                let text = VaultTransferAmount.format(amount, decimals: places)
                XCTAssertEqual(try VaultTransferAmount.parse(text, decimals: places), amount)
            }
        }
        XCTAssertEqual(try VaultTransferAmount.parse("12.300", decimals: 6), 12_300_000)
        for text in ["", "0", "0.0", "-1", "+1", " 1", "1 ", ".3", "1.", "01", "0.0000001",
                     "0.1000000", "1e3", "1,000", "٣", "1.2.3", "18446744073709.551616"] {
            XCTAssertThrowsError(try VaultTransferAmount.parse(text, decimals: 6), text)
        }
    }

    func testAssociatedAccountCreationTransferCheckedAndBothTokenPrograms() throws {
        for program in VaultTransferPlanner.programs {
            for existing in [false, true] {
                let accounts = try Sample.tokenAccounts(program: program, existing: existing)
                let balance = try VaultTransferPlanner.balance(
                    multisig: Sample.squad, index: 0, mint: Sample.mint, accounts: accounts, reserve: 890_880
                )
                let input = VaultTransferRequest(
                    balance: balance, creator: Sample.creator, recipient: Sample.recipient, amount: "1.000001"
                )
                let (request, details) = try VaultTransferPlanner.plan(input, accounts: accounts, reserve: 890_880)
                let transfer = try XCTUnwrap(request.instructions.last)
                XCTAssertEqual(transfer.dataHex, "0c41420f000000000006")
                XCTAssertEqual(transfer.programId, program)
                XCTAssertEqual(transfer.accounts.map(\.pubkey), [balance.source, Sample.mint, details.destination, Sample.vault])
                XCTAssertEqual(details.remaining, 249_999)
                XCTAssertEqual(details.createsTokenAccount, !existing)
                let built = try Sample.build(request)
                XCTAssertEqual(built.decoded.actions.count, existing ? 1 : 2)
                if !existing {
                    XCTAssertEqual(request.instructions.first?.programId, DecodePrograms.associatedToken)
                    XCTAssertEqual(request.instructions.first?.dataHex, "01")
                }
            }
        }
    }

    func testRejectsFrozenOrForeignAccountsChangedDecimalsAndUnsupportedExtensions() throws {
        let program = DecodePrograms.token2022
        let accounts = try Sample.tokenAccounts(program: program, existing: true)
        let balance = try VaultTransferPlanner.balance(
            multisig: Sample.squad, index: 0, mint: Sample.mint, accounts: accounts, reserve: 890_880
        )
        let input = VaultTransferRequest(balance: balance, creator: Sample.creator, recipient: Sample.recipient, amount: "1")
        let target = try VaultTransferPlanner.associated(owner: Sample.recipient, mint: Sample.mint, program: program)
        for (key, offset) in [(Sample.mint, 44), (Sample.mint, 45), (Sample.mint, 4), (balance.source, 32),
                              (balance.source, 108), (balance.source, 166), (target, 0), (target, 32), (target, 108)] {
            var changed = accounts
            var data = try XCTUnwrap(accounts[key]).decodedData()
            data[offset] ^= 1
            changed[key] = Sample.info(key, program, 2_100_000, data)
            XCTAssertThrowsError(try VaultTransferPlanner.plan(input, accounts: changed, reserve: 890_880))
        }
        var changed = accounts
        changed[Sample.recipient] = Sample.info(Sample.recipient, program, 1)
        XCTAssertThrowsError(try VaultTransferPlanner.plan(input, accounts: changed, reserve: 890_880))
        changed = accounts
        changed[Sample.mint] = Sample.info(Sample.mint, DecodePrograms.token, 1, try XCTUnwrap(accounts[Sample.mint]).decodedData())
        XCTAssertThrowsError(try VaultTransferPlanner.plan(input, accounts: changed, reserve: 890_880))
    }

    func testSOLReserveSelfSendAndNewAccountRent() throws {
        let accounts = [Sample.vault: Sample.info(Sample.vault, DecodePrograms.system, 2_000_000)]
        let balance = try VaultTransferPlanner.balance(
            multisig: Sample.squad, index: 0, mint: "SOL", accounts: accounts, reserve: 890_880
        )
        XCTAssertEqual(balance.availableText, "0.00110912")
        func plan(_ amount: String, recipient: String = Sample.recipient) throws {
            let input = VaultTransferRequest(balance: balance, creator: Sample.creator, recipient: recipient, amount: amount)
            _ = try VaultTransferPlanner.plan(input, accounts: accounts, reserve: 890_880)
        }
        XCTAssertNoThrow(try plan(balance.availableText))
        XCTAssertThrowsError(try plan("0.001109121"))
        XCTAssertThrowsError(try plan("0.000890879"))
        for key in [Sample.vault, Sample.squad, DecodePrograms.system, DecodePrograms.token, "garbage"] {
            XCTAssertThrowsError(try plan("0.001", recipient: key))
        }
    }
}
