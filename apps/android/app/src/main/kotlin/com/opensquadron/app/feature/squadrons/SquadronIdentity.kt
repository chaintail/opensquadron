package com.opensquadron.app.feature.squadrons

import com.opensquadron.app.data.live.SquadsLivePda
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.settings.EndpointPair
import java.security.MessageDigest
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException

internal fun parseSquadron(text: String): Address? {
    if (text.length > AppLinks.MAX_URI_LENGTH) return null
    return AppLinks.parseAddress(text.trim()) ?: (AppLinks.parseUrl(text) as? AppLink.Squadron)?.multisig
}

/**
 * Only the multisig account. A full snapshot additionally enumerates spending limits, an indexed
 * operation some public nodes disable. Never substitute this read for a snapshot or a signing read.
 */
data class SquadronIdentity internal constructor(
    val address: Address,
    val threshold: Int,
    val members: List<Address>,
    val timeLockSeconds: Long,
    val authority: Address?,
    val slot: Long,
    val voters: Set<Address> = emptySet(),
    val executors: Set<Address> = emptySet(),
    val initiators: Set<Address> = emptySet(),
) {
    val thresholdText: String get() {
        val count = voters.size.takeIf { it > 0 } ?: members.size
        return "$threshold of $count " + if (count == 1) "voter" else "voters"
    }
    val vaultZero get() = SquadsLivePda.vault(address.value, 0)
}

sealed interface IdentityRead {
    data class Verified(val identity: SquadronIdentity) : IdentityRead
    data object Mismatch : IdentityRead
    data object Invalid : IdentityRead
    data object Unavailable : IdentityRead
}

private fun validatedIdentity(info: AccountInfo?, address: Address): SquadronIdentity? {
    if (info == null || info.executable || info.address != address || info.owner.value != SquadsAccounts.PROGRAM_ID) return null
    val account = SquadsAccounts.decode(info.owner.value, Base64.getDecoder().decode(info.dataB64), "Multisig")
        as MultisigAccount
    if (SquadsLivePda.multisig(account.createKey) != address.value ||
        account.threshold !in 1..account.members.count { it.permissions.mask and 2 != 0 } ||
        account.members.any { it.permissions.mask !in 0..7 } ||
        account.staleTransactionIndex.toULong() > account.transactionIndex.toULong()
    ) return null
    val members = account.members.map { Address(it.key) }
    if (members.distinct().size != members.size) return null
    fun withPermission(bit: Int) = account.members.filter { it.permissions.mask and bit != 0 }
        .mapTo(mutableSetOf()) { Address(it.key) }
    return SquadronIdentity(
        address, account.threshold, members, account.timeLock,
        account.configAuthority.takeUnless { it == "11111111111111111111111111111111" }?.let(::Address), info.slot,
        voters = withPermission(2), executors = withPermission(4), initiators = withPermission(1),
    )
}

suspend fun readSquadronIdentity(
    address: Address,
    endpoints: EndpointPair,
    transport: RpcTransport = HttpRpcTransport(),
): IdentityRead = runInterruptible(Dispatchers.IO) {
    try {
        val rpc = SolanaRpc(endpoints.primary, endpoints.secondary, transport)
        val raw = rpc.readVerified(listOf(address.value))
        val result = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        if (!result.read.match || result.read.endpoints != listOf(endpoints.primary, endpoints.secondary) ||
            result.read.accounts.singleOrNull()?.address != address
        ) return@runInterruptible IdentityRead.Mismatch
        val identity = validatedIdentity(result.accounts.singleOrNull(), address)
        if (identity != null) IdentityRead.Verified(identity) else IdentityRead.Invalid
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: VerificationMismatchException) {
        IdentityRead.Mismatch
    } catch (_: IllegalArgumentException) {
        IdentityRead.Invalid
    } catch (_: Exception) {
        IdentityRead.Unavailable
    }
}

// See packages/squads/src/discover/layout.ts. The optional rent collector shifts the first key by 32.
internal fun memberFilters(member: Address, rank: Int, withRentCollector: Boolean): JsonArray {
    require(rank in 0..9)
    val discriminator = MessageDigest.getInstance("SHA-256").digest("account:Multisig".toByteArray()).copyOf(8)
    val first = if (withRentCollector) 132 else 100
    fun matches(offset: Int, bytes: String) = buildJsonObject {
        put("memcmp", buildJsonObject {
            put("offset", offset)
            put("bytesB58", bytes)
        })
    }
    return JsonArray(listOf(matches(0, Base58.encode(discriminator)), matches(first + 33 * rank, member.value)))
}

internal data class Discovery(val found: List<SquadronIdentity>, val incomplete: Boolean = false, val stop: Boolean = false)

/**
 * The primary's index supplies hints only. Validate each address independently on both nodes,
 * check membership locally, then start a fresh preview on selection. Never return a mismatch as a hit.
 */
internal suspend fun discover(
    member: Address,
    endpoints: EndpointPair,
    transport: RpcTransport = HttpRpcTransport(),
): Discovery {
    val rpc = SolanaRpc(endpoints.primary, endpoints.secondary, transport)
    val tried = mutableSetOf<Address>()
    val found = mutableListOf<SquadronIdentity>()
    return try {
        withTimeoutOrNull(30_000L) {
            for (rank in 0..9) for (rent in listOf(false, true)) {
                val candidates = runInterruptible(Dispatchers.IO) {
                    rpc.getProgramAccounts(SquadsAccounts.PROGRAM_ID, memberFilters(member, rank, rent))
                }
                for (hint in candidates) {
                    val address = AppLinks.parseAddress(hint.jsonObject.getValue("address").jsonPrimitive.content) ?: continue
                    if (!tried.add(address)) continue
                    if (tried.size > 40) return@withTimeoutOrNull Discovery(found, incomplete = true)
                    when (val read = readSquadronIdentity(address, endpoints, transport)) {
                        is IdentityRead.Verified -> if (member in read.identity.members) found += read.identity
                        IdentityRead.Invalid -> continue
                        IdentityRead.Unavailable -> return@withTimeoutOrNull Discovery(found, incomplete = true)
                        IdentityRead.Mismatch -> return@withTimeoutOrNull Discovery(emptyList(), stop = true)
                    }
                }
            }
            Discovery(found)
        } ?: Discovery(found, incomplete = true)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        Discovery(found, incomplete = true)
    }
}
