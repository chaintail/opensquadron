package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.BLOCK
import com.opensquadron.app.feature.send.Simulated
import com.opensquadron.app.feature.send.TransferFixture
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.TransferSubmitter
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.WalletTestData
import java.io.File
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.UnsignedTransaction

/** SWP-01 fixture bytes are unsigned public router answers for a synthetic taker. Rebind only the
 * three taker-specific accounts to the test squad. Test-scope wallet keys never leave this JVM. */
internal fun sample(name: String, order: SwapOrder): String {
    val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
    val original = File(root, "packages/swap/test/v2/$name.json").readText()
    val ix = Json.parseToJsonElement(original).jsonObject.getValue("swapInstruction").jsonObject
    val originalVault = ix.getValue("accounts").jsonArray.map { it.jsonObject }
        .single { it.getValue("isSigner").jsonPrimitive.content == "true" }.getValue("pubkey").jsonPrimitive.content
    return original.replace(order.sell.token().associatedAddress(originalVault), order.source)
        .replace(order.buy.token().associatedAddress(originalVault), order.destination)
        .replace(originalVault, order.scope.vault)
}

internal class SwapBank(
    private val name: String = "direct-1dex",
    val base: TransferFixture = TransferFixture(TransferAsset.Token(USDC, 6, Programs.TOKEN, false), "2000000"),
) : TransferRpc by base, SwapWallet, TransferSubmitter, SwapJournal, SwapRouter {
    val scope = SwapScope(base.scope.multisig, 0, base.scope.creator, pair)
    val native = Holding(0, "SOL", "20000000000", 9)
    val order = if (name.endsWith("-reverse")) SwapOrder(scope, native, base.holding.copy(raw = "0"), "10000000", 50)
        else SwapOrder(scope, base.holding, native, "2000000", 50)
    val fixture = sample(name, order)
    var reply = fixture
    val quote = parseQuote(order, reply, base.now)
    private val tableRows = Json.parseToJsonElement(reply).jsonObject.getValue("addressesByLookupTableAddress").jsonObject
    private val tables = tableRows.map { (key, row) ->
        AddressLookupTable(key, row.jsonArray.map { it.jsonPrimitive.content })
    }
    val plan = SwapProposal(quote, base.p.index, tables)
    val p = plan.receipt
    var confirmed = true
    var journal: PendingSwap? = null
    var failWrite = false
    var failMarket = false
    var transferPending = false
    var settingsPending = false
    var fakeAuth = false
    var tamper = false
    var staleData = false
    var lowOutput = false
    var extraDebit = false
    var badRent = false
    var busy = false
    var beforeWallet: () -> Unit = {}
    var afterSign: () -> Unit = {}
    var afterSave: () -> Unit = {}
    var sendFailure: () -> Unit = {}
    var requests = 0
    var walletCalls = 0
    var releases = 0
    var sent = 0
    var simulations = 0
    var mainnetCalls = 0
    var actorActive = true
    private val signer = WalletTestData.keyPair(311)
    private val sourceRaw = 9_007_199_254_740_993L
    private val input = order.amount.toLong()
    private val output = quote.outRaw.toLong()
    private val fee = 5000L
    private val reverse = order.sell.mint == "SOL"
    val rows get() = base.rows

    init {
        if (reverse) rows[order.destination] = null
        val mint = ByteArray(82).also { it[44] = 9; it[45] = 1 }
        rows[WRAPPED_SOL] = base.account(WRAPPED_SOL, 2_039_280L, Programs.TOKEN, mint)
        for (program in listOf(JupiterSwap.PROGRAM, Programs.TOKEN, Programs.SYSTEM, ATA_PROGRAM, Programs.TOKEN_2022, MEMO_PROGRAM) +
            quote.legs.map { it.venue.program }) {
            rows[program] = base.account(program, 1).copy(executable = true)
        }
        for (leg in quote.legs) rows[leg.pool] = base.account(leg.pool, 1, leg.venue.program)
        for (table in tables) {
            val data = ByteBuffer.allocate(56 + table.addresses.size * 32).order(ByteOrder.LITTLE_ENDIAN)
            data.putInt(1).putLong(-1L).putLong(base.hash.slot - 20)
            data.position(56)
            for (address in table.addresses) data.put(Base58.address(address))
            rows[table.key] = base.account(table.key, 1, LookupTables.PROGRAM_ID, data.array())
        }
    }

    fun workflow(context: SwapScope = scope) = SwapWorkflow(context, this, this, this, this, this,
        { actorActive && it == context }, { settingsPending }, { transferPending }, { base.now })
    suspend fun preview() = workflow().preview(quote, base.hash.slot)

    override suspend fun mainnet() {
        mainnetCalls++
        ensureTransfer(!staleData, "Wrong cluster")
    }

    override suspend fun build(order: SwapOrder): String {
        requests++
        ensureTransfer(!failMarket, "Unavailable")
        return reply
    }

    fun settled(): Map<String, AccountInfo> {
        val post = base.proposalRows().toMutableMap()
        val tx = post.getValue(p.transactionAddress)
        val original = MessageCodec.storedBorsh(MessageCodec.compile(scope.vault, base.p.innerInstructions()))
        val replacement = MessageCodec.storedBorsh(MessageCodec.compile(scope.vault, quote.instructions(), tables))
        val bytes = tx.bytes().copyOf(tx.bytes().size - original.size) + replacement
        post[p.transactionAddress] = tx.copy(dataB64 = Base64.getEncoder().encodeToString(bytes))
        return post
    }

    override suspend fun simulate(tx: UnsignedTransaction, addresses: List<String>, minSlot: Long): Pair<Simulated, Simulated> {
        simulations++
        assertTrue(minSlot <= base.hash.slot)
        val amount = if (lowOutput) quote.minimum.toLong() - 1 else output
        val debit = if (extraDebit) input + 1 else input
        val post: Map<String, AccountInfo?> = if (p.multisig in addresses) {
            assertContentEquals(plan.transaction(BLOCK).wire, tx.wire)
            settled()
        } else {
            assertContentEquals(plan.simulation(BLOCK).wire, tx.wire)
            if (reverse) mapOf(
                p.creator to base.account(p.creator, 1_000_000_000L - fee),
                scope.vault to base.account(scope.vault, 20_000_000_000L - debit - 2_039_280L),
                order.source to null,
                order.destination to base.tokenRow(order.destination, scope.vault, amount),
            ) else mapOf(
                p.creator to base.account(p.creator, 1_000_000_000L - fee),
                scope.vault to base.account(scope.vault, 20_000_000_000L + amount),
                order.source to base.tokenRow(order.source, scope.vault, sourceRaw - debit),
                order.destination to null,
            )
        }
        assertEquals(addresses.toSet(), post.keys)
        val result = Simulated(BigInteger.valueOf(fee), Accounts(base.hash.slot, post))
        return result to if (badRent && p.multisig in addresses) result.copy(fee = BigInteger.TEN) else result
    }

    override fun load(multisig: String) = journal
    override fun update(multisig: String, expected: PendingSwap?, next: PendingSwap?) {
        assertEquals(p.multisig, multisig)
        assertEquals(journal, expected)
        ensureTransfer(!failWrite, "Storage unavailable")
        journal = next?.let { PendingSwap.decode(it.encode(), multisig) }
        if (next?.signature != null) afterSave()
    }

    override suspend fun sign(
        envelope: SwapEnvelope, canRelease: () -> Boolean, beforeRelease: suspend () -> Boolean,
    ): SignOutcome {
        walletCalls++
        assertNotNull(journal)
        assertEquals(p, envelope.proposal)
        beforeWallet()
        if (busy) return SignOutcome.Busy
        if (!fakeAuth && (!beforeRelease() || !canRelease())) return SignOutcome.Refused("mismatch", "stale")
        releases++
        val expected = plan.transaction(BLOCK).wire
        assertContentEquals(expected, envelope.checkedWire(envelope.prepared(), p.creator, p.intent()))
        val bytes = signer.signTransaction(expected)
        val signature = Base58.encode(bytes.copyOfRange(1, 65))
        if (tamper) bytes[10] = (bytes[10].toInt() xor 1).toByte()
        afterSign()
        return SignOutcome.Signed(bytes, signature)
    }

    override suspend fun sendSigned(bytes: ByteArray): SendResult {
        sent++
        assertContentEquals(signer.signTransaction(plan.transaction(BLOCK).wire), bytes)
        val signature = assertNotNull(journal?.signature)
        sendFailure()
        if (confirmed) rows.putAll(settled())
        return SendResult.Sent(signature)
    }

    override suspend fun status(signature: Sig, expires: Long): SignatureCheckResult = base.status(signature, expires)
}
