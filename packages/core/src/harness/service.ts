import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DispatchSender } from "../dispatch/policy.js";
import { AlmaRuntime } from "./alma.js";
import { almaOwnerId } from "./alma-data.js";
import {
  IntegrationSchema,
  MissionError,
  type IntegrationRequest,
  type MissionHttpPort,
  type MissionOptions,
  type MissionPorts,
  type PhoneAccess,
} from "./types.js";

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

class PhoneGrantStore {
  readonly #db: Database;

  constructor(dataDir: string) {
    const folder = join(dataDir, "missions");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(join(folder, "missions.sqlite"), { create: true });
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS mission_phones (
        owner TEXT NOT NULL, id TEXT NOT NULL, grant_json TEXT NOT NULL, PRIMARY KEY(owner, id)
      );
    `);
  }

  phones(owner: string): PhoneAccess[] {
    return this.#db
      .query<{ grant_json: string }, [string]>("SELECT grant_json FROM mission_phones WHERE owner=?")
      .all(owner)
      .map((row) => {
        const parsed = JSON.parse(row.grant_json) as PhoneAccess;
        return {
          id: parsed.id,
          name: parsed.name,
          enabled: parsed.enabled === true,
          ...(parsed.alma ? { alma: true } : {}),
        };
      });
  }

  setPhone(owner: string, grant: PhoneAccess): void {
    if (grant.enabled) {
      this.#db
        .query("INSERT OR REPLACE INTO mission_phones VALUES (?, ?, ?)")
        .run(owner, grant.id, JSON.stringify(grant));
    } else {
      this.#db.query("DELETE FROM mission_phones WHERE owner=? AND id=?").run(owner, grant.id);
    }
  }

  close(): void {
    this.#db.close();
  }
}

/**
 * Manages the bundled official Alma runtime, model sync, and per-phone Alma authorization.
 */
export class AlmaService implements MissionHttpPort {
  readonly #store: PhoneGrantStore;
  readonly #alma: AlmaRuntime;
  readonly #pendingPhones = new Map<string, PhoneAccess & { owner: string }>();
  readonly #rawOwner: () => string;
  readonly #now: () => number;
  #closed = false;

  constructor(private readonly ports: MissionPorts) {
    this.#store = new PhoneGrantStore(ports.dataDir);
    this.#rawOwner = ports.owner ?? (() => "local");
    this.#now = ports.now ?? Date.now;
    this.#alma = new AlmaRuntime(
      ports.dataDir,
      () => this.#owner(),
      ports.almaRoot ?? AlmaRuntime.locate(),
      ports,
    );
  }

  #owner(): string {
    return almaOwnerId(this.#rawOwner());
  }

  #phones(): PhoneAccess[] {
    const owner = this.#owner();
    const result = this.#store.phones(owner);
    for (const [id, { owner: account, ...request }] of this.#pendingPhones) {
      if (this.#now() >= (request.expires ?? 0) || account !== owner) {
        this.#pendingPhones.delete(id);
      } else {
        result.push(request);
      }
    }
    return result;
  }

  phoneAccess(sender: { deviceId: string; name: string; publicKey: string }, request = false): PhoneAccess | undefined {
    const owner = this.#owner();
    const id = createHash("sha256")
      .update(JSON.stringify([owner, sender.deviceId, sender.publicKey]))
      .digest("hex");
    const phones = this.#phones();
    const existing = phones.find((p) => p.id === id);
    if (existing || !request) return existing;
    if (phones.length >= 20) throw new MissionError("待授权手机过多，请先在电脑上处理");
    const entry: PhoneAccess = {
      name: sender.name.slice(0, 80),
      id,
      enabled: false,
      expires: this.#now() + 300_000,
    };
    this.#pendingPhones.set(id, { owner, ...entry });
    return entry;
  }

  async openAlma(native = false): Promise<string> {
    if (this.#closed) throw new MissionError("服务已关闭");
    return this.#alma.open(native);
  }

  async refreshAlmaModels(): Promise<void> {
    if (this.#closed) return;
    await this.#alma.refreshModels().catch(() => {});
  }

  async phoneAlma(sender: { deviceId: string; publicKey: string; name: string }) {
    const enabled = () => {
      if (this.#closed) return false;
      const grant = this.phoneAccess(sender);
      return grant?.enabled === true && grant.alma === true;
    };
    if (!enabled()) throw new MissionError("请在电脑的 Alma 手机授权中开启这台手机的权限");
    const origin = await this.openAlma();
    if (!enabled()) throw new MissionError("手机授权已变化");
    return { origin, authorized: enabled };
  }

  options(): MissionOptions {
    if (this.#closed) throw new MissionError("服务已关闭");
    return {
      capabilities: { alma: this.#alma.available },
      phones: this.#phones(),
    };
  }

  integrations(input: IntegrationRequest): Record<string, never> {
    const parsed = IntegrationSchema.parse(input);
    const current = this.#phones().find((p) => p.id === parsed.id);
    if (!current) throw new MissionError("手机申请已失效，请重新申请");
    const alma = parsed.enabled && (parsed.alma ?? current.alma ?? true);
    this.#store.setPhone(this.#owner(), {
      id: current.id,
      name: current.name,
      enabled: parsed.enabled,
      ...(alma ? { alma: true } : {}),
    });
    this.#pendingPhones.delete(current.id);
    return {};
  }

  async handlePhoneRequest(
    sender: DispatchSender,
    method: string,
    path: string,
    bytes: Uint8Array,
  ): Promise<Response> {
    try {
      const post = method === "POST";
      if ((!post && (method !== "GET" || bytes.length)) || bytes.length > 64 * 1024) {
        return json({ error: { message: "无效请求" } }, 404);
      }
      const grant = this.phoneAccess(sender, post && path === "/missions/pair");
      if (path === "/missions/pair" && post) {
        return json({ code: grant!.id.slice(0, 8), enabled: grant!.enabled, alma: grant!.alma === true });
      }
      if (!grant?.enabled) {
        return json({ error: { code: "PAIR_REQUIRED", message: "请在执行设备上授权这台手机" } }, 403);
      }
      if (path === "/missions/options" && !post) {
        return json({
          capabilities: { alma: !!(this.#alma.available && grant.alma) },
        });
      }
      return json({ error: { message: "旧版自主任务已移除，请使用 Alma" } }, 404);
    } catch (e) {
      if (e instanceof MissionError) return json({ error: { message: e.message } }, 409);
      return json({ error: { message: "执行设备未完成操作，请刷新后核实" } }, 500);
    }
  }

  stop(): void {
    this.#closed = true;
    this.#alma.stop();
    this.#store.close();
  }
}
