import { describe, expect, test } from "bun:test";
import { startVerifiedTun } from "../../src/proxy/tun.js";

// Never issue a real network command or contact the installed helper.
function simulation() {
  const events: string[] = [];
  let connected = true;
  const options: Parameters<typeof startVerifiedTun>[0] = {
    takeOverSfm: true,
    run: async (cmd, args) => {
      if (cmd === "/usr/bin/curl") {
        events.push("https");
        expect(args.slice(0, 4)).toEqual(["-q", "--noproxy", "*", "--ipv4"]);
        return { code: args.at(-1)?.includes("apple.com") ? 0 : 28, stdout: "" };
      }
      expect(cmd).toBe("/usr/sbin/scutil");
      const action = args[1];
      events.push(`sfm-${action}`);
      if (action !== "status") connected = action === "start";
      return { code: 0, stdout: connected ? "Connected\n" : "Disconnected\n" };
    },
    start: async () => { events.push("start"); return true; },
    ready: async () => { events.push("ready"); return true; },
    stop: async () => { events.push("stop"); },
    confirm: async () => { events.push("confirm"); },
  };
  return { options, events };
}

describe("macOS TUN takeover", () => {
  test("confirms only after SFM disconnects and an HTTPS request succeeds", async () => {
    const { options, events } = simulation();
    await startVerifiedTun(options);
    expect(events).toEqual(["https", "https", "sfm-stop", "sfm-status", "start", "ready", "https", "confirm"]);
  });

  test("leaves SFM alone if there is no usable baseline", async () => {
    const { options, events } = simulation();
    const run = options.run;
    options.run = async (...args) => ({ ...await run(...args), code: 28 });
    await expect(startVerifiedTun(options)).rejects.toThrow("已保留 SFM 连接");
    expect(events).toEqual(["https", "https"]);
  });

  test("a direct connection alone cannot hide a lost proxy route after takeover", async () => {
    const { options, events } = simulation();
    const run = options.run;
    options.run = async (...args) => {
      const result = await run(...args);
      if (events.includes("start") && !events.includes("stop")) return result;
      return { ...result, code: 0 };
    };
    await expect(startVerifiedTun(options)).rejects.toThrow("SFM 已重新连接，HTTPS 检查通过");
    expect(events).not.toContain("confirm");
    expect(events.slice(-5)).toEqual(["stop", "sfm-start", "sfm-status", "https", "https"]);
  });

  test("a live controller with broken TCP rolls back before restarting SFM", async () => {
    const { options, events } = simulation();
    const run = options.run;
    options.run = async (...args) => {
      const result = await run(...args);
      return args[0] === "/usr/bin/curl" && events.includes("start") ? { code: 28, stdout: "" } : result;
    };
    await expect(startVerifiedTun(options)).rejects.toThrow("HTTPS 连通性检查失败。SFM 已重新连接，HTTPS 尚未完全恢复");
    expect(events).toEqual(["https", "https", "sfm-stop", "sfm-status", "start", "ready", "https", "stop", "sfm-start", "sfm-status", "https"]);
  });

  test("a helper IPC timeout can still leave a child running", async () => {
    const { options, events } = simulation();
    options.start = async () => { throw new Error("IPC timeout"); };
    await expect(startVerifiedTun(options)).rejects.toThrow("IPC timeout。SFM 已重新连接");
    expect(events.slice(-4)).toEqual(["stop", "sfm-start", "sfm-status", "https"]);
  });

  test("never starts a previously disconnected SFM on failure", async () => {
    const { options, events } = simulation();
    options.takeOverSfm = false;
    options.confirm = async () => { throw new Error("exited"); };
    await expect(startVerifiedTun(options)).rejects.toThrow("exited");
    expect(events).toEqual(["start", "ready", "https", "https", "stop"]);
  });

  test("reports failed recovery instead of claiming the network is restored", async () => {
    const { options, events } = simulation();
    const run = options.run;
    options.start = async () => false;
    options.run = async (...args) => args[1][1] === "start" ? { code: 1, stdout: "" } : run(...args);
    await expect(startVerifiedTun(options)).rejects.toThrow("未能确认 SFM 已恢复");
    expect(events.at(-1)).toBe("stop");
  });

  test("a failed SFM stop never launches the helper", async () => {
    const { options, events } = simulation();
    const run = options.run;
    options.run = async (...args) => args[1][1] === "stop" ? { code: 1, stdout: "" } : run(...args);
    await expect(startVerifiedTun(options)).rejects.toThrow("未能确认 SFM 已断开");
    expect(events).toEqual(["https", "https", "sfm-start", "sfm-status", "https"]);
  });
});
