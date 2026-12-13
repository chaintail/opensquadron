package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.*
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.swap.WRAPPED_SOL
import java.io.IOException
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58
import org.junit.Test

class HoldingsSourceTest {
    private val unknown = Base58.encode(ByteArray(32) { 28 })
    private val reserve = VAULT_RESERVE.toLong()

    private fun BalanceRead.Verified.parts(f: HoldingsFixture) =
        requireNotNull(sourceFor(items.single { it.mint == f.mint }, f.scope.vault))

    private suspend fun checkBlocked(f: HoldingsFixture, state: SourceState) {
        val vault = f.assets()
        val send = f.balances()
        assertEquals(state, vault.parts(f).state)
        assertEquals(state, send.sources.getValue(f.mint).state)
        assertTrue(send.assets.none { it.mint == f.mint })
        assertFalse(vault.canOpenSend(f.identity(), f.creator, f.vaultIndex))
        assertFalse(send.missing)
    }

    @Test fun fourPlusEightUsesOnlyFourForShortcutsMultiRecipientAndReview() = runBlocking {
        val f = HoldingsFixture(vaultIndex = 3)
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000)
        val vault = f.assets()
        val parts = vault.parts(f)
        assertEquals("12", parts.exact(parts.total))
        assertEquals("8", parts.exact(parts.separateRaw))
        assertEquals(f.ata, parts.source?.address?.value)
        assertEquals(f.other, parts.separate.single().address.value)
        assertTrue(vault.canOpenSend(f.identity(), f.creator, 3))
        val send = f.balances()
        assertFalse(send.missing)
        val selected = send.assets.single { it.mint == f.mint }
        assertEquals("4", shortcut(selected, 100))
        val other = Base58.encode(ByteArray(32) { 7 })
        fun draft(second: String) = formDraft(f.scope, selected, "2", f.recipient.value, "",
            listOf(PaymentFields(other, second, 1)))
        assertEquals(INSUFFICIENT, assertFailsWith<SendStop> { draft("2.000001") }.detail)
        val accepted = f.rpc.transferState(draft("2"), send.minSlot)
        assertEquals("4000000", accepted.proposal.totalRaw)
        assertEquals(f.ata, accepted.proposal.sources.values.single())
        assertTrue(f.requests.toList().takeLast(2).all { f.other !in it.keys && f.ata in it.keys })
    }

    @Test fun normalAndEqualAccountAmountsPreserveEveryAddressWithoutExtraReads() = runBlocking {
        for (split in listOf(false, true)) {
            val f = HoldingsFixture()
            f.add(f.ata, 4_000_000)
            if (split) f.add(f.other, 4_000_000)
            val parts = f.assets().parts(f)
            assertEquals(if (split) "8" else "4", parts.exact(parts.total))
            assertEquals(if (split) 2 else 1, parts.accounts.size)
            assertEquals(6, f.requests.size) // Native, discovered accounts, mint. Each from both providers.
            assertEquals(2, f.calls.count { it.second == "getGenesisHash" })
            val send = f.balances()
            assertEquals("4", send.assets.single { it.mint == f.mint }.exact)
            assertFalse(send.missing)
            assertEquals(16, f.requests.size) // Also verify the multisig and the precise mint + source pair.
            assertEquals(setOf(f.pair.primary, f.pair.secondary), f.requests.toList().takeLast(2).map { it.host }.toSet())
        }
    }

    @Test fun anOmittedAssociatedAddressIsCheckedInTheMintBatchAndCountedOnce() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.other, 8_000_000)
        f.add(f.ata, 4_000_000, visible = false)
        val parts = f.assets().parts(f)
        assertEquals("12", parts.exact(parts.total))
        assertEquals(6, f.requests.size)
        assertTrue(f.requests.toList().takeLast(2).all { it.keys == listOf(f.mint, f.ata) })
        val send = f.balances()
        assertEquals("4", send.assets.single { it.mint == f.mint }.exact)
        assertEquals(parts, send.sources.getValue(f.mint))
        assertFalse(send.missing)
    }

    @Test fun onlySeparateEmptyAndFrozenAssociatedAccountsExplainDistinctLimits() = runBlocking {
        for (reason in listOf(SourceState.Missing, SourceState.Empty, SourceState.Frozen)) {
            val f = HoldingsFixture(native = reserve)
            f.add(f.other, 8_000_000)
            if (reason == SourceState.Empty) f.add(f.ata, 0)
            if (reason == SourceState.Frozen) f.add(f.ata, 4_000_000, frozen = true)
            checkBlocked(f, reason)
            assertEquals(f.ata, f.assets().parts(f).associated?.value)
        }
        val zero = HoldingsFixture(native = 0)
        zero.add(zero.ata, 0)
        assertTrue(zero.assets().sources.isEmpty())
        assertTrue(zero.balances().assets.all { spendable(it).signum() == 0 })
    }

    @Test fun frozenSiblingAndLargeExactAmountsCannotAlterTheAssociatedSource() = runBlocking {
        val f = HoldingsFixture(mint = unknown)
        f.add(f.ata, 9_007_199_254_740_993L)
        f.add(f.other, 1, frozen = true)
        val vault = f.assets()
        val parts = vault.parts(f)
        assertTrue(parts.aggregate(0).frozen)
        assertEquals("9007199254.740994", parts.exact(parts.total))
        assertEquals("0.000001", parts.exact(parts.frozenSeparate))
        val chosen = f.balances().assets.single { it.mint == unknown }
        assertFalse(chosen.frozen)
        assertEquals("9007199254.740993", chosen.exact)
    }

    @Test fun nativeRentReserveAndSystemDataCannotBecomeSpendable() = runBlocking {
        val f = HoldingsFixture(native = reserve + 1)
        val identity = f.identity()
        assertEquals("0.000000001", shortcut(f.balances().assets.single(), 100))
        assertTrue(f.assets().canOpenSend(identity, f.creator, 0))
        val row = f.rows.getValue(f.vault)
        f.rows[f.vault] = row.copy(lamports = reserve)
        assertFalse(f.assets().canOpenSend(identity, f.creator, 0))
        f.rows[f.vault] = row.copy(bytes = byteArrayOf(1))
        f.add(f.ata, 3)
        assertFalse(f.assets().canOpenSend(identity, f.creator, 0))
        assertFailsWith<SendStop> { f.balances() }
        Unit
    }

    @Test fun knownMintProgramAndDecimalsAreBoundBeforeShowingItsSymbol() = runBlocking {
        for (mint in listOf(USDC, WRAPPED_SOL)) {
            val expected = if (mint == USDC) 6 else 9
            val good = HoldingsFixture(mint = mint, decimals = expected, native = reserve)
            good.add(good.ata, 123)
            if (mint == WRAPPED_SOL) {
                good.rows.getValue(good.ata).bytes[109] = 1
                assertEquals("wSOL", good.assets().items.single { it.mint == mint }.name)
                checkBlocked(good, SourceState.UnsupportedMint)
            } else assertEquals("USDC", good.balances().assets.single { it.mint == mint }.name)
            for (f in listOf(HoldingsFixture(mint, decimals = 1, native = reserve),
                    HoldingsFixture(mint, Programs.TOKEN_2022, expected, native = reserve))) {
                f.add(f.ata, 123)
                checkBlocked(f, SourceState.UnsupportedMint)
                assertFalse(f.assets().items.single { it.mint == mint }.canonicalUnit)
                assertFailsWith<SendStop> { checkMint(f.rpc.verified(listOf(mint), 0)[mint], f.token) }
            }
        }
    }

    @Test fun token2022AllowsOnlySupportedBaseAndImmutableOwnerAccountsAndBaseMints() = runBlocking {
        val immutable = byteArrayOf(2, 7, 0, 0, 0)
        for (suffix in listOf(byteArrayOf(), immutable)) {
            val f = HoldingsFixture(unknown, Programs.TOKEN_2022)
            f.add(f.ata, 4, suffix = suffix)
            assertEquals(SourceState.Available, f.assets().parts(f).state)
            assertTrue(f.balances().assets.single { it.mint == unknown }.token2022)
        }
        val extended = HoldingsFixture(unknown, Programs.TOKEN_2022, native = reserve)
        extended.add(extended.ata, 4, suffix = byteArrayOf(2, 8, 0, 0, 0))
        checkBlocked(extended, SourceState.UnsupportedAccount)
        val mint = extended.rows.getValue(unknown)
        extended.rows[unknown] = mint.copy(bytes = mint.bytes.copyOf(170).apply { this[165] = 1 })
        checkBlocked(extended, SourceState.UnsupportedMint)
    }

    @Test fun reservedMintsAndMalformedOptionsNeverBecomeSelectable() = runBlocking {
        val f = HoldingsFixture(Programs.SYSTEM, native = reserve)
        f.add(f.other, 8)
        checkBlocked(f, SourceState.UnsupportedMint)
        val g = HoldingsFixture(native = reserve)
        g.add(g.ata, 4)
        val data = g.rows.getValue(g.ata).bytes
        for (offset in listOf(72, 109, 129)) {
            data[offset] = 2
            checkBlocked(g, SourceState.UnsupportedAccount)
            assertFailsWith<SendStop> { checkedToken(g.rpc.verified(listOf(g.ata), 0)[g.ata], g.token, g.vault) }
            data[offset] = 0
        }
        data[109] = 1
        checkBlocked(g, SourceState.UnsupportedAccount)
        data[109] = 0
        g.rows.getValue(g.mint).bytes[46] = 2
        checkBlocked(g, SourceState.UnsupportedMint)
    }

    @Test fun badDiscoveryOrInvalidOwnershipDoesNotSelectASeparateAccount() = runBlocking {
        for (case in listOf("duplicate", "owner", "program", "mint", "state", "executable", "overflow")) {
            val f = HoldingsFixture(native = reserve)
            f.add(f.ata, if (case == "overflow") -1 else 4)
            f.add(f.other, 8)
            val row = f.rows.getValue(f.ata)
            when (case) {
                "duplicate" -> f.hints.getValue(f.program).add(f.ata)
                "owner" -> Base58.address(f.recipient.value).copyInto(row.bytes, 32)
                "program" -> f.rows[f.ata] = row.copy(owner = Programs.TOKEN_2022)
                "mint" -> Base58.address(unknown).copyInto(row.bytes)
                "state" -> row.bytes[108] = 0
                "executable" -> f.rows[f.ata] = row.copy(executable = true)
            }
            val vault = f.assets()
            assertFalse(vault.canOpenSend(f.identity(), f.creator, 0), case)
            assertTrue(0 in vault.incompleteVaults, case)
            val send = f.balances()
            assertTrue(send.missing && send.assets.all { it.mint == "SOL" }, case)
        }
    }

    @Test fun closedUnrelatedAccountKeepsOnlyTheIndependentAssociatedAmount() = runBlocking {
        val f = HoldingsFixture(native = reserve)
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000)
        f.add(f.token.associatedAddress(f.recipient.value), 9, visible = false, owner = f.recipient.value)
        f.rows.remove(f.other) // Discovery raced a closed sibling.
        val vault = f.assets()
        assertTrue(0 in vault.incompleteVaults)
        assertTrue(vault.canOpenSend(f.identity(), f.creator, 0))
        val send = f.balances()
        assertTrue(send.missing)
        val selected = send.assets.single { it.mint == f.mint }
        assertEquals("4", selected.exact)
        assertEquals(f.ata, send.sources.getValue(f.mint).source?.address?.value)
        val review = f.rpc.transferState(formDraft(f.scope, selected, "2", f.recipient.value, ""), send.minSlot)
        assertEquals(f.ata, review.proposal.sources.values.single())
    }

    @Test fun changingMemberVaultOrIdentityInvalidatesThePreviousRead() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.ata, 4)
        val identity = f.identity()
        val vault = f.assets()
        assertTrue(vault.canOpenSend(identity, f.creator, 0))
        assertFalse(vault.canOpenSend(identity, null, 0))
        assertFalse(vault.canOpenSend(identity.copy(initiators = emptySet()), f.creator, 0))
        assertFalse(vault.canOpenSend(identity.copy(slot = identity.slot + 1), f.creator, 0))
        assertFalse(vault.canOpenSend(identity.copy(address = f.recipient), f.creator, 0))
        assertFalse(vault.canOpenSend(identity, f.creator, 1))
        assertFalse(f.vaults().canOpenSend(identity, f.creator, 0))
        val other = f.scope.copy(creator = Address(unknown))
        assertEquals(NOT_INITIATOR, assertFailsWith<SendStop> { loadSendBalances(other, f.transport) }.detail)
        assertFailsWith<SendStop> { spendableAccounts(f.scope.copy(vaultIndex = 1), vault, f.rpc) }
        Unit
    }

    @Test fun changedSourceFromDiscoveryToPickerOrReviewRequiresFreshEvidence() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000)
        val before = f.vaults()
        val available = f.send(before)
        val selected = available.assets.single { it.mint == f.mint }
        val draft = formDraft(f.scope, selected, "2", f.recipient.value, "")
        f.rows.getValue(f.ata).bytes[64]++
        val changed = f.send(before)
        assertTrue(changed.missing)
        assertTrue(changed.assets.none { it.mint == f.mint })
        assertEquals(SourceState.Unverified, changed.sources.getValue(f.mint).state)
        assertEquals(CHANGED, assertFailsWith<SendStop> { f.rpc.transferState(draft, available.minSlot) }.detail)
        assertEquals("4.000001", f.balances().assets.single { it.mint == f.mint }.exact)
        f.rows.remove(f.ata)
        assertEquals(SourceState.Unverified, f.send(before).sources.getValue(f.mint).state)
        val absent = HoldingsFixture()
        absent.add(absent.other, 8)
        val onlyOther = absent.assets()
        absent.add(absent.ata, 4, visible = false)
        val changedRead = absent.send(onlyOther)
        assertTrue(changedRead.missing && changedRead.assets.none { it.mint == absent.mint })
        assertEquals(SourceState.Available, absent.balances().sources.getValue(absent.mint).state)
    }

    @Test fun aNewerMintReadSetsTheFloorForRecheckingTheSource() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.ata, 4)
        f.slot = { if (f.mint in it.keys) 12_075L else 12_000L }
        assertEquals(12_075L, f.balances().minSlot)
        assertTrue(f.requests.toList().takeLast(2).all { it.floor == 12_075L })
    }

    @Test fun aProviderConflictStopsTheWholeViewIncludingOmittedSources() = runBlocking {
        for (missing in listOf(false, true)) {
            val f = HoldingsFixture()
            f.add(f.ata, 4, visible = !missing)
            f.add(f.other, 8)
            f.response = { request, key, value ->
                if (request.host == f.pair.secondary && key == f.ata) null else value
            }
            assertEquals(BalanceRead.Mismatch, f.readAssets())
            val failure = assertFails { f.balances() }
            assertEquals(STOP, transferProblem(assertIs<Exception>(failure)))
        }
    }

    @Test fun bothNetworksMustMatchAndProviderErrorsNeverRevealEndpoints() = runBlocking {
        val f = HoldingsFixture()
        f.genesis = { host -> if (host == f.pair.primary) HoldingsFixture.GENESIS else "other" }
        assertEquals(BalanceRead.Unavailable, f.readAssets())
        assertEquals(STOP, assertFailsWith<SendStop> { f.balances() }.detail)
        assertTrue(f.requests.isEmpty())
        f.genesis = { HoldingsFixture.GENESIS }
        f.add(f.ata, 4)
        f.response = { request, key, row ->
            if (key == f.ata && f.mint in request.keys) throw IOException(request.host)
            row
        }
        val partial = f.balances()
        assertTrue(partial.missing)
        val reason = partial.sources.getValue(f.mint).reason().orEmpty()
        assertTrue(reason.isNotEmpty() && !reason.contains("rpc-") && !reason.contains("private"))
        assertTrue(partial.assets.none { it.mint == f.mint })
    }
}
