import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

/// QA-02b Swift differential decode suite.
///
/// Mirrors tools/proof/diff/kotlin/src/test/kotlin/opensquadron/proof/diff/DifferentialDecodeTest.kt
/// across all 783 cases:
/// - 95 committed decode-core vectors (packages/vectors/out/decode-core/*.json)
/// - 12 committed decode-jupiter vectors (packages/vectors/out/decode-jupiter/ix.json)
/// - 52 committed decode-percolator vectors (33 ix.json, 15 ven04.json single, 4 ven04.json compiled messages)
/// - 64 committed decode-phoenix vectors (40 ix.json, 6 withdraw-approval.json, 10 ven07.json single, 8 ven07.json compiled messages)
/// - 10 committed squads/message.json stored-message cases (5 vectors x borsh/compact)
/// - 550 deterministic generated Squads v4 stored messages (tools/proof/diff/corpus/generated-500.json)
///
/// Canonicalizes every case record identically to tools/proof/diff/canonical.ts, computes per-case,
/// section and overall SHA-256 hashes, prints one QA02B-SWIFT-DIFF digest line for the iOS gate log,
/// and asserts zero differences against tools/proof/diff/corpus/ts-hashes.json.
final class DifferentialDecodeTests: XCTestCase {
    private let registry = createDecoderRegistry()
    private let wording = WordingRenderer()

    private static let coreFiles = [
        "system.json",
        "token.json",
        "token-2022.json",
        "ata.json",
        "compute-budget.json",
        "memo.json",
    ]

    private func repositoryRoot() throws -> URL {
        let loader = try VectorLoader()
        return loader.vectorRoot
            .deletingLastPathComponent() // out
            .deletingLastPathComponent() // vectors
            .deletingLastPathComponent() // packages
    }

    private func loadCorpusAndTsHashes(root: URL) throws -> (corpus: Data, tsHashes: Data) {
        let corpusURL = root.appendingPathComponent("tools/proof/diff/corpus/generated-500.json")
        let tsHashesURL = root.appendingPathComponent("tools/proof/diff/corpus/ts-hashes.json")
        let fm = FileManager.default
        if fm.fileExists(atPath: corpusURL.path) && fm.fileExists(atPath: tsHashesURL.path) {
            let corpus = try Data(contentsOf: corpusURL)
            let tsHashes = try Data(contentsOf: tsHashesURL)
            XCTAssertEqual(
                ByteCodec.sha256Hex(corpus),
                DifferentialCorpusData.generatedExpectedSha256,
                "Disk generated-500.json SHA-256 diverged from pinned QA-02 corpus"
            )
            XCTAssertEqual(
                ByteCodec.sha256Hex(tsHashes),
                DifferentialCorpusData.tsHashesExpectedSha256,
                "Disk ts-hashes.json SHA-256 diverged from pinned QA-02 oracle"
            )
            return (corpus, tsHashes)
        }
        return (
            try DifferentialCorpusData.generatedCorpusData(),
            try DifferentialCorpusData.tsHashesData()
        )
    }

    // MARK: - Canonical JSON (RFC 8259, UTF-16 code unit key ordering matching tools/proof/diff/canonical.ts)

    private func escapeString(_ value: String, into output: inout String) {
        output.append("\"")
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x22: output.append("\\\"")
            case 0x5c: output.append("\\\\")
            case 0x08: output.append("\\b")
            case 0x0c: output.append("\\f")
            case 0x0a: output.append("\\n")
            case 0x0d: output.append("\\r")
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

    private func appendCanonical(_ value: JSONValue, into output: inout String) {
        switch value {
        case .null:
            output.append("null")
        case .bool(let flag):
            output.append(flag ? "true" : "false")
        case .number(let lexeme):
            output.append(lexeme)
        case .string(let text):
            escapeString(text, into: &output)
        case .array(let items):
            output.append("[")
            for (index, item) in items.enumerated() {
                if index > 0 { output.append(",") }
                appendCanonical(item, into: &output)
            }
            output.append("]")
        case .object(let dict):
            output.append("{")
            let keys = dict.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
            for (index, key) in keys.enumerated() {
                if index > 0 { output.append(",") }
                escapeString(key, into: &output)
                output.append(":")
                if let child = dict[key] {
                    appendCanonical(child, into: &output)
                }
            }
            output.append("}")
        }
    }

    private func canonicalJson(_ value: JSONValue) -> String {
        var out = ""
        appendCanonical(value, into: &out)
        return out
    }

    private func sha256Hex(_ text: String) -> String {
        ByteCodec.sha256Hex(Data(text.utf8))
    }

    // MARK: - Input Parsers

    private func parseContext(_ obj: JSONValue?) throws -> DecodeContext {
        guard case .some(.object(let dict)) = obj else {
            return DecodeContext()
        }
        func mapAssets(_ key: String) throws -> [String: AssetRef] {
            guard case .some(.object(let rawMap)) = dict[key] else {
                return [:]
            }
            var out: [String: AssetRef] = [:]
            out.reserveCapacity(rawMap.count)
            for (addr, value) in rawMap {
                out[addr] = try ContractJson.decode(AssetRef.self, shape: "AssetRef", from: value.jsonData())
            }
            return out
        }
        let vault = dict["vault"]?.stringValue
        var owners: [String: String] = [:]
        if case .some(.object(let rawOwners)) = dict["portfolioOwners"] {
            for (k, v) in rawOwners {
                if let owner = v.stringValue {
                    owners[k] = owner
                }
            }
        }
        let squadronKeys = Set((dict["squadronKeys"]?.arrayValue ?? []).compactMap(\.stringValue))
        let requireVerified = dict["requireVerifiedOwners"]?.boolValue ?? false
        return DecodeContext(
            assets: try mapAssets("assets"),
            tokenAccounts: try mapAssets("tokenAccounts"),
            vault: vault,
            percolatorPortfolioOwners: owners,
            requireVerifiedPortfolioOwners: requireVerified,
            squadronKeys: squadronKeys
        )
    }

    private func parseTables(_ items: [JSONValue]) throws -> [LookupTable] {
        try items.map { item in
            let address = try Address(try XCTUnwrap(item["key"]?.stringValue))
            let addresses = try (item["addresses"]?.arrayValue ?? []).map { entry in
                try Address(try XCTUnwrap(entry.stringValue))
            }
            return LookupTable(
                address: address,
                authority: nil,
                deactivationSlot: try U64("18446744073709551615"),
                lastExtendedSlot: 0,
                lastExtendedSlotStartIndex: 0,
                addresses: addresses
            )
        }
    }

    private func verifyManifest(family: String, loader: VectorLoader) throws {
        let manifest = try JSONValue.parse(try loader.data("\(family)/manifest.json"))
        guard case .some(.object(let files)) = manifest["files"] else {
            return XCTFail("Missing files object in \(family)/manifest.json")
        }
        for (fileName, entry) in files {
            let expectedSha = try XCTUnwrap(entry["sha256"]?.stringValue)
            let data = try loader.data("\(family)/\(fileName)")
            XCTAssertEqual(ByteCodec.sha256Hex(data), expectedSha, "\(family)/\(fileName) SHA-256 mismatch")
        }
    }

    /// Encodes a contract Codable value via ContractJson and preserves leading UTF-8 BOMs
    /// (U+FEFF) when materializing JSONValue, avoiding Foundation's String(bytes:encoding:.utf8)
    /// BOM stripping in ChainCore/Sources/Model/JSONValue.swift:383 (recorded as CR-JSON-BOM-01).
    private func encodeToValuePreservingBOM<T: Encodable>(_ value: T) throws -> JSONValue {
        let data = try ContractJson.encodeToData(value)
        let bytes = Array(data)
        var escaped: [UInt8] = []
        escaped.reserveCapacity(bytes.count)
        let bomEscape: [UInt8] = Array("\\ufeff".utf8)
        var i = 0
        while i < bytes.count {
            if i + 2 < bytes.count && bytes[i] == 0xEF && bytes[i + 1] == 0xBB && bytes[i + 2] == 0xBF {
                escaped.append(contentsOf: bomEscape)
                i += 3
            } else {
                escaped.append(bytes[i])
                i += 1
            }
        }
        return try JSONValue.parse(Data(escaped))
    }

    private func buildRecord(
        id: String,
        section: String,
        resolved: [Ix]?,
        actions: [DecodedAction],
        flags: [RiskFlag]
    ) throws -> JSONValue {
        let actionsValue = try encodeToValuePreservingBOM(actions)
        try ContractJson.validate(shape: "DecodedAction[]", value: actionsValue)
        let flagsValue = try encodeToValuePreservingBOM(flags)
        for flag in flags {
            try ContractJson.validate(shape: "RiskFlag", value: try encodeToValuePreservingBOM(flag))
        }
        let descriptions = try actions.map { try wording.describe($0) }
        let descriptionsValue = try encodeToValuePreservingBOM(descriptions)

        var object: [String: JSONValue] = [
            "id": .string(id),
            "section": .string(section),
            "actions": actionsValue,
            "flags": flagsValue,
            "descriptions": descriptionsValue,
        ]
        if let resolved {
            object["resolvedInstructions"] = try encodeToValuePreservingBOM(resolved)
        }
        return .object(object)
    }

    // MARK: - Tests

    func testCanonicalJsonKeySortingAndEscapingMatchesTypeScript() throws {
        let a: JSONValue = .object([
            "z": .number("1"),
            "a": .string("hello\n\t\"\\\u{0000}\u{001F}•東京🚀"),
            "m": .array([.bool(true), .bool(false), .null, .object(["b": .number("2"), "a": .number("1")])]),
        ])
        let b: JSONValue = .object([
            "m": .array([.bool(true), .bool(false), .null, .object(["a": .number("1"), "b": .number("2")])]),
            "a": .string("hello\n\t\"\\\u{0000}\u{001F}•東京🚀"),
            "z": .number("1"),
        ])
        XCTAssertEqual(canonicalJson(a), canonicalJson(b))
        XCTAssertEqual(sha256Hex(canonicalJson(a)), sha256Hex(canonicalJson(b)))
        XCTAssertEqual(
            canonicalJson(.object(["text": .string("\u{0000}\u{0008}\u{000C}\n\r\t\u{001F}\"\\")])),
            "{\"text\":\"\\u0000\\b\\f\\n\\r\\t\\u001f\\\"\\\\\"}"
        )
        let memoValue = try encodeToValuePreservingBOM(DecodedAction.memo(DecodedActionMemo(detail: "\u{FEFF}Double BOM note")))
        XCTAssertEqual(memoValue["detail"]?.stringValue, "\u{FEFF}Double BOM note")
    }

    func testSwiftMatchesTypeScriptAndKotlinCanonicalHashesOnAll783Cases() throws {
        let loader = try VectorLoader()
        let root = try repositoryRoot()

        var allRecords: [JSONValue] = []
        var coreRecords: [JSONValue] = []
        var jupiterRecords: [JSONValue] = []
        var percolatorRecords: [JSONValue] = []
        var phoenixRecords: [JSONValue] = []
        var squadsRecords: [JSONValue] = []
        var generatedRecords: [JSONValue] = []
        allRecords.reserveCapacity(783)

        // 1. Committed F-05 decode-core vectors (95 cases)
        try verifyManifest(family: "decode-core", loader: loader)
        for fileName in Self.coreFiles {
            let doc = try JSONValue.parse(try loader.data("decode-core/\(fileName)"))
            let cases = try XCTUnwrap(doc["cases"]?.arrayValue)
            for item in cases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let input = try XCTUnwrap(item["input"])
                let ixValue = try XCTUnwrap(input["instruction"])
                let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
                let ctx = try parseContext(input["context"])
                let decoded = try registry.decode(ix, context: ctx)
                let record = try buildRecord(
                    id: "decode-core/\(fileName)/\(name)",
                    section: "decodeCore",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                coreRecords.append(record)
                allRecords.append(record)
            }
        }
        XCTAssertEqual(coreRecords.count, 95)

        // 2. Committed F-10 decode-jupiter vectors (12 cases)
        try verifyManifest(family: "decode-jupiter", loader: loader)
        do {
            let doc = try JSONValue.parse(try loader.data("decode-jupiter/ix.json"))
            let cases = try XCTUnwrap(doc["cases"]?.arrayValue)
            for item in cases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let ixValue = try XCTUnwrap(item["input"])
                let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
                let decoded = try registry.decode(ix)
                let record = try buildRecord(
                    id: "decode-jupiter/ix.json/\(name)",
                    section: "decodeJupiter",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                jupiterRecords.append(record)
                allRecords.append(record)
            }
        }
        XCTAssertEqual(jupiterRecords.count, 12)

        // 2a. Committed F-12 / DEC-MIRROR decode-percolator vectors (33 ix + 15 ven04 + 4 ven04 messages = 52 cases)
        try verifyManifest(family: "decode-percolator", loader: loader)
        do {
            let ixDoc = try JSONValue.parse(try loader.data("decode-percolator/ix.json"))
            let ixCases = try XCTUnwrap(ixDoc["cases"]?.arrayValue)
            for item in ixCases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let ixValue = try XCTUnwrap(item["input"])
                let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
                let ctx = try parseContext(item["context"])
                let decoded = try registry.decode(ix, context: ctx)
                let record = try buildRecord(
                    id: "decode-percolator/ix.json/\(name)",
                    section: "decodePercolator",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                percolatorRecords.append(record)
                allRecords.append(record)
            }

            let ven04Doc = try JSONValue.parse(try loader.data("decode-percolator/ven04.json"))
            let ven04Cases = try XCTUnwrap(ven04Doc["cases"]?.arrayValue)
            for item in ven04Cases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let ixValue = try XCTUnwrap(item["input"])
                let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
                let ctx = try parseContext(item["context"])
                let decoded = try registry.decode(ix, context: ctx)
                let record = try buildRecord(
                    id: "decode-percolator/ven04.json/\(name)",
                    section: "decodePercolator",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                percolatorRecords.append(record)
                allRecords.append(record)
            }

            let ven04Messages = try XCTUnwrap(ven04Doc["storedMessages"]?.arrayValue)
            for msg in ven04Messages {
                let name = try XCTUnwrap(msg["name"]?.stringValue)
                let encoding: StoredMessageEncoding = (msg["encoding"]?.stringValue == "compact") ? .compact : .borsh
                let wire = try ByteCodec.hexDecode(try XCTUnwrap(msg["compactHex"]?.stringValue))
                let resolved = try StoredMessages.decompile(wire, encoding: encoding)
                let ctx = try parseContext(msg["context"])
                let decoded = try registry.decodeAll(resolved, context: ctx)
                let record = try buildRecord(
                    id: "decode-percolator/ven04.json/msg/\(name)",
                    section: "decodePercolator",
                    resolved: resolved,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                percolatorRecords.append(record)
                allRecords.append(record)
            }
        }
        XCTAssertEqual(percolatorRecords.count, 52)

        // 2b. Committed VEN-07 decode-phoenix single (40), sequence (6), ven07 single (10) and ven07 messages (8) = 64 cases
        try verifyManifest(family: "decode-phoenix", loader: loader)
        do {
            let singleDoc = try JSONValue.parse(try loader.data("decode-phoenix/ix.json"))
            let singleCases = try XCTUnwrap(singleDoc["cases"]?.arrayValue)
            for item in singleCases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let ixValue = try XCTUnwrap(item["input"])
                let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
                let decoded = try PhoenixDecoder.decodeInstruction(ix)
                let record = try buildRecord(
                    id: "decode-phoenix/ix.json/\(name)",
                    section: "decodePhoenix",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                phoenixRecords.append(record)
                allRecords.append(record)
            }

            let seqDoc = try JSONValue.parse(try loader.data("decode-phoenix/withdraw-approval.json"))
            let seqCases = try XCTUnwrap(seqDoc["cases"]?.arrayValue)
            for item in seqCases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let ixs = try XCTUnwrap(item["inputs"]?.arrayValue).map { value in
                    try ContractJson.decode(Ix.self, shape: "Ix", from: value.jsonData())
                }
                let decoded = try registry.decodeAllWithPhoenix(ixs)
                XCTAssertEqual(try PhoenixDecoder.decodeInstructions(ixs), decoded, "Phoenix standalone vs registry parity: \(name)")
                XCTAssertEqual(try registry.decodeAll(ixs), decoded, "Registry decodeAll parity: \(name)")
                let record = try buildRecord(
                    id: "decode-phoenix/withdraw-approval.json/\(name)",
                    section: "decodePhoenix",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                phoenixRecords.append(record)
                allRecords.append(record)
            }

            let ven07Doc = try JSONValue.parse(try loader.data("decode-phoenix/ven07.json"))
            let ven07Cases = try XCTUnwrap(ven07Doc["cases"]?.arrayValue)
            for item in ven07Cases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let ixValue = try XCTUnwrap(item["input"])
                let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
                let decoded = try PhoenixDecoder.decodeInstruction(ix)
                let record = try buildRecord(
                    id: "decode-phoenix/ven07.json/\(name)",
                    section: "decodePhoenix",
                    resolved: nil,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                phoenixRecords.append(record)
                allRecords.append(record)
            }

            let ven07Messages = try XCTUnwrap(ven07Doc["storedMessages"]?.arrayValue)
            for msg in ven07Messages {
                let name = try XCTUnwrap(msg["name"]?.stringValue)
                let encoding: StoredMessageEncoding = (msg["encoding"]?.stringValue == "compact") ? .compact : .borsh
                let wire = try ByteCodec.hexDecode(try XCTUnwrap(msg["compactHex"]?.stringValue))
                let resolved = try StoredMessages.decompile(wire, encoding: encoding)
                let decoded = try registry.decodeAllWithPhoenix(resolved)
                XCTAssertEqual(try PhoenixDecoder.decodeInstructions(resolved), decoded, "Phoenix ven07 standalone vs registry parity: \(name)")
                XCTAssertEqual(try registry.decodeAll(resolved), decoded, "Phoenix ven07 decodeAll parity: \(name)")
                let record = try buildRecord(
                    id: "decode-phoenix/ven07.json/msg/\(name)",
                    section: "decodePhoenix",
                    resolved: resolved,
                    actions: decoded.actions,
                    flags: decoded.flags
                )
                phoenixRecords.append(record)
                allRecords.append(record)
            }
        }
        XCTAssertEqual(phoenixRecords.count, 64)

        // 3. Committed F-03 squads/message.json stored-message vectors (5 cases x 2 encodings = 10 cases)
        try verifyManifest(family: "squads", loader: loader)
        do {
            let doc = try JSONValue.parse(try loader.data("squads/message.json"))
            let cases = try XCTUnwrap(doc["cases"]?.arrayValue)
            for item in cases {
                let name = try XCTUnwrap(item["name"]?.stringValue)
                let tables = try parseTables(item["input"]?["lookupTables"]?.arrayValue ?? [])
                let expected = try XCTUnwrap(item["expected"])
                let encodings: [(String, StoredMessageEncoding, String)] = [
                    ("borsh", .borsh, "storedBorshHex"),
                    ("compact", .compact, "compactHex"),
                ]
                for (encodingName, encoding, hexField) in encodings {
                    let wire = try ByteCodec.hexDecode(try XCTUnwrap(expected[hexField]?.stringValue))
                    let resolved = try StoredMessages.decompile(wire, lookupTables: tables, encoding: encoding)
                    let decoded = try registry.decodeAll(resolved)
                    let record = try buildRecord(
                        id: "squads/message.json/\(name)/\(encodingName)",
                        section: "squadsMessages",
                        resolved: resolved,
                        actions: decoded.actions,
                        flags: decoded.flags
                    )
                    squadsRecords.append(record)
                    allRecords.append(record)
                }
            }
        }
        XCTAssertEqual(squadsRecords.count, 10)

        // 4. Generated Squads stored messages (500 baseline + 50 FIX-DIV divergence-closure cases = 550)
        let (corpusData, tsHashesData) = try loadCorpusAndTsHashes(root: root)
        let corpus = try JSONValue.parse(corpusData)
        XCTAssertEqual(corpus["format"]?.stringValue, "opensquadron-diff-corpus-v1")
        let corpusCases = try XCTUnwrap(corpus["cases"]?.arrayValue)
        XCTAssertEqual(corpusCases.count, 550, "Expected 550 generated messages")

        for item in corpusCases {
            let id = try XCTUnwrap(item["id"]?.stringValue)
            let encodingName = try XCTUnwrap(item["encoding"]?.stringValue)
            let encoding: StoredMessageEncoding
            switch encodingName {
            case "borsh": encoding = .borsh
            case "compact": encoding = .compact
            default:
                return XCTFail("Unsupported encoding \(encodingName) in \(id)")
            }
            let wire = try ByteCodec.hexDecode(try XCTUnwrap(item["messageHex"]?.stringValue))
            let tables = try parseTables(item["lookupTables"]?.arrayValue ?? [])

            if item["expectDecompileError"]?.boolValue == true {
                var rejected = false
                do {
                    _ = try StoredMessages.decompile(wire, lookupTables: tables, encoding: encoding)
                } catch {
                    rejected = true
                }
                XCTAssertTrue(rejected, "Expected StoredMessages.decompile to reject \(id)")
                let record: JSONValue = .object([
                    "id": .string(id),
                    "section": .string("generatedMessages"),
                    "decompileRejected": .bool(true),
                    "actions": .array([]),
                    "flags": .array([]),
                    "descriptions": .array([]),
                ])
                generatedRecords.append(record)
                allRecords.append(record)
                continue
            }

            let ctx = try parseContext(item["context"])
            let resolved = try StoredMessages.decompile(wire, lookupTables: tables, encoding: encoding)
            let decoded = try registry.decodeAll(resolved, context: ctx)
            let record = try buildRecord(
                id: id,
                section: "generatedMessages",
                resolved: resolved,
                actions: decoded.actions,
                flags: decoded.flags
            )
            generatedRecords.append(record)
            allRecords.append(record)
        }
        XCTAssertEqual(generatedRecords.count, 550)
        XCTAssertEqual(allRecords.count, 783)

        func summarize(_ list: [JSONValue]) -> (sha: String, byId: [String: String], recordById: [String: JSONValue]) {
            let sha = sha256Hex(canonicalJson(.array(list)))
            var byId: [String: String] = [:]
            var recordById: [String: JSONValue] = [:]
            byId.reserveCapacity(list.count)
            recordById.reserveCapacity(list.count)
            for rec in list {
                let id = rec["id"]?.stringValue ?? ""
                byId[id] = sha256Hex(canonicalJson(rec))
                recordById[id] = rec
            }
            return (sha, byId, recordById)
        }

        let coreSummary = summarize(coreRecords)
        let jupiterSummary = summarize(jupiterRecords)
        let percolatorSummary = summarize(percolatorRecords)
        let phoenixSummary = summarize(phoenixRecords)
        let squadsSummary = summarize(squadsRecords)
        let generatedSummary = summarize(generatedRecords)
        let overallSha = sha256Hex(canonicalJson(.array(allRecords)))

        // Compare directly against TypeScript's committed hash manifest
        let tsManifest = try JSONValue.parse(tsHashesData)
        let tsSections = try XCTUnwrap(tsManifest["sections"]?.objectValue)
        let tsOverallSha = try XCTUnwrap(tsManifest["overallSha256"]?.stringValue)

        let actualBySection: [(String, [String: String], [String: JSONValue])] = [
            ("decodeCore", coreSummary.byId, coreSummary.recordById),
            ("decodeJupiter", jupiterSummary.byId, jupiterSummary.recordById),
            ("decodePercolator", percolatorSummary.byId, percolatorSummary.recordById),
            ("decodePhoenix", phoenixSummary.byId, phoenixSummary.recordById),
            ("squadsMessages", squadsSummary.byId, squadsSummary.recordById),
            ("generatedMessages", generatedSummary.byId, generatedSummary.recordById),
        ]

        var mismatches: [String] = []
        var mismatchDiagnostics: [String] = []
        for (sectionName, swiftCases, swiftRecordsById) in actualBySection {
            let tsCases = try XCTUnwrap(tsSections[sectionName]?["caseHashes"]?.objectValue)
            let ids = Set(tsCases.keys).union(swiftCases.keys).sorted()
            for id in ids {
                let tsHash = tsCases[id]?.stringValue ?? "<missing>"
                let swiftHash = swiftCases[id] ?? "<missing>"
                if tsHash != swiftHash {
                    mismatches.append("\(sectionName)/\(id): ts=\(tsHash) swift=\(swiftHash)")
                    if mismatchDiagnostics.count < 20, let rec = swiftRecordsById[id] {
                        let actions = rec["actions"].map { canonicalJson($0) } ?? "[]"
                        let flags = rec["flags"].map { canonicalJson($0) } ?? "[]"
                        let descs = rec["descriptions"].map { canonicalJson($0) } ?? "[]"
                        mismatchDiagnostics.append(
                            "  MISMATCH \(sectionName)/\(id) actions=\(String(actions.prefix(240))) flags=\(String(flags.prefix(200))) descs=\(String(descs.prefix(200)))"
                        )
                    }
                }
            }
        }

        print(
            "QA02B-SWIFT-DIFF cases=\(allRecords.count) overallSha256=\(overallSha) "
                + "decodeCore=\(coreSummary.sha) decodeJupiter=\(jupiterSummary.sha) "
                + "decodePercolator=\(percolatorSummary.sha) decodePhoenix=\(phoenixSummary.sha) "
                + "squadsMessages=\(squadsSummary.sha) generatedMessages=\(generatedSummary.sha) "
                + "mismatches=\(mismatches.count)"
        )
        for line in mismatchDiagnostics {
            print(line)
        }
        fflush(stdout)

        XCTAssertTrue(
            mismatches.isEmpty,
            "Differential decode mismatches (\(mismatches.count) total, first 10): \(mismatches.prefix(10).joined(separator: "; "))"
        )
        XCTAssertEqual(overallSha, tsOverallSha, "Overall canonical JSON SHA-256 mismatch")
    }
}
