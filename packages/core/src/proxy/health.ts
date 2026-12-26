import type { ClashApiClient } from "./clash-api.js";
import { reachableUrls, directUrls, type Run } from "./tun.js";
import type { ProxyHealth } from "./types.js";

const google = "https://www.google.com/generate_204";
const x = "https://x.com/robots.txt";
const cooldownMs = 5 * 60_000;
const batchSize = 4;
type Controller = Pick<ClashApiClient, "groups" | "testDelay" | "selectProxy">;

async function selection(client: Controller) {
  const groups = await client.groups();
  const primary = groups.find((group) => group.name === "proxy");
  if (!primary?.now) throw new Error("无法确认代理出口");
  const auto = groups.find((group) => group.name === "auto");
  const node = primary.now === "auto" ? auto?.now : primary.now;
  if (!node) throw new Error("自动选择尚未就绪");
  return { selected: primary.now, node, members: primary.all };
}

// A successful curl alone may have taken a direct rule. The controller's
// per-node test explicitly sends a request through the named outbound.
async function delay(client: Controller, node: string): Promise<number | null> {
  const first = await client.testDelay(node, google, 3_000);
  if (first.delay !== null) return first.delay;
  return (await client.testDelay(node, x, 3_000)).delay;
}

async function probe(client: Controller, run: Run, node: string) {
  const proxy = node !== "direct";
  const [reachable, latency] = await Promise.all([
    reachableUrls(run, proxy ? [...directUrls, google, x] : directUrls),
    proxy ? delay(client, node) : null,
  ]);
  return {
    direct: directUrls.some((url) => reachable.includes(url)),
    google: proxy ? reachable.includes(google) : null,
    x: proxy ? reachable.includes(x) : null,
    nodeOk: proxy ? latency !== null : null,
  };
}

export function healthy(result: Pick<ProxyHealth, "direct" | "nodeOk" | "google" | "x">): boolean {
  return result.direct && (result.nodeOk === null || (result.nodeOk && Boolean(result.google || result.x)));
}

export class TunHealth {
  private failures = 0;
  private previous = "";
  private readonly cooldown = new Map<string, number>();
  private lastSwitch: ProxyHealth["lastSwitch"] = null;
  snapshot: ProxyHealth | null = null;

  constructor(private readonly now = Date.now) {}

  async check(client: Controller, run: Run, owns: () => Promise<boolean>): Promise<ProxyHealth> {
    const { selected, node, members } = await selection(client);
    const current = async (expected: string) => {
      const now = await selection(client);
      if (now.selected !== expected || !(await owns())) throw new Error("代理状态已改变");
    };
    if (node !== this.previous) this.failures = 0;
    this.previous = node;
    const result = await probe(client, run, node);
    // Leave the built-in urltest group in control when the user picked auto.
    this.failures = result.direct && result.nodeOk === false && selected !== "auto" ? this.failures + 1 : 0;
    const record = (sample: typeof result, active: string) => {
      this.snapshot = {
        ...sample, node: active, checkedAt: this.now(), failures: this.failures,
        lastSwitch: this.lastSwitch, cooling: [...this.cooldown.keys()],
      };
      return this.snapshot;
    };

    const score = async (name: string) => {
      const ms = await delay(client, name);
      if (ms === null) this.cooldown.set(name, this.now() + cooldownMs);
      else this.cooldown.delete(name);
      return { name, ms };
    };
    if (this.failures < 2) {
      // Re-test expired nodes without moving traffic off a working node.
      if (healthy(result) && result.nodeOk) {
        const due = [...this.cooldown].filter(([name, until]) => members.includes(name) && until <= this.now());
        await Promise.all(due.slice(0, batchSize).map(([name]) => score(name)));
      }
      return record(result, node);
    }
    await current(selected);
    // Limit fan-out for large subscriptions. Failed batches are skipped next round.
    const candidates = members.filter((name) => name !== "auto" && name !== "direct" && name !== node
      && (this.cooldown.get(name) ?? 0) <= this.now()).slice(0, batchSize);
    const scored = await Promise.all(candidates.map(score));
    const best = scored.filter((s) => s.ms !== null).sort((a, b) => a.ms! - b.ms!)[0];
    if (!best) return record(result, node);
    await current(selected);
    await client.selectProxy("proxy", best.name);
    let verified = false;
    try {
      const next = await probe(client, run, best.name);
      await current(best.name);
      if (healthy(next)) {
        verified = true;
        this.cooldown.set(node, this.now() + cooldownMs);
        this.lastSwitch = { from: node, to: best.name, at: this.now() };
        this.failures = 0;
        this.previous = best.name;
        return record(next, best.name);
      }
    } finally {
      if (!verified) {
        this.cooldown.set(best.name, this.now() + cooldownMs);
        await current(best.name);
        await client.selectProxy("proxy", selected);
      }
    }
    return record(result, node);
  }
}
