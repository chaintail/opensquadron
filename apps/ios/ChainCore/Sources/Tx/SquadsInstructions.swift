import Foundation

/// Pure local instruction builders routed through the G-JS0 embedded JavaScriptCore core.
/// No RPC or server call is ever made inside these builders.
public enum SquadsInstructions {
    public static let computeBudgetProgramId = "ComputeBudget111111111111111111111111111111"

    public static func proposalApprove(
        multisig: String,
        transactionIndex: String,
        member: String,
        memo: String? = nil,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        try buildVoteInstruction(
            builder: "proposalApprove",
            multisig: multisig,
            transactionIndex: transactionIndex,
            member: member,
            memo: memo,
            programId: programId,
            core: core
        )
    }

    public static func proposalReject(
        multisig: String,
        transactionIndex: String,
        member: String,
        memo: String? = nil,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        try buildVoteInstruction(
            builder: "proposalReject",
            multisig: multisig,
            transactionIndex: transactionIndex,
            member: member,
            memo: memo,
            programId: programId,
            core: core
        )
    }

    public static func proposalCancel(
        multisig: String,
        transactionIndex: String,
        member: String,
        memo: String? = nil,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        try buildVoteInstruction(
            builder: "proposalCancel",
            multisig: multisig,
            transactionIndex: transactionIndex,
            member: member,
            memo: memo,
            programId: programId,
            core: core
        )
    }

    public static func proposalCancelV2(
        multisig: String,
        transactionIndex: String,
        member: String,
        memo: String? = nil,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        try buildVoteInstruction(
            builder: "proposalCancelV2",
            multisig: multisig,
            transactionIndex: transactionIndex,
            member: member,
            memo: memo,
            programId: programId,
            core: core
        )
    }

    public static func vaultTransactionExecute(
        multisig: String,
        transactionIndex: String,
        member: String,
        vaultTransactionData: Data,
        lookupTables: [LookupTableAccount] = [],
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        try validateKey(multisig, label: "multisig")
        try validateKey(member, label: "member")
        try validateKey(programId, label: "programId")
        guard ByteCodec.isValidU64(transactionIndex) else {
            throw TransactionBuildError.invalidArgument("Invalid u64 transactionIndex: \(transactionIndex)")
        }
        return try invokeBuild(.object([
            "builder": .string("instructions.vaultTransactionExecute"),
            "multisig": .string(multisig),
            "transactionIndex": .string(transactionIndex),
            "member": .string(member),
            "vaultTransactionDataHex": .string(ByteCodec.hexEncode(vaultTransactionData)),
            "lookupTables": StoredMessageCodec.encodeLookupTables(lookupTables),
            "programId": .string(programId),
        ]), core: core)
    }

    public static func setComputeUnitLimit(
        _ units: UInt32,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        guard units >= 1 && units <= 1_400_000 else {
            throw TransactionBuildError.invalidArgument("Compute unit limit out of range")
        }
        return try invokeBuild(.object([
            "builder": .string("ComputeBudgetProgram.setComputeUnitLimit"),
            "args": .object(["units": .uint64(UInt64(units))]),
        ]), core: core)
    }

    public static func requestHeapFrame(
        _ bytes: UInt32,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        guard bytes >= 32 * 1024 && bytes <= 256 * 1024 && bytes % 1024 == 0 else {
            throw TransactionBuildError.invalidArgument("Heap frame must be 32 KiB to 256 KiB in 1 KiB steps")
        }
        return try invokeBuild(.object([
            "builder": .string("ComputeBudgetProgram.requestHeapFrame"),
            "args": .object(["bytes": .uint64(UInt64(bytes))]),
        ]), core: core)
    }

    public static func setComputeUnitPrice(
        microLamports: String,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        guard ByteCodec.isValidU64(microLamports) else {
            throw TransactionBuildError.invalidArgument("Invalid microLamports u64 string")
        }
        return try invokeBuild(.object([
            "builder": .string("ComputeBudgetProgram.setComputeUnitPrice"),
            "args": .object(["microLamports": .string(microLamports)]),
        ]), core: core)
    }

    /// Invokes any pinned `@sqds/multisig` generated or ComputeBudget instruction builder by name.
    public static func build(
        builder: String,
        accounts: JSONValue? = nil,
        args: JSONValue? = nil,
        core: EmbeddedCore? = nil
    ) throws -> TransactionInstruction {
        var payload: [String: JSONValue] = ["builder": .string(builder)]
        if let accounts {
            payload["accounts"] = accounts
        }
        if let args {
            payload["args"] = args
        }
        return try invokeBuild(.object(payload), core: core)
    }

    private static func buildVoteInstruction(
        builder: String,
        multisig: String,
        transactionIndex: String,
        member: String,
        memo: String?,
        programId: String,
        core: EmbeddedCore?
    ) throws -> TransactionInstruction {
        try validateKey(multisig, label: "multisig")
        try validateKey(member, label: "member")
        try validateKey(programId, label: "programId")
        guard ByteCodec.isValidU64(transactionIndex) else {
            throw TransactionBuildError.invalidArgument("Invalid u64 transactionIndex: \(transactionIndex)")
        }
        if let memo, memo.utf8.count > 1232 {
            throw TransactionBuildError.invalidArgument("Memo exceeds transaction packet limit")
        }
        var payload: [String: JSONValue] = [
            "builder": .string(builder),
            "multisig": .string(multisig),
            "transactionIndex": .string(transactionIndex),
            "member": .string(member),
            "programId": .string(programId),
        ]
        if let memo {
            payload["memo"] = .string(memo)
        }
        return try invokeBuild(.object(payload), core: core)
    }

    private static func validateKey(_ key: String, label: String) throws {
        do {
            try Base58.decodePublicKey(key)
        } catch {
            throw TransactionBuildError.invalidArgument("Invalid \(label) public key")
        }
    }

    private static func invokeBuild(_ payload: JSONValue, core: EmbeddedCore?) throws -> TransactionInstruction {
        let runtime = try core ?? EmbeddedCore.shared()
        let raw: String
        do {
            raw = try runtime.invokeJSON(
                method: "buildInstruction",
                inputJSON: StrictJSON.stringify(payload, sortedKeys: false)
            )
        } catch let error as ChainCoreError {
            throw TransactionBuildError.buildFailed(error.localizedDescription)
        }
        return try JSONDecoder().decode(TransactionInstruction.self, from: Data(raw.utf8))
    }
}
