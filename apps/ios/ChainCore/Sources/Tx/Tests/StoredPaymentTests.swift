@testable import ChainCore
import Foundation
import XCTest

extension PaymentWire {
    var reserve: UInt64 { 890_880 }
    var tokenRent: UInt64 { 2_039_280 }
    var message: StoredMessage {
        get throws { try StoredMessages.parse(XCTUnwrap(Data(base64Encoded: compact)), encoding: .compact) }
    }
    var resolved: [ResolvedInstruction] {
        get throws { try StoredMessageCodec.decompile(message, lookupTables: []) }
    }
    var actions: [DecodedAction] {
        get throws { try StoredMessages.decode(message, context: DecodeContext(vault: vault)).actions }
    }

    func info(_ key: String, lamports: UInt64, data: Data? = nil) -> RpcAccountInfo {
        RpcAccountInfo(address: key, owner: data == nil ? DecodePrograms.system : DecodePrograms.token,
                       lamports: String(lamports), executable: false, dataB64: data?.base64EncodedString() ?? "", slot: 100)
    }

    func token(_ key: String, owner: String, count: UInt64) throws -> RpcAccountInfo {
        var bytes = Data(repeating: 0, count: 165)
        bytes.replaceSubrange(0..<32, with: try Base58.decodePublicKey(mint))
        bytes.replaceSubrange(32..<64, with: try Base58.decodePublicKey(owner))
        for offset in 0..<8 { bytes[64 + offset] = UInt8(truncatingIfNeeded: count >> (8 * offset)) }
        bytes[108] = 1
        return info(key, lamports: tokenRent, data: bytes)
    }

    func initial() throws -> [String: RpcAccountInfo] {
        // The first one-lamport recipient already has rent in this bank.
        var rows = [vault: info(vault, lamports: 10_000_000_000), creator: info(creator, lamports: 50_000_000)]
        for address in recipients { rows[address] = info(address, lamports: reserve) }
        if mint != "SOL" {
            var data = Data(repeating: 0, count: 82)
            data[44] = 6
            data[45] = 1
            rows[mint] = info(mint, lamports: 2_000_000, data: data)
            rows[source] = try token(source, owner: vault, count: 500_000_000)
            for i in destinations.indices where !create[i] {
                rows[destinations[i]] = try token(destinations[i], owner: recipients[i], count: 5_000_000)
            }
        }
        return rows
    }

    func proof(
        _ rows: [String: RpcAccountInfo], instructions: [ResolvedInstruction]? = nil,
        actions: [DecodedAction]? = nil
    ) throws -> StoredPaymentReview {
        try StoredPaymentReview(
            vault: vault, payloadHash: "web", instructions: instructions ?? resolved, actions: actions ?? self.actions,
            accounts: rows, reserve: reserve, rentByProgram: [DecodePrograms.token: tokenRent]
        )
    }
}

final class StoredPaymentTests: XCTestCase {
    func testWebProposalsKeepEveryDestinationExactAmountAndSeparateRent() throws {
        for (fixture, expected) in [(PaymentWire.sol, "2.001000001 SOL"), (.spl, "100.000001 USDC"), (.four, "10 USDC")] {
            let proof = try fixture.proof(fixture.initial())
            let summary = proof.summary
            XCTAssertEqual(summary.total, expected)
            XCTAssertEqual(summary.payments.map(\.to.value), fixture.destinations)
            XCTAssertEqual(summary.payments.map(\.amount.value), fixture.amounts)
            XCTAssertEqual(summary.destinationCount, fixture.amounts.count)
            XCTAssertEqual(proof.newTokenAccounts, Set(fixture.destinations.indices.filter { fixture.create[$0] }.map { fixture.destinations[$0] }))
            XCTAssertEqual(proof.accountRentLamports, UInt64(proof.newTokenAccounts.count) * fixture.tokenRent)
            XCTAssertFalse(summary.repeated)
            XCTAssertFalse(summary.hasOtherActions)
        }
    }

    func testSecondPaymentInstructionAddressAmountAndPrivilegesAreVerifiedSeparately() throws {
        let wire = PaymentWire.spl
        let rows = try wire.initial()
        var instructions = try wire.resolved
        let last = try XCTUnwrap(instructions.popLast())
        func replace(_ target: String, writable: Bool = true, data: String? = nil) -> [ResolvedInstruction] {
            var keys = last.accounts
            keys[2] = ResolvedAccountMeta(pubkey: target, isSigner: false, isWritable: writable)
            return instructions + [ResolvedInstruction(programId: last.programId, accounts: keys, dataHex: data ?? last.dataHex)]
        }
        XCTAssertThrowsError(try wire.proof(rows, instructions: replace(wire.destinations[0])))
        XCTAssertThrowsError(try wire.proof(rows, instructions: replace(wire.destinations[1], writable: false)))
        XCTAssertThrowsError(try wire.proof(rows, instructions: replace(wire.destinations[1], data: "0c020000000000000006")))
        XCTAssertThrowsError(try wire.proof(rows, instructions: instructions))
        XCTAssertThrowsError(try wire.proof(rows, instructions: instructions + [last, last]))
        var changed = rows
        changed[wire.source] = try wire.token(wire.source, owner: wire.creator, count: 100_000_001)
        XCTAssertThrowsError(try wire.proof(changed))
        changed[wire.source] = try wire.token(wire.source, owner: wire.vault, count: 100_000_000)
        XCTAssertThrowsError(try wire.proof(changed))
        changed = rows
        changed[wire.destinations[1]] = try wire.token(wire.destinations[1], owner: wire.creator, count: 5_000_000)
        // A destination's authority can change while its token address stays the same.
        // Bind the actual authority with no guesses about the intended owner.
        XCTAssertNotEqual(try wire.proof(rows), try wire.proof(changed))
        var mint = try XCTUnwrap(rows[wire.mint]).decodedData()
        mint[44] = 9
        changed[wire.mint] = wire.info(wire.mint, lamports: 2_000_000, data: mint)
        XCTAssertThrowsError(try wire.proof(changed))
    }

    func testRepeatedAddressesCountTwiceAndCannotBeRoundedOrRenamed() throws {
        let wire = PaymentWire.spl
        let summary = try XCTUnwrap(VaultPaymentSummary(wire.actions))
        let row = summary.payments[1]
        let altered = DecodedActionTransfer(
            asset: AssetRef(mint: row.asset.mint, symbol: "SOL", decimals: row.asset.decimals),
            from: row.from, to: row.to, amount: row.amount
        )
        let repeated = try XCTUnwrap(VaultPaymentSummary([.transfer(row), .transfer(altered)]))
        XCTAssertEqual(repeated.total, "0.000002 USDC")
        XCTAssertEqual(repeated.title, "2 payments to one account")
        XCTAssertTrue(repeated.repeated)
        XCTAssertEqual(VaultPaymentSummary.amount(altered), "0.000001 USDC")
        XCTAssertTrue(repeated.notes.contains { $0.contains("name") })
        let instruction = try XCTUnwrap(wire.resolved.last)
        let evidence = try wire.proof(wire.initial(), instructions: [instruction, instruction], actions: [.transfer(row), .transfer(row)])
        XCTAssertEqual(evidence.summary.total, "0.000002 USDC")
        XCTAssertTrue(evidence.summary.repeated)
    }

    func testOtherActionsSourcesPrecisionMintMismatchAndOverflowNeverShowAFirstAmount() throws {
        let first = try XCTUnwrap(VaultPaymentSummary(PaymentWire.sol.actions)?.payments.first)
        let token = try XCTUnwrap(VaultPaymentSummary(PaymentWire.spl.actions)?.payments.last)
        func altered(_ mint: String, _ decimals: Int64, source: Address? = nil, amount: String = "1") throws -> DecodedAction {
            .transfer(DecodedActionTransfer(
                asset: AssetRef(mint: try AssetMint(mint), symbol: "SOL", decimals: decimals),
                from: source ?? first.from, to: first.to, amount: try Exact(amount)
            ))
        }
        let mixed: [[DecodedAction]] = try [
            [.transfer(first), .transfer(token)],
            [.transfer(first), altered("SOL", 9, source: token.from)],
            [.transfer(first), altered("SOL", 6)],
            [altered("SOL", 6), altered("SOL", 6)],
            [altered("SOL", 9, amount: "18446744073.709551615"), .transfer(first)],
            [.transfer(first), .config(DecodedActionConfig(op: .setRentCollector, before: "old", after: "new"))]
        ]
        for actions in mixed {
            let summary = try XCTUnwrap(VaultPaymentSummary(actions))
            XCTAssertTrue(summary.grouped)
            XCTAssertNil(summary.total)
            XCTAssertFalse(summary.notes.isEmpty)
        }
        let unknown = try altered(PaymentWire.sol.creator, 6)
        let unrecognized = try XCTUnwrap(VaultPaymentSummary([unknown, unknown]))
        XCTAssertFalse(try XCTUnwrap(unrecognized.total).contains("SOL"))
        XCTAssertTrue(unrecognized.notes.contains { $0.contains("Unrecognized") })
    }

    func testActivityPreservesWebProposedAmountsAndDoesNotCountNestedRentAsExecution() throws {
        let wire = PaymentWire.sol
        let compact = try XCTUnwrap(Data(base64Encoded: wire.compact))
        var data = try ByteCodec.hexDecode(String(ByteCodec.sha256Hex(Data("global:vault_transaction_create".utf8)).prefix(16)))
        data.append(contentsOf: [wire.index, 0, UInt8(compact.count), 0, 0, 0])
        data.append(compact)
        data.append(0)
        let outer: JSONValue = .object([
            "programIdIndex": .int(0), "accounts": .array([.int(1)]), "data": .string(Base58.encode(data))
        ])
        let accounts = [SquadsPda.programId, wire.multisig, DecodePrograms.system, wire.vault] + wire.recipients
        let proposed = try XCTUnwrap(ActivityPayments.groups(instructions: [outer], accounts: accounts, meta: .null).first)
        XCTAssertEqual(proposed.operation, .proposed)
        XCTAssertEqual(proposed.summary.total, "2.001000001 SOL")
        let execute = try ByteCodec.hexDecode(String(ByteCodec.sha256Hex(Data("global:vault_transaction_execute".utf8)).prefix(16)))
        let call: JSONValue = .object(["programIdIndex": .int(0), "data": .string(Base58.encode(execute))])
        func row(_ i: Int, height: JSONValue) throws -> JSONValue {
            let bytes = try ByteCodec.hexDecode(wire.resolved[i].dataHex)
            return .object(["programIdIndex": .int(2), "data": .string(Base58.encode(bytes)),
                            "accounts": .array([.int(3), .int(4 + i)]), "stackHeight": height])
        }
        func observed(_ nesting: JSONValue) throws -> [ActivityPayments] {
            let rows = try [row(0, height: .int(2)), row(1, height: nesting), row(1, height: .int(2))]
            let meta: JSONValue = .object(["innerInstructions": .array([.object(["index": .int(0), "instructions": .array(rows)])])])
            return ActivityPayments.groups(instructions: [call], accounts: accounts, meta: meta)
        }
        let executed = try XCTUnwrap(observed(.int(3)).first)
        XCTAssertEqual(executed.operation, .executed)
        XCTAssertEqual(executed.summary, proposed.summary)
        XCTAssertTrue(try observed(.null).isEmpty)
    }
}
