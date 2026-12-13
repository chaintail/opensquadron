package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.TransferLookups
import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.tx.create.AdditionalPayments
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferLine
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction

internal fun fingerprint(bytes: ByteArray): String =
    Base58.encode(MessageDigest.getInstance("SHA-256").digest(bytes))

private const val ASSOCIATED = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
private val tokenPrograms = setOf(CreateBuilder.TOKEN_PROGRAM, CreateBuilder.TOKEN_2022_PROGRAM)

internal class BrowserTransfer private constructor(
    val proposal: TransferProposal,
    val lookups: TransferLookups?,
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
        ): BrowserTransfer = parse(BrowserPacket.read(raw, selected.address), selected, creator, squad, accounts)

        suspend fun parse(
            packet: BrowserPacket,
            selected: BrowserVault,
            creator: Address,
            squad: SquadronSnapshot,
            accounts: suspend (List<String>) -> List<AccountInfo?>,
        ): BrowserTransfer {
            enforce(selected.matches(squad), BrowserIssue.Vault)
            enforce(squad.members.singleOrNull { it.key == creator }?.initiate == true, BrowserIssue.Member)
            val request = packet.bytes
            val instructions = packet.transfer(selected.address)
            val payments = readPayments(instructions, selected.address.value)
            val asset = payments.first().asset
            val lines = if (asset is TransferAsset.Token) {
                tokenLines(asset, payments, selected.address.value, accounts)
            } else payments.map { TransferLine(it.destination, it.amount) }
            val more = lines.drop(1).takeIf { it.isNotEmpty() }?.let {
                if (lines.distinctBy { line -> line.recipient }.size == lines.size) AdditionalPayments(it)
                else AdditionalPayments.importedRepeats(it, TransferProposal.sha256Hex(request))
            }
            val proposal = TransferProposal(
                selected.multisig.value, (squad.transactionIndex.value.toBigInteger() + BigInteger.ONE).toString(),
                selected.index, creator.value, lines.first().recipient, asset, lines.first().amountRaw, additional = more,
            )
            // Compare program IDs, order, every key and privilege, data and instruction count.
            // Resolve tables into direct addresses. The empty signature, blockhash and lookup
            // encoding never enter the proposal. The request still binds every original byte.
            val compact = MessageCodec.compact(MessageCodec.compile(selected.address.value, instructions))
            enforce(proposal.compactMessage().contentEquals(compact), BrowserIssue.Unsupported)
            return BrowserTransfer(proposal, packet.transferLookups, compact, request)
        }

        private data class Payment(
            val asset: TransferAsset,
            val destination: String,
            val amount: String,
            val setupOwner: String? = null,
        )

        /** Exactly one transfer or one idempotent ATA setup directly followed by a checked transfer per line. */
        private fun readPayments(instructions: List<TransactionInstruction>, vault: String): List<Payment> {
            val lines = mutableListOf<Payment>()
            var offset = 0
            while (offset < instructions.size) {
                enforce(lines.size < TransferProposal.MAX_RECIPIENTS, BrowserIssue.TooMany)
                val setup = instructions[offset].takeIf { it.programId == ASSOCIATED }
                if (setup != null) {
                    offset++
                    enforce(setup.data.contentEquals(byteArrayOf(1)) && setup.accounts.size == 6 &&
                        offset < instructions.size && instructions[offset].programId in tokenPrograms, BrowserIssue.Associated)
                }
                val transfer = instructions[offset++]
                val keys = transfer.accounts.map { it.pubkey }
                val data = transfer.data
                val first = lines.firstOrNull()?.asset
                lines += when (transfer.programId) {
                    SquadsPda.SYSTEM_PROGRAM -> {
                        enforce(first == null || first == TransferAsset.Sol, BrowserIssue.Mixed)
                        enforce(keys.size == 2 && data.size == 12 &&
                            data.take(4) == byteArrayOf(2, 0, 0, 0).toList(), BrowserIssue.Unsupported)
                        enforce(keys[0] == vault, BrowserIssue.Vault)
                        Payment(TransferAsset.Sol, keys[1], amountOf(data, 4))
                    }
                    in tokenPrograms -> {
                        enforce(data.size == 10 && data[0] == 12.toByte() && keys.size == 4, BrowserIssue.Unsupported)
                        val token = TransferAsset.Token(keys[1], data[9].toInt() and 255, transfer.programId, setup != null)
                        enforce(first == null || (first is TransferAsset.Token &&
                            token.copy(createRecipientAccount = first.createRecipientAccount) == first), BrowserIssue.Mixed)
                        enforce(keys[3] == vault && token.associatedAddress(vault) == keys[0], BrowserIssue.Vault)
                        Payment(token, keys[2], amountOf(data, 1), setup?.accounts?.get(2)?.pubkey)
                    }
                    else -> throw BrowserRefusal(BrowserIssue.Unsupported)
                }
            }
            return lines
        }

        private suspend fun tokenLines(
            token: TransferAsset.Token,
            payments: List<Payment>,
            vault: String,
            accounts: suspend (List<String>) -> List<AccountInfo?>,
        ): List<TransferLine> {
            val destinations = payments.map { it.destination }.distinct()
            val keys = listOf(token.associatedAddress(vault), token.mint) + destinations
            enforce(keys.distinct().size == keys.size, BrowserIssue.Associated)
            val observed = accounts(keys)
            enforce(observed.size == keys.size && observed.indices.all {
                observed[it]?.address?.value == keys[it] || observed[it] == null
            }, BrowserIssue.Verification)
            val mint = accountBytes(observed[1], token.program, 82)
            enforce((mint[44].toInt() and 255) == token.decimals && mint[45] == 1.toByte(), BrowserIssue.Verification)
            enforce(tokenOwner(observed[0], token) == vault, BrowserIssue.Verification)
            val created = mutableMapOf<String, String>()
            return payments.map { line ->
                val destination = observed[keys.indexOf(line.destination)]
                val owner = when {
                    line.setupOwner != null -> {
                        enforce(destination == null && line.destination !in created, BrowserIssue.Associated)
                        created[line.destination] = line.setupOwner
                        line.setupOwner
                    }
                    destination != null -> tokenOwner(destination, token)
                    else -> created[line.destination] ?: throw BrowserRefusal(BrowserIssue.Associated)
                }
                enforce(token.associatedAddress(owner) == line.destination, BrowserIssue.Associated)
                TransferLine(owner, line.amount, line.setupOwner != null)
            }
        }

        private fun amountOf(data: ByteArray, offset: Int): String {
            val amount = BigInteger(1, data.copyOfRange(offset, offset + 8).reversedArray())
            enforce(amount.signum() > 0, BrowserIssue.Unsupported)
            return amount.toString()
        }

        private fun accountBytes(account: AccountInfo?, program: String, size: Int): ByteArray {
            enforce(account != null && !account.executable && account.owner.value == program, BrowserIssue.Verification)
            val raw = Base64.getDecoder().decode(requireNotNull(account).dataB64)
            // Token-2022 associated accounts can carry the zero-length ImmutableOwner marker.
            // Match native Send exactly. Other extensions and all extended mints stay unsupported.
            val immutableOwner = size == 165 && program == CreateBuilder.TOKEN_2022_PROGRAM && raw.size == 170 &&
                raw.copyOfRange(165, 170).contentEquals(byteArrayOf(2, 7, 0, 0, 0))
            enforce(raw.size == size || immutableOwner, BrowserIssue.Unsupported)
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
