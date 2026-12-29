import { createECDH } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "bun:test";

import { MuseDeckRuntime, type MuseClientLike } from "../../src/deck/muse/runtime.js";
import {
  CipherState,
  MuseClient,
  MuseHttpError,
  MuseNetworkError,
  MuseTurn,
  MuseVmSuspendedError,
  NoiseConnection,
  NoiseInitiator,
  PacketAssembler,
  PairingSession,
  encodePackets,
  identityFromMac,
  parseCitations,
  parseHistoryEvents,
  parsePresentation,
  type ChatEvent,
} from "../../src/deck/muse/sdk/index.js";
import { MuseWakePolicy } from "../../src/deck/muse/sdk/wake.js";
import { museProxy } from "../../src/deck/muse/sdk/proxy.js";
import { MAIN_MUSE_SESSION_ID, MuseChatStore } from "../../src/deck/muse/store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "you-brain-muse-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Muse SDK protocol primitives", () => {
  it("routes Muse through explicit or system proxies and honors host and port exclusions", async () => {
    const gateway = new URL("wss://hatch.example.invalid/v1/noise");
    const api = new URL("https://api.example.invalid/fetch_vms");
    const system = async () => "http://127.0.0.1:7890";
    const env = { HTTPS_PROXY: "http://127.0.0.1:8000", NO_PROXY: ".example.invalid:443" };
    expect(await museProxy(gateway, {}, system)).toBe("http://127.0.0.1:7890/");
    expect(await museProxy(api, {}, system)).toBe("http://127.0.0.1:7890/");
    expect(await museProxy(gateway, env, system)).toBeUndefined();
    expect(await museProxy(api, { no_proxy: "*" }, system)).toBeUndefined();
    expect(await museProxy(gateway, { ...env, NO_PROXY: "example.invalid:80" }, system)).toBe(`${env.HTTPS_PROXY}/`);
    expect(await museProxy(gateway, { ...env, NO_PROXY: "ample.invalid" }, system)).toBe(`${env.HTTPS_PROXY}/`);
    expect(await museProxy(gateway, {}, async () => undefined)).toBeUndefined();
  });

  it("does not refresh credentials or expose the URL on a TLS failure; retries an upgrade rejection once", async () => {
    const paths: string[] = [];
    const connect = (reason: string) => MuseClient.connect({
      credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
      fetch: (async (input: URL) => {
        paths.push(input.pathname);
        return Response.json(input.pathname === "/fetch_vms"
          ? { vm_list: [{ vm_id: "private-vm", vm_url: "unused", vm_auth_token: "test" }] }
          : { access_token: "next", refresh_token: "next" });
      }) as typeof fetch,
      createSocket: (url) => ({
        readyState: 0,
        bufferedAmount: 0,
        send() {}, close() {}, onOpen() {}, onMessage() {}, onClose() {},
        onError(callback) {
          queueMicrotask(() => callback({ message: `WebSocket connection to '${url}' failed: ${reason}` }));
        },
      }),
    });
    await expect(connect("TLS handshake failed")).rejects.toThrow(/^Muse TLS 握手失败，请检查网络、代理或证书$/u);
    expect(paths).toEqual(["/fetch_vms"]);
    paths.length = 0;
    await expect(connect("Expected 101 status code")).rejects.toThrow("升级请求");
    expect(paths).toEqual(["/fetch_vms", "/fetch_vms"]);
    paths.length = 0;
    await expect(connect("Unexpected server response: 502")).rejects.toBeInstanceOf(MuseNetworkError);
    expect(paths).toEqual(["/fetch_vms", "/vm/wake"]);
  });

  it("cancels an unfinished gateway handshake on reconnect", async () => {
    const controller = new AbortController();
    let closed = 0;
    const pending = NoiseConnection.connect("wss://example.invalid", "test", () => ({
      readyState: 0, bufferedAmount: 0,
      send() {}, close() { closed++; }, onOpen() {}, onMessage() {}, onClose() {}, onError() {},
    }), controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    expect(closed).toBe(1);
  });

  it("attempts /vm/wake on SUSPENDED VM without rotating tokens when wake is refused", async () => {
    const paths: string[] = [];
    let socketCreated = false;
    await expect(
      MuseClient.connect({
        credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
        fetch: (async (input: URL) => {
          paths.push(input.pathname);
          if (input.pathname === "/fetch_vms") {
            return Response.json({
              vm_list: [{ vm_id: "vm-1", vm_url: "wss://vm-1.metaaivm.com/", vm_auth_token: "t", default: true, vm_state: "SUSPENDED" }],
            });
          }
          if (input.pathname === "/vm/wake") {
            return Response.json({ title: "Authentication Error", status: 401 }, { status: 401 });
          }
          return Response.json({ access_token: "next", refresh_token: "next" });
        }) as typeof fetch,
        createSocket: () => {
          socketCreated = true;
          throw new Error("should not open websocket while suspended");
        },
      }),
    ).rejects.toThrow(/未接受设备唤醒/u);
    expect(paths).toEqual(["/fetch_vms", "/vm/wake"]);
    expect(socketCreated).toBe(false);
  });

  it("wakes a SUSPENDED VM when /vm/wake succeeds and connects once RUNNING", async () => {
    const paths: string[] = [];
    let fetchCount = 0;
    let socketOpened = false;
    await expect(
      MuseClient.connect({
        credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
        sleep: async () => undefined,
        fetch: (async (input: URL) => {
          paths.push(input.pathname);
          if (input.pathname === "/fetch_vms") {
            fetchCount += 1;
            return Response.json({
              vm_list: [{
                vm_id: "vm-1",
                vm_url: "wss://vm-1.metaaivm.com/",
                vm_auth_token: "t",
                default: true,
                vm_state: fetchCount >= 3 ? "RUNNING" : "SUSPENDED",
              }],
            });
          }
          if (input.pathname === "/vm/wake") {
            return Response.json({ ok: true }, { status: 200 });
          }
          return Response.json({});
        }) as typeof fetch,
        createSocket: (url) => {
          socketOpened = true;
          return {
            readyState: 0,
            bufferedAmount: 0,
            send() {}, close() {}, onOpen() {}, onMessage() {}, onClose() {},
            onError(callback) {
              queueMicrotask(() => callback({ message: `WebSocket connection to '${url}' failed: TLS handshake failed` }));
            },
          };
        },
      }),
    ).rejects.toThrow(/TLS/u);
    expect(paths).toEqual(["/fetch_vms", "/vm/wake", "/fetch_vms", "/fetch_vms"]);
    expect(socketOpened).toBe(true);
  });

  it("locks the target VM during wake polling and never switches to another default VM", async () => {
    let fetchCount = 0;
    const connectedUrls: string[] = [];
    await expect(
      MuseClient.connect({
        credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
        sleep: async () => undefined,
        fetch: (async (input: URL) => {
          if (input.pathname === "/vm/wake") return Response.json({ ok: true }, { status: 200 });
          fetchCount += 1;
          if (fetchCount === 1) {
            return Response.json({
              vm_list: [{ vm_id: "vm-a", vm_url: "wss://vm-a.metaaivm.com/", vm_auth_token: "ta", default: true, vm_state: "SUSPENDED" }],
            });
          }
          // Default changes to vm-b (RUNNING) while vm-a is still waking.
          return Response.json({
            vm_list: [
              { vm_id: "vm-b", vm_url: "wss://vm-b.metaaivm.com/", vm_auth_token: "tb", default: true, vm_state: "RUNNING" },
              { vm_id: "vm-a", vm_url: "wss://vm-a.metaaivm.com/", vm_auth_token: "ta", default: false, vm_state: "WAKING" },
            ],
          });
        }) as typeof fetch,
        createSocket: (url) => {
          connectedUrls.push(url);
          throw new Error("should not connect to vm-b");
        },
      }),
    ).rejects.toThrow(/正在唤醒中/u);
    expect(connectedUrls).toEqual([]);
  });

  it("aborts wake polling immediately when signal is cancelled and handles 404/429 wake responses", async () => {
    const controller = new AbortController();
    let polls = 0;
    await expect(
      MuseClient.connect({
        credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
        signal: controller.signal,
        sleep: async (_ms, signal) => {
          controller.abort(new Error("cancelled"));
          signal?.throwIfAborted();
        },
        fetch: (async (input: URL) => {
          if (input.pathname === "/vm/wake") return Response.json({ ok: true }, { status: 200 });
          polls += 1;
          return Response.json({
            vm_list: [{ vm_id: "vm-a", vm_url: "wss://vm-a.metaaivm.com/", vm_auth_token: "ta", default: true, vm_state: "SUSPENDED" }],
          });
        }) as typeof fetch,
      }),
    ).rejects.toThrow("cancelled");
    expect(polls).toBe(1);

    await expect(
      MuseClient.connect({
        credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
        fetch: (async (input: URL) => {
          if (input.pathname === "/vm/wake") return Response.json({ status: 404 }, { status: 404 });
          return Response.json({
            vm_list: [{ vm_id: "vm-a", vm_url: "wss://vm-a.metaaivm.com/", vm_auth_token: "ta", default: true, vm_state: "SUSPENDED" }],
          });
        }) as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(MuseVmSuspendedError);

    let err429: unknown;
    try {
      await MuseClient.connect({
        credentials: { deviceId: "device", accessToken: "test", refreshToken: "test" },
        fetch: (async (input: URL) => {
          if (input.pathname === "/vm/wake") {
            return new Response(null, { status: 429, headers: { "retry-after": "25" } });
          }
          return Response.json({
            vm_list: [{ vm_id: "vm-a", vm_url: "wss://vm-a.metaaivm.com/", vm_auth_token: "ta", default: true, vm_state: "SUSPENDED" }],
          });
        }) as typeof fetch,
      });
    } catch (caught) {
      err429 = caught;
    }
    expect(err429).toBeInstanceOf(MuseVmSuspendedError);
    expect((err429 as MuseVmSuspendedError).retryAfterMs).toBeGreaterThan(29_000);
  });

  it("CipherState encrypts and decrypts AES-256-GCM frames and rejects tampering", () => {
    const key = Buffer.alloc(32, 7);
    const sender = new CipherState(key);
    const receiver = new CipherState(key);
    const ct = sender.encrypt(Buffer.from("hello muse"), Buffer.from("aad"));
    expect(receiver.decrypt(ct, Buffer.from("aad")).toString("utf8")).toBe("hello muse");

    const tampered = Buffer.from(ct);
    tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
    expect(() => receiver.decrypt(tampered, Buffer.from("aad"))).toThrow();
  });

  it("NoiseInitiator rejects truncated handshake message2", () => {
    const initiator = new NoiseInitiator();
    const m1 = initiator.message1();
    expect(m1.length).toBe(32);
    expect(() => initiator.receiveMessage2(Buffer.alloc(32))).toThrow();
  });

  it("PairingSession v5 completes mobile ECDH handshake and BLE packet reassembly", () => {
    const identity = identityFromMac("02:11:22:33:44:55");
    expect(identity.name).toBe("MuseGadget334455");
    expect(identity.nodeId).toBe("homelink-334455");

    const mobile = createECDH("prime256v1");
    mobile.generateKeys();
    const session = new PairingSession(identity);
    const ready = session.hello({
      version: 5,
      pairing_auth: "none",
      pairing_policy: "confirm_app",
      mobile_pub: mobile.getPublicKey().toString("base64url"),
      mobile_nonce: Buffer.alloc(16, 9).toString("base64url"),
    });
    expect(ready.type).toBe("pairing_ready");
    expect(ready.node_id).toBe("homelink-334455");

    const payload = Buffer.from(JSON.stringify(ready));
    const packets = encodePackets(payload);
    expect(packets.length).toBeGreaterThan(1);
    const assembler = new PacketAssembler();
    let reassembled: Buffer | undefined;
    for (const pkt of packets) {
      reassembled = assembler.feed(pkt);
    }
    expect(reassembled?.equals(payload)).toBe(true);
  });

  it("parses file/browser presentations and safe HTTP citations, rejecting unsafe URLs", () => {
    const file = parsePresentation({
      id: "widget-1",
      kind: "file",
      display_text: "年终信",
      data: {
        file: {
          label: "给Qian的2026年终信",
          mime: "text/markdown",
          byte_len: 17514,
          missing: false,
          path: "sandbox://workspace/your_files/给Qian的2026年终信.md",
        },
      },
    });
    expect(file).toEqual({
      kind: "file",
      id: "widget-1",
      label: "给Qian的2026年终信",
      mime: "text/markdown",
      byteLen: 17514,
      missing: false,
      path: "sandbox://workspace/your_files/给Qian的2026年终信.md",
    });

    const browser = parsePresentation({
      id: "browser-1",
      kind: "browser_task",
      display_text: "已停止",
      data: {
        title: "浏览器",
        status: "Superseded",
        display_status: "已停止",
        step_count: 14,
        current_site: {
          domain: "example.com",
          page_title: "Example Page",
          url: "javascript:alert(1)",
        },
      },
    });
    expect(browser).toEqual({
      kind: "browser_task",
      id: "browser-1",
      title: "浏览器",
      status: "Superseded",
      displayStatus: "已停止",
      domain: "example.com",
      pageTitle: "Example Page",
      stepCount: 14,
    });

    const citations = parseCitations([
      { kind: "citation", label: "Help\nLine", uri: "https://support.google.com/mail/1", metadata: '{"domain":"spoofed.example"}' },
      { kind: "citation", label: "Dup", uri: "https://support.google.com/mail/1" },
      { kind: "citation", label: "Evil", uri: "javascript:void(0)" },
      { kind: "other", label: "Skip", uri: "https://example.com" },
    ]);
    expect(citations).toEqual([
      { label: "Help Line", uri: "https://support.google.com/mail/1", domain: "support.google.com" },
    ]);

    // Always derive browser_task domain from URL hostname when URL is present (prevent spoofing).
    const spoofedBrowser = parsePresentation({
      id: "browser-2",
      kind: "browser_task",
      data: {
        title: "检查\n页面",
        status: "running",
        current_site: {
          domain: "bank.example",
          page_title: "Login\tPortal",
          url: "https://evil.example/phish",
        },
      },
    });
    expect(spoofedBrowser).toEqual({
      kind: "browser_task",
      id: "browser-2",
      title: "检查 页面",
      status: "running",
      domain: "evil.example",
      pageTitle: "Login Portal",
      url: "https://evil.example/phish",
    });
  });

  it("does not finish MuseTurn prematurely while a browser_task presentation is still running", () => {
    const turn = new MuseTurn({ sessionId: "s-browser", ownsChat: true });
    turn.acknowledge({
      messageId: "u-b1",
      raw: { result: { message_id: "u-b1", session_id: "s-browser", is_thread: true } },
    });
    turn.feed({
      type: "event",
      event: "delta.presentation",
      payload: {
        session_id: "s-browser",
        is_thread: true,
        id: "browser-task:1",
        kind: "browser_task",
        data: { title: "浏览器", status: "running", display_status: "浏览中" },
      },
      raw: { type: "event", event: "delta.presentation", payload: {} },
    });
    // Even long after QUIET_MS, a running browser task must NOT trigger early turn completion.
    expect(turn.completionDelay(performance.now() + 60_000)).toBe(Infinity);

    // Once the browser task transitions to a terminal state, quiet completion resumes.
    turn.feed({
      type: "event",
      event: "delta.presentation",
      payload: {
        session_id: "s-browser",
        is_thread: true,
        id: "browser-task:1",
        kind: "browser_task",
        data: { title: "浏览器", status: "stopped", display_status: "已停止" },
      },
      raw: { type: "event", event: "delta.presentation", payload: {} },
    });
    expect(turn.completionDelay(performance.now() + 10_000)).toBe(0);
  });

  it("parses widget-id-only presentations, out-of-order duplicate messages, and citation-only messages in history", () => {
    const items = parseHistoryEvents([
      // Presentation with payload.id only (no message_id)
      {
        event_name: "delta.presentation",
        occurred_at_ms: 1_700_000_005_000,
        payload: {
          id: "widget-only-id",
          kind: "file",
          data: { file: { label: "年终信.md", path: "sandbox://workspace/letter.md", mime: "text/markdown" } },
        },
      },
      // Newer duplicate appears BEFORE older duplicate
      {
        event_name: "message.assistant",
        message_id: "dup-1",
        occurred_at_ms: 1_700_000_004_000,
        display_text: "最新版本正文",
        payload: { role: "assistant" },
      },
      {
        event_name: "message.assistant",
        message_id: "dup-1",
        occurred_at_ms: 1_700_000_002_000,
        display_text: "旧版本正文",
        resources: [{ kind: "citation", label: "Source", uri: "https://docs.example/a" }],
        payload: { role: "assistant" },
      },
      // Citation-only assistant message (empty text)
      {
        event_name: "message.assistant",
        message_id: "cite-only",
        occurred_at_ms: 1_700_000_006_000,
        display_text: "",
        resources: [{ kind: "citation", label: "Ref", uri: "https://ref.example/1" }],
        payload: { role: "assistant" },
      },
    ]);

    expect(items.map((i) => i.messageId)).toEqual(["dup-1", "widget-only-id", "cite-only"]);
    expect(items[0]?.text).toBe("最新版本正文");
    expect(items[0]?.citations?.[0]?.uri).toBe("https://docs.example/a");
    expect(items[1]?.presentations?.[0]?.id).toBe("widget-only-id");
    expect(items[2]?.text).toBe("");
    expect(items[2]?.citations?.[0]?.uri).toBe("https://ref.example/1");
  });

  it("emits presentation events and citations in MuseTurn and backfills them in MuseChatStore", async () => {
    const turn = new MuseTurn({ sessionId: "s-1", ownsChat: true });
    turn.acknowledge({
      messageId: "u-1",
      raw: { result: { message_id: "u-1", session_id: "s-1", is_thread: true } },
    });
    const events = turn.feed({
      type: "event",
      event: "delta.presentation",
      payload: {
        session_id: "s-1",
        is_thread: true,
        id: "widget-9",
        message_id: "m-9",
        kind: "file",
        data: { file: { label: "报告", mime: "text/markdown", byte_len: 1200, path: "sandbox://workspace/report.md" } },
      },
      raw: { type: "event", event: "delta.presentation", payload: {} },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("presentation");

    const dir = await makeTempDir();
    const store = new MuseChatStore(join(dir, "chats.json"));
    await store.mergeMainHistory([
      {
        id: "msg:a1",
        role: "assistant",
        text: "正文",
        createdAt: "2026-12-25T02:00:00.000Z",
        done: true,
      },
    ]);
    const updated = await store.mergeMainHistory([
      {
        id: "msg:a1",
        role: "assistant",
        text: "正文",
        createdAt: "2026-12-25T02:00:00.000Z",
        done: true,
        citations: [{ label: "Docs", uri: "https://example.com/doc", domain: "example.com" }],
      },
      {
        id: "pres:widget-9",
        role: "assistant",
        text: "",
        createdAt: "2026-12-25T02:00:05.000Z",
        updatedAt: "2026-12-25T02:00:05.000Z",
        done: true,
        presentations: [{ kind: "file", id: "widget-9", label: "报告", mime: "text/markdown", byteLen: 1200 }],
      },
    ]);
    expect(updated).toBe(true);

    // Repeating mergeMainHistory when incoming omits citations must be idempotent (returns false).
    const noop = await store.mergeMainHistory([
      {
        id: "msg:a1",
        role: "assistant",
        text: "正文",
        createdAt: "2026-12-25T02:00:00.000Z",
        done: true,
      },
    ]);
    expect(noop).toBe(false);

    // A stale history snapshot for a presentation card must not clobber a newer/terminal live state or jump its createdAt.
    await store.upsertMessage(MAIN_MUSE_SESSION_ID, {
      id: "pres:browser-live",
      role: "assistant",
      text: "",
      createdAt: "2026-12-25T02:01:00.000Z",
      updatedAt: "2026-12-25T02:02:00.000Z",
      done: true,
      presentations: [{ kind: "browser_task", id: "browser-live", title: "浏览器", status: "stopped", displayStatus: "已停止" }],
    });
    const staleIgnored = await store.mergeMainHistory([
      {
        id: "pres:browser-live",
        role: "assistant",
        text: "",
        createdAt: "2026-12-25T02:01:30.000Z",
        updatedAt: "2026-12-25T02:01:30.000Z",
        done: true,
        presentations: [{ kind: "browser_task", id: "browser-live", title: "浏览器", status: "running", displayStatus: "运行中" }],
      },
    ]);
    expect(staleIgnored).toBe(false);

    const main = await store.getSession(MAIN_MUSE_SESSION_ID);
    expect(main?.messages).toHaveLength(3);
    expect(main?.messages[0]?.citations).toHaveLength(1);
    expect(main?.messages[1]?.presentations?.[0]?.kind).toBe("file");
    const liveCard = main?.messages[2];
    expect(liveCard?.createdAt).toBe("2026-12-25T02:01:00.000Z");
    expect(liveCard?.presentations?.[0]?.kind === "browser_task" && liveCard.presentations[0].status).toBe("stopped");
  });

  it("sanitizes malformed or unsafe persisted presentations and citations when loading chats.json", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "chats.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        selectedVmId: null,
        sessions: [
          {
            id: MAIN_MUSE_SESSION_ID,
            kind: "main",
            title: "Muse 主对话",
            autoTitle: false,
            createdAt: "2026-12-25T00:00:00.000Z",
            updatedAt: "2026-12-25T00:00:00.000Z",
            initializedOnServer: true,
            messages: [
              {
                id: "msg:bad-1",
                role: "assistant",
                text: "已持久化消息",
                createdAt: "2026-12-25T00:00:01.000Z",
                done: true,
                presentations: "not-an-array",
                citations: [
                  { label: "XSS", uri: "javascript:alert(1)", domain: "trusted.example" },
                  { label: "Good", uri: "https://real.example/x", domain: "fake.example" },
                ],
              },
              {
                id: "pres:bad-2",
                role: "assistant",
                text: "",
                createdAt: "2026-12-25T00:00:02.000Z",
                done: true,
                presentations: [
                  { kind: "browser_task", id: "b-1", title: "浏览器", url: "javascript:alert(1)", domain: "safe.example" },
                  { kind: "unknown", id: "u-1" },
                ],
              },
            ],
          },
        ],
      }),
    );

    const store = new MuseChatStore(file);
    const main = await store.getSession(MAIN_MUSE_SESSION_ID);
    expect(main?.messages).toHaveLength(2);
    expect(main?.messages[0]?.presentations).toBeUndefined();
    expect(main?.messages[0]?.citations).toEqual([
      { label: "Good", uri: "https://real.example/x", domain: "real.example" },
    ]);
    expect(main?.messages[1]?.presentations).toEqual([
      { kind: "browser_task", id: "b-1", title: "浏览器", domain: "safe.example" },
    ]);
  });
});

describe("MuseChatStore", () => {
  it("keeps main session pinned, auto-titles new side sessions, and persists across reloads", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "chats.json");
    const store = new MuseChatStore(file, () => new Date("2026-11-18T10:00:00.000Z"));

    const initial = await store.listSessions();
    expect(initial.map((s) => s.id)).toEqual([MAIN_MUSE_SESSION_ID]);

    const side = await store.createSideSession();
    expect(side.kind).toBe("side");
    expect(side.initializedOnServer).toBe(false);

    await store.upsertMessage(side.id, {
      id: "m1",
      role: "user",
      text: "帮我整理今天下午的会议纪要",
      createdAt: "2026-11-18T10:01:00.000Z",
      done: true,
    });

    const reloaded = new MuseChatStore(file);
    const after = await reloaded.getSession(side.id);
    expect(after?.title).toBe("帮我整理今天下午的会议纪要");
    expect(after?.messages.length).toBe(1);
  });

  it("pins only in-flight local messages to the end; undelivered ones sort by time", async () => {
    const dir = await makeTempDir();
    const store = new MuseChatStore(join(dir, "chats.json"));
    const local = (id: string, at: string) => ({
      id: `local:${id}`,
      role: "user" as const,
      text: id,
      createdAt: at,
      done: true,
      origin: "local" as const,
    });
    await store.upsertMessage(MAIN_MUSE_SESSION_ID, local("failed", "2026-11-18T09:11:00.000Z"));
    await store.upsertMessage(MAIN_MUSE_SESSION_ID, local("sending", "2026-11-18T09:30:00.000Z"));
    expect(await store.markUndelivered(MAIN_MUSE_SESSION_ID, "local:failed", "发送失败")).toBe(true);
    expect(await store.markUndelivered(MAIN_MUSE_SESSION_ID, "local:missing", "发送失败")).toBe(false);

    await store.mergeMainHistory([
      { id: "msg:a", role: "assistant", text: "a", createdAt: "2026-11-18T09:00:00.000Z", done: true },
      { id: "msg:b", role: "assistant", text: "b", createdAt: "2026-11-18T15:00:00.000Z", done: true },
    ]);
    const main = await store.getSession(MAIN_MUSE_SESSION_ID);
    expect(main?.messages.map((m) => m.id)).toEqual(["msg:a", "local:failed", "msg:b", "local:sending"]);
    expect(main?.messages[1]?.error).toBe("发送失败");
  });

  it("marks main-chat local messages left over from a previous run as undelivered on load", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "chats.json");
    const store = new MuseChatStore(file);
    const side = await store.createSideSession();
    const message = {
      id: "local:x",
      role: "user" as const,
      text: "hi",
      createdAt: "2026-11-18T09:11:00.000Z",
      done: true,
    };
    await store.upsertMessage(MAIN_MUSE_SESSION_ID, message);
    await store.upsertMessage(side.id, message);
    await store.flush();

    const reloaded = new MuseChatStore(file);
    const main = await reloaded.getSession(MAIN_MUSE_SESSION_ID);
    expect(main?.messages[0]?.error).toBeTruthy();
    const sideAfter = await reloaded.getSession(side.id);
    expect(sideAfter?.messages[0]?.error).toBeUndefined();
  });
});

describe("MuseWakePolicy", () => {
  it("holds a refusal for ten minutes per VM and spaces wake attempts across VMs", async () => {
    let time = 0;
    const policy = new MuseWakePolicy(() => time);
    const calls: string[] = [];
    const request = (vm: string) => policy.request({
      wakeVM: async (id) => {
        calls.push(id);
        return { ok: id === "b", status: id === "b" ? 200 : 403, headers: new Headers() };
      },
    }, vm, "SUSPENDED");
    await expect(request("a")).rejects.toBeInstanceOf(MuseVmSuspendedError);
    time = 29_999;
    await expect(request("b")).rejects.toBeInstanceOf(MuseVmSuspendedError);
    time++;
    await request("b");
    time = 599_999;
    await expect(request("a")).rejects.toBeInstanceOf(MuseVmSuspendedError);
    expect(calls).toEqual(["a", "b"]);
    time++;
    await expect(request("a")).rejects.toBeInstanceOf(MuseVmSuspendedError);
    expect(calls).toEqual(["a", "b", "a"]);
  });

  it("honors server-relative dates, exponential rate limits, a one-hour ceiling and cancellation", async () => {
    let time = 0;
    const policy = new MuseWakePolicy(() => time);
    let calls = 0;
    const request = (status: number, headers: Record<string, string> = {}, signal?: AbortSignal) =>
      policy.request({ wakeVM: async () => {
        calls++;
        return { status, ok: status === 200, headers: new Headers(headers) };
      } }, "a", "SUSPENDED", signal);
    await expect(request(503, {
      date: "Mon, 01 Jan 2024 12:00:00 GMT", "retry-after": "Mon, 01 Jan 2024 12:03:00 GMT",
    })).rejects.toMatchObject({ retryAfterMs: 180_000 });
    time += 180_000;
    await expect(request(429)).rejects.toMatchObject({ retryAfterMs: 360_000 });
    time += 360_000;
    await expect(request(429, { "retry-after": "86400" })).rejects.toMatchObject({ retryAfterMs: 3_600_000 });
    time += 3_600_000;
    await expect(request(200, {}, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
    expect(calls).toBe(3);
    await request(200);
    time += 30_000;
    await expect(request(429)).rejects.toMatchObject({ retryAfterMs: 60_000 });
    time += 60_000;
    await expect(request(422)).rejects.toBeInstanceOf(MuseVmSuspendedError);
  });
});

describe("MuseDeckRuntime", () => {
  function stubClient(id: string): MuseClientLike {
    const vm = { id, name: id, url: "wss://example.invalid", isDefault: true };
    return {
      closed: false, vm, vms: [vm],
      onDisconnect: () => () => {},
      close() {},
      sendMessage: async () => { throw new Error("unexpected send"); },
      subscribe: async () => ({ close() {}, async *[Symbol.asyncIterator]() {} }),
      chat: async function* () {},
    };
  }

  async function writeDummyCredentials(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "identity.json"), JSON.stringify({ mac: "02:aa:bb:cc:dd:ee" }));
    await writeFile(
      join(dir, "pairing.json"),
      JSON.stringify({
        access_token: "acc_test",
        refresh_token: "ref_test",
        token_type: "device",
        sdk_token_hint: "mgst_1234567",
      }),
    );
  }

  it("keeps local history available and rediscovers the VM during a wake hold, without an app", async () => {
    const dir = await makeTempDir();
    await writeDummyCredentials(join(dir, "deck", "muse"));
    let time = 0;
    let running = false;
    let wakes = 0;
    const runtime = new MuseDeckRuntime({
      dataDir: dir,
      homeDir: dir,
      platform: "linux",
      now: () => new Date(time),
      connectClient: async (opts) => {
        if (!running) {
          await opts.wakePolicy!.request({
            wakeVM: async () => {
              wakes++;
              return { ok: false, status: 401, headers: new Headers() };
            },
          }, "vm-1", "SUSPENDED");
        }
        return stubClient("vm-1");
      },
    });
    try {
      const retry = async () => (await runtime.action({ action: "reconnect" })).overview;
      await expect(runtime.send({ sessionId: MAIN_MUSE_SESSION_ID, text: "initial draft" })).rejects.toBeInstanceOf(MuseVmSuspendedError);
      const waiting = (await runtime.action({ action: "select-vm", vmId: "vm-1" })).overview;
      expect(waiting.connection).toBe("waiting");
      expect(waiting.paired).toBe(true);
      expect(waiting.connectionError).not.toContain("App");
      expect(await runtime.session(MAIN_MUSE_SESSION_ID)).toBeTruthy();
      await expect(runtime.send({ sessionId: MAIN_MUSE_SESSION_ID, text: "draft" })).rejects.toBeInstanceOf(MuseVmSuspendedError);
      expect((await runtime.session(MAIN_MUSE_SESSION_ID))?.messages).toHaveLength(0);
      time = 599_999;
      expect((await retry()).connection).toBe("waiting");
      expect(wakes).toBe(1);
      time++;
      expect((await retry()).connection).toBe("waiting");
      expect(wakes).toBe(2);
      running = true;
      expect((await retry()).connection).toBe("connected");
      expect(wakes).toBe(2);
    } finally {
      runtime.stop();
    }
  });

  it("retries a network failure and a dropped connection only while subscribed", async () => {
    const dir = await makeTempDir();
    await writeDummyCredentials(join(dir, "deck", "muse"));
    let calls = 0;
    let disconnect: (error: Error) => void = () => {};
    const connected = Promise.withResolvers<void>();
    const reconnected = Promise.withResolvers<void>();
    const runtime = new MuseDeckRuntime({
      dataDir: dir, homeDir: dir,
      connectClient: async () => {
        if (++calls === 1) throw new MuseNetworkError("offline");
        const client = stubClient(String(calls));
        client.onDisconnect = (listener) => {
          disconnect = listener;
          if (calls === 2) connected.resolve();
          if (calls === 3) reconnected.resolve();
          return () => {};
        };
        return client;
      },
    });
    try {
      const leave = runtime.subscribeStream(() => {});
      const leaveSecond = runtime.subscribeStream(() => {});
      await runtime.overview();
      await connected.promise;
      leaveSecond();
      disconnect(new Error("lost"));
      await reconnected.promise;
      expect((await runtime.overview()).vm?.id).toBe("3");
      disconnect(new Error("lost again"));
      leave();
      await Bun.sleep(1_100);
      expect(calls).toBe(3);
    } finally {
      runtime.stop();
    }
  });

  it("does not retry a permanent account rejection in the background", async () => {
    const dir = await makeTempDir();
    await writeDummyCredentials(join(dir, "deck", "muse"));
    let calls = 0;
    const failed = Promise.withResolvers<void>();
    const runtime = new MuseDeckRuntime({
      dataDir: dir, homeDir: dir,
      connectClient: async () => {
        calls++;
        throw new MuseHttpError(401, "/fetch_vms");
      },
    });
    try {
      runtime.subscribeStream((event) => {
        if (event.type === "overview" && event.overview.connection === "error") failed.resolve();
      });
      await failed.promise;
      await Bun.sleep(1_100);
      expect(calls).toBe(1);
    } finally {
      runtime.stop();
    }
  });

  it("discards a late connection after manual reconnect instead of replacing the active VM", async () => {
    const dir = await makeTempDir();
    await writeDummyCredentials(join(dir, "deck", "muse"));
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<MuseClientLike>();
    const stale = stubClient("stale");
    let closed = false;
    stale.close = () => { closed = true; };
    let calls = 0;
    const runtime = new MuseDeckRuntime({
      dataDir: dir, homeDir: dir,
      connectClient: async () => {
        started.resolve();
        return ++calls === 1 ? delayed.promise : stubClient("current");
      },
    });
    try {
      const first = runtime.action({ action: "reconnect" });
      await started.promise;
      await runtime.action({ action: "reconnect" });
      delayed.resolve(stale);
      await expect(first).rejects.toThrow("连接已取消");
      expect(closed).toBe(true);
      const view = await runtime.overview();
      expect(view.vm?.id).toBe("current");
      expect(view.connection).toBe("connected");
    } finally {
      runtime.stop();
    }
  });

  it("imports external pairing, creates a side chat (sendMessage before subscribe on first turn), and syncs phone app messages on Main Chat", async () => {
    const dir = await makeTempDir();
    const externalDir = join(dir, "external-pair");
    await writeDummyCredentials(externalDir);

    const callOrder: string[] = [];
    const mainSubscribers = new Set<(ev: ChatEvent) => void>();

    const fakeClient: MuseClientLike = {
      closed: false,
      vm: { id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true },
      vms: [{ id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true }],
      onDisconnect: () => () => {},
      close: () => {},
      sendMessage: async (message, options) => {
        callOrder.push(`send:${options?.sessionId ?? "main"}:${message}`);
        return {
          messageId: "u-ack-1",
          raw: {
            result: {
              message_id: "u-ack-1",
              ...(options?.sessionId ? { session_id: options.sessionId, is_thread: true } : {}),
            },
          },
        };
      },
      subscribe: async (options) => {
        callOrder.push(`subscribe:${options?.sessionId ?? "main"}`);
        if (options?.sessionId) {
          // Side chat first turn subscription yields assistant reply then task completed.
          const sideId = options.sessionId;
          return {
            close: () => {},
            async *[Symbol.asyncIterator]() {
              yield {
                type: "event",
                event: "delta.text_append",
                seq: 1,
                payload: { session_id: sideId, message_id: "a-side-1", text: "你好，这是子会话回复" },
                raw: {},
              };
              yield {
                type: "event",
                event: "delta.message_done",
                seq: 2,
                payload: {
                  session_id: sideId,
                  message_id: "a-side-1",
                  display_text: "你好，这是子会话回复！",
                },
                raw: {},
              };
              yield {
                type: "event",
                event: "task.status",
                seq: 3,
                payload: { session_id: sideId, task_id: "t-1", status: "completed", reply_to_message_id: "u-ack-1" },
                raw: {},
              };
            },
          };
        }
        // Main chat background subscription stays open to receive phone Muse App events.
        const queue: ChatEvent[] = [];
        let wake: (() => void) | undefined;
        let closed = false;
        const push = (ev: ChatEvent): void => {
          queue.push(ev);
          wake?.();
        };
        mainSubscribers.add(push);
        options?.signal?.addEventListener("abort", () => {
          closed = true;
          mainSubscribers.delete(push);
          wake?.();
        });
        return {
          close: () => {
            closed = true;
            mainSubscribers.delete(push);
            wake?.();
          },
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              const item = queue.shift();
              if (item) yield item;
              else await new Promise<void>((r) => { wake = r; });
            }
          },
        };
      },
      chat: async function* (_message, options) {
        callOrder.push(`chat:${options?.sessionId ?? "main"}`);
        yield {
          type: "reply",
          messageId: "a-side-2",
          text: "第二轮回复",
          streamed: "第二轮回复",
          done: true,
          bound: true,
        };
        yield { type: "task-finished" };
      },
    };

    const runtime = new MuseDeckRuntime({
      dataDir: dir,
      homeDir: dir,
      platform: "darwin",
      externalDir,
      connectClient: async () => fakeClient,
    });

    try {
      const before = await runtime.overview();
      expect(before.paired).toBe(false);
      expect(before.hasExternalPairing).toBe(true);

      const imported = await runtime.action({ action: "pair-import" });
      expect(imported.overview.paired).toBe(true);
      expect(imported.overview.connection).toBe("connected");

      // Create a side chat and send first message: must call sendMessage BEFORE subscribe(sideId)!
      const created = await runtime.action({ action: "session-create" });
      const sideId = created.createdSessionId!;
      expect(sideId).toBeTruthy();

      await runtime.send({ sessionId: sideId, text: "第一句话" });
      // Wait for async turn to settle
      for (let i = 0; i < 40; i++) {
        const s = await runtime.session(sideId);
        if (!s?.busy) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const sideSendIdx = callOrder.indexOf(`send:${sideId}:第一句话`);
      const sideSubIdx = callOrder.indexOf(`subscribe:${sideId}`);
      expect(sideSendIdx).toBeGreaterThanOrEqual(0);
      expect(sideSubIdx).toBeGreaterThan(sideSendIdx);

      const afterFirst = await runtime.session(sideId);
      expect(afterFirst?.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
        "user:第一句话",
        "assistant:你好，这是子会话回复！",
      ]);

      // Second message on the same side chat uses `chat()` with ownsChat!
      await runtime.send({ sessionId: sideId, text: "第二句话" });
      for (let i = 0; i < 40; i++) {
        const s = await runtime.session(sideId);
        if (!s?.busy) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(callOrder).toContain(`chat:${sideId}`);
      const afterSecond = await runtime.session(sideId);
      expect(afterSecond?.messages.length).toBe(4);

      // Simulate a message typed on the user's phone Muse App arriving on Main Chat!
      for (const sub of mainSubscribers) {
        sub({
          type: "event",
          event: "message.user",
          seq: 10,
          payload: { message_id: "phone-u-1", role: "user", display_text: "手机上发的消息" },
          raw: {},
        });
        sub({
          type: "event",
          event: "message.assistant",
          seq: 11,
          payload: { message_id: "phone-a-1", role: "assistant", display_text: "同步到电脑的 Muse 回复" },
          raw: {},
        });
      }
      await new Promise((r) => setTimeout(r, 40));

      const mainDetail = await runtime.session(MAIN_MUSE_SESSION_ID);
      expect(mainDetail?.messages.map((m) => `${m.role}(${m.origin}):${m.text}`)).toEqual([
        "user(app):手机上发的消息",
        "assistant(app):同步到电脑的 Muse 回复",
      ]);
      expect(MuseTurn).toBeDefined();
    } finally {
      runtime.stop();
    }
  });

  it("handles Main Chat parentless replies with real UUID session_id (is_thread: false) and backfills /chat/history", async () => {
    const dir = await makeTempDir();
    const museDir = join(dir, "deck", "muse");
    await writeDummyCredentials(museDir);

    const MAIN_UUID = "c6f7534f-12cc-4b6b-8c90-8ab3a5212a29";
    const subscribers = new Set<(ev: ChatEvent) => void>();

    const fakeClient: MuseClientLike = {
      closed: false,
      vm: { id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true },
      vms: [{ id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true }],
      onDisconnect: () => () => {},
      close: () => {},
      fetchHistory: async () => [
        {
          messageId: "hist-prev-1",
          role: "assistant",
          text: "较早的提醒通知",
          occurredAtMs: 1_700_000_000_500,
        },
        {
          messageId: "hist-u-1",
          role: "user",
          text: "谈谈你对我的了解",
          occurredAtMs: 1_700_000_001_000,
        },
        {
          messageId: "hist-a-1",
          role: "assistant",
          text: "这是历史回复正文",
          occurredAtMs: 1_700_000_002_000,
        },
      ],
      sendMessage: async () => {
        setTimeout(() => {
          for (const push of subscribers) {
            push({
              type: "event",
              event: "message.assistant",
              seq: 20,
              payload: {
                session_id: MAIN_UUID,
                is_thread: false,
                visibility: "public",
                role: "assistant",
                message_id: "assistant-msg-live-1",
                display_text: "这是主对话无父 ID 的实时回复！",
                display_text_ready: true,
              },
              raw: {},
            });
            push({
              type: "event",
              event: "task.status",
              seq: 21,
              payload: {
                session_id: MAIN_UUID,
                is_thread: false,
                task_id: "task-main-1",
                status: "completed",
              },
              raw: {},
            });
          }
        }, 10);
        return {
          messageId: "user-msg-live-1",
          raw: { result: { message_id: "user-msg-live-1", session_id: MAIN_UUID, is_thread: false } },
        };
      },
      subscribe: async (options) => {
        const queue: ChatEvent[] = [];
        let wake: (() => void) | undefined;
        let closed = false;
        const push = (ev: ChatEvent): void => {
          queue.push(ev);
          wake?.();
        };
        subscribers.add(push);
        options?.signal?.addEventListener("abort", () => {
          closed = true;
          subscribers.delete(push);
          wake?.();
        });
        return {
          close: () => {
            closed = true;
            subscribers.delete(push);
            wake?.();
          },
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              const item = queue.shift();
              if (item) yield item;
              else await new Promise<void>((r) => { wake = r; });
            }
          },
        };
      },
      chat: async function* () {},
    };

    const runtime = new MuseDeckRuntime({
      dataDir: dir,
      homeDir: dir,
      platform: "darwin",
      connectClient: async () => fakeClient,
    });

    try {
      await runtime.action({ action: "reconnect" });

      const afterHistory = await runtime.session(MAIN_MUSE_SESSION_ID);
      expect(afterHistory?.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
        "assistant:较早的提醒通知",
        "user:谈谈你对我的了解",
        "assistant:这是历史回复正文",
      ]);

      await runtime.send({ sessionId: MAIN_MUSE_SESSION_ID, text: "现在再回复我一句" });
      for (let i = 0; i < 40; i++) {
        const s = await runtime.session(MAIN_MUSE_SESSION_ID);
        if (!s?.busy) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const finalMain = await runtime.session(MAIN_MUSE_SESSION_ID);
      expect(finalMain?.busy).toBe(false);
      expect(finalMain?.messages.at(-1)?.text).toBe("这是主对话无父 ID 的实时回复！");
    } finally {
      runtime.stop();
    }
  });

  it("marks a Main Chat message as undelivered when sendMessage fails, so it no longer sticks to the end", async () => {
    const dir = await makeTempDir();
    const museDir = join(dir, "deck", "muse");
    await writeDummyCredentials(museDir);

    let history: Array<{ messageId: string; role: "user" | "assistant"; text: string; occurredAtMs: number }> = [];
    const fakeClient: MuseClientLike = {
      closed: false,
      vm: { id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true },
      vms: [{ id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true }],
      onDisconnect: () => () => {},
      close: () => {},
      fetchHistory: async () => history,
      sendMessage: async () => {
        throw new Error("网络断开");
      },
      subscribe: async (options) => {
        let wake: (() => void) | undefined;
        let closed = false;
        options?.signal?.addEventListener("abort", () => {
          closed = true;
          wake?.();
        });
        return {
          close: () => {
            closed = true;
            wake?.();
          },
          async *[Symbol.asyncIterator]() {
            while (!closed) await new Promise<void>((r) => { wake = r; });
          },
        };
      },
      chat: async function* () {},
    };

    const runtime = new MuseDeckRuntime({
      dataDir: dir,
      homeDir: dir,
      platform: "darwin",
      connectClient: async () => fakeClient,
    });

    try {
      await runtime.action({ action: "reconnect" });
      await runtime.send({ sessionId: MAIN_MUSE_SESSION_ID, text: "这条发不出去" });
      for (let i = 0; i < 40; i++) {
        const s = await runtime.session(MAIN_MUSE_SESSION_ID);
        if (!s?.busy) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const failed = (await runtime.session(MAIN_MUSE_SESSION_ID))?.messages.at(-1);
      expect(failed?.id.startsWith("local:")).toBe(true);
      expect(failed?.error).toContain("网络断开");

      history = [
        { messageId: "later-1", role: "assistant", text: "之后的回复", occurredAtMs: Date.now() + 60_000 },
      ];
      runtime.stop();
      const again = new MuseDeckRuntime({
        dataDir: dir,
        homeDir: dir,
        platform: "darwin",
        connectClient: async () => fakeClient,
      });
      try {
        await again.action({ action: "reconnect" });
        for (let i = 0; i < 40; i++) {
          const s = await again.session(MAIN_MUSE_SESSION_ID);
          if (s?.messages.some((m) => m.id === "msg:later-1")) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        const ids = (await again.session(MAIN_MUSE_SESSION_ID))?.messages.map((m) => m.id) ?? [];
        expect(ids.at(-1)).toBe("msg:later-1");
      } finally {
        again.stop();
      }
    } finally {
      runtime.stop();
    }
  });

  it("preserves intermediate-event citations on Main Chat background stream when final done omits resources", async () => {
    const dir = await makeTempDir();
    await writeDummyCredentials(join(dir, "deck", "muse"));
    const subscribers = new Set<(ev: ChatEvent) => void>();
    const fakeClient: MuseClientLike = {
      closed: false,
      vm: { id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true },
      vms: [{ id: "vm-1", name: "My Muse VM", url: "wss://hatch.metaaivm.com", isDefault: true }],
      onDisconnect: () => () => {},
      close: () => {},
      fetchHistory: async () => [],
      sendMessage: async () => { throw new Error("unexpected send"); },
      subscribe: async (options) => {
        const queue: ChatEvent[] = [];
        let wake: (() => void) | undefined;
        let closed = false;
        const push = (ev: ChatEvent): void => {
          queue.push(ev);
          wake?.();
        };
        subscribers.add(push);
        options?.signal?.addEventListener("abort", () => {
          closed = true;
          subscribers.delete(push);
          wake?.();
        });
        return {
          close: () => {
            closed = true;
            subscribers.delete(push);
            wake?.();
          },
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              const item = queue.shift();
              if (item) yield item;
              else await new Promise<void>((r) => { wake = r; });
            }
          },
        };
      },
      chat: async function* () {},
    };

    const runtime = new MuseDeckRuntime({
      dataDir: dir,
      homeDir: dir,
      platform: "darwin",
      connectClient: async () => fakeClient,
    });
    try {
      await runtime.action({ action: "reconnect" });
      await new Promise((r) => setTimeout(r, 20));
      for (const push of subscribers) {
        push({
          type: "event",
          event: "delta.text_append",
          payload: {
            message_id: "bg-cite-1",
            text: "参考文档",
            resources: [{ kind: "citation", label: "Spec", uri: "https://spec.example/v1" }],
          },
          raw: { occurred_at_ms: 1_700_000_010_000 },
        });
        push({
          type: "event",
          event: "delta.message_done",
          payload: {
            message_id: "bg-cite-1",
            display_text: "参考文档（完成）",
          },
          raw: { occurred_at_ms: 1_700_000_011_000 },
        });
      }
      await new Promise((r) => setTimeout(r, 40));
      const main = await runtime.session(MAIN_MUSE_SESSION_ID);
      const msg = main?.messages.find((m) => m.id === "msg:bg-cite-1");
      expect(msg?.text).toBe("参考文档（完成）");
      expect(msg?.done).toBe(true);
      expect(msg?.citations).toEqual([
        { label: "Spec", uri: "https://spec.example/v1", domain: "spec.example" },
      ]);
    } finally {
      runtime.stop();
    }
  });
});
