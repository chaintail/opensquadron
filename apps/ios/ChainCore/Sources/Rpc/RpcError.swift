import Foundation

/// A non-acknowledgeable signing-path Stop raised when two independent RPC endpoints disagree.
/// Deliberately carries no account payload so callers cannot accidentally display or sign unverified bytes.
public struct VerificationMismatchError: Error, Sendable, Equatable, LocalizedError {
    public let read: RpcVerifiedRead

    public init(read: RpcVerifiedRead) {
        self.read = read
    }

    public var errorDescription: String? {
        "The RPC endpoints disagree. Signing stopped."
    }
}

/// Errors raised by `SolanaRpcClient`, `RpcTransport`, and `LookupTables`.
public enum RpcError: Error, Sendable, Equatable, LocalizedError {
    case invalidEndpoint(String)
    case invalidArgument(String)
    case missingVerificationEndpoint
    case sameProviderDomain(String)
    case transport(String)
    case httpStatus(Int)
    case protocolViolation(String)
    case rpcResponse(code: Int64, message: String)

    public var errorDescription: String? {
        switch self {
        case .invalidEndpoint(let detail):
            return "Invalid RPC endpoint: \(detail)"
        case .invalidArgument(let detail):
            return "Invalid RPC argument: \(detail)"
        case .missingVerificationEndpoint:
            return "Two independent RPC endpoints are required for signing verification."
        case .sameProviderDomain(let domain):
            return "Verification requires independent RPC provider domains (both resolve to \(domain))."
        case .transport(let detail):
            return "RPC transport error: \(detail)"
        case .httpStatus(let code):
            return "RPC HTTP status \(code)"
        case .protocolViolation(let detail):
            return "RPC protocol violation: \(detail)"
        case .rpcResponse(let code, _):
            return "RPC returned error \(code)"
        }
    }
}
