import Foundation

/// Arbitrary JSON value preserving exact numeric lexemes (never silently rounding u64 via Double)
/// and strictly distinguishing booleans from numbers.
public enum JSONValue: Sendable, Equatable, Hashable {
    case null
    case bool(Bool)
    case number(String)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public var numberLexeme: String? {
        if case .number(let value) = self { return value }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        if case .object(let dict) = self { return dict[key] }
        return nil
    }

    public static func int(_ value: Int) -> JSONValue {
        .number(String(value))
    }

    public static func uint64(_ value: UInt64) -> JSONValue {
        .number(String(value))
    }
}

extension JSONValue: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let int64 = try? container.decode(Int64.self) {
            self = .number(String(int64))
        } else if let uint64 = try? container.decode(UInt64.self) {
            self = .number(String(uint64))
        } else if let double = try? container.decode(Double.self) {
            guard double.isFinite else {
                throw DecodingError.dataCorruptedError(in: container, debugDescription: "Non-finite JSON number")
            }
            self = .number(String(double))
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([JSONValue].self) {
            self = .array(array)
        } else if let object = try? container.decode([String: JSONValue].self) {
            self = .object(object)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .number(let lexeme):
            if let int64 = Int64(lexeme) {
                try container.encode(int64)
            } else if let uint64 = UInt64(lexeme) {
                try container.encode(uint64)
            } else if let double = Double(lexeme), double.isFinite {
                try container.encode(double)
            } else {
                throw EncodingError.invalidValue(
                    lexeme,
                    EncodingError.Context(codingPath: encoder.codingPath, debugDescription: "Invalid JSON number lexeme")
                )
            }
        case .string(let value):
            try container.encode(value)
        case .array(let values):
            try container.encode(values)
        case .object(let dict):
            try container.encode(dict)
        }
    }
}

/// Strict RFC 8259 JSON parser and canonical serializer.
/// Preserves full 64-bit unsigned numeric tokens for Solana RPC lamports and rejects duplicate object keys.
public enum StrictJSON {
    private static let maxDepth = 64

    public static func parse(_ data: Data) throws -> JSONValue {
        var parser = Parser(bytes: [UInt8](data))
        let value = try parser.parseValue(depth: 0)
        parser.skipWhitespace()
        guard parser.isAtEnd else {
            throw ChainCoreError.invalidJSON("Unexpected trailing data at byte \(parser.index)")
        }
        return value
    }

    public static func parse(_ text: String) throws -> JSONValue {
        try parse(Data(text.utf8))
    }

    public static func stringify(_ value: JSONValue, sortedKeys: Bool = true) -> String {
        var out = ""
        write(value, sortedKeys: sortedKeys, into: &out)
        return out
    }

    public static func encodeData(_ value: JSONValue, sortedKeys: Bool = true) -> Data {
        Data(stringify(value, sortedKeys: sortedKeys).utf8)
    }

    private static func write(_ value: JSONValue, sortedKeys: Bool, into out: inout String) {
        switch value {
        case .null:
            out.append("null")
        case .bool(let flag):
            out.append(flag ? "true" : "false")
        case .number(let lexeme):
            out.append(lexeme)
        case .string(let text):
            writeString(text, into: &out)
        case .array(let items):
            out.append("[")
            for (index, item) in items.enumerated() {
                if index > 0 { out.append(",") }
                write(item, sortedKeys: sortedKeys, into: &out)
            }
            out.append("]")
        case .object(let dict):
            out.append("{")
            let keys = sortedKeys ? dict.keys.sorted() : Array(dict.keys)
            for (index, key) in keys.enumerated() {
                if index > 0 { out.append(",") }
                writeString(key, into: &out)
                out.append(":")
                if let child = dict[key] {
                    write(child, sortedKeys: sortedKeys, into: &out)
                }
            }
            out.append("}")
        }
    }

    private static func writeString(_ text: String, into out: inout String) {
        out.append("\"")
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 0x22: out.append("\\\"")
            case 0x5c: out.append("\\\\")
            case 0x08: out.append("\\b")
            case 0x0c: out.append("\\f")
            case 0x0a: out.append("\\n")
            case 0x0d: out.append("\\r")
            case 0x09: out.append("\\t")
            case 0x00..<0x20:
                let hex = String(scalar.value, radix: 16, uppercase: false)
                out.append("\\u")
                out.append(String(repeating: "0", count: max(0, 4 - hex.count)))
                out.append(hex)
            default:
                out.unicodeScalars.append(scalar)
            }
        }
        out.append("\"")
    }

    private struct Parser {
        let bytes: [UInt8]
        var index: Int = 0

        var isAtEnd: Bool { index >= bytes.count }

        mutating func skipWhitespace() {
            while index < bytes.count {
                switch bytes[index] {
                case 0x20, 0x09, 0x0a, 0x0d:
                    index += 1
                default:
                    return
                }
            }
        }

        mutating func parseValue(depth: Int) throws -> JSONValue {
            guard depth <= StrictJSON.maxDepth else {
                throw ChainCoreError.invalidJSON("JSON nesting depth exceeds limit")
            }
            skipWhitespace()
            guard index < bytes.count else {
                throw ChainCoreError.invalidJSON("Unexpected end of JSON input")
            }
            switch bytes[index] {
            case UInt8(ascii: "{"): return try parseObject(depth: depth + 1)
            case UInt8(ascii: "["): return try parseArray(depth: depth + 1)
            case UInt8(ascii: "\""): return .string(try parseString())
            case UInt8(ascii: "t"):
                try expectLiteral("true")
                return .bool(true)
            case UInt8(ascii: "f"):
                try expectLiteral("false")
                return .bool(false)
            case UInt8(ascii: "n"):
                try expectLiteral("null")
                return .null
            case UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"):
                return .number(try parseNumber())
            default:
                throw ChainCoreError.invalidJSON("Unexpected token at byte \(index)")
            }
        }

        private mutating func expectLiteral(_ literal: String) throws {
            let expected = [UInt8](literal.utf8)
            guard index + expected.count <= bytes.count else {
                throw ChainCoreError.invalidJSON("Truncated literal \(literal)")
            }
            for offset in 0..<expected.count where bytes[index + offset] != expected[offset] {
                throw ChainCoreError.invalidJSON("Invalid literal at byte \(index)")
            }
            index += expected.count
        }

        private mutating func parseObject(depth: Int) throws -> JSONValue {
            index += 1 // '{'
            skipWhitespace()
            var result: [String: JSONValue] = [:]
            if index < bytes.count && bytes[index] == UInt8(ascii: "}") {
                index += 1
                return .object(result)
            }
            while true {
                skipWhitespace()
                guard index < bytes.count && bytes[index] == UInt8(ascii: "\"") else {
                    throw ChainCoreError.invalidJSON("Expected object key string at byte \(index)")
                }
                let key = try parseString()
                if result[key] != nil {
                    throw ChainCoreError.invalidJSON("Duplicate JSON object key: \(key)")
                }
                skipWhitespace()
                guard index < bytes.count && bytes[index] == UInt8(ascii: ":") else {
                    throw ChainCoreError.invalidJSON("Expected ':' at byte \(index)")
                }
                index += 1
                result[key] = try parseValue(depth: depth)
                skipWhitespace()
                guard index < bytes.count else {
                    throw ChainCoreError.invalidJSON("Unterminated JSON object")
                }
                if bytes[index] == UInt8(ascii: "}") {
                    index += 1
                    return .object(result)
                }
                guard bytes[index] == UInt8(ascii: ",") else {
                    throw ChainCoreError.invalidJSON("Expected ',' or '}' at byte \(index)")
                }
                index += 1
            }
        }

        private mutating func parseArray(depth: Int) throws -> JSONValue {
            index += 1 // '['
            skipWhitespace()
            var result: [JSONValue] = []
            if index < bytes.count && bytes[index] == UInt8(ascii: "]") {
                index += 1
                return .array(result)
            }
            while true {
                result.append(try parseValue(depth: depth))
                skipWhitespace()
                guard index < bytes.count else {
                    throw ChainCoreError.invalidJSON("Unterminated JSON array")
                }
                if bytes[index] == UInt8(ascii: "]") {
                    index += 1
                    return .array(result)
                }
                guard bytes[index] == UInt8(ascii: ",") else {
                    throw ChainCoreError.invalidJSON("Expected ',' or ']' at byte \(index)")
                }
                index += 1
            }
        }

        private mutating func parseString() throws -> String {
            index += 1 // opening '"'
            var outputBytes: [UInt8] = []
            while index < bytes.count {
                let b = bytes[index]
                if b == UInt8(ascii: "\"") {
                    index += 1
                    guard let text = String(bytes: outputBytes, encoding: .utf8) else {
                        throw ChainCoreError.invalidJSON("Invalid UTF-8 in JSON string")
                    }
                    return text
                }
                if b < 0x20 {
                    throw ChainCoreError.invalidJSON("Unescaped control character in JSON string")
                }
                if b == UInt8(ascii: "\\") {
                    index += 1
                    guard index < bytes.count else {
                        throw ChainCoreError.invalidJSON("Unterminated escape sequence")
                    }
                    let esc = bytes[index]
                    index += 1
                    switch esc {
                    case UInt8(ascii: "\""): outputBytes.append(UInt8(ascii: "\""))
                    case UInt8(ascii: "\\"): outputBytes.append(UInt8(ascii: "\\"))
                    case UInt8(ascii: "/"): outputBytes.append(UInt8(ascii: "/"))
                    case UInt8(ascii: "b"): outputBytes.append(0x08)
                    case UInt8(ascii: "f"): outputBytes.append(0x0c)
                    case UInt8(ascii: "n"): outputBytes.append(0x0a)
                    case UInt8(ascii: "r"): outputBytes.append(0x0d)
                    case UInt8(ascii: "t"): outputBytes.append(0x09)
                    case UInt8(ascii: "u"):
                        let unit = try parseHex4()
                        let scalarValue: UInt32
                        if unit >= 0xD800 && unit <= 0xDBFF {
                            guard index + 1 < bytes.count,
                                  bytes[index] == UInt8(ascii: "\\"),
                                  bytes[index + 1] == UInt8(ascii: "u")
                            else {
                                throw ChainCoreError.invalidJSON("Unpaired high UTF-16 surrogate")
                            }
                            index += 2
                            let low = try parseHex4()
                            guard low >= 0xDC00 && low <= 0xDFFF else {
                                throw ChainCoreError.invalidJSON("Invalid low UTF-16 surrogate")
                            }
                            scalarValue = 0x10000 + ((UInt32(unit - 0xD800) << 10) | UInt32(low - 0xDC00))
                        } else if unit >= 0xDC00 && unit <= 0xDFFF {
                            throw ChainCoreError.invalidJSON("Unexpected low UTF-16 surrogate")
                        } else {
                            scalarValue = UInt32(unit)
                        }
                        guard let scalar = UnicodeScalar(scalarValue) else {
                            throw ChainCoreError.invalidJSON("Invalid Unicode scalar")
                        }
                        outputBytes.append(contentsOf: String(scalar).utf8)
                    default:
                        throw ChainCoreError.invalidJSON("Invalid escape character")
                    }
                } else {
                    outputBytes.append(b)
                    index += 1
                }
            }
            throw ChainCoreError.invalidJSON("Unterminated JSON string")
        }

        private mutating func parseHex4() throws -> UInt16 {
            guard index + 4 <= bytes.count else {
                throw ChainCoreError.invalidJSON("Truncated \\u escape")
            }
            var value: UInt16 = 0
            for _ in 0..<4 {
                let b = bytes[index]
                index += 1
                let digit: UInt16
                switch b {
                case UInt8(ascii: "0")...UInt8(ascii: "9"): digit = UInt16(b - UInt8(ascii: "0"))
                case UInt8(ascii: "a")...UInt8(ascii: "f"): digit = UInt16(b - UInt8(ascii: "a") + 10)
                case UInt8(ascii: "A")...UInt8(ascii: "F"): digit = UInt16(b - UInt8(ascii: "A") + 10)
                default: throw ChainCoreError.invalidJSON("Invalid hex digit in \\u escape")
                }
                value = (value << 4) | digit
            }
            return value
        }

        private mutating func parseNumber() throws -> String {
            let start = index
            if bytes[index] == UInt8(ascii: "-") {
                index += 1
            }
            guard index < bytes.count else {
                throw ChainCoreError.invalidJSON("Truncated JSON number")
            }
            if bytes[index] == UInt8(ascii: "0") {
                index += 1
            } else if bytes[index] >= UInt8(ascii: "1") && bytes[index] <= UInt8(ascii: "9") {
                while index < bytes.count && bytes[index] >= UInt8(ascii: "0") && bytes[index] <= UInt8(ascii: "9") {
                    index += 1
                }
            } else {
                throw ChainCoreError.invalidJSON("Invalid JSON number at byte \(index)")
            }

            if index < bytes.count && bytes[index] == UInt8(ascii: ".") {
                index += 1
                let fracStart = index
                while index < bytes.count && bytes[index] >= UInt8(ascii: "0") && bytes[index] <= UInt8(ascii: "9") {
                    index += 1
                }
                guard index > fracStart else {
                    throw ChainCoreError.invalidJSON("Missing fractional digits in JSON number")
                }
            }

            if index < bytes.count && (bytes[index] == UInt8(ascii: "e") || bytes[index] == UInt8(ascii: "E")) {
                index += 1
                if index < bytes.count && (bytes[index] == UInt8(ascii: "+") || bytes[index] == UInt8(ascii: "-")) {
                    index += 1
                }
                let expStart = index
                while index < bytes.count && bytes[index] >= UInt8(ascii: "0") && bytes[index] <= UInt8(ascii: "9") {
                    index += 1
                }
                guard index > expStart else {
                    throw ChainCoreError.invalidJSON("Missing exponent digits in JSON number")
                }
            }

            return String(decoding: bytes[start..<index], as: UTF8.self)
        }
    }
}
