import ChainCore
import Foundation
import SwiftUI

struct SendSelection: Hashable {
    let vaultIndex: UInt8
    let mint: String

    static func parse(vault: String, mint: String) throws -> Self {
        guard let index = UInt8(vault), String(index) == vault else { throw VaultProposalError.vault }
        guard mint == "SOL" || SendContact.validAddress(mint) else { throw VaultProposalError.mint }
        return Self(vaultIndex: index, mint: mint)
    }

    static func label(_ mint: String) -> String {
        switch mint {
        case "SOL": return "SOL"
        case "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": return "USDC"
        case "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": return "USDT"
        default: return KitTime.shortKey(mint)
        }
    }

    static func options(_ overview: SquadronOverview?, vault: UInt8) -> [String] {
        var mints = Set(["SOL"])
        for balance in overview?.balances ?? [] where balance.holder.value == "vault" && balance.vaultIndex == Int64(vault) {
            if SendContact.validAddress(balance.asset.mint.value) { mints.insert(balance.asset.mint.value) }
        }
        return ["SOL"] + mints.filter({ $0 != "SOL" }).sorted { label($0) < label($1) }
    }

    func verify(_ balance: VaultTransferBalance, in overview: SquadronOverview?) throws {
        guard balance.vaultIndex == vaultIndex, balance.mint == mint else { throw VaultProposalError.changed }
        guard let overview else { return }
        guard balance.multisig == overview.snapshot.multisig.value else { throw VaultProposalError.changed }
        if let vault = overview.snapshot.vaults.first(where: { $0.index == Int64(vaultIndex) }),
           vault.address.value != balance.vault { throw VaultProposalError.vault }
        for row in overview.balances where row.holder.value == "vault" &&
            row.vaultIndex == Int64(vaultIndex) && row.asset.mint.value == mint {
            guard row.owner.value == balance.vault, row.asset.decimals == Int64(balance.decimals) else {
                throw VaultProposalError.mint
            }
        }
    }
}

enum SendAmount {
    /// Split before multiplying so the full UInt64 range is safe.
    static func fraction(of raw: UInt64, percent: Int) -> UInt64 {
        let share = UInt64(min(100, max(0, percent)))
        return raw / 100 * share + raw % 100 * share / 100
    }

    static func canonical(_ text: String, separator: String) -> String {
        separator == "," ? text.replacingOccurrences(of: ",", with: ".") : text
    }

    static func sol(_ raw: UInt64) -> String { VaultTransferAmount.format(raw, decimals: 9) + " SOL" }
}

/// Foreground checks only recover an existing receipt. They never prepare or sign.
@MainActor
final class PendingCreationTracker: ObservableObject {
    @Published private(set) var entry: CreationReceipt?
    @Published private(set) var checking = false
    @Published private(set) var blocked = false
    @Published private(set) var message: String?
    @Published private(set) var confirmed: CreationReceipt?
    private let journal: CreationJournal
    private var run = UUID()

    init(journal: CreationJournal? = nil) { self.journal = journal ?? .shared }

    func refresh(
        multisig: String, creator: String?, settings: AppSettings,
        transport: (any RpcTransport)? = nil
    ) async {
        let token = UUID()
        run = token
        entry = nil
        confirmed = nil
        message = nil
        blocked = false
        checking = true
        defer { if run == token { checking = false } }
        guard let creator else { return }
        do {
            guard let existing = try journal.load(multisig: multisig, creator: creator) else { return }
            entry = existing
            blocked = true
            if journal.owns(existing) {
                message = "Finish the open wallet request first."
                return
            }
            guard existing.signature != nil else {
                try journal.clear(existing)
                entry = nil
                blocked = false
                message = CreationError.interrupted.localizedDescription
                return
            }
            let rpc = try LiveChainComposition.makeRpcClient(settings: settings, transport: transport)
            let result = try await CreationStatus(rpc: rpc).check(existing)
            guard token == run, !Task.isCancelled else { return }
            if result == .pending {
                message = "Waiting for both providers to confirm the previous proposal."
                return
            }
            try journal.clear(existing)
            entry = nil
            blocked = false
            switch result {
            case .confirmed:
                confirmed = existing
                message = "Proposal #\(existing.index) was created."
            case .failed: message = CreationError.failed.localizedDescription
            case .expired: message = CreationError.expired.localizedDescription
            case .pending: break
            }
        } catch {
            guard token == run, !Task.isCancelled else { return }
            blocked = true
            message = error is CreationError || error is MainnetVerificationError ? error.localizedDescription :
                "The previous proposal is still unconfirmed. Check its status before creating another."
        }
    }
}
