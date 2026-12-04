package opensquadron.chaincore.decode.core

import java.math.BigInteger
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

/** System layouts and action mapping follow the MIT describe port; notice in LICENSE.public-v4-client. */
internal fun decodeSystem(ix: Ix, @Suppress("UNUSED_PARAMETER") context: DecodeContext): DecodeResult? {
    val r = Cursor(decodeBase64(ix.dataB64))
    val tag = r.u32()
    val account = ix.key(0)
    fun create(amount: BigInteger, owner: String): DecodeResult = action(DecodedActionAccountCreate(
        detail = "Create account ${ix.key(1).value}, ${rawAmount(amount, 9)} SOL rent, owner $owner"))
    fun transfer(amount: BigInteger, destination: Int): DecodeResult = action(DecodedActionTransfer(
        asset = AssetRef(AssetMint("SOL"), "SOL", 9), from = account, to = ix.key(destination), amount = Exact(rawAmount(amount, 9))))
    fun takeover(assign: Boolean, owner: String?, space: BigInteger = BigInteger.ZERO): DecodeResult {
        val target = owner?.takeIf { it != Programs.SYSTEM }
        val flags = if (target != null || space.signum() != 0) listOf(riskFlag(RiskCode.V_VAULT_TAKEOVER,
            buildMap { put("account", account.value); put("op", when (tag) {
                1L -> "Assign"; 8L -> "Allocate"; 9L -> "Allocate With Seed"; else -> "Assign With Seed"
            }); if (target != null) put("to", target) })) else emptyList()
        return DecodeResult(listOf(DecodedActionSystemTakeover(op = if (assign) DecodedActionSystemTakeoverOp.V_assign
            else DecodedActionSystemTakeoverOp.V_allocate, account = account,
            to = (if (assign) owner else target)?.let(::Address))), flags)
    }
    val result = when (tag) {
        0L -> { val amount = r.u64(); r.u64(); create(amount, r.key()) }
        1L -> takeover(true, r.key())
        2L -> transfer(r.u64(), 1)
        3L -> { r.key(); r.seed(); val amount = r.u64(); r.u64(); create(amount, r.key()) }
        8L -> takeover(false, null, r.u64())
        9L -> { r.key(); r.seed(); val space = r.u64(); takeover(false, r.key(), space) }
        10L -> { r.key(); r.seed(); takeover(true, r.key()) }
        11L -> { val amount = r.u64(); r.seed(); r.key(); ix.key(1); transfer(amount, 2) }
        else -> return null
    }
    if (tag == 9L || tag == 10L) ix.key(1)
    r.end()
    return result
}

private fun checkedAsset(mint: Address, decimals: Long, context: DecodeContext): AssetRef {
    require(decimals in 0..255)
    val known = context.assets[mint.value]
    require(known == null || (known.mint.value == mint.value && known.decimals == decimals)) { "Mint metadata disagrees with instruction" }
    return known ?: AssetRef(AssetMint(mint.value), decimals = decimals)
}

internal fun decodeToken(ix: Ix, context: DecodeContext): DecodeResult? {
    val r = Cursor(decodeBase64(ix.dataB64))
    val tag = r.byte()
    fun accountMatches(index: Int, asset: AssetRef) {
        val known = context.tokenAccounts[ix.key(index).value]
        require(known == null || (known.mint == asset.mint && known.decimals == asset.decimals)) { "Token account metadata disagrees" }
    }
    val result = when (tag) {
        3, 12 -> {
            val amount = r.u64()
            val asset = if (tag == 12) checkedAsset(ix.key(1), r.byte().toLong(), context)
                else context.tokenAccounts[ix.key(0).value] ?: return null
            require(asset.mint.value != "SOL" && asset.decimals in 0..255)
            Base58.address(asset.mint.value)
            val destination = if (tag == 12) 2 else 1
            ix.key(if (tag == 12) 3 else 2) // authority, including token multisig authority
            accountMatches(0, asset); accountMatches(destination, asset)
            action(DecodedActionTransfer(asset = asset, from = ix.key(0), to = ix.key(destination),
                amount = Exact(rawAmount(amount, asset.decimals))))
        }
        4, 13 -> {
            val amount = r.u64()
            if (tag == 13) checkedAsset(ix.key(1), r.byte().toLong(), context)
            val to = ix.key(if (tag == 13) 2 else 1)
            ix.key(if (tag == 13) 3 else 2)
            action(DecodedActionTokenAuthority(op = DecodedActionTokenAuthorityOp.V_approve, account = ix.key(0), to = to),
                riskFlag(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE, mapOf("account" to ix.key(0).value,
                    "delegate" to to.value, "amount" to amount.toString())))
        }
        6 -> {
            val authorityType = r.byte()
            // Base authority types only. Token-2022 extension authorities remain unknown.
            require(authorityType in 0..3) { "Unsupported token authority type" }
            val to = r.option { Address(r.key()) }
            ix.key(1)
            action(DecodedActionTokenAuthority(op = DecodedActionTokenAuthorityOp.V_setAuthority, account = ix.key(0), to = to),
                riskFlag(RiskCode.V_AUTHORITY_CHANGE, mapOf("account" to ix.key(0).value,
                    "authorityType" to authorityType.toString(), "to" to (to?.value ?: "none"))))
        }
        9 -> {
            ix.key(2)
            action(DecodedActionTokenAuthority(op = DecodedActionTokenAuthorityOp.V_closeAccount, account = ix.key(0), to = ix.key(1)),
                riskFlag(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE, mapOf("account" to ix.key(0).value, "destination" to ix.key(1).value)))
        }
        1, 16, 18 -> {
            ix.key(if (tag == 1) 3 else if (tag == 16) 2 else 1)
            if (tag != 1) r.key()
            action(DecodedActionTokenAccountCreate(detail = "Initialize token account ${ix.key(0).value} for mint ${ix.key(1).value}"))
        }
        else -> return null
    }
    r.end()
    return result
}

internal fun associatedTokenAddress(owner: String, mint: String, program: String = Programs.TOKEN): String =
    Pda.findProgramAddress(listOf(Base58.address(owner), Base58.address(program), Base58.address(mint)), Programs.ATA).first

internal fun decodeAssociatedToken(ix: Ix, context: DecodeContext): DecodeResult? {
    val bytes = decodeBase64(ix.dataB64)
    if (bytes.size > 1 || (bytes.size == 1 && bytes[0].toInt() !in 0..1)) return null
    ix.key(0)
    val owner = ix.key(2).value
    val mint = ix.key(3).value
    val program = ix.key(5).value
    if (ix.key(4).value != Programs.SYSTEM || program !in listOf(Programs.TOKEN, Programs.TOKEN_2022)) return null
    if (ix.key(1).value != associatedTokenAddress(owner, mint, program)) return null
    val asset = context.assets[mint]
    require(asset == null || asset.mint.value == mint)
    return action(DecodedActionTokenAccountCreate(detail = "Associated token account for ${asset?.symbol ?: mint} owned by $owner"))
}

internal fun decodeCompute(ix: Ix, @Suppress("UNUSED_PARAMETER") context: DecodeContext): DecodeResult? {
    val r = Cursor(decodeBase64(ix.dataB64))
    val detail = when (r.byte()) {
        1 -> "Heap frame ${r.u32()}"
        2 -> "Compute unit limit ${r.u32()}"
        3 -> "Compute unit price ${r.u64()}"
        4 -> "Loaded accounts data size limit ${r.u32()}"
        else -> return null
    }
    r.end()
    return action(DecodedActionComputeBudget(detail = detail))
}
