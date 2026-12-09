import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "../domain/atomic.js";
import type { DispatchSender } from "./policy.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dedupeMembers(value: unknown): DispatchSender[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, DispatchSender>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.deviceId !== "string" || item.deviceId === "") continue;
    if (typeof item.name !== "string" || typeof item.publicKey !== "string" || item.publicKey === "") continue;
    byId.set(item.deviceId, { deviceId: item.deviceId, name: item.name, publicKey: item.publicKey });
  }
  return [...byId.values()];
}

/**
 * 云盘 `you-brain/relay/members` 的本地持久化缓存，按账号键隔离。
 * 当 Drive 暂时不可达、授权失效或重启后尚未拉到云盘时，同账号已入网设备仍可正常验签互连。
 */
export class RelayMembersCache {
  readonly #file: string;

  constructor(dataDir: string) {
    this.#file = join(dataDir, "dispatch", "relay-members.json");
  }

  async read(accountKey: string): Promise<DispatchSender[] | null> {
    const key = accountKey.trim();
    if (key === "") return null;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      if (!isRecord(parsed) || parsed.accountKey !== key) return null;
      return dedupeMembers(parsed.members);
    } catch {
      return null;
    }
  }

  async write(accountKey: string, members: readonly DispatchSender[]): Promise<void> {
    const key = accountKey.trim();
    if (key === "") return;
    const payload = { accountKey: key, members: dedupeMembers(members) };
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFileAtomic(this.#file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.#file, 0o600);
  }

  async clear(): Promise<void> {
    await rm(this.#file, { force: true }).catch(() => undefined);
  }
}
