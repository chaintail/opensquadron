package com.opensquadron.app.feature.positions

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
import com.opensquadron.app.feature.swap.PendingSwap
import com.opensquadron.app.feature.swap.SwapEnvelope
import com.opensquadron.app.feature.swap.SwapJournal
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.SwapWallet
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.WalletTestData
import java.io.File
import java.math.BigInteger
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.UnsignedTransaction

/** Public custody and oracle records with a synthetic vault, synthetic positions, and unsigned SDK messages.
 * Neither generated keys nor the in-memory simulation account deltas are evidence of a live fill. */
internal val reference by lazy {
    val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
    val bytes = File(root, "apps/android/app/src/test/resources/positions/unsigned.json").readBytes()
    assertEquals("a491179e47ffd83ee396b12957c82ec96764a5f05054d259441e661ed207da9f", TransferProposal.sha256Hex(bytes))
    Json.parseToJsonElement(bytes.decodeToString()).jsonObject
}
internal fun JsonObject.field(key: String) = getValue(key).jsonPrimitive.content
internal fun JsonObject.raw(key: String) = Base64.getDecoder().decode(field(key))
internal fun closeRow(index: Int) = reference.getValue("close").jsonArray[index].jsonObject
internal fun AccountInfo.edit(transform: (ByteArray) -> Unit) =
    copy(dataB64 = Base64.getEncoder().encodeToString(bytes().also(transform)))

internal class PositionBank(
    val closing: Int? = null, val base: TransferFixture = TransferFixture(),
) : TransferRpc by base, SwapWallet, TransferSubmitter, SwapJournal, PositionIndex {
    val scope = SwapScope(base.scope.multisig, 0, base.scope.creator, pair)
    val store = base.rows
    val program = JupiterRequests.PROGRAM
    private val signer = WalletTestData.keyPair(311)
    private val fee = 5_000L
    val posted = 20_000_000_000L
    var now = reference.field("at").toLong()
    var elapsed = 42L
    var other: String? = null
    var journal: PendingSwap? = null
    var disabled = false
    var busy = false
    var skipAuth = false
    var corruptSig = false
    var pendingRequest = false
    var proposal: AccountInfo? = null
    var sendError = false
    var innerFault: (MutableMap<String, AccountInfo>) -> Unit = {}
    var outerFault: (MutableMap<String, AccountInfo>) -> Unit = {}
    var beforeAuth: () -> Unit = {}
    var afterSign: () -> Unit = {}
    var afterWrite: () -> Unit = {}
    var calls = 0
    var releases = 0
    var sent = 0
    var innerCount = 0
    var outerCount = 0
    lateinit var packet: JupiterPacket
    val workflow = PositionWorkflow(scope, this, this, this, this, this, { base.active && it == scope },
        otherProposal = { other }, wall = { now }, elapsed = { elapsed })

    init {
        val env = reference.getValue("env").jsonObject
        assertEquals(env.field("multisig"), scope.multisig.value)
        assertEquals(env.field("vault"), scope.vault)
        assertEquals(env.field("transactionIndex"), base.p.index)
        for ((key, row) in reference.getValue("rows").jsonObject) {
            store[key] = base.account(key, 3_000_000L, row.jsonObject.field("owner"), row.jsonObject.raw("dataB64"))
        }
        store[program] = base.account(program, 55_000_000L).copy(executable = true)
        for (m in JupMarket.entries) {
            val mint = ByteArray(82).also { it[44] = m.decimals.toByte(); it[45] = 1 }
            store[m.mint] = base.account(m.mint, 3_000_000L, Programs.TOKEN, mint)
            val ata = m.token().associatedAddress(scope.vault)
            store[ata] = token(ata, scope.vault, m, posted)
        }
        if (closing != null) addPosition(closing)
    }

    fun addPosition(number: Int): String {
        val row = closeRow(number)
        val key = row.getValue("record").jsonObject.field("account")
        store[key] = base.account(key, 1_200_000L, program, row.raw("data"))
        return key
    }

    fun token(account: String, owner: String, m: JupMarket, amount: Long): AccountInfo {
        val data = ByteArray(165)
        Base58.address(m.mint).copyInto(data)
        Base58.address(owner).copyInto(data, 32)
        amount.toBigInteger().u64le().copyInto(data, 64)
        data[108] = 1
        return base.account(account, 2_039_280L, Programs.TOKEN, data)
    }

    fun change(key: String, edit: (ByteArray) -> Unit) {
        store[key] = assertNotNull(store[key]).edit(edit)
    }

    suspend fun prepare(): JupiterSnapshot {
        val state = workflow.snapshot()
        val plan = if (closing == null) state.hedge(HedgeInputs(50, 4), 50, now)
            else state.close(state.positions.single().contract, 100, now)
        packet = JupiterPacket(scope, plan, state.next)
        return state
    }

    suspend fun preview(): PositionReview {
        val state = prepare()
        return workflow.preview(state, packet.plan)
    }

    override suspend fun rows(program: String, prefix: ByteArray, offset: Int, address: String, minSlot: Long): List<AccountInfo> {
        ensureTransfer(!disabled, "Program account reads unavailable")
        assertTrue(minSlot <= base.hash.slot)
        return if (program == this.program) {
            assertEquals(104, offset)
            if (pendingRequest) listOf(request()) else emptyList()
        } else {
            assertEquals(8, offset)
            assertEquals(scope.multisig.value, address)
            listOfNotNull(proposal)
        }
    }

    private fun request(): AccountInfo = with(packet) {
        val opened = (now / 1000).toBigInteger().u64le()
        val data = REQUEST_TAG + Base58.address(scope.vault) + Base58.address(JUP_POOL) +
            Base58.address(contract.market.custody) + Base58.address(contract.position) + Base58.address(token.mint) +
            opened + opened + (if (plan.opening) plan.notional.u64le() + plan.margin.u64le() else ByteArray(16)) +
            byteArrayOf(if (plan.opening) 1 else 2, 0, contract.sideTag.toByte(), 1) + plan.limit.u64le() +
            ByteArray(4) + (if (plan.opening) byteArrayOf(0) else byteArrayOf(1, 1)) + byteArrayOf(0) +
            index.toBigInteger().u64le() + byteArrayOf(requestBump.toByte(), 0)
        base.account(request, 2_600_000L, program, data)
    }

    fun settled(): MutableMap<String, AccountInfo> = with(packet) {
        val after = base.proposalRows().toMutableMap()
        val tx = after.getValue(receipt.transactionAddress)
        val original = MessageCodec.storedBorsh(MessageCodec.compile(scope.vault, base.p.innerInstructions()))
        val body = MessageCodec.storedBorsh(MessageCodec.decodeCompact(compactMessage()))
        val bytes = tx.bytes().copyOf(tx.bytes().size - original.size) + body
        after[receipt.transactionAddress] = tx.copy(dataB64 = Base64.getEncoder().encodeToString(bytes))
        after
    }

    private fun requested(): MutableMap<String, AccountInfo> = with(packet) {
        val rent = 2_600_000L + 2_039_280L + if (plan.opening) 1_200_000L else 0L
        val amount = if (plan.opening) plan.margin.longValueExact() else 0L
        val position = if (plan.opening) {
            val bytes = closeRow(1).raw("data").also { it.fill(0, 153, 209) }
            base.account(contract.position, 1_200_000L, program, bytes)
        } else assertNotNull(store[contract.position])
        mutableMapOf(
            scope.creator to base.account(scope.creator, 1_000_000_000L - fee),
            scope.vault to base.account(scope.vault, 20_000_000_000L - rent),
            vaultToken to this@PositionBank.token(vaultToken, scope.vault, contract.backing, posted - amount),
            escrow to this@PositionBank.token(escrow, request, contract.backing, amount),
            request to this@PositionBank.request(),
            contract.position to position,
        )
    }

    override suspend fun simulate(tx: UnsignedTransaction, addresses: List<String>, minSlot: Long): Pair<Simulated, Simulated> {
        assertTrue(minSlot <= base.hash.slot)
        val outer = scope.multisig.value in addresses
        val post = if (outer) {
            outerCount++
            assertContentEquals(packet.transaction(BLOCK).wire, tx.wire)
            settled()
        } else {
            innerCount++
            assertContentEquals(packet.simulation(BLOCK).wire, tx.wire)
            requested()
        }
        assertEquals(addresses.toSet(), post.keys)
        val second = post.toMutableMap()
        if (outer) outerFault(second) else innerFault(second)
        fun result(map: Map<String, AccountInfo>) = Simulated(BigInteger.valueOf(fee), Accounts(base.hash.slot, map))
        return result(post) to result(second)
    }

    override fun load(multisig: String) = journal
    override fun update(multisig: String, expected: PendingSwap?, next: PendingSwap?) {
        assertEquals(scope.multisig.value, multisig)
        assertEquals(journal, expected)
        journal = next?.let { PendingSwap.decode(it.encode(), multisig) }
        if (next?.signature != null) afterWrite()
    }

    override suspend fun sign(
        envelope: SwapEnvelope, canRelease: () -> Boolean, beforeRelease: suspend () -> Boolean,
    ): SignOutcome {
        calls++
        assertNotNull(journal)
        assertEquals(packet.receipt, envelope.proposal)
        beforeAuth()
        if (busy) return SignOutcome.Busy
        if (!skipAuth && (!beforeRelease() || !canRelease())) return SignOutcome.Refused("mismatch", "changed")
        releases++
        val expected = packet.transaction(BLOCK).wire
        assertContentEquals(expected, envelope.checkedWire(envelope.prepared(), scope.creator, packet.receipt.intent()))
        val bytes = signer.signTransaction(expected)
        val signature = Base58.encode(bytes.copyOfRange(1, 65))
        if (corruptSig) bytes[9] = (bytes[9].toInt() xor 1).toByte()
        afterSign()
        return SignOutcome.Signed(bytes, signature)
    }

    override suspend fun sendSigned(bytes: ByteArray): SendResult {
        sent++
        assertContentEquals(signer.signTransaction(packet.transaction(BLOCK).wire), bytes)
        val signature = assertNotNull(journal?.signature)
        if (sendError) throw java.io.IOException("Uncertain submission")
        store.putAll(settled())
        return SendResult.Sent(signature)
    }

    override suspend fun status(signature: Sig, expires: Long): SignatureCheckResult = base.status(signature, expires)
}
