import ChainCore
import Foundation

/// Row identities keep contact and scanner callbacks attached to the same
/// payment even if another row has been removed.
struct SendDraft: Equatable {
    struct Line: Identifiable, Equatable {
        let id = UUID()
        var recipient = ""
        var amount = ""
        var scanIssue = false

        var key: String { recipient.trimmingCharacters(in: .whitespacesAndNewlines) }

        func raw(decimals: UInt8, separator: String) -> UInt64? {
            try? VaultTransferAmount.parse(SendAmount.canonical(amount, separator: separator), decimals: decimals)
        }
    }

    var lines: [Line]
    var memo = ""

    init(recipient: String = "") { lines = [Line(recipient: recipient)] }

    var grouped: Bool { lines.count > 1 }
    var canAdd: Bool { lines.count < VaultPaymentRequest.maximum }
    var normalizedMemo: String { memo.trimmingCharacters(in: .whitespacesAndNewlines) }
    var validMemo: Bool {
        normalizedMemo.utf8.count <= 128 && normalizedMemo.rangeOfCharacter(from: .controlCharacters) == nil
    }

    @discardableResult
    mutating func add() -> UUID? {
        guard canAdd else { return nil }
        let next = Line()
        lines.append(next)
        return next.id
    }

    mutating func remove(_ id: UUID) {
        guard grouped else { return }
        lines.removeAll { $0.id == id }
    }

    mutating func setRecipient(_ address: String?, for id: UUID) {
        guard let index = lines.firstIndex(where: { $0.id == id }) else { return }
        lines[index].recipient = address ?? ""
        lines[index].scanIssue = address == nil
    }

    mutating func resetAmounts() {
        for index in lines.indices { lines[index].amount = "" }
    }

    func issue(for line: Line, multisig: String, balance: VaultTransferBalance?) -> String? {
        if line.scanIssue { return "Scan a plain Solana address. Payment links with extra details are unsupported." }
        let key = line.key
        guard !key.isEmpty else { return nil }
        if key == multisig || key == balance?.vault || key == balance?.source || key == balance?.mint {
            return "Choose a wallet or another vault. This is a source address."
        }
        if !SendContact.validAddress(key) { return ContactError.invalidAddress.localizedDescription }
        if lines.contains(where: { $0.id != line.id && $0.key == key }) {
            return VaultProposalError.repeatedRecipient.localizedDescription
        }
        return nil
    }

    /// A shortcut fills a fraction of what remains after the other rows.
    func available(for line: Line, balance: VaultTransferBalance, separator: String) -> UInt64 {
        var remaining = balance.available
        for other in lines where other.id != line.id && !other.amount.isEmpty {
            guard let raw = other.raw(decimals: balance.decimals, separator: separator), raw <= remaining else { return 0 }
            remaining -= raw
        }
        return remaining
    }

    func total(balance: VaultTransferBalance, separator: String) throws -> UInt64? {
        var sum: UInt64 = 0
        var complete = true
        for line in lines {
            guard let raw = line.raw(decimals: balance.decimals, separator: separator) else {
                complete = false
                continue
            }
            guard raw <= balance.available - sum else { throw VaultProposalError.balance }
            sum += raw
        }
        return complete ? sum : nil
    }

    func request(balance: VaultTransferBalance, creator: String, separator: String) throws -> VaultPaymentRequest {
        guard validMemo else { throw VaultProposalError.changed }
        let memo = normalizedMemo.isEmpty ? nil : normalizedMemo
        return try VaultPaymentRequest(lines.map { line in
            guard !line.scanIssue else { throw VaultProposalError.recipient }
            return VaultTransferRequest(
                balance: balance, creator: creator, recipient: line.key,
                amount: SendAmount.canonical(line.amount, separator: separator), memo: memo
            )
        })
    }
}
