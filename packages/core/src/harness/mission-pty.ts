// Interactive user terminals for hosts without a running tty7 service.
// No output, keystrokes or session identifiers are saved in task history.
import { randomInt } from "node:crypto";
import { userInfo } from "node:os";
import { MissionError, type DockCommand, type DockResult } from "./types.js";
import { containsSecrets } from "./workspace.js";

const capacity = 256 * 1024;
type Pane = {
  scope: string; sender: string; title: string; pty: Bun.Terminal;
  exited: boolean; total: number; history: Buffer; stop: () => void;
};
export class MissionPty {
  private readonly panes = new Map<number, Pane>();
  list(scope: string) {
    return [...this.panes].filter(([,p]) => p.scope === scope).map(([pane,p]) =>
      ({ pane, title:p.title, native:true, sleeping:p.exited }));
  }

  create(scope: string, sender: string, cwd: string, harness = "shell"): DockResult {
    if (this.panes.size >= 16) throw new MissionError("请先关闭不再使用的任务终端");
    if (process.platform === "win32" || typeof Bun === "undefined" || !Bun.Terminal)
      throw new MissionError("当前设备缺少可用终端，请启动 tty7 服务");
    let pane = randomInt(1_000_000_000, 2_000_000_000);
    while (this.panes.has(pane)) pane = randomInt(1_000_000_000, 2_000_000_000);
    const pty = new Bun.Terminal({
      cols: 90, rows: 26, name: "xterm-256color",
      data: (_, bytes) => {
        const p = this.panes.get(pane);
        if (!p) return;
        const start = Math.max(0, bytes.byteLength - capacity);
        const data = bytes.subarray(start);
        const at = (p.total + start) % capacity;
        p.history.set(data.subarray(0, capacity - at), at);
        if (at + data.length > capacity) p.history.set(data.subarray(capacity - at), 0);
        p.total += bytes.length;
      },
    });
    try {
      // harness is an enum. Never splice a project path or user content into a command.
      const shell = userInfo().shell || "/bin/sh";
      const command = harness === "shell" ? [shell, "-i"] : [harness];
      const child = Bun.spawn(command, { cwd, terminal: pty, env: { ...process.env, PWD: cwd, TERM:"xterm-256color" } });
      const p: Pane = { scope, sender, title:harness, pty, exited:false, total:0, history:Buffer.alloc(capacity),
        stop: () => {
          if (!p.exited) child.kill("SIGHUP");
          if (!pty.closed) pty.close();
          p.history.fill(0);
        } };
      this.panes.set(pane,p);
      void child.exited.then(() => { p.exited = true; });
      return { pane, native:true };
    } catch {
      pty.close();
      throw new MissionError("无法启动终端，请检查执行设备上的命令");
    }
  }

  command(scope: string, cmd: DockCommand): DockResult {
    const pane = cmd.pane!;
    const p = this.panes.get(pane);
    if (!p || p.scope !== scope) throw new MissionError("终端已关闭或不在当前工作区");
    if (cmd.terminal === "close") {
      this.panes.delete(pane);
      p.stop();
      return {};
    }
    if (cmd.terminal === "rename" && cmd.name && !containsSecrets(cmd.name)) {
      p.title = cmd.name;
      return {};
    }
    if (cmd.terminal !== "stream") throw new MissionError("请检查终端操作");
    if (!p.exited && !p.pty.closed) {
      if (cmd.cols && cmd.rows) p.pty.resize(cmd.cols, cmd.rows);
      if (cmd.bytes) p.pty.write(Buffer.from(cmd.bytes, "base64"));
    }
    const start = Math.min(p.total, Math.max(p.total - capacity, cmd.offset ?? 0));
    const end = Math.min(p.total, start + 48 * 1024);
    const at = start % capacity;
    const data = Buffer.concat([p.history.subarray(at, at + end - start),
      p.history.subarray(0, Math.max(0, at + end - start - capacity))]);
    return { bytes:data.toString("base64"), offset:end, exited:p.exited && end === p.total };
  }
  stop(sender?: string) {
    for (const [id,p] of this.panes) if (sender === undefined || sender === p.sender) {
      this.panes.delete(id);
      p.stop();
    }
  }
}
