import Foundation

/// Verified mint metadata for config-proposal rendering. Without it amounts show in raw units.
public struct ConfigContext: Sendable, Equatable {
    public let assets: [String: AssetRef]

    public init(assets: [String: AssetRef] = [:]) {
        self.assets = assets
    }

    public init(assets: [Address: AssetRef]) {
        self.assets = Dictionary(uniqueKeysWithValues: assets.map { ($0.key.value, $0.value) })
    }
}

/// Inputs for describing a config proposal against the current verified squadron snapshot.
public struct ConfigProposalInput: Sendable, Equatable {
    public let creator: Address
    public let actions: [ConfigAction]
    public let snapshot: SquadronSnapshot
    public let context: ConfigContext

    public init(
        creator: Address,
        actions: [ConfigAction],
        snapshot: SquadronSnapshot,
        context: ConfigContext = ConfigContext()
    ) {
        self.creator = creator
        self.actions = actions
        self.snapshot = snapshot
        self.context = context
    }
}

/// Decoded on-chain ConfigTransaction bound to its verified multisig and PDA.
public struct DecodedConfigTransaction: Sendable, Equatable {
    public let actions: [DecodedActionConfig]
    public let flags: [RiskFlag]
    public let creator: Address
    public let index: U64
    public let configActions: [ConfigAction]

    public init(
        actions: [DecodedActionConfig],
        flags: [RiskFlag],
        creator: Address,
        index: U64,
        configActions: [ConfigAction]
    ) {
        self.actions = actions
        self.flags = flags
        self.creator = creator
        self.index = index
        self.configActions = configActions
    }

    public func toDecodeResult() -> DecodeResult {
        DecodeResult(actions: actions.map { .config($0) }, flags: flags)
    }
}

/// Pure local decoder for Squads v4 config proposals matching `packages/decode/src/config/**`.
public enum ConfigDecoder {
    /// Squads v4 transaction_accounts_close requires a configured collector.
    /// Removing it prevents those closures until collection is enabled again.
    public static let disabledRentCollection = "Rent collection disabled"

    private static let spendingPeriods: [SpendingLimitPeriod] = [.oneTime, .day, .week, .month]

    private struct LimitEntry {
        let address: String
        let vaultIndex: Int64
        let mint: AssetMint
        let amount: U64
        let period: SpendingLimitPeriod
        let members: [Address]
        let destinations: [Address]
    }

    private struct ConfigState {
        var members: [Member]
        var threshold: Int64
        var timeLockSec: Int64
        var rentCollector: Address?
        var spendingLimits: [LimitEntry]
    }

    public static func permissionWords(initiate: Bool, vote: Bool, execute: Bool) -> String {
        var names: [String] = []
        if initiate { names.append("Initiate") }
        if vote { names.append("Vote") }
        if execute { names.append("Execute") }
        switch names.count {
        case 0: return "no permissions"
        case 3: return "all permissions"
        case 1: return "\(names[0]) only"
        default: return names.joined(separator: " and ")
        }
    }

    public static func permissionWords(_ member: Member) -> String {
        permissionWords(initiate: member.initiate, vote: member.vote, execute: member.execute)
    }

    public static func permissionWords(_ permissions: MemberPermissions) -> String {
        permissionWords(initiate: permissions.initiate, vote: permissions.vote, execute: permissions.execute)
    }

    public static func durationWords(_ seconds: Int64) throws -> String {
        guard seconds >= 0 else {
            throw DecodeError.invalidConfigTransaction("Duration must be non-negative")
        }
        if seconds == 0 {
            return "no wait"
        }
        var parts: [String] = []
        var rest = seconds
        let units: [(Int64, String)] = [(86_400, "day"), (3_600, "hour"), (60, "minute"), (1, "second")]
        for (size, name) in units {
            let count = rest / size
            rest -= count * size
            if count > 0 {
                parts.append(plural(count, name))
            }
        }
        return parts.joined(separator: " ")
    }

    /// A key that may only create proposals: Initiate without Vote and without Execute.
    public static func isInitiateOnly(initiate: Bool, vote: Bool, execute: Bool) -> Bool {
        initiate && !vote && !execute
    }

    public static func isInitiateOnly(_ member: Member) -> Bool {
        isInitiateOnly(initiate: member.initiate, vote: member.vote, execute: member.execute)
    }

    public static func isInitiateOnly(_ permissions: MemberPermissions) -> Bool {
        isInitiateOnly(initiate: permissions.initiate, vote: permissions.vote, execute: permissions.execute)
    }

    /// `AGENT_CONFIG_PROPOSAL` is raised for a config proposal whose creator is an Initiate-only member.
    /// The creator is read from the proposal's own account, never taken from a label.
    public static func configProposalFlags(creator: Address, members: [Member]) -> [RiskFlag] {
        guard let member = members.first(where: { $0.key == creator }),
              isInitiateOnly(member)
        else {
            return []
        }
        var evidence: [String: String] = [
            "creator": creator.value,
            "permissions": "Initiate only",
            "memberKind": member.kind.rawValue,
        ]
        if let label = member.label, !label.isEmpty {
            evidence["label"] = label
        }
        return [DecodeFlags.danger(.AGENT_CONFIG_PROPOSAL, evidence: evidence)]
    }

    public static func configProposalFlags(creator: Address, snapshot: SquadronSnapshot) -> [RiskFlag] {
        configProposalFlags(creator: creator, members: snapshot.members)
    }

    /// Maps a decoded on-chain Squads config action to the contract `ConfigAction`.
    public static func configActionFromChain(_ action: StoredConfigAction) throws -> ConfigAction {
        switch action {
        case .addMember(let newMember):
            guard newMember.permissions.mask <= 7 else {
                throw DecodeError.invalidConfigTransaction("Invalid member permission mask \(newMember.permissions.mask)")
            }
            try DecodeBytes.decodePublicKey(newMember.key)
            return .addMember(
                ConfigActionAddMember(
                    newMember: MemberPermissions(
                        key: try Address(newMember.key),
                        initiate: newMember.permissions.canInitiate,
                        vote: newMember.permissions.canVote,
                        execute: newMember.permissions.canExecute
                    )
                )
            )

        case .removeMember(let oldMember):
            try DecodeBytes.decodePublicKey(oldMember)
            return .removeMember(ConfigActionRemoveMember(oldMember: try Address(oldMember)))

        case .changeThreshold(let newThreshold):
            return .changeThreshold(ConfigActionChangeThreshold(newThreshold: Int64(newThreshold)))

        case .setTimeLock(let newTimeLock):
            return .setTimeLock(ConfigActionSetTimeLock(newTimeLock: Int64(newTimeLock)))

        case .addSpendingLimit(let createKey, let vaultIndex, let mint, let amount, let period, let members, let destinations):
            let periodIndex = Int(period)
            guard periodIndex < spendingPeriods.count else {
                throw DecodeError.invalidConfigTransaction("Invalid spending limit period \(period)")
            }
            guard ByteCodec.isValidU64(amount) else {
                throw DecodeError.invalidConfigTransaction("Invalid spending limit amount \(amount)")
            }
            try DecodeBytes.decodePublicKey(createKey)
            try DecodeBytes.decodePublicKey(mint)
            let assetMint = try AssetMint(mint == DecodePrograms.system ? "SOL" : mint)
            let checkedMembers = try members.map { key -> Address in
                try DecodeBytes.decodePublicKey(key)
                return try Address(key)
            }
            let checkedDestinations = try destinations.map { key -> Address in
                try DecodeBytes.decodePublicKey(key)
                return try Address(key)
            }
            return .addSpendingLimit(
                ConfigActionAddSpendingLimit(
                    createKey: try Address(createKey),
                    vaultIndex: Int64(vaultIndex),
                    mint: assetMint,
                    amount: try U64(amount),
                    period: spendingPeriods[periodIndex],
                    members: checkedMembers,
                    destinations: checkedDestinations
                )
            )

        case .removeSpendingLimit(let spendingLimit):
            try DecodeBytes.decodePublicKey(spendingLimit)
            return .removeSpendingLimit(ConfigActionRemoveSpendingLimit(spendingLimit: try Address(spendingLimit)))

        case .setRentCollector(let newRentCollector):
            let address: Address?
            if let value = newRentCollector {
                try DecodeBytes.decodePublicKey(value)
                address = try Address(value)
            } else {
                address = nil
            }
            return .setRentCollector(ConfigActionSetRentCollector(newRentCollector: address))
        }
    }

    /// One `config` action per input action, in order. Each `before` reflects prior actions.
    public static func describeConfigActions(
        _ actions: [ConfigAction],
        snapshot: SquadronSnapshot,
        context: ConfigContext = ConfigContext()
    ) throws -> [DecodedActionConfig] {
        var state = ConfigState(
            members: snapshot.members,
            threshold: snapshot.threshold,
            timeLockSec: snapshot.timeLockSec,
            rentCollector: snapshot.rentCollector,
            spendingLimits: snapshot.spendingLimits.map { limit in
                LimitEntry(
                    address: limit.address.value,
                    vaultIndex: limit.vaultIndex,
                    mint: limit.mint,
                    amount: limit.amount,
                    period: limit.period,
                    members: limit.members,
                    destinations: limit.destinations
                )
            }
        )
        return try actions.map { action in
            try step(action, state: &state, context: context)
        }
    }

    public static func decodeConfigProposal(_ input: ConfigProposalInput) throws -> DecodeResult {
        let actions = try describeConfigActions(input.actions, snapshot: input.snapshot, context: input.context)
        let flags = configProposalFlags(creator: input.creator, snapshot: input.snapshot)
        return DecodeResult(actions: actions.map { .config($0) }, flags: flags)
    }

    /// Decodes a verified `AccountInfo` (generated contract model) as a Squads v4 `ConfigTransaction`,
    /// binding it to the snapshot's multisig and derived transaction PDA.
    public static func decodeConfigTransaction(
        _ info: AccountInfo,
        snapshot: SquadronSnapshot,
        context: ConfigContext = ConfigContext(),
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> DecodedConfigTransaction {
        guard !info.executable else {
            throw AccountDecodeError.executableAccount(info.address.value)
        }
        try DecodeBytes.decodePublicKey(info.address.value)
        try DecodeBytes.decodePublicKey(info.owner.value)
        try DecodeBytes.decodePublicKey(snapshot.multisig.value)
        let raw = Data(try DecodeBytes.decodeCanonicalBase64(info.dataB64))
        guard case .configTransaction(let account) = try SquadsAccounts.decode(
            owner: info.owner.value,
            data: raw,
            expectedType: .configTransaction,
            programId: programId,
            core: core
        ) else {
            throw DecodeError.invalidConfigTransaction("ConfigTransaction decode failed")
        }
        return try decodeConfigTransaction(
            accountAddress: info.address,
            account: account,
            snapshot: snapshot,
            context: context,
            programId: programId,
            core: core
        )
    }

    /// Decodes an already-parsed `ConfigTransactionAccount` after verifying its multisig and PDA binding.
    public static func decodeConfigTransaction(
        accountAddress: Address,
        account: ConfigTransactionAccount,
        snapshot: SquadronSnapshot,
        context: ConfigContext = ConfigContext(),
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> DecodedConfigTransaction {
        try DecodeBytes.decodePublicKey(accountAddress.value)
        try DecodeBytes.decodePublicKey(snapshot.multisig.value)
        let expectedPda = try SquadsPda.transaction(
            multisig: snapshot.multisig.value,
            index: account.index,
            programId: programId,
            core: core
        ).address
        guard account.multisig == snapshot.multisig.value && expectedPda == accountAddress.value else {
            throw DecodeError.invalidConfigTransaction("Config transaction PDA or multisig mismatch: \(accountAddress.value)")
        }
        let configActions = try account.actions.map { try configActionFromChain($0) }
        try DecodeBytes.decodePublicKey(account.creator)
        let creator = try Address(account.creator)
        let actions = try describeConfigActions(configActions, snapshot: snapshot, context: context)
        let flags = configProposalFlags(creator: creator, snapshot: snapshot)
        return DecodedConfigTransaction(
            actions: actions,
            flags: flags,
            creator: creator,
            index: try U64(account.index),
            configActions: configActions
        )
    }

    // MARK: - Private Formatting Helpers

    private static func voters(_ members: [Member]) -> Int64 {
        Int64(members.filter(\.vote).count)
    }

    private static func plural(_ count: Int64, _ one: String, _ many: String? = nil) -> String {
        "\(count) \(count == 1 ? one : (many ?? "\(one)s"))"
    }

    private static func memberCountWords(_ count: Int) -> String {
        plural(Int64(count), "member")
    }

    private static func periodWords(_ period: SpendingLimitPeriod) -> String {
        switch period {
        case .oneTime: return "once"
        case .day: return "per day"
        case .week: return "per week"
        case .month: return "per month"
        }
    }

    private static func thresholdWords(_ threshold: Int64, _ members: [Member]) -> String {
        "\(plural(threshold, "approval")) of \(plural(voters(members), "voter"))"
    }

    private static func amountWords(_ raw: U64, mint: AssetMint, context: ConfigContext) throws -> String {
        let asset: AssetRef?
        if mint.value == "SOL" {
            asset = AssetRef(mint: AssetMint(rawValue: "SOL")!, symbol: "SOL", decimals: 9)
        } else if let known = context.assets[mint.value] {
            guard known.mint.value == mint.value && (0...255).contains(known.decimals) else {
                throw DecodeError.invalidConfigTransaction("Mint metadata disagrees with spending limit")
            }
            asset = known
        } else {
            asset = nil
        }
        guard let asset else {
            guard ByteCodec.isValidU64(raw.value) else {
                throw DecodeError.invalidConfigTransaction("Invalid u64 spending limit amount")
            }
            return "\(raw.value) raw units of \(mint.value)"
        }
        let formatted = try DecodeBytes.formatRawAmountString(raw.value, decimals: Int(asset.decimals))
        return "\(formatted) \(asset.symbol ?? asset.mint.value)"
    }

    private static func limitWords(
        vaultIndex: Int64,
        mint: AssetMint,
        amount: U64,
        period: SpendingLimitPeriod,
        members: [Address],
        destinations: [Address],
        context: ConfigContext
    ) throws -> String {
        let who = members.isEmpty ? "no members" : plural(Int64(members.count), "member")
        let whereText = destinations.isEmpty ? "any destination" : plural(Int64(destinations.count), "destination")
        let memberList = members.map(\.value).joined(separator: ", ")
        let destinationSuffix = destinations.isEmpty
            ? ""
            : " (\(destinations.map(\.value).joined(separator: ", ")))"
        let amountText = try amountWords(amount, mint: mint, context: context)
        return "\(amountText) \(periodWords(period)) from vault \(vaultIndex) for \(who) (\(memberList)) to \(whereText)\(destinationSuffix)"
    }

    private static func step(
        _ action: ConfigAction,
        state: inout ConfigState,
        context: ConfigContext
    ) throws -> DecodedActionConfig {
        switch action {
        case .addMember(let payload):
            let before = memberCountWords(state.members.count)
            let next = payload.newMember
            if state.members.contains(where: { $0.key == next.key }) {
                return DecodedActionConfig(
                    op: .addMember,
                    before: before,
                    after: "No change: \(next.key.value) is already a member and the action fails"
                )
            }
            state.members.append(
                Member(
                    key: next.key,
                    initiate: next.initiate,
                    vote: next.vote,
                    execute: next.execute,
                    label: nil,
                    kind: .human
                )
            )
            return DecodedActionConfig(
                op: .addMember,
                before: before,
                after: "\(memberCountWords(state.members.count)); \(next.key.value) with \(permissionWords(next))"
            )

        case .removeMember(let payload):
            let old = state.members.first(where: { $0.key == payload.oldMember })
            let beforeSuffix = old.map { "; \($0.key.value) has \(permissionWords($0))" } ?? ""
            let before = "\(memberCountWords(state.members.count))\(beforeSuffix)"
            guard let old else {
                return DecodedActionConfig(
                    op: .removeMember,
                    before: before,
                    after: "No change: \(payload.oldMember.value) is not a member and the action fails"
                )
            }
            state.members.removeAll(where: { $0.key == old.key })
            var notes = [memberCountWords(state.members.count)]
            let naming = state.spendingLimits.filter { $0.members.contains(old.key) }.count
            if naming > 0 {
                notes.append("\(plural(Int64(naming), "spending limit")) still \(naming == 1 ? "names" : "name") this key")
            }
            let remainingVoters = voters(state.members)
            if state.threshold > remainingVoters {
                notes.append(
                    "\(plural(state.threshold, "approval")) are needed but only \(plural(remainingVoters, "voter")) would remain, so the action fails"
                )
            }
            return DecodedActionConfig(
                op: .removeMember,
                before: before,
                after: notes.joined(separator: "; ")
            )

        case .changeThreshold(let payload):
            let before = thresholdWords(state.threshold, state.members)
            let count = voters(state.members)
            let fails = payload.newThreshold < 1 || payload.newThreshold > count
            state.threshold = payload.newThreshold
            let suffix = fails ? "; the number must be between 1 and the number of voters, so the action fails" : ""
            return DecodedActionConfig(
                op: .changeThreshold,
                before: before,
                after: "\(thresholdWords(payload.newThreshold, state.members))\(suffix)"
            )

        case .setTimeLock(let payload):
            let before = try durationWords(state.timeLockSec)
            state.timeLockSec = payload.newTimeLock
            return DecodedActionConfig(
                op: .setTimeLock,
                before: before,
                after: try durationWords(payload.newTimeLock)
            )

        case .setRentCollector(let payload):
            let before = state.rentCollector?.value ?? disabledRentCollection
            state.rentCollector = payload.newRentCollector
            return DecodedActionConfig(
                op: .setRentCollector,
                before: before,
                after: payload.newRentCollector?.value ?? disabledRentCollection
            )

        case .addSpendingLimit(let payload):
            guard (0...255).contains(payload.vaultIndex) else {
                throw DecodeError.invalidConfigTransaction("Invalid vault index \(payload.vaultIndex)")
            }
            let before = plural(Int64(state.spendingLimits.count), "spending limit")
            state.spendingLimits.append(
                LimitEntry(
                    address: "new:\(payload.createKey.value)",
                    vaultIndex: payload.vaultIndex,
                    mint: payload.mint,
                    amount: payload.amount,
                    period: payload.period,
                    members: payload.members,
                    destinations: payload.destinations
                )
            )
            let description = try limitWords(
                vaultIndex: payload.vaultIndex,
                mint: payload.mint,
                amount: payload.amount,
                period: payload.period,
                members: payload.members,
                destinations: payload.destinations,
                context: context
            )
            return DecodedActionConfig(
                op: .addSpendingLimit,
                before: before,
                after: "\(plural(Int64(state.spendingLimits.count), "spending limit")); new: \(description)"
            )

        case .removeSpendingLimit(let payload):
            let before = plural(Int64(state.spendingLimits.count), "spending limit")
            guard let foundIndex = state.spendingLimits.firstIndex(where: { $0.address == payload.spendingLimit.value }) else {
                return DecodedActionConfig(
                    op: .removeSpendingLimit,
                    before: before,
                    after: "No change: \(payload.spendingLimit.value) is not a spending limit of this squadron and the action fails"
                )
            }
            let found = state.spendingLimits.remove(at: foundIndex)
            let description = try limitWords(
                vaultIndex: found.vaultIndex,
                mint: found.mint,
                amount: found.amount,
                period: found.period,
                members: found.members,
                destinations: found.destinations,
                context: context
            )
            return DecodedActionConfig(
                op: .removeSpendingLimit,
                before: "\(before); \(description) (\(found.address))",
                after: "\(plural(Int64(state.spendingLimits.count), "spending limit")); \(found.address) removed"
            )
        }
    }
}
