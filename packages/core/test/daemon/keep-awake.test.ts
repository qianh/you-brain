import { describe, expect, it } from "bun:test";

import { startKeepAwake, type KeepAwakeChild } from "../../src/daemon/keep-awake.js";

function createFakeChild(): {
  child: KeepAwakeChild;
  killedWith: Array<NodeJS.Signals | number | undefined>;
  unreffed: boolean;
  emitError: (error: Error) => void;
} {
  const killedWith: Array<NodeJS.Signals | number | undefined> = [];
  let errorListener: ((error: Error) => void) | null = null;
  const state = {
    unreffed: false,
    killedWith,
    emitError(error: Error): void {
      errorListener?.(error);
    },
    child: {
      kill(signal?: NodeJS.Signals | number): boolean {
        killedWith.push(signal);
        return true;
      },
      unref(): void {
        state.unreffed = true;
      },
      on(event: "error", listener: (error: Error) => void): unknown {
        if (event === "error") errorListener = listener;
        return state.child;
      },
    } satisfies KeepAwakeChild,
  };
  return state;
}

describe("startKeepAwake", () => {
  it("spawns caffeinate -s -w <pid> on macOS and stops it idempotently", () => {
    const fake = createFakeChild();
    const calls: Array<{ command: string; args: readonly string[] }> = [];

    const handle = startKeepAwake({
      platform: "darwin",
      env: {},
      pid: 4242,
      spawnImpl: (command, args) => {
        calls.push({ command, args });
        return fake.child;
      },
    });

    expect(handle.active).toBe(true);
    expect(calls).toEqual([{ command: "/usr/bin/caffeinate", args: ["-s", "-w", "4242"] }]);
    expect(fake.unreffed).toBe(true);

    handle.stop();
    handle.stop();
    expect(fake.killedWith).toEqual(["SIGTERM"]);
  });

  it("does nothing on non-macOS platforms", () => {
    let called = false;
    const handle = startKeepAwake({
      platform: "linux",
      env: {},
      spawnImpl: () => {
        called = true;
        return createFakeChild().child;
      },
    });

    expect(handle.active).toBe(false);
    expect(called).toBe(false);
    handle.stop();
  });

  it("respects enabled=false and YOU_BRAIN_KEEP_AWAKE=0", () => {
    let called = false;
    const spawnImpl = () => {
      called = true;
      return createFakeChild().child;
    };

    const byOption = startKeepAwake({ platform: "darwin", env: {}, enabled: false, spawnImpl });
    const byEnv = startKeepAwake({ platform: "darwin", env: { YOU_BRAIN_KEEP_AWAKE: "0" }, spawnImpl });

    expect(byOption.active).toBe(false);
    expect(byEnv.active).toBe(false);
    expect(called).toBe(false);
  });

  it("degrades safely when spawn throws or child emits error", () => {
    const failed = startKeepAwake({
      platform: "darwin",
      env: {},
      spawnImpl: () => {
        throw new Error("ENOENT");
      },
    });
    expect(failed.active).toBe(false);
    failed.stop();

    const fake = createFakeChild();
    const handle = startKeepAwake({
      platform: "darwin",
      env: {},
      spawnImpl: () => fake.child,
    });
    fake.emitError(new Error("spawn failed"));
    handle.stop();
    expect(fake.killedWith).toEqual([]);
  });
});
