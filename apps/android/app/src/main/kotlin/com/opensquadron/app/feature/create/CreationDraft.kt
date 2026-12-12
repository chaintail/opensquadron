package com.opensquadron.app.feature.create

import com.google.crypto.tink.subtle.Ed25519Sign
import com.opensquadron.app.feature.members.CreationSigner
import com.opensquadron.app.feature.members.HUMAN_ONLY
import com.opensquadron.app.feature.members.parseDelay
import com.opensquadron.app.feature.members.parseSigner
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.squadrons.readableLabel
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.MemberPermissions
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.SquadronCreation

internal data class SetupMember(val id: Int, val wallet: String, val mask: Int, val automated: Boolean = false) {
    val effective get() = if (automated) 1 else mask
    val votes get() = effective and 2 != 0
    fun permissions(index: Int): MemberPermissions {
        val key = parseSigner(wallet) ?: throw SendStop("Check the signing address for member $index.")
        ensureTransfer(effective in 1..7, "Choose at least one permission for member $index.")
        return MemberPermissions(key, effective and 1 != 0, votes, effective and 4 != 0)
    }
}

internal data class CreationDraft(
    val members: List<SetupMember>,
    val name: String = "",
    val threshold: String = "2",
    val delaySeconds: String = "3600",
    val collectToVault: Boolean = true,
    val human: Boolean = false,
) {
    companion object {
        fun initial(creator: Address) = CreationDraft(listOf(SetupMember(0, creator.value, 7), SetupMember(1, "", 7)))
    }

    val voters get() = members.count { it.votes }
    val needed get() = threshold.toIntOrNull()?.takeIf { it.toString() == threshold && it in 1..voters }
    fun update(entry: SetupMember) = copy(members = members.map { if (it.id == entry.id) entry else it }, human = false)
    fun add() = copy(members = members + SetupMember(members.maxOf { it.id } + 1, "", 2), human = false)
    fun remove(id: Int) = copy(members = members.filterNot { it.id == id && id != 0 }, human = false)

    fun validate(creator: Address): List<MemberPermissions> {
        ensureTransfer(readableLabel(name, 48) == name.trim(), "Use a short local name, up to 48 characters.")
        ensureTransfer(members.size in 1..16 && members.first().id == 0 &&
            !members.first().automated && members.first().wallet == creator.value, "Check the connected wallet.")
        val roles = members.mapIndexed { i, member -> member.permissions(i + 1) }
        ensureTransfer(roles.map { it.key }.distinct().size == roles.size, "Enter each wallet only once.")
        ensureTransfer(roles.any { it.initiate } && roles.any { it.execute } && voters > 0,
            "Keep at least one proposer, one voter and one executor.")
        ensureTransfer(needed != null, "Set the approval threshold from 1 to $voters.")
        parseDelay(delaySeconds)
        ensureTransfer(human, HUMAN_ONLY)
        return roles
    }

    fun order(creator: Address, key: String, treasury: String): SquadronCreation {
        val roles = validate(creator)
        return SquadronCreation(creator.value, key, treasury, roles, requireNotNull(needed),
            parseDelay(delaySeconds), collectToVault)
    }
}

/** One temporary key for the non-authority creation seed. No custody, recovery phrase or persistent key store. */
internal class TemporaryCreationKey private constructor(pair: Ed25519Sign.KeyPair) : CreationSigner, AutoCloseable {
    val address = Base58.encode(pair.publicKey)
    private var material: ByteArray? = pair.privateKey

    @Synchronized
    override fun close() {
        material?.fill(0)
        material = null
    }

    @Synchronized
    override fun signCreation(message: ByteArray): ByteArray {
        val key = checkNotNull(material)
        material = null
        return try {
            Ed25519Sign(key).sign(message)
        } finally {
            key.fill(0)
        }
    }

    companion object {
        fun generate() = TemporaryCreationKey(Ed25519Sign.KeyPair.newKeyPair())
    }
}
