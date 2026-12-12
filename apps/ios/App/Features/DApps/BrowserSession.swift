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
        case propose(VaultProposalRequest, fingerprint: String)
    }
    let id = UUID()
    let origin: String
    let page: UUID
    let intent: Intent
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
    private var reply: SiteReply?
    private var grant: BrowserGrant?
    private var page = UUID()
    private var committed = false
    private var open = false
    private var active = false
    private var observer: UUID?
    private var submitted = Set<String>()
    private let scriptAvailable: Bool
    private var requestExpiry: Task<Void, Never>?

    static var walletSource: String? {
        guard let url = Bundle.main.url(forResource: "VaultWallet", withExtension: "js") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    init(scope: BrowserScope) {
        self.scope = scope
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

    func start(active: Bool) {
        self.active = active
        guard !open else { return }
        guard scriptAvailable, !origin.isEmpty, scope.isCurrent else {
            loadProblem = "The vault browser couldn’t be started. Close this page and reopen the vault."
            return
        }
        open = true
        observer = DeeplinkWalletManager.shared.observeSession { [weak self] _ in
            Task { @MainActor [weak self] in self?.disconnect() }
        }
        view.load(URLRequest(url: scope.site, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func setActive(_ allowed: Bool) {
        active = allowed
        if allowed && !scope.isCurrent { disconnect() }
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
        finish(error: BrowserIssue.session)
    }

    func disconnect() { revokeGrant(notifyPage: true) }

    private func revokeGrant(notifyPage: Bool) {
        grant = nil
        connected = false
        finish(error: BrowserIssue.session)
        if notifyPage, open, committed {
            view.evaluateJavaScript("window.dispatchEvent(new Event('opensquadron:disconnect'))", completionHandler: nil)
        }
    }

    private func syncNavigation() {
        canGoBack = view.canGoBack
        canGoForward = view.canGoForward
    }

    func retry() {
        guard open else { return }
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
            guard prompt == nil else { decisionHandler(.cancel); return }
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
                  scope.isCurrent else { throw BrowserIssue.session }
            let frame = message.frameInfo
            let security = frame.securityOrigin
            let site = try BrowserAddress.checkedOrigin(top: view.url, frame: frame.request.url,
                scheme: security.protocol, host: security.host, port: security.port, mainFrame: frame.isMainFrame)
            guard site == origin else { throw BrowserIssue.session }
            let input = try BrowserRequest.read(message.body)
            if input.action == .disconnect {
                guard grant?.matches(input, page: page, origin: site) == true else { throw BrowserIssue.session }
                // The request already causes a JS change event. A second native signal can
                // race its reply and make a successful disconnect look like a cancelled one.
                revokeGrant(notifyPage: false)
                respond([String: String](), nil)
                return
            }
            guard prompt == nil, reply == nil else { throw BrowserIssue.busy }
            let intent: BrowserPrompt.Intent
            if input.action == .connect {
                guard grant == nil else { throw BrowserIssue.busy }
                intent = .connect
            } else {
                guard grant?.matches(input, page: page, origin: site) == true, let encoded = input.transaction else {
                    throw BrowserIssue.session
                }
                guard let creator = scope.creator else { throw BrowserIssue.member }
                let instructions = try BrowserTransaction.instructions(encoded, vault: scope.vault.address)
                let fingerprint = ByteCodec.sha256Hex(try JSONEncoder.stable.encode(instructions))
                guard !submitted.contains(fingerprint) else { throw BrowserIssue.busy }
                let request = VaultProposalRequest(multisig: scope.vault.multisig, creator: creator,
                                                   vaultIndex: scope.vault.index, instructions: instructions)
                intent = .propose(request, fingerprint: fingerprint)
            }
            let next = BrowserPrompt(origin: site, page: page, intent: intent)
            reply = respond
            prompt = next
            if case .connect = intent {
                requestExpiry = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 90_000_000_000)
                    guard !Task.isCancelled, self?.prompt?.id == next.id else { return }
                    self?.finish(error: BrowserIssue.denied)
                }
            }
        } catch {
            let issue = (error as? BrowserIssue) ?? .review
            if issue == .unsupported || issue == .signed || issue == .member || issue == .vault ||
                issue == .malformed || issue == .network { notice = issue.localizedDescription }
            respond(nil, issue.localizedDescription)
        }
    }

    func current(_ item: BrowserPrompt) -> Bool {
        guard open, committed, prompt?.id == item.id, page == item.page,
              origin == item.origin, origin == BrowserAddress.origin(view.url), scope.isCurrent else { return false }
        if case .propose(let request, _) = item.intent {
            return connected && grant?.page == item.page && scope.creator == request.creator
        }
        return true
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
        guard current(item), case .propose(_, let fingerprint) = item.intent else {
            finish(error: BrowserIssue.session)
            return
        }
        submitted.insert(fingerprint)
        notice = confirmed ? "Proposal #\(index) created. A vote is still needed." :
            "Proposal #\(index) is awaiting confirmation. Check Proposals before retrying."
        finish(payload: ["status": confirmed ? "submitted" : "pending", "index": index, "proposal": proposal])
    }

    func reject(_ item: BrowserPrompt) {
        guard item.id == prompt?.id else { return }
        finish(error: BrowserIssue.review)
    }

    private func finish(payload: [String: Any]? = nil, error: BrowserIssue? = nil) {
        let callback = reply
        reply = nil
        requestExpiry?.cancel()
        requestExpiry = nil
        prompt = nil
        callback?(payload, error?.localizedDescription)
    }
}

private extension JSONEncoder {
    static var stable: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }
}
