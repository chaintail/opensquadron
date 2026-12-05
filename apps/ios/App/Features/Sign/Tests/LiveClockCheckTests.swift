import ChainCore
@testable import OpenSquadron
import XCTest

/// Opt-in live check of two-endpoint Clock sysvar agreement against the two default mainnet
/// endpoints (`IOS_LIVE_CLOCK_CHECK=1` or `IOS_LIVE_RPC_CHECK=1`; skipped in every offline run,
/// read-only, no key, at most 10 requests per endpoint).
final class LiveClockCheckTests: XCTestCase {
    func testLiveDefaultEndpointsClockAgreementFiveReads() async throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipUnless(
            env["IOS_LIVE_CLOCK_CHECK"] == "1" || env["IOS_LIVE_RPC_CHECK"] == "1",
            "Skipped during offline test runs (set IOS_LIVE_CLOCK_CHECK=1 to run against live mainnet defaults)."
        )

        let defaults = AppSettings()
        let primary = defaults.primaryEndpoint
        let secondary = try XCTUnwrap(defaults.secondaryEndpoint, "Default settings must expose a secondary RPC endpoint")
        XCTAssertFalse(SettingsProbe.sameProvider(primary, secondary))

        let transport = try InspectingReadOnlyClockTransport(maxPerEndpoint: 10)
        let rpc = try SolanaRpcClient(
            endpoint: primary,
            verificationEndpoint: secondary,
            transport: transport,
            defaultCommitment: .confirmed
        )

        var slotGaps: [UInt64] = []
        var contextSlotGaps: [UInt64] = []
        var secondsGaps: [Int64] = []

        for run in 1...5 {
            transport.resetRound()
            let result = try await rpc.readClock(commitment: .confirmed)
            XCTAssertTrue(result.read.match, "Run \(run): Clock agreement must hold across the two default endpoints")
            let agreed = try XCTUnwrap(result.clock, "Run \(run): expected agreed RpcClock")
            XCTAssertEqual(result.read.endpoints, [primary, secondary])
            XCTAssertEqual(result.read.slots.count, 2)

            let captured = transport.capturedRound()
            XCTAssertEqual(captured.count, 2, "Run \(run): expected exactly one request per endpoint")
            let rawPrimary = captured[0].account
            let rawSecondary = captured[1].account
            let parsedPrimary = try XCTUnwrap(ClockAgreement.clockOf(rawPrimary), "Run \(run): primary Clock parse failed")
            let parsedSecondary = try XCTUnwrap(ClockAgreement.clockOf(rawSecondary), "Run \(run): secondary Clock parse failed")
            XCTAssertEqual(clockAgreement(rawPrimary, rawSecondary), agreed)

            let slotGap = parsedPrimary.slot >= parsedSecondary.slot
                ? parsedPrimary.slot - parsedSecondary.slot
                : parsedSecondary.slot - parsedPrimary.slot
            let ctxSlotGap = result.read.slots[0] >= result.read.slots[1]
                ? result.read.slots[0] - result.read.slots[1]
                : result.read.slots[1] - result.read.slots[0]
            let secGap = parsedPrimary.unixTimestamp >= parsedSecondary.unixTimestamp
                ? parsedPrimary.unixTimestamp - parsedSecondary.unixTimestamp
                : parsedSecondary.unixTimestamp - parsedPrimary.unixTimestamp

            XCTAssertLessThanOrEqual(slotGap, ClockAgreement.maxSlotGap)
            XCTAssertLessThanOrEqual(ctxSlotGap, ClockAgreement.maxSlotGap)
            XCTAssertLessThanOrEqual(secGap, ClockAgreement.maxClockSecondsGap)

            slotGaps.append(slotGap)
            contextSlotGaps.append(ctxSlotGap)
            secondsGaps.append(secGap)

            print(
                "LIVE-CLOCK-RUN \(run)/5 agree=true "
                + "primarySlot=\(parsedPrimary.slot) secondarySlot=\(parsedSecondary.slot) slotGap=\(slotGap) "
                + "ctxSlotGap=\(ctxSlotGap) "
                + "primaryTs=\(parsedPrimary.unixTimestamp) secondaryTs=\(parsedSecondary.unixTimestamp) secGap=\(secGap) "
                + "agreedSlot=\(agreed.slot) agreedTs=\(agreed.unixTimestamp)"
            )
        }

        let counts = transport.counts()
        for (host, count) in counts {
            XCTAssertLessThanOrEqual(count, 10, "Exceeded 10 requests on \(host)")
            XCTAssertEqual(count, 5, "Expected exactly 5 requests on \(host)")
        }
        print(
            "LIVE-CLOCK-CHECK PASS runs=5 "
            + "slotGaps=\(slotGaps) maxSlotGap=\(slotGaps.max() ?? 0) "
            + "ctxSlotGaps=\(contextSlotGaps) maxCtxSlotGap=\(contextSlotGaps.max() ?? 0) "
            + "secGaps=\(secondsGaps) maxSecGap=\(secondsGaps.max() ?? 0) "
            + "counts=\(counts)"
        )
    }

    private final class InspectingReadOnlyClockTransport: RpcTransport, @unchecked Sendable {
        struct Capture {
            let host: String
            let contextSlot: UInt64
            let account: RpcAccountInfo?
        }

        private let lock = NSLock()
        private let maxPerEndpoint: Int
        private let inner: URLSessionRpcTransport
        private var countsByHost: [String: Int] = [:]
        private var roundCaptures: [Capture] = []

        init(maxPerEndpoint: Int = 10) throws {
            self.maxPerEndpoint = maxPerEndpoint
            self.inner = try URLSessionRpcTransport(timeoutInterval: 15)
        }

        func resetRound() {
            lock.withLock { roundCaptures.removeAll() }
        }

        func capturedRound() -> [Capture] {
            lock.withLock { roundCaptures }
        }

        func counts() -> [String: Int] {
            lock.withLock { countsByHost }
        }

        func post(endpoint: URL, body: Data) async throws -> Data {
            let parsed = try StrictJSON.parse(body)
            let method = parsed.objectValue?["method"]?.stringValue ?? "unknown"
            guard method == "getMultipleAccounts" else {
                throw RpcError.invalidArgument("Live clock check refused RPC method: \(method)")
            }
            let host = endpoint.host ?? endpoint.absoluteString
            let count: Int = lock.withLock {
                let next = (countsByHost[host] ?? 0) + 1
                countsByHost[host] = next
                return next
            }
            guard count <= maxPerEndpoint else {
                throw RpcError.invalidArgument("Exceeded \(maxPerEndpoint) requests for \(host)")
            }

            let responseData = try await inner.post(endpoint: endpoint, body: body)
            if let envelope = try? StrictJSON.parse(responseData).objectValue,
               let result = envelope["result"]?.objectValue,
               let ctxSlotLex = result["context"]?.objectValue?["slot"]?.numberLexeme,
               let ctxSlot = UInt64(ctxSlotLex),
               let firstRow = result["value"]?.arrayValue?.first
            {
                let account: RpcAccountInfo?
                if let obj = firstRow.objectValue,
                   let dataArr = obj["data"]?.arrayValue,
                   dataArr.count == 2,
                   let b64 = dataArr[0].stringValue,
                   let owner = obj["owner"]?.stringValue,
                   let lamports = obj["lamports"]?.numberLexeme,
                   let executable = obj["executable"]?.boolValue
                {
                    account = RpcAccountInfo(
                        address: ClockAgreement.clockSysvar,
                        owner: owner,
                        lamports: lamports,
                        executable: executable,
                        dataB64: b64,
                        slot: ctxSlot
                    )
                } else {
                    account = nil
                }
                lock.withLock {
                    roundCaptures.append(Capture(host: host, contextSlot: ctxSlot, account: account))
                }
            }
            return responseData
        }
    }
}
