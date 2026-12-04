package opensquadron.chaincore.accounts

import java.math.BigInteger
import java.security.MessageDigest

class AccountDecodeException(message: String) : IllegalArgumentException(message)

/** Pure local decoding. The caller must compare the full account bytes from independent RPCs
 * and verify the account PDA before using this record to authorize a signature.
 */
object SquadsAccounts {
    const val PROGRAM_ID = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"

    private val accountTypes = listOf(
        "Multisig", "Proposal", "VaultTransaction", "ConfigTransaction", "SpendingLimit",
        "Batch", "VaultBatchTransaction", "TransactionBuffer", "ProgramConfig",
    ).associateWith { name ->
        MessageDigest.getInstance("SHA-256").digest("account:$name".toByteArray(Charsets.UTF_8)).copyOf(8)
    }

    /** Owner is checked before the discriminator. Trailing allocated account storage is ignored,
     * as in the SDK; it is still part of the caller's byte-for-byte endpoint comparison.
     * expectedType prevents substituting a different valid Squads account at a typed call site.
     */
    fun decode(owner: String, data: ByteArray, expectedType: String? = null): StoredAccount {
        if (owner != PROGRAM_ID) throw AccountDecodeException("Account is not owned by Squads v4")
        val reader = BorshReader(data)
        val discriminator = reader.bytes(8)
        val type = accountTypes.entries.firstOrNull { it.value.contentEquals(discriminator) }?.key
            ?: throw AccountDecodeException("Unknown Squads account discriminator")
        if (expectedType != null && type != expectedType) {
            throw AccountDecodeException("Expected $expectedType account, received $type")
        }
        return with(reader) {
            when (type) {
                "Multisig" -> MultisigAccount(
                    key(), key(), u16(), u32(), u64(), u64(), optionalKey(), u8(), vector(33) { member() },
                )
                "Proposal" -> ProposalAccount(key(), u64(), status(), u8(), keys(), keys(), keys())
                "VaultTransaction" -> VaultTransactionAccount(
                    key(), key(), u64(), u8(), u8(), u8(), byteVector(), message(),
                )
                "ConfigTransaction" -> ConfigTransactionAccount(key(), key(), u64(), u8(), vector(2) { action() })
                "SpendingLimit" -> SpendingLimitAccount(
                    key(), key(), u8(), key(), u64(), period(), u64(), i64(), u8(), keys(), keys(),
                )
                "Batch" -> BatchAccount(key(), key(), u64(), u8(), u8(), u8(), u32(), u32())
                "VaultBatchTransaction" -> VaultBatchTransactionAccount(u8(), byteVector(), message())
                "TransactionBuffer" -> TransactionBufferAccount(
                    key(), key(), u8(), u8(), bytes(32).map { it.toInt() and 255 }, u16(), byteVector(),
                )
                "ProgramConfig" -> ProgramConfigAccount(key(), u64(), key(), bytes(64).map { it.toInt() and 255 })
                else -> throw AccountDecodeException("Unsupported Squads account type")
            }
        }
    }
}

/** Counts are bounded against bytes remaining BEFORE converting to Int or allocating collections. */
private class BorshReader(private val data: ByteArray) {
    private var position = 0
    private val remaining: Int get() = data.size - position

    fun bytes(size: Int): ByteArray {
        if (size < 0 || size > remaining) throw AccountDecodeException("Truncated account at byte $position")
        return data.copyOfRange(position, position + size).also { position += size }
    }

    fun u8(): Int {
        if (remaining == 0) throw AccountDecodeException("Truncated account at byte $position")
        return data[position++].toInt() and 255
    }

    fun u16(): Int = u8() or (u8() shl 8)
    fun u32(): Long = u8().toLong() or (u8().toLong() shl 8) or
        (u8().toLong() shl 16) or (u8().toLong() shl 24)
    fun u64(): String = BigInteger(1, bytes(8).reversedArray()).toString()
    fun i64(): String = BigInteger(bytes(8).reversedArray()).toString()

    fun key(): String {
        val raw = bytes(32)
        var value = BigInteger(1, raw)
        val base = BigInteger.valueOf(58)
        val alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
        val encoded = StringBuilder()
        while (value.signum() != 0) {
            val parts = value.divideAndRemainder(base)
            encoded.append(alphabet[parts[1].toInt()])
            value = parts[0]
        }
        repeat(raw.takeWhile { it == 0.toByte() }.size) { encoded.append('1') }
        return encoded.reverse().toString()
    }

    fun optionalKey(): String? = when (val tag = u8()) {
        0 -> null
        1 -> key()
        else -> throw AccountDecodeException("Invalid option tag $tag")
    }

    fun <T> vector(minimumWidth: Int, read: BorshReader.() -> T): List<T> {
        val count = u32()
        if (count > remaining / minimumWidth) throw AccountDecodeException("Vector length exceeds account data")
        return List(count.toInt()) { read() }
    }

    fun byteVector(): List<Int> = vector(1) { u8() }
    fun keys(): List<String> = vector(32) { key() }
    fun member(): StoredMember = StoredMember(key(), StoredPermissions(u8()))

    fun period(): Int = u8().also {
        if (it !in 0..3) throw AccountDecodeException("Invalid spending period $it")
    }

    fun status(): StoredProposalStatus = when (val tag = u8()) {
        0 -> StoredProposalStatus.Draft(i64())
        1 -> StoredProposalStatus.Active(i64())
        2 -> StoredProposalStatus.Rejected(i64())
        3 -> StoredProposalStatus.Approved(i64())
        4 -> StoredProposalStatus.Executing
        5 -> StoredProposalStatus.Executed(i64())
        6 -> StoredProposalStatus.Cancelled(i64())
        else -> throw AccountDecodeException("Invalid proposal status $tag")
    }

    fun action(): StoredConfigAction = when (val tag = u8()) {
        0 -> StoredConfigAction.AddMember(member())
        1 -> StoredConfigAction.RemoveMember(key())
        2 -> StoredConfigAction.ChangeThreshold(u16())
        3 -> StoredConfigAction.SetTimeLock(u32())
        4 -> StoredConfigAction.AddSpendingLimit(key(), u8(), key(), u64(), period(), keys(), keys())
        5 -> StoredConfigAction.RemoveSpendingLimit(key())
        6 -> StoredConfigAction.SetRentCollector(optionalKey())
        else -> throw AccountDecodeException("Invalid config action $tag")
    }

    fun message(): StoredMessage = StoredMessage(
        u8(), u8(), u8(), keys(),
        vector(9) { StoredInstruction(u8(), byteVector(), byteVector()) },
        vector(40) { StoredAddressTableLookup(key(), byteVector(), byteVector()) },
    )
}
