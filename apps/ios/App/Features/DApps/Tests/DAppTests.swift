import ChainCore
@testable import OpenSquadron
import WebKit
import XCTest

final class DAppTests: XCTestCase {
    private let multisig = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    private let vault = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE"
    private let recipient = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"

    func testBrowserUsesOnlyTheLocallyDerivedVault() throws {
        let account = try BrowserVault(multisig: multisig, index: 0, candidate: vault)
        XCTAssertEqual(account.address, vault)
        for wrong in [-1, 1, 256] {
            XCTAssertThrowsError(try BrowserVault(multisig: multisig, index: Int64(wrong), candidate: vault))
        }
        XCTAssertThrowsError(try BrowserVault(multisig: multisig, index: 0, candidate: recipient))
    }

    func testCanonicalAddressAndMainFrameIdentity() throws {
        let url = try BrowserAddress.resolve("  EXAMPLE.org:443/vault?q=1  ")
        let frame = try BrowserAddress.resolve("https://example.org/page")
        XCTAssertEqual(try BrowserAddress.checkedOrigin(top: url, frame: frame, scheme: "https", host: "example.org", port: 0, mainFrame: true), "https://example.org")
        var credentialed = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        credentialed.user = "name"
        XCTAssertNil(BrowserAddress.origin(credentialed.url))
        credentialed.password = "example"
        XCTAssertNil(BrowserAddress.origin(credentialed.url))
        for wrong in ["http://example.org", "file:///test", "//example.org",
                      "https://example.org:9443", "http://127.0.0.1", "https://127.0.0.1", "localhost", "lab.local",
                      "https://bad_host.example", "https://-bad.example", "https://xn--test.example", "bad host.com",
                      "bad\nhost.com", "opensquadron://s/anything", "javascript:abc", "https://127.1", "https://[::1]"] {
            XCTAssertThrowsError(try BrowserAddress.resolve(wrong), wrong)
        }
        XCTAssertThrowsError(try BrowserAddress.checkedOrigin(top: url, frame: frame, scheme: "https", host: "example.org", port: 443, mainFrame: false))
        XCTAssertThrowsError(try BrowserAddress.checkedOrigin(top: url, frame: URL(string: "https://site.org"), scheme: "https", host: "example.org", port: 443, mainFrame: true))
        XCTAssertThrowsError(try BrowserAddress.checkedOrigin(top: url, frame: frame, scheme: "https", host: "site.org", port: 443, mainFrame: true))
        XCTAssertThrowsError(try BrowserAddress.checkedOrigin(top: url, frame: frame, scheme: "http", host: "example.org", port: 443, mainFrame: true))
    }

    func testOnlyMatchingSessionPageAndVaultCanPropose() throws {
        let id = UUID()
        let origin = "https://vault.example.org"
        let grant = BrowserGrant(page: id, origin: origin, vault: vault)
        let request = try BrowserRequest.read(#"{"action":"propose","session":"\#(grant.session.uuidString)","chain":"solana:mainnet","account":"\#(vault)","transaction":"AQID"}"#)
        XCTAssertTrue(grant.matches(request, page: id, origin: origin))
        XCTAssertFalse(grant.matches(request, page: UUID(), origin: origin))
        XCTAssertFalse(grant.matches(request, page: id, origin: "https://other.example.org"))
        XCTAssertFalse(BrowserGrant(page: id, origin: origin, vault: vault).matches(request, page: id, origin: origin))
        let wrong = BrowserRequest(action: .propose, session: grant.session.uuidString, chain: request.chain, account: recipient, transaction: request.transaction)
        XCTAssertFalse(grant.matches(wrong, page: id, origin: origin))
    }

    func testOnlySupportedMessagesReachReview() throws {
        XCTAssertEqual(try BrowserRequest.read(#"{"action":"connect"}"#).action, .connect)
        for bad in [#"{"action":"signMessage"}"#, #"{"action":"disconnect"}"#, #"{"action":"signAndSend"}"#,
                    #"{"action":"connect","action":"connect"}"#, #"{"action":"connect","session":null}"#,
                    #"{"action":"connect","request":"sign"}"#, #"{"action":"connect","amount":10}"#,
                    #"{"action":"connect","account":"vault"}"#, #"{"action":"propose","chain":"solana:devnet"}"#,
                    #"{"action":"propose","chain":"solana:mainnet","transaction":"AQID"}"#, String(repeating: "a", count: 2400)] {
            XCTAssertThrowsError(try BrowserRequest.read(bad))
        }
    }

    /// Solana SDK versioned/legacy envelopes, one unsigned transfer of 250,000 lamports.
    private func transfer(v0: Bool) throws -> Data {
        var wire = Data([1]) + Data(repeating: 0, count: 64)
        if v0 { wire.append(128) }
        wire.append(contentsOf: [1, 0, 1, 3])
        wire.append(try Base58.decodePublicKey(vault))
        wire.append(try Base58.decodePublicKey(recipient))
        wire.append(Data(repeating: 0, count: 32))
        wire.append(try Base58.decodePublicKey(multisig))
        wire.append(contentsOf: [1, 2, 2, 0, 1, 12, 2, 0, 0, 0, 144, 208, 3, 0, 0, 0, 0, 0])
        if v0 { wire.append(0) }
        return wire
    }

    func testLegacyAndV0KeepTheExactVaultAndTransferBytes() throws {
        for v0 in [false, true] {
            let bytes = try transfer(v0: v0)
            let instructions = try BrowserTransaction.instructions(bytes.base64EncodedString(), vault: vault)
            XCTAssertEqual(instructions.count, 1)
            XCTAssertEqual(instructions[0].programId, SquadsPda.systemProgramId)
            XCTAssertEqual(instructions[0].accounts, [
                ResolvedAccountMeta(pubkey: vault, isSigner: true, isWritable: true),
                ResolvedAccountMeta(pubkey: recipient, isSigner: false, isWritable: true)
            ])
            XCTAssertEqual(instructions[0].dataHex, "0200000090d0030000000000")
            XCTAssertThrowsError(try BrowserTransaction.instructions(bytes.base64EncodedString(), vault: recipient))
        }
    }

    func testMalformedWireNeverBecomesASignatureRequest() throws {
        let wire = try transfer(v0: true)
        for length in 0..<wire.count {
            XCTAssertThrowsError(try BrowserTransaction.instructions(wire.prefix(length).base64EncodedString(), vault: vault))
        }
        for (index, byte) in [(0, 2), (1, 1), (65, 129), (66, 2), (67, 1), (68, 3), (69, 99),
                              (wire.count - 1, 1), (wire.count - 18, 7), (wire.count - 15, 9)] {
            var changed = wire
            changed[index] = UInt8(byte)
            XCTAssertThrowsError(try BrowserTransaction.instructions(changed.base64EncodedString(), vault: vault), "byte \(index)")
        }
        var duplicate = wire
        duplicate.replaceSubrange(102..<134, with: wire[70..<102])
        let aliases = Data([129, 0]) + wire.dropFirst()
        for invalid in [wire + Data([1]), duplicate, aliases, Data(repeating: 0, count: 1233)] {
            XCTAssertThrowsError(try BrowserTransaction.instructions(invalid.base64EncodedString(), vault: vault))
        }
        XCTAssertThrowsError(try BrowserTransaction.instructions(wire.base64EncodedString() + "\n", vault: vault))
    }

    @MainActor func testBundledBrowserUsesEphemeralStorageAndTheRealWebKitWallet() async throws {
        XCTAssertNotNil(BrowserSession.walletSource)
        let url = try BrowserAddress.resolve("https://example.org")
        let vault = try BrowserVault(multisig: multisig, index: 0, candidate: vault)
        let scope = BrowserScope(site: url, vault: vault, target: TreasuryTarget(multisig, settings: SettingsStore.shared.settings), mode: .none)
        let browser = BrowserSession(scope: scope)
        let view = browser.view
        XCTAssertFalse(view.configuration.websiteDataStore.isPersistent)
        XCTAssertFalse(view.configuration.preferences.javaScriptCanOpenWindowsAutomatically)
        let delegate = PageLoaded()
        view.navigationDelegate = delegate
        defer { view.navigationDelegate = nil }
        view.loadHTMLString("<html><body>Local site</body></html>", baseURL: url)
        await fulfillment(of: [delegate.loaded], timeout: 12)
        // WKWebView runs the exact application document-start script. Silent connection never
        // reaches the unconfigured native host and exposes no accounts to the test page.
        let result = try await view.callAsyncJavaScript("""
            let registered = null;
            window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", {
                detail: { register(wallet) { registered = wallet; } }
            }));
            if (!registered) return "missing";
            const reply = await registered.features["standard:connect"].connect({ silent: true });
            return registered.name + " " + reply.accounts.length;
            """, arguments: [:], in: nil, contentWorld: .page)
        XCTAssertEqual(result as? String, "OpenSquadron 0")
    }
}

private final class PageLoaded: NSObject, WKNavigationDelegate {
    let loaded = XCTestExpectation(description: "Local WebKit page loaded")
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded.fulfill() }
}
