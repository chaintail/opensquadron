package com.opensquadron.app.push

/** The disabled build has no Firebase dependency or reflection fallback. */
internal fun interface PushTokenSource {
    suspend fun token(): String?
}
