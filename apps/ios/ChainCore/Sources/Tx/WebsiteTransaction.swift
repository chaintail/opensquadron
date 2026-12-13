import Foundation

public enum WebsiteRequestError: Error, LocalizedError, Equatable, Sendable {
    case malformed, signer, signed, unsupported, lookup, membership, changed, expired, budget, route

    public var errorDescription: String? {
        switch self {
        case .malformed: return "The site sent an invalid Solana transaction."
        case .signer: return "The selected vault must be the only signer and fee payer."
        case .signed: return "Only fully unsigned transactions can become vault proposals."
        case .unsupported: return "Ask the site for one unsigned request with up to four SOL or checked token payments, or one supported Jupiter swap."
        case .lookup: return "The two providers couldn’t confirm all lookup addresses. Ask the site for a new request."
        case .membership: return "Connect a current member with permission to propose."
        case .changed: return "The site request, membership or lookup addresses changed. Start again."
        case .expired: return "The site transaction expired or its blockhash couldn’t be confirmed."
        case .budget: return "The site requested compute or priority settings that a vault proposal can’t preserve."
        case .route: return "The latest Jupiter route or price doesn’t match the website terms."
        }
    }
}

/// Parse only the unsigned envelope. No calls to a site, RPC or wallet occur
/// until the native browser has checked its own document and account grant.
public struct WebsiteTransaction: Sendable, Equatable {
    public let version: UInt8?
    public let blockhash: String
    public let fingerprint: String
    public let vault: String
    public let message: StoredMessage

    public init(wire: Data, vault: String) throws {
        guard (1...1_232).contains(wire.count) else { throw WebsiteRequestError.malformed }
        var r = WebsitePacketReader(bytes: Array(wire))
        guard try r.length() == 1 else { throw WebsiteRequestError.signer }
        guard try r.take(64).allSatisfy({ $0 == 0 }) else { throw WebsiteRequestError.signed }
        let first = try r.byte()
        let v0 = first == 0x80
        guard first < 0x80 || v0 else { throw WebsiteRequestError.unsupported }
        let signatures = v0 ? try r.byte() : first
        guard signatures == 1, try r.byte() == 0 else { throw WebsiteRequestError.signer }
        let readonly = Int(try r.byte())
        let count = try r.length()
        guard (2...64).contains(count), (1..<count).contains(readonly) else { throw WebsiteRequestError.malformed }
        let keys = try (0..<count).map { _ in try r.address() }
        guard keys.first == vault else { throw WebsiteRequestError.signer }
        guard Set(keys).count == count else { throw WebsiteRequestError.malformed }
        self.vault = vault
        self.version = v0 ? 0 : nil
        blockhash = try r.address()
        let number = try r.length()
        guard (1...8).contains(number) else { throw WebsiteRequestError.unsupported }
        var instructions: [StoredInstruction] = []
        var used = Set<Int>()
        for _ in 0..<number {
            let program = Int(try r.byte())
            // Directly invoked programs must be static read-only accounts.
            guard (count - readonly..<count).contains(program) else { throw WebsiteRequestError.malformed }
            used.insert(program)
            let indexes = try r.vector(maximum: 64)
            used.formUnion(indexes.map(Int.init))
            let data = try r.vector(maximum: 1_232)
            instructions.append(.init(programIdIndex: UInt8(program), accountIndexes: indexes, data: data))
        }
        var total = count
        var lookups: [StoredAddressTableLookup] = []
        var tableKeys = Set<String>()
        let tables = v0 ? try r.length() : 0
        guard tables <= 4 else { throw WebsiteRequestError.unsupported }
        for _ in 0..<tables {
            let address = try r.address()
            let writes = try r.vector(maximum: 64)
            let reads = try r.vector(maximum: 64)
            let indexes = writes + reads
            total += indexes.count
            guard !indexes.isEmpty, total <= 64, tableKeys.insert(address).inserted, !keys.contains(address),
                  Set(indexes).count == indexes.count else { throw WebsiteRequestError.lookup }
            lookups.append(.init(accountKey: address, writableIndexes: writes, readonlyIndexes: reads))
        }
        guard r.done, used == Set(0..<total) else { throw WebsiteRequestError.malformed }
        message = StoredMessage(
            numSigners: 1, numWritableSigners: 1, numWritableNonSigners: UInt8(count - readonly - 1),
            accountKeys: keys, instructions: instructions, addressTableLookups: lookups
        )
        fingerprint = ByteCodec.sha256Hex(wire)
    }

    /// The Solana runtime loads all writable ranges before any read-only
    /// ranges, even when more than one address lookup table is in use.
    func resolve(_ tables: [LookupTableAccount]) throws -> ([ResolvedInstruction], [ResolvedAccountMeta]) {
        let lookups = message.addressTableLookups
        guard tables.map(\.address) == lookups.map(\.accountKey) else { throw WebsiteRequestError.lookup }
        var keys = message.accountKeys.enumerated().map { index, key in
            ResolvedAccountMeta(pubkey: key, isSigner: index == 0, isWritable: index <= Int(message.numWritableNonSigners))
        }
        for writable in [true, false] {
            for (table, lookup) in zip(tables, lookups) {
                for i in writable ? lookup.writableIndexes : lookup.readonlyIndexes {
                    guard Int(i) < table.addresses.count else { throw WebsiteRequestError.lookup }
                    keys.append(.init(pubkey: table.addresses[Int(i)], isSigner: false, isWritable: writable))
                }
            }
        }
        let distinct = Set(keys.map(\.pubkey))
        guard distinct.count == keys.count, distinct.isDisjoint(with: tables.map(\.address))
        else { throw WebsiteRequestError.lookup }
        let result = message.instructions.map { ix in
            ResolvedInstruction(
                programId: keys[Int(ix.programIdIndex)].pubkey,
                accounts: ix.accountIndexes.map { keys[Int($0)] },
                dataHex: ByteCodec.hexEncode(Data(ix.data))
            )
        }
        return (result, keys)
    }

    /// Convenience for local display of static requests. Anything containing
    /// lookups requires inspect(), which independently reads the on-chain tables.
    public func staticInstructions() throws -> [ResolvedInstruction] { try resolve([]).0 }
}

private struct WebsitePacketReader {
    let bytes: [UInt8]
    private var offset = 0
    var done: Bool { offset == bytes.count }

    init(bytes: [UInt8]) { self.bytes = bytes }

    mutating func byte() throws -> UInt8 {
        guard !done else { throw WebsiteRequestError.malformed }
        defer { offset += 1 }
        return bytes[offset]
    }

    mutating func take(_ count: Int) throws -> ArraySlice<UInt8> {
        guard count >= 0, count <= bytes.count - offset else { throw WebsiteRequestError.malformed }
        defer { offset += count }
        return bytes[offset..<(offset + count)]
    }

    mutating func address() throws -> String { Base58.encode(Data(try take(32))) }

    mutating func vector(maximum: Int) throws -> [UInt8] {
        let size = try length()
        guard size <= maximum else { throw WebsiteRequestError.malformed }
        return Array(try take(size))
    }

    /// Canonical Solana short-u16. Refuse aliases, overflow and continuation
    /// bits in the final byte before using a length or allocating a buffer.
    mutating func length() throws -> Int {
        var result = 0
        for i in 0..<3 {
            let b = Int(try byte())
            guard !(i > 0 && b == 0), !(i == 2 && b > 3) else { throw WebsiteRequestError.malformed }
            result |= (b & 0x7f) << (i * 7)
            if b < 128 { return result }
        }
        throw WebsiteRequestError.malformed
    }
}
