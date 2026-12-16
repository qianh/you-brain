export const MACOS_CAPTURE_SOURCE_SWIFT = `import CoreImage
import CoreAudio
import ApplicationServices

struct DesktopWindow {
    let id: CGWindowID
    let owner: pid_t
    let frame: CGRect

    static func candidates(in content: SCShareableContent) -> [SCWindow] {
        content.windows.filter { window in
            guard let app = window.owningApplication, app.processID != getpid(), !app.applicationName.isEmpty,
                  window.windowLayer == 0, window.isOnScreen, window.frame.width >= 96, window.frame.height >= 64,
                  let running = NSRunningApplication(processIdentifier: app.processID) else { return false }
            return running.activationPolicy == .regular
        }
    }

    static func list(_ callback: @escaping ([[String: Any]]?) -> Void) {
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, _ in
            DispatchQueue.main.async {
                guard let content else { callback(nil); return }
                callback(candidates(in: content).prefix(120).map { window in
                    let app = window.owningApplication?.applicationName ?? ""
                    let title = window.title ?? ""
                    let name = title.isEmpty || title == app ? app : app + " · " + title
                    return ["id": Int(window.windowID), "name": String(name.prefix(160))]
                })
            }
        }
    }

    func raise() {
        guard let app = NSRunningApplication(processIdentifier: owner) else { return }
        app.activate(options: [])
        guard AXIsProcessTrusted() else { return }
        let root = AXUIElementCreateApplication(owner)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return }
        for window in windows {
            var position: CFTypeRef?
            var size: CFTypeRef?
            var origin = CGPoint.zero
            var extent = CGSize.zero
            guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &position) == .success,
                  AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &size) == .success,
                  let position, let size, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID(),
                  AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent),
                  frame.equalTo(CGRect(origin: origin, size: extent)) else { continue }
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            break
        }
    }

    func currentFrame() -> CGRect? {
        guard let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
              let info = windows.first, info[kCGWindowOwnerPID as String] as? pid_t == owner,
              info[kCGWindowIsOnscreen as String] as? Bool == true,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
        return CGRect(dictionaryRepresentation: bounds)
    }

    func allowsInput(at point: CGPoint?) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == owner,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
        for info in windows {
            guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds) else { continue }
            let layer = info[kCGWindowLayer as String] as? Int ?? 0
            if let point {
                if !rect.contains(point) || (info[kCGWindowAlpha as String] as? Double ?? 1) <= 0 { continue }
            } else if layer != 0 || pid != owner { continue }
            return pid == owner && info[kCGWindowNumber as String] as? CGWindowID == id
        }
        return false
    }
}

final class DisplayMosaic {
    private let context = CIContext(options: [.cacheIntermediates: false])
    private let size: CGSize
    private let frames: [CGRect]
    private let pool: CVPixelBufferPool
    private var images: [Int: CIImage] = [:]
    private var lastRender: UInt64 = 0
    private let interval: UInt64

    static func destination(frame: CGRect, desktop: CGRect, size: CGSize) -> CGRect {
        let sx = size.width / desktop.width
        let sy = size.height / desktop.height
        let left = ((frame.minX - desktop.minX) * sx).rounded()
        let right = ((frame.maxX - desktop.minX) * sx).rounded()
        let bottom = ((desktop.maxY - frame.maxY) * sy).rounded()
        let top = ((desktop.maxY - frame.minY) * sy).rounded()
        return CGRect(x: left, y: bottom, width: right - left, height: top - bottom)
    }

    static func target(x: Double, y: Double, desktop: CGRect, frames: [CGRect]) -> CGPoint? {
        let point = CGPoint(x: desktop.minX + x * max(1, desktop.width - 1), y: desktop.minY + y * max(1, desktop.height - 1))
        return frames.contains(where: { $0.contains(point) }) ? point : nil
    }

    init?(frames: [CGRect], desktop: CGRect, size: CGSize, fps: Int) {
        self.frames = frames.map { Self.destination(frame: $0, desktop: desktop, size: size) }
        self.size = size
        self.interval = 1_000_000_000 / UInt64(max(1, fps))
        let options: [CFString: Any] = [
            kCVPixelBufferWidthKey: Int(size.width), kCVPixelBufferHeightKey: Int(size.height),
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA, kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
        ]
        var created: CVPixelBufferPool?
        guard CVPixelBufferPoolCreate(nil, nil, options as CFDictionary, &created) == kCVReturnSuccess,
              let created else { return nil }
        self.pool = created
    }

    func update(_ buffer: CVPixelBuffer, index: Int) {
        let rect = frames[index]
        let source = CIImage(cvPixelBuffer: buffer)
        let transform = CGAffineTransform(translationX: rect.minX, y: rect.minY)
            .scaledBy(x: rect.width / source.extent.width, y: rect.height / source.extent.height)
        images[index] = source.transformed(by: transform).cropped(to: rect)
    }

    func delay() -> UInt64 {
        let now = DispatchTime.now().uptimeNanoseconds
        return lastRender + interval > now ? lastRender + interval - now : 0
    }

    func render() -> CVPixelBuffer? {
        guard images.count == frames.count else { return nil }
        let bounds = CGRect(origin: .zero, size: size)
        var image = CIImage(color: .black).cropped(to: bounds)
        for index in frames.indices {
            if let part = images[index] { image = part.composited(over: image) }
        }
        var target: CVPixelBuffer?
        let limits = [kCVPixelBufferPoolAllocationThresholdKey: 5] as CFDictionary
        guard CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nil, pool, limits, &target) == kCVReturnSuccess,
              let target else { return nil }
        lastRender = DispatchTime.now().uptimeNanoseconds
        context.render(image, to: target)
        return target
    }
}

enum CaptureAudio {
    static func pcm24(_ input: UnsafeBufferPointer<Float>) -> Data {
        var output = [Int16]()
        output.reserveCapacity(input.count / 2)
        for index in stride(from: 1, to: input.count, by: 2) {
            let value = (input[index - 1] + input[index]) * 0.5
            let clamped = value.isFinite ? min(1, max(-1, value)) : 0
            output.append(Int16(clamped * 32767).littleEndian)
        }
        return output.withUnsafeBytes { Data($0) }
    }

    static func send(_ sample: CMSampleBuffer, emit: (Data) -> Void) {
        guard let description = CMSampleBufferGetFormatDescription(sample),
              let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
              format.mFormatID == kAudioFormatLinearPCM, format.mChannelsPerFrame == 1,
              format.mSampleRate == 48000, format.mBitsPerChannel == 32,
              format.mFormatFlags & kAudioFormatFlagIsFloat != 0 else { return }
        var list = AudioBufferList()
        var block: CMBlockBuffer?
        guard CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample,
            bufferListSizeNeededOut: nil, bufferListOut: &list, bufferListSize: MemoryLayout<AudioBufferList>.size,
            blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0,
            blockBufferOut: &block) == noErr, list.mNumberBuffers == 1, let data = list.mBuffers.mData else { return }
        let count = Int(list.mBuffers.mDataByteSize) / MemoryLayout<Float>.size
        withExtendedLifetime(block) {
            let pcm = pcm24(UnsafeBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: count))
            for start in stride(from: 0, to: pcm.count, by: 960) {
                emit(pcm.subdata(in: start..<min(pcm.count, start + 960)))
            }
        }
    }
}
`;
