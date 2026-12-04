import Foundation

/// Exact-lexeme JSON tree for schema validation and open JSON-RPC payloads.
/// Numbers keep their original RFC 8259 text instead of binary floating-point values.
public enum JSONValue: Equatable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(String)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public static func parse(_ text: String) throws -> JSONValue {
        try parse(Data(text.utf8))
    }

    public static func parse(_ data: Data) throws -> JSONValue {
        var parser = StrictJSONParser(bytes: Array(data))
        return try parser.parseDocument()
    }

    public func jsonString() -> String {
        var output = ""
        appendJSON(to: &output)
        return output
    }

    public func jsonData() -> Data {
        Data(jsonString().utf8)
    }

    internal var exactInt64: Int64? {
        guard case .number(let lexeme) = self else { return nil }
        guard Self.isIntegerLexeme(lexeme) else { return nil }
        return Int64(lexeme)
    }

    private static func isIntegerLexeme(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        guard !bytes.isEmpty else { return false }
        var index = 0
        if bytes[index] == 0x2D { // '-'
            index += 1
            guard index < bytes.count else { return false }
        }
        let first = bytes[index]
        guard first >= 0x30 && first <= 0x39 else { return false }
        if first == 0x30 {
            return index + 1 == bytes.count
        }
        index += 1
        while index < bytes.count {
            let byte = bytes[index]
            guard byte >= 0x30 && byte <= 0x39 else { return false }
            index += 1
        }
        return true
    }

    private func appendJSON(to output: inout String) {
        switch self {
        case .null:
            output.append("null")
        case .bool(let value):
            output.append(value ? "true" : "false")
        case .number(let lexeme):
            output.append(lexeme)
        case .string(let value):
            Self.appendEscapedString(value, to: &output)
        case .array(let items):
            output.append("[")
            for (index, item) in items.enumerated() {
                if index > 0 { output.append(",") }
                item.appendJSON(to: &output)
            }
            output.append("]")
        case .object(let dictionary):
            output.append("{")
            for (index, key) in dictionary.keys.sorted().enumerated() {
                if index > 0 { output.append(",") }
                Self.appendEscapedString(key, to: &output)
                output.append(":")
                dictionary[key]!.appendJSON(to: &output)
            }
            output.append("}")
        }
    }

    private static func appendEscapedString(_ value: String, to output: inout String) {
        output.append("\"")
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x22: output.append("\\\"")
            case 0x5C: output.append("\\\\")
            case 0x08: output.append("\\b")
            case 0x0C: output.append("\\f")
            case 0x0A: output.append("\\n")
            case 0x0D: output.append("\\r")
            case 0x09: output.append("\\t")
            case 0x00..<0x20:
                let hex = String(scalar.value, radix: 16, uppercase: false)
                output.append("\\u")
                if hex.count < 4 {
                    output.append(String(repeating: "0", count: 4 - hex.count))
                }
                output.append(hex)
            default:
                output.unicodeScalars.append(scalar)
            }
        }
        output.append("\"")
    }
}

extension JSONValue: Codable {
    private struct DynamicCodingKey: CodingKey {
        let stringValue: String
        let intValue: Int?

        init(stringValue: String) {
            self.stringValue = stringValue
            self.intValue = nil
        }

        init?(intValue: Int) {
            self.stringValue = String(intValue)
            self.intValue = intValue
        }
    }

    public init(from decoder: Decoder) throws {
        if let container = try? decoder.singleValueContainer() {
            if container.decodeNil() {
                self = .null
                return
            }
            if let boolValue = try? container.decode(Bool.self) {
                self = .bool(boolValue)
                return
            }
            if let stringValue = try? container.decode(String.self) {
                self = .string(stringValue)
                return
            }
            if let intValue = try? container.decode(Int64.self) {
                self = .number(String(intValue))
                return
            }
            if let uintValue = try? container.decode(UInt64.self) {
                self = .number(String(uintValue))
                return
            }
            if let decimalValue = try? container.decode(Decimal.self) {
                self = .number(String(describing: decimalValue))
                return
            }
        }
        if var unkeyed = try? decoder.unkeyedContainer() {
            var items: [JSONValue] = []
            while !unkeyed.isAtEnd {
                if try unkeyed.decodeNil() {
                    items.append(.null)
                } else {
                    items.append(try unkeyed.decode(JSONValue.self))
                }
            }
            self = .array(items)
            return
        }
        if let keyed = try? decoder.container(keyedBy: DynamicCodingKey.self) {
            var dictionary: [String: JSONValue] = [:]
            for key in keyed.allKeys {
                if try keyed.decodeNil(forKey: key) {
                    dictionary[key.stringValue] = .null
                } else {
                    dictionary[key.stringValue] = try keyed.decode(JSONValue.self, forKey: key)
                }
            }
            self = .object(dictionary)
            return
        }
        throw DecodingError.dataCorrupted(
            DecodingError.Context(
                codingPath: decoder.codingPath,
                debugDescription: "Unsupported JSON value"
            )
        )
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .null:
            var container = encoder.singleValueContainer()
            try container.encodeNil()
        case .bool(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .string(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .number(let lexeme):
            var container = encoder.singleValueContainer()
            if let intValue = Int64(lexeme) {
                try container.encode(intValue)
            } else if let uintValue = UInt64(lexeme) {
                try container.encode(uintValue)
            } else if let decimalValue = Decimal(string: lexeme, locale: Locale(identifier: "en_US_POSIX")) {
                try container.encode(decimalValue)
            } else {
                throw EncodingError.invalidValue(
                    self,
                    EncodingError.Context(
                        codingPath: encoder.codingPath,
                        debugDescription: "Invalid JSON number lexeme: \(lexeme)"
                    )
                )
            }
        case .array(let items):
            var container = encoder.unkeyedContainer()
            for item in items {
                if item == .null {
                    try container.encodeNil()
                } else {
                    try container.encode(item)
                }
            }
        case .object(let dictionary):
            var container = encoder.container(keyedBy: DynamicCodingKey.self)
            for key in dictionary.keys.sorted() {
                let codingKey = DynamicCodingKey(stringValue: key)
                let value = dictionary[key]!
                if value == .null {
                    try container.encodeNil(forKey: codingKey)
                } else {
                    try container.encode(value, forKey: codingKey)
                }
            }
        }
    }
}

private struct StrictJSONParser {
    private static let maxDepth = 256
    private let bytes: [UInt8]
    private var index: Int = 0

    init(bytes: [UInt8]) {
        self.bytes = bytes
    }

    mutating func parseDocument() throws -> JSONValue {
        skipWhitespace()
        let value = try parseValue(depth: 0)
        skipWhitespace()
        guard index == bytes.count else {
            throw ContractModelError.invalidJSON("Unexpected trailing token at byte \(index)")
        }
        return value
    }

    private mutating func skipWhitespace() {
        while index < bytes.count {
            switch bytes[index] {
            case 0x20, 0x09, 0x0A, 0x0D:
                index += 1
            default:
                return
            }
        }
    }

    private mutating func parseValue(depth: Int) throws -> JSONValue {
        guard depth <= Self.maxDepth else {
            throw ContractModelError.invalidJSON("JSON nesting exceeds maximum depth")
        }
        guard index < bytes.count else {
            throw ContractModelError.invalidJSON("Unexpected end of JSON input")
        }
        switch bytes[index] {
        case 0x6E: // 'n'
            try expectLiteral([0x6E, 0x75, 0x6C, 0x6C])
            return .null
        case 0x74: // 't'
            try expectLiteral([0x74, 0x72, 0x75, 0x65])
            return .bool(true)
        case 0x66: // 'f'
            try expectLiteral([0x66, 0x61, 0x6C, 0x73, 0x65])
            return .bool(false)
        case 0x22: // '"'
            return .string(try parseString())
        case 0x5B: // '['
            return try parseArray(depth: depth + 1)
        case 0x7B: // '{'
            return try parseObject(depth: depth + 1)
        case 0x2D, 0x30...0x39:
            return .number(try parseNumber())
        default:
            throw ContractModelError.invalidJSON("Unexpected byte \(bytes[index]) at offset \(index)")
        }
    }

    private mutating func expectLiteral(_ literal: [UInt8]) throws {
        guard index + literal.count <= bytes.count else {
            throw ContractModelError.invalidJSON("Truncated JSON literal at offset \(index)")
        }
        for offset in 0..<literal.count {
            guard bytes[index + offset] == literal[offset] else {
                throw ContractModelError.invalidJSON("Invalid JSON literal at offset \(index)")
            }
        }
        index += literal.count
    }

    private mutating func parseArray(depth: Int) throws -> JSONValue {
        index += 1 // '['
        skipWhitespace()
        var items: [JSONValue] = []
        if index < bytes.count && bytes[index] == 0x5D { // ']'
            index += 1
            return .array(items)
        }
        while true {
            skipWhitespace()
            items.append(try parseValue(depth: depth))
            skipWhitespace()
            guard index < bytes.count else {
                throw ContractModelError.invalidJSON("Unterminated JSON array")
            }
            if bytes[index] == 0x5D { // ']'
                index += 1
                return .array(items)
            }
            guard bytes[index] == 0x2C else { // ','
                throw ContractModelError.invalidJSON("Expected ',' or ']' in JSON array at offset \(index)")
            }
            index += 1
        }
    }

    private mutating func parseObject(depth: Int) throws -> JSONValue {
        index += 1 // '{'
        skipWhitespace()
        var dictionary: [String: JSONValue] = [:]
        if index < bytes.count && bytes[index] == 0x7D { // '}'
            index += 1
            return .object(dictionary)
        }
        while true {
            skipWhitespace()
            guard index < bytes.count && bytes[index] == 0x22 else {
                throw ContractModelError.invalidJSON("Expected string key in JSON object at offset \(index)")
            }
            let key = try parseString()
            skipWhitespace()
            guard index < bytes.count && bytes[index] == 0x3A else { // ':'
                throw ContractModelError.invalidJSON("Expected ':' after object key at offset \(index)")
            }
            index += 1
            skipWhitespace()
            dictionary[key] = try parseValue(depth: depth)
            skipWhitespace()
            guard index < bytes.count else {
                throw ContractModelError.invalidJSON("Unterminated JSON object")
            }
            if bytes[index] == 0x7D { // '}'
                index += 1
                return .object(dictionary)
            }
            guard bytes[index] == 0x2C else { // ','
                throw ContractModelError.invalidJSON("Expected ',' or '}' in JSON object at offset \(index)")
            }
            index += 1
        }
    }

    private mutating func parseString() throws -> String {
        index += 1 // opening '"'
        var result = ""
        var rawSegment: [UInt8] = []

        func flushRawSegment() throws {
            guard !rawSegment.isEmpty else { return }
            guard let decoded = String(bytes: rawSegment, encoding: .utf8) else {
                throw ContractModelError.invalidJSON("Invalid UTF-8 byte sequence in JSON string")
            }
            result.append(decoded)
            rawSegment.removeAll(keepingCapacity: true)
        }

        while index < bytes.count {
            let byte = bytes[index]
            if byte == 0x22 { // '"'
                try flushRawSegment()
                index += 1
                return result
            }
            if byte == 0x5C { // '\\'
                try flushRawSegment()
                index += 1
                guard index < bytes.count else {
                    throw ContractModelError.invalidJSON("Unterminated escape sequence in JSON string")
                }
                let escaped = bytes[index]
                index += 1
                switch escaped {
                case 0x22: result.append("\"")
                case 0x5C: result.append("\\")
                case 0x2F: result.append("/")
                case 0x62: result.append("\u{08}")
                case 0x66: result.append("\u{0C}")
                case 0x6E: result.append("\n")
                case 0x72: result.append("\r")
                case 0x74: result.append("\t")
                case 0x75: // 'u'
                    let codeUnit = try parseHex4()
                    if (0xD800...0xDBFF).contains(codeUnit) {
                        guard index + 1 < bytes.count && bytes[index] == 0x5C && bytes[index + 1] == 0x75 else {
                            throw ContractModelError.invalidJSON("Unpaired UTF-16 high surrogate in JSON string")
                        }
                        index += 2
                        let low = try parseHex4()
                        guard (0xDC00...0xDFFF).contains(low) else {
                            throw ContractModelError.invalidJSON("Invalid UTF-16 low surrogate in JSON string")
                        }
                        let combined = 0x10000 + ((UInt32(codeUnit - 0xD800) << 10) | UInt32(low - 0xDC00))
                        guard let scalar = UnicodeScalar(combined) else {
                            throw ContractModelError.invalidJSON("Invalid Unicode scalar from surrogate pair")
                        }
                        result.unicodeScalars.append(scalar)
                    } else if (0xDC00...0xDFFF).contains(codeUnit) {
                        throw ContractModelError.invalidJSON("Unpaired UTF-16 low surrogate in JSON string")
                    } else if let scalar = UnicodeScalar(codeUnit) {
                        result.unicodeScalars.append(scalar)
                    } else {
                        throw ContractModelError.invalidJSON("Invalid Unicode escape in JSON string")
                    }
                default:
                    throw ContractModelError.invalidJSON("Invalid escape character at offset \(index - 1)")
                }
            } else if byte < 0x20 {
                throw ContractModelError.invalidJSON("Unescaped control byte \(byte) in JSON string")
            } else {
                rawSegment.append(byte)
                index += 1
            }
        }
        throw ContractModelError.invalidJSON("Unterminated JSON string")
    }

    private mutating func parseHex4() throws -> UInt16 {
        guard index + 4 <= bytes.count else {
            throw ContractModelError.invalidJSON("Truncated \\u escape in JSON string")
        }
        var value: UInt16 = 0
        for offset in 0..<4 {
            let byte = bytes[index + offset]
            let digit: UInt16
            switch byte {
            case 0x30...0x39: digit = UInt16(byte - 0x30)
            case 0x41...0x46: digit = UInt16(byte - 0x41 + 10)
            case 0x61...0x66: digit = UInt16(byte - 0x61 + 10)
            default:
                throw ContractModelError.invalidJSON("Invalid hex digit in \\u escape")
            }
            value = (value << 4) | digit
        }
        index += 4
        return value
    }

    private mutating func parseNumber() throws -> String {
        let start = index
        if bytes[index] == 0x2D { // '-'
            index += 1
            guard index < bytes.count else {
                throw ContractModelError.invalidJSON("Invalid JSON number at offset \(start)")
            }
        }
        if bytes[index] == 0x30 { // '0'
            index += 1
            if index < bytes.count && bytes[index] >= 0x30 && bytes[index] <= 0x39 {
                throw ContractModelError.invalidJSON("Leading zero in JSON number at offset \(start)")
            }
        } else if bytes[index] >= 0x31 && bytes[index] <= 0x39 {
            index += 1
            while index < bytes.count && bytes[index] >= 0x30 && bytes[index] <= 0x39 {
                index += 1
            }
        } else {
            throw ContractModelError.invalidJSON("Expected digit in JSON number at offset \(index)")
        }
        if index < bytes.count && bytes[index] == 0x2E { // '.'
            index += 1
            guard index < bytes.count && bytes[index] >= 0x30 && bytes[index] <= 0x39 else {
                throw ContractModelError.invalidJSON("Expected fraction digit in JSON number at offset \(index)")
            }
            while index < bytes.count && bytes[index] >= 0x30 && bytes[index] <= 0x39 {
                index += 1
            }
        }
        if index < bytes.count && (bytes[index] == 0x65 || bytes[index] == 0x45) { // 'e' or 'E'
            index += 1
            if index < bytes.count && (bytes[index] == 0x2B || bytes[index] == 0x2D) {
                index += 1
            }
            guard index < bytes.count && bytes[index] >= 0x30 && bytes[index] <= 0x39 else {
                throw ContractModelError.invalidJSON("Expected exponent digit in JSON number at offset \(index)")
            }
            while index < bytes.count && bytes[index] >= 0x30 && bytes[index] <= 0x39 {
                index += 1
            }
        }
        return String(decoding: bytes[start..<index], as: UTF8.self)
    }
}
