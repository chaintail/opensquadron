import Foundation

/// Errors raised when building or validating unsigned Squads transactions on device.
public enum TransactionBuildError: Error, Sendable, Equatable, LocalizedError {
    case invalidArgument(String)
    case unsafePrelude(String)
    case unsafeInnerTransaction(String)
    case proposalNotExecutable(String)
    case timeLockNotReleased(releaseTimestamp: Int64)
    case simulationFailed(String)
    case buildFailed(String)

    public var errorDescription: String? {
        switch self {
        case .invalidArgument(let detail):
            return "Invalid transaction parameter: \(detail)"
        case .unsafePrelude(let detail):
            return "Rejected unsafe outer prelude: \(detail)"
        case .unsafeInnerTransaction(let detail):
            return "Rejected unsafe vault transaction: \(detail)"
        case .proposalNotExecutable(let detail):
            return "Proposal cannot be executed: \(detail)"
        case .timeLockNotReleased(let release):
            return "Proposal time lock has not released (unlocks at unix \(release))"
        case .simulationFailed(let err):
            return "Execute simulation failed: \(err)"
        case .buildFailed(let detail):
            return "Failed to build transaction: \(detail)"
        }
    }
}

/// Solana instruction account meta.
public struct AccountMeta: Sendable, Equatable, Codable {
    public let pubkey: String
    public let isWritable: Bool
    public let isSigner: Bool

    public init(pubkey: String, isWritable: Bool = false, isSigner: Bool = false) {
        self.pubkey = pubkey
        self.isWritable = isWritable
        self.isSigner = isSigner
    }
}

/// Built Solana instruction with hex-encoded data and 8-byte discriminator prefix.
public struct TransactionInstruction: Sendable, Equatable, Codable {
    public let programId: String
    public let accounts: [AccountMeta]
    public let dataHex: String
    public let discriminator: [UInt8]

    public init(
        programId: String,
        accounts: [AccountMeta],
        dataHex: String,
        discriminator: [UInt8]? = nil
    ) {
        self.programId = programId
        self.accounts = accounts
        self.dataHex = dataHex
        if let discriminator {
            self.discriminator = discriminator
        } else if let raw = try? ByteCodec.hexDecode(dataHex) {
            self.discriminator = Array(raw.prefix(8))
        } else {
            self.discriminator = []
        }
    }
}

/// Wire format version for compiled Solana transactions (`"legacy"` or `0`).
public enum TransactionVersion: Sendable, Equatable, Codable {
    case legacy
    case v0

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let text = try? container.decode(String.self), text == "legacy" {
            self = .legacy
            return
        }
        if let num = try? container.decode(Int.self), num == 0 {
            self = .v0
            return
        }
        throw DecodingError.dataCorruptedError(
            in: container,
            debugDescription: "Expected \"legacy\" or 0 for TransactionVersion"
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .legacy:
            try container.encode("legacy")
        case .v0:
            try container.encode(0)
        }
    }
}

/// Unsigned compiled Solana transaction ready for local wallet signing.
public struct UnsignedTransaction: Sendable, Equatable, Codable {
    public let version: TransactionVersion
    public let wireHex: String
    public let wireB64: String
    public let messageHex: String
    public let byteLength: Int
    public let requiredSigners: [String]
    public let signatures: [String]
    public let squadsInstructions: [String]?

    public init(
        version: TransactionVersion,
        wireHex: String,
        wireB64: String,
        messageHex: String,
        byteLength: Int,
        requiredSigners: [String],
        signatures: [String],
        squadsInstructions: [String]? = nil
    ) {
        self.version = version
        self.wireHex = wireHex
        self.wireB64 = wireB64
        self.messageHex = messageHex
        self.byteLength = byteLength
        self.requiredSigners = requiredSigners
        self.signatures = signatures
        self.squadsInstructions = squadsInstructions
    }
}

/// Approver vote actions. `.cancel` always compiles to `proposal_cancel_v2`.
public enum ProposalVote: String, Sendable, Equatable, Codable {
    case approve
    case reject
    case cancel
}

/// Optional compute budget instructions prepended to an outer transaction.
public struct ComputeBudgetOptions: Sendable, Equatable {
    public let computeUnitLimit: UInt32?
    public let heapBytes: UInt32?
    public let microLamports: String?

    public init(
        computeUnitLimit: UInt32? = nil,
        heapBytes: UInt32? = nil,
        microLamports: String? = nil
    ) {
        self.computeUnitLimit = computeUnitLimit
        self.heapBytes = heapBytes
        self.microLamports = microLamports
    }

    public var isEmpty: Bool {
        computeUnitLimit == nil && heapBytes == nil && microLamports == nil
    }

    internal func toJSONValue() throws -> JSONValue {
        var dict: [String: JSONValue] = [:]
        if let limit = computeUnitLimit {
            guard limit >= 1 && limit <= 1_400_000 else {
                throw TransactionBuildError.invalidArgument("Compute unit limit must be between 1 and 1,400,000")
            }
            dict["computeUnitLimit"] = .uint64(UInt64(limit))
        }
        if let heap = heapBytes {
            guard heap >= 32 * 1024 && heap <= 256 * 1024 && heap % 1024 == 0 else {
                throw TransactionBuildError.invalidArgument("Heap frame must be 32 KiB to 256 KiB in 1 KiB steps")
            }
            dict["heapBytes"] = .uint64(UInt64(heap))
        }
        if let price = microLamports {
            guard ByteCodec.isValidU64(price) else {
                throw TransactionBuildError.invalidArgument("Invalid microLamports u64 string: \(price)")
            }
            dict["microLamports"] = .string(price)
        }
        return .object(dict)
    }
}
