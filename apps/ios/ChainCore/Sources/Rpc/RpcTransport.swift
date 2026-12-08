import Foundation

/// Injectable HTTP boundary for JSON-RPC requests so offline tests verify every protocol path.
public protocol RpcTransport: Sendable {
    func post(endpoint: URL, body: Data) async throws -> Data
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// Ephemeral, non-caching, non-redirecting HTTPS JSON-RPC transport backed by `URLSession`.
public final class URLSessionRpcTransport: RpcTransport, @unchecked Sendable {
    private let session: URLSession
    private let timeoutInterval: TimeInterval
    private let maxResponseBytes: Int
    private let delegate = NoRedirectDelegate()

    public init(
        timeoutInterval: TimeInterval = 15,
        maxResponseBytes: Int = 16 * 1024 * 1024
    ) throws {
        guard timeoutInterval > 0 else {
            throw RpcError.invalidArgument("RPC timeout must be positive")
        }
        guard maxResponseBytes >= 1 && maxResponseBytes <= 64 * 1024 * 1024 else {
            throw RpcError.invalidArgument("RPC maxResponseBytes out of bounds")
        }
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = timeoutInterval
        config.timeoutIntervalForResource = timeoutInterval
        self.session = URLSession(configuration: config)
        self.timeoutInterval = timeoutInterval
        self.maxResponseBytes = maxResponseBytes
    }

    public func post(endpoint: URL, body: Data) async throws -> Data {
        guard let scheme = endpoint.scheme?.lowercased(), scheme == "https" else {
            throw RpcError.invalidEndpoint("RPC transport requires HTTPS")
        }

        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeoutInterval)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store, no-cache", forHTTPHeaderField: "Cache-Control")

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request, delegate: delegate)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlError as URLError where urlError.code == .cancelled {
            throw CancellationError()
        } catch {
            throw RpcError.transport("Network request failed")
        }

        guard let http = response as? HTTPURLResponse else {
            throw RpcError.transport("Non-HTTP response from RPC endpoint")
        }
        guard http.statusCode == 200 else {
            // Never echo response bodies in errors; endpoints or proxies may include sensitive metadata.
            throw RpcError.httpStatus(http.statusCode)
        }
        guard data.count <= maxResponseBytes else {
            throw RpcError.transport("RPC response exceeds limit")
        }
        return data
    }
}
