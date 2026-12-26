// Inspired by Alma electron/tools/browser.ts. A fresh Chromium profile and
// a private pipe per check. Intercept every request, without a localhost server.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { findChromium } from "../deck/device-browser.js";
import { BrowserCheckSchema, MissionError, type BrowserCheck, type Evidence, type MissionRecord } from "./types.js";
import { containsSecrets, Workspace } from "./workspace.js";

const origin = "http://snapshot.invalid";
const mime: Record<string, string> = {
  html: "text/html", htm: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css",
  json: "application/json", svg: "image/svg+xml", txt: "text/plain",
};
const policy = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-same-origin";
type Packet = { id?: number; method?: string; params?: { requestId: string; request: { url: string } }; result?: Record<string, any>; error?: unknown };
export function canBrowse() { return !!findChromium(); }

export async function runBrowser(run: MissionRecord, input: BrowserCheck, signal: AbortSignal): Promise<Evidence> {
  const started = Date.now();
  const browser = findChromium();
  const { path, steps } = BrowserCheckSchema.parse(input);
  if (!browser) throw new MissionError("未检测到 Chromium 浏览器");
  const ws = new Workspace(run);
  await ws.read(path);
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "ub-browser-"));
  const chrome = spawn(browser.path, [
    "--headless", "--remote-debugging-pipe", "--disable-background-networking", "--disable-extensions",
    "--no-first-run", "--disable-features=HttpsUpgrades", "--disable-sync", "--no-default-browser-check", "--disable-component-update",
    "--disable-breakpad", "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=127.0.0.1:1",
    "--proxy-bypass-list=<-loopback>", "--user-data-dir=" + dir, "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { HOME: homedir(), TMPDIR: tmpdir(), LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin" } });
  const inputPipe = chrome.stdio[3] as Writable;
  const outputPipe = chrome.stdio[4] as Readable;
  const pending = new Map<number, { ok: (p: Record<string, any>) => void; fail: (e: Error) => void }>();
  let counter = 0, sessionId: string | undefined, buffer = "", ended = false;
  const stop = () => {
    ended = true;
    for (const p of pending.values()) p.fail(new MissionError("浏览器验证中止或超时"));
    pending.clear();
    chrome.kill();
  };
  const closed = new Promise<void>(resolve => chrome.once("close", () => { stop(); resolve(); }));
  chrome.on("error", stop);
  inputPipe.on("error", stop);
  outputPipe.on("error", stop);
  const timer = setTimeout(stop, 25000);
  signal.addEventListener("abort", stop, { once: true });

  function call(method: string, params: object = {}) {
    return new Promise<Record<string, any>>((ok, fail) => {
      if (ended || signal.aborted) return fail(new MissionError("浏览器会话已结束"));
      const id = ++counter;
      pending.set(id, { ok, fail });
      inputPipe.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
  let requests = 0;
  async function serve({ requestId, request }: NonNullable<Packet["params"]>) {
    const url = new URL(request.url);
    const name = decodeURIComponent(url.pathname.slice(1));
    const type = mime[name.split(".").pop()?.toLowerCase() ?? ""];
    const data = url.origin === origin && type && ++requests < 160 ? await ws.read(name).catch(() => null) : null;
    if (data === null) return call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    await call("Fetch.fulfillRequest", { requestId, responseCode: 200, body: Buffer.from(data).toString("base64"),
      responseHeaders: [{ name: "Content-Type", value: type + "; charset=utf-8" }, { name: "Content-Security-Policy", value: policy }] });
  }
  outputPipe.setEncoding("utf8").on("data", (part: string) => {
    buffer += part;
    if (buffer.length > 8000000) return stop();
    let index: number;
    while ((index = buffer.indexOf("\0")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let msg: Packet;
      try { msg = JSON.parse(line); } catch { return stop(); }
      if (msg.id) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p?.fail(new MissionError("浏览器操作失败"));
        else p?.ok(msg.result ?? {});
      } else if (msg.method === "Fetch.requestPaused" && msg.params) void serve(msg.params).catch(stop);
    }
  });
  const log: string[] = [];
  let ok = true;
  try {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    sessionId = (await call("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await call("Browser.setDownloadBehavior", { behavior: "deny" });
    await call("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await call("Emulation.setDeviceMetricsOverride", { width: 1152, height: 760, deviceScaleFactor: 1, mobile: false });
    const location = origin + "/" + path.split("/").map(encodeURIComponent).join("/");
    await call("Page.enable");
    const nav = await call("Page.navigate", { url: location });
    if (nav.errorText) throw new MissionError("无法加载暂存页面");
    const { executionContextId } = await call("Page.createIsolatedWorld", { frameId: nav.frameId, worldName: "verification" });
    const evaluate = async (expression: string) => {
      const value = await call("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true });
      if (value.exceptionDetails) throw new MissionError("页面元素不可用，请检查选择器");
      return value.result.value;
    };
    const wait = async (expr: string) => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const result = await evaluate(expr);
        if (result) return result;
        await Bun.sleep(75);
      }
      return null;
    };
    if (!await wait('document.readyState==="complete" && document.body && location.href===' + JSON.stringify(location))) {
      throw new MissionError("页面加载未完成");
    }
    for (const step of steps) {
      const expr = "(()=>{const el=document.querySelector(" + JSON.stringify(step.selector || "body") +
        ");if(!el||!el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return null;" +
        "el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();if(!r.width||!r.height)return null;" +
        (step.action === "expect" ? "if(!el.innerText?.includes(" + JSON.stringify(step.value) + "))return null;" : "") +
        "return {x:r.x+r.width/2,y:r.y+r.height/2}})()";
      const pt = await wait(expr);
      const label = step.action + " " + (step.selector || "body") + (step.action === "expect" ? " · " + step.value : "");
      if (!pt) { log.push("× " + label); ok = false; break; }
      if (step.action === "click" || step.action === "fill") {
        for (const type of ["mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, ...pt, button: "left", clickCount: 1 });
        if (step.action === "fill") {
          await evaluate("document.activeElement.select?.()");
          await call("Input.insertText", { text: step.value });
        }
        await Bun.sleep(80);
      }
      log.push("✓ " + label);
    }
    const text = String(await evaluate('document.body.innerText.slice(0,4000)'));
    if (containsSecrets(text)) throw new MissionError("页面疑似包含敏感信息，已隐藏结果");
    const { data } = await call("Page.captureScreenshot", { format: "jpeg", quality: 68 });
    return { label: "Chrome · " + path, output: [...log, text].join("\n"), ok, duration: Date.now() - started,
      ...(data?.length < 500000 ? { image: "data:image/jpeg;base64," + data } : {}) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    stop();
    await Promise.race([closed, Bun.sleep(1500)]);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
