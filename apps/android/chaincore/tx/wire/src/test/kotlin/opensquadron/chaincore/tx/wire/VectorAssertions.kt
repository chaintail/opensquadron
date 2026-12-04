package opensquadron.chaincore.tx.wire

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.testsupport.VectorLoader
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals

internal fun JsonObject.text(key: String): String = getValue(key).jsonPrimitive.content
internal fun JsonObject.obj(key: String): JsonObject = getValue(key).jsonObject
internal fun String.unhex(): ByteArray = chunked(2).map { it.toInt(16).toByte() }.toByteArray()
internal fun vectorCases(file: String): List<JsonObject> = VectorLoader().cases("squads/$file.json").map { it.jsonObject }

internal fun JsonObject.tables(): List<AddressLookupTable> = getValue("lookupTables").jsonArray.map {
    val table = it.jsonObject
    AddressLookupTable(table.text("key"), table.getValue("addresses").jsonArray.map { address -> address.jsonPrimitive.content })
}

internal fun JsonObject.instruction(): TransactionInstruction = TransactionInstruction(
    text("programId"), getValue("accounts").jsonArray.map {
        val account = it.jsonObject
        AccountMeta(account.text("pubkey"), account.getValue("isSigner").jsonPrimitive.boolean,
            account.getValue("isWritable").jsonPrimitive.boolean)
    }, text("dataHex").unhex(),
)

internal fun assertInstruction(expected: JsonObject, actual: TransactionInstruction) {
    val oracle = expected.instruction()
    assertEquals(oracle.programId, actual.programId)
    assertEquals(oracle.accounts, actual.accounts)
    assertContentEquals(oracle.data, actual.data)
}

internal fun assertTransaction(expected: JsonObject, actual: UnsignedTransaction) {
    assertContentEquals(expected.text("messageHex").unhex(), actual.message)
    assertContentEquals(expected.text("wireHex").unhex(), actual.wire)
    assertEquals(expected.getValue("byteLength").jsonPrimitive.int, actual.wire.size)
    assertEquals(expected.getValue("requiredSigners").jsonArray.map { it.jsonPrimitive.content }, actual.requiredSigners)
    val signatures = expected.getValue("signatures") as JsonArray
    assertEquals(actual.requiredSigners.size, signatures.size)
    // Every oracle signature slot is zero; wire equality also checks its position and length.
    signatures.forEach { assertContentEquals(ByteArray(64), it.jsonPrimitive.content.unhex()) }
}
