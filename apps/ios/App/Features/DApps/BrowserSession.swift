import ChainCore
import SwiftUI
import WebKit

struct BrowserScope: Identifiable {
    let id = UUID()
    let site: URL
    let vault: BrowserVault
    let target: TreasuryTarget
    let mode: IdentityMode

    @MainActor var isCurrent: Bool {
        let treasury = TreasuryDataStore.shared
        guard SquadronsStore.shared.currentMultisig == vault.multisig,
              target == TreasuryTarget(vault.multisig, settings: SettingsStore.shared.settings),
              target == treasury.target, !treasury.hasError, !treasury.mismatch,
              let snapshot = treasury.overview?.snapshot,
              snapshot.multisig.value == vault.multisig,
              snapshot.vaults.contains(where: { $0.index == Int64(vault.index) && $0.address.value == vault.address }),
              IdentityStore.shared.mode == mode else { return false }
        if case let .wallet(app, key) = mode {
            return DeeplinkWalletManager.shared.currentSession == WalletSession(wallet: app, publicKey: key)
        }
        return true
    }

    @MainActor var creator: String? {
        guard isCurrent, case let .wallet(_, key) = mode,
              TreasuryDataStore.shared.overview?.snapshot.members.contains(where: { $0.key.value == key && $0.initiate }) == true else { return nil }
        return key
    }
}

struct BrowserPrompt: Identifiable {
    enum Intent {
        case connect
        case propose(WebsiteRequest)
    }
    let id = UUID()
    let origin: String
    let page: UUID
    let session: UUID?
    let intent: Intent
}

struct BrowserAccess {
    let environment: CreationEnvironment
    let creator: String?
}

struct BrowserDecline {
    let terms: DeclinedSwap
    let message: String
    let unitLimit: UInt32?
    let unitPrice: UInt64?
}

struct BrowserReceipt {
    let index: String
    let confirmed: Bool
}

/// Native capabilities are valid in a single committed main-frame document.
struct BrowserGrant: Equatable {
    let page: UUID
    let origin: String
    let vault: String
    let session = UUID()

    func matches(_ request: BrowserRequest, page: UUID, origin: String) -> Bool {
        self.page == page && self.origin == origin &&
        request.session == session.uuidString &&
        (request.action == .disconnect || (request.action == .propose && request.account == vault))
    }
}

private typealias SiteReply = (Any?, String?) -> Void

/// WKUserContentController owns its handlers. Keep the reference back to the browser weak.
@MainActor
private final class VaultHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: BrowserSession?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let owner else {
            replyHandler(nil, BrowserIssue.session.localizedDescription)
            return
        }
        owner.receive(message, reply: replyHandler)
    }
}

@MainActor
final class BrowserSession: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    let scope: BrowserScope
    let view: WKWebView
    @Published private(set) var origin = ""
    @Published private(set) var canGoBack = false
    @Published private(set) var canGoForward = false
    @Published private(set) var loading = false
    @Published private(set) var connected = false
    @Published private(set) var loadProblem: String?
    @Published var notice: String?
    @Published private(set) var prompt: BrowserPrompt?
    @Published private(set) var checking = false
    @Published private(set) var alternative: BrowserDecline?
    @Published var receipt: BrowserReceipt?
    @Published var showingDetails = false
    private var reply: SiteReply?
    private var grant: BrowserGrant?
    private var page = UUID()
    private(set) var committed = false
    private var open = false
    private var active = false
    private var observer: UUID?
    private var submitted = Set<String>()
    private let scriptAvailable: Bool
    private var requestExpiry: Task<Void, Never>?
    private var verification: Task<Void, Never>?
    private var requestID: UUID?
    private var handoff: UUID?
    private let access: @MainActor () -> BrowserAccess?
    private var scopeID: UUID?
    private let journal: CreationJournal

    private var context: BrowserAccess? {
        guard let current = access(),
              current.environment.multisig == scope.vault.multisig,
              current.environment.mode == scope.mode,
              current.environment.scope == scopeID,
              scope.target == TreasuryTarget(scope.vault.multisig, settings: current.environment.settings)
        else { return nil }
        return current
    }

    var canPropose: Bool {
        guard let current = context, case let .wallet(_, key) = scope.mode else { return false }
        return key == current.creator
    }

    static var walletSource: String? {
        guard let url = Bundle.main.url(forResource: "VaultWallet", withExtension: "js") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    init(scope: BrowserScope, journal: CreationJournal? = nil,
         access: (@MainActor () -> BrowserAccess?)? = nil) {
        self.scope = scope
        self.journal = journal ?? .shared
        self.access = access ?? {
            guard scope.isCurrent else { return nil }
            return BrowserAccess(environment: .live, creator: scope.creator)
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.mediaTypesRequiringUserActionForPlayback = .all
        let handler = VaultHandler()
        let source = Self.walletSource
        scriptAvailable = source != nil
        if let source {
            config.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            config.userContentController.addScriptMessageHandler(handler, contentWorld: .page, name: "openSquadron")
        }
        view = WKWebView(frame: .zero, configuration: config)
        super.init()
        handler.owner = self
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsLinkPreview = false
        view.allowsBackForwardNavigationGestures = false
        view.customUserAgent = nil
        origin = BrowserAddress.origin(scope.site) ?? ""
    }

    func start(active: Bool, load: ((WKWebView, URL) -> Void)? = nil) {
        guard !open else { setActive(active); return }
        self.active = active
        scopeID = access()?.environment.scope
        guard scriptAvailable, !origin.isEmpty, context != nil else {
            loadProblem = "The vault browser couldn’t be started. Close this page and reopen the vault."
            return
        }
        open = true
        observer = DeeplinkWalletManager.shared.observeSession { [weak self] _ in
            Task { @MainActor [weak self] in self?.disconnect() }
        }
        if let load { load(view, scope.site) }
        else { view.load(URLRequest(url: scope.site, cachePolicy: .reloadIgnoringLocalCacheData)) }
    }

    func setActive(_ allowed: Bool) {
        active = allowed
        if context == nil || (!allowed && handoff == nil) { disconnect() }
    }

    func stop() {
        guard open else { return }
        open = false
        revokeDocument()
        if let observer { DeeplinkWalletManager.shared.removeSessionObserver(observer) }
        observer = nil
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        let controller = view.configuration.userContentController
        controller.removeScriptMessageHandler(forName: "openSquadron", contentWorld: .page)
        controller.removeAllUserScripts()
    }

    private func revokeDocument() {
        committed = false
        page = UUID()
        grant = nil
        connected = false
        showingDetails = false
        alternative = nil
        finish(error: BrowserIssue.session)
    }

    func disconnect() { revokeGrant(notifyPage: true) }

    private func revokeGrant(notifyPage: Bool, error: Error = BrowserIssue.session) {
        grant = nil
        connected = false
        alternative = nil
        finish(error: error)
        if notifyPage, open, committed {
            view.evaluateJavaScript("window.dispatchEvent(new Event('opensquadron:disconnect'))", completionHandler: nil)
        }
    }

    private func syncNavigation() {
        canGoBack = view.canGoBack
        canGoForward = view.canGoForward
    }

    var canRetry: Bool { open && active && reply == nil && context != nil && alternative == nil }

    func retry() {
        guard canRetry else { return }
        revokeDocument()
        loadProblem = nil
        if view.url.flatMap({ BrowserAddress.origin($0) }) != nil {
            view.reload()
        } else {
            view.load(URLRequest(url: scope.site))
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = action.targetFrame, let requested = action.request.url,
              !action.shouldPerformDownload, BrowserAddress.origin(requested) != nil else {
            if action.targetFrame?.isMainFrame != false {
                notice = "Only HTTPS websites can open here. New windows and downloads are blocked."
            }
            decisionHandler(.cancel)
            return
        }
        if target.isMainFrame {
            // A visible site cannot move a request to another document during native review.
            guard prompt == nil, alternative == nil else { decisionHandler(.cancel); return }
            if checking { revokeDocument() }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard response.canShowMIMEType, BrowserAddress.origin(response.response.url) != nil else {
            if response.isForMainFrame { loadProblem = "This page cannot be displayed securely." }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        revokeDocument()
        loading = true
        loadProblem = nil
        notice = nil
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let observed = BrowserAddress.origin(view.url) else {
            webView.stopLoading()
            revokeDocument()
            loadProblem = BrowserIssue.address.localizedDescription
            return
        }
        origin = observed
        committed = true
        syncNavigation()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loading = false
        syncNavigation()
    }

    private func failed(_ error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        revokeDocument()
        loading = false
        loadProblem = "The website couldn’t load. Check the address or your connection."
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        revokeDocument()
        loading = false
        loadProblem = "The page closed. Reload and connect again."
    }

    fileprivate func receive(_ message: WKScriptMessage, reply respond: @escaping (Any?, String?) -> Void) {
        do {
            guard message.webView === view, message.name == "openSquadron", active, open, committed,
                  let access = context else { throw BrowserIssue.session }
            let frame = message.frameInfo
            let security = frame.securityOrigin
            let site = try BrowserAddress.checkedOrigin(top: view.url, frame: frame.request.url,
                scheme: security.protocol, host: security.host, port: security.port, mainFrame: frame.isMainFrame)
            guard site == origin else { throw BrowserIssue.session }
            let input = try BrowserRequest.read(message.body)
            if input.action == .disconnect {
                guard grant?.matches(input, page: page, origin: site) == true else { throw BrowserIssue.session }
                // The page already dispatches the disconnect change event.
                revokeGrant(notifyPage: false)
                respond([String: String](), nil)
                return
            }
            guard reply == nil, alternative == nil, !showingDetails else { throw BrowserIssue.busy }
            if input.action == .connect {
                guard grant == nil else { throw BrowserIssue.busy }
                begin(respond, seconds: 90)
                prompt = BrowserPrompt(origin: site, page: page, session: nil, intent: .connect)
                return
            }
            guard let grant, grant.matches(input, page: page, origin: site),
                  let encoded = input.transaction else { throw BrowserIssue.session }
            guard canPropose, let creator = access.creator else { throw BrowserIssue.member }
            let packet = try BrowserTransaction.packet(encoded, vault: scope.vault.address)
            let id = begin(respond, seconds: 45)
            inspect(packet, grant: grant, environment: access.environment, creator: creator, id: id)
        } catch {
            let issue = (error as? BrowserIssue) ?? .review
            if issue != .busy && reply == nil && alternative == nil {
                notice = issue.localizedDescription
                if connected { disconnect() }
            }
            respond(nil, issue.localizedDescription)
        }
    }

    @discardableResult
    private func begin(_ callback: @escaping SiteReply, seconds: UInt64) -> UUID {
        let id = UUID()
        requestID = id
        reply = callback
        notice = nil
        requestExpiry = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            guard !Task.isCancelled, let self, self.requestID == id else { return }
            self.notice = BrowserIssue.timeout.localizedDescription
            self.revokeGrant(notifyPage: true, error: BrowserIssue.timeout)
        }
        return id
    }

    private func inspect(_ packet: WebsiteTransaction, grant: BrowserGrant,
                         environment: CreationEnvironment, creator: String, id: UUID) {
        checking = true
        let vault = scope.vault
        verification = Task { @MainActor [weak self] in
            do {
                let rpc = try LiveChainComposition.makeRpcClient(settings: environment.settings, transport: environment.transport)
                let request = try await packet.inspect(multisig: vault.multisig, vaultIndex: vault.index, creator: creator, rpc: rpc)
                guard !Task.isCancelled, let self, self.requestID == id else { return }
                guard self.active, self.canPropose, self.context?.creator == creator, self.matches(grant) else {
                    throw BrowserIssue.session
                }
                guard !self.submitted.contains(request.intentDigest) else { throw BrowserIssue.duplicate }
                self.checking = false
                self.verification = nil
                self.requestExpiry?.cancel()
                self.requestExpiry = nil
                if request.hasBudget {
                    self.decline(request, message: WebsiteRequestError.budget.localizedDescription)
                    return
                }
                self.prompt = BrowserPrompt(origin: grant.origin, page: grant.page, session: grant.session, intent: .propose(request))
            } catch {
                guard !Task.isCancelled, let self, self.requestID == id else { return }
                let issue: Error
                if let specific = error as? WebsiteRequestError { issue = specific }
                else { issue = (error as? BrowserIssue) ?? BrowserIssue.review }
                self.notice = issue.localizedDescription
                self.revokeGrant(notifyPage: true, error: issue)
            }
        }
    }

    private func matches(_ expected: BrowserGrant) -> Bool {
        connected && open && committed && grant == expected &&
        page == expected.page && origin == expected.origin &&
        origin == BrowserAddress.origin(view.url) && scope.vault.address == expected.vault
    }

    func current(_ item: BrowserPrompt) -> Bool {
        guard open, committed, prompt?.id == item.id, page == item.page,
              active || handoff == item.id, reply != nil, context != nil,
              origin == item.origin, origin == BrowserAddress.origin(view.url) else { return false }
        if case .propose(let request) = item.intent {
            guard let grant, item.session == grant.session, matches(grant), canPropose else { return false }
            return context?.creator == request.creator && request.multisig == scope.vault.multisig &&
                   request.vaultIndex == scope.vault.index && request.transaction.vault == scope.vault.address
        }
        return grant == nil && item.session == nil
    }

    /// Only the native review calls this after a human has held the confirm
    /// control. The page cannot issue another request during the round trip.
    func walletHandoff(_ item: BrowserPrompt, inFlight: Bool, unlocked: Bool) {
        guard prompt?.id == item.id, case .propose = item.intent else { return }
        guard current(item) else { disconnect(); return }
        if inFlight {
            guard active, unlocked else { disconnect(); return }
            handoff = item.id
        } else {
            guard handoff == item.id else { return }
            handoff = nil
            setActive(unlocked)
        }
    }

    func allow(_ item: BrowserPrompt) {
        guard item.id == prompt?.id else { return }
        guard active, current(item), case .connect = item.intent,
              let key = try? Base58.decodePublicKey(scope.vault.address) else {
            finish(error: BrowserIssue.session)
            return
        }
        let permission = BrowserGrant(page: page, origin: item.origin, vault: scope.vault.address)
        grant = permission
        connected = true
        finish(payload: ["address": scope.vault.address, "publicKey": Array(key).map(Int.init), "session": permission.session.uuidString])
    }

    func cancel(_ id: UUID? = nil) {
        if let id, id != prompt?.id { return }
        finish(error: BrowserIssue.denied)
    }

    func complete(_ item: BrowserPrompt, index: String, proposal: String, confirmed: Bool) {
        guard item.id == prompt?.id else { return }
        guard active, handoff == nil, current(item), case .propose(let request) = item.intent,
              index != "0", ByteCodec.isValidU64(index),
              (try? SquadsPda.proposal(multisig: request.multisig, index: index).address) == proposal else {
            disconnect()
            return
        }
        submitted.insert(request.intentDigest)
        receipt = BrowserReceipt(index: index, confirmed: confirmed)
        finish(payload: ["status": confirmed ? "submitted" : "pending", "index": index, "proposal": proposal])
    }

    func reject(_ item: BrowserPrompt, message: String) {
        guard item.id == prompt?.id else { return }
        guard active, current(item), case .propose(let request) = item.intent else { disconnect(); return }
        decline(request, message: message)
    }

    private func decline(_ request: WebsiteRequest, message: String) {
        let source = origin
        // Close the site's request and revoke its grant before exposing any
        // other action. No packet or callback is carried to the local editor.
        revokeGrant(notifyPage: true, error: BrowserIssue.denied)
        notice = message
        guard let context, canPropose, let terms = DeclinedSwap.start(request, origin: source, context: context.environment)
        else { return }
        do {
            guard try journal.load(multisig: terms.multisig, creator: terms.creator) == nil else {
                notice = "This request was declined. Check the pending proposal in Send before starting a new swap."
                return
            }
        } catch { return }
        alternative = BrowserDecline(terms: terms, message: message, unitLimit: request.unitLimit, unitPrice: request.unitPrice)
        notice = nil
    }

    func dismissAlternative() { alternative = nil }

    func takeAlternative() -> DeclinedSwap? {
        guard open, active, !connected, grant == nil, reply == nil, canPropose,
              let environment = context?.environment, let terms = alternative?.terms,
              terms.matches(environment) else { return nil }
        alternative = nil
        stop()
        return terms
    }

    private func finish(payload: [String: Any]? = nil, error: Error? = nil) {
        let callback = reply
        reply = nil
        requestID = nil
        handoff = nil
        requestExpiry?.cancel()
        requestExpiry = nil
        verification?.cancel()
        verification = nil
        checking = false
        prompt = nil
        callback?(payload, error?.localizedDescription)
    }
}
