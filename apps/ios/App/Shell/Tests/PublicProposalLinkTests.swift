@testable import OpenSquadron
import XCTest

final class PublicProposalLinkTests: XCTestCase {
    private let multisig = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a"

    func testPublicCanonicalRoundTrips() throws {
        for index in ["1", "6", "18446744073709551615"] {
            let link = try XCTUnwrap(PublicProposalLink(multisig: multisig, index: index))
            XCTAssertEqual(link.url.absoluteString, "https://app.opensquadron.com/s/\(multisig)/proposals/\(index)")
            for prefix in ["https://app.opensquadron.com/s/", "opensquadron://s/"] {
                for word in ["p", "proposals"] {
                    let spelling = "\(prefix)\(multisig)/\(word)/\(index)"
                    XCTAssertEqual(PublicProposalLink(spelling), link)
                }
            }
        }
    }

    func testRejectLookalikesAndExtraData() {
        let prefix = "https://app.opensquadron.com"
        let path = "/s/\(multisig)/proposals/"
        let valid = prefix + path + "6"
        for host in [
            "http://app.opensquadron.com", "https://opensquadron.com", "https://app.opensquadron.com.",
            "https://app.opensquadron.com:443", "https://user@app.opensquadron.com",
            "https://app.opensquadron.com@elsewhere.example", "https://app.opensquadron.com.elsewhere.example",
            "https://app%2Eopensquadron.com", "opensquadron://wallet", "https://devnet.app.opensquadron.com"
        ] {
            XCTAssertNil(PublicProposalLink(host + path + "6"), host)
        }
        for index in ["", "0", "+1", "02", "-1", " 3", "٤", "1.0", "%31", "/2", "1/",
                      "18446744073709551616", "2%2F3", "2/approve", "1\n", "1?", "1#", "1?network=devnet"] {
            XCTAssertNil(PublicProposalLink(prefix + path + index), index)
        }
        for address in ["", "AbC", multisig + "A", "%" + multisig, multisig + "/", "/" + multisig, "a/../" + multisig] {
            XCTAssertNil(PublicProposalLink(valid.replacingOccurrences(of: multisig, with: address)), address)
        }
        XCTAssertNil(PublicProposalLink(valid + "#sign"))
        XCTAssertNil(PublicProposalLink("opensquadron://s/\(multisig)/p/6?wallet=other"))
    }

    @MainActor
    func testActivityWaitsForUnlockAndConsumesOnce() throws {
        let link = try XCTUnwrap(PublicProposalLink(multisig: multisig, index: "6"))
        let layout = ShellLayout(features: [ProposalsFeature(), ProposalDetailFeature()], webHost: ShellRegistry.webHost)
        let nav = ShellNavigator(layout: layout)
        let activity = NSUserActivity(activityType: NSUserActivityTypeBrowsingWeb)
        activity.webpageURL = URL(string: "https://app.opensquadron.com/s/\(multisig)/p/6")
        XCTAssertTrue(ShellView.continueReview(activity, navigator: nav, foreground: false))
        nav.resumeLink(foreground: false)
        XCTAssertTrue(nav.paths.isEmpty)
        nav.resumeLink(foreground: true)
        XCTAssertEqual(nav.paths["proposals"]?.map(\.id), ["proposal/\(multisig)/6"])
        nav.back()
        nav.resumeLink(foreground: true)
        XCTAssertEqual(nav.paths["proposals"]?.count, 0)
        let wrong = NSUserActivity(activityType: "com.example.invalid")
        wrong.webpageURL = link.url
        XCTAssertFalse(ShellView.continueReview(wrong, navigator: nav, foreground: true))
        activity.webpageURL = URL(string: link.url.absoluteString + "?index=72")
        XCTAssertFalse(ShellView.continueReview(activity, navigator: nav, foreground: true))
        XCTAssertEqual(nav.paths["proposals"]?.count, 0)
    }
}
