import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DRIVE_PATHS,
  createEvent,
  deviceRecordPath,
  eventLogPath,
  parseEventsJsonl,
  serializeEventsJsonl,
  ulid,
  type DeviceRecord,
  type Event,
} from "@you-brain/protocol";
import { describe, expect, it, spyOn } from "bun:test";

import type { DrivePort, DrivePutInput, DriveUpdateOptions } from "../../src/drive/drive-port.js";
import { MemoryDrive } from "../../src/drive/memory-drive.js";
import { ACTIVITY_EPOCH } from "../../src/reminders/delivery.js";
import { SqliteStore } from "../../src/store/index.js";
import {
  EVENT_FLUSH_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  ProtocolSync,
  selectNewLines,
  zonedDay,
  type DeviceIdentity,
  type SyncConfigUpdate,
} from "../../src/sync/index.js";
import { upsertByPath } from "../../src/upload/write.js";
import { foldEvents, persistTopicBook } from "../../src/topics/index.js";

const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const DEVICE_B = "22222222-2222-4222-8222-222222222222";

function identity(deviceId: string, displayName: string): DeviceIdentity {
  return {
    deviceId,
    displayName,
    kind: "desktop",
    platform: "darwin",
    appVersion: "0.1.0",
    capabilities: ["capture", "refine"],
  };
}

function topic(
  device: string,
  seq: number,
  ts: string,
  topicId: string,
  name: string,
): Event {
  return createEvent({
    type: "topic.created",
    device,
    seq,
    ts,
    id: ulid(Date.parse(ts) + seq),
    data: { topicId, name, aliases: [] },
  });
}

function wrap(drive: MemoryDrive, overrides: Partial<DrivePort>): DrivePort {
  return new Proxy(drive, {
    get(target, property, receiver) {
      if (typeof property === "string" && Object.hasOwn(overrides, property)) {
        return overrides[property as keyof DrivePort];
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DrivePort;
}

function openStore(): { store: SqliteStore; close: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "you-brain-sync-"));
  const store = new SqliteStore(join(directory, "brain.sqlite"));
  return {
    store,
    close() {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe("event log lines and zoned days", () => {
  it("reads only new lines and rereads a shorter file", () => {
    expect(selectNewLines("a\nb\n", 1)).toEqual({ lines: ["b"], next: 2, reset: false });
    expect(selectNewLines("a\n", 2)).toEqual({ lines: ["a"], next: 1, reset: true });
    expect(selectNewLines("", 0)).toEqual({ lines: [], next: 0, reset: false });
  });

  it("uses the configured timezone, including the Shanghai midnight boundary", () => {
    expect(zonedDay(new Date("2026-07-01T15:59:59.000Z"), "Asia/Shanghai")).toBe("2026-07-01");
    expect(zonedDay(new Date("2026-07-01T16:00:00.000Z"), "Asia/Shanghai")).toBe("2026-07-02");
    expect(zonedDay(new Date("2026-07-02T03:30:00.000Z"), "America/New_York")).toBe("2026-07-01");
    expect(EVENT_FLUSH_INTERVAL_MS).toBe(30_000);
    expect(HEARTBEAT_INTERVAL_MS).toBe(300_000);
  });
});

describe("protocol sync", () => {
  it("同账号设备经云盘交接中转邀请码：没有、坏文件当没有，写入后另一台能读到", async () => {
    const drive = new MemoryDrive();
    const a = openStore();
    const b = openStore();
    try {
      const syncA = new ProtocolSync({ drive, store: a.store, device: identity(DEVICE_A, "VPS") });
      const syncB = new ProtocolSync({ drive, store: b.store, device: identity(DEVICE_B, "MacBook Air") });
      expect(await syncB.readRelayInvite()).toBeNull();
      const invite = { url: "https://relay.example.com", code: "GOODCODE1", expiresAt: "2026-11-22T15:00:00.000Z", issuedBy: DEVICE_A };
      await syncA.writeRelayInvite(invite);
      expect(await syncB.readRelayInvite()).toEqual(invite);
      await syncA.writeRelayInvite({ ...invite, code: "NEWCODE12" });
      expect((await syncB.readRelayInvite())?.code).toBe("NEWCODE12");
    } finally {
      a.close();
      b.close();
    }
  });

  it("入网设备把派活身份登记进云盘，同账号设备都能列出；坏文件跳过，同一台重写覆盖", async () => {
    const drive = new MemoryDrive();
    const a = openStore();
    const b = openStore();
    try {
      const syncA = new ProtocolSync({ drive, store: a.store, device: identity(DEVICE_A, "VPS") });
      const syncB = new ProtocolSync({ drive, store: b.store, device: identity(DEVICE_B, "MacBook Air") });
      expect(await syncB.listRelayMembers()).toEqual([]);
      const member = { deviceId: "dispatch-aaa-0001", name: "VPS 主控", publicKey: "pk-a", updatedAt: "2026-11-23T01:00:00.000Z" };
      await syncA.writeRelayMember(member);
      await syncB.writeRelayMember({ deviceId: "dispatch-bbb-0002", name: "Air", publicKey: "pk-b", updatedAt: "2026-11-23T01:00:00.000Z" });
      await syncA.writeRelayMember({ ...member, publicKey: "pk-a2" });
      await drive.upsert({ path: "you-brain/relay/members/broken.json", bytes: Buffer.from("{nope"), mimeType: "application/json" });
      const listed = (await syncB.listRelayMembers()).sort((x, y) => x.deviceId.localeCompare(y.deviceId));
      expect(listed.map((item) => [item.deviceId, item.publicKey])).toEqual([
        ["dispatch-aaa-0001", "pk-a2"],
        ["dispatch-bbb-0002", "pk-b"],
      ]);
    } finally {
      a.close();
      b.close();
    }
  });

  it("邮箱登记：基于云盘最新内容改写，返回 null 不写；坏文件、放错位置的文件跳过", async () => {
    const drive = new MemoryDrive();
    const a = openStore();
    try {
      const sync = new ProtocolSync({ drive, store: a.store, device: identity(DEVICE_A, "Mac") });
      const file = {
        id: "acct-0001", email: "me@163.com", label: "me", provider: "netease", host: "imap.163.com", port: 993, user: "me@163.com",
        smtpHost: null, smtpPort: null, senderName: "", secretRev: "rev-1",
        addedAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", removedAt: null,
      };
      await sync.updateMailAccount("acct-0001", (latest) => (latest === null ? file : null));
      await sync.updateMailAccount("acct-0001", (latest) => (latest ? { ...latest, label: "工作" } : null));
      await sync.updateMailAccount("acct-0002", () => null);
      await drive.upsert({ path: "you-brain/mail/accounts/broken.json", bytes: Buffer.from("{nope"), mimeType: "application/json" });
      await drive.upsert({
        path: "you-brain/mail/accounts/acct-other.json",
        bytes: Buffer.from(JSON.stringify({ ...file, id: "acct-0003" })),
        mimeType: "application/json",
      });
      expect(await sync.listMailAccounts()).toEqual([{ ...file, label: "工作" }]);
    } finally {
      a.close();
    }
  });

  it("applies local events immediately and replicates them on pull", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const remote = openStore();
    const topics: string[] = [];
    try {
      const syncA = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      const syncB = new ProtocolSync({
        drive,
        store: remote.store,
        device: identity(DEVICE_B, "Studio"),
        listener: {
          onTopicsChanged(book) {
            topics.push(...book.topics.map((topic) => topic.topicId));
          },
        },
      });
      const event = await syncA.append(
        "topic.created",
        { topicId: "topic-alpha", name: "Alpha", aliases: ["A"] },
        { ts: "2026-07-01T02:00:00.000Z" },
      );

      expect(event.device).toBe(DEVICE_A);
      expect(event.seq).toBe(1);
      expect(local.store.getTopic("topic-alpha")).toMatchObject({
        name: "Alpha",
        aliases: ["A"],
      });
      expect(local.store.getOutbox(event.id)?.status).toBe("pending");

      const flushed = await syncA.flush();
      expect(flushed.files.map((file) => file.path)).toEqual([
        eventLogPath(DEVICE_A, "2026-07-01"),
      ]);
      expect(local.store.getOutbox(event.id)?.status).toBe("acked");
      expect(syncA.pendingEvents()).toEqual([]);

      const eventsBefore = local.store.listEvents();
      const topicsBefore = local.store.listTopics();
      await syncA.pull();
      expect(local.store.listEvents()).toEqual(eventsBefore);
      expect(local.store.listTopics()).toEqual(topicsBefore);

      await syncB.pull();
      expect(topics).toEqual(["topic-alpha"]);
      expect(remote.store.listEvents()).toEqual(local.store.listEvents());
      expect(remote.store.listTopics()).toEqual(local.store.listTopics());
    } finally {
      local.close();
      remote.close();
    }
  });

  it("converges when both devices create events, including a same-name merge", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const remote = openStore();
    try {
      const syncA = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      const syncB = new ProtocolSync({
        drive,
        store: remote.store,
        device: identity(DEVICE_B, "Studio"),
      });
      await syncA.append(
        "topic.created",
        { topicId: "topic-alpha", name: "Alpha", aliases: [] },
        { ts: "2026-07-01T01:00:00.000Z" },
      );
      await syncB.append(
        "topic.created",
        { topicId: "topic-beta", name: "Beta", aliases: [] },
        { ts: "2026-07-01T02:00:00.000Z" },
      );
      await syncA.append(
        "topic.created",
        { topicId: "topic-plan-a", name: "Plan Review", aliases: [] },
        { ts: "2026-07-01T03:00:00.000Z" },
      );
      await syncB.append(
        "topic.created",
        { topicId: "topic-plan-b", name: "plan review", aliases: [] },
        { ts: "2026-07-01T04:00:00.000Z" },
      );
      await syncA.flush();
      await syncB.flush();
      await syncA.pull();
      await syncB.pull();

      expect(local.store.listEvents()).toEqual(remote.store.listEvents());
      expect(local.store.listTopics()).toEqual(remote.store.listTopics());
      expect(local.store.getTopic("topic-plan-b")?.mergedInto).toBe("topic-plan-a");

      await syncA.append(
        "topic.created",
        { topicId: "topic-gamma", name: "Gamma", aliases: [] },
        { ts: "2026-07-01T05:00:00.000Z" },
      );
      await syncB.append(
        "topic.created",
        { topicId: "topic-delta", name: "Delta", aliases: [] },
        { ts: "2026-07-01T06:00:00.000Z" },
      );
      await syncA.flush();
      await syncB.flush();
      await syncA.pull();
      await syncB.pull();

      expect(local.store.listEvents()).toEqual(remote.store.listEvents());
      expect(local.store.listTopics()).toEqual(remote.store.listTopics());
      expect(local.store.listTopics().map((item) => item.topicId)).toEqual([
        "topic-alpha",
        "topic-beta",
        "topic-delta",
        "topic-gamma",
        "topic-plan-a",
        "topic-plan-b",
      ]);
    } finally {
      local.close();
      remote.close();
    }
  });

  it("keeps the outbox when the drive is offline and replays it in order", async () => {
    const drive = new MemoryDrive();
    let offline = true;
    const wrapped = wrap(drive, {
      async create(input: DrivePutInput) {
        if (offline) throw new Error("offline");
        return drive.create(input);
      },
      async update(fileId: string, content: Buffer | string, options?: DriveUpdateOptions) {
        if (offline) throw new Error("offline");
        return drive.update(fileId, content, options);
      },
    });
    const local = openStore();
    const remote = openStore();
    try {
      const syncA = new ProtocolSync({
        drive: wrapped,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      const syncB = new ProtocolSync({
        drive,
        store: remote.store,
        device: identity(DEVICE_B, "Studio"),
      });
      const first = await syncA.append(
        "topic.created",
        { topicId: "topic-1", name: "One", aliases: [] },
        { ts: "2026-07-01T02:00:00.000Z" },
      );
      const second = await syncA.append(
        "topic.created",
        { topicId: "topic-2", name: "Two", aliases: [] },
        { ts: "2026-07-01T03:00:00.000Z" },
      );
      await expect(syncA.flush()).rejects.toThrow(/offline/);
      expect(syncA.pendingEvents().map((event) => event.seq)).toEqual([1, 2]);
      expect(local.store.getOutbox(first.id)?.status).toBe("pending");
      expect(local.store.getOutbox(second.id)?.status).toBe("pending");
      expect(await drive.readPath(eventLogPath(DEVICE_A, "2026-07-01"))).toBeNull();

      offline = false;
      await syncA.flush();
      expect(local.store.getOutbox(first.id)?.status).toBe("acked");
      expect(local.store.getOutbox(second.id)?.status).toBe("acked");
      const text = (await drive.readPath(eventLogPath(DEVICE_A, "2026-07-01")))!.bytes.toString(
        "utf8",
      );
      expect(parseEventsJsonl(text).events.map((event) => event.seq)).toEqual([1, 2]);

      await syncB.pull();
      expect(remote.store.listEvents()).toEqual(local.store.listEvents());
      expect(remote.store.listTopics()).toEqual(local.store.listTopics());
    } finally {
      local.close();
      remote.close();
    }
  });

  it("shards event files by roles.timezone and retries a later day without rewriting the earlier file", async () => {
    const drive = new MemoryDrive();
    const day2 = eventLogPath(DEVICE_A, "2026-07-02");
    let blockDay2 = true;
    const wrapped = wrap(drive, {
      async create(input: DrivePutInput) {
        if (blockDay2 && input.path === day2) throw new Error("offline");
        return drive.create(input);
      },
      async update(fileId: string, content: Buffer | string, options?: DriveUpdateOptions) {
        const current = await drive.read(fileId);
        if (blockDay2 && current.path === day2) throw new Error("offline");
        return drive.update(fileId, content, options);
      },
    });
    const local = openStore();
    const remote = openStore();
    try {
      const syncA = new ProtocolSync({
        drive: wrapped,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      const afternoon = await syncA.append(
        "topic.created",
        { topicId: "topic-afternoon", name: "Afternoon", aliases: [] },
        { ts: "2026-07-01T15:00:00.000Z" },
      );
      const nextDay = await syncA.append(
        "topic.created",
        { topicId: "topic-next", name: "Next", aliases: [] },
        { ts: "2026-07-01T17:00:00.000Z" },
      );
      await expect(syncA.flush()).rejects.toThrow(/offline/);
      const day1Path = eventLogPath(DEVICE_A, "2026-07-01");
      const day1File = await drive.findByPath(day1Path);
      expect(day1File).not.toBeNull();
      expect(await drive.findByPath(day2)).toBeNull();
      expect(local.store.getOutbox(afternoon.id)?.status).toBe("acked");
      expect(local.store.getOutbox(nextDay.id)?.status).toBe("pending");

      blockDay2 = false;
      const retried = await syncA.flush();
      expect(retried.files.map((file) => file.day)).toEqual(["2026-07-02"]);
      expect(local.store.getOutbox(nextDay.id)?.status).toBe("acked");
      expect((await drive.findByPath(day1Path))!.id).toBe(day1File!.id);

      const syncB = new ProtocolSync({
        drive,
        store: remote.store,
        device: identity(DEVICE_B, "Studio"),
      });
      await syncB.pull();
      expect(remote.store.listEvents().map((event) => event.id)).toEqual([
        afternoon.id,
        nextDay.id,
      ]);

      const morning = await syncA.append(
        "topic.created",
        { topicId: "topic-morning", name: "Morning", aliases: [] },
        { ts: "2026-07-01T10:00:00.000Z" },
      );
      await syncA.flush();
      expect((await drive.findByPath(day1Path))!.id).toBe(day1File!.id);
      const day1Text = (await drive.read(day1File!.id)).bytes.toString("utf8");
      expect(parseEventsJsonl(day1Text).events.map((event) => event.seq)).toEqual([
        afternoon.seq,
        morning.seq,
      ]);

      const incremental = await syncB.pull();
      expect(incremental.initial).toBe(false);
      expect(incremental.applied).toBe(1);
      expect(remote.store.listEvents()).toEqual(local.store.listEvents());
      expect(remote.store.listTopics()).toEqual(local.store.listTopics());
      expect(remote.store.listEvents().map((event) => event.id)).toEqual([
        morning.id,
        afternoon.id,
        nextDay.id,
      ]);
    } finally {
      local.close();
      remote.close();
    }
  });

  it("writes the New York day, not the UTC or Shanghai day", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    try {
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      await sync.updateRoles({ timezone: "America/New_York" });
      await sync.append(
        "topic.created",
        { topicId: "topic-ny", name: "Night", aliases: [] },
        { ts: "2026-07-02T03:30:00.000Z" },
      );
      await sync.flush();
      expect(await drive.findByPath(eventLogPath(DEVICE_A, "2026-07-01"))).not.toBeNull();
      expect(await drive.findByPath(eventLogPath(DEVICE_A, "2026-07-02"))).toBeNull();
    } finally {
      local.close();
    }
  });

  it("reads roles once for repeated flushes and follows a timezone another device sets", async () => {
    const drive = new MemoryDrive();
    const a = openStore();
    const b = openStore();
    try {
      const mine = new ProtocolSync({ drive, store: a.store, device: identity(DEVICE_A, "MacBook Air") });
      const other = new ProtocolSync({ drive, store: b.store, device: identity(DEVICE_B, "Mac mini") });
      await mine.pull();
      const reads = spyOn(drive, "readPath");
      await mine.append("topic.created", { topicId: "t-1", name: "One", aliases: [] }, { ts: "2026-07-01T10:00:00.000Z" });
      await mine.flush();
      await mine.append("topic.created", { topicId: "t-2", name: "Two", aliases: [] }, { ts: "2026-07-01T11:00:00.000Z" });
      await mine.flush();
      expect(reads.mock.calls.filter(([path]) => path === "you-brain/config/roles.json")).toHaveLength(0);

      // The other device moves the household to New York; this device sees it on pull.
      await other.updateRoles({ timezone: "America/New_York" });
      await mine.pull();
      await mine.append("topic.created", { topicId: "t-3", name: "Night", aliases: [] }, { ts: "2026-07-02T03:30:00.000Z" });
      await mine.flush();
      expect(await drive.findByPath(eventLogPath(DEVICE_A, "2026-07-01"))).not.toBeNull();
      const day2 = await drive.readPath(eventLogPath(DEVICE_A, "2026-07-02"));
      expect(day2 === null || !day2.bytes.toString("utf8").includes("t-3")).toBe(true);
    } finally {
      a.close();
      b.close();
    }
  });

  it("replays every protocol event on the first pull", async () => {
    const drive = new MemoryDrive();
    const seeded = [
      topic(DEVICE_A, 1, "2026-07-01T00:00:00.000Z", "topic-a", "Alpha"),
      topic(DEVICE_B, 1, "2026-07-01T01:00:00.000Z", "topic-b", "Beta"),
    ];
    const first = seeded[0];
    const second = seeded[1];
    if (!first || !second) throw new Error("missing seed events");
    await upsertByPath(drive, eventLogPath(DEVICE_A, "2026-07-01"), serializeEventsJsonl([first]), {
      mimeType: "application/jsonl",
    });
    await upsertByPath(drive, eventLogPath(DEVICE_B, "2026-07-01"), serializeEventsJsonl([second]), {
      mimeType: "application/jsonl",
    });
    const device: DeviceRecord = {
      deviceId: DEVICE_A,
      displayName: "Already",
      kind: "desktop",
      platform: "darwin",
      appVersion: "0.1.0",
      protocolVersion: 1,
      capabilities: ["capture"],
      lastSeenAt: "2026-07-01T00:00:00.000Z",
      lastActiveAt: "2026-07-01T00:00:00.000Z",
    };
    await upsertByPath(drive, deviceRecordPath(DEVICE_A), `${JSON.stringify(device, null, 2)}\n`, {
      mimeType: "application/json",
    });
    await upsertByPath(
      drive,
      DRIVE_PATHS.sharedConfig,
      `${JSON.stringify({ llm: { model: "preset" } }, null, 2)}\n`,
      { mimeType: "application/json" },
    );

    const local = openStore();
    const expected = openStore();
    const configs: SyncConfigUpdate[] = [];
    try {
      persistTopicBook(expected.store, foldEvents(seeded));
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_B, "New"),
        listener: {
          onConfigChanged(update) {
            configs.push(update);
          },
        },
      });
      const pulled = await sync.pull();
      expect(pulled.initial).toBe(true);
      expect(pulled.applied).toBe(2);
      expect(local.store.listEvents()).toEqual(expected.store.listEvents());
      expect(local.store.listTopics()).toEqual(expected.store.listTopics());
      expect(local.store.getDevice(DEVICE_A)).toEqual(device);
      expect(configs.at(-1)?.shared?.llm.model).toBe("preset");
      expect(await drive.readPath(DRIVE_PATHS.protocolFile)).not.toBeNull();

      const again = await sync.pull();
      expect(again.initial).toBe(false);
      expect(again.applied).toBe(0);
      expect(local.store.listEvents()).toHaveLength(2);
    } finally {
      local.close();
      expected.close();
    }
  });

  it("reads new event lines and falls back to a full read when the file shrinks", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const path = eventLogPath(DEVICE_B, "2026-07-01");
    const event1 = topic(DEVICE_B, 1, "2026-07-01T00:00:00.000Z", "topic-1", "One");
    const event2 = topic(DEVICE_B, 2, "2026-07-01T01:00:00.000Z", "topic-2", "Two");
    const event3 = topic(DEVICE_B, 3, "2026-07-01T02:00:00.000Z", "topic-3", "Three");
    try {
      await upsertByPath(drive, path, serializeEventsJsonl([event1]), {
        mimeType: "application/jsonl",
      });
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      await sync.pull();
      const file = await drive.findByPath(path);
      if (!file) throw new Error("missing event file");
      const event2Line = serializeEventsJsonl([event2]).trim();
      await drive.update(file.id, `NOT JSON\n${event2Line}\n`);
      const suffix = await sync.pull();
      expect(suffix.initial).toBe(false);
      expect(suffix.lineErrors).toEqual([]);
      expect(suffix.applied).toBe(1);
      expect(local.store.listEvents().map((event) => event.id)).toEqual([event1.id, event2.id]);

      await drive.update(file.id, serializeEventsJsonl([event3]));
      const reset = await sync.pull();
      expect(reset.initial).toBe(false);
      expect(reset.applied).toBe(1);
      expect(local.store.listEvents().map((event) => event.id)).toEqual([
        event1.id,
        event2.id,
        event3.id,
      ]);
    } finally {
      local.close();
    }
  });

  it("notifies inbox and digital-twin listeners without applying those files as events", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const inbox: string[] = [];
    const twins: string[] = [];
    try {
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
        listener: {
          onInboxChanged(files) {
            inbox.push(...files.map((file) => file.path));
          },
          onDigitalTwinChanged(files) {
            twins.push(...files.map((file) => file.path));
          },
        },
      });
      await sync.pull();
      await drive.put({
        path: "inbox/web-main/session.md",
        bytes: Buffer.from("session"),
        mimeType: "text/markdown",
      });
      await drive.put({
        path: "digital-twin/JOHN-DIGITAL-TWIN-latest.md",
        bytes: Buffer.from("# twin"),
        mimeType: "text/markdown",
      });
      const pulled = await sync.pull();
      expect(pulled.initial).toBe(false);
      expect(pulled.applied).toBe(0);
      expect(inbox).toEqual(["inbox/web-main/session.md"]);
      expect(twins).toEqual(["digital-twin/JOHN-DIGITAL-TWIN-latest.md"]);
      expect(local.store.listEvents()).toEqual([]);
    } finally {
      local.close();
    }
  });

  it("registers a device without raising lastActiveAt and never moves it backward", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const remote = openStore();
    let now = new Date("2026-07-01T00:00:00.000Z");
    try {
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
        now: () => now,
      });
      expect((await sync.readShared()).drive.root).toBe("brain-hub");
      expect((await sync.readShared()).topics).toMatchObject({ activeLimit: 10, historyDays: 30 });
      expect(await drive.readPath(DRIVE_PATHS.sharedConfig)).toBeNull();
      expect((await sync.readRoles()).timezone).toBe("Asia/Shanghai");

      const registered = await sync.register();
      expect(registered).toMatchObject({
        deviceId: DEVICE_A,
        displayName: "MacBook Air",
        kind: "desktop",
        platform: "darwin",
        appVersion: "0.1.0",
        protocolVersion: 1,
        capabilities: ["capture", "refine"],
        lastSeenAt: now.toISOString(),
        lastActiveAt: ACTIVITY_EPOCH,
      });
      const fileId = (await drive.findByPath(deviceRecordPath(DEVICE_A)))!.id;
      const protocolId = (await drive.findByPath(DRIVE_PATHS.protocolFile))!.id;

      now = new Date("2026-07-01T00:05:00.000Z");
      const seen = await sync.register();
      expect(seen.lastSeenAt).toBe(now.toISOString());
      expect(seen.lastActiveAt).toBe(ACTIVITY_EPOCH);
      expect((await drive.findByPath(deviceRecordPath(DEVICE_A)))!.id).toBe(fileId);

      now = new Date("2026-07-01T00:06:00.000Z");
      const quiet = await sync.heartbeat();
      expect(quiet.lastSeenAt).toBe(now.toISOString());
      expect(quiet.lastActiveAt).toBe(ACTIVITY_EPOCH);

      const activeAt = "2026-07-01T00:04:00.000Z";
      now = new Date("2026-07-01T00:07:00.000Z");
      const active = await sync.heartbeat({ lastActiveAt: activeAt });
      expect(active.lastSeenAt).toBe(now.toISOString());
      expect(active.lastActiveAt).toBe(activeAt);

      now = new Date("2026-07-01T00:10:00.000Z");
      const older = await sync.heartbeat({ lastActiveAt: "2026-07-01T00:01:00.000Z" });
      expect(older.lastSeenAt).toBe(now.toISOString());
      expect(older.lastActiveAt).toBe(activeAt);
      const kept = await sync.heartbeat({ lastActiveAt: null });
      expect(kept.lastActiveAt).toBe(activeAt);
      const reregistered = await sync.register();
      expect(reregistered.lastActiveAt).toBe(activeAt);
      expect(reregistered.lastSeenAt).toBe(now.toISOString());
      expect(local.store.getDevice(DEVICE_A)).toEqual(reregistered);
      await sync.ensureProtocol();
      expect((await drive.findByPath(DRIVE_PATHS.protocolFile))!.id).toBe(protocolId);

      const syncB = new ProtocolSync({
        drive,
        store: remote.store,
        device: identity(DEVICE_B, "Studio"),
      });
      await syncB.pull();
      expect(remote.store.getDevice(DEVICE_A)).toEqual(reregistered);
    } finally {
      local.close();
      remote.close();
    }
  });

  it("keeps the newer lastActiveAt when two heartbeats conflict", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const other = openStore();
    const base = "2026-07-01T00:05:00.000Z";
    const older = "2026-07-01T00:10:00.000Z";
    const newer = "2026-07-01T00:20:00.000Z";
    const now = new Date("2026-07-01T01:00:00.000Z");
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let armed = true;
    const wrapped = wrap(drive, {
      async update(fileId: string, content: Buffer | string, options?: DriveUpdateOptions) {
        if (armed) {
          armed = false;
          markEntered();
          await hold;
        }
        return drive.update(fileId, content, options);
      },
    });
    try {
      const seed = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
        now: () => now,
      });
      await seed.register();
      await seed.heartbeat({ lastActiveAt: base });
      const syncA = new ProtocolSync({
        drive: wrapped,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
        now: () => now,
      });
      const syncB = new ProtocolSync({
        drive,
        store: other.store,
        device: identity(DEVICE_A, "MacBook Air"),
        now: () => now,
      });
      const pending = syncA.heartbeat({ lastActiveAt: newer });
      await entered;
      const writtenOlder = await syncB.heartbeat({ lastActiveAt: older });
      expect(writtenOlder.lastActiveAt).toBe(older);
      releaseHold();
      const written = await pending;
      expect(written.lastActiveAt).toBe(newer);
      const object = await drive.readPath(deviceRecordPath(DEVICE_A));
      const body = JSON.parse(object?.bytes.toString("utf8") ?? "{}") as { lastActiveAt: string };
      expect(body.lastActiveAt).toBe(newer);
      expect(other.store.getDevice(DEVICE_A)?.lastActiveAt).toBe(older);
      expect(local.store.getDevice(DEVICE_A)?.lastActiveAt).toBe(newer);
    } finally {
      local.close();
      other.close();
    }
  });

  it("merges concurrent config edits field by field", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    const remote = openStore();
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let armed = true;
    const wrapped = wrap(drive, {
      async update(fileId: string, content: Buffer | string, options?: DriveUpdateOptions) {
        if (armed) {
          armed = false;
          markEntered();
          await hold;
        }
        return drive.update(fileId, content, options);
      },
    });
    try {
      const syncA = new ProtocolSync({
        drive: wrapped,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      const syncB = new ProtocolSync({
        drive,
        store: remote.store,
        device: identity(DEVICE_B, "Studio"),
      });
      await syncB.updateShared({ ui: { shortcut: "seed" } });
      const fileId = (await drive.findByPath(DRIVE_PATHS.sharedConfig))!.id;
      const pending = syncA.updateShared({ llm: { model: "model-a" } });
      await entered;
      await syncB.updateShared({ ui: { language: "en" } });
      releaseHold();
      await pending;

      const shared = await syncA.readShared();
      expect(shared.llm.model).toBe("model-a");
      expect(shared.ui.language).toBe("en");
      expect(shared.ui.shortcut).toBe("seed");
      expect(await syncB.readShared()).toEqual(shared);
      expect((await drive.findByPath(DRIVE_PATHS.sharedConfig))!.id).toBe(fileId);
    } finally {
      local.close();
      remote.close();
    }
  });

  it("continues the device sequence across ProtocolSync instances", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    try {
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      expect((await sync.append("topic.created", {
        topicId: "topic-1",
        name: "One",
        aliases: [],
      })).seq).toBe(1);
      const restarted = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      expect((await restarted.append("topic.created", {
        topicId: "topic-2",
        name: "Two",
        aliases: [],
      })).seq).toBe(2);
      expect(local.store.listEvents()).toHaveLength(2);
    } finally {
      local.close();
    }
  });

  it("skips re-reading its own event file on pull but reads a peer's appended lines", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    try {
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
      });
      await sync.append("topic.created", {
        topicId: "topic-1",
        name: "One",
        aliases: [],
      });
      await sync.flush();
      await sync.pull();
      const readsBefore = spyOn(drive, "read");

      await sync.append("topic.created", {
        topicId: "topic-2",
        name: "Two",
        aliases: [],
      });
      const flushed = await sync.flush();
      // Only the pull is under test here.
      readsBefore.mockClear();
      await sync.pull();

      // The flush made the day file "changed" again, but the bytes are still exactly
      // what this device wrote: no download, and the line cursor sits at both events.
      expect(readsBefore).not.toHaveBeenCalled();
      const dayPath = flushed.files[0]?.path;
      expect(dayPath).toBeDefined();
      const entry = await drive.findByPath(dayPath!);
      expect(entry).not.toBeNull();
      expect(local.store.getCursor(`sync.lines.${entry!.id}`)).toBe("2");

      // A writer outside this sync instance appends one line: md5 no longer matches,
      // the pull downloads once and applies only the appended event.
      const remote = await drive.readPath(dayPath!);
      const appended = topic(DEVICE_A, 3, "2026-07-01T03:00:00.000Z", "topic-3", "Three");
      await upsertByPath(
        drive,
        dayPath!,
        `${remote!.bytes.toString("utf8")}${serializeEventsJsonl([appended])}`,
        { mimeType: "application/jsonl" },
      );
      readsBefore.mockClear();
      await sync.pull();

      expect(readsBefore).toHaveBeenCalledTimes(1);
      expect(local.store.getCursor(`sync.lines.${entry!.id}`)).toBe("3");
      expect(local.store.getTopic("topic-3")).toMatchObject({ name: "Three" });
    } finally {
      local.close();
    }
  });
});

describe("flush downloads", () => {
  it("does not download its own unchanged day file, and still merges when it changed elsewhere", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    try {
      const sync = new ProtocolSync({ drive, store: local.store, device: identity(DEVICE_A, "MacBook Air") });
      await sync.append("topic.created", { topicId: "topic-1", name: "One", aliases: [] });
      const first = await sync.flush();
      const dayPath = first.files[0]!.path;

      const reads = spyOn(drive, "read");
      await sync.append("topic.created", { topicId: "topic-2", name: "Two", aliases: [] });
      await sync.flush();
      // Neither the merge nor the etag for the write needs the file's bytes.
      expect(reads).not.toHaveBeenCalled();
      const written = parseEventsJsonl((await drive.readPath(dayPath))!.bytes.toString("utf8")).events;
      expect(written.map((event) => (event.data as { topicId: string }).topicId)).toEqual(["topic-1", "topic-2"]);

      // Another writer (an older install, say) adds a line of this device: md5 differs, so
      // the next flush reads the file and keeps that line.
      const remote = await drive.readPath(dayPath);
      const outside = topic(DEVICE_A, 99, "2026-07-01T03:00:00.000Z", "topic-x", "Outside");
      await upsertByPath(drive, dayPath, `${remote!.bytes.toString("utf8")}${serializeEventsJsonl([outside])}`, {
        mimeType: "application/jsonl",
      });
      reads.mockClear();
      await sync.append("topic.created", { topicId: "topic-3", name: "Three", aliases: [] });
      await sync.flush();
      expect(reads).toHaveBeenCalledTimes(1);
      const merged = parseEventsJsonl((await drive.readPath(dayPath))!.bytes.toString("utf8")).events;
      expect(merged.map((event) => (event.data as { topicId: string }).topicId)).toContain("topic-x");
      expect(merged.map((event) => (event.data as { topicId: string }).topicId)).toContain("topic-3");
    } finally {
      local.close();
    }
  });
});

describe("appendMany", () => {
  it("writes a batch as one apply, queued for the next flush like single appends", async () => {
    const drive = new MemoryDrive();
    const local = openStore();
    try {
      let notified = 0;
      const sync = new ProtocolSync({
        drive,
        store: local.store,
        device: identity(DEVICE_A, "MacBook Air"),
        listener: {
          onTopicsChanged() {
            notified += 1;
          },
        },
      });
      await sync.appendMany([
        { type: "topic.created", data: { topicId: "a", name: "甲", aliases: [] } },
        { type: "topic.created", data: { topicId: "b", name: "乙", aliases: [] } },
        { type: "topic.merged", data: { fromTopicId: "b", intoTopicId: "a", by: "auto" } },
      ]);
      expect(notified).toBe(1);
      expect(local.store.getTopic("b")?.mergedInto).toBe("a");
      expect(sync.pendingEvents().map((event) => event.seq)).toEqual([1, 2, 3]);
      await sync.flush();
      expect(sync.pendingEvents()).toEqual([]);

      await sync.appendMany([]);
      expect(notified).toBe(1);
    } finally {
      local.close();
    }
  });
});
