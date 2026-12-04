import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class WordingRendererTests: XCTestCase {
    private let renderer = WordingRenderer()

    private func repositoryRoot() throws -> URL {
        let loader = try VectorLoader()
        return loader.vectorRoot
            .deletingLastPathComponent() // out
            .deletingLastPathComponent() // vectors
            .deletingLastPathComponent() // packages
    }

    private func loadSnapshots() throws -> [JSONValue] {
        let root = try repositoryRoot()
        let url = root.appendingPathComponent("packages/decode/src/words/words.test.ts.snapshot")
        let text = try String(contentsOf: url, encoding: .utf8)
        let regex = try NSRegularExpression(pattern: "= `\\n([\\s\\S]*?)\\n`;", options: [])
        let nsText = text as NSString
        let matches = regex.matches(in: text, options: [], range: NSRange(location: 0, length: nsText.length))
        return try matches.map { match in
            let body = nsText.substring(with: match.range(at: 1))
            return try JSONValue.parse(body)
        }
    }

    func testBundledWordingIsByteIdenticalToSharedTable() throws {
        let root = try repositoryRoot()
        let sharedURL = root.appendingPathComponent("packages/decode/src/words/wording.json")
        let sharedData = try Data(contentsOf: sharedURL)
        let bundledData = Data(WordingRenderer.bundledTableJSON.utf8)
        XCTAssertEqual(bundledData, sharedData, "Embedded wording.json drifted from packages/decode/src/words/wording.json")
        try ContractJson.validate(
            shape: "WordingTable",
            value: try ContractJson.encodeToValue(WordingRenderer.bundledTable)
        )
    }

    func testAllFixtureActionsRenderIdenticallyToTypeScriptSnapshot() throws {
        let root = try repositoryRoot()
        let proposalsURL = root.appendingPathComponent("packages/contracts/fixtures/core/proposals.json")
        let proposalsData = try Data(contentsOf: proposalsURL)
        let proposals = try ContractJson.decode([ProposalView].self, shape: "ProposalView[]", from: proposalsData)
        let actions = proposals.flatMap(\.actions)
        XCTAssertEqual(Set(actions.map(\.kind)).count, 14)

        let rendered = try actions.map { try renderer.describe($0) }
        let snapshots = try loadSnapshots()
        XCTAssertGreaterThanOrEqual(snapshots.count, 2)
        XCTAssertEqual(try ContractJson.encodeToValue(rendered), snapshots[0])
    }

    func testAllPushTypesRenderIdenticallyToTypeScriptSnapshot() throws {
        let out: [JSONValue] = try PushType.allCases.map { pushType in
            let withIndex = try renderer.describePush(pushType, index: "7", market: "SOL-PERP")
            let bare = try renderer.describePush(pushType)
            return .object([
                "withIndex": try ContractJson.encodeToValue(withIndex),
                "bare": try ContractJson.encodeToValue(bare),
            ])
        }
        let snapshots = try loadSnapshots()
        XCTAssertGreaterThanOrEqual(snapshots.count, 2)
        XCTAssertEqual(.array(out), snapshots[1])
    }

    func testMissingFieldsOmitLineAndSinglePassSubstitutionIsSafe() throws {
        let loader = try VectorLoader()
        let tokenDoc = try JSONValue.parse(try loader.data("decode-core/token.json"))
        let removeCase = try XCTUnwrap(
            tokenDoc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == "set_remove_mint_authority" })
        )
        let ixValue = try XCTUnwrap(removeCase["input"]?["instruction"])
        let ix = try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
        let decoded = try createDecoderRegistry().decode(ix)
        let rendered = try renderer.describe(try XCTUnwrap(decoded.actions.first))
        XCTAssertEqual(rendered.lines.count, 2)

        // Single-pass substitution must never re-expand {to} or interpret $9.
        let memoRendered = try renderer.describe(.memo(DecodedActionMemo(detail: "{to} $9")))
        XCTAssertEqual(memoRendered.lines, ["Note: {to} $9"])

        // Missing title field or unknown key throws.
        XCTAssertThrowsError(try renderer.render(key: "transfer", fields: [:])) { error in
            XCTAssertEqual(error as? DecodeError, .missingWordingField(key: "transfer"))
        }
        XCTAssertThrowsError(try renderer.render(key: "not.a.key", fields: [:])) { error in
            XCTAssertEqual(error as? DecodeError, .invalidWordingKey("not.a.key"))
        }

        // Unknown action display truncates dataHex to 64 chars + "..." while keeping raw dataHex intact.
        let longHex = String(repeating: "ab", count: 40)
        let rawAction = DecodedActionUnknown(
            programId: try Address(DecodePrograms.system),
            accounts: [],
            dataHex: longHex
        )
        let rawDesc = try renderer.describe(.unknown(rawAction))
        XCTAssertTrue(rawDesc.lines.contains("Data " + String(repeating: "ab", count: 32) + "..."))
        XCTAssertEqual(rawAction.dataHex.count, 80)
    }

    func testFullJupiterCloseOmitsSizeAndKeepsKeeperSettleNote() throws {
        let loader = try VectorLoader()
        let doc = try JSONValue.parse(try loader.data("decode-jupiter/ix.json"))
        let fullClose = try XCTUnwrap(doc["cases"]?.arrayValue?[1]["expected"])
        let action = try ContractJson.decode(DecodedAction.self, shape: "DecodedAction", from: fullClose.jsonData())
        let text = try renderer.describe(action)
        XCTAssertEqual(text.title, "Close a short SOL position on Jupiter")
        XCTAssertFalse(text.lines.contains(where: { $0.hasPrefix("Size ") }))
        XCTAssertTrue(text.lines.contains("Fills a moment after you run it, not in the same step."))
    }
}
