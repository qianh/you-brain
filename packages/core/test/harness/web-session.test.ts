import { publicV4, WebSessions } from "../../src/harness/web-session.js";
import assert from "node:assert/strict";

import { canBrowse } from "../../src/harness/browser.js";
import { test } from "bun:test";

test.skipIf(!canBrowse())("浏览器会话保留交互和历史，按来源隔离并支持中断", async () => {
  const origin = "https://demo.invalid";
  const other = "https://other.invalid";
  const calls: string[] = [];
  const load = async (url: URL) => {
    calls.push(url.href);
    assert.equal(url.origin, origin);
    if (url.pathname === "/bad") {
      return { code: 302, body: Buffer.alloc(0), type: "text/html", location: other + "/nope" };
    }
    let content =
      '<!DOCTYPE html><title>测试</title><input id="name"><input id="box" type="checkbox" onclick="document.title=123"><button id="disabled" disabled>disabled</button><button id="ok" onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value">确认</button><p>示例</p><a href="/next">继续</a><img src="https://other.invalid/nope">';
    if (url.pathname === "/next") content = "<!DOCTYPE html><title>第二页</title><p>下一页</p>";
    return { code: 200, body: Buffer.from(content), type: "text/html; charset=utf-8" };
  };
  const session = new WebSessions(load);
  const act = async (action: string, value = "", selector = "", ok = true) => {
    const result = await session.perform("one", [origin], { action, value, selector }, new AbortController().signal);
    assert.equal(result.ok, ok);
    return result;
  };
  try {
    for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.0.1", "169.254.169.254", "::ffff:127.0.0.1", "0.0.0.0"]) {
      assert.equal(publicV4(ip), false);
    }
    assert.equal(publicV4("93.184.216.34"), true);
    await act("open", other, "", false);
    await act("open", origin);
    assert.match((await act("dom")).output, /#name/);
    await act("fill", "禁止点击", "#box", false);
    assert.ok(!(await act("read")).output.includes("123"));
    await act("click", "", "#disabled", false);
    await act("fill", "试验", "#name");
    await act("click", "", "#ok");
    await act("expect", "试验", "p");
    const shot = await act("screenshot");
    assert.ok(shot.image?.startsWith("data:image/jpeg;base64,"));
    await act("click", "", "a");
    assert.match((await act("read")).output, /下一页/);
    assert.match((await act("back")).output, /示例/);
    assert.match((await act("forward")).output, /下一页/);
    assert.match((await act("reload")).output, /下一页/);
    await act("open", origin + "/bad", "", false);
    assert.ok(calls.every((s) => s.startsWith(origin + "/")));
    await act("close");
    await act("read", "", "", false);
    const timeout = new WebSessions(async () => new Promise(() => {}), 1500);
    const open = { action: "open", selector: "", value: origin };
    const late = await timeout.perform("late", [origin], open, new AbortController().signal);
    timeout.stop();
    assert.equal(late.ok, false);
    assert.match(late.output, /超时/);
    const abort = new AbortController();
    const waiting = session.perform("abort", [origin], open, abort.signal);
    setTimeout(() => abort.abort(), 40);
    await assert.rejects(waiting);
  } finally {
    session.stop();
  }
}, 45000);

test.skipIf(!canBrowse())("提交和页面脚本要求单次许可，提交前重新比对来源、地址和字段", async () => {
  const origin = "https://demo.invalid";
  const sent: [string, string | undefined][] = [];
  const session = new WebSessions(async (url, method, _signal, body) => {
    if (method === "POST") sent.push([url.href, body]);
    const html =
      '<!doctype html><form id="ok" method="post" action="/send"><input name="message" id="q" value="abc"></form>' +
      '<form method="post" id="bad"><input type="hidden" name="extra" value="1"></form>';
    return { code: 200, body: Buffer.from(method === "POST" ? "received" : html), type: "text/html; charset=utf-8" };
  });
  const signal = new AbortController().signal;
  let binding: import("../../src/harness/types.js").PageBinding | undefined;
  const act = (action: string, value = "", selector = "#ok", approved = false) =>
    session.perform(
      "proof",
      [origin],
      { action, value, selector, ...(approved && binding ? { page: binding } : {}) },
      signal,
      approved,
    );
  try {
    assert.ok((await act("open", origin)).ok);
    assert.equal((await act("evaluate", "1+2")).ok, false);
    assert.equal((await act("evaluate", "1+2", "", true)).ok, false);
    binding = (await act("previewPage")).page;
    assert.equal(binding?.site, origin + "/");
    assert.equal((await act("evaluate", "1+2", "", true)).output, "3");
    assert.ok((await act("reload")).ok);
    assert.match((await act("evaluate", "1+2", "", true)).output, /网页已变化/);
    binding = (await act("previewPage")).page;
    const preview = await act("previewForm");
    assert.deepEqual(JSON.parse(preview.output), {
      source: origin + "/",
      url: origin + "/send",
      fields: [["message", "abc"]],
    });
    assert.equal((await act("submit", preview.output)).ok, false);
    assert.ok((await act("fill", "a b&c", "#q")).ok);
    assert.equal((await act("submit", preview.output, "#ok", true)).ok, false);
    assert.deepEqual(sent, []);
    const next = await act("previewForm");
    assert.ok((await act("submit", next.output, "#ok", true)).ok);
    assert.deepEqual(sent, [[origin + "/send", "message=a+b%26c"]]);
    assert.equal((await act("previewForm", "", "#bad")).ok, false);
    assert.equal(sent.length, 1);
  } finally {
    session.stop();
  }
}, 30000);
