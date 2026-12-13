package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.swap.swapTable
import java.util.Collections
import opensquadron.chaincore.tx.create.TransferProposal

private const val TABLE_CHANGED =
    "A website address table changed or became unavailable. Ask the site for a new request."

/** Key position and table index are zero-based as in the original v0 message. */
internal data class LoadedAddress(
    val position: Int,
    val table: String,
    val index: Int,
    val address: String,
    val writable: Boolean,
)

/** The site packet is never signed. Resolve its tables only from a verified paired read,
 * and pin the entire rows through wallet release, including authority and unused entries.
 * The local proposal stores the expanded keys so execution does not depend on a table.
 */
internal class TransferLookups(
    request: ByteArray,
    tables: List<String>,
    initial: Accounts,
    loaded: List<LoadedAddress>,
) {
    val requestHash = TransferProposal.sha256Hex(request)
    val keys: List<String> = Collections.unmodifiableList(tables.toList())
    val positions: List<LoadedAddress> = Collections.unmodifiableList(loaded.toList())
    private val pinned = Accounts(initial.slot, initial.entries.toMap())
    val slot get() = pinned.slot

    init {
        require(keys.size in 1..4 && keys.distinct() == keys && keys.toSet() == pinned.entries.keys)
        require(positions.size in 1..63 && positions.map { it.table }.toSet() == keys.toSet())
        require(positions.map { it.address }.distinct().size == positions.size)
        require(positions.first().position > 0 && positions.last().position < 64 &&
            positions.zipWithNext().all { (a, b) -> b.position == a.position + 1 && (a.writable || !b.writable) })
        verify(pinned)
    }

    fun verify(current: Accounts) {
        try {
            ensureTransfer(current.slot >= slot, TABLE_CHANGED)
            val tables = keys.associateWith { key ->
                val row = requireNotNull(current[key])
                ensureTransfer(row.slot == current.slot && row.copy(slot = slot) == pinned[key], TABLE_CHANGED)
                current.swapTable(key)
            }
            for (entry in positions) {
                val lookup = tables.getValue(entry.table)
                ensureTransfer(entry.address !in keys && lookup.addresses.getOrNull(entry.index) == entry.address, TABLE_CHANGED)
            }
        } catch (_: Exception) {
            throw SendStop(TABLE_CHANGED)
        }
    }
}
