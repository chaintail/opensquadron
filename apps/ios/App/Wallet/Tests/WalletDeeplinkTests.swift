import ChainCore
import CryptoKit
@testable import OpenSquadron
import XCTest

private final class RecordingURLOpener: WalletURLOpening, @unchecked Sendable {
    private let lock = NSLock()
    var installedSchemes: Set<String>
    var shouldSucceedOpen: Bool
    private(set) var queriedSchemes: [String] = []
    private(set) var openedURLs: [URL] = []
    var onOpen: ((URL) -> Void)?

    init(
        installedSchemes: Set<String> = ["phantom", "solflare"],
        shouldSucceedOpen: Bool = true
    ) {
        self.installedSchemes = installedSchemes
        self.shouldSucceedOpen = shouldSucceedOpen
    }

    @MainActor
    func canOpenURL(_ url: URL) -> Bool {
        let scheme = url.scheme?.lowercased() ?? ""
        return lock.withLock {
            queriedSchemes.append(scheme)
            return installedSchemes.contains(scheme)
        }
    }

    @MainActor
    func open(_ url: URL) async -> Bool {
        let callback: ((URL) -> Void)? = lock.withLock {
            openedURLs.append(url)
            return onOpen
        }
        let ok = lock.withLock { shouldSucceedOpen }
        if ok {
            callback?(url)
        }
        return ok
    }

    func resetOpened() {
        lock.withLock { openedURLs.removeAll() }
    }
}

/// Simulates the wallet side (Phantom or Solflare) for offline protocol round-trip tests.
private struct MockWalletAppPeer {
    let wallet: WalletApp
    let encryptionKeys: WalletBoxKeyPair
    let signingKey: Curve25519.Signing.PrivateKey
    let sessionToken: String

    init(wallet: WalletApp, sessionToken: String = "opaque-session-token-v1") throws {
        self.wallet = wallet
        self.encryptionKeys = try WalletBoxCrypto.generateKeyPair()
        self.signingKey = Curve25519.Signing.PrivateKey()
        self.sessionToken = sessionToken
    }

    var solanaPublicKey: String {
        Base58.encode(signingKey.publicKey.rawRepresentation)
    }

    func approveConnect(outboundURL: URL) throws -> URL {
        let params = queryDict(outboundURL)
        let dappPubB58 = try XCTUnwrap(params["dapp_encryption_public_key"])
        let redirectStr = try XCTUnwrap(params["redirect_link"])
        let dappPub = try Base58.decode(dappPubB58)

        let shared = try WalletBoxCrypto.sharedSecret(
            peerPublicKey: dappPub,
            mySecretKey: encryptionKeys.secretKey
        )
        let payload = StrictJSON.encodeData(.object([
            "public_key": .string(solanaPublicKey),
            "session": .string(sessionToken),
        ]), sortedKeys: true)
        let (cipher, nonce) = try WalletBoxCrypto.seal(plaintext: payload, sharedSecret: shared)

        let peerParam = wallet == .phantom ? "phantom_encryption_public_key" : "solflare_encryption_public_key"
        var comps = try XCTUnwrap(URLComponents(string: redirectStr))
        comps.queryItems = [
            URLQueryItem(name: peerParam, value: Base58.encode(encryptionKeys.publicKey)),
            URLQueryItem(name: "nonce", value: Base58.encode(nonce)),
            URLQueryItem(name: "data", value: Base58.encode(cipher)),
        ]
        return try XCTUnwrap(comps.url)
    }

    func decryptSignRequest(outboundURL: URL) throws -> (transactionBytes: Data, session: String, redirectLink: String, requestNonce: Data, sharedSecret: Data) {
        let params = queryDict(outboundURL)
        let dappPub = try Base58.decode(try XCTUnwrap(params["dapp_encryption_public_key"]))
        let nonce = try Base58.decode(try XCTUnwrap(params["nonce"]))
        let payloadCipher = try Base58.decode(try XCTUnwrap(params["payload"]))
        let redirectStr = try XCTUnwrap(params["redirect_link"])

        let shared = try WalletBoxCrypto.sharedSecret(
            peerPublicKey: dappPub,
            mySecretKey: encryptionKeys.secretKey
        )
        let plain = try WalletBoxCrypto.open(ciphertext: payloadCipher, nonce: nonce, sharedSecret: shared)
        let obj = try XCTUnwrap(try StrictJSON.parse(plain).objectValue)
        let txBytes = try Base58.decode(try XCTUnwrap(obj["transaction"]?.stringValue))
        let session = try XCTUnwrap(obj["session"]?.stringValue)
        return (txBytes, session, redirectStr, nonce, shared)
    }

    func approveSign(
        outboundURL: URL,
        overrideSignedWire: ((Data) throws -> Data)? = nil,
        overrideNonce: Data? = nil,
        tamperCiphertext: Bool = false
    ) throws -> URL {
        let req = try decryptSignRequest(outboundURL: outboundURL)
        XCTAssertEqual(req.session, sessionToken)

        let signedWire: Data
        if let overrideSignedWire {
            signedWire = try overrideSignedWire(req.transactionBytes)
        } else {
            // Wire layout: [1 (sig count)] [64 zero sig bytes] [message...]
            let message = req.transactionBytes.subdata(in: 65..<req.transactionBytes.count)
            let sig = try signingKey.signature(for: message)
            var out = Data([1])
            out.append(sig)
            out.append(message)
            signedWire = out
        }

        let responsePlain = StrictJSON.encodeData(.object([
            "transaction": .string(Base58.encode(signedWire)),
        ]), sortedKeys: true)
        let responseNonce = try overrideNonce ?? WalletBoxCrypto.generateNonce()
        var cipher = try WalletBoxCrypto.seal(
            plaintext: responsePlain,
            nonce: responseNonce,
            sharedSecret: req.sharedSecret
        )
        if tamperCiphertext && !cipher.isEmpty {
            cipher[cipher.count - 1] ^= 0x01
        }

        var comps = try XCTUnwrap(URLComponents(string: req.redirectLink))
        comps.queryItems = [
            URLQueryItem(name: "nonce", value: Base58.encode(responseNonce)),
            URLQueryItem(name: "data", value: Base58.encode(cipher)),
        ]
        return try XCTUnwrap(comps.url)
    }

    func approveMemberAlert(outbound: URL, expected: MemberAlertSignIn, tamper: Bool = false) throws -> URL {
        let query = queryDict(outbound)
        let key = try Base58.decode(XCTUnwrap(query["dapp_encryption_public_key"]))
        let requestNonce = try Base58.decode(XCTUnwrap(query["nonce"]))
        let box = try Base58.decode(XCTUnwrap(query["payload"]))
        let shared = try WalletBoxCrypto.sharedSecret(peerPublicKey: key, mySecretKey: encryptionKeys.secretKey)
        let data = try WalletBoxCrypto.open(ciphertext: box, nonce: requestNonce, sharedSecret: shared)
        let body = try XCTUnwrap(StrictJSON.parse(data).objectValue)
        XCTAssertEqual(Set(body.keys), ["session", "message", "display"])
        XCTAssertEqual(body["display"]?.stringValue, "utf8")
        XCTAssertEqual(body["session"]?.stringValue, sessionToken)
        let message = try Base58.decode(XCTUnwrap(body["message"]?.stringValue))
        XCTAssertEqual(message, Data(expected.message.utf8))
        let signature = try signingKey.signature(for: tamper ? message + Data([0]) : message)
        let answer = StrictJSON.encodeData(.object(["signature": .string(Base58.encode(signature))]), sortedKeys: true)
        let nonce = try WalletBoxCrypto.generateNonce()
        let cipher = try WalletBoxCrypto.seal(plaintext: answer, nonce: nonce, sharedSecret: shared)
        var response = try XCTUnwrap(URLComponents(string: XCTUnwrap(query["redirect_link"])))
        response.queryItems = [
            URLQueryItem(name: "nonce", value: Base58.encode(nonce)),
            URLQueryItem(name: "data", value: Base58.encode(cipher)),
        ]
        return try XCTUnwrap(response.url)
    }

    func errorRedirect(outboundURL: URL, code: Int, message: String) throws -> URL {
        let params = queryDict(outboundURL)
        let redirectStr = try XCTUnwrap(params["redirect_link"])
        var comps = try XCTUnwrap(URLComponents(string: redirectStr))
        comps.queryItems = [
            URLQueryItem(name: "errorCode", value: String(code)),
            URLQueryItem(name: "errorMessage", value: message),
        ]
        return try XCTUnwrap(comps.url)
    }

    private func queryDict(_ url: URL) -> [String: String] {
        var out: [String: String] = [:]
        for item in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
            out[item.name] = item.value ?? ""
        }
        return out
    }
}

final class WalletDeeplinkTests: XCTestCase {

    // MARK: - 1. NaCl Box Encryption Round-Trip & Published Test Vector

    /// Verifies `WalletBoxCrypto` (`swift-sodium` 0.9.1) byte-for-byte against the published DJB NaCl /
    /// libsodium `test/default/box.c`, `box2.c`, and `box.exp` test vector, including small-order key rejection.
    func testNaClBoxMatchesPublishedVectorAndRejectsSmallOrderKeys() throws {
        // Published NaCl / libsodium `test/default/box.c` and `box2.c` inputs:
        let aliceSk = Data([
            0x77, 0x07, 0x6d, 0x0a, 0x73, 0x18, 0xa5, 0x7d,
            0x3c, 0x16, 0xc1, 0x72, 0x51, 0xb2, 0x66, 0x45,
            0xdf, 0x4c, 0x2f, 0x87, 0xeb, 0xc0, 0x99, 0x2a,
            0xb1, 0x77, 0xfb, 0xa5, 0x1d, 0xb9, 0x2c, 0x2a,
        ])
        let alicePk = Data([
            0x85, 0x20, 0xf0, 0x09, 0x89, 0x30, 0xa7, 0x54,
            0x74, 0x8b, 0x7d, 0xdc, 0xb4, 0x3e, 0xf7, 0x5a,
            0x0d, 0xbf, 0x3a, 0x0d, 0x26, 0x38, 0x1a, 0xf4,
            0xeb, 0xa4, 0xa9, 0x8e, 0xaa, 0x9b, 0x4e, 0x6a,
        ])
        let bobSk = Data([
            0x5d, 0xab, 0x08, 0x7e, 0x62, 0x4a, 0x8a, 0x4b,
            0x79, 0xe1, 0x7f, 0x8b, 0x83, 0x80, 0x0e, 0xe6,
            0x6f, 0x3b, 0xb1, 0x29, 0x26, 0x18, 0xb6, 0xfd,
            0x1c, 0x2f, 0x8b, 0x27, 0xff, 0x88, 0xe0, 0xeb,
        ])
        let bobPk = Data([
            0xde, 0x9e, 0xdb, 0x7d, 0x7b, 0x7d, 0xc1, 0xb4,
            0xd3, 0x5b, 0x61, 0xc2, 0xec, 0xe4, 0x35, 0x37,
            0x3f, 0x83, 0x43, 0xc8, 0x5b, 0x78, 0x67, 0x4d,
            0xad, 0xfc, 0x7e, 0x14, 0x6f, 0x88, 0x2b, 0x4f,
        ])
        let nonce = Data([
            0x69, 0x69, 0x6e, 0xe9, 0x55, 0xb6, 0x2b, 0x73,
            0xcd, 0x62, 0xbd, 0xa8, 0x75, 0xfc, 0x73, 0xd6,
            0x82, 0x19, 0xe0, 0x03, 0x6b, 0x7a, 0x0b, 0x37,
        ])
        let plaintext = Data([
            0xbe, 0x07, 0x5f, 0xc5, 0x3c, 0x81, 0xf2, 0xd5,
            0xcf, 0x14, 0x13, 0x16, 0xeb, 0xeb, 0x0c, 0x7b,
            0x52, 0x28, 0xc5, 0x2a, 0x4c, 0x62, 0xcb, 0xd4,
            0x4b, 0x66, 0x84, 0x9b, 0x64, 0x24, 0x4f, 0xfc,
            0xe5, 0xec, 0xba, 0xaf, 0x33, 0xbd, 0x75, 0x1a,
            0x1a, 0xc7, 0x28, 0xd4, 0x5e, 0x6c, 0x61, 0x29,
            0x6c, 0xdc, 0x3c, 0x01, 0x23, 0x35, 0x61, 0xf4,
            0x1d, 0xb6, 0x6c, 0xce, 0x31, 0x4a, 0xdb, 0x31,
            0x0e, 0x3b, 0xe8, 0x25, 0x0c, 0x46, 0xf0, 0x6d,
            0xce, 0xea, 0x3a, 0x7f, 0xa1, 0x34, 0x80, 0x57,
            0xe2, 0xf6, 0x55, 0x6a, 0xd6, 0xb1, 0x31, 0x8a,
            0x02, 0x4a, 0x83, 0x8f, 0x21, 0xaf, 0x1f, 0xde,
            0x04, 0x89, 0x77, 0xeb, 0x48, 0xf5, 0x9f, 0xfd,
            0x49, 0x24, 0xca, 0x1c, 0x60, 0x90, 0x2e, 0x52,
            0xf0, 0xa0, 0x89, 0xbc, 0x76, 0x89, 0x70, 0x40,
            0xe0, 0x82, 0xf9, 0x37, 0x76, 0x38, 0x48, 0x64,
            0x5e, 0x07, 0x05,
        ])
        // Published `test/default/box.exp` ciphertext (16-byte MAC + 131-byte ciphertext = 147 bytes):
        let expectedCiphertext = Data([
            0xf3, 0xff, 0xc7, 0x70, 0x3f, 0x94, 0x00, 0xe5,
            0x2a, 0x7d, 0xfb, 0x4b, 0x3d, 0x33, 0x05, 0xd9,
            0x8e, 0x99, 0x3b, 0x9f, 0x48, 0x68, 0x12, 0x73,
            0xc2, 0x96, 0x50, 0xba, 0x32, 0xfc, 0x76, 0xce,
            0x48, 0x33, 0x2e, 0xa7, 0x16, 0x4d, 0x96, 0xa4,
            0x47, 0x6f, 0xb8, 0xc5, 0x31, 0xa1, 0x18, 0x6a,
            0xc0, 0xdf, 0xc1, 0x7c, 0x98, 0xdc, 0xe8, 0x7b,
            0x4d, 0xa7, 0xf0, 0x11, 0xec, 0x48, 0xc9, 0x72,
            0x71, 0xd2, 0xc2, 0x0f, 0x9b, 0x92, 0x8f, 0xe2,
            0x27, 0x0d, 0x6f, 0xb8, 0x63, 0xd5, 0x17, 0x38,
            0xb4, 0x8e, 0xee, 0xe3, 0x14, 0xa7, 0xcc, 0x8a,
            0xb9, 0x32, 0x16, 0x45, 0x48, 0xe5, 0x26, 0xae,
            0x90, 0x22, 0x43, 0x68, 0x51, 0x7a, 0xcf, 0xea,
            0xbd, 0x6b, 0xb3, 0x73, 0x2b, 0xc0, 0xe9, 0xda,
            0x99, 0x83, 0x2b, 0x61, 0xca, 0x01, 0xb6, 0xde,
            0x56, 0x24, 0x4a, 0x9e, 0x88, 0xd5, 0xf9, 0xb3,
            0x79, 0x73, 0xf6, 0x22, 0xa4, 0x3d, 0x14, 0xa6,
            0x59, 0x9b, 0x1f, 0x65, 0x4c, 0xb4, 0x5a, 0x74,
            0xe3, 0x55, 0xa5,
        ])

        let aliceShared = try WalletBoxCrypto.sharedSecret(peerPublicKey: bobPk, mySecretKey: aliceSk)
        let bobShared = try WalletBoxCrypto.sharedSecret(peerPublicKey: alicePk, mySecretKey: bobSk)
        XCTAssertEqual(aliceShared, bobShared)

        let sealed = try WalletBoxCrypto.seal(plaintext: plaintext, nonce: nonce, sharedSecret: aliceShared)
        XCTAssertEqual(sealed, expectedCiphertext)

        let opened = try WalletBoxCrypto.open(ciphertext: expectedCiphertext, nonce: nonce, sharedSecret: bobShared)
        XCTAssertEqual(opened, plaintext)

        // Small-order point from `libsodium/test/default/box.c` must be rejected.
        let smallOrderPk = Data([
            0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae,
            0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f, 0xc4, 0x6a,
            0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd,
            0x86, 0x62, 0x05, 0x16, 0x5f, 0x49, 0xb8, 0x00,
        ])
        XCTAssertThrowsError(try WalletBoxCrypto.sharedSecret(peerPublicKey: smallOrderPk, mySecretKey: aliceSk))
    }

    func testGeneratedEncryptionRoundTripsAndRejectsTampering() throws {
        let dapp = try WalletBoxCrypto.generateKeyPair()
        let wallet = try WalletBoxCrypto.generateKeyPair()
        let sharedA = try WalletBoxCrypto.sharedSecret(peerPublicKey: wallet.publicKey, mySecretKey: dapp.secretKey)
        let sharedB = try WalletBoxCrypto.sharedSecret(peerPublicKey: dapp.publicKey, mySecretKey: wallet.secretKey)
        XCTAssertEqual(sharedA, sharedB)

        let payloads: [Data] = [
            Data(),
            Data(#"{"public_key":"11111111111111111111111111111111","session":"abc"}"#.utf8),
            Data(repeating: 0x42, count: 1232),
        ]
        for msg in payloads {
            let (cipher, nonce) = try WalletBoxCrypto.seal(plaintext: msg, sharedSecret: sharedA)
            XCTAssertEqual(cipher.count, msg.count + WalletBoxCrypto.macBytes)
            let opened = try WalletBoxCrypto.open(ciphertext: cipher, nonce: nonce, sharedSecret: sharedB)
            XCTAssertEqual(opened, msg)

            var tampered = cipher
            tampered[0] ^= 0x80
            XCTAssertThrowsError(try WalletBoxCrypto.open(ciphertext: tampered, nonce: nonce, sharedSecret: sharedB))

            var wrongNonce = nonce
            wrongNonce[0] ^= 0x01
            XCTAssertThrowsError(try WalletBoxCrypto.open(ciphertext: cipher, nonce: wrongNonce, sharedSecret: sharedB))
        }
    }

    // MARK: - 2. Connect, SignTransaction (Sign-Only), and Disconnect URL Builders & Parsers

    func testConnectAndSignTransactionRoundTripForPhantomAndSolflare() async throws {
        for wallet in [WalletApp.phantom, WalletApp.solflare] {
            let opener = RecordingURLOpener(installedSchemes: [wallet.queryScheme])
            let secrets = InMemoryWalletSecretStore()
            let metadata = InMemoryWalletMetadataStore()
            let peer = try MockWalletAppPeer(wallet: wallet)
            let manager = DeeplinkWalletManager(
                appURL: URL(string: "https://app.opensquadron.com")!,
                urlOpener: opener,
                secretStore: secrets,
                metadataStore: metadata,
                nowProvider: { 1_700_000_000_000 }
            )

            // Available wallets checks the documented scheme query (`phantom://` / `solflare://`).
            let descriptors = await manager.availableWallets()
            XCTAssertEqual(descriptors.first(where: { $0.app == wallet })?.installed, true)
            let otherWallet: WalletApp = wallet == .phantom ? .solflare : .phantom
            XCTAssertEqual(descriptors.first(where: { $0.app == otherWallet })?.installed, false)

            // 1. Connect
            opener.onOpen = { url in
                XCTAssertEqual(url.scheme, "https")
                XCTAssertEqual(url.host, wallet == .phantom ? "phantom.com" : "solflare.com")
                XCTAssertEqual(url.path, "/ul/v1/connect")
                let redirect = try! peer.approveConnect(outboundURL: url)
                let disposition = manager.handleRedirect(redirect)
                XCTAssertEqual(disposition, .handledSuccess(.connect))
            }
            let session = try await manager.connect(wallet)
            XCTAssertEqual(session.wallet, wallet)
            XCTAssertEqual(session.publicKey, peer.solanaPublicKey)
            XCTAssertEqual(manager.identity?.walletName, wallet.displayName)
            XCTAssertEqual(manager.identity?.publicKey, peer.solanaPublicKey)

            // 2. SignTransaction (strictly sign-only: `/ul/v1/signTransaction`, NEVER signAndSendTransaction)
            let unsigned = try makeUnsignedVoteTx(memberKey: peer.solanaPublicKey)
            opener.onOpen = { url in
                XCTAssertEqual(url.path, "/ul/v1/signTransaction")
                XCTAssertFalse(url.absoluteString.contains("signAndSend"))
                let redirect = try! peer.approveSign(outboundURL: url)
                let disposition = manager.handleRedirect(redirect)
                XCTAssertEqual(disposition, .handledSuccess(.sign))
            }
            let signed = try await manager.signTransaction(unsigned)
            let verifiedSig = try SignedTransactionVerifier.verify(
                unsigned: unsigned,
                returned: signed,
                expectedMemberKey: peer.solanaPublicKey
            )
            XCTAssertEqual(signed.signature, verifiedSig)

            // 3. Disconnect
            opener.onOpen = { url in
                XCTAssertEqual(url.path, "/ul/v1/disconnect")
                let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                let redirectStr = params.first(where: { $0.name == "redirect_link" })?.value ?? ""
                let disposition = manager.handleRedirect(URL(string: redirectStr)!)
                XCTAssertEqual(disposition, .handledSuccess(.disconnect))
            }
            await manager.disconnect()
            XCTAssertNil(manager.currentSession)
            XCTAssertNil(manager.identity)
        }
    }

    func testAlertProofIsScopedExactAndNotATransaction() async throws {
        for wallet in [WalletApp.phantom, WalletApp.solflare] {
            let peer = try MockWalletAppPeer(wallet: wallet)
            let opener = RecordingURLOpener()
            let clock = MutableTestClock(nowMs: 1_700_000_000_000)
            let metadata = InMemoryWalletMetadataStore()
            let manager = DeeplinkWalletManager(
                urlOpener: opener, secretStore: InMemoryWalletSecretStore(), metadataStore: metadata,
                nowProvider: { clock.nowMs }
            )
            opener.onOpen = { url in _ = manager.handleRedirect(try! peer.approveConnect(outboundURL: url)) }
            let member = try await manager.connect(wallet)
            let multisig = Base58.encode(Data(repeating: 7, count: 32))
            let proof = try MemberAlertSignIn(address: member.publicKey, multisig: multisig,
                apiOrigin: MemberAlertSignIn.apiOrigin, now: clock.nowMs)
            XCTAssertEqual(proof.message, """
            app.opensquadron.com wants you to sign in with your Solana account:
            \(member.publicKey)

            Manage member alerts for \(multisig) at https://api.opensquadron.com.

            URI: https://app.opensquadron.com/
            Version: 1
            Chain ID: mainnet
            Nonce: \(proof.nonce)
            Issued At: 2023-11-14T22:13:20.000Z
            Expiration Time: 2023-11-14T22:23:20.000Z
            """)
            XCTAssertEqual(proof.nonce.count, 32)
            XCTAssertTrue(WalletDeeplinkProtocol.isValidRequestId(proof.nonce))
            opener.onOpen = { url in
                XCTAssertEqual(url.path, "/ul/v1/signMessage")
                XCTAssertNil(manager.outstandingRequest)
                let response = try! peer.approveMemberAlert(outbound: url, expected: proof)
                XCTAssertEqual(manager.handleRedirect(response), .handledSuccess(.alerts))
                XCTAssertEqual(manager.handleRedirect(response), .ignored)
            }
            let signature = try await manager.signMemberAlert(proof)
            XCTAssertTrue(proof.verify(signature: signature))
            XCTAssertNil(metadata.load().pendingRequest)
            XCTAssertNil(metadata.load().coldStartCompletion)
            do { _ = try await manager.signMemberAlert(proof); XCTFail("Reused a SIWS challenge") }
            catch { XCTAssertEqual(error as? MemberAlertProofError, .invalid) }
            XCTAssertThrowsError(try MemberAlertSignIn(address: member.publicKey, multisig: multisig,
                apiOrigin: "https://api.opensquadron.com.example", now: clock.nowMs))
            XCTAssertThrowsError(try MemberAlertSignIn(address: member.publicKey, multisig: multisig + "\nURI: https://example.org",
                apiOrigin: MemberAlertSignIn.apiOrigin, now: clock.nowMs))
            XCTAssertEqual(opener.openedURLs.count, 2)
        }
    }

    func testAdvisoryScopeHasItsOwnExactConsentAndCannotUseAnAlertSignature() async throws {
        for wallet in [WalletApp.phantom, WalletApp.solflare] {
            let peer = try MockWalletAppPeer(wallet: wallet)
            let opener = RecordingURLOpener()
            let clock = MutableTestClock(nowMs: 1_700_000_000_000)
            let metadata = InMemoryWalletMetadataStore()
            let manager = DeeplinkWalletManager(
                urlOpener: opener, secretStore: InMemoryWalletSecretStore(), metadataStore: metadata,
                nowProvider: { clock.nowMs }
            )
            opener.onOpen = { url in _ = manager.handleRedirect(try! peer.approveConnect(outboundURL: url)) }
            let member = try await manager.connect(wallet)
            let squad = Base58.encode(Data(repeating: 7, count: 32))
            let alerts = try MemberAlertSignIn(
                address: member.publicKey, multisig: squad, apiOrigin: MemberAlertSignIn.apiOrigin, now: clock.nowMs
            )
            let proof = try MemberAlertSignIn(
                address: member.publicKey, multisig: squad, apiOrigin: MemberAlertSignIn.apiOrigin,
                now: clock.nowMs, purpose: .advisory
            )
            XCTAssertEqual(proof.message, """
            app.opensquadron.com wants you to sign in with your Solana account:
            \(member.publicKey)

            Review agent runs and briefings for \(squad) at https://api.opensquadron.com. Pause only on separate confirmation.

            URI: https://app.opensquadron.com/
            Version: 1
            Chain ID: mainnet
            Nonce: \(proof.nonce)
            Issued At: 2023-11-14T22:13:20.000Z
            Expiration Time: 2023-11-14T22:23:20.000Z
            """)
            do { _ = try await manager.signAgentReview(alerts); XCTFail("Accepted alerts consent") }
            catch { XCTAssertEqual(error as? MemberAlertProofError, .invalid) }
            do { _ = try await manager.signMemberAlert(proof); XCTFail("Accepted advisory consent") }
            catch { XCTAssertEqual(error as? MemberAlertProofError, .invalid) }
            XCTAssertEqual(opener.openedURLs.count, 1)
            opener.onOpen = { url in
                XCTAssertEqual(url.path, "/ul/v1/signMessage")
                let response = try! peer.approveMemberAlert(outbound: url, expected: proof)
                XCTAssertEqual(manager.handleRedirect(response), .handledSuccess(.alerts))
                XCTAssertEqual(manager.handleRedirect(response), .ignored)
            }
            let signature = try await manager.signAgentReview(proof)
            XCTAssertTrue(proof.verify(signature: signature))
            XCTAssertFalse(alerts.verify(signature: signature))
            XCTAssertNil(metadata.load().pendingRequest)
            XCTAssertNil(metadata.load().coldStartCompletion)
            do { _ = try await manager.signAgentReview(proof); XCTFail("Reused agent sign-in") }
            catch { XCTAssertEqual(error as? MemberAlertProofError, .invalid) }
            XCTAssertEqual(opener.openedURLs.count, 2)
        }
    }

    func testWrongKeyLateCancelledAndChangedSignInsNeverReturnAProof() async throws {
        let opener = RecordingURLOpener()
        let clock = MutableTestClock(nowMs: 1_700_000_000_000)
        let peer = try MockWalletAppPeer(wallet: .solflare)
        let manager = DeeplinkWalletManager(urlOpener: opener, secretStore: InMemoryWalletSecretStore(),
            metadataStore: InMemoryWalletMetadataStore(), nowProvider: { clock.nowMs })
        opener.onOpen = { url in _ = manager.handleRedirect(try! peer.approveConnect(outboundURL: url)) }
        let member = try await manager.connect(.solflare)
        for problem in ["wrong key", "expired", "cancelled", "tampered", "declined"] {
            let other = Base58.encode(Data(repeating: 12, count: 32))
            let proof = try MemberAlertSignIn(address: problem == "wrong key" ? other : member.publicKey,
                multisig: other, apiOrigin: MemberAlertSignIn.apiOrigin, now: clock.nowMs)
            opener.onOpen = { url in
                XCTAssertNotEqual(problem, "wrong key")
                let reply = problem == "declined"
                    ? try! peer.errorRedirect(outboundURL: url, code: 4001, message: "No")
                    : try! peer.approveMemberAlert(outbound: url, expected: proof, tamper: problem == "tampered")
                if problem == "cancelled" { manager.cancelPendingRequest() }
                if problem == "expired" { clock.nowMs += 301_000 }
                let result = manager.handleRedirect(reply)
                if problem == "cancelled" { XCTAssertEqual(result, .ignored) }
                if problem == "expired" { XCTAssertEqual(result, .expired) }
                XCTAssertNotEqual(result, .handledSuccess(.alerts))
            }
            do { _ = try await manager.signMemberAlert(proof); XCTFail("Accepted \(problem)") }
            catch { XCTAssertTrue(error is MemberAlertProofError) }
            XCTAssertNil(manager.outstandingRequest)
            XCTAssertNil(manager.pendingColdStartCompletion)
        }
    }

    func testConnectRejectsWrongWalletPeerKeyParam() throws {
        let dapp = try WalletBoxCrypto.generateKeyPair()
        let peer = try MockWalletAppPeer(wallet: .solflare)
        let reqId = try WalletDeeplinkProtocol.generateRequestId()
        let connectURL = try WalletDeeplinkProtocol.buildConnectURL(
            wallet: .phantom,
            dappEncryptionPublicKey: dapp.publicKey,
            appURL: URL(string: "https://app.opensquadron.com")!,
            requestId: reqId
        )
        // Solflare peer returns `solflare_encryption_public_key` on a Phantom connect request -> rejected.
        let mismatchedRedirect = try peer.approveConnect(outboundURL: connectURL)
        XCTAssertThrowsError(
            try WalletDeeplinkProtocol.parseConnectRedirect(
                url: mismatchedRedirect,
                wallet: .phantom,
                dappSecretKey: dapp.secretKey
            )
        ) { error in
            XCTAssertEqual(error as? WalletProtocolError, .unexpectedParameter("solflare_encryption_public_key"))
        }
    }

    // MARK: - 3. All Documented Wallet Error Codes

    func testAllDocumentedWalletErrorCodesMapCleanly() throws {
        let codes: [(Int, WalletDeeplinkErrorCode)] = [
            (4900, .disconnected),
            (4100, .unauthorized),
            (4001, .userRejected),
            (-32000, .invalidInput),
            (-32002, .resourceUnavailable),
            (-32003, .transactionRejected),
            (-32601, .methodNotFound),
            (-32603, .internalError),
            (-32999, .other(-32999)),
        ]
        let reqId = try WalletDeeplinkProtocol.generateRequestId()
        let baseRedirect = try WalletDeeplinkProtocol.redirectURL(wallet: .phantom, action: .sign, requestId: reqId)
        let dummySecret = Data(repeating: 0x33, count: 32)
        let dummyNonce = Data(repeating: 0x44, count: 24)

        for (raw, expected) in codes {
            var comps = try XCTUnwrap(URLComponents(url: baseRedirect, resolvingAgainstBaseURL: false))
            comps.queryItems = [
                URLQueryItem(name: "errorCode", value: String(raw)),
                URLQueryItem(name: "errorMessage", value: "wallet error \(raw)"),
            ]
            let url = try XCTUnwrap(comps.url)
            XCTAssertThrowsError(
                try WalletDeeplinkProtocol.parseSignTransactionRedirect(
                    url: url,
                    sharedSecret: dummySecret,
                    requestNonce: dummyNonce
                )
            ) { error in
                XCTAssertEqual(
                    error as? WalletProtocolError,
                    .walletReturnedError(code: expected, message: "wallet error \(raw)")
                )
            }
        }
    }

    // MARK: - 4. Too-Large Payload Never Opens Wallet

    func testPayloadAboveConfiguredLimitRefusesToOpenWalletAndHandsOffToWeb() async throws {
        let opener = RecordingURLOpener(installedSchemes: ["phantom"])
        let secrets = InMemoryWalletSecretStore()
        let metadata = InMemoryWalletMetadataStore()
        let peer = try MockWalletAppPeer(wallet: .phantom)
        let manager = DeeplinkWalletManager(
            limits: WalletDeeplinkLimits(phantomMaxURLCharacters: 2048, solflareMaxURLCharacters: 2048),
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: secrets,
            metadataStore: metadata,
            nowProvider: { 1_700_000_000_000 }
        )

        opener.onOpen = { url in
            let redirect = try! peer.approveConnect(outboundURL: url)
            _ = manager.handleRedirect(redirect)
        }
        _ = try await manager.connect(.phantom)
        opener.resetOpened()
        opener.shouldSucceedOpen = false
        opener.onOpen = nil

        // The raw packet fits v0. The encrypted wallet URL exceeds its separate byte limit.
        let largeWire = makeRawUnsignedTransaction(byteLength: 1050, signerPubKey: peer.signingKey.publicKey.rawRepresentation)
        XCTAssertThrowsError(try manager.preflightPayloadSize(largeWire)) { err in
            guard case SignWalletError.linkTooLarge(let len, let limit) = err else {
                return XCTFail("Expected linkTooLarge, got \(err)")
            }
            XCTAssertGreaterThan(len, 2048)
            XCTAssertEqual(limit, 2048)
            XCTAssertTrue(err.localizedDescription.contains("encrypted wallet link is \(len) bytes"))
            XCTAssertFalse(err.localizedDescription.contains("transaction is"))
            XCTAssertTrue(err.localizedDescription.contains("Nothing was sent"))
            XCTAssertTrue(opener.openedURLs.isEmpty)
            XCTAssertNil(manager.outstandingRequest)
        }

        do {
            _ = try await manager.signTransaction(largeWire)
            XCTFail("Expected SignWalletError.linkTooLarge")
        } catch SignWalletError.linkTooLarge(let len, let limit) {
            XCTAssertGreaterThan(len, limit)
            XCTAssertEqual(limit, 2048)
        }
        XCTAssertTrue(opener.openedURLs.isEmpty, "Oversized transaction must NEVER open Phantom")
        XCTAssertNil(manager.outstandingRequest, "Oversized transaction must not leave a pending request")
    }

    // MARK: - 5. Replay, Unmatched, Expiry, Nonce Reflection, and Tamper Rejection

    func testReplayUnmatchedExpiredAndTamperedRedirectsAreRejected() async throws {
        let clock = MutableTestClock(nowMs: 1_700_000_000_000)
        let opener = RecordingURLOpener(installedSchemes: ["phantom"])
        let secrets = InMemoryWalletSecretStore()
        let metadata = InMemoryWalletMetadataStore()
        let peer = try MockWalletAppPeer(wallet: .phantom)
        let manager = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            requestTTLMs: 60_000,
            urlOpener: opener,
            secretStore: secrets,
            metadataStore: metadata,
            nowProvider: { clock.nowMs }
        )

        // 1. Unmatched redirect is ignored.
        let randomId = try WalletDeeplinkProtocol.generateRequestId()
        let strayURL = try WalletDeeplinkProtocol.redirectURL(wallet: .phantom, action: .connect, requestId: randomId)
        XCTAssertEqual(manager.handleRedirect(strayURL), .ignored)
        XCTAssertNil(manager.currentSession)

        // 2. Non-wallet link returns `.notWalletRedirect`.
        XCTAssertEqual(manager.handleRedirect(URL(string: "opensquadron://s/abc/p/1")!), .notWalletRedirect)

        // 3. Connect succeeds once, then replaying the EXACT SAME redirect is ignored.
        var capturedConnectRedirect: URL?
        opener.onOpen = { url in
            let redirect = try! peer.approveConnect(outboundURL: url)
            capturedConnectRedirect = redirect
            XCTAssertEqual(manager.handleRedirect(redirect), .handledSuccess(.connect))
        }
        _ = try await manager.connect(.phantom)
        XCTAssertEqual(manager.handleRedirect(try XCTUnwrap(capturedConnectRedirect)), .ignored)

        // 4. Expired sign redirect is rejected with `.expired`.
        let unsigned = try makeUnsignedVoteTx(memberKey: peer.solanaPublicKey)
        opener.onOpen = { url in
            clock.nowMs += 60_001 // past TTL
            let redirect = try! peer.approveSign(outboundURL: url)
            XCTAssertEqual(manager.handleRedirect(redirect), .expired)
        }
        do {
            _ = try await manager.signTransaction(unsigned)
            XCTFail("Expected expired sign request to throw")
        } catch SignWalletError.failed {}

        // 5. Reflected outbound nonce is rejected.
        opener.onOpen = { url in
            let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let reqNonceB58 = params.first(where: { $0.name == "nonce" })!.value!
            let reqNonce = try! Base58.decode(reqNonceB58)
            let redirect = try! peer.approveSign(outboundURL: url, overrideNonce: reqNonce)
            if case .handledFailure(.sign, _) = manager.handleRedirect(redirect) {} else {
                XCTFail("Expected nonce reflection rejection")
            }
        }
        do {
            _ = try await manager.signTransaction(unsigned)
            XCTFail("Expected nonce reflection to throw")
        } catch SignWalletError.invalidReturn {}

        // 6. Tampered ciphertext is rejected and consumed (subsequent valid redirect with same ID is ignored).
        opener.onOpen = { url in
            let tampered = try! peer.approveSign(outboundURL: url, tamperCiphertext: true)
            let valid = try! peer.approveSign(outboundURL: url)
            if case .handledFailure(.sign, _) = manager.handleRedirect(tampered) {} else {
                XCTFail("Expected tampered ciphertext rejection")
            }
            XCTAssertEqual(manager.handleRedirect(valid), .ignored, "Consumed request must not accept later replay")
        }
        do {
            _ = try await manager.signTransaction(unsigned)
            XCTFail("Expected tampered ciphertext to throw")
        } catch SignWalletError.invalidReturn {}
    }

    // MARK: - 6. Signature Verification Rejects Wrong Key, Changed Message, Extra Signer

    func testDeeplinkSignRejectsWrongKeyChangedMessageAndExtraSigner() async throws {
        let opener = RecordingURLOpener(installedSchemes: ["solflare"])
        let secrets = InMemoryWalletSecretStore()
        let metadata = InMemoryWalletMetadataStore()
        let peer = try MockWalletAppPeer(wallet: .solflare)
        let manager = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: secrets,
            metadataStore: metadata,
            nowProvider: { 1_700_000_000_000 }
        )

        opener.onOpen = { url in
            let redirect = try! peer.approveConnect(outboundURL: url)
            _ = manager.handleRedirect(redirect)
        }
        _ = try await manager.connect(.solflare)

        let unsigned = try makeUnsignedVoteTx(memberKey: peer.solanaPublicKey)

        let attacks: [(String, (Data) throws -> Data)] = [
            ("wrong_ed25519_key", { raw in
                let message = raw.subdata(in: 65..<raw.count)
                let otherKey = Curve25519.Signing.PrivateKey()
                let sig = try otherKey.signature(for: message)
                var out = Data([1])
                out.append(sig)
                out.append(message)
                return out
            }),
            ("changed_message_resigned", { raw in
                var altered = raw.subdata(in: 65..<raw.count)
                altered[altered.count - 1] ^= 0x5a
                let sig = try peer.signingKey.signature(for: altered)
                var out = Data([1])
                out.append(sig)
                out.append(altered)
                return out
            }),
            ("extra_signer_slot", { raw in
                let message = raw.subdata(in: 65..<raw.count)
                let sig1 = try peer.signingKey.signature(for: message)
                let extra = try Curve25519.Signing.PrivateKey().signature(for: message)
                var out = Data([2])
                out.append(sig1)
                out.append(extra)
                out.append(message)
                return out
            }),
        ]

        for (name, mutator) in attacks {
            opener.onOpen = { url in
                let redirect = try! peer.approveSign(outboundURL: url, overrideSignedWire: mutator)
                if case .handledFailure(.sign, _) = manager.handleRedirect(redirect) {} else {
                    XCTFail("[\(name)] Expected handledFailure")
                }
            }
            do {
                _ = try await manager.signTransaction(unsigned)
                XCTFail("[\(name)] Expected invalidReturn error")
            } catch SignWalletError.invalidReturn {
                // expected
            } catch {
                XCTFail("[\(name)] Unexpected error \(error)")
            }
        }
    }

    // MARK: - 7. Cold-Start Completion (Process Termination While Wallet Open)

    @MainActor
    func testColdStartConnectAndSignCompleteCleanlyAcrossManagerRestart() async throws {
        let secrets = InMemoryWalletSecretStore()
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("ios-wallet-cold-\(UUID().uuidString)", isDirectory: true)
        let metaFile = tempDir.appendingPathComponent("wallet-state.json")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let peer = try MockWalletAppPeer(wallet: .phantom)

        // Phase 1: Process 1 starts connect and opens Phantom, then terminates before redirect arrives.
        let opener1 = RecordingURLOpener(installedSchemes: ["phantom"])
        var outboundConnectURL: URL?
        let connectOpened = expectation(description: "connect opened")
        opener1.onOpen = { url in
            outboundConnectURL = url
            connectOpened.fulfill()
        }
        let manager1 = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener1,
            secretStore: secrets,
            metadataStore: FileWalletMetadataStore(fileURL: metaFile),
            nowProvider: { 1_700_000_000_000 }
        )
        let connectTask = Task { try? await manager1.connect(.phantom) }
        await fulfillment(of: [connectOpened], timeout: 2.0)
        let connectRedirect = try peer.approveConnect(outboundURL: try XCTUnwrap(outboundConnectURL))

        // Phase 2: Brand-new Process 2 manager boots from disk/Keychain and receives the connect redirect.
        let manager2 = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: RecordingURLOpener(installedSchemes: ["phantom"]),
            secretStore: secrets,
            metadataStore: FileWalletMetadataStore(fileURL: metaFile),
            nowProvider: { 1_700_000_005_000 }
        )
        XCTAssertEqual(manager2.handleRedirect(connectRedirect), .handledSuccess(.connect))
        XCTAssertEqual(manager2.currentSession, WalletSession(wallet: .phantom, publicKey: peer.solanaPublicKey))
        XCTAssertEqual(
            manager2.consumeColdStartCompletion(),
            .connected(walletRawValue: "phantom", publicKey: peer.solanaPublicKey, completedAtMs: 1_700_000_005_000)
        )
        // IdentityStore launched on Process 2 restores the connected wallet session immediately.
        let identityStore = IdentityStore(connector: manager2, defaults: I05TestHelper.makeEphemeralDefaults())
        XCTAssertEqual(identityStore.mode, .wallet(.phantom, peer.solanaPublicKey))

        // Phase 3: Process 2 starts signTransaction, then terminates before redirect arrives.
        let unsigned = try makeUnsignedVoteTx(memberKey: peer.solanaPublicKey)
        let opener2 = RecordingURLOpener(installedSchemes: ["phantom"])
        var outboundSignURL: URL?
        let signOpened = expectation(description: "sign opened")
        opener2.onOpen = { url in
            outboundSignURL = url
            signOpened.fulfill()
        }
        let manager2Sign = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener2,
            secretStore: secrets,
            metadataStore: FileWalletMetadataStore(fileURL: metaFile),
            nowProvider: { 1_700_000_010_000 }
        )
        let signTask = Task { try? await manager2Sign.signTransaction(unsigned) }
        await fulfillment(of: [signOpened], timeout: 2.0)
        let signRedirect = try peer.approveSign(outboundURL: try XCTUnwrap(outboundSignURL))

        // Phase 4: Process 3 boots cold and receives the sign redirect -> verifies & stores cold-start signed result!
        let manager3 = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: RecordingURLOpener(installedSchemes: ["phantom"]),
            secretStore: secrets,
            metadataStore: FileWalletMetadataStore(fileURL: metaFile),
            nowProvider: { 1_700_000_015_000 }
        )
        XCTAssertEqual(manager3.handleRedirect(signRedirect), .handledSuccess(.sign))
        guard case .signed(_, let walletRaw, let memberKey, let signedB64, let sig, _)? = manager3.consumeColdStartCompletion() else {
            return XCTFail("Expected cold-start .signed completion")
        }
        XCTAssertEqual(walletRaw, "phantom")
        XCTAssertEqual(memberKey, peer.solanaPublicKey)
        let verifiedSig = try SignedTransactionVerifier.verify(
            unsigned: unsigned,
            returned: SignWalletResult(signedTransactionB64: signedB64, signature: sig),
            expectedMemberKey: peer.solanaPublicKey
        )
        XCTAssertEqual(verifiedSig, sig)

        // Clean up background tasks whose original managers were abandoned.
        manager1.cancelPendingRequest()
        manager2Sign.cancelPendingRequest()
        _ = await connectTask.value
        _ = await signTask.value
    }

    // MARK: - Helpers

    private func makeUnsignedVoteTx(memberKey: String) throws -> UnsignedTransaction {
        let createKey = Base58.encode(Data(repeating: 0x11, count: 32))
        let ms = try SquadsPda.multisig(createKey: createKey).address
        let blockhash = Base58.encode(Data(repeating: 0x55, count: 32))
        return try VoteTransactionBuilder.build(
            multisig: ms,
            transactionIndex: "3",
            member: memberKey,
            vote: .approve,
            blockhash: blockhash
        )
    }

    private func makeRawUnsignedTransaction(byteLength: Int, signerPubKey: Data) -> UnsignedTransaction {
        // Minimal valid legacy message padded with an opaque instruction payload to hit `byteLength`.
        var msg = Data([1, 0, 1]) // 1 signer, 0 ro signed, 1 ro unsigned (program)
        msg.append(2) // 2 accounts
        msg.append(signerPubKey)
        msg.append(Data(repeating: 0x22, count: 32))
        msg.append(Data(repeating: 0x55, count: 32)) // blockhash
        msg.append(1) // 1 instruction
        msg.append(1) // program index
        msg.append(0) // 0 accounts
        let overhead = 1 + 64 + msg.count + 2 // sig_count + 64-byte sig + msg + 2-byte shortvec data len
        let payloadLen = max(128, byteLength - overhead)
        // Encode short-vec length for payloadLen (128..16383 -> 2 bytes)
        msg.append(UInt8((payloadLen & 0x7f) | 0x80))
        msg.append(UInt8(payloadLen >> 7))
        msg.append(Data(repeating: 0xab, count: payloadLen))

        var wire = Data([1])
        wire.append(Data(repeating: 0, count: 64))
        wire.append(msg)
        return UnsignedTransaction(
            version: .legacy,
            wireHex: ByteCodec.hexEncode(wire),
            wireB64: wire.base64EncodedString(),
            messageHex: ByteCodec.hexEncode(msg),
            byteLength: wire.count,
            requiredSigners: [Base58.encode(signerPubKey)],
            signatures: []
        )
    }
}

private final class MutableTestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int64

    init(nowMs: Int64) { self.value = nowMs }

    var nowMs: Int64 {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}
