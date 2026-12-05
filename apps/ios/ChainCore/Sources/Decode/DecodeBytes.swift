import Foundation

/// Errors raised by instruction, stored-message, wording and config decoders.
public enum DecodeError: Error, Sendable, Equatable, LocalizedError {
    case duplicateDecoder(String)
    case invalidAddress(String)
    case invalidBase64(String)
    case invalidCursorData(String)
    case invalidStoredMessage(String)
    case missingLookupTable(String)
    case duplicateLookupTable(String)
    case invalidLookupIndex(Int)
    case invalidAccountIndex(Int)
    case invalidWordingKey(String)
    case missingWordingField(key: String)
    case invalidConfigTransaction(String)

    public var errorDescription: String? {
        switch self {
        case .duplicateDecoder(let programId):
            return "Decoder already registered for \(programId)"
        case .invalidAddress(let address):
            return "Invalid Solana address: \(address)"
        case .invalidBase64(let detail):
            return "Invalid instruction base64: \(detail)"
        case .invalidCursorData(let detail):
            return "Malformed instruction bytes: \(detail)"
        case .invalidStoredMessage(let detail):
            return "Invalid stored message: \(detail)"
        case .missingLookupTable(let address):
            return "Missing lookup table \(address)"
        case .duplicateLookupTable(let address):
            return "Duplicate lookup table \(address)"
        case .invalidLookupIndex(let index):
            return "Invalid lookup index \(index)"
        case .invalidAccountIndex(let index):
            return "Invalid message account index \(index)"
        case .invalidWordingKey(let key):
            return "Unknown wording key \(key)"
        case .missingWordingField(let key):
            return "Wording title for \(key) names a field with no value"
        case .invalidConfigTransaction(let detail):
            return "Invalid config transaction: \(detail)"
        }
    }
}

/// Exact decimal formatting and strict UTF-8 / Base58 / Base64 helpers for signing-path decoders.
public enum DecodeBytes {
    /// Formats a raw unsigned 64-bit integer with decimal placement only (never floating point).
    public static func formatRawAmount(_ raw: UInt64, decimals: Int) throws -> String {
        guard decimals >= 0 && decimals <= 255 else {
            throw DecodeError.invalidCursorData("Invalid decimal count \(decimals)")
        }
        let rawText = String(raw)
        if decimals == 0 {
            return rawText
        }
        let padCount = max(0, decimals + 1 - rawText.count)
        let padded = String(repeating: "0", count: padCount) + rawText
        let splitIndex = padded.index(padded.endIndex, offsetBy: -decimals)
        let whole = String(padded[..<splitIndex])
        var fraction = String(padded[splitIndex...])
        while fraction.last == "0" {
            fraction.removeLast()
        }
        return fraction.isEmpty ? whole : "\(whole).\(fraction)"
    }

    /// Formats a raw unsigned 64-bit integer string with decimal placement only.
    public static func formatRawAmountString(_ rawString: String, decimals: Int) throws -> String {
        guard ByteCodec.isValidU64(rawString), let value = UInt64(rawString) else {
            throw DecodeError.invalidCursorData("Invalid u64 amount: \(rawString)")
        }
        return try formatRawAmount(value, decimals: decimals)
    }

    /// Decodes canonical RFC 4648 Base64 instruction data into an array of bytes.
    public static func decodeCanonicalBase64(_ text: String) throws -> [UInt8] {
        do {
            return Array(try ByteCodec.decodeCanonicalBase64(text))
        } catch {
            throw DecodeError.invalidBase64(error.localizedDescription)
        }
    }

    /// Validates a Solana Base58 public key and returns its 32 raw bytes.
    @discardableResult
    public static func decodePublicKey(_ address: String) throws -> Data {
        do {
            return try Base58.decodePublicKey(address)
        } catch {
            throw DecodeError.invalidAddress(address)
        }
    }

    /// Strict UTF-8 decoding with no lossy replacement characters and exact BOM control.
    /// Uses Swift's stdlib `UTF8` codec directly because Foundation's `String(bytes:encoding:.utf8)`
    /// strips a leading UTF-8 BOM implicitly.
    public static func decodeStrictUTF8(_ bytes: [UInt8], stripSingleLeadingBOM: Bool = false) throws -> String {
        var codec = UTF8()
        var iterator = bytes.makeIterator()
        var scalars = String.UnicodeScalarView()
        scalars.reserveCapacity(bytes.count)
        loop: while true {
            switch codec.decode(&iterator) {
            case .scalarValue(let scalar):
                scalars.append(scalar)
            case .emptyInput:
                break loop
            case .error:
                throw DecodeError.invalidCursorData("Invalid UTF-8 byte sequence")
            }
        }
        if stripSingleLeadingBOM, scalars.first == "\u{FEFF}" {
            scalars.removeFirst()
        }
        return String(scalars)
    }
}

/// Bounds-checked, little-endian binary reader. Never holds u64 values in signed integers or Double.
internal struct DecodeCursor {
    private let bytes: [UInt8]
    private(set) var offset: Int = 0

    init(_ bytes: [UInt8]) {
        self.bytes = bytes
    }

    var remaining: Int {
        bytes.count - offset
    }

    mutating func take(_ length: Int) throws -> [UInt8] {
        guard length >= 0 && length <= remaining else {
            throw DecodeError.invalidCursorData("Need \(length) bytes at offset \(offset), only \(remaining) left")
        }
        let slice = Array(bytes[offset..<(offset + length)])
        offset += length
        return slice
    }

    mutating func u8() throws -> UInt8 {
        guard remaining >= 1 else {
            throw DecodeError.invalidCursorData("Unexpected end of input reading u8")
        }
        let value = bytes[offset]
        offset += 1
        return value
    }

    mutating func u16() throws -> UInt16 {
        guard remaining >= 2 else {
            throw DecodeError.invalidCursorData("Unexpected end of input reading u16")
        }
        let b0 = UInt16(bytes[offset])
        let b1 = UInt16(bytes[offset + 1]) << 8
        offset += 2
        return b0 | b1
    }

    mutating func u32() throws -> UInt32 {
        guard remaining >= 4 else {
            throw DecodeError.invalidCursorData("Unexpected end of input reading u32")
        }
        var value: UInt32 = 0
        for i in 0..<4 {
            value |= UInt32(bytes[offset + i]) << UInt32(i * 8)
        }
        offset += 4
        return value
    }

    mutating func u64() throws -> UInt64 {
        guard remaining >= 8 else {
            throw DecodeError.invalidCursorData("Unexpected end of input reading u64")
        }
        var value: UInt64 = 0
        for i in 0..<8 {
            value |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        offset += 8
        return value
    }

    mutating func i64() throws -> Int64 {
        Int64(bitPattern: try u64())
    }

    mutating func bool() throws -> Bool {
        let byte = try u8()
        switch byte {
        case 0: return false
        case 1: return true
        default: throw DecodeError.invalidCursorData("Invalid boolean byte \(byte)")
        }
    }

    mutating func pubkeyString() throws -> String {
        let raw = try take(32)
        return Base58.encode(Data(raw))
    }

    mutating func pubkeyAddress() throws -> Address {
        try Address(try pubkeyString())
    }

    mutating func option<T>(_ read: (inout DecodeCursor) throws -> T) throws -> T? {
        let tag = try u8()
        switch tag {
        case 0:
            return nil
        case 1:
            var next = self
            let value = try read(&next)
            self = next
            return value
        default:
            throw DecodeError.invalidCursorData("Invalid option tag \(tag)")
        }
    }

    /// Reads an unsigned length prefix (width 1, 2, 4, or 8 bytes) bounded against remaining bytes before allocation.
    mutating func count(width: Int, minBytes: Int = 1, max maxCount: Int = Int.max) throws -> Int {
        guard minBytes >= 1 else {
            throw DecodeError.invalidCursorData("Invalid minimum element size")
        }
        let raw: UInt64
        switch width {
        case 1: raw = UInt64(try u8())
        case 2: raw = UInt64(try u16())
        case 4: raw = UInt64(try u32())
        case 8: raw = try u64()
        default:
            throw DecodeError.invalidCursorData("Unsupported length width \(width)")
        }
        let cap = min(maxCount, remaining / minBytes)
        guard raw <= UInt64(cap) else {
            throw DecodeError.invalidCursorData("Vector length \(raw) exceeds remaining capacity \(cap)")
        }
        return Int(raw)
    }

    /// Bincode UTF-8 string bounded to a Solana seed (at most 32 bytes, fatal UTF-8).
    mutating func seed() throws -> String {
        let length = try count(width: 8, minBytes: 1, max: 32)
        return try DecodeBytes.decodeStrictUTF8(try take(length))
    }

    /// General bincode UTF-8 string (u64 length prefix, fatal UTF-8).
    mutating func bincodeString() throws -> String {
        let length = try count(width: 8, minBytes: 1)
        return try DecodeBytes.decodeStrictUTF8(try take(length))
    }

    /// Refuses any unconsumed trailing bytes.
    func end() throws {
        guard remaining == 0 else {
            throw DecodeError.invalidCursorData("Unexpected \(remaining) trailing byte(s)")
        }
    }
}

/// Local PDA derivation helper routed through `SquadsPda.findProgramAddress` (the G-JS0 embedded JavaScriptCore core).
internal enum DecodePda {
    static func findProgramAddress(
        seeds: [Data],
        programId: String,
        core: EmbeddedCore? = nil
    ) throws -> String {
        try SquadsPda.findProgramAddress(
            seeds: seeds,
            programId: programId,
            verifySkippedBumps: false,
            core: core
        ).address
    }

    static func associatedTokenAddress(
        owner: String,
        mint: String,
        tokenProgram: String = DecodePrograms.token,
        core: EmbeddedCore? = nil
    ) throws -> String {
        let ownerBytes = try DecodeBytes.decodePublicKey(owner)
        let programBytes = try DecodeBytes.decodePublicKey(tokenProgram)
        let mintBytes = try DecodeBytes.decodePublicKey(mint)
        return try findProgramAddress(
            seeds: [ownerBytes, programBytes, mintBytes],
            programId: DecodePrograms.associatedToken,
            core: core
        )
    }
}
