import { describe, expect, test } from "bun:test";

import { createAcpgwService, versionAtLeast, type AcpgwRunner } from "../../src/acpgw/service.js";
import { HttpError } from "../../src/http/handlers.js";

const STATE = { file: "/x/config.json", agents: [], stages: [], defaults: {} };

function fakeRunner(version = "0.3.6"): { run: AcpgwRunner; calls: string[][]; inputs: (string | undefined)[] } {
  const calls: string[][] = [];
  const inputs: (string | undefined)[] = [];
  const run: AcpgwRunner = async (_bin, args, { input }) => {
    calls.push([...args]);
    inputs.push(input);
    if (args[0] === "--version") return { code: 0, stdout: `${version}\n`, stderr: "" };
    if (args[1] === "state") return { code: 0, stdout: JSON.stringify(STATE), stderr: "" };
    const agent = args.at(-1);
    const model = args.find((arg) => arg.startsWith("--model="))?.slice("--model=".length);
    if (args[1] === "models" && agent === "dead") return { code: 0, stdout: JSON.stringify({ ok: false, detail: "需登录" }), stderr: "" };
    if (args[1] === "models" && agent === "broken") return { code: 1, stdout: "", stderr: "acpgw：配置文件损坏\n" };
    if (args[1] === "models") return { code: 0, stdout: JSON.stringify({ ok: true, model: model ?? "m1" }), stderr: "" };
    if (args[1] === "save" && input?.includes("bad")) return { code: 2, stdout: "", stderr: "acpgw：阶段 plan 的设置无效：至少要有一个模型\n" };
    if (args[1] === "save") return { code: 0, stdout: JSON.stringify(STATE), stderr: "" };
    return { code: 1, stdout: "", stderr: "acpgw：没想到\n" };
  };
  return { run, calls, inputs };
}

describe("acpgw service", () => {
  test("没装 acpgw 时只报告未安装，不调用命令", async () => {
    const { run, calls } = fakeRunner();
    const service = createAcpgwService({ locate: () => null, run });
    expect(await service.status()).toMatchObject({ installed: false, minVersion: "0.3.6" });
    expect(calls).toEqual([]);
    await expect(service.models("claude", "", false)).rejects.toBeInstanceOf(HttpError);
  });

  test("旧版本会把 config 当成打开网页，所以只报告需要更新", async () => {
    const { run, calls } = fakeRunner("0.3.5");
    const service = createAcpgwService({ locate: () => "/bin/acpgw", run });
    expect(await service.status()).toMatchObject({ installed: true, outdated: true, version: "0.3.5" });
    expect(calls).toEqual([["--version"]]);
    await expect(service.save({})).rejects.toMatchObject({ status: 503 });
  });

  test("读取状态，模型列表按 agent + 模型缓存，失败不缓存", async () => {
    const { run, calls } = fakeRunner();
    const service = createAcpgwService({ locate: () => "/bin/acpgw", run });
    expect(await service.status()).toMatchObject({ installed: true, version: "0.3.6", state: STATE });
    expect(await service.models("codex", "m2", false)).toEqual({ ok: true, model: "m2" });
    await service.models("codex", "m2", false);
    await service.models("codex", "m2", true);
    await service.models("dead", "", false);
    await service.models("dead", "", false);
    const probes = calls.filter((args) => args[1] === "models");
    expect(probes).toEqual([
      ["config", "models", "--model=m2", "--", "codex"],
      ["config", "models", "--model=m2", "--", "codex"],
      ["config", "models", "--", "dead"],
      ["config", "models", "--", "dead"],
    ]);
    expect(calls.filter((args) => args[0] === "--version")).toHaveLength(1);
  });

  test("acpgw 出错时请求报错结束，不会一直挂着，也不缓存", async () => {
    const { run, calls } = fakeRunner();
    const service = createAcpgwService({ locate: () => "/bin/acpgw", run });
    await expect(service.models("broken", "", false)).rejects.toMatchObject({ status: 502, message: "配置文件损坏" });
    await expect(service.models("broken", "", false)).rejects.toMatchObject({ status: 502 });
    expect(calls.filter((args) => args[1] === "models")).toHaveLength(2);
  });

  test("acpgw 运行失败时报出原因，不误报成版本旧", async () => {
    const run: AcpgwRunner = async () => ({ code: 1, stdout: "", stderr: "acpgw：找不到 Node 22.13 或更高版本\n" });
    const service = createAcpgwService({ locate: () => "/bin/acpgw", run });
    await expect(service.status()).rejects.toMatchObject({ status: 502, message: "acpgw 无法运行：找不到 Node 22.13 或更高版本" });
  });

  test("后台服务的 PATH 补上常见安装目录", async () => {
    const { acpgwEnv } = await import("../../src/acpgw/service.js");
    const env = acpgwEnv({ PATH: "/usr/bin" }, "/home/u");
    expect(env.PATH).toBe("/usr/bin:/home/u/.local/bin:/opt/homebrew/bin:/usr/local/bin");
    expect(env.HOME).toBe("/home/u");
  });

  test("保存经 stdin 传 JSON，acpgw 的用法错误转成 400 并去掉前缀", async () => {
    const { run, inputs } = fakeRunner();
    const service = createAcpgwService({ locate: () => "/bin/acpgw", run });
    const stages = { plan: { strategy: "fallback" as const, models: [{ agent: "claude" }] } };
    expect(await service.save(stages)).toEqual(STATE);
    expect(JSON.parse(inputs.at(-1) ?? "")).toEqual(stages);
    const bad = { plan: { strategy: "fallback" as const, models: [{ agent: "bad" }] } };
    await expect(service.save(bad)).rejects.toMatchObject({ status: 400, message: "阶段 plan 的设置无效：至少要有一个模型" });
  });

  test("版本号逐段按数字比较", () => {
    expect(versionAtLeast("0.3.10", "0.3.6")).toBe(true);
    expect(versionAtLeast("0.3.6", "0.3.6")).toBe(true);
    expect(versionAtLeast("0.3.5", "0.3.6")).toBe(false);
    expect(versionAtLeast("", "0.3.6")).toBe(false);
  });
});

describe("/api/acpgw", () => {
  test("读取状态和模型、保存时先校验请求体，没接入时返回 503", async () => {
    const { handleApi, errorResponse } = await import("../../src/http/handlers.js");
    const { ChangeHub } = await import("../../src/http/hub.js");
    const { run, calls } = fakeRunner();
    const acpgw = createAcpgwService({ locate: () => "/bin/acpgw", run });
    const call = (deps: object, method: string, path: string, body?: unknown) =>
      handleApi(
        new Request(`http://127.0.0.1${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
        new URL(`http://127.0.0.1${path}`),
        { hub: new ChangeHub(), createId: () => "id", deps: deps as never },
      ).catch(errorResponse);

    expect((await call({}, "GET", "/api/acpgw")).status).toBe(503);
    expect(await (await call({ acpgw }, "GET", "/api/acpgw")).json()).toMatchObject({ installed: true, state: STATE });
    expect(await (await call({ acpgw }, "GET", "/api/acpgw/models?agent=codex&model=m2")).json()).toEqual({ ok: true, model: "m2" });
    expect((await call({ acpgw }, "GET", "/api/acpgw/models")).status).toBe(400);
    expect((await call({ acpgw }, "GET", "/api/acpgw/models?agent=codex%0Am1")).status).toBe(400);
    expect((await call({ acpgw }, "GET", "/api/acpgw/models?agent=codex&model=a%20b")).status).toBe(400);

    const stages = { review: { strategy: "parallel", avoidAuthor: true, models: [{ agent: "claude", effort: "high" }] } };
    expect((await call({ acpgw }, "PUT", "/api/acpgw/stages", stages)).status).toBe(200);
    const before = calls.length;
    for (const body of [{ review: { strategy: "x", models: [{ agent: "a" }] } }, { review: { strategy: "fallback", models: [] } }, { review: { strategy: "fallback", models: [{ agent: "a", extra: 1 }] } }]) {
      expect((await call({ acpgw }, "PUT", "/api/acpgw/stages", body)).status).toBe(400);
    }
    expect(calls.length).toBe(before);
    expect((await call({ acpgw }, "POST", "/api/acpgw/stages", stages)).status).toBe(405);
  });
});
