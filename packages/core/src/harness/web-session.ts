// Cookie-free by default. Dedicated profiles use Chromium's own cookie jar
// and a pinned DNS map. Page requests are restricted to approved GET/HEAD.
// Only the host can send a form, after validating the exact user-approved fields.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { findChromium } from "../deck/device-browser.js";
import { containsSecrets } from "./workspace.js";
import { manualBrowser } from "./browser-profile.js";

import type { PageBinding } from "./types.js";

type Step = { action: string; value: string; selector: string; page?: PageBinding };
type Result = { ok: boolean; output: string; image?: string; page?: PageBinding };
type Resource = { code: number; type: string; body: Buffer; location?: string; csp?: string; cors?: string };
type Load = (url: URL, method: string, signal: AbortSignal, body?: string) => Promise<Resource>;
type Json = Record<string, any>;
const failure = (output: string): Result => ({ ok: false, output });
class PageChanged extends Error {}
const cap = 3 * 1024 * 1024;
const restrictions =
  "sandbox allow-scripts allow-same-origin allow-forms; frame-src 'none'; object-src 'none'; worker-src 'none'; base-uri 'self'; frame-ancestors 'none'";
const error = (reason: string) => new Error(reason);

export function checkedWebUrl(raw: string, allowed?: Set<string>) {
  const url = new URL(raw);
  const host = url.hostname;
  if (
    raw.length > 2048 || url.protocol !== "https:" || url.username || url.password ||
    isIP(host.replace(/^\[|\]$/g, "")) || !host.includes(".") ||
    /\.(local|internal|localhost|home|lan|onion|arpa)\.?$/i.test(host) || host.endsWith(".") ||
    (allowed && !allowed.has(url.origin))
  ) throw error("未授权的网站");
  return url;
}
function approvedOrigins(input: string[]) {
  const result = new Set<string>();
  if (!input.length || input.length > 12) throw error("请指定允许的网站");
  for (const item of input) {
    const url = checkedWebUrl(item);
    if (url.pathname !== "/" || url.search || url.hash) throw error("仅允许网站来源");
    result.add(url.origin);
  }
  return result;
}

// Restrict DNS to routable IPv4; reject instead of falling back to an unchecked family.
export function publicV4(ip: string) {
  if (isIP(ip) !== 4) return false;
  const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168 || b === 88 && c === 99)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113));
}

export async function loadWeb(url: URL, method: string, signal: AbortSignal, body?: string): Promise<Resource> {
  const addresses = await lookup(url.hostname, { all: true, family: 4 });
  signal.throwIfAborted();
  const address = addresses[0]?.address;
  if (!address || addresses.some((a) => !publicV4(a.address))) throw error("无可用公网地址");
  return new Promise<Resource>((resolve, reject) => {
    const req = request({
      hostname: address,
      servername: url.hostname,
      port: Number(url.port || "443"),
      path: url.pathname + url.search,
      method,
      agent: false,
      rejectUnauthorized: true,
      headers: {
        Host: url.host,
        Accept: "*/*",
        "Accept-Encoding": "identity",
        ...(body !== undefined
          ? {
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body),
            Origin: url.origin,
          }
          : {}),
      },
      signal,
    }, (res) => {
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("error", reject);
      res.once("aborted", () => reject(error("读取中断")));
      res.on("data", (data: Buffer) => {
        size += data.length;
        if (size > cap) {
          res.destroy(error("资源过大"));
          return;
        }
        chunks.push(data);
      });
      res.once("end", () => {
        const h = res.headers;
        const csp = h["content-security-policy"];
        const cors = h["access-control-allow-origin"];
        if (
          size > cap || (h["content-encoding"] && h["content-encoding"] !== "identity") ||
          h["content-disposition"]?.toLowerCase().startsWith("attachment")
        ) return reject(error("资源不可用"));
        resolve({
          code: res.statusCode ?? 502,
          body: Buffer.concat(chunks),
          type: h["content-type"] || "application/octet-stream",
          ...(h.location ? { location: h.location } : {}),
          ...(typeof csp === "string" ? { csp } : {}),
          ...(typeof cors === "string" ? { cors } : {}),
        });
      });
    });
    req.setTimeout(12500, () => req.destroy(error("请求超时")));
    req.on("error", reject).end(body);
  });
}

async function resolverRules(origins: Set<string>) {
  const names = new Set([...origins].map(s => new URL(s).hostname));
  const rows = await Promise.all([...names].map(async name => {
    if (!/^[a-z0-9.-]+$/i.test(name)) throw error("网站地址无效");
    const entries = await lookup(name, { family: 4, all: true });
    if (!entries.length || !entries.every(e => publicV4(e.address))) throw error("没有公网地址");
    return "MAP " + name + " " + entries[0]!.address;
  }));
  return [...rows, "MAP * ~NOTFOUND"].join(",");
}

function openChrome(origins: Set<string>, load: Load, gone: () => void, profile?: string, rules?: string) {
  const binary = findChromium();
  if (!binary) throw error("需要 Chrome 或 Chromium");
  const dir = profile || mkdtempSync(join(tmpdir(), "ub-web-"));
  const chrome = spawn(binary.path, [
    "--headless",
    "--remote-debugging-pipe",
    "--disable-background-networking",
    "--disable-extensions",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-component-update",
    "--disable-breakpad",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--host-resolver-rules=" + (rules || "MAP * ~NOTFOUND"),
    ...(rules ? ["--no-proxy-server"] : ["--proxy-server=127.0.0.1:1", "--proxy-bypass-list=<-loopback>"]),
    "--user-data-dir=" + dir,
    "about:blank",
  ], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: {
      HOME: homedir(),
      TMPDIR: tmpdir(),
      LANG: "en_US.UTF-8",
      PATH: "/usr/bin:/bin",
    },
  });
  const input = chrome.stdio[3] as Writable;
  const output = chrome.stdio[4] as Readable;
  const controller = new AbortController();
  const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  let serial = 0, sessionId: string | undefined, stopped = false, buffer = "";
  let count = 0, bytes = 0, active = 0, denied = 0, docError = "";
  let idle: ReturnType<typeof setTimeout> | undefined;
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    gone();
    clearTimeout(idle);
    controller.abort();
    for (const p of pending.values()) p.reject(error("会话已关闭"));
    pending.clear();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill();
      force = setTimeout(() => {
        if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
      }, 1800);
      force.unref();
    }
  };
  chrome.on("error", stop);
  const exited = new Promise<void>(resolve => chrome.once("close", () => {
    stop();
    clearTimeout(force);
    if (!profile) void rm(dir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    resolve();
  }));
  input.on("error", stop);
  output.on("error", stop);

  function call(method: string, params: Json = {}) {
    return new Promise<Json>((resolve, reject) => {
      if (stopped) return reject(error("会话已关闭"));
      const id = ++serial;
      pending.set(id, { resolve, reject });
      input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }

  async function serve({ requestId, request: req, resourceType, responseStatusCode, responseHeaders }: Json) {
    const document = resourceType === "Document";
    active++;
    try {
      if (!["GET", "HEAD"].includes(req.method) || ++count > (rules ? 1000 : 500) || active > 32) throw error("限制");
      const url = checkedWebUrl(req.url, origins);
      if (rules) {
        if (responseStatusCode && document) {
          if (responseStatusCode >= 400) docError = "网站返回 HTTP " + responseStatusCode;
          const headers = [...responseHeaders, { name: "Content-Security-Policy", value:
            restrictions + "; connect-src " + [...origins].join(" ") + "; form-action 'none'" }];
          await call("Fetch.continueResponse", { requestId, responseCode: responseStatusCode, responseHeaders: headers });
        } else await call("Fetch.continueRequest", { requestId });
        return;
      }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const item = await load(url, req.method, signal);
      signal.throwIfAborted();
      bytes += item.body.length;
      if (item.body.length > cap || bytes > 40 * 1024 * 1024) throw error("会话流量超限");
      const headers = [
        { name: "Content-Type", value: item.type },
        { name: "Content-Security-Policy", value: restrictions },
        { name: "Cache-Control", value: "no-store" },
        { name: "Referrer-Policy", value: "no-referrer" },
      ];
      if (item.csp) headers.push({ name: "Content-Security-Policy", value: item.csp });
      if (item.cors) headers.push({ name: "Access-Control-Allow-Origin", value: item.cors });
      if (item.code >= 300 && item.code < 400) {
        if (!item.location) throw error("重定向缺少目标");
        const redirect = checkedWebUrl(new URL(item.location, url).href, origins);
        headers.push({ name: "Location", value: redirect.href });
      } else if (document && (item.code < 200 || item.code >= 400)) docError = "网站返回 HTTP " + item.code;
      await call("Fetch.fulfillRequest", {
        requestId,
        responseCode: item.code,
        responseHeaders: headers,
        body: item.body.toString("base64"),
      });
    } catch {
      denied++;
      if (document) docError = "页面加载失败或超出授权范围";
      if (!stopped) await call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(stop);
    } finally {
      active--;
    }
  }
  output.setEncoding("utf8").on("data", (s: string) => {
    buffer += s;
    if (buffer.length > 8_000_000) return stop();
    for (let end; (end = buffer.indexOf("\0")) >= 0;) {
      let packet: Json;
      try {
        packet = JSON.parse(buffer.slice(0, end));
      } catch {
        return stop();
      }
      buffer = buffer.slice(end + 1);
      if (packet.id) {
        const callback = pending.get(packet.id);
        pending.delete(packet.id);
        if (packet.error) callback?.reject(error("浏览器操作失败"));
        else callback?.resolve(packet.result ?? {});
      } else if (packet.sessionId === sessionId && packet.method === "Fetch.requestPaused") {
        void serve(packet.params).catch(stop);
      } else if (packet.method === "Page.javascriptDialogOpening") {
        void call("Page.handleJavaScriptDialog", { accept: false }).catch(stop);
      }
    }
  });
  async function init() {
    const target = await call("Target.createTarget", { url: "about:blank" });
    sessionId = (await call("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
    await call("Browser.setDownloadBehavior", { behavior: "deny" });
    await call("Fetch.enable", { patterns: [{ urlPattern: "*" },
      ...(rules ? [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] : [])] });
    await call("Network.setBypassServiceWorker", { bypass: true });
    await call("Emulation.setDeviceMetricsOverride", { width: 1152, height: 760, deviceScaleFactor: 1, mobile: false });
    await call("Page.enable");
  }
  async function currentPage() {
    const frame = (await call("Page.getFrameTree")).frameTree.frame;
    const url = checkedWebUrl(frame.url, origins);
    const site = url.origin + url.pathname;
    if (!frame.loaderId || containsSecrets(site)) throw error("页面不可用");
    const fingerprint = createHash("sha256").update(
      JSON.stringify([frame.id, frame.loaderId, frame.url, frame.urlFragment]),
    ).digest("hex");
    return { frame, page: { site, fingerprint } };
  }
  async function evaluate(expression: string, binding?: PageBinding) {
    const { frame, page } = await currentPage();
    if (binding && binding.fingerprint !== page.fingerprint) throw error("网页已变化");
    // Expressions must never share prototypes or globals with our DOM reader.
    const world = await call("Page.createIsolatedWorld", {
      frameId: frame.id,
      ...(binding ? {} : { worldName: "ub-trusted-reader" }),
    });
    if (binding && (await currentPage()).page.fingerprint !== binding.fingerprint) throw error("网页已变化");
    const result = await call("Runtime.evaluate", {
      expression,
      contextId: world.executionContextId,
      returnByValue: true,
      timeout: 2500,
    });
    if (result.exceptionDetails) throw error("页面元素或选择器不可用");
    return result.result?.value;
  }
  async function stillApproved(binding?: PageBinding) {
    if (binding && (await currentPage()).page.fingerprint !== binding.fingerprint) throw new PageChanged();
  }
  async function waitFor(expr: string, attempts = 40, binding?: PageBinding) {
    for (let n = 0; n < attempts; n++) {
      if (stopped || docError) break;
      try {
        const value = await evaluate(expr, binding);
        if (value) return value;
      } catch { await stillApproved(binding); }
      await Bun.sleep(75);
    }
    return null;
  }
  async function formSnapshot(selector: string) {
    const form = await evaluate(
      "(()=>{const f=document.querySelector(" + JSON.stringify(selector) + ");" +
        "if(!(f instanceof HTMLFormElement)||f.method!=='post'||f.enctype!=='application/x-www-form-urlencoded'||!f.matches(':valid'))return null;" +
        "if(Array.from(f.elements).some(e=>['hidden','password','file'].includes(e.type)||/auth|token|pass|secret|key|csrf|session/i.test(e.name)))return null;" +
        "const fields=Array.from(new FormData(f).entries());if(fields.length>30||fields.some(([k,v])=>typeof v!=='string'||k.length>100||v.length>1000))return null;" +
        "return {source:location.origin+location.pathname,url:f.action,fields}})()",
    );
    if (!form || !form.fields.length) throw error("仅支持已填妥且不含凭据或隐藏字段的普通 POST 表单");
    const target = checkedWebUrl(form.url, origins);
    const serialized = JSON.stringify(form);
    if (
      target.search || target.hash || target.origin !== new URL(form.source).origin || serialized.length > 2048 ||
      containsSecrets(serialized)
    ) {
      throw error("目标地址或表单内容不符合授权范围");
    }
    return serialized;
  }
  async function perform(step: Step): Promise<Result> {
    clearTimeout(idle);
    if (!sessionId) await init();
    docError = "";
    const { action, selector, value } = step;
    if (action === "previewPage" || action === "previewForm") {
      const { page } = await currentPage();
      return { ok: true, output: action === "previewForm" ? await formSnapshot(selector) : "", page };
    }
    if (step.page && step.page.fingerprint !== (await currentPage()).page.fingerprint) {
      return failure("审批后网页已变化，操作未执行，请重新确认");
    }
    if (profile && (action === "submit" || action === "evaluate")) return failure("登录浏览器不允许提交脚本或表单，请交给用户接管");
    if (action === "submit") {
      const current = await formSnapshot(selector);
      await stillApproved(step.page);
      if (current !== value) return failure("表单或地址已变化，未提交");
      const { url, fields } = JSON.parse(current);
      const dest = checkedWebUrl(url, origins);
      try {
        const response = await load(dest, "POST", controller.signal, new URLSearchParams(fields).toString());
        const text = response.body.toString("utf8").slice(0, 3000);
        return {
          ok: response.code >= 200 && response.code < 300,
          output: "POST · HTTP " + response.code +
            (containsSecrets(text) ? " · 已隐藏返回内容" : "\n" + text),
        };
      } catch {
        return failure("提交结果未知，需核实网站状态，勿自动重试");
      }
    } else if (action === "evaluate") {
      const result = await evaluate(
        "(()=>{const v=(" + value + ");return JSON.stringify(v)?.slice(0,6000)})()",
        step.page,
      );
      if (typeof result !== "string" || containsSecrets(result)) return failure("无可用返回值或返回内容受保护");
      return { ok: true, output: result };
    } else if (action === "open") {
      const url = checkedWebUrl(value, origins);
      const nav = await call("Page.navigate", { url: url.href });
      if (nav.errorText) return failure(docError || "页面无法打开");
    } else if (action === "tap") {
      const [x, y] = value.split(",").map(Number);
      if (!(x! >= 0 && x! < 1152 && y! >= 0 && y! < 760)) return failure("位置无效");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      }
    } else if (action === "scroll") {
      if (!Number.isFinite(Number(value))) return failure("滚动距离无效");
      await call("Input.dispatchMouseEvent", { type: "mouseWheel", x: 576, y: 380, deltaX: 0, deltaY: Math.max(-760, Math.min(760, Number(value))) });
    } else if (action === "type") {
      if (!await evaluate("document.activeElement.matches('input[type=text],input:not([type]),input[type=search],textarea,[contenteditable=true]')")) {
        return failure("请先点选普通文本输入框");
      }
      await call("Input.insertText", { text: value });
    } else if (action === "reload") {
      await call("Page.reload", { ignoreCache: true });
    } else if (action === "back" || action === "forward") {
      const history = await call("Page.getNavigationHistory");
      const row = history.entries[history.currentIndex + (action === "back" ? -1 : 1)];
      if (!row) return failure("没有更多历史记录");
      checkedWebUrl(row.url, origins);
      await call("Page.navigateToHistoryEntry", { entryId: row.id });
    } else if (["click", "fill", "visible", "expect"].includes(action)) {
      if (!selector.trim() && (action === "click" || action === "fill")) return failure("需要指定 CSS 选择器");
      const expr = "(()=>{const e=document.querySelector(" + JSON.stringify(selector || "body") +
        ");if(!e||!e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return null;" +
        (action === "expect" ? "if(!e.innerText?.includes(" + JSON.stringify(value) + "))return null;" : "") +
        (action === "click" || action === "fill"
          ? "if(e.matches(':disabled')||e.closest('[aria-disabled=true],[inert]'))return null;"
          : "") +
        (action === "fill"
          ? "if(!(e instanceof HTMLTextAreaElement||e instanceof HTMLInputElement&&['text','email','search','tel','url'].includes(e.type))||e.readOnly)return null;"
          : "") +
        "e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)return null;" +
        "const x=r.x+r.width/2,y=r.y+r.height/2;" +
        (action === "click" || action === "fill" ? "if(!e.contains(document.elementFromPoint(x,y)))return null;" : "") +
        "return {x,y}})()";
      const pt = await waitFor(expr, 40, step.page);
      if (!pt) return failure("找不到可操作的元素或断言未通过");
      if (action === "click") {
        for (const type of ["mousePressed", "mouseReleased"]) {
          await stillApproved(step.page);
          await call("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...pt });
        }
      } else if (action === "fill") {
        const field = "document.querySelector(" + JSON.stringify(selector) + ")";
        if (
          !await evaluate(
            "(()=>{const e=" + field + ";if(!e)return false;e.focus();" +
              "if(e!==document.activeElement||!['textarea','text','email','search','tel','url'].includes(e.type))return false;e.select();return true})()",
            step.page,
          )
        ) {
          return failure("输入框不可用");
        }
        await stillApproved(step.page);
        await call("Input.insertText", { text: value });
        if (!await evaluate(field + "?.value===" + JSON.stringify(value), step.page)) return failure("输入内容未生效");
      }
    } else if (action === "press") {
      if (!["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(value)) {
        return failure("不支持此键");
      }
      const codes: Record<string, number> = {
        Enter: 13,
        Tab: 9,
        Escape: 27,
        ArrowDown: 40,
        ArrowUp: 38,
        PageDown: 34,
        PageUp: 33,
      };
      for (const type of ["keyDown", "keyUp"]) {
        await stillApproved(step.page);
        await call("Input.dispatchKeyEvent", {
          type,
          code: value,
          key: value,
          windowsVirtualKeyCode: codes[value],
          ...(type === "keyDown" && value === "Enter" ? { text: "\r" } : {}),
        });
      }
    } else if (!["read", "dom", "screenshot"].includes(action)) return failure("未知网页操作");
    await Bun.sleep(130);
    if (!await waitFor("document.readyState!=='loading' && !!document.body", 90)) {
      return failure(docError || "网页未完成加载");
    }
    const page = await evaluate(
      "({url:location.href,title:document.title.slice(0,200),text:document.body.innerText.slice(0,5000)})",
    );
    const url = checkedWebUrl(page.url, origins);
    const pieces = [url.origin + url.pathname, page.title, page.text];
    if (action === "dom") {
      const dom = await evaluate(
        "Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role=button],[contenteditable=true]')).filter(e=>e.checkVisibility()&&e.type!=='password'&&e.type!=='file').slice(0,55).map(e=>({selector:e.id?'#'+CSS.escape(e.id):(()=>{let a=[],c=e;while(c&&c!==document.body){a.unshift(c.localName+':nth-child('+(Array.from(c.parentNode.children).indexOf(c)+1)+')');c=c.parentElement}return 'body>'+a.join('>')})(),label:(e.getAttribute('aria-label')||e.placeholder||e.innerText||e.type||'').slice(0,95)}))",
      );
      pieces.splice(2, 0, JSON.stringify(dom));
    }
    if (denied) pieces.push("已拦截或无法加载 " + denied + " 个请求");
    const result = pieces.filter(Boolean).join("\n").slice(0, 10000);
    if (containsSecrets(result)) return failure("页面疑似包含敏感信息，已隐藏");
    if (action !== "screenshot") return { ok: true, output: result };
    if (await evaluate("!!document.querySelector('input[type=password],input[type=file]')")) {
      return failure("受保护页面不截图");
    }
    const { data } = await call("Page.captureScreenshot", { format: "jpeg", quality: 58 });
    if (!data || data.length > 500000) return failure("截图过大");
    return { ok: true, output: result, image: "data:image/jpeg;base64," + data };
  }
  return {
    origins,
    profile,
    exited,
    stop,
    perform,
    busy: false,
    idle() {
      if (!stopped) {
        idle = setTimeout(stop, 120000);
        idle.unref();
      }
    },
  };
}

export class WebSessions {
  private readonly sessions = new Map<string, ReturnType<typeof openChrome>>();
  private readonly profiles = new Set<string>();
  private readonly manual = new Map<string, AbortController>();
  constructor(private readonly load: Load = loadWeb, private readonly timeout = 25000) {}
  close(id: string): void {
    this.manual.get(id)?.abort();
    this.sessions.get(id)?.stop();
  }
  stop(): void {
    for (const c of this.manual.values()) c.abort();
    for (const s of this.sessions.values()) s.stop();
  }
  async perform(id: string, origins: string[], step: Step, signal: AbortSignal, approved = false, profile?: string): Promise<Result> {
    signal.throwIfAborted();
    if (profile && !approved && step.action !== "previewPage") return failure("登录浏览器需要逐次确认");
    if ((step.action === "submit" || step.action === "evaluate") && (!approved || !step.page)) {
      return failure("本次操作需要明确批准");
    }
    if (step.action === "close") {
      this.close(id);
      return { ok: true, output: "已关闭网页" };
    }
    if (
      !id || step.value.length > 2048 || step.selector.length > 300 ||
      containsSecrets(step.value) || containsSecrets(step.selector)
    ) return failure("网页操作无效或包含敏感信息");
    let allowed: Set<string>;
    try {
      allowed = approvedOrigins(origins);
      if (step.action === "open") checkedWebUrl(step.value, allowed);
    } catch {
      return failure("请使用已授权的 HTTPS 网站");
    }
    let state = this.sessions.get(id);
    if (state?.busy || this.manual.has(id)) return failure("网页正在操作");
    if (state && (state.profile !== profile || state.origins.size !== allowed.size || [...state.origins].some((v) => !allowed.has(v)))) {
      state.stop();
      state = undefined;
    }
    if (step.action === "handoff") {
      if (!approved || !profile || step.selector || !allowed.has(step.value)) return failure("只能接管已授权的登录网站");
      if (state) { state.stop(); await state.exited; }
      signal.throwIfAborted();
      if (this.profiles.has(profile)) return failure("专用浏览器正被其他任务使用");
      this.profiles.add(profile);
      const controller = new AbortController();
      this.manual.set(id, controller);
      try {
        return await manualBrowser(profile, step.value, AbortSignal.any([controller.signal, signal]));
      } finally { this.manual.delete(id); this.profiles.delete(profile); }
    }
    if (!state) {
      if (step.action !== "open") return failure("请先打开网页");
      if (this.sessions.size >= 4) return failure("网页会话已满");
      if (profile && this.profiles.has(profile)) return failure("专用浏览器正在使用或关闭中");
      if (profile) this.profiles.add(profile);
      try {
        const rules = profile && this.load === loadWeb ? await resolverRules(allowed) : undefined;
        signal.throwIfAborted();
        state = openChrome(allowed, this.load, () => this.sessions.delete(id), profile, rules);
        if (profile) void state.exited.then(() => this.profiles.delete(profile));
        this.sessions.set(id, state);
      } catch {
        if (profile) this.profiles.delete(profile);
        signal.throwIfAborted();
        return failure("无法启动 Chromium，请检查浏览器与授权站点的公网地址");
      }
    }
    const tab = state;
    tab.busy = true;
    let timeout = false;
    const timer = setTimeout(() => {
      timeout = true;
      tab.stop();
    }, this.timeout);
    signal.addEventListener("abort", tab.stop, { once: true });
    try {
      const result = await tab.perform(step);
      signal.throwIfAborted();
      return timeout ? failure("网页操作超时") : result;
    } catch (e) {
      if (e instanceof PageChanged && !signal.aborted) return failure("审批后网页已变化，已停止操作，请重新确认");
      tab.stop();
      signal.throwIfAborted();
      return failure(timeout ? "网页操作超时" : "网页会话不可用，请重新打开已授权的网站");
    } finally {
      signal.removeEventListener("abort", tab.stop);
      clearTimeout(timer);
      tab.busy = false;
      tab.idle();
    }
  }
}
