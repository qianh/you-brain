import Foundation
import IOKit.ps

final class PowerGuard {
    private var lastDisableSleep: Bool?
    private let dryRun: Bool

    init(dryRun: Bool) {
        self.dryRun = dryRun
    }

    func isOnACPower() -> Bool {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue() else {
            return false
        }
        guard let source = IOPSGetProvidingPowerSourceType(info)?.takeRetainedValue() as String? else {
            return false
        }
        return source == kIOPMACPowerKey
    }

    func sync() {
        let onAC = isOnACPower()
        if lastDisableSleep == onAC {
            return
        }
        lastDisableSleep = onAC
        let value = onAC ? "1" : "0"
        if dryRun {
            fputs("dry-run: power=\(onAC ? "AC" : "Battery") -> pmset -a disablesleep \(value)\n", stdout)
            fflush(stdout)
            return
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
        process.arguments = ["-a", "disablesleep", value]
        do {
            try process.run()
            process.waitUntilExit()
            if process.terminationStatus != 0 {
                lastDisableSleep = nil
                fputs("pmset exited with status \(process.terminationStatus)\n", stderr)
            }
        } catch {
            lastDisableSleep = nil
            fputs("failed to run pmset: \(error)\n", stderr)
        }
    }
}

let args = Set(CommandLine.arguments.dropFirst())
let dryRun = args.contains("--dry-run")
let once = args.contains("--once")

let guardInstance = PowerGuard(dryRun: dryRun)
guardInstance.sync()

if once {
    exit(0)
}

let context = Unmanaged.passUnretained(guardInstance).toOpaque()
let callback: IOPowerSourceCallbackType = { rawContext in
    guard let rawContext else { return }
    let instance = Unmanaged<PowerGuard>.fromOpaque(rawContext).takeUnretainedValue()
    instance.sync()
}

guard let source = IOPSNotificationCreateRunLoopSource(callback, context)?.takeRetainedValue() else {
    fputs("failed to register IOKit power source runloop source\n", stderr)
    exit(1)
}

CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .defaultMode)
CFRunLoopRun()
