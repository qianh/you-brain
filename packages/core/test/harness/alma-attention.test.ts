import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AlmaAttention, type AlmaPush } from "../../src/harness/alma-attention.js";

test("Alma 独立跟踪提问、授权及后台审批，离线重试，不转发正文，失败读取不撤回", async () => {
  let online = false, current = true, fail = true, readError = false, pending = true;
  const pushes: AlmaPush[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/ws/herdr") return new Response(null, { status: 404 });
      if (readError) return new Response(null, { status: 500 });
      if (path === "/api/personal/approvals") return Response.json({ approvals: [
        { id: "private", status: pending ? "pending" : "approved", action: "private" },
      ] });
      if (path === "/api/handoff/tool-approvals" || path === "/api/handoff/user-questions")
        return Response.json(pending ? [{ requestId: "private", questions: [{ isSecret: true }], title: "private" }] : []);
      return new Response(null, { status: 404 });
    },
  });
  const watcher = new AlmaAttention(server.url.origin, {
    connected: () => online,
    recipients: () => ["phone-001"],
    send: async push => {
      if (fail) { fail = false; throw Error("offline"); }
      pushes.push(push);
    },
  }, () => current);
  try {
    await watcher.poll();
    expect(pushes).toHaveLength(0);
    online = true;
    await watcher.poll();
    expect(pushes).toHaveLength(2);
    await watcher.poll();
    await watcher.poll();
    expect(pushes).toHaveLength(3);
    expect(new Set(pushes.map(p => p.link)).size).toBe(3);
    expect(JSON.stringify(pushes)).not.toContain("private");
    expect(pushes.every(p => p.status === "waiting" && /^ubrain:\/\/alma\/[a-f0-9]{64}\?to=phone-001$/.test(p.link))).toBe(true);
    pending = false;
    readError = true;
    await watcher.poll();
    expect(pushes).toHaveLength(3);
    readError = false;
    await watcher.poll();
    expect(pushes.filter(p => p.status === "done").map(p => p.link).sort()).toEqual(pushes.slice(0,3).map(p => p.link).sort());
    pending = true;
    current = false;
    await watcher.poll();
    expect(pushes).toHaveLength(6);
  } finally { watcher.stop(); server.stop(true); }
});

test("重启后不重复发送，按手机授权增减单独发送和撤回", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ub-attention-"));
  const pushes: AlmaPush[] = [];
  let recipients = ["phone-001"];
  let pending = true;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/api/handoff/user-questions")
        return Response.json(pending ? [{ requestId: "q" }] : []);
      return new Response(null, { status: 404 });
    },
  });
  const create = () => new AlmaAttention(server.url.origin, {
    connected: () => true, recipients: () => recipients, send: async p => { pushes.push(p); },
  }, () => true, join(dir, "state.json"));
  let watcher = create();
  try {
    await watcher.poll();
    watcher.stop();
    watcher = create();
    await watcher.poll();
    expect(pushes).toHaveLength(1);
    recipients = ["phone-002"];
    await watcher.poll();
    expect(pushes.filter(p => p.status === "waiting").map(p => p.link.split("?to=")[1])).toEqual(["phone-001", "phone-002"]);
    expect(pushes.find(p => p.status === "done")?.link).toBe(pushes[0]?.link);
    watcher.stop();
    pending = false;
    watcher = create();
    await watcher.poll();
    expect(pushes.at(-1)).toMatchObject({ status: "done", link: pushes[1]!.link });
    pending = true;
    await watcher.poll();
    recipients = [];
    await watcher.poll();
    await watcher.poll();
    expect(pushes.slice(-2).map(p => p.status)).toEqual(["waiting", "done"]);
  } finally { watcher.stop(); server.stop(true); await rm(dir, { recursive: true, force: true }); }
});

test("Herdr 后台快照只推未静音且需处理的任务，结束等待后撤回", async () => {
  const pushes: AlmaPush[] = [];
  let connected = false;
  const pane = { pane_id: "a", workspace_id: "ws", tab_id: "t", agent_status: "blocked", agent: "cli", blocked_kind: "ask" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      if (new URL(req.url).pathname === "/api/herdr/mutes") return Response.json({ workspaces: ["muted"], tabs: ["quiet"] });
      return Response.json([]);
    },
    websocket: {
      open(ws) {
        ws.subscribe("events");
        ws.send(JSON.stringify({ type: "snapshot", snapshot: { panes: [
          pane, { ...pane, pane_id: "b", tab_id: "quiet" }, { ...pane, pane_id: "c", workspace_id: "muted" },
          { ...pane, pane_id: "d", scheduled_resume: { send_at: Date.now() + 60000 } },
          { ...pane, pane_id: "e", agent_status: "done" },
        ] } }));
        connected = true;
      },
      message() {},
    },
  });
  const watcher = new AlmaAttention(server.url.origin, {
    connected: () => true, recipients: () => ["phone-001"], send: async p => { pushes.push(p); },
  }, () => true);
  try {
    await watcher.poll();
    for (let i = 0; i < 50 && !pushes.length; i++) { await Bun.sleep(10); await watcher.poll(); }
    expect(connected).toBe(true);
    await watcher.poll();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.title).toContain("补充信息");
    for (const agent_status of ["blocked", "working"]) {
      server.publish("events", JSON.stringify({ type: "snapshot", snapshot: { panes: [{ ...pane, blocked_kind: "approve", agent_status }] } }));
      const before = pushes.length;
      for (let i = 0; i < 50 && before === pushes.length; i++) { await Bun.sleep(10); await watcher.poll(); }
    }
    expect(pushes[1]?.title).toContain("授权");
    expect(pushes.map(p => p.status)).toEqual(["waiting", "waiting", "done"]);
    expect(new Set(pushes.map(p => p.link)).size).toBe(1);
  } finally { watcher.stop(); server.stop(true); }
});
