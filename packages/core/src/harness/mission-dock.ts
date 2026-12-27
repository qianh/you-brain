// User-driven panes have their own sessions. They never grant a model permission
// to type into a terminal, see a private browser profile, or perform a merge.
import { MissionPty } from "./mission-pty.js";
import { createHash } from "node:crypto";
import { MissionError, type MissionPorts, type DockCommand, type DockResult } from "./types.js";
import { checkedWebUrl, WebSessions } from "./web-session.js";
import { containsSecrets } from "./workspace.js";

export class MissionDock {
  private readonly pty = new MissionPty();
  private readonly web: WebSessions;
  private readonly pages = new Map<string, { origin: string; sender: string }>();
  constructor(private readonly ports: MissionPorts) { this.web = ports.dockBrowser ?? new WebSessions(); }

  async browser(cmd: DockCommand, owner: string, sender: string): Promise<DockResult> {
    const action = cmd.browser;
    if (!action || !cmd.tab) throw new MissionError("缺少浏览器标签");
    const key = createHash("sha256").update(JSON.stringify([owner, sender, cmd.projectId, cmd.missionId, cmd.tab])).digest("hex");
    if (action === "close") {
      this.web.close(key);
      this.pages.delete(key);
      return {};
    }
    let origin = this.pages.get(key)?.origin;
    if (action === "open") {
      try { origin = checkedWebUrl(cmd.url ?? "").origin; }
      catch { throw new MissionError("请输入公开 HTTPS 网站地址"); }
    }
    if (!origin) throw new MissionError("请先打开网页");
    const value = action === "open" ? cmd.url! : action === "tap"
      ? Math.round((cmd.x ?? 0) * 1151) + "," + Math.round((cmd.y ?? 0) * 759) : cmd.value ?? "";
    const signal = AbortSignal.timeout(32000);
    const step = async (name: string, input = "") => {
      const result = await this.web.perform(key, [origin!], { action: name, value: input, selector: "" }, signal);
      if (!result.ok) throw new MissionError(result.output.slice(0, 240));
      return result;
    };
    if (action !== "screenshot") await step(action, value);
    if (action === "open") {
      this.pages.set(key, { origin, sender });
      if (this.pages.size > 64) {
        const oldest = this.pages.keys().next().value!;
        this.web.close(oldest);
        this.pages.delete(oldest);
      }
    }
    const { image, output } = await step("screenshot");
    const [url, title] = output.split("\n");
    return { ...(image && { image }), ...(title && { title }), ...(url && { url }), text: output };
  }

  async terminal(cwd: string, cmd: DockCommand, owner: string, sender: string, valid: () => void): Promise<DockResult> {
    const scope = JSON.stringify([owner, sender, cwd]);
    if (cmd.terminal === "stream" || (cmd.pane ?? 0) >= 1_000_000_000)
      return this.pty.command(scope, cmd);
    const port = this.ports.terminal;
    if (!port) throw new MissionError("执行设备没有启用 tty7");
    const result = await port.tty7Sessions();
    valid();
    const list = () => {
      if (!result.available) return [];
      return result.sessions.filter(s => s.cwd === cwd).map(s => ({
        pane: s.pane, title: s.tabLabel && !containsSecrets(s.tabLabel) ? s.tabLabel : "Shell " + s.pane,
        ...(s.agent && { agent: s.agent }), sleeping: s.hibernated,
      }));
    };
    if (cmd.terminal === "create") {
      if (!result.available) return this.pty.create(scope, sender, cwd, cmd.harness);
      const { pane } = await port.tty7Start({ cwd, harness: cmd.harness ?? "shell" });
      return { pane };
    }
    const terminals = [...this.pty.list(scope), ...list()];
    if (!cmd.terminal || cmd.terminal === "list") return { terminals };
    const target = terminals.find(s => s.pane === cmd.pane);
    if (!target) throw new MissionError("终端已关闭或已切换项目");
    if (cmd.terminal === "close") await port.tty7Delete(target.pane);
    else if (cmd.name && !containsSecrets(cmd.name)) await port.tty7Rename(target.pane, cmd.name);
    else throw new MissionError("请检查终端名称");
    return {};
  }
  revoke(sender: string) {
    this.pty.stop(sender);
    for (const [key, page] of this.pages) if (page.sender === sender) { this.web.close(key); this.pages.delete(key); }
  }
  stop() { this.pty.stop(); this.web.stop(); this.pages.clear(); }
}
