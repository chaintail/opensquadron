package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.swap.USDC
import com.opensquadron.app.feature.swap.WRAPPED_SOL
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

// packages/venue-jupiter/src/{pins,read/accounts,write/wire}.ts. No prices come from these pins.
internal const val JUP_POOL = "5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq"
internal const val DOVES = "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e"
internal const val JUP_CHANGED = "The vault or market changed. Refresh positions and review the new terms."
internal const val MARK_STALE = "The venue price is out of date. Refresh positions before reviewing a proposal."
internal const val JUP_IDENTITY = "Couldn’t verify the market and its accounts. Check the providers and refresh."

internal enum class JupMarket(val custody: String, val mint: String, val decimals: Int) {
    SOL("7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz", WRAPPED_SOL, 9),
    BTC("5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm", "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", 8),
    ETH("AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn", "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", 8),
    USD_COIN("G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa", USDC, 6),
    USDT("4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 6);

    val stable get() = this == USD_COIN || this == USDT
    val symbol get() = if (this == USD_COIN) "USDC" else name
}

internal fun jupAddress(vararg seeds: ByteArray) = Pda.findProgramAddress(seeds.toList(), JupiterRequests.PROGRAM)
internal fun BigInteger.u64le(): ByteArray {
    require(signum() >= 0 && bitLength() <= 64)
    return toByteArray().reversedArray().copyOf(8)
}

internal data class JupContract(
    val vault: String, val market: JupMarket, val side: Side, val backing: JupMarket,
) {
    init { require(!market.stable && if (side == Side.V_long) backing == market else backing.stable) }
    val sideTag = if (side == Side.V_long) 1 else 2
    private val pda = jupAddress("position".toByteArray(), Base58.address(vault), Base58.address(JUP_POOL),
        Base58.address(market.custody), Base58.address(backing.custody), byteArrayOf(sideTag.toByte()))
    val position = pda.first
    val bump = pda.second

    fun request(index: String, open: Boolean) = jupAddress("position_request".toByteArray(), Base58.address(position),
        index.toBigInteger().u64le(), byteArrayOf(if (open) 1 else 2))
}

internal val REQUEST_TAG = byteArrayOf(12, 38, -6, -57, 46, -102, 32, -40)
private val POSITION_TAG = byteArrayOf(-86, -68, -113, -28, 122, 64, -9, -48)
private val CUSTODY_TAG = byteArrayOf(1, -72, 48, 81, 93, -125, 63, -111)
private val POOL_TAG = byteArrayOf(-15, -102, 109, 4, 17, -79, 109, -68)
private val FEED_TAG = byteArrayOf(112, -7, -117, -39, -41, -48, -7, 54)

/** Strict Borsh reader with bounded vectors, option tags and canonical booleans. */
internal class JupiterReader(
    info: AccountInfo?, address: String, discriminator: ByteArray, program: String = JupiterRequests.PROGRAM,
) {
    private val data: ByteBuffer
    init {
        ensureTransfer(info != null && info.address.value == address && !info.executable &&
            info.owner.value == program && info.dataB64.length <= 32_768, JUP_IDENTITY)
        data = ByteBuffer.wrap(info!!.bytes()).order(ByteOrder.LITTLE_ENDIAN)
        require(bytes(8).contentEquals(discriminator))
    }

    fun bytes(n: Int) = ByteArray(n).also { data.get(it) }
    fun skip(n: Int) { require(n in 0..data.remaining()); data.position(data.position() + n) }
    fun byte() = data.get().toInt() and 255
    fun flag(): Boolean = byte().also { require(it <= 1) } == 1
    fun key() = Base58.encode(bytes(32))
    fun i32() = data.int
    fun u32() = data.int.toLong() and 0xffff_ffffL
    fun i64() = data.long
    fun u64() = BigInteger(1, bytes(8).reversedArray())
    fun u128() = BigInteger(1, bytes(16).reversedArray())
    fun <T> optional(read: JupiterReader.() -> T): T? = if (flag()) read() else null
}

internal fun poolLifetime(info: AccountInfo?): Long = with(JupiterReader(info, JUP_POOL, POOL_TAG)) {
    skip(i32().also { require(it in 1..128) })
    val custodies = List(i32().also { require(it in 6..32) }) { key() }
    require(custodies.distinct().size == custodies.size &&
        JupMarket.entries.all { it.custody in custodies } && "DdwY1ELc9rRK7xNL3hTXabSFBmVrTPpfsUZSv2Y3LL1U" in custodies)
    skip(16 + 40 + 72 + 24)
    i64().also { require(it > 0) }
}

internal data class JupPosition(
    val contract: JupContract, val entry: BigInteger, val size: BigInteger,
    val collateral: BigInteger, val interestSnapshot: BigInteger,
)

internal fun positionState(contract: JupContract, account: AccountInfo): JupPosition =
    with(JupiterReader(account, contract.position, POSITION_TAG)) {
        require(key() == contract.vault && key() == JUP_POOL && key() == contract.market.custody &&
            key() == contract.backing.custody)
        skip(16)
        require(byte() == contract.sideTag)
        val entry = u64()
        val size = u64()
        val collateral = u64()
        skip(8)
        val interest = u128()
        skip(8)
        require(byte() == contract.bump && (size.signum() == 0 || entry.signum() > 0))
        JupPosition(contract, entry, size, collateral, interest)
    }

internal data class Funding(val cumulative: BigInteger, val updated: Long, val hourly: BigInteger)
internal data class JumpCurve(val min: BigInteger, val max: BigInteger, val targetRate: BigInteger, val targetUse: BigInteger)
internal data class ImpactWindow(
    val openInterest: List<BigInteger>, val updated: Long, val factor: BigInteger, val exponentBits: Int,
    val threshold: BigInteger, val maxBps: BigInteger,
)

internal data class CustodyState(
    val market: JupMarket, val oracle: String, val maxAgeSeconds: Long, val allowOpen: Boolean, val allowClose: Boolean,
    val scalar: BigInteger, val maxLeverage: BigInteger, val shortCap: BigInteger, val owned: BigInteger,
    val locked: BigInteger, val shorts: BigInteger, val funding: Funding,
    val increase: BigInteger, val decrease: BigInteger, val cap: BigInteger, val jump: JumpCurve,
    val impact: ImpactWindow, val debt: BigInteger, val accrued: BigInteger, val minInterest: BigInteger, val grace: BigInteger,
)

internal fun custodyState(market: JupMarket, info: AccountInfo?): CustodyState =
    with(JupiterReader(info, market.custody, CUSTODY_TAG)) {
        require(key() == JUP_POOL && key() == market.mint)
        skip(32)
        require(byte() == market.decimals && flag() == market.stable)
        skip(32 + 1 + 8)
        val maxAge = u32()
        val scalar = u64()
        skip(16)
        val leverage = u64()
        skip(8)
        val cap = u64()
        repeat(3) { flag() }
        val open = flag()
        val close = flag()
        repeat(2) { flag() }
        skip(16)
        val owned = u64()
        val locked = u64()
        skip(8)
        val globalShort = u64()
        skip(8)
        val funding = Funding(u128(), i64(), u64())
        skip(2)
        val inc = u64()
        val dec = u64()
        val maxSize = u64()
        skip(32)
        val jump = JumpCurve(u64(), u64(), u64(), u64())
        val oracle = key()
        val impact = ImpactWindow(List(60) { i64().toBigInteger() }, i64(), u64(), i32(), u64(), u64())
        skip(40 + 32)
        val debt = u128()
        val accrued = u128()
        skip(8)
        CustodyState(market, oracle, maxAge, open, close, scalar, leverage, cap, owned, locked, globalShort,
            funding, inc, dec, maxSize, jump, impact, debt, accrued, u64(), u64())
    }

internal data class VenueMark(val usd6: BigInteger, val exact: java.math.BigDecimal, val timestamp: Long, val life: Long) {
    fun fresh(now: Long) = life > 0 && timestamp in 1..now && now - timestamp < life
}

internal fun venueMark(c: CustodyState, info: AccountInfo?): VenueMark =
    with(JupiterReader(info, c.oracle, FEED_TAG, DOVES)) {
        require(key() == c.market.mint)
        skip(128)
        val price = u64()
        val exponent = byte().toByte().toInt()
        require(exponent in -18..6 && price.signum() > 0)
        val seconds = i64().also { require(it in 1..9_007_199_254_740L) }
        val ageMs = minOf(60L, c.maxAgeSeconds, u32()) * 1000L
        skip(13)
        val decimal = price.toBigDecimal().scaleByPowerOfTen(exponent)
        val raw = decimal.movePointRight(6).toBigInteger()
        require(raw.signum() > 0 && raw.bitLength() <= 64)
        VenueMark(raw, decimal, seconds * 1000, ageMs)
    }
