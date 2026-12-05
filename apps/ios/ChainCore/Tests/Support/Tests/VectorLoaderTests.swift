import ChainCoreTestSupport
import Foundation
import XCTest

final class VectorLoaderTests: XCTestCase {
    private struct NamedCase: Decodable {
        let name: String
    }

    private struct Document: Decodable {
        let format: String
        let cases: [NamedCase]
    }

    private struct PdaDocument: Decodable {
        struct Case: Decodable {
            struct Expected: Decodable {
                let address: String
                let bump: UInt8
            }
            let name: String
            let expected: Expected
        }
        let cases: [Case]
    }

    func testLoadsCommittedPdaVector() throws {
        let loader = try VectorLoader()
        let document = try loader.decode("squads/pda.json", as: PdaDocument.self)
        let config = try XCTUnwrap(document.cases.first { $0.name == "program_config" })
        XCTAssertEqual(config.expected.address, "BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr")
        XCTAssertEqual(config.expected.bump, 255)
        let bytes = try Data(contentsOf: loader.vectorRoot.appendingPathComponent("squads/pda.json"))
        XCTAssertEqual(try loader.data("squads/pda.json"), bytes)
    }

    func testLoadsEveryCommittedVectorFile() throws {
        let loader = try VectorLoader()
        let entries = try XCTUnwrap(FileManager.default.enumerator(
            at: loader.vectorRoot, includingPropertiesForKeys: nil
        ))
        var count = 0
        for case let file as URL in entries where file.pathExtension == "json" && file.lastPathComponent != "manifest.json" {
            let path = String(file.path.dropFirst(loader.vectorRoot.path.count + 1))
            let document = try loader.decode(path, as: Document.self)
            XCTAssertTrue(["vectors-v1", "vectors-decode-v1", "vectors-decode-sequence-v1"].contains(document.format), path)
            XCTAssertFalse(document.cases.isEmpty, path)
            XCTAssertTrue(document.cases.allSatisfy { !$0.name.isEmpty }, path)
            count += 1
        }
        XCTAssertGreaterThan(count, 0)
    }

    func testRejectsInvalidPathsAndMissingFiles() throws {
        let loader = try VectorLoader()
        for path in ["", "/squads/pda.json", "../pda.json", "squads/../pda.json", "squads//pda.json", "./squads/pda.json", "squads\\pda.json", "squads/pda.txt"] {
            XCTAssertThrowsError(try loader.data(path), path) { error in
                guard case VectorLoader.LoadError.invalidPath = error else {
                    return XCTFail("Expected invalidPath for \(path), got \(error)")
                }
            }
        }
        XCTAssertThrowsError(try loader.data("squads/absent.json"))
    }

    func testExactStringsAndDecodeErrorsAndSymlinkEscape() throws {
        let fm = FileManager.default
        let repository = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: repository, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: repository) }
        let vectors = repository.appendingPathComponent("packages/vectors/out", isDirectory: true)
        try fm.createDirectory(at: vectors, withIntermediateDirectories: true)
        let file = vectors.appendingPathComponent("exact.json")
        try Data(#"{"amount":"18446744073709551615","price":"0.000000000000000001"}"#.utf8).write(to: file)
        struct ExactStrings: Decodable { let amount: String; let price: String }
        let loader = try VectorLoader(repositoryRoot: repository)
        let decoded = try loader.decode("exact.json", as: ExactStrings.self)
        XCTAssertEqual(decoded.amount, "18446744073709551615")
        XCTAssertEqual(decoded.price, "0.000000000000000001")
        try Data("{".utf8).write(to: file)
        XCTAssertThrowsError(try loader.decode("exact.json", as: ExactStrings.self))
        let outside = repository.appendingPathComponent("outside.json")
        try Data("{}".utf8).write(to: outside)
        try fm.createSymbolicLink(at: vectors.appendingPathComponent("escape.json"), withDestinationURL: outside)
        XCTAssertThrowsError(try loader.data("escape.json")) { error in
            guard case VectorLoader.LoadError.invalidPath = error else {
                return XCTFail("Expected invalidPath, got \(error)")
            }
        }
    }

    func testMissingRepositoryFails() {
        let absent = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        XCTAssertThrowsError(try VectorLoader(repositoryRoot: absent))
    }
}
