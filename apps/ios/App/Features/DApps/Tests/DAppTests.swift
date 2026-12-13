import ChainCore
@testable import OpenSquadron
import WebKit
import XCTest

final class DAppTests: XCTestCase {
    private let multisig = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    private let vault = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE"
    private let recipient = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"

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

}

private final class PageLoaded: NSObject, WKNavigationDelegate {
    let loaded = XCTestExpectation(description: "Local WebKit page loaded")
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded.fulfill() }
}
