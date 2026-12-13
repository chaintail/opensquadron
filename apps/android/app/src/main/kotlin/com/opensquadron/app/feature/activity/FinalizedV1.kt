package com.opensquadron.app.feature.activity

import com.opensquadron.app.wallet.Ed25519
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.rpc.Base58

private const val V1_PREFIX = 0x81
private const val V1_SIZE = 4096
private const val MAX_SIGNATURES = 12
private const val MAX_KEYS = 64
private const val MAX_STEPS = 64

/** Invoked only for finalized read data. The wallet and website parsers remain legacy/v0 only.
 * Layout and limits follow https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md.
 */
internal data class V1Config(
    val priorityFee: BigInteger?, val computeUnitLimit: Long?,
    val loadedAccountsDataSizeLimit: Long?, val heapSize: Long?,
) {
    init {
        require(priorityFee == null || priorityFee.signum() >= 0 && priorityFee.bitLength() <= 64)
        require(computeUnitLimit == null || computeUnitLimit in 0..0xffff_ffffL)
        require(loadedAccountsDataSizeLimit == null || loadedAccountsDataSizeLimit in 0..0xffff_ffffL)
        require(heapSize == null || heapSize in 32_768L..262_144L && heapSize % 1024 == 0L)
    }

    val mask = (if (priorityFee == null) 0 else 3) or (if (computeUnitLimit == null) 0 else 4) or
        (if (loadedAccountsDataSizeLimit == null) 0 else 8) or (if (heapSize == null) 0 else 16)

    companion object {
        fun parse(config: JsonObject): V1Config {
            require(config.keys == setOf("priorityFee", "computeUnitLimit", "loadedAccountsDataSizeLimit", "heapSize"))
            fun number(key: String, bits: Int) = config.getValue(key).takeUnless { it == JsonNull }?.let {
                require(!it.jsonPrimitive.isString)
                units(it.jsonPrimitive.content).also { value -> require(value.bitLength() <= bits) }
            }
            return V1Config(number("priorityFee", 64), number("computeUnitLimit", 32)?.toLong(),
                number("loadedAccountsDataSizeLimit", 32)?.toLong(), number("heapSize", 32)?.toLong())
        }
    }
}

internal class HistoryStep(val program: Int, val accounts: List<Int>, val data: ByteArray)

/** Neither a transaction to sign nor a builder. The complete signed message and all signatures
 * are checked before any instruction can contribute to history or proposal attribution. */
internal class FinalizedV1 private constructor(
    val config: V1Config,
    val keys: List<String>,
    val readonlyUnsigned: Int,
    val steps: List<HistoryStep>,
    val signatures: List<String>,
    val message: ByteArray,
) {
    companion object {
        fun read(packet: ByteArray): FinalizedV1 {
            require(packet.size in 1..V1_SIZE)
            val input = ByteBuffer.wrap(packet).order(ByteOrder.LITTLE_ENDIAN)
            fun get() = input.get().toInt() and 255
            fun take(length: Int) = ByteArray(length.also { require(it in 0..input.remaining()) }).also { input.get(it) }
            require(get() == V1_PREFIX)
            val count = get()
            val roSigner = get()
            val roUnsigned = get()
            val mask = input.int
            require(count in 1..MAX_SIGNATURES && roSigner < count && mask in 0..31 &&
                (mask and 3 == 0 || mask and 3 == 3))
            take(32) // Signed lifetime specifier
            val instructionCount = get().also { require(it <= MAX_STEPS) }
            val keyCount = get().also { require(it in (count + roUnsigned)..MAX_KEYS) }
            val addresses = List(keyCount) { take(32) }
            val keys = addresses.map { Base58.encode(it) }
            require(keys.toSet().size == keyCount)
            fun u32(bit: Int) = if (mask and bit == 0) null else input.int.toLong() and 0xffff_ffffL
            val priority = if (mask and 3 == 0) null else BigInteger(1, take(8).reversedArray())
            val config = V1Config(priority, u32(4), u32(8), u32(16))
            val headers = List(instructionCount) {
                Triple(get().also { require(it in 1 until keyCount) }, get(), input.short.toInt() and 0xffff)
            }
            val steps = headers.map { (program, n, length) ->
                val indices = List(n) { get().also { index -> require(index < keyCount) } }
                HistoryStep(program, indices, take(length))
            }
            require(input.remaining() == count * 64)
            val message = packet.copyOf(input.position())
            val signatures = List(count) { index ->
                val signature = take(64)
                require(Ed25519.verify(addresses[index], message, signature))
                Base58.encode(signature)
            }
            return FinalizedV1(config, keys, roUnsigned, steps, signatures, message)
        }

        /** Reconstruct the message actually signed from raw json encoding. RPC stackHeight metadata
         * is outside the signed message. It is still compared between providers as part of the response. */
        fun fromJson(transaction: JsonObject): FinalizedV1 {
            val message = transaction.getValue("message").jsonObject
            require(message.keys == setOf("header", "accountKeys", "recentBlockhash", "instructions", "transactionConfig"))
            val header = message.getValue("header").jsonObject
            require(header.keys == setOf("numRequiredSignatures", "numReadonlySignedAccounts", "numReadonlyUnsignedAccounts"))
            fun JsonElement.text() = jsonPrimitive.also { require(it.isString) }.content
            fun JsonElement.byteIndex(): Int {
                require(!jsonPrimitive.isString)
                return units(jsonPrimitive.content).also { require(it.bitLength() <= 8) }.toInt()
            }
            val signatures = transaction.getValue("signatures").jsonArray
            val keys = message.getValue("accountKeys").jsonArray
            val steps = message.getValue("instructions").jsonArray
            require(signatures.size in 1..MAX_SIGNATURES && keys.size in signatures.size..MAX_KEYS && steps.size <= MAX_STEPS)
            require(header.getValue("numRequiredSignatures").byteIndex() == signatures.size)
            val config = V1Config.parse(message.getValue("transactionConfig").jsonObject)
            val data = ByteBuffer.allocate(V1_SIZE).order(ByteOrder.LITTLE_ENDIAN)
            fun write(value: Int) { data.put(value.toByte()) }
            write(V1_PREFIX)
            write(signatures.size)
            write(header.getValue("numReadonlySignedAccounts").byteIndex())
            write(header.getValue("numReadonlyUnsignedAccounts").byteIndex())
            data.putInt(config.mask)
            data.put(Base58.address(message.getValue("recentBlockhash").text()))
            write(steps.size)
            write(keys.size)
            keys.forEach { data.put(Base58.address(it.text())) }
            config.priorityFee?.let { data.put(it.toByteArray().reversedArray().copyOf(8)) }
            listOfNotNull(config.computeUnitLimit, config.loadedAccountsDataSizeLimit, config.heapSize).forEach {
                data.putInt(it.toInt())
            }
            var headerOffset = data.position()
            data.position(headerOffset + steps.size * 4)
            for (item in steps) {
                val step = item.jsonObject
                require(step.keys.all { it in setOf("programIdIndex", "data", "accounts", "stackHeight") })
                val program = step.getValue("programIdIndex").byteIndex()
                val accounts = step.getValue("accounts").jsonArray
                val payload = step.getValue("data").text()
                require(accounts.size <= 255 && payload.length <= 5594)
                val raw = Base58.decode(payload)
                require(raw.size + accounts.size + 64 * signatures.size <= data.remaining())
                data.put(headerOffset, program.toByte())
                data.put(headerOffset + 1, accounts.size.toByte())
                data.putShort(headerOffset + 2, raw.size.toShort())
                headerOffset += 4
                for (index in accounts) write(index.byteIndex())
                data.put(raw)
            }
            for (signature in signatures) data.put(Base58.signature(signature.text()))
            return read(data.array().copyOf(data.position()))
        }
    }
}
