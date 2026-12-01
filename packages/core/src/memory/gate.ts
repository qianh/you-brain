import { MEMORY_EVENTS_FEATURE, type DeviceRecord } from "@you-brain/protocol";

/** Devices not seen for this long are not waited for: a retired laptop must not hold memory back. */
export const MEMORY_GATE_ACTIVE_DAYS = 30;

export interface MemoryGate {
  open: boolean;
  /** Active devices that do not declare the feature yet, by display name. */
  waitingFor: string[];
}

/**
 * Whether `memory.*` events may be written (docs/记忆系统设计.md 第 13 节). A device older
 * than the feature skips those lines for good and never reads them back, so they wait until
 * every real device seen in the last 30 days declares `memory-events-v1`. Virtual devices
 * (bots) do not read the event log and are not waited for.
 */
export function memoryGate(devices: readonly DeviceRecord[], nowMs: number): MemoryGate {
  const cutoff = nowMs - MEMORY_GATE_ACTIVE_DAYS * 24 * 60 * 60_000;
  const waitingFor = devices
    .filter((device) => device.kind !== "virtual")
    .filter((device) => {
      const seen = Date.parse(device.lastSeenAt);
      return Number.isNaN(seen) || seen >= cutoff;
    })
    .filter((device) => !(device.features ?? []).includes(MEMORY_EVENTS_FEATURE))
    .map((device) => device.displayName);
  return { open: waitingFor.length === 0 && devices.length > 0, waitingFor };
}

export function memoryGateMessage(gate: MemoryGate): string {
  return gate.open
    ? "所有设备都已支持记忆事件"
    : `还有设备没升级到支持记忆的版本：${gate.waitingFor.join("、") || "（没有设备记录）"}。升级后才能写入记忆，以免旧设备永久漏掉`;
}
