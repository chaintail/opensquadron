import Foundation

public enum ContractModelError: Error, Equatable, Sendable, LocalizedError {
    case invalidJSON(String)
    case unknownSchema(String)
    case schemaViolation(String)
    case invalidValue(type: String, value: String)
    case invalidIndex(String)
    case invalidPath(String)

    public var errorDescription: String? {
        switch self {
        case .invalidJSON(let detail): return "Invalid JSON: \(detail)"
        case .unknownSchema(let shape): return "Unknown core schema: \(shape)"
        case .schemaViolation(let detail): return detail
        case .invalidValue(let type, let value): return "Invalid \(type): \(value)"
        case .invalidIndex(let detail): return detail
        case .invalidPath(let path): return "Invalid relative path: \(path)"
        }
    }
}

private final class LockedCache<Key: Hashable, Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [Key: Value] = [:]

    func getOrCreate(_ key: Key, build: () throws -> Value) rethrows -> Value {
        lock.lock()
        if let existing = storage[key] {
            lock.unlock()
            return existing
        }
        lock.unlock()
        let created = try build()
        lock.lock()
        if let existing = storage[key] {
            lock.unlock()
            return existing
        }
        storage[key] = created
        lock.unlock()
        return created
    }
}

public enum ContractValidation {
    private static let regexCache = LockedCache<String, NSRegularExpression>()

    /// Matches the entire string against an ECMA-262 style regular expression.
    public static func matchesFullPattern(_ pattern: String, _ value: String) -> Bool {
        guard let regex = try? compiledRegex(for: pattern) else { return false }
        let ns = value as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        guard let match = regex.firstMatch(in: value, options: [], range: fullRange) else {
            return false
        }
        return match.range.location == 0 && match.range.length == fullRange.length
    }

    /// JSON Schema `pattern` check (unanchored search with strict start/end anchors).
    internal static func containsPatternMatch(_ pattern: String, in value: String) throws -> Bool {
        let regex = try compiledRegex(for: pattern)
        let ns = value as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        return regex.firstMatch(in: value, options: [], range: fullRange) != nil
    }

    internal static func isAbsoluteURI(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }
        for scalar in text.unicodeScalars {
            if scalar.value <= 0x20 || scalar.value == 0x7F {
                return false
            }
        }
        guard let colon = text.firstIndex(of: ":") else { return false }
        let scheme = String(text[..<colon])
        guard matchesFullPattern("^[A-Za-z][A-Za-z0-9+.-]*$", scheme) else {
            return false
        }
        guard let components = URLComponents(string: text),
              let parsedScheme = components.scheme,
              !parsedScheme.isEmpty else {
            return false
        }
        return true
    }

    private static func compiledRegex(for pattern: String) throws -> NSRegularExpression {
        let icuPattern = translateAnchors(pattern)
        return try regexCache.getOrCreate(icuPattern) {
            try NSRegularExpression(pattern: icuPattern, options: [])
        }
    }

    /// Rewrites unescaped `^` outside character classes to `\A` and `$` to `\z`
    /// so ICU matches ECMA-262 non-multiline anchors (rejecting trailing newlines).
    private static func translateAnchors(_ pattern: String) -> String {
        var result = ""
        result.reserveCapacity(pattern.count + 4)
        var escaped = false
        var inCharClass = false
        for ch in pattern {
            if escaped {
                result.append(ch)
                escaped = false
                continue
            }
            if ch == "\\" {
                result.append(ch)
                escaped = true
                continue
            }
            if inCharClass {
                if ch == "]" { inCharClass = false }
                result.append(ch)
                continue
            }
            if ch == "[" {
                inCharClass = true
                result.append(ch)
                continue
            }
            if ch == "^" {
                result.append("\\A")
            } else if ch == "$" {
                result.append("\\z")
            } else {
                result.append(ch)
            }
        }
        return result
    }
}

/// Validates the committed wire schema before decoding. Never fetches chain data.
public enum ContractJson {
    private static let definitionCache = LockedCache<String, [String: JSONValue]>()

    public static func makeDecoder() -> JSONDecoder {
        JSONDecoder()
    }

    public static func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        return encoder
    }

    public static func decode<T: Decodable>(_ type: T.Type, shape: String, from text: String) throws -> T {
        try decode(type, shape: shape, from: Data(text.utf8))
    }

    public static func decode<T: Decodable>(_ type: T.Type, shape: String, from data: Data) throws -> T {
        let value = try JSONValue.parse(data)
        try validate(shape: shape, value: value)
        return try makeDecoder().decode(type, from: data)
    }

    public static func encodeToData<T: Encodable>(_ value: T) throws -> Data {
        try makeEncoder().encode(value)
    }

    public static func encodeToValue<T: Encodable>(_ value: T) throws -> JSONValue {
        try JSONValue.parse(try encodeToData(value))
    }

    public static func validate(shape: String, value: JSONValue) throws {
        let many = shape.hasSuffix("[]")
        let name = many ? String(shape.dropLast(2)) : shape
        let schema = try definition(named: name, forShape: shape)
        if many {
            guard case .array(let items) = value else {
                throw ContractModelError.schemaViolation("\(shape) must be an array")
            }
            for (index, item) in items.enumerated() {
                try checkSchema(schema, value: item, path: "\(name)[\(index)]")
            }
        } else {
            try checkSchema(schema, value: value, path: name)
        }
    }

    private static func definition(named name: String, forShape shape: String) throws -> [String: JSONValue] {
        guard let rawJSON = GeneratedCoreSchema.definitionJSON(for: name) else {
            throw ContractModelError.unknownSchema(shape)
        }
        return try definitionCache.getOrCreate(name) {
            let parsed = try JSONValue.parse(rawJSON)
            guard case .object(let dict) = parsed else {
                throw ContractModelError.schemaViolation("Embedded schema definition \(name) is not an object")
            }
            return dict
        }
    }

    private static func checkSchema(_ schema: [String: JSONValue], value: JSONValue, path: String) throws {
        if case .some(.array(let types)) = schema["type"] {
            let matched = types.contains { candidateType in
                var specialized = schema
                specialized["type"] = candidateType
                do {
                    try checkSchema(specialized, value: value, path: path)
                    return true
                } catch {
                    return false
                }
            }
            guard matched else {
                throw ContractModelError.schemaViolation("\(path) has an invalid type")
            }
            return
        }

        if case .some(.string(let reference)) = schema["$ref"] {
            let prefix = "#/$defs/"
            guard reference.hasPrefix(prefix) else {
                throw ContractModelError.schemaViolation("Unsupported core reference: \(reference)")
            }
            let targetName = String(reference.dropFirst(prefix.count))
            let targetSchema = try definition(named: targetName, forShape: targetName)
            try checkSchema(targetSchema, value: value, path: path)
            return
        }

        for combinator in ["oneOf", "anyOf"] {
            guard case .some(.array(let options)) = schema[combinator] else { continue }
            var matches = 0
            for option in options {
                guard case .object(let optionSchema) = option else { continue }
                do {
                    try checkSchema(optionSchema, value: value, path: path)
                    matches += 1
                } catch {
                    continue
                }
            }
            let ok = combinator == "oneOf" ? (matches == 1) : (matches > 0)
            guard ok else {
                throw ContractModelError.schemaViolation("\(path) does not match \(combinator)")
            }
            return
        }

        if let expected = schema["const"] {
            guard value == expected else {
                throw ContractModelError.schemaViolation("\(path) has an invalid constant")
            }
        }

        if case .some(.array(let allowed)) = schema["enum"] {
            guard allowed.contains(value) else {
                throw ContractModelError.schemaViolation("\(path) has an unknown enum value")
            }
        }

        guard case .some(.string(let typeName)) = schema["type"] else { return }
        switch typeName {
        case "null":
            guard value == .null else {
                throw ContractModelError.schemaViolation("\(path) must be null")
            }
        case "string":
            guard case .string(let text) = value else {
                throw ContractModelError.schemaViolation("\(path) must be a string")
            }
            if case .some(.string(let pattern)) = schema["pattern"] {
                let matched = try ContractValidation.containsPatternMatch(pattern, in: text)
                guard matched else {
                    throw ContractModelError.schemaViolation("\(path) has an invalid string")
                }
            }
            if let minLength = schema["minLength"]?.exactInt64 {
                guard Int64(text.unicodeScalars.count) >= minLength else {
                    throw ContractModelError.schemaViolation("\(path) is too short")
                }
            }
            if case .some(.string("uri")) = schema["format"] {
                guard ContractValidation.isAbsoluteURI(text) else {
                    throw ContractModelError.schemaViolation("\(path) must be an absolute URI")
                }
            }
        case "integer":
            guard let number = value.exactInt64 else {
                throw ContractModelError.schemaViolation("\(path) must be an Int64 integer")
            }
            if let minimum = schema["minimum"]?.exactInt64 {
                guard number >= minimum else {
                    throw ContractModelError.schemaViolation("\(path) is below minimum")
                }
            }
            if let maximum = schema["maximum"]?.exactInt64 {
                guard number <= maximum else {
                    throw ContractModelError.schemaViolation("\(path) exceeds maximum")
                }
            }
        case "boolean":
            guard case .bool = value else {
                throw ContractModelError.schemaViolation("\(path) must be a boolean")
            }
        case "array":
            guard case .array(let items) = value else {
                throw ContractModelError.schemaViolation("\(path) must be an array")
            }
            if let minItems = schema["minItems"]?.exactInt64 {
                guard Int64(items.count) >= minItems else {
                    throw ContractModelError.schemaViolation("\(path) has too few items")
                }
            }
            if let maxItems = schema["maxItems"]?.exactInt64 {
                guard Int64(items.count) <= maxItems else {
                    throw ContractModelError.schemaViolation("\(path) has too many items")
                }
            }
            let prefixItems: [JSONValue]?
            if case .some(.array(let prefix)) = schema["prefixItems"] {
                prefixItems = prefix
            } else {
                prefixItems = nil
            }
            for (index, item) in items.enumerated() {
                let itemSchema: JSONValue?
                if let prefixItems = prefixItems, index < prefixItems.count {
                    itemSchema = prefixItems[index]
                } else {
                    itemSchema = schema["items"]
                }
                if itemSchema == .bool(false) {
                    throw ContractModelError.schemaViolation("\(path) has extra tuple items")
                }
                if case .some(.object(let subSchema)) = itemSchema {
                    try checkSchema(subSchema, value: item, path: "\(path)[\(index)]")
                }
            }
        case "object":
            guard case .object(let dictionary) = value else {
                throw ContractModelError.schemaViolation("\(path) must be an object")
            }
            let properties: [String: JSONValue]
            if case .some(.object(let definedProperties)) = schema["properties"] {
                properties = definedProperties
            } else {
                properties = [:]
            }
            if case .some(.array(let requiredKeys)) = schema["required"] {
                for entry in requiredKeys {
                    if case .string(let key) = entry, dictionary[key] == nil {
                        throw ContractModelError.schemaViolation("\(path) is missing \(key)")
                    }
                }
            }
            for (key, item) in dictionary {
                if case .some(.object(let keySchema)) = schema["propertyNames"] {
                    try checkSchema(keySchema, value: .string(key), path: "\(path) key")
                }
                let fieldSchema = properties[key] ?? schema["additionalProperties"]
                if fieldSchema == .bool(false) {
                    throw ContractModelError.schemaViolation("\(path) has an unknown field: \(key)")
                }
                if case .some(.object(let subSchema)) = fieldSchema {
                    try checkSchema(subSchema, value: item, path: "\(path).\(key)")
                }
            }
        default:
            throw ContractModelError.schemaViolation("\(path) has unsupported schema type: \(typeName)")
        }
    }
}
