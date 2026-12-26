import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MissionModels } from "../../src/harness/models.js";

test("服务商列表与凭据按账号隔离，禁用和隐藏即时生效", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ub-catalog-"));
  let owner = "one";
  let discovery = 0;
  const catalog = new MissionModels({
    dataDir, homeDir: dataDir, platform: process.platform, env: { PATH: "" },
    owner: () => owner, secrets: () => ({ file: join(dataDir, "synthetic.json") }),
    active: () => null, current: () => ({ provider: "openai", baseUrl: "", model: "" }),
    fetchImpl: (async (url: string, init: RequestInit) => {
      if (!url.startsWith("https://example.invalid/v1/")) throw Error("unexpected url");
      if (url.endsWith("/models")) {
        expect(init.redirect).toBe("error");
        return Response.json({ data: [{ id: "fake-" + ++discovery }] });
      }
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    }) as typeof fetch,
  });
  try {
    const entry = { action: "add", name: "test", provider: "openai", baseUrl: "https://example.invalid/v1", apiKey: "synthetic-value", models: ["manual"] };
    const result = await catalog.manage(entry);
    const p = result.providers.find(row => row.name === "test")!;
    expect(p.models).toEqual(["manual", "fake-1"]);
    expect(JSON.stringify(result)).not.toContain(entry.apiKey);
    expect(JSON.stringify(p)).not.toContain(entry.baseUrl);
    const choice = { profile: p.id, model: "manual" };
    await catalog.manage({ action: "favorite", id: p.id, model: choice.model, starred: true });
    expect(catalog.providers().find(row => row.id === p.id)?.favorites).toEqual(["manual"]);
    await catalog.manage({ action: "test", choice });
    await catalog.manage({ action: "toolModel", choice });
    expect((await catalog.manage({ action: "optimize", text: "写测试" })).suggestion).toEqual("ok");
    expect((await catalog.manage({ action: "toolModel", choice: null })).toolModel).toBeUndefined();
    await catalog.manage({ action: "refresh", id: p.id });
    expect(catalog.providers().find(row => row.id === p.id)?.models).toContain("fake-2");
    await catalog.manage({ action: "change", id: p.id, models: p.models, enabled: true, hidden: ["manual"] });
    await expect(catalog.backend(choice)).rejects.toThrow("停用");
    await catalog.manage({ action: "change", id: p.id, models: p.models, enabled: false, hidden: [] });
    await expect(catalog.backend(choice)).rejects.toThrow("停用");
    owner = "two";
    expect(catalog.providers().find(row => row.id === p.id)).toBeUndefined();
    await expect(catalog.manage({ ...entry, baseUrl: "http://example.invalid/v1" })).rejects.toThrow("HTTPS");
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
