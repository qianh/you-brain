/**
 * `U-Brain Remote Host.app` 入口与本地双通道 IPC（JSON 控制流 + 二进制 H.264 帧流）。
 */
export const MACOS_REMOTE_HOST_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>UBrainRemoteHost</string>
  <key>CFBundleIdentifier</key><string>app.you-brain.remote-host</string>
  <key>CFBundleName</key><string>U-Brain Remote Host</string>
  <key>CFBundleDisplayName</key><string>U-Brain Remote Host</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
  <key>NSScreenCaptureUsageDescription</key><string>允许同账号已授权设备在指挥台中查看当前 Mac 桌面画面。</string>
</dict></plist>
`;

export const MACOS_REMOTE_HOST_APP_SWIFT = `import AppKit
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import Vision

private func connectLocalSocket(_ path: String) -> Int32 {
    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return -1 }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let utf8 = Array(path.utf8)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
    guard utf8.count < maxLen else { Darwin.close(fd); return -1 }
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: UInt8.self, capacity: maxLen) { dst in
            dst.initialize(repeating: 0, count: maxLen)
            for (i, byte) in utf8.enumerated() { dst[i] = byte }
        }
    }
    let len = socklen_t(MemoryLayout<sockaddr_un>.size)
    let rc = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
            Darwin.connect(fd, sa, len)
        }
    }
    guard rc == 0 else { Darwin.close(fd); return -1 }
    var one: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    return fd
}

private func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    guard fd >= 0 else { return false }
    return data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return true }
        var offset = 0
        while offset < data.count {
            let n = Darwin.write(fd, base.advanced(by: offset), data.count - offset)
            if n <= 0 {
                if errno == EINTR { continue }
                return false
            }
            offset += n
        }
        return true
    }
}

final class RemoteHostAppDelegate: NSObject, NSApplicationDelegate {
    private var ctrlFD: Int32 = -1
    private var videoFD: Int32 = -1
    private let ctrlWriteLock = NSLock()
    private let videoWriteLock = NSLock()
    private let capture = ScreenCapturePipeline()
    private let ui = DesktopUiBridge()
    private let clipboardWatcher = ClipboardWatcher()
    private let cursorMonitor = CursorShapeMonitor()
    private let wakeGuard = DisplayWakeGuard()
    private let curtain = PrivacyCurtain()
    private var stopping = false

    private func onMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread { work() } else { DispatchQueue.main.sync(execute: work) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        guard let cIdx = args.firstIndex(of: "--ctrl"), cIdx + 1 < args.count,
              let vIdx = args.firstIndex(of: "--video"), vIdx + 1 < args.count else {
            NSApplication.shared.terminate(nil)
            return
        }
        ctrlFD = connectLocalSocket(args[cIdx + 1])
        videoFD = connectLocalSocket(args[vIdx + 1])
        guard ctrlFD >= 0, videoFD >= 0 else {
            shutdown()
            return
        }

        capture.onEncodedFrame = { [weak self] keyframe, ptsUs, sps, pps, avcc in
            self?.sendVideoFrame(keyframe: keyframe, ptsUs: ptsUs, sps: sps, pps: pps, avcc: avcc)
        }
        capture.onError = { [weak self] message in
            self?.curtain.hide()
            self?.emitCtrl(["ev": "error", "message": message])
        }
        capture.privacyActive = { [weak self] in self?.curtain.visible == true }
        curtain.onDismiss = { [weak self] in self?.emitCtrl(["ev": "privacy", "enabled": false]) }
        capture.onWindow = { [weak self] windowId, unavailable in
            self?.ui.releaseAll()
            self?.emitCtrl(["ev": "window", "windowId": windowId.map { Int($0) as Any } ?? NSNull(), "unavailable": unavailable])
        }
        capture.onAudio = { [weak self] pcm in
            self?.emitCtrl(["ev": "audio", "pcm": pcm.base64EncodedString()])
        }
        clipboardWatcher.ui = ui
        clipboardWatcher.onChange = { [weak self] payload in
            self?.emitCtrl(payload)
        }
        cursorMonitor.onChange = { [weak self] payload in
            self?.emitCtrl(payload)
        }

        let displays = ScreenCapturePipeline.enumerateDisplays()
        let mainId = CGMainDisplayID()
        let perms = DesktopUiBridge.checkPermissions(prompt: false)
        emitCtrl([
            "ev": "ready",
            "displays": displays.map { $0.toJSON() },
            "activeDisplayId": Int(displays.first(where: { $0.primary })?.id ?? displays.first?.id ?? mainId),
            "permissions": [
                "screenRecording": perms.screenRecording,
                "accessibility": perms.accessibility,
            ],
            "doubleClickMs": Int(NSEvent.doubleClickInterval * 1000),
        ])
        // 启动即抓取一次系统光标缓存给宿主，控制端建连后无需多等一个 RTT 即可启用本地零延迟光标。
        cursorMonitor.resend()

        let fd = ctrlFD
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            var buffer = Data()
            var scratch = [UInt8](repeating: 0, count: 16384)
            while true {
                let n = Darwin.read(fd, &scratch, scratch.count)
                if n <= 0 {
                    if n < 0 && errno == EINTR { continue }
                    DispatchQueue.main.async { self?.shutdown() }
                    return
                }
                buffer.append(contentsOf: scratch[0..<n])
                if buffer.count > 32 * 1024 * 1024 {
                    DispatchQueue.main.async { self?.shutdown() }
                    return
                }
                // 批量解析同一批到达的指令：连续 mm 只保留最新一帧、连续 wh 累加增量，避免网络抖动突发造成 WindowServer CGEvent 排队卡顿。
                var batch: [[String: Any]] = []
                while let nl = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<nl])
                    buffer.removeSubrange(...nl)
                    if line.isEmpty { continue }
                    if let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                        batch.append(obj)
                    }
                }
                guard !batch.isEmpty else { continue }
                var pendingMove: [String: Any]? = nil
                var pendingWheelDx = 0.0
                var pendingWheelDy = 0.0
                var pendingWheelCmd: [String: Any]? = nil
                let flushPending = {
                    if let move = pendingMove {
                        pendingMove = nil
                        self?.handleCommand(move)
                    }
                    if var wh = pendingWheelCmd {
                        pendingWheelCmd = nil
                        wh["dx"] = pendingWheelDx
                        wh["dy"] = pendingWheelDy
                        pendingWheelDx = 0.0
                        pendingWheelDy = 0.0
                        self?.handleCommand(wh)
                    }
                }
                for obj in batch {
                    let op = obj["op"] as? String
                    if op == "mm" {
                        if pendingWheelCmd != nil { flushPending() }
                        pendingMove = obj
                    } else if op == "wh" {
                        if let move = pendingMove {
                            pendingMove = nil
                            self?.handleCommand(move)
                        }
                        pendingWheelDx += (obj["dx"] as? Double) ?? 0.0
                        pendingWheelDy += (obj["dy"] as? Double) ?? 0.0
                        pendingWheelCmd = obj
                    } else {
                        flushPending()
                        self?.handleCommand(obj)
                    }
                }
                flushPending()
            }
        }
    }

    private func emitCtrl(_ payload: [String: Any]) {
        guard let json = try? JSONSerialization.data(withJSONObject: payload) else { return }
        var line = json
        line.append(10)
        ctrlWriteLock.lock()
        let ok = writeAll(ctrlFD, line)
        ctrlWriteLock.unlock()
        if !ok {
            DispatchQueue.main.async { self.shutdown() }
        }
    }

    private func sendVideoFrame(keyframe: Bool, ptsUs: UInt64, sps: Data?, pps: Data?, avcc: Data) {
        let spsData = sps ?? Data()
        let ppsData = pps ?? Data()
        guard spsData.count <= 65535, ppsData.count <= 65535 else { return }
        var header = Data(capacity: 24 + spsData.count + ppsData.count + avcc.count)
        header.append(contentsOf: [0x55, 0x42, 0x52, 0x44]) // "UBRD"
        var flagsBE = UInt32(keyframe ? 1 : 0).bigEndian
        var ptsBE = ptsUs.bigEndian
        var spsLenBE = UInt16(spsData.count).bigEndian
        var ppsLenBE = UInt16(ppsData.count).bigEndian
        var avccLenBE = UInt32(avcc.count).bigEndian
        withUnsafeBytes(of: &flagsBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &ptsBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &spsLenBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &ppsLenBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &avccLenBE) { header.append(contentsOf: $0) }
        header.append(spsData)
        header.append(ppsData)
        header.append(avcc)

        videoWriteLock.lock()
        let ok = writeAll(videoFD, header)
        videoWriteLock.unlock()
        if !ok {
            DispatchQueue.main.async { self.shutdown() }
        }
    }

    private func handleCommand(_ cmd: [String: Any]) {
        guard let op = cmd["op"] as? String else { return }
        if ["mm", "wh", "md", "mu", "kd", "ku", "txt", "release", "lock", "br"].contains(op), !Thread.isMainThread {
            onMain { self.handleCommand(cmd) }
            return
        }
        var currentBounds = CGRect.zero
        if ["mm", "wh", "md", "mu", "kd", "ku", "txt"].contains(op) {
            guard let bounds = capture.boundsForInput(x: cmd["x"] as? Double, y: cmd["y"] as? Double) else {
                if op == "mu" || op == "ku" { ui.releaseAll() }
                return
            }
            currentBounds = bounds
        }
        switch op {
        case "privacy", "audio", "windows.select", "windows.list", "lock":
            let id = cmd["id"] as? String ?? ""
            let enabled = cmd["enabled"] as? Bool == true
            let reply: (Bool) -> Void = { ok in self.emitCtrl(["ev": "reply", "id": id, "ok": ok]) }
            DispatchQueue.main.async {
                guard !self.stopping else { return }
                switch op {
                case "privacy":
                    if !enabled {
                        self.capture.restoreCurtain { ok in
                            guard ok else { reply(false); return }
                            self.curtain.hide()
                            self.emitCtrl(["ev": "privacy", "enabled": false])
                            reply(true)
                        }
                        return
                    }
                    guard self.capture.isRunning, self.curtain.show() else { reply(false); return }
                    self.capture.excludeCurtain { ok in
                        guard ok, self.curtain.visible else { self.curtain.hide(); reply(false); return }
                        self.emitCtrl(["ev": "privacy", "enabled": true])
                        reply(true)
                    }
                case "audio": self.capture.setAudio(enabled, completion: reply)
                case "lock": reply(self.ui.lockScreen())
                case "windows.list":
                    DesktopWindow.list { windows in
                        guard let windows else { reply(false); return }
                        self.emitCtrl(["ev": "reply", "id": id, "windows": windows])
                    }
                case "windows.select":
                    guard cmd["windowId"] is NSNull || cmd["windowId"] is CGWindowID else { reply(false); return }
                    self.capture.selectWindow(cmd["windowId"] as? CGWindowID, completion: reply)
                default: reply(false)
                }
            }
        case "mm":
            guard let x = cmd["x"] as? Double, let y = cmd["y"] as? Double else { return }
            ui.movePointer(normX: x, normY: y, bounds: currentBounds)
        case "wh":
            let dx = (cmd["dx"] as? Double) ?? 0
            let dy = (cmd["dy"] as? Double) ?? 0
            let nx = cmd["x"] as? Double
            let ny = cmd["y"] as? Double
            ui.scrollWheel(dx: dx, dy: dy, normX: nx, normY: ny, bounds: currentBounds)
        case "md", "mu":
            guard let x = cmd["x"] as? Double, let y = cmd["y"] as? Double else { return }
            let b = (cmd["b"] as? Int) ?? 0
            let clicks = (cmd["clicks"] as? Int) ?? 1
            ui.mouseButton(down: op == "md", buttonCode: b, clicks: clicks, normX: x, normY: y, bounds: currentBounds)
        case "kd", "ku":
            guard let keyCode = cmd["keyCode"] as? Int, keyCode >= 0, keyCode <= 255 else { return }
            ui.keyEvent(
                keyCode: UInt16(keyCode),
                down: op == "kd",
                meta: cmd["meta"] as? Bool,
                ctrl: cmd["ctrl"] as? Bool,
                alt: cmd["alt"] as? Bool,
                shift: cmd["shift"] as? Bool,
                repeatKey: (cmd["rep"] as? Bool) ?? false
            )
        case "txt":
            if let text = cmd["text"] as? String {
                // 主线程同步执行：保证与后续按键事件严格有序。
                onMain { self.ui.insertText(text) }
            }
        case "idr":
            capture.requestKeyframe()
        case "vstats":
            var payload: [String: Any] = ["ev": "vstats"]
            for (key, value) in capture.counters() { payload[key] = value }
            emitCtrl(payload)
        case "br":
            if let bps = cmd["bps"] as? Int, bps > 0 {
                capture.setBitrate(bps)
            }
        case "opts":
            let showCursor = (cmd["showCursor"] as? Bool) ?? true
            let cursorShape = (cmd["cursorShape"] as? Bool) ?? false
            let clipWatch = (cmd["clipboardWatch"] as? Bool) ?? false
            onMain {
                self.capture.setShowsCursor(showCursor)
                if cursorShape { self.cursorMonitor.start() } else { self.cursorMonitor.stop() }
                if clipWatch { self.clipboardWatcher.start() } else { self.clipboardWatcher.stop() }
            }
        case "cursor.get":
            onMain { self.cursorMonitor.resend() }
        case "apps.list":
            guard let id = cmd["id"] as? String else { return }
            var running: [URL] = []
            onMain {
                running = NSWorkspace.shared.runningApplications
                    .filter { $0.activationPolicy == .regular }.compactMap { $0.bundleURL }
            }
            let snapshot = running
            DispatchQueue.global(qos: .userInitiated).async {
                self.emitCtrl(["ev": "apps", "id": id, "apps": DesktopAppLauncher.list(running: snapshot)])
            }
        case "apps.open":
            guard let id = cmd["id"] as? String, let path = cmd["path"] as? String else { return }
            DispatchQueue.main.async {
                guard !self.stopping else { return }
                DesktopAppLauncher.open(path: path) { ok in
                    self.emitCtrl(["ev": "apps", "id": id, "ok": ok])
                }
            }
        case "cb.get":
            var text = ""
            var image: (Int, Int)? = nil
            onMain {
                text = self.ui.readClipboard()
                if text.isEmpty { image = DesktopUiBridge.clipboardImageInfo() }
            }
            var payload: [String: Any] = ["ev": "cb", "text": text]
            if let (w, h) = image { payload["image"] = ["w": w, "h": h] }
            emitCtrl(payload)
        case "cb.img.get":
            let reqId = (cmd["id"] as? String) ?? ""
            var png: Data? = nil
            onMain { png = self.ui.readClipboardImagePng() }
            emitCtrl(["ev": "cbimg", "id": reqId, "png": png?.base64EncodedString() ?? ""])
        case "cb.set":
            // 同步写入：控制端紧随其后的 ⌘V 必须读到新内容。
            if let text = cmd["text"] as? String {
                onMain { self.ui.writeClipboard(text) }
            }
        case "cb.img":
            if let b64 = cmd["png"] as? String, let data = Data(base64Encoded: b64) {
                onMain { self.ui.writeClipboardImage(data) }
            }
        case "perm":
            let prompt = (cmd["prompt"] as? Bool) ?? true
            DispatchQueue.main.async {
                let perms = DesktopUiBridge.checkPermissions(prompt: prompt)
                let displays = ScreenCapturePipeline.enumerateDisplays()
                let activeId = self.capture.activeDisplay()?.id ?? displays.first?.id ?? CGMainDisplayID()
                self.emitCtrl([
                    "ev": "state",
                    "displays": displays.map { $0.toJSON() },
                    "activeDisplayId": Int(activeId),
                    "permissions": [
                        "screenRecording": perms.screenRecording,
                        "accessibility": perms.accessibility,
                    ],
                ])
            }
        case "configure":
            let displayIdNum = cmd["displayId"] as? Int
            let maxDimension = (cmd["maxDimension"] as? Int) ?? 1920
            let fps = (cmd["fps"] as? Int) ?? 60
            let bitrateBps = (cmd["bitrateBps"] as? Int) ?? 8_500_000
            let h264High = cmd["h264High"] as? Bool
            let prompt = (cmd["prompt"] as? Bool) ?? false
            DispatchQueue.main.async {
                self.wakeGuard.engage()
                let perms = DesktopUiBridge.checkPermissions(prompt: prompt)
                let reqDisplay = displayIdNum.flatMap { CGDirectDisplayID(exactly: $0) }
                self.capture.startOrUpdate(
                    displayId: reqDisplay,
                    maxDimension: maxDimension,
                    fps: fps,
                    bitrateBps: bitrateBps,
                    highProfile: h264High
                ) { activeId, displays in
                    let refreshedPerms = DesktopUiBridge.checkPermissions(prompt: false)
                    self.emitCtrl([
                        "ev": "state",
                        "displays": displays.map { $0.toJSON() },
                        "activeDisplayId": Int(activeId),
                        "permissions": [
                            "screenRecording": perms.screenRecording || refreshedPerms.screenRecording,
                            "accessibility": perms.accessibility || refreshedPerms.accessibility,
                        ],
                        "doubleClickMs": Int(NSEvent.doubleClickInterval * 1000),
                    ])
                }
            }
        case "release":
            ui.releaseAll()
        case "stop":
            DispatchQueue.main.async { self.shutdown() }
        default:
            break
        }
    }

    func shutdown() {
        guard !stopping else { return }
        stopping = true
        curtain.hide()
        ui.releaseAll()
        clipboardWatcher.stop()
        cursorMonitor.stop()
        wakeGuard.release()
        capture.stop()
        ctrlWriteLock.lock()
        if ctrlFD >= 0 { Darwin.close(ctrlFD); ctrlFD = -1 }
        ctrlWriteLock.unlock()
        videoWriteLock.lock()
        if videoFD >= 0 { Darwin.close(videoFD); videoFD = -1 }
        videoWriteLock.unlock()
        NSApplication.shared.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        curtain.hide()
        ui.releaseAll()
        wakeGuard.release()
        capture.stop()
    }
}

if CommandLine.arguments.contains("--lock-only") {
    exit(DesktopUiBridge().lockScreen() ? 0 : 1)
}

if CommandLine.arguments.contains("--ocr") {
    let limit = 16 * 1024 * 1024
    var png = Data()
    while png.count <= limit {
        let chunk = FileHandle.standardInput.readData(ofLength: min(65_536, limit + 1 - png.count))
        if chunk.isEmpty { break }
        png.append(chunk)
    }
    guard png.count <= limit, png.starts(with: [137,80,78,71,13,10,26,10]),
          let source = CGImageSourceCreateWithData(png as CFData, nil), CGImageSourceGetCount(source) == 1,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int, width > 0,
          let height = properties[kCGImagePropertyPixelHeight] as? Int, height > 0,
          width <= 16_000_000 / height, let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { exit(1) }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.usesLanguageCorrection = false
    do {
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        let lines = request.results?.compactMap { $0.topCandidates(1).first?.string } ?? []
        let result = Data(lines.joined(separator: "\\n").utf8)
        exit(writeAll(STDOUT_FILENO, result) ? 0 : 1)
    } catch { exit(1) }
}

if CommandLine.arguments.contains("--thumbnail") {
    guard #available(macOS 14.0, *), CGPreflightScreenCaptureAccess(), CGDisplayIsAsleep(CGMainDisplayID()) == 0 else { exit(1) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 6) { exit(1) }
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, _ in
        guard let display = content?.displays.first(where: { $0.displayID == CGMainDisplayID() }) else { exit(1) }
        let scale = min(1, 480.0 / Double(max(1, display.width, display.height)))
        let config = SCStreamConfiguration()
        config.width = max(1, Int(Double(display.width) * scale))
        config.height = max(1, Int(Double(display.height) * scale))
        config.showsCursor = false
        let filter = SCContentFilter(display: display, excludingWindows: [])
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
            guard let image, let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { exit(1) }
            exit(writeAll(STDOUT_FILENO, data) ? 0 : 1)
        }
    }
    dispatchMain()
}

let app = NSApplication.shared
let delegate = RemoteHostAppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
`;
