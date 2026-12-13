import ChainCore
import CryptoKit
@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

// MARK: - Injectable Opener, Simulated Wallet Peer & Two-Endpoint Chain Transport

private final class CapturingWalletURLOpener: WalletURLOpening, @unchecked Sendable {
    private let lock = NSLock()
    var installedSchemes: Set<String>
    var shouldSucceedOpen: Bool
    private(set) var queriedSchemes: [String] = []
    private(set) var openedURLs: [URL] = []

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
        lock.withLock {
            openedURLs.append(url)
            return shouldSucceedOpen
        }
    }

    func waitForNextOpenedURL(previousCount: Int, timeoutSeconds: TimeInterval = 5) async throws -> URL {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            if let existing: URL = lock.withLock({
                openedURLs.count > previousCount ? openedURLs[previousCount] : nil
            }) {
                return existing
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        let count = lock.withLock { openedURLs.count }
        throw NSError(
            domain: "WalletWiringAndHandoffTests",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for outbound wallet URL (expected > \(previousCount), have \(count))"]
        )
    }
}

private struct SimulatedWalletPeer {
    let wallet: WalletApp
    let encryptionKeys: WalletBoxKeyPair
    let signingKey: Curve25519.Signing.PrivateKey
    let sessionToken: String

    init(
        wallet: WalletApp = .phantom,
        signingKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey(),
        sessionToken: String = "sim-wallet-session-v1"
    ) throws {
        self.wallet = wallet
        self.encryptionKeys = try WalletBoxCrypto.generateKeyPair()
        self.signingKey = signingKey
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

    func approveSign(
        outboundURL: URL,
        tamperCiphertext: Bool = false,
        tamperMessage: Bool = false
    ) throws -> URL {
        let params = queryDict(outboundURL)
        let dappPub = try Base58.decode(try XCTUnwrap(params["dapp_encryption_public_key"]))
        let requestNonce = try Base58.decode(try XCTUnwrap(params["nonce"]))
        let payloadCipher = try Base58.decode(try XCTUnwrap(params["payload"]))
        let redirectStr = try XCTUnwrap(params["redirect_link"])

        let shared = try WalletBoxCrypto.sharedSecret(
            peerPublicKey: dappPub,
            mySecretKey: encryptionKeys.secretKey
        )
        let plain = try WalletBoxCrypto.open(ciphertext: payloadCipher, nonce: requestNonce, sharedSecret: shared)
        let obj = try XCTUnwrap(try StrictJSON.parse(plain).objectValue)
        XCTAssertEqual(obj["session"]?.stringValue, sessionToken)
        let unsignedWire = try Base58.decode(try XCTUnwrap(obj["transaction"]?.stringValue))

        // Wire format: [1 sig count] [64 zero sig bytes] [message...]
        var message = unsignedWire.subdata(in: 65..<unsignedWire.count)
        if tamperMessage && !message.isEmpty {
            message[message.count - 1] ^= 0xff
        }
        let sig = try signingKey.signature(for: message)
        var signedWire = Data([1])
        signedWire.append(sig)
        signedWire.append(message)

        let responsePlain = StrictJSON.encodeData(.object([
            "transaction": .string(Base58.encode(signedWire)),
        ]), sortedKeys: true)
        let responseNonce = try WalletBoxCrypto.generateNonce()
        var cipher = try WalletBoxCrypto.seal(
            plaintext: responsePlain,
            nonce: responseNonce,
            sharedSecret: shared
        )
        if tamperCiphertext && !cipher.isEmpty {
            cipher[cipher.count - 1] ^= 0x01
        }

        var comps = try XCTUnwrap(URLComponents(string: redirectStr))
        comps.queryItems = [
            URLQueryItem(name: "nonce", value: Base58.encode(responseNonce)),
            URLQueryItem(name: "data", value: Base58.encode(cipher)),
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

/// Minimal stateful two-endpoint RPC transport serving real Squads v4 Borsh accounts for offline
/// simulator UI hand-off tests.
private final class WiringChainTransport: RpcTransport, @unchecked Sendable {
    private let lock = NSLock()
    let primaryEndpoint = "https://rpc-alpha.example"
    let secondaryEndpoint = "https://rpc-beta.test"

    let createKey: String
    let multisigPda: String
    let multisigBump: UInt8
    let vaultPda: String
    let vaultBump: UInt8
    let txPda: String
    let txBump: UInt8
    let propPda: String
    let propBump: UInt8
    let memberA: String
    let memberB: String
    let recipient: String
    let txIndex: UInt64
    let recentBlockhash: String

    private var statusTag: UInt8 = 1 // active
    private var approved: [String]
    private var rejected: [String] = []
    private var cancelled: [String] = []
    private var sentTransactions: [(sig: String, txB64: String)] = []
    private let vaultTxData: Data
    private let clockTimestamp: Int64 = 1_796_385_500

    init(memberBKey: String, txIndex: UInt64 = 6) throws {
        self.createKey = Base58.encode(Data(repeating: 0x12, count: 32))
        self.memberA = Base58.encode(Data(repeating: 0x23, count: 32))
        self.memberB = memberBKey
        self.recipient = Base58.encode(Data(repeating: 0x45, count: 32))
        self.recentBlockhash = Base58.encode(Data(repeating: 0x56, count: 32))
        self.txIndex = txIndex
        self.approved = [memberA]

        let ms = try SquadsPda.multisig(createKey: createKey)
        self.multisigPda = ms.address
        self.multisigBump = ms.bump
        let v0 = try SquadsPda.vault(multisig: multisigPda, index: 0)
        self.vaultPda = v0.address
        self.vaultBump = v0.bump
        let tx = try SquadsPda.transaction(multisig: multisigPda, index: String(txIndex))
        self.txPda = tx.address
        self.txBump = tx.bump
        let prop = try SquadsPda.proposal(multisig: multisigPda, index: String(txIndex))
        self.propPda = prop.address
        self.propBump = prop.bump

        self.vaultTxData = try Self.encodeSimpleTransferVaultTx(
            multisig: multisigPda,
            creator: memberA,
            index: txIndex,
            bump: txBump,
            vaultIndex: 0,
            vaultBump: vaultBump,
            vault: vaultPda,
            recipient: recipient,
            lamports: 1_000_000_000
        )
    }

    var sentCount: Int {
        lock.withLock { sentTransactions.count }
    }

    func resetProposalState() {
        lock.withLock {
            statusTag = 1
            approved = [memberA]
            rejected = []
            cancelled = []
            sentTransactions = []
        }
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let parsed = try StrictJSON.parse(body)
        let id = parsed["id"] ?? .null
        let method = parsed["method"]?.stringValue ?? ""

        return try lock.withLock {
            switch method {
            case "getGenesisHash":
                XCTAssertEqual(parsed["params"]?.arrayValue?.count, 0)
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .string("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"),
                ]), sortedKeys: false)

            case "getMultipleAccounts":
                let keys = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                let accounts = try accountMap()
                let rows: [JSONValue] = keys.map { key in
                    guard let entry = accounts[key] else { return .null }
                    return .object([
                        "data": .array([.string(entry.data.base64EncodedString()), .string("base64")]),
                        "owner": .string(entry.owner),
                        "lamports": .number("2000000"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("900")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            case "getProgramAccounts":
                let propData = try encodeProposal()
                let row: JSONValue = .object([
                    "pubkey": .string(propPda),
                    "account": .object([
                        "data": .array([.string(propData.base64EncodedString()), .string("base64")]),
                        "owner": .string(SquadsPda.programId),
                        "lamports": .number("2000000"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ]),
                ])
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("900")]),
                        "value": .array([row]),
                    ]),
                ]), sortedKeys: false)

            case "getEpochInfo":
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "absoluteSlot": .uint64(900),
                        "blockHeight": .uint64(850),
                        "epoch": .uint64(0),
                        "slotIndex": .uint64(900),
                        "slotsInEpoch": .uint64(432_000),
                    ]),
                ]), sortedKeys: false)

            case "getLatestBlockhash":
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(900)]),
                        "value": .object([
                            "blockhash": .string(recentBlockhash),
                            "lastValidBlockHeight": .uint64(1000),
                        ]),
                    ]),
                ]), sortedKeys: false)

            case "isBlockhashValid":
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(900)]),
                        "value": .bool(true),
                    ]),
                ]), sortedKeys: false)

            case "simulateTransaction":
                let txB64 = parsed["params"]?.arrayValue?.first?.stringValue ?? ""
                guard try ByteCodec.decodeCanonicalBase64(txB64).count >= 65 else {
                    throw RpcError.rpcResponse(code: -32002, message: "Malformed simulation transaction")
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(900)]),
                        "value": .object([
                            "err": .null,
                            "logs": .array([.string("Program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf success")]),
                            "unitsConsumed": .uint64(42000),
                        ]),
                    ]),
                ]), sortedKeys: false)

            case "sendTransaction":
                let txB64 = parsed["params"]?.arrayValue?.first?.stringValue ?? ""
                let raw = try ByteCodec.decodeCanonicalBase64(txB64)
                guard raw.count >= 65 else {
                    throw RpcError.rpcResponse(code: -32002, message: "Malformed wire transaction")
                }
                let sig = Base58.encode(raw.subdata(in: 1..<65))
                sentTransactions.append((sig, txB64))
                if !approved.contains(memberB) {
                    approved.append(memberB)
                    statusTag = 3 // approved
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .string(sig),
                ]), sortedKeys: false)

            case "getSignatureStatuses":
                let sigs = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                let rows: [JSONValue] = sigs.map { sig in
                    guard sentTransactions.contains(where: { $0.sig == sig }) else { return .null }
                    return .object([
                        "slot": .uint64(901),
                        "confirmations": .uint64(1),
                        "err": .null,
                        "confirmationStatus": .string("confirmed"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(901)]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            default:
                throw RpcError.rpcResponse(code: -32601, message: "Unsupported method \(method)")
            }
        }
    }

    private func accountMap() throws -> [String: (owner: String, data: Data)] {
        var clock = Data(count: 40)
        var ts = clockTimestamp.littleEndian
        withUnsafeBytes(of: &ts) { clock.replaceSubrange(32..<40, with: $0) }
        return [
            multisigPda: (SquadsPda.programId, try encodeMultisig()),
            propPda: (SquadsPda.programId, try encodeProposal()),
            txPda: (SquadsPda.programId, vaultTxData),
            vaultPda: (DecodePrograms.system, Data()),
            ApproverFlow.clockSysvarAddress: (ApproverFlow.sysvarProgramId, clock),
        ]
    }

    private func encodeMultisig() throws -> Data {
        var out = Data([0xe0, 0x74, 0x79, 0xba, 0x44, 0xa1, 0x4f, 0xec])
        out.append(try Base58.decodePublicKey(createKey))
        out.append(Data(repeating: 0, count: 32))
        Self.appendU16LE(&out, 2)
        Self.appendU32LE(&out, 600)
        Self.appendU64LE(&out, txIndex)
        Self.appendU64LE(&out, 0)
        out.append(0)
        out.append(multisigBump)
        let members: [(String, UInt8)] = [(memberA, 7), (memberB, 7)]
        Self.appendU32LE(&out, UInt32(members.count))
        for (k, m) in members {
            out.append(try Base58.decodePublicKey(k))
            out.append(m)
        }
        return out
    }

    private func encodeProposal() throws -> Data {
        var out = Data([0x1a, 0x5e, 0xbd, 0xbb, 0x74, 0x88, 0x35, 0x21])
        out.append(try Base58.decodePublicKey(multisigPda))
        Self.appendU64LE(&out, txIndex)
        out.append(statusTag)
        Self.appendI64LE(&out, clockTimestamp)
        out.append(propBump)
        Self.appendU32LE(&out, UInt32(approved.count))
        for k in approved { out.append(try Base58.decodePublicKey(k)) }
        Self.appendU32LE(&out, UInt32(rejected.count))
        for k in rejected { out.append(try Base58.decodePublicKey(k)) }
        Self.appendU32LE(&out, UInt32(cancelled.count))
        for k in cancelled { out.append(try Base58.decodePublicKey(k)) }
        return out
    }

    private static func encodeSimpleTransferVaultTx(
        multisig: String,
        creator: String,
        index: UInt64,
        bump: UInt8,
        vaultIndex: UInt8,
        vaultBump: UInt8,
        vault: String,
        recipient: String,
        lamports: UInt64
    ) throws -> Data {
        var out = Data([0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf])
        out.append(try Base58.decodePublicKey(multisig))
        out.append(try Base58.decodePublicKey(creator))
        appendU64LE(&out, index)
        out.append(bump)
        out.append(vaultIndex)
        out.append(vaultBump)
        appendU32LE(&out, 0) // ephemeralSignerBumps
        // VaultTransactionMessage (Borsh u32 vector lengths)
        out.append(1) // numSigners
        out.append(1) // numWritableSigners
        out.append(1) // numWritableNonSigners
        let keys = [vault, recipient, DecodePrograms.system]
        appendU32LE(&out, UInt32(keys.count))
        for k in keys { out.append(try Base58.decodePublicKey(k)) }
        appendU32LE(&out, 1) // 1 instruction
        out.append(2) // programIdIndex (System)
        appendU32LE(&out, 2) // 2 account indices
        out.append(contentsOf: [0, 1])
        var ixData: [UInt8] = [2, 0, 0, 0]
        var le = lamports.littleEndian
        withUnsafeBytes(of: &le) { ixData.append(contentsOf: $0) }
        appendU32LE(&out, UInt32(ixData.count))
        out.append(contentsOf: ixData)
        appendU32LE(&out, 0) // 0 addressTableLookups
        return out
    }

    private static func appendU16LE(_ data: inout Data, _ v: UInt16) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendU32LE(_ data: inout Data, _ v: UInt32) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendU64LE(_ data: inout Data, _ v: UInt64) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendI64LE(_ data: inout Data, _ v: Int64) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

// MARK: - Wiring, Release Composition, Hand-Off UI & Capture Tests

final class WalletWiringAndHandoffTests: XCTestCase {

    // MARK: - Point 1: Shell URL routing (warm, cold start, unmatched, non-wallet links)

    @MainActor
    func testPoint1ShellURLRoutingWarmColdUnmatchedAndNavigation() async throws {
        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        let nav = ShellNavigator(layout: layout)
        nav.open("assets")
        XCTAssertEqual(nav.selectedTab, "assets")

        let opener = CapturingWalletURLOpener(installedSchemes: ["phantom", "solflare"])
        let secrets = InMemoryWalletSecretStore()
        let meta = InMemoryWalletMetadataStore()
        let manager = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: secrets,
            metadataStore: meta
        )
        let identity = IdentityStore(connector: manager, defaults: I05TestHelper.makeEphemeralDefaults())

        // 1a. Unmatched wallet redirect changes nothing on screen (nav + identity untouched).
        let unmatchedURL = URL(string: "opensquadron://wallet/phantom/connect/00000000000000000000000000000000?errorCode=4001")!
        let unmatchedResult = ShellView.routeIncomingURL(
            unmatchedURL,
            navigator: nav,
            walletRedirectHandler: { manager.handleRedirect($0) }
        )
        XCTAssertEqual(unmatchedResult, .wallet(.ignored))
        XCTAssertEqual(nav.selectedTab, "assets")
        XCTAssertNil(nav.sheet)
        XCTAssertTrue(nav.paths["assets"]?.isEmpty ?? true)
        XCTAssertEqual(identity.mode, IdentityMode.none)

        // 1b. Malformed wallet URL also changes nothing on screen.
        let malformedWalletURL = URL(string: "opensquadron://wallet/not-a-valid-path")!
        let malformedResult = ShellView.routeIncomingURL(
            malformedWalletURL,
            navigator: nav,
            walletRedirectHandler: { manager.handleRedirect($0) }
        )
        XCTAssertEqual(malformedResult, .wallet(.notWalletRedirect))
        XCTAssertEqual(nav.selectedTab, "assets")

        // 1c. Non-wallet app links keep their existing ShellNavigator handling.
        let multisig = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a"
        let propLink = URL(string: "opensquadron://s/\(multisig)/p/6")!
        let navResult = ShellView.routeIncomingURL(
            propLink,
            navigator: nav,
            walletRedirectHandler: { manager.handleRedirect($0) }
        )
        XCTAssertEqual(navResult, .navigation(handled: true))
        XCTAssertEqual(nav.selectedTab, "proposals")
        XCTAssertEqual(nav.paths["proposals"]?.last?.args["index"], "6")

        // 1d. Cold-start connect redirect through ShellView.routeIncomingURL:
        // Start connect on process 1, discard manager1, deliver encrypted redirect to fresh manager2.
        let coldPeer = try SimulatedWalletPeer(wallet: .solflare)
        let coldSecrets = InMemoryWalletSecretStore()
        let coldMeta = InMemoryWalletMetadataStore()
        let coldOpener = CapturingWalletURLOpener(installedSchemes: ["phantom", "solflare"])
        let manager1 = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: coldOpener,
            secretStore: coldSecrets,
            metadataStore: coldMeta
        )
        let pendingTask = Task { try? await manager1.connect(.solflare) }
        let outboundCold = try await coldOpener.waitForNextOpenedURL(previousCount: 0)
        pendingTask.cancel()
        let coldRedirect = try coldPeer.approveConnect(outboundURL: outboundCold)

        // Fresh process: new manager2 + new ShellNavigator reading persisted state.
        let manager2 = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: coldOpener,
            secretStore: coldSecrets,
            metadataStore: coldMeta
        )
        let coldNav = ShellNavigator(layout: layout)
        let coldResult = ShellView.routeIncomingURL(
            coldRedirect,
            navigator: coldNav,
            walletRedirectHandler: { manager2.handleRedirect($0) }
        )
        XCTAssertEqual(coldResult, .wallet(.handledSuccess(.connect)))
        XCTAssertEqual(coldNav.selectedTab, "home", "Wallet redirect must not alter navigation")
        XCTAssertEqual(manager2.currentSession, WalletSession(wallet: .solflare, publicKey: coldPeer.solanaPublicKey))

        let restoredIdentity = IdentityStore(connector: manager2, defaults: I05TestHelper.makeEphemeralDefaults())
        XCTAssertEqual(restoredIdentity.mode, .wallet(.solflare, coldPeer.solanaPublicKey))
    }

    // MARK: - Point 2: Release composition (real wallet & signBackend, no silent fallback)

    @MainActor
    func testPoint2ReleaseCompositionUsesRealWalletAndBackendWithNoSilentFallback() async throws {
        let opener = CapturingWalletURLOpener(installedSchemes: ["phantom", "solflare"])
        let manager = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: InMemoryWalletSecretStore(),
            metadataStore: InMemoryWalletMetadataStore()
        )
        let identity = IdentityStore(connector: manager, defaults: I05TestHelper.makeEphemeralDefaults())
        let settings = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialSettings: AppSettings()
        )
        let squadrons = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialBook: .empty,
            initialItems: [],
            initialLoadState: .idle
        )

        let liveStore = ProposalsStore.live(
            identity: identity,
            settings: settings,
            squadrons: squadrons,
            wallet: manager
        )

        // Real wallet (DeeplinkWalletManager) and real ChainCoreSignBackend wired up.
        XCTAssertTrue(liveStore.wallet is DeeplinkWalletManager)
        XCTAssertTrue(liveStore.signBackend is ChainCoreSignBackend)
        XCTAssertNil(liveStore.signCompositionError)
        XCTAssertTrue(liveStore.viewer.isWatchOnly)

        // Viewer tracks IdentityStore reactively (watch -> connect -> disconnect).
        let peer = try SimulatedWalletPeer(wallet: .phantom)
        XCTAssertTrue(identity.watch(peer.solanaPublicKey))
        XCTAssertEqual(liveStore.viewer, ProposalViewer(key: peer.solanaPublicKey, canSign: false, walletName: nil))

        let connectTask = Task { await identity.connect(.phantom) }
        let outURL = try await opener.waitForNextOpenedURL(previousCount: 0)
        _ = manager.handleRedirect(try peer.approveConnect(outboundURL: outURL))
        await connectTask.value
        XCTAssertEqual(liveStore.viewer, ProposalViewer(key: peer.solanaPublicKey, canSign: true, walletName: "Phantom"))

        await identity.disconnect()
        XCTAssertEqual(liveStore.viewer, ProposalViewer(key: nil, canSign: false, walletName: nil))

        // No silent fallback: if real composition cannot be built (same provider), error state shows.
        let brokenSettings = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialSettings: AppSettings(
                rpcPrimary: "https://mainnet.helius-rpc.com",
                rpcSecondary: "https://rpc.helius-rpc.com",
                serverUrl: ""
            )
        )
        let brokenStore = ProposalsStore.live(
            identity: identity,
            settings: brokenSettings,
            squadrons: squadrons,
            wallet: manager
        )
        XCTAssertNil(brokenStore.signBackend, "Must never fall back silently to a stub backend")
        XCTAssertNotNil(brokenStore.signCompositionError)
        if case .error(let msg) = brokenStore.loadState {
            XCTAssertFalse(msg.isEmpty)
        } else {
            XCTFail("Expected ProposalsStore error state when real composition cannot be built, got \(brokenStore.loadState)")
        }

        // Reconnect wallet so S11 reaches backend read and verifies error state (never stub).
        let reconnectTask = Task { await identity.connect(.phantom) }
        let outURL2 = try await opener.waitForNextOpenedURL(previousCount: opener.openedURLs.count)
        _ = manager.handleRedirect(try peer.approveConnect(outboundURL: outURL2))
        await reconnectTask.value

        let ctrl = brokenStore.makeSignController(
            multisig: "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a",
            index: "1",
            action: .approve,
            pendingSubmissionStore: InMemoryPendingSubmissionStore()
        )
        await ctrl.load()
        if case .error(_, let errMsg) = ctrl.phase {
            XCTAssertTrue(errMsg.contains("same provider"), "Unexpected error message: \(errMsg)")
        } else {
            XCTFail("Expected S11 .error state when composition fails, got \(ctrl.phase)")
        }
    }

    // MARK: - Point 4: Simulator UI test of whole hand-off without a wallet app

    @MainActor
    func testPoint4SimulatorUIHandoffConnectSignAndTamperedRejection() async throws {
        let peer = try SimulatedWalletPeer(wallet: .phantom)
        let chain = try WiringChainTransport(memberBKey: peer.solanaPublicKey, txIndex: 6)
        let opener = CapturingWalletURLOpener(installedSchemes: ["phantom", "solflare"])
        let manager = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: InMemoryWalletSecretStore(),
            metadataStore: InMemoryWalletMetadataStore(),
            nowProvider: { 1_796_385_500_000 }
        )
        let identity = IdentityStore(connector: manager, defaults: I05TestHelper.makeEphemeralDefaults())
        let settings = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialSettings: AppSettings(
                rpcPrimary: chain.primaryEndpoint,
                rpcSecondary: chain.secondaryEndpoint,
                serverUrl: ""
            )
        )
        let squadrons = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialBook: SquadronBook(seeded: true, added: [chain.multisigPda], current: chain.multisigPda),
            initialItems: [],
            initialLoadState: .loaded
        )
        let store = ProposalsStore.live(
            identity: identity,
            settings: settings,
            squadrons: squadrons,
            wallet: manager,
            rpcTransport: chain,
            nowOverrideMs: 1_796_385_500_000
        )

        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        let nav = ShellNavigator(layout: layout)

        // 1. Connect round inside mounted SwiftUI UIWindow using real Point 1 redirect path.
        try await withWindow(
            size: CGSize(width: 393, height: 852),
            dark: false,
            root: NavigationStack { ConnectScreen(identity: identity, settings: settings) }
        ) { _ in
            let connectTask = Task { await identity.connect(.phantom) }
            let outboundConnectURL = try await opener.waitForNextOpenedURL(previousCount: 0)
            XCTAssertEqual(outboundConnectURL.host, "phantom.com")
            XCTAssertEqual(outboundConnectURL.path, "/ul/v1/connect")
            XCTAssertEqual(identity.connectingWallet, .phantom)

            let encryptedAnswer = try peer.approveConnect(outboundURL: outboundConnectURL)
            let routed = ShellView.routeIncomingURL(
                encryptedAnswer,
                navigator: nav,
                walletRedirectHandler: { manager.handleRedirect($0) }
            )
            XCTAssertEqual(routed, .wallet(.handledSuccess(.connect)))

            await connectTask.value
            XCTAssertEqual(identity.mode, .wallet(.phantom, peer.solanaPublicKey))
            XCTAssertNil(identity.connectingWallet)
            XCTAssertEqual(store.viewer, ProposalViewer(key: peer.solanaPublicKey, canSign: true, walletName: "Phantom"))
        }

        // Load verified proposal from two-endpoint chain via Release reload path.
        await store.reload()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertEqual(store.proposals.count, 1)
        let loadedProposal = try XCTUnwrap(store.proposal(multisig: chain.multisigPda, index: "6"))

        // 2. Valid signTransaction round inside mounted SignSheetView using real Point 1 redirect path.
        let pendingStore = InMemoryPendingSubmissionStore()
        let signController = store.makeSignController(
            multisig: chain.multisigPda,
            index: "6",
            action: .approve,
            projection: loadedProposal,
            pendingSubmissionStore: pendingStore
        )
        try await withWindow(
            size: CGSize(width: 393, height: 852),
            dark: false,
            root: SignSheetView(controller: signController, onClose: {}, nowOverrideMs: 1_796_385_500_000)
        ) { _ in
            await signController.load()
            guard case .ready = signController.phase else {
                return XCTFail("Expected .ready phase, got \(signController.phase)")
            }

            let openCountBefore = opener.openedURLs.count
            let holdTask = Task { await signController.confirmHold() }
            let outboundSignURL = try await opener.waitForNextOpenedURL(previousCount: openCountBefore)
            XCTAssertEqual(outboundSignURL.host, "phantom.com")
            XCTAssertEqual(outboundSignURL.path, "/ul/v1/signTransaction", "Must strictly use signTransaction, never signAndSendTransaction")
            if case .wallet(_, let walletName) = signController.phase {
                XCTAssertEqual(walletName, "Phantom")
            } else {
                XCTFail("Expected .wallet waiting phase, got \(signController.phase)")
            }

            let encryptedSigned = try peer.approveSign(outboundURL: outboundSignURL)
            let routed = ShellView.routeIncomingURL(
                encryptedSigned,
                navigator: nav,
                walletRedirectHandler: { manager.handleRedirect($0) }
            )
            XCTAssertEqual(routed, .wallet(.handledSuccess(.sign)))

            await holdTask.value
            if case .done(_, let after, let sig, _) = signController.phase {
                XCTAssertFalse(sig.isEmpty)
                XCTAssertEqual(after?.status, .approved)
            } else {
                XCTFail("Expected .done after valid signed redirect, got \(signController.phase)")
            }
            XCTAssertEqual(
                chain.sentCount,
                2,
                "App itself must broadcast the verified signed transaction to primary and secondary endpoints with no re-send after first-poll confirmation"
            )
        }

        // 3a. Tampered ciphertext answer -> rejected before broadcast (0 sent).
        chain.resetProposalState()
        let tamperedCipherController = store.makeSignController(
            multisig: chain.multisigPda,
            index: "6",
            action: .approve,
            projection: loadedProposal,
            pendingSubmissionStore: InMemoryPendingSubmissionStore()
        )
        await tamperedCipherController.load()
        guard case .ready = tamperedCipherController.phase else {
            return XCTFail("Expected .ready for tamper1, got \(tamperedCipherController.phase)")
        }
        let openBeforeTamper1 = opener.openedURLs.count
        let tamper1Task = Task { await tamperedCipherController.confirmHold() }
        let outboundTamper1 = try await opener.waitForNextOpenedURL(previousCount: openBeforeTamper1)
        let badCipherRedirect = try peer.approveSign(outboundURL: outboundTamper1, tamperCiphertext: true)
        let tamper1Routed = ShellView.routeIncomingURL(
            badCipherRedirect,
            navigator: nav,
            walletRedirectHandler: { manager.handleRedirect($0) }
        )
        if case .wallet(.handledFailure(.sign, _)) = tamper1Routed {
            // Expected authenticated decryption failure
        } else {
            XCTFail("Expected .handledFailure(.sign) on tampered ciphertext, got \(tamper1Routed)")
        }
        await tamper1Task.value
        if case .failed(_, let word, _, let sig, let unsettled, _) = tamperedCipherController.phase {
            XCTAssertEqual(word, "Not sent")
            XCTAssertNil(sig)
            XCTAssertFalse(unsettled)
        } else {
            XCTFail("Expected .failed(Not sent) on tampered ciphertext, got \(tamperedCipherController.phase)")
        }
        XCTAssertEqual(chain.sentCount, 0, "Tampered ciphertext must never broadcast")

        // 3b. Tampered message bytes inside validly encrypted NaCl box -> rejected by Ed25519 / message verifier (0 sent).
        let tamperedMsgController = store.makeSignController(
            multisig: chain.multisigPda,
            index: "6",
            action: .approve,
            projection: loadedProposal,
            pendingSubmissionStore: InMemoryPendingSubmissionStore()
        )
        await tamperedMsgController.load()
        guard case .ready = tamperedMsgController.phase else {
            return XCTFail("Expected .ready for tamper2, got \(tamperedMsgController.phase)")
        }
        let openBeforeTamper2 = opener.openedURLs.count
        let tamper2Task = Task { await tamperedMsgController.confirmHold() }
        let outboundTamper2 = try await opener.waitForNextOpenedURL(previousCount: openBeforeTamper2)
        let badMsgRedirect = try peer.approveSign(outboundURL: outboundTamper2, tamperMessage: true)
        let tamper2Routed = ShellView.routeIncomingURL(
            badMsgRedirect,
            navigator: nav,
            walletRedirectHandler: { manager.handleRedirect($0) }
        )
        if case .wallet(.handledFailure(.sign, _)) = tamper2Routed {
            // Expected message-tamper rejection
        } else {
            XCTFail("Expected .handledFailure(.sign) on modified transaction message, got \(tamper2Routed)")
        }
        await tamper2Task.value
        if case .failed(_, let word, _, let sig, let unsettled, _) = tamperedMsgController.phase {
            XCTAssertEqual(word, "Not sent")
            XCTAssertNil(sig)
            XCTAssertFalse(unsettled)
        } else {
            XCTFail("Expected .failed(Not sent) on modified transaction message, got \(tamperedMsgController.phase)")
        }
        XCTAssertEqual(chain.sentCount, 0, "Modified transaction message must never broadcast")
    }

    // MARK: - Point 5: Wiring Captures (light & dark)

    @MainActor
    func testPoint5WiringCapturesLightAndDark() async throws {
        let outputDir = ProcessInfo.processInfo.environment["IOS_WIRE_SHOTS_DIR"].map {
            URL(fileURLWithPath: $0, isDirectory: true)
        }
        if let outputDir {
            try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
        }

        let size = CGSize(width: 393, height: 852)
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let discovered = [
            SquadronListItem(
                multisig: projection.overview.snapshot.multisig,
                name: "Operations",
                threshold: projection.overview.snapshot.threshold,
                memberCount: Int64(projection.overview.snapshot.members.filter(\.vote).count),
                navUsd: projection.overview.navUsd,
                pendingCount: projection.overview.pendingCount,
                health: SquadronListItemHealth(rawValue: "ok")!
            )
        ]

        for (mode, dark) in [("light", false), ("dark", true)] {
            let peer = try SimulatedWalletPeer(wallet: .phantom)
            let chain = try WiringChainTransport(memberBKey: peer.solanaPublicKey, txIndex: 6)
            // Phantom installed, Solflare not installed -> shows both wallets and their install state.
            let opener = CapturingWalletURLOpener(installedSchemes: ["phantom"])
            let manager = DeeplinkWalletManager(
                appURL: URL(string: "https://app.opensquadron.com")!,
                urlOpener: opener,
                secretStore: InMemoryWalletSecretStore(),
                metadataStore: InMemoryWalletMetadataStore(),
                nowProvider: { 1_796_385_500_000 }
            )
            let identity = IdentityStore(connector: manager, defaults: I05TestHelper.makeEphemeralDefaults())
            let settings = SettingsStore(
                defaults: I05TestHelper.makeEphemeralDefaults(),
                initialSettings: AppSettings(
                    rpcPrimary: chain.primaryEndpoint,
                    rpcSecondary: chain.secondaryEndpoint,
                    serverUrl: ""
                )
            )
            let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
            let nav = ShellNavigator(layout: layout)

            // 1. Connect screen with both wallets and their install states, then 2. Connected after simulated redirect.
            try await withWindow(
                size: size,
                dark: dark,
                root: NavigationStack {
                    ConnectScreen(identity: identity, settings: settings, savedSquadrons: discovered.map { SquadronRowModel(item: $0, localName: nil) })
                }
            ) { window in
                try await Task.sleep(nanoseconds: 250_000_000)
                try saveShot(window: window, name: "01-connect-wallets-\(mode)", to: outputDir)

                let connectTask = Task { await identity.connect(.phantom) }
                let outboundConnect = try await opener.waitForNextOpenedURL(previousCount: 0)
                let redirect = try peer.approveConnect(outboundURL: outboundConnect)
                _ = ShellView.routeIncomingURL(
                    redirect,
                    navigator: nav,
                    walletRedirectHandler: { manager.handleRedirect($0) }
                )
                await connectTask.value
                XCTAssertEqual(identity.mode, .wallet(.phantom, peer.solanaPublicKey))

                try await Task.sleep(nanoseconds: 350_000_000)
                try saveShot(window: window, name: "02-connect-connected-\(mode)", to: outputDir)
            }

            // 3. Sign sheet waiting for the wallet (live `.wallet` phase after confirmHold opens Phantom link).
            let squadrons = SquadronsStore(
                defaults: I05TestHelper.makeEphemeralDefaults(),
                initialBook: SquadronBook(seeded: true, added: [chain.multisigPda], current: chain.multisigPda),
                initialItems: [],
                initialLoadState: .loaded
            )
            let liveStore = ProposalsStore.live(
                identity: identity,
                settings: settings,
                squadrons: squadrons,
                wallet: manager,
                rpcTransport: chain,
                nowOverrideMs: 1_796_385_500_000
            )
            await liveStore.reload()
            let loadedProposal = try XCTUnwrap(liveStore.proposal(multisig: chain.multisigPda, index: "6"))
            let waitingController = liveStore.makeSignController(
                multisig: chain.multisigPda,
                index: "6",
                action: .approve,
                projection: loadedProposal,
                pendingSubmissionStore: InMemoryPendingSubmissionStore()
            )
            await waitingController.load()
            let beforeSignOpen = opener.openedURLs.count
            let holdTask = Task { await waitingController.confirmHold() }
            _ = try await opener.waitForNextOpenedURL(previousCount: beforeSignOpen)
            guard case .wallet = waitingController.phase else {
                return XCTFail("Expected .wallet phase for capture, got \(waitingController.phase)")
            }
            try await withWindow(
                size: size,
                dark: dark,
                root: SignSheetView(controller: waitingController, onClose: {}, nowOverrideMs: 1_796_385_500_000)
            ) { window in
                try await Task.sleep(nanoseconds: 300_000_000)
                try saveShot(window: window, name: "03-sign-waiting-wallet-\(mode)", to: outputDir)
            }
            manager.cancelPendingRequest()
            await holdTask.value

            // 4. Sign sheet too-large state from real DeeplinkWalletManager preflight limit check.
            let tightSecrets = InMemoryWalletSecretStore()
            let tightMeta = InMemoryWalletMetadataStore()
            let tightOpener = CapturingWalletURLOpener(installedSchemes: ["phantom"])
            let tightManager = DeeplinkWalletManager(
                limits: WalletDeeplinkLimits(phantomMaxURLCharacters: 500, solflareMaxURLCharacters: 500),
                appURL: URL(string: "https://app.opensquadron.com")!,
                urlOpener: tightOpener,
                secretStore: tightSecrets,
                metadataStore: tightMeta,
                nowProvider: { 1_796_385_500_000 }
            )
            let tightConnectTask = Task { try await tightManager.connect(.phantom) }
            let tightOutURL = try await tightOpener.waitForNextOpenedURL(previousCount: 0)
            _ = tightManager.handleRedirect(try peer.approveConnect(outboundURL: tightOutURL))
            _ = try await tightConnectTask.value

            let tooLargeStore = ProposalsStore.live(
                identity: identity,
                settings: settings,
                squadrons: squadrons,
                wallet: tightManager,
                rpcTransport: chain,
                nowOverrideMs: 1_796_385_500_000
            )
            // A new wallet session must load its own reviewed proposal before
            // the payload-size check can run. Never borrow a prior store's row.
            await tooLargeStore.reload()
            let tightProposal = try XCTUnwrap(tooLargeStore.proposal(multisig: chain.multisigPda, index: "6"))
            let tooLargeController = tooLargeStore.makeSignController(
                multisig: chain.multisigPda,
                index: "6",
                action: .approve,
                projection: tightProposal,
                pendingSubmissionStore: InMemoryPendingSubmissionStore()
            )
            await tooLargeController.load()
            guard case .blocked(_, .linkTooLarge(let wallet, let length, let limit, let link)) = tooLargeController.phase else {
                return XCTFail("The encrypted wallet link should be held before launching Phantom.")
            }
            XCTAssertEqual(wallet, "Phantom")
            XCTAssertEqual(limit, 500)
            XCTAssertGreaterThan(length, limit)
            XCTAssertEqual(link.absoluteString, "https://\(ShellRegistry.webHost)/s/\(chain.multisigPda)/proposals/6")
            XCTAssertFalse(tooLargeController.canConfirmHold)
            XCTAssertEqual(tightOpener.openedURLs, [tightOutURL], "Only the initial connection should open.")
            XCTAssertNil(tightManager.outstandingRequest)
            try await withWindow(
                size: size,
                dark: dark,
                root: SignSheetView(controller: tooLargeController, onClose: {}, nowOverrideMs: 1_796_385_500_000)
            ) { window in
                try await Task.sleep(nanoseconds: 300_000_000)
                try saveShot(window: window, name: "04-sign-too-large-\(mode)", to: outputDir)
            }
        }
    }

    // MARK: - Window & Snapshot Helpers

    @MainActor
    private func withWindow<V: View>(
        size: CGSize,
        dark: Bool,
        root: V,
        body: (UIWindow) async throws -> Void
    ) async throws {
        let wrapped = root
            .environment(\.colorScheme, dark ? .dark : .light)
            .environment(\.kitNarrow, size.width <= 375)

        let host = UIHostingController(rootView: wrapped)
        host.overrideUserInterfaceStyle = dark ? .dark : .light
        host.view.backgroundColor = dark ? .black : .systemBackground

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(origin: .zero, size: size))
        window.overrideUserInterfaceStyle = dark ? .dark : .light
        window.backgroundColor = dark ? .black : .systemBackground
        window.frame = CGRect(origin: .zero, size: size)
        window.rootViewController = host
        window.makeKeyAndVisible()

        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        try await body(window)
    }

    @MainActor
    private func saveShot(window: UIWindow, name: String, to folder: URL?) throws {
        window.setNeedsLayout()
        window.layoutIfNeeded()
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(size: window.bounds.size, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        XCTAssertEqual(image.size.width, window.bounds.size.width, accuracy: 1, name)
        XCTAssertEqual(image.size.height, window.bounds.size.height, accuracy: 1, name)
        let png = try XCTUnwrap(image.pngData(), "PNG data for \(name)")
        XCTAssertGreaterThan(png.count, 512, "Non-empty PNG for \(name)")
        if let folder {
            try png.write(to: folder.appendingPathComponent("\(name).png"))
        }
    }
}
