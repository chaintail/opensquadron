import Foundation

/// Pure local builder for unsigned v0 `vault_transaction_execute` transactions (and `multisig_create_v2`).
/// Callers must pass account bytes and lookup tables verified through `SolanaRpcClient.readVerified`.
public enum ExecuteTransactionBuilder {
    public static func build(
        multisig: String,
        transactionIndex: String,
        member: String,
        blockhash: String,
        vaultTransactionData: Data,
        lookupTables: [LookupTableAccount] = [],
        computeBudget: ComputeBudgetOptions = ComputeBudgetOptions(),
        prelude: [TransactionInstruction] = [],
        allowAdditionalSigners: Bool = false,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> UnsignedTransaction {
        try validateKey(multisig, label: "multisig")
        try validateKey(member, label: "member")
        try validateKey(blockhash, label: "blockhash")
        try validateKey(programId, label: "programId")
        guard ByteCodec.isValidU64(transactionIndex) else {
            throw TransactionBuildError.invalidArgument("Invalid u64 transactionIndex: \(transactionIndex)")
        }

        for ix in prelude {
            if ix.programId == programId
                || ix.programId == SquadsPda.programId
                || ix.programId == SquadsInstructions.computeBudgetProgramId
                || ix.programId == SquadsPda.systemProgramId
            {
                throw TransactionBuildError.unsafePrelude(
                    "Venue prelude cannot invoke Squads, ComputeBudget or System programs"
                )
            }
            if ix.accounts.contains(where: { $0.isSigner || $0.pubkey == member }) {
                throw TransactionBuildError.unsafePrelude(
                    "Venue prelude cannot mark signers or reference the executing member"
                )
            }
        }

        var payload: [String: JSONValue] = [
            "multisig": .string(multisig),
            "transactionIndex": .string(transactionIndex),
            "member": .string(member),
            "feePayer": .string(member),
            "blockhash": .string(blockhash),
            "vaultTransactionDataHex": .string(ByteCodec.hexEncode(vaultTransactionData)),
            "lookupTables": StoredMessageCodec.encodeLookupTables(lookupTables),
            "allowAdditionalSigners": .bool(allowAdditionalSigners),
            "programId": .string(programId),
        ]
        if !computeBudget.isEmpty {
            payload["computeBudget"] = try computeBudget.toJSONValue()
        }
        if !prelude.isEmpty {
            payload["prelude"] = .array(prelude.map { ix in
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
            })
        }

        let runtime = try core ?? EmbeddedCore.shared()
        let raw: String
        do {
            raw = try runtime.invokeJSON(
                method: "buildExecuteTransaction",
                inputJSON: StrictJSON.stringify(.object(payload), sortedKeys: false)
            )
        } catch let error as ChainCoreError {
            if case .javascriptException(let message) = error {
                if message.contains("prelude") {
                    throw TransactionBuildError.unsafePrelude(message)
                }
                if message.contains("Proposal account cannot be writable")
                    || message.contains("Remaining accounts")
                    || message.contains("external signer")
                    || message.contains("VaultTransaction")
                    || message.contains("Ephemeral signer")
                {
                    throw TransactionBuildError.unsafeInnerTransaction(message)
                }
            }
            throw TransactionBuildError.buildFailed(error.localizedDescription)
        }

        let tx = try JSONDecoder().decode(UnsignedTransaction.self, from: Data(raw.utf8))
        guard tx.byteLength <= 1232 else {
            throw TransactionBuildError.buildFailed("Built execute transaction exceeds 1232-byte packet limit")
        }
        if !allowAdditionalSigners {
            guard tx.requiredSigners == [member] else {
                throw TransactionBuildError.unsafeInnerTransaction("Phone execute requires an additional external signer")
            }
        }
        return tx
    }

    public static func buildMultisigCreateV2(
        blockhash: String,
        treasury: String,
        configAuthority: String?,
        createKey: String,
        creator: String,
        multisigPda: String,
        threshold: UInt16,
        members: [StoredMember],
        timeLock: UInt32,
        rentCollector: String?,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> UnsignedTransaction {
        try validateKey(blockhash, label: "blockhash")
        try validateKey(treasury, label: "treasury")
        if let authority = configAuthority {
            try validateKey(authority, label: "configAuthority")
        }
        try validateKey(createKey, label: "createKey")
        try validateKey(creator, label: "creator")
        try validateKey(multisigPda, label: "multisigPda")
        if let collector = rentCollector {
            try validateKey(collector, label: "rentCollector")
        }
        try validateKey(programId, label: "programId")

        let payload: JSONValue = .object([
            "blockhash": .string(blockhash),
            "treasury": .string(treasury),
            "configAuthority": configAuthority.map { .string($0) } ?? .null,
            "createKey": .string(createKey),
            "creator": .string(creator),
            "multisigPda": .string(multisigPda),
            "threshold": .int(Int(threshold)),
            "members": .array(members.map { m in
                .object([
                    "key": .string(m.key),
                    "permissions": .object(["mask": .int(Int(m.permissions.mask))]),
                ])
            }),
            "timeLock": .uint64(UInt64(timeLock)),
            "rentCollector": rentCollector.map { .string($0) } ?? .null,
            "programId": .string(programId),
        ])

        let runtime = try core ?? EmbeddedCore.shared()
        let raw: String
        do {
            raw = try runtime.invokeJSON(
                method: "buildMultisigCreateV2Transaction",
                inputJSON: StrictJSON.stringify(payload, sortedKeys: false)
            )
        } catch let error as ChainCoreError {
            throw TransactionBuildError.buildFailed(error.localizedDescription)
        }
        return try JSONDecoder().decode(UnsignedTransaction.self, from: Data(raw.utf8))
    }

    private static func validateKey(_ key: String, label: String) throws {
        do {
            try Base58.decodePublicKey(key)
        } catch {
            throw TransactionBuildError.invalidArgument("Invalid \(label) public key")
        }
    }
}
