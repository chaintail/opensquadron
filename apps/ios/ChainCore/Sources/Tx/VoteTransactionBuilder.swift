import Foundation

/// Builds a single unsigned legacy Squads vote transaction (`approve`, `reject`, or `cancel` via `proposal_cancel_v2`).
/// Approve-and-execute is never combined here so time-lock invariants remain explicit.
public enum VoteTransactionBuilder {
    public static func build(
        multisig: String,
        transactionIndex: String,
        member: String,
        vote: ProposalVote,
        blockhash: String,
        memo: String? = nil,
        computeBudget: ComputeBudgetOptions = ComputeBudgetOptions(),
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
        if let memo, memo.utf8.count > 1232 {
            throw TransactionBuildError.invalidArgument("Memo exceeds transaction packet limit")
        }

        var payload: [String: JSONValue] = [
            "multisig": .string(multisig),
            "transactionIndex": .string(transactionIndex),
            "member": .string(member),
            "feePayer": .string(member),
            "vote": .string(vote.rawValue),
            "blockhash": .string(blockhash),
            "programId": .string(programId),
        ]
        if let memo {
            payload["memo"] = .string(memo)
        }
        if !computeBudget.isEmpty {
            payload["computeBudget"] = try computeBudget.toJSONValue()
        }

        let runtime = try core ?? EmbeddedCore.shared()
        let raw: String
        do {
            raw = try runtime.invokeJSON(
                method: "buildVoteTransaction",
                inputJSON: StrictJSON.stringify(.object(payload), sortedKeys: false)
            )
        } catch let error as ChainCoreError {
            throw TransactionBuildError.buildFailed(error.localizedDescription)
        }
        let tx = try JSONDecoder().decode(UnsignedTransaction.self, from: Data(raw.utf8))
        guard tx.requiredSigners == [member], tx.byteLength <= 1232 else {
            throw TransactionBuildError.buildFailed("Built vote transaction violated approver invariants")
        }
        return tx
    }

    private static func validateKey(_ key: String, label: String) throws {
        do {
            try Base58.decodePublicKey(key)
        } catch {
            throw TransactionBuildError.invalidArgument("Invalid \(label) public key")
        }
    }
}
