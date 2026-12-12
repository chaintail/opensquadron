package com.opensquadron.app.feature.dapps

import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction

internal fun fingerprint(bytes: ByteArray): String =
    Base58.encode(MessageDigest.getInstance("SHA-256").digest(bytes))

/** Canonical legacy or v0 framing. The website's blockhash is never used for signing. */
private class Packet(private val bytes: ByteArray) {
    private var offset = 0

    private fun next(): Int {
        enforce(offset < bytes.size)
        return bytes[offset++].toInt() and 255
    }

    private fun take(count: Int): ByteArray {
        enforce(count in 0..(bytes.size - offset))
        val start = offset
        offset += count
        return bytes.copyOfRange(start, offset)
    }

    private fun length(): Int {
        var result = 0
        repeat(3) { i ->
            val value = next()
            enforce((i == 0 || value != 0) && (i != 2 || value <= 3))
            result = result or ((value and 127) shl (i * 7))
            if (value < 128) return result
        }
        throw BrowserRefusal(BrowserIssue.Wire)
    }

    fun instructions(vault: Address): List<TransactionInstruction> {
        enforce(bytes.size in 1..1232)
        enforce(length() == 1, BrowserIssue.Unsupported)
        enforce(take(64).all { it == 0.toByte() }, BrowserIssue.Signed)
        val header = next()
        val versioned = header >= 128
        enforce(!versioned || header == 128, BrowserIssue.Unsupported)
        val signers = if (versioned) next() else header
        enforce(signers == 1 && next() == 0, BrowserIssue.Vault)
        val readonly = next()
        val count = length()
        enforce(count in 2..64 && readonly in 1 until count)
        val keys = List(count) { i ->
            AccountMeta(Base58.encode(take(32)), isSigner = i == 0, isWritable = i < count - readonly)
        }
        enforce(keys.distinctBy { it.pubkey }.size == count)
        enforce(keys.first().pubkey == vault.value, BrowserIssue.Vault)
        take(32)
        val n = length()
        enforce(n in 1..2, BrowserIssue.Unsupported)
        val touched = mutableSetOf<Int>()
        fun key(): AccountMeta {
            val index = next()
            enforce(index in keys.indices, BrowserIssue.Unsupported)
            touched += index
            return keys[index]
        }
        val instructions = List(n) {
            val program = key()
            enforce(!program.isSigner && !program.isWritable)
            val references = length()
            enforce(references in 2..6, BrowserIssue.Unsupported)
            TransactionInstruction(program.pubkey, List(references) { key() }, take(length()))
        }
        enforce(!versioned || length() == 0, BrowserIssue.Unsupported)
        enforce(offset == bytes.size && touched.size == count)
        return instructions
    }
}

private const val ASSOCIATED = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
private val tokenPrograms = setOf(CreateBuilder.TOKEN_PROGRAM, CreateBuilder.TOKEN_2022_PROGRAM)

internal class BrowserTransfer private constructor(
    val proposal: TransferProposal,
    compact: ByteArray,
    request: ByteArray,
) {
    private val message = compact.copyOf()
    private val packet = request.copyOf()
    val compactMessage get() = message.copyOf()
    val requestBytes get() = packet.copyOf()
    val intentId = fingerprint(message)
    val requestId = fingerprint(packet)

    companion object {
        suspend fun parse(
            raw: ByteArray,
            selected: BrowserVault,
            creator: Address,
            squad: SquadronSnapshot,
            accounts: suspend (List<String>) -> List<AccountInfo?>,
        ): BrowserTransfer {
            enforce(selected.matches(squad), BrowserIssue.Vault)
            enforce(squad.members.singleOrNull { it.key == creator }?.initiate == true, BrowserIssue.Member)
            val request = raw.copyOf()
            val instructions = Packet(request).instructions(selected.address)
            val transfer = instructions.last()
            val data = transfer.data
            val keys = transfer.accounts.map { it.pubkey }
            val asset: TransferAsset
            val recipient: String
            val amount: String
            when (transfer.programId) {
                SquadsPda.SYSTEM_PROGRAM -> {
                    enforce(instructions.size == 1 && keys.size == 2 && data.size == 12 &&
                        data.take(4) == byteArrayOf(2, 0, 0, 0).toList(), BrowserIssue.Unsupported)
                    enforce(keys[0] == selected.address.value, BrowserIssue.Vault)
                    recipient = keys[1]
                    amount = amountOf(data, 4)
                    asset = TransferAsset.Sol
                }
                in tokenPrograms -> {
                    enforce(data.size == 10 && data[0] == 12.toByte() && keys.size == 4, BrowserIssue.Unsupported)
                    enforce(keys[3] == selected.address.value, BrowserIssue.Vault)
                    val creation = instructions.firstOrNull().takeIf { instructions.size == 2 }
                    if (creation != null) {
                        enforce(creation.programId == ASSOCIATED && creation.data.contentEquals(byteArrayOf(1)) &&
                            creation.accounts.size == 6, BrowserIssue.Unsupported)
                    }
                    val token = TransferAsset.Token(
                        keys[1], data[9].toInt() and 255, transfer.programId, creation != null,
                    )
                    enforce(token.associatedAddress(selected.address.value) == keys[0], BrowserIssue.Vault)
                    amount = amountOf(data, 1)
                    val observed = accounts(keys.take(3))
                    enforce(observed.size == 3 && observed.indices.all {
                        observed[it]?.address?.value == keys[it] || observed[it] == null
                    }, BrowserIssue.Verification)
                    val mint = accountBytes(observed[1], token.program, 82)
                    enforce((mint[44].toInt() and 255) == token.decimals && mint[45] == 1.toByte(), BrowserIssue.Verification)
                    enforce(tokenOwner(observed[0], token) == selected.address.value, BrowserIssue.Verification)
                    recipient = if (creation == null) {
                        tokenOwner(observed[2], token)
                    } else {
                        val owner = creation.accounts[2].pubkey
                        if (observed[2] != null) enforce(tokenOwner(observed[2], token) == owner, BrowserIssue.Verification)
                        owner
                    }
                    enforce(token.associatedAddress(recipient) == keys[2], BrowserIssue.Unsupported)
                    asset = token
                }
                else -> throw BrowserRefusal(BrowserIssue.Unsupported)
            }
            val proposal = TransferProposal(
                selected.multisig.value, (squad.transactionIndex.value.toBigInteger() + BigInteger.ONE).toString(),
                selected.index, creator.value, recipient, asset, amount,
            )
            // Compare program IDs, order, every key and privilege, data and instruction count.
            // The only omitted framing is the discarded outer blockhash and empty signature.
            val compact = MessageCodec.compact(MessageCodec.compile(selected.address.value, instructions))
            enforce(proposal.compactMessage().contentEquals(compact), BrowserIssue.Unsupported)
            return BrowserTransfer(proposal, compact, request)
        }

        private fun amountOf(data: ByteArray, offset: Int): String {
            val amount = BigInteger(1, data.copyOfRange(offset, offset + 8).reversedArray())
            enforce(amount.signum() > 0, BrowserIssue.Unsupported)
            return amount.toString()
        }

        private fun accountBytes(account: AccountInfo?, program: String, size: Int): ByteArray {
            enforce(account != null && !account.executable && account.owner.value == program, BrowserIssue.Verification)
            val raw = Base64.getDecoder().decode(requireNotNull(account).dataB64)
            // Only the canonical base layouts. Extension semantics require a separate review.
            enforce(raw.size == size, BrowserIssue.Unsupported)
            return raw
        }

        private fun tokenOwner(account: AccountInfo?, token: TransferAsset.Token): String {
            val bytes = accountBytes(account, token.program, 165)
            enforce(Base58.encode(bytes.copyOfRange(0, 32)) == token.mint && bytes[108] == 1.toByte(),
                BrowserIssue.Verification)
            return Base58.encode(bytes.copyOfRange(32, 64))
        }
    }
}
