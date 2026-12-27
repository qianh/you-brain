import { Icon } from "../components/icons.js";
import { SettingTitle } from "./agent-design.js";
import { FileSkillAccess } from "./mission-controls.js";
import { useState, useRef, useEffect, type Dispatch, type SetStateAction } from "react";
import type { AvailableTool, Mission, MissionOptions, MissionServer, MissionStart } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";

type Form = { draft: MissionStart; change: Dispatch<SetStateAction<MissionStart>>; options: MissionOptions | undefined; reload: () => void };
type Mode = "ask" | "auto";
// A standalone conversation shared with a phone must remain readable by
// phones with basic task access. Device tools can also be added mid-task.
export const deviceToolsEnabled = (draft: MissionStart) => draft.devices ?? (!draft.mobile || !!draft.projectId);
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

export function Tools({ draft, change, options, reload, resume }: Form & { resume?: (() => void) | undefined }) {
  const t = useLabel();
  const { client } = useDaemon();
  const [server, update] = useState(empty);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [trusted, trust] = useState(false);
  const [busy, working] = useState(false);
  const [error, report] = useState("");
  const [confirm, ask] = useState("");
  const [signingIn, authorize] = useState("");
  const [lists, show] = useState<Record<string, AvailableTool[]>>({});
  const [filter, search] = useState("");
  const grants = draft.mcp ?? [];
  const publicWeb = !!options?.capabilities.webFetch && (draft.network ?? !resume);
  const count = Number(!!draft.shell) + Number(!!draft.web) + grants.length + (draft.mcpSources?.length ?? 0) +
    Number(publicWeb) +
    Number(!resume && !!draft.projectId && !!options?.capabilities.agent && draft.workspace !== "staged") +
    Number(!resume && !!options?.capabilities.devices && deviceToolsEnabled(draft));
  async function request(action: "add" | "remove" | "list" | "login" | "logout", id: string) {
    working(true); report("");
    if (action === "login") authorize(id);
    try {
      const { tools } = await client.missionIntegration(action === "add" ? { action, server, trusted: true } : { action, id });
      if (!mounted.current) return;
      if (action === "add") { update(empty); trust(false); }
      if (action !== "list") reload();
      show(previous => ({ ...previous, [id]: tools ?? [] }));
      if (action !== "add") change(current => ({
        ...current, mcp: current.mcp?.filter(g => g.server !== id || tools?.some(v => v.digest === g.digest)),
        mcpSources: action === "remove" ? current.mcpSources?.filter(s => s !== id) : current.mcpSources,
      }));
      ask("");
    } catch (e) { report(String(e)); } finally { working(false); authorize(""); }
  }
  return <details>
    <SettingTitle icon="plug" active={!!count} info={count ? count + t(" 项已开启", " enabled") : ""}>{t("工具与授权", "Tools and permissions")}</SettingTitle>
    {!resume && options?.capabilities.agent && draft.projectId && <label className="ms-check">
      <input type="checkbox" checked={draft.workspace !== "staged"} onChange={e => change({ ...draft, workspace: e.target.checked ? "project" : "staged" })}/>
      {t("真实项目 · 可查 Git 状态，命令和写入每次确认", "Live project · Git status, ask before commands and writes")}</label>}
    {!resume && options?.capabilities.devices && <label className="ms-check">
      <input type="checkbox" checked={deviceToolsEnabled(draft)} onChange={e => change({ ...draft, devices: e.target.checked })}/>
      {t("已入网设备 · 可查设备和开放项目，派活前确认", "Enrolled devices · list allowed projects and ask before dispatch")}</label>}
    {options?.capabilities.webFetch && <label className="ms-check">
      <input type="checkbox" checked={publicWeb} onChange={e => change({ ...draft, network: e.target.checked })}/>
      {options.capabilities.searchProvider ? t("联网搜索和读取公开网页 · 每次确认", "Search and read public pages · always ask") + " · " + options.capabilities.searchProvider
        : t("读取公开网页 · 每次确认。联网搜索需在设置中启用 Exa 或 Tavily", "Read public pages · always ask. Enable Exa or Tavily in settings to search.")}</label>}
    <div className="ms-grid">
      <Grant name={t("隔离 Shell", "Isolated shell")} value={draft.shell} disabled={!options?.capabilities.commands}
        set={shell => change({ ...draft, shell })}/>
      <Grant name={t("在线浏览器", "Web browser")} value={draft.web?.mode} disabled={!options?.capabilities.browser}
        set={mode => change({ ...draft, web: mode ? { ...draft.web, mode, origins: draft.web?.origins ?? [""],
          profile: mode === "ask" && draft.web?.profile } : undefined })}/>
    </div>
    {draft.shell && <p>{t("Bash 在隔离快照执行，不能联网。只能取回指定的文本产物，写入项目仍需确认。", "Bash runs on an offline snapshot. Selected text outputs are staged for review.")}</p>}
    {draft.web && <label>{t("允许访问的网站，每行一个 HTTPS 来源", "Allowed HTTPS origins, one per line")}
      <textarea rows={3} required placeholder="https://example.com" value={draft.web.origins.join("\n")}
        onChange={e => change({ ...draft, web: { ...draft.web!, origins: e.target.value.split("\n") } })}/>
      <small>{draft.web.profile ? t("本机单独保存这组网站的登录状态。网页可见内容会发送给模型，逐次审批。", "Dedicated sign-in on this computer. Visible content goes to the model after approval.") :
        t("独立浏览器仅使用 GET 和 HEAD 浏览，不共享登录态。", "Isolated browser with GET and HEAD. No shared sign-in.")}</small>
    </label>}
    {draft.web && !draft.mobile && options?.capabilities.profile && <label className="ms-check"><input type="checkbox" checked={!!draft.web.profile}
      onChange={e => change({ ...draft, web: { ...draft.web!, mode: "ask", profile: e.target.checked, interactive: false } })}/>
      {t("使用专用浏览器，遇到登录时由我接管。关闭登录窗口后继续。", "Use a dedicated browser. I’ll sign in and close the window to resume.")}</label>}
    {draft.web && !draft.web.profile && <label className="ms-check"><input type="checkbox" checked={!!draft.web.interactive}
      onChange={e => change({ ...draft, web: { ...draft.web!, interactive: e.target.checked } })}/>
      {t("允许申请提交同站普通表单和执行网页表达式，每次都需我确认。", "Allow requests for same-site forms and page expressions. Always ask first.")}</label>}
    <h3>{t("MCP 服务", "MCP servers")}</h3>
    <small>{t("只勾选本次需要的工具。工具参数会发送到所选服务，结果会发送给模型。", "Selected services receive tool arguments. The model receives results.")}</small>
    {!!options?.servers?.length && <label>{t("查找工具或资源", "Find tools or resources")}
      <input value={filter} onChange={e => search(e.target.value)} /></label>}
    {options?.servers?.map(s => <details key={s.id}>
      <summary>{s.id} · {s.transport}{s.oauth && " · OAuth"} · {grants.filter(g => g.server === s.id).length}</summary>
      <pre>{[s.address, ...s.args].join("\n")}</pre>
      {options.capabilities.adjustTools && !draft.mobile && <label className="ms-check">
        <input type="checkbox" checked={!!draft.mcpSources?.includes(s.id)}
          disabled={!draft.mcpSources?.includes(s.id) && (draft.mcpSources?.length ?? 0) >= 8}
          onChange={e => change({ ...draft, mcpSources: e.target.checked ? [...draft.mcpSources ?? [], s.id] :
            draft.mcpSources?.filter(id => id !== s.id) })}/>
        {t("允许按需连接并查找工具。调用新发现的工具前先问我。", "Connect on demand and ask before using newly discovered tools.")}</label>}
      {s.oauth && <p>{t("授权站点", "Authorization site")} · <bdi>{s.oauth.issuer || new URL(s.address).origin}</bdi>
        {draft.mobile && t(" · 仅可用于未共享给手机的本机任务", " · Local tasks only")}</p>}
      <div className="ms-row">
        <button type="button" disabled={busy} onClick={() => void request("list", s.id)}>{t("连接并加载工具", "Connect and list")}</button>
        {s.oauth && <>
          <button type="button" disabled={busy} onClick={() => void request("login", s.id)}>{t("浏览器登录", "Sign in")}</button>
          <button type="button" disabled={busy} onClick={() => confirm === "logout/" + s.id ? void request("logout", s.id) : ask("logout/" + s.id)}>
            {confirm === "logout/" + s.id ? t("确认清除本机凭据", "Clear local credentials") : t("退出登录", "Sign out")}</button>
        </>}
        <button type="button" disabled={busy} onClick={() => confirm === s.id ? void request("remove", s.id) : ask(s.id)}>
          {confirm === s.id ? t("确认移除", "Confirm removal") : t("移除服务", "Remove")}</button>
      </div>
      {signingIn === s.id && <p role="status">{t("请在本机浏览器完成授权，登录后会自动加载工具。", "Finish sign-in in your browser to load the tools.")}</p>}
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
      {options?.capabilities.mcpOAuth && server.transport !== "stdio" && <>
        <label className="ms-check"><input type="checkbox" checked={!!server.oauth} onChange={e => {
          update({ ...server, oauth: e.target.checked ? {} : undefined }); trust(false);
        }}/>{t("使用 OAuth 登录（仅 HTTPS）", "Sign in with OAuth (HTTPS only)")}</label>
        {server.oauth && <>
          <label>{t("授权站点（默认与服务同源）", "Authorization origin (defaults to service)")}
            <input value={server.oauth.issuer ?? ""} placeholder="https://login.example.org" onChange={e => {
              update({ ...server, oauth: { ...server.oauth, issuer: e.target.value || undefined } }); trust(false);
            }}/></label>
          <label>{t("公开客户端 ID（支持动态注册时留空）", "Public client ID (optional with dynamic registration)")}
            <input value={server.oauth.clientId ?? ""} onChange={e => {
              update({ ...server, oauth: { ...server.oauth, clientId: e.target.value || undefined } }); trust(false);
            }}/></label>
          <label>{t("授权范围（可选）", "Scopes (optional)")}
            <input value={server.oauth.scope ?? ""} onChange={e => {
              update({ ...server, oauth: { ...server.oauth, scope: e.target.value || undefined } }); trust(false);
            }}/></label>
        </>}
      </>}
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
    {resume && <>
      <FileSkillAccess draft={draft} change={change} options={options}/>
      <label className="ms-check"><input type="checkbox" checked={!!draft.accessLibrary}
        onChange={e => change({ ...draft, accessLibrary: e.target.checked })}/>{t("允许查看本机记忆和会话", "Allow local memory and session search")}</label>
      <label className="ms-check"><input type="checkbox" checked={!!draft.team}
        onChange={e => change({ ...draft, team: e.target.checked })}/>{t("允许并行协作", "Allow parallel workers")}</label>
      <button type="button" className="ms-primary" disabled={busy} onClick={resume}>{t("应用授权并继续", "Apply permissions and resume")}</button>
    </>}
  </details>;
}

type Action = NonNullable<Mission["pendingTool"]>;
function actionTitle(action: Action, t: (zh: string, en: string) => string) {
  switch (action.tool) {
    case "web_search": return t("联网搜索", "Web search") + " · " + action.provider;
    case "web_fetch": return t("读取公开网页", "Read public page");
    case "project_shell": return action.purpose;
    case "project_apply": return t("写入项目文件", "Apply project edits");
    case "project_status": return t("检查项目 Git 状态", "Inspect Git status");
    case "list_devices": return t("查看设备和开放项目", "List devices and projects");
    case "dispatch_to_device": return t("派发到 ", "Run on ") + action.target;
    case "send_to_dispatch": return t("向对端追加指令 · ", "Send further instructions · ") + action.target;
    case "get_dispatch_result": return t("获取远端结果", "Check remote result");
    case "shell": return t("隔离执行", "Isolated shell") + " · " + action.command.slice(0, 64);
    case "web": return action.action === "handoff" ? t("由我接管浏览器", "Take over browser") : "Web · " + action.action;
    case "mcp": return action.server + " / " + action.name;
    default: return t("未知操作", "Unsupported action");
  }
}

function ToolDetails({ action }: { action: Action }) {
  const t = useLabel();
  if (action.tool === "web_search") return <>
    <p>{t("将下列搜索词发送给", "Send this search query to")} <bdi>{action.provider}</bdi></p><pre>{action.query}</pre>
  </>;
  if (action.tool === "web_fetch") return <>
    <p>{t("仅请求此地址，不使用登录状态，不跟随重定向。", "Only this address. No sign-in cookies or redirects.")}</p>
    <pre dir="ltr">{action.url}</pre>
  </>;
  if (action.tool === "project_shell") return <>
    <p><b>{action.target}</b> · {t("本机真实命令，可访问网络和项目外文件，修改直接生效。", "Runs on this host with access to the network and files outside the project. Changes take effect immediately.")}</p>
    <pre dir="ltr">{action.command}</pre>
    <small>{action.background ? t("后台", "Background") : t("前台", "Foreground")} · {action.timeout}s</small>
  </>;
  if (action.tool === "project_apply") return <p>{t("将下方文件写入项目", "Write the files below to")} · <bdi>{action.target}</bdi></p>;
  if (action.tool === "dispatch_to_device" || action.tool === "send_to_dispatch") return <>
    <p>{t("向对端项目发送以下指令，在对端的 T3 会话中执行。", "Send these instructions to the project on the remote T3 host.")}</p>
    {action.tool === "dispatch_to_device" && <small><bdi>{action.device} / {action.project}</bdi> · auto-accept-edits</small>}
    <pre>{action.tool === "dispatch_to_device" ? action.prompt : action.message}</pre>
  </>;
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
  if (action.tool !== "web") return null;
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
  const supported = pending && (["web", "mcp", "shell"].includes(pending.tool) ||
    (run.approvalId && ["project_shell", "project_apply", "dispatch_to_device", "send_to_dispatch", "web_fetch", "web_search"].includes(pending.tool)));
  const exhausted = run.calls >= (run.request.maxCalls ?? 600) || (run.expiresAt !== undefined && Date.now() >= run.expiresAt);
  return <>
    {run.waiting === "operation" && pending && <section className="ms-card ms-permission">
      <div className="ms-authorize"><Icon name="shield" size={19}/><b>{t("请求执行", "Permission requested")} · {actionTitle(pending, t)}</b></div>
      {pending.tool === "shell" && <p>{t("命令在断网快照中执行。请核对命令和要取回的文件。", "Runs in an offline snapshot. Review the command and outputs.")}</p>}
      {pending.tool === "web" && pending.action === "submit" && <p role="alert">{t("将向网站发送以下字段，提交后可能无法撤销。", "This sends the listed fields to the website and may be irreversible.")}</p>}
      {pending.tool === "web" && pending.action === "evaluate" && <p role="alert">{t("网页脚本可能修改页面并向允许的站点发送请求。", "This expression can modify the page and contact permitted sites.")}</p>}
      {pending.tool === "web" && run.request.web?.profile && <p role="alert">{pending.action === "handoff" ?
        t("将在这台电脑打开专用 Chrome 窗口。请核对地址，亲自登录或完成操作后退出该窗口。接管限 15 分钟。登录状态保存在本机。", "Check the address in the dedicated Chrome window. Sign in or complete the action, then quit that window within 15 minutes. Sign-in stays on this computer.") :
        t("使用本机专用浏览器的登录状态，页面内容会发给模型。", "Uses your dedicated sign-in on this computer. Visible page content goes to the model.")}</p>}
      <ToolDetails action={pending}/>
      {pending.tool === "project_apply" && run.files.map(file =>
        <details key={file.path}><summary>{file.path}</summary>
          {file.original != null && <><small>{t("原内容", "Before")}</small><pre>{file.original}</pre></>}
          <small>{t("写入内容", "After")}</small><pre>{file.content}</pre>
        </details>)}
      <div className="ms-row">
        {exhausted && <small>{t("调用预算已用尽或目标已到期。", "Budget exhausted or goal expired.")}</small>}
        {!supported && <small role="alert">{t("无法核对本次操作，请刷新或更新客户端。", "Unable to verify the request. Refresh or update this app.")}</small>}
        <button className="ms-primary" disabled={busy || exhausted || !supported} onClick={() => decide("approve")}>{t("仅允许这一次", "Allow once")}</button>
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
        </em> · {actionTitle(row.action, t)}
        {row.duration !== undefined && " · " + row.duration + " ms"}</summary>
        <ToolDetails action={row.action}/>
        <pre>{row.output || "…"}</pre>
        {row.image && <img style={{width:"100%"}} alt={t("网页截图", "Screenshot")} src={row.image}/>}
        {row.state === "running" && <button disabled={busy} onClick={() => stop(row.id)}>{t("停止工具", "Stop tool")}</button>}
      </details>)}
    </section>}
  </>;
}

export function PhoneAccess({ options, draft, change, reload, standalone }: Form & {standalone?: boolean}) {
  const { client } = useDaemon();
  const t = useLabel();
  const [busy, working] = useState(false);
  const [error, report] = useState("");
  const phones = options?.phones ?? [];
  async function decide(id: string, enabled: boolean, memory: boolean, execute?: boolean, interactive?: boolean, alma?: boolean) {
    working(true); report("");
    try {
      await client.missionIntegration({ action: "phone", id, enabled, memory, ...(execute !== undefined ? { execute } : {}), ...(interactive !== undefined ? { interactive } : {}), ...(alma !== undefined ? { alma } : {}) });
      reload();
    } catch (e) { report(String(e)); } finally { working(false); }
  }
  return <details open={standalone}>
    <SettingTitle icon="shield" active={draft.mobile || phones.some(p => !p.enabled)} info={phones.some(p => !p.enabled) ?
      t("待确认", "Pending") : draft.mobile ? t("已开放", "Shared") : ""}>{t("手机授权", "Phone access")}</SettingTitle>
    <p>{t("在手机「自主任务」申请，刷新后核对两端的识别码。申请 5 分钟有效。", "Request access from the phone, refresh and match the codes within five minutes.")}</p>
    <button type="button" disabled={busy} onClick={reload}>{t("刷新手机申请", "Refresh requests")}</button>
    {!!phones.length && <p>{t("授权后，手机可创建任务、使用允许的项目与已登记的 MCP 服务、管理技能，并可对开放给手机的任务审批工具和写入文件。请只授权自己的手机。", "Trusted phones can create tasks, use permitted projects and registered MCP services, manage skills, approve tools and apply files for shared tasks.")}</p>}
    {phones.map(p => <section key={p.id} className="ms-card">
      <b>{p.name} · <code>{p.id.slice(0, 8)}</code></b>
      <p>{p.enabled ? t("已授权", "Allowed") : t("待核对", "Pending")}</p>
      <div className="ms-row">
        {!p.enabled && <button type="button" disabled={busy} onClick={() => void decide(p.id, true, false)}>
          {t("识别码一致，授权任务管理", "Codes match, grant task access")}</button>}
        {p.enabled && <button type="button" disabled={busy} onClick={() => void decide(p.id, true, !p.memory, p.execute, p.interactive)}>
          {p.memory ? t("关闭记忆权限", "Disable memory access") : t("允许检索资料和整理记忆", "Allow library search and memory cleanup")}</button>}
        {p.enabled && options?.capabilities.agent && <button type="button" disabled={busy} onClick={() => void decide(p.id, true, p.memory, !p.execute)}>
          {p.execute ? t("关闭真实命令与派活审批", "Disable host and dispatch access") :
            t("允许手机批准本机真实命令和跨设备派活", "Allow phone to approve host commands and remote tasks")}</button>}
        {p.enabled && (p.alma || options?.capabilities.alma) && <>
          <p>{t("完整 Alma 权限允许这台手机访问全部 Alma 工作区、模型、文件和 Herdr 终端，可直接在本机执行命令。此权限独立于下方的任务权限。", "Full Alma access includes all Alma workspaces, models, files and Herdr terminals. It allows commands on this computer independently of task permissions.")}</p>
          <button type="button" disabled={busy} onClick={() => void decide(p.id, true, p.memory, p.execute, p.interactive, !p.alma)}>
            {p.alma ? t("关闭完整 Alma 权限", "Revoke full Alma access") : t("允许这台手机使用完整 Alma", "Allow full Alma access")}</button>
        </>}
        {p.enabled && p.execute && options?.capabilities.dock && <>
          <p>{t("开启后，这台手机可直接输入终端命令、操作 Git 与工作树、使用隔离浏览器。终端以本机用户运行，能访问项目外文件和网络，命令不会再逐条请求批准。", "Allows direct terminal, Git, worktree and isolated browser controls. The shell runs as your user, with network and filesystem access and no per-command approval.")}</p>
          <button type="button" disabled={busy} onClick={() => void decide(p.id, true, p.memory, true, !p.interactive)}>
            {p.interactive ? t("关闭终端与 Git 操作", "Disable terminal and Git controls") :
              t("开启终端与 Git 操作", "Enable terminal and Git controls")}</button>
        </>}
        <button type="button" disabled={busy} onClick={() => void decide(p.id, false, false)}>
          {p.enabled ? t("撤销手机授权", "Revoke access") : t("拒绝", "Decline")}</button>
      </div>
    </section>)}
    {error && <p role="alert">{error}</p>}
    {!standalone && <><label className="ms-check"><input type="checkbox" checked={!!draft.mobile}
      disabled={!!draft.web?.profile || !!draft.skillSources?.length || !!draft.mcpSources?.length ||
        options?.servers?.some(s => !!s.oauth && draft.mcp?.some(g => g.server === s.id))}
      onChange={e => change({ ...draft, mobile: e.target.checked })}/>
      {t("允许已授权手机查看和管理本任务，包括审批工具和应用文件", "Allow trusted phones to manage this task, approve tools and apply files")}</label>
    {draft.mobile && (deviceToolsEnabled(draft) || (draft.projectId && draft.workspace !== "staged")) &&
      <p>{t("本任务开启了真实命令或设备派活，只有获准管理这些操作的手机能看到它。", "Only phones authorized for host commands and dispatch will see this task.")}</p>}</>}
  </details>;
}
