import { describe, expect, test } from "bun:test";
import { healthy, TunHealth } from "../../src/proxy/health.js";
import type { Run } from "../../src/proxy/tun.js";

function setup() {
  const state = { node: "first", direct: true, google: true, x: true, owned: true, now: 1, failAfterSwitch: false };
  const health = new TunHealth(() => state.now);
  const delays = new Map<string, number>([["slow", 800], ["fast", 300]]);
  const switches: string[] = [];
  const tested: string[] = [];
  const controller = {
    async groups() {
      return [
        { name: "proxy", type: "Selector", now: state.node, all: ["first", "auto", "bad", "slow", "fast", "direct"], delays: {} },
        { name: "auto", type: "URLTest", now: "first", all: ["first", "slow", "fast"], delays: {} },
      ];
    },
    async testDelay(name: string) {
      tested.push(name);
      return { name, delay: delays.get(name) ?? null };
    },
    async selectProxy(group: string, name: string) {
      expect(group).toBe("proxy");
      switches.push(name);
      state.node = name;
    },
  };
  const run: Run = async (cmd, args) => {
    expect(cmd).toBe("/usr/bin/curl");
    expect(args).toContain("--fail");
    const host = new URL(args.at(-1)!).hostname;
    const ok = host === "www.google.com" ? state.google : host === "x.com" ? state.x : state.direct;
    return { code: ok && !(state.failAfterSwitch && state.node === "fast") ? 0 : 28, stdout: "" };
  };
  const check = () => health.check(controller, run, async () => state.owned);
  return { state, check, delays, switches, tested, controller };
}

describe("TUN health and failover", () => {
  test("direct success cannot mask a dead node, even if Google and X bypass it", async () => {
    const { check, switches, tested } = setup();
    const first = await check();
    expect(healthy(first)).toBe(false);
    expect(first.failures).toBe(1);
    expect(switches).toEqual([]);
    const next = await check();
    expect(healthy(next)).toBe(true);
    expect(switches).toEqual(["fast"]);
    expect(tested).not.toContain("direct");
    expect(tested).not.toContain("auto");
    expect(next.lastSwitch).toMatchObject({ from: "first", to: "fast" });
    expect(next.cooling.sort()).toEqual(["bad", "first"]);
  });

  test("a recovered node is re-tested after cooldown without switching back", async () => {
    const { check, state, delays, switches, tested } = setup();
    await check();
    await check();
    tested.length = 0;
    delays.set("first", 80);
    state.now += 299_999;
    expect((await check()).cooling).toContain("first");
    expect(tested).not.toContain("first");
    state.now++;
    expect((await check()).cooling).toEqual(["bad"]);
    expect(tested).toContain("first");
    expect(switches).toEqual(["fast"]);
  });

  test("a healthy round resets the failure streak and a single site outage is tolerated", async () => {
    const { check, state, delays, switches } = setup();
    await check();
    delays.set("first", 100);
    state.google = false;
    const sample = await check();
    expect(healthy(sample)).toBe(true);
    expect(sample).toMatchObject({ google: false, x: true, failures: 0 });
    delays.delete("first");
    expect((await check()).failures).toBe(1);
    expect(switches).toEqual([]);
  });

  test("a healthy node with no transparent proxy connectivity fails verification", async () => {
    const { check, state, delays, switches } = setup();
    delays.set("first", 100);
    state.google = state.x = false;
    expect(healthy(await check())).toBe(false);
    expect(healthy(await check())).toBe(false);
    expect(switches).toEqual([]);
  });

  test("neither a network outage nor explicit direct or auto selection triggers a switch", async () => {
    const { check, state, switches } = setup();
    state.direct = false;
    await check();
    await check();
    state.direct = true;
    state.node = "direct";
    expect((await check()).nodeOk).toBeNull();
    await check();
    state.node = "auto";
    await check();
    await check();
    expect(switches).toEqual([]);
  });

  test("never changes an external helper or a manual selection made while testing", async () => {
    const { check, state, controller, switches } = setup();
    await check();
    state.owned = false;
    await expect(check()).rejects.toThrow("代理状态已改变");
    state.owned = true;
    const testNode = controller.testDelay;
    controller.testDelay = async (name) => {
      if (name === "fast") state.node = "slow";
      return testNode(name);
    };
    await expect(check()).rejects.toThrow("代理状态已改变");
    expect(switches).toEqual([]);
  });

  test("restores the old selection when the replacement fails end-to-end verification", async () => {
    const { check, state, switches } = setup();
    state.failAfterSwitch = true;
    await check();
    const sample = await check();
    expect(sample.cooling).toContain("fast");
    expect(switches).toEqual(["fast", "first"]);
    expect(sample.lastSwitch).toBeNull();
    expect((await check()).node).toBe("slow");
  });

  test("with no viable candidate, keeps the current node and skips cooling candidates", async () => {
    const { check, delays, tested, switches } = setup();
    delays.clear();
    await check();
    await check();
    tested.length = 0;
    expect(healthy(await check())).toBe(false);
    expect(tested).toEqual(["first", "first"]);
    expect(switches).toEqual([]);
  });
});
