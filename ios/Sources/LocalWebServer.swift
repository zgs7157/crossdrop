import Foundation
import Darwin

/// 仅绑定 127.0.0.1 的轻量静态资源服务器，给 WebView 提供 http://127.0.0.1 安全上下文并兼容 ws:// 自建中继
final class LocalWebServer {
    private var listenFd: Int32 = -1
    private var port: Int = 0
    private var running = false
    private let acceptQueue = DispatchQueue(label: "crossdrop.localweb.accept", qos: .userInitiated)

    func start() -> Int {
        listenFd = socket(AF_INET, SOCK_STREAM, 0)
        guard listenFd >= 0 else { return 0 }

        var yes: Int32 = 1
        setsockopt(listenFd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(listenFd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(0).bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bound = withUnsafePointer(to: &addr) { p -> Int32 in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(listenFd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, Darwin.listen(listenFd, 32) == 0 else {
            close(listenFd)
            listenFd = -1
            return 0
        }

        var actual = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        withUnsafeMutablePointer(to: &actual) { p in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                getsockname(listenFd, sa, &len)
            }
        }
        port = Int(UInt16(bigEndian: actual.sin_port))
        running = true
        acceptQueue.async { [weak self] in self?.acceptLoop() }
        return port
    }

    private func acceptLoop() {
        while running {
            let fd = accept(listenFd, nil, nil)
            if fd < 0 {
                if !running { return }
                continue
            }
            var one: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            var tv = timeval(tv_sec: 10, tv_usec: 0)
            setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.serve(fd)
            }
        }
    }

    private func serve(_ fd: Int32) {
        defer { close(fd) }
        var headerData = Data()
        var buf = [UInt8](repeating: 0, count: 1024)
        while headerData.count < 32768 {
            let n = buf.withUnsafeMutableBytes { raw in recv(fd, raw.baseAddress, raw.count, 0) }
            if n <= 0 { return }
            headerData.append(contentsOf: buf[0..<n])
            if let s = String(data: headerData, encoding: .utf8), s.contains("\r\n\r\n") { break }
        }
        guard let headerText = String(data: headerData, encoding: .utf8),
              let firstLine = headerText.components(separatedBy: "\r\n").first else { return }
        let parts = firstLine.split(separator: " ").map(String.init)
        guard parts.count >= 2, parts[0].uppercased() == "GET" else {
            writeResponse(fd, status: 405, mime: "text/plain", body: Data("Method Not Allowed".utf8))
            return
        }
        let rawTarget = parts[1].split(separator: "?").first.map(String.init) ?? "/"
        var decoded = rawTarget.removingPercentEncoding ?? rawTarget
        if decoded.isEmpty || decoded == "/" { decoded = "/index.html" }
        let cleanPath = String(decoded.dropFirst(decoded.hasPrefix("/") ? 1 : 0))
            .replacingOccurrences(of: "\\", with: "/")
        if cleanPath.contains("..") || cleanPath.isEmpty {
            writeResponse(fd, status: 403, mime: "text/plain", body: Data("Forbidden".utf8))
            return
        }

        if let body = loadAsset(cleanPath) {
            writeResponse(fd, status: 200, mime: mimeType(for: cleanPath), body: body)
        } else {
            writeResponse(fd, status: 404, mime: "text/plain", body: Data("Not Found".utf8))
        }
    }

    private func loadAsset(_ relativePath: String) -> Data? {
        // 1. 文件夹引用（保留 web/ 目录结构）
        if let resUrl = Bundle.main.resourceURL {
            let fileUrl = resUrl.appendingPathComponent("web", isDirectory: true).appendingPathComponent(relativePath)
            if let data = try? Data(contentsOf: fileUrl) { return data }
        }
        // 2. 兼容平坦资源目录
        if let path = Bundle.main.path(forResource: relativePath, ofType: nil, subdirectory: "web") {
            return try? Data(contentsOf: URL(fileURLWithPath: path))
        }
        if !relativePath.contains("/") {
            let ns = relativePath as NSString
            let base = ns.deletingPathExtension
            let ext = ns.pathExtension
            if let path = Bundle.main.path(forResource: base, ofType: ext.isEmpty ? nil : ext) {
                return try? Data(contentsOf: URL(fileURLWithPath: path))
            }
        }
        return nil
    }

    private func writeResponse(_ fd: Int32, status: Int, mime: String, body: Data) {
        let reason = [200: "OK", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed"][status] ?? "Error"
        let head = "HTTP/1.1 \(status) \(reason)\r\nContent-Type: \(mime)\r\nContent-Length: \(body.count)\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
        sendData(fd, Data(head.utf8))
        sendData(fd, body)
    }

    private func sendData(_ fd: Int32, _ data: Data) {
        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var sent = 0
            while sent < data.count {
                let n = Darwin.send(fd, base.advanced(by: sent), data.count - sent, 0)
                if n <= 0 { break }
                sent += n
            }
        }
    }

    private func mimeType(for path: String) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "png": return "image/png"
        case "svg": return "image/svg+xml"
        case "ico": return "image/x-icon"
        default: return "application/octet-stream"
        }
    }

    func stop() {
        running = false
        if listenFd >= 0 {
            close(listenFd)
            listenFd = -1
        }
    }
}
