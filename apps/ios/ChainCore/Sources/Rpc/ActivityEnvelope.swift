import CryptoKit
import Foundation

public enum ActivityTransactionFormat: String, Sendable, Equatable {
    case legacy = "Legacy"
    case v0
    case v1
}

/// Values from the signed v1 message. An omitted request is distinct from
/// an explicit zero. Priority is a total in lamports, never a per-unit rate.
public struct ActivityTransactionConfig: Sendable, Equatable {
    public let priorityFee: UInt64?
    public let computeUnitLimit: UInt32?
    public let loadedAccountsDataSizeLimit: UInt32?
    public let heapSize: UInt32?

    init(_ value: JSONValue?) throws {
        let invalid = ActivityReadError.malformed
        guard let fields = value?.objectValue,
              Set(fields.keys) == ["priorityFee", "computeUnitLimit", "loadedAccountsDataSizeLimit", "heapSize"]
        else { throw invalid }
        func number<T: FixedWidthInteger>(_ name: String) throws -> T? {
            if fields[name] == .null { return nil }
            guard let digits = fields[name]?.numberLexeme, let raw = T(digits), String(raw) == digits
            else { throw invalid }
            return raw
        }
        priorityFee = try number("priorityFee")
        computeUnitLimit = try number("computeUnitLimit")
        loadedAccountsDataSizeLimit = try number("loadedAccountsDataSizeLimit")
        heapSize = try number("heapSize")
    }

    fileprivate var mask: UInt32 {
        var result: UInt32 = 0
        if priorityFee != nil { result |= 3 }
        if computeUnitLimit != nil { result |= 4 }
        if loadedAccountsDataSizeLimit != nil { result |= 8 }
        if heapSize != nil { result |= 16 }
        return result
    }
}

/// Read-only reconstruction of finalized RPC messages. V1 puts instruction
/// headers ahead of all payloads and moves signatures to the very end.
/// https://solana.com/developers/docs/core/transactions/versioned-transactions
/// This type has no path to the website decoder, a signer or a sender.
struct ActivityEnvelope {
    let format: ActivityTransactionFormat
    let config: ActivityTransactionConfig?
    let data: [Data]

    private static func byte(_ value: JSONValue?) throws -> UInt8 {
        guard let digits = value?.numberLexeme, let result = UInt8(digits), String(result) == digits
        else { throw ActivityReadError.malformed }
        return result
    }

    private static func little<T: FixedWidthInteger>(_ value: T) -> Data {
        var raw = value.littleEndian
        return withUnsafeBytes(of: &raw) { Data($0) }
    }

    private static func indices(_ rows: JSONValue?, limit: Int) throws -> [UInt8] {
        guard let rows = rows?.arrayValue, rows.count <= 255 else { throw ActivityReadError.malformed }
        let bytes = try rows.map { try byte($0) }
        guard bytes.allSatisfy({ Int($0) < limit }) else { throw ActivityReadError.malformed }
        return bytes
    }

    init(version: JSONValue?, message: JSONValue, signatures: [JSONValue], keys: [String],
         loaded: JSONValue?, instructions: [JSONValue]) throws {
        let invalid = ActivityReadError.malformed
        let writable = loaded?["writable"]?.arrayValue?.count ?? 0
        let readonly = loaded?["readonly"]?.arrayValue?.count ?? 0
        let accountCount = keys.count + writable + readonly
        let tables = message["addressTableLookups"]
        let fields = message["transactionConfig"]
        let newest = version == .int(1)
        if newest {
            format = .v1
            guard tables == nil, accountCount == keys.count, fields != nil,
                  let names = message.objectValue?.keys,
                  Set(names) == ["header", "accountKeys", "recentBlockhash", "instructions", "transactionConfig"]
            else { throw invalid }
            config = try ActivityTransactionConfig(fields)
        } else {
            config = nil
            guard fields == nil else { throw invalid }
            if version == .int(0), tables?.arrayValue != nil { format = .v0 }
            else if version == .string("legacy"), tables == nil, accountCount == keys.count { format = .legacy }
            else { throw invalid }
        }
        guard let header = message["header"]?.objectValue,
              Set(header.keys) == ["numRequiredSignatures", "numReadonlySignedAccounts", "numReadonlyUnsignedAccounts"],
              let hash = message["recentBlockhash"]?.stringValue,
              (1...12).contains(signatures.count), signatures.count <= keys.count, instructions.count <= 64,
              accountCount <= (newest ? 64 : 256), keys.count <= 255,
              try Self.byte(header["numRequiredSignatures"]) == signatures.count else { throw invalid }
        let readSigners = try Self.byte(header["numReadonlySignedAccounts"])
        let readOthers = try Self.byte(header["numReadonlyUnsignedAccounts"])
        guard readSigners < signatures.count, Int(readOthers) <= keys.count - signatures.count else { throw invalid }
        let blockhash = try Base58.decodePublicKey(hash)
        let maximum = newest ? 4_096 : 1_232
        var total = signatures.count * 64 + 32 * keys.count
        var v1 = Data()
        if let config {
            v1.append(contentsOf: [0x81, UInt8(signatures.count), readSigners, readOthers])
            v1.append(Self.little(config.mask))
            v1.append(blockhash)
            v1.append(contentsOf: [UInt8(instructions.count), UInt8(keys.count)])
            for key in keys { v1.append(try Base58.decodePublicKey(key)) }
            if let fee = config.priorityFee { v1.append(Self.little(fee)) }
            if let units = config.computeUnitLimit { v1.append(Self.little(units)) }
            if let bytes = config.loadedAccountsDataSizeLimit { v1.append(Self.little(bytes)) }
            if let heap = config.heapSize { v1.append(Self.little(heap)) }
            total = v1.count + signatures.count * 64 + 4 * instructions.count
        } else {
            // Count compact arrays in the unchanged legacy/v0 layout. Only a v0
            // lookup array can account for additional loaded balance records.
            total += 1 + 3 + 1 + blockhash.count + 1
            if let tables = tables?.arrayValue {
                guard tables.count <= 32 else { throw invalid }
                total += 2 // prefix and lookup array count
                var w = 0, r = 0
                for table in tables {
                    _ = try Base58.decodePublicKey(table["accountKey"]?.stringValue ?? "")
                    let write = try Self.indices(table["writableIndexes"], limit: 256)
                    let read = try Self.indices(table["readonlyIndexes"], limit: 256)
                    guard !write.isEmpty || !read.isEmpty else { throw invalid }
                    w += write.count
                    r += read.count
                    total += 32 + Self.compactWidth(write.count) + write.count + Self.compactWidth(read.count) + read.count
                }
                guard w == writable, r == readonly else { throw invalid }
            }
        }

        var payload = Data()
        var decoded: [Data] = []
        for ix in instructions {
            let program = try Self.byte(ix["programIdIndex"])
            let accounts = try Self.indices(ix["accounts"], limit: accountCount)
            guard program > 0, Int(program) < keys.count, let encoded = ix["data"]?.stringValue,
                  total <= maximum, encoded.utf8.count <= (maximum - total) * 14 / 10 + 1 else { throw invalid }
            let bytes = try Base58.decode(encoded)
            total += accounts.count + bytes.count
            if newest {
                guard let names = ix.objectValue?.keys,
                      Set(names).isSubset(of: ["programIdIndex", "accounts", "data", "stackHeight"]),
                      ix["stackHeight"] == nil || ix["stackHeight"] == .null || ix["stackHeight"] == .int(1)
                else { throw invalid }
                v1.append(contentsOf: [program, UInt8(accounts.count)])
                v1.append(Self.little(UInt16(bytes.count)))
                payload.append(contentsOf: accounts)
                payload.append(bytes)
            } else {
                total += 1 + Self.compactWidth(accounts.count) + Self.compactWidth(bytes.count)
            }
            decoded.append(bytes)
        }
        guard total <= maximum else { throw invalid }
        if newest {
            v1.append(payload)
            guard v1.count + 64 * signatures.count == total else { throw invalid }
            for (index, signature) in signatures.enumerated() {
                let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base58.decodePublicKey(keys[index]))
                guard try key.isValidSignature(Base58.decodeSignature(signature.stringValue ?? ""), for: v1)
                else { throw invalid }
            }
        }
        data = decoded
    }

    private static func compactWidth(_ length: Int) -> Int { length < 128 ? 1 : 2 }
}
