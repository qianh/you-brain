import { chmod, mkdir, readFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "../domain/atomic.js";

const DEFAULT_TIMEOUT_MS = 4_000;
const MAX_URL_LENGTH = 2_048;
const MAX_WEBHOOKS = 32;

const PRIVATE_IP_BLOCKS = (() => {
  const list = new BlockList();
  // IPv4 保留/私网/回环/链路本地/CGNAT
  list.addSubnet("0.0.0.0", 8, "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("100.64.0.0", 10, "ipv4");
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.0.0.0", 24, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addSubnet("198.18.0.0", 15, "ipv4");
  list.addSubnet("224.0.0.0", 4, "ipv4");
  list.addSubnet("240.0.0.0", 4, "ipv4");
  // IPv6 保留/回环/ULA/链路本地/站点本地/NAT64
  list.addAddress("::", "ipv6");
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  list.addSubnet("fec0::", 10, "ipv6");
  list.addSubnet("64:ff9b::", 96, "ipv6");
  list.addSubnet("ff00::", 8, "ipv6");
  return list;
})();

export interface CloudWebhookEntry {
  /** "default" 表示默认总控入口（如 A-Du · 数字分身）；其他值为专岗名。 */
  target: string;
  url: string;
  bearerKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface CloudWebhookSummary {
  target: string;
  host: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteCloudWakeResult {
  method: "webhook";
  target: string;
  ok: boolean;
  status?: number;
  at: string;
  error?: string;
}

interface PersistedWebhooks {
  version: 1;
  entries: CloudWebhookEntry[];
}

export interface RemoteWebhookDispatcherOptions {
  dataDir: string;
  now?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** 仅单测允许回环 HTTP，生产环境始终禁止。 */
  allowLoopbackForTests?: boolean;
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function extractMappedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase().replace(/^\[|\]$/gu, "");
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(lower);
  if (dotted?.[1]) return dotted[1];
  // WHATWG URL 会把 ::ffff:127.0.0.1 规范为 ::ffff:7f00:1（十六进制两段）
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(lower);
  if (hex?.[1] && hex[2]) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return PRIVATE_IP_BLOCKS.check(ip, "ipv4");
  if (kind === 6) {
    if (PRIVATE_IP_BLOCKS.check(ip, "ipv6")) return true;
    const mapped = extractMappedIpv4(ip);
    if (mapped && PRIVATE_IP_BLOCKS.check(mapped, "ipv4")) return true;
  }
  return false;
}

export function validateWebhookUrl(rawUrl: string, options?: { allowLoopbackForTests?: boolean }): URL {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed.length > MAX_URL_LENGTH) {
    throw new Error("Webhook URL 不能为空且长度不得超过 2048 字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Webhook URL 格式无效");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Webhook URL 禁止包含内嵌用户名或密码");
  }
  const host = parsed.hostname.toLowerCase();
  const unbracketed = host.replace(/^\[|\]$/gu, "");
  if (options?.allowLoopbackForTests && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    if (unbracketed === "127.0.0.1" || unbracketed === "localhost" || unbracketed === "::1") {
      return parsed;
    }
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Webhook URL 必须使用 https://");
  }
  if (
    unbracketed === "localhost" ||
    unbracketed.endsWith(".localhost") ||
    unbracketed.endsWith(".local") ||
    unbracketed.endsWith(".internal")
  ) {
    throw new Error("Webhook URL 不允许指向本机或内网域名");
  }
  if (isBlockedIp(unbracketed)) {
    throw new Error("Webhook URL 不允许指向私网、回环或保留 IP 地址");
  }
  return parsed;
}

function validateBearerKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length < 8 || trimmed.length > 2_048) {
    throw new Error("Webhook 密钥长度无效（需 8~2048 字符）");
  }
  if (/[\r\n]/u.test(trimmed)) {
    throw new Error("Webhook 密钥不能包含换行符");
  }
  return trimmed;
}

function normalizeTarget(raw?: string): string {
  const clean = raw?.trim() ?? "";
  if (clean === "" || clean.toLowerCase() === "default") return "default";
  return clean.slice(0, 120);
}

/**
 * VPS 侧 Grok Bot 云端 Webhook 唤醒器：
 * 凭据以 0600 权限保存在 `<dataDir>/remote-mcp/webhooks.json`，仅由 VPS 在任务入队/追问时
 * 向 Grok Bot 自动化 Webhook 发送 `Authorization: Bearer <key>` 唤醒通知，实现完全脱离 Mac 的纯云端秒级触发。
 */
export class RemoteWebhookDispatcher {
  readonly #filePath: string;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #allowLoopbackForTests: boolean;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: RemoteWebhookDispatcherOptions) {
    this.#filePath = join(options.dataDir, "remote-mcp", "webhooks.json");
    this.#now = options.now ?? Date.now;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#allowLoopbackForTests = options.allowLoopbackForTests === true;
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #read(): Promise<PersistedWebhooks> {
    let raw: string;
    try {
      raw = await readFile(this.#filePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return { version: 1, entries: [] };
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedWebhooks>;
    return {
      version: 1,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    };
  }

  async #write(state: PersistedWebhooks): Promise<void> {
    state.entries = state.entries.slice(0, MAX_WEBHOOKS);
    await mkdir(dirname(this.#filePath), { recursive: true });
    await writeFileAtomic(this.#filePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.#filePath, 0o600);
  }

  async set(input: { target?: string; url: string; bearerKey: string }): Promise<CloudWebhookSummary> {
    const target = normalizeTarget(input.target);
    const parsed = validateWebhookUrl(input.url, { allowLoopbackForTests: this.#allowLoopbackForTests });
    const bearerKey = validateBearerKey(input.bearerKey);

    return this.#enqueue(async () => {
      const state = await this.#read();
      const nowIso = new Date(this.#now()).toISOString();
      const lower = target.toLowerCase();
      const existing = state.entries.find((item) => item.target.toLowerCase() === lower);
      if (existing) {
        existing.target = target;
        existing.url = parsed.toString();
        existing.bearerKey = bearerKey;
        existing.updatedAt = nowIso;
      } else {
        state.entries.push({
          target,
          url: parsed.toString(),
          bearerKey,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      await this.#write(state);
      return {
        target,
        host: parsed.host,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
    });
  }

  async list(): Promise<CloudWebhookSummary[]> {
    const state = await this.#read();
    return state.entries.map((entry) => {
      let host = "(invalid)";
      try {
        host = new URL(entry.url).host;
      } catch {
        // ignore
      }
      return {
        target: entry.target,
        host,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
    });
  }

  async remove(target: string): Promise<number> {
    const clean = target.trim();
    if (clean === "") return 0;
    return this.#enqueue(async () => {
      const state = await this.#read();
      const before = state.entries.length;
      if (clean.toLowerCase() === "all") {
        state.entries = [];
      } else {
        const lower = normalizeTarget(clean).toLowerCase();
        state.entries = state.entries.filter((item) => item.target.toLowerCase() !== lower);
      }
      const removed = before - state.entries.length;
      if (removed > 0) await this.#write(state);
      return removed;
    });
  }

  async #resolve(agentHint?: string): Promise<CloudWebhookEntry | null> {
    const state = await this.#read().catch(() => ({ version: 1 as const, entries: [] }));
    if (state.entries.length === 0) return null;
    const hint = agentHint?.trim().toLowerCase() ?? "";
    if (hint !== "") {
      // 仅做大小写不敏感精确匹配，避免短专岗名误路由到其他专岗 Webhook；未命中统一回落 default。
      const exact = state.entries.find((item) => item.target !== "default" && item.target.toLowerCase() === hint);
      if (exact) return exact;
    }
    return state.entries.find((item) => item.target === "default") ?? null;
  }

  async triggerTask(input: {
    event: "ubrain.task.created" | "ubrain.task.followup";
    taskId: string;
    title: string;
    priority: string;
    agentHint?: string;
    followupMessage?: string;
  }): Promise<RemoteCloudWakeResult | null> {
    const entry = await this.#resolve(input.agentHint);
    if (!entry) return null;

    const hintSuffix = input.agentHint ? `（目标专岗：${input.agentHint}）` : "";
    const message =
      input.event === "ubrain.task.created"
        ? `请调用 U-Brain MCP 的 ubrain_task_claim(task_id="${input.taskId}") 认领并执行任务「${input.title}」${hintSuffix}，完成后调用 ubrain_task_complete 回传结果。`
        : `任务 ${input.taskId}「${input.title}」收到新的用户回复/追问，请调用 ubrain_task_claim(task_id="${input.taskId}") 读取最新追问并继续推进，完成后调用 ubrain_task_complete。`;

    return this.#send(entry, {
      event: input.event,
      task_id: input.taskId,
      title: input.title,
      priority: input.priority,
      ...(input.agentHint ? { agent_hint: input.agentHint } : {}),
      ...(input.followupMessage ? { followup: input.followupMessage.slice(0, 1_000) } : {}),
      message,
      sent_at: new Date(this.#now()).toISOString(),
    });
  }

  async test(agentHint?: string): Promise<RemoteCloudWakeResult> {
    const entry = await this.#resolve(agentHint);
    if (!entry) {
      throw new Error(
        agentHint
          ? `未找到匹配「${agentHint}」或 default 的云端 Webhook，请先运行 you-brain mcp-auth webhook set 配置`
          : "尚未配置云端 Webhook，请先运行 you-brain mcp-auth webhook set --url <url> 配置",
      );
    }
    return this.#send(entry, {
      event: "ubrain.webhook.test",
      message: "U-Brain 云端 Webhook 连通性测试（无需执行任务，直接确认收到即可）。",
      sent_at: new Date(this.#now()).toISOString(),
    });
  }

  async #send(entry: CloudWebhookEntry, payload: Record<string, unknown>): Promise<RemoteCloudWakeResult> {
    const at = new Date(this.#now()).toISOString();
    try {
      validateWebhookUrl(entry.url, { allowLoopbackForTests: this.#allowLoopbackForTests });
      const response = await this.#fetch(entry.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${entry.bearerKey}`,
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (response.ok) {
        console.info(`remote-mcp: cloud webhook wake ok (target=${entry.target}, status=${response.status})`);
        return { method: "webhook", target: entry.target, ok: true, status: response.status, at };
      }
      const errText = `HTTP ${response.status}`;
      console.warn(`remote-mcp: cloud webhook wake failed (target=${entry.target}, ${errText})`);
      return { method: "webhook", target: entry.target, ok: false, status: response.status, at, error: errText };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`remote-mcp: cloud webhook wake error (target=${entry.target}): ${msg}`);
      return { method: "webhook", target: entry.target, ok: false, at, error: msg.slice(0, 200) };
    }
  }
}
