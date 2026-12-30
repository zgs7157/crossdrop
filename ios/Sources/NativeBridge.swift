import UIKit
import WebKit
import UniformTypeIdentifiers

struct BridgeError: LocalizedError {
    let message: String
    var errorDescription: String? { return message }
}

final class NativeBridge: NSObject, WKScriptMessageHandler, UIDocumentPickerDelegate, WKNavigationDelegate, WKUIDelegate {
    private weak var webView: WKWebView?
    private let defaults = UserDefaults.standard
    private let ioQueue = DispatchQueue(label: "crossdrop.bridge.io", qos: .userInitiated)

    private struct TokenEntry {
        let url: URL
        let name: String
        let size: Int64
        let mime: String
    }

    private var tokens: [String: TokenEntry] = [:]
    private var tokenOrder: [String] = []
    private var tokenSeq = 0

    // 最多缓存 16 个打开的读取句柄（LRU 淘汰）
    private var openHandles: [String: FileHandle] = [:]
    private var handleLRU: [String] = []

    // 安全作用域访问引用计数（token 范围与 session 范围分别释放，互不干扰）
    private var scopedCounts: [String: Int] = [:]
    private var scopedURLs: [String: URL] = [:]
    private var tokenScopeUses: [String: Int] = [:]

    private final class ReceiveSession {
        let id: String
        let dirURL: URL
        let partURL: URL
        let desiredName: String
        let expected: Int64
        let handle: FileHandle
        let scopeURL: URL?
        var written: Int64 = 0

        init(id: String, dirURL: URL, partURL: URL, desiredName: String, expected: Int64, handle: FileHandle, scopeURL: URL?) {
            self.id = id; self.dirURL = dirURL; self.partURL = partURL
            self.desiredName = desiredName; self.expected = expected
            self.handle = handle; self.scopeURL = scopeURL
        }
    }

    private var sessions: [String: ReceiveSession] = [:]

    private var pendingPickerId: String = ""
    private var pendingPickerMethod: String = ""
    private var activePicker: UIDocumentPickerViewController?

    private let settingsKey = "cd.settings.v1"

    func attach(webView: WKWebView) {
        self.webView = webView
    }

    /* ---------------- WKScriptMessageHandler ---------------- */

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let method = body["method"] as? String else { return }
        let params = body["params"] as? [String: Any] ?? [:]

        switch method {
        case "pickSaveDir", "pickFiles", "pickFolder":
            DispatchQueue.main.async { self.presentPicker(method: method, id: id) }
        default:
            ioQueue.async {
                do {
                    let result = try self.handleSync(method: method, params: params)
                    self.reply(id: id, ok: true, data: result)
                } catch {
                    self.reply(id: id, ok: false, data: ["error": error.localizedDescription])
                }
            }
        }
    }

    private func jsQuote(_ s: String) -> String {
        return "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
    }

    private func reply(id: String, ok: Bool, data: [String: Any]?) {
        var jsonText = "null"
        if let data = data, JSONSerialization.isValidJSONObject(data),
           let d = try? JSONSerialization.data(withJSONObject: data, options: []),
           let s = String(data: d, encoding: .utf8) {
            jsonText = s
        }
        let js = "window.CDMobileBridge && window.CDMobileBridge._resolve(\(jsQuote(id)), \(ok ? "true" : "false"), (\(jsonText)));"
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    /* ---------------- 同步桥接方法（全部在 ioQueue 上串行执行） ---------------- */

    private func handleSync(method: String, params: [String: Any]) throws -> [String: Any] {
        switch method {
        case "getSettings":
            return settingsDict()
        case "saveSettings":
            var dict = settingsDict()
            for (k, v) in params where k != "bookmark" {
                if JSONSerialization.isValidJSONObject([k: v]) { dict[k] = v }
            }
            defaults.set(dict, forKey: settingsKey)
            return dict
        case "readChunk":
            return try readChunk(params)
        case "releaseTokens":
            releaseAllTokens()
            return ["ok": true]
        case "recvBegin":
            return try recvBegin(params)
        case "recvChunk":
            return try recvChunk(params)
        case "recvEnd":
            return try recvEnd(params)
        case "recvAbort":
            return recvAbort(params)
        case "setKeepAwake":
            let active = (params["active"] as? Bool) ?? false
            DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = active }
            return ["ok": true]
        case "openReceived":
            if let p = params["path"] as? String, !p.isEmpty {
                DispatchQueue.main.async { self.presentOpenFile(path: p) }
            }
            return ["ok": true]
        default:
            throw BridgeError(message: "未知桥接方法：" + method)
        }
    }

    private func settingsDict() -> [String: Any] {
        var dict = (defaults.dictionary(forKey: settingsKey) as? [String: Any]) ?? [:]
        if (dict["saveDir"] as? String ?? "").isEmpty {
            dict["saveDir"] = "文件 App › CrossDrop"
        }
        return dict
    }

    /* ---------------- 文件选择器（安全作用域 + 书签持久化） ---------------- */

    private func presentPicker(method: String, id: String) {
        guard pendingPickerId.isEmpty else {
            reply(id: id, ok: false, data: ["error": "已有文件选择窗口正在打开"])
            return
        }
        pendingPickerId = id
        pendingPickerMethod = method

        let picker: UIDocumentPickerViewController
        if method == "pickSaveDir" || method == "pickFolder" {
            picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder], asCopy: false)
            picker.allowsMultipleSelection = (method == "pickFolder")
        } else {
            picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.content], asCopy: false)
            picker.allowsMultipleSelection = true
        }
        picker.delegate = self
        activePicker = picker

        guard let top = topViewController() else {
            pendingPickerId = ""
            pendingPickerMethod = ""
            activePicker = nil
            reply(id: id, ok: false, data: ["error": "当前没有可显示文件选择器的界面"])
            return
        }
        top.present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let id = pendingPickerId
        let method = pendingPickerMethod
        pendingPickerId = ""
        pendingPickerMethod = ""
        activePicker = nil
        guard !id.isEmpty else { return }

        if urls.isEmpty {
            reply(id: id, ok: true, data: method == "pickSaveDir" ? ["dir": ""] : ["files": [[String: Any]]()])
            return
        }

        if method == "pickSaveDir" {
            guard let folder = urls.first else {
                reply(id: id, ok: true, data: ["dir": ""])
                return
            }
            ioQueue.async {
                _ = folder.startAccessingSecurityScopedResource()
                defer { folder.stopAccessingSecurityScopedResource() }
                let label = "目录：" + folder.lastPathComponent
                do {
                    let bm = try folder.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
                    self.defaults.set(bm, forKey: "saveBookmark")
                    var dict = self.settingsDict()
                    dict["saveDir"] = label
                    self.defaults.set(dict, forKey: self.settingsKey)
                    self.reply(id: id, ok: true, data: ["dir": label])
                } catch {
                    self.reply(id: id, ok: false, data: ["error": "保存目录授权失败：" + error.localizedDescription])
                }
            }
            return
        }

        ioQueue.async {
            var list: [[String: Any]] = []
            for u in urls {
                if self.tokens.count >= 5000 { break }
                if method == "pickFiles" {
                    self.acquireTokenScope(u)
                    if let item = self.makeTokenEntry(for: u, rel: "") {
                        list.append(item)
                    }
                } else {
                    self.acquireTokenScope(u)
                    let rootStd = self.standardizedPath(u)
                    if let enumerator = FileManager.default.enumerator(
                        at: u,
                        includingPropertiesForKeys: [.isDirectoryKey],
                        options: [.skipsHiddenFiles, .skipsPackageDescendants],
                        errorHandler: nil
                    ) {
                        while let child = enumerator.nextObject() as? URL {
                            if self.tokens.count >= 5000 { break }
                            let isDir = (try? child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                            if isDir { continue }
                            var relDir = ""
                            let cPath = self.standardizedPath(child)
                            if cPath.hasPrefix(rootStd + "/") {
                                let relFull = String(cPath.dropFirst(rootStd.count + 1))
                                relDir = (relFull as NSString).deletingLastPathComponent
                                if relDir == "." { relDir = "" }
                            }
                            if let item = self.makeTokenEntry(for: child, rel: relDir) {
                                list.append(item)
                            }
                        }
                    }
                }
            }
            self.reply(id: id, ok: true, data: ["files": list])
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let id = pendingPickerId
        let method = pendingPickerMethod
        pendingPickerId = ""
        pendingPickerMethod = ""
        activePicker = nil
        guard !id.isEmpty else { return }
        reply(id: id, ok: true, data: method == "pickSaveDir" ? ["dir": ""] : ["files": [[String: Any]]()])
    }

    private func makeTokenEntry(for url: URL, rel: String) -> [String: Any]? {
        let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
        if isDir { return nil }
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        var size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        if size < 0 { size = 0 }
        let mime = (try? url.resourceValues(forKeys: [.contentTypeKey]).contentType)?.preferredMIMEType ?? ""
        let name = sanitizeName(url.lastPathComponent)

        tokenSeq += 1
        let token = "t\(tokenSeq)"
        let entry = TokenEntry(url: url, name: name, size: size, mime: mime)
        tokens[token] = entry
        tokenOrder.append(token)
        while tokenOrder.count > 5000 {
            let old = tokenOrder.removeFirst()
            tokens.removeValue(forKey: old)
            closeHandle(for: old)
        }
        return [
            "token": token,
            "name": name,
            "size": NSNumber(value: size),
            "rel": rel,
            "type": mime
        ]
    }

    /* ---------------- 读取源文件 ---------------- */

    private func readChunk(_ params: [String: Any]) throws -> [String: Any] {
        guard let token = params["token"] as? String, let entry = tokens[token] else {
            throw BridgeError(message: "文件句柄已失效，请重新选择文件")
        }
        let offset = (params["offset"] as? NSNumber)?.int64Value ?? 0
        let length = (params["length"] as? NSNumber)?.intValue ?? 0
        guard offset >= 0, length >= 0, length <= 16 * 1024 * 1024 else {
            throw BridgeError(message: "非法读取偏移或长度")
        }
        if length == 0 { return ["data": ""] }

        let handle = try getHandle(for: token, url: entry.url)
        try handle.seek(toOffset: UInt64(offset))
        let data = try handle.read(upToCount: length) ?? Data()
        if data.count != length {
            throw BridgeError(message: "源文件读取不完整（\(data.count)/\(length) 字节），文件可能已被移动或修改")
        }
        return ["data": data.base64EncodedString()]
    }

    private func getHandle(for token: String, url: URL) throws -> FileHandle {
        if let h = openHandles[token] {
            handleLRU.removeAll { $0 == token }
            handleLRU.append(token)
            return h
        }
        while handleLRU.count >= 16, let oldest = handleLRU.first {
            handleLRU.removeFirst()
            closeHandle(for: oldest)
        }
        let h = try FileHandle(forReadingFrom: url)
        openHandles[token] = h
        handleLRU.append(token)
        return h
    }

    private func closeHandle(for token: String) {
        if let h = openHandles.removeValue(forKey: token) {
            try? h.close()
        }
        handleLRU.removeAll { $0 == token }
    }

    private func releaseAllTokens() {
        for t in tokens.keys { closeHandle(for: t) }
        tokens.removeAll()
        tokenOrder.removeAll()
        openHandles.removeAll()
        handleLRU.removeAll()

        // 仅释放 token 持有的安全作用域引用，不影响正在写入的接收会话
        for (key, count) in tokenScopeUses {
            for _ in 0..<count { releaseScopedByKey(key) }
        }
        tokenScopeUses.removeAll()
    }

    private func acquireTokenScope(_ url: URL) {
        acquireScoped(url)
        let k = standardizedPath(url)
        tokenScopeUses[k, default: 0] += 1
    }

    private func acquireScoped(_ url: URL) {
        let key = standardizedPath(url)
        let cur = scopedCounts[key, default: 0]
        if cur == 0 {
            _ = url.startAccessingSecurityScopedResource()
            scopedURLs[key] = url
        }
        scopedCounts[key] = cur + 1
    }

    private func releaseScoped(_ url: URL) {
        releaseScopedByKey(standardizedPath(url))
    }

    private func releaseScopedByKey(_ key: String) {
        guard let cur = scopedCounts[key], cur > 0 else { return }
        if cur == 1 {
            scopedCounts.removeValue(forKey: key)
            if let u = scopedURLs.removeValue(forKey: key) {
                u.stopAccessingSecurityScopedResource()
            }
        } else {
            scopedCounts[key] = cur - 1
        }
    }

    /* ---------------- 接收文件流式落盘 ---------------- */

    private func defaultReceiveFolder() throws -> URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appendingPathComponent("CrossDrop", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
        }
        return dir
    }

    private func customSaveFolder() -> URL? {
        guard let bm = defaults.data(forKey: "saveBookmark") else { return nil }
        do {
            var isStale = false
            let url = try URL(resolvingBookmarkData: bm, options: [], relativeTo: nil, bookmarkDataIsStale: &isStale)
            if FileManager.default.fileExists(atPath: url.path) { return url }
            return nil
        } catch {
            return nil
        }
    }

    private func recvBegin(_ params: [String: Any]) throws -> [String: Any] {
        let rawName = params["name"] as? String ?? "file"
        let name = sanitizeName(rawName)
        let relRaw = (params["rel"] as? String ?? "").replacingOccurrences(of: "\\", with: "/")
        let parts = relRaw.split(separator: "/").map(String.init).filter { !$0.isEmpty && $0 != "." && $0 != ".." }.prefix(12).map { sanitizeName($0) }
        let sizeNum = params["size"] as? NSNumber ?? 0
        let expected = max(Int64(0), sizeNum.int64Value)

        var scopeURL: URL? = nil
        var rootDir: URL
        if let custom = customSaveFolder() {
            acquireScoped(custom)
            scopeURL = custom
            rootDir = custom
        } else {
            rootDir = try defaultReceiveFolder()
        }

        do {
            var dir = rootDir
            for seg in parts {
                dir = dir.appendingPathComponent(seg, isDirectory: true)
            }
            if !FileManager.default.fileExists(atPath: dir.path) {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
            }
            let partURL = dir.appendingPathComponent(".cd_\(UUID().uuidString.prefix(8)).part", isDirectory: false)
            guard FileManager.default.createFile(atPath: partURL.path, contents: nil, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]) else {
                throw BridgeError(message: "无法创建临时接收文件（目录可能只读或存储空间不足）")
            }
            let handle = try FileHandle(forWritingTo: partURL)
            let sid = "rs\(UUID().uuidString)"
            let session = ReceiveSession(id: sid, dirURL: dir, partURL: partURL, desiredName: name, expected: expected, handle: handle, scopeURL: scopeURL)
            sessions[sid] = session
            return ["sessionId": sid, "path": partURL.path]
        } catch {
            if let sc = scopeURL { releaseScoped(sc) }
            throw error
        }
    }

    private func recvChunk(_ params: [String: Any]) throws -> [String: Any] {
        guard let sid = params["sessionId"] as? String, let s = sessions[sid] else {
            throw BridgeError(message: "接收会话不存在或已关闭")
        }
        let b64 = params["data"] as? String ?? ""
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else {
            throw BridgeError(message: "接收数据解码失败")
        }
        if s.written + Int64(data.count) > s.expected {
            cleanupSession(s, removeTemp: true)
            throw BridgeError(message: "接收数据超过声明大小，已中止并清理临时文件")
        }
        do {
            try s.handle.write(contentsOf: data)
        } catch {
            cleanupSession(s, removeTemp: true)
            throw BridgeError(message: "写入文件失败（存储空间可能不足）：" + error.localizedDescription)
        }
        s.written += Int64(data.count)
        return ["ok": true]
    }

    private func recvEnd(_ params: [String: Any]) throws -> [String: Any] {
        guard let sid = params["sessionId"] as? String, let s = sessions.removeValue(forKey: sid) else {
            throw BridgeError(message: "接收会话不存在或已重复关闭")
        }
        do {
            try s.handle.close()
        } catch {
            try? FileManager.default.removeItem(at: s.partURL)
            if let sc = s.scopeURL { releaseScoped(sc) }
            throw BridgeError(message: "关闭文件句柄失败：" + error.localizedDescription)
        }

        if s.written != s.expected {
            try? FileManager.default.removeItem(at: s.partURL)
            if let sc = s.scopeURL { releaseScoped(sc) }
            throw BridgeError(message: "文件不完整（已写 \(s.written) / 应为 \(s.expected) 字节），已清理临时文件")
        }

        let finalURL = uniqueFileURL(in: s.dirURL, desired: s.desiredName)
        do {
            try FileManager.default.moveItem(at: s.partURL, to: finalURL)
        } catch {
            // 改名失败则保留原 .part 并报告失败，绝不把残缺文件冒充完成
            if let sc = s.scopeURL { releaseScoped(sc) }
            throw BridgeError(message: "落盘改名失败：" + error.localizedDescription)
        }
        if let sc = s.scopeURL { releaseScoped(sc) }
        return ["path": finalURL.path, "ok": true]
    }

    private func recvAbort(_ params: [String: Any]) -> [String: Any] {
        guard let sid = params["sessionId"] as? String, let s = sessions.removeValue(forKey: sid) else {
            return ["ok": true]
        }
        cleanupSession(s, removeTemp: true)
        return ["ok": true]
    }

    private func cleanupSession(_ s: ReceiveSession, removeTemp: Bool) {
        try? s.handle.close()
        if removeTemp { try? FileManager.default.removeItem(at: s.partURL) }
        if let sc = s.scopeURL { releaseScoped(sc) }
    }

    private func uniqueFileURL(in dir: URL, desired: String) -> URL {
        let ns = desired as NSString
        let ext = ns.pathExtension
        let base = ns.deletingPathExtension
        var candidate = dir.appendingPathComponent(desired, isDirectory: false)
        var idx = 1
        while FileManager.default.fileExists(atPath: candidate.path) && idx < 10000 {
            let name = ext.isEmpty ? "\(base) (\(idx))" : "\(base) (\(idx)).\(ext)"
            candidate = dir.appendingPathComponent(name, isDirectory: false)
            idx += 1
        }
        return candidate
    }

    /* ---------------- 打开文件 / 预览与分享 ---------------- */

    private func presentOpenFile(path: String) {
        guard FileManager.default.fileExists(atPath: path) else {
            let ac = UIAlertController(title: "文件不存在", message: "该文件可能已被移动或删除", preferredStyle: .alert)
            ac.addAction(UIAlertAction(title: "好", style: .default))
            topViewController()?.present(ac, animated: true)
            return
        }
        let url = URL(fileURLWithPath: path)
        let av = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let pop = av.popoverPresentationController, let wv = webView {
            pop.sourceView = wv
            pop.sourceRect = CGRect(x: wv.bounds.midX, y: wv.bounds.midY, width: 0, height: 0)
        }
        topViewController()?.present(av, animated: true)
    }

    func closeAll() {
        ioQueue.async {
            let list = Array(self.sessions.values)
            self.sessions.removeAll()
            for s in list { self.cleanupSession(s, removeTemp: true) }
            self.releaseAllTokens()
        }
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = false }
    }

    /* ---------------- WebView 导航与弹窗 ---------------- */

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme else {
            decisionHandler(.cancel)
            return
        }
        if scheme == "about" || url.host == "127.0.0.1" || url.host == "localhost" {
            decisionHandler(.allow)
            return
        }
        if (scheme == "http" || scheme == "https"), navigationAction.targetFrame == nil || navigationAction.navigationType == .linkActivated {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let ac = UIAlertController(title: "CrossDrop", message: message, preferredStyle: .alert)
        ac.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        topViewController()?.present(ac, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let ac = UIAlertController(title: "CrossDrop", message: message, preferredStyle: .alert)
        ac.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        ac.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        topViewController()?.present(ac, animated: true)
    }

    private func topViewController() -> UIViewController? {
        let root: UIViewController? = UIApplication.shared.connectedScenes
            .compactMap { ($0 as? UIWindowScene)?.keyWindow }
            .first?.rootViewController
            ?? UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.windows.first?.rootViewController }.first
        var current = root
        while let presented = current?.presentedViewController {
            current = presented
        }
        return current
    }

    /* ---------------- 工具函数 ---------------- */

    private func standardizedPath(_ url: URL) -> String {
        var p = url.standardizedFileURL.path
        if p.count > 1 && p.hasSuffix("/") { p = String(p.dropLast()) }
        return p
    }

    private func sanitizeName(_ raw: String) -> String {
        var s = raw.replacingOccurrences(of: "[\\\\/:*?\"<>|\\u{0000}-\\u{001f}]", with: "_", options: .regularExpression)
        while s.hasPrefix(".") { s = String(s.dropFirst()) }
        while s.hasSuffix(".") || s.hasSuffix(" ") { s = String(s.dropLast()) }
        if s.isEmpty || s == ".." { s = "file" }
        if s.count > 180 { s = String(s.prefix(170)) + "_cut" }
        return s
    }
}
