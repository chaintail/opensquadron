import ChainCore
import CryptoKit
@testable import OpenSquadron
import XCTest

// MARK: - Test Doubles (Fake Wallet & Two-Endpoint In-Memory Chain)

private actor FakeSignWallet: SignWallet {
    enum Behavior: Sendable {
        case approve(tamperMessage: Bool = false)
        case tamperMessageAndResign
        case missingSignatureSlot
        case zeroSignature
        case extraSignatureSlot
        case wrongKeySignature
        case corruptedSignatureBytes
        case mismatchedReportedSignature
        case decline
        case fail(String)
        case slowApprove(delayNs: UInt64)
        case beforeReturn(@Sendable () throws -> Void)
    }

    nonisolated let identity: SignWalletIdentity?
    private let signingKey: Curve25519.Signing.PrivateKey
    private var behavior: Behavior
    private(set) var receivedTransactions: [UnsignedTransaction] = []
    private(set) var maxConcurrentCalls = 0
    private var activeCalls = 0

    init(
        walletName: String = "Phantom",
        signingKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey(),
        maxDeeplinkBytes: Int = 1232,
        behavior: Behavior = .approve()
    ) {
        self.signingKey = signingKey
        self.identity = SignWalletIdentity(
            walletName: walletName,
            publicKey: Base58.encode(signingKey.publicKey.rawRepresentation),
            maxDeeplinkBytes: maxDeeplinkBytes
        )
        self.behavior = behavior
    }

    init(
        identity: SignWalletIdentity?,
        signingKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey(),
        behavior: Behavior = .approve()
    ) {
        self.identity = identity
        self.signingKey = signingKey
        self.behavior = behavior
    }

    func setBehavior(_ next: Behavior) {
        behavior = next
    }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        guard let identity else { throw SignWalletError.notConnected }
        activeCalls += 1
        maxConcurrentCalls = max(maxConcurrentCalls, activeCalls)
        defer { activeCalls -= 1 }

        receivedTransactions.append(transaction)
        if transaction.byteLength > identity.maxDeeplinkBytes {
            throw SignWalletError.payloadTooLarge(byteLength: transaction.byteLength, limit: identity.maxDeeplinkBytes)
        }

        switch behavior {
        case .decline:
            throw SignWalletError.declined
        case .fail(let msg):
            throw SignWalletError.failed(msg)
        case .slowApprove(let delayNs):
            try await Task.sleep(nanoseconds: delayNs)
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .valid)
        case .beforeReturn(let change):
            let signed = try Self.makeSignedResult(for: transaction, key: signingKey, mode: .valid)
            try change()
            return signed
        case .approve(let tamperMessage):
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: tamperMessage ? .tamperMessage : .valid)
        case .tamperMessageAndResign:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .tamperMessageAndResign)
        case .missingSignatureSlot:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .missingSignatureSlot)
        case .zeroSignature:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .zeroSignature)
        case .extraSignatureSlot:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .extraSignatureSlot)
        case .wrongKeySignature:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .wrongKeySignature)
        case .corruptedSignatureBytes:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .corruptedSignatureBytes)
        case .mismatchedReportedSignature:
            return try Self.makeSignedResult(for: transaction, key: signingKey, mode: .mismatchedReportedSignature)
        }
    }

    private enum SignMode {
        case valid
        case tamperMessage
        case tamperMessageAndResign
        case missingSignatureSlot
        case zeroSignature
        case extraSignatureSlot
        case wrongKeySignature
        case corruptedSignatureBytes
        case mismatchedReportedSignature
    }

    private static func makeSignedResult(
        for tx: UnsignedTransaction,
        key: Curve25519.Signing.PrivateKey,
        mode: SignMode
    ) throws -> SignWalletResult {
        let message = try ByteCodec.hexDecode(tx.messageHex)
        let validSig = try key.signature(for: message)

        switch mode {
        case .valid:
            var wire = Data([1])
            wire.append(validSig)
            wire.append(message)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: Base58.encode(validSig))

        case .tamperMessage:
            var altered = message
            altered[altered.count - 1] ^= 0xff
            var wire = Data([1])
            wire.append(validSig)
            wire.append(altered)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: Base58.encode(validSig))

        case .tamperMessageAndResign:
            var altered = message
            altered[altered.count - 1] ^= 0xff
            let sigForAltered = try key.signature(for: altered)
            var wire = Data([1])
            wire.append(sigForAltered)
            wire.append(altered)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: Base58.encode(sigForAltered))

        case .missingSignatureSlot:
            var wire = Data([0])
            wire.append(message)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: nil)

        case .zeroSignature:
            var wire = Data([1])
            wire.append(Data(repeating: 0, count: 64))
            wire.append(message)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: nil)

        case .extraSignatureSlot:
            let extraKey = Curve25519.Signing.PrivateKey()
            let extraSig = try extraKey.signature(for: message)
            var wire = Data([2])
            wire.append(validSig)
            wire.append(extraSig)
            wire.append(message)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: Base58.encode(validSig))

        case .wrongKeySignature:
            let otherKey = Curve25519.Signing.PrivateKey()
            let otherSig = try otherKey.signature(for: message)
            var wire = Data([1])
            wire.append(otherSig)
            wire.append(message)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: Base58.encode(otherSig))

        case .corruptedSignatureBytes:
            let bogusSig = Data(repeating: 0x01, count: 64)
            var wire = Data([1])
            wire.append(bogusSig)
            wire.append(message)
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: Base58.encode(bogusSig))

        case .mismatchedReportedSignature:
            var wire = Data([1])
            wire.append(validSig)
            wire.append(message)
            let unrelatedSig = Base58.encode(Data(repeating: 0x7a, count: 64))
            return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: unrelatedSig)
        }
    }
}

/// Pure Borsh encoder matching Squads v4 account layouts for offline unit tests.
private enum SquadsBorshBuilder {
    static let multisigDisc = Data([0xe0, 0x74, 0x79, 0xba, 0x44, 0xa1, 0x4f, 0xec])
    static let proposalDisc = Data([0x1a, 0x5e, 0xbd, 0xbb, 0x74, 0x88, 0x35, 0x21])
    static let vaultTxDisc = Data([0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf])
    static let configTxDisc = Data([0x5e, 0x08, 0x04, 0x23, 0x71, 0x8b, 0x8b, 0x70])
    static let spendingLimitDisc = Data([0x0a, 0xc9, 0x1b, 0xa0, 0xda, 0xc3, 0xde, 0x98])

    static func encodeMultisig(
        createKey: String,
        threshold: UInt16,
        timeLock: UInt32,
        transactionIndex: UInt64,
        staleTransactionIndex: UInt64,
        bump: UInt8,
        members: [(key: String, mask: UInt8)]
    ) throws -> Data {
        var out = multisigDisc
        out.append(try Base58.decodePublicKey(createKey))
        out.append(Data(repeating: 0, count: 32)) // autonomous configAuthority (system program)
        appendU16LE(&out, threshold)
        appendU32LE(&out, timeLock)
        appendU64LE(&out, transactionIndex)
        appendU64LE(&out, staleTransactionIndex)
        out.append(0) // rentCollector = None
        out.append(bump)
        appendU32LE(&out, UInt32(members.count))
        for member in members {
            out.append(try Base58.decodePublicKey(member.key))
            out.append(member.mask)
        }
        return out
    }

    enum ProposalStatusTag: UInt8 {
        case draft = 0
        case active = 1
        case rejected = 2
        case approved = 3
        case executing = 4
        case executed = 5
        case cancelled = 6
    }

    static func encodeProposal(
        multisig: String,
        transactionIndex: UInt64,
        status: ProposalStatusTag,
        timestamp: Int64,
        bump: UInt8,
        approved: [String],
        rejected: [String],
        cancelled: [String]
    ) throws -> Data {
        var out = proposalDisc
        out.append(try Base58.decodePublicKey(multisig))
        appendU64LE(&out, transactionIndex)
        out.append(status.rawValue)
        if status != .executing {
            appendI64LE(&out, timestamp)
        }
        out.append(bump)
        appendU32LE(&out, UInt32(approved.count))
        for key in approved { out.append(try Base58.decodePublicKey(key)) }
        appendU32LE(&out, UInt32(rejected.count))
        for key in rejected { out.append(try Base58.decodePublicKey(key)) }
        appendU32LE(&out, UInt32(cancelled.count))
        for key in cancelled { out.append(try Base58.decodePublicKey(key)) }
        return out
    }

    struct RawIx {
        let programIdIndex: UInt8
        let accountIndexes: [UInt8]
        let data: [UInt8]
    }

    static func encodeVaultTransaction(
        multisig: String,
        creator: String,
        index: UInt64,
        bump: UInt8,
        vaultIndex: UInt8,
        vaultBump: UInt8,
        numSigners: UInt8,
        numWritableSigners: UInt8,
        numWritableNonSigners: UInt8,
        accountKeys: [String],
        instructions: [RawIx]
    ) throws -> Data {
        var out = vaultTxDisc
        out.append(try Base58.decodePublicKey(multisig))
        out.append(try Base58.decodePublicKey(creator))
        appendU64LE(&out, index)
        out.append(bump)
        out.append(vaultIndex)
        out.append(vaultBump)
        appendU32LE(&out, 0) // ephemeralSignerBumps empty
        out.append(numSigners)
        out.append(numWritableSigners)
        out.append(numWritableNonSigners)
        appendU32LE(&out, UInt32(accountKeys.count))
        for key in accountKeys { out.append(try Base58.decodePublicKey(key)) }
        appendU32LE(&out, UInt32(instructions.count))
        for ix in instructions {
            out.append(ix.programIdIndex)
            appendU32LE(&out, UInt32(ix.accountIndexes.count))
            out.append(contentsOf: ix.accountIndexes)
            appendU32LE(&out, UInt32(ix.data.count))
            out.append(contentsOf: ix.data)
        }
        appendU32LE(&out, 0) // addressTableLookups empty
        return out
    }

    enum ConfigActionPayload {
        case removeMember(String)
        case removeSpendingLimit(String)
    }

    static func encodeConfigTransaction(
        multisig: String,
        creator: String,
        index: UInt64,
        bump: UInt8,
        actions: [ConfigActionPayload]
    ) throws -> Data {
        var out = configTxDisc
        out.append(try Base58.decodePublicKey(multisig))
        out.append(try Base58.decodePublicKey(creator))
        appendU64LE(&out, index)
        out.append(bump)
        appendU32LE(&out, UInt32(actions.count))
        for action in actions {
            switch action {
            case .removeMember(let oldMember):
                out.append(1)
                out.append(try Base58.decodePublicKey(oldMember))
            case .removeSpendingLimit(let spendingLimit):
                out.append(5)
                out.append(try Base58.decodePublicKey(spendingLimit))
            }
        }
        return out
    }

    static func encodeSpendingLimit(
        multisig: String,
        createKey: String,
        vaultIndex: UInt8,
        mint: String,
        amount: UInt64,
        period: UInt8,
        remainingAmount: UInt64,
        lastReset: Int64,
        bump: UInt8,
        members: [String],
        destinations: [String]
    ) throws -> Data {
        var out = spendingLimitDisc
        out.append(try Base58.decodePublicKey(multisig))
        out.append(try Base58.decodePublicKey(createKey))
        out.append(vaultIndex)
        out.append(try Base58.decodePublicKey(mint))
        appendU64LE(&out, amount)
        out.append(period)
        appendU64LE(&out, remainingAmount)
        appendI64LE(&out, lastReset)
        out.append(bump)
        appendU32LE(&out, UInt32(members.count))
        for member in members { out.append(try Base58.decodePublicKey(member)) }
        appendU32LE(&out, UInt32(destinations.count))
        for dest in destinations { out.append(try Base58.decodePublicKey(dest)) }
        return out
    }

    static func encodeClockSysvar(unixTimestamp: Int64, slot: UInt64 = 700) -> Data {
        var out = Data()
        appendU64LE(&out, slot)
        appendI64LE(&out, unixTimestamp - 1000)
        appendU64LE(&out, 500)
        appendU64LE(&out, 501)
        appendI64LE(&out, unixTimestamp)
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

/// Stateful two-endpoint stub RPC transport backed by real Squads v4 account bytes.
private final class TwoEndpointChainStub: RpcTransport, @unchecked Sendable {
    private let lock = NSLock()
    let primaryEndpoint = "https://rpc.primary.example/rpc"
    let secondaryEndpoint = "https://rpc.secondary.test/rpc"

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
    let memberBPrivateKey: Curve25519.Signing.PrivateKey
    let recipient: String
    let txIndex: UInt64
    let timeLockSec: UInt32
    let recentBlockhash: String

    private var status: SquadsBorshBuilder.ProposalStatusTag
    private var statusTimestamp: Int64
    private var approved: [String]
    private var rejected: [String]
    private var cancelled: [String]
    private var clockTimestamp: Int64
    private var primaryClockSlot: UInt64 = 700
    private var secondaryClockOverride: (slot: UInt64, unixSec: Int64)? = nil
    private var vaultTxData: Data
    private var extraAccounts: [String: (owner: String, data: Data)] = [:]
    private var failingReadKeys: Set<String> = []
    private var corruptSecondaryKeys: Set<String> = []
    private var corruptSecondaryTx = false
    private var simulateError: String? = nil
    private var secondaryGenesisChecks = 0
    private var wrongNetworkFromCheck: Int?
    private var sentTransactions: [(sig: String, txB64: String)] = []
    private var primaryEpoch: (slot: UInt64, height: UInt64) = (700, 650)
    private var secondaryEpoch: (slot: UInt64, height: UInt64) = (700, 650)
    private var primaryBlockhashOverride: (hash: String, lastValid: UInt64, slot: UInt64)? = nil
    private var secondaryBlockhashOverride: (hash: String, lastValid: UInt64, slot: UInt64)? = nil
    private var blockhashValidOverride: Bool = true
    private var sendErrorOverride: Error? = nil
    private var signatureStatusOverride: (@Sendable (_ isSecondary: Bool, _ sig: String, _ callCount: Int) -> JSONValue)? = nil
    private var signatureStatusCalls = 0
    private var simulations: [Data] = []
    private var statusPause: UInt64 = 0
    private var startedStatusCalls = 0

    var simulatedTransactions: [Data] { lock.withLock { simulations } }
    var distinctRequestsSent: Int { lock.withLock { Set(sentTransactions.map(\.txB64)).count } }
    var statusReads: Int { lock.withLock { signatureStatusCalls } }
    var requestedStatuses: Int { lock.withLock { startedStatusCalls } }
    func pauseStatusChecks(_ value: UInt64) { lock.withLock { statusPause = value } }

    init(
        timeLockSec: UInt32 = 600,
        initialStatus: SquadsBorshBuilder.ProposalStatusTag = .active,
        initialApproved: [String]? = nil,
        approveBothMembers: Bool = false,
        initialClockTimestamp: Int64 = 1_700_000_000,
        memberBKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey(),
        webPayment: WebPaymentExample? = nil,
        customVaultTxBuilder: ((_ multisig: String, _ creator: String, _ vault: String, _ txIndex: UInt64, _ txBump: UInt8, _ vaultBump: UInt8) throws -> Data)? = nil
    ) throws {
        self.txIndex = webPayment == nil ? 3 : 1
        self.createKey = webPayment == nil ? Base58.encode(Data(repeating: 0x11, count: 32)) : WebPaymentExample.createKey
        self.memberA = webPayment == nil ? Base58.encode(Data(repeating: 0x22, count: 32)) : WebPaymentExample.creator
        self.memberBPrivateKey = memberBKey
        self.memberB = Base58.encode(memberBKey.publicKey.rawRepresentation)
        self.recipient = Base58.encode(Data(repeating: 0x44, count: 32))
        self.recentBlockhash = Base58.encode(Data(repeating: 0x55, count: 32))
        self.timeLockSec = timeLockSec

        let msDerived = try SquadsPda.multisig(createKey: createKey)
        self.multisigPda = msDerived.address
        self.multisigBump = msDerived.bump

        let vaultDerived = try SquadsPda.vault(multisig: multisigPda, index: webPayment == nil ? 0 : 1)
        self.vaultPda = vaultDerived.address
        self.vaultBump = vaultDerived.bump

        let txDerived = try SquadsPda.transaction(multisig: multisigPda, index: String(txIndex))
        self.txPda = txDerived.address
        self.txBump = txDerived.bump

        let propDerived = try SquadsPda.proposal(multisig: multisigPda, index: String(txIndex))
        self.propPda = propDerived.address
        self.propBump = propDerived.bump

        self.status = initialStatus
        self.statusTimestamp = initialClockTimestamp
        if let initialApproved {
            self.approved = initialApproved
        } else if approveBothMembers {
            self.approved = [memberA, memberB]
        } else {
            self.approved = [memberA]
        }
        self.rejected = []
        self.cancelled = []
        self.clockTimestamp = initialClockTimestamp

        if let webPayment {
            let data = try ByteCodec.decodeCanonicalBase64(webPayment.compact)
            let message = try StoredMessages.parse(data, encoding: .compact)
            guard message.accountKeys.first == vaultPda, vaultPda == WebPaymentExample.vault,
                  message.addressTableLookups.isEmpty else { throw VaultProposalError.vault }
            self.vaultTxData = try SquadsBorshBuilder.encodeVaultTransaction(
                multisig: multisigPda, creator: memberA, index: txIndex, bump: txBump, vaultIndex: 1, vaultBump: vaultBump,
                numSigners: message.numSigners, numWritableSigners: message.numWritableSigners,
                numWritableNonSigners: message.numWritableNonSigners, accountKeys: message.accountKeys,
                instructions: message.instructions.map {
                    SquadsBorshBuilder.RawIx(programIdIndex: $0.programIdIndex, accountIndexes: $0.accountIndexes, data: $0.data)
                }
            )
            // Supply rent for the existing one-lamport SOL destination.
            for address in webPayment.recipients + [vaultPda] { extraAccounts[address] = (DecodePrograms.system, Data()) }
            for (address, token) in webPayment.tokens {
                extraAccounts[address] = (DecodePrograms.token, try ByteCodec.decodeCanonicalBase64(token))
            }
        } else if let customVaultTxBuilder {
            self.vaultTxData = try customVaultTxBuilder(multisigPda, memberA, vaultPda, txIndex, txBump, vaultBump)
        } else {
            // Default: clean 1 SOL System transfer from vault 0 to recipient.
            var transferData: [UInt8] = [2, 0, 0, 0] // System Transfer tag = 2
            var lamports = UInt64(1_000_000_000).littleEndian
            withUnsafeBytes(of: &lamports) { transferData.append(contentsOf: $0) }
            self.vaultTxData = try SquadsBorshBuilder.encodeVaultTransaction(
                multisig: multisigPda,
                creator: memberA,
                index: txIndex,
                bump: txBump,
                vaultIndex: 0,
                vaultBump: vaultBump,
                numSigners: 1,
                numWritableSigners: 1,
                numWritableNonSigners: 1,
                accountKeys: [vaultPda, recipient, DecodePrograms.system],
                instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [0, 1], data: transferData)]
            )
        }
    }

    func changeSecondaryNetwork(startingAt check: Int) {
        lock.withLock { wrongNetworkFromCheck = check }
    }

    func substitutePaymentDestination(_ address: String) throws {
        let old = try Base58.decodePublicKey(address)
        let replacement = try Base58.decodePublicKey(recipient)
        try lock.withLock {
            guard let range = vaultTxData.range(of: old) else { throw VaultProposalError.recipient }
            vaultTxData.replaceSubrange(range, with: replacement)
            extraAccounts[recipient] = (DecodePrograms.system, Data())
        }
    }

    func setClock(_ unixSec: Int64) {
        lock.withLock {
            clockTimestamp = unixSec
            secondaryClockOverride = nil
        }
    }

    func setClocks(
        primary: (slot: UInt64, unixSec: Int64),
        secondary: (slot: UInt64, unixSec: Int64)
    ) {
        lock.withLock {
            primaryClockSlot = primary.slot
            clockTimestamp = primary.unixSec
            secondaryClockOverride = secondary
        }
    }

    func setCorruptSecondary(_ corrupt: Bool) {
        lock.withLock { corruptSecondaryTx = corrupt }
    }

    func setExtraAccount(_ address: String, owner: String = SquadsPda.programId, data: Data) {
        lock.withLock { extraAccounts[address] = (owner, data) }
    }

    func setFailingReadKeys(_ keys: Set<String>) {
        lock.withLock { failingReadKeys = keys }
    }

    func setCorruptSecondaryKeys(_ keys: Set<String>) {
        lock.withLock { corruptSecondaryKeys = keys }
    }

    func setSimulateError(_ err: String?) {
        lock.withLock { simulateError = err }
    }

    func setEpochHeights(
        primary: (slot: UInt64, height: UInt64),
        secondary: (slot: UInt64, height: UInt64)
    ) {
        lock.withLock {
            primaryEpoch = primary
            secondaryEpoch = secondary
        }
    }

    func setBlockhashOverrides(
        primary: (hash: String, lastValid: UInt64, slot: UInt64)? = nil,
        secondary: (hash: String, lastValid: UInt64, slot: UInt64)? = nil,
        isBlockhashValid: Bool = true
    ) {
        lock.withLock {
            primaryBlockhashOverride = primary
            secondaryBlockhashOverride = secondary
            blockhashValidOverride = isBlockhashValid
        }
    }

    func setSendError(_ error: Error?) {
        lock.withLock { sendErrorOverride = error }
    }

    func setSignatureStatusOverride(
        _ handler: (@Sendable (_ isSecondary: Bool, _ sig: String, _ callCount: Int) -> JSONValue)?
    ) {
        lock.withLock {
            signatureStatusOverride = handler
            signatureStatusCalls = 0
        }
    }

    func makeWallet(
        walletName: String = "Phantom",
        maxDeeplinkBytes: Int = 1232,
        behavior: FakeSignWallet.Behavior = .approve()
    ) -> FakeSignWallet {
        FakeSignWallet(
            walletName: walletName,
            signingKey: memberBPrivateKey,
            maxDeeplinkBytes: maxDeeplinkBytes,
            behavior: behavior
        )
    }

    func currentProposalSnapshot() -> (status: SquadsBorshBuilder.ProposalStatusTag, approved: [String], rejected: [String], cancelled: [String], sentCount: Int) {
        lock.withLock { (status, approved, rejected, cancelled, sentTransactions.count) }
    }

    func makeRpcClient() throws -> SolanaRpcClient {
        try SolanaRpcClient(
            endpoint: primaryEndpoint,
            verificationEndpoint: secondaryEndpoint,
            transport: self
        )
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let parsed = try StrictJSON.parse(body)
        let id = parsed["id"] ?? .null
        let method = parsed["method"]?.stringValue ?? ""
        let isSecondary = endpoint.host == "rpc.secondary.test"

        if method == "getSignatureStatuses" {
            let delay = lock.withLock {
                startedStatusCalls += 1
                return statusPause
            }
            if delay > 0 { try await Task.sleep(nanoseconds: delay) }
        }
        return try lock.withLock {
            switch method {
            case "getGenesisHash":
                if isSecondary { secondaryGenesisChecks += 1 }
                let changed = isSecondary && secondaryGenesisChecks >= (wrongNetworkFromCheck ?? Int.max)
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"), "id": id,
                    "result": .string(changed ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")
                ]), sortedKeys: false)
            case "getMinimumBalanceForRentExemption":
                guard let size = parsed["params"]?.arrayValue?.first?.numberLexeme.flatMap(Int.init)
                else { throw VaultProposalError.rent }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"), "id": id, "result": .int((size + 128) * 6_960)
                ]), sortedKeys: false)
            case "getMultipleAccounts":
                let keys = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                if keys.contains(where: { failingReadKeys.contains($0) }) {
                    throw RpcError.transport("Simulated RPC failure for baseline read")
                }
                let accounts = try accountMap(isSecondary: isSecondary)
                let rows: [JSONValue] = keys.map { key in
                    guard let entry = accounts[key] else { return .null }
                    return .object([
                        "data": .array([.string(entry.data.base64EncodedString()), .string("base64")]),
                        "owner": .string(entry.owner),
                        "lamports": .number(key == vaultPda ? "20000000000" : "2000000"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("700")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            case "getEpochInfo":
                let pair = isSecondary ? secondaryEpoch : primaryEpoch
                let slotsInEpoch: UInt64 = 432_000
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "absoluteSlot": .uint64(pair.slot),
                        "blockHeight": .uint64(pair.height),
                        "epoch": .uint64(pair.slot / slotsInEpoch),
                        "slotIndex": .uint64(pair.slot % slotsInEpoch),
                        "slotsInEpoch": .uint64(slotsInEpoch),
                    ]),
                ]), sortedKeys: false)

            case "getLatestBlockhash":
                let chosen = isSecondary ? secondaryBlockhashOverride : primaryBlockhashOverride
                let epochPair = isSecondary ? secondaryEpoch : primaryEpoch
                let hash = chosen?.hash ?? recentBlockhash
                let lastValid = chosen?.lastValid ?? (epochPair.height + 150)
                let ctxSlot = chosen?.slot ?? epochPair.slot
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(ctxSlot)]),
                        "value": .object([
                            "blockhash": .string(hash),
                            "lastValidBlockHeight": .uint64(lastValid),
                        ]),
                    ]),
                ]), sortedKeys: false)

            case "isBlockhashValid":
                let epochPair = isSecondary ? secondaryEpoch : primaryEpoch
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(epochPair.slot)]),
                        "value": .bool(blockhashValidOverride),
                    ]),
                ]), sortedKeys: false)

            case "simulateTransaction":
                let wire = parsed["params"]?.arrayValue?.first?.stringValue ?? ""
                simulations.append(try ByteCodec.decodeCanonicalBase64(wire))
                let errVal: JSONValue = simulateError.map { .string($0) } ?? .null
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("701")]),
                        "value": .object([
                            "err": errVal,
                            "logs": .array([.string("Program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf success")]),
                            "unitsConsumed": .number("42000"),
                        ]),
                    ]),
                ]), sortedKeys: false)

            case "sendTransaction":
                if let sendErrorOverride {
                    throw sendErrorOverride
                }
                guard let txB64 = parsed["params"]?.arrayValue?.first?.stringValue else {
                    throw RpcError.protocolViolation("Missing txB64")
                }
                let raw = try ByteCodec.decodeCanonicalBase64(txB64)
                let sigBytes = raw.subdata(in: 1..<65)
                let sig = Base58.encode(sigBytes)
                sentTransactions.append((sig, txB64))
                applyOnChainMutation(signedTxBytes: raw)
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .string(sig),
                ]), sortedKeys: false)

            case "getSignatureStatuses":
                let sigs = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                signatureStatusCalls += 1
                let callIdx = signatureStatusCalls
                let rows: [JSONValue] = sigs.map { sig in
                    if let override = signatureStatusOverride {
                        return override(isSecondary, sig, callIdx)
                    }
                    guard sentTransactions.contains(where: { $0.sig == sig }) else { return .null }
                    return .object([
                        "slot": .number("702"),
                        "confirmations": .number("1"),
                        "err": .null,
                        "confirmationStatus": .string("confirmed"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("702")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            default:
                throw RpcError.protocolViolation("Unexpected RPC method: \(method)")
            }
        }
    }

    private func accountMap(isSecondary: Bool) throws -> [String: (owner: String, data: Data)] {
        let msData = try SquadsBorshBuilder.encodeMultisig(
            createKey: createKey,
            threshold: 2,
            timeLock: timeLockSec,
            transactionIndex: txIndex,
            staleTransactionIndex: 0,
            bump: multisigBump,
            members: [(memberA, 7), (memberB, 7)]
        )
        let propData = try SquadsBorshBuilder.encodeProposal(
            multisig: multisigPda,
            transactionIndex: txIndex,
            status: status,
            timestamp: statusTimestamp,
            bump: propBump,
            approved: approved,
            rejected: rejected,
            cancelled: cancelled
        )
        var vtData = vaultTxData
        if isSecondary && corruptSecondaryTx && !vtData.isEmpty {
            vtData[vtData.count - 1] ^= 0xff
        }
        let clockSlot: UInt64
        let clockUnix: Int64
        if isSecondary, let override = secondaryClockOverride {
            clockSlot = override.slot
            clockUnix = override.unixSec
        } else {
            clockSlot = primaryClockSlot
            clockUnix = clockTimestamp
        }
        let clockData = SquadsBorshBuilder.encodeClockSysvar(unixTimestamp: clockUnix, slot: clockSlot)
        var map: [String: (owner: String, data: Data)] = [
            multisigPda: (SquadsPda.programId, msData),
            propPda: (SquadsPda.programId, propData),
            txPda: (SquadsPda.programId, vtData),
            ApproverFlow.clockSysvarAddress: (ApproverFlow.sysvarProgramId, clockData),
        ]
        for (addr, entry) in extraAccounts {
            var data = entry.data
            if isSecondary && corruptSecondaryKeys.contains(addr) && !data.isEmpty {
                data[data.count - 1] ^= 0xff
            }
            map[addr] = (entry.owner, data)
        }
        return map
    }

    /// Inspects the Squads instruction discriminator inside the signed wire tx to advance stub chain state.
    private func applyOnChainMutation(signedTxBytes: Data) {
        let approveDisc = Data([0x90, 0x25, 0xa4, 0x88, 0xbc, 0xd8, 0x2a, 0xf8])
        let rejectDisc = Data([0xf3, 0x3e, 0x86, 0x9c, 0xe6, 0x6a, 0xf6, 0x87])
        let cancelV2Disc = Data([0xcd, 0x29, 0xc2, 0x3d, 0xdc, 0x8b, 0x10, 0xf7])
        let executeDisc = Data([0xc2, 0x08, 0xa1, 0x57, 0x99, 0xa4, 0x19, 0xab])

        if signedTxBytes.range(of: approveDisc) != nil {
            if !approved.contains(memberB) { approved.append(memberB) }
            if approved.count >= 2 {
                status = .approved
                statusTimestamp = clockTimestamp
            }
        } else if signedTxBytes.range(of: rejectDisc) != nil {
            if !rejected.contains(memberB) { rejected.append(memberB) }
            status = .rejected
            statusTimestamp = clockTimestamp
        } else if signedTxBytes.range(of: cancelV2Disc) != nil {
            if !cancelled.contains(memberB) { cancelled.append(memberB) }
            status = .cancelled
            statusTimestamp = clockTimestamp
        } else if signedTxBytes.range(of: executeDisc) != nil {
            status = .executed
            statusTimestamp = clockTimestamp
        }
    }
}

// MARK: - Fake-Wallet Sign Flow Tests (Acceptance Cases 1-3 + Invariants)

final class SignFlowTests: XCTestCase {
    @MainActor
    private func paymentSession(
        _ chain: TwoEndpointChainStub, _ wallet: FakeSignWallet, action: SignSheetAction = .approve
    ) async throws -> SignSessionController {
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(), pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 }
        )
        let controller = SignSessionController(
            multisig: chain.multisigPda, index: String(chain.txIndex), action: action,
            wallet: wallet, backend: backend, nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        return controller
    }

    @MainActor
    func testApproveAndExecuteWebPaymentListsWithEveryAddressAndRent() async throws {
        for (fixture, total, rent) in [
            (WebPaymentExample.sol, "2.001000001 SOL", UInt64(0)),
            (.spl, "100.000001 USDC", 2_039_280)
        ] {
            let chain = try TwoEndpointChainStub(timeLockSec: 0, webPayment: fixture)
            let wallet = chain.makeWallet()
            for action in [SignSheetAction.approve, .execute] {
                let session = try await paymentSession(chain, wallet, action: action)
                guard case .ready(let read, _, let simulated, _) = session.phase else {
                    return XCTFail("Expected a verified web payment list for \(action) · \(total)")
                }
                let proof = try XCTUnwrap(read.paymentReview)
                XCTAssertTrue(read.paymentsVerified)
                XCTAssertEqual(proof.summary.payments.map(\.to.value), fixture.destinations)
                XCTAssertEqual(proof.accountRentLamports, rent)
                XCTAssertEqual(proof.newTokenAccounts.count, rent > 0 ? 1 : 0)
                XCTAssertEqual(SignRules.summary(of: read.actions), "2 payments to 2 accounts")
                XCTAssertEqual(SignRules.amount(of: read.actions), total)
                XCTAssertEqual(simulated, action == .execute)
                XCTAssertTrue(session.canConfirmHold)
                await session.confirmHold()
                guard case .done(_, let updated, _, _) = session.phase else {
                    return XCTFail("Expected confirmation for \(action) · \(total)")
                }
                XCTAssertEqual(updated?.status, action == .approve ? .approved : .executed)
            }
            let calls = await wallet.receivedTransactions.count
            XCTAssertEqual(calls, 2)
            XCTAssertEqual(chain.distinctRequestsSent, 2)
        }
    }

    @MainActor
    func testSecondDestinationChangesBeforeAndDuringWalletStopTheOriginalSubmission() async throws {
        let sample = WebPaymentExample.sol
        let second = sample.destinations[1]
        for whileSigning in [false, true] {
            let chain = try TwoEndpointChainStub(timeLockSec: 0, webPayment: sample)
            let wallet = chain.makeWallet()
            let session = try await paymentSession(chain, wallet)
            XCTAssertTrue(session.canConfirmHold)
            if whileSigning {
                await wallet.setBehavior(.beforeReturn { try chain.substitutePaymentDestination(second) })
            } else {
                try chain.substitutePaymentDestination(second)
            }
            await session.confirmHold()
            if whileSigning {
                guard case .blocked = session.phase else { return XCTFail("Expected revocation after wallet") }
            } else {
                guard case .ready(let read, _, _, true) = session.phase else { return XCTFail("Expected fresh review") }
                XCTAssertEqual(read.paymentReview?.summary.payments.last?.to.value, chain.recipient)
            }
            let calls = await wallet.receivedTransactions.count
            XCTAssertEqual(calls, whileSigning ? 1 : 0)
            XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
        }
    }

    @MainActor
    func testSecondTokenAccountDisagreementBlocksApprovalButNotRejection() async throws {
        let sample = WebPaymentExample.spl
        let chain = try TwoEndpointChainStub(timeLockSec: 0, webPayment: sample)
        chain.setCorruptSecondaryKeys([sample.destinations[1]])
        let wallet = chain.makeWallet()
        let session = try await paymentSession(chain, wallet)
        guard case .blocked(_, .refused(let message)) = session.phase else { return XCTFail("Expected mismatch") }
        XCTAssertEqual(message, SignRules.unverifiedPayments)
        await session.confirmHold()
        let calls = await wallet.receivedTransactions.count
        XCTAssertEqual(calls, 0)
        let reject = try await paymentSession(chain, wallet, action: .reject)
        XCTAssertTrue(reject.canConfirmHold)
    }

    func testSwapRateAndImpactPreserveNativeUnitsWithoutFloatingPointAmounts() {
        XCTAssertEqual(SwapCopy.rate(sell: .usdc, buy: .sol, amount: 2_000_000, output: 34_737_528), "1 USDC ≈ 0.017368764 SOL")
        XCTAssertEqual(SwapCopy.rate(sell: .sol, buy: .usdc, amount: 10_000_000, output: 575_879), "1 SOL ≈ 57.5879 USDC")
        XCTAssertEqual(SwapCopy.rate(sell: .usdc, buy: .usdt, amount: .max, output: 1), "1 USDC ≈ under 0.000000001 USDT")
        XCTAssertEqual(SwapCopy.impact("0.000203546077862319754418931"), "0.0203%")
        XCTAssertEqual(SwapCopy.impact("0.0000000001"), "Under 0.0001%")
        XCTAssertEqual(SwapCopy.impact("-0.012"), "−1.2%")
        XCTAssertTrue(SwapCopy.highImpact("0.01"))
        XCTAssertFalse(SwapCopy.highImpact("0.00999"))
        XCTAssertEqual(SwapCopy.percent(10), "0.10%")
    }

    @MainActor
    func testRecognizedSwapWithoutVerifiedPoolNeverReachesVoteOrExecutionWallet() async throws {
        struct UnavailableQuote: SwapBuildTransport {
            func fetch(_ url: URL) async throws -> Data { throw SwapError.provider }
        }
        for action in [SignSheetAction.approve, .execute] {
            let chain = try TwoEndpointChainStub(
                timeLockSec: 0, initialStatus: action == .approve ? .active : .approved,
                approveBothMembers: action == .execute
            ) { multisig, creator, vault, index, bump, vaultBump in
                let message = try SwapSigningFixture.message(vault: vault)
                return try SquadsBorshBuilder.encodeVaultTransaction(
                    multisig: multisig, creator: creator, index: index, bump: bump, vaultIndex: 0, vaultBump: vaultBump,
                    numSigners: message.numSigners, numWritableSigners: message.numWritableSigners,
                    numWritableNonSigners: message.numWritableNonSigners, accountKeys: message.accountKeys,
                    instructions: message.instructions.map {
                        .init(programIdIndex: $0.programIdIndex, accountIndexes: $0.accountIndexes, data: $0.data)
                    }
                )
            }
            let wallet = chain.makeWallet()
            let backend = try ChainCoreSignBackend(
                rpc: chain.makeRpcClient(), swapClient: JupiterBuildClient(transport: UnavailableQuote()),
                nowProvider: { 1_700_000_000_000 }
            )
            guard case .verified(let read) = try await backend.readProposal(multisig: chain.multisigPda, index: String(chain.txIndex))
            else { return XCTFail("Expected the stored proposal") }
            XCTAssertTrue(read.requiresSwapProof)
            XCTAssertEqual(read.actions.map(\.kind), ["swap"])
            let controller = SignSessionController(
                multisig: chain.multisigPda, index: String(chain.txIndex), action: action,
                wallet: wallet, backend: backend, nowProvider: { 1_700_000_000_000 }
            )
            controller.swapForeground.update(true)
            await controller.load()
            controller.acknowledged = true
            XCTAssertFalse(controller.canConfirmHold)
            XCTAssertNil(controller.swapReview)
            await controller.confirmHold()
            let calls = await wallet.receivedTransactions.count
            XCTAssertEqual(calls, 0)
            XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
        }
    }

    @MainActor
    private func liveStore(
        chain: TwoEndpointChainStub,
        wallet: FakeSignWallet,
        pending: any PendingSubmissionStoring
    ) -> (ProposalsStore, IdentityStore, SquadronsStore, SettingsStore) {
        let identity = IdentityStore(
            connector: StubWalletConnector(),
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: .wallet(.phantom, chain.memberB)
        )
        let squadrons = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialBook: SquadronBook(
                seeded: true, added: [chain.multisigPda, chain.recipient], current: chain.multisigPda
            ),
            initialItems: [],
            initialLoadState: .loaded
        )
        let settings = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialSettings: AppSettings(rpcPrimary: chain.primaryEndpoint, rpcSecondary: chain.secondaryEndpoint)
        )
        let store = ProposalsStore.live(
            identity: identity, settings: settings, squadrons: squadrons, wallet: wallet, rpcTransport: chain,
            pendingStore: pending, nowOverrideMs: 1_700_000_000_000
        )
        return (store, identity, squadrons, settings)
    }

    @MainActor
    func testLiveStartupAndResumeOnlyCheckSelectedMembersSignature() async throws {
        let chain = try TwoEndpointChainStub()
        let wallet = chain.makeWallet()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let file = directory.appendingPathComponent("pending.json")
        defer { try? FileManager.default.removeItem(at: directory) }
        let pending = FilePendingSubmissionStore(fileURL: file)
        let signature = Base58.encode(Data(repeating: 0x47, count: 64))
        let own = PendingSubmissionRecord(
            multisig: chain.multisigPda, index: "1", action: .approve, signer: chain.memberB,
            stage: .sending, signature: signature, lastValidBlockHeight: 800, recordedAtMs: 10
        )
        try pending.save(own)
        for (address, signer) in [(chain.recipient, chain.memberB), (chain.multisigPda, chain.memberA)] {
            try pending.save(PendingSubmissionRecord(
                multisig: address, index: "1", action: .approve, signer: signer,
                stage: .sending, signature: Base58.encode(Data(repeating: 0x48, count: 64)),
                lastValidBlockHeight: 800, recordedAtMs: 11
            ))
        }
        let (store, identity, squads, _) = liveStore(
            chain: chain, wallet: wallet, pending: FilePendingSubmissionStore(fileURL: file)
        )
        XCTAssertEqual(store.submissions.map(\.record), [own])
        XCTAssertTrue(store.proposals.isEmpty, "Recovery is independent of the recent proposal list")
        XCTAssertEqual(chain.statusReads, 0, "Initialization only loads scoped local data")
        await store.resumePending()
        XCTAssertEqual(store.submissions.first?.state, .pending)
        XCTAssertGreaterThanOrEqual(chain.statusReads, 2)
        XCTAssertEqual(pending.loadPending(multisig: chain.multisigPda, signer: chain.memberB), [own])

        squads.openSquadron(chain.recipient)
        XCTAssertEqual(store.submissions.map(\.record.multisig), [chain.recipient])
        squads.openSquadron(chain.multisigPda)
        chain.setSignatureStatusOverride { _, sig, _ in
            guard sig == signature else { return .null }
            return .object(["slot": .uint64(700), "confirmationStatus": .string("confirmed"), "err": .null])
        }
        await store.resumePending()
        XCTAssertEqual(store.submissions.first?.state, .confirmed)
        XCTAssertTrue(pending.loadPending(multisig: chain.multisigPda, signer: chain.memberB).isEmpty)
        XCTAssertEqual(pending.loadPending(multisig: chain.multisigPda, signer: chain.memberA).count, 1)
        let reads = chain.statusReads
        await store.resumePending()
        XCTAssertEqual(chain.statusReads, reads, "Repeated resumes never recheck cleared signatures")
        await identity.disconnect()
        XCTAssertTrue(identity.watch(chain.memberB))
        XCTAssertTrue(store.submissions.isEmpty)
        XCTAssertNil(store.snapshot)
        XCTAssertTrue(store.proposals.isEmpty)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
        let walletCount = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCount, 0)
    }

    @MainActor
    func testInterruptedWalletRequiresExplicitDismissalAndNewReview() async throws {
        let chain = try TwoEndpointChainStub()
        let wallet = chain.makeWallet()
        let pending = InMemoryPendingSubmissionStore()
        let interrupted = PendingSubmissionRecord(
            multisig: chain.multisigPda, index: "3", action: .approve, signer: chain.memberB,
            stage: .awaitingWallet, signature: nil, lastValidBlockHeight: 800, recordedAtMs: 10
        )
        try pending.save(interrupted)
        let (store, _, _, _) = liveStore(chain: chain, wallet: wallet, pending: pending)
        await store.resumePending()
        let row = try XCTUnwrap(store.submissions.first)
        XCTAssertEqual(row.state, .interrupted)
        let controller = store.makeSignController(multisig: chain.multisigPda, index: "3", action: .reject)
        await controller.load()
        guard case .blocked = controller.phase else { return XCTFail("An interrupted vote blocks a conflicting vote") }
        await controller.confirmHold()
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
        let walletCount = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCount, 0)
        store.dismissSubmission(row)
        await controller.retry()
        XCTAssertTrue(controller.canConfirmHold)
        XCTAssertTrue(store.submissions.isEmpty)
    }

    @MainActor
    func testScopeChangesInvalidateReadySheetAndSameIndexInAnotherSquadron() async throws {
        let chain = try TwoEndpointChainStub()
        let wallet = chain.makeWallet()
        let (store, _, squads, settings) = liveStore(
            chain: chain, wallet: wallet, pending: InMemoryPendingSubmissionStore()
        )
        await store.openProposals(index: "3")
        let proposal = try XCTUnwrap(store.proposal(multisig: chain.multisigPda, index: "3"))
        XCTAssertNil(store.proposal(multisig: chain.recipient, index: "3"))
        let controller = store.makeSignController(for: ActiveSignRequest(proposal: proposal, action: .approve))
        await controller.load()
        XCTAssertTrue(controller.canConfirmHold)
        try settings.saveEndpoint("https://unrelated.example.org", for: .secondary).get()
        XCTAssertFalse(controller.canConfirmHold)
        XCTAssertNil(controller.phase.read)
        XCTAssertNil(store.snapshot)
        await controller.confirmHold()
        squads.openSquadron(chain.recipient)
        XCTAssertNil(store.proposal(multisig: chain.multisigPda, index: "3"))
        let wrong = store.makeSignController(for: ActiveSignRequest(proposal: proposal, action: .approve))
        await wrong.load()
        XCTAssertFalse(wrong.canConfirmHold)
        let count = await wallet.receivedTransactions.count
        XCTAssertEqual(count, 0)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
    }

    @MainActor
    func testReviewSimulatesVaultAndExactVoteAndRechecksOnEveryHold() async throws {
        let chain = try TwoEndpointChainStub()
        let wallet = chain.makeWallet()
        let (store, _, _, _) = liveStore(chain: chain, wallet: wallet, pending: InMemoryPendingSubmissionStore())
        let controller = store.makeSignController(multisig: chain.multisigPda, index: "3", action: .approve)
        await controller.load()
        guard case .ready(_, let vote, _, _) = controller.phase else { return XCTFail("Missing verified approval") }
        let simulated = chain.simulatedTransactions
        XCTAssertEqual(simulated.count, 2)
        XCTAssertEqual(simulated.first?.first, 2, "Vault and separate fee payer must sign the simulation envelope")
        XCTAssertEqual(simulated.last?.base64EncodedString(), vote.wireB64)
        XCTAssertTrue(controller.vaultChecked && controller.voteChecked)
        chain.setCorruptSecondary(true)
        await controller.confirmHold()
        guard case .blocked(nil, .endpoints) = controller.phase else { return XCTFail("A new mismatch must block") }
        XCTAssertFalse(controller.canConfirmHold)
        let count = await wallet.receivedTransactions.count
        XCTAssertEqual(count, 0)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
    }

    @MainActor
    func testOverlappingResumeAndChangedRecordNeverDropTheNewSignature() async throws {
        let chain = try TwoEndpointChainStub()
        let pending = InMemoryPendingSubmissionStore()
        let wallet = chain.makeWallet()
        func record(_ seed: UInt8) -> PendingSubmissionRecord {
            PendingSubmissionRecord(
                multisig: chain.multisigPda, index: "3", action: .approve, signer: chain.memberB, stage: .sending,
                signature: Base58.encode(Data(repeating: seed, count: 64)), lastValidBlockHeight: 800, recordedAtMs: 10
            )
        }
        let first = record(0x42)
        let next = record(0x43)
        try pending.save(first)
        let (store, _, _, _) = liveStore(chain: chain, wallet: wallet, pending: pending)
        chain.setSignatureStatusOverride { _, _, _ in
            .object(["slot": .uint64(700), "confirmationStatus": .string("confirmed"), "err": .null])
        }
        chain.pauseStatusChecks(200_000_000)
        let resumed = Task { await store.resumePending() }
        for _ in 0..<200 where chain.requestedStatuses == 0 { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertGreaterThan(chain.requestedStatuses, 0)
        await store.resumePending()
        try pending.save(next)
        await resumed.value
        XCTAssertEqual(chain.statusReads, 2)
        XCTAssertEqual(pending.loadPending(multisig: chain.multisigPda, signer: chain.memberB), [next])
        XCTAssertEqual(store.submissions.map(\.record), [next])
        XCTAssertFalse(pending.clearIfMatching(first))
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
    }

    @MainActor
    func testWalletReturnAfterScopeChangeNeverSendsOrSignsTwice() async throws {
        let chain = try TwoEndpointChainStub()
        let wallet = chain.makeWallet(behavior: .slowApprove(delayNs: 200_000_000))
        let pending = InMemoryPendingSubmissionStore()
        let (store, _, squads, _) = liveStore(chain: chain, wallet: wallet, pending: pending)
        let controller = store.makeSignController(multisig: chain.multisigPda, index: "3", action: .approve)
        await controller.load()
        let held = Task { await controller.confirmHold() }
        for _ in 0..<400 {
            if await wallet.receivedTransactions.count > 0 { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        guard case .wallet = controller.phase else { return XCTFail("Expected a wallet request in flight") }
        await controller.confirmHold()
        squads.openSquadron(chain.recipient)
        squads.openSquadron(chain.multisigPda)
        await held.value
        XCTAssertFalse(controller.canConfirmHold)
        XCTAssertNil(controller.phase.read)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
        XCTAssertTrue(pending.loadPending(multisig: chain.multisigPda, signer: chain.memberB).isEmpty)
        let count = await wallet.receivedTransactions.count
        XCTAssertEqual(count, 1)
    }

    @MainActor
    func testNetworkChangeBeforeReviewHoldOrBroadcastNeverSends() async throws {
        for boundary in 1...3 {
            let chain = try TwoEndpointChainStub(timeLockSec: 0)
            chain.changeSecondaryNetwork(startingAt: boundary)
            let wallet = chain.makeWallet()
            let pending = InMemoryPendingSubmissionStore()
            let (store, _, _, _) = liveStore(chain: chain, wallet: wallet, pending: pending)
            let controller = store.makeSignController(multisig: chain.multisigPda, index: "3", action: .approve)
            await controller.load()
            if boundary > 1 { XCTAssertTrue(controller.canConfirmHold) }
            await controller.confirmHold()
            guard case .blocked(_, .refused(let reason)) = controller.phase else {
                return XCTFail("Expected a network refusal at boundary \(boundary)")
            }
            XCTAssertTrue(reason.contains("mainnet"))
            XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
            XCTAssertTrue(pending.loadPending(multisig: chain.multisigPda, signer: chain.memberB).isEmpty)
            let calls = await wallet.receivedTransactions.count
            XCTAssertEqual(calls, boundary == 3 ? 1 : 0)
        }
    }

    @MainActor
    func testSimulationFailureAndCombinedActionBlockBeforeWallet() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 0)
        let wallet = chain.makeWallet()
        let (store, _, _, _) = liveStore(chain: chain, wallet: wallet, pending: InMemoryPendingSubmissionStore())
        chain.setSimulateError("failed")
        for action in [SignSheetAction.approve, .approveAndExecute] {
            let controller = store.makeSignController(multisig: chain.multisigPda, index: "3", action: action)
            await controller.load()
            guard case .blocked = controller.phase else { return XCTFail("Unexpected signable action") }
            await controller.confirmHold()
        }
        XCTAssertEqual(chain.simulatedTransactions.count, 1)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
        let count = await wallet.receivedTransactions.count
        XCTAssertEqual(count, 0)
    }

    func testExactReviewPreservesEveryDigit() {
        let exact = "0.000000000000000000123456789"
        XCTAssertEqual(SignRules.exactFigure(exact, minPlaces: 2), exact)
    }

    /// Acceptance Case 1: Approve, enforce the time lock, then execute after the time lock with
    /// the real execute simulation gate and one transaction per wallet session.
    @MainActor
    func testApproveThenExecuteAfterTimeLock() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600, initialClockTimestamp: 1_700_000_000)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = chain.makeWallet(walletName: "Phantom")

        // Step 1: Approve
        let approveController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await approveController.load()
        guard case .ready(let approveRead, _, let execChecked, _) = approveController.phase else {
            return XCTFail("Expected ready phase for approve, got \(approveController.phase)")
        }
        XCTAssertFalse(execChecked)
        XCTAssertEqual(approveRead.actions.count, 1)
        XCTAssertEqual(SignRules.summary(of: approveRead.actions), "Send 1 SOL to \(KitTime.shortKey(chain.recipient).replacingOccurrences(of: "…", with: "..."))")
        XCTAssertTrue(approveController.canConfirmHold)

        await approveController.confirmHold()
        guard case .done(_, let afterApprove, let approveSig, _) = approveController.phase else {
            return XCTFail("Expected done phase after approve, got \(approveController.phase)")
        }
        XCTAssertFalse(approveSig.isEmpty)
        XCTAssertEqual(afterApprove?.status, .approved)
        XCTAssertEqual(afterApprove?.approved.count, 2)

        // Each backend timestamps the read at the same instant as the controller.
        // Step 2: Before the 600 s time lock expires, execute stays locked and never opens the wallet.
        chain.setClock(1_700_000_300)
        let lockedController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_300_000 }),
            nowProvider: { 1_700_000_300_000 }
        )
        await lockedController.load()
        guard case .blocked(_, .locked) = lockedController.phase else {
            return XCTFail("Expected locked block before time lock releases, got \(lockedController.phase)")
        }
        XCTAssertFalse(lockedController.canConfirmHold)
        await lockedController.confirmHold()
        let txCountWhileLocked = await wallet.receivedTransactions.count
        XCTAssertEqual(txCountWhileLocked, 1, "Wallet must not be called while time lock is active")

        // Step 3: After the time lock expires, execute simulation passes and unlocks hold-to-confirm.
        chain.setClock(1_700_000_700)
        let executeController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_700_000 }),
            nowProvider: { 1_700_000_700_000 }
        )
        await executeController.load()
        guard case .ready(_, _, let executeChecked, _) = executeController.phase else {
            return XCTFail("Expected ready phase for execute after time lock, got \(executeController.phase)")
        }
        XCTAssertTrue(executeChecked, "Execute must pass simulation gate before hold unlocks")
        XCTAssertTrue(executeController.canConfirmHold)

        await executeController.confirmHold()
        guard case .done(_, let afterExecute, let execSig, _) = executeController.phase else {
            return XCTFail("Expected done phase after execute, got \(executeController.phase)")
        }
        XCTAssertFalse(execSig.isEmpty)
        XCTAssertEqual(afterExecute?.status, .executed)

        let totalSigned = await wallet.receivedTransactions.count
        let maxConcurrent = await wallet.maxConcurrentCalls
        XCTAssertEqual(totalSigned, 2, "Approve and execute each run one transaction in their own session")
        XCTAssertEqual(maxConcurrent, 1, "Strictly one transaction per wallet session")
    }

    /// Acceptance Case 2: A wallet decline leaves the proposal completely unchanged and sends nothing.
    @MainActor
    func testWalletDeclineLeavesProposalUnchanged() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = chain.makeWallet(walletName: "Phantom", behavior: .decline)

        let before = chain.currentProposalSnapshot()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        XCTAssertTrue(controller.canConfirmHold)

        await controller.confirmHold()
        guard case .failed(_, let word, let message, let sig, _, _) = controller.phase else {
            return XCTFail("Expected failed phase on wallet decline, got \(controller.phase)")
        }
        XCTAssertEqual(word, "Not sent")
        XCTAssertEqual(message, "The wallet closed before signing.")
        XCTAssertNil(sig)

        let after = chain.currentProposalSnapshot()
        XCTAssertEqual(after.status, before.status)
        XCTAssertEqual(after.approved, before.approved)
        XCTAssertEqual(after.rejected, before.rejected)
        XCTAssertEqual(after.cancelled, before.cancelled)
        XCTAssertEqual(after.sentCount, 0, "Decline must never broadcast a transaction")
    }

    /// Acceptance Case 3: An endpoint mismatch keeps hold-to-confirm locked and cannot be acknowledged.
    @MainActor
    func testEndpointMismatchKeepsHoldLocked() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        chain.setCorruptSecondary(true)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = chain.makeWallet(walletName: "Phantom")

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .blocked(let read, .endpoints) = controller.phase else {
            return XCTFail("Expected endpoint mismatch block, got \(controller.phase)")
        }
        XCTAssertNil(read, "Unverified account bytes must never be surfaced after mismatch")
        XCTAssertFalse(controller.canConfirmHold)

        // Attempting to acknowledge or confirm must keep hold locked and never reach the wallet.
        controller.acknowledged = true
        XCTAssertFalse(controller.canConfirmHold)
        await controller.confirmHold()

        let walletCalls = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
    }

    /// Execute simulation failure is a non-acknowledgeable gate that prevents signing.
    @MainActor
    func testExecuteSimulationFailureGatesExecute() async throws {
        let chain = try TwoEndpointChainStub(
            timeLockSec: 600,
            initialStatus: .approved,
            approveBothMembers: true,
            initialClockTimestamp: 1_700_000_000
        )
        chain.setClock(1_700_000_700)
        chain.setSimulateError("InsufficientFunds")

        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_700_000 })
        let wallet = chain.makeWallet(walletName: "Solflare")

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_700_000 }
        )
        await controller.load()
        guard case .blocked(_, .executeCheck(let detail)) = controller.phase else {
            return XCTFail("Expected executeCheck block, got \(controller.phase)")
        }
        XCTAssertNotNil(detail)
        XCTAssertFalse(controller.canConfirmHold)
        controller.acknowledged = true
        XCTAssertFalse(controller.canConfirmHold)
        await controller.confirmHold()
        let walletCalls = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0)
    }

    /// Rule 3(a): Unknown instructions (unregistered programs AND System nonce instructions that
    /// lack a full local semantic decode) must never become approvable or executable by ticking an
    /// acknowledgement. Reject and cancel remain allowed.
    @MainActor
    func testUnknownInstructionCannotBeApprovedOrExecutedEvenAfterAck() async throws {
        let unknownProgram = Base58.encode(Data(repeating: 0x77, count: 32))
        let targetAccount = Base58.encode(Data(repeating: 0x88, count: 32))
        let newNonceAuthority = Data(repeating: 0x4d, count: 32)

        let unknownCases: [(name: String, expectedCode: RiskCode, builder: (String, String, String, UInt64, UInt8, UInt8) throws -> Data)] = [
            (
                "unbound_jupiter_route",
                .UNKNOWN_PROGRAM,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    // A known program with valid data and redirected or missing accounts
                    // must remain unknown even if a projection describes it as a swap.
                    let data = try ByteCodec.hexDecode(
                        "bb64facc31c4af1480841e0000000000780d120200000000320000000000010000003010270001"
                    )
                    return try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump, numSigners: 1,
                        numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, JupiterSwap.program],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [0, 1], data: Array(data))]
                    )
                }
            ),
            (
                "unknown_program",
                .UNKNOWN_PROGRAM,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump,
                        numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, unknownProgram],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [0, 1], data: [0xde, 0xad, 0xbe, 0xef])]
                    )
                }
            ),
            (
                "authorize_nonce_account",
                .NONCE_USE,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    // System Program AuthorizeNonceAccount = u32 LE 7 + 32-byte new authority
                    var data: [UInt8] = [7, 0, 0, 0]
                    data.append(contentsOf: newNonceAuthority)
                    return try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump,
                        numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, DecodePrograms.system],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [1, 0], data: data)]
                    )
                }
            ),
            (
                "advance_nonce_account",
                .NONCE_USE,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump,
                        numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, DecodePrograms.system],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [1, 0], data: [4, 0, 0, 0])]
                    )
                }
            ),
        ]

        for testCase in unknownCases {
            // 1. Approve & ApproveAndExecute stay blocked even if acknowledged is ticked.
            for action in [SignSheetAction.approve, SignSheetAction.approveAndExecute] {
                let chain = try TwoEndpointChainStub(timeLockSec: 0, customVaultTxBuilder: testCase.builder)
                let rpc = try chain.makeRpcClient()
                let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
                let wallet = chain.makeWallet(walletName: "Phantom")

                let controller = SignSessionController(
                    multisig: chain.multisigPda,
                    index: String(chain.txIndex),
                    action: action,
                    wallet: wallet,
                    backend: backend,
                    nowProvider: { 1_700_000_000_000 }
                )
                await controller.load()
                guard case .blocked(let read, .unknownInstruction) = controller.phase else {
                    return XCTFail("[\(testCase.name)/\(action)] Expected unknownInstruction block, got \(controller.phase)")
                }
                XCTAssertTrue(read?.flags.contains(where: { $0.code == testCase.expectedCode }) == true, "[\(testCase.name)] Missing expected flag")
                XCTAssertFalse(controller.canConfirmHold)

                controller.acknowledged = true
                XCTAssertFalse(controller.canConfirmHold, "[\(testCase.name)/\(action)] Ack must never unlock unknown instruction")
                await controller.confirmHold()
                let calls = await wallet.receivedTransactions.count
                XCTAssertEqual(calls, 0, "[\(testCase.name)/\(action)] Wallet must not be called")
                XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
            }

            // 2. Execute stays blocked even after approval, elapsed time lock, passing simulation and ack.
            let execChain = try TwoEndpointChainStub(
                timeLockSec: 0,
                initialStatus: .approved,
                approveBothMembers: true,
                initialClockTimestamp: 1_700_000_000,
                customVaultTxBuilder: testCase.builder
            )
            execChain.setClock(1_700_000_700)
            let execRpc = try execChain.makeRpcClient()
            let execBackend = ChainCoreSignBackend(rpc: execRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_700_000 })
            let execWallet = execChain.makeWallet(walletName: "Phantom")

            let execController = SignSessionController(
                multisig: execChain.multisigPda,
                index: String(execChain.txIndex),
                action: .execute,
                wallet: execWallet,
                backend: execBackend,
                nowProvider: { 1_700_000_700_000 }
            )
            await execController.load()
            guard case .blocked(_, .unknownInstruction) = execController.phase else {
                return XCTFail("[\(testCase.name)/execute] Expected unknownInstruction block, got \(execController.phase)")
            }
            execController.acknowledged = true
            XCTAssertFalse(execController.canConfirmHold)
            await execController.confirmHold()
            let execCalls = await execWallet.receivedTransactions.count
            XCTAssertEqual(execCalls, 0)
            XCTAssertEqual(execChain.currentProposalSnapshot().sentCount, 0)

            // 3. Reject remains allowed on active unknown proposals.
            let rejectChain = try TwoEndpointChainStub(timeLockSec: 0, customVaultTxBuilder: testCase.builder)
            let rejectRpc = try rejectChain.makeRpcClient()
            let rejectBackend = ChainCoreSignBackend(rpc: rejectRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
            let rejectWallet = rejectChain.makeWallet(walletName: "Phantom")
            let rejectController = SignSessionController(
                multisig: rejectChain.multisigPda,
                index: String(rejectChain.txIndex),
                action: .reject,
                wallet: rejectWallet,
                backend: rejectBackend,
                nowProvider: { 1_700_000_000_000 }
            )
            await rejectController.load()
            XCTAssertTrue(rejectController.canConfirmHold, "[\(testCase.name)] Reject must remain allowed")
            await rejectController.confirmHold()
            guard case .done(_, let afterReject, _, _) = rejectController.phase else {
                return XCTFail("[\(testCase.name)] Expected reject to succeed, got \(rejectController.phase)")
            }
            XCTAssertEqual(afterReject?.status, .rejected)

            // 4. Cancel remains allowed on approved unknown proposals.
            let cancelChain = try TwoEndpointChainStub(
                timeLockSec: 600,
                initialStatus: .approved,
                approveBothMembers: true,
                customVaultTxBuilder: testCase.builder
            )
            let cancelRpc = try cancelChain.makeRpcClient()
            let cancelBackend = ChainCoreSignBackend(rpc: cancelRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
            let cancelWallet = cancelChain.makeWallet(walletName: "Solflare")
            let cancelController = SignSessionController(
                multisig: cancelChain.multisigPda,
                index: String(cancelChain.txIndex),
                action: .cancel,
                wallet: cancelWallet,
                backend: cancelBackend,
                nowProvider: { 1_700_000_000_000 }
            )
            await cancelController.load()
            XCTAssertTrue(cancelController.canConfirmHold, "[\(testCase.name)] Cancel must remain allowed")
            await cancelController.confirmHold()
            guard case .done(_, let afterCancel, _, _) = cancelController.phase else {
                return XCTFail("[\(testCase.name)] Expected cancel to succeed, got \(cancelController.phase)")
            }
            XCTAssertEqual(afterCancel?.status, .cancelled)
        }
    }

    /// Decoded danger warnings (such as SPL Token SetAuthority) still require acknowledgement
    /// before hold-to-confirm unlocks, then succeed once acknowledged.
    @MainActor
    func testDecodedAuthorityChangeRequiresAcknowledgementBeforeHoldUnlocks() async throws {
        let targetAccount = Base58.encode(Data(repeating: 0x88, count: 32))
        let newAuthority = Base58.encode(Data(repeating: 0x99, count: 32))

        let chain = try TwoEndpointChainStub(timeLockSec: 0) { multisig, creator, vault, txIndex, txBump, vaultBump in
            // SPL Token SetAuthority: tag 6, authorityType 2 (AccountOwner), COption::Some + 32-byte newAuthority
            var data: [UInt8] = [6, 2, 1]
            data.append(contentsOf: try Base58.decodePublicKey(newAuthority))
            return try SquadsBorshBuilder.encodeVaultTransaction(
                multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                vaultIndex: 0, vaultBump: vaultBump,
                numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                accountKeys: [vault, targetAccount, DecodePrograms.token],
                instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [1, 0], data: data)]
            )
        }
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = chain.makeWallet(walletName: "Phantom")

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .ready(let read, _, _, _) = controller.phase else {
            return XCTFail("Expected ready for decoded SetAuthority, got \(controller.phase)")
        }
        XCTAssertTrue(read.flags.contains(where: { $0.code == .AUTHORITY_CHANGE }))
        XCTAssertTrue(SignRules.needsAcknowledgement(action: .approve, read: read))
        XCTAssertFalse(controller.canConfirmHold)

        await controller.confirmHold()
        let callsBeforeAck = await wallet.receivedTransactions.count
        XCTAssertEqual(callsBeforeAck, 0)

        controller.acknowledged = true
        XCTAssertTrue(controller.canConfirmHold)
        await controller.confirmHold()
        let callsAfterAck = await wallet.receivedTransactions.count
        XCTAssertEqual(callsAfterAck, 1)
    }

    /// Enforces strictly one transaction per wallet session across concurrent calls.
    func testOneTransactionPerWalletSessionEnforced() async throws {
        let guardActor = WalletSessionGuard()
        let first = Task {
            try await guardActor.runSingleTransaction {
                try await Task.sleep(nanoseconds: 80_000_000)
                return "first"
            }
        }
        try await Task.sleep(nanoseconds: 15_000_000)
        do {
            _ = try await guardActor.runSingleTransaction { "second" }
            XCTFail("Expected SignWalletError.sessionBusy")
        } catch let err as SignWalletError {
            XCTAssertEqual(err, .sessionBusy)
        }
        let result = try await first.value
        XCTAssertEqual(result, "first")
        let completed = await guardActor.completedSessions
        XCTAssertEqual(completed, 1)
    }

    /// A raw packet above a signer's byte limit offers the reviewed proposal on the web.
    @MainActor
    func testPayloadAboveDeeplinkLimitHandsOffToWeb() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = chain.makeWallet(walletName: "Phantom", maxDeeplinkBytes: 100)

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            webHost: "app.opensquadron.com",
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .blocked(_, .tooLarge(let walletName, let byteLength, let limit, let webURL)) = controller.phase else {
            return XCTFail("Expected tooLarge block, got \(controller.phase)")
        }
        XCTAssertEqual(walletName, "Phantom")
        XCTAssertGreaterThan(byteLength, limit)
        XCTAssertEqual(webURL.absoluteString, "https://app.opensquadron.com/s/\(chain.multisigPda)/proposals/\(chain.txIndex)")
        let notice = SignRules.handoffNotice(.tooLarge(walletName: walletName, byteLength: byteLength, limit: limit, webURL: webURL))
        XCTAssertTrue(notice.contains("transaction is \(byteLength) bytes"))
        XCTAssertTrue(notice.contains("Nothing was sent"))
        XCTAssertFalse(controller.canConfirmHold)
    }

    /// Rule 3(b): After wallet return, every signature is cryptographically verified (Ed25519)
    /// against the exact cleared message bytes and the connected member key before anything is
    /// sent. Missing, extra, wrong, or forged signatures, or changed messages, all end with nothing sent.
    @MainActor
    func testWalletSignatureVerificationRejectsMissingExtraWrongAndModifiedBeforeSend() async throws {
        let badBehaviors: [(name: String, behavior: FakeSignWallet.Behavior)] = [
            ("missing_slot", .missingSignatureSlot),
            ("zero_signature", .zeroSignature),
            ("extra_slot", .extraSignatureSlot),
            ("corrupted_nonzero_bytes", .corruptedSignatureBytes),
            ("wrong_keypair", .wrongKeySignature),
            ("modified_message", .approve(tamperMessage: true)),
            ("modified_message_resigned", .tamperMessageAndResign),
            ("mismatched_reported_sig", .mismatchedReportedSignature),
        ]

        for entry in badBehaviors {
            let chain = try TwoEndpointChainStub(timeLockSec: 600)
            let rpc = try chain.makeRpcClient()
            let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
            let wallet = chain.makeWallet(walletName: "Solflare", behavior: entry.behavior)

            let controller = SignSessionController(
                multisig: chain.multisigPda,
                index: String(chain.txIndex),
                action: .approve,
                wallet: wallet,
                backend: backend,
                nowProvider: { 1_700_000_000_000 }
            )
            await controller.load()
            await controller.confirmHold()

            guard case .failed(_, let word, _, let sig, _, _) = controller.phase else {
                return XCTFail("[\(entry.name)] Expected failed phase, got \(controller.phase)")
            }
            XCTAssertEqual(word, "Not sent", "[\(entry.name)] Must report Not sent")
            XCTAssertNil(sig, "[\(entry.name)] Must not expose an unverified signature")
            XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0, "[\(entry.name)] Nothing may be sent")
        }
    }

    /// Rule 3(b) multi-signer check: every signature slot in a multi-signer message is verified
    /// against its corresponding signer pubkey, and the fee payer must match `expectedMemberKey`.
    func testMultiSignerVerificationChecksEverySignatureSlot() throws {
        let keyA = Curve25519.Signing.PrivateKey()
        let keyB = Curve25519.Signing.PrivateKey()
        let pubA = Base58.encode(keyA.publicKey.rawRepresentation)
        let pubB = Base58.encode(keyB.publicKey.rawRepresentation)
        let blockhash = Data(repeating: 0x55, count: 32)

        // Minimal legacy Solana message with 2 required signers (keyA, keyB) and 0 instructions.
        var msg = Data([2, 0, 0]) // header: 2 required signers, 0 ro signed, 0 ro unsigned
        msg.append(2) // short-vec account count = 2
        msg.append(keyA.publicKey.rawRepresentation)
        msg.append(keyB.publicKey.rawRepresentation)
        msg.append(blockhash)
        msg.append(0) // short-vec instruction count = 0

        let sigA = try keyA.signature(for: msg)
        let sigB = try keyB.signature(for: msg)

        var unsignedWire = Data([2])
        unsignedWire.append(Data(repeating: 0, count: 128))
        unsignedWire.append(msg)
        let unsigned = UnsignedTransaction(
            version: .legacy,
            wireHex: ByteCodec.hexEncode(unsignedWire),
            wireB64: unsignedWire.base64EncodedString(),
            messageHex: ByteCodec.hexEncode(msg),
            byteLength: unsignedWire.count,
            requiredSigners: [pubA, pubB],
            signatures: []
        )

        // Valid 2-signer wire transaction verifies cleanly.
        var validWire = Data([2])
        validWire.append(sigA)
        validWire.append(sigB)
        validWire.append(msg)
        let verified = try SignedTransactionVerifier.verify(
            unsigned: unsigned,
            returned: SignWalletResult(signedTransactionB64: validWire.base64EncodedString(), signature: Base58.encode(sigA)),
            expectedMemberKey: pubA
        )
        XCTAssertEqual(verified, Base58.encode(sigA))

        // Valid slot 0 + bad slot 1 is rejected.
        var badSlot2Wire = Data([2])
        badSlot2Wire.append(sigA)
        badSlot2Wire.append(Data(repeating: 0x09, count: 64))
        badSlot2Wire.append(msg)
        XCTAssertThrowsError(
            try SignedTransactionVerifier.verify(
                unsigned: unsigned,
                returned: SignWalletResult(signedTransactionB64: badSlot2Wire.base64EncodedString()),
                expectedMemberKey: pubA
            )
        )

        // Mismatched expectedMemberKey (pubB instead of fee payer pubA) is rejected.
        XCTAssertThrowsError(
            try SignedTransactionVerifier.verify(
                unsigned: unsigned,
                returned: SignWalletResult(signedTransactionB64: validWire.base64EncodedString()),
                expectedMemberKey: pubB
            )
        )
    }

    /// Rule 3(c): A settings change whose spending-limit baseline could not be read from both
    /// endpoints is shown as "effect unknown", never as "no effect" or "No change".
    @MainActor
    func testRentCollectionReviewsShowFullRecipientAndDisabledBehavior() {
        let recipient = "4N3P7rriDd8okPK1t2FKS2JDU5oDt6RrFbxv7m6iCx4v"
        let disabled = ConfigDecoder.disabledRentCollection
        let disable = DecodedActionConfig(op: .setRentCollector, before: recipient, after: disabled)
        let enable = DecodedActionConfig(op: .setRentCollector, before: disabled, after: recipient)
        let summary = SignRules.describeAction(.config(disable))
        XCTAssertEqual(summary.title, "Disable rent collection")
        XCTAssertTrue(summary.lines.contains { $0.contains(recipient) })
        XCTAssertTrue(summary.lines.contains { $0.contains("cannot be reclaimed") })
        XCTAssertFalse(summary.lines.contains { $0.contains("creator") })
        XCTAssertEqual(RentCollectionChange(enable).after, recipient)
        XCTAssertTrue(RentCollectionChange(enable).effect.contains("created earlier"))
        let malformed = DecodedActionConfig(op: .setRentCollector, before: disabled, after: "payer")
        XCTAssertEqual(RentCollectionChange(malformed).after, "Unverified collector")
    }

    func testConfigSettingsBaselineUnreadableShowsEffectUnknownNeverNoEffect() async throws {
        let limitCreateKey = Base58.encode(Data(repeating: 0x67, count: 32))

        // 1. RemoveSpendingLimit when spending limit account cannot be read from RPC -> "effect unknown"
        let unreadableChain = try TwoEndpointChainStub(timeLockSec: 0) { multisig, creator, _, txIndex, txBump, _ in
            let limitPda = try SquadsPda.spendingLimit(multisig: multisig, createKey: limitCreateKey).address
            return try SquadsBorshBuilder.encodeConfigTransaction(
                multisig: multisig,
                creator: creator,
                index: txIndex,
                bump: txBump,
                actions: [.removeSpendingLimit(limitPda)]
            )
        }
        let limitDerived = try SquadsPda.spendingLimit(multisig: unreadableChain.multisigPda, createKey: limitCreateKey)
        unreadableChain.setFailingReadKeys([limitDerived.address])

        let unreadableBackend = ChainCoreSignBackend(
            rpc: try unreadableChain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let unreadableOutcome = try await unreadableBackend.readProposal(
            multisig: unreadableChain.multisigPda,
            index: String(unreadableChain.txIndex)
        )
        guard case .verified(let unreadableRead) = unreadableOutcome else {
            return XCTFail("Expected verified read with unknown spending-limit effect, got \(unreadableOutcome)")
        }
        guard case .config(let cfg)? = unreadableRead.actions.first else {
            return XCTFail("Expected decoded config action, got \(unreadableRead.actions)")
        }
        XCTAssertTrue(cfg.after.lowercased().contains("effect unknown"), "Expected 'effect unknown', got: \(cfg.after)")
        XCTAssertFalse(cfg.after.lowercased().contains("no change"), "Must never say 'No change', got: \(cfg.after)")
        XCTAssertFalse(cfg.after.lowercased().contains("no effect"), "Must never say 'no effect', got: \(cfg.after)")
        let rendered = SignRules.describeAction(.config(cfg))
        XCTAssertTrue(rendered.lines.joined(separator: " ").lowercased().contains("effect unknown"))

        // 2. RemoveSpendingLimit when the two endpoints DISAGREE on the spending-limit account -> endpointMismatch Stop
        let mismatchChain = try TwoEndpointChainStub(timeLockSec: 0) { multisig, creator, _, txIndex, txBump, _ in
            let limitPda = try SquadsPda.spendingLimit(multisig: multisig, createKey: limitCreateKey).address
            return try SquadsBorshBuilder.encodeConfigTransaction(
                multisig: multisig,
                creator: creator,
                index: txIndex,
                bump: txBump,
                actions: [.removeSpendingLimit(limitPda)]
            )
        }
        let limitData = try SquadsBorshBuilder.encodeSpendingLimit(
            multisig: mismatchChain.multisigPda,
            createKey: limitCreateKey,
            vaultIndex: 0,
            mint: DecodePrograms.system,
            amount: 5_000_000_000,
            period: 1,
            remainingAmount: 5_000_000_000,
            lastReset: 1_700_000_000,
            bump: limitDerived.bump,
            members: [mismatchChain.memberA],
            destinations: []
        )
        mismatchChain.setExtraAccount(limitDerived.address, data: limitData)
        mismatchChain.setCorruptSecondaryKeys([limitDerived.address])

        let mismatchBackend = ChainCoreSignBackend(
            rpc: try mismatchChain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let mismatchOutcome = try await mismatchBackend.readProposal(
            multisig: mismatchChain.multisigPda,
            index: String(mismatchChain.txIndex)
        )
        guard case .endpointMismatch = mismatchOutcome else {
            return XCTFail("Expected endpointMismatch when endpoints disagree on spending limit, got \(mismatchOutcome)")
        }

        // 3. RemoveSpendingLimit when the spending-limit account IS read & verified from both endpoints -> exact description
        mismatchChain.setCorruptSecondaryKeys([])
        let verifiedOutcome = try await mismatchBackend.readProposal(
            multisig: mismatchChain.multisigPda,
            index: String(mismatchChain.txIndex)
        )
        guard case .verified(let verifiedRead) = verifiedOutcome,
              case .config(let verifiedCfg)? = verifiedRead.actions.first
        else {
            return XCTFail("Expected verified config read, got \(verifiedOutcome)")
        }
        XCTAssertTrue(verifiedCfg.before.contains("5 SOL per day"), "Expected verified limit terms, got: \(verifiedCfg.before)")
        XCTAssertTrue(verifiedCfg.after.contains("\(limitDerived.address) removed"), "Expected verified removal, got: \(verifiedCfg.after)")
        XCTAssertFalse(verifiedCfg.after.lowercased().contains("no change"))

        // 4. RemoveMember without full spending-limit enumeration notes spending-limit effect unknown
        let removeMemberChain = try TwoEndpointChainStub(timeLockSec: 0) { multisig, creator, _, txIndex, txBump, _ in
            try SquadsBorshBuilder.encodeConfigTransaction(
                multisig: multisig,
                creator: creator,
                index: txIndex,
                bump: txBump,
                actions: [.removeMember(creator)]
            )
        }
        let removeMemberBackend = ChainCoreSignBackend(
            rpc: try removeMemberChain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let removeMemberOutcome = try await removeMemberBackend.readProposal(
            multisig: removeMemberChain.multisigPda,
            index: String(removeMemberChain.txIndex)
        )
        guard case .verified(let removeMemberRead) = removeMemberOutcome,
              case .config(let removeMemberCfg)? = removeMemberRead.actions.first
        else {
            return XCTFail("Expected verified removeMember read, got \(removeMemberOutcome)")
        }
        XCTAssertTrue(
            removeMemberCfg.after.lowercased().contains("effect unknown"),
            "RemoveMember must flag unknown spending-limit baseline, got: \(removeMemberCfg.after)"
        )
    }

    /// Reject and Cancel (proposal_cancel_v2) complete with one wallet session each and require no
    /// extra warning toggle even on flagged proposals.
    @MainActor
    func testRejectAndCancelFlows() async throws {
        // Reject on active proposal
        let rejectChain = try TwoEndpointChainStub(timeLockSec: 600)
        let rejectRpc = try rejectChain.makeRpcClient()
        let rejectBackend = ChainCoreSignBackend(rpc: rejectRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let rejectWallet = rejectChain.makeWallet(walletName: "Phantom")

        let rejectController = SignSessionController(
            multisig: rejectChain.multisigPda,
            index: String(rejectChain.txIndex),
            action: .reject,
            wallet: rejectWallet,
            backend: rejectBackend,
            nowProvider: { 1_700_000_000_000 }
        )
        await rejectController.load()
        XCTAssertTrue(SignRules.usesLongHold(action: .reject, needsAck: false))
        await rejectController.confirmHold()
        guard case .done(_, let afterReject, _, _) = rejectController.phase else {
            return XCTFail("Expected done after reject, got \(rejectController.phase)")
        }
        XCTAssertEqual(afterReject?.status, .rejected)

        // Cancel on approved proposal (compiles to proposal_cancel_v2)
        let cancelChain = try TwoEndpointChainStub(
            timeLockSec: 600,
            initialStatus: .approved,
            approveBothMembers: true
        )
        let cancelRpc = try cancelChain.makeRpcClient()
        let cancelBackend = ChainCoreSignBackend(rpc: cancelRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let cancelWallet = cancelChain.makeWallet(walletName: "Solflare")

        let cancelController = SignSessionController(
            multisig: cancelChain.multisigPda,
            index: String(cancelChain.txIndex),
            action: .cancel,
            wallet: cancelWallet,
            backend: cancelBackend,
            nowProvider: { 1_700_000_000_000 }
        )
        await cancelController.load()
        await cancelController.confirmHold()
        guard case .done(_, let afterCancel, _, _) = cancelController.phase else {
            return XCTFail("Expected done after cancel, got \(cancelController.phase)")
        }
        XCTAssertEqual(afterCancel?.status, .cancelled)
    }

    /// Keeper venue execute tracks settlement states (waiting for keeper -> filled / refund pending -> refunded).
    @MainActor
    func testKeeperSettlementStateProgression() async throws {
        let reqAddr = try Address(Base58.encode(Data(repeating: 0x61, count: 32)))
        let fillSig = try Sig(Base58.encode(Data(repeating: 0x62, count: 64)))
        let refundSig = try Sig(Base58.encode(Data(repeating: 0x63, count: 64)))
        let states: [Settlement] = [
            .pending(SettlementPending(request: reqAddr, expiresAt: 1_700_000_744_000)),
            .refundPending(SettlementRefundPending(request: reqAddr)),
            .refunded(SettlementRefunded(reason: "Collateral back in Vault 0", refundSig: refundSig)),
            .filled(SettlementFilled(fillSig: fillSig)),
        ]
        let box = SettlementSequenceBox(states)
        let chain = try TwoEndpointChainStub(
            timeLockSec: 0,
            initialStatus: .approved,
            approveBothMembers: true
        )
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(
            rpc: rpc,
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_700_000 },
            settlementProvider: { _, _ in box.next() }
        )
        let wallet = chain.makeWallet(walletName: "Phantom")

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_700_000 }
        )
        await controller.load()
        await controller.confirmHold()

        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[0])
        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[1])
        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[2])
        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[3])
    }

    // MARK: - Part B Parity Tests (AND-07, AND-08, AND-12, AND-13)

    /// AND-07: Blockhash and `lastValidBlockHeight` must be confirmed across both endpoints within
    /// Solana's protocol validity window before building any transaction.
    @MainActor
    func testAnd07BlockhashRequiresBothEndpointsWithinProtocolWindow() async throws {
        // 1. Primary deflates lastValidBlockHeight to height + 1 -> refuses to build.
        let chain = try TwoEndpointChainStub(timeLockSec: 0)
        chain.setEpochHeights(primary: (318_000_010, 295_000_010), secondary: (318_000_010, 295_000_010))
        chain.setBlockhashOverrides(
            primary: (chain.recentBlockhash, 295_000_011, 318_000_010),
            secondary: (chain.recentBlockhash, 295_000_160, 318_000_010)
        )
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet(walletName: "Phantom")
        let store = InMemoryPendingSubmissionStore()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .error = controller.phase else {
            return XCTFail("Expected .error when primary deflates lastValidBlockHeight, got \(controller.phase)")
        }
        XCTAssertFalse(controller.canConfirmHold)

        // 2. Endpoints return different blockhashes and isBlockhashValid returns false -> refuses to build.
        let otherHash = Base58.encode(Data(repeating: 0x66, count: 32))
        chain.setBlockhashOverrides(
            primary: (chain.recentBlockhash, 295_000_160, 318_000_010),
            secondary: (otherHash, 295_000_160, 318_000_010),
            isBlockhashValid: false
        )
        await controller.load()
        guard case .error = controller.phase else {
            return XCTFail("Expected .error when blockhashes disagree without isBlockhashValid, got \(controller.phase)")
        }

        // 3. Different recent blockhashes confirmed via isBlockhashValid -> builds and becomes ready.
        chain.setBlockhashOverrides(
            primary: (chain.recentBlockhash, 295_000_158, 318_000_010),
            secondary: (otherHash, 295_000_160, 318_000_010),
            isBlockhashValid: true
        )
        await controller.load()
        guard case .ready = controller.phase else {
            return XCTFail("Expected .ready when blockhash is cross-confirmed by isBlockhashValid, got \(controller.phase)")
        }
    }

    /// AND-07: A sent transaction is declared expired ONLY when BOTH independent endpoints agree via
    /// plausible block heights (`blockHeight < slot`), signature statuses are read from both, and
    /// any disagreement or implausible height yields `"unknown, ask again"` without clearing pending state.
    @MainActor
    func testAnd07SentTransactionExpiresOnlyWhenBothEndpointsPlausiblyAgree() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 0)
        chain.setEpochHeights(primary: (318_000_010, 295_000_010), secondary: (318_000_010, 295_000_010))
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            confirmTimeoutMs: 5,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet(walletName: "Phantom")
        let store = InMemoryPendingSubmissionStore()

        // Seed an in-flight sending record for memberB with lastValidBlockHeight = 295_000_160.
        let sig = Base58.encode(Data(repeating: 0x3c, count: 64))
        try store.save(PendingSubmissionRecord(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            signer: chain.memberB,
            stage: .sending,
            signature: sig,
            lastValidBlockHeight: 295_000_160,
            recordedAtMs: 1_700_000_000_000
        ))
        chain.setSignatureStatusOverride { _, _, _ in .null }

        // Case 1: Both endpoints suffer slot-as-height bug (blockHeight == slot > lastValidBlockHeight) -> unknown, NEVER expired.
        chain.setEpochHeights(primary: (318_000_200, 318_000_200), secondary: (318_000_200, 318_000_200))
        let checkSlotBug = try await backend.checkSignatureStatus(sig, lastValidBlockHeight: 295_000_160)
        XCTAssertEqual(checkSlotBug, .unknown(reason: BlockhashExpiry.unknownReason))

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .failed(_, let word1, _, let s1, let unsettled1, let other1) = controller.phase else {
            return XCTFail("Expected unsettled unknown failure on slot-as-height bug, got \(controller.phase)")
        }
        XCTAssertEqual(word1, SignRules.transactionUnknownHeadline)
        XCTAssertEqual(s1, sig)
        XCTAssertTrue(unsettled1)
        XCTAssertNil(other1)
        XCTAssertNotNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))

        // Case 2: Endpoints straddle lastValidBlockHeight -> unknown, pending record retained.
        chain.setEpochHeights(primary: (318_000_170, 295_000_161), secondary: (318_000_168, 295_000_159))
        await controller.retry()
        guard case .failed(_, let word2, _, _, let unsettled2, _) = controller.phase else {
            return XCTFail("Expected unsettled unknown failure on straddling heights, got \(controller.phase)")
        }
        XCTAssertEqual(word2, SignRules.transactionUnknownHeadline)
        XCTAssertTrue(unsettled2)
        XCTAssertNotNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))

        // Case 3: Both endpoints plausibly agree past lastValidBlockHeight AND re-check sees nil on both -> Expired, record cleared.
        chain.setEpochHeights(primary: (318_000_220, 295_000_200), secondary: (318_000_221, 295_000_201))
        await controller.retry()
        guard case .failed(_, let word3, _, let s3, let unsettled3, _) = controller.phase else {
            return XCTFail("Expected settled Expired failure, got \(controller.phase)")
        }
        XCTAssertEqual(word3, SignRules.transactionExpiredHeadline)
        XCTAssertEqual(s3, sig)
        XCTAssertFalse(unsettled3)
        XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))
        let walletCalls = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0, "Reconciliation must not open a second wallet session")
    }

    /// AND-08: Durable pending record is written before the wallet opens AND before sending,
    /// scoped by `(multisig, index, action, signer)` so another member or squadron is never blocked
    /// or falsely confirmed, and disconnected sessions fall through to NotConnected.
    @MainActor
    func testAnd08PendingRecordWrittenBeforeWalletAndBeforeSendScopedBySquadronAndMember() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 0, initialApproved: [])
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let store = InMemoryPendingSubmissionStore()

        // Seed Member A's pending Approve on this proposal (unknown status).
        let sigA = Base58.encode(Data(repeating: 0x1a, count: 64))
        try store.save(PendingSubmissionRecord(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            signer: chain.memberA,
            stage: .sending,
            signature: sigA,
            lastValidBlockHeight: 800,
            recordedAtMs: 1_700_000_000_000
        ))

        // 1. Disconnected session falls through to "Connect a wallet to vote", never reconciling Member A's record.
        let disconnectedController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: nil,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )
        await disconnectedController.load()
        guard case .blocked(_, .closed(let msg)) = disconnectedController.phase else {
            return XCTFail("Expected disconnected block, got \(disconnectedController.phase)")
        }
        XCTAssertEqual(msg, "Connect a wallet to vote")

        // 2. Member B connects and approves independently: not blocked by Member A, writes `.awaitingWallet`
        //    before wallet opens AND `.sending` before broadcast, and preserves Member A's record untouched!
        let walletB = chain.makeWallet(walletName: "Phantom")
        let controllerB = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: walletB,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )
        await controllerB.load()
        guard case .ready = controllerB.phase else {
            return XCTFail("Member B should not be blocked by Member A's pending approve, got \(controllerB.phase)")
        }
        await controllerB.confirmHold()
        guard case .done = controllerB.phase else {
            return XCTFail("Expected Member B approve to finish cleanly, got \(controllerB.phase)")
        }

        // Verify exact two-stage durable writes for Member B: `.awaitingWallet` then `.sending(signature:)`.
        let memberBSaves = store.recordedSaves().filter { $0.signer == chain.memberB }
        XCTAssertEqual(memberBSaves.count, 2)
        XCTAssertEqual(memberBSaves[0].stage, .awaitingWallet)
        XCTAssertNil(memberBSaves[0].signature)
        XCTAssertEqual(memberBSaves[1].stage, .sending)
        XCTAssertNotNil(memberBSaves[1].signature)
        XCTAssertEqual(memberBSaves[1].lastValidBlockHeight, 800)

        // Member A's pending record survived Member B's save and clear untouched.
        XCTAssertEqual(
            store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberA)?.signature,
            sigA
        )

        // 3. Another squadron with the same signer and index is not blocked by squadron 1's record.
        let otherMultisig = Base58.encode(Data(repeating: 0x9e, count: 32))
        XCTAssertNil(
            store.findConflict(multisig: otherMultisig, index: String(chain.txIndex), action: .approve, signer: chain.memberA)
        )
    }

    /// AND-06 / AND-08: A transport timeout during `sendTransaction` keeps the durable `.sending` record
    /// on disk across process restart, reports unsettled `"Check proposal"` (never `"Not sent"`), and
    /// blocks a second wallet session until both endpoints settle it.
    @MainActor
    func testAnd08BroadcastTransportFailureSurvivesRestartAndBlocksSecondWalletSession() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("ios-pending-\(UUID().uuidString)", isDirectory: true)
        let fileURL = tempDir.appendingPathComponent("pending.json")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let chain = try TwoEndpointChainStub(timeLockSec: 0)
        chain.setSendError(RpcError.transport("Socket read timed out after request write"))
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            confirmTimeoutMs: 5,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet(walletName: "Phantom")

        // Process 1: sign succeeds, durable `.sending` saved, broadcast times out -> unsettled "Check proposal", NOT "Not sent".
        let store1 = FilePendingSubmissionStore(fileURL: fileURL)
        let ctrl1 = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store1,
            nowProvider: { 1_700_000_000_000 }
        )
        await ctrl1.load()
        await ctrl1.confirmHold()

        guard case .failed(_, let word1, _, let sig1, let unsettled1, _) = ctrl1.phase else {
            return XCTFail("Expected unsettled failure after broadcast timeout, got \(ctrl1.phase)")
        }
        XCTAssertEqual(word1, SignRules.transactionUnknownHeadline)
        XCTAssertNotEqual(word1, "Not sent")
        XCTAssertTrue(unsettled1)
        XCTAssertNotNil(sig1)

        // Process 2 (fresh FilePendingSubmissionStore + fresh SignSessionController): blocks second wallet session!
        let store2 = FilePendingSubmissionStore(fileURL: fileURL)
        let ctrl2 = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store2,
            nowProvider: { 1_700_000_000_000 }
        )
        await ctrl2.load()
        guard case .failed(_, let word2, _, let sig2, let unsettled2, _) = ctrl2.phase else {
            return XCTFail("Expected reconciled unsettled failure after restart, got \(ctrl2.phase)")
        }
        XCTAssertEqual(word2, SignRules.transactionUnknownHeadline)
        XCTAssertEqual(sig2, sig1)
        XCTAssertTrue(unsettled2)
        let callsAfterRestart = await wallet.receivedTransactions.count
        XCTAssertEqual(callsAfterRestart, 1, "Restart must not open a second wallet session")
    }

    /// AND-12: Unreadable pending records and whole-blob corrupt stores are never dropped silently;
    /// they block with a two-endpoint signature re-check (never block-height expiry), and unwritable
    /// storage aborts before opening the wallet or broadcasting.
    @MainActor
    func testAnd12UnreadablePendingRecordBlocksWithReCheckAndFailedWriteAbortsBeforeWallet() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 0)
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet(walletName: "Phantom")

        // 1. Corrupt whole blob fails closed, never drops blob on clear/save, never opens wallet.
        let corruptStore = InMemoryPendingSubmissionStore()
        corruptStore.setRawBytes(Data("{not-valid-json".utf8))
        let corruptCtrl = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: corruptStore,
            nowProvider: { 1_700_000_000_000 }
        )
        await corruptCtrl.load()
        guard case .blocked(_, .pendingSubmissionUnreadable(_, _, _, _, let wholeCorrupt)) = corruptCtrl.phase else {
            return XCTFail("Expected unreadable pending block on corrupt blob, got \(corruptCtrl.phase)")
        }
        XCTAssertTrue(wholeCorrupt)
        XCTAssertFalse(corruptCtrl.canConfirmHold)
        corruptStore.clear(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB)
        XCTAssertEqual(corruptStore.currentRawBytes(), Data("{not-valid-json".utf8), "Corrupt blob must never be erased")

        // 2. Entry missing `lastValidBlockHeight` blocks with re-check; high block height does NOT expire it;
        //    only two-endpoint confirmed signature status clears ONLY that exact verbatim entry.
        let recoveredSig = Base58.encode(Data(repeating: 0x7d, count: 64))
        let partialEntry = """
        [{"multisig":"\(chain.multisigPda)","index":"\(chain.txIndex)","action":"approve","signer":"\(chain.memberB)","stage":"sending","signature":"\(recoveredSig)","recordedAtMs":1700000000000}]
        """
        let partialStore = InMemoryPendingSubmissionStore()
        partialStore.setRawBytes(Data(partialEntry.utf8))

        // Unrelated valid entry saved/cleared must preserve the unreadable entry verbatim!
        let otherMultisig = Base58.encode(Data(repeating: 0x8a, count: 32))
        try partialStore.save(PendingSubmissionRecord(
            multisig: otherMultisig, index: "9", action: .reject, signer: chain.memberA,
            stage: .sending, signature: Base58.encode(Data(repeating: 0x2b, count: 64)),
            lastValidBlockHeight: 900, recordedAtMs: 1_700_000_000_000
        ))
        partialStore.clear(multisig: otherMultisig, index: "9", action: .reject, signer: chain.memberA)

        // Even with very high chain height, nil statuses must keep unreadable entry blocked (no expiry!).
        chain.setEpochHeights(primary: (999_999, 999_000), secondary: (999_999, 999_000))
        chain.setSignatureStatusOverride { _, _, _ in .null }

        let partialCtrl = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: partialStore,
            nowProvider: { 1_700_000_000_000 }
        )
        await partialCtrl.load()
        guard case .blocked(_, .pendingSubmissionUnreadable(_, let sigInBlock, _, let rawEntry, let isWhole)) = partialCtrl.phase else {
            return XCTFail("Expected unreadable block for missing lastValidBlockHeight, got \(partialCtrl.phase)")
        }
        XCTAssertEqual(sigInBlock, recoveredSig)
        XCTAssertNotNil(rawEntry)
        XCTAssertFalse(isWhole)

        // Re-check while status is nil on both endpoints stays blocked.
        await partialCtrl.retry()
        guard case .blocked(_, .pendingSubmissionUnreadable) = partialCtrl.phase else {
            return XCTFail("Re-check must stay blocked when signature status is undecided, got \(partialCtrl.phase)")
        }

        // Once both endpoints report failedOnChain for recoveredSig, re-check clears ONLY that entry and reloads ready!
        chain.setEpochHeights(primary: (700, 650), secondary: (700, 650))
        chain.setSignatureStatusOverride { _, s, _ in
            guard s == recoveredSig else { return .null }
            return .object([
                "slot": .uint64(699),
                "err": .string("InstructionError"),
                "confirmationStatus": .string("confirmed"),
            ])
        }
        await partialCtrl.retry()
        guard case .ready = partialCtrl.phase else {
            return XCTFail("Expected .ready after two-endpoint signature check settled unreadable entry, got \(partialCtrl.phase)")
        }
        XCTAssertNil(partialStore.currentRawBytes())

        // 3. Unwritable store aborts in confirmHold BEFORE wallet opens (zero wallet calls).
        let unwritableStore = InMemoryPendingSubmissionStore()
        unwritableStore.setFailWrites(true)
        let unwritableCtrl = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: unwritableStore,
            nowProvider: { 1_700_000_000_000 }
        )
        await unwritableCtrl.load()
        await unwritableCtrl.confirmHold()
        guard case .failed(_, let failWord, _, let failSig, _, _) = unwritableCtrl.phase else {
            return XCTFail("Expected Not sent on unwritable store, got \(unwritableCtrl.phase)")
        }
        XCTAssertEqual(failWord, "Not sent")
        XCTAssertNil(failSig)
        let walletCalls = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0, "Failed persistence check must abort before opening wallet")

        // 4. Post-sign write failure (2nd save = `.sending` fails) aborts BEFORE broadcast (zero sends).
        let failSecondSave = InMemoryPendingSubmissionStore()
        failSecondSave.setFailAfterWrites(1)
        let secondCtrl = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: failSecondSave,
            nowProvider: { 1_700_000_000_000 }
        )
        await secondCtrl.load()
        await secondCtrl.confirmHold()
        guard case .failed(_, let secondWord, _, _, _, _) = secondCtrl.phase else {
            return XCTFail("Expected Not sent on post-sign write failure, got \(secondCtrl.phase)")
        }
        XCTAssertEqual(secondWord, "Not sent")
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0, "Failed .sending save must never broadcast")
    }

    /// AND-13: Another member's pending execution is attributed to THAT member (`pendingSigner`),
    /// never shown as the connected member's own sending, unknown, expired, failed, or confirmed execution.
    @MainActor
    func testAnd13OtherMemberPendingExecutionAttributedToThatMemberNotConnectedSigner() async throws {
        let chain = try TwoEndpointChainStub(
            timeLockSec: 0,
            initialStatus: .approved,
            approveBothMembers: true,
            initialClockTimestamp: 1_700_000_000
        )
        chain.setClock(1_700_000_700)
        chain.setEpochHeights(primary: (700, 650), secondary: (700, 650))
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_700_000 }
        )
        let walletB = chain.makeWallet(walletName: "Solflare")
        let store = InMemoryPendingSubmissionStore()
        let sigA = Base58.encode(Data(repeating: 0x4e, count: 64))

        func seedMemberAExecution() throws {
            try store.save(PendingSubmissionRecord(
                multisig: chain.multisigPda,
                index: String(chain.txIndex),
                action: .execute,
                signer: chain.memberA,
                stage: .sending,
                signature: sigA,
                lastValidBlockHeight: 800,
                recordedAtMs: 1_700_000_690_000
            ))
        }

        // 1. Unknown status -> attributed to Member A ("Another member is executing").
        try seedMemberAExecution()
        chain.setSignatureStatusOverride { _, _, _ in .null }
        let ctrl = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: walletB,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_700_000 }
        )
        await ctrl.load()
        guard case .failed(_, let wordUnknown, let msgUnknown, let sigUnknown, let unsettledUnknown, let pendingUnknown) = ctrl.phase else {
            return XCTFail("Expected attributed other-member unknown failure, got \(ctrl.phase)")
        }
        XCTAssertEqual(wordUnknown, SignRules.otherMemberExecutionHeadline)
        XCTAssertTrue(msgUnknown.contains(KitTime.shortKey(chain.memberA)))
        XCTAssertEqual(sigUnknown, sigA)
        XCTAssertTrue(unsettledUnknown)
        XCTAssertEqual(pendingUnknown, chain.memberA)

        // 2. Expired on both endpoints -> attributed to Member A ("Another member's execution expired").
        chain.setEpochHeights(primary: (950, 900), secondary: (951, 901))
        await ctrl.retry()
        guard case .failed(_, let wordExp, let msgExp, _, let unsettledExp, let pendingExp) = ctrl.phase else {
            return XCTFail("Expected attributed other-member expired failure, got \(ctrl.phase)")
        }
        XCTAssertEqual(wordExp, SignRules.otherMemberExecutionExpiredHeadline)
        XCTAssertTrue(msgExp.contains(KitTime.shortKey(chain.memberA)))
        XCTAssertFalse(unsettledExp)
        XCTAssertEqual(pendingExp, chain.memberA)

        // 3. Failed on chain -> attributed to Member A ("Another member's execution failed").
        try seedMemberAExecution()
        chain.setEpochHeights(primary: (700, 650), secondary: (700, 650))
        chain.setSignatureStatusOverride { _, _, _ in
            .object([
                "slot": .uint64(702),
                "err": .string("InsufficientFunds"),
                "confirmationStatus": .string("confirmed"),
            ])
        }
        await ctrl.load()
        guard case .failed(_, let wordFail, let msgFail, _, let unsettledFail, let pendingFail) = ctrl.phase else {
            return XCTFail("Expected attributed other-member failed outcome, got \(ctrl.phase)")
        }
        XCTAssertEqual(wordFail, SignRules.otherMemberExecutionFailedHeadline)
        XCTAssertTrue(msgFail.contains(KitTime.shortKey(chain.memberA)))
        XCTAssertFalse(unsettledFail)
        XCTAssertEqual(pendingFail, chain.memberA)

        // 4. Landed on chain -> NEVER reported as Member B's `.done("Executed")`; clears record and reads chain state.
        try seedMemberAExecution()
        chain.setSignatureStatusOverride { _, _, _ in
            .object([
                "slot": .uint64(702),
                "err": .null,
                "confirmationStatus": .string("confirmed"),
            ])
        }
        await ctrl.load()
        if case .done = ctrl.phase {
            XCTFail("Another member's landed execution must never report .done for the connected member")
        }
        XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .execute, signer: chain.memberA))
        let walletCalls = await walletB.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0)
    }

    /// A real deeplink manager with a tight URL limit refuses the encoded link
    /// before opening the wallet. The raw transaction still fits.
    @MainActor
    func testDeeplinkWalletTooLargeGoesToContinueInWebAppState() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 0)
        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_000_000 }
        )
        let secrets = InMemoryWalletSecretStore()
        let meta = InMemoryWalletMetadataStore()
        let dapp = try WalletBoxCrypto.generateKeyPair()
        let peer = try WalletBoxCrypto.generateKeyPair()
        let shared = try WalletBoxCrypto.sharedSecret(peerPublicKey: peer.publicKey, mySecretKey: dapp.secretKey)

        // Seed connected Phantom session with a 500-character URL limit (below even a vote tx URL ~1,200 chars).
        let bundle = WalletSessionSecretBundle(
            dappSecretKeyB64: dapp.secretKey.base64EncodedString(),
            sharedSecretB64: shared.base64EncodedString(),
            sessionToken: "session-token-for-size-limit-test"
        )
        try secrets.save(try JSONEncoder().encode(bundle), forAccount: "wallet.session.active.v1")
        try meta.save(WalletMetadataSnapshot(
            activeSession: WalletDeeplinkSessionMetadata(
                wallet: .phantom,
                publicKey: chain.memberB,
                dappEncryptionPublicKeyB58: Base58.encode(dapp.publicKey),
                walletEncryptionPublicKeyB58: Base58.encode(peer.publicKey),
                connectedAtMs: 1_700_000_000_000
            )
        ))

        let opener = NoopOpenTracker()
        let manager = DeeplinkWalletManager(
            limits: WalletDeeplinkLimits(phantomMaxURLCharacters: 500, solflareMaxURLCharacters: 500),
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: secrets,
            metadataStore: meta,
            nowProvider: { 1_700_000_000_000 }
        )
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: manager,
            backend: backend,
            pendingSubmissionStore: InMemoryPendingSubmissionStore(),
            webHost: "app.opensquadron.com",
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .blocked(_, .linkTooLarge(let walletName, let urlLen, let limit, let webURL)) = controller.phase else {
            return XCTFail("Expected .linkTooLarge block, got \(controller.phase)")
        }
        XCTAssertEqual(walletName, "Phantom")
        XCTAssertGreaterThan(urlLen, limit)
        XCTAssertEqual(limit, 500)
        XCTAssertEqual(webURL.absoluteString, "https://app.opensquadron.com/s/\(chain.multisigPda)/proposals/\(chain.txIndex)")
        let notice = SignRules.handoffNotice(.linkTooLarge(walletName: walletName, byteLength: urlLen, limit: limit, webURL: webURL))
        XCTAssertTrue(notice.contains("encrypted wallet link is \(urlLen) bytes"))
        XCTAssertTrue(notice.contains("Nothing was sent"))
        XCTAssertTrue(notice.contains("same proposal"))
        XCTAssertEqual(SignRules.webProposalURL(host: "bad.example", multisig: chain.multisigPda, index: "3").host,
                       ShellRegistry.webHost)
        for index in ["0", "03", "3?token=ignored", "3/approve", "18446744073709551616"] {
            let invalid = SignRules.webProposalURL(multisig: chain.multisigPda, index: index)
            XCTAssertTrue(invalid.path.isEmpty)
            XCTAssertNil(invalid.query)
        }
        XCTAssertFalse(controller.canConfirmHold)
        XCTAssertEqual(opener.openCount, 0, "Oversized payload must never open Phantom")
    }

    func testSignBackendUsesClockAgreementForProposalAndTimeLockedExecute() async throws {
        let chain = try TwoEndpointChainStub(
            timeLockSec: 600,
            initialStatus: .approved,
            approveBothMembers: true,
            initialClockTimestamp: 1_700_000_000
        )
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_700_000 })

        // 1. Two honest endpoints 1 slot / 1 s apart (both orders) agree and yield the earlier timestamp.
        for (a, b) in [
            ((UInt64(1000), Int64(1_700_000_700)), (UInt64(1001), Int64(1_700_000_701))),
            ((UInt64(1001), Int64(1_700_000_701)), (UInt64(1000), Int64(1_700_000_700))),
        ] {
            chain.setClocks(primary: a, secondary: b)
            let outcome = try await backend.readProposal(multisig: chain.multisigPda, index: String(chain.txIndex))
            guard case .verified(let read) = outcome else {
                return XCTFail("Expected .verified when Clock differs within tolerance, got \(outcome)")
            }
            XCTAssertEqual(read.chainNowMs, 1_700_000_700_000)

            // Time-locked execute preparation also succeeds with Clock 1 slot / 1 s apart.
            let prepared = try await backend.prepareTransactionWithExpiry(
                action: .execute,
                read: read,
                member: chain.memberB
            )
            XCTAssertTrue(prepared.executeChecked)
        }

        // 2. Straddling time-lock release (1_700_000_600) refuses early execute because earlier timestamp wins.
        chain.setClocks(
            primary: (1000, 1_700_000_700),
            secondary: (1001, 1_700_000_701)
        )
        guard case .verified(let baseRead) = try await backend.readProposal(multisig: chain.multisigPda, index: String(chain.txIndex)) else {
            return XCTFail("Expected baseline verified read")
        }
        for (a, b) in [
            ((UInt64(1000), Int64(1_700_000_599)), (UInt64(1001), Int64(1_700_000_602))),
            ((UInt64(1001), Int64(1_700_000_602)), (UInt64(1000), Int64(1_700_000_599))),
        ] {
            chain.setClocks(primary: a, secondary: b)
            do {
                _ = try await backend.prepareTransactionWithExpiry(
                    action: .execute,
                    read: baseRead,
                    member: chain.memberB
                )
                XCTFail("Expected timeLockNotReleased when earlier endpoint is before release")
            } catch SignPrepareError.timeLockNotReleased(let releaseMs) {
                XCTAssertEqual(releaseMs, 1_700_000_600_000)
            }
        }

        // 3. Clock gap beyond tolerance (>150 slots or >150 s) stops both readProposal and execute with endpointMismatch.
        for (a, b) in [
            ((UInt64(1000), Int64(1_700_000_700)), (UInt64(1151), Int64(1_700_000_701))),
            ((UInt64(1000), Int64(1_700_000_700)), (UInt64(1001), Int64(1_700_000_851))),
        ] {
            chain.setClocks(primary: a, secondary: b)
            let readOutcome = try await backend.readProposal(multisig: chain.multisigPda, index: String(chain.txIndex))
            guard case .endpointMismatch(let endpoints) = readOutcome else {
                return XCTFail("Expected .endpointMismatch for excessive Clock gap, got \(readOutcome)")
            }
            XCTAssertEqual(endpoints, [chain.primaryEndpoint, chain.secondaryEndpoint])

            do {
                _ = try await backend.prepareTransactionWithExpiry(
                    action: .execute,
                    read: baseRead,
                    member: chain.memberB
                )
                XCTFail("Expected SignPrepareError.endpointMismatch for excessive Clock gap")
            } catch SignPrepareError.endpointMismatch(let endpoints) {
                XCTAssertEqual(endpoints, [chain.primaryEndpoint, chain.secondaryEndpoint])
            }
        }

        // 4. Non-Clock accounts stay strictly byte-for-byte even while Clock agrees.
        chain.setClocks(primary: (1000, 1_700_000_700), secondary: (1001, 1_700_000_701))
        chain.setCorruptSecondary(true)
        let txMismatch = try await backend.readProposal(multisig: chain.multisigPda, index: String(chain.txIndex))
        guard case .endpointMismatch = txMismatch else {
            return XCTFail("Expected .endpointMismatch when non-Clock account differs by 1 byte")
        }
    }
}

private final class NoopOpenTracker: WalletURLOpening, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var openCount = 0

    @MainActor func canOpenURL(_ url: URL) -> Bool { true }

    @MainActor func open(_ url: URL) async -> Bool {
        lock.withLock { openCount += 1 }
        return true
    }
}

private final class SettlementSequenceBox: @unchecked Sendable {
    private let lock = NSLock()
    private let items: [Settlement]
    private var cursor = 0

    init(_ items: [Settlement]) {
        self.items = items
    }

    func next() -> Settlement? {
        lock.withLock {
            guard cursor < items.count else { return items.last }
            defer { cursor += 1 }
            return items[cursor]
        }
    }
}
