package com.zgs7157.crossdrop

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.nio.ByteBuffer
import java.nio.channels.SeekableByteChannel
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

class NativeBridge(private val activity: MainActivity, private val webView: WebView) {
    private val resolver = activity.contentResolver
    private val prefs = activity.getSharedPreferences("crossdrop_native_settings", Context.MODE_PRIVATE)
    private val ioExecutor = Executors.newCachedThreadPool { r -> Thread(r, "cd-io-worker") }
    private val tokenSeq = AtomicLong(0)
    private val sessionSeq = AtomicLong(0)

    private val mimeDir = DocumentsContract.Document.MIME_TYPE_DIR

    private class TokenMeta(val uri: Uri, val name: String, val size: Long, val type: String)

    private class HandleHolder {
        var pfd: ParcelFileDescriptor? = null
        var channel: java.nio.channels.FileChannel? = null
        fun close() {
            try { channel?.close() } catch (_: Exception) {}
            try { pfd?.close() } catch (_: Exception) {}
            channel = null
            pfd = null
        }
    }

    private val tokenLock = Any()
    private val tokenMetaMap = LinkedHashMap<String, TokenMeta>()
    private val handleLock = Any()
    private val handleMap = object : LinkedHashMap<String, HandleHolder>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, HandleHolder>?): Boolean {
            if (size > 24) {
                eldest?.value?.close()
                return true
            }
            return false
        }
    }

    private class SinkSession(
        val mode: String, // "media" 或 "saf"
        val sessionId: String,
        val uri: Uri,
        val dirDocUri: Uri?, // SAF 模式下所在目录 document uri
        val tempName: String?,
        val desiredName: String,
        val mime: String,
        val expected: Long,
        val out: BufferedOutputStream,
        var written: Long = 0L
    )

    private val sessionsLock = Any()
    private val sessions = HashMap<String, SinkSession>()

    private class PendingPicker(val id: String, val method: String)
    @Volatile private var pendingPicker: PendingPicker? = null

    companion object {
        private const val REQ_SAVE_DIR = 5101
        private const val REQ_PICK_FILES = 5102
        private const val REQ_PICK_FOLDER = 5103
    }

    @JavascriptInterface
    fun postMessage(message: String) {
        val msg = try { JSONObject(message) } catch (_: Exception) { return }
        val id = msg.optString("id", "")
        val method = msg.optString("method", "")
        val params = msg.optJSONObject("params") ?: JSONObject()
        if (id.isEmpty()) return

        when (method) {
            "pickSaveDir", "pickFiles", "pickFolder" -> launchPicker(method, id)
            else -> ioExecutor.execute {
                try {
                    val result = handleSync(method, params)
                    reply(id, true, result)
                } catch (e: Exception) {
                    reply(id, false, JSONObject().put("error", e.message ?: "原生操作失败"))
                }
            }
        }
    }

    private fun reply(id: String, ok: Boolean, data: JSONObject?) {
        val payload = data?.toString() ?: "null"
        val js = "window.CDMobileBridge && window.CDMobileBridge._resolve(" +
            JSONObject.quote(id) + ", " + (if (ok) "true" else "false") + ", (" + payload + "));"
        activity.runOnUiThread {
            try { webView.evaluateJavascript(js, null) } catch (_: Exception) {}
        }
    }

    private fun handleSync(method: String, params: JSONObject): JSONObject {
        return when (method) {
            "getSettings" -> getStoredSettings()
            "saveSettings" -> saveSettings(params)
            "readChunk" -> readChunk(params)
            "releaseTokens" -> {
                releaseTokens()
                JSONObject().put("ok", true)
            }
            "recvBegin" -> recvBegin(params)
            "recvChunk" -> recvChunk(params)
            "recvEnd" -> recvEnd(params)
            "recvAbort" -> recvAbort(params)
            "setKeepAwake" -> {
                activity.setKeepAwake(params.optBoolean("active", false))
                JSONObject().put("ok", true)
            }
            "openReceived" -> {
                val path = params.optString("path", "")
                if (path.isNotEmpty()) activity.openExternalFile(path)
                JSONObject().put("ok", true)
            }
            else -> throw IllegalArgumentException("未知桥接方法: $method")
        }
    }

    private fun getStoredSettings(): JSONObject {
        val raw = prefs.getString("json", "{}") ?: "{}"
        return try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
    }

    private fun saveSettings(patch: JSONObject): JSONObject {
        val merged = getStoredSettings()
        val keys = patch.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            merged.put(k, patch.opt(k))
        }
        prefs.edit().putString("json", merged.toString()).apply()
        return merged
    }

    /* ---------------- 文件/目录选择器 ---------------- */

    private fun launchPicker(method: String, id: String) {
        if (pendingPicker != null) {
            reply(id, false, JSONObject().put("error", "已有文件选择窗口正在打开"))
            return
        }
        pendingPicker = PendingPicker(id, method)
        val requestCode = when (method) {
            "pickSaveDir" -> REQ_SAVE_DIR
            "pickFiles" -> REQ_PICK_FILES
            else -> REQ_PICK_FOLDER
        }
        val intent = Intent(
            if (method == "pickFiles") Intent.ACTION_OPEN_DOCUMENT else Intent.ACTION_OPEN_DOCUMENT_TREE
        ).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            if (method == "pickFiles") putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        activity.runOnUiThread {
            try {
                activity.startActivityForResult(intent, requestCode)
            } catch (e: Exception) {
                pendingPicker = null
                reply(id, false, JSONObject().put("error", "无法打开系统文件选择器：" + (e.message ?: "")))
            }
        }
    }

    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQ_SAVE_DIR && requestCode != REQ_PICK_FILES && requestCode != REQ_PICK_FOLDER) return
        val pp = pendingPicker
        pendingPicker = null
        if (pp == null) return

        if (resultCode != Activity.RESULT_OK || data == null) {
            reply(pp.id, true, if (pp.method == "pickSaveDir") JSONObject().put("dir", "") else JSONObject().put("files", JSONArray()))
            return
        }

        if (pp.method == "pickSaveDir") {
            val treeUri = data.data
            if (treeUri == null) {
                reply(pp.id, true, JSONObject().put("dir", ""))
                return
            }
            try {
                resolver.takePersistableUriPermission(
                    treeUri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                )
            } catch (_: Exception) {}
            prefs.edit().putString("save_tree_uri", treeUri.toString()).apply()
            val label = prettyTreeLabel(treeUri)
            saveSettings(JSONObject().put("saveDir", label))
            reply(pp.id, true, JSONObject().put("dir", label))
            return
        }

        ioExecutor.execute {
            try {
                if (pp.method == "pickFiles") {
                    val uris = ArrayList<Uri>()
                    val clip = data.clipData
                    if (clip != null) {
                        for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
                    } else if (data.data != null) {
                        uris.add(data.data!!)
                    }
                    val arr = JSONArray()
                    for (u in uris.distinct()) {
                        try {
                            val meta = describeUri(u)
                            val token = storeToken(meta)
                            arr.put(tokenToJson(token, meta))
                        } catch (_: Exception) {
                            // 跳过无法读取的个别项目，不影响其余文件
                        }
                    }
                    reply(pp.id, true, JSONObject().put("files", arr))
                } else {
                    val treeUri = data.data
                    val arr = JSONArray()
                    if (treeUri != null) {
                        // 接收目录的持久化权限不覆盖，只持久化只读权限用于本次文件夹发送
                        try { resolver.takePersistableUriPermission(treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (_: Exception) {}
                        val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
                        val rootDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId)
                        collectFolderFiles(treeUri, rootDocUri, "", arr, 0)
                    }
                    reply(pp.id, true, JSONObject().put("files", arr))
                }
            } catch (e: Exception) {
                reply(pp.id, false, JSONObject().put("error", e.message ?: "读取所选文件失败"))
            }
        }
    }

    private fun collectFolderFiles(treeUri: Uri, dirDocUri: Uri, relPrefix: String, out: JSONArray, depth: Int) {
        if (depth > 20 || out.length() >= 5000) return
        val parentDocId = DocumentsContract.getDocumentId(dirDocUri)
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
        resolver.query(
            childrenUri,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_MIME_TYPE
            ),
            null, null, null
        )?.use { cursor ->
            val cId = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val cName = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val cSize = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_SIZE)
            val cMime = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
            while (cursor.moveToNext()) {
                val docId = cursor.getString(cId) ?: continue
                val name = sanitizeName(cursor.getString(cName) ?: "file")
                val mime = cursor.getString(cMime) ?: ""
                val childDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
                if (mime == mimeDir) {
                    val subRel = if (relPrefix.isEmpty()) name else "$relPrefix/$name"
                    collectFolderFiles(treeUri, childDocUri, subRel, out, depth + 1)
                } else {
                    if (name.startsWith(".part")) continue
                    var size = if (cursor.isNull(cSize)) -1L else cursor.getLong(cSize)
                    if (size < 0) size = readStatSize(childDocUri)
                    val meta = TokenMeta(childDocUri, name, size.coerceAtLeast(0), mime)
                    val token = storeToken(meta)
                    out.put(tokenToJson(token, meta).put("rel", relPrefix))
                }
            }
        }
    }

    private fun describeUri(uri: Uri): TokenMeta {
        var name = ""
        var size = -1L
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val si = c.getColumnIndex(OpenableColumns.SIZE)
                if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni)
                if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
            }
        }
        if (name.isBlank()) name = uri.lastPathSegment ?: "file"
        name = sanitizeName(name.substringAfterLast('/'))
        if (size < 0) size = readStatSize(uri)
        val mime = resolver.getType(uri) ?: ""
        return TokenMeta(uri, name, size.coerceAtLeast(0), mime)
    }

    private fun readStatSize(uri: Uri): Long {
        return try {
            resolver.openFileDescriptor(uri, "r")?.use { pfd -> pfd.statSize } ?: -1L
        } catch (_: Exception) { -1L }
    }

    private fun prettyTreeLabel(treeUri: Uri): String {
        return try {
            val id = DocumentsContract.getTreeDocumentId(treeUri)
            "目录：" + id.removePrefix("primary:")
        } catch (_: Exception) {
            "已选择的自定义目录"
        }
    }

    /* ---------------- 源文件分片读取（大偏移不整读、不复制） ---------------- */

    private fun storeToken(meta: TokenMeta): String {
        val token = "t" + tokenSeq.incrementAndGet()
        synchronized(tokenLock) {
            tokenMetaMap[token] = meta
            while (tokenMetaMap.size > 5000) {
                val eldest = tokenMetaMap.entries.firstOrNull()?.key ?: break
                tokenMetaMap.remove(eldest)
            }
        }
        return token
    }

    private fun tokenToJson(token: String, meta: TokenMeta): JSONObject {
        return JSONObject()
            .put("token", token)
            .put("name", meta.name)
            .put("size", meta.size)
            .put("type", meta.type)
            .put("rel", "")
    }

    private fun getHandle(token: String, uri: Uri): java.nio.channels.FileChannel {
        synchronized(handleLock) {
            val existing = handleMap[token]
            if (existing != null && existing.channel != null) return existing.channel!!
            val pfd = resolver.openFileDescriptor(uri, "r")
                ?: throw IllegalStateException("无法打开所选文件，可能被移动或删除")
            val channel = java.io.FileInputStream(pfd.fileDescriptor).channel
            val holder = HandleHolder().apply { this.pfd = pfd; this.channel = channel }
            handleMap[token] = holder // 若触发 LRU 淘汰，removeEldestEntry 会关闭最久未用的句柄
            return channel
        }
    }

    private fun readChunk(params: JSONObject): JSONObject {
        val token = params.getString("token")
        val offset = params.optLong("offset", 0L)
        val length = params.optInt("length", 0)
        if (offset < 0 || length < 0 || length > 16 * 1024 * 1024) throw IllegalArgumentException("非法读取参数")
        val meta = synchronized(tokenLock) { tokenMetaMap[token] }
            ?: throw IllegalStateException("文件句柄已失效，请重新选择文件")
        if (length == 0) return JSONObject().put("data", "")

        val buffer = ByteArray(length)
        var totalRead = 0
        // 按偏移读取不依赖共享位置，单文件顺序读仍命中缓存通道
        synchronized(handleLock) {
            val channel = getHandle(token, meta.uri)
            val bb = ByteBuffer.wrap(buffer)
            var pos = offset
            while (bb.hasRemaining()) {
                val n = try {
                    channel.read(bb, pos)
                } catch (e: Exception) {
                    // 通道可能已被淘汰关闭，移除旧缓存重开一次
                    synchronized(handleLock) { handleMap.remove(token)?.close() }
                    throw e
                }
                if (n < 0) break
                if (n == 0) break
                pos += n
                totalRead += n
            }
        }
        if (totalRead != length) {
            throw IllegalStateException("源文件读取不完整（${totalRead}/$length 字节），文件可能已被修改")
        }
        return JSONObject().put("data", Base64.encodeToString(buffer, Base64.NO_WRAP))
    }

    private fun releaseTokens() {
        synchronized(tokenLock) { tokenMetaMap.clear() }
        synchronized(handleLock) {
            for (h in handleMap.values) h.close()
            handleMap.clear()
        }
    }

    /* ---------------- 接收落盘（MediaStore 原子发布 / SAF .part 原子改名） ---------------- */

    private fun sanitizeName(raw: String): String {
        val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_")
            .trim()
            .trimEnd('.')
            .let { if (it.isEmpty() || it == "..") "file" else it }
        return if (cleaned.length > 180) cleaned.take(170) + "_cut" else cleaned
    }

    private fun sanitizeRel(raw: String): List<String> {
        if (raw.isBlank()) return emptyList()
        return raw.replace('\\', '/').split('/')
            .filter { it.isNotBlank() && it != "." && it != ".." }
            .take(12)
            .map { sanitizeName(it) }
    }

    private fun splitNameExt(name: String): Pair<String, String> {
        val dot = name.lastIndexOf('.')
        return if (dot in 1 until name.length - 1) name.substring(0, dot) to name.substring(dot) else name to ""
    }

    private fun nextUniqueMediaName(relativePath: String, desired: String): String {
        val (base, ext) = splitNameExt(desired)
        var candidate = desired
        var index = 1
        while (mediaExists(relativePath, candidate) && index < 10000) {
            candidate = "$base ($index)$ext"
            index++
        }
        return candidate
    }

    private fun mediaExists(relativePath: String, displayName: String): Boolean {
        val uri = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val cursor = resolver.query(
            uri,
            arrayOf(MediaStore.Downloads._ID),
            "${MediaStore.Downloads.RELATIVE_PATH}=? AND ${MediaStore.Downloads.DISPLAY_NAME}=?",
            arrayOf(relativePath, displayName),
            null
        )
        return cursor?.use { it.count > 0 } ?: false
    }

    private fun findChildByName(dirDocUri: Uri, name: String): Pair<Uri, Boolean>? {
        val parentDocId = DocumentsContract.getDocumentId(dirDocUri)
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(dirDocUri, parentDocId)
        resolver.query(
            childrenUri,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE
            ),
            null, null, null
        )?.use { c ->
            val ci = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val ni = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mi = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
            while (c.moveToNext()) {
                val n = c.getString(ni)
                if (n == name) {
                    val docId = c.getString(ci) ?: continue
                    val isDir = (!c.isNull(mi) && c.getString(mi) == mimeDir)
                    return Pair(DocumentsContract.buildDocumentUriUsingTree(dirDocUri, docId), isDir)
                }
            }
        }
        return null
    }

    private fun nextUniqueSafName(dirDocUri: Uri, desired: String): String {
        val (base, ext) = splitNameExt(desired)
        var candidate = desired
        var index = 1
        while (findChildByName(dirDocUri, candidate) != null && index < 10000) {
            candidate = "$base ($index)$ext"
            index++
        }
        return candidate
    }

    private fun ensureSafSubDirs(treeUri: Uri, relParts: List<String>): Uri {
        var current = DocumentsContract.buildDocumentUriUsingTree(
            treeUri,
            DocumentsContract.getTreeDocumentId(treeUri)
        )
        for (seg in relParts) {
            val existing = findChildByName(current, seg)
            current = if (existing != null && existing.second) {
                existing.first
            } else {
                val dirName = if (existing != null) seg + "_dir" else seg
                DocumentsContract.createDocument(resolver, current, mimeDir, dirName)
                    ?: throw IllegalStateException("无法创建接收子目录：$seg")
            }
        }
        return current
    }

    private fun recvBegin(params: JSONObject): JSONObject {
        val desiredName = sanitizeName(params.optString("name", "file"))
        val relParts = sanitizeRel(params.optString("rel", ""))
        val size = params.optLong("size", 0L)
        if (size < 0) throw IllegalArgumentException("非法文件大小")
        val mime = params.optString("mime", "").ifBlank { "application/octet-stream" }

        val sessionId = "rs" + sessionSeq.incrementAndGet() + UUID.randomUUID().toString().take(6)
        val customTree = prefs.getString("save_tree_uri", "") ?: ""

        if (customTree.isNotBlank()) {
            val treeUri = Uri.parse(customTree)
            val dirDocUri = ensureSafSubDirs(treeUri, relParts)
            val tempName = "cd_" + UUID.randomUUID().toString().take(8) + ".part"
            val partUri = DocumentsContract.createDocument(resolver, dirDocUri, "application/octet-stream", tempName)
                ?: throw IllegalStateException("无法在所选目录创建临时文件（存储权限可能已失效，请重新选择接收目录）")
            val rawOut = resolver.openOutputStream(partUri, "w")
                ?: throw IllegalStateException("无法打开接收文件写入流")
            val out = BufferedOutputStream(rawOut, 256 * 1024)
            val sess = SinkSession("saf", sessionId, partUri, dirDocUri, tempName, desiredName, mime, size, out)
            synchronized(sessionsLock) { sessions[sessionId] = sess }
            return JSONObject().put("sessionId", sessionId).put("path", partUri.toString())
        }

        // 默认：系统公开下载目录 Download/CrossDrop（MediaStore IS_PENDING 原子发布）
        val relStr = relParts.joinToString("/")
        val relativePath = if (relStr.isEmpty()) "Download/CrossDrop/" else "Download/CrossDrop/$relStr/"
        val uniqueName = nextUniqueMediaName(relativePath, desiredName)
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, uniqueName)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, relativePath)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val mediaUri = resolver.insert(collection, values)
            ?: throw IllegalStateException("无法在系统下载目录创建文件")
        val rawOut = try {
            resolver.openOutputStream(mediaUri, "w")
        } catch (e: Exception) {
            runCatching { resolver.delete(mediaUri, null, null) }
            null
        }
        if (rawOut == null) {
            runCatching { resolver.delete(mediaUri, null, null) }
            throw IllegalStateException("无法写入系统下载目录文件流")
        }
        val out = BufferedOutputStream(rawOut, 256 * 1024)
        val sess = SinkSession("media", sessionId, mediaUri, null, null, uniqueName, mime, size, out)
        synchronized(sessionsLock) { sessions[sessionId] = sess }
        return JSONObject().put("sessionId", sessionId).put("path", mediaUri.toString())
    }

    private fun recvChunk(params: JSONObject): JSONObject {
        val sid = params.getString("sessionId")
        val data = params.optString("data", "")
        val bytes = if (data.isEmpty()) ByteArray(0) else Base64.decode(data, Base64.DEFAULT)
        synchronized(sessionsLock) {
            val s = sessions[sid] ?: throw IllegalStateException("接收会话不存在或已关闭")
            if (s.written + bytes.size > s.expected) {
                runCatching { s.out.close() }
                runCatching { resolver.delete(s.uri, null, null) }
                sessions.remove(sid)
                throw IllegalStateException("接收数据超过声明大小，已中止并清理临时文件")
            }
            s.out.write(bytes)
            s.written += bytes.size
        }
        return JSONObject().put("ok", true)
    }

    private fun recvEnd(params: JSONObject): JSONObject {
        val sid = params.getString("sessionId")
        val s = synchronized(sessionsLock) { sessions.remove(sid) }
            ?: throw IllegalStateException("接收会话不存在或已重复关闭")
        try {
            s.out.flush()
            s.out.close()
        } catch (e: Exception) {
            runCatching { resolver.delete(s.uri, null, null) }
            throw IllegalStateException("关闭文件写入流失败：" + (e.message ?: ""))
        }
        if (s.written != s.expected) {
            runCatching { resolver.delete(s.uri, null, null) }
            throw IllegalStateException("文件字节数不符（已写 ${s.written} / 应为 ${s.expected}），已删除临时文件")
        }

        if (s.mode == "media") {
            val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(s.uri, values, null, null)
            return JSONObject().put("path", s.uri.toString()).put("ok", true)
        }

        val dirDocUri = s.dirDocUri ?: throw IllegalStateException("缺少目录引用")
        val finalName = nextUniqueSafName(dirDocUri, s.desiredName)
        val renamed = try {
            DocumentsContract.renameDocument(resolver, s.uri, finalName)
        } catch (_: Exception) {
            null
        }
        return JSONObject().put("path", (renamed ?: s.uri).toString()).put("ok", true)
    }

    private fun recvAbort(params: JSONObject): JSONObject {
        val sid = params.getString("sessionId")
        val s = synchronized(sessionsLock) { sessions.remove(sid) }
        if (s != null) {
            runCatching { s.out.close() }
            runCatching { resolver.delete(s.uri, null, null) }
        }
        return JSONObject().put("ok", true)
    }

    fun closeAll() {
        activity.setKeepAwake(false)
        releaseTokens()
        val openList: List<SinkSession>
        synchronized(sessionsLock) {
            openList = sessions.values.toList()
            sessions.clear()
        }
        for (s in openList) {
            runCatching { s.out.close() }
            runCatching { resolver.delete(s.uri, null, null) }
        }
    }
}
