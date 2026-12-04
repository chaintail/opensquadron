package com.opensquadron.app.fixture

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import java.io.FileNotFoundException

/**
 * Starts [FixtureServer] when the debug app process starts. Registered by the debug manifest
 * beside this file; the release build has neither.
 */
class FixtureServerStarter : ContentProvider() {
    override fun onCreate(): Boolean {
        val assets = context?.assets ?: return false
        val routes = FixtureRoutes { path ->
            try {
                assets.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }
            } catch (missing: FileNotFoundException) {
                null
            }
        }
        FixtureServer(routes).start()
        return true
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? = null

    override fun getType(uri: Uri): String? = null

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
}
