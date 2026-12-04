import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class CoreRuntimeTests: XCTestCase {
    private func repositoryRoot() throws -> URL {
        let loader = try VectorLoader()
        return loader.vectorRoot
            .deletingLastPathComponent() // out
            .deletingLastPathComponent() // vectors
            .deletingLastPathComponent() // packages
    }

    func testGateDecisionMatchesActiveRoute() throws {
        XCTAssertEqual(ChainCoreRoute.active, .embeddedJavaScriptCore)
        let root = try repositoryRoot()
        let gateFile = root.appendingPathComponent("proof/gates/js0.json")
        if FileManager.default.fileExists(atPath: gateFile.path) {
            let decision = try GateDecision.read(repositoryRoot: root)
            XCTAssertEqual(decision.gate, "G-JS0")
            XCTAssertEqual(decision.status, "pass")
            XCTAssertEqual(decision.route, ChainCoreRoute.embeddedJavaScriptCore.rawValue)
            XCTAssertEqual(decision.passed, decision.total)
            XCTAssertGreaterThanOrEqual(decision.total, 115)
            XCTAssertEqual(decision.selectedRoute, ChainCoreRoute.active)
        } else {
            // Partial gate rsync checkouts omit proof/gates/; verify file parsing via temporary file.
            let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
            defer { try? FileManager.default.removeItem(at: temp) }
            let json = #"{"gate":"G-JS0","status":"pass","route":"embedded-javascriptcore","total":115,"passed":115}"#
            try Data(json.utf8).write(to: temp)
            let decision = try GateDecision.read(from: temp)
            XCTAssertEqual(decision.selectedRoute, ChainCoreRoute.active)
        }
    }

    func testGateDecisionFallsBackToNativeSwiftOnFailure() throws {
        let failed = GateDecision(
            gate: "G-JS0",
            status: "fail",
            route: "native-swift",
            total: 115,
            passed: 114
        )
        XCTAssertEqual(failed.selectedRoute, .nativeSwift)

        let partial = GateDecision(
            gate: "G-JS0",
            status: "pass",
            route: "embedded-javascriptcore",
            total: 115,
            passed: 114
        )
        XCTAssertEqual(partial.selectedRoute, .nativeSwift)

        let empty = GateDecision(
            gate: "G-JS0",
            status: "pass",
            route: "embedded-javascriptcore",
            total: 0,
            passed: 0
        )
        XCTAssertEqual(empty.selectedRoute, .nativeSwift)
    }

    func testEmbeddedBundleDecompressesAndVerifiesIntegrity() throws {
        let source = try EmbeddedBundle.source()
        XCTAssertEqual(source.utf8.count, EmbeddedBundle.expectedByteCount)
        XCTAssertEqual(ByteCodec.sha256Hex(Data(source.utf8)), EmbeddedBundle.expectedSha256)
    }

    func testEmbeddedCoreEngineControlAndInvalidMethods() throws {
        let core = try EmbeddedCore.shared()
        let control = try core.invokeValue(method: "engineControl", input: .object([:]))
        XCTAssertEqual(control["ok"], .bool(true))
        XCTAssertEqual(control["bigInt"], .string("18446744073709551616"))
        XCTAssertEqual(control["uint8"], .number("255"))

        XCTAssertThrowsError(try core.invokeValue(method: "bad.method", input: .object([:])))
        XCTAssertThrowsError(try core.invokeValue(method: "nonExistentExport", input: .object([:])))
    }

    func testEmbeddedCoreHandlesConcurrentCalls() throws {
        let core = try EmbeddedCore.shared()
        let group = DispatchGroup()
        let lock = NSLock()
        var failures: [String] = []

        for _ in 0..<8 {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { group.leave() }
                do {
                    let result = try core.invokeValue(method: "engineControl", input: .object([:]))
                    if result["ok"] != .bool(true) {
                        lock.lock()
                        failures.append("engineControl not ok")
                        lock.unlock()
                    }
                } catch {
                    lock.lock()
                    failures.append(error.localizedDescription)
                    lock.unlock()
                }
            }
        }
        XCTAssertEqual(group.wait(timeout: .now() + 15), .success)
        XCTAssertTrue(failures.isEmpty, failures.joined(separator: "; "))
    }

    func testBase58AndByteCodecRoundTrips() throws {
        let systemProgram = "11111111111111111111111111111111"
        let zeroBytes = try Base58.decodePublicKey(systemProgram)
        XCTAssertEqual(zeroBytes, Data(repeating: 0, count: 32))
        XCTAssertEqual(Base58.encode(zeroBytes), systemProgram)

        let squadsProgram = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"
        let squadsBytes = try Base58.decodePublicKey(squadsProgram)
        XCTAssertEqual(squadsBytes.count, 32)
        XCTAssertEqual(Base58.encode(squadsBytes), squadsProgram)

        let sigBytes = Data(repeating: 9, count: 64)
        let sig = Base58.encode(sigBytes)
        XCTAssertEqual(try Base58.decodeSignature(sig), sigBytes)

        XCTAssertThrowsError(try Base58.decodePublicKey("0OIl"))
        XCTAssertThrowsError(try Base58.decodePublicKey("111"))
        XCTAssertThrowsError(try Base58.decodeSignature(squadsProgram))

        XCTAssertEqual(ByteCodec.hexEncode(Data([0x00, 0x0a, 0xff])), "000aff")
        XCTAssertEqual(try ByteCodec.hexDecode("000aFF"), Data([0x00, 0x0a, 0xff]))
        XCTAssertThrowsError(try ByteCodec.hexDecode("abc"))
        XCTAssertThrowsError(try ByteCodec.hexDecode("zz"))

        XCTAssertEqual(try ByteCodec.decodeCanonicalBase64("AQID"), Data([1, 2, 3]))
        XCTAssertThrowsError(try ByteCodec.decodeCanonicalBase64("AQ"))

        XCTAssertTrue(ByteCodec.isValidU64("0"))
        XCTAssertTrue(ByteCodec.isValidU64("18446744073709551615"))
        XCTAssertFalse(ByteCodec.isValidU64("18446744073709551616"))
        XCTAssertFalse(ByteCodec.isValidU64("01"))
        XCTAssertFalse(ByteCodec.isValidU64("-1"))

        XCTAssertTrue(ByteCodec.isValidI64("-1"))
        XCTAssertTrue(ByteCodec.isValidI64("-9223372036854775808"))
        XCTAssertTrue(ByteCodec.isValidI64("9223372036854775807"))
        XCTAssertFalse(ByteCodec.isValidI64("-0"))
    }

    func testStrictJSONPreservesExactU64AndSurrogatesAndRejectsDuplicates() throws {
        let json = #"{"b":true,"n":18446744073709551615,"s":"pay #42 \u2014 \uD83D\uDE80","z":null}"#
        let parsed = try StrictJSON.parse(json)
        XCTAssertEqual(parsed["b"], .bool(true))
        XCTAssertEqual(parsed["n"], .number("18446744073709551615"))
        XCTAssertEqual(parsed["s"], .string("pay #42 \u{2014} \u{1F680}"))
        XCTAssertEqual(parsed["z"], .null)

        let canonical = StrictJSON.stringify(parsed, sortedKeys: true)
        XCTAssertEqual(try StrictJSON.parse(canonical), parsed)

        XCTAssertThrowsError(try StrictJSON.parse(#"{"a":1,"a":2}"#))
        XCTAssertThrowsError(try StrictJSON.parse(#"{"a":01}"#))
        XCTAssertThrowsError(try StrictJSON.parse(#"{"a":1} trailing"#))
    }
}
