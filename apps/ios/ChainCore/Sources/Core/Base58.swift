import CryptoKit
import Foundation

/// Strict Base58, Base64, hex and exact decimal integer helpers shared across ChainCore.
public enum Base58 {
    private static let alphabet: [UInt8] = Array("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".utf8)
    private static let lookup: [Int8] = {
        var table = [Int8](repeating: -1, count: 128)
        for (index, byte) in alphabet.enumerated() {
            table[Int(byte)] = Int8(index)
        }
        return table
    }()

    public static func encode(_ data: Data) -> String {
        if data.isEmpty { return "" }
        let bytes = [UInt8](data)
        var leadingZeros = 0
        while leadingZeros < bytes.count && bytes[leadingZeros] == 0 {
            leadingZeros += 1
        }

        let size = ((bytes.count - leadingZeros) * 138 / 100) + 1
        var digits = [UInt8](repeating: 0, count: size)
        var length = 0

        for byte in bytes[leadingZeros...] {
            var carry = Int(byte)
            var i = 0
            var index = size - 1
            while (carry != 0 || i < length) && index >= 0 {
                carry += 256 * Int(digits[index])
                digits[index] = UInt8(carry % 58)
                carry /= 58
                i += 1
                index -= 1
            }
            length = i
        }

        var firstNonZero = size - length
        while firstNonZero < size && digits[firstNonZero] == 0 {
            firstNonZero += 1
        }

        var output = [UInt8]()
        output.reserveCapacity(leadingZeros + (size - firstNonZero))
        for _ in 0..<leadingZeros {
            output.append(UInt8(ascii: "1"))
        }
        for digit in digits[firstNonZero..<size] {
            output.append(alphabet[Int(digit)])
        }
        return String(decoding: output, as: UTF8.self)
    }

    public static func decode(_ string: String) throws -> Data {
        if string.isEmpty { return Data() }
        let utf8 = [UInt8](string.utf8)
        var leadingOnes = 0
        while leadingOnes < utf8.count && utf8[leadingOnes] == UInt8(ascii: "1") {
            leadingOnes += 1
        }

        let size = ((utf8.count - leadingOnes) * 733 / 1000) + 1
        var bytes = [UInt8](repeating: 0, count: size)
        var length = 0

        for char in utf8[leadingOnes...] {
            guard char < 128 else {
                throw ChainCoreError.invalidEncoding("Invalid Base58 character")
            }
            let value = Int(lookup[Int(char)])
            guard value >= 0 else {
                throw ChainCoreError.invalidEncoding("Invalid Base58 character")
            }
            var carry = value
            var i = 0
            var index = size - 1
            while (carry != 0 || i < length) && index >= 0 {
                carry += 58 * Int(bytes[index])
                bytes[index] = UInt8(carry & 0xff)
                carry >>= 8
                i += 1
                index -= 1
            }
            length = i
        }

        var firstNonZero = size - length
        while firstNonZero < size && bytes[firstNonZero] == 0 {
            firstNonZero += 1
        }

        var result = Data(repeating: 0, count: leadingOnes)
        result.append(contentsOf: bytes[firstNonZero..<size])
        return result
    }

    @discardableResult
    public static func decodePublicKey(_ address: String) throws -> Data {
        guard !address.isEmpty, address.count >= 32, address.count <= 44 else {
            throw ChainCoreError.invalidEncoding("Invalid Solana public key length")
        }
        let raw = try decode(address)
        guard raw.count == 32, encode(raw) == address else {
            throw ChainCoreError.invalidEncoding("Invalid Solana public key")
        }
        return raw
    }

    @discardableResult
    public static func decodeSignature(_ signature: String) throws -> Data {
        guard !signature.isEmpty, signature.count >= 64, signature.count <= 88 else {
            throw ChainCoreError.invalidEncoding("Invalid Solana signature length")
        }
        let raw = try decode(signature)
        guard raw.count == 64, encode(raw) == signature else {
            throw ChainCoreError.invalidEncoding("Invalid Solana signature")
        }
        return raw
    }
}

/// Exact hex, canonical base64, SHA-256 and integer-string helpers.
public enum ByteCodec {
    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    public static func hexEncode(_ data: Data) -> String {
        var out = [UInt8]()
        out.reserveCapacity(data.count * 2)
        for byte in data {
            out.append(hexDigits[Int(byte >> 4)])
            out.append(hexDigits[Int(byte & 0x0f)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    public static func hexDecode(_ hex: String) throws -> Data {
        let utf8 = [UInt8](hex.utf8)
        guard utf8.count % 2 == 0 else {
            throw ChainCoreError.invalidEncoding("Odd hex string length")
        }
        var data = Data()
        data.reserveCapacity(utf8.count / 2)
        var i = 0
        while i < utf8.count {
            guard let hi = hexNibble(utf8[i]), let lo = hexNibble(utf8[i + 1]) else {
                throw ChainCoreError.invalidEncoding("Invalid hex character")
            }
            data.append((hi << 4) | lo)
            i += 2
        }
        return data
    }

    private static func hexNibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): return byte - UInt8(ascii: "0")
        case UInt8(ascii: "a")...UInt8(ascii: "f"): return byte - UInt8(ascii: "a") + 10
        case UInt8(ascii: "A")...UInt8(ascii: "F"): return byte - UInt8(ascii: "A") + 10
        default: return nil
        }
    }

    public static func decodeCanonicalBase64(_ text: String) throws -> Data {
        guard let data = Data(base64Encoded: text) else {
            throw ChainCoreError.invalidEncoding("Invalid base64")
        }
        guard data.base64EncodedString() == text else {
            throw ChainCoreError.invalidEncoding("Non-canonical base64")
        }
        return data
    }

    public static func sha256Hex(_ data: Data) -> String {
        let digest = SHA256.hash(data: data)
        return hexEncode(Data(digest))
    }

    public static func isValidU64(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 20 else { return false }
        let bytes = [UInt8](value.utf8)
        if bytes.count > 1 && bytes[0] == UInt8(ascii: "0") { return false }
        for b in bytes {
            if b < UInt8(ascii: "0") || b > UInt8(ascii: "9") { return false }
        }
        return UInt64(value) != nil
    }

    public static func isValidI64(_ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        let bytes = [UInt8](value.utf8)
        let start = bytes[0] == UInt8(ascii: "-") ? 1 : 0
        guard start < bytes.count else { return false }
        if start == 1 && bytes.count == 2 && bytes[1] == UInt8(ascii: "0") { return false }
        if bytes.count - start > 1 && bytes[start] == UInt8(ascii: "0") { return false }
        for b in bytes[start...] {
            if b < UInt8(ascii: "0") || b > UInt8(ascii: "9") { return false }
        }
        return Int64(value) != nil
    }
}
