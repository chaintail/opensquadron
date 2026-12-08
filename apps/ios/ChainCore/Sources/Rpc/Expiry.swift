import Foundation

/// Parsed fields of a Solana `getEpochInfo` JSON-RPC response using exact integer values only.
public struct RpcEpochInfo: Sendable, Equatable, Codable {
    public let absoluteSlot: UInt64
    public let blockHeight: UInt64
    public let epoch: UInt64
    public let slotIndex: UInt64
    public let slotsInEpoch: UInt64

    public init(
        absoluteSlot: UInt64,
        blockHeight: UInt64,
        epoch: UInt64,
        slotIndex: UInt64,
        slotsInEpoch: UInt64
    ) {
        self.absoluteSlot = absoluteSlot
        self.blockHeight = blockHeight
        self.epoch = epoch
        self.slotIndex = slotIndex
        self.slotsInEpoch = slotsInEpoch
    }
}

/// How a single endpoint's `(blockHeight, slot)` observation was obtained.
public enum HeightReadingSource: String, Sendable, Equatable, Codable {
    case epochInfo
    case blockHeight
}

/// One endpoint's `(blockHeight, slot)` reading used to corroborate blockhash expiry and
/// `lastValidBlockHeight` windows across two independent RPC providers.
public struct EndpointHeightReading: Sendable, Equatable, Codable {
    public let endpoint: String
    public let blockHeight: UInt64
    public let slot: UInt64
    public let source: HeightReadingSource
    public let epoch: UInt64?
    public let slotIndex: UInt64?
    public let slotsInEpoch: UInt64?

    public init(
        endpoint: String,
        blockHeight: UInt64,
        slot: UInt64,
        source: HeightReadingSource,
        epoch: UInt64? = nil,
        slotIndex: UInt64? = nil,
        slotsInEpoch: UInt64? = nil
    ) {
        self.endpoint = endpoint
        self.blockHeight = blockHeight
        self.slot = slot
        self.source = source
        self.epoch = epoch
        self.slotIndex = slotIndex
        self.slotsInEpoch = slotsInEpoch
    }
}

/// Result of plausibility validation for one endpoint's height reading.
public enum HeightPlausibilityCheck: Sendable, Equatable {
    case ok
    case rejected(String)
}

/// Result of checking whether two independent RPC endpoints plausibly agree on current block height.
public enum AgreedHeightsDecision: Sendable, Equatable {
    case agreed(
        first: EndpointHeightReading,
        second: EndpointHeightReading,
        minHeight: UInt64,
        maxHeight: UInt64,
        endpoints: [String]
    )
    case unknown(
        reason: String,
        detail: String,
        endpoints: [String]
    )
}

/// Two-endpoint blockhash expiry decision mirroring Android `Expiry.kt` and `packages/solana/src/expiry.ts`.
///
/// Reports `.expired` only when two independent endpoints return plausible block heights strictly
/// below their slots, moving consistently with slot progression, agreeing within `maxSlotGap`, and
/// both strictly above `lastValidBlockHeight`. Any disagreement or implausible value yields
/// `.unknown(reason: "unknown, ask again", ...)`, never `.expired`.
public enum BlockhashExpiryDecision: Sendable, Equatable {
    case expired(
        blockHeight: UInt64,
        primaryHeight: UInt64,
        secondaryHeight: UInt64,
        primarySlot: UInt64,
        secondarySlot: UInt64,
        endpoints: [String]
    )
    case valid(
        blockHeight: UInt64,
        primaryHeight: UInt64,
        secondaryHeight: UInt64,
        primarySlot: UInt64,
        secondarySlot: UInt64,
        endpoints: [String]
    )
    case unknown(
        reason: String,
        detail: String,
        endpoints: [String]
    )
}

/// Dual-endpoint signature status reading returned by `SolanaRpcClient.readVerifiedSignatureStatus`.
public struct VerifiedSignatureStatusPair: Sendable, Equatable {
    public let primary: RpcSignatureStatus?
    public let secondary: RpcSignatureStatus?
    public let endpoints: [String]

    public init(primary: RpcSignatureStatus?, secondary: RpcSignatureStatus?, endpoints: [String]) {
        self.primary = primary
        self.secondary = secondary
        self.endpoints = endpoints
    }
}

/// Dual-endpoint confirmed recent blockhash and protocol-validated `lastValidBlockHeight`.
public struct VerifiedBlockhash: Sendable, Equatable, Codable {
    public let blockhash: String
    public let lastValidBlockHeight: UInt64
    public let primarySlot: UInt64
    public let secondarySlot: UInt64
    public let endpoints: [String]

    public init(
        blockhash: String,
        lastValidBlockHeight: UInt64,
        primarySlot: UInt64,
        secondarySlot: UInt64,
        endpoints: [String]
    ) {
        self.blockhash = blockhash
        self.lastValidBlockHeight = lastValidBlockHeight
        self.primarySlot = primarySlot
        self.secondarySlot = secondarySlot
        self.endpoints = endpoints
    }
}

/// Pure plausibility, agreement, and expiry evaluators for dual-endpoint blockhash checks (AND-07).
public enum BlockhashExpiry {
    /// Maximum permitted slot or block-height gap between two independent RPC endpoints.
    public static let maxSlotGap: UInt64 = 150
    /// Tolerance for non-atomic `getSlot` + `getBlockHeight` reads or unconfirmed `processed` tips.
    public static let nonAtomicSlotJitter: UInt64 = 4
    /// Solana protocol validity lifetime of a fresh recent blockhash in blocks.
    public static let protocolBlockhashValidityBlocks: UInt64 = 150
    /// Height jitter tolerance when checking `getLatestBlockhash` against a separately read `getEpochInfo`.
    public static let blockhashHeightJitter: UInt64 = 4
    /// Minimum remaining validity tolerance so a slightly older recent blockhash is accepted while
    /// preventing a dishonest endpoint from returning an artificially deflated `lastValidBlockHeight`.
    public static let blockhashRemainingTolerance: UInt64 = 32
    /// Standard reason string returned whenever blockhash expiry cannot be plausibly decided.
    public static let unknownReason: String = "unknown, ask again"
    /// Upper safe integer bound matching JS/Kotlin/Swift ChainCore RPC limits (`2^53 - 1`).
    public static let maxSafeInteger: UInt64 = 9_007_199_254_740_991

    /// Parses and cross-checks `getEpochInfo` wire fields using exact integer arithmetic only.
    public static func parseEpochInfo(_ value: JSONValue) throws -> RpcEpochInfo {
        guard let row = value.objectValue,
              let absSlotVal = row["absoluteSlot"],
              let heightVal = row["blockHeight"],
              let epochVal = row["epoch"],
              let slotIndexVal = row["slotIndex"],
              let slotsInEpochVal = row["slotsInEpoch"]
        else {
            throw RpcError.protocolViolation("Missing getEpochInfo fields")
        }
        let absoluteSlot = try parseNatural(absSlotVal)
        let blockHeight = try parseNatural(heightVal)
        let epoch = try parseNatural(epochVal)
        let slotIndex = try parseNatural(slotIndexVal)
        let slotsInEpoch = try parseNatural(slotsInEpochVal)

        if let txCount = row["transactionCount"], txCount != .null {
            guard let lexeme = txCount.numberLexeme, ByteCodec.isValidU64(lexeme) else {
                throw RpcError.protocolViolation("Invalid transactionCount in getEpochInfo")
            }
        }
        guard slotsInEpoch >= 1, slotIndex < slotsInEpoch, absoluteSlot >= slotIndex else {
            throw RpcError.protocolViolation("Inconsistent epoch info fields")
        }
        return RpcEpochInfo(
            absoluteSlot: absoluteSlot,
            blockHeight: blockHeight,
            epoch: epoch,
            slotIndex: slotIndex,
            slotsInEpoch: slotsInEpoch
        )
    }

    /// Checks whether a single endpoint's `(blockHeight, slot)` observation is internally plausible
    /// and progresses consistently with any prior agreed observation from the same endpoint.
    public static func isPlausibleHeightReading(
        _ reading: EndpointHeightReading,
        previous: EndpointHeightReading? = nil,
        maxGap: UInt64 = maxSlotGap,
        commitment: Commitment = .confirmed
    ) -> HeightPlausibilityCheck {
        guard reading.blockHeight <= maxSafeInteger else {
            return .rejected("Invalid block height")
        }
        guard reading.slot <= maxSafeInteger else {
            return .rejected("Invalid slot")
        }
        // On Solana, block height counts non-skipped blocks and must sit strictly below the slot.
        guard reading.blockHeight < reading.slot else {
            return .rejected("Block height must be below slot")
        }
        if reading.slotsInEpoch != nil || reading.slotIndex != nil {
            guard let slotsInEpoch = reading.slotsInEpoch,
                  let slotIndex = reading.slotIndex,
                  slotsInEpoch >= 1,
                  slotsInEpoch <= maxSafeInteger,
                  slotIndex < slotsInEpoch,
                  reading.slot >= slotIndex
            else {
                return .rejected("Inconsistent epoch info fields")
            }
        }
        if let previous {
            let atomic = reading.source == .epochInfo
                && previous.source == .epochInfo
                && commitment != .processed
            let jitter: Int64 = atomic ? 0 : Int64(nonAtomicSlotJitter)
            let deltaSlot = Int64(reading.slot) - Int64(previous.slot)
            let deltaHeight = Int64(reading.blockHeight) - Int64(previous.blockHeight)

            if deltaSlot < -jitter {
                return .rejected("Slot regressed between polls")
            }
            if deltaHeight < -jitter {
                return .rejected("Block height regressed between polls")
            }
            if deltaHeight > max(0, deltaSlot) + jitter {
                return .rejected("Block height advanced faster than slot")
            }
            if deltaSlot > Int64(maxGap) && deltaHeight <= 0 {
                return .rejected("Block height stalled while slot advanced")
            }
        }
        return .ok
    }

    /// Evaluates whether two independent endpoints' `(blockHeight, slot)` readings are individually
    /// plausible, mutually consistent, and within `maxGap` of one another.
    public static func evaluateAgreedHeights(
        first: EndpointHeightReading?,
        second: EndpointHeightReading?,
        previousFirst: EndpointHeightReading? = nil,
        previousSecond: EndpointHeightReading? = nil,
        maxGap: UInt64 = maxSlotGap,
        commitment: Commitment = .confirmed
    ) -> AgreedHeightsDecision {
        guard maxGap <= maxSafeInteger else {
            return .unknown(reason: unknownReason, detail: "Invalid maxGap", endpoints: [])
        }
        let present = [first?.endpoint, second?.endpoint].compactMap { $0 }
        guard let first, let second, first.endpoint != second.endpoint else {
            return .unknown(
                reason: unknownReason,
                detail: "Requires block height from two independent endpoints",
                endpoints: present
            )
        }
        let endpoints = [first.endpoint, second.endpoint]
        guard let firstURL = URL(string: first.endpoint),
              let secondURL = URL(string: second.endpoint),
              let firstDomain = try? SolanaRpcClient.providerDomain(firstURL),
              let secondDomain = try? SolanaRpcClient.providerDomain(secondURL),
              firstDomain != secondDomain
        else {
            return .unknown(
                reason: unknownReason,
                detail: "Requires block height from two independent endpoints",
                endpoints: endpoints
            )
        }

        if case .rejected(let detail) = isPlausibleHeightReading(
            first, previous: previousFirst, maxGap: maxGap, commitment: commitment
        ) {
            return .unknown(reason: unknownReason, detail: detail, endpoints: endpoints)
        }
        if case .rejected(let detail) = isPlausibleHeightReading(
            second, previous: previousSecond, maxGap: maxGap, commitment: commitment
        ) {
            return .unknown(reason: unknownReason, detail: detail, endpoints: endpoints)
        }

        let slotDiff = first.slot >= second.slot ? first.slot - second.slot : second.slot - first.slot
        if slotDiff > maxGap {
            return .unknown(reason: unknownReason, detail: "Endpoint slot gap exceeds limit", endpoints: endpoints)
        }
        let heightDiff = first.blockHeight >= second.blockHeight
            ? first.blockHeight - second.blockHeight
            : second.blockHeight - first.blockHeight
        if heightDiff > maxGap {
            return .unknown(reason: unknownReason, detail: "Endpoint block height gap exceeds limit", endpoints: endpoints)
        }

        let (earlier, later) = first.slot <= second.slot ? (first, second) : (second, first)
        let deltaSlot = Int64(later.slot) - Int64(earlier.slot)
        let deltaHeight = Int64(later.blockHeight) - Int64(earlier.blockHeight)
        let atomic = first.source == .epochInfo
            && second.source == .epochInfo
            && commitment != .processed
        let jitter: Int64 = atomic ? 0 : Int64(nonAtomicSlotJitter)
        if deltaHeight < -jitter || deltaHeight > deltaSlot + jitter {
            return .unknown(
                reason: unknownReason,
                detail: "Endpoint block heights are inconsistent with slot progression",
                endpoints: endpoints
            )
        }

        return .agreed(
            first: first,
            second: second,
            minHeight: min(first.blockHeight, second.blockHeight),
            maxHeight: max(first.blockHeight, second.blockHeight),
            endpoints: endpoints
        )
    }

    /// Evaluates blockhash expiry from two independent endpoints' `(blockHeight, slot)` readings.
    public static func evaluateBlockhashExpiry(
        lastValidBlockHeight: UInt64,
        first: EndpointHeightReading?,
        second: EndpointHeightReading?,
        previousFirst: EndpointHeightReading? = nil,
        previousSecond: EndpointHeightReading? = nil,
        maxGap: UInt64 = maxSlotGap,
        commitment: Commitment = .confirmed
    ) -> BlockhashExpiryDecision {
        guard lastValidBlockHeight <= maxSafeInteger else {
            return .unknown(
                reason: unknownReason,
                detail: "Invalid lastValidBlockHeight",
                endpoints: [first?.endpoint, second?.endpoint].compactMap { $0 }
            )
        }
        let heightsDecision = evaluateAgreedHeights(
            first: first,
            second: second,
            previousFirst: previousFirst,
            previousSecond: previousSecond,
            maxGap: maxGap,
            commitment: commitment
        )
        guard case .agreed(let agreedFirst, let agreedSecond, let minHeight, let maxHeight, let endpoints) = heightsDecision else {
            if case .unknown(let reason, let detail, let endpoints) = heightsDecision {
                return .unknown(reason: reason, detail: detail, endpoints: endpoints)
            }
            return .unknown(reason: unknownReason, detail: "Unavailable heights", endpoints: [])
        }

        if minHeight > lastValidBlockHeight {
            return .expired(
                blockHeight: minHeight,
                primaryHeight: agreedFirst.blockHeight,
                secondaryHeight: agreedSecond.blockHeight,
                primarySlot: agreedFirst.slot,
                secondarySlot: agreedSecond.slot,
                endpoints: endpoints
            )
        }
        if maxHeight <= lastValidBlockHeight {
            return .valid(
                blockHeight: maxHeight,
                primaryHeight: agreedFirst.blockHeight,
                secondaryHeight: agreedSecond.blockHeight,
                primarySlot: agreedFirst.slot,
                secondarySlot: agreedSecond.slot,
                endpoints: endpoints
            )
        }
        return .unknown(
            reason: unknownReason,
            detail: "Endpoints straddle blockhash expiry boundary",
            endpoints: endpoints
        )
    }

    /// Validates one endpoint's `getLatestBlockhash` result against that endpoint's verified
    /// `(blockHeight, slot)` reading within Solana's 150-block protocol validity window.
    public static func validateEndpointBlockhash(
        label: String,
        block: BlockhashInfo,
        heightReading: EndpointHeightReading
    ) throws {
        guard block.slot <= maxSafeInteger, block.lastValidBlockHeight <= maxSafeInteger else {
            throw RpcError.protocolViolation("\(label) blockhash metadata exceeds safe integer range")
        }
        let slotLag: UInt64 = heightReading.slot > block.slot ? heightReading.slot - block.slot : 0
        let slotAdvance: UInt64 = block.slot > heightReading.slot ? block.slot - heightReading.slot : 0
        guard slotLag <= nonAtomicSlotJitter else {
            throw RpcError.protocolViolation(
                "\(label) blockhash context slot \(block.slot) regressed behind verified slot \(heightReading.slot)"
            )
        }
        guard slotAdvance <= maxSlotGap else {
            throw RpcError.protocolViolation(
                "\(label) blockhash context slot \(block.slot) jumped ahead of verified slot \(heightReading.slot)"
            )
        }
        let minExpectedSigned = Int64(heightReading.blockHeight) - Int64(slotLag)
            + Int64(protocolBlockhashValidityBlocks) - Int64(blockhashHeightJitter)
        let minExpected = UInt64(max(0, minExpectedSigned))
        let maxExpected = heightReading.blockHeight + slotAdvance
            + protocolBlockhashValidityBlocks + blockhashHeightJitter
        guard block.lastValidBlockHeight >= minExpected && block.lastValidBlockHeight <= maxExpected else {
            throw RpcError.protocolViolation(
                "\(label) lastValidBlockHeight \(block.lastValidBlockHeight) is outside verified protocol window (\(minExpected)...\(maxExpected) for height \(heightReading.blockHeight))"
            )
        }
    }

    private static func parseNatural(_ value: JSONValue) throws -> UInt64 {
        guard let lexeme = value.numberLexeme,
              ByteCodec.isValidU64(lexeme),
              let number = UInt64(lexeme),
              number <= maxSafeInteger
        else {
            throw RpcError.protocolViolation("Expected non-negative safe integer")
        }
        return number
    }
}
