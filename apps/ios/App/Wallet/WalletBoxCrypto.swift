import Foundation
import Security
import Sodium

/// Errors produced by NaCl box key exchange and XSalsa20-Poly1305 authenticated encryption.
public enum WalletBoxCryptoError: Error, Equatable, Sendable {
    case keyGenerationFailed
    case randomGenerationFailed
    case invalidPublicKeyLength(Int)
    case invalidSecretKeyLength(Int)
    case invalidSharedSecretLength(Int)
    case invalidNonceLength(Int)
    case sharedSecretFailed
    case encryptionFailed
    case decryptionFailed
}

/// An X25519 key pair used for a wallet deeplink encryption channel.
///
/// Both Phantom (`https://docs.phantom.com/phantom-deeplinks/encryption`) and Solflare
/// (`https://docs.solflare.com/solflare/technical/deeplinks/encryption`) recommend generating a
/// fresh X25519 key pair for every `connect` session.
public struct WalletBoxKeyPair: Equatable, Sendable {
    public let publicKey: Data
    public let secretKey: Data

    public init(publicKey: Data, secretKey: Data) throws {
        guard publicKey.count == WalletBoxCrypto.publicKeyBytes else {
            throw WalletBoxCryptoError.invalidPublicKeyLength(publicKey.count)
        }
        guard secretKey.count == WalletBoxCrypto.secretKeyBytes else {
            throw WalletBoxCryptoError.invalidSecretKeyLength(secretKey.count)
        }
        self.publicKey = publicKey
        self.secretKey = secretKey
    }
}

/// NaCl box (`X25519` + `HSalsa20` + `XSalsa20-Poly1305`) primitives backed by `swift-sodium`
/// (`jedisct1/swift-sodium` pinned at `0.9.1`, libsodium).
///
/// Wire-compatible with TweetNaCl `nacl.box.before`, `nacl.box.after`, and `nacl.box.open.after`
/// used by Phantom (`https://docs.phantom.com/phantom-deeplinks/encryption`) and Solflare
/// (`https://docs.solflare.com/solflare/technical/deeplinks/encryption`).
public enum WalletBoxCrypto {
    public static let publicKeyBytes = 32
    public static let secretKeyBytes = 32
    public static let sharedSecretBytes = 32
    public static let nonceBytes = 24
    public static let macBytes = 16

    private static let sodium = Sodium()

    /// Generates a fresh X25519 key pair via libsodium `crypto_box_keypair`.
    public static func generateKeyPair() throws -> WalletBoxKeyPair {
        guard let pair = sodium.box.keyPair() else {
            throw WalletBoxCryptoError.keyGenerationFailed
        }
        return try WalletBoxKeyPair(
            publicKey: Data(pair.publicKey),
            secretKey: Data(pair.secretKey)
        )
    }

    /// Generates `count` cryptographically random bytes via Apple `SecRandomCopyBytes`.
    public static func randomBytes(count: Int) throws -> Data {
        guard count > 0 else { return Data() }
        var bytes = Data(count: count)
        let status = bytes.withUnsafeMutableBytes { rawBuf -> OSStatus in
            guard let base = rawBuf.baseAddress else { return errSecAllocate }
            return SecRandomCopyBytes(kSecRandomDefault, count, base)
        }
        guard status == errSecSuccess else {
            throw WalletBoxCryptoError.randomGenerationFailed
        }
        return bytes
    }

    /// Generates a fresh 24-byte nonce for a single NaCl box message.
    public static func generateNonce() throws -> Data {
        try randomBytes(count: nonceBytes)
    }

    /// Derives the 32-byte NaCl box shared secret (`crypto_box_beforenm` / `nacl.box.before`).
    /// Rejects malformed lengths and small-order X25519 peer public keys.
    public static func sharedSecret(
        peerPublicKey: Data,
        mySecretKey: Data
    ) throws -> Data {
        guard peerPublicKey.count == publicKeyBytes else {
            throw WalletBoxCryptoError.invalidPublicKeyLength(peerPublicKey.count)
        }
        guard mySecretKey.count == secretKeyBytes else {
            throw WalletBoxCryptoError.invalidSecretKeyLength(mySecretKey.count)
        }
        guard let shared = sodium.box.beforenm(
            recipientPublicKey: [UInt8](peerPublicKey),
            senderSecretKey: [UInt8](mySecretKey)
        ) else {
            throw WalletBoxCryptoError.sharedSecretFailed
        }
        return Data(shared)
    }

    /// Encrypts and authenticates `plaintext` using a precomputed `sharedSecret` and a caller-supplied
    /// 24-byte `nonce` (`crypto_secretbox_easy` == `crypto_box_easy_afternm` == `nacl.box.after`).
    public static func seal(
        plaintext: Data,
        nonce: Data,
        sharedSecret: Data
    ) throws -> Data {
        guard sharedSecret.count == sharedSecretBytes else {
            throw WalletBoxCryptoError.invalidSharedSecretLength(sharedSecret.count)
        }
        guard nonce.count == nonceBytes else {
            throw WalletBoxCryptoError.invalidNonceLength(nonce.count)
        }
        guard let cipher = sodium.secretBox.seal(
            message: [UInt8](plaintext),
            secretKey: [UInt8](sharedSecret),
            nonce: [UInt8](nonce)
        ) else {
            throw WalletBoxCryptoError.encryptionFailed
        }
        return Data(cipher)
    }

    /// Encrypts and authenticates `plaintext` with a fresh random 24-byte nonce.
    public static func seal(
        plaintext: Data,
        sharedSecret: Data
    ) throws -> (ciphertext: Data, nonce: Data) {
        let nonce = try generateNonce()
        let ciphertext = try seal(plaintext: plaintext, nonce: nonce, sharedSecret: sharedSecret)
        return (ciphertext, nonce)
    }

    /// Authenticates and decrypts `ciphertext` with `nonce` and precomputed `sharedSecret`
    /// (`crypto_box_open_easy_afternm` == `nacl.box.open.after`).
    public static func open(
        ciphertext: Data,
        nonce: Data,
        sharedSecret: Data
    ) throws -> Data {
        guard sharedSecret.count == sharedSecretBytes else {
            throw WalletBoxCryptoError.invalidSharedSecretLength(sharedSecret.count)
        }
        guard nonce.count == nonceBytes else {
            throw WalletBoxCryptoError.invalidNonceLength(nonce.count)
        }
        guard ciphertext.count >= macBytes else {
            throw WalletBoxCryptoError.decryptionFailed
        }
        guard let plaintext = sodium.box.open(
            authenticatedCipherText: [UInt8](ciphertext),
            beforenm: [UInt8](sharedSecret),
            nonce: [UInt8](nonce)
        ) else {
            throw WalletBoxCryptoError.decryptionFailed
        }
        return Data(plaintext)
    }
}
