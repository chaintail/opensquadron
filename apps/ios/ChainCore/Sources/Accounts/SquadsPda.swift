import Foundation

/// A locally derived Solana Program Derived Address and its canonical off-curve bump.
public struct DerivedAddress: Sendable, Equatable, Codable {
    public let address: String
    public let bump: UInt8

    public init(address: String, bump: UInt8) {
        self.address = address
        self.bump = bump
    }
}

/// Squads v4 PDA derivations backed by the G-JS0-selected embedded JavaScriptCore core.
/// Every derivation verifies that the resulting point is off the ed25519 curve.
public enum SquadsPda {
    public static let programId = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"
    public static let systemProgramId = "11111111111111111111111111111111"

    public static func programConfig(
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try derive(
            derivation: "getProgramConfigPda",
            parameters: .object([:]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func multisig(
        createKey: String,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(createKey)
        return try derive(
            derivation: "getMultisigPda",
            parameters: .object(["createKey": .string(createKey)]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func vault(
        multisig: String,
        index: UInt8,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(multisig)
        return try derive(
            derivation: "getVaultPda",
            parameters: .object([
                "multisigPda": .string(multisig),
                "index": .int(Int(index)),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func transaction(
        multisig: String,
        index: String,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(multisig)
        guard ByteCodec.isValidU64(index) else {
            throw ChainCoreError.invalidEncoding("Invalid u64 transaction index: \(index)")
        }
        return try derive(
            derivation: "getTransactionPda",
            parameters: .object([
                "multisigPda": .string(multisig),
                "index": .string(index),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func proposal(
        multisig: String,
        index: String,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(multisig)
        guard ByteCodec.isValidU64(index) else {
            throw ChainCoreError.invalidEncoding("Invalid u64 proposal index: \(index)")
        }
        return try derive(
            derivation: "getProposalPda",
            parameters: .object([
                "multisigPda": .string(multisig),
                "transactionIndex": .string(index),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func ephemeralSigner(
        transaction: String,
        index: UInt8,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(transaction)
        return try derive(
            derivation: "getEphemeralSignerPda",
            parameters: .object([
                "transactionPda": .string(transaction),
                "ephemeralSignerIndex": .int(Int(index)),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func batchTransaction(
        multisig: String,
        batchIndex: String,
        transactionIndex: UInt32,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(multisig)
        guard ByteCodec.isValidU64(batchIndex) else {
            throw ChainCoreError.invalidEncoding("Invalid u64 batch index: \(batchIndex)")
        }
        return try derive(
            derivation: "getBatchTransactionPda",
            parameters: .object([
                "multisigPda": .string(multisig),
                "batchIndex": .string(batchIndex),
                "transactionIndex": .uint64(UInt64(transactionIndex)),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func transactionBuffer(
        multisig: String,
        creator: String,
        bufferIndex: UInt8,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(multisig)
        try Base58.decodePublicKey(creator)
        return try derive(
            derivation: "getTransactionBufferPda",
            parameters: .object([
                "multisig": .string(multisig),
                "creator": .string(creator),
                "bufferIndex": .int(Int(bufferIndex)),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: true,
            core: core
        )
    }

    public static func spendingLimit(
        multisig: String,
        createKey: String,
        programId: String = programId,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(multisig)
        try Base58.decodePublicKey(createKey)
        return try derive(
            derivation: "getSpendingLimitPda",
            parameters: .object([
                "multisigPda": .string(multisig),
                "createKey": .string(createKey),
            ]),
            programId: programId,
            seedsHex: nil,
            verifySkippedBumps: false,
            core: core
        )
    }

    public static func findProgramAddress(
        seeds: [Data],
        programId: String,
        verifySkippedBumps: Bool = true,
        core: EmbeddedCore? = nil
    ) throws -> DerivedAddress {
        guard seeds.count <= 15, seeds.allSatisfy({ $0.count <= 32 }) else {
            throw ChainCoreError.invalidEncoding("findProgramAddress allows at most 15 seeds of at most 32 bytes")
        }
        return try derive(
            derivation: "PublicKey.findProgramAddressSync",
            parameters: .object([:]),
            programId: programId,
            seedsHex: seeds.map { ByteCodec.hexEncode($0) },
            verifySkippedBumps: verifySkippedBumps,
            core: core
        )
    }

    public static func createProgramAddress(
        seeds: [Data],
        programId: String,
        core: EmbeddedCore? = nil
    ) throws -> String {
        try Base58.decodePublicKey(programId)
        guard seeds.count <= 16, seeds.allSatisfy({ $0.count <= 32 }) else {
            throw ChainCoreError.invalidEncoding("createProgramAddress allows at most 16 seeds of at most 32 bytes")
        }
        let runtime = try core ?? EmbeddedCore.shared()
        let response = try runtime.invokeValue(
            method: "createProgramAddress",
            input: .object([
                "seedsHex": .array(seeds.map { .string(ByteCodec.hexEncode($0)) }),
                "programId": .string(programId),
            ])
        )
        guard let address = response["address"]?.stringValue else {
            throw ChainCoreError.invalidOutput("Missing address from createProgramAddress")
        }
        return address
    }

    public static func isOnCurve(_ bytes: Data, core: EmbeddedCore? = nil) throws -> Bool {
        let runtime = try core ?? EmbeddedCore.shared()
        let response = try runtime.invokeValue(
            method: "isOnCurve",
            input: .object(["bytesHex": .string(ByteCodec.hexEncode(bytes))])
        )
        guard let flag = response["onCurve"]?.boolValue else {
            throw ChainCoreError.invalidOutput("Missing onCurve boolean")
        }
        return flag
    }

    public static func isOnCurve(address: String, core: EmbeddedCore? = nil) throws -> Bool {
        let bytes = try Base58.decodePublicKey(address)
        return try isOnCurve(bytes, core: core)
    }

    private static func derive(
        derivation: String,
        parameters: JSONValue,
        programId: String,
        seedsHex: [String]?,
        verifySkippedBumps: Bool,
        core: EmbeddedCore?
    ) throws -> DerivedAddress {
        try Base58.decodePublicKey(programId)
        let runtime = try core ?? EmbeddedCore.shared()
        var payload: [String: JSONValue] = [
            "derivation": .string(derivation),
            "parameters": parameters,
            "programId": .string(programId),
            "verifySkippedBumps": .bool(verifySkippedBumps),
        ]
        if let seedsHex {
            payload["seedsHex"] = .array(seedsHex.map { .string($0) })
        }
        let response = try runtime.invokeValue(method: "derivePda", input: .object(payload))
        guard let address = response["address"]?.stringValue,
              let bumpLexeme = response["bump"]?.numberLexeme,
              let bump = UInt8(bumpLexeme)
        else {
            throw ChainCoreError.invalidOutput("Malformed derivePda response")
        }
        return DerivedAddress(address: address, bump: bump)
    }
}
