import Foundation

/// Independent proof for a web or mobile payment list. Only on-chain token
/// account contents can establish an existing destination's authority. A
/// prospective account is identified by its address until it exists.
public struct StoredPaymentReview: Equatable, Sendable {
    public let summary: VaultPaymentSummary
    public let accountRentLamports: UInt64
    public let newTokenAccounts: Set<String>
    public let vault: String
    public let payloadHash: String
    public let instructions: [ResolvedInstruction]
    private let accounts: [String: RpcAccountInfo]
    private let reserve: UInt64

    public static func read(
        state: VerifiedProposalState, actions: [DecodedAction], rpc: SolanaRpcClient, minimum: UInt64
    ) async throws -> Self {
        let stored = state.vaultTransaction
        let vault = try SquadsPda.vault(multisig: state.multisigAddress, index: stored.vaultIndex).address
        guard stored.multisig == state.multisigAddress, stored.index == state.transactionIndex,
              stored.ephemeralSignerBumps.isEmpty, stored.message.numSigners == 1,
              stored.message.numWritableSigners == 1, stored.message.accountKeys.first == vault,
              state.accountRead.match, state.accountRead.endpoints.count == 2,
              state.lookupTables.isEmpty || state.lookupTableRead?.match == true,
              state.lookupTables.allSatisfy({ $0.deactivationSlot == String(UInt64.max) && $0.lastExtendedSlot < minimum }),
              try StoredMessageCodec.decompile(stored.message, lookupTables: state.lookupTables) == state.resolvedInstructions
        else { throw VaultProposalError.changed }
        let keys = Set(state.resolvedInstructions.flatMap(\.accounts).map(\.pubkey)).union([vault])
        guard !keys.contains(state.transactionPda), !keys.contains(state.proposalPda),
              !keys.contains(state.multisigAddress), keys.count <= 100 else { throw VaultProposalError.changed }
        var spending = Set(state.resolvedInstructions.flatMap(\.accounts).filter(\.isWritable).map(\.pubkey))
        var sources = Set<String>()
        for action in actions {
            if case .transfer(let row) = action {
                sources.insert(row.from.value)
                spending.formUnion([row.from.value, row.to.value])
                if row.asset.mint.value != "SOL" { spending.insert(row.asset.mint.value) }
            }
        }
        let result = try await VaultPaymentAccounts.read(
            rpc: rpc, keys: keys, spending: spending, anchors: sources.union([vault]), minimum: minimum
        )
        guard result.endpoints == state.accountRead.endpoints,
              result.accounts.values.allSatisfy({ $0.slot >= minimum && keys.contains($0.address) })
        else { throw VaultProposalError.changed }
        let accounts = result.accounts
        let reserve = try await rpc.verifiedRent(byteCount: 0)
        var rent: [String: UInt64] = [:]
        for ix in state.resolvedInstructions where ix.programId == DecodePrograms.associatedToken {
            guard ix.accounts.count == 6 else { throw VaultProposalError.tokenAccount }
            let program = ix.accounts[5].pubkey
            if accounts[ix.accounts[1].pubkey] == nil, rent[program] == nil {
                rent[program] = try await rpc.verifiedRent(byteCount: program == DecodePrograms.token2022 ? 170 : 165)
            }
        }
        try Task.checkCancellation()
        return try Self(
            vault: vault, payloadHash: ByteCodec.sha256Hex(state.vaultTransactionData),
            instructions: state.resolvedInstructions, actions: actions, accounts: accounts,
            reserve: reserve, rentByProgram: rent
        )
    }

    init(
        vault: String, payloadHash: String, instructions: [ResolvedInstruction], actions: [DecodedAction],
        accounts: [String: RpcAccountInfo], reserve: UInt64, rentByProgram: [String: UInt64]
    ) throws {
        let failure = VaultProposalError.changed
        let vaultInfo = accounts[vault]
        guard let summary = VaultPaymentSummary(actions), summary.payments.count >= 2,
              !summary.hasOtherActions, instructions.count == actions.count,
              VaultTransferPlanner.system(vaultInfo) else { throw failure }
        self.summary = summary
        self.vault = vault
        self.payloadHash = payloadHash
        self.instructions = instructions
        self.reserve = reserve
        var snapshot = accounts
        var setups = [String: (mint: String, program: String)]()
        var paid = Set<String>()
        var created = Set<String>()
        var rent: UInt64 = 0
        var debits = [String: UInt64]()
        var credits = [String: UInt64]()
        func add(_ a: UInt64, _ b: UInt64) throws -> UInt64 {
            guard a <= UInt64.max - b else { throw VaultProposalError.balance }
            return a + b
        }

        for (ix, action) in zip(instructions, actions) {
            let bytes = try ByteCodec.hexDecode(ix.dataHex)
            let keys = ix.accounts
            guard ix.dataB64 == nil || ix.dataB64 == bytes.base64EncodedString(),
                  keys.allSatisfy({ !$0.isSigner || $0.pubkey == vault }) else { throw failure }
            switch action {
            case .memo:
                guard DecodePrograms.memos.contains(ix.programId), keys.isEmpty else { throw failure }
            case .computeBudget:
                guard ix.programId == DecodePrograms.computeBudget, keys.isEmpty else { throw failure }
            case .tokenAccountCreate:
                guard ix.programId == DecodePrograms.associatedToken, keys.count == 6,
                      bytes.isEmpty || bytes == Data([0]) || bytes == Data([1]),
                      keys[0].pubkey == vault, keys[0].isSigner, keys[0].isWritable,
                      keys[1].isWritable, !keys[1].isSigner, !keys[3].isWritable,
                      keys[4].pubkey == DecodePrograms.system,
                      VaultTransferPlanner.programs.contains(keys[5].pubkey),
                      !keys[4].isWritable, !keys[5].isWritable else { throw failure }
                let target = keys[1].pubkey, mint = keys[3].pubkey, program = keys[5].pubkey
                guard setups[target] == nil, !paid.contains(target),
                      try VaultTransferPlanner.associated(owner: keys[2].pubkey, mint: mint, program: program) == target
                else { throw failure }
                setups[target] = (mint, program)
                if accounts[target] == nil {
                    guard let cost = rentByProgram[program], cost > 0 else { throw VaultProposalError.rent }
                    rent = try add(rent, cost)
                    created.insert(target)
                } else {
                    guard bytes == Data([1]) else { throw failure }
                    _ = try VaultTransferPlanner.tokens(accounts[target], program: program, mint: mint, owner: keys[2].pubkey)
                }
            case .transfer(let row):
                let source = row.from.value, target = row.to.value, mint = row.asset.mint.value
                guard source != target, let decimals = UInt8(exactly: row.asset.decimals),
                      SwapAsset.allCases.first(where: { $0.mint == mint }).map({ $0.decimals == decimals }) ?? true
                else { throw failure }
                let amount = try VaultTransferAmount.parse(row.amount.value, decimals: decimals)
                let debit = try add(debits[source] ?? 0, amount)
                let credit = try add(credits[target] ?? 0, amount)
                if mint == "SOL" {
                    guard ix.programId == DecodePrograms.system, decimals == 9, keys.count == 2,
                          keys[0].pubkey == vault, source == vault, keys[0].isSigner, keys[0].isWritable,
                          keys[1].pubkey == target, !keys[1].isSigner, keys[1].isWritable,
                          bytes.count == 12, bytes.prefix(4).elementsEqual([2, 0, 0, 0]),
                          bytes.dropFirst(4).reversed().reduce(UInt64(0), { ($0 << 8) | UInt64($1) }) == amount,
                          VaultTransferPlanner.system(accounts[target]),
                          try add(VaultTransferPlanner.lamports(accounts[target]), credit) >= reserve
                    else { throw failure }
                } else {
                    let program = ix.programId
                    guard VaultTransferPlanner.programs.contains(program), keys.count == 4,
                          keys[0].pubkey == source, keys[0].isWritable, !keys[0].isSigner,
                          keys[1].pubkey == mint, !keys[1].isWritable, !keys[1].isSigner,
                          keys[2].pubkey == target, keys[2].isWritable, !keys[2].isSigner,
                          keys[3].pubkey == vault, keys[3].isSigner,
                          bytes.count == 10, bytes.first == 12, bytes.last == decimals,
                          bytes[1..<9].reversed().reduce(UInt64(0), { ($0 << 8) | UInt64($1) }) == amount,
                          let mintInfo = accounts[mint], mintInfo.owner == program
                    else { throw failure }
                    let precision = try VaultTransferPlanner.mintPrecision(mintInfo)
                    guard precision.decimals == decimals,
                          try VaultTransferPlanner.tokens(accounts[source], program: program, mint: mint, owner: vault) >= debit
                    else { throw failure }
                    // The mint authority and decimals matter. Supply may change between slots.
                    snapshot[mint] = RpcAccountInfo(address: mint, owner: program, lamports: mintInfo.lamports,
                        executable: false, dataB64: precision.state.base64EncodedString(), slot: 0)
                    if let setup = setups[target] {
                        guard setup.mint == mint, setup.program == program else { throw failure }
                    }
                    if let existing = accounts[target] {
                        let data = try existing.decodedData()
                        guard data.count >= 64 else { throw failure }
                        let current = try VaultTransferPlanner.tokens(
                            existing, program: program, mint: mint, owner: Base58.encode(data[32..<64])
                        )
                        _ = try add(current, credit)
                    } else {
                        guard created.contains(target) else { throw failure }
                    }
                }
                paid.insert(target)
                debits[source] = debit
                credits[target] = credit
            default: throw failure
            }
        }
        guard Set(setups.keys).isSubset(of: paid), Set(debits.keys).isDisjoint(with: paid) else { throw failure }
        let balance = try VaultTransferPlanner.lamports(vaultInfo)
        let cost = try add(rent, debits[vault] ?? 0)
        guard balance >= cost, cost == 0 || balance - cost >= reserve else { throw VaultProposalError.balance }
        accountRentLamports = rent
        newTokenAccounts = created
        self.accounts = snapshot.mapValues { info in
            RpcAccountInfo(address: info.address, owner: info.owner, lamports: info.lamports,
                           executable: info.executable, dataB64: info.dataB64, slot: 0)
        }
    }
}
