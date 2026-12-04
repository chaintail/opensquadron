import Foundation

/// Wire encoding of a Squads v4 inner message. Callers name the encoding explicitly; never guessed.
public enum StoredMessageEncoding: String, Sendable, Equatable, Codable {
    /// Borsh `u32` vector lengths (stored inside `VaultTransaction` and `VaultBatchTransaction` accounts).
    case borsh
    /// Squads SmallVec `u8` / `u16` lengths (carried by `vault_transaction_create`).
    case compact
}

/// Pure local Squads v4 stored-message parser and decompiler returning generated contract `Ix` values.
///
/// Adapted from Squads public-v4-client @ 02bbd7d4 (MIT, LICENSE.public-v4-client).
/// Lookup tables must come from the same two-endpoint verified signing read as the VaultTransaction.
/// Missing tables, duplicate static keys, duplicate lookup tables, invalid headers or indices and
/// trailing bytes throw before any decoded instruction escapes.
public enum StoredMessages {
    public static func parse(
        _ data: Data,
        encoding: StoredMessageEncoding = .borsh
    ) throws -> StoredMessage {
        var r = DecodeCursor(Array(data))
        func count(compactWidth: Int = 1, minBytes: Int = 1, max maxCount: Int = Int.max) throws -> Int {
            try r.count(
                width: encoding == .borsh ? 4 : compactWidth,
                minBytes: minBytes,
                max: maxCount
            )
        }

        let numSigners = try r.u8()
        let numWritableSigners = try r.u8()
        let numWritableNonSigners = try r.u8()

        let keyCount = try count(minBytes: 32, max: 256)
        var accountKeys: [String] = []
        accountKeys.reserveCapacity(keyCount)
        for _ in 0..<keyCount {
            accountKeys.append(try r.pubkeyString())
        }

        let ixCount = try count(minBytes: encoding == .borsh ? 9 : 4)
        var instructions: [StoredInstruction] = []
        instructions.reserveCapacity(ixCount)
        for _ in 0..<ixCount {
            let programIdIndex = try r.u8()
            let accountIndexCount = try count()
            let accountIndexes = try r.take(accountIndexCount)
            let dataCount = try count(compactWidth: 2)
            let ixData = try r.take(dataCount)
            instructions.append(
                StoredInstruction(
                    programIdIndex: programIdIndex,
                    accountIndexes: accountIndexes,
                    data: ixData
                )
            )
        }

        let lookupCount = try count(minBytes: encoding == .borsh ? 40 : 34, max: 256)
        var addressTableLookups: [StoredAddressTableLookup] = []
        addressTableLookups.reserveCapacity(lookupCount)
        for _ in 0..<lookupCount {
            let accountKey = try r.pubkeyString()
            let writableCount = try count(max: 256)
            let writableIndexes = try r.take(writableCount)
            let readonlyCount = try count(max: 256)
            let readonlyIndexes = try r.take(readonlyCount)
            addressTableLookups.append(
                StoredAddressTableLookup(
                    accountKey: accountKey,
                    writableIndexes: writableIndexes,
                    readonlyIndexes: readonlyIndexes
                )
            )
        }

        try r.end()
        return StoredMessage(
            numSigners: numSigners,
            numWritableSigners: numWritableSigners,
            numWritableNonSigners: numWritableNonSigners,
            accountKeys: accountKeys,
            instructions: instructions,
            addressTableLookups: addressTableLookups
        )
    }

    public static func decompile(
        _ data: Data,
        lookupTables: [LookupTable] = [],
        encoding: StoredMessageEncoding = .borsh
    ) throws -> [Ix] {
        let message = try parse(data, encoding: encoding)
        return try decompile(message, lookupTables: lookupTables)
    }

    public static func decompile(
        _ data: Data,
        lookupTables: [LookupTableAccount],
        encoding: StoredMessageEncoding = .borsh
    ) throws -> [Ix] {
        let message = try parse(data, encoding: encoding)
        return try decompile(message, lookupTables: lookupTables)
    }

    public static func decompile(
        _ message: StoredMessage,
        lookupTables: [LookupTable] = []
    ) throws -> [Ix] {
        let pairs: [(String, [String])] = lookupTables.map { table in
            (table.address.value, table.addresses.map(\.value))
        }
        return try decompileCore(message, tableEntries: pairs)
    }

    public static func decompile(
        _ message: StoredMessage,
        lookupTables: [LookupTableAccount]
    ) throws -> [Ix] {
        let pairs: [(String, [String])] = lookupTables.map { table in
            (table.address, table.addresses)
        }
        return try decompileCore(message, tableEntries: pairs)
    }

    /// Parses (or uses) a stored message, decompiles its instructions with verified lookup tables,
    /// and decodes them into `DecodedAction` and `RiskFlag` lists.
    public static func decode(
        _ data: Data,
        lookupTables: [LookupTable] = [],
        encoding: StoredMessageEncoding = .borsh,
        context: DecodeContext = DecodeContext(),
        registry: DecoderRegistry? = nil
    ) throws -> DecodeResult {
        let instructions = try decompile(data, lookupTables: lookupTables, encoding: encoding)
        return try (registry ?? createDecoderRegistry()).decodeAll(instructions, context: context)
    }

    public static func decode(
        _ message: StoredMessage,
        lookupTables: [LookupTable] = [],
        context: DecodeContext = DecodeContext(),
        registry: DecoderRegistry? = nil
    ) throws -> DecodeResult {
        let instructions = try decompile(message, lookupTables: lookupTables)
        return try (registry ?? createDecoderRegistry()).decodeAll(instructions, context: context)
    }

    public static func decode(
        _ message: StoredMessage,
        lookupTables: [LookupTableAccount],
        context: DecodeContext = DecodeContext(),
        registry: DecoderRegistry? = nil
    ) throws -> DecodeResult {
        let instructions = try decompile(message, lookupTables: lookupTables)
        return try (registry ?? createDecoderRegistry()).decodeAll(instructions, context: context)
    }

    private static func decompileCore(
        _ message: StoredMessage,
        tableEntries: [(String, [String])]
    ) throws -> [Ix] {
        let staticCount = message.accountKeys.count
        let numSigners = Int(message.numSigners)
        let numWritableSigners = Int(message.numWritableSigners)
        let numWritableNonSigners = Int(message.numWritableNonSigners)

        guard staticCount >= 1, staticCount <= 256,
              numSigners <= staticCount,
              numWritableSigners <= numSigners,
              numWritableNonSigners <= staticCount - numSigners
        else {
            throw DecodeError.invalidStoredMessage("Invalid stored-message header")
        }

        var seenStatic = Set<String>()
        seenStatic.reserveCapacity(staticCount)
        for key in message.accountKeys {
            try DecodeBytes.decodePublicKey(key)
            guard seenStatic.insert(key).inserted else {
                throw DecodeError.invalidStoredMessage("Duplicate static account key \(key)")
            }
        }

        var tableMap: [String: [String]] = [:]
        tableMap.reserveCapacity(tableEntries.count)
        for (address, addresses) in tableEntries {
            try DecodeBytes.decodePublicKey(address)
            guard tableMap[address] == nil else {
                throw DecodeError.duplicateLookupTable(address)
            }
            for entry in addresses {
                try DecodeBytes.decodePublicKey(entry)
            }
            tableMap[address] = addresses
        }

        var seenLookups = Set<String>()
        var writable: [String] = []
        var readonly: [String] = []
        for lookup in message.addressTableLookups {
            try DecodeBytes.decodePublicKey(lookup.accountKey)
            guard seenLookups.insert(lookup.accountKey).inserted else {
                throw DecodeError.duplicateLookupTable(lookup.accountKey)
            }
            guard let tableAddresses = tableMap[lookup.accountKey] else {
                throw DecodeError.missingLookupTable(lookup.accountKey)
            }
            for rawIndex in lookup.writableIndexes {
                let index = Int(rawIndex)
                guard index < tableAddresses.count else {
                    throw DecodeError.invalidLookupIndex(index)
                }
                guard staticCount + writable.count + readonly.count < 256 else {
                    throw DecodeError.invalidStoredMessage("Stored message exceeds 256 accounts")
                }
                writable.append(tableAddresses[index])
            }
            for rawIndex in lookup.readonlyIndexes {
                let index = Int(rawIndex)
                guard index < tableAddresses.count else {
                    throw DecodeError.invalidLookupIndex(index)
                }
                guard staticCount + writable.count + readonly.count < 256 else {
                    throw DecodeError.invalidStoredMessage("Stored message exceeds 256 accounts")
                }
                readonly.append(tableAddresses[index])
            }
        }

        // All tables' writable addresses precede all tables' readonly addresses.
        let allKeys = message.accountKeys + writable + readonly
        guard allKeys.count <= 256 else {
            throw DecodeError.invalidStoredMessage("Stored message exceeds 256 accounts")
        }

        func addressAt(_ rawIndex: UInt8) throws -> Address {
            let index = Int(rawIndex)
            guard index < allKeys.count else {
                throw DecodeError.invalidAccountIndex(index)
            }
            return try Address(allKeys[index])
        }

        return try message.instructions.map { ix in
            let programId = try addressAt(ix.programIdIndex)
            let keys: [IxKey] = try ix.accountIndexes.map { rawIndex in
                let index = Int(rawIndex)
                let pubkey = try addressAt(rawIndex)
                let isSigner = index < numSigners
                let isWritable: Bool
                if index < staticCount {
                    isWritable = index < numWritableSigners
                        || (index >= numSigners && index < numSigners + numWritableNonSigners)
                } else {
                    isWritable = index < staticCount + writable.count
                }
                return IxKey(pubkey: pubkey, isSigner: isSigner, isWritable: isWritable)
            }
            let dataB64 = Data(ix.data).base64EncodedString()
            return Ix(programId: programId, keys: keys, dataB64: dataB64)
        }
    }
}
