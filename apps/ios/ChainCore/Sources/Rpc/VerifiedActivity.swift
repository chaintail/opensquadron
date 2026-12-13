import Foundation

public struct ActivityEntry: Equatable, Sendable, Identifiable {
    public let address: String
    public let signature: String
    public let slot: UInt64
    public let timestamp: Int64?
    let error: JSONValue
    public var failed: Bool { error != .null }
    public var id: String { signature }
}

public struct ActivityPage: Equatable, Sendable {
    public let entries: [ActivityEntry]
    public let incomplete: Bool
    public let before: String?
}

public struct ActivityBalanceChange: Equatable, Sendable {
    public let account: String
    public let mint: String
    public let decimals: UInt8
    public let before: UInt64
    public let after: UInt64
    public let ownerBefore: String?
    public let ownerAfter: String?
    public var debit: Bool { before > after }
    public var amount: UInt64 { debit ? before - after : after - before }
    public var amountText: String {
        let sign = amount == 0 ? "" : debit ? "−" : "+"
        return sign + VaultTransferAmount.format(amount, decimals: decimals)
    }
}

public struct ActivityDetail: Equatable, Sendable {
    public let entry: ActivityEntry
    public let format: ActivityTransactionFormat
    public let config: ActivityTransactionConfig?
    public let signers: [String]
    public let feeLamports: UInt64
    /// Observed instructions, not an assertion that any individual call succeeded.
    public let operations: [String]
    public let changes: [ActivityBalanceChange]
    public let tokenBalancesAvailable: Bool
    public let paymentGroups: [ActivityPayments]
}

public enum ActivityReadError: Error, Sendable, Equatable, LocalizedError {
    case malformed, unavailable, disagreement
    public var errorDescription: String? {
        switch self {
        case .malformed: return "The transaction could not be verified."
        case .unavailable: return "A provider does not have this transaction."
        case .disagreement: return "Providers returned different transaction records."
        }
    }
}

/// Address-scoped, finalized history. This does not assume that an executed
/// proposal explains every vault movement, or that a signature implies success.
public struct ActivityReader: Sendable {
    private let rpc: SolanaRpcClient
    static let pageSize = 20
    public init(rpc: SolanaRpcClient) { self.rpc = rpc }

    /// Do not require an ATA to still exist. Its history survives account closure.
    public func vaultAddress(multisig: String, index: UInt8, mint: String) async throws -> String {
        let vault = try SquadsPda.vault(multisig: multisig, index: index).address
        if mint == "SOL" { return vault }
        let result = try await rpc.readVerified([mint], commitment: .confirmed)
        guard let asset = result.accounts[0] else { throw VaultProposalError.mint }
        _ = try VaultTransferPlanner.mintPrecision(asset)
        return try VaultTransferPlanner.associated(owner: vault, mint: mint, program: asset.owner)
    }

    public func page(address: String, before: String? = nil) async throws -> ActivityPage {
        _ = try Base58.decodePublicKey(address)
        var options: [String: JSONValue] = ["limit": .int(Self.pageSize), "commitment": .string("finalized")]
        if let before {
            _ = try Base58.decodeSignature(before)
            options["before"] = .string(before)
        }
        let (a, b) = try await rpc.historyPair(.getSignaturesForAddress, params: [.string(address), .object(options)])
        try Task.checkCancellation()
        let left = try Self.entries(a, address: address)
        let right = try Self.entries(b, address: address)
        let agreed = left.filter { right.contains($0) }
        guard before == nil || !agreed.contains(where: { $0.signature == before })
        else { throw ActivityReadError.malformed }
        let more = max(left.count, right.count) == Self.pageSize
        return ActivityPage(entries: agreed, incomplete: left != right, before: more ? agreed.last?.signature : nil)
    }

    public func detail(_ entry: ActivityEntry) async throws -> ActivityDetail {
        let (a, b) = try await rpc.historyPair(.getTransaction, params: [
            .string(entry.signature),
            .object(["maxSupportedTransactionVersion": .int(1), "commitment": .string("finalized"), "encoding": .string("json")])
        ])
        try Task.checkCancellation()
        guard a != .null, b != .null else { throw ActivityReadError.unavailable }
        guard a["version"] == b["version"], a["transaction"] == b["transaction"],
              a["meta"]?["loadedAddresses"] == b["meta"]?["loadedAddresses"]
        else { throw ActivityReadError.disagreement }
        let left = try Self.parse(a, entry: entry)
        guard try left == Self.parse(b, entry: entry),
              !left.paymentGroups.contains(where: { $0.operation == .executed }) ||
                 a["meta"]?["innerInstructions"] == b["meta"]?["innerInstructions"]
        else { throw ActivityReadError.disagreement }
        return left
    }

    static func entries(_ payload: JSONValue, address: String) throws -> [ActivityEntry] {
        let invalid = ActivityReadError.malformed
        guard let rows = payload.arrayValue, rows.count <= pageSize else { throw invalid }
        var signatures = Set<String>()
        var previous = UInt64.max
        return try rows.map { value in
            guard let signature = value["signature"]?.stringValue, signatures.insert(signature).inserted,
                  value["confirmationStatus"] == .string("finalized"), let error = value["err"]
            else { throw invalid }
            _ = try Base58.decodeSignature(signature)
            let slot = try number(value["slot"])
            guard slot <= previous, slot <= ClockAgreement.maxSafeInteger else { throw invalid }
            previous = slot
            return ActivityEntry(
                address: address, signature: signature, slot: slot, timestamp: try time(value["blockTime"]), error: error
            )
        }
    }

    private static func number(_ value: JSONValue?) throws -> UInt64 {
        guard let text = value?.numberLexeme, let amount = UInt64(text), String(amount) == text
        else { throw ActivityReadError.malformed }
        return amount
    }

    private static func time(_ value: JSONValue?) throws -> Int64? {
        if value == .null { return nil }
        let raw = try number(value)
        guard raw <= ClockAgreement.maxSafeInteger else { throw ActivityReadError.malformed }
        return Int64(raw)
    }

    private static func addresses(_ value: JSONValue?) throws -> [String] {
        guard let rows = value?.arrayValue, rows.count <= 256 else { throw ActivityReadError.malformed }
        return try rows.map { item in
            guard let key = item.stringValue else { throw ActivityReadError.malformed }
            _ = try Base58.decodePublicKey(key)
            return key
        }
    }

    static func parse(_ payload: JSONValue, entry: ActivityEntry) throws -> ActivityDetail {
        let invalid = ActivityReadError.malformed
        guard let message = payload["transaction"]?["message"], let meta = payload["meta"],
              try number(payload["slot"]) == entry.slot, try time(payload["blockTime"]) == entry.timestamp,
              meta["err"] == entry.error, let signatures = payload["transaction"]?["signatures"]?.arrayValue,
              signatures.first == .string(entry.signature), (1...12).contains(signatures.count),
              try number(message["header"]?["numRequiredSignatures"]) == signatures.count
        else { throw invalid }
        for value in signatures { _ = try Base58.decodeSignature(value.stringValue ?? "") }
        let keys = try addresses(message["accountKeys"])
        var accounts = keys
        if let loaded = meta["loadedAddresses"] {
            accounts += try addresses(loaded["writable"])
            accounts += try addresses(loaded["readonly"])
        }
        guard signatures.count <= keys.count, accounts.contains(entry.address),
              accounts.count <= 256, Set(accounts).count == accounts.count,
              let pre = meta["preBalances"]?.arrayValue, let post = meta["postBalances"]?.arrayValue,
              pre.count == accounts.count, post.count == accounts.count
        else { throw invalid }
        var changes: [ActivityBalanceChange] = []
        for (i, account) in accounts.enumerated() {
            let from = try number(pre[i]), to = try number(post[i])
            if from != to {
                changes.append(ActivityBalanceChange(
                    account: account, mint: "SOL", decimals: 9, before: from, after: to, ownerBefore: nil, ownerAfter: nil
                ))
            }
        }
        let tokens = meta["preTokenBalances"]?.arrayValue != nil && meta["postTokenBalances"]?.arrayValue != nil
        if tokens { changes += try tokenChanges(meta: meta, accounts: accounts) }
        guard let instructions = message["instructions"]?.arrayValue else { throw invalid }
        let envelope = try ActivityEnvelope(
            version: payload["version"], message: message, signatures: signatures, keys: keys,
            loaded: meta["loadedAddresses"], instructions: instructions
        )
        let operations = try instructions.enumerated().compactMap { offset, ix -> String? in
            let program = try number(ix["programIdIndex"])
            guard program < keys.count else { throw invalid }
            guard keys[Int(program)] == SquadsPda.programId else { return nil }
            let prefix = envelope.data[offset].prefix(8)
            return operationsByPrefix[Data(prefix)] ?? "Other Squads instruction"
        }
        let groups = entry.failed ? [] : ActivityPayments.groups(
            instructions: instructions, accounts: accounts, meta: meta, checkedData: envelope.data
        )
        return ActivityDetail(
            entry: entry, format: envelope.format, config: envelope.config,
            signers: Array(keys.prefix(signatures.count)), feeLamports: try number(meta["fee"]),
            operations: operations, changes: changes, tokenBalancesAvailable: tokens, paymentGroups: groups
        )
    }

    private struct Token {
        let mint: String
        let decimals: UInt8
        let raw: UInt64
        let owner: String?
    }

    private static func tokenChanges(meta: JSONValue, accounts: [String]) throws -> [ActivityBalanceChange] {
        let invalid = ActivityReadError.malformed
        func tokens(_ key: String) throws -> [Int: Token] {
            var result: [Int: Token] = [:]
            for row in meta[key]?.arrayValue ?? [] {
                let index = try number(row["accountIndex"])
                guard index < accounts.count, result[Int(index)] == nil,
                      let mint = row["mint"]?.stringValue, let amount = row["uiTokenAmount"],
                      let raw = amount["amount"]?.stringValue, let units = UInt64(raw), String(units) == raw,
                      let decimals = try UInt8(exactly: number(amount["decimals"])) else { throw invalid }
                _ = try Base58.decodePublicKey(mint)
                let owner = row["owner"]?.stringValue
                if let owner { _ = try Base58.decodePublicKey(owner) }
                result[Int(index)] = Token(mint: mint, decimals: decimals, raw: units, owner: owner)
            }
            return result
        }
        let before = try tokens("preTokenBalances"), after = try tokens("postTokenBalances")
        return try Set(before.keys).union(after.keys).sorted().compactMap { index in
            let a = before[index], b = after[index]
            guard let asset = a ?? b, b == nil || (asset.mint == b?.mint && asset.decimals == b?.decimals)
            else { throw invalid }
            guard a?.raw != b?.raw || a?.owner != b?.owner else { return nil }
            return ActivityBalanceChange(
                account: accounts[index], mint: asset.mint, decimals: asset.decimals, before: a?.raw ?? 0,
                after: b?.raw ?? 0, ownerBefore: a?.owner, ownerAfter: b?.owner
            )
        }
    }

    /// Anchor instruction discriminators used by the deployed Squads v4 program.
    private static let operationsByPrefix: [Data: String] = {
        let names = [
            "multisig_create_v2": "Create squadron", "multisig_add_member": "Add member",
            "multisig_remove_member": "Remove member", "multisig_change_threshold": "Change approvals",
            "multisig_set_time_lock": "Change time lock", "multisig_set_config_authority": "Change authority",
            "multisig_set_rent_collector": "Change rent collector", "multisig_add_spending_limit": "Add spending limit",
            "multisig_remove_spending_limit": "Remove spending limit", "config_transaction_create": "Propose policy",
            "config_transaction_execute": "Execute policy", "vault_transaction_create": "Propose vault action",
            "vault_transaction_create_from_buffer": "Propose buffered action", "vault_transaction_execute": "Execute vault action",
            "proposal_create": "Create proposal", "proposal_activate": "Activate proposal", "proposal_approve": "Approve",
            "proposal_reject": "Reject", "proposal_cancel": "Cancel", "proposal_cancel_v2": "Cancel",
            "spending_limit_use": "Spend under a limit", "batch_create": "Propose batch",
            "batch_add_transaction": "Add to batch", "batch_execute_transaction": "Execute batch action",
            "config_transaction_accounts_close": "Close policy accounts",
            "vault_transaction_accounts_close": "Close vault transaction accounts"
        ]
        var table: [Data: String] = [:]
        for (name, title) in names {
            let hex = ByteCodec.sha256Hex(Data("global:\(name)".utf8))
            if let hash = try? ByteCodec.hexDecode(hex) { table[Data(hash.prefix(8))] = title }
        }
        return table
    }()
}
