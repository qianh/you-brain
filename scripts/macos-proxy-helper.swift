import Foundation
import Darwin

// Lightweight root helper for U-Brain built-in sing-box TUN mode (macOS).
// Listens on a restricted Unix domain socket, verifies peer UID via getpeereid,
// validates binary & config paths, runs `sing-box check`, manages sing-box lifecycle,
// and saves/restores macOS DNS servers so `hijack-dns` intercepts queries cleanly.

struct HelperConfig {
    let socketPath: String
    let allowedUid: uid_t
    let allowedConfigRoot: String
    let dnsBackupPath: String
}

func parseArgs() -> HelperConfig {
    var socketPath = "/var/run/you-brain-proxy-helper.sock"
    var allowedUid: uid_t = 501
    var allowedConfigRoot = "/Users"
    let args = CommandLine.arguments
    var i = 1
    while i < args.count {
        switch args[i] {
        case "--socket":
            if i + 1 < args.count { socketPath = args[i + 1]; i += 1 }
        case "--uid":
            if i + 1 < args.count, let v = UInt32(args[i + 1]) { allowedUid = v; i += 1 }
        case "--config-root":
            if i + 1 < args.count { allowedConfigRoot = args[i + 1]; i += 1 }
        default:
            break
        }
        i += 1
    }
    let resolvedRoot = realpathString(allowedConfigRoot) ?? allowedConfigRoot
    return HelperConfig(
        socketPath: socketPath,
        allowedUid: allowedUid,
        allowedConfigRoot: resolvedRoot,
        dnsBackupPath: "/var/run/you-brain-proxy-dns-backup.json"
    )
}

func realpathString(_ path: String) -> String? {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX))
    guard realpath(path, &buf) != nil else { return nil }
    return String(cString: buf)
}

func runSync(_ executable: String, _ args: [String], timeoutSec: Double = 8.0) -> (Int32, String, String) {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: executable)
    proc.arguments = args
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = errPipe
    do {
        try proc.run()
    } catch {
        return (-1, "", error.localizedDescription)
    }
    let deadline = Date().addingTimeInterval(timeoutSec)
    while proc.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
    }
    if proc.isRunning {
        proc.terminate()
        return (-1, "", "command timed out")
    }
    let outStr = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let errStr = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    return (proc.terminationStatus, outStr, errStr)
}

final class DnsManager {
    private let backupPath: String
    private(set) var isManaged: Bool = false

    init(backupPath: String) {
        self.backupPath = backupPath
        restoreIfBackupExists()
    }

    private func listActiveServices() -> [String] {
        let (code, out, _) = runSync("/usr/sbin/networksetup", ["-listallnetworkservices"])
        guard code == 0 else { return [] }
        return out
            .split(separator: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && !$0.hasPrefix("An asterisk") && !$0.hasPrefix("*") }
            .filter { svc in
                let lower = svc.lowercased()
                return lower.contains("wi-fi") || lower.contains("ethernet") || lower.contains("lan") || lower.contains("usb") || lower.contains("thunderbolt")
            }
    }

    func applyTunDns() {
        if isManaged { return }
        let services = listActiveServices()
        if services.isEmpty { return }

        var backup: [String: [String]] = [:]
        for svc in services {
            let (code, out, _) = runSync("/usr/sbin/networksetup", ["-getdnsservers", svc])
            guard code == 0 else { continue }
            let trimmed = out.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.contains("There aren't any DNS Servers") || trimmed.isEmpty {
                backup[svc] = []
            } else {
                backup[svc] = trimmed
                    .split(separator: "\n")
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
            }
        }

        if let data = try? JSONSerialization.data(withJSONObject: backup, options: [.prettyPrinted]) {
            try? data.write(to: URL(fileURLWithPath: backupPath), options: .atomic)
        }

        // Point primary service DNS to 223.5.5.5 (outside LAN subnet so sing-box TUN auto_route + hijack-dns intercepts it)
        for svc in backup.keys {
            _ = runSync("/usr/sbin/networksetup", ["-setdnsservers", svc, "223.5.5.5"])
        }
        isManaged = true
    }

    func restoreIfBackupExists() {
        let url = URL(fileURLWithPath: backupPath)
        guard let data = try? Data(contentsOf: url),
              let backup = try? JSONSerialization.jsonObject(with: data) as? [String: [String]] else {
            isManaged = false
            return
        }
        for (svc, servers) in backup {
            if servers.isEmpty {
                _ = runSync("/usr/sbin/networksetup", ["-setdnsservers", svc, "Empty"])
            } else {
                _ = runSync("/usr/sbin/networksetup", ["-setdnsservers", svc] + servers)
            }
        }
        try? FileManager.default.removeItem(at: url)
        isManaged = false
    }
}

final class ProxySupervisor {
    let config: HelperConfig
    let dns: DnsManager
    private let lock = NSLock()
    private var proc: Process?
    private var currentConfigPath: String?
    private var logHandle: FileHandle?

    init(config: HelperConfig) {
        self.config = config
        self.dns = DnsManager(backupPath: config.dnsBackupPath)
    }

    private func validateBinaryPath(_ path: String) -> String? {
        guard let resolved = realpathString(path) else { return nil }
        let fileName = URL(fileURLWithPath: resolved).lastPathComponent
        guard fileName == "sing-box" else { return nil }
        let allowedPrefixes = [
            "/Applications/U-Brain.app/Contents/MacOS/",
            "/Applications/U-Brain.app/Contents/Resources/bin/",
            "/opt/homebrew/bin/",
            "/opt/homebrew/Cellar/sing-box/",
            "/usr/local/bin/",
            "/usr/local/Cellar/sing-box/",
            "/usr/local/libexec/",
        ]
        guard allowedPrefixes.contains(where: { resolved.hasPrefix($0) }) else { return nil }
        guard FileManager.default.isExecutableFile(atPath: resolved) else { return nil }
        return resolved
    }

    private func validateConfigPath(_ path: String) -> String? {
        guard let resolved = realpathString(path) else { return nil }
        let rootPrefix = config.allowedConfigRoot.hasSuffix("/")
            ? config.allowedConfigRoot
            : config.allowedConfigRoot + "/"
        guard resolved.hasPrefix(rootPrefix) && resolved.hasSuffix(".json") else { return nil }
        return resolved
    }

    func statusDict() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let running = proc?.isRunning ?? false
        var dict: [String: Any] = [
            "ok": true,
            "running": running,
            "dnsManaged": dns.isManaged,
        ]
        if running, let pid = proc?.processIdentifier {
            dict["pid"] = Int(pid)
        } else {
            dict["pid"] = NSNull()
        }
        dict["configPath"] = running ? (currentConfigPath ?? NSNull()) : NSNull()
        return dict
    }

    func stop() -> [String: Any] {
        lock.lock()
        let existing = proc
        proc = nil
        currentConfigPath = nil
        lock.unlock()

        if let p = existing, p.isRunning {
            p.terminate()
            let deadline = Date().addingTimeInterval(3.0)
            while p.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if p.isRunning {
                kill(p.processIdentifier, SIGKILL)
            }
        }
        dns.restoreIfBackupExists()
        return statusDict()
    }

    func start(binaryPath: String, configPath: String, manageDns: Bool) -> [String: Any] {
        guard let validBin = validateBinaryPath(binaryPath) else {
            return ["ok": false, "error": "disallowed sing-box binary path"]
        }
        guard let validCfg = validateConfigPath(configPath) else {
            return ["ok": false, "error": "disallowed config path"]
        }

        let (checkCode, checkOut, checkErr) = runSync(validBin, ["check", "-c", validCfg], timeoutSec: 10.0)
        if checkCode != 0 {
            let detail = (checkErr.isEmpty ? checkOut : checkErr).trimmingCharacters(in: .whitespacesAndNewlines)
            return ["ok": false, "error": "sing-box check failed: \(String(detail.prefix(240)))"]
        }

        _ = stop()

        let child = Process()
        child.executableURL = URL(fileURLWithPath: validBin)
        child.arguments = ["run", "-c", validCfg]
        // sing-box logs to stderr at info level; an unread pipe fills its 64KB
        // buffer in under a minute and then blocks sing-box mid-write, freezing
        // the engine while its TUN routes stay up (total network blackout).
        // Send both streams to a fresh log file instead.
        let logPath = "/var/log/you-brain-singbox.log"
        FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o644])
        let logFile = FileHandle(forWritingAtPath: logPath)
        try? logFile?.truncate(atOffset: 0)
        logHandle = logFile
        child.standardOutput = logFile ?? FileHandle.nullDevice
        child.standardError = logFile ?? FileHandle.nullDevice

        child.terminationHandler = { [weak self] finished in
            guard let self = self else { return }
            self.lock.lock()
            let isCurrent = (self.proc === finished)
            if isCurrent {
                self.proc = nil
                self.currentConfigPath = nil
            }
            self.lock.unlock()
            if isCurrent {
                self.dns.restoreIfBackupExists()
            }
        }

        do {
            try child.run()
        } catch {
            return ["ok": false, "error": "failed to launch sing-box: \(error.localizedDescription)"]
        }

        lock.lock()
        self.proc = child
        self.currentConfigPath = validCfg
        lock.unlock()

        // Wait briefly to catch immediate startup crash
        Thread.sleep(forTimeInterval: 0.4)
        if !child.isRunning {
            let errText = (try? String(contentsOfFile: logPath, encoding: .utf8)) ?? ""
            _ = stop()
            return ["ok": false, "error": "sing-box exited early (\(child.terminationStatus)): \(String(errText.prefix(240)))"]
        }

        if manageDns {
            dns.applyTunDns()
        }
        return statusDict()
    }

    func handleRequest(_ req: [String: Any]) -> [String: Any] {
        guard let action = req["action"] as? String else {
            return ["ok": false, "error": "missing action"]
        }
        switch action {
        case "ping", "status":
            return statusDict()
        case "stop":
            return stop()
        case "start", "reload":
            guard let bin = req["binaryPath"] as? String,
                  let cfg = req["configPath"] as? String else {
                return ["ok": false, "error": "missing binaryPath or configPath"]
            }
            let manageDns = (req["manageDns"] as? Bool) ?? true
            return start(binaryPath: bin, configPath: cfg, manageDns: manageDns)
        default:
            return ["ok": false, "error": "unknown action: \(action)"]
        }
    }
}

func sendJson(fd: Int32, dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict),
          var str = String(data: data, encoding: .utf8) else {
        return
    }
    str.append("\n")
    _ = str.withCString { ptr in
        write(fd, ptr, strlen(ptr))
    }
}

func readLine(fd: Int32, maxBytes: Int = 16384) -> String? {
    var buf = [UInt8]()
    var ch: UInt8 = 0
    while buf.count < maxBytes {
        let n = read(fd, &ch, 1)
        if n <= 0 { break }
        if ch == 10 { break }
        buf.append(ch)
    }
    guard !buf.isEmpty else { return nil }
    return String(bytes: buf, encoding: .utf8)
}

let cfg = parseArgs()
let supervisor = ProxySupervisor(config: cfg)

var keepRunning = true
signal(SIGPIPE, SIG_IGN)
let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
sigTermSource.setEventHandler {
    keepRunning = false
    _ = supervisor.stop()
    unlink(cfg.socketPath)
    exit(0)
}
sigTermSource.resume()
signal(SIGTERM, SIG_IGN)

let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
sigIntSource.setEventHandler {
    keepRunning = false
    _ = supervisor.stop()
    unlink(cfg.socketPath)
    exit(0)
}
sigIntSource.resume()
signal(SIGINT, SIG_IGN)

// Bind Unix domain socket
unlink(cfg.socketPath)
let serverFd = socket(AF_UNIX, SOCK_STREAM, 0)
guard serverFd >= 0 else {
    fputs("socket() failed\n", stderr)
    exit(1)
}

var addr = sockaddr_un()
addr.sun_family = sa_family_t(AF_UNIX)
let pathBytes = Array(cfg.socketPath.utf8CString)
guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
    fputs("socket path too long\n", stderr)
    exit(1)
}
withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
    ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
        for i in 0..<pathBytes.count { dst[i] = pathBytes[i] }
    }
}

let bindRes = withUnsafePointer(to: &addr) { ptr in
    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        bind(serverFd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
}
guard bindRes == 0 else {
    fputs("bind() failed: \(errno)\n", stderr)
    exit(1)
}

// Restrict socket ownership to owner UID + root (0660) so only owner or root can connect
chown(cfg.socketPath, cfg.allowedUid, 0)
chmod(cfg.socketPath, 0o660)

guard listen(serverFd, 16) == 0 else {
    fputs("listen() failed: \(errno)\n", stderr)
    exit(1)
}

fputs("you-brain-proxy-helper listening on \(cfg.socketPath) (uid=\(cfg.allowedUid))\n", stderr)

while keepRunning {
    let clientFd = accept(serverFd, nil, nil)
    if clientFd < 0 { continue }

    var peerUid: uid_t = 0
    var peerGid: gid_t = 0
    if getpeereid(clientFd, &peerUid, &peerGid) != 0 || (peerUid != 0 && peerUid != cfg.allowedUid) {
        sendJson(fd: clientFd, dict: ["ok": false, "error": "unauthorized peer uid"])
        close(clientFd)
        continue
    }

    var tv = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(clientFd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

    if let line = readLine(fd: clientFd),
       let data = line.data(using: .utf8),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        let resp = supervisor.handleRequest(obj)
        sendJson(fd: clientFd, dict: resp)
    } else {
        sendJson(fd: clientFd, dict: ["ok": false, "error": "invalid json request"])
    }
    close(clientFd)
}

_ = supervisor.stop()
unlink(cfg.socketPath)
