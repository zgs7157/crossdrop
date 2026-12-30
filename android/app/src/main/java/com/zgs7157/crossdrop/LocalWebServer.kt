package com.zgs7157.crossdrop

import android.content.Context
import java.io.BufferedOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.Executors

/** 仅监听 127.0.0.1 的极简静态服务器：提供安全上下文 http://127.0.0.1:<port> 并允许连 ws:// 自建中继 */
class LocalWebServer(private val context: Context) {
    @Volatile private var running = false
    private var serverSocket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool { r ->
        Thread(r, "cd-local-web").apply { isDaemon = true }
    }
    var port: Int = 0
        private set

    fun start() {
        val socket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        socket.reuseAddress = true
        serverSocket = socket
        port = socket.localPort
        running = true
        Thread({
            while (running) {
                try {
                    val client = socket.accept()
                    pool.execute { serve(client) }
                } catch (_: Exception) {
                    if (!running) break
                }
            }
        }, "cd-local-accept").apply { isDaemon = true }.start()
    }

    private fun serve(client: Socket) {
        client.use { s ->
            try {
                s.soTimeout = 15000
                val input = s.getInputStream()
                val headerBuf = StringBuilder()
                var b: Int
                var matched = 0
                val endMarker = "\r\n\r\n"
                while (headerBuf.length < 16384) {
                    b = input.read()
                    if (b == -1) break
                    headerBuf.append(b.toChar())
                    if (b.toChar() == endMarker[matched]) {
                        matched++
                        if (matched == 4) break
                    } else {
                        matched = if (b.toChar() == '\r') 1 else 0
                    }
                }
                val firstLine = headerBuf.lineSequence().firstOrNull() ?: return
                val parts = firstLine.split(" ")
                if (parts.size < 2 || parts[0].uppercase(Locale.ROOT) != "GET") {
                    writeResponse(s, 405, "text/plain", "Method Not Allowed".toByteArray(), closeAfter = true)
                    return
                }
                var rawPath = parts[1].substringBefore('?')
                rawPath = try { URLDecoder.decode(rawPath, "UTF-8") } catch (_: Exception) { rawPath }
                if (rawPath == "/" || rawPath.isBlank()) rawPath = "/index.html"
                val cleanPath = rawPath.removePrefix("/").replace('\\', '/')
                if (cleanPath.contains("..") || cleanPath.startsWith('/')) {
                    writeResponse(s, 403, "text/plain", "Forbidden".toByteArray(), closeAfter = true)
                    return
                }
                val assetPath = "web/$cleanPath"
                val bytes = try {
                    context.assets.open(assetPath).use { it.readBytes() }
                } catch (_: Exception) {
                    null
                }
                if (bytes == null) {
                    writeResponse(s, 404, "text/plain", "Not Found".toByteArray(), closeAfter = true)
                    return
                }
                writeResponse(s, 200, mimeFor(cleanPath), bytes, closeAfter = true)
            } catch (_: Exception) {
                // 单个请求失败不影响其它静态资源
            }
        }
    }

    private fun writeResponse(s: Socket, code: Int, mime: String, body: ByteArray, closeAfter: Boolean) {
        val reason = when (code) {
            200 -> "OK"
            403 -> "Forbidden"
            404 -> "Not Found"
            else -> "Error"
        }
        val out = BufferedOutputStream(s.getOutputStream())
        val header = buildString {
            append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n")
            append("Content-Type: ").append(mime).append("\r\n")
            append("Content-Length: ").append(body.size).append("\r\n")
            append("Cache-Control: no-cache\r\n")
            append("Connection: close\r\n\r\n")
        }
        out.write(header.toByteArray(Charsets.US_ASCII))
        out.write(body)
        out.flush()
        if (closeAfter) s.close()
    }

    private fun mimeFor(path: String): String = when {
        path.endsWith(".html", true) -> "text/html; charset=utf-8"
        path.endsWith(".js", true) || path.endsWith(".mjs", true) -> "application/javascript; charset=utf-8"
        path.endsWith(".css", true) -> "text/css; charset=utf-8"
        path.endsWith(".json", true) -> "application/json; charset=utf-8"
        path.endsWith(".png", true) -> "image/png"
        path.endsWith(".svg", true) -> "image/svg+xml"
        path.endsWith(".ico", true) -> "image/x-icon"
        else -> "application/octet-stream"
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: Exception) {}
        pool.shutdownNow()
    }
}
