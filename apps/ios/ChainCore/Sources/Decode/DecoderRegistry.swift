import Foundation

/// Pinned Solana program IDs recognized by ChainCore decoders.
public enum DecodePrograms {
    public static let system = "11111111111111111111111111111111"
    public static let token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    public static let token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    public static let associatedToken = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
    public static let computeBudget = "ComputeBudget111111111111111111111111111111"
    public static let bpfUpgradeableLoader = "BPFLoaderUpgradeab1e11111111111111111111111"
    public static let stake = "Stake11111111111111111111111111111111111111"
    public static let vote = "Vote111111111111111111111111111111111111111"
    public static let jupiterPerps = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"
    public static let percolator = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB"
    public static let phoenixEternal = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"
    public static let phoenixEmber = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy"
    public static let memos: [String] = [
        "Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH",
        "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
        "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
    ]
}

/// Verified token, mint, vault and Percolator portfolio metadata supplied by the caller from two-endpoint device reads.
public struct DecodeContext: Sendable, Equatable {
    public let assets: [String: AssetRef]
    public let tokenAccounts: [String: AssetRef]
    /// Locally derived Squads vault address for the proposal being decoded, when known.
    public let vault: String?
    /// Two-endpoint verified Percolator portfolio address -> owner address.
    public let percolatorPortfolioOwners: [String: String]
    /// When true, Percolator bilateral trades and portfolio closes require verified portfolio ownership.
    public let requireVerifiedPortfolioOwners: Bool
    /// Squadron-derived keys (vault PDAs and ephemeral signers) refused as bilateral counterparties.
    public let squadronKeys: Set<String>

    public init(
        assets: [String: AssetRef] = [:],
        tokenAccounts: [String: AssetRef] = [:],
        vault: String? = nil,
        percolatorPortfolioOwners: [String: String] = [:],
        requireVerifiedPortfolioOwners: Bool = false,
        squadronKeys: Set<String> = []
    ) {
        self.assets = assets
        self.tokenAccounts = tokenAccounts
        self.vault = vault
        self.percolatorPortfolioOwners = percolatorPortfolioOwners
        self.requireVerifiedPortfolioOwners = requireVerifiedPortfolioOwners
        self.squadronKeys = squadronKeys
    }

    public init(
        assets: [Address: AssetRef],
        tokenAccounts: [Address: AssetRef] = [:],
        vault: String? = nil,
        percolatorPortfolioOwners: [String: String] = [:],
        requireVerifiedPortfolioOwners: Bool = false,
        squadronKeys: Set<String> = []
    ) {
        self.assets = Dictionary(uniqueKeysWithValues: assets.map { ($0.key.value, $0.value) })
        self.tokenAccounts = Dictionary(uniqueKeysWithValues: tokenAccounts.map { ($0.key.value, $0.value) })
        self.vault = vault
        self.percolatorPortfolioOwners = percolatorPortfolioOwners
        self.requireVerifiedPortfolioOwners = requireVerifiedPortfolioOwners
        self.squadronKeys = squadronKeys
    }
}

/// Output of decoding one or more instructions into contract `DecodedAction` and `RiskFlag` models.
public struct DecodeResult: Sendable, Equatable, Codable {
    public let actions: [DecodedAction]
    public let flags: [RiskFlag]

    public init(actions: [DecodedAction], flags: [RiskFlag] = []) {
        self.actions = actions
        self.flags = flags
    }
}

/// Decoder callback for a single program ID. Returning `nil` or throwing fails closed to `unknown`.
public typealias InstructionDecoder = @Sendable (Ix, DecodeContext) throws -> DecodeResult?

/// Shared builders for advisory danger flags and raw unknown envelopes.
internal enum DecodeFlags {
    static func danger(_ code: RiskCode, evidence: [String: String]) -> RiskFlag {
        RiskFlag(code: code, severity: .danger, enforcement: .advisory, evidence: evidence)
    }

    static func action(_ value: DecodedAction, flags: [RiskFlag] = []) -> DecodeResult {
        DecodeResult(actions: [value], flags: flags)
    }

    static func unknown(
        instruction: Ix,
        rawBytes: [UInt8],
        reason: String,
        extraEvidence: [String: String] = [:],
        extraFlags: [RiskFlag] = []
    ) -> DecodeResult {
        var evidence: [String: String] = [
            "programId": instruction.programId.value,
            "reason": reason,
        ]
        for (k, v) in extraEvidence {
            evidence[k] = v
        }
        var flags = [
            danger(
                .UNKNOWN_PROGRAM,
                evidence: evidence
            ),
        ]
        flags.append(contentsOf: extraFlags)
        return DecodeResult(
            actions: [
                .unknown(
                    DecodedActionUnknown(
                        programId: instruction.programId,
                        accounts: instruction.keys,
                        dataHex: ByteCodec.hexEncode(Data(rawBytes))
                    )
                ),
            ],
            flags: flags
        )
    }
}

/// Caller-owned, thread-safe program decoder registry.
/// Unregistered programs, unsupported instructions and malformed payloads fail closed to
/// `DecodedAction.unknown` plus `UNKNOWN_PROGRAM`, keeping every account and byte visible.
public final class DecoderRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var decoders: [String: InstructionDecoder] = [:]

    public init() {}

    @discardableResult
    public func register(_ programId: String, _ decoder: @escaping InstructionDecoder) throws -> DecoderRegistry {
        try DecodeBytes.decodePublicKey(programId)
        lock.lock()
        defer { lock.unlock() }
        if decoders[programId] != nil {
            throw DecodeError.duplicateDecoder(programId)
        }
        decoders[programId] = decoder
        return self
    }

    @discardableResult
    public func register(_ programId: Address, _ decoder: @escaping InstructionDecoder) throws -> DecoderRegistry {
        try register(programId.value, decoder)
    }

    /// Decodes a single instruction. Invalid Base64 or Base58 envelopes throw instead of inventing raw bytes.
    public func decode(_ instruction: Ix, context: DecodeContext = DecodeContext()) throws -> DecodeResult {
        let bytes = try DecodeBytes.decodeCanonicalBase64(instruction.dataB64)
        try DecodeBytes.decodePublicKey(instruction.programId.value)
        for meta in instruction.keys {
            try DecodeBytes.decodePublicKey(meta.pubkey.value)
        }

        let decoder: InstructionDecoder? = {
            lock.lock()
            defer { lock.unlock() }
            return decoders[instruction.programId.value]
        }()

        let result: DecodeResult?
        if let decoder {
            result = try? decoder(instruction, context)
        } else {
            result = nil
        }

        if let result, !result.actions.isEmpty {
            return result
        }
        return DecodeFlags.unknown(
            instruction: instruction,
            rawBytes: bytes,
            reason: decoder == nil ? "unregisteredProgram" : "unsupportedOrMalformedInstruction"
        )
    }

    /// Decodes a list of instructions, preserving action and risk-flag ordering.
    /// When both Phoenix Eternal and Ember are registered, applies Phoenix withdrawal-triple and
    /// deposit-pair collapsing while delegating all other instructions to this registry.
    public func decodeAll(_ instructions: [Ix], context: DecodeContext = DecodeContext()) throws -> DecodeResult {
        let hasPhoenix: Bool = {
            lock.lock()
            defer { lock.unlock() }
            return decoders[DecodePrograms.phoenixEternal] != nil
                && decoders[DecodePrograms.phoenixEmber] != nil
        }()
        if hasPhoenix {
            return try PhoenixDecoder.decodeAll(instructions, registry: self, context: context)
        }
        var actions: [DecodedAction] = []
        var flags: [RiskFlag] = []
        actions.reserveCapacity(instructions.count)
        for instruction in instructions {
            let result = try decode(instruction, context: context)
            actions.append(contentsOf: result.actions)
            flags.append(contentsOf: result.flags)
        }
        return DecodeResult(actions: actions, flags: flags)
    }

    /// Decodes resolved instructions produced by `StoredMessageCodec` or `ApproverFlow`.
    public func decodeResolved(
        _ instructions: [ResolvedInstruction],
        context: DecodeContext = DecodeContext()
    ) throws -> DecodeResult {
        let converted = try instructions.map { try Ix(resolved: $0) }
        return try decodeAll(converted, context: context)
    }
}

public extension Ix {
    /// Converts a `ResolvedInstruction` from `StoredMessageCodec` into a contract `Ix`.
    init(resolved: ResolvedInstruction) throws {
        try DecodeBytes.decodePublicKey(resolved.programId)
        let programId = try Address(resolved.programId)
        let keys: [IxKey] = try resolved.accounts.map { meta in
            try DecodeBytes.decodePublicKey(meta.pubkey)
            return IxKey(
                pubkey: try Address(meta.pubkey),
                isSigner: meta.isSigner,
                isWritable: meta.isWritable
            )
        }
        let dataB64: String
        if let provided = resolved.dataB64 {
            _ = try DecodeBytes.decodeCanonicalBase64(provided)
            dataB64 = provided
        } else {
            let raw = try ByteCodec.hexDecode(resolved.dataHex)
            dataB64 = raw.base64EncodedString()
        }
        self.init(programId: programId, keys: keys, dataB64: dataB64)
    }
}

/// Creates a fresh caller-owned registry with all built-in core, authority-warning, Jupiter Perps,
/// Percolator and Phoenix instruction decoders registered.
public func createDecoderRegistry(core: EmbeddedCore? = nil) -> DecoderRegistry {
    let registry = DecoderRegistry()
    do {
        try registry
            .register(DecodePrograms.percolator) { ix, context in
                try PercolatorDecoder.decode(ix, context: context, core: core)
            }
            .registerPhoenix(core: core)
            .register(DecodePrograms.system) { ix, context in
                try BuiltinDecoders.decodeSystem(ix, context: context)
            }
            .register(DecodePrograms.token) { ix, context in
                try BuiltinDecoders.decodeToken(ix, context: context)
            }
            .register(DecodePrograms.token2022) { ix, context in
                try BuiltinDecoders.decodeToken(ix, context: context)
            }
            .register(DecodePrograms.associatedToken) { ix, context in
                try BuiltinDecoders.decodeAssociatedToken(ix, context: context, core: core)
            }
            .register(DecodePrograms.computeBudget) { ix, context in
                try BuiltinDecoders.decodeComputeBudget(ix, context: context)
            }
            .register(DecodePrograms.jupiterPerps) { ix, _ in
                try JupiterPerpsDecoder.decode(ix, core: core)
            }
            .register(DecodePrograms.bpfUpgradeableLoader) { ix, _ in
                try BuiltinDecoders.decodeUpgradeableLoader(ix)
            }
            .register(DecodePrograms.stake) { ix, _ in
                try BuiltinDecoders.decodeStake(ix)
            }
            .register(DecodePrograms.vote) { ix, _ in
                try BuiltinDecoders.decodeVote(ix)
            }
        for memoProgram in DecodePrograms.memos {
            try registry.register(memoProgram) { ix, _ in
                try BuiltinDecoders.decodeMemo(ix)
            }
        }
    } catch {
        preconditionFailure("Invalid built-in decoder registration: \(error)")
    }
    return registry
}

/// Convenience helper decoding a single instruction with a fresh default registry.
public func decodeInstruction(
    _ instruction: Ix,
    context: DecodeContext = DecodeContext(),
    registry: DecoderRegistry? = nil
) throws -> DecodeResult {
    try (registry ?? createDecoderRegistry()).decode(instruction, context: context)
}

/// Convenience helper decoding multiple instructions with a fresh default registry.
public func decodeInstructions(
    _ instructions: [Ix],
    context: DecodeContext = DecodeContext(),
    registry: DecoderRegistry? = nil
) throws -> DecodeResult {
    try (registry ?? createDecoderRegistry()).decodeAll(instructions, context: context)
}
