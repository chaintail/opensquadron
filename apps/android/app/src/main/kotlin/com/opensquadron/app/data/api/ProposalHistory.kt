package com.opensquadron.app.data.api

import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Member
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VerifiedRead

/** Read-only inbox discovery. Never substitute a page for a complete accounting or signing read. */
internal interface PagedProposalRepository : ProposalRepository {
    suspend fun page(multisig: Address, cursor: ProposalCursor? = null): RepositoryResult<ProposalPage>
}

/** Inclusive, exact decimal index. Only valid for the same account bytes, commitment and RPC pair. */
internal data class ProposalCursor(
    val multisig: Address,
    val highest: U64,
    val next: U64,
    val minSlot: Long,
    val providers: List<String>,
    val commitment: String,
    val headerHash: String,
)

/** The roster used to classify the rows, read together with the proposal accounts. */
internal data class ProposalHeader(
    val multisig: Address,
    val highest: U64,
    val staleThrough: U64,
    val threshold: Long,
    val timeLockSec: Long,
    val members: List<Member>,
    val read: VerifiedRead,
) {
    val receipt get() = read.accounts.single()
    init {
        require(read.match && read.endpoints.distinct().size == 2 && read.endpoints.size == 2)
        require(receipt.address == multisig && receipt.slot >= 0)
    }
}

/**
 * Both accounts absent is a checked gap (for example, closed accounts).
 * Orphans or unreadable descriptors are incomplete, even on the terminal page.
 */
internal data class ProposalPage(
    val header: ProposalHeader,
    val upper: U64,
    val entries: List<ProposalView>,
    val scanned: Int,
    val absent: Int,
    val incomplete: List<U64>,
    val next: ProposalCursor?,
) {
    init {
        val top = upper.value.toULong()
        require(top <= header.highest.value.toULong())
        require(scanned in 0..50 && scanned.toULong() <= top && (scanned == 0) == (top == 0uL))
        require(absent >= 0 && entries.size + incomplete.size + absent == scanned)
        val remaining = top - scanned.toULong()
        val present = entries.map { it.index } + incomplete
        require(present.distinct().size == present.size && present.all { it.value.toULong() in (remaining + 1uL)..top })
        require(entries.all { it.multisig == header.multisig && it.read.match &&
            it.read.endpoints == header.read.endpoints && it.threshold == header.threshold &&
            it.read.accounts.any { account -> account.address == header.multisig && account.dataHash == header.receipt.dataHash }
        })
        if (next == null) {
            require(remaining == 0uL)
        } else {
            require(remaining != 0uL && next.next.value == remaining.toString())
            require(next.multisig == header.multisig && next.highest == header.highest &&
                next.headerHash == header.receipt.dataHash && next.minSlot >= header.receipt.slot &&
                next.providers == header.read.endpoints)
        }
    }
}
