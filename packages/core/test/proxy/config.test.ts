import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildRuntimeConfig,
  createDefaultState,
  createDefaultTemplate,
  importLegacySingBoxConfig,
  loadNodeList,
  loadState,
  resolveProxyPaths,
} from "../../src/proxy/config.js";
import { isolatedProxy } from "./isolated.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "you-brain-proxy-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("proxy config builder and legacy import", () => {
  test("uses the macOS userspace TCP stack for imported and synthesized TUNs without changing the template", () => {
    const imported = {
      type: "tun", address: ["172.19.0.1/30"], auto_route: true,
      strict_route: false, route_exclude_address: ["172.16.0.0/12"],
    };
    const build = (inbounds: unknown[], platform: NodeJS.Platform = "darwin") => {
      const { config } = buildRuntimeConfig({
        template: { ...createDefaultTemplate(), inbounds },
        state: createDefaultState(), manualNodes: [], subscriptionNodes: [],
        mode: "tun", cacheDir: "/tmp/you-brain-proxy-cache-test", platform,
      });
      return (config.inbounds as Record<string, unknown>[]).find((ib) => ib.type === "tun");
    };
    expect(build([imported])).toEqual({ ...imported, stack: "gvisor", mtu: 4064 });
    expect(imported).not.toHaveProperty("stack");
    expect(imported).not.toHaveProperty("mtu");
    expect(build([])).toMatchObject({ stack: "gvisor", mtu: 4064 });
    const explicit = { ...imported, stack: "system", mtu: 1400 };
    expect(build([explicit])).toEqual(explicit);
    expect(build([imported], "linux")).toEqual(imported);
  });

  test("strips tun inbound in system mode and places custom direct rules before geo-cn", () => {
    const state = createDefaultState();
    state.customRules.push(
      { id: "r1", kind: "ip_cidr", value: "203.0.113.9/32", outbound: "direct" },
      { id: "r2", kind: "domain_suffix", value: "ads.example.com", outbound: "reject" },
    );
    const template = createDefaultTemplate();
    (template.route as { rules: Array<Record<string, unknown>> }).rules.splice(3, 0, {
      ip_cidr: ["100.64.0.0/10"],
      outbound: "ts-ep",
    });

    const sys = buildRuntimeConfig({
      template,
      state,
      manualNodes: [{ type: "trojan", tag: "Manual-1", server: "198.51.100.5", server_port: 443, password: "pw" }],
      subscriptionNodes: [{ type: "trojan", tag: "Sub-1", server: "198.51.100.6", server_port: 443, password: "pw2" }],
      mode: "system",
      cacheDir: "/tmp/you-brain-proxy-cache-test",
    });

    const sysInbounds = sys.config.inbounds as Array<{ type: string }>;
    expect(sysInbounds.some((i) => i.type === "tun")).toBe(false);
    expect(sysInbounds.some((i) => i.type === "mixed")).toBe(true);

    const rules = (sys.config.route as { rules: Array<Record<string, unknown>> }).rules;
    const rejectIdx = rules.findIndex((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes("ads.example.com"));
    const directIdx = rules.findIndex((r) => Array.isArray(r.ip_cidr) && r.ip_cidr.includes("203.0.113.9/32"));
    const tsIdx = rules.findIndex((r) => r.outbound === "ts-ep");
    const geoIdx = rules.findIndex((r) => Array.isArray(r.rule_set) && r.rule_set.includes("geosite-cn"));

    expect(rejectIdx).toBeGreaterThan(0);
    expect(rejectIdx).toBeLessThan(tsIdx);
    expect(directIdx).toBeGreaterThan(tsIdx);
    expect(directIdx).toBeLessThan(geoIdx);

    const tun = buildRuntimeConfig({
      template,
      state,
      manualNodes: [],
      subscriptionNodes: [],
      mode: "tun",
      cacheDir: "/tmp/you-brain-proxy-cache-test",
    });
    expect((tun.config.inbounds as Array<{ type: string }>).some((i) => i.type === "tun")).toBe(true);
    expect(tun.totalNodes).toBe(0);
  });

  test("pins cache_file to an absolute per-engine path and leaves disabled cache_file untouched", () => {
    const state = createDefaultState();
    const template = createDefaultTemplate();

    const sys = buildRuntimeConfig({
      template,
      state,
      manualNodes: [],
      subscriptionNodes: [],
      mode: "system",
      cacheDir: "/tmp/you-brain-proxy-cache-test",
    });
    const tun = buildRuntimeConfig({ template, state, manualNodes: [], subscriptionNodes: [], mode: "tun", cacheDir: "/tmp/you-brain-proxy-cache-test" });
    expect((sys.config.experimental as Record<string, unknown>).cache_file).toEqual({
      enabled: true,
      path: "/tmp/you-brain-proxy-cache-test/cache.db",
    });
    expect((tun.config.experimental as Record<string, unknown>).cache_file).toEqual({
      enabled: true,
      path: "/tmp/you-brain-proxy-cache-test/cache-tun.db",
    });

    const disabled = { ...createDefaultTemplate(), experimental: { cache_file: { enabled: false } } };
    const off = buildRuntimeConfig({ template: disabled, state, manualNodes: [], subscriptionNodes: [], mode: "system", cacheDir: "/tmp/you-brain-proxy-cache-test" });
    expect((off.config.experimental as Record<string, unknown>).cache_file).toEqual({ enabled: false });
  });

  test("pins tailscale endpoint state_directory to an absolute per-engine path", () => {
    const state = createDefaultState();
    const template = createDefaultTemplate();
    template.endpoints = [
      { type: "tailscale", tag: "ts-ep", state_directory: "tailscale", hostname: "mac-singbox" },
      { type: "tailscale", tag: "ts-abs", state_directory: "/explicit/state", taildrop_directory: "/explicit/taildrop", hostname: "other" },
    ];

    const sys = buildRuntimeConfig({ template, state, manualNodes: [], subscriptionNodes: [], mode: "system", cacheDir: "/tmp/you-brain-proxy-cache-test" });
    const tun = buildRuntimeConfig({ template, state, manualNodes: [], subscriptionNodes: [], mode: "tun", cacheDir: "/tmp/you-brain-proxy-cache-test" });
    const sysEndpoints = sys.config.endpoints as Array<Record<string, string>>;
    const tunEndpoints = tun.config.endpoints as Array<Record<string, string>>;
    expect(sysEndpoints.find((e) => e.tag === "ts-ep")?.state_directory).toBe("/tmp/you-brain-proxy-cache-test/ts-ep");
    expect(sysEndpoints.find((e) => e.tag === "ts-ep")?.taildrop_directory).toBe("/tmp/you-brain-proxy-cache-test/taildrop");
    expect(tunEndpoints.find((e) => e.tag === "ts-ep")?.state_directory).toBe("/tmp/you-brain-proxy-cache-test/ts-ep-tun");
    expect(tunEndpoints.find((e) => e.tag === "ts-ep")?.taildrop_directory).toBe("/tmp/you-brain-proxy-cache-test/taildrop-tun");
    expect(sysEndpoints.find((e) => e.tag === "ts-abs")?.state_directory).toBe("/explicit/state");
    expect(sysEndpoints.find((e) => e.tag === "ts-abs")?.taildrop_directory).toBe("/explicit/taildrop");
    expect((tun.config.endpoints as unknown[]).length).toBe(2);
  });

  test("imports legacy ~/.config/sing-box files with 0600 permissions", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const legacyDir = join(root, "legacy");
    const paths = resolveProxyPaths(dataDir, legacyDir);

    const { mkdir } = await import("node:fs/promises");
    await mkdir(legacyDir, { recursive: true });

    const tpl = createDefaultTemplate(1082, 9090);
    (tpl.route as { rules: Array<Record<string, unknown>> }).rules.splice(4, 0, {
      ip_cidr: ["203.0.113.209/32"],
      outbound: "direct",
    });
    await writeFile(join(legacyDir, "template.json"), JSON.stringify(tpl, null, 2));
    await writeFile(join(legacyDir, "subscriptions.txt"), "# comment\nhttps://sub.example.com/list\n");
    await writeFile(
      join(legacyDir, "manual-nodes.json"),
      JSON.stringify([{ type: "trojan", tag: "MyNode", server: "198.51.100.8", server_port: 443, password: "p" }]),
    );

    const res = await importLegacySingBoxConfig(paths);
    expect(res.importedTemplate).toBe(true);
    expect(res.importedSubscriptions).toBe(1);
    expect(res.importedManualNodes).toBe(1);
    expect(res.importedRules).toBe(1);

    const state = await loadState(paths);
    expect(state.subscriptions.length).toBe(1);
    expect(state.customRules[0]?.value).toBe("203.0.113.209/32");
    expect((await loadNodeList(paths.manualNodesFile)).map((n) => n.tag)).toEqual(["MyNode"]);

    const st = await stat(paths.stateFile);
    expect(st.mode & 0o777).toBe(0o600);
  });

  test("ProxyService syncs subscriptions, preserves nodes on partial failure, and passes sing-box check", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const legacyDir = join(root, "legacy-empty");

    let call = 0;
    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input);
      call += 1;
      if (url.includes("sub-ok")) {
        return new Response("trojan://pw-ok@198.51.100.40:443?sni=ok.example.com#OK-Node\n", { status: 200 });
      }
      return new Response("down", { status: 503 });
    };

    const svc = await isolatedProxy({
      dataDir,
      legacyDir,
      fetchFn: mockFetch,
    });

    await svc.addSubscription({ url: "https://sub-ok.example.com/s", name: "SubOK" });
    const firstSync = await svc.syncSubscriptions();
    expect(firstSync.okSubs).toBe(1);
    expect(firstSync.totalNodes).toBe(1);
    expect(call).toBe(1);

    // Add a failing subscription and verify existing node is preserved
    await svc.addSubscription({ url: "https://sub-fail.example.com/s", name: "SubFail" });
    const secondSync = await svc.syncSubscriptions();
    expect(secondSync.okSubs).toBe(1);
    expect(secondSync.totalSubs).toBe(2);
    expect(secondSync.totalNodes).toBe(1);
    expect(secondSync.errors.length).toBe(1);

    // Add manual node + custom rule -> rebuildConfigFile runs real `sing-box check` if installed
    const manualRes = await svc.addManualLinks("hy2://pw-m@198.51.100.41:443?sni=m.example.com#Manual-HY2");
    expect(manualRes.added).toBe(1);

    const ruleRes = await svc.addRule({
      kind: "ip_cidr",
      value: "203.0.113.55/32",
      outbound: "direct",
      note: "relay",
    });
    expect(ruleRes.rules.length).toBe(1);

    const cfgStat = await stat(svc.paths.runtimeConfigFile);
    expect(cfgStat.mode & 0o777).toBe(0o600);
    const runtime = JSON.parse(await readFile(svc.paths.runtimeConfigFile, "utf8")) as {
      experimental: { cache_file: { path: string } };
    };
    expect(runtime.experimental.cache_file.path).toBe(join(svc.paths.dir, "cache.db"));
  });
});
