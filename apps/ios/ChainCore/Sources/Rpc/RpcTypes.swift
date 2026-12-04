import Foundation

// Solana RPC commitment level: `Commitment` from the generated contract models (Model/GeneratedModels.swift).

/// On-chain account snapshot returned by RPC. `lamports` is an exact decimal U64 string.
public struct RpcAccountInfo: Sendable, Equatable, Codable {
    public let address: String
    public let owner: String
    public let lamports: String
    public let executable: Bool
    public let dataB64: String
    public let slot: UInt64

    public init(
        address: String,
        owner: String,
        lamports: String,
        executable: Bool,
        dataB64: String,
        slot: UInt64
    ) {
        self.address = address
        self.owner = owner
        self.lamports = lamports
        self.executable = executable
        self.dataB64 = dataB64
        self.slot = slot
    }

    public func decodedData() throws -> Data {
        try ByteCodec.decodeCanonicalBase64(dataB64)
    }
}

/// Digest of a single account verified across two independent RPC endpoints.
public struct VerifiedAccountDigest: Sendable, Equatable, Codable {
    public let address: String
    public let dataHash: String
    public let slot: UInt64

    public init(address: String, dataHash: String, slot: UInt64) {
        self.address = address
        self.dataHash = dataHash
        self.slot = slot
    }
}

/// Verification receipt in the shape of the `VerifiedRead` contract (the generated model is `VerifiedRead`).
public struct RpcVerifiedRead: Sendable, Equatable, Codable {
    public let accounts: [VerifiedAccountDigest]
    public let endpoints: [String]
    public let match: Bool

    public init(accounts: [VerifiedAccountDigest], endpoints: [String], match: Bool) {
        self.accounts = accounts
        self.endpoints = endpoints
        self.match = match
    }
}

/// Verified signing-path account batch and its evidence receipt.
public struct VerifiedReadResult: Sendable, Equatable, Codable {
    public let accounts: [RpcAccountInfo?]
    public let read: RpcVerifiedRead

    public init(accounts: [RpcAccountInfo?], read: RpcVerifiedRead) {
        self.accounts = accounts
        self.read = read
    }
}

/// Filter passed to `getProgramAccounts`.
public enum ProgramAccountFilter: Sendable, Equatable {
    case dataSize(UInt64)
    case memcmp(offset: UInt64, bytesB58: String)
}

/// Latest blockhash response matching the `Blockhash` contract shape.
public struct BlockhashInfo: Sendable, Equatable, Codable {
    public let blockhash: String
    public let lastValidBlockHeight: UInt64
    public let slot: UInt64

    public init(blockhash: String, lastValidBlockHeight: UInt64, slot: UInt64) {
        self.blockhash = blockhash
        self.lastValidBlockHeight = lastValidBlockHeight
        self.slot = slot
    }
}

/// Options for `simulateTransaction`.
public struct SimulateOptions: Sendable, Equatable {
    public let sigVerify: Bool
    public let replaceRecentBlockhash: Bool
    public let accounts: [String]?
    public let commitment: Commitment?

    public init(
        sigVerify: Bool,
        replaceRecentBlockhash: Bool,
        accounts: [String]? = nil,
        commitment: Commitment? = nil
    ) {
        self.sigVerify = sigVerify
        self.replaceRecentBlockhash = replaceRecentBlockhash
        self.accounts = accounts
        self.commitment = commitment
    }
}

/// Simulation response in the shape of the `SimulationResult` contract (the generated model is `SimulationResult`).
public struct RpcSimulationResult: Sendable, Equatable, Codable {
    public let err: String?
    public let logs: [String]
    public let unitsConsumed: UInt64?
    public let accounts: [RpcAccountInfo?]?
    public let slot: UInt64

    public init(
        err: String?,
        logs: [String],
        unitsConsumed: UInt64? = nil,
        accounts: [RpcAccountInfo?]? = nil,
        slot: UInt64
    ) {
        self.err = err
        self.logs = logs
        self.unitsConsumed = unitsConsumed
        self.accounts = accounts
        self.slot = slot
    }
}

/// Options for `sendTransaction`.
public struct SendOptions: Sendable, Equatable {
    public let skipPreflight: Bool?
    public let maxRetries: UInt64?
    public let minContextSlot: UInt64?

    public init(
        skipPreflight: Bool? = nil,
        maxRetries: UInt64? = nil,
        minContextSlot: UInt64? = nil
    ) {
        self.skipPreflight = skipPreflight
        self.maxRetries = maxRetries
        self.minContextSlot = minContextSlot
    }
}

/// Transaction signature confirmation status in the shape of the `SignatureStatus` contract (the generated model is `SignatureStatus`).
public struct RpcSignatureStatus: Sendable, Equatable, Codable {
    public let signature: String
    public let slot: UInt64
    public let confirmationStatus: Commitment?
    public let err: String?

    public init(
        signature: String,
        slot: UInt64,
        confirmationStatus: Commitment?,
        err: String?
    ) {
        self.signature = signature
        self.slot = slot
        self.confirmationStatus = confirmationStatus
        self.err = err
    }
}

/// Decoded Solana Address Lookup Table account matching the `LookupTable` contract shape.
public struct LookupTableAccount: Sendable, Equatable, Codable {
    public let address: String
    public let authority: String?
    public let deactivationSlot: String
    public let lastExtendedSlot: UInt64
    public let lastExtendedSlotStartIndex: UInt8
    public let addresses: [String]

    public init(
        address: String,
        authority: String?,
        deactivationSlot: String,
        lastExtendedSlot: UInt64,
        lastExtendedSlotStartIndex: UInt8,
        addresses: [String]
    ) {
        self.address = address
        self.authority = authority
        self.deactivationSlot = deactivationSlot
        self.lastExtendedSlot = lastExtendedSlot
        self.lastExtendedSlotStartIndex = lastExtendedSlotStartIndex
        self.addresses = addresses
    }
}
