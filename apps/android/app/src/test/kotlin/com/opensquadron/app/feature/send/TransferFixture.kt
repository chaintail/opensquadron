package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.feature.squadrons.endpoints
import com.opensquadron.app.feature.squadrons.multisig
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.WalletTestData
import java.io.File
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.AdditionalPayments
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferLine
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferEnvelope
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.UnsignedTransaction

internal const val USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
internal const val BLOCK = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA"

private val rosterVector by lazy {
    val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
    val doc = Json.parseToJsonElement(File(root, "packages/vectors/out/squads/accounts.json").readText())
    val entry = doc.jsonObject.getValue("cases").jsonArray.map { it.jsonObject }
        .single { it["name"]?.jsonPrimitive?.content == "multisig_rent_some" }
    entry.getValue("input").jsonObject.getValue("dataHex").jsonPrimitive.content
        .chunked(2).map { it.toInt(16).toByte() }.toByteArray()
}

private fun discriminator(kind: String) = MessageDigest.getInstance("SHA-256")
    .digest("account:$kind".toByteArray()).copyOf(8)

private fun little(n: Long): ByteArray = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(n).array()

/** No wallet associations and no network. The signer lives solely inside the existing JVM wallet fixture. */
internal class TransferFixture(
    val asset: TransferAsset = TransferAsset.Sol,
    val amount: String = "1250000000",
    val memo: String? = null,
    vectorActor: Address? = null,
    val extra: List<TransferLine> = emptyList(),
    val recipient: Address = Address("Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"),
    val createKey: String? = null,
    repeatedRequest: String? = null,
    mixedRequest: String? = null,
    private val tokenBalance: Long = 9_007_199_254_740_993L,
) : TransferRpc, TransferWallet, TransferSubmitter, TransferJournal {
    private val signer by lazy { WalletTestData.keyPair(311) }
    override val pair = endpoints
    val scope = SendScope(createKey?.let { Address(CreateBuilder.multisigAddress(it)) } ?: multisig,
        0, vectorActor ?: Address(signer.address), pair)
    val p = TransferProposal(scope.multisig.value, "9007199254740993", 0, scope.creator.value, recipient.value, asset, amount, memo,
        extra.takeIf { it.isNotEmpty() }?.let {
            if (mixedRequest != null) {
                require(repeatedRequest == null || repeatedRequest == mixedRequest)
                AdditionalPayments.importedMixed(it, mixedRequest, repeatedRequest != null)
            } else if (repeatedRequest == null) AdditionalPayments(it) else AdditionalPayments.importedRepeats(it, repeatedRequest)
        })
    private val token = asset as? TransferAsset.Token
    private val sol = if (vectorActor == null) 20_000_000_000L else 9_007_199_274_740_993L
    private val payerSol = 1_000_000_000L
    private val rent = p.payments.count { it.createRecipientAccount } * 2_039_280L
    private val fee = 5000L
    val holding = if (token == null) Holding(0, "SOL", sol.toString(), 9)
        else Holding(0, token.mint, tokenBalance.toString(), token.decimals, token2022 = token.program == Programs.TOKEN_2022)
    val draft = TransferDraft(scope, holding, amount, recipient, memo,
        p.additional?.withVerifiedLines(extra.map { line -> line.copy(createRecipientAccount = false) }))
    val hash = RecentHash(BLOCK, 100_150L, 123_456L)
    val price = ProposalCost(fee.toBigInteger(), 7_000_000L.toBigInteger(), rent.toBigInteger())
    var now = 1_000L
    var active = true
    var validBlock = true
    var expired = false
    var badFee = false
    var badSimulation = false
    var shortSecondBy = 0L
    var omittedRent = false
    var networkChanged = false
    var refuseWrite = false
    var mutateWalletBytes = false
    var skipReleaseCheck = false
    var beforeAuthorization: () -> Unit = {}
    var afterSignature: () -> Unit = {}
    var afterSave: () -> Unit = {}
    var walletResult: SignOutcome? = null
    var sentResult: SendResult? = null
    var statusResult: SignatureCheckResult? = null
    var publish = true
    var journal: PendingTransfer? = null
    var walletCalls = 0
    var releases = 0
    var sent = 0
    var simulations = 0
    val rows = mutableMapOf<String, AccountInfo?>()

    init {
        rows[p.multisig] = roster(false)
        rows[p.creator] = account(p.creator, payerSol)
        rows[p.vault] = account(p.vault, sol)
        for (line in p.payments) if (line.recipient != p.creator) {
            rows[line.recipient] = account(line.recipient, 2_000_000L)
        }
        for (unit in p.assets.filterIsInstance<TransferAsset.Token>().distinct()) {
            val mint = ByteArray(82).also { it[44] = unit.decimals.toByte(); it[45] = 1 }
            rows[unit.mint] = account(unit.mint, 3_000_000L, unit.program, mint)
            val source = unit.associatedAddress(p.vault)
            rows[source] = tokenRow(source, p.vault, tokenBalance, unit = unit)
            p.payments.forEachIndexed { i, line ->
                if (unit != p.assets[i]) return@forEachIndexed
                val key = unit.associatedAddress(line.recipient)
                if (!line.createRecipientAccount && p.destinations.indexOf(key) == i) {
                    rows[key] = tokenRow(key, line.recipient, 9L, unit = unit)
                }
            }
        }
    }

    fun workflow(isActive: () -> Boolean = { active }) = TransferWorkflow(this, this, this, this,
        { it == scope && isActive() }, { now })

    fun account(address: String, balance: Long, owner: String = Programs.SYSTEM, data: ByteArray = byteArrayOf()) =
        AccountInfo(Address(address), Address(owner), U64(balance.toString()), false,
            Base64.getEncoder().encodeToString(data), hash.slot)

    fun roster(advanced: Boolean, permissions: Int = 7): AccountInfo {
        val bytes = rosterVector.copyOf()
        createKey?.let {
            val key = Base58.address(it)
            key.copyInto(bytes, 8)
            bytes[127] = opensquadron.chaincore.rpc.Pda.findProgramAddress(
                listOf("multisig".toByteArray(), "multisig".toByteArray(), key), SquadsPda.PROGRAM_ID,
            ).second.toByte()
        }
        little(p.index.toLong() - if (advanced) 0 else 1).copyInto(bytes, 78)
        Base58.address(p.creator).copyInto(bytes, 132)
        bytes[164] = permissions.toByte()
        return account(p.multisig, 9_000_000L, SquadsAccounts.PROGRAM_ID, bytes)
    }

    fun tokenRow(
        address: String, owner: String, balance: Long, state: Int = 1, unit: TransferAsset.Token? = token,
    ): AccountInfo {
        val t = requireNotNull(unit)
        val base = ByteArray(165)
        Base58.address(t.mint).copyInto(base)
        Base58.address(owner).copyInto(base, 32)
        little(balance).copyInto(base, 64)
        base[108] = state.toByte()
        val bytes = if (t.program == Programs.TOKEN_2022) base + byteArrayOf(2, 7, 0, 0, 0) else base
        return account(address, 2_039_280L, t.program, bytes)
    }

    fun proposalRows(proposal: TransferProposal = p): Map<String, AccountInfo> {
        val multi = Base58.address(p.multisig)
        val index = little(p.index.toLong())
        val txBump = SquadsPda.transaction(p.multisig, p.index).bump.toByte()
        val vaultBump = SquadsPda.vault(p.multisig, p.vaultIndex).bump.toByte()
        val proposalBump = SquadsPda.proposal(p.multisig, p.index).bump.toByte()
        val tx = discriminator("VaultTransaction") + multi + Base58.address(proposal.creator) + index +
            byteArrayOf(txBump, 0, vaultBump) + ByteArray(4) +
            MessageCodec.storedBorsh(MessageCodec.compile(p.vault, proposal.innerInstructions()))
        val record = discriminator("Proposal") + multi + index + byteArrayOf(1) + little(1_800_000_000L) +
            byteArrayOf(proposalBump) + ByteArray(12)
        return mapOf(
            p.creator to account(p.creator, payerSol - fee - 7_000_000L),
            p.multisig to roster(true),
            p.transactionAddress to account(p.transactionAddress, 4_000_000L, SquadsAccounts.PROGRAM_ID, tx),
            p.proposalAddress to account(p.proposalAddress, 3_000_000L, SquadsAccounts.PROGRAM_ID, record),
        )
    }

    override suspend fun mainnet() { ensureTransfer(!networkChanged, CHANGED) }
    override suspend fun verified(addresses: List<String>, minSlot: Long): Accounts {
        assertTrue(hash.slot >= minSlot)
        assertEquals(addresses.distinct(), addresses)
        return Accounts(hash.slot, addresses.associateWith(rows::get))
    }
    override suspend fun freshHash(minSlot: Long) = hash
    override suspend fun checkHash(hash: RecentHash, minSlot: Long) {
        assertEquals(this.hash, hash)
        ensureTransfer(validBlock, EXPIRED)
    }
    override suspend fun expired(height: Long) = expired

    /** Apply ordered credits and debits one at a time, independently of TransferProposal.totals. */
    private fun mixedEffects(): Map<String, AccountInfo> {
        val out = mutableMapOf(p.creator to account(p.creator, payerSol - fee))
        var vault = sol
        val sources = mutableMapOf<String, Long>()
        val credits = mutableMapOf<String, Long>()
        for ((i, line) in p.payments.withIndex()) {
            val debit = line.amountRaw.toLong()
            val credit = debit - if (i == 1) shortSecondBy else 0
            when (val unit = line.alternateAsset ?: asset) {
                TransferAsset.Sol -> {
                    vault -= debit
                    val key = line.recipient
                    val before = if (key == p.creator) payerSol - fee else 2_000_000L
                    credits[key] = (credits[key] ?: before) + credit
                    out[key] = account(key, credits.getValue(key))
                }
                is TransferAsset.Token -> {
                    val source = unit.associatedAddress(p.vault)
                    val target = unit.associatedAddress(line.recipient)
                    if (line.createRecipientAccount && !omittedRent) vault -= 2_039_280L
                    sources[source] = (sources[source] ?: tokenBalance) - debit
                    val before = if (line.createRecipientAccount) 0L else 9L
                    credits[target] = (credits[target] ?: before) + credit
                    out[source] = tokenRow(source, p.vault, sources.getValue(source), unit = unit)
                    out[target] = tokenRow(target, line.recipient, credits.getValue(target), unit = unit)
                }
            }
        }
        out[p.vault] = account(p.vault, vault)
        return out
    }

    override suspend fun simulate(tx: UnsignedTransaction, addresses: List<String>, minSlot: Long): Pair<Simulated, Simulated> {
        simulations++
        val post: Map<String, AccountInfo> = if (p.multisig in addresses) {
            assertContentEquals(p.transaction(BLOCK).wire, tx.wire)
            proposalRows()
        } else if (p.mixed) {
            assertContentEquals(SolanaWire.v0(p.creator, BLOCK, p.innerInstructions()).wire, tx.wire)
            mixedEffects()
        } else {
            assertContentEquals(SolanaWire.v0(p.creator, BLOCK, p.innerInstructions()).wire, tx.wire)
            val amount = p.totalRaw.toLong()
            buildMap {
                put(p.creator, account(p.creator, payerSol - fee))
                put(p.vault, account(p.vault, sol - if (token == null) amount else if (omittedRent) 0L else rent))
                if (token != null) put(p.source, tokenRow(p.source, p.vault, tokenBalance - amount))
                p.payments.forEachIndexed { i, line ->
                    val key = p.destinations[i]
                    if (p.destinations.indexOf(key) != i) return@forEachIndexed
                    val debit = p.payments.indices.filter { p.destinations[it] == key }.sumOf { n ->
                        p.payments[n].amountRaw.toLong() - if (n == 1) shortSecondBy else 0L
                    }
                    if (token == null) {
                        val before = if (line.recipient == p.creator) payerSol - fee else 2_000_000L
                        put(key, account(key, before + debit))
                    } else {
                        val before = if (line.createRecipientAccount) 0L else 9L
                        put(key, tokenRow(key, line.recipient, before + debit))
                    }
                }
            }
        }
        assertEquals(addresses.toSet(), post.keys)
        val result = Simulated(fee.toBigInteger(), Accounts(hash.slot, post))
        val other = when {
            badFee -> result.copy(fee = BigInteger.ONE)
            badSimulation -> result.copy(accounts = Accounts(hash.slot, post + (p.creator to rows[p.creator])))
            else -> result
        }
        return result to other
    }

    override fun load(multisig: String) = journal
    override fun update(multisig: String, expected: PendingTransfer?, next: PendingTransfer?) {
        assertEquals(p.multisig, multisig)
        assertEquals(journal, expected)
        ensureTransfer(!refuseWrite, "Storage unavailable")
        journal = next?.let { PendingTransfer.decode(it.encode(), multisig) }
        if (next?.signature != null) afterSave()
    }

    override suspend fun sign(
        envelope: TransferEnvelope, canRelease: () -> Boolean, beforeRelease: suspend () -> Boolean,
    ): SignOutcome {
        walletCalls++
        assertNotNull(journal)
        assertEquals(p, envelope.proposal)
        beforeAuthorization()
        if (!skipReleaseCheck && (!beforeRelease() || !canRelease())) {
            return SignOutcome.Refused("declarationMismatch", "stale")
        }
        releases++
        walletResult?.let { return it }
        val bytes = signer.signTransaction(p.transaction(BLOCK).wire)
        val signature = Base58.encode(bytes.copyOfRange(1, 65))
        if (mutateWalletBytes) bytes[bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
        afterSignature()
        return SignOutcome.Signed(bytes, signature)
    }

    override suspend fun sendSigned(bytes: ByteArray): SendResult {
        sent++
        assertContentEquals(signer.signTransaction(p.transaction(BLOCK).wire), bytes)
        val signature = assertNotNull(journal?.signature)
        sentResult?.let { return it }
        if (publish) rows.putAll(proposalRows())
        return SendResult.Sent(signature)
    }

    override suspend fun status(signature: Sig, expires: Long): SignatureCheckResult =
        statusResult ?: SignatureCheckResult.Landed(SignatureStatus(signature, hash.slot, Commitment.V_confirmed, null))
}
