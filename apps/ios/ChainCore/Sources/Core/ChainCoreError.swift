import Foundation

/// Errors raised by the ChainCore embedded runtime and shared codecs.
public enum ChainCoreError: Error, Sendable, Equatable, LocalizedError {
    case runtimeUnavailable(String)
    case bundleIntegrityMismatch(expected: String, actual: String)
    case bundleDecompressionFailed(String)
    case invalidMethod(String)
    case javascriptException(String)
    case javascriptTimeout(String)
    case invalidOutput(String)
    case invalidEncoding(String)
    case invalidJSON(String)

    public var errorDescription: String? {
        switch self {
        case .runtimeUnavailable(let detail):
            return "JavaScriptCore runtime unavailable: \(detail)"
        case .bundleIntegrityMismatch(let expected, let actual):
            return "Embedded core bundle SHA-256 mismatch (expected \(expected), got \(actual))"
        case .bundleDecompressionFailed(let detail):
            return "Embedded core bundle decompression failed: \(detail)"
        case .invalidMethod(let method):
            return "Invalid embedded core method name: \(method)"
        case .javascriptException(let message):
            return "Embedded core error: \(message)"
        case .javascriptTimeout(let method):
            return "Embedded core call timed out: \(method)"
        case .invalidOutput(let detail):
            return "Embedded core returned unexpected output: \(detail)"
        case .invalidEncoding(let detail):
            return "Invalid encoding: \(detail)"
        case .invalidJSON(let detail):
            return "Invalid JSON: \(detail)"
        }
    }
}
