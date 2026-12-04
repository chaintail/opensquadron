package com.opensquadron.app.data.fixture

import com.opensquadron.app.data.api.RepositoryResult
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlinx.coroutines.test.runTest
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Verifies the debug build merges both contract fixtures and debug android assets into Context.assets. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class FixtureDebugAssetsTest {

    @Test
    fun debugAssetsLoadCompleteFixtureGraph() = runTest {
        val assets = RuntimeEnvironment.getApplication().assets
        val repos = FixtureRepositories { path ->
            assets.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }
        }.repositories

        val squadrons = assertIs<RepositoryResult.Success<*>>(repos.squadrons.list())
        val rows = repos.squadrons.list() as RepositoryResult.Success
        assertEquals(1, rows.value.size)
        val multisig = rows.value.single().multisig
        val proposals = assertIs<RepositoryResult.Success<*>>(repos.proposals.list(multisig))
        assertEquals(8, (proposals.value as List<*>).size)
        assertEquals(squadrons.value, rows.value)
    }
}
