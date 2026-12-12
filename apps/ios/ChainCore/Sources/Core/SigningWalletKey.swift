import Foundation
import JavaScriptCore

/// A Solana address can identify a program or a point that no normal wallet
/// could sign for. Enforce the same strict Ed25519 point checks as the Web form.
public enum SigningWalletKey {
    public static func isValid(_ address: String) -> Bool {
        guard (32...44).contains(address.utf8.count),
              let key = try? Base58.decodePublicKey(address),
              Base58.encode(key) == address else { return false }
        return verifier.accepts(key)
    }

    private static let verifier = PublicKeyVerifier()
}

private final class PublicKeyVerifier: @unchecked Sendable {
    private let queue = DispatchQueue(label: "opensquadron.chaincore.public-key")
    private var context: JSContext?
    private var results: [Data: Bool] = [:]

    func accepts(_ key: Data) -> Bool {
        queue.sync {
            if let known = results[key] { return known }
            if context == nil {
                guard let compressed = Data(base64Encoded: WalletKeyBundle.compressed.joined()),
                      let bytes = try? (compressed as NSData).decompressed(using: .zlib) as Data,
                      ByteCodec.sha256Hex(bytes) == WalletKeyBundle.sha256,
                      let script = String(data: bytes, encoding: .utf8),
                      let js = JSContext() else { return false }
                js.evaluateScript(script)
                guard js.exception == nil else { return false }
                context = js
            }
            guard let js = context, let module = js.objectForKeyedSubscript("SquadronKey"),
                  let value = module.invokeMethod("check", withArguments: [ByteCodec.hexEncode(key)]),
                  js.exception == nil, value.isBoolean else { return false }
            let valid = value.toBool()
            if results.count >= 64 { results.removeAll(keepingCapacity: true) }
            results[key] = valid
            return valid
        }
    }
}
