import { describe, expect, test } from "bun:test";

import {
  ClickCounter,
  ClipboardAssembler,
  ClipboardShortcuts,
  REMOTE_KEY_COMBOS,
  TrailingThrottle,
  ZOOM_MAX,
  ZOOM_MIN,
  chunkText,
  clampZoom,
  computeAnchoredZoomScroll,
  computeEdgePanVelocity,
  computeZoomedSurfaceSize,
  expandKeyCombo,
  isBlockedBrowserIceCandidate,
  isCommitKeyAfterCompositionEnd,
  isImeKeyEvent,
  isMacPlatform,
  mapKeyForRemote,
  prepareSdpForDirectP2p,
  roundNormalizedCoord,
  wheelScaleForDisplay,
  stepZoom,
  summarizeRtcStats,
} from "../../src/lib/remote-desktop-input.js";
import { RemoteFileClient, type FileChannelLike } from "../../src/lib/remote-desktop-files.js";

describe("远程桌面输入工具", () => {
  test("computeEdgePanVelocity 光标贴边才平移，越靠边越快，出界按最快", () => {
    // 1000×800 视口：边缘带 64px，最快 1400px/s
    expect(computeEdgePanVelocity(500, 400, 1000, 800)).toEqual({ vx: 0, vy: 0 });
    expect(computeEdgePanVelocity(70, 400, 1000, 800)).toEqual({ vx: 0, vy: 0 });
    const slow = computeEdgePanVelocity(990, 400, 1000, 800);
    const fast = computeEdgePanVelocity(999, 400, 1000, 800);
    expect(slow.vx).toBeGreaterThan(0);
    expect(fast.vx).toBeGreaterThan(slow.vx);
    expect(slow.vy).toBe(0);
    const corner = computeEdgePanVelocity(-50, -50, 1000, 800);
    expect(corner.vx).toBeCloseTo(-1400);
    expect(corner.vy).toBeCloseTo(-1400);
    expect(computeEdgePanVelocity(1200, 400, 1000, 800).vx).toBeCloseTo(1400);
    expect(computeEdgePanVelocity(10, 10, 0, 0)).toEqual({ vx: 0, vy: 0 });
  });

  test("ClickCounter 按间隔与位移统计连击，最多三击", () => {
    const counter = new ClickCounter();
    expect(counter.register(0, 10, 10, 0, 500)).toBe(1);
    expect(counter.register(0, 12, 11, 200, 500)).toBe(2);
    expect(counter.register(0, 12, 11, 400, 500)).toBe(3);
    expect(counter.register(0, 12, 11, 500, 500)).toBe(1);
    expect(counter.current).toBe(1);
    // 超时、换键、位移过大都重新计数
    expect(counter.register(0, 12, 11, 1200, 500)).toBe(1);
    expect(counter.register(2, 12, 11, 1300, 500)).toBe(1);
    expect(counter.register(2, 40, 11, 1400, 500)).toBe(1);
  });

  test("chunkText 不拆开代理对，拼回与原文一致", () => {
    const text = `ab${"😀".repeat(5)}cd`;
    const parts = chunkText(text, 3);
    expect(parts.join("")).toBe(text);
    for (const part of parts) {
      const last = part.charCodeAt(part.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
    expect(chunkText("short", 10)).toEqual(["short"]);
  });

  test("ClipboardAssembler 乱序分片也能重组", () => {
    const asm = new ClipboardAssembler();
    expect(asm.push({ text: "B", chunk: { id: "x", i: 1, n: 3 } })).toBeNull();
    expect(asm.push({ text: "A", chunk: { id: "x", i: 0, n: 3 } })).toBeNull();
    expect(asm.push({ text: "A", chunk: { id: "x", i: 0, n: 3 } })).toBeNull();
    expect(asm.push({ text: "C", chunk: { id: "x", i: 2, n: 3 } })).toBe("ABC");
    expect(asm.push({ text: "plain" })).toBe("plain");
    // 新 id 丢弃旧的半截
    asm.push({ text: "1", chunk: { id: "old", i: 0, n: 2 } });
    expect(asm.push({ text: "Z", chunk: { id: "new", i: 0, n: 1 } })).toBe("Z");
  });

  test("mapKeyForRemote 互换 Ctrl 与 ⌘", () => {
    const mods = { meta: false, ctrl: true, alt: false, shift: true };
    expect(mapKeyForRemote("ControlLeft", mods, true)).toEqual({
      code: "MetaLeft",
      mods: { meta: true, ctrl: false, alt: false, shift: true },
    });
    expect(mapKeyForRemote("KeyC", mods, false)).toEqual({ code: "KeyC", mods });
  });

  test("远端复制后立即粘贴、重复粘贴都不取本机旧内容，切出窗口后恢复本机粘贴", () => {
    const shortcuts = new ClipboardShortcuts();
    const command = { meta: true, ctrl: false, alt: false, shift: false };
    expect(shortcuts.route("KeyV", command, true)).toBe("local-paste");
    expect(shortcuts.route("KeyV", { ...command, shift: true }, true)).toBe("local-paste");
    expect(shortcuts.route("KeyC", command, true)).toBe("copy");
    expect(shortcuts.route("KeyV", command, true)).toBe("remote-paste");
    expect(shortcuts.route("KeyV", command, true)).toBe("remote-paste");
    expect(shortcuts.route("KeyV", { ...command, shift: true }, true)).toBe("remote-paste");
    shortcuts.reset();
    expect(shortcuts.route("KeyV", command, true)).toBe("local-paste");
    expect(shortcuts.route("KeyV", command, false)).toBe("remote-paste");
  });

  test("不经键盘的远端复制也优先粘贴远端内容，本机重新复制后解除", () => {
    const shortcuts = new ClipboardShortcuts();
    shortcuts.markRemote();
    expect(shortcuts.route("KeyV", { meta: true }, true)).toBe("remote-paste");
    shortcuts.reset();
    expect(shortcuts.route("KeyV", { meta: true }, true)).toBe("local-paste");
  });

  test("按映射后的 ⌘ 识别复制和剪切，不把终端 Ctrl+C 或其他快捷键当复制", () => {
    const shortcuts = new ClipboardShortcuts();
    const control = { meta: false, ctrl: true, alt: false, shift: false };
    const command = mapKeyForRemote("KeyC", control, true).mods;
    expect(shortcuts.route("KeyC", control, true)).toBeNull();
    expect(shortcuts.route("KeyC", { ...command, shift: true }, true)).toBeNull();
    expect(shortcuts.route("KeyV", { ...command, alt: true }, true)).toBeNull();
    expect(shortcuts.route("KeyV", command, true)).toBe("local-paste");
    expect(shortcuts.route("KeyX", command, true)).toBe("copy");
    expect(shortcuts.route("KeyV", command, true)).toBe("remote-paste");
  });

  test("isImeKeyEvent 与 isMacPlatform", () => {
    expect(isImeKeyEvent({ keyCode: 229 })).toBe(true);
    expect(isImeKeyEvent({ isComposing: true })).toBe(true);
    expect(isImeKeyEvent({ key: "a", keyCode: 65 })).toBe(false);
    expect(isMacPlatform({ platform: "MacIntel" })).toBe(true);
    expect(isMacPlatform({ platform: "Win32", userAgent: "Windows NT" })).toBe(false);
    expect(isMacPlatform(undefined)).toBe(false);
  });

  test("isCommitKeyAfterCompositionEnd 只拦 compositionend 前后极短时间内的空格/回车", () => {
    expect(isCommitKeyAfterCompositionEnd({ code: "Space", timeStamp: 1002 }, 1000)).toBe(true);
    expect(isCommitKeyAfterCompositionEnd({ code: "Enter", timeStamp: 1001 }, 1000)).toBe(true);
    expect(isCommitKeyAfterCompositionEnd({ code: "Space", timeStamp: 1200 }, 1000)).toBe(false);
    expect(isCommitKeyAfterCompositionEnd({ code: "KeyA", timeStamp: 1001 }, 1000)).toBe(false);
    expect(isCommitKeyAfterCompositionEnd({ code: "Space", timeStamp: 5 }, Number.NEGATIVE_INFINITY)).toBe(false);
  });

  test("expandKeyCombo 依次按下、逆序抬起并带上修饰键状态", () => {
    const steps = expandKeyCombo(["MetaLeft", "ShiftLeft", "Digit5"]);
    expect(steps.map((s) => `${s.t}:${s.code}`)).toEqual([
      "kd:MetaLeft",
      "kd:ShiftLeft",
      "kd:Digit5",
      "ku:Digit5",
      "ku:ShiftLeft",
      "ku:MetaLeft",
    ]);
    expect(steps[2]).toMatchObject({ meta: true, shift: true, ctrl: false });
    expect(steps[4]).toMatchObject({ meta: true, shift: false });
    expect(steps[5]).toMatchObject({ meta: false });
    expect(new Set(REMOTE_KEY_COMBOS.map((c) => c.id)).size).toBe(REMOTE_KEY_COMBOS.length);
  });

  test("TrailingThrottle 间隔内只发最新值，支持动态调整间隔与 flush", () => {
    let now = 0;
    const sent: number[] = [];
    const throttle = new TrailingThrottle<number>(4, (v) => sent.push(v), () => now);
    throttle.push(1);
    now = 1;
    throttle.push(2);
    throttle.push(3);
    expect(sent).toEqual([1]);
    throttle.flush();
    expect(sent).toEqual([1, 3]);
    throttle.flush();
    expect(sent).toEqual([1, 3]);
    throttle.setIntervalMs(16);
    now = 10;
    // 距离上次 flush(now=1) 仅过 9ms < 16ms，不会立即发，进入尾帧等待
    throttle.push(4);
    expect(sent).toEqual([1, 3]);
    now = 20;
    throttle.push(5);
    expect(sent).toEqual([1, 3, 5]);
    throttle.cancel();
  });

  test("画面缩放计算：支持缩小(<100%)、放大(>100%)、1:1 与鼠标锚点保位滚动", () => {
    expect(clampZoom(0.1)).toBe(ZOOM_MIN);
    expect(clampZoom(9)).toBe(ZOOM_MAX);
    expect(clampZoom(1.008)).toBe(1);
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(roundNormalizedCoord(0.123456789)).toBe(0.12346);

    // 默认 fit 100%：不设自定义像素尺寸，不产生滚动条
    const fit100 = computeZoomedSurfaceSize(1200, 800, 1920, 1080, "fit", 1);
    expect(fit100).toEqual({ width: 1200, height: 800, isCustomSize: false, overflows: false });

    // 缩小到 50%：1920x1080 在 1200x800 内 fit 盒为 1200x675，再乘 0.5 -> 600x338，居中无溢出
    const fit50 = computeZoomedSurfaceSize(1200, 800, 1920, 1080, "fit", 0.5);
    expect(fit50).toEqual({ width: 600, height: 338, isCustomSize: true, overflows: false });

    // 放大到 200%：2400x1350 超出 1200x800 视口，启用滚动与平移
    const fit200 = computeZoomedSurfaceSize(1200, 800, 1920, 1080, "fit", 2);
    expect(fit200).toEqual({ width: 2400, height: 1350, isCustomSize: true, overflows: true });

    // 锚点滚动：在 1200x675 画面（视口 1200x800，上下各留白 62.5px）上鼠标指在 (900, 400)，即水平 75%、垂直 50% 处放大到 2400x1350
    const scroll = computeAnchoredZoomScroll({
      viewportWidth: 1200,
      viewportHeight: 800,
      oldWidth: 1200,
      oldHeight: 675,
      newWidth: 2400,
      newHeight: 1350,
      scrollLeft: 0,
      scrollTop: 0,
      anchorX: 900,
      anchorY: 400,
    });
    // 水平：0.75 * 2400 - 900 = 900；垂直：0.5 * 1350 - 400 = 275
    expect(scroll).toEqual({ scrollLeft: 900, scrollTop: 275 });
  });

  test("summarizeRtcStats 计算帧率、码率、丢包与链路", () => {
    const report = (bytes: number, frames: number, lost: number, received: number) => [
      { id: "T", type: "transport", selectedCandidatePairId: "P" },
      { id: "P", type: "candidate-pair", state: "succeeded", currentRoundTripTime: 0.042, localCandidateId: "L", remoteCandidateId: "R" },
      { id: "L", type: "local-candidate", candidateType: "host" },
      { id: "R", type: "remote-candidate", candidateType: "relay" },
      {
        id: "V",
        type: "inbound-rtp",
        kind: "video",
        bytesReceived: bytes,
        framesDecoded: frames,
        packetsLost: lost,
        packetsReceived: received,
        jitterBufferDelay: frames * 0.01,
        jitterBufferEmittedCount: frames,
        totalDecodeTime: frames * 0.002,
        frameWidth: 2560,
        frameHeight: 1600,
        freezeCount: lost * 2,
        totalFreezesDuration: lost * 0.678,
        nackCount: lost * 5,
        pliCount: lost,
        framesDropped: lost * 3,
        fecPacketsReceived: lost * 7,
        fecPacketsDiscarded: lost * 4,
      },
    ];
    const first = summarizeRtcStats(report(0, 0, 0, 0), null, 0);
    expect(first.view.rttMs).toBe(42);
    expect(first.view.relay).toBe(true);
    expect(first.view.freezeCount).toBe(0);
    const second = summarizeRtcStats(report(1_000_000, 60, 1, 99), first.sample, 1000);
    expect(second.view.fps).toBe(60);
    expect(second.view.bitrateBps).toBe(8_000_000);
    expect(second.view.lossPct).toBe(1);
    expect(second.view.jitterBufferMs).toBe(10);
    expect(second.view.decodeMs).toBe(2);
    expect(second.view.width).toBe(2560);
    // 冻结、NACK、PLI、丢帧为连接累计值，原样透出（冻结时长保留 1 位小数）
    expect(second.view.freezeCount).toBe(2);
    expect(second.view.freezeSec).toBe(0.7);
    expect(second.view.nackCount).toBe(5);
    expect(second.view.pliCount).toBe(1);
    expect(second.view.framesDropped).toBe(3);
    expect(second.view.fecReceived).toBe(7);
    expect(second.view.fecDiscarded).toBe(4);
  });
});

class FakeChannel implements FileChannelLike {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType = "blob";
  sent: Array<string | Uint8Array> = [];
  #onMessage: ((event: { data: unknown }) => void) | null = null;
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") this.sent.push(data);
    else if (data instanceof ArrayBuffer) this.sent.push(new Uint8Array(data));
    else this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    if (type === "message") this.#onMessage = listener;
  }
  removeEventListener(): void {}
  emit(data: unknown): void {
    this.#onMessage?.({ data });
  }
  json(): Array<Record<string, unknown>> {
    return this.sent.filter((s): s is string => typeof s === "string").map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("RemoteFileClient", () => {
  test("下载写入后报错会清理旧分片，重试使用新标识并保留文件夹", async () => {
    const channel = new FakeChannel();
    const writes: string[] = [];
    const cancelled: string[] = [];
    const sink = Object.assign(async ({ token }: { token: string }) => {
      writes.push(token);
      return undefined;
    }, { abort: async (token: string) => { cancelled.push(token); } });
    const client = new RemoteFileClient(channel, { shared: true, onUpdate: () => {}, sink });
    client.download({ name: "report", path: "docs/report", size: 4 * 1024 * 1024 }, "docs/report");
    const id = channel.json()[0]!.id;
    channel.emit(JSON.stringify({ t: "meta", id, name: "report", size: 4 * 1024 * 1024 }));
    channel.emit(new ArrayBuffer(4 * 1024 * 1024));
    channel.emit(JSON.stringify({ t: "error", id, message: "文件已变化" }));
    client.resume(client.items[0]!.id);
    const retry = channel.json().at(-1)!.id;
    channel.emit(JSON.stringify({ t: "meta", id: retry, name: "report", size: 1 }));
    channel.emit(new Uint8Array([5]).buffer);
    channel.emit(JSON.stringify({ t: "done", id: retry }));
    await tick();
    expect(cancelled).toEqual([writes[0]!]);
    expect(writes).toHaveLength(2);
    expect(writes[0]).not.toBe(writes[1]);
    expect(writes[1]).toStartWith("folder-");
    expect(client.items[0]!.status).toBe("done");
  });

  test("分页浏览支持下一页，整夹下载拒绝只传一页", async () => {
    const channel = new FakeChannel();
    const client = new RemoteFileClient(channel, { shared: true, onUpdate: () => {}, sink: async () => undefined });
    const page = client.listPage("docs", 1);
    expect(channel.json()[0]).toMatchObject({ page: 1, path: "docs" });
    channel.emit(JSON.stringify({ t: "entries", id: channel.json()[0]!.id, entries: [], more: true, done: true }));
    expect((await page).more).toBe(true);
    const bulk = client.downloadDirectory({ name: "docs", path: "docs", directory: true, size: 0 });
    channel.emit(JSON.stringify({ t: "entries", id: channel.json()[1]!.id, entries: [], more: true, done: true }));
    await expect(bulk).rejects.toThrow("2000");
    expect(client.items).toHaveLength(0);
  });

  test("下载子目录时从选中的目录名开始保留相对路径", async () => {
    const channel = new FakeChannel();
    const names: string[] = [];
    const client = new RemoteFileClient(channel, { shared: true, onUpdate: () => {}, sink: async ({ name }) => {
      names.push(name);
      return undefined;
    } });
    const selected = client.downloadDirectory({ name: "jan", path: "reports/jan", directory: true, size: 0 });
    channel.emit(JSON.stringify({ t: "entries", id: channel.json()[0]!.id, entries: [{ name: "file.txt", size: 1, directory: false }], done: true }));
    expect(await selected).toBe(1);
    const id = channel.json()[1]!.id;
    channel.emit(JSON.stringify({ t: "meta", id, name: "file.txt", size: 1 }));
    channel.emit(new Uint8Array([1]).buffer);
    channel.emit(JSON.stringify({ t: "done", id }));
    await tick();
    expect(names).toEqual(["jan/file.txt"]);
  });

  test("独立传输等待远端确认偏移，暂停和重连仅发送缺失内容", async () => {
    const first = new FakeChannel();
    const client = new RemoteFileClient(first, { shared: true, onUpdate: () => {}, sink: async () => undefined });
    client.upload([new File(["abcdef"], "sample.txt")], "folder");
    const put = first.json()[0]!;
    const id = put.id as string;
    expect(put).toMatchObject({ t: "put", directory: "folder", size: 6 });
    expect(first.sent.length).toBe(1);
    first.emit(JSON.stringify({ t: "ready", id, offset: 0 }));
    await tick();
    client.pause(id);
    await tick();
    expect(first.json().at(-1)).toMatchObject({ t: "pause", id });
    expect(client.items[0]?.status).toBe("paused");
    client.detach();
    const next = new FakeChannel();
    client.attach(next);
    expect(next.sent).toHaveLength(0);
    client.resume(id);
    expect(next.json()[0]).toEqual(put);
    next.emit(JSON.stringify({ t: "ready", id, offset: 3 }));
    await tick();
    expect(next.sent[1]).toEqual(new TextEncoder().encode("def"));
    client.detach();
    const third = new FakeChannel();
    client.attach(third);
    await tick();
    expect(third.json()[0]).toEqual(put);
    third.emit(JSON.stringify({ t: "saved", id, path: "/saved", name: "sample.txt" }));
    await tick();
    expect(client.items[0]?.status).toBe("done");
    expect(third.sent).toHaveLength(1);
  });

  test("独立下载续传保留已接收片段，忽略旧通道，拒绝不完整下载", async () => {
    const first = new FakeChannel();
    const chunks: Blob[] = [];
    const client = new RemoteFileClient(first, { shared: true, onUpdate: () => {}, sink: async ({ chunk }) => {
      chunks.push(chunk);
      return undefined;
    } });
    client.download({ name: "doc", size: 4, path: "folder/doc" });
    const oldId = first.json()[0]!.id;
    first.emit(JSON.stringify({ t: "meta", id: oldId, version: "v1", name: "doc", size: 4, offset: 0 }));
    first.emit(new Uint8Array([1, 2]).buffer);
    client.detach();
    const second = new FakeChannel();
    client.attach(second);
    expect(second.json()[0]).toMatchObject({ t: "get", offset: 2, version: "v1", path: "folder/doc" });
    const id = second.json()[0]!.id;
    expect(id).not.toBe(oldId);
    second.emit(JSON.stringify({ t: "meta", id, version: "v1", name: "doc", size: 4, offset: 2 }));
    first.emit(new Uint8Array([7, 7]).buffer);
    second.emit(new Uint8Array([3, 4]).buffer);
    second.emit(JSON.stringify({ t: "done", id }));
    await tick();
    expect([...new Uint8Array(await new Blob(chunks).arrayBuffer())]).toEqual([1, 2, 3, 4]);
    expect(client.items[0]?.status).toBe("done");
    client.download({ name: "bad", size: 1, path: "bad" });
    const badId = second.json().at(-1)!.id;
    second.emit(JSON.stringify({ t: "meta", id: badId, name: "bad", size: 1 }));
    second.emit(JSON.stringify({ t: "done", id: badId }));
    expect(client.items[1]?.status).toBe("error");
    client.resume(client.items[1]!.id);
    expect(second.json().at(-1)).toMatchObject({ t: "get", offset: 0, path: "bad" });
  });

  test("共享列表合并分批响应，拒绝远端返回的路径穿越项", async () => {
    const channel = new FakeChannel();
    const client = new RemoteFileClient(channel, { shared: true, onUpdate: () => {}, sink: async () => undefined });
    const entries = client.list("reports");
    const id = channel.json()[0]!.id;
    channel.emit(JSON.stringify({ t: "entries", id, entries: [{ name: "A", size: 0, directory: true }], done: false }));
    channel.emit(JSON.stringify({ t: "entries", id, entries: [{ name: "B", size: 1, directory: false }], done: true }));
    expect((await entries).map((entry) => entry.path)).toEqual(["reports/A", "reports/B"]);
    const unsafe = client.list("");
    channel.emit(JSON.stringify({ t: "entries", id: channel.json().at(-1)!.id, entries: [{ name: "../bad" }], done: true }));
    await expect(unsafe).rejects.toThrow("文件名无效");
  });

  test("上传：put → 分片 → end，收到 saved 后完成", async () => {
    const dc = new FakeChannel();
    let items: Array<{ status: string; savedAt?: string }> = [];
    const client = new RemoteFileClient(dc, { onUpdate: (next) => (items = next), sink: async () => undefined });
    const bytes = new Uint8Array(40 * 1024).map((_, i) => i % 251);
    client.upload([new File([bytes], "a.bin")]);
    for (let i = 0; i < 20 && !dc.json().some((m) => m.t === "end"); i += 1) await tick();
    const frames = dc.json();
    expect(frames[0]).toMatchObject({ t: "put", name: "a.bin", size: bytes.byteLength });
    const binary = dc.sent.filter((s): s is Uint8Array => typeof s !== "string");
    expect(binary.map((b) => b.byteLength)).toEqual([16384, 16384, 8192]);
    const id = frames[0]!.id as string;
    dc.emit(JSON.stringify({ t: "saved", id, path: "/Users/x/Downloads/a.bin", name: "a.bin" }));
    await tick();
    expect(items[0]).toMatchObject({ status: "done", savedAt: "/Users/x/Downloads/a.bin" });
    expect(dc.binaryType).toBe("arraybuffer");
  });

  test("下载：meta 之后的分片交给落盘函数，done 时标记完成", async () => {
    const dc = new FakeChannel();
    const chunks: Array<{ offset: number; size: number; final: boolean }> = [];
    let items: Array<{ status: string; transferred: number; savedAt?: string }> = [];
    const client = new RemoteFileClient(dc, {
      onUpdate: (next) => (items = next),
      sink: async ({ offset, chunk, final }) => {
        chunks.push({ offset, size: chunk.size, final });
        return final ? "/local/b.txt" : undefined;
      },
    });
    client.download({ path: "/remote/b.txt", name: "b.txt", size: 6 });
    const get = dc.json().find((m) => m.t === "get")!;
    expect(get.path).toBe("/remote/b.txt");
    const id = get.id as string;
    // meta 之前的残留分片被丢弃
    dc.emit(new Uint8Array([9, 9]).buffer);
    dc.emit(JSON.stringify({ t: "meta", id, name: "b.txt", size: 6 }));
    dc.emit(new Uint8Array([1, 2, 3]).buffer);
    dc.emit(new Uint8Array([4, 5, 6]).buffer);
    dc.emit(JSON.stringify({ t: "done", id }));
    await tick();
    expect(chunks).toEqual([{ offset: 0, size: 6, final: true }]);
    expect(items[0]).toMatchObject({ status: "done", transferred: 6, savedAt: "/local/b.txt" });
  });
  test("剪贴板图片：上传带 dest=clipboard、取回为 PNG Blob，且不出现在传输列表", async () => {
    const dc = new FakeChannel();
    let items: unknown[] = [];
    const client = new RemoteFileClient(dc, { onUpdate: (next) => (items = next), sink: async () => undefined });
    const uploaded = client.uploadClipboardImage(new Blob([new Uint8Array(100)], { type: "image/png" }));
    for (let i = 0; i < 20 && !dc.json().some((m) => m.t === "end"); i += 1) await tick();
    const put = dc.json().find((m) => m.t === "put")!;
    expect(put).toMatchObject({ dest: "clipboard", size: 100 });
    dc.emit(JSON.stringify({ t: "saved", id: put.id, path: "clipboard", name: "clipboard.png" }));
    await uploaded;
    expect(items).toEqual([]);

    const fetched = client.fetchClipboardImage("clipboard:image");
    const get = dc.json().find((m) => m.t === "get")!;
    expect(get.path).toBe("clipboard:image");
    dc.emit(JSON.stringify({ t: "meta", id: get.id, name: "clipboard.png", size: 4 }));
    dc.emit(new Uint8Array([1, 2, 3, 4]).buffer);
    dc.emit(JSON.stringify({ t: "done", id: get.id }));
    const blob = await fetched;
    expect(blob.type).toBe("image/png");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3, 4]);
    expect(items).toEqual([]);

    const failed = client.fetchClipboardImage("clipboard:image");
    const get2 = dc.json().filter((m) => m.t === "get")[1]!;
    dc.emit(JSON.stringify({ t: "error", id: get2.id, message: "没有图片" }));
    await expect(failed).rejects.toThrow("没有图片");
  });

  test("浏览器侧过滤代理 Fake-IP 候选并在 SDP 协商中注入 renomination", () => {
    expect(isBlockedBrowserIceCandidate("candidate:1 1 UDP 2122260223 198.18.0.1 50000 typ host")).toBe(true);
    expect(isBlockedBrowserIceCandidate("candidate:2 1 UDP 2122260223 198.19.12.8 50001 typ host")).toBe(true);
    expect(isBlockedBrowserIceCandidate("candidate:3 1 UDP 2122260223 fd00:1234:ffff::10 50002 typ host")).toBe(true);
    expect(
      isBlockedBrowserIceCandidate(
        "candidate:4 1 UDP 1686052607 216.167.74.66 41000 typ srflx raddr 198.18.0.1 rport 50000",
      ),
    ).toBe(true);
    expect(isBlockedBrowserIceCandidate("candidate:5 1 UDP 2122260223 100.88.1.9 50003 typ host")).toBe(false);
    expect(isBlockedBrowserIceCandidate("candidate:6 1 UDP 2122260223 abcd-1234.local 50004 typ host")).toBe(false);
    // mDNS 隐私保护下浏览器 srflx / relay 的 raddr 固定为 0.0.0.0 / ::，不能当伪地址丢弃
    expect(
      isBlockedBrowserIceCandidate(
        "candidate:7 1 udp 1677729535 61.174.30.194 40159 typ srflx raddr 0.0.0.0 rport 0 generation 0",
      ),
    ).toBe(false);
    expect(
      isBlockedBrowserIceCandidate(
        "candidate:8 1 udp 41885439 107.174.154.253 50000 typ relay raddr 0.0.0.0 rport 0 generation 0",
      ),
    ).toBe(false);
    expect(
      isBlockedBrowserIceCandidate("candidate:9 1 udp 1677729535 2409:8a00:1234::99 40160 typ srflx raddr :: rport 0"),
    ).toBe(false);

    const inputSdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=ice-ufrag:abcd",
      "a=ice-pwd:123456789012345678901234",
      "a=ice-options:trickle",
      "a=candidate:1 1 UDP 2122260223 198.18.0.1 50000 typ host",
      "a=candidate:2 1 UDP 2122260223 172.16.202.20 50005 typ host",
      "",
    ].join("\r\n");

    const outputSdp = prepareSdpForDirectP2p(inputSdp);
    expect(outputSdp).toContain("a=ice-options:trickle renomination");
    expect(outputSdp).not.toContain("198.18.0.1");
    expect(outputSdp).toContain("172.16.202.20");
    // 幂等性：重复调用不会重复追加 renomination
    expect(prepareSdpForDirectP2p(outputSdp)).toBe(outputSdp);
  });
});

describe("wheelScaleForDisplay", () => {
  test("远端画面缩小显示时放大滚动量，放大显示时缩小", () => {
    expect(wheelScaleForDisplay(2560, 1280)).toBe(2);
    expect(wheelScaleForDisplay(1440, 2880)).toBe(0.5);
  });

  test("尺寸未知或异常时不缩放，并限制在 0.25～4 倍", () => {
    expect(wheelScaleForDisplay(undefined, 1000)).toBe(1);
    expect(wheelScaleForDisplay(2560, 0)).toBe(1);
    expect(wheelScaleForDisplay(5120, 100)).toBe(4);
    expect(wheelScaleForDisplay(100, 5000)).toBe(0.25);
  });
});
