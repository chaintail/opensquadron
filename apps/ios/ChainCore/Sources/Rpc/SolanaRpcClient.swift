import Foundation

public enum MainnetVerificationError: Error, Equatable, Sendable, LocalizedError {
    case wrongNetwork
    case unavailable

    public var errorDescription: String? {
        switch self {
        case .wrongNetwork: return "Both RPC providers must connect to Solana mainnet. Check your network settings."
        case .unavailable: return "Couldn’t verify Solana mainnet with two independent providers. Check your connection and try again."
        }
    }
}

private final class AtomicIdGenerator: @unchecked Sendable {
    private let lock = NSLock()
    private var current: UInt64 = 0

    func next() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        current += 1
        return current
    }
}

/// Direct Solana JSON-RPC client for iOS ChainCore.
///
/// Signing-path reads (`readVerified`, `getLookupTable`, `getLookupTables`) query two independent
/// HTTPS RPC providers and compare every account byte for byte without caching, redirects or
/// silent failover. Any disagreement throws `VerificationMismatchError` with no account payload.
public final class SolanaRpcClient: Sendable {
    private static let maxSafeSlot: UInt64 = 9_007_199_254_740_991
    private static let maxVerificationSlotGap: UInt64 = ClockAgreement.maxSlotGap
    private static let maxPacketBytes = 1232

    public let endpoint: String
    public let verificationEndpoint: String?
    public let defaultCommitment: Commitment

    private let primaryURL: URL
    private let secondaryURL: URL?
    private let transport: RpcTransport
    private let ids = AtomicIdGenerator()

    public init(
        endpoint: String,
        verificationEndpoint: String? = nil,
        transport: RpcTransport? = nil,
        defaultCommitment: Commitment = .confirmed
    ) throws {
        self.primaryURL = try Self.validateEndpointURL(endpoint)
        if let secondary = verificationEndpoint {
            self.secondaryURL = try Self.validateEndpointURL(secondary)
        } else {
            self.secondaryURL = nil
        }
        self.endpoint = endpoint
        self.verificationEndpoint = verificationEndpoint
        self.defaultCommitment = defaultCommitment
        if let provided = transport {
            self.transport = provided
        } else {
            self.transport = try URLSessionRpcTransport()
        }
    }

    public func getAccount(
        _ address: String,
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> RpcAccountInfo? {
        try validateAddress(address)
        let config = try requestOptions(commitment: commitment ?? defaultCommitment, minContextSlot: minContextSlot, base64: true)
        let result = try await call(url: primaryURL, method: "getAccountInfo", params: [.string(address), config])
        let (slot, value) = try parseContext(result, minContextSlot: minContextSlot)
        return try parseAccount(value, address: address, slot: slot)
    }

    /// Read-path convenience. Multiple chunks do not form a single atomic bank snapshot.
    public func getAccounts(
        _ addresses: [String],
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> [RpcAccountInfo?] {
        for addr in addresses {
            try validateAddress(addr)
        }
        if addresses.isEmpty { return [] }
        let config = try requestOptions(commitment: commitment ?? defaultCommitment, minContextSlot: minContextSlot, base64: true)
        var output: [RpcAccountInfo?] = []
        output.reserveCapacity(addresses.count)
        var offset = 0
        while offset < addresses.count {
            let end = min(offset + 100, addresses.count)
            let chunk = Array(addresses[offset..<end])
            let (_, batch) = try await fetchMultipleAccounts(url: primaryURL, addresses: chunk, config: config, minContextSlot: minContextSlot)
            output.append(contentsOf: batch)
            offset = end
        }
        return output
    }

    /// Signing-path read. Queries both independent endpoints for the entire batch and compares
    /// every account byte for byte. Disagreement throws `VerificationMismatchError` without retry
    /// and without returning account bytes.
    public func readVerified(
        _ addresses: [String],
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> VerifiedReadResult {
        try await checkedAccounts(
            addresses, commitment: commitment, minContextSlot: minContextSlot, market: false, programHeaders: false
        ).result
    }

    /// Byte equality alone does not mean a newly extended lookup index is
    /// active at both banks. Retain the older context for activation checks.
    func websiteAccounts(
        _ addresses: [String], minimum: UInt64
    ) async throws -> (result: VerifiedReadResult, oldestSlot: UInt64) {
        try await checkedAccounts(
            addresses, commitment: .confirmed, minContextSlot: minimum, market: false, programHeaders: false
        )
    }

    /// Query both sources concurrently to reduce the time between live pool observations.
    /// ProgramData header reads compare the upgrade slot and authority, never executable code.
    func swapAccounts(
        _ addresses: [String], minContextSlot: UInt64, programHeaders: Bool = false
    ) async throws -> VerifiedReadResult {
        try await checkedAccounts(
            addresses, commitment: .confirmed, minContextSlot: minContextSlot, market: true, programHeaders: programHeaders
        ).result
    }

    private func checkedAccounts(
        _ addresses: [String], commitment: Commitment?, minContextSlot: UInt64?,
        market: Bool, programHeaders: Bool
    ) async throws -> (result: VerifiedReadResult, oldestSlot: UInt64) {
        guard !addresses.isEmpty && addresses.count <= 100 else {
            throw RpcError.invalidArgument("Verification requires 1 to 100 accounts in one snapshot")
        }
        for addr in addresses {
            try validateAddress(addr)
        }
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }
        let effectiveCommitment = commitment ?? defaultCommitment
        guard effectiveCommitment == .confirmed || effectiveCommitment == .finalized else {
            throw RpcError.invalidArgument("Signing verification requires confirmed or finalized commitment")
        }

        var options = try requestOptionsDict(commitment: effectiveCommitment, minContextSlot: minContextSlot, base64: true)
        if programHeaders { options["dataSlice"] = .object(["offset": .int(0), "length": .int(45)]) }
        let config = JSONValue.object(options)
        async let primary = fetchMultipleAccounts(
            url: primaryURL,
            addresses: addresses,
            config: config,
            minContextSlot: minContextSlot
        )
        if !market { _ = try await primary }
        async let secondary = fetchMultipleAccounts(
            url: secondaryURL,
            addresses: addresses,
            config: config,
            minContextSlot: minContextSlot
        )
        let ((firstSlot, firstBatch), (secondSlot, secondBatch)) = try await (primary, secondary)

        var allMatch = true
        var digests: [VerifiedAccountDigest] = []
        digests.reserveCapacity(addresses.count)

        for i in 0..<addresses.count {
            let a = firstBatch[i]
            let b = secondBatch[i]
            if !sameAccount(a, b) {
                allMatch = false
            }
            let hash = try accountDigest(a)
            digests.append(VerifiedAccountDigest(address: addresses[i], dataHash: hash, slot: firstSlot))
        }

        let read = RpcVerifiedRead(
            accounts: digests,
            endpoints: [endpoint, verificationEndpoint],
            match: allMatch
        )
        guard allMatch else {
            throw VerificationMismatchError(read: read)
        }
        let gap = firstSlot >= secondSlot ? firstSlot - secondSlot : secondSlot - firstSlot
        guard gap <= Self.maxVerificationSlotGap else {
            throw RpcError.protocolViolation("Verification slot gap exceeds \(Self.maxVerificationSlotGap)")
        }
        return (VerifiedReadResult(accounts: firstBatch, read: read), min(firstSlot, secondSlot))
    }

    /// Reads the Clock sysvar from both independent endpoints under the Clock agreement rule
    /// (`clockAgreement` / `packages/solana/src/clock.ts`).
    ///
    /// Clock bytes change every slot so two honest endpoints rarely agree byte for byte;
    /// `readVerified` keeps byte-for-byte comparison for every account, while `readClock` applies
    /// the written tolerance rule for the Clock sysvar and returns the earlier clock.
    public func readClock(
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> RpcClockRead {
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }
        let effectiveCommitment = commitment ?? defaultCommitment
        guard effectiveCommitment == .confirmed || effectiveCommitment == .finalized else {
            throw RpcError.invalidArgument("Signing verification requires confirmed or finalized commitment")
        }

        let keys = [ClockAgreement.clockSysvar]
        let config = try requestOptions(commitment: effectiveCommitment, minContextSlot: minContextSlot, base64: true)
        let (firstSlot, firstBatch) = try await fetchMultipleAccounts(
            url: primaryURL,
            addresses: keys,
            config: config,
            minContextSlot: minContextSlot
        )
        let (secondSlot, secondBatch) = try await fetchMultipleAccounts(
            url: secondaryURL,
            addresses: keys,
            config: config,
            minContextSlot: minContextSlot
        )

        let gap = firstSlot >= secondSlot ? firstSlot - secondSlot : secondSlot - firstSlot
        guard gap <= Self.maxVerificationSlotGap else {
            throw RpcError.protocolViolation("Verification slot gap exceeds \(Self.maxVerificationSlotGap)")
        }

        let agreed = clockAgreement(firstBatch[0], secondBatch[0])
        return RpcClockRead(
            clock: agreed,
            read: RpcClockReadEvidence(
                match: agreed != nil,
                endpoints: [endpoint, verificationEndpoint],
                slots: [firstSlot, secondSlot]
            )
        )
    }

    /// Always verified across both endpoints before decoding.
    public func getLookupTable(
        _ address: String,
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> LookupTableAccount? {
        let verified = try await readVerified([address], commitment: commitment, minContextSlot: minContextSlot)
        guard let account = verified.accounts[0] else { return nil }
        return try LookupTables.decode(account)
    }

    /// Reads and decodes a batch of lookup tables in one two-endpoint verified snapshot.
    public func getLookupTables(
        _ addresses: [String],
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> [LookupTableAccount?] {
        if addresses.isEmpty { return [] }
        let verified = try await readVerified(addresses, commitment: commitment, minContextSlot: minContextSlot)
        return try verified.accounts.map { account in
            guard let account else { return nil }
            return try LookupTables.decode(account)
        }
    }

    public func getProgramAccounts(
        _ programId: String,
        filters: [ProgramAccountFilter] = [],
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> [RpcAccountInfo] {
        try await fetchProgramAccounts(
            at: primaryURL, programId: programId, filters: filters, commitment: commitment,
            minContextSlot: minContextSlot
        ).accounts
    }

    /// Some providers disable program scans. Preserve which listings succeeded,
    /// including their context slots even when both lists are empty.
    func spendingLimitListings(
        multisig: String, minContextSlot: UInt64
    ) async throws -> (ProgramListing?, ProgramListing?) {
        let other = try independentSecondary()
        let discriminator = try ByteCodec.hexDecode("0ac91ba0dac3de98")
        let filters: [ProgramAccountFilter] = [
            .memcmp(offset: 0, bytesB58: Base58.encode(discriminator)),
            .memcmp(offset: 8, bytesB58: multisig)
        ]
        async let first = try? fetchProgramAccounts(
            at: primaryURL, programId: SquadsPda.programId, filters: filters,
            commitment: .confirmed, minContextSlot: minContextSlot
        )
        async let second = try? fetchProgramAccounts(
            at: other, programId: SquadsPda.programId, filters: filters,
            commitment: .confirmed, minContextSlot: minContextSlot
        )
        let result = await (first, second)
        try Task.checkCancellation()
        return result
    }

    typealias ProgramListing = (slot: UInt64, accounts: [RpcAccountInfo])

    /// A missing or one-sided scan cannot prove that no keeper requests or
    /// competing proposals exist. Compare every result before filtering.
    func verifiedProgramListing(
        program: String, filters: [ProgramAccountFilter], minimum: UInt64
    ) async throws -> ProgramListing {
        let other = try independentSecondary()
        async let left = fetchProgramAccounts(
            at: primaryURL, programId: program, filters: filters, commitment: .confirmed, minContextSlot: minimum
        )
        async let right = fetchProgramAccounts(
            at: other, programId: program, filters: filters, commitment: .confirmed, minContextSlot: minimum
        )
        let (a,b) = try await (left, right)
        try Task.checkCancellation()
        let one = a.accounts.sorted { $0.address < $1.address }
        let two = b.accounts.sorted { $0.address < $1.address }
        let slot = max(a.slot, b.slot)
        guard slot - min(a.slot, b.slot) <= Self.maxVerificationSlotGap, one.count == two.count,
              zip(one, two).allSatisfy({ x, y in sameAccount(x, y) }),
              one.allSatisfy({ !$0.executable && $0.owner == program })
        else { throw RpcError.protocolViolation("Program listings differ between providers") }
        return (slot, one)
    }

    private func fetchProgramAccounts(
        at url: URL, programId: String, filters: [ProgramAccountFilter],
        commitment: Commitment?, minContextSlot: UInt64?
    ) async throws -> ProgramListing {
        try validateAddress(programId)
        var rpcFilters: [JSONValue] = []
        rpcFilters.reserveCapacity(filters.count)
        for filter in filters {
            switch filter {
            case .dataSize(let size):
                guard size <= Self.maxSafeSlot else {
                    throw RpcError.invalidArgument("dataSize exceeds safe range")
                }
                rpcFilters.append(.object(["dataSize": .uint64(size)]))
            case .memcmp(let offset, let bytesB58):
                guard offset <= Self.maxSafeSlot else {
                    throw RpcError.invalidArgument("memcmp offset exceeds safe range")
                }
                let decoded: Data
                do {
                    decoded = try Base58.decode(bytesB58)
                } catch {
                    throw RpcError.invalidArgument("Invalid memcmp base58 bytes")
                }
                guard decoded.count >= 1 && decoded.count <= 128 else {
                    throw RpcError.invalidArgument("memcmp byte length must be 1 to 128")
                }
                rpcFilters.append(.object([
                    "memcmp": .object([
                        "offset": .uint64(offset),
                        "bytes": .string(bytesB58),
                    ])
                ]))
            }
        }

        var configDict = try requestOptionsDict(commitment: commitment ?? defaultCommitment, minContextSlot: minContextSlot, base64: true)
        configDict["withContext"] = .bool(true)
        configDict["filters"] = .array(rpcFilters)

        let result = try await call(url: url, method: "getProgramAccounts", params: [.string(programId), .object(configDict)])
        let (slot, value) = try parseContext(result, minContextSlot: minContextSlot)
        guard let rows = value.arrayValue else {
            throw RpcError.protocolViolation("Expected array for getProgramAccounts value")
        }

        var seen = Set<String>()
        var accounts: [RpcAccountInfo] = []
        accounts.reserveCapacity(rows.count)
        for row in rows {
            guard let obj = row.objectValue,
                  let pubkey = obj["pubkey"]?.stringValue,
                  let accountVal = obj["account"]
            else {
                throw RpcError.protocolViolation("Malformed getProgramAccounts row")
            }
            try validateAddress(pubkey, asProtocolError: true)
            guard seen.insert(pubkey).inserted else {
                throw RpcError.protocolViolation("Duplicate program account \(pubkey)")
            }
            guard let info = try parseAccount(accountVal, address: pubkey, slot: slot) else {
                throw RpcError.protocolViolation("Null account inside getProgramAccounts")
            }
            guard info.owner == programId else {
                throw RpcError.protocolViolation("Program account owner does not match requested program")
            }
            accounts.append(info)
        }
        return (slot, accounts)
    }

    enum HistoryMethod: String {
        case getSignaturesForAddress, getTransaction
    }

    func historyPair(_ method: HistoryMethod, params: [JSONValue]) async throws -> (JSONValue, JSONValue) {
        let other = try independentSecondary()
        async let first = call(url: primaryURL, method: method.rawValue, params: params)
        async let second = call(url: other, method: method.rawValue, params: params)
        return try await (first, second)
    }

    public func getLatestBlockhash(
        commitment: Commitment? = nil,
        minContextSlot: UInt64? = nil
    ) async throws -> BlockhashInfo {
        try await fetchLatestBlockhash(url: primaryURL, commitment: commitment ?? defaultCommitment, minContextSlot: minContextSlot)
    }

    /// Reads `getEpochInfo` from the primary endpoint using exact integer parsing.
    public func getEpochInfo(commitment: Commitment? = nil) async throws -> RpcEpochInfo {
        let effective = commitment ?? defaultCommitment
        return try await fetchEpochInfo(url: primaryURL, commitment: effective)
    }

    /// Reads `(blockHeight, slot)` from both independent RPC endpoints (`getEpochInfo`, falling back
    /// to `getSlot` + `getBlockHeight` only on JSON-RPC `-32601`/`-32602`) and verifies plausibility
    /// and agreement. Requires confirmed or finalized commitment and distinct provider domains.
    public func readVerifiedHeights(
        commitment: Commitment? = nil,
        previousFirst: EndpointHeightReading? = nil,
        previousSecond: EndpointHeightReading? = nil,
        maxGap: UInt64 = BlockhashExpiry.maxSlotGap
    ) async throws -> AgreedHeightsDecision {
        let effective = commitment ?? defaultCommitment
        guard effective == .confirmed || effective == .finalized else {
            throw RpcError.invalidArgument("Verified block height requires confirmed or finalized commitment")
        }
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }

        let first = try await readEndpointHeight(url: primaryURL, endpoint: endpoint, commitment: effective)
        let second = try await readEndpointHeight(url: secondaryURL, endpoint: verificationEndpoint, commitment: effective)
        return BlockhashExpiry.evaluateAgreedHeights(
            first: first,
            second: second,
            previousFirst: previousFirst,
            previousSecond: previousSecond,
            maxGap: maxGap,
            commitment: effective
        )
    }

    /// Checks whether a blockhash has expired using plausible, mutually agreeing heights from both
    /// independent RPC endpoints. Returns `"unknown, ask again"` on any disagreement, error, or
    /// implausible reading (such as an endpoint returning the slot for `blockHeight`).
    public func checkBlockhashExpiry(
        lastValidBlockHeight: UInt64,
        commitment: Commitment? = nil,
        previousFirst: EndpointHeightReading? = nil,
        previousSecond: EndpointHeightReading? = nil,
        maxGap: UInt64 = BlockhashExpiry.maxSlotGap
    ) async throws -> (decision: BlockhashExpiryDecision, agreedReadings: (EndpointHeightReading, EndpointHeightReading)?) {
        let effective = commitment ?? defaultCommitment
        guard effective == .confirmed || effective == .finalized else {
            throw RpcError.invalidArgument("Blockhash expiry check requires confirmed or finalized commitment")
        }
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }

        let first = try await readEndpointHeight(url: primaryURL, endpoint: endpoint, commitment: effective)
        let second = try await readEndpointHeight(url: secondaryURL, endpoint: verificationEndpoint, commitment: effective)
        let agreed = BlockhashExpiry.evaluateAgreedHeights(
            first: first,
            second: second,
            previousFirst: previousFirst,
            previousSecond: previousSecond,
            maxGap: maxGap,
            commitment: effective
        )
        let agreedPair: (EndpointHeightReading, EndpointHeightReading)?
        if case .agreed(let a, let b, _, _, _) = agreed {
            agreedPair = (a, b)
        } else {
            agreedPair = nil
        }
        let decision = BlockhashExpiry.evaluateBlockhashExpiry(
            lastValidBlockHeight: lastValidBlockHeight,
            first: first,
            second: second,
            previousFirst: previousFirst,
            previousSecond: previousSecond,
            maxGap: maxGap,
            commitment: effective
        )
        return (decision, agreedPair)
    }

    /// Reads `getLatestBlockhash` from both independent RPC endpoints alongside verified heights
    /// (AND-07). Confirms the blockhash and protocol-valid `lastValidBlockHeight` across both
    /// providers before building any signing transaction.
    public func readVerifiedLatestBlockhash(commitment: Commitment? = nil) async throws -> VerifiedBlockhash {
        let effective = commitment ?? defaultCommitment
        guard effective == .confirmed || effective == .finalized else {
            throw RpcError.invalidArgument("Verified blockhash requires confirmed or finalized commitment")
        }
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }

        let heightsDecision = try await readVerifiedHeights(commitment: effective)
        guard case .agreed(let firstHeight, let secondHeight, _, let maxHeight, let endpoints) = heightsDecision else {
            if case .unknown(_, let detail, _) = heightsDecision {
                throw RpcError.protocolViolation("Could not verify current block height across both endpoints: \(detail)")
            }
            throw RpcError.protocolViolation("Could not verify current block height across both endpoints")
        }

        let primaryBlock = try await fetchLatestBlockhash(url: primaryURL, commitment: effective, minContextSlot: nil)
        let secondaryBlock = try await fetchLatestBlockhash(url: secondaryURL, commitment: effective, minContextSlot: nil)

        try BlockhashExpiry.validateEndpointBlockhash(label: "Primary", block: primaryBlock, heightReading: firstHeight)
        try BlockhashExpiry.validateEndpointBlockhash(label: "Secondary", block: secondaryBlock, heightReading: secondHeight)

        let slotGap = primaryBlock.slot >= secondaryBlock.slot
            ? primaryBlock.slot - secondaryBlock.slot
            : secondaryBlock.slot - primaryBlock.slot
        guard slotGap <= BlockhashExpiry.maxSlotGap else {
            throw RpcError.protocolViolation(
                "RPC blockhash context slots differ by more than \(BlockhashExpiry.maxSlotGap): \(primaryBlock.slot) vs \(secondaryBlock.slot)"
            )
        }
        let lastValidGap = primaryBlock.lastValidBlockHeight >= secondaryBlock.lastValidBlockHeight
            ? primaryBlock.lastValidBlockHeight - secondaryBlock.lastValidBlockHeight
            : secondaryBlock.lastValidBlockHeight - primaryBlock.lastValidBlockHeight
        guard lastValidGap <= BlockhashExpiry.maxSlotGap else {
            throw RpcError.protocolViolation(
                "RPC lastValidBlockHeight values differ by more than \(BlockhashExpiry.maxSlotGap): \(primaryBlock.lastValidBlockHeight) vs \(secondaryBlock.lastValidBlockHeight)"
            )
        }

        let (earlier, later) = primaryBlock.slot <= secondaryBlock.slot
            ? (primaryBlock, secondaryBlock)
            : (secondaryBlock, primaryBlock)
        let deltaSlot = Int64(later.slot) - Int64(earlier.slot)
        let deltaLastValid = Int64(later.lastValidBlockHeight) - Int64(earlier.lastValidBlockHeight)
        let jitter = Int64(BlockhashExpiry.blockhashHeightJitter)
        guard deltaLastValid >= -jitter && deltaLastValid <= deltaSlot + jitter else {
            throw RpcError.protocolViolation(
                "RPC lastValidBlockHeight progression (\(deltaLastValid)) is inconsistent with slot gap (\(deltaSlot))"
            )
        }

        let minRemainingValid = maxHeight + BlockhashExpiry.protocolBlockhashValidityBlocks - BlockhashExpiry.blockhashRemainingTolerance

        if primaryBlock.blockhash == secondaryBlock.blockhash {
            guard primaryBlock.lastValidBlockHeight == secondaryBlock.lastValidBlockHeight else {
                throw RpcError.protocolViolation(
                    "RPC endpoints disagree on lastValidBlockHeight for blockhash \(primaryBlock.blockhash): \(primaryBlock.lastValidBlockHeight) vs \(secondaryBlock.lastValidBlockHeight)"
                )
            }
            guard primaryBlock.lastValidBlockHeight >= minRemainingValid else {
                throw RpcError.protocolViolation(
                    "Agreed lastValidBlockHeight \(primaryBlock.lastValidBlockHeight) is outside protocol validity window for current height \(maxHeight)"
                )
            }
            return VerifiedBlockhash(
                blockhash: primaryBlock.blockhash,
                lastValidBlockHeight: primaryBlock.lastValidBlockHeight,
                primarySlot: primaryBlock.slot,
                secondarySlot: secondaryBlock.slot,
                endpoints: endpoints
            )
        }

        if primaryBlock.lastValidBlockHeight >= minRemainingValid,
           try await fetchBlockhashValid(
               url: secondaryURL,
               blockhash: primaryBlock.blockhash,
               verifiedSlot: secondHeight.slot,
               commitment: effective
           )
        {
            let agreedLastValid = max(
                primaryBlock.lastValidBlockHeight,
                maxHeight + BlockhashExpiry.protocolBlockhashValidityBlocks
            )
            return VerifiedBlockhash(
                blockhash: primaryBlock.blockhash,
                lastValidBlockHeight: agreedLastValid,
                primarySlot: primaryBlock.slot,
                secondarySlot: secondaryBlock.slot,
                endpoints: endpoints
            )
        }

        if secondaryBlock.lastValidBlockHeight >= minRemainingValid,
           try await fetchBlockhashValid(
               url: primaryURL,
               blockhash: secondaryBlock.blockhash,
               verifiedSlot: firstHeight.slot,
               commitment: effective
           )
        {
            let agreedLastValid = max(
                secondaryBlock.lastValidBlockHeight,
                maxHeight + BlockhashExpiry.protocolBlockhashValidityBlocks
            )
            return VerifiedBlockhash(
                blockhash: secondaryBlock.blockhash,
                lastValidBlockHeight: agreedLastValid,
                primarySlot: primaryBlock.slot,
                secondarySlot: secondaryBlock.slot,
                endpoints: endpoints
            )
        }

        throw RpcError.protocolViolation(
            "RPC endpoints disagree on recent blockhash (\(primaryBlock.blockhash) vs \(secondaryBlock.blockhash))"
        )
    }

    /// Reads `getSignatureStatuses` for one signature from both independent RPC endpoints (AND-07).
    public func readVerifiedSignatureStatus(_ signature: String) async throws -> VerifiedSignatureStatusPair {
        do {
            try Base58.decodeSignature(signature)
        } catch {
            throw RpcError.invalidArgument("Invalid Solana signature: \(signature)")
        }
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }
        let first = try await fetchSignatureStatuses(url: primaryURL, signatures: [signature]).first ?? nil
        let second = try await fetchSignatureStatuses(url: secondaryURL, signatures: [signature]).first ?? nil
        return VerifiedSignatureStatusPair(
            primary: first,
            secondary: second,
            endpoints: [endpoint, verificationEndpoint]
        )
    }

    /// Reads `getSignatureStatuses` for one signature from both independent RPC endpoints, capturing
    /// each endpoint's non-cancellation outcome independently so callers can observe a single-side
    /// confirmation or failure even if the other endpoint has a transient transport error.
    public func readSignatureStatusPerEndpoint(
        _ signature: String
    ) async throws -> (
        primary: Result<RpcSignatureStatus?, Error>,
        secondary: Result<RpcSignatureStatus?, Error>,
        endpoints: [String]
    ) {
        do {
            try Base58.decodeSignature(signature)
        } catch {
            throw RpcError.invalidArgument("Invalid Solana signature: \(signature)")
        }
        guard let secondaryURL, let verificationEndpoint else {
            throw RpcError.missingVerificationEndpoint
        }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }

        let primaryResult: Result<RpcSignatureStatus?, Error>
        do {
            primaryResult = .success(try await fetchSignatureStatuses(url: primaryURL, signatures: [signature]).first ?? nil)
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch {
            primaryResult = .failure(error)
        }

        try Task.checkCancellation()

        let secondaryResult: Result<RpcSignatureStatus?, Error>
        do {
            secondaryResult = .success(try await fetchSignatureStatuses(url: secondaryURL, signatures: [signature]).first ?? nil)
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch {
            secondaryResult = .failure(error)
        }

        return (primaryResult, secondaryResult, [endpoint, verificationEndpoint])
    }

    public func simulate(
        txB64: String,
        options: SimulateOptions
    ) async throws -> RpcSimulationResult {
        try await simulate(at: primaryURL, txB64: txB64, options: options, minContextSlot: nil)
    }

    private func independentSecondary() throws -> URL {
        guard let secondaryURL else { throw RpcError.missingVerificationEndpoint }
        let domain = try Self.providerDomain(primaryURL)
        guard try Self.providerDomain(secondaryURL) != domain else {
            throw RpcError.sameProviderDomain(domain)
        }
        return secondaryURL
    }

    /// Recheck both selected providers on each signing boundary. Two providers
    /// agreeing with one another is insufficient if both serve the wrong cluster.
    public func verifyMainnet() async throws {
        try Task.checkCancellation()
        let genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
        do {
            let secondary = try independentSecondary()
            async let first = call(url: primaryURL, method: "getGenesisHash", params: [])
            async let second = call(url: secondary, method: "getGenesisHash", params: [])
            let (a, b) = try await (first, second)
            try Task.checkCancellation()
            guard let one = a.stringValue, let two = b.stringValue else {
                throw MainnetVerificationError.unavailable
            }
            guard one == genesis, two == genesis else { throw MainnetVerificationError.wrongNetwork }
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as MainnetVerificationError {
            throw error
        } catch {
            try Task.checkCancellation()
            throw MainnetVerificationError.unavailable
        }
    }

    /// A site blockhash never becomes the proposal's blockhash. Requiring both
    /// providers to still accept it bounds the age of the original request.
    func verifyWebsiteBlockhash(_ hash: String, slot: UInt64) async throws {
        do {
            guard try await bothAcceptBlockhash(hash, slot: slot) else { throw WebsiteRequestError.expired }
        } catch {
            try Task.checkCancellation()
            throw WebsiteRequestError.expired
        }
    }

    /// A block can leave the confirmed fork before its advertised height.
    /// Confirm the exact hash at the end of review, including a wallet return.
    func bothAcceptBlockhash(_ hash: String, slot: UInt64) async throws -> Bool {
        try Task.checkCancellation()
        let secondary = try independentSecondary()
        async let a = fetchBlockhashValid(url: primaryURL, blockhash: hash, verifiedSlot: slot, commitment: .confirmed)
        async let b = fetchBlockhashValid(url: secondary, blockhash: hash, verifiedSlot: slot, commitment: .confirmed)
        let (first, second) = try await (a, b)
        return first && second
    }

    /// The caller validates both simulated effects against its reviewed instructions.
    /// A newly created proposal's timestamp may legitimately differ across slots.
    func simulatePair(
        transaction: UnsignedTransaction, accounts: [String], minContextSlot: UInt64
    ) async throws -> (RpcSimulationResult, RpcSimulationResult) {
        let secondary = try independentSecondary()
        let options = SimulateOptions(
            sigVerify: false, replaceRecentBlockhash: false, accounts: accounts, commitment: .confirmed
        )
        async let first = simulate(at: primaryURL, txB64: transaction.wireB64, options: options, minContextSlot: minContextSlot)
        async let second = simulate(at: secondary, txB64: transaction.wireB64, options: options, minContextSlot: minContextSlot)
        let (a, b) = try await (first, second)
        guard a.err == nil, b.err == nil, a.accounts != nil, b.accounts != nil,
              max(a.slot, b.slot) - min(a.slot, b.slot) <= Self.maxVerificationSlotGap
        else { throw RpcError.protocolViolation("Both providers must simulate the exact transaction successfully.") }
        return (a, b)
    }

    func verifiedFee(for transaction: UnsignedTransaction, minContextSlot: UInt64) async throws -> UInt64 {
        let secondary = try independentSecondary()
        let message = try ByteCodec.hexDecode(transaction.messageHex).base64EncodedString()
        let config = try requestOptions(commitment: .confirmed, minContextSlot: minContextSlot, base64: false)
        let params: [JSONValue] = [.string(message), config]
        async let first = call(url: primaryURL, method: "getFeeForMessage", params: params)
        async let second = call(url: secondary, method: "getFeeForMessage", params: params)
        let (a, b) = try await (first, second)
        let (slotA, feeA) = try parseContext(a, minContextSlot: minContextSlot)
        let (slotB, feeB) = try parseContext(b, minContextSlot: minContextSlot)
        guard max(slotA, slotB) - min(slotA, slotB) <= Self.maxVerificationSlotGap,
              let fee = try UInt64(parseU64(feeA)), try String(fee) == parseU64(feeB)
        else { throw RpcError.protocolViolation("The transaction fee could not be verified.") }
        return fee
    }

    func verifiedRent(byteCount: Int) async throws -> UInt64 {
        let secondary = try independentSecondary()
        guard byteCount >= 0 else { throw RpcError.invalidArgument("Invalid account length.") }
        let params: [JSONValue] = [.int(byteCount), .object(["commitment": .string("confirmed")])]
        async let first = call(url: primaryURL, method: "getMinimumBalanceForRentExemption", params: params)
        async let second = call(url: secondary, method: "getMinimumBalanceForRentExemption", params: params)
        let (a, b) = try await (first, second)
        guard let rent = try UInt64(parseU64(a)), rent > 0, try String(rent) == parseU64(b) else {
            throw RpcError.protocolViolation("The account reserve could not be verified.")
        }
        return rent
    }

    private func simulate(
        at url: URL, txB64: String, options: SimulateOptions, minContextSlot: UInt64?
    ) async throws -> RpcSimulationResult {
        guard !(options.sigVerify && options.replaceRecentBlockhash) else {
            throw RpcError.invalidArgument("Signature verification cannot replace the recent blockhash")
        }
        try validateTransactionB64(txB64)
        if let requested = options.accounts {
            guard requested.count <= 100 else {
                throw RpcError.invalidArgument("Simulation supports at most 100 post-state accounts")
            }
            for addr in requested {
                try validateAddress(addr)
            }
        }

        var config = try requestOptionsDict(
            commitment: options.commitment ?? defaultCommitment, minContextSlot: minContextSlot, base64: true
        )
        config["sigVerify"] = .bool(options.sigVerify)
        config["replaceRecentBlockhash"] = .bool(options.replaceRecentBlockhash)
        if let requested = options.accounts {
            config["accounts"] = .object([
                "encoding": .string("base64"),
                "addresses": .array(requested.map { .string($0) }),
            ])
        }

        let result = try await call(url: url, method: "simulateTransaction", params: [.string(txB64), .object(config)])
        let (slot, value) = try parseContext(result, minContextSlot: minContextSlot)
        guard let obj = value.objectValue,
              let errVal = obj["err"],
              let logsVal = obj["logs"]
        else {
            throw RpcError.protocolViolation("Missing simulateTransaction fields")
        }

        let errString: String? = (errVal == .null) ? nil : StrictJSON.stringify(errVal, sortedKeys: true)
        let logs: [String]
        if logsVal == .null {
            logs = []
        } else if let arr = logsVal.arrayValue {
            logs = try arr.map { item in
                guard let text = item.stringValue else {
                    throw RpcError.protocolViolation("Expected string in simulation logs")
                }
                return text
            }
        } else {
            throw RpcError.protocolViolation("Invalid simulation logs field")
        }

        var unitsConsumed: UInt64? = nil
        if let unitsVal = obj["unitsConsumed"], unitsVal != .null {
            unitsConsumed = try parseNatural(unitsVal)
        }

        var postAccounts: [RpcAccountInfo?]? = nil
        if let accountsVal = obj["accounts"], accountsVal != .null {
            guard let requested = options.accounts,
                  let rows = accountsVal.arrayValue,
                  rows.count == requested.count
            else {
                throw RpcError.protocolViolation("Simulation post-account count differs")
            }
            var parsed: [RpcAccountInfo?] = []
            parsed.reserveCapacity(rows.count)
            for (i, row) in rows.enumerated() {
                parsed.append(try parseAccount(row, address: requested[i], slot: slot))
            }
            postAccounts = parsed
        }

        return RpcSimulationResult(
            err: errString,
            logs: logs,
            unitsConsumed: unitsConsumed,
            accounts: postAccounts,
            slot: slot
        )
    }

    public func send(
        txB64: String,
        options: SendOptions = SendOptions()
    ) async throws -> String {
        try await send(url: primaryURL, txB64: txB64, options: options)
    }

    /// Sends signed transaction bytes to the configured secondary (verification) endpoint, or
    /// returns `nil` when no verification endpoint is configured.
    public func sendToSecondary(
        txB64: String,
        options: SendOptions = SendOptions()
    ) async throws -> String? {
        guard let secondaryURL else { return nil }
        let primaryDomain = try Self.providerDomain(primaryURL)
        let secondaryDomain = try Self.providerDomain(secondaryURL)
        guard primaryDomain != secondaryDomain else {
            throw RpcError.sameProviderDomain(primaryDomain)
        }
        return try await send(url: secondaryURL, txB64: txB64, options: options)
    }

    private func send(
        url: URL,
        txB64: String,
        options: SendOptions
    ) async throws -> String {
        try validateTransactionB64(txB64)
        var config: [String: JSONValue] = [
            "encoding": .string("base64"),
            "preflightCommitment": .string(defaultCommitment.rawValue),
        ]
        if let skip = options.skipPreflight {
            config["skipPreflight"] = .bool(skip)
        }
        if let retries = options.maxRetries {
            guard retries <= Self.maxSafeSlot else {
                throw RpcError.invalidArgument("maxRetries exceeds safe range")
            }
            config["maxRetries"] = .uint64(retries)
        }
        if let minSlot = options.minContextSlot {
            guard minSlot <= Self.maxSafeSlot else {
                throw RpcError.invalidArgument("minContextSlot exceeds safe range")
            }
            config["minContextSlot"] = .uint64(minSlot)
        }

        let result = try await call(url: url, method: "sendTransaction", params: [.string(txB64), .object(config)])
        guard let signature = result.stringValue else {
            throw RpcError.protocolViolation("Expected signature string from sendTransaction")
        }
        do {
            try Base58.decodeSignature(signature)
        } catch {
            throw RpcError.protocolViolation("Invalid transaction signature returned by RPC")
        }
        return signature
    }

    public func getSignatureStatuses(_ signatures: [String]) async throws -> [RpcSignatureStatus?] {
        for sig in signatures {
            do {
                try Base58.decodeSignature(sig)
            } catch {
                throw RpcError.invalidArgument("Invalid Solana signature: \(sig)")
            }
        }
        if signatures.isEmpty { return [] }
        return try await fetchSignatureStatuses(url: primaryURL, signatures: signatures)
    }

    // MARK: - Internal RPC Protocol Helpers

    private func fetchLatestBlockhash(
        url: URL,
        commitment: Commitment,
        minContextSlot: UInt64?
    ) async throws -> BlockhashInfo {
        let config = try requestOptions(commitment: commitment, minContextSlot: minContextSlot, base64: false)
        let result = try await call(url: url, method: "getLatestBlockhash", params: [config])
        let (slot, value) = try parseContext(result, minContextSlot: minContextSlot)
        guard let obj = value.objectValue,
              let hash = obj["blockhash"]?.stringValue,
              let heightVal = obj["lastValidBlockHeight"]
        else {
            throw RpcError.protocolViolation("Missing blockhash fields")
        }
        try validateAddress(hash, asProtocolError: true)
        let lastValid = try parseNatural(heightVal)
        return BlockhashInfo(blockhash: hash, lastValidBlockHeight: lastValid, slot: slot)
    }

    private func fetchEpochInfo(url: URL, commitment: Commitment) async throws -> RpcEpochInfo {
        let config = try requestOptions(commitment: commitment, minContextSlot: nil, base64: false)
        let result = try await call(url: url, method: "getEpochInfo", params: [config])
        return try BlockhashExpiry.parseEpochInfo(result)
    }

    private func fetchSlot(url: URL, commitment: Commitment) async throws -> UInt64 {
        let config = try requestOptions(commitment: commitment, minContextSlot: nil, base64: false)
        let result = try await call(url: url, method: "getSlot", params: [config])
        return try parseNatural(result)
    }

    private func fetchBlockHeight(url: URL, commitment: Commitment) async throws -> UInt64 {
        let config = try requestOptions(commitment: commitment, minContextSlot: nil, base64: false)
        let result = try await call(url: url, method: "getBlockHeight", params: [config])
        return try parseNatural(result)
    }

    private func readEndpointHeight(
        url: URL,
        endpoint: String,
        commitment: Commitment
    ) async throws -> EndpointHeightReading? {
        do {
            let info = try await fetchEpochInfo(url: url, commitment: commitment)
            return EndpointHeightReading(
                endpoint: endpoint,
                blockHeight: info.blockHeight,
                slot: info.absoluteSlot,
                source: .epochInfo,
                epoch: info.epoch,
                slotIndex: info.slotIndex,
                slotsInEpoch: info.slotsInEpoch
            )
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch let err as RpcError {
            guard case .rpcResponse(let code, _) = err, code == -32601 || code == -32602 else {
                return nil
            }
            // Fall back to getSlot + getBlockHeight only when getEpochInfo is unsupported (-32601/-32602).
            // Query slot first so an endpoint returning slot as blockHeight yields blockHeight >= slot and fails plausibility.
            do {
                let slot = try await fetchSlot(url: url, commitment: commitment)
                let height = try await fetchBlockHeight(url: url, commitment: commitment)
                return EndpointHeightReading(
                    endpoint: endpoint,
                    blockHeight: height,
                    slot: slot,
                    source: .blockHeight
                )
            } catch let cancelled as CancellationError {
                throw cancelled
            } catch {
                return nil
            }
        } catch {
            return nil
        }
    }

    private func fetchBlockhashValid(
        url: URL,
        blockhash: String,
        verifiedSlot: UInt64,
        commitment: Commitment
    ) async throws -> Bool {
        try validateAddress(blockhash)
        let config = try requestOptions(commitment: commitment, minContextSlot: nil, base64: false)
        let result = try await call(url: url, method: "isBlockhashValid", params: [.string(blockhash), config])
        let (slot, value) = try parseContext(result, minContextSlot: nil)
        let slotLag: UInt64 = verifiedSlot > slot ? verifiedSlot - slot : 0
        let slotAdvance: UInt64 = slot > verifiedSlot ? slot - verifiedSlot : 0
        guard slotLag <= BlockhashExpiry.nonAtomicSlotJitter && slotAdvance <= BlockhashExpiry.maxSlotGap else {
            throw RpcError.protocolViolation(
                "isBlockhashValid context slot \(slot) is outside verified slot window \(verifiedSlot)"
            )
        }
        guard let isValid = value.boolValue else {
            throw RpcError.protocolViolation("Expected boolean value from isBlockhashValid")
        }
        return isValid
    }

    private func fetchSignatureStatuses(url: URL, signatures: [String]) async throws -> [RpcSignatureStatus?] {
        var output: [RpcSignatureStatus?] = []
        output.reserveCapacity(signatures.count)
        var offset = 0
        while offset < signatures.count {
            let end = min(offset + 256, signatures.count)
            let chunk = Array(signatures[offset..<end])
            let result = try await call(
                url: url,
                method: "getSignatureStatuses",
                params: [
                    .array(chunk.map { .string($0) }),
                    .object(["searchTransactionHistory": .bool(true)]),
                ]
            )
            let (_, value) = try parseContext(result, minContextSlot: nil)
            guard let rows = value.arrayValue, rows.count == chunk.count else {
                throw RpcError.protocolViolation("Signature status count differs")
            }
            for (i, row) in rows.enumerated() {
                if row == .null {
                    output.append(nil)
                    continue
                }
                guard let obj = row.objectValue,
                      let slotVal = obj["slot"],
                      let errVal = obj["err"],
                      let statusVal = obj["confirmationStatus"]
                else {
                    throw RpcError.protocolViolation("Malformed signature status entry")
                }
                let slot = try parseNatural(slotVal)
                let errString: String? = (errVal == .null) ? nil : StrictJSON.stringify(errVal, sortedKeys: true)
                let status: Commitment?
                if statusVal == .null {
                    status = nil
                } else if let text = statusVal.stringValue, let parsed = Commitment(rawValue: text) {
                    status = parsed
                } else {
                    throw RpcError.protocolViolation("Invalid confirmationStatus value")
                }
                output.append(RpcSignatureStatus(
                    signature: chunk[i],
                    slot: slot,
                    confirmationStatus: status,
                    err: errString
                ))
            }
            offset = end
        }
        return output
    }

    private func call(url: URL, method: String, params: [JSONValue]) async throws -> JSONValue {
        let id = ids.next()
        let requestObject: JSONValue = .object([
            "jsonrpc": .string("2.0"),
            "id": .uint64(id),
            "method": .string(method),
            "params": .array(params),
        ])
        let requestData = StrictJSON.encodeData(requestObject, sortedKeys: false)
        let responseData = try await transport.post(endpoint: url, body: requestData)

        let parsed: JSONValue
        do {
            parsed = try StrictJSON.parse(responseData)
        } catch {
            throw RpcError.protocolViolation("Invalid RPC JSON")
        }
        guard let reply = parsed.objectValue else {
            throw RpcError.protocolViolation("Expected JSON-RPC response object")
        }
        guard reply["jsonrpc"] == .string("2.0"),
              let replyId = reply["id"],
              replyId == .number(String(id))
        else {
            throw RpcError.protocolViolation("RPC envelope does not match request")
        }

        let hasResult = reply["result"] != nil
        let hasError = reply["error"] != nil
        guard hasResult != hasError else {
            throw RpcError.protocolViolation("RPC must return exactly one of result or error")
        }

        if let errorVal = reply["error"] {
            guard let errObj = errorVal.objectValue,
                  let message = errObj["message"]?.stringValue,
                  let codeLexeme = errObj["code"]?.numberLexeme,
                  let code = Int64(codeLexeme)
            else {
                throw RpcError.protocolViolation("Malformed JSON-RPC error object")
            }
            throw RpcError.rpcResponse(code: code, message: message)
        }

        guard let result = reply["result"] else {
            throw RpcError.protocolViolation("Missing JSON-RPC result")
        }
        return result
    }

    private func fetchMultipleAccounts(
        url: URL,
        addresses: [String],
        config: JSONValue,
        minContextSlot: UInt64?
    ) async throws -> (UInt64, [RpcAccountInfo?]) {
        let result = try await call(
            url: url,
            method: "getMultipleAccounts",
            params: [.array(addresses.map { .string($0) }), config]
        )
        let (slot, value) = try parseContext(result, minContextSlot: minContextSlot)
        guard let rows = value.arrayValue, rows.count == addresses.count else {
            throw RpcError.protocolViolation("Account count differs")
        }
        var accounts: [RpcAccountInfo?] = []
        accounts.reserveCapacity(rows.count)
        for (i, row) in rows.enumerated() {
            accounts.append(try parseAccount(row, address: addresses[i], slot: slot))
        }
        return (slot, accounts)
    }

    private func requestOptionsDict(
        commitment: Commitment,
        minContextSlot: UInt64?,
        base64: Bool
    ) throws -> [String: JSONValue] {
        var dict: [String: JSONValue] = ["commitment": .string(commitment.rawValue)]
        if base64 {
            dict["encoding"] = .string("base64")
        }
        if let minSlot = minContextSlot {
            guard minSlot <= Self.maxSafeSlot else {
                throw RpcError.invalidArgument("minContextSlot exceeds safe range")
            }
            dict["minContextSlot"] = .uint64(minSlot)
        }
        return dict
    }

    private func requestOptions(
        commitment: Commitment,
        minContextSlot: UInt64?,
        base64: Bool
    ) throws -> JSONValue {
        .object(try requestOptionsDict(commitment: commitment, minContextSlot: minContextSlot, base64: base64))
    }

    private func parseContext(_ result: JSONValue, minContextSlot: UInt64?) throws -> (UInt64, JSONValue) {
        guard let obj = result.objectValue,
              let ctx = obj["context"]?.objectValue,
              let slotVal = ctx["slot"],
              let value = obj["value"]
        else {
            throw RpcError.protocolViolation("Missing RPC context envelope")
        }
        let slot = try parseNatural(slotVal)
        if let minSlot = minContextSlot, slot < minSlot {
            throw RpcError.protocolViolation("RPC context slot precedes minContextSlot")
        }
        return (slot, value)
    }

    private func parseAccount(_ value: JSONValue, address: String, slot: UInt64) throws -> RpcAccountInfo? {
        if value == .null { return nil }
        guard let obj = value.objectValue,
              let dataArr = obj["data"]?.arrayValue,
              dataArr.count == 2,
              let dataB64 = dataArr[0].stringValue,
              dataArr[1] == .string("base64"),
              let owner = obj["owner"]?.stringValue,
              let lamportsVal = obj["lamports"],
              let executable = obj["executable"]?.boolValue
        else {
            throw RpcError.protocolViolation("Malformed RPC account object")
        }

        try validateAddress(owner, asProtocolError: true)
        let lamports = try parseU64(lamportsVal)
        do {
            _ = try ByteCodec.decodeCanonicalBase64(dataB64)
        } catch {
            throw RpcError.protocolViolation("Invalid base64 account data")
        }

        return RpcAccountInfo(
            address: address,
            owner: owner,
            lamports: lamports,
            executable: executable,
            dataB64: dataB64,
            slot: slot
        )
    }

    func sameAccount(_ a: RpcAccountInfo?, _ b: RpcAccountInfo?) -> Bool {
        switch (a, b) {
        case (nil, nil):
            return true
        case let (lhs?, rhs?):
            return lhs.address == rhs.address
                && lhs.owner == rhs.owner
                && lhs.lamports == rhs.lamports
                && lhs.executable == rhs.executable
                && lhs.dataB64 == rhs.dataB64
        default:
            return false
        }
    }

    private func accountDigest(_ account: RpcAccountInfo?) throws -> String {
        var tagged = Data()
        if let account {
            let bytes = try account.decodedData()
            tagged.reserveCapacity(bytes.count + 1)
            tagged.append(1)
            tagged.append(bytes)
        } else {
            tagged.append(0)
        }
        return ByteCodec.sha256Hex(tagged)
    }

    private func parseNatural(_ value: JSONValue) throws -> UInt64 {
        guard let lexeme = value.numberLexeme,
              ByteCodec.isValidU64(lexeme),
              let number = UInt64(lexeme),
              number <= Self.maxSafeSlot
        else {
            throw RpcError.protocolViolation("Expected non-negative safe integer")
        }
        return number
    }

    private func parseU64(_ value: JSONValue) throws -> String {
        let lexeme: String
        switch value {
        case .number(let raw):
            lexeme = raw
        default:
            throw RpcError.protocolViolation("Expected JSON u64 integer")
        }
        guard ByteCodec.isValidU64(lexeme) else {
            throw RpcError.protocolViolation("Invalid u64 integer value")
        }
        return lexeme
    }

    private func validateAddress(_ address: String, asProtocolError: Bool = false) throws {
        do {
            try Base58.decodePublicKey(address)
        } catch {
            if asProtocolError {
                throw RpcError.protocolViolation("Invalid public key from RPC")
            }
            throw RpcError.invalidArgument("Invalid Solana public key: \(address)")
        }
    }

    private func validateTransactionB64(_ txB64: String) throws {
        let raw: Data
        do {
            raw = try ByteCodec.decodeCanonicalBase64(txB64)
        } catch {
            throw RpcError.invalidArgument("Invalid canonical base64 transaction")
        }
        guard raw.count >= 1 && raw.count <= Self.maxPacketBytes else {
            throw RpcError.invalidArgument("Transaction must contain 1 to \(Self.maxPacketBytes) bytes")
        }
    }

    private static func validateEndpointURL(_ raw: String) throws -> URL {
        guard let components = URLComponents(string: raw),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              components.fragment == nil,
              let url = components.url,
              url.host != nil
        else {
            throw RpcError.invalidEndpoint("RPC endpoints require HTTPS without user info or fragments")
        }
        _ = try providerDomain(url)
        return url
    }

    /// Conservative provider-domain extraction: DNS hostnames only (no IP literals), grouped by
    /// the trailing two DNS labels so subdomains or multi-part suffixes cannot masquerade as independent providers.
    public static func providerDomain(_ url: URL) throws -> String {
        guard var host = url.host?.lowercased(), !host.isEmpty else {
            throw RpcError.invalidEndpoint("Missing RPC host")
        }
        if host.hasSuffix(".") {
            host.removeLast()
        }
        guard host.count <= 253,
              !host.contains(":"),
              !host.allSatisfy({ $0.isNumber || $0 == "." })
        else {
            throw RpcError.invalidEndpoint("RPC requires a DNS provider hostname")
        }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard labels.count >= 2 else {
            throw RpcError.invalidEndpoint("RPC requires a qualified DNS hostname")
        }
        for label in labels {
            guard !label.isEmpty && label.count <= 63 else {
                throw RpcError.invalidEndpoint("Invalid DNS label in RPC hostname")
            }
            let bytes = [UInt8](label.utf8)
            guard Self.isAlphaNum(bytes[0]) && Self.isAlphaNum(bytes[bytes.count - 1]) else {
                throw RpcError.invalidEndpoint("Invalid DNS label boundary in RPC hostname")
            }
            for b in bytes {
                guard Self.isAlphaNum(b) || b == UInt8(ascii: "-") else {
                    throw RpcError.invalidEndpoint("Invalid character in RPC hostname")
                }
            }
        }
        return labels.suffix(2).joined(separator: ".")
    }

    private static func isAlphaNum(_ byte: UInt8) -> Bool {
        (byte >= UInt8(ascii: "a") && byte <= UInt8(ascii: "z"))
            || (byte >= UInt8(ascii: "0") && byte <= UInt8(ascii: "9"))
    }
}
