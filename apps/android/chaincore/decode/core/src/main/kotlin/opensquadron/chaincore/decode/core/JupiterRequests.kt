package opensquadron.chaincore.decode.core

import java.math.BigInteger
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

/** Published Jupiter market-request IDL, pinned by decode-jupiter vectors.
 * Recognizes complete open/full-close/partial-close requests only. Unsupported options,
 * collateral-only requests and substituted accounts retain their raw unknown representation.
 */
object JupiterRequests {
    const val PROGRAM = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"
    private const val POOL = "5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq"
    private const val USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    private const val USDC_CUSTODY = "G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa"
    private val custodies = mapOf("SOL" to "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
        "BTC" to "5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm", "ETH" to "AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn")
    private val mints = mapOf("SOL" to "So11111111111111111111111111111111111111112",
        "BTC" to "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
        "ETH" to "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs")
    private val increaseDiscriminator = byteArrayOf(184.toByte(), 85, 199.toByte(), 24, 105, 171.toByte(), 156.toByte(), 56)
    private val decreaseDiscriminator = byteArrayOf(74, 198.toByte(), 195.toByte(), 86, 193.toByte(), 99, 1, 79)

    private fun pda(vararg seeds: ByteArray): String = Pda.findProgramAddress(seeds.toList(), PROGRAM).first
    private fun key(address: String): ByteArray = Base58.address(address)
    private fun position(owner: String, custody: String, collateral: String, side: Int): String = pda(
        "position".toByteArray(), key(owner), key(POOL), key(custody), key(collateral), byteArrayOf(side.toByte()))

    internal fun decode(ix: Ix): DecodeResult? {
        if (ix.programId.value != PROGRAM || ix.keys.size != 16) return null
        val r = Cursor(decodeBase64(ix.dataB64))
        val discriminator = r.take(8)
        val increase = discriminator.contentEquals(increaseDiscriminator)
        if (!increase && !discriminator.contentEquals(decreaseDiscriminator)) return null
        val first = r.u64()
        val second = r.u64()
        val sideTag = if (increase) r.byte() else null
        val price = r.u64()
        if (r.option { r.u64() } != null) return null
        val entire = if (increase) false else r.option { r.bool() }
        val counter = r.take(8)
        r.end()
        if (price == BigInteger.ZERO) return null
        val owner = ix.key(0).value
        val position = ix.key(4).value
        val custody = ix.key(7).value
        val collateral = ix.key(8).value
        val mint = ix.key(9).value
        val market = custodies.entries.find { it.value == custody }?.key ?: return null
        val side = (1..2).find { position(owner, custody, collateral, it) == position } ?: return null
        if (increase && sideTag != side) return null
        if (collateral != (if (side == 2) USDC_CUSTODY else custody) || mint != (if (side == 2) USDC else mints[market])) return null
        val request = pda("position_request".toByteArray(), key(position), counter, byteArrayOf(if (increase) 1 else 2))
        val addresses = listOf(owner, associatedTokenAddress(owner, mint), pda("perpetuals".toByteArray()), POOL,
            position, request, associatedTokenAddress(request, mint), custody, collateral, mint, PROGRAM, Programs.TOKEN,
            Programs.ATA, Programs.SYSTEM, pda("__event_authority".toByteArray()), PROGRAM)
        if (ix.keys.withIndex().any { (i, meta) -> meta.pubkey.value != addresses[i] || meta.isSigner != (i == 0) ||
                meta.isWritable != (i in listOf(0, 1, 5, 6) || (increase && i == 4)) }) return null
        if (increase) {
            if (first == BigInteger.ZERO || second == BigInteger.ZERO) return null
        } else {
            if (first != BigInteger.ZERO || entire == null || (if (entire) second != BigInteger.ZERO else second == BigInteger.ZERO)) return null
        }
        val sideValue = if (side == 1) Side.V_long else Side.V_short
        if (!increase) return action(DecodedActionPerpClose(venue = VenueId.V_jupiter, market = market, side = sideValue,
            sizeUsd = if (entire == true) null else Exact(rawAmount(second, 6)), limitPrice = Exact(rawAmount(price, 6)),
            settle = SettleMode.V_keeper, account = Address(position)))
        val decimals = if (side == 2) 6L else if (market == "SOL") 9L else 8L
        return action(DecodedActionPerpOpen(venue = VenueId.V_jupiter, market = market, side = sideValue,
            sizeUsd = Exact(rawAmount(first, 6)), collateral = DecodedActionPerpOpenCollateral(
                AssetRef(AssetMint(mint), if (side == 2) "USDC" else market, decimals), Exact(rawAmount(second, decimals))),
            limitPrice = Exact(rawAmount(price, 6)), settle = SettleMode.V_keeper, account = Address(position)))
    }
}
