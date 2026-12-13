import ChainCore
import Foundation
import LocalAuthentication
import SwiftUI

/// Block explorers selectable in S02 Settings.
public enum ExplorerOption: String, CaseIterable, Identifiable, Codable, Sendable {
    case solscan
    case solanaExplorer = "solana-explorer"
    case solanaFM = "solanafm"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .solscan: return "Solscan"
        case .solanaExplorer: return "Solana Explorer"
        case .solanaFM: return "SolanaFM"
        }
    }
}

/// Persisted device settings for RPC endpoints, server origin, explorer and biometric app lock.
public struct AppSettings: Codable, Equatable, Sendable {
    /// Default Endpoint 1: Solana Foundation mainnet RPC (supports `getMultipleAccounts` and
    /// indexed `getProgramAccounts` from native URLSession without a browser `Origin` header).
    public static let publicMainnetRpc = "https://api.mainnet-beta.solana.com"
    /// Default Endpoint 2: PublicNode mainnet RPC (independent provider from `solana.com`;
    /// supports `getMultipleAccounts` up to 10 accounts per call, refuses `getProgramAccounts`).
    public static let publicSecondaryMainnetRpc = "https://solana-rpc.publicnode.com"
    /// Optional server origin. Empty by default so the phone works out of the box against the two
    /// public RPC endpoints without hitting an access-gated server host.
    public static let defaultServerUrl = ""

    public var rpcPrimary: String?
    public var rpcSecondary: String?
    public var serverUrl: String
    public var explorer: ExplorerOption
    public var appLockEnabled: Bool

    public init(
        rpcPrimary: String? = nil,
        rpcSecondary: String? = nil,
        serverUrl: String = AppSettings.defaultServerUrl,
        explorer: ExplorerOption = .solscan,
        appLockEnabled: Bool = false
    ) {
        self.rpcPrimary = rpcPrimary
        self.rpcSecondary = rpcSecondary
        self.serverUrl = serverUrl
        self.explorer = explorer
        self.appLockEnabled = appLockEnabled
    }

    public var primaryEndpoint: String {
        rpcPrimary ?? Self.publicMainnetRpc
    }

    /// The optional valuation server must never become a signing or verification endpoint.
    public var secondaryEndpoint: String? {
        rpcSecondary ?? Self.publicSecondaryMainnetRpc
    }

    public var readEndpoint: String {
        primaryEndpoint
    }

    public var networkDisplayName: String { "Mainnet" }
}

/// Which endpoint row is being edited or reported.
public enum EndpointSlot: Int, Identifiable, Sendable {
    case primary = 1
    case secondary = 2

    public var id: Int { rawValue }
    public var label: String { "Endpoint \(rawValue)" }
}

/// Outcome of probing one RPC endpoint against the rent sysvar.
public enum EndpointProbeOutcome: Equatable, Sendable {
    case ok(ms: Int, slot: Int64, dataKey: String)
    case failed

    public var isOk: Bool {
        if case .ok = self { return true }
        return false
    }

    public var ms: Int? {
        if case .ok(let ms, _, _) = self { return ms }
        return nil
    }
}

/// Result of comparing both endpoints in S02 Settings.
public enum EndpointPairVerdict: Equatable, Sendable {
    case agree(slot: Int64)
    case down(EndpointSlot)
    case disagree
}

/// Current state of the S02 "Test endpoints" action.
public enum EndpointTestRun: Equatable, Sendable {
    case idle
    case testing
    case done(first: EndpointProbeOutcome, second: EndpointProbeOutcome, verdict: EndpointPairVerdict)
}

/// Transport used by `SettingsProbe`; tests inject deterministic answers.
public protocol SettingsProbeTransport: Sendable {
    func post(url: URL, body: Data, timeoutSeconds: TimeInterval) async throws -> (statusCode: Int, data: Data)
}

public struct URLSessionProbeTransport: SettingsProbeTransport {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func post(url: URL, body: Data, timeoutSeconds: TimeInterval) async throws -> (statusCode: Int, data: Data) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeoutSeconds)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = body
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            return (0, Data())
        }
        return (http.statusCode, data)
    }
}

/// Pure endpoint validation, provider comparison and live probe helpers for S02 Settings.
public enum SettingsProbe {
    /// The rent sysvar: identical bytes across endpoints at every slot.
    public static let probeAccount = "SysvarRent111111111111111111111111111111111"
    /// Maximum slot difference tolerated between two answering endpoints.
    public static let maxSlotGap: Int64 = 150

    private static let secondLevelCcTlds: Set<String> = ["co", "com", "org", "net", "gov", "ac", "edu"]

    /// Validates and normalises an HTTPS endpoint URL (no userinfo, no fragment, DNS host).
    public static func normalizeEndpoint(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              var components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              components.fragment == nil,
              let url = components.url,
              (try? SolanaRpcClient.providerDomain(url)) != nil
        else {
            return nil
        }
        components.scheme = "https"
        if components.path == "/" && components.query == nil {
            components.path = ""
        }
        return components.string
    }

    /// Validates and normalises an HTTPS server origin (scheme + host + optional port, no path/query).
    public static func normalizeOrigin(_ raw: String) -> String? {
        guard let endpoint = normalizeEndpoint(raw),
              let components = URLComponents(string: endpoint),
              (components.path.isEmpty || components.path == "/"),
              components.query == nil
        else {
            return nil
        }
        return endpoint
    }

    /// Registrable provider domain so two hosts of one operator cannot stand in as two providers.
    public static func providerOf(_ rawURL: String) -> String? {
        guard let url = URL(string: rawURL), var host = url.host?.lowercased(), !host.isEmpty else {
            return nil
        }
        if host.hasSuffix(".") { host.removeLast() }
        let parts = host.split(separator: ".").map(String.init)
        guard parts.count >= 2 else { return host }
        let tld = parts[parts.count - 1]
        let second = parts[parts.count - 2]
        let keep = (tld.count == 2 && secondLevelCcTlds.contains(second) && parts.count >= 3) ? 3 : 2
        return parts.suffix(keep).joined(separator: ".")
    }

    public static func sameProvider(_ a: String, _ b: String) -> Bool {
        guard let pa = providerOf(a), let pb = providerOf(b) else { return false }
        return pa == pb
    }

    /// Host string truncated in the middle when longer than `maxChars`.
    public static func shortHost(_ rawURL: String, maxChars: Int = 36) -> String {
        let host: String
        if let url = URL(string: rawURL), let h = url.host {
            if let port = url.port {
                host = "\(h):\(port)"
            } else {
                host = h
            }
        } else {
            host = rawURL
        }
        guard host.count > maxChars, maxChars >= 5 else { return host }
        let head = Int(ceil(Double(maxChars - 1) * 0.55))
        let tail = maxChars - 1 - head
        return "\(host.prefix(head))…\(host.suffix(tail))"
    }

    /// Formats a Solana slot with thousands separators: `381245117` -> `"381,245,117"`.
    public static func slotText(_ slot: Int64) -> String {
        let digits = String(max(0, slot))
        var out = ""
        for (i, ch) in digits.enumerated() {
            if i > 0 && (digits.count - i) % 3 == 0 { out.append(",") }
            out.append(ch)
        }
        return out
    }

    /// Queries `getMultipleAccounts` on one endpoint for `probeAccount` and measures elapsed ms.
    public static func probe(
        endpoint: String,
        transport: any SettingsProbeTransport = URLSessionProbeTransport(),
        clock: @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        timeoutSeconds: TimeInterval = 8
    ) async -> EndpointProbeOutcome {
        guard let url = URL(string: endpoint) else { return .failed }
        let payload: [String: Any] = [
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getMultipleAccounts",
            "params": [[probeAccount], ["commitment": "confirmed", "encoding": "base64"]],
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return .failed }
        let started = clock()
        do {
            let (status, data) = try await transport.post(url: url, body: body, timeoutSeconds: timeoutSeconds)
            let elapsedMs = max(0, Int(((clock() - started) * 1000).rounded()))
            guard (200..<300).contains(status),
                  let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let result = root["result"] as? [String: Any],
                  let context = result["context"] as? [String: Any],
                  let slotNumber = context["slot"] as? NSNumber,
                  let values = result["value"] as? [Any],
                  let account = values.first as? [String: Any],
                  let accountData = account["data"] as? [String],
                  accountData.count == 2,
                  let lamportsNumber = account["lamports"] as? NSNumber
            else {
                return .failed
            }
            let slot = slotNumber.int64Value
            let dataKey = "\(accountData[0])|\(accountData[1])|\(lamportsNumber.uint64Value)"
            return .ok(ms: elapsedMs, slot: slot, dataKey: dataKey)
        } catch {
            return .failed
        }
    }

    public static func compare(_ first: EndpointProbeOutcome, _ second: EndpointProbeOutcome) -> EndpointPairVerdict {
        guard case .ok(_, let slotA, let dataA) = first else { return .down(.primary) }
        guard case .ok(_, let slotB, let dataB) = second else { return .down(.secondary) }
        if dataA != dataB || abs(slotA - slotB) > maxSlotGap {
            return .disagree
        }
        return .agree(slot: max(slotA, slotB))
    }
}

/// Reads the device biometric label ("Face ID", "Touch ID", or "App lock") and prompts on opt-in.
public protocol BiometricAuthenticating: Sendable {
    var label: String { get }
    var symbolName: String { get }
    func authenticate(reason: String) async -> Bool
}

public struct SystemBiometricAuthenticator: BiometricAuthenticating {
    public init() {}

    public var label: String {
        let context = LAContext()
        var error: NSError?
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        default: return "App lock"
        }
    }

    public var symbolName: String {
        let context = LAContext()
        var error: NSError?
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        switch context.biometryType {
        case .faceID: return "faceid"
        case .touchID: return "touchid"
        default: return "lock"
        }
    }

    public func authenticate(reason: String) async -> Bool {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return false
        }
        return await withCheckedContinuation { continuation in
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
                continuation.resume(returning: ok)
            }
        }
    }
}

/// Errors returned when saving a settings edit.
public enum SettingsEditError: Error, Equatable, Sendable {
    case invalidHttpsUrl
    case sameProvider
}

/// Observable store for S02 Settings.
@MainActor
public final class SettingsStore: ObservableObject {
    public static let shared = SettingsStore()

    @Published public private(set) var settings: AppSettings
    @Published public var testRun: EndpointTestRun
    @Published private(set) var changingAppLock = false
    @Published private(set) var appLockChangeFailed = false

    public let transport: any SettingsProbeTransport
    public let biometrics: any BiometricAuthenticating

    private let defaults: UserDefaults
    private let storageKey = "opensquadron.settings.v1"

    public init(
        defaults: UserDefaults = .standard,
        transport: any SettingsProbeTransport = URLSessionProbeTransport(),
        biometrics: any BiometricAuthenticating = SystemBiometricAuthenticator(),
        initialSettings: AppSettings? = nil,
        initialTestRun: EndpointTestRun = .idle
    ) {
        self.defaults = defaults
        self.transport = transport
        self.biometrics = biometrics
        self.testRun = initialTestRun
        if let initialSettings {
            self.settings = initialSettings
        } else if let data = defaults.data(forKey: storageKey),
                  let decoded = try? JSONDecoder().decode(AppSettings.self, from: data) {
            self.settings = decoded
        } else {
            self.settings = AppSettings()
        }
    }

    public var isSameProvider: Bool {
        guard let second = settings.secondaryEndpoint else { return false }
        return SettingsProbe.sameProvider(settings.primaryEndpoint, second)
    }

    public func endpoint(for slot: EndpointSlot) -> String? {
        switch slot {
        case .primary: return settings.primaryEndpoint
        case .secondary: return settings.secondaryEndpoint
        }
    }

    public func otherEndpoint(for slot: EndpointSlot) -> String? {
        switch slot {
        case .primary: return settings.secondaryEndpoint
        case .secondary: return settings.primaryEndpoint
        }
    }

    @discardableResult
    public func saveEndpoint(_ raw: String, for slot: EndpointSlot) -> Result<Void, SettingsEditError> {
        guard let normalized = SettingsProbe.normalizeEndpoint(raw) else {
            return .failure(.invalidHttpsUrl)
        }
        if let other = otherEndpoint(for: slot), SettingsProbe.sameProvider(normalized, other) {
            return .failure(.sameProvider)
        }
        switch slot {
        case .primary: settings.rpcPrimary = normalized
        case .secondary: settings.rpcSecondary = normalized
        }
        testRun = .idle
        persist()
        return .success(())
    }

    @discardableResult
    public func saveServerUrl(_ raw: String) -> Result<Void, SettingsEditError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            settings.serverUrl = ""
            testRun = .idle
            persist()
            return .success(())
        }
        guard let normalized = SettingsProbe.normalizeOrigin(trimmed) else {
            return .failure(.invalidHttpsUrl)
        }
        settings.serverUrl = normalized
        testRun = .idle
        persist()
        return .success(())
    }

    public func setExplorer(_ explorer: ExplorerOption) {
        settings.explorer = explorer
        persist()
    }

    public func setAppLock(_ enabled: Bool) async {
        guard !changingAppLock, enabled != settings.appLockEnabled else { return }
        changingAppLock = true
        appLockChangeFailed = false
        defer { changingAppLock = false }
        let reason = enabled ? "Turn on app lock for OpenSquadron." : "Turn off app lock for OpenSquadron."
        let ok = await biometrics.authenticate(reason: reason)
        if ok {
            settings.appLockEnabled = enabled
            persist()
        } else {
            appLockChangeFailed = true
        }
    }

    public func testEndpoints() async {
        guard testRun != .testing else { return }
        testRun = .testing
        let firstUrl = settings.primaryEndpoint
        let secondUrl = settings.secondaryEndpoint
        async let firstProbe = SettingsProbe.probe(endpoint: firstUrl, transport: transport)
        async let secondProbe: EndpointProbeOutcome = {
            guard let secondUrl else { return .failed }
            return await SettingsProbe.probe(endpoint: secondUrl, transport: transport)
        }()
        let (a, b) = await (firstProbe, secondProbe)
        guard testRun == .testing,
              firstUrl == settings.primaryEndpoint, secondUrl == settings.secondaryEndpoint else { return }
        let verdict = SettingsProbe.compare(a, b)
        testRun = .done(first: a, second: b, verdict: verdict)
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(settings) {
            defaults.set(data, forKey: storageKey)
        }
    }
}
