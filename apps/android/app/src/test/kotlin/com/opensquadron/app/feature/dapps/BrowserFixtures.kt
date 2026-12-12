package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.proposals.ProposalFixtures
import java.math.BigInteger
import java.util.Base64
import kotlin.test.assertNotNull
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.create.*
import opensquadron.chaincore.tx.wire.*

/** Public contract snapshot and synthetic unsigned packets only. Never contacts a provider. */
internal object BrowserFixtures {
    private val base: SquadronSnapshot = ProposalFixtures.squad
    val squad: SquadronSnapshot = base.copy(vaults = (0..1).map {
        SquadronSnapshotVaultsItem(it.toLong(), Address(SquadsPda.vault(base.multisig.value, it).pubkey))
    })
    val choices: List<BrowserVault> = BrowserVault.available(squad, squad.multisig)
    val vault: BrowserVault = choices.first()
    val creator: Address = squad.members.first { it.initiate }.key
    val site: BrowserAddress = requireNotNull(BrowserAddress.parse("https://jup.ag/trade"))
    fun key(seed: Int) = Base58.encode(ByteArray(32) { (seed + it).toByte() })
    fun proposal(asset: TransferAsset = TransferAsset.Sol, amount: String = "3000000") = TransferProposal(
        squad.multisig.value, (squad.transactionIndex.value.toBigInteger() + BigInteger.ONE).toString(),
        vault.index, creator.value, key(90), asset, amount,
    )
    fun token(create: Boolean = false, program: String = CreateBuilder.TOKEN_PROGRAM) =
        TransferAsset.Token(key(81), 6, program, create)
    fun packet(
        plan: TransferProposal = proposal(),
        legacy: Boolean = false,
        hash: String = key(56),
        instructions: List<TransactionInstruction> = plan.innerInstructions(),
    ) = if (legacy) SolanaWire.legacy(plan.vault, hash, instructions).wire
        else SolanaWire.v0(plan.vault, hash, instructions).wire

    fun accounts(plan: TransferProposal): List<AccountInfo?> {
        val asset = plan.asset as TransferAsset.Token
        fun account(key: String, bytes: ByteArray): AccountInfo = AccountInfo(
            Address(key), Address(asset.program), U64("2039280"), false, Base64.getEncoder().encodeToString(bytes), squad.slot,
        )
        fun holding(key: String, owner: String) = account(key, ByteArray(165).also {
            Base58.publicKey(asset.mint).copyInto(it)
            Base58.publicKey(owner).copyInto(it, 32)
            it[108] = 1
        })
        return listOf(
            holding(plan.source, plan.vault),
            account(asset.mint, ByteArray(82).also { it[44] = asset.decimals.toByte(); it[45] = 1 }),
            if (asset.createRecipientAccount) null else holding(plan.destination, plan.recipient),
        )
    }

    suspend fun parse(
        bytes: ByteArray,
        rows: List<AccountInfo?> = emptyList(),
        snapshot: SquadronSnapshot = squad,
        member: Address = creator,
    ) = BrowserTransfer.parse(bytes, vault, member, snapshot) { rows }

    const val connect = """{"action":"connect"}"""
    const val uuid = "00000000-1111-2222-3333-444444444444"
    fun propose(session: String, bytes: ByteArray, account: String = vault.address.value) = buildJsonObject {
        put("action", "propose")
        put("session", session)
        put("chain", "solana:mainnet")
        put("account", account)
        put("transaction", Base64.getEncoder().encodeToString(bytes))
    }.toString()

    class Visit(member: Address? = creator, address: BrowserAddress = site) {
        var now = 123L
        var current = true
        val visit = BrowserVisit(address, vault, member, { current }, { now })
        val replies = mutableListOf<String>()
        val last get() = Json.parseToJsonElement(replies.last()).jsonObject
        val payload get() = last.getValue("payload").jsonObject
        init {
            visit.visible = true
            visit.start(address.url)
            visit.commit(address.url, address.url)
        }
        fun request(
            text: String? = connect,
            url: String? = visit.site.url,
            origin: String? = visit.site.origin,
            top: Boolean = true,
        ) {
            visit.receive(url, origin, top, text) { replies.add(it) }
        }
        fun grant(): String {
            request()
            visit.consent(assertNotNull(visit.pending))
            return payload.getValue("session").jsonPrimitive.content
        }
        suspend fun review(
            authorization: String = grant(),
            bytes: ByteArray = packet(),
        ): Pair<SiteCall, BrowserTransfer> {
            request(propose(authorization, bytes))
            val call = assertNotNull(visit.pending)
            val transfer = parse(bytes)
            visit.offer(call, transfer)
            return call to transfer
        }
    }
}
