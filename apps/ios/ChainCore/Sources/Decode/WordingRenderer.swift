import Foundation

/// One title and its lines for a decoded action or push notification, rendered from `wording.json`.
public struct WordingDescription: Sendable, Equatable, Hashable, Codable {
    public let key: String
    public let title: String
    public let lines: [String]

    public init(key: String, title: String, lines: [String]) {
        self.key = key
        self.title = title
        self.lines = lines
    }
}

/// Shared wording renderer producing the same titles and lines as `packages/decode/src/words/describe.ts`.
///
/// The bundled JSON is a byte-identical copy of `packages/decode/src/words/wording.json`,
/// pinned by `WordingRendererTests`.
public struct WordingRenderer: Sendable, Equatable {
    private static let maxUnknownDataChars = 64

    public let table: WordingTable

    public init(table: WordingTable = WordingRenderer.bundledTable) {
        self.table = table
    }

    /// Renders one wording-table entry with single-pass field substitution.
    /// The title must resolve completely; any line naming a field with no value is omitted.
    public func render(key: String, fields: [String: String?]) throws -> WordingDescription {
        guard let entry = entry(for: key) else {
            throw DecodeError.invalidWordingKey(key)
        }
        guard let title = Self.fill(entry.title, fields: fields) else {
            throw DecodeError.missingWordingField(key: key)
        }
        var lines: [String] = []
        lines.reserveCapacity(entry.lines.count)
        for template in entry.lines {
            if let rendered = Self.fill(template, fields: fields) {
                lines.append(rendered)
            }
        }
        return WordingDescription(key: key, title: title, lines: lines)
    }

    /// Renders one title and its lines for a decoded action.
    public func describe(_ action: DecodedAction) throws -> WordingDescription {
        try render(key: action.kind, fields: Self.fields(of: action))
    }

    /// Renders the title and lines of a push notification.
    public func describePush(
        _ type: PushType,
        index: String? = nil,
        market: String? = nil
    ) throws -> WordingDescription {
        try render(
            key: "push.\(type.rawValue)",
            fields: ["index": index, "market": market]
        )
    }

    private func entry(for key: String) -> WordingEntry? {
        switch key {
        case "transfer": return table.transfer
        case "swap": return table.swap
        case "perp.open": return table.perpOpen
        case "perp.close": return table.perpClose
        case "perp.collateral": return table.perpCollateral
        case "perp.account": return table.perpAccount
        case "config": return table.config
        case "token.authority": return table.tokenAuthority
        case "system.takeover": return table.systemTakeover
        case "account.create": return table.accountCreate
        case "token.account.create": return table.tokenAccountCreate
        case "compute.budget": return table.computeBudget
        case "memo": return table.memo
        case "unknown": return table.unknown
        case "push.proposal.new": return table.pushProposalNew
        case "push.proposal.approved": return table.pushProposalApproved
        case "push.proposal.unlocked": return table.pushProposalUnlocked
        case "push.proposal.executed": return table.pushProposalExecuted
        case "push.position.health": return table.pushPositionHealth
        case "push.agent.proposal": return table.pushAgentProposal
        case "push.policy.breach": return table.pushPolicyBreach
        case "push.audit.verdict": return table.pushAuditVerdict
        case "perp.trade": return table.perpTrade
        default: return nil
        }
    }

    /// Single-pass `{fieldName}` template expansion matching `/\{([A-Za-z][A-Za-z0-9]*)\}/g`.
    /// Never re-scans substituted values and never interprets `$` tokens.
    private static func fill(_ template: String, fields: [String: String?]) -> String? {
        let scalars = Array(template.unicodeScalars)
        var out = ""
        out.reserveCapacity(template.count)
        var i = 0
        while i < scalars.count {
            if scalars[i] == "{" {
                var j = i + 1
                if j < scalars.count && isASCIIAlpha(scalars[j]) {
                    j += 1
                    while j < scalars.count && isASCIIAlnum(scalars[j]) {
                        j += 1
                    }
                    if j < scalars.count && scalars[j] == "}" {
                        let name = String(String.UnicodeScalarView(scalars[(i + 1)..<j]))
                        guard let entry = fields[name], let value = entry else {
                            return nil
                        }
                        out.append(value)
                        i = j + 1
                        continue
                    }
                }
            }
            out.unicodeScalars.append(scalars[i])
            i += 1
        }
        return out
    }

    private static func isASCIIAlpha(_ scalar: UnicodeScalar) -> Bool {
        (scalar.value >= 0x41 && scalar.value <= 0x5A)
            || (scalar.value >= 0x61 && scalar.value <= 0x7A)
    }

    private static func isASCIIAlnum(_ scalar: UnicodeScalar) -> Bool {
        isASCIIAlpha(scalar) || (scalar.value >= 0x30 && scalar.value <= 0x39)
    }

    private static func short(_ address: String) -> String {
        guard address.count > 12 else { return address }
        return "\(address.prefix(4))...\(address.suffix(4))"
    }

    private static func symbol(of asset: AssetRef) -> String {
        if let sym = asset.symbol {
            return sym
        }
        return asset.mint.value == "SOL" ? "SOL" : short(asset.mint.value)
    }

    private static func venueName(_ venue: VenueId) -> String {
        switch venue {
        case .jupiter: return "Jupiter"
        case .percolator: return "Percolator"
        case .phoenix: return "Phoenix"
        }
    }

    private static func configTitle(_ change: DecodedActionConfig) -> String {
        switch change.op {
        case .addMember: return "Add a member"
        case .removeMember: return "Remove a member"
        case .changeThreshold: return "Change how many approvals are needed"
        case .setTimeLock: return "Change the wait before a proposal can run"
        case .setRentCollector:
            if change.after == ConfigDecoder.disabledRentCollection { return "Disable rent collection" }
            if change.before == ConfigDecoder.disabledRentCollection { return "Enable rent collection" }
            return "Change the rent collector"
        case .addSpendingLimit: return "Add a spending limit"
        case .removeSpendingLimit: return "Remove a spending limit"
        }
    }

    private static func settleNote(_ settle: SettleMode) -> String {
        switch settle {
        case .keeper: return "Fills a moment after you run it, not in the same step."
        case .sync: return "Fills in the same step."
        }
    }

    private static func perpFields(
        venue: VenueId,
        market: String,
        side: Side,
        sizeUsd: Exact?,
        sizeBase: Exact?,
        limitPrice: Exact,
        settle: SettleMode,
        account: Address
    ) -> [String: String?] {
        let base = market.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? market
        let size: String?
        if let usd = sizeUsd {
            size = "\(usd.value) USD"
        } else if let baseAmt = sizeBase {
            size = "\(baseAmt.value) \(base)"
        } else {
            size = nil
        }
        return [
            "side": side.rawValue,
            "market": market,
            "venue": venueName(venue),
            "size": size,
            "limitPrice": limitPrice.value,
            "settleNote": settleNote(settle),
            "account": account.value,
        ]
    }

    private static func fields(of action: DecodedAction) -> [String: String?] {
        switch action {
        case .transfer(let payload):
            return [
                "amount": payload.amount.value,
                "symbol": symbol(of: payload.asset),
                "from": payload.from.value,
                "to": payload.to.value,
                "toShort": short(payload.to.value),
            ]

        case .swap(let payload):
            return [
                "sellAmount": payload.sellAmount.value,
                "sellSymbol": symbol(of: payload.sell),
                "buySymbol": symbol(of: payload.buy),
                "minBuyAmount": payload.minBuyAmount.value,
                "route": payload.route,
            ]

        case .perpOpen(let payload):
            var result = perpFields(
                venue: payload.venue,
                market: payload.market,
                side: payload.side,
                sizeUsd: payload.sizeUsd,
                sizeBase: payload.sizeBase,
                limitPrice: payload.limitPrice,
                settle: payload.settle,
                account: payload.account
            )
            result["collateral"] = payload.collateral.map { "\($0.amount.value) \(symbol(of: $0.asset))" }
            return result

        case .perpClose(let payload):
            var result = perpFields(
                venue: payload.venue,
                market: payload.market,
                side: payload.side,
                sizeUsd: payload.sizeUsd,
                sizeBase: payload.sizeBase,
                limitPrice: payload.limitPrice,
                settle: payload.settle,
                account: payload.account
            )
            result["collateral"] = payload.collateral.map { "\($0.amount.value) \(symbol(of: $0.asset))" }
            return result

        case .perpCollateral(let payload):
            let deposit = payload.direction == .deposit
            let sym = symbol(of: payload.asset)
            return [
                "move": deposit ? "Add \(payload.amount.value) \(sym) to" : "Take \(payload.amount.value) \(sym) out of",
                "venue": venueName(payload.venue),
                "amount": payload.amount.value,
                "symbol": sym,
                "moveNote": deposit ? "The money leaves the vault and backs your positions." : "The money returns to the vault.",
                "account": payload.account.value,
            ]

        case .perpAccount(let payload):
            let create = payload.op == .create
            return [
                "opTitle": create ? "Open" : "Close",
                "venue": venueName(payload.venue),
                "opNote": create ? "A trading account the vault needs before it can trade." : "Make sure the account holds no money first.",
                "account": payload.account.value,
            ]

        case .config(let payload):
            return [
                "opTitle": configTitle(payload),
                "before": payload.before,
                "after": payload.after,
            ]

        case .tokenAuthority(let payload):
            let opTitle: String
            let opNote: String
            let role: String
            switch payload.op {
            case .approve:
                opTitle = "Let another account spend tokens"
                opNote = "That account can move these tokens without a vote."
                role = "Spender"
            case .setAuthority:
                opTitle = "Give control of a token account away"
                opNote = "The new controller can move everything in it."
                role = "New controller"
            case .closeAccount:
                opTitle = "Close a token account"
                opNote = "The account is closed and its balance is sent on."
                role = "Balance goes to"
            }
            return [
                "opTitle": opTitle,
                "opNote": opNote,
                "account": payload.account.value,
                "toRole": payload.to == nil ? nil : role,
                "to": payload.to?.value,
            ]

        case .systemTakeover(let payload):
            let assign = payload.op == .assign
            return [
                "opTitle": assign ? "Hand an account to another program" : "Change how much data an account holds",
                "opNote": assign
                    ? "After this the other program controls the account."
                    : "The account is resized by the system program.",
                "account": payload.account.value,
                "to": payload.to?.value,
            ]

        case .accountCreate(let payload):
            return ["detail": payload.detail]

        case .tokenAccountCreate(let payload):
            return ["detail": payload.detail]

        case .computeBudget(let payload):
            return ["detail": payload.detail]

        case .memo(let payload):
            return ["detail": payload.detail]

        case .unknown(let payload):
            let displayedHex = payload.dataHex.count > maxUnknownDataChars
                ? "\(payload.dataHex.prefix(maxUnknownDataChars))..."
                : payload.dataHex
            return [
                "programId": payload.programId.value,
                "accountCount": String(payload.accounts.count),
                "dataHex": displayedHex,
            ]
        }
    }

    /// Byte-identical copy of `packages/decode/src/words/wording.json`.
    public static let bundledTableJSON: String = #"""
{
  "transfer": {
    "title": "Send {amount} {symbol} to {toShort}",
    "lines": ["Send {amount} {symbol}", "From {from}", "To {to}"]
  },
  "swap": {
    "title": "Swap {sellAmount} {sellSymbol} for {buySymbol}",
    "lines": [
      "Sell {sellAmount} {sellSymbol}",
      "Get at least {minBuyAmount} {buySymbol}",
      "Route: {route}"
    ]
  },
  "perp.open": {
    "title": "Open a {side} {market} position on {venue}",
    "lines": [
      "Size {size}",
      "Collateral {collateral}",
      "Limit price {limitPrice} USD",
      "{settleNote}",
      "Account {account}"
    ]
  },
  "perp.close": {
    "title": "Close a {side} {market} position on {venue}",
    "lines": [
      "Size {size}",
      "Limit price {limitPrice} USD",
      "{settleNote}",
      "Account {account}"
    ]
  },
  "perp.collateral": {
    "title": "{move} the {venue} account",
    "lines": ["Amount {amount} {symbol}", "{moveNote}", "Account {account}"]
  },
  "perp.account": {
    "title": "{opTitle} a {venue} account",
    "lines": ["{opNote}", "Account {account}"]
  },
  "config": {
    "title": "{opTitle}",
    "lines": ["Now: {before}", "After: {after}"]
  },
  "token.authority": {
    "title": "{opTitle}",
    "lines": ["{opNote}", "Token account {account}", "{toRole}: {to}"]
  },
  "system.takeover": {
    "title": "{opTitle}",
    "lines": ["{opNote}", "Account {account}", "New owner {to}"]
  },
  "account.create": {
    "title": "Create an account",
    "lines": ["{detail}"]
  },
  "token.account.create": {
    "title": "Create a token account",
    "lines": ["{detail}"]
  },
  "compute.budget": {
    "title": "Set how much work this step may use",
    "lines": ["{detail}"]
  },
  "memo": {
    "title": "Attach a note",
    "lines": ["Note: {detail}"]
  },
  "unknown": {
    "title": "Unknown action",
    "lines": [
      "This program is not recognized.",
      "Program {programId}",
      "{accountCount} accounts",
      "Data {dataHex}",
      "Do not approve unless you know what it does."
    ]
  },
  "push.proposal.new": {
    "title": "New proposal to vote on",
    "lines": ["Proposal #{index}", "Open it to read what it does."]
  },
  "push.proposal.approved": {
    "title": "A proposal has enough approvals",
    "lines": ["Proposal #{index}", "It can run once any wait before running is over."]
  },
  "push.proposal.unlocked": {
    "title": "A proposal can run now",
    "lines": ["Proposal #{index}", "The wait is over. Open it to run it."]
  },
  "push.proposal.executed": {
    "title": "A proposal has run",
    "lines": ["Proposal #{index}", "It went through on chain."]
  },
  "push.position.health": {
    "title": "A position is getting risky",
    "lines": ["{market}", "Its safety margin is low. Open it to review."]
  },
  "push.agent.proposal": {
    "title": "Your agent made a proposal",
    "lines": ["Proposal #{index}", "Read it before you vote."]
  },
  "push.policy.breach": {
    "title": "A rule you set was broken",
    "lines": ["Proposal #{index}", "Open the squadron to see which rule."]
  },
  "push.audit.verdict": {
    "title": "A proposal check has finished",
    "lines": ["Proposal #{index}", "Open it to read the result."]
  }
}
"""# + "\n"

    public static let bundledTable: WordingTable = {
        do {
            return try ContractJson.decode(WordingTable.self, shape: "WordingTable", from: bundledTableJSON)
        } catch {
            preconditionFailure("Bundled wording table failed schema validation: \(error)")
        }
    }()
}
