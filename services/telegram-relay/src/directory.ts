import type { EnrolledMap } from "./enroll.js";

/**
 * 中转目录：同一组设备可以在几台中转之间切换（比如国内一台、海外一台）。
 * 每台中转在 `state` 帧里带上整份目录、推荐哪台、自己是哪台；设备的「自动」模式跟随推荐，
 * 手动模式固定在用户选的那台。设备只有连在同一台中转上才能互相看到，所以推荐只有一个。
 *
 * 目录来自环境变量（不写进代码仓库）：
 * - `RELAY_DIRECTORY=aliyun|阿里云（上海）|https://a.example.com:8443;racknerd|RackNerd（美国）|https://b.example.com`
 * - `RELAY_DIRECTORY_DEFAULT=aliyun`
 * - `RELAY_PUBLIC_ORIGIN` 与哪条地址相同，哪条就是本机。
 */
export interface RelayDirectoryEntry {
  id: string;
  label: string;
  url: string;
}

export interface RelayDirectory {
  relays: RelayDirectoryEntry[];
  /** 推荐（自动模式下设备应连的）那台的 id。 */
  default: string;
  /** 本机在目录里的 id；不在目录里时为 null。 */
  self: string | null;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function cleanUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** 解析目录配置；格式不对的条目报错，启动时就暴露配置问题。 */
export function parseRelayDirectory(text: string, defaultId: string, publicOrigin: string): RelayDirectory | null {
  const items = text
    .split(";")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (items.length === 0) return null;
  const relays: RelayDirectoryEntry[] = [];
  for (const item of items) {
    const [id = "", label = "", rawUrl = "", ...rest] = item.split("|").map((part) => part.trim());
    const url = cleanUrl(rawUrl);
    if (rest.length > 0 || !ID_RE.test(id) || label === "" || label.length > 40 || url === null) {
      throw new Error(`RELAY_DIRECTORY 条目格式不对：${item}（应为 id|名称|https 地址）`);
    }
    if (relays.some((relay) => relay.id === id)) throw new Error(`RELAY_DIRECTORY 里 id 重复：${id}`);
    relays.push({ id, label, url });
  }
  const chosen = defaultId.trim() || relays[0]!.id;
  if (!relays.some((relay) => relay.id === chosen)) throw new Error(`RELAY_DIRECTORY_DEFAULT=${chosen} 不在目录里`);
  const origin = cleanUrl(publicOrigin);
  const self = relays.find((relay) => relay.url === origin)?.id ?? null;
  return { relays, default: chosen, self };
}

/** 除本机外的中转（入网记录要和它们互相同步）。 */
export function directoryPeers(directory: RelayDirectory | null): RelayDirectoryEntry[] {
  if (!directory || directory.self === null) return [];
  return directory.relays.filter((relay) => relay.id !== directory.self);
}

/**
 * 把对端中转的入网记录并进本机，返回合并后的表与是否有变化。
 * - 本机没有的设备：补上。
 * - 同一令牌：任一边吊销过就算吊销（取较早的吊销时间），不会被对端「复活」。
 * - 令牌不同（重新入网过）：以较晚入网的那条为准。
 */
export function mergeEnrolled(local: EnrolledMap, remote: EnrolledMap): { merged: EnrolledMap; changed: boolean } {
  const merged: EnrolledMap = { ...local };
  let changed = false;
  for (const [deviceId, theirs] of Object.entries(remote)) {
    if (!isEnrolledDevice(theirs)) continue;
    const ours = merged[deviceId];
    if (!ours) {
      merged[deviceId] = { ...theirs };
      changed = true;
      continue;
    }
    if (ours.tokenHash === theirs.tokenHash) {
      if (theirs.revokedAt !== undefined && (ours.revokedAt === undefined || theirs.revokedAt < ours.revokedAt)) {
        merged[deviceId] = { ...ours, revokedAt: theirs.revokedAt };
        changed = true;
      }
      continue;
    }
    if (theirs.createdAt > ours.createdAt) {
      merged[deviceId] = { ...theirs };
      changed = true;
    }
  }
  return { merged, changed };
}

function isEnrolledDevice(value: unknown): value is EnrolledMap[string] {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.name === "string" &&
    typeof record.tokenHash === "string" &&
    /^[0-9a-f]{64}$/.test(record.tokenHash) &&
    typeof record.publicKey === "string" &&
    typeof record.createdAt === "number" &&
    (record.revokedAt === undefined || typeof record.revokedAt === "number")
  );
}
