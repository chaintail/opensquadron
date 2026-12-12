package com.opensquadron.app.feature.intel

import androidx.compose.runtime.*
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.squadrons.SquadronSession
import com.opensquadron.app.feature.squadrons.portfolioServer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull
import opensquadron.chaincore.model.*

/** Mounted above the scrolling panel. Leaving the viewport cannot clear a Stop or complete a review. */
internal class IntelController(initial: Checks) {
    var checks by mutableStateOf(initial)
        private set
    var epoch by mutableIntStateOf(0)
        private set
    var acknowledged by mutableStateOf(false)
        private set
    var expanded by mutableStateOf(false)

    fun refresh() {
        if (!checks.available || checks.pending) return
        start()
        epoch++
    }

    fun start() {
        acknowledged = false
        checks = checks.copy(pending = true)
    }

    fun finish(view: ProposalView, result: RepositoryResult<List<Finding>>, now: Long) {
        acknowledged = false
        checks = checks.update(view, result, now)
    }

    fun acknowledge(value: Boolean, now: Long) {
        val assessment = checks.assess(now)
        acknowledged = value && !assessment.blocked && assessment.needsAcknowledgement
    }

    fun allowed(now: Long) = checks.assess(now).mayProceed(acknowledged)
}

internal data class IntelPresentation(val controller: IntelController, val now: Long)
internal val LocalIntel = staticCompositionLocalOf<IntelPresentation?> { null }

@Composable
internal fun rememberIntel(session: SquadronSession, view: ProposalView, enabled: Boolean): IntelController {
    val controller = remember(session, view.multisig, view.index) {
        IntelController(if (portfolioServer == null) Checks.Off else Checks(pending = true))
    }
    LaunchedEffect(controller, enabled, view, controller.epoch) {
        if (!enabled || !controller.checks.available) return@LaunchedEffect
        controller.start()
        val failure = RepositoryResult.Failure("UNAVAILABLE", "")
        val result = try {
            withTimeoutOrNull(12_000) {
                session.repositories.proposals.intel(view.multisig, view.index)
            } ?: failure
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            failure
        }
        ensureActive()
        val active = session.directory.session()
        if (session.active == active.active && session.endpoints == active.endpoints && session.member == active.member) {
            controller.finish(view, result, System.currentTimeMillis())
        }
    }
    return controller
}
