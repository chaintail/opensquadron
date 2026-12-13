import ChainCore
import Foundation
import SwiftUI

enum ActivityTab: String, CaseIterable, Identifiable {
    case funds = "Funds"
    case squadron = "Squadron"
    case proposals = "Proposals"
    var id: String { rawValue }
}

struct ActivityScope: Equatable {
    let target: TreasuryTarget
    let selection: SendSelection?
    var mint: String? { selection?.mint }
}

struct ActivityPaymentList {
    struct Payment {
        let amount: String
        let source: String
        let destination: String
        let mint: String
        let decimals: Int64
    }

    let title: String
    let explanation: String
    let total: String?
    let payments: [Payment]
    let notes: [String]

    init(operation: ActivityPayments.Operation, summary: VaultPaymentSummary) {
        switch operation {
        case .proposed:
            title = "Proposed · " + summary.title
            explanation = "These are payment instructions in a proposal. The proposal itself did not pay these accounts."
        case .executed:
            title = "Executed · " + summary.title
            explanation = "These payment amounts exclude account rent and network fees. Net changes are shown separately."
        }
        total = summary.total
        notes = summary.notes
        payments = summary.payments.map {
            Payment(amount: VaultPaymentSummary.amount($0), source: $0.from.value,
                    destination: $0.to.value, mint: $0.asset.mint.value, decimals: $0.asset.decimals)
        }
    }
}

enum ActivitySummary {
    static func movement(_ detail: ActivityDetail, mint: String) -> ActivityBalanceChange? {
        detail.changes.first { $0.account == detail.entry.address && $0.mint == mint }
    }

    static func title(_ detail: ActivityDetail, mint: String?) -> String {
        if detail.entry.failed { return "Failed transaction" }
        if let mint {
            if let change = movement(detail, mint: mint) {
                if change.amount == 0 { return "Token account updated" }
                let prefix = detail.paymentGroups.isEmpty ? "" : "Net "
                return prefix + change.amountText + " " + SendSelection.label(mint)
            }
            if mint != "SOL" && !detail.tokenBalancesAvailable { return "Token balance unavailable" }
            return "No net balance change"
        }
        if let group = detail.paymentGroups.first {
            guard detail.paymentGroups.count == 1 else { return "\(detail.paymentGroups.count) payment lists" }
            return ActivityPaymentList(operation: group.operation, summary: group.summary).title
        }
        if detail.operations.count > 1 { return "\(detail.operations.count) Squads instructions" }
        return detail.operations.first ?? "Squadron transaction"
    }

    static func index(_ value: String) -> String? {
        let index = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let n = UInt64(index), n > 0, String(n) == index else { return nil }
        return index
    }

    static func issue(_ error: Error) -> String {
        if let config = error as? LiveCompositionError { return config.localizedDescription }
        if let verification = error as? ActivityReadError { return verification.localizedDescription }
        if let vault = error as? VaultProposalError { return vault.localizedDescription }
        return "Couldn’t verify history with both providers. Check the address and RPC settings."
    }
}

@MainActor
final class ActivityFeed: ObservableObject {
    @Published private(set) var entries: [ActivityEntry] = []
    @Published private(set) var details: [String: ActivityDetail] = [:]
    @Published private(set) var hasMore = false
    @Published private(set) var incomplete = false
    @Published private(set) var loading = false
    @Published private(set) var issue: String?
    @Published private(set) var source: ActivityScope?
    @Published private(set) var address: String?
    private var cursor: String?
    private var generation = UUID()
    private var reader: ActivityReader?

    func load(
        _ scope: ActivityScope, settings: AppSettings, more: Bool = false, transport: (any RpcTransport)? = nil
    ) async {
        if more && (loading || !hasMore || source != scope) { return }
        let id = UUID()
        generation = id
        loading = true
        issue = nil
        defer { if generation == id { loading = false } }
        if !more {
            entries = []
            details = [:]
            cursor = nil
            hasMore = false
            incomplete = false
            address = nil
            source = scope
            reader = nil
        }
        do {
            let key = scope.target.multisig
            guard TreasuryTarget(key, settings: settings) == scope.target else { throw VaultProposalError.changed }
            let client = try LiveChainComposition.makeRpcClient(settings: settings, transport: transport)
            let verified = try await client.readVerified([key], commitment: .confirmed)
            guard let account = verified.accounts[0] else { throw VaultProposalError.vault }
            _ = try SquadsAccounts.decodeVerifiedMultisig(account)
            let history = ActivityReader(rpc: client)
            var filter = key
            if let choice = scope.selection {
                filter = try await history.vaultAddress(multisig: key, index: choice.vaultIndex, mint: choice.mint)
            }
            guard generation == id, !Task.isCancelled else { return }
            if more && address != filter { throw VaultProposalError.changed }
            let page = try await history.page(address: filter, before: cursor)
            guard generation == id, !Task.isCancelled else { return }
            let seen = Set(entries.map(\.signature))
            let new = page.entries.filter { !seen.contains($0.signature) }
            let stalled = page.before != nil && (new.isEmpty || seen.contains(page.before ?? ""))
            incomplete = incomplete || page.incomplete || new.count != page.entries.count || stalled
            entries.append(contentsOf: new)
            address = filter
            reader = history
            cursor = stalled ? nil : page.before
            hasMore = cursor != nil
        } catch {
            guard generation == id, !Task.isCancelled else { return }
            issue = ActivitySummary.issue(error)
        }
    }

    /// Fetch only a few previews, sequentially. Opening a row requests its complete
    /// finalized record. An unavailable detail never becomes a zero balance change.
    func preview() async {
        let id = generation
        guard let reader else { return }
        for entry in entries.filter({ details[$0.id] == nil }).prefix(4) {
            guard id == generation, !Task.isCancelled else { return }
            let verified = try? await reader.detail(entry)
            guard id == generation, !Task.isCancelled else { return }
            if let verified { details[entry.id] = verified }
        }
    }

    func detail(_ entry: ActivityEntry) async throws -> ActivityDetail {
        let id = generation
        guard let reader, entries.contains(entry), entry.address == address else { throw ActivityReadError.malformed }
        if let saved = details[entry.id] { return saved }
        let verified = try await reader.detail(entry)
        guard id == generation, !Task.isCancelled else { throw CancellationError() }
        details[entry.id] = verified
        return verified
    }
}
