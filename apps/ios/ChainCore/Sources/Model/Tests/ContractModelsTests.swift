import ChainCore
import Foundation
import XCTest

final class ContractModelsTests: XCTestCase {
    private static func coreFixturesDirectory() throws -> URL {
        if let path = ProcessInfo.processInfo.environment["OPENSQUADRON_REPO_ROOT"],
           !path.isEmpty, path.hasPrefix("/") {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
                .appendingPathComponent("packages/contracts/fixtures/core", isDirectory: true)
            if FileManager.default.fileExists(atPath: directory.appendingPathComponent("index.json").path) {
                return directory
            }
        }
        var candidate = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while candidate.path != "/" {
            let directory = candidate.appendingPathComponent("packages/contracts/fixtures/core", isDirectory: true)
            if FileManager.default.fileExists(atPath: directory.appendingPathComponent("index.json").path) {
                return directory
            }
            candidate.deleteLastPathComponent()
        }
        throw ContractModelError.invalidPath("packages/contracts/fixtures/core")
    }

    private func fixtureData(_ name: String) throws -> Data {
        let directory = try Self.coreFixturesDirectory()
        return try Data(contentsOf: directory.appendingPathComponent(name))
    }

    func testExactDecimalsAndUnsignedAmountsStayLossless() throws {
        let decimal = "-9007199254740993.123456789000000001"
        let raw = "18446744073709551615"
        let exact = try ContractJson.decode(Exact.self, shape: "Exact", from: "\"\(decimal)\"")
        let amount = try ContractJson.decode(U64.self, shape: "U64", from: "\"\(raw)\"")
        XCTAssertEqual(exact.value, decimal)
        XCTAssertEqual(amount.value, raw)
        XCTAssertEqual(try ContractJson.encodeToValue(exact), .string(decimal))
        XCTAssertEqual(try ContractJson.encodeToValue(amount), .string(raw))
        for invalid in ["1.2", "\"1e3\"", "\"01.2\"", "null", "\"12.3\\n\""] {
            XCTAssertThrowsError(try ContractJson.decode(Exact.self, shape: "Exact", from: invalid), invalid)
        }
        XCTAssertThrowsError(try U64("-1"))
        XCTAssertThrowsError(try U64("123\n"))
        XCTAssertThrowsError(try Exact("NaN"))
        XCTAssertThrowsError(try Exact("1.2\n"))
        XCTAssertNil(Exact(rawValue: "01.2"))
        XCTAssertEqual(try Exact(decimal), Exact(rawValue: decimal))
    }

    func testRequiredNullableAndOptionalFieldsRemainDistinct() throws {
        let snapshotData = try fixtureData("snapshot.json")
        guard case .object(let sourceObject) = try JSONValue.parse(snapshotData) else {
            return XCTFail("Expected object in snapshot.json")
        }
        let decoded = try ContractJson.decode(SquadronSnapshot.self, shape: "SquadronSnapshot", from: snapshotData)
        XCTAssertNil(decoded.configAuthority)
        guard case .object(let encodedSnapshot) = try ContractJson.encodeToValue(decoded) else {
            return XCTFail("Expected encoded object")
        }
        XCTAssertEqual(encodedSnapshot["configAuthority"], .null)

        var missingConfigAuthority = sourceObject
        missingConfigAuthority.removeValue(forKey: "configAuthority")
        XCTAssertThrowsError(
            try ContractJson.decode(
                SquadronSnapshot.self,
                shape: "SquadronSnapshot",
                from: JSONValue.object(missingConfigAuthority).jsonData()
            )
        )
        XCTAssertThrowsError(
            try ContractJson.makeDecoder().decode(
                SquadronSnapshot.self,
                from: JSONValue.object(missingConfigAuthority).jsonData()
            )
        )

        let positionsData = try fixtureData("positions.json")
        guard case .array(let positionsArray) = try JSONValue.parse(positionsData),
              case .some(.object(let lastPosition)) = positionsArray.last else {
            return XCTFail("Expected position objects in positions.json")
        }
        let result = try ContractJson.decode(
            PerpPosition.self,
            shape: "PerpPosition",
            from: JSONValue.object(lastPosition).jsonData()
        )
        XCTAssertNil(result.pending)
        guard case .object(let encodedPosition) = try ContractJson.encodeToValue(result) else {
            return XCTFail("Expected encoded position object")
        }
        XCTAssertNil(encodedPosition["pending"])

        var nullPending = lastPosition
        nullPending["pending"] = .null
        XCTAssertThrowsError(
            try ContractJson.decode(
                PerpPosition.self,
                shape: "PerpPosition",
                from: JSONValue.object(nullPending).jsonData()
            )
        )
        XCTAssertThrowsError(
            try ContractJson.makeDecoder().decode(
                PerpPosition.self,
                from: JSONValue.object(nullPending).jsonData()
            )
        )
    }

    func testVerifiedReadRequiresExactlyTwoEndpointsAndSafeIntegralSlots() throws {
        let proposalsData = try fixtureData("proposals.json")
        guard case .array(let proposalsArray) = try JSONValue.parse(proposalsData),
              case .some(.object(let firstProposal)) = proposalsArray.first,
              case .some(.object(let readObject)) = firstProposal["read"] else {
            return XCTFail("Expected read object in proposals.json")
        }
        let badEndpointLists: [[JSONValue]] = [
            [],
            [.string("https://rpc.example")],
            [.string("https://rpc-a.example"), .string("https://rpc-b.example"), .string("https://rpc-c.example")]
        ]
        for endpoints in badEndpointLists {
            var mutated = readObject
            mutated["endpoints"] = .array(endpoints)
            XCTAssertThrowsError(
                try ContractJson.decode(
                    VerifiedRead.self,
                    shape: "VerifiedRead",
                    from: JSONValue.object(mutated).jsonData()
                )
            )
        }

        guard case .object(let snapshotObject) = try JSONValue.parse(try fixtureData("snapshot.json")) else {
            return XCTFail("Expected object in snapshot.json")
        }
        for badSlot in [JSONValue.number("-1"), .string("1"), .number("9007199254740992"), .number("1.5")] {
            var mutated = snapshotObject
            mutated["slot"] = badSlot
            XCTAssertThrowsError(
                try ContractJson.decode(
                    SquadronSnapshot.self,
                    shape: "SquadronSnapshot",
                    from: JSONValue.object(mutated).jsonData()
                )
            )
        }
    }

    func testUriFormatValidationAndStrictJsonParsing() throws {
        let validOnboarding = #"{"txB64":"AQID","submitUrl":"https://api.example.com/submit"}"#
        let decoded = try ContractJson.decode(OnboardingBuild.self, shape: "OnboardingBuild", from: validOnboarding)
        XCTAssertEqual(decoded.submitUrl, "https://api.example.com/submit")

        for badUrl in ["/relative/path", "not a url", ""] {
            let payload = JSONValue.object(["txB64": .string("AQID"), "submitUrl": .string(badUrl)]).jsonData()
            XCTAssertThrowsError(
                try ContractJson.decode(OnboardingBuild.self, shape: "OnboardingBuild", from: payload),
                badUrl
            )
        }

        for malformed in ["", "01", "{,}", "{\"a\":1} trailing", "\"\u{0001}\"", "\"\\uD800\"", "\"\\uDC00\""] {
            XCTAssertThrowsError(try JSONValue.parse(malformed), malformed)
        }
        XCTAssertEqual(try JSONValue.parse("\"\\uD83D\\uDE00\""), .string("\u{1F600}"))
    }

    func testFixtureIndexAndUnknownFieldsFailClosed() throws {
        XCTAssertThrowsError(try CoreFixtureLoader(readText: { _ in "{}" }))
        let directory = try Self.coreFixturesDirectory()
        let loader = try CoreFixtureLoader(directory: directory)
        XCTAssertEqual(CoreFixtureLoader.entries.count, 4)
        let loaded = try loader.loadAll()
        XCTAssertEqual(loaded.proposals.count, 8)
        XCTAssertEqual(loaded.positions.count, 3)
        XCTAssertEqual(loaded.findings.count, 6)
        XCTAssertEqual(loaded.snapshot.threshold, 2)

        guard case .object(var snapshotObject) = try JSONValue.parse(try fixtureData("snapshot.json")) else {
            return XCTFail("Expected object in snapshot.json")
        }
        snapshotObject["unexpected"] = .bool(true)
        XCTAssertThrowsError(
            try ContractJson.decode(
                SquadronSnapshot.self,
                shape: "SquadronSnapshot",
                from: JSONValue.object(snapshotObject).jsonData()
            )
        )
    }
}
