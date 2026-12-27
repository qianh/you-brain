import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AlmaService } from "../../src/harness/service.js";

describe("Alma 手机授权", () => {
  let dir = "";
  let now = 1_000_000;
  const sender = { deviceId: "android-1", name: "Pixel", publicKey: "pub-1" };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ub-alma-phone-"));
    now = 1_000_000;
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("申请配对、核对授权、查询 Alma 能力与撤回授权闭环工作", async () => {
    const service = new AlmaService({ dataDir: dir, now: () => now, almaRoot: join(dir, "missing") });
    try {
      const denied = await service.handlePhoneRequest(sender, "GET", "/missions/options", new Uint8Array());
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: "PAIR_REQUIRED" } });

      const pairRes = await service.handlePhoneRequest(sender, "POST", "/missions/pair", new Uint8Array());
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as { code: string; enabled: boolean; alma: boolean };
      expect(paired.code).toHaveLength(8);
      expect(paired.enabled).toBe(false);
      expect(paired.alma).toBe(false);

      const pending = service.options().phones;
      expect(pending).toHaveLength(1);
      expect(pending[0]!.id.startsWith(paired.code)).toBe(true);

      service.integrations({ action: "phone", id: pending[0]!.id, enabled: true, alma: true });
      const optsRes = await service.handlePhoneRequest(sender, "GET", "/missions/options", new Uint8Array());
      expect(optsRes.status).toBe(200);
      expect(await optsRes.json()).toEqual({ capabilities: { alma: false } });
      expect(service.phoneAccess(sender)).toMatchObject({ enabled: true, alma: true });

      const legacyRes = await service.handlePhoneRequest(sender, "GET", "/missions/list", new Uint8Array());
      expect(legacyRes.status).toBe(404);

      service.integrations({ action: "phone", id: pending[0]!.id, enabled: false });
      expect(service.phoneAccess(sender)).toBeUndefined();
      const afterRevoke = await service.handlePhoneRequest(sender, "GET", "/missions/options", new Uint8Array());
      expect(afterRevoke.status).toBe(403);
    } finally {
      service.stop();
    }
  });

  it("未确认的手机申请在 5 分钟后过期", async () => {
    const service = new AlmaService({ dataDir: dir, now: () => now });
    try {
      await service.handlePhoneRequest(sender, "POST", "/missions/pair", new Uint8Array());
      expect(service.options().phones).toHaveLength(1);
      now += 300_000;
      expect(service.options().phones).toHaveLength(0);
    } finally {
      service.stop();
    }
  });

  it("按 sha256(owner) 读写 mission_phones，兼容已有授权记录", async () => {
    const rawOwner = "perm-account-123";
    const ownerHash = createHash("sha256").update(rawOwner).digest("hex");
    const grantId = createHash("sha256")
      .update(JSON.stringify([ownerHash, sender.deviceId, sender.publicKey]))
      .digest("hex");
    const service = new AlmaService({ dataDir: dir, owner: () => rawOwner, now: () => now });
    try {
      const db = new Database(join(dir, "missions", "missions.sqlite"));
      try {
        db.query("INSERT INTO mission_phones VALUES (?, ?, ?)").run(
          ownerHash,
          grantId,
          JSON.stringify({ id: grantId, name: sender.name, enabled: true, alma: true }),
        );
      } finally {
        db.close();
      }
      expect(service.phoneAccess(sender)).toEqual({ id: grantId, name: sender.name, enabled: true, alma: true });
      const optsRes = await service.handlePhoneRequest(sender, "GET", "/missions/options", new Uint8Array());
      expect(optsRes.status).toBe(200);
    } finally {
      service.stop();
    }
  });
});
