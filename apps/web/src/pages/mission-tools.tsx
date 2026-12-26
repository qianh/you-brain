import { Icon } from "../components/icons.js";
import { SettingTitle } from "./agent-design.js";
import { useState, useRef, useEffect, type Dispatch, type SetStateAction } from "react";
import type { AvailableTool, Mission, MissionOptions, MissionServer, MissionStart } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";

type Form = { draft: MissionStart; change: Dispatch<SetStateAction<MissionStart>>; options: MissionOptions | undefined; reload: () => void };
type Mode = "ask" | "auto";
function useLabel() {
  const { language } = useDaemon();
  return (zh: string, en: string) => language === "en" ? en : zh;
}

function Grant({ value, set, name, disabled }: { value?: Mode | undefined; set: (m?: Mode) => void; name: string; disabled?: boolean }) {
  const t = useLabel();
  return <label>{name}<select disabled={disabled} value={value ?? ""} onChange={e => set((e.target.value || undefined) as Mode | undefined)}>
    <option value="">{t("关闭", "Off")}</option>
    <option value="ask">{t("每次询问", "Ask each time")}</option>
    <option value="auto">{t("本任务允许", "Allow for this task")}</option>
  </select></label>;
}

const empty: MissionServer = { id: "", address: "", args: [], transport: "http" };

export function Tools({ draft, change, options, reload }: Form) {
  const t = useLabel();
  const { client } = useDaemon();
  const [server, update] = useState(empty);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [trusted, trust] = useState(false);
  const [busy, working] = useState(false);
  const [error, report] = useState("");
  const [confirm, ask] = useState("");
  const [lists, show] = useState<Record<string, AvailableTool[]>>({});
  const [filter, search] = useState("");
  const grants = draft.mcp ?? [];
  const count = Number(!!draft.shell) + Number(!!draft.web) + grants.length;
  async function request(action: "add" | "remove" | "list", id: string) {
    working(true); report("");
    try {
      const { tools } = await client.missionIntegration(action === "add" ? { action, server, trusted: true } : { action, id });
      if (!mounted.current) return;
      if (action === "add") { update(empty); trust(false); }
      if (action !== "list") reload();
      show(previous => ({ ...previous, [id]: tools ?? [] }));
      if (action !== "add") change(current => ({
        ...current, mcp: current.mcp?.filter(g => g.server !== id || tools?.some(v => v.digest === g.digest)),
      }));
      ask("");
    } catch (e) { report(String(e)); } finally { working(false); }
  }
  return <details>
    <SettingTitle icon="plug" active={!!count} info={count ? count + t(" 项已开启", " enabled") : ""}>{t("工具与授权", "Tools and permissions")}</SettingTitle>
    <div className="ms-grid">
      <Grant name={t("隔离 Shell", "Isolated shell")} value={draft.shell} disabled={!options?.capabilities.commands}
        set={shell => change({ ...draft, shell })}/>
      <Grant name={t("在线浏览器", "Web browser")} value={draft.web?.mode} disabled={!options?.capabilities.browser}
        set={mode => change({ ...draft, web: mode ? { ...draft.web, mode, origins: draft.web?.origins ?? [""] } : undefined })}/>
    </div>
    {draft.shell && <p>{t("Bash 在隔离快照执行，不能联网。只能取回指定的文本产物，写入项目仍需确认。", "Bash runs on an offline snapshot. Selected text outputs are staged for review.")}</p>}
    {draft.web && <label>{t("允许访问的网站，每行一个 HTTPS 来源", "Allowed HTTPS origins, one per line")}
      <textarea rows={3} required placeholder="https://example.com" value={draft.web.origins.join("\n")}
        onChange={e => change({ ...draft, web: { ...draft.web!, origins: e.target.value.split("\n") } })}/>
      <small>{t("独立浏览器仅使用 GET 和 HEAD 浏览，不共享登录态。", "Isolated browser with GET and HEAD. No shared sign-in.")}</small>
    </label>}
    {draft.web && <label className="ms-check"><input type="checkbox" checked={!!draft.web.interactive}
      onChange={e => change({ ...draft, web: { ...draft.web!, interactive: e.target.checked } })}/>
      {t("允许申请提交同站普通表单和执行网页表达式，每次都需我确认。", "Allow requests for same-site forms and page expressions. Always ask first.")}</label>}
    <h3>{t("MCP 服务", "MCP servers")}</h3>
    <small>{t("只勾选本次需要的工具。工具参数会发送到所选服务，结果会发送给模型。", "Selected services receive tool arguments. The model receives results.")}</small>
    {!!options?.servers?.length && <label>{t("查找工具或资源", "Find tools or resources")}
      <input value={filter} onChange={e => search(e.target.value)} /></label>}
    {options?.servers?.map(s => <details key={s.id}>
      <summary>{s.id} · {s.transport} · {grants.filter(g => g.server === s.id).length}</summary>
      <pre>{[s.address, ...s.args].join("\n")}</pre>
      <div className="ms-row">
        <button type="button" disabled={busy} onClick={() => void request("list", s.id)}>{t("连接并加载工具", "Connect and list")}</button>
        <button type="button" disabled={busy} onClick={() => confirm === s.id ? void request("remove", s.id) : ask(s.id)}>
          {confirm === s.id ? t("确认移除", "Confirm removal") : t("移除服务", "Remove")}</button>
      </div>
      {(Object.hasOwn(lists, s.id) ? lists[s.id] : undefined)?.filter(v => (v.name + " " + v.description).toLowerCase().includes(filter.toLowerCase())).map(v => {
        const selected = grants.find(g => g.digest === v.digest);
        return <div className="ms-integration" key={v.digest}>
          <Grant name={v.name} value={selected?.mode} set={mode => {
            const next = grants.filter(g => g.digest !== v.digest);
            if (mode) next.push({ name: v.name, digest: v.digest, mode, server: s.id });
            change({ ...draft, mcp: next });
          }}/>
          <small>{v.description}</small>
          <details><summary>{t("参数定义", "Parameters")}</summary><pre>{JSON.stringify(v.inputSchema, null, 2)}</pre></details>
        </div>;
      })}
    </details>)}
    <details>
      <summary>{t("＋ 登记本机可信服务", "+ Register a trusted service")}</summary>
      <div className="ms-grid">
        <label>{t("服务名称", "Name")}<input value={server.id} onChange={e => update({ ...server, id: e.target.value })}/></label>
        <label>{t("连接方式", "Transport")}<select value={server.transport} onChange={e => {
          update({ ...empty, id: server.id, transport: e.target.value as MissionServer["transport"] }); trust(false);
        }}><option value="http">Streamable HTTP</option><option value="sse">SSE</option><option value="stdio">stdio</option></select></label>
      </div>
      <label>{server.transport === "stdio" ? t("程序的真实绝对路径", "Absolute executable path") : t("服务地址", "Service URL")}
        <input value={server.address} onChange={e => { update({ ...server, address: e.target.value }); trust(false); }}/></label>
      {server.transport === "stdio" && <label>{t("每行一个参数，不填写凭据", "One argument per line, no credentials")}
        <textarea rows={3} value={server.args.join("\n")} onChange={e => { update({ ...server, args: e.target.value ? e.target.value.split("\n") : [] }); trust(false); }}/></label>}
      <label className="ms-check"><input type="checkbox" checked={trusted} onChange={e => trust(e.target.checked)}/>
        {server.transport === "stdio" ? t("我信任此程序。连接时会以本机账户权限运行，未使用任务沙箱。", "I trust this program to run as my user, outside the task sandbox.") :
          t("我信任此服务。地址中不包含凭据。", "I trust this endpoint. Its address contains no credentials.")}</label>
      <button type="button" disabled={busy || !trusted || !server.id.trim() || !server.address.trim()} onClick={() => void request("add", server.id)}>
        {t("登记服务", "Register service")}</button>
    </details>
    {busy && <p role="status">{t("处理中…", "Working…")}</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}

function ToolDetails({ action }: { action: NonNullable<Mission["pendingTool"]> }) {
  const t = useLabel();
  if (action.tool === "shell") return <>
    <pre>{action.command}</pre>
    <p>{action.background ? t("后台", "Background") : t("前台", "Foreground")} · {action.timeout}s
      {action.outputs.length > 0 && " · " + t("暂存 ", "Stage ") + action.outputs.join(", ")}</p>
  </>;
  if (action.tool === "mcp") {
    let args = action.argumentsJson;
    try { args = JSON.stringify(JSON.parse(args), null, 2); } catch { /* show original input */ }
    return <>
      <p>{t("服务与工具", "Server and tool")} · <bdi>{action.server} / {action.name}</bdi></p>
      <small>{t("发送给服务的参数", "Arguments sent to this service")}</small><pre>{args}</pre>
    </>;
  }
  if (action.action === "submit") {
    try {
      const form = JSON.parse(action.value) as { source: string; url: string; fields: [string, string][] };
      return <>
        <p>{t("当前网页", "Page")} · <bdi>{form.source}</bdi></p>
        <p><strong>POST</strong> · <bdi>{form.url}</bdi></p>
        <dl className="ms-fields">{form.fields.map(([name, value], i) =>
          <div key={i}><dt><bdi>{name}</bdi></dt><dd><bdi>{JSON.stringify(value)}</bdi></dd></div>)}</dl>
      </>;
    } catch { return <pre>{action.value}</pre>; }
  }
  return <>
    <p><strong>{action.action}</strong>{action.page && <> · <bdi>{action.page.site}</bdi></>}</p>
    {action.selector && <p>{t("页面元素", "Selector")} · <code>{action.selector}</code></p>}
    {action.value && <pre>{action.value}</pre>}
  </>;
}

export function ToolApproval({ run, busy, decide }: {
  run: Mission; busy: boolean; decide: (action: "approve" | "deny" | "cancel") => void;
}) {
  const t = useLabel();
  const pending = run.pendingTool;
  const exhausted = run.calls >= (run.request.maxCalls ?? 600) || (run.expiresAt !== undefined && Date.now() >= run.expiresAt);
  return <>
    {run.waiting === "operation" && pending && <section className="ms-card ms-permission">
      <div className="ms-authorize"><Icon name="shield" size={19}/><b>{t("请求执行", "Permission requested")} · {pending.tool}</b></div>
      {pending.tool === "shell" && <p>{t("命令在断网快照中执行。请核对命令和要取回的文件。", "Runs in an offline snapshot. Review the command and outputs.")}</p>}
      {pending.tool === "web" && pending.action === "submit" && <p role="alert">{t("将向网站发送以下字段，提交后可能无法撤销。", "This sends the listed fields to the website and may be irreversible.")}</p>}
      {pending.tool === "web" && pending.action === "evaluate" && <p role="alert">{t("网页脚本可能修改页面并向允许的站点发送请求。", "This expression can modify the page and contact permitted sites.")}</p>}
      <ToolDetails action={pending}/>
      <div className="ms-row">
        {exhausted && <small>{t("调用预算已用尽或目标已到期。", "Budget exhausted or goal expired.")}</small>}
        <button className="ms-primary" disabled={busy || exhausted} onClick={() => decide("approve")}>{t("仅允许这一次", "Allow once")}</button>
        <button disabled={busy} onClick={() => decide("deny")}>{exhausted ? t("拒绝并结束", "Deny and close") : t("拒绝并换个方法", "Deny and adapt")}</button>
        <button className="ms-danger" disabled={busy} onClick={() => decide("cancel")}>{t("终止任务", "Stop task")}</button>
      </div>
    </section>}
  </>;
}

export function ToolLog({ run, busy, stop }: {
  run: Mission; busy: boolean; stop: (id: string) => void;
}) {
  const t = useLabel();
  return <>
    {!!run.toolRuns?.length && <section className="ms-tools">
      <h3>{t("工具记录", "Tool activity")} · {run.toolRuns.length}</h3>
      {[...run.toolRuns].reverse().map(row => <details key={row.id} open={row.state === "running" || row.state === "failed"}>
        <summary><em data-kind={row.state === "done" ? "passed" : row.state}>
          {{ running: t("进行中", "Running"), done: t("成功", "Done"), failed: t("失败", "Failed"), denied: t("拒绝", "Denied"), interrupted: t("中断", "Stopped") }[row.state]}
        </em> · {row.action.tool === "web" ? "Web · " + row.action.action : row.action.tool === "mcp" ? row.action.server + " / " + row.action.name : row.action.command.slice(0, 64)}
        {row.duration !== undefined && " · " + row.duration + " ms"}</summary>
        <ToolDetails action={row.action}/>
        <pre>{row.output || "…"}</pre>
        {row.image && <img style={{width:"100%"}} alt={t("网页截图", "Screenshot")} src={row.image}/>}
        {row.state === "running" && <button disabled={busy} onClick={() => stop(row.id)}>{t("停止工具", "Stop tool")}</button>}
      </details>)}
    </section>}
  </>;
}

export function PhoneAccess({ options, draft, change, reload }: Form) {
  const { client } = useDaemon();
  const t = useLabel();
  const [busy, working] = useState(false);
  const [error, report] = useState("");
  const phones = options?.phones ?? [];
  async function decide(id: string, enabled: boolean, memory: boolean) {
    working(true); report("");
    try {
      await client.missionIntegration({ action: "phone", id, enabled, memory });
      reload();
    } catch (e) { report(String(e)); } finally { working(false); }
  }
  return <details>
    <SettingTitle icon="shield" active={draft.mobile || phones.some(p => !p.enabled)} info={phones.some(p => !p.enabled) ?
      t("待确认", "Pending") : draft.mobile ? t("已开放", "Shared") : ""}>{t("手机授权", "Phone access")}</SettingTitle>
    <p>{t("在手机「主控 → 自主任务」申请，刷新后核对两端的识别码。申请 5 分钟有效。", "Request access from the phone, refresh and match the codes within five minutes.")}</p>
    <button type="button" disabled={busy} onClick={reload}>{t("刷新手机申请", "Refresh requests")}</button>
    {!!phones.length && <p>{t("授权后，手机可创建任务、使用允许的项目与已登记的 MCP 服务、管理技能，并可对开放给手机的任务审批工具和写入文件。请只授权自己的手机。", "Trusted phones can create tasks, use permitted projects and registered MCP services, manage skills, approve tools and apply files for shared tasks.")}</p>}
    {phones.map(p => <section key={p.id} className="ms-card">
      <b>{p.name} · <code>{p.id.slice(0, 8)}</code></b>
      <p>{p.enabled ? t("已授权", "Allowed") : t("待核对", "Pending")}</p>
      <div className="ms-row">
        {!p.enabled && <button type="button" disabled={busy} onClick={() => void decide(p.id, true, false)}>
          {t("识别码一致，授权任务管理", "Codes match, grant task access")}</button>}
        {p.enabled && <button type="button" disabled={busy} onClick={() => void decide(p.id, true, !p.memory)}>
          {p.memory ? t("关闭记忆权限", "Disable memory access") : t("允许检索资料和整理记忆", "Allow library search and memory cleanup")}</button>}
        <button type="button" disabled={busy} onClick={() => void decide(p.id, false, false)}>
          {p.enabled ? t("撤销手机授权", "Revoke access") : t("拒绝", "Decline")}</button>
      </div>
    </section>)}
    {error && <p role="alert">{error}</p>}
    <label className="ms-check"><input type="checkbox" checked={!!draft.mobile} onChange={e => change({ ...draft, mobile: e.target.checked })}/>
      {t("允许已授权手机查看和管理本任务，包括审批工具和应用文件", "Allow trusted phones to manage this task, approve tools and apply files")}</label>
  </details>;
}
