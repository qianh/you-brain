import { MACOS_CAPTURE_SOURCE_SWIFT } from "../../src/deck/remote-desktop/macos-source-swift.js";

const source = `import AppKit
import CoreMedia
import ScreenCaptureKit
${MACOS_CAPTURE_SOURCE_SWIFT}
let left = CGRect(x: -1920, y: -540, width: 1920, height: 1080)
let right = CGRect(x: 0, y: 0, width: 1920, height: 1080)
let desktop = left.union(right)
let size = CGSize(width: 1920, height: 810)
precondition(DisplayMosaic.destination(frame: left, desktop: desktop, size: size) == CGRect(x: 0, y: 270, width: 960, height: 540))
precondition(DisplayMosaic.destination(frame: right, desktop: desktop, size: size) == CGRect(x: 960, y: 0, width: 960, height: 540))
precondition(DisplayMosaic.target(x: 0.75, y: 0.01, desktop: desktop, frames: [left, right]) == nil)
precondition(DisplayMosaic.target(x: 0, y: 0, desktop: desktop, frames: [left, right]) == left.origin)
precondition(DisplayMosaic.target(x: 1, y: 1, desktop: desktop, frames: [left, right]) == CGPoint(x: 1919, y: 1079))
let samples: [Float] = [-2, -2, 1, 1, -1, 1, .nan, .infinity, 0.5]
let pcm = samples.withUnsafeBufferPointer { CaptureAudio.pcm24($0) }
precondition(Array(pcm) == [1, 128, 255, 127, 0, 0, 0, 0])
print("ok")`;

const result = Bun.spawnSync(["xcrun", "swift", "-swift-version", "5", "-"], { stdin: Buffer.from(source) });
if (!result.success || result.stdout.toString().trim() !== "ok") {
  throw new Error(`Swift ${result.signalCode ?? result.exitCode}: ${result.stderr.toString()}`);
}
console.log("macOS 多屏布局、输入空白区和 PCM 转换检查通过");
