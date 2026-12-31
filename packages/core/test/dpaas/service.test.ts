import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePhoneDpaas } from "../../src/dpaas/phone.js";
import { DpaasService } from "../../src/dpaas/service.js";
import { DpaasAction, type Release } from "../../src/dpaas/types.js";
import { startDaemonHttp } from "../../src/http/server.js";
import type { HttpDeps } from "../../src/http/deps.js";

const directories: string[] = [];
afterEach(async () => {
  for (const path of directories.splice(0)) await rm(path, { force: true, recursive: true });
});

const image = "registry.invalid/demo:abc123";
const build = (mode: Release["mode"] = "publish", env: Release["env"] = "gray") => ({
  id: crypto.randomUUID(), action: "build" as const, app: "demo", name: "Demo v1", env, mode,
  branch: "feature/pay", sha: "a".repeat(40), git: "git@git.invalid:demo/app.git", prod: "dpaas_cce_sh", platform: env === "gray" ? "dpaas" : "dpaas_cce_sh",
});

async function fixture() {
  const homeDir = await mkdtemp(join(tmpdir(), "yb-dpaas-"));
  directories.push(homeDir);
  const scripts = join(homeDir, ".codex/skills/dpass-ops/scripts");
  await mkdir(scripts, { recursive: true });
  const put = (name: string, text: string) => writeFile(join(homeDir, name), text);
  await mkdir(join(homeDir, ".dpass"));
  await writeFile(join(homeDir, ".dpass/token.cache"), JSON.stringify({ token: "mock", username: "test", expire: 4000000000 }), { mode: 0o600 });
  await writeFile(join(scripts, "api-client.sh"), "");
  await writeFile(join(scripts, "config.sh"), "");
  await writeFile(join(homeDir, "git"), '#!/bin/sh\n[ "$*" = "ls-remote --heads -- git@git.invalid:demo/app.git" ] || exit 2\n' +
    'if [ -f advanced ]; then echo "' + "c".repeat(40) + ' refs/heads/feature/pay"; else echo "' + "a".repeat(40) + ' refs/heads/feature/pay"; fi\necho "' + "b".repeat(40) + ' refs/heads/main"\n', { mode: 0o700 });
  await writeFile(join(scripts, "production.sh"), `set -eu
require_session() { DPASS_USERNAME=mock; }
urlencode() { printf %s "$1"; }
api_request() {
  case "$2" in
    */tektonci/detail?build=build-1*)
      if [ -f replaced ]; then echo '{"code":20000,"data":{"status":"success","iname":"registry.invalid/demo:other"}}'; return; fi
      if [ -f wrongsha ]; then echo '{"code":20000,"data":{"status":"success","iname":"registry.invalid/demo:abc123","commit_sha":"cccccccccccccccccccccccccccccccccccccccc"}}'; return; fi
      echo '{"code":20000,"data":{"status":"success","iname":"registry.invalid/demo:abc123"}}' ;;
    */kruise/check?pid=101)
      if [ -f transitionFailed ]; then echo '{"code":50002}'; else echo '{"code":20000}'; fi ;;
    *) exit 1 ;;
  esac
}
publish_detail_response() {
  echo "publish-status $1" >> calls
  if [ "$1" = 101 ] && [ -f cancelledOnly ]; then
    echo '{"code":20000,"data":{"pid":"101","operation_env":"prod_advance","operation_status":"已取消"}}'
    return
  fi
  if [ "$1" = 101 ] && [ -f promoted ]; then
    echo '{"code":20000,"data":{"pid":"101","operation_env":"prod_advance","operation_status":"发布已确认","operation_HasRollback":true}}'
    return
  fi
  if [ -f brief ]; then
    echo '{"code":20000,"data":{"operation_env":"gray","operation_status":"待发布","operation_ApprovePublish":true,"operation_ApplyPublish":false}}'
    return
  fi
  printf '{"code":20000,"data":{"pid":"%s","operation_env":"%s","operation_status":"%s","operation_ApprovePublish":true,"operation_ApplyPublish":true,"operation_HasRollback":true,"taskName":"Demo v1","publishApps":[{"appName":"demo","image":"registry.invalid/demo:abc123"}]}}\\n' "$1" "$(cat destination)" "$(cat stage)"
}
if [ "$0" = dpaas-detail ]; then return; fi
echo "$*" >> calls
case "$1" in
  publish-projects) echo '{"code":20000,"data":[{"app_name":"demo"}]}' ;;
  info)
    if [ -f custom ]; then cat custom; exit; fi
    echo '{"code":20000,"data":{"app_name":"demo","appgiturl":"git@git.invalid:demo/app.git","prod":"dpaas_cce_sh","gray":"dpaas"}}' ;;
  package)
    [ "$#" = 4 ] || exit 1
    if [ -f bad ]; then echo "unsafe output" >&2; exit 1; fi
    if [ -f offline ]; then echo "生产镜像打包已提交：app=$2, ref=$3, taskID=build-1" >&2; exit 1; fi
    if [ -f timeout ]; then echo '{"code":50001,"data":{"task_id":"build-1","status":"timeout"}}'; exit 1; fi
    if [ -f failed ]; then echo '{"code":50000,"data":{"task_id":"build-1","status":"failed"}}'; exit 1; fi
    if [ -f moved ]; then echo '{"code":20000,"data":{"task_id":"build-1","status":"success","image":"registry.invalid/demo:abc123","sha":"cccccccccccccccccccccccccccccccccccccccc"}}'; exit; fi
    if [ -f unverified ]; then touch advanced; fi
    echo '{"code":20000,"data":{"task_id":"build-1","status":"success","image":"registry.invalid/demo:abc123"}}' ;;
  images)
    if [ -f stale ]; then echo '{"code":20000,"data":["registry.invalid/demo:wrong"]}'; else echo '{"code":20000,"data":["registry.invalid/demo:abc123"]}'; fi ;;
  publish)
    [ "$2" = "--create-only" ] || exit 1
    if [ -f hold ]; then echo "待审批" > stage; else echo "待发布" > stage; fi
    shift
    [ "$4" = "demo=registry.invalid/demo:abc123" ] || exit 1
    echo "$2" > destination
    if [ -f lost ]; then exit 1; fi
    printf '{"code":20000,"data":{"pid":"101","operation_env":"%s","task":"%s","state":"created"}}\\n' "$2" "$3" ;;
  start-publish)
    if [ -f precheck ]; then echo '{"code":50000,"data":{"pid":"101","operation_status":"审批通过","operation_ApplyPublish":false},"message":"发布任务当前不允许开始发布"}'; exit 1; fi
    echo "发布中" > stage; echo '{"code":20000}' ;;
  wait-publish)
    if [ -f blocked ]; then echo "发布检查失败" > stage; echo '{"code":20000,"data":{"state":"failed"}}'; exit 1; fi
    echo "上线成功" > stage; echo '{"code":20000}' ;;
  confirm-publish) if [ ! -f delay ]; then echo "发布已确认" > stage; fi; echo '{"code":20000}' ;;
  cancel-pre-release) echo "回滚成功" > stage; echo '{"code":20000}' ;;
  submit-pre-to-prod)
    if [ -f bad ]; then exit 2; fi
    if [ -f partial ]; then echo '{"code":50002,"transition":{"prod_pid":"102"}}'; exit 1; fi
    touch promoted; echo prod > destination; echo "待审批" > stage
    echo '{"code":20000,"data":{"pre_pid":"101","prod_pid":"102","transition_status":"success","production":{"pid":"102","operation_env":"prod"}}}' ;;
  *) exit 1 ;;
esac
`);
  const create = () => new DpaasService({
    homeDir, dataDir: homeDir, env: { PATH: homeDir + ":/usr/bin:/bin" }, signal: new AbortController().signal,
  });
  const service = create();
  const latest = async () => { await service.settled(); return (await service.board()).releases[0]!; };
  async function follow(r: Release, action: Exclude<DpaasAction["action"], "build" | "attach">) {
    await service.action({ action, id: r.id, revision: r.revision, pid: r.pid });
    return latest();
  }
  return { homeDir, service, follow, latest, put, create, calls: () => readFile(join(homeDir, "calls"), "utf8") };
}

test("HTTP 只接受明确环境与远端项目，打包后按本次镜像发布，最终确认独立且不可重放", async () => {
  const f = await fixture();
  const server = await startDaemonHttp({ dataDir: f.homeDir, deps: { dpaas: f.service } as unknown as HttpDeps });
  try {
    const api = (path: string, body?: unknown) => fetch(server.baseUrl + "/api/dpaas" + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : null,
    });
    expect((await api("/projects")).status).toBe(400);
    expect((await api("", { ...build(), env: "test" })).status).toBe(400);
    expect((await api("", { ...build(), image: "forged" })).status).toBe(400);
    expect((await api("", { ...build(), app: "-x;ls" })).status).toBe(400);
    expect(await (await api("/projects?env=gray")).json()).toEqual(["demo"]);
    expect(await (await api("/project?env=gray&app=demo")).json()).toMatchObject({
      branches: [{ branch: "feature/pay", sha: "a".repeat(40) }, { branch: "main", sha: "b".repeat(40) }],
    });
    const cmd = build();
    const results = await Promise.all([api("", cmd), api("", cmd)]);
    expect(results.every(r => r.ok)).toBe(true);
    const r = await f.latest();
    expect(r).toMatchObject({ pid: "101", phase: "online", image, busy: false });
    expect((await f.calls()).match(/^package /gm)).toHaveLength(1);
    expect(await f.calls()).toContain("publish --create-only gray Demo v1 demo=" + image);
    expect(await f.calls()).not.toContain("confirm-publish");
    expect((await f.create().board()).releases).toEqual([r]);
    expect((await f.follow(r, "confirm")).phase).toBe("confirmed");
    await expect(f.follow(r, "confirm")).rejects.toThrow();
    expect((await f.calls()).match(/^confirm-publish /gm)).toHaveLength(1);
  } finally { await server.stop(); }
});

test("仅打包、仅申请、等待审批、正式开始分别执行，不重复构建", async () => {
  const f = await fixture();
  await f.service.action(build("package", "prod"));
  const first = await f.latest();
  expect(first.phase).toBe("packaged");
  expect(await f.calls()).not.toContain("publish prod");
  await f.put("hold", "");
  const created = await f.follow(first, "apply");
  expect(created.phase).toBe("approval");
  expect(await f.calls()).toContain("publish --create-only prod");
  expect(await f.calls()).not.toContain("start-publish");
  const waiting = await f.follow(created, "refresh");
  await expect(f.follow(waiting, "start")).rejects.toThrow();
  await f.put("stage", "待发布");
  const ready = await f.follow(waiting, "refresh");
  expect((await f.follow(ready, "start")).phase).toBe("online");
  expect((await f.calls()).match(/^package /gm)).toHaveLength(1);
  expect(await f.calls()).toContain("start-publish 101\npublish-status 101\nwait-publish 101");
});

test("预发只能转生产或取消，新工单不自动开始", async () => {
  for (const action of ["promote", "cancel"] as const) {
    const f = await fixture();
    await f.service.action(build("publish", "prod_advance"));
    const pre = await f.latest();
    await expect(f.follow(pre, "confirm")).rejects.toThrow();
    const next = await f.follow(pre, action);
    if (action === "promote") expect(next).toMatchObject({ phase: "approval", env: "prod", prePid: "101", pid: "102", image });
    else expect(next.phase).toBe("cancelled");
    expect(await f.calls()).not.toContain("start-publish 102");
  }
});

test.each(["sha", "custom", "stale", "replaced", "bad"])("目标或回执异常 (%s) 时不发单，不回传标准错误", async scenario => {
  const f = await fixture();
  if (scenario !== "sha") await f.put(scenario, '{"code":20000,"data":{"app_name":"other","prod":"nebula"}}');
  const cmd = build();
  if (scenario === "sha") cmd.sha = "c".repeat(40);
  await f.service.action(cmd);
  const last = await f.latest();
  expect(last.error).toBeTruthy();
  expect(JSON.stringify(last)).not.toContain("unsafe output");
  expect(await f.calls()).not.toMatch(/^publish /m);
  if (scenario === "sha" || scenario === "custom") expect(await f.calls()).not.toContain("package ");
});

test("工单目标变化拒绝操作，预发转换断线保留源工单，重启不重发", async () => {
  const f = await fixture();
  await f.service.action(build("publish", "prod_advance"));
  const pre = await f.latest();
  await f.put("destination", "prod");
  const conflict = await f.follow(pre, "promote");
  expect(conflict.error).toBeTruthy();
  expect(await f.calls()).not.toContain("submit-pre-to-prod");
  await f.put("destination", "prod_advance");
  await f.put("bad", "");
  const failed = await f.follow(conflict, "promote");
  expect(failed).toMatchObject({ pid: "101", phase: "uncertain", busy: false });
  await expect(f.follow(failed, "promote")).rejects.toThrow();
  const refreshed = await f.follow(failed, "refresh");
  expect(refreshed).toMatchObject({ pending: "promote", phase: "uncertain" });
  await expect(f.follow(refreshed, "promote")).rejects.toThrow();
  await f.put("dpaas-releases.json", JSON.stringify([{ ...failed, busy: true }]));
  expect((await f.create().board()).releases[0]).toMatchObject({ phase: "uncertain", busy: false, pid: "101" });
  expect((await f.calls()).match(/^submit-pre-to-prod /gm)).toHaveLength(1);
});

test("打包没有提交号且分支发生变化时暂停自动发布，明确选中该镜像后可申请", async () => {
  const f = await fixture();
  await f.put("unverified", "");
  await f.service.action(build());
  const r = await f.latest();
  expect(r).toMatchObject({ verified: false, phase: "packaged", image, busy: false });
  expect(await f.calls()).not.toMatch(/^publish /m);
  const applied = await f.follow(r, "apply");
  expect(applied.phase).toBe("ready");
  expect(await f.calls()).not.toContain("start-publish");
});

test("打包后目标平台被改动时保留产物，不向新环境发单", async () => {
  const f = await fixture();
  await f.service.action(build("package"));
  const r = await f.latest();
  await f.put("custom", JSON.stringify({ code: 20000, data: { app_name: "demo", appgiturl: r.git, prod: r.prod, gray: "dpaas_other" } }));
  const result = await f.follow(r, "publish");
  expect(result).toMatchObject({ phase: "packaged", image });
  expect(result.error).toContain("配置");
  expect(await f.calls()).not.toMatch(/^publish /m);
});

test("创建工单时中断可手动核对关联，不自动补发或启动", async () => {
  const f = await fixture();
  await f.put("lost", "");
  await f.service.action(build());
  const r = await f.latest();
  expect(r).toMatchObject({ pending: "create", phase: "uncertain", pid: null });
  await f.service.action({ action: "attach", id: r.id, pid: null, revision: r.revision, ticket: "101" });
  const attached = await f.latest();
  expect(attached).toMatchObject({ pending: null, phase: "ready", pid: "101" });
  expect((await f.calls()).match(/^publish /gm)).toHaveLength(1);
  expect(await f.calls()).not.toContain("start-publish");
});

test("确认后的旧状态不解锁重复确认，回查见到新状态才结束", async () => {
  const f = await fixture();
  await f.service.action(build());
  const r = await f.latest();
  await f.put("delay", "");
  const pending = await f.follow(r, "confirm");
  expect(pending).toMatchObject({ phase: "uncertain", pending: "confirm" });
  const refreshed = await f.follow(pending, "refresh");
  await expect(f.follow(refreshed, "confirm")).rejects.toThrow();
  await f.put("stage", "发布已确认");
  expect((await f.follow(refreshed, "refresh")).phase).toBe("confirmed");
  expect((await f.calls()).match(/^confirm-publish /gm)).toHaveLength(1);
});

test("分支在打包时前移时拒绝新提交的镜像，不能从历史记录绕过", async () => {
  const f = await fixture();
  await f.put("moved", "");
  await f.service.action(build());
  const item = await f.latest();
  expect(item).toMatchObject({ phase: "failed", verified: false });
  await expect(f.follow(item, "publish")).rejects.toThrow();
  expect(await f.calls()).not.toMatch(/^publish /m);
});

test("转换失败的回执含生产 PID 时保留两个编号，未核实前不可启动", async () => {
  const f = await fixture();
  await f.put("partial", "");
  await f.service.action(build("publish", "prod_advance"));
  const pre = await f.latest();
  const result = await f.follow(pre, "promote");
  expect(result).toMatchObject({ pid: "102", prePid: "101", pending: "promote", phase: "uncertain" });
  const check = await f.follow(result, "refresh");
  expect(check.pending).toBe("promote");
  await expect(f.follow(check, "start")).rejects.toThrow();
});

test("自动发布先保存工单并等待审批，只从待发布启动一次", async () => {
  const f = await fixture();
  await f.put("hold", "");
  await f.service.action(build());
  try {
    for (let n = 0; n < 100; n++) {
      const r = (await f.service.board()).releases[0]!;
      if (r.phase === "approval" || !r.busy) break;
      await Bun.sleep(30);
    }
    const waiting = (await f.service.board()).releases[0]!;
    expect(waiting).toMatchObject({ phase: "approval", busy: true, pid: "101" });
    expect(await f.calls()).not.toContain("start-publish");
    expect((await f.create().board()).releases[0]).toMatchObject({ phase: "uncertain", busy: false, pid: "101" });
  } finally {
    await f.put("stage", "待发布");
    await f.service.settled();
  }
  expect((await f.latest()).phase).toBe("online");
  expect((await f.calls()).match(/^start-publish /gm)).toHaveLength(1);
}, 15000);

test("没有运维脚本时允许查看记录，不能提交", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "yb-dpaas-empty-"));
  directories.push(homeDir);
  const service = new DpaasService({ homeDir, dataDir: homeDir, env: {}, signal: new AbortController().signal });
  expect(await service.board()).toEqual({ connection: "missing", releases: [] });
  await expect(service.action(build())).rejects.toThrow("dpass-ops");
});

test("打包失败保留任务号，超时仅回查原任务，恢复不发单", async () => {
  for (const flag of ["failed", "timeout", "offline"]) {
    const f = await fixture();
    await f.put(flag, "");
    await f.service.action(build());
    const result = await f.latest();
    expect(result).toMatchObject({ taskId: "build-1", phase: flag === "failed" ? "failed" : "uncertain", busy: false });
    if (flag !== "failed") {
      const check = await f.follow(result, "refresh");
      expect(check).toMatchObject({ phase: "packaged", image, pending: null, pid: null });
    } else await expect(f.follow(result, "refresh")).rejects.toThrow();
    expect((await f.calls()).match(/^package /gm)).toHaveLength(1);
    expect(await f.calls()).not.toMatch(/^publish /m);
  }
});

test("待发布但无启动权限时不能开始，精简详情不能用于手工关联", async () => {
  for (const lost of [false, true]) {
    const f = await fixture();
    await f.put("brief", "");
    if (lost) await f.put("lost", "");
    await f.service.action(build("apply"));
    const result = await f.latest();
    if (lost) {
      await f.service.action({ action: "attach", id: result.id, pid: null, revision: result.revision, ticket: "101" });
      expect(await f.latest()).toMatchObject({ pid: null, phase: "uncertain", pending: "create" });
    } else {
      expect(result).toMatchObject({ phase: "approval", pid: "101" });
      await expect(f.follow(result, "start")).rejects.toThrow();
    }
    expect(await f.calls()).not.toContain("start-publish");
  }
});

test("发布等待命令失败后回查并显示失败终态", async () => {
  const f = await fixture();
  await f.put("blocked", "");
  await f.service.action(build());
  expect(await f.latest()).toMatchObject({ phase: "failed", pid: "101", pending: null, busy: false });
  expect((await f.calls()).match(/^start-publish /gm)).toHaveLength(1);
});

test("预发转生产需同时核实转换成功和源预发完成回滚，不能仅凭两个 PID 解锁", async () => {
  for (const flag of ["transitionFailed", "cancelledOnly"]) {
    const f = await fixture();
    await f.service.action(build("publish", "prod_advance"));
    const pre = await f.latest();
    await f.put("partial", "");
    const uncertain = await f.follow(pre, "promote");
    await f.put("destination", "prod");
    await f.put("stage", "待发布");
    await f.put("promoted", "");
    await f.put(flag, "");
    const next = await f.follow(uncertain, "refresh");
    expect(next).toMatchObject({ pending: "promote", phase: "uncertain", prePid: "101", pid: "102" });
    await expect(f.follow(next, "start")).rejects.toThrow();
    expect(await f.calls()).not.toContain("start-publish 102");
  }
}, 15000);

test("已完成打包、尚未创建工单时重启，用户可核对镜像后继续申请", async () => {
  const f = await fixture();
  await f.service.action(build("package"));
  const r = await f.latest();
  await f.put("dpaas-releases.json", JSON.stringify([{ ...r, busy: true, mode: "publish" }]));
  const resumed = f.create();
  const item = (await resumed.board()).releases[0]!;
  expect(item).toMatchObject({ phase: "packaged", busy: false, image });
  await resumed.action({ action: "apply", id: item.id, pid: item.pid, revision: item.revision });
  await resumed.settled();
  expect((await resumed.board()).releases[0]?.pid).toBe("101");
  expect((await f.calls()).match(/^package /gm)).toHaveLength(1);
});

test("审批期间出现提交冲突时不启动，预检明确拒绝时可回查并手动继续", async () => {
  for (const flag of ["wrongsha", "precheck"]) {
    const f = await fixture();
    await f.service.action(build("apply"));
    const r = await f.latest();
    await f.put(flag, "");
    const rejected = await f.follow(r, "start");
    expect(rejected).toMatchObject({ pending: null, phase: "ready" });
    if (flag === "wrongsha") {
      expect(rejected.error).toContain("提交");
      expect(await f.calls()).not.toContain("start-publish");
    } else {
      expect(rejected.error).toContain("预检");
      await rm(join(f.homeDir, flag));
      const updated = await f.follow(rejected, "refresh");
      expect((await f.follow(updated, "start")).phase).toBe("online");
    }
  }
}, 15000);

test("手机只开放指定路由，使用同一本机记录和版本校验", async () => {
  const f = await fixture();
  const call = (path: string, method = "GET", input?: unknown) =>
    handlePhoneDpaas(f.service, method, path, new TextEncoder().encode(input ? JSON.stringify(input) : ""));
  expect((await call("/dpaas/projects/invalid")).status).toBe(400);
  expect((await call("/dpaas/project/gray/demo/../../other")).status).toBe(404);
  expect((await call("/dpaas/login", "GET")).status).toBe(404);
  expect((await call("/dpaas/action", "POST", { ...build(), extra: true })).status).toBe(400);
  expect(await (await call("/dpaas/projects/gray")).json()).toContain("demo");
  expect(await (await call("/dpaas/project/gray/demo")).json()).toMatchObject({ app: "demo", env: "gray" });
  const cmd = build("package");
  expect((await call("/dpaas/action", "POST", cmd)).ok).toBe(true);
  await f.service.settled();
  const r = await f.latest();
  expect(r).toMatchObject({ id: cmd.id, phase: "packaged", pid: null });
  expect(await (await call("/dpaas/board")).json()).toEqual(await f.service.board());
  expect((await call("/dpaas/action", "POST", { action: "apply", id: r.id, revision: 0, pid: null })).status).toBe(409);
  expect((await f.latest()).revision).toBe(r.revision);
});
