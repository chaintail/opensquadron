import Foundation

/// An import carries instructions only. The app chooses the fee payer, vault and RPC pair.
/// There is no importer-supplied outer transaction, signature, blockhash or approval.
public struct VaultProposalRequest: Sendable, Equatable {
    public let multisig: String
    public let creator: String
    public let vaultIndex: UInt8
    public let instructions: [ResolvedInstruction]
    public let memo: String?

    public init(
        multisig: String, creator: String, vaultIndex: UInt8,
        instructions: [ResolvedInstruction], memo: String? = nil
    ) {
        self.multisig = multisig
        self.creator = creator
        self.vaultIndex = vaultIndex
        self.instructions = instructions
        self.memo = memo
    }
}

/// An unsigned, inline vault transaction and active proposal. Wallet handoff requires a
/// ReviewedVaultProposal from the composer, including both independent simulations.
public struct BuiltVaultProposal: Sendable, Equatable {
    public let request: VaultProposalRequest
    public let transactionIndex: String
    public let vault: String
    public let transactionAddress: String
    public let proposalAddress: String
    public let message: StoredMessage
    public let decoded: DecodeResult
    public let outerInstructions: [TransactionInstruction]
    public let transaction: UnsignedTransaction
    let simulation: UnsignedTransaction
}

public enum VaultProposalBuilder {
    private static let invalid = TransactionBuildError.unsafeInnerTransaction(
        "Use supported vault instructions with a single vault signer."
    )

    public static func build(
        _ request: VaultProposalRequest, transactionIndex: String, blockhash: String
    ) throws -> BuiltVaultProposal {
        try build(request, transactionIndex: transactionIndex, blockhash: blockhash, swap: nil, tables: [])
    }

    static func build(
        _ request: VaultProposalRequest, transactionIndex: String, blockhash: String,
        swap: JupiterSwap?, tables: [LookupTableAccount]
    ) throws -> BuiltVaultProposal {
        guard tables.isEmpty || swap != nil else { throw invalid }
        guard ByteCodec.isValidU64(transactionIndex), transactionIndex != "0",
              request.creator != request.multisig, (1...32).contains(request.instructions.count)
        else { throw invalid }
        if let memo = request.memo {
            guard (1...128).contains(memo.utf8.count),
                  memo.rangeOfCharacter(from: .controlCharacters) == nil
            else { throw TransactionBuildError.invalidArgument("Use a short, single-line memo.") }
        }
        try Base58.decodePublicKey(request.creator)
        try Base58.decodePublicKey(blockhash)
        let vault = try SquadsPda.vault(multisig: request.multisig, index: request.vaultIndex).address
        let tx = try SquadsPda.transaction(multisig: request.multisig, index: transactionIndex).address
        let proposal = try SquadsPda.proposal(multisig: request.multisig, index: transactionIndex).address
        let forbidden = Set([request.multisig, tx, proposal, SquadsPda.programId])
        guard vault != request.creator, !forbidden.contains(request.creator) else { throw invalid }

        let instructions = request.instructions
        let programs = Set(instructions.map(\.programId))
        let accounts = instructions.flatMap(\.accounts)
        guard accounts.contains(where: \.isSigner),
              !programs.contains(DecodePrograms.computeBudget), programs.isDisjoint(with: forbidden),
              !programs.contains(vault), !programs.contains(request.creator)
        else { throw invalid }
        for ix in instructions {
            try Base58.decodePublicKey(ix.programId)
            guard ix.accounts.count <= 64, ix.dataHex.utf8.count <= 2_464 else { throw invalid }
            let raw = try ByteCodec.hexDecode(ix.dataHex)
            if let b64 = ix.dataB64, raw.base64EncodedString() != b64 { throw invalid }
            for key in ix.accounts {
                try Base58.decodePublicKey(key.pubkey)
                guard (!key.isSigner || key.pubkey == vault),
                      !forbidden.contains(key.pubkey),
                      !(key.isWritable && programs.contains(key.pubkey))
                else { throw invalid }
            }
        }

        let compiled = try StoredMessageCodec.compile(
            vault: vault, blockhash: SquadsPda.systemProgramId, instructions: instructions, lookupTables: tables
        )
        guard let hex = compiled.compactHex else { throw invalid }
        let compact = try ByteCodec.hexDecode(hex)
        // Parse the actual SmallVec payload independently in Swift. Account indices and
        // global privileges must match the submitted instructions, including aliases.
        let message = try StoredMessages.parse(compact, encoding: .compact)
        guard message == compiled.message, message.accountKeys.first == vault,
              message.numSigners == 1, message.numWritableSigners == 1,
              message.instructions.count == instructions.count
        else { throw invalid }
        try checkContents(message, instructions: instructions, payer: vault, tables: tables)
        let decoded: DecodeResult
        if let swap {
            let resolved = try StoredMessageCodec.decompile(message, lookupTables: tables)
            guard swap.instructions == instructions, request.memo == nil,
                  try JupiterSwap.authenticate(resolved, vault: vault, form: .stored) == swap
            else { throw invalid }
            decoded = try swap.decoded
        } else {
            let context = DecodeContext(vault: vault, requireVerifiedPortfolioOwners: true)
            decoded = try StoredMessages.decode(message, context: context)
        }
        guard !decoded.actions.isEmpty,
              !decoded.actions.contains(where: { if case .unknown = $0 { return true }; return false }),
              !decoded.flags.contains(where: { $0.code == .UNKNOWN_PROGRAM || $0.severity == .danger })
        else { throw TransactionBuildError.unsafeInnerTransaction("A vault instruction could not be verified.") }

        let creator = JSONValue.string(request.creator)
        let multisig = JSONValue.string(request.multisig)
        let create = try SquadsInstructions.build(
            builder: "createVaultTransactionCreateInstruction",
            accounts: .object([
                "multisig": multisig, "transaction": .string(tx), "creator": creator, "rentPayer": creator
            ]),
            args: .object(["args": .object([
                "vaultIndex": .int(Int(request.vaultIndex)), "ephemeralSigners": .int(0),
                "transactionMessage": .array(compact.map { .int(Int($0)) }),
                "memo": request.memo.map(JSONValue.string) ?? .null
            ])])
        )
        let propose = try SquadsInstructions.build(
            builder: "createProposalCreateInstruction",
            accounts: .object([
                "multisig": multisig, "proposal": .string(proposal), "creator": creator, "rentPayer": creator
            ]),
            args: .object(["args": .object(["transactionIndex": .string(transactionIndex), "draft": .bool(false)])])
        )
        let outer = try [
            SquadsInstructions.setComputeUnitLimit(200_000),
            SquadsInstructions.setComputeUnitPrice(microLamports: "0"), create, propose
        ]
        let transaction = try unsigned(
            instructions: outer.map(resolved), payer: request.creator, blockhash: blockhash,
            signers: [request.creator], names: ["vault_transaction_create", "proposal_create"]
        )
        // This zero-signature envelope is only for simulation. Its fee payer is separate
        // from the vault, so the vault debit excludes network charges paid by the member.
        let simulation: UnsignedTransaction
        if let swap {
            simulation = try swapSimulation(swap, payer: request.creator, blockhash: blockhash, tables: tables)
        } else {
            simulation = try unsigned(
                instructions: [resolved(SquadsInstructions.setComputeUnitLimit(400_000))] + instructions,
                payer: request.creator, blockhash: blockhash, signers: [request.creator, vault], names: nil
            )
        }
        return BuiltVaultProposal(
            request: request, transactionIndex: transactionIndex, vault: vault, transactionAddress: tx,
            proposalAddress: proposal, message: message, decoded: decoded, outerInstructions: outer,
            transaction: transaction, simulation: simulation
        )
    }

    static func resolved(_ ix: TransactionInstruction) -> ResolvedInstruction {
        ResolvedInstruction(
            programId: ix.programId,
            accounts: ix.accounts.map {
                ResolvedAccountMeta(pubkey: $0.pubkey, isSigner: $0.isSigner, isWritable: $0.isWritable)
            },
            dataHex: ix.dataHex
        )
    }

    private static func checkContents(
        _ message: StoredMessage, instructions: [ResolvedInstruction], payer: String, tables: [LookupTableAccount]
    ) throws {
        var writable: [String] = []
        var readonly: [String] = []
        var seen = Set<String>()
        for lookup in message.addressTableLookups {
            guard seen.insert(lookup.accountKey).inserted,
                  let table = tables.first(where: { $0.address == lookup.accountKey }),
                  table.deactivationSlot == String(UInt64.max),
                  !lookup.writableIndexes.isEmpty || !lookup.readonlyIndexes.isEmpty
            else { throw invalid }
            for i in lookup.writableIndexes {
                guard Int(i) < table.addresses.count else { throw invalid }
                writable.append(table.addresses[Int(i)])
            }
            for i in lookup.readonlyIndexes {
                guard Int(i) < table.addresses.count else { throw invalid }
                readonly.append(table.addresses[Int(i)])
            }
        }
        let keys = message.accountKeys + writable + readonly
        let accounts = instructions.flatMap(\.accounts)
        let expectedWritable = Set(accounts.filter(\.isWritable).map(\.pubkey) + [payer])
        let expectedSigners = Set(accounts.filter(\.isSigner).map(\.pubkey) + [payer])
        let expectedKeys = Set(accounts.map(\.pubkey) + instructions.map(\.programId) + [payer])
        let signerCount = Int(message.numSigners)
        guard keys.count <= 256, Set(keys) == expectedKeys, keys.count == expectedKeys.count,
              signerCount + Int(message.numWritableNonSigners) <= message.accountKeys.count,
              message.numWritableSigners <= message.numSigners,
              Set(keys.prefix(signerCount)) == expectedSigners,
              Set(keys.prefix(Int(message.numWritableSigners)) +
                  keys.dropFirst(signerCount).prefix(Int(message.numWritableNonSigners))).union(writable) == expectedWritable,
              instructions.count == message.instructions.count
        else { throw invalid }
        for (source, ix) in zip(instructions, message.instructions) {
            guard keys.indices.contains(Int(ix.programIdIndex)), keys[Int(ix.programIdIndex)] == source.programId,
                  ix.accountIndexes.allSatisfy({ keys.indices.contains(Int($0)) }),
                  ix.accountIndexes.map({ keys[Int($0)] }) == source.accounts.map(\.pubkey),
                  try Data(ix.data) == ByteCodec.hexDecode(source.dataHex)
            else { throw invalid }
        }
    }

    static func swapSimulation(
        _ swap: JupiterSwap, payer: String, blockhash: String, tables: [LookupTableAccount]
    ) throws -> UnsignedTransaction {
        let budget = try [SquadsInstructions.setComputeUnitLimit(1_400_000), SquadsInstructions.requestHeapFrame(262_144)]
        return try unsigned(
            instructions: budget.map(resolved) + swap.instructions, payer: payer, blockhash: blockhash,
            signers: [payer, swap.vault], names: nil, tables: tables
        )
    }

    /// Solana v0 shortvec framing, with a zeroed signature for each required signer.
    /// Only guarded swap simulations can use the verified lookup tables.
    static func unsigned(
        instructions: [ResolvedInstruction], payer: String, blockhash: String, signers: [String], names: [String]?,
        tables: [LookupTableAccount] = []
    ) throws -> UnsignedTransaction {
        // Squads permits inner programs in a table. The simulation envelope invokes
        // them directly, so reserve those slots with the static payer during compilation.
        // The resulting lookups are checked against the original on-chain addresses.
        let programs = Set(instructions.map(\.programId))
        let available = tables.map { table in
            LookupTableAccount(
                address: table.address, authority: table.authority, deactivationSlot: table.deactivationSlot,
                lastExtendedSlot: table.lastExtendedSlot, lastExtendedSlotStartIndex: table.lastExtendedSlotStartIndex,
                addresses: table.addresses.map { programs.contains($0) ? payer : $0 }
            )
        }
        let message = try StoredMessageCodec.compile(
            vault: payer, blockhash: blockhash, instructions: instructions, lookupTables: available
        ).message
        try checkContents(message, instructions: instructions, payer: payer, tables: tables)
        let count = Int(message.numSigners)
        let other = message.accountKeys.count - count - Int(message.numWritableNonSigners)
        guard message.instructions.allSatisfy({ Int($0.programIdIndex) < message.accountKeys.count }),
              message.numWritableSigners <= message.numSigners,
              Array(message.accountKeys.prefix(count)) == signers, let readonly = UInt8(exactly: other)
        else { throw invalid }
        var data = Data([0x80, message.numSigners, message.numSigners - message.numWritableSigners, readonly])
        func length(_ value: Int) throws {
            guard value <= 1_232 else { throw invalid }
            if value < 128 {
                data.append(UInt8(value))
            } else {
                data.append(UInt8(value & 127) | 128)
                data.append(UInt8(value >> 7))
            }
        }
        try length(message.accountKeys.count)
        for key in message.accountKeys { data.append(try Base58.decodePublicKey(key)) }
        data.append(try Base58.decodePublicKey(blockhash))
        try length(message.instructions.count)
        for ix in message.instructions {
            data.append(ix.programIdIndex)
            try length(ix.accountIndexes.count)
            data.append(contentsOf: ix.accountIndexes)
            try length(ix.data.count)
            data.append(contentsOf: ix.data)
        }
        try length(message.addressTableLookups.count)
        for lookup in message.addressTableLookups {
            data.append(try Base58.decodePublicKey(lookup.accountKey))
            try length(lookup.writableIndexes.count)
            data.append(contentsOf: lookup.writableIndexes)
            try length(lookup.readonlyIndexes.count)
            data.append(contentsOf: lookup.readonlyIndexes)
        }
        let wire = Data([message.numSigners]) + Data(repeating: 0, count: 64 * count) + data
        guard wire.count <= 1_232 else {
            throw TransactionBuildError.invalidArgument("This proposal is too large for one transaction.")
        }
        return UnsignedTransaction(
            version: .v0, wireHex: ByteCodec.hexEncode(wire), wireB64: wire.base64EncodedString(),
            messageHex: ByteCodec.hexEncode(data), byteLength: wire.count, requiredSigners: signers,
            signatures: Array(repeating: String(repeating: "0", count: 128), count: count),
            squadsInstructions: names
        )
    }
}
