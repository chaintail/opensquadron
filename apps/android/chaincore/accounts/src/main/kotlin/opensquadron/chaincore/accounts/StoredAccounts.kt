package opensquadron.chaincore.accounts

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.encodeToJsonElement

/** SDK-shaped on-chain records, not the contracts' projected read models.
 * All u64/i64 fields are exact decimal strings; u32 fields use Long.
 */
sealed interface StoredAccount

@Serializable
data class StoredPermissions(val mask: Int)

@Serializable
data class StoredMember(val key: String, val permissions: StoredPermissions)

@Serializable
data class MultisigAccount(
    val createKey: String, val configAuthority: String, val threshold: Int,
    val timeLock: Long, val transactionIndex: String, val staleTransactionIndex: String,
    val rentCollector: String?, val bump: Int, val members: List<StoredMember>,
) : StoredAccount

@Serializable
sealed class StoredProposalStatus {
    @Serializable @SerialName("Draft") data class Draft(val timestamp: String) : StoredProposalStatus()
    @Serializable @SerialName("Active") data class Active(val timestamp: String) : StoredProposalStatus()
    @Serializable @SerialName("Rejected") data class Rejected(val timestamp: String) : StoredProposalStatus()
    @Serializable @SerialName("Approved") data class Approved(val timestamp: String) : StoredProposalStatus()
    @Serializable @SerialName("Executing") data object Executing : StoredProposalStatus()
    @Serializable @SerialName("Executed") data class Executed(val timestamp: String) : StoredProposalStatus()
    @Serializable @SerialName("Cancelled") data class Cancelled(val timestamp: String) : StoredProposalStatus()
}

@Serializable
data class ProposalAccount(
    val multisig: String, val transactionIndex: String, val status: StoredProposalStatus,
    val bump: Int, val approved: List<String>, val rejected: List<String>, val cancelled: List<String>,
) : StoredAccount

@Serializable
data class StoredInstruction(val programIdIndex: Int, val accountIndexes: List<Int>, val data: List<Int>)

@Serializable
data class StoredAddressTableLookup(
    val accountKey: String, val writableIndexes: List<Int>, val readonlyIndexes: List<Int>,
)

/** The stored Borsh message uses u32 vector lengths, unlike the compact create-message format.
 * Indexes may refer to table-loaded keys; resolution belongs to the device's verified-read path.
 */
@Serializable
data class StoredMessage(
    val numSigners: Int, val numWritableSigners: Int, val numWritableNonSigners: Int,
    val accountKeys: List<String>, val instructions: List<StoredInstruction>,
    val addressTableLookups: List<StoredAddressTableLookup>,
)

@Serializable
data class VaultTransactionAccount(
    val multisig: String, val creator: String, val index: String, val bump: Int,
    val vaultIndex: Int, val vaultBump: Int, val ephemeralSignerBumps: List<Int>, val message: StoredMessage,
) : StoredAccount

@Serializable
sealed class StoredConfigAction {
    @Serializable @SerialName("AddMember")
    data class AddMember(val newMember: StoredMember) : StoredConfigAction()
    @Serializable @SerialName("RemoveMember")
    data class RemoveMember(val oldMember: String) : StoredConfigAction()
    @Serializable @SerialName("ChangeThreshold")
    data class ChangeThreshold(val newThreshold: Int) : StoredConfigAction()
    @Serializable @SerialName("SetTimeLock")
    data class SetTimeLock(val newTimeLock: Long) : StoredConfigAction()
    @Serializable @SerialName("AddSpendingLimit")
    data class AddSpendingLimit(
        val createKey: String, val vaultIndex: Int, val mint: String, val amount: String,
        val period: Int, val members: List<String>, val destinations: List<String>,
    ) : StoredConfigAction()
    @Serializable @SerialName("RemoveSpendingLimit")
    data class RemoveSpendingLimit(val spendingLimit: String) : StoredConfigAction()
    @Serializable @SerialName("SetRentCollector")
    data class SetRentCollector(val newRentCollector: String?) : StoredConfigAction()
}

@Serializable
data class ConfigTransactionAccount(
    val multisig: String, val creator: String, val index: String, val bump: Int,
    val actions: List<StoredConfigAction>,
) : StoredAccount

@Serializable
data class SpendingLimitAccount(
    val multisig: String, val createKey: String, val vaultIndex: Int, val mint: String,
    val amount: String, val period: Int, val remainingAmount: String, val lastReset: String,
    val bump: Int, val members: List<String>, val destinations: List<String>,
) : StoredAccount

@Serializable
data class BatchAccount(
    val multisig: String, val creator: String, val index: String, val bump: Int,
    val vaultIndex: Int, val vaultBump: Int, val size: Long, val executedTransactionIndex: Long,
) : StoredAccount

@Serializable
data class VaultBatchTransactionAccount(
    val bump: Int, val ephemeralSignerBumps: List<Int>, val message: StoredMessage,
) : StoredAccount

@Serializable
data class TransactionBufferAccount(
    val multisig: String, val creator: String, val bufferIndex: Int, val vaultIndex: Int,
    val finalBufferHash: List<Int>, val finalBufferSize: Int, val buffer: List<Int>,
) : StoredAccount

@Serializable
data class ProgramConfigAccount(
    val authority: String, val multisigCreationFee: String, val treasury: String, val reserved: List<Int>,
) : StoredAccount

private val wireJson = Json { classDiscriminator = "__kind" }

/** Canonical SDK field names for golden-vector comparison and differential consumers. */
fun StoredAccount.toJson(): JsonObject = when (this) {
    is MultisigAccount -> wireJson.encodeToJsonElement(this)
    is ProposalAccount -> wireJson.encodeToJsonElement(this)
    is VaultTransactionAccount -> wireJson.encodeToJsonElement(this)
    is ConfigTransactionAccount -> wireJson.encodeToJsonElement(this)
    is SpendingLimitAccount -> wireJson.encodeToJsonElement(this)
    is BatchAccount -> wireJson.encodeToJsonElement(this)
    is VaultBatchTransactionAccount -> wireJson.encodeToJsonElement(this)
    is TransactionBufferAccount -> wireJson.encodeToJsonElement(this)
    is ProgramConfigAccount -> wireJson.encodeToJsonElement(this)
} as JsonObject
