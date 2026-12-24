import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MailAccountFile } from "@you-brain/protocol";

import { MAIL_SHARED_FIELDS, type MailAccountConfig, type MailSharedField } from "../../src/mail/service.js";
import { MailShare, type MailShareDrive } from "../../src/mail/share.js";

/** 一台设备上的邮箱：只记配置、授权码和添加时间。 */
class FakeMail {
  readonly accounts = new Map<string, { config: MailAccountConfig; password: string; addedAt: number }>();
  failImport = false;

  constructor(readonly clock: () => number) {}

  accountConfigs(): MailAccountConfig[] {
    return [...this.accounts.values()].map((item) => item.config);
  }
  addedAtOf(id: string): number | null {
    return this.accounts.get(id)?.addedAt ?? null;
  }
  async secretOf(id: string): Promise<string | null> {
    return this.accounts.get(id)?.password ?? null;
  }
  async importAccount(config: MailAccountConfig, password: string, addedAtMs?: number): Promise<void> {
    if (this.failImport) throw new Error("钥匙串写不进去");
    if ([...this.accounts.values()].some((item) => item.config.email === config.email)) throw new Error("这个邮箱已经添加过了");
    this.accounts.set(config.id, { config, password, addedAt: addedAtMs ?? this.clock() });
  }
  async adoptAccount(fromId: string, config: MailAccountConfig, addedAtMs?: number): Promise<void> {
    if (this.failImport) throw new Error("钥匙串写不进去");
    const from = this.accounts.get(fromId)!;
    this.accounts.set(config.id, { config, password: from.password, addedAt: addedAtMs ?? this.clock() });
    this.accounts.delete(fromId);
  }
  async applyShared(config: MailAccountConfig, password: string | null): Promise<void> {
    const old = this.accounts.get(config.id)!;
    this.accounts.set(config.id, { ...old, config: { ...config, email: old.config.email }, password: password ?? old.password });
  }
  async forgetAccount(id: string): Promise<void> {
    this.accounts.delete(id);
  }
}

class FakeDrive implements MailShareDrive {
  readonly files = new Map<string, MailAccountFile>();
  down = false;
  /** 这些文件内容坏了，改写时读不出来。 */
  readonly broken = new Set<string>();
  /** 改写前先等它（模拟云盘慢）。 */
  gate: Promise<void> | null = null;
  async list(): Promise<MailAccountFile[]> {
    if (this.down) throw new Error("云盘不可达");
    return [...this.files.values()].map((item) => ({ ...item }));
  }
  async update(id: string, mutate: (latest: MailAccountFile | null) => MailAccountFile | null): Promise<void> {
    if (this.down) throw new Error("云盘不可达");
    if (this.gate) await this.gate;
    if (this.broken.has(id)) throw new Error("JSON 坏了");
    const latest = this.files.get(id);
    const next = mutate(latest ? { ...latest } : null);
    if (next) this.files.set(id, { ...next });
  }
}

interface Device {
  id: string;
  mail: FakeMail;
  share: MailShare;
  online: boolean;
  owner: string;
}

let dir: string;
let drive: FakeDrive;
let devices: Device[];
let now: number;

function device(id: string, owner = "google-a"): Device {
  const mail = new FakeMail(() => now);
  const self: Device = { id, mail, online: true, owner, share: undefined as unknown as MailShare };
  self.share = new MailShare({
    dataDir: join(dir, id),
    mail: () => mail,
    drive: () => drive,
    owner: () => self.owner,
    peers: async () => devices.filter((item) => item.id !== id && item.online && item.owner === self.owner).map((item) => item.id),
    fetchSecret: async (peer, accountId) => devices.find((item) => item.id === peer)!.share.offer(accountId),
    nowMs: () => now,
  });
  devices.push(self);
  return self;
}

function config(id: string, email = "me@163.com", patch: Partial<MailAccountConfig> = {}): MailAccountConfig {
  return {
    id,
    email,
    label: email,
    provider: "netease",
    host: "imap.163.com",
    port: 993,
    user: email,
    smtpHost: null,
    smtpPort: null,
    senderName: "",
    ...patch,
  };
}

function saved(id: string, passwordChanged: boolean, fields: MailSharedField[] = []) {
  return { kind: "saved" as const, id, passwordChanged, fields };
}

/** 模拟用户在这台设备上加邮箱：先存进本机，再触发共享。 */
async function addOn(target: Device, cfg: MailAccountConfig, password: string): Promise<void> {
  target.mail.accounts.set(cfg.id, { config: cfg, password, addedAt: now });
  await target.share.localChanged({ ...saved(cfg.id, true, [...MAIL_SHARED_FIELDS]), added: true });
}

async function removeOn(target: Device, id: string): Promise<void> {
  const cfg = target.mail.accounts.get(id)!.config;
  target.mail.accounts.delete(id);
  await target.share.localChanged({ kind: "removed", id, config: cfg });
}

/** 共享上线前就加在本机的邮箱。 */
function preexisting(target: Device, cfg: MailAccountConfig, password: string, addedAt = now): void {
  target.mail.accounts.set(cfg.id, { config: cfg, password, addedAt });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yb-mail-share-"));
  drive = new FakeDrive();
  devices = [];
  now = Date.UTC(2026, 11, 24);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("sharing a mailbox", () => {
  test("a mailbox added on the Mac reaches the VPS without the auth code ever touching Drive", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    const file = drive.files.get("acct-0001")!;
    expect(file).toMatchObject({ email: "me@163.com", host: "imap.163.com", removedAt: null });
    expect(JSON.stringify([...drive.files.values()])).not.toContain("auth-code-1");

    const report = await vps.share.reconcile();
    expect(report.imported).toEqual(["acct-0001"]);
    expect(vps.mail.accounts.get("acct-0001")).toMatchObject({ password: "auth-code-1", config: { email: "me@163.com" } });
    // 之后 VPS 也能把授权码给下一台设备。
    expect(await vps.share.offer("acct-0001")).toMatchObject({ secretRev: file.secretRev, password: "auth-code-1", host: "imap.163.com" });
  });

  test("a mailbox added while Drive is unreachable is published once Drive is reached", async () => {
    const mac = device("mac");
    const vps = device("vps");
    drive.down = true;
    await addOn(mac, config("acct-0001"), "auth-code-1");
    drive.down = false;
    expect(drive.files.size).toBe(0);
    await mac.share.reconcile();
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")?.password).toBe("auth-code-1");
  });

  test("mailboxes added before sharing existed are published on the first reconcile, with their original added time", async () => {
    const mac = device("mac");
    const vps = device("vps");
    preexisting(mac, config("acct-0001"), "old-code", Date.UTC(2026, 0, 1));
    expect((await mac.share.reconcile()).published).toEqual(["acct-0001"]);
    expect(drive.files.get("acct-0001")?.addedAt).toBe("2026-01-01T00:00:00.000Z");
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")).toMatchObject({ password: "old-code", addedAt: Date.UTC(2026, 0, 1) });
  });

  test("waits when no device that has the auth code is online, then picks it up", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    mac.online = false;
    expect((await vps.share.reconcile()).waiting).toEqual(["acct-0001"]);
    expect(vps.mail.accounts.size).toBe(0);
    mac.online = true;
    expect((await vps.share.reconcile()).imported).toEqual(["acct-0001"]);
  });

  test("a changed auth code and label propagate", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    mac.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { label: "工作" });
    mac.mail.accounts.get("acct-0001")!.password = "auth-code-2";
    await mac.share.localChanged(saved("acct-0001", true, ["label"]));
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")).toMatchObject({ password: "auth-code-2", config: { label: "工作" } });
  });

  test("an auth code from a device with a stale version is not taken", async () => {
    const mac = device("mac");
    const vps = device("vps");
    const other = device("other");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    mac.mail.accounts.get("acct-0001")!.password = "auth-code-2";
    await mac.share.localChanged(saved("acct-0001", true, []));
    mac.online = false;
    // VPS 手上是旧版本，other 不能从它那里拿。
    expect((await other.share.reconcile()).waiting).toEqual(["acct-0001"]);
    mac.online = true;
    await other.share.reconcile();
    expect(other.mail.accounts.get("acct-0001")?.password).toBe("auth-code-2");
  });
});

describe("where the auth code may go", () => {
  test("a server address changed only on Drive is not followed, and the auth code is not sent there", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    drive.files.set("acct-0001", { ...drive.files.get("acct-0001")!, host: "imap.evil.example" });
    const other = device("other");
    expect((await vps.share.reconcile()).waiting).toEqual(["acct-0001"]);
    expect(vps.mail.accounts.get("acct-0001")?.config.host).toBe("imap.163.com");
    expect((await other.share.reconcile()).waiting).toEqual(["acct-0001"]);
    expect(other.mail.accounts.size).toBe(0);
  });

  test("a server change made on a device propagates once that device confirms it", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    mac.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { host: "imap.126.com" });
    await mac.share.localChanged(saved("acct-0001", false, ["host"]));
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")?.config.host).toBe("imap.126.com");
  });

  test("after switching Google account, the old account's mailboxes are neither published nor handed out", async () => {
    const mac = device("mac");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    const oldDrive = drive;
    drive = new FakeDrive();
    mac.owner = "google-b";
    const vps = device("vps", "google-b");
    await mac.share.reconcile();
    expect(drive.files.size).toBe(0);
    expect(await mac.share.offer("acct-0001")).toBeNull();
    expect((await vps.share.reconcile()).imported).toEqual([]);
    // 在新账号里新加的照常共享。
    await addOn(mac, config("acct-0002", "work@163.com"), "auth-code-2");
    await vps.share.reconcile();
    expect([...vps.mail.accounts.keys()]).toEqual(["acct-0002"]);
    expect(oldDrive.files.has("acct-0002")).toBe(false);
  });
});

describe("removing", () => {
  test("removing on one device removes it everywhere", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    await removeOn(mac, "acct-0001");
    expect(drive.files.get("acct-0001")?.removedAt).not.toBeNull();
    expect((await vps.share.reconcile()).removed).toEqual(["acct-0001"]);
    expect(vps.mail.accounts.size).toBe(0);
    expect(await vps.share.offer("acct-0001")).toBeNull();
  });

  test("a removal made while Drive is down is published later and not undone by other devices", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    drive.down = true;
    await removeOn(mac, "acct-0001");
    drive.down = false;
    const report = await mac.share.reconcile();
    expect(report.imported).toEqual([]);
    expect(mac.mail.accounts.size).toBe(0);
    expect(drive.files.get("acct-0001")?.removedAt).not.toBeNull();
    await vps.share.reconcile();
    expect(vps.mail.accounts.size).toBe(0);
  });

  test("a removal survives a restart before it was published", async () => {
    const mac = device("mac");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    drive.down = true;
    await removeOn(mac, "acct-0001");
    await mac.share.close();
    drive.down = false;
    // 重启：新的 MailShare 从盘上读回待发布的移除。
    devices = devices.filter((item) => item !== mac);
    const restarted = device("mac");
    await restarted.share.reconcile();
    expect(drive.files.get("acct-0001")?.removedAt).not.toBeNull();
  });

  test("an offline rename does not bring back a mailbox removed elsewhere", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    drive.down = true;
    vps.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { label: "改名" });
    await vps.share.localChanged(saved("acct-0001", false, ["label"]));
    drive.down = false;
    await removeOn(mac, "acct-0001");
    await vps.share.reconcile();
    expect(drive.files.get("acct-0001")?.removedAt).not.toBeNull();
    expect(vps.mail.accounts.size).toBe(0);
  });

  test("an offline rename does not roll back an auth code changed elsewhere", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    drive.down = true;
    vps.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { label: "改名" });
    await vps.share.localChanged(saved("acct-0001", false, ["label"]));
    drive.down = false;
    mac.mail.accounts.get("acct-0001")!.password = "auth-code-2";
    await mac.share.localChanged(saved("acct-0001", true, []));
    const rev = drive.files.get("acct-0001")!.secretRev;
    await vps.share.reconcile();
    expect(drive.files.get("acct-0001")).toMatchObject({ secretRev: rev, label: "改名" });
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")?.password).toBe("auth-code-2");
  });

  test("a failed Drive listing removes nothing", async () => {
    const mac = device("mac");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    drive.down = true;
    await expect(mac.share.reconcile()).rejects.toThrow();
    expect(mac.mail.accounts.size).toBe(1);
  });
});

describe("user edits during a reconcile", () => {
  test("an auth code the user just saved is not overwritten by one fetched from another device", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    mac.mail.accounts.get("acct-0001")!.password = "auth-code-2";
    await mac.share.localChanged(saved("acct-0001", true, []));
    // VPS 对账正在向 Mac 要授权码时，用户在 VPS 上填了新的。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = mac.share.offer.bind(mac.share);
    mac.share.offer = async (id) => {
      await gate;
      return original(id);
    };
    const running = vps.share.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 5));
    vps.mail.accounts.get("acct-0001")!.password = "typed-on-vps";
    const edit = vps.share.localChanged(saved("acct-0001", true, []));
    release();
    await running;
    await edit;
    expect(vps.mail.accounts.get("acct-0001")?.password).toBe("typed-on-vps");
  });
});

describe("duplicates", () => {
  test("the same mailbox added separately on two devices collapses into the earliest one", async () => {
    const mac = device("mac");
    const air = device("air");
    const vps = device("vps");
    preexisting(mac, config("acct-mac1"), "code-on-mac", Date.UTC(2026, 0, 1));
    preexisting(air, config("acct-air1"), "code-on-air", Date.UTC(2026, 5, 1));
    // 后加的那台先上线，也要留最早加的那份。
    await air.share.reconcile();
    await mac.share.reconcile();
    await air.share.reconcile();
    expect([...air.mail.accounts.keys()]).toEqual(["acct-mac1"]);
    expect([...mac.mail.accounts.keys()]).toEqual(["acct-mac1"]);
    expect(drive.files.get("acct-air1")?.removedAt).not.toBeNull();
    // 合并那台先用自己的授权码，下一轮拿到保留那份的授权码后换过来。
    await air.share.reconcile();
    expect(air.mail.accounts.get("acct-mac1")?.password).toBe("code-on-mac");
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-mac1")?.password).toBe("code-on-mac");
  });

  test("a merged device does not hand out its own different auth code under the kept version", async () => {
    const mac = device("mac");
    const air = device("air");
    preexisting(mac, config("acct-mac1"), "code-on-mac", Date.UTC(2026, 0, 1));
    preexisting(air, config("acct-air1"), "code-on-air", Date.UTC(2026, 5, 1));
    await mac.share.reconcile();
    mac.online = false;
    await air.share.reconcile();
    expect(air.mail.accounts.get("acct-mac1")?.password).toBe("code-on-air");
    expect(await air.share.offer("acct-mac1")).toBeNull();
  });

  test("same address on different servers is left alone instead of failing every round", async () => {
    const mac = device("mac");
    const air = device("air");
    preexisting(mac, config("acct-mac1"), "code-on-mac", Date.UTC(2026, 0, 1));
    preexisting(air, config("acct-air1", "me@163.com", { host: "imap.alias.163.com" }), "code-on-air", Date.UTC(2026, 5, 1));
    await mac.share.reconcile();
    await air.share.reconcile();
    await air.share.reconcile();
    expect([...air.mail.accounts.keys()]).toEqual(["acct-air1"]);
    expect([...mac.mail.accounts.keys()]).toEqual(["acct-mac1"]);
  });

  test("a failed merge keeps the local mailbox and finishes next round", async () => {
    const mac = device("mac");
    const air = device("air");
    preexisting(mac, config("acct-mac1"), "code-on-mac", Date.UTC(2026, 0, 1));
    preexisting(air, config("acct-air1"), "code-on-air", Date.UTC(2026, 5, 1));
    await mac.share.reconcile();
    air.mail.failImport = true;
    await expect(air.share.reconcile()).rejects.toThrow();
    expect([...air.mail.accounts.keys()]).toEqual(["acct-air1"]);
    air.mail.failImport = false;
    await air.share.reconcile();
    expect([...air.mail.accounts.keys()]).toEqual(["acct-mac1"]);
  });
});

describe("second review", () => {
  test("switching account before the first reconcile does not carry mailboxes into the new account", async () => {
    const mac = device("mac");
    await mac.share.bind();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    drive = new FakeDrive();
    mac.owner = "google-b";
    await mac.share.bind();
    const vps = device("vps", "google-b");
    await mac.share.reconcile();
    expect(drive.files.size).toBe(0);
    expect(await mac.share.offer("acct-0001")).toBeNull();
    expect((await vps.share.reconcile()).imported).toEqual([]);
  });

  test("a mailbox added right after switching is shared in the new account, the old ones are not", async () => {
    const mac = device("mac");
    preexisting(mac, config("acct-0001"), "auth-code-1");
    await mac.share.reconcile();
    const oldDrive = drive;
    drive = new FakeDrive();
    mac.owner = "google-b";
    // 换账号后还没对账就先加了一个。
    await addOn(mac, config("acct-0002", "work@163.com"), "auth-code-2");
    await mac.share.reconcile();
    expect([...drive.files.keys()]).toEqual(["acct-0002"]);
    expect(await mac.share.offer("acct-0001")).toBeNull();
    // 切回原账号，原来的邮箱恢复共享，新账号的那个不带过去。
    drive = oldDrive;
    mac.owner = "google-a";
    await mac.share.reconcile();
    expect(await mac.share.offer("acct-0001")).toMatchObject({ password: "auth-code-1" });
    expect(await mac.share.offer("acct-0002")).toBeNull();
    expect(oldDrive.files.has("acct-0002")).toBe(false);
  });

  test("renaming after a merge does not make the device's own auth code look current", async () => {
    const mac = device("mac");
    const air = device("air");
    preexisting(mac, config("acct-mac1"), "code-on-mac", Date.UTC(2026, 0, 1));
    preexisting(air, config("acct-air1"), "code-on-air", Date.UTC(2026, 5, 1));
    await mac.share.reconcile();
    mac.online = false;
    await air.share.reconcile();
    air.mail.accounts.get("acct-mac1")!.config = { ...air.mail.accounts.get("acct-mac1")!.config, label: "改名" };
    await air.share.localChanged(saved("acct-mac1", false, ["label"]));
    expect(drive.files.get("acct-mac1")?.label).toBe("改名");
    expect(await air.share.offer("acct-mac1")).toBeNull();
  });

  test("an offline rename does not roll back a server change made elsewhere", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    drive.down = true;
    vps.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { label: "改名" });
    await vps.share.localChanged(saved("acct-0001", false, ["label"]));
    drive.down = false;
    mac.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { host: "imap.126.com" });
    await mac.share.localChanged(saved("acct-0001", false, ["host"]));
    await vps.share.reconcile();
    expect(drive.files.get("acct-0001")).toMatchObject({ host: "imap.126.com", label: "改名" });
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")?.config).toMatchObject({ host: "imap.126.com", label: "改名" });
  });

  test("two quick auth code changes end on the second version", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    await vps.share.reconcile();
    let release!: () => void;
    drive.gate = new Promise<void>((resolve) => (release = resolve));
    mac.mail.accounts.get("acct-0001")!.password = "auth-code-2";
    const first = mac.share.localChanged(saved("acct-0001", true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    mac.mail.accounts.get("acct-0001")!.password = "auth-code-3";
    const second = mac.share.localChanged(saved("acct-0001", true));
    release();
    drive.gate = null;
    await first;
    await second;
    await vps.share.reconcile();
    expect(vps.mail.accounts.get("acct-0001")?.password).toBe("auth-code-3");
    expect((await mac.share.offer("acct-0001"))?.secretRev).toBe(drive.files.get("acct-0001")!.secretRev);
  });

  test("a merge whose tombstone could not be written finishes after a restart", async () => {
    const mac = device("mac");
    const air = device("air");
    preexisting(mac, config("acct-mac1"), "code-on-mac", Date.UTC(2026, 0, 1));
    preexisting(air, config("acct-air1"), "code-on-air", Date.UTC(2026, 5, 1));
    await air.share.reconcile();
    await mac.share.reconcile();
    drive.broken.add("acct-air1");
    await air.share.reconcile();
    expect([...air.mail.accounts.keys()]).toEqual(["acct-mac1"]);
    expect(drive.files.get("acct-air1")?.removedAt).toBeNull();
    drive.broken.clear();
    await air.share.close();
    devices = devices.filter((item) => item !== air);
    const restarted = device("air");
    for (const [id, item] of air.mail.accounts) restarted.mail.accounts.set(id, item);
    await restarted.share.reconcile();
    expect(drive.files.get("acct-air1")?.removedAt).not.toBeNull();
  });

  test("one Drive file that cannot be rewritten does not hold up the others", async () => {
    const mac = device("mac");
    const vps = device("vps");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    drive.broken.add("acct-0001");
    mac.mail.accounts.get("acct-0001")!.config = config("acct-0001", "me@163.com", { label: "改名" });
    await mac.share.localChanged(saved("acct-0001", false, ["label"]));
    await addOn(mac, config("acct-0002", "work@163.com"), "auth-code-2");
    await mac.share.reconcile();
    await vps.share.reconcile();
    expect(vps.mail.accounts.has("acct-0002")).toBe(true);
  });

  test("closing waits for a removal that is still being recorded", async () => {
    const mac = device("mac");
    await mac.share.reconcile();
    await addOn(mac, config("acct-0001"), "auth-code-1");
    drive.down = true;
    const cfg = mac.mail.accounts.get("acct-0001")!.config;
    mac.mail.accounts.delete("acct-0001");
    void mac.share.localChanged({ kind: "removed", id: "acct-0001", config: cfg });
    await mac.share.close();
    drive.down = false;
    devices = devices.filter((item) => item !== mac);
    const restarted = device("mac");
    await restarted.share.reconcile();
    expect(drive.files.get("acct-0001")?.removedAt).not.toBeNull();
  });
});

describe("serving", () => {
  test("only offers mailboxes this device has, with the version it knows", async () => {
    const mac = device("mac");
    expect(await mac.share.offer("acct-0001")).toBeNull();
    preexisting(mac, config("acct-0001"), "code");
    // 还没登记、不知道版本：不给。
    expect(await mac.share.offer("acct-0001")).toBeNull();
    await mac.share.reconcile();
    expect(await mac.share.offer("acct-0001")).toMatchObject({ password: "code", host: "imap.163.com", port: 993 });
  });
});
