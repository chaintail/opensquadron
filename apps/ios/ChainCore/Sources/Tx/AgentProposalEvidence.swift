import CryptoKit
import Foundation

/// A receipt for the agent's proposal creation, never a verdict on the plan,
/// explanation, policy, simulation, approval or subsequent execution.
public struct AgentProposalEvidence: Equatable, Sendable {
    public let agent: String
    public let multisig: String
    public let index: String
    public let runID: String
    public let signature: String
    public let createdAtSlot: UInt64
    public let readAtSlot: UInt64
    public let buffered: Bool

    public enum Failure: Error, Equatable {
        case reference, history, accounts, role, plan, envelope
    }

    /// The logged signature locates the exact proposal creation. Neither the
    /// server's chosen text nor a memo found on its own establishes authorship.
    public static func read(
        rpc: SolanaRpcClient, multisig: String, member: String, agent: String, index: String,
        runID: String, signature: String, plan: InnerPlan
    ) async throws -> Self {
        guard member != agent, SigningWalletKey.isValid(agent), SigningWalletKey.isValid(member),
              ByteCodec.isValidU64(index), let number = UInt64(index), number > 0,
              (1...64).contains(runID.utf8.count), runID.utf8.enumerated().allSatisfy({ offset, c in
                  (48...57).contains(c) || (65...90).contains(c) || (97...122).contains(c) ||
                      (offset > 0 && (c == 45 || c == 95))
              }), plan.memo == "agent:" + runID, (1...255).contains(plan.instructions.count),
              plan.lookupTables.count <= 32, Set(plan.lookupTables).count == plan.lookupTables.count,
              let vaultIndex = UInt8(exactly: plan.vaultIndex),
              let ephemeral = UInt8(exactly: plan.ephemeralSigners)
        else { throw Failure.reference }
        let sig = try Base58.decodeSignature(signature)
        let transaction = try SquadsPda.transaction(multisig: multisig, index: index).address
        let proposal = try SquadsPda.proposal(multisig: multisig, index: index).address
        let vault = try SquadsPda.vault(multisig: multisig, index: vaultIndex).address
        try await rpc.verifyMainnet()
        // The proposal-only writer has a pinned v0 envelope and fee policy.
        // A readable v1 activity record cannot establish that writer's proof.
        let (a, b) = try await rpc.historyPair(.getTransaction, params: [
            .string(signature),
            .object(["commitment": .string("finalized"), "encoding": .string("base64"),
                     "maxSupportedTransactionVersion": .int(0)])
        ])
        try Task.checkCancellation()
        guard let slotText = a["slot"]?.numberLexeme, let slot = UInt64(slotText),
              slot > 0, String(slot) == slotText, a["slot"] == b["slot"],
              a["version"] == .int(0), b["version"] == .int(0),
              a["meta"]?["err"] == .null, b["meta"]?["err"] == .null,
              a["transaction"] == b["transaction"], let pair = a["transaction"]?.arrayValue,
              pair.count == 2, pair[1] == .string("base64"), let encoded = pair[0].stringValue,
              encoded.utf8.count <= 1_644 else { throw Failure.history }
        let wire = try ByteCodec.decodeCanonicalBase64(encoded)
        guard (65...1_232).contains(wire.count), wire.first == 1, wire[1..<65] == sig,
              try Curve25519.Signing.PublicKey(rawRepresentation: Base58.decodePublicKey(agent))
                .isValidSignature(sig, for: wire.dropFirst(65)) else { throw Failure.history }

        let addresses = [multisig, transaction, proposal] + plan.lookupTables.map(\.value)
        let batch = try await rpc.readVerified(addresses, commitment: .finalized, minContextSlot: slot)
        try Task.checkCancellation()
        guard batch.accounts.count == addresses.count, let readSlot = batch.accounts[0]?.slot,
              let account = batch.accounts[0], let stored = batch.accounts[1], let proposalAccount = batch.accounts[2]
        else { throw Failure.accounts }
        let squad = try SquadsAccounts.decodeVerifiedMultisig(account)
        let tx = try SquadsAccounts.decodeVerifiedVaultTransaction(stored, multisig: multisig, index: index)
        _ = try SquadsAccounts.decodeVerifiedProposal(proposalAccount, multisig: multisig, index: index)
        guard let high = UInt64(squad.transactionIndex), high >= number, tx.creator == agent,
              squad.members.contains(where: { $0.key == member }),
              squad.members.contains(where: { $0.key == agent && $0.permissions.mask == 1 })
        else { throw Failure.role }
        guard tx.vaultIndex == vaultIndex, tx.ephemeralSignerBumps.count == Int(ephemeral)
        else { throw Failure.plan }
        // The writer tries inline first even if the plan advertises ALTs.
        // If the recorded bytes use lookups, resolve against actual table bytes
        // from the very same paired read. Never use service-provided addresses.
        var tables: [LookupTableAccount] = []
        if !tx.message.addressTableLookups.isEmpty {
            for account in batch.accounts.dropFirst(3) {
                guard let account else { throw Failure.plan }
                let table = try LookupTables.decode(account)
                guard table.deactivationSlot == String(UInt64.max), table.lastExtendedSlot < readSlot
                else { throw Failure.plan }
                tables.append(table)
            }
        }
        var signers = Set([vault])
        for i in 0..<ephemeral {
            signers.insert(try SquadsPda.ephemeralSigner(transaction: transaction, index: i).address)
        }
        let instructions = try plan.instructions.map { instruction -> ResolvedInstruction in
            guard instruction.programId.value != DecodePrograms.computeBudget,
                  instruction.keys.count <= 255, instruction.dataB64.utf8.count <= 13_504,
                  instruction.keys.allSatisfy({ !$0.isSigner || signers.contains($0.pubkey.value) })
            else { throw Failure.plan }
            return ResolvedInstruction(
                programId: instruction.programId.value,
                accounts: instruction.keys.map {
                    ResolvedAccountMeta(pubkey: $0.pubkey.value, isSigner: $0.isSigner, isWritable: $0.isWritable)
                },
                dataHex: ByteCodec.hexEncode(try ByteCodec.decodeCanonicalBase64(instruction.dataB64))
            )
        }
        let compiled = try StoredMessageCodec.compile(
            vault: vault, blockhash: SquadsPda.systemProgramId, instructions: instructions, lookupTables: tables
        )
        guard compiled.message == tx.message, let hex = compiled.compactHex, hex.utf8.count <= 20_256
        else { throw Failure.plan }
        let buffered = try verifyEnvelope(
            Data(wire.dropFirst(65)), multisig: multisig, agent: agent, transaction: transaction, proposal: proposal,
            index: number, vault: vaultIndex, ephemeral: ephemeral, compact: ByteCodec.hexDecode(hex), memo: "agent:" + runID
        )
        try Task.checkCancellation()
        return Self(agent: agent, multisig: multisig, index: index, runID: runID, signature: signature,
                    createdAtSlot: slot, readAtSlot: readSlot, buffered: buffered)
    }

    /// Canonical outer v0 format emitted by packages/squads/src/write.
    /// One signer, a compute budget pair, create, proposal and zero outer ALTs.
    /// Refuse extra instructions, privilege changes or non-canonical lengths.
    private static func verifyEnvelope(
        _ bytes: Data, multisig: String, agent: String, transaction: String, proposal: String,
        index: UInt64, vault: UInt8, ephemeral: UInt8, compact: Data, memo: String
    ) throws -> Bool {
        var wire = DecodeCursor(Array(bytes))
        guard try wire.take(4) == [0x80, 1, 0, 3] else { throw Failure.envelope }
        let count = try wire.u8()
        let buffered = count == 8
        guard buffered || count == 7 else { throw Failure.envelope }
        let keys = try (0..<count).map { _ in try wire.pubkeyString() }
        let buffer: [String] = buffered ? [keys[3]] : []
        let expected = [agent, multisig, transaction] + buffer +
            [proposal, DecodePrograms.computeBudget, SquadsPda.programId, SquadsPda.systemProgramId]
        guard keys == expected, Set(keys).count == keys.count else { throw Failure.envelope }
        if buffered {
            var matched = false
            for i in UInt8.min...UInt8.max {
                try Task.checkCancellation()
                if try SquadsPda.transactionBuffer(multisig: multisig, creator: agent, bufferIndex: i).address == keys[3] {
                    matched = true
                    break
                }
            }
            guard matched else { throw Failure.envelope }
        }
        _ = try wire.take(32)
        let compute = count - 3, squads = count - 2, system = count - 1
        guard try wire.take(5) == [4, compute, 0, 5, 2] else { throw Failure.envelope }
        let units = try wire.u32()
        guard (100_000...1_400_000).contains(units),
              try wire.take(4) == [compute, 0, 9, 3],
              try wire.u64() <= 5_000_000_000_000 / UInt64(units) else { throw Failure.envelope }

        let createKeys: [UInt8] = buffered ? [squads, 7, 1, 2, 0, 0, system, 3, 0] : [squads, 5, 1, 2, 0, 0, system]
        let discriminator: [UInt8] = buffered ? [222, 54, 149, 68, 87, 246, 48, 231] : [48, 250, 78, 168, 208, 226, 218, 211]
        let payload = buffered ? Data(repeating: 0, count: 6) : compact
        let length = 8 + 2 + 4 + payload.count + 1 + 4 + memo.utf8.count
        guard length <= 1_232, try wire.take(createKeys.count) == createKeys else { throw Failure.envelope }
        let encodedLength = length < 128 ? [UInt8(length)] : [UInt8(length & 127) | 128, UInt8(length >> 7)]
        guard try wire.take(encodedLength.count) == encodedLength, try wire.take(8) == discriminator,
              try wire.u8() == vault, try wire.u8() == ephemeral, try wire.u32() == UInt32(payload.count),
              try wire.take(payload.count) == Array(payload), try wire.u8() == 1,
              try wire.u32() == UInt32(memo.utf8.count), try wire.take(memo.utf8.count) == Array(memo.utf8)
        else { throw Failure.envelope }
        guard try wire.take(8) == [squads, 5, 1, count - 4, 0, 0, system, 17],
              try wire.take(8) == [220, 60, 73, 224, 30, 108, 79, 159],
              try wire.u64() == index, try wire.u8() == 0, try wire.u8() == 0, wire.remaining == 0
        else { throw Failure.envelope }
        return buffered
    }
}
