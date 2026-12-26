import { runBrowser } from "./browser.js";
import { runCommand } from "./sandbox.js";
import { MissionError, type Evidence, type MissionRecord } from "./types.js";

export const digest = (items: Evidence[]) => items.map(({ label, ok, duration, output }) =>
  ({ label, ok, duration, output: output.slice(-2200) }));

export async function verifyDelivery(run: MissionRecord, signal: AbortSignal, progress: (message: string) => void) {
  const policy = run.request.verification;
  if (!policy || !(policy.mode === "auto" || run.approved)) throw new MissionError("未获得执行授权");
  const items: Evidence[] = [];
  async function check(label: string, execute: () => Promise<Evidence>) {
    signal.throwIfAborted();
    progress("正在验证 · " + label);
    const start = Date.now();
    let result: Evidence;
    try { result = await execute(); }
    catch (e) {
      signal.throwIfAborted();
      result = { label, ok: false, duration: Date.now() - start,
        output: e instanceof MissionError ? e.message : "验证环境不可用，未通过检查" };
    }
    signal.throwIfAborted();
    items.push(result);
    progress(label + (result.ok ? " · 通过" : " · 失败"));
  }
  for (const c of policy.commands) await check("bun " + c.kind + " " + c.path, () => runCommand(run, c, signal));
  const browser = policy.browser;
  if (browser) await check("Chrome · " + browser.path, () => runBrowser(run, browser, signal));
  return items;
}
