import { maskServerAddress } from "./parser.js";
import type { ProxyConnectionView, ProxyDelayResult, ProxyGroupDelayResult, ProxyGroupView } from "./types.js";

export interface ClashApiOptions {
  port: number;
  secret?: string;
  timeoutMs?: number;
}

const DEFAULT_TEST_URL = "https://www.gstatic.com/generate_204";

export class ClashApiClient {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly timeoutMs: number;

  constructor(options: ClashApiOptions) {
    this.baseUrl = `http://127.0.0.1:${options.port}`;
    this.secret = options.secret ?? "";
    this.timeoutMs = options.timeoutMs ?? 4_000;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.secret) h.Authorization = `Bearer ${this.secret}`;
    return h;
  }

  private async requestJson<T>(path: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Clash API ${path} HTTP ${res.status}: ${text.slice(0, 160)}`);
      }
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async version(): Promise<{ version: string } | null> {
    try {
      const data = await this.requestJson<{ version?: string }>("/version", {}, 1_500);
      return data?.version ? { version: data.version } : null;
    } catch {
      return null;
    }
  }

  async groups(): Promise<ProxyGroupView[]> {
    const data = await this.requestJson<{
      proxies?: Record<
        string,
        {
          name?: string;
          type?: string;
          now?: string;
          all?: string[];
          history?: Array<{ delay?: number }>;
        }
      >;
    }>("/proxies");
    const proxies = data.proxies ?? {};
    const delayByName = new Map<string, number | null>();
    for (const [name, entry] of Object.entries(proxies)) {
      const history = Array.isArray(entry.history) ? entry.history : [];
      const last = history[history.length - 1];
      delayByName.set(name, typeof last?.delay === "number" && last.delay > 0 ? last.delay : null);
    }

    const groups: ProxyGroupView[] = [];
    for (const [name, entry] of Object.entries(proxies)) {
      if (!Array.isArray(entry.all) || entry.all.length === 0) continue;
      if (name === "GLOBAL" && proxies.proxy) continue;
      const delays: Record<string, number | null> = {};
      for (const member of entry.all) {
        delays[member] = delayByName.get(member) ?? null;
      }
      groups.push({
        name: entry.name || name,
        type: entry.type || "Selector",
        now: entry.now || entry.all[0] || "",
        all: entry.all,
        delays,
      });
    }

    // Put "proxy" first, then "auto", then the rest
    groups.sort((a, b) => {
      const rank = (n: string) => (n === "proxy" ? 0 : n === "auto" ? 1 : 2);
      return rank(a.name) - rank(b.name) || a.name.localeCompare(b.name);
    });
    return groups;
  }

  async selectProxy(group: string, name: string): Promise<void> {
    await this.requestJson<void>(`/proxies/${encodeURIComponent(group)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  }

  async testDelay(name: string, url = DEFAULT_TEST_URL, timeoutMs = 5_000): Promise<ProxyDelayResult> {
    try {
      const qs = new URLSearchParams({ url, timeout: String(timeoutMs) });
      const data = await this.requestJson<{ delay?: number }>(
        `/proxies/${encodeURIComponent(name)}/delay?${qs.toString()}`,
        {},
        timeoutMs + 1_500,
      );
      return {
        name,
        delay: typeof data.delay === "number" && data.delay > 0 ? data.delay : null,
      };
    } catch (err) {
      return {
        name,
        delay: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async testGroupDelay(group: string, url = DEFAULT_TEST_URL, timeoutMs = 5_000): Promise<ProxyGroupDelayResult> {
    try {
      const qs = new URLSearchParams({ url, timeout: String(timeoutMs) });
      const data = await this.requestJson<Record<string, number>>(
        `/group/${encodeURIComponent(group)}/delay?${qs.toString()}`,
        {},
        timeoutMs + 3_000,
      );
      const delays: Record<string, number | null> = {};
      for (const [k, v] of Object.entries(data ?? {})) {
        delays[k] = typeof v === "number" && v > 0 ? v : null;
      }
      return { group, delays };
    } catch {
      // Fallback: probe members individually with small concurrency
      const allGroups = await this.groups();
      const target = allGroups.find((g) => g.name === group);
      const delays: Record<string, number | null> = {};
      if (!target) return { group, delays };
      await Promise.all(
        target.all.map(async (member) => {
          const res = await this.testDelay(member, url, timeoutMs);
          delays[member] = res.delay;
        }),
      );
      return { group, delays };
    }
  }

  async connections(): Promise<ProxyConnectionView[]> {
    const data = await this.requestJson<{
      connections?: Array<{
        id?: string;
        upload?: number;
        download?: number;
        start?: string;
        chains?: string[];
        rule?: string;
        rulePayload?: string;
        metadata?: {
          network?: string;
          host?: string;
          destinationIP?: string;
          destinationPort?: string;
        };
      }>;
    }>("/connections");
    const list = Array.isArray(data.connections) ? data.connections : [];
    return list.slice(0, 200).map((c) => {
      const m = c.metadata ?? {};
      return {
        id: c.id ?? "",
        network: (m.network ?? "").toLowerCase(),
        host: m.host ?? "",
        destinationIP: maskServerAddress(m.destinationIP),
        destinationPort: String(m.destinationPort ?? ""),
        chains: Array.isArray(c.chains) ? c.chains : [],
        rule: (c.rule ?? "").replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, "$1.$2.x.$4"),
        rulePayload: (c.rulePayload ?? "").replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, "$1.$2.x.$4"),
        upload: typeof c.upload === "number" ? c.upload : 0,
        download: typeof c.download === "number" ? c.download : 0,
        start: c.start ?? "",
      };
    });
  }

  async closeConnection(id: string): Promise<void> {
    await this.requestJson<void>(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async closeAllConnections(): Promise<void> {
    await this.requestJson<void>("/connections", { method: "DELETE" });
  }
}
