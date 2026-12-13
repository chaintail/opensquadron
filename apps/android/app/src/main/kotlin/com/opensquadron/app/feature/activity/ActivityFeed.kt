package com.opensquadron.app.feature.activity

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.math.BigInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

internal const val ACTIVITY_OFFLINE = "Couldn’t verify history. Check your connection and the two providers in Settings."
internal const val ACTIVITY_MISMATCH = "The two providers disagree. Refresh to check again."
internal const val DETAIL_OFFLINE = "Details unavailable. The transaction listing alone can’t confirm a balance change."

internal fun ActivityWindow.coverage(): String {
    if (scope.tab != ActivityTab.Proposals) return buildString {
        append(if (rows.size == 1) "Both providers reported one finalized transaction for this account."
            else "Both providers reported ${rows.size} finalized transactions for this account.")
        if (more) append(" Earlier transactions may be available.")
    }
    val top = highest?.value ?: return ""
    if (top == "0") return "Both providers reported a transaction count of zero."
    val low = units(top) - scanned.toBigInteger() + BigInteger.ONE
    return buildString {
        append(if (scanned == 1) "Checked #$top." else "Checked #$low through #$top.")
        append(" ${rows.size} executed.")
        if (otherStatuses > 0) append(" $otherStatuses with other statuses.")
        if (absent > 0) append(" $absent absent or closed.")
        if (incomplete.isNotEmpty()) append(" ${incomplete.size} incomplete.")
        if (more) append(" Earlier numbers haven’t been checked yet.")
    }
}

internal class ActivityFeed(
    val scope: ActivityScope, private val source: ActivitySource, private val work: CoroutineScope,
    val current: () -> Boolean,
) {
    var window by mutableStateOf(ActivityWindow(scope))
        private set
    var loading by mutableStateOf(true)
        private set
    var loaded by mutableStateOf(false)
        private set
    var issue by mutableStateOf<String?>(null)
        private set
    var fetching by mutableStateOf(emptySet<String>())
        private set
    var selected by mutableStateOf<String?>(null)
        private set
    private var ticket by mutableLongStateOf(0L)
    val generation: Long get() = ticket
    private var job: Job? = null

    fun load(more: Boolean = false) {
        if (!current() || (more && (loading || !window.more))) return
        val id = ++ticket
        job?.cancel()
        if (!more) {
            window = ActivityWindow(scope)
            selected = null
            loaded = false
        }
        fetching = emptySet()
        loading = true
        issue = null
        val start = window
        job = work.launch {
            try {
                val result = source.load(start)
                currentCoroutineContext().ensureActive()
                if (ticket != id || !current()) return@launch
                require(result.scope == scope && result.rows.all { it.squadron == scope.squadron })
                window = result
                loaded = true
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (ticket == id && current()) {
                    if (failure is HistoryMismatch) {
                        window = ActivityWindow(scope)
                        loaded = false
                        selected = null
                        issue = ACTIVITY_MISMATCH
                    } else issue = if (more) "Couldn’t check the next page. Showing earlier results." else ACTIVITY_OFFLINE
                }
                return@launch
            } finally {
                if (ticket == id) loading = false
            }
            if (scope.tab != ActivityTab.Proposals) {
                for (line in window.rows.drop(start.rows.size).take(4)) {
                    if (id != ticket || !current()) break
                    if (line.status != EntryStatus.Failed) fetch(line.key, id)
                }
            }
        }
    }

    fun open(key: String) {
        val row = window.rows.firstOrNull { it.key == key } ?: return
        if (!current()) return
        selected = key
        if (row.entry != null && row.detail == null) retry(key)
    }

    fun back() { selected = null }

    fun retry(key: String) {
        val id = ticket
        work.launch { fetch(key, id) }
    }

    private suspend fun fetch(key: String, id: Long) {
        if (id != ticket || key in fetching || !current()) return
        val row = window.rows.firstOrNull { it.key == key } ?: return
        val entry = row.entry ?: return
        if (row.detail != null) return
        fetching = fetching + key
        try {
            val detail = source.detail(window, entry)
            currentCoroutineContext().ensureActive()
            if (id == ticket && current()) window = window.update(row.withDetail(scope, detail))
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            if (id == ticket && current()) window = window.update(row.copy(detailUnavailable = true))
        } finally {
            if (id == ticket) fetching = fetching - key
        }
    }
}
