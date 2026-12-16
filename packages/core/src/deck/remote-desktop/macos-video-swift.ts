import { MACOS_CAPTURE_SOURCE_SWIFT } from "./macos-source-swift.js";

/**
 * macOS ScreenCaptureKit + VideoToolbox 60fps 零 B 帧硬件编码管线 Swift 源码片段。
 * 保持独立媒体模块，供 `U-Brain Remote Host.app` 编译时组合。
 *
 * 低延迟要点：
 * - 关键帧只在开流、切换、丢包（PLI/FIR）时按需产生，长 GOP 避免每 2 秒一次的大 IDR 突发卡顿；
 * - 编码积压超过 2 帧直接丢弃新帧，永不排队累积延迟；
 * - 码率可在会话中无关键帧地动态调整（弱网自适应）；
 * - 控制端本地渲染光标时光标不进画面，鼠标移动不再触发整帧编码；
 * - 控制端能解 High 档时用 Constrained High（CABAC + 8×8 变换，仍无 B 帧），同码率下文字明显更清晰；
 * - 画面停下后用最后一帧补编几次：低延迟码控对运动帧给的码率偏紧，静止后补编能让文字逐步变清楚。
 */
export const MACOS_VIDEO_PIPELINE_SWIFT = `import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import VideoToolbox
${MACOS_CAPTURE_SOURCE_SWIFT}

struct DisplayDescriptor {
    let id: CGDirectDisplayID
    let name: String
    let width: Int
    let height: Int
    let scaleFactor: Double
    let primary: Bool
    let frame: CGRect

    func toJSON() -> [String: Any] {
        return [
            "id": Int(id),
            "name": name,
            "width": width,
            "height": height,
            "scaleFactor": scaleFactor,
            "primary": primary,
        ]
    }
}

final class HardwareH264Encoder {
    private var session: VTCompressionSession?
    private var width: Int32 = 0
    private var height: Int32 = 0
    private var bitrateBps: Int = 8_500_000
    private var fps: Int = 60
    private var highProfile = false
    private var forceNextKeyframe = true
    private var inFlight = 0
    private let queue = DispatchQueue(label: "app.you-brain.rd.encoder", qos: .userInteractive)
    var onEncodedFrame: ((Bool, UInt64, Data?, Data?, Data) -> Void)?
    /** 诊断计数（累计）：积压跳过、VideoToolbox 丢帧（多为码率上限所致）、编码输出。 */
    private let countersLock = NSLock()
    private var busySkipped = 0
    private var vtDropped = 0
    private var encodedCount = 0

    func counters() -> (busy: Int, dropped: Int, encoded: Int) {
        countersLock.lock()
        defer { countersLock.unlock() }
        return (busySkipped, vtDropped, encodedCount)
    }

    private func bump(_ apply: () -> Void) {
        countersLock.lock()
        apply()
        countersLock.unlock()
    }

    func configure(width: Int32, height: Int32, fps: Int, bitrateBps: Int, highProfile: Bool) {
        queue.sync {
            let evenW = max(64, width & ~1)
            let evenH = max(64, height & ~1)
            if self.session != nil && self.width == evenW && self.height == evenH && self.highProfile == highProfile {
                if self.bitrateBps != bitrateBps || self.fps != fps {
                    self.bitrateBps = bitrateBps
                    self.fps = fps
                    self.applyDynamicRates()
                }
                self.forceNextKeyframe = true
                return
            }
            self.teardownLocked()
            self.width = evenW
            self.height = evenH
            self.fps = fps
            self.bitrateBps = bitrateBps
            self.highProfile = highProfile
            self.createSessionLocked()
        }
    }

    /** 仅调整码率，不重建会话、不强制关键帧。 */
    func setBitrate(_ bps: Int) {
        queue.async {
            let clamped = max(300_000, min(60_000_000, bps))
            guard clamped != self.bitrateBps else { return }
            self.bitrateBps = clamped
            self.applyDynamicRates()
        }
    }

    func requestKeyframe() {
        queue.async {
            self.forceNextKeyframe = true
        }
    }

    func encode(pixelBuffer: CVImageBuffer, pts: CMTime, force: Bool = false) {
        queue.async {
            guard let session = self.session else { return }
            let wantsKeyframe = self.forceNextKeyframe || force
            // 硬件编码器积压时丢弃新帧：宁可少一帧也不让画面延迟累积。关键帧请求不丢。
            if self.inFlight >= 2 && !wantsKeyframe {
                self.bump { self.busySkipped += 1 }
                return
            }
            var frameProps: [CFString: Any]? = nil
            if wantsKeyframe {
                frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue as Any]
                self.forceNextKeyframe = false
            }
            self.inFlight += 1
            var infoFlags = VTEncodeInfoFlags()
            let status = VTCompressionSessionEncodeFrame(
                session,
                imageBuffer: pixelBuffer,
                presentationTimeStamp: pts,
                duration: CMTime(value: 1, timescale: CMTimeScale(max(1, self.fps))),
                frameProperties: frameProps as CFDictionary?,
                infoFlagsOut: &infoFlags
            ) { [weak self] status, flags, sampleBuffer in
                guard let self else { return }
                self.queue.async { self.inFlight = max(0, self.inFlight - 1) }
                guard status == noErr, !flags.contains(.frameDropped), let sampleBuffer, CMSampleBufferDataIsReady(sampleBuffer) else {
                    if status == noErr { self.bump { self.vtDropped += 1 } }
                    return
                }
                self.bump { self.encodedCount += 1 }
                self.handleSampleBuffer(sampleBuffer)
            }
            if status != noErr {
                self.inFlight = max(0, self.inFlight - 1)
                if wantsKeyframe { self.forceNextKeyframe = true }
            }
        }
    }

    func stop() {
        queue.sync {
            self.teardownLocked()
        }
    }

    private func createSessionLocked() {
        let spec: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: kCFBooleanTrue as Any,
            kVTVideoEncoderSpecification_EnableLowLatencyRateControl: kCFBooleanTrue as Any,
        ]
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: width,
            height: height,
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: spec as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &created
        )
        guard status == noErr, let session = created else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        if highProfile {
            // Constrained High：不含 B 帧，与 AllowFrameReordering=false 一致；控制端在 SDP 里声明能解才会启用。
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_ConstrainedHigh_AutoLevel)
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_H264EntropyMode, value: kVTH264EntropyMode_CABAC)
        } else {
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_H264EntropyMode, value: kVTH264EntropyMode_CAVLC)
        }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: 0 as CFNumber)
        // 长 GOP：关键帧由 PLI/FIR、开流与切换按需触发，30 秒兜底一次，避免周期性大 IDR 突发。
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: (fps * 30) as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 30.0 as CFNumber)
        if #available(macOS 12.0, *) {
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, value: kCFBooleanTrue)
        }
        self.session = session
        applyDynamicRates()
        VTCompressionSessionPrepareToEncodeFrames(session)
        forceNextKeyframe = true
        inFlight = 0
    }

    private func applyDynamicRates() {
        guard let session else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrateBps as CFNumber)
        let bytesPerSec = Int(Double(bitrateBps) / 8.0 * 1.15)
        let limits = [bytesPerSec, 1] as CFArray
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
    }

    private func teardownLocked() {
        if let session {
            VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(session)
            self.session = nil
        }
        inFlight = 0
    }

    private func handleSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
        guard let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        let blockStatus = CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        )
        guard blockStatus == kCMBlockBufferNoErr, let basePtr = dataPointer, totalLength > 0 else { return }

        var isKeyframe = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first,
           let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
            isKeyframe = !notSync
        }

        var spsData: Data? = nil
        var ppsData: Data? = nil
        if isKeyframe, let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) {
            var spsPtr: UnsafePointer<UInt8>?
            var spsLen = 0
            var count = 0
            if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 0,
                parameterSetPointerOut: &spsPtr,
                parameterSetSizeOut: &spsLen,
                parameterSetCountOut: &count,
                nalUnitHeaderLengthOut: nil
            ) == noErr, let spsPtr, spsLen > 0 {
                spsData = Data(bytes: spsPtr, count: spsLen)
            }
            var ppsPtr: UnsafePointer<UInt8>?
            var ppsLen = 0
            if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 1,
                parameterSetPointerOut: &ppsPtr,
                parameterSetSizeOut: &ppsLen,
                parameterSetCountOut: nil,
                nalUnitHeaderLengthOut: nil
            ) == noErr, let ppsPtr, ppsLen > 0 {
                ppsData = Data(bytes: ppsPtr, count: ppsLen)
            }
        }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let ptsSeconds = CMTimeGetSeconds(pts)
        let ptsUs: UInt64 = ptsSeconds.isFinite && ptsSeconds >= 0
            ? UInt64(ptsSeconds * 1_000_000.0)
            : UInt64(DispatchTime.now().uptimeNanoseconds / 1_000)

        let avcc = Data(bytes: basePtr, count: totalLength)
        onEncodedFrame?(isKeyframe, ptsUs, spsData, ppsData, avcc)
    }
}

final class ScreenCapturePipeline: NSObject, SCStreamOutput, SCStreamDelegate {
    private let encoder = HardwareH264Encoder()
    private let sampleQueue = DispatchQueue(label: "app.you-brain.rd.capture", qos: .userInteractive)
    private var streams: [SCStream] = []
    private var configs: [SCStreamConfiguration] = []
    private var capturedDisplays: [CGDirectDisplayID] = []
    private var inputs: [SCStream] = []
    private var mosaic: DisplayMosaic?
    private var renderPending = false
    private var serial: Task<Void, Never>?
    private var stopped = false
    private var audioEnabled = false
    private var audioInput: SCStream?
    private var window: DesktopWindow?
    private var windowPaused = false
    private var windowTimer: Timer?
    private var lastDisplayFrames: [CGRect] = []
    private var inputFrame = CGDisplayBounds(CGMainDisplayID())
    private var readyForInput = false
    var privacyActive: (() -> Bool)?
    var onWindow: ((CGWindowID?, Bool) -> Void)?
    var onAudio: ((Data) -> Void)?
    private var activeDisplayId: CGDirectDisplayID = CGMainDisplayID()
    private var maxDimension: Int = 1920
    private var fps: Int = 60
    private var bitrateBps: Int = 8_500_000
    private var highProfile = false
    private var showsCursor = true
    private var latestPixelBuffer: CVPixelBuffer?
    private var lastPts: CMTime = .invalid
    private let bufferLock = NSLock()
    /** 诊断计数（累计）：ScreenCaptureKit 交付的完整帧（画面不变时不交付）。 */
    private var capturedCount = 0
    /**
     * 静止补编：每来一帧新画面代数加一，之前排下的补编作废；画面停下后按这些时刻（毫秒）用最后一帧再编几次。
     * 不限 QP：实测强压 QP 会让 VideoToolbox 的码率上限把随后的运动帧连续丢掉，反而卡顿。
     */
    private var refineGeneration = 0
    private static let refineDelaysMs = [120, 450, 1_000]

    /** 视频管线累计计数，供宿主按时间差换算成每秒帧数。 */
    func counters() -> [String: Int] {
        bufferLock.lock()
        let captured = capturedCount
        bufferLock.unlock()
        let enc = encoder.counters()
        return ["captured": captured, "busy": enc.busy, "dropped": enc.dropped, "encoded": enc.encoded]
    }

    var onEncodedFrame: ((Bool, UInt64, Data?, Data?, Data) -> Void)? {
        didSet { encoder.onEncodedFrame = onEncodedFrame }
    }
    var onError: ((String) -> Void)?

    static func enumerateDisplays() -> [DisplayDescriptor] {
        var count: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &count)
        guard count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        CGGetActiveDisplayList(count, &ids, &count)
        let mainId = CGMainDisplayID()
        let screensById: [CGDirectDisplayID: NSScreen] = Dictionary(
            uniqueKeysWithValues: NSScreen.screens.compactMap { screen in
                guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                    return nil
                }
                return (CGDirectDisplayID(num.uint32Value), screen)
            }
        )
        var displays = ids.prefix(Int(count)).enumerated().map { idx, id in
            let bounds = CGDisplayBounds(id)
            let screen = screensById[id]
            let scale = screen?.backingScaleFactor ?? 2.0
            let name: String
            if #available(macOS 10.15, *), let localized = screen?.localizedName, !localized.isEmpty {
                name = localized
            } else {
                name = id == mainId ? "主显示器" : "显示器 \\(idx + 1)"
            }
            return DisplayDescriptor(
                id: id,
                name: name,
                width: max(1, Int(bounds.width.rounded())),
                height: max(1, Int(bounds.height.rounded())),
                scaleFactor: Double(scale),
                primary: id == mainId,
                frame: bounds
            )
        }
        if displays.count > 1 {
            let area = displays.reduce(CGRect.null) { $0.union($1.frame) }
            displays.append(DisplayDescriptor(id: 0, name: "所有屏幕", width: Int(area.width), height: Int(area.height),
                                              scaleFactor: 1, primary: false, frame: area))
        }
        return displays
    }

    func activeDisplay() -> DisplayDescriptor? {
        let list = Self.enumerateDisplays()
        return list.first(where: { $0.id == activeDisplayId }) ?? list.first
    }

    var isRunning: Bool { !streams.isEmpty }

    func boundsForInput(x: Double?, y: Double?) -> CGRect? {
        guard readyForInput, !windowPaused else { return nil }
        let bounds: CGRect
        if let window {
            guard let frame = window.currentFrame() else { return nil }
            bounds = frame
        } else { bounds = inputFrame }
        var point: CGPoint?
        if let x, let y {
            let frames = window == nil ? lastDisplayFrames : [bounds]
            guard let mapped = DisplayMosaic.target(x: x, y: y, desktop: bounds, frames: frames) else { return nil }
            point = mapped
        }
        if let window, !window.allowsInput(at: point) { return nil }
        return bounds
    }

    private func enqueue(_ job: @escaping @MainActor () async -> Void) {
        let prior = serial
        serial = Task { @MainActor [weak self] in
            await prior?.value
            guard let self, !self.stopped else { return }
            await job()
        }
    }

    private static func filters(for displays: [SCDisplay], content: SCShareableContent, privateScreen: Bool) throws -> [SCContentFilter] {
        let own = content.applications.filter { $0.processID == getpid() }
        if privateScreen && own.isEmpty { throw CaptureError.exclusion }
        return displays.map { display in
            if own.isEmpty { return SCContentFilter(display: display, excludingWindows: []) }
            return SCContentFilter(display: display, excludingApplications: own, exceptingWindows: [])
        }
    }

    func excludeCurtain(_ completion: @escaping (Bool) -> Void) {
        enqueue {
            guard self.readyForInput else { completion(false); return }
            if self.window != nil { completion(true); return }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let displays = self.capturedDisplays.compactMap { id in content.displays.first { $0.displayID == id } }
                guard !displays.isEmpty, displays.count == self.streams.count else { completion(false); return }
                let filters = try Self.filters(for: displays, content: content, privateScreen: true)
                for (stream, filter) in zip(self.streams, filters) { try await stream.updateContentFilter(filter) }
                completion(true)
            } catch { completion(false) }
        }
    }

    func restoreCurtain(_ completion: @escaping (Bool) -> Void) {
        enqueue {
            guard self.window == nil, !self.streams.isEmpty else { completion(true); return }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let displays = self.capturedDisplays.compactMap { id in content.displays.first { $0.displayID == id } }
                guard !displays.isEmpty, displays.count == self.streams.count else { completion(false); return }
                let filters = try Self.filters(for: displays, content: content, privateScreen: false)
                for (stream, filter) in zip(self.streams, filters) { try await stream.updateContentFilter(filter) }
                self.requestKeyframe()
                completion(true)
            } catch { completion(false) }
        }
    }

    func setAudio(_ enabled: Bool, completion: @escaping (Bool) -> Void) {
        enqueue {
            guard #available(macOS 13.0, *), let stream = self.streams.first, let config = self.configs.first else {
                self.audioEnabled = false
                completion(!enabled)
                return
            }
            if !enabled {
                self.audioEnabled = false
                self.sampleQueue.sync { self.audioInput = nil }
            }
            config.capturesAudio = enabled
            do {
                try await stream.updateConfiguration(config)
                self.audioEnabled = enabled
                self.sampleQueue.sync { self.audioInput = enabled ? stream : nil }
                completion(true)
            } catch {
                config.capturesAudio = self.audioEnabled
                completion(false)
            }
        }
    }

    func setBitrate(_ bps: Int) {
        bitrateBps = bps
        encoder.setBitrate(bps)
    }

    /** 切换光标是否画进画面；已开流时在线更新配置，无需重启采集。 */
    func setShowsCursor(_ value: Bool) {
        guard value != showsCursor else { return }
        showsCursor = value
        enqueue {
            for (stream, config) in zip(self.streams, self.configs) {
                config.showsCursor = self.showsCursor
                try? await stream.updateConfiguration(config)
            }
            self.requestKeyframe()
        }
    }

    /** - Parameter highProfile: nil 表示沿用当前编码档。 */
    func startOrUpdate(displayId: CGDirectDisplayID?, maxDimension: Int, fps: Int, bitrateBps: Int, highProfile: Bool? = nil, completion: @escaping (CGDirectDisplayID, [DisplayDescriptor]) -> Void) {
        enqueue {
            self.maxDimension = maxDimension
            self.fps = fps
            self.bitrateBps = bitrateBps
            if let highProfile { self.highProfile = highProfile }
            if !self.windowPaused {
                do { try await self.configure(displayId: displayId, windowId: self.window?.id) }
                catch {
                    if self.window != nil { self.pauseWindow() }
                    else { self.onError?(error.localizedDescription) }
                }
            }
            completion(self.activeDisplayId, Self.enumerateDisplays())
        }
    }

    func selectWindow(_ id: CGWindowID?, completion: @escaping (Bool) -> Void) {
        enqueue {
            if id == nil && self.window == nil { completion(true); return }
            do {
                try await self.configure(displayId: nil, windowId: id)
                self.window?.raise()
                self.onWindow?(id, false)
                completion(true)
            } catch {
                if !self.readyForInput && self.window != nil { self.pauseWindow() }
                completion(false)
            }
        }
    }

    private enum CaptureError: LocalizedError {
        case unavailable, exclusion, mosaic
        var errorDescription: String? {
            switch self {
            case .unavailable: return "当前采集来源不可用"
            case .exclusion: return "未能排除隐私遮罩"
            case .mosaic: return "多屏合成资源不可用"
            }
        }
    }

    private func pauseWindow() {
        guard let window, !windowPaused else { return }
        windowPaused = true
        endStreams()
        onWindow?(window.id, true)
    }

    private func watchWindow() {
        windowTimer?.invalidate()
        guard let window else { return }
        windowTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] timer in
            guard let self, self.readyForInput, self.window?.id == window.id else { return }
            guard let frame = window.currentFrame() else { self.pauseWindow(); return }
            if frame.size != window.frame.size {
                timer.invalidate()
                self.enqueue {
                    guard self.window?.id == window.id && !self.windowPaused else { return }
                    do { try await self.configure(displayId: nil, windowId: window.id) }
                    catch { self.pauseWindow() }
                }
            }
        }
    }

    @MainActor private func configure(displayId: CGDirectDisplayID?, windowId: CGWindowID?) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard !stopped else { throw CaptureError.unavailable }
        let descriptors = Self.enumerateDisplays()
        guard let display = descriptors.first(where: { $0.id == (displayId ?? activeDisplayId) })
                ?? descriptors.first(where: { $0.primary }) ?? descriptors.first else { throw CaptureError.unavailable }
        let displays = descriptors.filter { $0.id != 0 && (display.id == 0 || $0.id == display.id) }
        var selected: DesktopWindow?
        let filters: [SCContentFilter]
        if let windowId {
            guard let source = DesktopWindow.candidates(in: content).first(where: { $0.windowID == windowId }),
                  let owner = source.owningApplication?.processID,
                  window?.id != windowId || window?.owner == owner else { throw CaptureError.unavailable }
            selected = DesktopWindow(id: windowId, owner: owner, frame: source.frame)
            filters = [SCContentFilter(desktopIndependentWindow: source)]
        } else {
            let available = displays.compactMap { desc in content.displays.first { $0.displayID == desc.id } }
            guard available.count == displays.count && !available.isEmpty else { throw CaptureError.unavailable }
            filters = try Self.filters(for: available, content: content, privateScreen: privacyActive?() == true)
        }
        let bounds = selected?.frame ?? display.frame
        let frames = selected.map { [$0.frame] } ?? displays.map { $0.frame }
        let scale = min(selected == nil ? display.scaleFactor : 2, Double(maxDimension) / max(1, bounds.width, bounds.height))
        func dimension(_ value: CGFloat) -> Int { max(64, Int((value * scale).rounded()) & ~1) }
        let width = dimension(bounds.width)
        let height = dimension(bounds.height)
        let layout = frames.count > 1 ? DisplayMosaic(frames: frames, desktop: bounds,
                                                     size: CGSize(width: width, height: height), fps: fps) : nil
        if frames.count > 1 && layout == nil { throw CaptureError.mosaic }
        let sameSource = filters.count == 1 && streams.count == 1 && window?.id == windowId && capturedDisplays == displays.map { $0.id }
        readyForInput = false
        if !sameSource { endStreams() }
        activeDisplayId = display.id
        capturedDisplays = displays.map { $0.id }
        inputFrame = bounds
        lastDisplayFrames = frames
        window = selected
        windowPaused = false
        encoder.configure(width: Int32(width), height: Int32(height), fps: fps, bitrateBps: bitrateBps, highProfile: highProfile)
        let newConfigs = frames.enumerated().map { index, frame in
            let config = SCStreamConfiguration()
            config.width = dimension(frame.width)
            config.height = dimension(frame.height)
            config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, self.fps)))
            config.queueDepth = 3
            config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            config.colorSpaceName = CGColorSpace.sRGB
            config.showsCursor = self.showsCursor
            if #available(macOS 13.0, *) {
                config.capturesAudio = self.audioEnabled && index == 0
                config.sampleRate = 48000
                config.channelCount = 1
                config.excludesCurrentProcessAudio = true
            }
            if #available(macOS 14.0, *), windowId != nil {
                config.ignoreShadowsSingleWindow = true
                config.preservesAspectRatio = false
                config.scalesToFit = true
            }
            return config
        }
        do {
            if !sameSource {
                for (index, filter) in filters.enumerated() {
                    let source = SCStream(filter: filter, configuration: newConfigs[index], delegate: self)
                    try source.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
                    if #available(macOS 13.0, *), index == 0 {
                        try source.addStreamOutput(self, type: .audio, sampleHandlerQueue: sampleQueue)
                    }
                    streams.append(source)
                }
            }
            configs = newConfigs
            sampleQueue.sync {
                self.inputs = self.streams
                self.audioInput = self.audioEnabled ? self.inputs.first : nil
                self.mosaic = layout
                self.renderPending = false
            }
            for (index, source) in streams.enumerated() {
                if sameSource { try await source.updateConfiguration(configs[index]) }
                else { try await source.startCapture() }
                guard !stopped && !windowPaused else { throw CaptureError.unavailable }
            }
            readyForInput = true
            watchWindow()
            requestKeyframe()
        } catch {
            endStreams()
            throw error
        }
    }

    /** 立即输出关键帧：静止画面也能用缓存的最后一帧即时重编，不必等下一次屏幕变化。 */
    func requestKeyframe() {
        if !reencodeLatest(force: true) {
            encoder.requestKeyframe()
        }
    }

    /** 用缓存的最后一帧重编一次（时间戳取当前时钟并保证递增）；没有缓存帧时返回 false。 */
    @discardableResult
    private func reencodeLatest(force: Bool) -> Bool {
        bufferLock.lock()
        guard let cached = latestPixelBuffer else {
            bufferLock.unlock()
            return false
        }
        var nowPts = CMClockGetTime(CMClockGetHostTimeClock())
        if lastPts.isValid && CMTimeCompare(nowPts, lastPts) <= 0 {
            nowPts = CMTimeAdd(lastPts, CMTime(value: 1, timescale: 1_000_000))
        }
        lastPts = nowPts
        bufferLock.unlock()
        encoder.encode(pixelBuffer: cached, pts: nowPts, force: force)
        return true
    }

    /** 在采集队列上调用：新画面到达后重排静止补编。 */
    private func scheduleRefineLocked() {
        refineGeneration &+= 1
        let generation = refineGeneration
        for delay in Self.refineDelaysMs {
            sampleQueue.asyncAfter(deadline: .now() + .milliseconds(delay)) { [weak self] in
                guard let self, !self.inputs.isEmpty, self.refineGeneration == generation else { return }
                self.reencodeLatest(force: false)
            }
        }
    }

    private func endStreams() {
        readyForInput = false
        windowTimer?.invalidate()
        windowTimer = nil
        sampleQueue.sync {
            self.inputs.removeAll()
            self.refineGeneration &+= 1
            self.mosaic = nil
            self.audioInput = nil
            self.renderPending = false
        }
        for current in streams { current.stopCapture { _ in } }
        streams.removeAll()
        configs.removeAll()
        bufferLock.lock()
        latestPixelBuffer = nil
        lastPts = .invalid
        bufferLock.unlock()
        encoder.stop()
    }

    func stop() {
        stopped = true
        endStreams()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        if #available(macOS 13.0, *), outputType == .audio {
            if stream === audioInput, CMSampleBufferDataIsReady(sampleBuffer), let onAudio {
                CaptureAudio.send(sampleBuffer, emit: onAudio)
            }
            return
        }
        guard let index = inputs.firstIndex(where: { $0 === stream }) else { return }
        guard outputType == .screen, CMSampleBufferDataIsReady(sampleBuffer) else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let statusRaw = attachments.first?[.status] as? Int,
           let frameStatus = SCFrameStatus(rawValue: statusRaw),
           frameStatus != .complete {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        if let mosaic {
            mosaic.update(pixelBuffer, index: index)
            if renderPending { return }
            renderPending = true
            sampleQueue.asyncAfter(deadline: .now() + .nanoseconds(Int(mosaic.delay()))) { [weak self] in
                guard let self, self.mosaic === mosaic else { return }
                self.renderPending = false
                if let composite = mosaic.render() {
                    self.encode(composite, timestamp: CMClockGetTime(CMClockGetHostTimeClock()))
                }
            }
        } else {
            encode(pixelBuffer, timestamp: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
        }
    }

    private func encode(_ pixelBuffer: CVPixelBuffer, timestamp: CMTime) {
        var pts = timestamp
        bufferLock.lock()
        if lastPts.isValid && CMTimeCompare(pts, lastPts) <= 0 {
            pts = CMTimeAdd(lastPts, CMTime(value: 1, timescale: 1_000_000))
        }
        latestPixelBuffer = pixelBuffer
        lastPts = pts
        capturedCount += 1
        bufferLock.unlock()
        encoder.encode(pixelBuffer: pixelBuffer, pts: pts)
        scheduleRefineLocked()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async {
            guard self.streams.contains(where: { $0 === stream }) else { return }
            if self.window != nil { self.pauseWindow() }
            else {
                self.endStreams()
                self.onError?(error.localizedDescription)
            }
        }
    }
}
`;
