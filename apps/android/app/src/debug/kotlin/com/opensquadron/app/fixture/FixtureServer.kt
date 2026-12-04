package com.opensquadron.app.fixture

import android.util.Log
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * Debug build only. Answers the server read API on the loopback address from the contract
 * fixtures, so the debug app reads the same squadron as the web app's fixture provider.
 * Read only: GET and HEAD.
 */
class FixtureServer(private val routes: FixtureRoutes, private val port: Int = PORT) {
    @Volatile
    private var socket: ServerSocket? = null
    private var workers: ExecutorService? = null

    /** Binds and serves on a background thread; returns at once. */
    @Synchronized
    fun start() {
        if (workers != null) return
        val pool = Executors.newFixedThreadPool(WORKERS)
        workers = pool
        thread(name = "fixture-server", isDaemon = true) {
            val server = try {
                ServerSocket(port, BACKLOG, InetAddress.getLoopbackAddress())
            } catch (error: Exception) {
                Log.w(TAG, "port $port is taken; fixture server not started", error)
                return@thread
            }
            socket = server
            Log.i(TAG, "serving fixtures on $BASE_URL")
            while (!server.isClosed) {
                val client = try {
                    server.accept()
                } catch (closed: SocketException) {
                    break
                }
                pool.execute { serve(client) }
            }
        }
    }

    @Synchronized
    fun stop() {
        socket?.close()
        socket = null
        workers?.shutdownNow()
        workers = null
    }

    private fun serve(client: Socket) = client.use { connection ->
        connection.soTimeout = READ_TIMEOUT_MS
        val reader = BufferedReader(InputStreamReader(connection.getInputStream(), Charsets.US_ASCII))
        val requestLine = reader.readLine() ?: return@use
        while (true) {
            val header = reader.readLine() ?: break
            if (header.isEmpty()) break
        }
        val parts = requestLine.split(' ')
        val method = parts.getOrNull(0).orEmpty()
        val target = parts.getOrNull(1).orEmpty()
        val response = when (method) {
            "GET", "HEAD" -> routes.respond(target.substringBefore('?'))
            else -> FixtureResponse.error(405, "method_not_allowed", "The fixture server answers GET and HEAD only")
        }
        write(connection.getOutputStream(), response, withBody = method != "HEAD")
    }

    private fun write(out: OutputStream, response: FixtureResponse, withBody: Boolean) {
        val body = response.body.toByteArray(Charsets.UTF_8)
        val head = buildString {
            append("HTTP/1.1 ${response.status} ${reason(response.status)}\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ${body.size}\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }
        out.write(head.toByteArray(Charsets.US_ASCII))
        if (withBody) out.write(body)
        out.flush()
    }

    private fun reason(status: Int) = when (status) {
        200 -> "OK"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        else -> "Error"
    }

    companion object {
        const val PORT = 8790
        const val BASE_URL = "http://127.0.0.1:$PORT"
        private const val TAG = "FixtureServer"
        private const val BACKLOG = 16
        private const val WORKERS = 4
        private const val READ_TIMEOUT_MS = 5_000
    }
}
