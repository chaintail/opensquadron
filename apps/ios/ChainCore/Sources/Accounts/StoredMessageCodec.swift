import Foundation

/// Account reference in a resolved inner instruction.
public struct ResolvedAccountMeta: Sendable, Equatable, Codable {
    public let pubkey: String
    public let isSigner: Bool
    public let isWritable: Bool

    public init(pubkey: String, isSigner: Bool, isWritable: Bool) {
        self.pubkey = pubkey
        self.isSigner = isSigner
        self.isWritable = isWritable
    }
}

/// Decompiled inner instruction after resolving static and lookup-table accounts.
public struct ResolvedInstruction: Sendable, Equatable, Codable {
    public let programId: String
    public let accounts: [ResolvedAccountMeta]
    public let dataHex: String
    public let dataB64: String?

    public init(
        programId: String,
        accounts: [ResolvedAccountMeta],
        dataHex: String,
        dataB64: String? = nil
    ) {
        self.programId = programId
        self.accounts = accounts
        self.dataHex = dataHex
        self.dataB64 = dataB64
    }
}

/// Output of compact/stored inner message encoding, decoding and lookup-table decompilation.
public struct DecodedMessageResult: Sendable, Equatable, Codable {
    public let compactHex: String?
    public let storedBorshHex: String
    public let message: StoredMessage
    public let resolvedInstructions: [ResolvedInstruction]

    public init(
        compactHex: String?,
        storedBorshHex: String,
        message: StoredMessage,
        resolvedInstructions: [ResolvedInstruction]
    ) {
        self.compactHex = compactHex
        self.storedBorshHex = storedBorshHex
        self.message = message
        self.resolvedInstructions = resolvedInstructions
    }
}

/// Encodes, decodes and decompiles Squads stored (Borsh) and compact (SmallVec) inner messages.
/// Callers must pass only lookup tables verified through `SolanaRpcClient.getLookupTables`.
public enum StoredMessageCodec {
    public static func decodeStoredBorsh(
        _ data: Data,
        lookupTables: [LookupTableAccount] = [],
        core: EmbeddedCore? = nil
    ) throws -> DecodedMessageResult {
        try invoke(payload: .object([
            "mode": .string("borsh"),
            "dataHex": .string(ByteCodec.hexEncode(data)),
            "lookupTables": encodeLookupTables(lookupTables),
        ]), core: core)
    }

    public static func decodeCompact(
        _ data: Data,
        lookupTables: [LookupTableAccount] = [],
        core: EmbeddedCore? = nil
    ) throws -> DecodedMessageResult {
        try invoke(payload: .object([
            "mode": .string("compact"),
            "dataHex": .string(ByteCodec.hexEncode(data)),
            "lookupTables": encodeLookupTables(lookupTables),
        ]), core: core)
    }

    public static func compile(
        vault: String,
        blockhash: String,
        instructions: [ResolvedInstruction],
        lookupTables: [LookupTableAccount] = [],
        core: EmbeddedCore? = nil
    ) throws -> DecodedMessageResult {
        try Base58.decodePublicKey(vault)
        try Base58.decodePublicKey(blockhash)
        let ixValues: [JSONValue] = instructions.map { ix in
            .object([
                "programId": .string(ix.programId),
                "accounts": .array(ix.accounts.map { meta in
                    .object([
                        "pubkey": .string(meta.pubkey),
                        "isSigner": .bool(meta.isSigner),
                        "isWritable": .bool(meta.isWritable),
                    ])
                }),
                "dataHex": .string(ix.dataHex),
            ])
        }
        return try invoke(payload: .object([
            "mode": .string("compile"),
            "vault": .string(vault),
            "blockhash": .string(blockhash),
            "instructions": .array(ixValues),
            "lookupTables": encodeLookupTables(lookupTables),
        ]), core: core)
    }

    public static func decompile(
        _ message: StoredMessage,
        lookupTables: [LookupTableAccount] = [],
        core: EmbeddedCore? = nil
    ) throws -> [ResolvedInstruction] {
        let messageData = try JSONEncoder().encode(message)
        let messageJSON = try StrictJSON.parse(messageData)
        let result = try invoke(payload: .object([
            "mode": .string("decompile"),
            "message": messageJSON,
            "lookupTables": encodeLookupTables(lookupTables),
        ]), core: core)
        return result.resolvedInstructions
    }

    internal static func encodeLookupTables(_ tables: [LookupTableAccount]) -> JSONValue {
        .array(tables.map { table in
            .object([
                "key": .string(table.address),
                "authority": table.authority.map { .string($0) } ?? .null,
                "deactivationSlot": .string(table.deactivationSlot),
                "lastExtendedSlot": .uint64(table.lastExtendedSlot),
                "lastExtendedSlotStartIndex": .int(Int(table.lastExtendedSlotStartIndex)),
                "addresses": .array(table.addresses.map { .string($0) }),
            ])
        })
    }

    private static func invoke(payload: JSONValue, core: EmbeddedCore?) throws -> DecodedMessageResult {
        let runtime = try core ?? EmbeddedCore.shared()
        let raw = try runtime.invokeJSON(
            method: "decodeMessage",
            inputJSON: StrictJSON.stringify(payload, sortedKeys: false)
        )
        return try JSONDecoder().decode(DecodedMessageResult.self, from: Data(raw.utf8))
    }
}
