// Alma e41fc31 hds_worktree, artifacts_git, artifacts_term and artifacts_browser.
// MIT © 2025–2026 yetone. The host resolves the pane's actual working directory.
import { lazy, Suspense, useMemo, useEffect, useRef, useState } from "react";
import { missionTerminal } from "./mission-terminal.js";
import type { DeckTerminalSize, DockCommand, DockResult, MissionPR, Mission } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import { Icon } from "../components/icons.js";
import { useMissionEditor } from "./mission-drafts.js";
import { FALLBACK_APPEARANCE, resolveAppearance } from "./deck-terminal-font.js";
import "./mission-dock.css";

const Terminal = lazy(() => import("./deck-tty7-terminal.js").then(m => ({ default: m.DeckTty7Terminal })));
type Panel = "git" | "terminal" | "browser";
type Scope = { projectId?: string; missionId?: string };
type Setting = NonNullable<DockResult["worktree"]>;
type Invoke = (cmd: DockCommand) => Promise<DockResult>;
const reason = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请刷新";
function useText() {
  const { language } = useDaemon();
  return (zh: string, en: string) => language === "en" ? en : zh;
}
function Branch() {
  return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.6" fill="none" aria-hidden="true">
    <path d="M6 3v12m12-6c0 6-12 3-12 8"/><circle cx="6" cy="19" r="3"/><circle cx="18" cy="6" r="3"/>
  </svg>;
}
function WorktreeDialog({ name, initial, save, close }: {
  name: string; initial: Setting; save: (setting: Setting) => Promise<void>; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [setting, set] = useState(initial);
  const [busy, lock] = useState(false);
  const [error, fail] = useState("");
  const t = useText();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="ms-schedule ms-tree-setting" aria-label={t("工作树", "Worktree")}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }} onKeyDown={e => e.stopPropagation()}>
    <strong><Branch/> {name}</strong>
    <label><input type="checkbox" checked={setting.enabled} onChange={e => set({ ...setting, enabled: e.target.checked })}/>
      {t("新会话使用独立工作树", "New chats get their own worktree")}</label>
    <label>{t("基础分支", "Base branch")}<input value={setting.base} maxLength={200} placeholder={t("默认分支", "Default branch")}
      onChange={e => set({ ...setting, base: e.target.value })}/></label>
    <small>{t("留空使用远端默认分支。填 HEAD 从当前提交创建，未提交的改动保留在原目录。", "Leave blank for the remote default. HEAD starts at the current commit. Uncommitted edits stay in the original folder.")}</small>
    {error && <small role="alert">{error}</small>}
    <footer><button disabled={busy} onClick={close}>{t("取消", "Cancel")}</button>
      <button className="ms-primary" disabled={busy} onClick={() => {
        lock(true); void save({ ...setting, base: setting.base.trim() }).then(close).catch(e => { fail(reason(e)); lock(false); });
      }}>{t("保存", "Save")}</button></footer>
  </dialog>;
}

export function useTaskDock({ project, id, run, enabled, terminal, browser, filesOpen, hideFiles }: {
  project: {id: string; name: string} | undefined; id: string; run: Mission | undefined; enabled: boolean;
  terminal: boolean; browser: boolean; filesOpen: boolean; hideFiles: () => void;
}) {
  const { client } = useDaemon();
  const t = useText();
  const scope: Scope = { ...(project && { projectId: project.id }), ...(id && { missionId: id }) };
  const key = JSON.stringify(scope);
  const [panel, set] = useState<{ key: string; name: Panel }>();
  const [saved, remember] = useState<{key: string; value?: Setting; failure?: string}>();
  const [retry, reload] = useState(0);
  const [editing, edit] = useState("");
  const [badge, setBadge] = useState<{key: string; pr: MissionPR | null}>();
  const active = usePageActive();
  const selected = enabled && panel?.key === key && !filesOpen ? panel.name : undefined;
  const show = (name?: Panel) => { hideFiles(); set(name && selected !== name ? { key, name } : undefined); };
  const ask: Invoke = cmd => client.missionDock({ ...cmd, ...scope });
  const settings = enabled && !id && project && !run;
  const value = settings && saved?.key === key ? saved.value : undefined;
  const failure = settings && saved?.key === key && saved.failure;
  useEffect(() => {
    if (!settings || !active) return;
    let live = true;
    remember(undefined);
    void ask({ action: "settings" }).then(data => {
      if (!data.worktree) throw new Error(t("未收到工作树设置", "Missing worktree settings"));
      if (live) remember({ key, value: data.worktree });
    }).catch(error => {
      if (live) remember({ key, failure: reason(error) });
    });
    return () => { live = false; };
  }, [settings, key, client, active, retry]);
  useEffect(() => {
    if (!enabled || !active || !id || !project) return;
    let live = true, pending = false;
    const poll = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { pr } = await ask({ action: "pr" });
        if (live) setBadge({ key, pr: pr ?? null });
      } catch { if (live) setBadge({ key, pr: null }); }
      finally { pending = false; }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 90000);
    return () => { live = false; clearInterval(timer); };
  }, [enabled, active, key, client, id, project?.id]);
  const pr = badge?.key === key ? badge.pr : null;
  const names = { git: "Git", terminal: t("终端", "Terminal"), browser: t("浏览器", "Browser") };
  const label = t("工作树", "Worktree");
  const panels = (["git","terminal","browser"] as const).filter(name => name === "browser" ? browser : project && (name === "git" || terminal));
  return {
    actions: enabled ? [
      ...panels.map(name => ({name,description:names[name],run:()=>show(name)})),
      ...(settings && value ? [{name:"worktree",description:label,run:()=>edit(key)}] : []),
    ] : [],
    loading: !!settings && !value, setting: value,
    header: enabled && <>
      {settings && <button type="button" aria-label={label} aria-pressed={!!value?.enabled} className="ms-worktree-label"
        disabled={!value && !failure} onClick={() => failure ? reload(n => n + 1) : edit(key)} title={failure || label}><Branch/>
        {failure ? t("重新载入工作树设置", "Retry worktree settings") : value?.enabled && (value.base || t("默认分支", "Default branch"))}</button>}
      {run?.worktree && <button type="button" className="ms-worktree-label" title={run.checkoutWarning || run.worktree.base}
        onClick={() => show("git")}><Branch/>{run.worktree.branch}</button>}
      {pr && <button className="ms-pr" data-state={pr.state === "OPEN" && !pr.draft ? pr.status : pr.draft ? "draft" : pr.state}
        title={pr.title} onClick={() => show("git")}>#{pr.number}</button>}
    </>,
    buttons: enabled && panels.length > 0 && <>{panels.map(name =>
      <button type="button" key={name} title={names[name]} aria-label={names[name]} aria-pressed={selected === name}
        onClick={() => show(name)}>{name === "git" ? <Branch/> : <Icon name={name === "terminal" ? "terminal" : "globe"} size={13}/>}</button>)}</>,
    close: () => set(undefined),
    panel: <>
      {settings && editing === key && value && <WorktreeDialog name={project.name} initial={value} close={() => edit("")}
        save={async setting => {
          const r = await ask({ action: "settings", ...setting });
          if (!r.worktree) throw new Error(t("未保存", "Not saved"));
          remember({ key, value: r.worktree });
        }}/>}
      {selected && <Dock key={key + selected} title={names[selected]} close={() => set(undefined)}>
        {selected === "git" ? <GitPanel ask={ask} id={id} run={run} badge={p => setBadge({key, pr:p})} close={() => set(undefined)}/> :
          selected === "terminal" ? <TerminalPanel ask={ask}/> : <BrowserPanel ask={ask}/>}
      </Dock>}
    </>,
  };
}

function Dock({title, children, close}: {title: string; children: React.ReactNode; close: () => void}) {
  const t = useText();
  const ref = useRef<HTMLElement>(null);
  const [full, fill] = useState(false);
  const [width, resize] = useState(460);
  return <aside ref={ref} className="ms-files ms-dock" data-full={full} style={{ width }} aria-label={title}>
    <div role="separator" tabIndex={0} className="ms-file-grip" aria-label={t("调整宽度", "Resize")} aria-orientation="vertical"
      onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId) && ref.current) resize(Math.max(300, ref.current.getBoundingClientRect().right - e.clientX)); }}
      onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") resize(Math.max(300, width + (e.key === "ArrowLeft" ? 16 : -16))); }}/>
    <header><span>{title}</span>
      <button title={t("填满面板", "Fill panel")} aria-pressed={full} onClick={() => fill(!full)}><Icon name="maximize" size={12}/></button>
      <button aria-label={t("关闭面板", "Close panel")} onClick={close}><Icon name="x" size={13}/></button>
    </header>
    {children}
  </aside>;
}

function GitPanel({ask, id, run, badge, close}: {ask: Invoke; id: string; run: Mission | undefined; badge: (pr: MissionPR | null) => void; close: () => void}) {
  const editor = useMissionEditor(id || "new");
  const t = useText();
  const [repo, update] = useState<DockResult["git"]>();
  const [pr, pull] = useState<MissionPR | null>();
  const [error, fail] = useState("");
  const [busy, lock] = useState(false);
  const [diff, open] = useState<{path: string; text: string}>();
  const [result, message] = useState("");
  const [subject, setSubject] = useState("");
  type Action = NonNullable<DockCommand["operation"]>;
  async function operate(operation: Action, values: Partial<DockCommand> = {}, confirmText = "") {
    if (pending.current || confirmText && !window.confirm(confirmText)) return;
    lock(true); pending.current = true; fail(""); message("");
    try {
      const res = await ask({action:"gitAction", operation, revision:repo?.revision, ...values});
      if (operation === "suggest") setSubject(res.text ?? "");
      else if (operation === "show") open({path:values.sha ?? "", text: res.text ?? ""});
      else {
        open(undefined);
        if (operation === "commit") setSubject("");
        pending.current = false;
        await refresh();
      }
    } catch (e) { fail(reason(e)); }
    finally { pending.current = false; lock(false); }
  }
  const active = usePageActive();
  const pending = useRef(false);
  async function refresh() {
    if (pending.current) return;
    pending.current = true; lock(true); fail("");
    try {
      const { git } = await ask({action:"git"});
      update(git);
      const next = git?.github ? (await ask({action:"pr"})).pr || null : null;
      pull(next); badge(next);
    } catch (e) { pull(undefined); fail(reason(e)); }
    finally { pending.current = false; lock(false); }
  }
  useEffect(() => {
    if (!active) return;
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 45000);
    return () => clearInterval(timer);
  }, [active]);
  function prompt(text: string) {
    editor.write([editor.text, text].filter(Boolean).join("\n\n"));
    close();
  }
  const canWrite = !run || run.status === "passed" || run.status === "running" && !run.needsInput;
  async function merge(p: MissionPR) {
    if (!confirm(t("确认合并 PR #", "Merge pull request #") + p.number + "?\n" + p.title + "\n" + p.branch + " → " + p.base + "\n" + p.sha)) return;
    lock(true); pending.current = true;
    try {
      const { number, url, sha, branch, base } = p;
      await ask({ action:"merge", number, url, sha, branch, base });
      message(t("合并请求已提交", "Merge requested"));
      pending.current = false; await refresh();
    } catch (e) { fail(reason(e)); }
    finally { pending.current = false; lock(false); }
  }
  return <div className="ms-git">
    <div className="ms-dock-bar"><Branch/><b>{repo?.branch || repo?.head.slice(0,10) || "Git"}</b>
      {repo?.against && <small>↑{repo.ahead} ↓{repo.behind} · {repo.against}</small>}
      <button title={t("刷新", "Refresh")} disabled={busy} onClick={() => { open(undefined); void refresh(); }}><Icon name="refresh" size={13}/></button>
    </div>
    {run?.checkoutWarning && <small>{run.checkoutWarning}</small>}
    {error && <small role="alert">{error}</small>}{result && <small role="status">{result}</small>}
    {pr && <section>
      <a href={pr.url} rel="noreferrer" target="_blank">#{pr.number} {pr.title} <Icon name="external-link" size={12}/></a>
      <small>{pr.branch} → {pr.base} · {pr.state} {pr.draft && t("草稿", "Draft")}</small>
      {pr.checks.map((c,i) => <div key={i} className="ms-check-status">{c.name}<code>{c.status}</code></div>)}
      {pr.status === "failure" && canWrite && <button onClick={() => prompt(t("请修复以下 PR 的 CI 失败并验证", "Fix and verify CI for ") + " " + pr.url + "\n" +
        pr.checks.filter(c => c.status !== "SUCCESS").map(c=>c.name).join(", "))}>{t("修复 CI", "Fix CI")}</button>}
      {pr.mergeable && repo?.head === pr.sha && <button disabled={busy} onClick={() => void merge(pr)}>{t("合并拉取请求…", "Merge pull request…")}</button>}
    </section>}
    {!repo && !busy && error && <section><button onClick={() => void operate("init",{},t("在此工作区初始化 Git？","Initialize Git in this workspace?"))}>{t("初始化仓库","Initialize repository")}</button></section>}
    {repo && <>
      <div className="ms-dock-bar">
        {repo.remote && (["pull","push","fetch"] as const).map((op,i) => {
          const label = [t("拉取","Pull"),t("推送","Push"),t("获取","Fetch")][i]!;
          return <button key={op} disabled={busy} onClick={() => void operate(op,{}, label + " · " + repo.branch + " · " +
            (repo.upstream || repo.remote) + "\n" + repo.head + "?")}>{label}</button>;
        })}
        {repo.rebasing && <>
          <button disabled={busy} onClick={() => void operate("continue", {}, t("继续变基？","Continue rebase?"))}>{t("继续变基","Continue rebase")}</button>
          <button disabled={busy} onClick={() => void operate("abort", {}, t("中止变基并恢复原分支？","Abort rebase?"))}>{t("中止","Abort")}</button>
        </>}
        <span/>
        <button disabled={busy || !repo.files.length || repo.truncated} onClick={() => void operate("stage")}>{t("全部暂存","Stage all")}</button>
        <button disabled={busy || !repo.files.length || repo.truncated} onClick={() => void operate("unstage")}>{t("全部取消暂存","Unstage all")}</button>
      </div>
      {(subject || repo.files.some(f => f.code[0]?.trim() && f.code[0] !== "?")) && <section>
        <textarea rows={3} placeholder={t("提交说明","Commit message")} maxLength={4096} disabled={busy}
          value={subject} onChange={e => setSubject(e.target.value)}/>
        <div className="ms-dock-bar">
          <button disabled={busy} onClick={() => void operate("suggest",{},t("将暂存的差异交给当前模型生成提交说明？","Send staged changes to the current model?"))}>{t("生成提交说明","Generate commit message")}</button>
          <span/>
          <button disabled={busy || !subject.trim()} onClick={() => void operate("commit",{message:subject},
            t("将暂存的更改提交到 ","Commit staged changes to ") + repo.branch + "?\n" + subject)}>{t("提交","Commit")}</button>
        </div>
      </section>}
      <details open><summary>{t("更改", "Changes")} · {repo.files.length}{repo.truncated ? "+" : ""}</summary>
      {repo.files.flatMap(file => [true,false].map(staged => {
        const code = file.code[staged ? 0 : 1];
        if (!code?.trim() || staged && code === "?") return null;
        return <div className="ms-dock-bar" key={file.path+staged}><button className="ms-git-name" disabled={busy || file.path.endsWith("/")} title={file.path} onClick={async () => {
          lock(true); fail("");
          try {
            const res = await ask({action:"diff", path:file.path, staged});
            open({path:file.path, text:(res.text ?? "") + (res.truncated ? "\n…" : "")});
          } catch (e) { fail(reason(e)); } finally { lock(false); }
        }}><code>{code}</code>{file.path}{staged && <small>{t("已暂存", "Staged")}</small>}</button>
          {file.code.includes("U") && canWrite && <button onClick={() => prompt(t("请解决合并冲突并检查结果","Resolve merge conflict and verify") + " @" + file.path)}>{t("解决冲突","Resolve")}</button>}
          {!staged && <button disabled={busy} title={t("放弃更改","Discard")} onClick={() => void operate("discard",{path:file.path},
            t("放弃此文件未暂存的改动？","Discard unstaged changes?") + "\n" + file.path)}>↶</button>}
          <button disabled={busy} title={staged ? t("取消暂存","Unstage") : t("暂存","Stage")}
            onClick={() => void operate(staged ? "unstage" : "stage",{path:file.path})}>{staged ? "−" : "＋"}</button>
        </div>;
      }))}</details>
      {diff && <section><div className="ms-dock-bar"><b>{diff.path}</b><button onClick={() => open(undefined)}>×</button></div>
        <pre>{diff.text.split("\n").map((line,i) => <div key={i} data-sign={line[0]}>{line || " "}</div>)}</pre>
        {canWrite && <button onClick={() => { editor.cite(diff.path + "\n" + diff.text.slice(0,1800)); close(); }}>{t("引用变更", "Quote changes")}</button>}
      </section>}
      <details><summary>{t("储藏","Stashes")} · {repo.stashes.length}</summary>
        <button disabled={busy} onClick={() => {
          const value = window.prompt(t("储藏当前更改，填写说明（可留空）","Stash changes with an optional message"));
          if (value !== null) void operate("stash",{message:value});
        }}>{t("储藏更改…","Stash changes…")}</button>
        {repo.stashes.map(({sha,title}) => <div className="ms-dock-bar" key={sha}><span title={title}>{title}</span>
          {(["apply","pop","drop"] as const).map((op,i) => {
            const label = [t("应用","Apply"),t("弹出","Pop"),t("删除","Drop")][i]!;
            return <button key={op} disabled={busy} onClick={() => void operate(op,{sha}, label + "?\n" + title)}>{label}</button>;
          })}</div>)}
      </details>
      <details><summary>{t("提交记录", "Commits")}</summary>{repo.commits.map(c=><button key={c} disabled={busy} onClick={() =>
        void operate("show",{sha:c.split(" ")[0]})}>{c}</button>)}</details>
      <details><summary>{t("分支", "Branches")} · {repo.branches.length}</summary>
        {!run?.worktree && <button disabled={busy} onClick={() => {
          const branch = window.prompt(t("创建并切换至分支","Create and switch to branch"))?.trim();
          if (branch) void operate("createBranch",{branch});
        }}>{t("新建分支…","New branch…")}</button>}
        {repo.branches.map(branch=><div key={branch} className="ms-dock-bar"><span>{branch}</span>
          {branch !== repo.branch && !run?.worktree && (["checkout","rebase","deleteBranch"] as const).map((op,i) => {
            const label = [t("切换","Switch"),t("变基到","Rebase onto"),t("删除","Delete")][i]!;
            return <button key={op} disabled={busy} onClick={() => void operate(op,{branch},label + " " + branch + "?")}>{label}</button>;
          })}</div>)}
      </details>
    </>}
  </div>;
}

function TerminalPanel({ask}: {ask:Invoke}) {
  const {client} = useDaemon();
  const t = useText();
  const active = usePageActive();
  const [list, set] = useState<NonNullable<DockResult["terminals"]>>([]);
  const [pane, select] = useState<number>();
  const [error, fail] = useState("");
  const [busy, lock] = useState(false);
  const [appearance, configure] = useState(FALLBACK_APPEARANCE);
  const current = list.find(item => item.pane === pane);
  // A change of project or task remounts the entire dock.
  const connect = useMemo(() => current?.native ?
    (size: DeckTerminalSize) => missionTerminal(ask, current.pane, size) : undefined, [current?.native, current?.pane]);
  async function refresh(command?: Omit<DockCommand, "action">) {
    lock(true); fail("");
    try {
      const created = command && await ask({action:"terminal", ...command});
      const {terminals = []} = await ask({action:"terminal", terminal:"list"});
      set(terminals);
      select(created?.pane ?? (terminals.some(term => term.pane === pane) ? pane : terminals[0]?.pane));
    } catch (e) { fail(reason(e)); }
    finally { lock(false); }
  }
  useEffect(() => {
    if (!active) return;
    void refresh();
    void client.deckTty7Sessions().then(r => configure(resolveAppearance(null, r.appearance ?? null))).catch(() => {});
  }, [active,client]);
  return <>
    <div className="ms-dock-bar">
      <div className="ms-dock-tabs">{list.map(term =>
        <button key={term.pane} onClick={() => select(term.pane)} aria-pressed={term.pane===pane}>{term.title}</button>)}</div>
      <button disabled={busy} title={t("新建终端","New terminal")} onClick={() => void refresh({terminal:"create", harness:"shell"})}>＋</button>
      <select value="" disabled={busy} aria-label={t("启动代理","Launch agent")} onChange={e => void refresh({terminal:"create",harness:e.target.value as DockCommand["harness"]})}>
        <option disabled value="">⌄</option>
        {["codex","claude","gemini","opencode","kimi","grok"].map(name=><option key={name}>{name}</option>)}
      </select>
      {current && <>
        <button disabled={busy} title={t("重命名","Rename")} onClick={() => {
          const name = prompt(t("终端名称","Terminal name"), current.title)?.trim();
          if (name && name !== current.title) void refresh({terminal:"rename",pane,name});
        }}><Icon name="pencil" size={13}/></button>
        <button disabled={busy} title={t("结束终端","End terminal")} onClick={() => {
          if (confirm(t("确定结束此终端及其中的进程？","End this terminal and its processes?") + "\n" + current.title))
            void refresh({terminal:"close",pane});
        }}><Icon name="x" size={13}/></button>
      </>}
      <button disabled={busy} title={t("刷新","Refresh")} onClick={() => void refresh()}><Icon name="refresh" size={13}/></button>
    </div>
    {error && <small role="alert">{error}</small>}
    {!busy && !list.length && !error && <small>{t("点击 ＋ 新建终端","Click + to create a terminal")}</small>}
    <div className="ms-dock-terminal">
      {pane !== undefined && <Suspense fallback="…"><Terminal key={pane} pane={pane} connect={connect} active={active} appearance={appearance}/></Suspense>}
    </div>
  </>;
}

type Tab = { key: string; address: string; result?: DockResult; error?: string; busy?: boolean; input?: string };
const blank = (): Tab => ({key:crypto.randomUUID(),address:""});
function BrowserPanel({ask}: {ask: Invoke}) {
  const t = useText();
  const [tabs, set] = useState(() => [blank()]);
  const [selected, select] = useState(tabs[0]!.key);
  const tab = tabs.find(row => row.key === selected)!;
  const sessions = useRef(new Set<string>());
  const close = (key:string) => {
    sessions.current.delete(key);
    void ask({action:"browser",tab:key,browser:"close"}).catch(() => {});
  };
  useEffect(() => () => { for (const key of sessions.current) close(key); }, []);
  const edit = (data:Partial<Tab>) => set(prev => prev.map(row => row.key === selected ? {...row,...data} : row));
  async function browse(browser:DockCommand["browser"], extra:Partial<DockCommand>={}) {
    if (tab.busy || browser !== "open" && !tab.result) return;
    edit({busy:true,error:""});
    sessions.current.add(selected);
    try {
      const result = await ask({action:"browser",browser,tab:selected,...extra});
      if (!sessions.current.has(selected)) { close(selected); return; }
      edit({result,busy:false,address:result.url || tab.address, ...(browser==="type" && {input:""})});
    } catch(e) { edit({error:reason(e),busy:false}); }
  }
  return <>
    <div className="ms-dock-bar">
      <div className="ms-dock-tabs">{tabs.map(row=>
        <button key={row.key} aria-pressed={selected === row.key} onClick={() => select(row.key)}>
          {row.result?.title || row.address || t("新标签页","New tab")}
        </button>)}</div>
      <button disabled={tabs.length >= 8} title={t("新标签页","New tab")} onClick={() => {
        const next = blank(); set([...tabs,next]); select(next.key);
      }}>＋</button>
      <button title={t("关闭标签页","Close tab")} onClick={() => {
        close(selected);
        const remaining = tabs.length > 1 ? tabs.filter(row => row.key !== selected) : [blank()];
        set(remaining); select(remaining.at(-1)!.key);
      }}>×</button>
    </div>
    <form className="ms-dock-bar" onSubmit={e => {
      e.preventDefault();
      const url = tab.address.trim();
      if (url) void browse("open", {url: url.includes("://") ? url : "https://" + url});
    }}>
      {(["back","forward","reload"] as const).map((action,i) => <button key={action} type="button"
        title={[t("后退","Back"),t("前进","Forward"),t("刷新","Refresh")][i]}
        disabled={tab.busy || !tab.result} onClick={() => void browse(action)}>
        <Icon name={i===0 ? "chevron-left" : i===1 ? "chevron-right" : "refresh"} size={13}/>
      </button>)}
      <input type="text" aria-label={t("网址","Address")} value={tab.address} placeholder="https://" autoComplete="off"
        disabled={tab.busy} onChange={e => edit({address:e.target.value})}/>
      <button disabled={tab.busy} title={t("打开","Open")}>{tab.busy ? "…" : "→"}</button>
    </form>
    {tab.error && <small role="alert">{tab.error}</small>}
    {tab.result?.image ? <>
      <div className="ms-dock-browser" onWheel={e => void browse("scroll",{value:String(Math.round(e.deltaY))})}>
        <img draggable={false} alt={tab.result.title || tab.address} src={tab.result.image}
          onClick={e => {
            const r=e.currentTarget.getBoundingClientRect();
            void browse("tap",{x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height});
          }}/>
      </div>
      <form className="ms-dock-bar" onSubmit={e => { e.preventDefault(); void browse("type",{value:tab.input}); }}>
        <input disabled={tab.busy} placeholder={t("点选网页输入框后输入","Type into the selected field")} value={tab.input||""} autoComplete="off"
          onChange={e => edit({input:e.target.value})}/>
        <button disabled={tab.busy || !tab.input}>{t("输入","Type")}</button>
        {["Enter","Tab","PageUp","PageDown"].map((key,i) =>
          <button type="button" key={key} title={key} disabled={tab.busy} onClick={() => void browse("press",{value:key})}>{["↵","⇥","↑","↓"][i]}</button>)}
      </form>
    </> : <small>{t("在执行设备的独立浏览器中打开公开 HTTPS 网页。","Open a public HTTPS page in an isolated browser on the host.")}</small>}
  </>;
}
