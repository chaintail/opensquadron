import ChainCore
@testable import OpenSquadron
import SwiftUI
import WebKit
import XCTest

/// Serve the two .example/.test endpoints in memory. Lookup data is a
/// serialized Solana SDK table and stays separate from the site's wire.
private actor BrowserRPC: RpcTransport {
    let base = SendRPC()
    private(set) var tableReaders = Set<String>()
    private var held = false
    private var disagree = false

    func hold(_ value: Bool) { held = value }
    func mismatch() { disagree = true }

    func post(endpoint: URL, body: Data) async throws -> Data {
        while held { try await Task.sleep(nanoseconds: 5_000_000) }
        let response = try await base.post(endpoint: endpoint, body: body)
        let input = try StrictJSON.parse(body)
        guard input["method"]?.stringValue == "getMultipleAccounts",
              let keys = input["params"]?.arrayValue?.first?.arrayValue,
              var outer = try StrictJSON.parse(response).objectValue,
              var result = outer["result"]?.objectValue,
              var rows = result["value"]?.arrayValue, rows.count == keys.count else { return response }
        for index in keys.indices {
            guard let address = keys[index].stringValue, let data = BrowserWire.tables[address] else { continue }
            tableReaders.insert(endpoint.absoluteString)
            if disagree && endpoint.host == "rpc.beta.test" { continue }
            rows[index] = .object([
                "lamports": .int(9_000_000), "owner": .string(LookupTables.programId),
                "executable": .bool(false), "data": .array([.string(data), .string("base64")])
            ])
        }
        result["value"] = .array(rows)
        outer["result"] = .object(result)
        return StrictJSON.encodeData(.object(outer), sortedKeys: false)
    }
}

@MainActor
final class BrowserFlowTests: XCTestCase {
    private let transport = BrowserRPC()
    private var scopeID = UUID()
    private var member: String? = SendFixture.creator
    private let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("browser-" + UUID().uuidString, isDirectory: true)
    private lazy var journal = CreationJournal(directory: directory)

    private var environment: CreationEnvironment {
        CreationEnvironment(scope: scopeID, multisig: SendFixture.multisig,
                            mode: .wallet(.phantom, member ?? SendFixture.creator), settings: SendFixture.settings,
                            transport: transport)
    }

    private static let page = """
        <!doctype html><html><head><meta http-equiv="Content-Security-Policy"
          content="default-src 'none'; script-src 'unsafe-inline'"><title>Vault fixture</title></head>
        <body>Offline fixture</body></html>
        """

    private func open() async throws -> BrowserSession {
        let site = try BrowserAddress.resolve("https://site.example/fixture")
        let vault = try BrowserVault(multisig: SendFixture.multisig, index: 0, candidate: SendFixture.vault)
        let scope = BrowserScope(site: site, vault: vault,
                                 target: TreasuryTarget(vault.multisig, settings: SendFixture.settings),
                                 mode: environment.mode)
        let browser = BrowserSession(scope: scope, journal: journal) {
            BrowserAccess(environment: self.environment, creator: self.member)
        }
        browser.start(active: true) { view, url in view.loadHTMLString(Self.page, baseURL: url) }
        do {
            try await register(browser, origin: "https://site.example")
            return browser
        } catch {
            browser.stop()
            throw error
        }
    }

    private func register(_ browser: BrowserSession, origin: String) async throws {
        try await wait(browser, "committed page") {
            browser.committed && !browser.loading && browser.origin == origin
        }
        let result = try await script(browser, """
            window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", {
              detail: { register(wallet) { window.vaultWallet = wallet; } }
            }));
            window.answer = "";
            return vaultWallet.name + ":" + vaultWallet.accounts.length;
            """)
        XCTAssertEqual(result, "OpenSquadron:0")
    }

    private func wait(_ browser: BrowserSession, _ stage: String,
                      until predicate: @MainActor () async throws -> Bool) async throws {
        for _ in 0..<400 {
            if try await predicate() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        let reason = browser.loadProblem ?? browser.notice ?? "no diagnostic"
        throw NSError(domain: "LocalBrowser", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "Timed out at \(stage), \(browser.origin), committed=\(browser.committed), \(reason)"
        ])
    }

    @discardableResult
    private func script(_ browser: BrowserSession, _ source: String, _ arguments: [String: Any] = [:]) async throws -> String {
        let result = try await browser.view.callAsyncJavaScript(source, arguments: arguments, in: nil, contentWorld: .page)
        return try XCTUnwrap(result as? String)
    }

    private func answer(_ browser: BrowserSession) async throws -> String {
        var result = ""
        try await wait(browser, "page reply") {
            result = try await self.script(browser, "return window.answer;")
            return !result.isEmpty
        }
        return result
    }

    private func connect(_ browser: BrowserSession) async throws {
        try await script(browser, """
            window.answer = "";
            vaultWallet.features["standard:connect"].connect().then(value => {
              window.answer = value.accounts[0].address;
            }, error => window.answer = "denied:" + String(error));
            return "started";
            """)
        try await wait(browser, "connect permission") { browser.prompt != nil }
        let item = try XCTUnwrap(browser.prompt)
        guard case .connect = item.intent else { return XCTFail("Expected a connect prompt") }
        XCTAssertTrue(browser.current(item))
        browser.allow(item)
        let result = try await answer(browser)
        XCTAssertEqual(result, SendFixture.vault)
        XCTAssertTrue(browser.connected)
    }

    private func request(_ browser: BrowserSession, _ bytes: String, standard: Bool = false) async throws {
        try await script(browser, """
            window.answer = "";
            const request = {
              account: vaultWallet.accounts[0], chain: "solana:mainnet",
              transaction: Uint8Array.from(atob(wire), c => c.charCodeAt(0))
            };
            const proposal = standard
              ? vaultWallet.features["solana:signAndSendTransaction"].signAndSendTransaction(request)
              : vaultWallet.features["opensquadron:proposeTransaction"].proposeTransaction(request);
            proposal.then(reply => window.answer = JSON.stringify(reply),
                          error => window.answer = "denied:" + String(error));
            return "started";
            """, ["wire": bytes, "standard": standard])
    }

    private func proposal(_ browser: BrowserSession, _ wire: String, standard: Bool = false) async throws -> (BrowserPrompt, WebsiteRequest) {
        try await request(browser, wire, standard: standard)
        try await wait(browser, "decoded website intent") { browser.prompt != nil || browser.notice != nil }
        let item = try XCTUnwrap(browser.prompt, browser.notice ?? "Missing request")
        guard case .propose(let request) = item.intent else { throw BrowserIssue.review }
        XCTAssertTrue(browser.current(item))
        return (item, request)
    }

    private func disconnected(_ browser: BrowserSession) async throws {
        XCTAssertFalse(browser.connected)
        try await wait(browser, "account revoked") {
            try await self.script(browser, "return String(vaultWallet.accounts.length);") == "0"
        }
    }

    func testRealPageAndPairedLookupProduceOnePendingProposalReplyAndRejectNewBlockhashReplay() async throws {
        let browser = try await open()
        defer { browser.stop() }
        try await connect(browser)
        let (item, request) = try await proposal(browser, BrowserWire.direct)
        guard case .swap(let swap) = request.action else { return XCTFail("Expected a Jupiter swap") }
        XCTAssertEqual(request.transaction.version, 0)
        XCTAssertEqual(request.transaction.message.addressTableLookups.count, 1)
        XCTAssertEqual(swap.amount, 2_000_000)
        XCTAssertEqual(swap.quoted, 34_737_528)
        XCTAssertEqual(swap.minimum, 34_563_840)
        XCTAssertEqual(swap.slippageBps, 50)
        let readers = await transport.tableReaders
        XCTAssertEqual(readers.count, 2)
        // Inject a native outcome to exercise only the status bridge. The
        // offline website never receives a signature or executes a trade.
        browser.complete(item, index: SendFixture.index, proposal: SendFixture.proposal, confirmed: false)
        browser.complete(item, index: SendFixture.index, proposal: SendFixture.proposal, confirmed: true)
        let result = try await answer(browser)
        XCTAssertEqual(try StrictJSON.parse(result), .object([
            "status": .string("pending"), "index": .string(SendFixture.index), "proposal": .string(SendFixture.proposal)
        ]))
        XCTAssertEqual(browser.receipt?.confirmed, false)
        try await self.request(browser, BrowserWire.newHash)
        let repeated = try await answer(browser)
        XCTAssertTrue(repeated.hasPrefix("denied:"))
        XCTAssertNil(browser.prompt)
        XCTAssertNil(browser.alternative)
        XCTAssertEqual(browser.notice, BrowserIssue.duplicate.localizedDescription)
        try await disconnected(browser)
    }

    func testSiteBudgetIsDeclinedBeforeTheDisconnectedDraftCanOpen() async throws {
        let browser = try await open()
        defer { browser.stop() }
        try await connect(browser)
        try await request(browser, BrowserWire.budget)
        let response = try await answer(browser)
        XCTAssertTrue(response.hasPrefix("denied:"))
        XCTAssertNil(browser.prompt)
        try await disconnected(browser)
        let offer = try XCTUnwrap(browser.alternative)
        XCTAssertEqual(offer.unitLimit, 375_000)
        XCTAssertEqual(offer.unitPrice, 10_000)
        XCTAssertEqual(offer.terms.origin, "https://site.example")
        XCTAssertEqual(offer.terms.draft.amount, "2")
        XCTAssertEqual(offer.terms.minimum, 34_563_840)
        XCTAssertNil(offer.terms.arguments["transaction"])
        XCTAssertNil(offer.terms.arguments["session"])
        let methods = await transport.base.methods
        XCTAssertEqual(Set(methods), ["getGenesisHash", "getMultipleAccounts"])
        let terms = try XCTUnwrap(browser.takeAlternative())
        XCTAssertEqual(DeclinedSwap.read(RouteArgs(terms.arguments)), terms)
        XCTAssertNil(browser.takeAlternative())
    }

    func testOneConnectedWebsiteRequestYieldsAPendingTwoPaymentProposalWithoutReturningBytes() async throws {
        let wallet = PaymentTestWallet()
        let creator = try XCTUnwrap(wallet.identity).publicKey
        member = creator
        await transport.base.usePayments(member: creator)
        let browser = try await open()
        defer { browser.stop(); try? FileManager.default.removeItem(at: directory) }
        try await connect(browser)
        let packet = try SendFixture.sitePayments()
        let (item, request) = try await proposal(browser, packet.base64EncodedString())
        guard case .payments(let summary) = request.action else { return XCTFail("Missing payment list") }
        XCTAssertEqual(summary.payments.map(\.to.value), [SendFixture.recipient, SendFixture.secondRecipient])
        XCTAssertEqual(summary.total, "2.001000001 SOL")
        let review = ProposalCreationSession(
            intent: .website(request, source: item.origin), wallet: wallet, journal: journal,
            environment: { self.environment },
            walletHandoff: { browser.walletHandoff(item, inFlight: $0, unlocked: true) },
            isCurrent: { browser.current(item) }
        )
        review.foreground.update(true)
        await review.start()
        XCTAssertEqual(review.phase, .ready)
        XCTAssertEqual(review.intent.origin, "https://site.example")
        let prepared = try XCTUnwrap(review.review)
        let list = try XCTUnwrap(prepared.websitePayments)
        XCTAssertEqual(list.lines.map(\.raw), [1, 2_001_000_000])
        XCTAssertEqual(list.remainingLamports, SendFixture.lamports - 2_001_000_001)
        XCTAssertEqual(list.accountRentLamports, 0)
        measure(SiteProposalPreview(browser: browser, item: item, request: request))
        measure(SitePaymentRows(summary: list.summary, review: list))
        let content = SitePaymentRows(summary: list.summary, review: list)
        let offer = CGSize(width: 278, height: 10_000)
        let regular = UIHostingController(rootView: content.dynamicTypeSize(.large)).sizeThatFits(in: offer)
        let large = UIHostingController(rootView: content.dynamicTypeSize(.accessibility3)).sizeThatFits(in: offer)
        XCTAssertLessThanOrEqual(large.width, offer.width + 1)
        XCTAssertGreaterThan(large.height, regular.height)
        review.confirm()
        review.confirm()
        await review.task?.value
        guard case .pending(let receipt) = review.phase else {
            return XCTFail("An ambiguous submission must stay pending.")
        }
        XCTAssertNotNil(receipt.signature)
        let calls = await wallet.calls, packets = await transport.base.mockBroadcasts
        XCTAssertEqual(calls, [prepared.transaction])
        XCTAssertEqual(calls.first?.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        XCTAssertEqual(packets.count, 2)
        XCTAssertEqual(Set(packets).count, 1)
        browser.complete(item, index: receipt.index, proposal: receipt.proposal, confirmed: false)
        let answer = try await self.answer(browser)
        XCTAssertEqual(try StrictJSON.parse(answer), .object([
            "status": .string("pending"), "index": .string(receipt.index), "proposal": .string(receipt.proposal)
        ]))
        XCTAssertEqual(browser.receipt?.confirmed, false)
    }

    func testMultiPaymentNoFifthNoSignatureAndNoWalletAfterDisconnect() async throws {
        await transport.base.usePayments(member: SendFixture.creator)
        let browser = try await open()
        defer { browser.stop(); try? FileManager.default.removeItem(at: directory) }
        try await connect(browser)
        try await request(browser, SendFixture.sitePayments(5).base64EncodedString())
        let over = try await answer(browser)
        XCTAssertTrue(over.hasPrefix("denied:"))
        XCTAssertNil(browser.prompt)
        try await disconnected(browser)
        try await connect(browser)
        let (item, list) = try await proposal(browser, SendFixture.sitePayments(4).base64EncodedString(), standard: true)
        guard case .payments(let preview) = list.action else { return XCTFail("Missing list") }
        let view = SitePaymentRows(summary: preview, review: nil)
        XCTAssertTrue(view.warnings.contains(where: { $0.contains("more than once") }))
        XCTAssertEqual(preview.payments.count, 4)
        measure(view)
        browser.reject(item, message: "Review declined.")
        let cancelled = try await answer(browser)
        XCTAssertTrue(cancelled.hasPrefix("denied:"))
        try await disconnected(browser)
        try await connect(browser)
        let (reviewItem, plan) = try await proposal(browser, SendFixture.sitePayments().base64EncodedString())
        let wallet = SendWallet()
        let session = ProposalCreationSession(
            intent: .website(plan, source: reviewItem.origin), wallet: wallet, journal: journal,
            environment: { self.environment }, isCurrent: { browser.current(reviewItem) }
        )
        session.foreground.update(true)
        await session.start()
        XCTAssertEqual(session.phase, .ready)
        browser.disconnect()
        session.confirm()
        await session.task?.value
        let calls = await wallet.calls
        XCTAssertTrue(calls.isEmpty)
        XCTAssertNil(browser.receipt)
        let refused = try await answer(browser)
        XCTAssertTrue(refused.hasPrefix("denied:"))
        try await disconnected(browser)
    }

    func testSitePaymentChangeDuringWalletRoundTripReleasesClaimAndRejectsThePage() async throws {
        let rpc = transport.base
        let wallet = PaymentTestWallet { await rpc.changeSecondPayment() }
        let key = try XCTUnwrap(wallet.identity).publicKey
        member = key
        await rpc.usePayments(member: key)
        let browser = try await open()
        defer { browser.stop(); try? FileManager.default.removeItem(at: directory) }
        try await connect(browser)
        let (item, plan) = try await proposal(browser, SendFixture.sitePayments().base64EncodedString())
        let session = ProposalCreationSession(
            intent: .website(plan, source: item.origin), wallet: wallet, journal: journal,
            environment: { self.environment },
            walletHandoff: { browser.walletHandoff(item, inFlight: $0, unlocked: true) },
            isCurrent: { browser.current(item) }
        )
        session.foreground.update(true)
        await session.start()
        XCTAssertEqual(session.phase, .ready)
        session.confirm()
        await session.task?.value
        guard case .failed(let reason) = session.phase else { return XCTFail("A stale payment list progressed") }
        let calls = await wallet.calls, packets = await rpc.mockBroadcasts
        XCTAssertEqual(calls.count, 1)
        XCTAssertTrue(packets.isEmpty)
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: key))
        browser.reject(item, message: reason)
        let response = try await answer(browser)
        XCTAssertTrue(response.hasPrefix("denied:"))
        XCTAssertNil(browser.receipt)
        try await disconnected(browser)
    }

    func testTransferToNativeWalletDeclineAndBackToRealWebsite() async throws {
        let browser = try await open()
        defer { browser.stop(); try? FileManager.default.removeItem(at: directory) }
        try await connect(browser)
        let (item, request) = try await proposal(browser, SendFixture.websiteWire().base64EncodedString())
        guard case .transfer(let transfer) = request.action else { return XCTFail("Expected a transfer") }
        XCTAssertEqual(transfer.to.value, SendFixture.recipient)
        let wallet = SendWallet()
        var redirects: [Bool] = []
        let review = ProposalCreationSession(
            intent: .website(request, source: item.origin), wallet: wallet, journal: journal,
            environment: { self.environment },
            walletHandoff: { inFlight in
                browser.walletHandoff(item, inFlight: inFlight, unlocked: true)
                redirects.append(inFlight)
                if inFlight {
                    browser.setActive(false)
                    XCTAssertTrue(browser.current(item))
                    browser.setActive(true)
                }
            },
            isCurrent: { browser.current(item) }
        )
        review.foreground.update(true)
        await review.start()
        XCTAssertEqual(review.phase, .ready)
        XCTAssertEqual(review.review?.transfer?.raw, SendFixture.amount)
        review.confirm()
        await review.task?.value
        XCTAssertEqual(redirects, [true, false])
        XCTAssertEqual(review.phase, .cancelled)
        let calls = await wallet.calls
        XCTAssertEqual(calls.first?.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        browser.cancel(item.id)
        let response = try await answer(browser)
        XCTAssertTrue(response.hasPrefix("denied:"))
        XCTAssertNil(browser.receipt)
        let methods = await transport.base.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
    }

    func testSecondNativeRequestCannotDisplaceAnInFlightLookupAndCancellationWins() async throws {
        let browser = try await open()
        defer { browser.stop() }
        try await connect(browser)
        await transport.hold(true)
        try await request(browser, BrowserWire.direct)
        try await wait(browser, "held lookup") { browser.checking }
        let conflict = try await script(browser, """
            try {
              await window.webkit.messageHandlers.openSquadron.postMessage(JSON.stringify({action:"connect"}));
              return "unexpected";
            } catch (error) { return String(error); }
            """)
        XCTAssertTrue(conflict.contains(BrowserIssue.busy.localizedDescription))
        browser.cancel()
        await transport.hold(false)
        let response = try await answer(browser)
        XCTAssertTrue(response.hasPrefix("denied:"))
        XCTAssertFalse(browser.checking)
        XCTAssertNil(browser.prompt)
        XCTAssertTrue(browser.connected)
        let (item, _) = try await proposal(browser, BrowserWire.direct)
        browser.setActive(false)
        browser.setActive(true)
        XCTAssertFalse(browser.current(item))
        try await disconnected(browser)
        browser.complete(item, index: SendFixture.index, proposal: SendFixture.proposal, confirmed: true)
        XCTAssertNil(browser.receipt)
    }

    func testNewMainDocumentAndChangedMemberScopeRequireFreshConsent() async throws {
        let browser = try await open()
        defer { browser.stop() }
        try await connect(browser)
        let next = try BrowserAddress.resolve("https://second.example/next")
        browser.view.loadHTMLString(Self.page, baseURL: next)
        try await register(browser, origin: "https://second.example")
        XCTAssertFalse(browser.connected)
        try await connect(browser)
        let (item, _) = try await proposal(browser, BrowserWire.direct)
        scopeID = UUID()
        XCTAssertFalse(browser.current(item))
        browser.setActive(true)
        let reply = try await answer(browser)
        XCTAssertTrue(reply.hasPrefix("denied:"))
        try await disconnected(browser)
        XCTAssertNil(browser.alternative)
    }

    func testDifferentLookupAndReadOnlyViewerNeverReachReviewOrAnEditableDraft() async throws {
        let browser = try await open()
        defer { browser.stop() }
        try await connect(browser)
        await transport.mismatch()
        try await request(browser, BrowserWire.direct)
        let response = try await answer(browser)
        XCTAssertTrue(response.hasPrefix("denied:"))
        try await disconnected(browser)
        XCTAssertNil(browser.prompt)
        XCTAssertNil(browser.alternative)
        member = nil
        try await connect(browser)
        XCTAssertFalse(browser.canPropose)
        try await request(browser, BrowserWire.budget)
        let denied = try await answer(browser)
        XCTAssertTrue(denied.hasPrefix("denied:"))
        try await disconnected(browser)
        XCTAssertNil(browser.alternative)
    }

    func testStandardRequestCanNeverReceiveASignatureAndInvalidReceiptIsRejected() async throws {
        let browser = try await open()
        defer { browser.stop() }
        try await connect(browser)
        let (item, _) = try await proposal(browser, BrowserWire.direct, standard: true)
        browser.complete(item, index: SendFixture.index, proposal: SendFixture.proposal, confirmed: true)
        let answer = try await self.answer(browser)
        XCTAssertTrue(answer.hasPrefix("denied:"))
        XCTAssertTrue(answer.contains("No transaction was executed"))
        XCTAssertEqual(browser.receipt?.confirmed, true)
        let (other, _) = try await proposal(browser, SendFixture.websiteWire().base64EncodedString())
        browser.complete(other, index: SendFixture.index, proposal: SendFixture.recipient, confirmed: true)
        let refused = try await self.answer(browser)
        XCTAssertTrue(refused.hasPrefix("denied:"))
        try await disconnected(browser)
    }

    func testDeclineShowsSeparateTermsOnlyWithoutAnOutstandingClaimAndLayoutsAreUsable() async throws {
        let browser = try await open()
        defer { browser.stop(); try? FileManager.default.removeItem(at: directory) }
        try await connect(browser)
        let (item, request) = try await proposal(browser, BrowserWire.direct)
        measure(SitePermissions(browser: browser, request: nil))
        measure(SiteProposalPreview(browser: browser, item: item, request: request))
        browser.reject(item, message: WebsiteRequestError.route.localizedDescription)
        let refused = try await answer(browser)
        XCTAssertTrue(refused.hasPrefix("denied:"))
        try await disconnected(browser)
        let offer = try XCTUnwrap(browser.alternative)
        measure(SeparateSwapOffer(offer: offer, cancel: {}, start: {}))
        browser.dismissAlternative()
        try journal.begin(SendFixture.receipt())
        try await connect(browser)
        try await self.request(browser, BrowserWire.budget)
        let duplicate = try await answer(browser)
        XCTAssertTrue(duplicate.hasPrefix("denied:"))
        try await disconnected(browser)
        XCTAssertNil(browser.alternative)
        XCTAssertTrue(browser.notice?.contains("pending proposal") == true)
    }

    private func measure<Content: View>(_ view: Content) {
        for scheme in [ColorScheme.light, .dark] {
            let content = view.environment(\.proposalHandoffAllowed, true)
                .environment(\.dynamicTypeSize, .accessibility2).environment(\.colorScheme, scheme)
            let host = UIHostingController(rootView: content)
            let size = host.sizeThatFits(in: CGSize(width: 320, height: 700))
            XCTAssertGreaterThan(size.height, 0)
            XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        }
    }
}
