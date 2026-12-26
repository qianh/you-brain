import { setTimeout as sleep } from "node:timers/promises";

export type Run = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string }>;

async function switchSfm(run: Run, action: "stop" | "start"): Promise<void> {
  const result = await run("/usr/sbin/scutil", ["--nc", action, "SFM"], 3_000);
  const expected = action === "stop" ? "Disconnected" : "Connected";
  const deadline = Date.now() + (action === "stop" ? 5_000 : 10_000);
  while (result.code === 0 && Date.now() < deadline) {
    const status = await run("/usr/sbin/scutil", ["--nc", "status", "SFM"], 1_000);
    if (status.code === 0 && status.stdout.split(/\r?\n/, 1)[0]?.trim() === expected) return;
    await sleep(250);
  }
  throw new Error(action === "stop" ? "未能确认 SFM 已断开" : "未能确认 SFM 已恢复连接");
}

export const directUrls = ["https://www.apple.com/library/test/success.html", "https://www.gstatic.com/generate_204"];

export async function reachableUrls(run: Run, urls: string[]): Promise<string[]> {
  // Clash and the mixed listener can both work while transparent TCP is dead.
  // Bypass curlrc and proxy environment variables. Require a real TLS response.
  const results = await Promise.all(urls.map((url) => run("/usr/bin/curl", [
    "-q", "--noproxy", "*", "--ipv4", "--silent", "--fail", "--head", "--max-time", "5", "--output", "/dev/null", url,
  ], 6_000)));
  return urls.filter((_, i) => results[i]?.code === 0);
}

export async function startVerifiedTun(options: {
  takeOverSfm: boolean;
  run: Run;
  start: () => Promise<boolean>;
  stop: () => Promise<void>;
  ready: () => Promise<boolean>;
  confirm: () => Promise<void>;
}): Promise<void> {
  // Never disconnect a working VPN if neither probe can establish a baseline.
  const baseline = options.takeOverSfm ? await reachableUrls(options.run, directUrls) : null;
  if (baseline?.length === 0) throw new Error("无法验证当前 HTTPS 连通性，已保留 SFM 连接");
  let attempted = false;
  try {
    if (options.takeOverSfm) await switchSfm(options.run, "stop");
    attempted = true;
    if (!(await options.start())) throw new Error("TUN 内核启动失败");
    const deadline = Date.now() + 12_000;
    while (!(await options.ready())) {
      if (Date.now() >= deadline) throw new Error("TUN 内核就绪超时");
      await sleep(300);
    }
    const reachable = await reachableUrls(options.run, baseline ?? directUrls);
    if (reachable.length < (baseline?.length ?? 1)) throw new Error("TUN 接管后 IPv4 HTTPS 连通性检查失败");
    await options.confirm();
  } catch (error) {
    const messages = [error instanceof Error ? error.message : String(error)];
    // A timed-out IPC request may still have launched sing-box.
    if (attempted) {
      try {
        await options.stop();
      } catch {
        messages.push("未能确认 TUN 已停止，请检查网络守护");
      }
    }
    if (baseline) {
      try {
        await switchSfm(options.run, "start");
        const restored = await reachableUrls(options.run, baseline);
        messages.push(restored.length === baseline.length ? "SFM 已重新连接，HTTPS 检查通过" : "SFM 已重新连接，HTTPS 尚未完全恢复");
      } catch {
        messages.push("未能确认 SFM 已恢复，请检查 SFM 连接");
      }
    }
    throw new Error(messages.join("。"));
  }
}
