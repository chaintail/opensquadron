package opensquadron.chaincore.decode.extra

import java.math.BigInteger
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.decode.core.DecodeResult
import opensquadron.chaincore.decode.core.rawAmount
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.SquadsPda

/** Whether `SquadronSnapshot.spendingLimits` is a complete two-endpoint verified baseline. */
enum class SpendingLimitBaseline {
    /** Both independent RPC endpoints agreed on the complete spending-limit set. */
    Verified,
    /** Spending limits were not verified from both endpoints; absence must never be assumed. */
    Unknown,
}

/**
 * Mint metadata and spending-limit baseline provenance from the caller's verified reads.
 *
 * Defaults to [SpendingLimitBaseline.Unknown] so partial snapshots cannot fabricate absence of
 * spending limits or conceal retained spending rights on member removal.
 */
data class ConfigContext(
    val assets: Map<String, AssetRef> = emptyMap(),
    val spendingLimitBaseline: SpendingLimitBaseline = SpendingLimitBaseline.Unknown,
)

/** True when any config action in [actions] depends on the squadron's spending-limit baseline. */
fun dependsOnSpendingLimitBaseline(actions: List<ConfigAction>): Boolean =
    actions.any {
        it is ConfigActionRemoveMember ||
            it is ConfigActionAddSpendingLimit ||
            it is ConfigActionRemoveSpendingLimit
    }

data class ConfigProposalInput(
    val creator: Address,
    val actions: List<ConfigAction>,
    val snapshot: SquadronSnapshot,
    val context: ConfigContext = ConfigContext(),
)

data class DecodedConfigTransaction(
    val actions: List<DecodedActionConfig>,
    val flags: List<RiskFlag>,
    val creator: Address,
    val index: U64,
    val configActions: List<ConfigAction>,
) {
    fun toDecodeResult(): DecodeResult = DecodeResult(actions, flags)
}

private val maxU64 = BigInteger("18446744073709551615")
private const val MAX_U32 = 4294967295L
private const val MAX_U16 = 65535

private data class LimitEntry(
    val address: String,
    val vaultIndex: Long,
    val mint: AssetMint,
    val amount: U64,
    val period: SpendingLimitPeriod,
    val members: List<Address>,
    val destinations: List<Address>,
)

private class ConfigState(
    val members: MutableList<Member>,
    var threshold: Long,
    var timeLockSec: Long,
    var rentCollector: Address?,
    val spendingLimits: MutableList<LimitEntry>,
)

private fun voters(members: List<Member>): Int = members.count { it.vote }

private fun plural(count: Long, one: String, many: String = "${one}s"): String =
    "$count ${if (count == 1L) one else many}"

private fun memberCountWords(count: Int): String = plural(count.toLong(), "member")

private fun periodWords(period: SpendingLimitPeriod): String = when (period) {
    SpendingLimitPeriod.V_oneTime -> "once"
    SpendingLimitPeriod.V_day -> "per day"
    SpendingLimitPeriod.V_week -> "per week"
    SpendingLimitPeriod.V_month -> "per month"
}

fun permissionWords(initiate: Boolean, vote: Boolean, execute: Boolean): String {
    val names = buildList {
        if (initiate) add("Initiate")
        if (vote) add("Vote")
        if (execute) add("Execute")
    }
    return when (names.size) {
        0 -> "no permissions"
        3 -> "all permissions"
        1 -> "${names[0]} only"
        else -> names.joinToString(" and ")
    }
}

fun permissionWords(member: Member): String =
    permissionWords(member.initiate, member.vote, member.execute)

fun permissionWords(permissions: MemberPermissions): String =
    permissionWords(permissions.initiate, permissions.vote, permissions.execute)

fun durationWords(seconds: Long): String {
    require(seconds >= 0L) { "Duration must be non-negative" }
    if (seconds == 0L) return "no wait"
    val parts = mutableListOf<String>()
    var rest = seconds
    val units = listOf(86400L to "day", 3600L to "hour", 60L to "minute", 1L to "second")
    for ((size, name) in units) {
        val count = rest / size
        rest -= count * size
        if (count > 0L) parts.add(plural(count, name))
    }
    return parts.joinToString(" ")
}

/** A key that may only create proposals: Initiate without Vote and without Execute. */
fun isInitiateOnly(initiate: Boolean, vote: Boolean, execute: Boolean): Boolean =
    initiate && !vote && !execute

fun isInitiateOnly(member: Member): Boolean =
    isInitiateOnly(member.initiate, member.vote, member.execute)

fun isInitiateOnly(permissions: MemberPermissions): Boolean =
    isInitiateOnly(permissions.initiate, permissions.vote, permissions.execute)

/**
 * `AGENT_CONFIG_PROPOSAL` is raised for a config proposal whose creator is an Initiate-only member.
 * The creator is read from the proposal's own account, never taken from a label.
 */
fun configProposalFlags(creator: Address, members: List<Member>): List<RiskFlag> {
    val member = members.find { it.key == creator } ?: return emptyList()
    if (!isInitiateOnly(member)) return emptyList()
    val evidence = buildMap {
        put("creator", creator.value)
        put("permissions", "Initiate only")
        put("memberKind", if (member.kind == MemberKind.V_agent) "agent" else "human")
        member.label?.takeIf { it.isNotEmpty() }?.let { put("label", it) }
    }
    return listOf(
        RiskFlag(
            code = RiskCode.V_AGENT_CONFIG_PROPOSAL,
            severity = Severity.V_danger,
            enforcement = RiskFlagEnforcement.V_advisory,
            evidence = evidence,
        )
    )
}

fun configProposalFlags(creator: Address, snapshot: SquadronSnapshot): List<RiskFlag> =
    configProposalFlags(creator, snapshot.members)

private fun amountWords(raw: U64, mint: AssetMint, context: ConfigContext): String {
    val parsedRaw = BigInteger(raw.value)
    require(parsedRaw.signum() >= 0 && parsedRaw <= maxU64) { "Invalid u64 spending limit amount" }
    val asset = if (mint.value == "SOL") {
        AssetRef(AssetMint("SOL"), "SOL", 9L)
    } else {
        context.assets[mint.value]?.also { known ->
            require(known.mint.value == mint.value && known.decimals in 0L..255L) {
                "Mint metadata disagrees with spending limit"
            }
        }
    }
    if (asset == null) return "${raw.value} raw units of ${mint.value}"
    return "${rawAmount(parsedRaw, asset.decimals)} ${asset.symbol ?: asset.mint.value}"
}

private fun limitWords(
    vaultIndex: Long,
    mint: AssetMint,
    amount: U64,
    period: SpendingLimitPeriod,
    members: List<Address>,
    destinations: List<Address>,
    context: ConfigContext,
): String {
    val who = if (members.isEmpty()) "no members" else plural(members.size.toLong(), "member")
    val where = if (destinations.isEmpty()) "any destination" else plural(destinations.size.toLong(), "destination")
    val memberList = members.joinToString(", ") { it.value }
    val destinationSuffix = if (destinations.isNotEmpty()) {
        " (${destinations.joinToString(", ") { it.value }})"
    } else {
        ""
    }
    return "${amountWords(amount, mint, context)} ${periodWords(period)} from vault $vaultIndex for $who ($memberList) to $where$destinationSuffix"
}

private fun thresholdWords(threshold: Long, memberList: List<Member>): String =
    "${plural(threshold, "approval")} of ${plural(voters(memberList).toLong(), "voter")}"

private fun startState(snapshot: SquadronSnapshot): ConfigState = ConfigState(
    members = snapshot.members.toMutableList(),
    threshold = snapshot.threshold,
    timeLockSec = snapshot.timeLockSec,
    rentCollector = snapshot.rentCollector,
    spendingLimits = snapshot.spendingLimits.map { limit ->
        LimitEntry(
            address = limit.address.value,
            vaultIndex = limit.vaultIndex,
            mint = limit.mint,
            amount = limit.amount,
            period = limit.period,
            members = limit.members.toList(),
            destinations = limit.destinations.toList(),
        )
    }.toMutableList(),
)

private fun step(action: ConfigAction, state: ConfigState, context: ConfigContext): DecodedActionConfig {
    fun done(op: ConfigOp, before: String, after: String): DecodedActionConfig =
        DecodedActionConfig(op = op, before = before, after = after)

    return when (action) {
        is ConfigActionAddMember -> {
            val before = memberCountWords(state.members.size)
            val next = action.newMember
            if (state.members.any { it.key == next.key }) {
                done(ConfigOp.V_addMember, before, "No change: ${next.key.value} is already a member and the action fails")
            } else {
                state.members.add(
                    Member(
                        key = next.key,
                        initiate = next.initiate,
                        vote = next.vote,
                        execute = next.execute,
                        kind = MemberKind.V_human,
                    )
                )
                done(
                    ConfigOp.V_addMember,
                    before,
                    "${memberCountWords(state.members.size)}; ${next.key.value} with ${permissionWords(next)}",
                )
            }
        }
        is ConfigActionRemoveMember -> {
            val old = state.members.find { it.key == action.oldMember }
            val before = "${memberCountWords(state.members.size)}${if (old != null) "; ${old.key.value} has ${permissionWords(old)}" else ""}"
            if (old == null) {
                done(ConfigOp.V_removeMember, before, "No change: ${action.oldMember.value} is not a member and the action fails")
            } else {
                state.members.removeAll { it.key == old.key }
                val notes = mutableListOf(memberCountWords(state.members.size))
                val naming = state.spendingLimits.count { old.key in it.members }
                if (context.spendingLimitBaseline == SpendingLimitBaseline.Verified) {
                    if (naming > 0) {
                        notes.add("${plural(naming.toLong(), "spending limit")} still ${if (naming == 1) "names" else "name"} this key")
                    }
                } else if (naming > 0) {
                    notes.add(
                        "${plural(naming.toLong(), "known spending limit")} still ${if (naming == 1) "names" else "name"} this key; " +
                            "other spending limits could not be verified from both endpoints",
                    )
                } else {
                    notes.add("spending limits could not be verified from both endpoints; retained spending rights are unknown")
                }
                val remainingVoters = voters(state.members).toLong()
                if (state.threshold > remainingVoters) {
                    notes.add("${plural(state.threshold, "approval")} are needed but only ${plural(remainingVoters, "voter")} would remain, so the action fails")
                }
                done(ConfigOp.V_removeMember, before, notes.joinToString("; "))
            }
        }
        is ConfigActionChangeThreshold -> {
            val before = thresholdWords(state.threshold, state.members)
            val count = voters(state.members).toLong()
            val fails = action.newThreshold < 1L || action.newThreshold > count
            state.threshold = action.newThreshold
            val suffix = if (fails) "; the number must be between 1 and the number of voters, so the action fails" else ""
            done(ConfigOp.V_changeThreshold, before, "${thresholdWords(action.newThreshold, state.members)}$suffix")
        }
        is ConfigActionSetTimeLock -> {
            val before = durationWords(state.timeLockSec)
            state.timeLockSec = action.newTimeLock
            done(ConfigOp.V_setTimeLock, before, durationWords(action.newTimeLock))
        }
        is ConfigActionSetRentCollector -> {
            val noneText = "none; returned rent goes to the proposal's creator"
            val before = state.rentCollector?.value ?: noneText
            state.rentCollector = action.newRentCollector
            done(ConfigOp.V_setRentCollector, before, action.newRentCollector?.value ?: noneText)
        }
        is ConfigActionAddSpendingLimit -> {
            require(action.vaultIndex in 0L..255L) { "Invalid vault index" }
            val verified = context.spendingLimitBaseline == SpendingLimitBaseline.Verified
            val before = if (verified) {
                plural(state.spendingLimits.size.toLong(), "spending limit")
            } else {
                "spending limits not verified from both endpoints"
            }
            state.spendingLimits.add(
                LimitEntry(
                    address = "new:${action.createKey.value}",
                    vaultIndex = action.vaultIndex,
                    mint = action.mint,
                    amount = action.amount,
                    period = action.period,
                    members = action.members.toList(),
                    destinations = action.destinations.toList(),
                )
            )
            val description = limitWords(
                vaultIndex = action.vaultIndex,
                mint = action.mint,
                amount = action.amount,
                period = action.period,
                members = action.members,
                destinations = action.destinations,
                context = context,
            )
            val afterPrefix = if (verified) {
                plural(state.spendingLimits.size.toLong(), "spending limit")
            } else {
                "unknown spending limit total"
            }
            done(
                ConfigOp.V_addSpendingLimit,
                before,
                "$afterPrefix; new: $description",
            )
        }
        is ConfigActionRemoveSpendingLimit -> {
            val verified = context.spendingLimitBaseline == SpendingLimitBaseline.Verified
            val found = state.spendingLimits.find { it.address == action.spendingLimit.value }
            val beforeCount = if (verified) {
                plural(state.spendingLimits.size.toLong(), "spending limit")
            } else {
                "spending limits not verified from both endpoints"
            }
            if (found == null) {
                if (verified) {
                    done(
                        ConfigOp.V_removeSpendingLimit,
                        beforeCount,
                        "No change: ${action.spendingLimit.value} is not a spending limit of this squadron and the action fails",
                    )
                } else {
                    done(
                        ConfigOp.V_removeSpendingLimit,
                        beforeCount,
                        "Unknown effect: removes spending limit ${action.spendingLimit.value} if present (spending limits not verified from both endpoints)",
                    )
                }
            } else {
                state.spendingLimits.remove(found)
                val description = limitWords(
                    vaultIndex = found.vaultIndex,
                    mint = found.mint,
                    amount = found.amount,
                    period = found.period,
                    members = found.members,
                    destinations = found.destinations,
                    context = context,
                )
                val afterPrefix = if (verified) {
                    plural(state.spendingLimits.size.toLong(), "spending limit")
                } else {
                    "unknown spending limit total"
                }
                done(
                    ConfigOp.V_removeSpendingLimit,
                    "$beforeCount; $description (${found.address})",
                    "$afterPrefix; ${found.address} removed",
                )
            }
        }
    }
}

/**
 * One `config` action per input action, in order. Squads runs the actions of a config proposal
 * one after the other, so each `before` is the state left by the actions ahead of it.
 */
fun describeConfigActions(
    actions: List<ConfigAction>,
    snapshot: SquadronSnapshot,
    context: ConfigContext = ConfigContext(),
): List<DecodedActionConfig> {
    val state = startState(snapshot)
    return actions.map { action -> step(action, state, context) }
}

private val spendingPeriods = listOf(
    SpendingLimitPeriod.V_oneTime,
    SpendingLimitPeriod.V_day,
    SpendingLimitPeriod.V_week,
    SpendingLimitPeriod.V_month,
)

private fun checkedAddress(value: String): Address {
    Base58.address(value)
    return Address(value)
}

private fun checkedMint(value: String): AssetMint {
    Base58.address(value)
    return if (value == SquadsPda.SYSTEM_PROGRAM) AssetMint("SOL") else AssetMint(value)
}

/** Maps a decoded on-chain Squads config action to the contract's `ConfigAction`. */
fun configActionFromChain(action: StoredConfigAction): ConfigAction = when (action) {
    is StoredConfigAction.AddMember -> {
        val mask = action.newMember.permissions.mask
        require(mask in 0..7) { "Invalid member permissions" }
        ConfigActionAddMember(
            newMember = MemberPermissions(
                key = checkedAddress(action.newMember.key),
                initiate = (mask and 1) != 0,
                vote = (mask and 2) != 0,
                execute = (mask and 4) != 0,
            )
        )
    }
    is StoredConfigAction.RemoveMember ->
        ConfigActionRemoveMember(oldMember = checkedAddress(action.oldMember))
    is StoredConfigAction.ChangeThreshold -> {
        require(action.newThreshold in 0..MAX_U16) { "Invalid threshold" }
        ConfigActionChangeThreshold(newThreshold = action.newThreshold.toLong())
    }
    is StoredConfigAction.SetTimeLock -> {
        require(action.newTimeLock in 0L..MAX_U32) { "Invalid time lock" }
        ConfigActionSetTimeLock(newTimeLock = action.newTimeLock)
    }
    is StoredConfigAction.AddSpendingLimit -> {
        require(action.vaultIndex in 0..255) { "Invalid vault index" }
        val period = spendingPeriods.getOrNull(action.period)
            ?: throw IllegalArgumentException("Invalid spending limit period")
        val amount = BigInteger(action.amount)
        require(amount.signum() >= 0 && amount <= maxU64) { "Invalid spending limit amount" }
        ConfigActionAddSpendingLimit(
            createKey = checkedAddress(action.createKey),
            vaultIndex = action.vaultIndex.toLong(),
            mint = checkedMint(action.mint),
            amount = U64(action.amount),
            period = period,
            members = action.members.map(::checkedAddress),
            destinations = action.destinations.map(::checkedAddress),
        )
    }
    is StoredConfigAction.RemoveSpendingLimit ->
        ConfigActionRemoveSpendingLimit(spendingLimit = checkedAddress(action.spendingLimit))
    is StoredConfigAction.SetRentCollector ->
        ConfigActionSetRentCollector(newRentCollector = action.newRentCollector?.let(::checkedAddress))
}

private fun unverifiedBaselineFlags(actions: List<ConfigAction>, context: ConfigContext): List<RiskFlag> {
    if (context.spendingLimitBaseline == SpendingLimitBaseline.Verified) return emptyList()
    if (!dependsOnSpendingLimitBaseline(actions)) return emptyList()
    return listOf(
        RiskFlag(
            code = RiskCode.V_UNKNOWN_PROGRAM,
            severity = Severity.V_danger,
            enforcement = RiskFlagEnforcement.V_advisory,
            evidence = mapOf(
                "kind" to "config",
                "reason" to "unverifiedSpendingLimitBaseline",
            ),
        ),
    )
}

/** Actions with before and after, and the flags the creator's permissions and baseline completeness raise. */
fun decodeConfigProposal(input: ConfigProposalInput): DecodeResult = DecodeResult(
    actions = describeConfigActions(input.actions, input.snapshot, input.context),
    flags = configProposalFlags(input.creator, input.snapshot) + unverifiedBaselineFlags(input.actions, input.context),
)

/**
 * Decodes a verified ConfigTransaction account. The account must be owned by Squads v4,
 * belong to the snapshot's multisig, and sit at the PDA derived from its index; anything else
 * throws so the caller treats the proposal as unreadable.
 */
fun decodeConfigTransaction(
    info: AccountInfo,
    snapshot: SquadronSnapshot,
    context: ConfigContext = ConfigContext(),
): DecodedConfigTransaction {
    Base58.address(info.address.value)
    Base58.address(info.owner.value)
    Base58.address(snapshot.multisig.value)
    val data = decodeCanonicalBase64(info.dataB64)
    val account = SquadsAccounts.decode(info.owner.value, data, "ConfigTransaction") as ConfigTransactionAccount
    return decodeConfigTransaction(info.address, account, snapshot, context)
}

/**
 * Decodes an already-parsed ConfigTransactionAccount after verifying its multisig and PDA binding.
 */
fun decodeConfigTransaction(
    accountAddress: Address,
    account: ConfigTransactionAccount,
    snapshot: SquadronSnapshot,
    context: ConfigContext = ConfigContext(),
): DecodedConfigTransaction {
    Base58.address(accountAddress.value)
    Base58.address(snapshot.multisig.value)
    val expectedPda = SquadsPda.transaction(snapshot.multisig.value, account.index).pubkey
    require(account.multisig == snapshot.multisig.value && expectedPda == accountAddress.value) {
        "Config transaction PDA or multisig mismatch: ${accountAddress.value}"
    }
    val configActions = account.actions.map(::configActionFromChain)
    val creator = checkedAddress(account.creator)
    val actions = describeConfigActions(configActions, snapshot, context)
    val flags = configProposalFlags(creator, snapshot) + unverifiedBaselineFlags(configActions, context)
    return DecodedConfigTransaction(
        actions = actions,
        flags = flags,
        creator = creator,
        index = U64(account.index),
        configActions = configActions,
    )
}
