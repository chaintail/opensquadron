import Foundation

/// Ordered payments in a single vault transaction. All rows are reviewed and
/// proposed together. A repeated recipient must be combined during editing.
public struct VaultPaymentRequest: Equatable, Sendable {
    public static let maximum = 4
    public let lines: [VaultTransferRequest]
    public let balance: VaultTransferBalance
    public let creator: String
    public let memo: String?
    public let total: UInt64

    public var totalText: String { VaultTransferAmount.format(total, decimals: balance.decimals) }
    public var remaining: UInt64 { balance.raw - total }
    public var remainingText: String { VaultTransferAmount.format(remaining, decimals: balance.decimals) }

    public init(_ lines: [VaultTransferRequest]) throws {
        guard (1...Self.maximum).contains(lines.count), let first = lines.first else {
            throw VaultProposalError.recipientCount
        }
        let asset = first.balance
        if let known = SwapAsset.allCases.first(where: { $0.mint == asset.mint }),
           known.decimals != asset.decimals { throw VaultProposalError.mint }
        let forbidden = Set([asset.multisig, asset.vault, asset.source, asset.mint, SquadsPda.programId,
                             DecodePrograms.system, DecodePrograms.associatedToken, DecodePrograms.computeBudget]
                            + VaultTransferPlanner.programs)
        var addresses = Set<String>()
        var sum: UInt64 = 0
        for line in lines {
            guard line.balance == asset, line.creator == first.creator, line.memo == first.memo else {
                throw VaultProposalError.changed
            }
            guard !forbidden.contains(line.recipient), (try? Base58.decodePublicKey(line.recipient)) != nil else {
                throw VaultProposalError.recipient
            }
            guard addresses.insert(line.recipient).inserted else { throw VaultProposalError.repeatedRecipient }
            let raw = try VaultTransferAmount.parse(line.amount, decimals: asset.decimals)
            guard raw <= asset.available - sum else { throw VaultProposalError.balance }
            sum += raw
        }
        self.lines = lines
        balance = asset
        creator = first.creator
        memo = first.memo
        total = sum
    }
}

public struct VerifiedVaultPayments: Sendable, Equatable {
    public let request: VaultPaymentRequest
    public let lines: [VerifiedVaultTransfer]
    public let accountRentLamports: UInt64
}

struct VaultPaymentPlan {
    let input: VaultPaymentRequest
    let request: VaultProposalRequest
    let lines: [VerifiedVaultTransfer]

    init(_ input: VaultPaymentRequest, accounts: [String: RpcAccountInfo], reserve: UInt64) throws {
        let plans = try input.lines.map { try VaultTransferPlanner.plan($0, accounts: accounts, reserve: reserve) }
        let asset = input.balance
        let targets = Set(plans.map { $0.1.destination })
        guard targets.count == plans.count, !targets.contains(asset.source),
              asset.tokenProgram == nil || targets.isDisjoint(with: input.lines.map(\.recipient))
        else { throw VaultProposalError.recipient }
        self.input = input
        lines = plans.map { $0.1 }
        request = VaultProposalRequest(
            multisig: asset.multisig, creator: input.creator, vaultIndex: asset.vaultIndex,
            instructions: plans.flatMap { $0.0.instructions }, memo: input.memo
        )
    }

    var newTokenAccountSize: Int? {
        guard lines.contains(where: \.createsTokenAccount) else { return nil }
        return input.balance.tokenProgram == DecodePrograms.token2022 ? 170 : 165
    }

    /// Both providers must agree before this check. Match every decoded action
    /// to the ordered plan and verify each distinct simulated balance delta.
    func verify(
        _ built: BuiltVaultProposal, before: [String: RpcAccountInfo], after: [String: RpcAccountInfo],
        accountRent: UInt64, creatorFee: UInt64
    ) throws -> VerifiedVaultPayments {
        let asset = input.balance
        let failure = VaultProposalError.simulation
        let vault = after[asset.vault]
        guard built.request == request, VaultTransferPlanner.system(vault),
              vault != nil || (asset.tokenProgram != nil && before[asset.vault] == nil)
        else { throw failure }
        let vaultBalance = try VaultTransferPlanner.lamports(vault)
        let actions = built.decoded.actions
        var cursor = 0
        var totalRent: UInt64 = 0
        var checked = [VerifiedVaultTransfer]()

        func sameExceptAmount(_ key: String) throws -> Bool {
            guard let previous = before[key], let next = after[key], previous.lamports == next.lamports
            else { return false }
            let a = try previous.decodedData()
            let b = try next.decodedData()
            return a.prefix(64) == b.prefix(64) && a.dropFirst(72) == b.dropFirst(72)
        }
        if let program = asset.tokenProgram {
            guard try VaultTransferPlanner.tokens(
                after[asset.source], program: program, mint: asset.mint, owner: asset.vault
            ) == input.remaining, try sameExceptAmount(asset.source) else { throw failure }
        }

        for details in lines {
            let target = details.destination
            let owner = details.request.recipient
            guard let dest = after[target] else { throw failure }
            if details.createsTokenAccount {
                guard actions.indices.contains(cursor), case .tokenAccountCreate = actions[cursor] else { throw failure }
                cursor += 1
            }
            guard actions.indices.contains(cursor), case .transfer(let transfer) = actions[cursor],
                  transfer.asset.mint.value == asset.mint, transfer.asset.decimals == Int64(asset.decimals),
                  transfer.from.value == asset.source, transfer.to.value == target,
                  transfer.amount.value == details.amountText else { throw failure }
            cursor += 1

            if let program = asset.tokenProgram {
                let next = try VaultTransferPlanner.tokens(dest, program: program, mint: asset.mint, owner: owner)
                if details.createsTokenAccount {
                    let bytes = try dest.decodedData()
                    guard next == details.raw, before[target] == nil, bytes.count == newTokenAccountSize,
                          bytes[72] == 0, bytes[129] == 0, accountRent > 0,
                          try VaultTransferPlanner.lamports(dest) == accountRent,
                          totalRent <= UInt64.max - accountRent else { throw failure }
                    totalRent += accountRent
                    checked.append(VerifiedVaultTransfer(
                        request: details.request, raw: details.raw, destination: target, createsTokenAccount: true,
                        recipientExists: details.recipientExists, recipientOnCurve: details.recipientOnCurve,
                        accountRentLamports: accountRent
                    ))
                    continue
                }
                let old = try VaultTransferPlanner.tokens(before[target], program: program, mint: asset.mint, owner: owner)
                guard next >= old, next - old == details.raw, try sameExceptAmount(target) else { throw failure }
            } else {
                let old = try VaultTransferPlanner.lamports(before[target])
                let next = try VaultTransferPlanner.lamports(dest)
                // A member receiving SOL is also the unsigned simulation's fee payer.
                let fee = target == input.creator ? creatorFee : 0
                guard VaultTransferPlanner.system(dest), old <= UInt64.max - details.raw,
                      old + details.raw >= fee, next == old + details.raw - fee else { throw failure }
            }
            checked.append(details)
        }
        guard cursor == actions.count else { throw failure }
        if asset.tokenProgram == nil {
            guard vaultBalance == input.remaining else { throw failure }
        } else {
            guard asset.vaultLamports >= totalRent, asset.vaultLamports - totalRent == vaultBalance else { throw failure }
            if totalRent > 0, vaultBalance < asset.reserveLamports { throw VaultProposalError.rent }
        }
        return VerifiedVaultPayments(request: input, lines: checked, accountRentLamports: totalRent)
    }
}
