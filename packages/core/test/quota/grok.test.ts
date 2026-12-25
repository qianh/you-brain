import { describe, expect, it } from "bun:test";

import { parseGrokQuota } from "../../src/quota/grok.js";
import { GROK_MIN_INTERVAL_MS, QUOTA_KEEP_MS, QUOTA_STALE_MS, QuotaService } from "../../src/quota/service.js";

const OK_MONTHLY = JSON.stringify({
  status: "ok",
  plan: "Ultra",
  period: "monthly",
  usedPercent: 1.2056756756756757,
  resetsAt: "2027-01-16T17:54:13Z",
  payAsYouGo: { mode: "disabled" },
  partialFailure: null,
});

describe("parseGrokQuota", () => {
  it("parses monthly, weekly, daily, and unknown periods and clamps percentage", () => {
    expect(parseGrokQuota(OK_MONTHLY)).toEqual({
      plan: "Ultra",
      windows: [{ name: "30 days", used: 1.2056756756756757, resetsAt: "2027-01-16T17:54:13.000Z" }],
    });
    expect(parseGrokQuota(JSON.stringify({ status: "ok", period: "weekly", usedPercent: 140 }))).toEqual({
      plan: null,
      windows: [{ name: "7 days", used: 100, resetsAt: null }],
    });
    expect(parseGrokQuota(JSON.stringify({ status: "ok", period: "daily", usedPercent: -5, resetsAt: "1970-01-01T00:00:00Z" }))).toEqual({
      plan: null,
      windows: [{ name: "1 day", used: 0, resetsAt: null }],
    });
    expect(parseGrokQuota(`warning line\n${JSON.stringify({ status: "ok", period: "Custom", usedPercent: 12.5 })}`)).toEqual({
      plan: null,
      windows: [{ name: "Custom", used: 12.5, resetsAt: null }],
    });
  });

  it("returns null for apiKey status, errors, or non-JSON output", () => {
    expect(parseGrokQuota(JSON.stringify({ status: "apiKey" }))).toBeNull();
    expect(parseGrokQuota(JSON.stringify({ status: "error", usedPercent: 10 }))).toBeNull();
    expect(parseGrokQuota("")).toBeNull();
    expect(parseGrokQuota("Not signed in")).toBeNull();
  });
});

describe("QuotaService with local grok fallback", () => {
  const NOW = Date.parse("2026-12-25T09:30:00+08:00");

  it("replaces stale magpie grok numbers with local grok usage --json and throttles retries", async () => {
    const staleMagpie = JSON.stringify([
      {
        agent: "grok",
        user: "u@example.com",
        active: true,
        windows: [{ name: "7 days", used: 1, resetsAt: "2026-12-27T17:35:25.017Z" }],
        asOf: "2026-12-21T16:30:55+08:00",
        readAt: "2026-12-21T16:30:55+08:00",
      },
    ]);
    const clock = { now: NOW };
    let grokCalls = 0;
    const service = new QuotaService({
      read: async () => staleMagpie,
      readTokens: async () => "",
      readClaudeLive: async () => { throw new Error("no"); },
      readGrok: async () => {
        grokCalls += 1;
        return OK_MONTHLY;
      },
      nowMs: () => clock.now,
    });
    await service.refresh();
    expect(grokCalls).toBe(1);
    const grok = service.snapshot().accounts.find((account) => account.agent === "grok");
    expect(grok).toMatchObject({
      agent: "grok",
      plan: "Ultra",
      active: true,
      stale: false,
      windows: [{ name: "30 days", used: 1.2056756756756757, resetsAt: "2027-01-16T17:54:13.000Z" }],
    });
    clock.now += GROK_MIN_INTERVAL_MS - 1_000;
    await service.refresh();
    expect(grokCalls).toBe(1);
    clock.now += 2_000;
    await service.refresh();
    expect(grokCalls).toBe(2);
  });

  it("prefers magpie grok when magpie already returned fresh numbers", async () => {
    const freshMagpie = JSON.stringify([
      {
        agent: "grok",
        user: "u@example.com",
        plan: "SuperGrok",
        active: true,
        windows: [{ name: "7 days", used: 12 }],
        readAt: new Date(NOW - 60_000).toISOString(),
      },
    ]);
    let grokCalls = 0;
    const service = new QuotaService({
      read: async () => freshMagpie,
      readTokens: async () => "",
      readClaudeLive: async () => { throw new Error("no"); },
      readGrok: async () => {
        grokCalls += 1;
        return OK_MONTHLY;
      },
      nowMs: () => NOW,
    });
    await service.refresh();
    expect(grokCalls).toBe(0);
    const grok = service.snapshot().accounts.find((account) => account.agent === "grok");
    expect(grok?.plan).toBe("SuperGrok");
    expect(grok?.windows[0]?.used).toBe(12);
  });

  it("still serves local grok when magpie fails, ages into stale, and drops past keep window even when all probes fail", async () => {
    const clock = { now: NOW };
    let fail = false;
    const service = new QuotaService({
      read: async () => { throw new Error("no magpie"); },
      readTokens: async () => "",
      readClaudeLive: async () => { throw new Error("no"); },
      readGrok: async () => {
        if (fail) throw new Error("grok down");
        return OK_MONTHLY;
      },
      nowMs: () => clock.now,
    });
    await service.refresh();
    expect(service.snapshot().readAt).not.toBeNull();
    expect(service.snapshot().accounts.map((account) => [account.agent, account.stale])).toEqual([["grok", false]]);
    fail = true;
    clock.now += QUOTA_STALE_MS + 60_000;
    await service.refresh();
    expect(service.snapshot().accounts.map((account) => [account.agent, account.stale])).toEqual([["grok", true]]);
    clock.now += QUOTA_KEEP_MS;
    await service.refresh();
    expect(service.snapshot().accounts).toEqual([]);
    expect(service.snapshot().stale).toBe(true);
  });

  it("does not regress to older local grok cache when magpie recovers and later drops grok", async () => {
    const clock = { now: NOW };
    let magpieResponse: string = "[]";
    let grokPercent = 11;
    let grokCalls = 0;
    const service = new QuotaService({
      read: async () => magpieResponse,
      readTokens: async () => "",
      readClaudeLive: async () => { throw new Error("no"); },
      readGrok: async () => {
        grokCalls += 1;
        return JSON.stringify({ status: "ok", plan: "Ultra", period: "monthly", usedPercent: grokPercent });
      },
      nowMs: () => clock.now,
    });
    await service.refresh();
    expect(service.snapshot().accounts.find((a) => a.agent === "grok")?.windows[0]?.used).toBe(11);
    expect(grokCalls).toBe(1);

    clock.now += 60_000;
    magpieResponse = JSON.stringify([
      { agent: "grok", user: "u@example.com", plan: "Ultra", active: true, windows: [{ name: "30 days", used: 45 }], readAt: new Date(clock.now).toISOString() },
    ]);
    await service.refresh();
    expect(service.snapshot().accounts.find((a) => a.agent === "grok")?.windows[0]?.used).toBe(45);
    expect(grokCalls).toBe(1);

    clock.now += 60_000;
    magpieResponse = "[]";
    grokPercent = 48;
    await service.refresh();
    expect(grokCalls).toBe(2);
    expect(service.snapshot().accounts.find((a) => a.agent === "grok")?.windows[0]?.used).toBe(48);
  });

  it("clears cached subscription immediately when local grok switches to apiKey status", async () => {
    const clock = { now: NOW };
    let grokResponse = OK_MONTHLY;
    const service = new QuotaService({
      read: async () => { throw new Error("no magpie"); },
      readTokens: async () => "",
      readClaudeLive: async () => { throw new Error("no"); },
      readGrok: async () => grokResponse,
      nowMs: () => clock.now,
    });
    await service.refresh();
    expect(service.snapshot().accounts.map((a) => a.agent)).toEqual(["grok"]);

    clock.now += GROK_MIN_INTERVAL_MS + 1_000;
    grokResponse = JSON.stringify({ status: "apiKey" });
    await service.refresh();
    expect(service.snapshot().accounts).toEqual([]);
  });
});
