package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.*
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.decode.core.*
import opensquadron.chaincore.decode.extra.describeConfigActions
import opensquadron.chaincore.decode.percolator.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58 as RpcBase58
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

/** Negative regressions from QA-03b (all 7 failed prior to FIX-QA03B). */
class Qa03bRegressionTest {
    private val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    private val member = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB")
    private val index = U64("1")
    private fun key(n: Int) = Address(RpcBase58.encode(ByteArray(32) { n.toByte() }))
    private val vault get() = Address(SquadsPda.vault(multisig.value, 0).pubkey)
    private fun meta(a: Address, signer: Boolean = false, writable: Boolean = false) = IxKey(a, signer, writable)
    private fun u64(n: Long) = ByteArray(8) { (n ushr (8 * it)).toByte() }
    private fun b64(b: ByteArray) = Base64.getEncoder().encodeToString(b)

    private fun unknownSnapshot(status: ProposalStatus): VerifiedProposalSnapshot {
        // System AuthorizeNonceAccount: change a vault-controlled nonce account to key(77).
        val decoded = createDecoderRegistry().decode(Ix(Address(Programs.SYSTEM),
            listOf(meta(key(76), writable = true), meta(vault, signer = true)),
            b64(byteArrayOf(7, 0, 0, 0) + RpcBase58.address(key(77).value))))
        val view = ProposalView(
            multisig = multisig, index = index, kind = ProposalViewKind.V_vault,
            status = status, stale = false, statusAt = 0L, threshold = 1L, rejectCutoff = 1L,
            approved = if (status == ProposalStatus.V_approved) listOf(member) else emptyList(),
            rejected = emptyList(), cancelled = emptyList(), creator = member, vaultIndex = 0L,
            actions = decoded.actions, flags = decoded.flags,
            read = VerifiedRead(emptyList(), listOf("https://rpc-a.example", "https://rpc-b.example"), true),
            pdas = ProposalViewPdas(Address(SquadsPda.transaction(multisig.value, index.value).pubkey),
                Address(SquadsPda.proposal(multisig.value, index.value).pubkey)),
        )
        return VerifiedProposalSnapshot(view, listOf(member), listOf(member), 0L, 1L,
            byteArrayOf(0), byteArrayOf(0), chainNowMs = 1000L, readAtLocalMs = 1000L)
    }

    @Test fun unknownInstructionCannotBeApproved() {
        val s = unknownSnapshot(ProposalStatus.V_active)
        assertIs<DecodedActionUnknown>(s.proposal.actions.single())
        assertIs<SignBlock.IncompleteDecode>(SignRules.blockFor(SignFlowAction.Approve, s, member, 1000L))
    }

    @Test fun unknownInstructionCannotBeExecutedEvenAfterSuccessfulSimulation() {
        val s = unknownSnapshot(ProposalStatus.V_approved)
        assertIs<SignBlock.IncompleteDecode>(SignRules.blockFor(SignFlowAction.Execute, s, member, 1000L))
    }

    private fun walletCase(route: SignRoute): Pair<WalletBridge, Pair<PreparedTx, SignIntent>> {
        val account = WalletAccount(RpcBase58.address(member.value), "test public account")
        val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val unsigned = VoteBuilder.transaction(multisig.value, index.value, member.value, "approve", key(33).value)
        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("test-token", listOf(account), null)
                    override suspend fun capabilities() = caps
                    override suspend fun signAndSend(release: Release) = ByteArray(64) { 1 }
                    override suspend fun signTransactions(release: Release): ByteArray =
                        release.transaction().also { for (i in 1..64) it[i] = 1 }
                }
                return channel.block()
            }
        }
        val bridge = WalletBridge(transport, TransactionVerifier { _, _, _ -> VerifierVerdict.Pass(unsigned.wire) },
            MemoryAuthorizationStore(Authorization(null, account, "test-token", null, caps)),
            AppIdentity("offline test", "https://example.invalid", "icon.png"))
        val prepared = PreparedTx(b64(unsigned.wire), PreparedTxPurpose.V_proposal_vote, multisig,
            index, member, listOf(member), listOf("proposal_approve"), emptyList(), 0L, null, 100L)
        val action = if (route == SignRoute.SignAndSend) SignAction.V_reject else SignAction.V_approve
        return bridge to (prepared to SignIntent(action, multisig, 0L, index, "0".repeat(64)))
    }

    @Test fun bogusSignatureIsNotASentReceipt() = runTest {
        val (bridge, request) = walletCase(SignRoute.SignAndSend)
        assertFalse(bridge.sign(request.first, request.second, SignRoute.SignAndSend) is SignOutcome.Sent)
    }

    @Test fun bogusSignatureIsNotASignedTransaction() = runTest {
        val (bridge, request) = walletCase(SignRoute.SignOnly)
        assertFalse(bridge.sign(request.first, request.second, SignRoute.SignOnly) is SignOutcome.Signed)
    }

    @Test fun bilateralShortVaultCannotBeDescribedAsLong() {
        val longPortfolio = key(10)
        val shortPortfolio = key(11)
        val ephemeral = Address(SquadsPda.ephemeral(SquadsPda.transaction(multisig.value, "1").pubkey, 0).pubkey)
        val ix = Ix(Address(PercolatorDecoder.PROGRAM), listOf(
            meta(Address(PercolatorDecoder.DEX), writable = true),
            meta(Address("4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp"), writable = true),
            meta(longPortfolio, writable = true), meta(ephemeral, signer = true),
            meta(shortPortfolio, writable = true), meta(vault, signer = true),
        ), b64(byteArrayOf(11, 0) + u64(1_000_000) + u64(50_000_000_000)))
        // Context-free default refuses rather than fabricating a long-side trade.
        assertNull(PercolatorDecoder.decode(ix))
        // Bound to the locally derived vault, decoding selects the vault's short leg and portfolio.
        val actual = assertIs<DecodedActionPerpOpen>(
            PercolatorDecoder.decode(ix, DecodeContext(vault = vault.value))!!.actions.single(),
        )
        val shortView = assertIs<DecodedActionPerpOpen>(PercolatorDecoder.bilateral(longPortfolio.value)
            .decode(ix, DecodeContext())!!.actions.single())
        assertEquals(Side.V_short, shortView.side)
        assertEquals(shortView, actual)
    }

    @Test fun closeRentDestinationCannotDisappearFromDecodedIntent() {
        fun close(destination: Address) = Ix(Address(PercolatorDecoder.PROGRAM), listOf(
            meta(key(20), writable = true), meta(vault, signer = true), meta(destination, writable = true),
        ), "Ew==")
        val registry = createDecoderRegistry().registerPercolator()
        val first = registry.decode(close(key(21)), DecodeContext(vault = vault.value))
        val second = registry.decode(close(key(22)), DecodeContext(vault = vault.value))
        assertNotEquals(first, second)
        assertEquals(key(21), assertIs<DecodedActionUnknown>(first.actions.single()).accounts[2].pubkey)
        assertEquals(key(22), assertIs<DecodedActionUnknown>(second.actions.single()).accounts[2].pubkey)
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), first.flags.map { it.code })
    }

    @Test fun unqueriedSpendingLimitCannotBeDeclaredNonexistent() {
        val partial = SquadronSnapshot(multisig, key(30), null, 1L, 60L, U64("2"), U64("0"), null,
            listOf(Member(member, true, true, true, kind = MemberKind.V_human)), emptyList(), emptyList(), 1L)
        val action = describeConfigActions(listOf(ConfigActionRemoveSpendingLimit(spendingLimit = key(31))), partial).single()
        assertFalse(action.after.contains("No change:") || action.after.contains("the action fails"))
    }
}
