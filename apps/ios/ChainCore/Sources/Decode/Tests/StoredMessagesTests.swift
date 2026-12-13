import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class StoredMessagesTests: XCTestCase {
    private let registry = createDecoderRegistry()
    private let wording = WordingRenderer()

    private func loadCases() throws -> [JSONValue] {
        let loader = try VectorLoader()
        let doc = try JSONValue.parse(try loader.data("squads/message.json"))
        guard case .some(.array(let cases)) = doc["cases"] else {
            throw XCTSkip("Missing cases in squads/message.json")
        }
        return cases
    }

    private func lookupTables(from vectorCase: JSONValue) throws -> [LookupTable] {
        guard case .some(.array(let rawTables)) = vectorCase["input"]?["lookupTables"] else {
            return []
        }
        return try rawTables.map { item in
            let address = try Address(try XCTUnwrap(item["key"]?.stringValue))
            let addresses = try (item["addresses"]?.arrayValue ?? []).map { val in
                try Address(try XCTUnwrap(val.stringValue))
            }
            let authority: Address?
            if let authStr = item["authority"]?.stringValue {
                authority = try Address(authStr)
            } else {
                authority = nil
            }
            let deactivation = try U64(item["deactivationSlot"]?.stringValue ?? "18446744073709551615")
            let lastExt = Int64(item["lastExtendedSlot"]?.numberLexeme ?? "0") ?? 0
            let lastExtIdx = Int64(item["lastExtendedSlotStartIndex"]?.numberLexeme ?? "0") ?? 0
            return LookupTable(
                address: address,
                authority: authority,
                deactivationSlot: deactivation,
                lastExtendedSlot: lastExt,
                lastExtendedSlotStartIndex: lastExtIdx,
                addresses: addresses
            )
        }
    }

    private func lookupTableAccounts(from vectorCase: JSONValue) throws -> [LookupTableAccount] {
        try lookupTables(from: vectorCase).map { table in
            LookupTableAccount(
                address: table.address.value,
                authority: table.authority?.value,
                deactivationSlot: table.deactivationSlot.value,
                lastExtendedSlot: UInt64(max(0, table.lastExtendedSlot)),
                lastExtendedSlotStartIndex: UInt8(clamping: table.lastExtendedSlotStartIndex),
                addresses: table.addresses.map(\.value)
            )
        }
    }

    private func expectedMessage(from vectorCase: JSONValue) throws -> StoredMessage {
        let value = try XCTUnwrap(vectorCase["expected"]?["message"])
        return try JSONDecoder().decode(StoredMessage.self, from: value.jsonData())
    }

    func testEveryTruncatedExtendedAndHostileStoredMessageIsRejected() throws {
        let cases = try loadCases()
        for item in cases {
            let name = try XCTUnwrap(item["name"]?.stringValue)
            let expected = try XCTUnwrap(item["expected"])
            let tables = try lookupTables(from: item)

            for (encoding, hexKey) in [(StoredMessageEncoding.borsh, "storedBorshHex"), (.compact, "compactHex")] {
                let wire = try ByteCodec.hexDecode(try XCTUnwrap(expected[hexKey]?.stringValue))
                for length in 0..<wire.count {
                    XCTAssertThrowsError(
                        try StoredMessages.decompile(Data(wire.prefix(length)), lookupTables: tables, encoding: encoding),
                        "\(name)/\(encoding.rawValue) prefix \(length)"
                    )
                }
                var extended = wire
                extended.append(0)
                XCTAssertThrowsError(
                    try StoredMessages.parse(extended, encoding: encoding),
                    "\(name)/\(encoding.rawValue) trailing byte"
                )
            }
        }

        // Hostile u32 length 0xffffffff fails before allocation.
        var hostile = try ByteCodec.hexDecode(try XCTUnwrap(cases[0]["expected"]?["storedBorshHex"]?.stringValue))
        for offset in 3...6 {
            hostile[offset] = 0xff
        }
        XCTAssertThrowsError(try StoredMessages.parse(hostile, encoding: .borsh))
    }

    func testWritableLookupsPrecedeReadonlyAndMissingOrDuplicateTablesFail() throws {
        let cases = try loadCases()
        let mixed = try XCTUnwrap(cases.first(where: { $0["name"]?.stringValue == "two_lookups_mixed" }))
        let msg = try expectedMessage(from: mixed)
        let tables = try lookupTables(from: mixed)

        // Reversed table supply order produces identical resolution; loaded program IDs work.
        let resolved = try StoredMessages.decompile(msg, lookupTables: tables.reversed())
        XCTAssertEqual(resolved[0].programId, tables[0].addresses[0])
        XCTAssertEqual(resolved[1].programId, tables[1].addresses[1])
        XCTAssertEqual(resolved[0].keys[3].pubkey, tables[1].addresses[0])
        XCTAssertTrue(resolved[0].keys[3].isWritable)
        XCTAssertFalse(resolved[0].keys[2].isWritable)
        XCTAssertFalse(resolved[0].keys[2].isSigner)

        // Missing lookup table
        XCTAssertThrowsError(try StoredMessages.decompile(msg, lookupTables: [] as [LookupTable]))
        XCTAssertThrowsError(try StoredMessages.decompile(msg, lookupTables: Array(tables.prefix(1))))

        // Duplicate supplied lookup table
        XCTAssertThrowsError(try StoredMessages.decompile(msg, lookupTables: tables + [tables[0]]))

        // Duplicate stored addressTableLookups (DIV-05)
        let dupStoredLookup = StoredMessage(
            numSigners: msg.numSigners,
            numWritableSigners: msg.numWritableSigners,
            numWritableNonSigners: msg.numWritableNonSigners,
            accountKeys: msg.accountKeys,
            instructions: msg.instructions,
            addressTableLookups: msg.addressTableLookups + [msg.addressTableLookups[0]]
        )
        XCTAssertThrowsError(try StoredMessages.decompile(dupStoredLookup, lookupTables: tables))

        // Out-of-range lookup index
        let badLookup = StoredAddressTableLookup(
            accountKey: msg.addressTableLookups[0].accountKey,
            writableIndexes: [200],
            readonlyIndexes: []
        )
        let badLookupMsg = StoredMessage(
            numSigners: msg.numSigners,
            numWritableSigners: msg.numWritableSigners,
            numWritableNonSigners: msg.numWritableNonSigners,
            accountKeys: msg.accountKeys,
            instructions: msg.instructions,
            addressTableLookups: [badLookup]
        )
        XCTAssertThrowsError(try StoredMessages.decompile(badLookupMsg, lookupTables: tables))

        // Total accounts exceeding 256
        let overflowLookup = StoredAddressTableLookup(
            accountKey: msg.addressTableLookups[0].accountKey,
            writableIndexes: Array(repeating: UInt8(0), count: 256),
            readonlyIndexes: []
        )
        let overflowMsg = StoredMessage(
            numSigners: msg.numSigners,
            numWritableSigners: msg.numWritableSigners,
            numWritableNonSigners: msg.numWritableNonSigners,
            accountKeys: msg.accountKeys,
            instructions: msg.instructions,
            addressTableLookups: [overflowLookup]
        )
        XCTAssertThrowsError(try StoredMessages.decompile(overflowMsg, lookupTables: tables))

        // Out-of-range programIdIndex or accountIndex
        let badProgIx = StoredInstruction(
            programIdIndex: 200,
            accountIndexes: msg.instructions[0].accountIndexes,
            data: msg.instructions[0].data
        )
        XCTAssertThrowsError(
            try StoredMessages.decompile(
                StoredMessage(
                    numSigners: msg.numSigners,
                    numWritableSigners: msg.numWritableSigners,
                    numWritableNonSigners: msg.numWritableNonSigners,
                    accountKeys: msg.accountKeys,
                    instructions: [badProgIx],
                    addressTableLookups: msg.addressTableLookups
                ),
                lookupTables: tables
            )
        )
    }

    func testHeaderPartitionsDuplicateStaticKeysAndDirectDecode() throws {
        let keys = (1...5).map { n in Base58.encode(Data(repeating: UInt8(n), count: 32)) }
        let msg = StoredMessage(
            numSigners: 2,
            numWritableSigners: 1,
            numWritableNonSigners: 1,
            accountKeys: keys,
            instructions: [StoredInstruction(programIdIndex: 4, accountIndexes: [0, 1, 2, 3, 4], data: [])],
            addressTableLookups: []
        )
        let ix = try XCTUnwrap(try StoredMessages.decompile(msg).first)
        XCTAssertEqual(ix.keys.map(\.isSigner), [true, true, false, false, false])
        XCTAssertEqual(ix.keys.map(\.isWritable), [true, false, true, false, false])

        // Invalid headers and duplicate static account keys (DIV-05)
        let invalidMessages: [StoredMessage] = [
            StoredMessage(numSigners: 6, numWritableSigners: 1, numWritableNonSigners: 0, accountKeys: keys, instructions: [], addressTableLookups: []),
            StoredMessage(numSigners: 2, numWritableSigners: 3, numWritableNonSigners: 0, accountKeys: keys, instructions: [], addressTableLookups: []),
            StoredMessage(numSigners: 2, numWritableSigners: 1, numWritableNonSigners: 4, accountKeys: keys, instructions: [], addressTableLookups: []),
            StoredMessage(numSigners: 0, numWritableSigners: 0, numWritableNonSigners: 0, accountKeys: [], instructions: [], addressTableLookups: []),
            StoredMessage(numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 0, accountKeys: keys + [keys[0]], instructions: [], addressTableLookups: []),
        ]
        for bad in invalidMessages {
            XCTAssertThrowsError(try StoredMessages.decompile(bad))
        }

        // Direct decode of stored transfer_no_lookup yields exact transfer action
        let cases = try loadCases()
        let transferCase = try XCTUnwrap(cases.first(where: { $0["name"]?.stringValue == "transfer_no_lookup" }))
        let decoded = try StoredMessages.decode(try expectedMessage(from: transferCase))
        guard case .transfer(let transfer) = decoded.actions.first, decoded.actions.count == 1 else {
            return XCTFail("Expected single transfer action")
        }
        XCTAssertEqual(transfer.amount.value, "9007199.254740993")
        XCTAssertTrue(decoded.flags.isEmpty)
    }
}
