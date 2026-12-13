import Foundation

/// Quotes are anonymous, unsigned, and contain only the vault's public address,
/// token mints and trade limits. No wallet, session token or API key crosses here.
public protocol SwapBuildTransport: Sendable {
    func fetch(_ url: URL) async throws -> Data
}

private final class SwapRedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) { completionHandler(nil) }
}

private actor SwapHTTPS: SwapBuildTransport {
    static let live = SwapHTTPS()
    private var nextRequest = ContinuousClock.now
    private let session: URLSession
    private init() {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 10
        session = URLSession(configuration: config)
    }

    func fetch(_ url: URL) async throws -> Data {
        guard url.scheme == "https", url.host == "api.jup.ag", url.path == "/swap/v2/build",
              url.user == nil, url.password == nil, url.port == nil else { throw SwapError.unsafe }
        // Respect the anonymous Build endpoint limit across simultaneous screens.
        while nextRequest > .now {
            try await Task.sleep(until: nextRequest, clock: .continuous)
        }
        try Task.checkCancellation()
        nextRequest = .now.advanced(by: .milliseconds(2_100))
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 8)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let (bytes, response) = try await session.bytes(for: request, delegate: SwapRedirectGuard())
        guard let response = response as? HTTPURLResponse, response.url == url, response.statusCode == 200,
              response.expectedContentLength <= JupiterBuildClient.maxBytes else { throw SwapError.provider }
        var data = Data()
        for try await byte in bytes {
            guard data.count < JupiterBuildClient.maxBytes else { throw SwapError.provider }
            data.append(byte)
        }
        return data
    }
}

public struct SwapInput: Equatable, Sendable {
    public static let slippageChoices: [UInt16] = [10, 50, 100, 200]
    public let multisig: String
    public let vaultIndex: UInt8
    public let vault: String
    public let sell: SwapAsset
    public let buy: SwapAsset
    public let amount: UInt64
    public let slippageBps: UInt16

    public init(
        multisig: String, vaultIndex: UInt8, sell: SwapAsset, buy: SwapAsset, amount: String, slippageBps: UInt16
    ) throws {
        guard Self.slippageChoices.contains(slippageBps) else { throw SwapError.quote }
        try self.init(
            multisig: multisig, index: vaultIndex, sell: sell, buy: buy,
            raw: VaultTransferAmount.parse(amount, decimals: sell.decimals), bps: slippageBps
        )
    }

    init(multisig: String, index: UInt8, sell: SwapAsset, buy: SwapAsset, raw: UInt64, bps: UInt16) throws {
        guard sell.tokenMint != buy.tokenMint, raw > 0, (1...200).contains(bps) else { throw SwapError.quote }
        self.multisig = multisig
        self.vaultIndex = index
        self.vault = try SquadsPda.vault(multisig: multisig, index: index).address
        self.sell = sell
        self.buy = buy
        self.amount = raw
        self.slippageBps = bps
    }
}

public struct SwapQuote: Equatable, Sendable {
    public static let lifetime: TimeInterval = 30
    public let input: SwapInput
    public let swap: JupiterSwap
    public let lookupTables: [String]
    public let started: Date
    public let reportedImpact: String
    public let contextSlot: UInt64?
    let initiated: ContinuousClock.Instant

    public func age(at now: Date = Date()) -> TimeInterval { now.timeIntervalSince(started) }

    public func isFresh(at now: Date = Date()) -> Bool {
        let age = age(at: now)
        return age >= 0 && age < Self.lifetime && initiated.duration(to: .now) < .seconds(30)
    }

    func check(slot: UInt64? = nil, now: Date = Date()) throws {
        guard isFresh(at: now) else { throw SwapError.expired }
        if let slot, let observed = contextSlot, max(slot, observed) - min(slot, observed) > 75 { throw SwapError.expired }
    }
}

public struct SwapRequest: Equatable, Sendable {
    public let quote: SwapQuote
    public let creator: String
    public init(quote: SwapQuote, creator: String) {
        self.quote = quote
        self.creator = creator
    }
}

public struct JupiterBuildClient: Sendable {
    static let maxBytes = 192 * 1_024
    private let transport: any SwapBuildTransport

    public init(transport: (any SwapBuildTransport)? = nil) { self.transport = transport ?? SwapHTTPS.live }

    public func quote(_ input: SwapInput) async throws -> SwapQuote {
        do {
            return try await build(input, venues: nil)
        } catch SwapError.route where input.sell != .usdt && input.buy != .usdt {
            // Reject split and unknown routes. A new direct quote can only appear
            // before review. It must pass the same complete account checks.
            return try await build(input, venues: [.one])
        }
    }

    func freshPrice(_ swap: JupiterSwap, input: SwapInput) async throws -> SwapQuote {
        let current = try await build(input, venues: swap.venues)
        guard current.swap.venues == swap.venues, current.swap.source == swap.source,
              current.swap.destination == swap.destination, current.swap.vault == swap.vault
        else { throw SwapError.changed }
        try swap.checkPrice(current.swap.quoted)
        return current
    }

    func build(_ input: SwapInput, venues: [SwapVenue]?) async throws -> SwapQuote {
        var parts = URLComponents()
        parts.scheme = "https"
        parts.host = "api.jup.ag"
        parts.path = "/swap/v2/build"
        var fields = [
            ("inputMint", input.sell.tokenMint), ("outputMint", input.buy.tokenMint), ("amount", String(input.amount)),
            ("slippageBps", String(input.slippageBps)), ("taker", input.vault),
            ("wrapAndUnwrapSol", input.sell == .sol || input.buy == .sol ? "true" : "false"),
            ("maxAccounts", "48"), ("dexes", (venues ?? [.one, .byreal, .raydium]).map(\.label).joined(separator: ","))
        ]
        if venues?.count == 1 { fields.append(("onlyDirectRoutes", "true")) }
        parts.queryItems = fields.map { URLQueryItem(name: $0.0, value: $0.1) }
        guard let url = parts.url else { throw SwapError.provider }
        let started = Date(), initiated = ContinuousClock.now
        let data: Data
        do { data = try await transport.fetch(url) }
        catch {
            try Task.checkCancellation()
            throw SwapError.provider
        }
        try Task.checkCancellation()
        let result = try Self.parse(data, input: input, started: started, initiated: initiated)
        if let venues, result.swap.venues != venues { throw SwapError.route }
        try result.check()
        return result
    }
}

extension JupiterSwap {
    /// Require a competitive frozen minimum as well as sufficient simulated output.
    /// A compromised provider cannot use a tiny quote to remove slippage protection.
    func checkPrice(_ actual: UInt64) throws {
        guard actual >= minimum, try JupiterSwap.floor(actual, bps: slippageBps) <= quoted else {
            throw SwapError.price
        }
    }
}
