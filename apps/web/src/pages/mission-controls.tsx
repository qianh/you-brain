import { useState } from "react";
import { SettingTitle } from "./agent-design.js";
import type { Mission, MissionOptions, MissionStart } from "@you-brain/core/http/types.js";
import type { TaskBoard } from "@you-brain/core/tasks/types.js";
import { useDaemon } from "../daemon-context.js";

type Form = { draft: MissionStart; change: (next: MissionStart) => void; options: MissionOptions | undefined };
type Check = NonNullable<MissionStart["verification"]>;
function useText() {
  const { language } = useDaemon();
  return (zh: string, en: string) => language === "en" ? en : zh;
}

export function Checks({ draft, change, options }: Form) {
  const t = useText();
  const policy = draft.verification ?? { mode: "ask", commands: [] };
  const browser = policy.browser;
  function update(next: Check) {
    change({ ...draft, verification: next.browser || next.commands.length ? next : undefined });
  }
  return <details><SettingTitle icon="check-circle" active={!!draft.verification} info={policy.commands.length + Number(!!browser) || ""}>{t("自动化验收", "Verification")}</SettingTitle>
    <small>{t("最终交付时用临时副本执行。命令无网络权限，仅复制允许的文本，已安装的项目依赖只读。任一检查失败都会退回。", "Runs on a temporary text snapshot with no network and read-only installed dependencies. Any failed check blocks acceptance.")}</small>
    {policy.commands.map((c, i) => <div key={i} className="ms-row">
      <select aria-label={t("命令", "Command")} value={c.kind} onChange={e => update({ ...policy, commands: policy.commands.map((v, j) =>
        i === j ? { kind: e.target.value as typeof c.kind, path: "" } : v) })}>
        <option value="test">bun test</option><option value="build">bun build</option>
        <option value="run">bun run</option><option value="typecheck">tsc --noEmit</option>
      </select>
      {c.kind !== "typecheck" && <input required={c.kind !== "test"} aria-label={t("相对路径", "Path")} value={c.path}
        placeholder={c.kind === "test" ? t("可选测试文件", "Optional test path") : "src/index.ts"}
        onChange={e => update({ ...policy, commands: policy.commands.map((v, j) => i === j ? { ...c, path: e.target.value } : v) })}/>}
      <button type="button" onClick={() => update({ ...policy, commands: policy.commands.filter((_, j) => i !== j) })}>×</button>
    </div>)}
    <div className="ms-row"><button type="button" disabled={!options?.capabilities.commands || policy.commands.length >= 5}
      onClick={() => update({ ...policy, commands: [...policy.commands, { kind: "test", path: "" }] })}>＋ {t("沙箱命令", "Sandbox command")}</button>
      <button type="button" disabled={!browser && !options?.capabilities.browser}
        onClick={() => update({ ...policy, browser: browser ? undefined : { path: "index.html", steps: [] } })}>
        {browser ? t("移除浏览器验收", "Remove browser") : t("＋ 浏览器验收", "+ Browser check")}</button></div>
    {options && !options.capabilities.commands && <p>{t("需要 Bun 和系统沙箱。", "Requires Bun and an OS sandbox.")}</p>}
    {options && !options.capabilities.browser && <p>{t("未找到 Chromium。", "Chromium not found.")}</p>}
    {browser && <>
      <label>{t("暂存 HTML 页面 · 离线加载并截图", "Staged HTML · offline with screenshot")}
        <input required value={browser.path} onChange={e => update({ ...policy, browser: { ...browser, path: e.target.value } })}/></label>
      {browser.steps.map((step, i) => {
        const set = (next: typeof step) => update({ ...policy, browser: { ...browser, steps: browser.steps.map((s, j) => i === j ? next : s) } });
        return <div key={i} className="ms-row">
          <select value={step.action} aria-label={t("操作", "Action")} onChange={e => set({ ...step, action: e.target.value as typeof step.action, value: "" })}>
            <option value="expect">{t("包含文字", "Contains")}</option><option value="visible">{t("可见", "Visible")}</option>
            <option value="click">{t("点击", "Click")}</option><option value="fill">{t("输入", "Fill")}</option>
          </select>
          <input placeholder="CSS · body" value={step.selector} required={step.action !== "expect"} onChange={e => set({ ...step, selector: e.target.value })}/>
          {["fill", "expect"].includes(step.action) && <input required value={step.value} placeholder={t("文字", "Text")} onChange={e => set({ ...step, value: e.target.value })}/>}
          <button type="button" onClick={() => update({ ...policy, browser: { ...browser, steps: browser.steps.filter((_, j) => j !== i) } })}>×</button>
        </div>;
      })}
      <button type="button" disabled={browser.steps.length >= 20} onClick={() => update({ ...policy, browser: { ...browser,
        steps: [...browser.steps, { action: "expect", selector: "", value: "" }] } })}>{t("＋ 添加操作或断言", "+ Action or assertion")}</button>
    </>}
    {draft.verification && <label className="ms-check"><input type="checkbox" checked={policy.mode === "auto"}
      onChange={e => update({ ...policy, mode: e.target.checked ? "auto" : "ask" })}/>{t("允许本任务每轮自动验证，取消勾选则逐轮批准", "Run automatically for this task. Otherwise ask each time.")}</label>}
  </details>;
}

export function Proof({ items }: { items: Mission["evidence"] }) {
  return <>{items.map((v, i) => <details key={i}>
    <summary><em data-kind={v.ok ? "passed" : "failed"}>{v.ok ? "✓" : "×"} {v.label}</em> · {v.duration} ms</summary>
    <pre>{v.output}</pre>
    {v.image && <img loading="lazy" style={{width:"100%"}} src={v.image} alt={v.label}/>}
  </details>)}</>;
}

export function Budget({ draft, change, models }: Pick<Form, "draft" | "change"> & { models: string[] }) {
  const t = useText();
  return <>
    {models.length > 0 && <label>{t("备用模型", "Fallback model")}
      <select value={draft.fallback ?? ""} onChange={e => change({ ...draft, fallback: e.target.value || undefined })}>
        <option value="">{t("不自动切换", "Off")}</option>
        {models.map(model => <option key={model} value={model}>{model}</option>)}
      </select></label>}
    <div className="ms-grid">
      <label>{t("全任务调用上限", "Total calls")}<input type="number" min={3} max={600} placeholder="600" value={draft.maxCalls ?? ""}
        onChange={e => change({ ...draft, maxCalls: Number(e.target.value) || undefined })}/></label>
      <label>{t("输入字符上限（含工具定义）", "Input characters incl. tools")}<input type="number" min={10000} max={50000000}
        placeholder={t("可选", "Optional")} value={draft.maxInput ?? ""} onChange={e => change({ ...draft, maxInput: Number(e.target.value) || undefined })}/></label>
    </div>
    <label>{t("每次请求的上下文字符上限", "Context characters per request")}
      <input type="number" min={32000} max={500000} value={draft.contextChars ?? ""} placeholder="180000"
        onChange={e => change({ ...draft, contextChars: Number(e.target.value) || undefined })}/></label>
    <label className="ms-check"><input type="checkbox" checked={!!draft.accessLibrary}
      onChange={e => change({ ...draft, accessLibrary: e.target.checked })}/>
      {t("允许通过 MCP 检索本机记忆和历史会话片段，发送给任务模型", "Allow MCP to send local memory and session excerpts to the model")}</label>
  </>;
}
export function Usage({ run }: { run: Mission }) {
  const t = useText();
  return <details><summary>{t("调用与预算", "Usage")} · {run.calls}/{run.request.maxCalls ?? 600} · {t("已压缩", "Compacted")} {run.compressed ?? 0}</summary>
    {run.usage?.map(u => <div className="ms-row" key={u.role + "/" + u.model}>
      <span>{u.role} · {u.model}</span><small>{u.calls} {t("次", "calls")} · {t("字符", "chars")} ↑ {u.input} ↓ {u.output}</small></div>)}
    <small>{t("按输入和返回的字符数统计，不含服务商额外计费项。", "Character counts exclude provider-specific charges.")}</small>
  </details>;
}

export function Team({ draft, change, devices }: Pick<Form, "draft" | "change"> & { devices: { id: string; name: string }[] }) {
  const t = useText();
  const peers = draft.peers ?? [];
  return <details><SettingTitle icon="users" active={draft.team || !!peers.length} info={draft.team ? t("已开启", "On") : ""}>{t("并行协作", "Team")}</SettingTitle>
    <label className="ms-check"><input type="checkbox" checked={!!draft.team} onChange={e => change({ ...draft, team: e.target.checked })}/>
      {t("按需委派 1–4 个本机成员，可在后台协作。各自认领文件，共用任务预算。", "Delegate to 1–4 local workers, including in the background. Each owns its files and shares the task budget.")}</label>
    <small>{t("仅发送下方填写的子任务。对端批准后独立执行，使用对端模型额度并返回最终答复。", "Only the assignment below is sent. The remote device approves and runs it with its own budget.")}</small>
    {peers.map((p, i) => <div key={i}>
      <div className="ms-row"><select value={p.device} required aria-label={t("协作设备", "Peer")}
        onChange={e => change({ ...draft, peers: peers.map((v, j) => i === j ? { ...p, device: e.target.value } : v) })}>
        {devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      </select>
      <button type="button" onClick={() => change({ ...draft, peers: peers.filter((_, j) => j !== i) })}>×</button></div>
      <textarea maxLength={2000} placeholder={t("远端子任务", "Assignment")} required rows={2} value={p.assignment}
        onChange={e => change({ ...draft, peers: peers.map((v, j) => i === j ? { ...p, assignment: e.target.value } : v) })}/>
    </div>)}
    <div className="ms-row"><button type="button" disabled={!devices.length || peers.length >= 3}
      onClick={() => change({ ...draft, peers: [...peers, { device: devices[0]!.id, assignment: "" }] })}>
      {devices.length ? t("＋ 添加远端成员", "+ Add device") : t("暂无开放派活的在线设备", "No available device")}</button></div>
  </details>;
}
type BoardProps = { run: Mission; busy: boolean; send: (id: string, text?: string, model?: string) => void };
function MemberMessage({ id, send, busy }: Pick<BoardProps, "send" | "busy"> & { id: string }) {
  const t = useText();
  const [note, write] = useState("");
  const [model, choose] = useState("");
  return <>
    <label>{t("仅向这位成员发送", "Message this worker")}<textarea rows={2} maxLength={2000} value={note} onChange={e => write(e.target.value)}/></label>
    <label>{t("下一步使用模型（选填）", "Model on next step (optional)")}<input maxLength={180} value={model} onChange={e => choose(e.target.value)}/></label>
    <div className="ms-row">
      <button disabled={busy || (!note.trim() && !model.trim())} onClick={() => { send(id, note.trim(), model.trim()); write(""); choose(""); }}>{t("发送给成员", "Send")}</button>
      <button disabled={busy} onClick={() => send(id)}>{t("停止该成员", "Stop worker")}</button>
    </div>
  </>;
}
export function Board({ run, busy, send, selected }: BoardProps & { selected: string }) {
  const t = useText();
  if (!run.board?.length) return null;
  const name = (id: string) => run.board.find(m => m.id === id)?.job ??
    (id === "user" ? t("我", "Me") : id === "lead" ? t("主控", "Lead") : t("全组", "Group"));
  return <section>
    {run.board.map(m => <details key={m.id} open={selected === m.id}>
      <summary><em data-kind={m.state === "done" ? "passed" : m.state === "blocked" ? "failed" : "running"}>
        {{ waiting: t("等待", "Pending"), working: t("执行中", "Working"), done: t("完成", "Done"), blocked: t("受阻", "Blocked") }[m.state]}
      </em> · {m.device || [m.path, ...m.additionalPaths ?? []].filter(Boolean).join(", ") || t("只读调查", "Research")} · {m.job}</summary>
      <p className="ms-plain">{m.result || "…"}</p>
      {m.model && <small>{m.model}</small>}
      {m.heartbeat && m.state === "working" && Date.now() - m.heartbeat > 90000 &&
        <p>{t("已超过 90 秒没有新进度", "No updates in 90 seconds")}</p>}
      {m.group && m.state === "working" && <MemberMessage id={m.id} send={send} busy={busy}/>}
    </details>)}
    {!!run.posts?.length && <details><summary>{t("协作消息", "Team messages")} · {run.posts.length}</summary>
      {run.posts.map(p => <div key={p.seq}>
        <small>{new Date(p.at).toLocaleTimeString()} · {name(p.from)} → {name(p.to)}</small>
        <p className="ms-plain">{p.message}</p>
      </div>)}
    </details>}
  </section>;
}

export function Goal({ draft, change }: Pick<Form, "draft" | "change">) {
  const t = useText();
  const { client } = useDaemon();
  const [tasks, load] = useState<TaskBoard["tasks"]>([]);
  const [error, report] = useState("");
  const goal = draft.goal;
  return <details onToggle={e => {
    if (e.currentTarget.open) void client.taskBoard().then(board => {
      load(board.tasks.filter(task => task.status === "queued"));
      report("");
    }).catch(e => report(String(e)));
  }}>
    <SettingTitle icon="clock" active={!!goal || !!draft.todo} info={goal ? t("已开启", "On") : ""}>{t("持续目标与 TODO", "Goal and TODO")}</SettingTitle>
    <label>{t("关联待处理 TODO", "Link a queued TODO")}
      <select value={draft.todo?.id ?? ""} onChange={e => {
        const target = tasks.find(v => v.id === e.target.value);
        if (!target) { change({ ...draft, todo: undefined }); return; }
        change({ ...draft, todo: { id: target.id, title: target.title, updatedAt: target.updatedAt },
          brief: draft.brief || [target.title, target.description].join("\n").slice(0, 12000) });
      }}>
        <option value="">{t("不关联", "None")}</option>
        {tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
      </select>
    </label>
    {error && <small>{error}</small>}
    <small>{t("验收通过后可手动标记完成。不会自动启动原 TODO 或切换项目。", "Mark as done after approval. This does not launch the TODO or switch projects.")}</small>
    <label className="ms-check"><input type="checkbox" checked={!!goal} onChange={e => change({ ...draft, goal: e.target.checked ?
      { condition: "", intervalMinutes: 30, maxRounds: 5, expiresHours: 24 } : undefined })}/>
      {t("持续检查目标，达到条件后停止", "Repeat until a condition holds")}</label>
    {goal && <>
      <textarea required rows={2} value={goal.condition} maxLength={1000} placeholder={t("例如，全部测试通过且不再出现旧版提示", "Describe the observable stop condition")}
        onChange={e => change({ ...draft, goal: { ...goal, condition: e.target.value } })}/>
      <div className="ms-grid">
        {([["intervalMinutes", t("间隔（分钟）", "Minutes"), 1440], ["maxRounds", t("最多轮数", "Rounds"), 100],
          ["expiresHours", t("到期时间（小时）", "Hours to expiry"), 168]] as const).map(([key, label, max]) =>
          <label key={key}>{label}<input required type="number" min={1} max={max} value={goal[key] || ""}
            onChange={e => change({ ...draft, goal: { ...goal, [key]: Number(e.target.value) } })}/></label>)}
      </div>
      <small>{t("每次通过阶段验收后独立判断目标。守护进程会在重启后恢复等待中的检查，直到到期或耗尽预算。", "After stage approval, reassess the goal. Pending checks survive restart, within expiry and budget.")}</small>
    </>}
  </details>;
}
export function GoalProgress({ run, finish, busy }: { run: Mission; finish: () => void; busy: boolean }) {
  const t = useText();
  return <>
    {run.request.todo && <div className="ms-row"><span>TODO · {run.request.todo.title}</span>
      {run.todoDone ? "✓" : run.status === "passed" && (!run.project || !run.files.length || run.applied) &&
        <button disabled={busy} onClick={finish}>{t("标记 TODO 完成", "Complete TODO")}</button>}</div>}
    {run.request.goal && <section className="ms-card"><b>{run.request.goal.condition}</b>
      <p>{run.rounds.length}/{run.request.goal.maxRounds} · {run.request.goal.intervalMinutes} min
        {run.expiresAt && " · " + t("到期 ", "Expires ") + new Date(run.expiresAt).toLocaleString()}
        {run.nextAt && " · " + t("下次 ", "Next ") + new Date(run.nextAt).toLocaleString()}</p>
      {run.rounds.map((v, i) => <div key={i}>{v.reached ? "✓" : "↻"} {v.reason}</div>)}
    </section>}
  </>;
}

export function FileSkillAccess({ draft, change, options }: Form) {
  const t = useText();
  if (!options?.capabilities.skillFiles || draft.mobile) return null;
  return <>
    {(["project", "personal"] as const).map(scope => <label key={scope} className="ms-check">
      <input type="checkbox" disabled={scope === "project" && !draft.projectId} checked={!!draft.skillSources?.includes(scope)}
        onChange={e => change({ ...draft, skillSources: e.target.checked ? [...draft.skillSources ?? [], scope] :
          draft.skillSources?.filter(s => s !== scope) })}/>
      {scope === "project" ? t("按需读取项目技能", "Use project skills") : t("按需读取个人技能", "Use personal skills")}
    </label>)}
    <small>{t("在所选目录下查找 .agents、.claude 和 .codex 的 skills 文件夹。选中的技能说明会发给模型，此任务仅供本机使用。", "Search skills under .agents, .claude and .codex. Selected instructions go to the model. Local tasks only.")}</small>
  </>;
}

export function SkillPicker({ draft, change, options }: Form) {
  const t = useText();
  const skills = options?.skills?.filter(s => s.projectId === draft.projectId) ?? [];
  const ids = draft.skillIds ?? [];
  return <details><SettingTitle icon="sparkles" active={!!ids.length || draft.matchSkills || !!draft.learning}
    info={ids.length ? ids.length : draft.matchSkills ? t("自动匹配", "Auto") : ""}>{t("复用技能", "Saved skills")}</SettingTitle>
    <label className="ms-check"><input type="checkbox" checked={!!draft.matchSkills}
      onChange={e => change({ ...draft, matchSkills: e.target.checked })}/>
      {t("自动匹配当前工作区的已批准技能，最多 3 项", "Match up to three approved skills in this workspace")}</label>
    <FileSkillAccess draft={draft} change={change} options={options}/>
    {!skills.length && <small>{t("在通过验收的任务中审阅并保存技能。", "Review and save skills from successful tasks.")}</small>}
    {skills.map(s => <div key={s.id}>
      <label className="ms-check"><input type="checkbox" checked={ids.includes(s.id)}
        disabled={ids.length >= 3 && !ids.includes(s.id)}
        onChange={e => change({ ...draft, skillIds: e.target.checked ? [...ids, s.id] : ids.filter(id => id !== s.id),
          learning: !e.target.checked && draft.learning?.target === s.id ? undefined : draft.learning })}/>
        {s.name} · v{s.revision}</label><small>{s.description}</small>
    </div>)}
    <label>{t("验收后的后台学习", "Learn after acceptance")}
      <select value={draft.learning?.mode ?? ""} onChange={e => change({ ...draft, learning: e.target.value ?
        { ...draft.learning, mode: e.target.value as "review" | "auto" } : undefined })}>
        <option value="">{t("仅生成流程草稿", "Draft from stages")}</option>
        <option value="review">{t("模型提炼后由我确认", "Model draft for review")}</option>
        <option value="auto">{t("授权自动保存可复用技能", "Automatically save reusable skills")}</option>
      </select>
    </label>
    {draft.learning && <>
      <label>{t("学习目标", "Learning target")}
        <select value={draft.learning.target ?? ""} onChange={e => change({ ...draft,
          learning: { mode: draft.learning!.mode, target: e.target.value || undefined } })}>
          <option value="">{t("创建新技能", "New skill")}</option>
          {skills.filter(s => ids.includes(s.id)).map(s => <option key={s.id} value={s.id}>{t("改进 ", "Improve ")}{s.name} · v{s.revision}</option>)}
        </select>
      </label>
      <small>{t("会使用本任务的模型预算。只有已选技能可作为更新目标，可在原任务恢复旧版本。", "Uses the task budget. Only selected skills can be updated. Restore a previous version in its source task.")}</small>
    </>}
  </details>;
}

type Skill = NonNullable<Mission["skill"]>;
export function SkillDraft({ skill, save, disable, busy, run, upgrade, restore }: {
  run: Mission; upgrade: (value: Pick<Skill, "name" | "description" | "procedure">) => void; restore: () => void;
  skill: Skill; save: (value: Pick<Skill, "name" | "description" | "procedure">) => void; disable: () => void; busy: boolean;
}) {
  const t = useText();
  const [name, setName] = useState(skill.name);
  const [description, describe] = useState(skill.description);
  const [procedure, edit] = useState(skill.procedure);
  const content = { name, description, procedure };
  return <details><summary>{skill.enabled ? t("已保存技能", "Saved skill") + " · v" + skill.revision :
    skill.revision ? t("已停用技能", "Disabled skill") : t("从成功任务提炼技能", "Extract skill")}</summary>
    <small>{t("按通过的阶段、验收记录和返工反馈生成。请去除特定项目信息。保存后可在同一工作区复用，不会授予执行权限。", "Derived from successful stages, checks and retries. Remove project details. Skills never grant permissions.")}</small>
    {run.learningNote && <p>{run.learningNote}</p>}
    {run.upgraded && <p>{t("已改进原技能", "Updated original skill")} · v{run.upgraded}</p>}
    <fieldset disabled={busy}>
      <label>{t("名称", "Name")}<input maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>
      <label>{t("适用场景", "When to use")}<textarea maxLength={600} value={description} onChange={e => describe(e.target.value)}/></label>
      <label>{t("步骤与检查", "Procedure")}<textarea rows={7} maxLength={6000} value={procedure} onChange={e => edit(e.target.value)}/></label>
      <div className="ms-row"><button disabled={!name.trim() || !description.trim() || !procedure.trim()} onClick={() => save(content)}>
        {t("批准并保存技能", "Approve skill")}</button>
        {run.request.learning?.target && !run.upgraded && <button onClick={() => upgrade(content)}>{t("确认更新原技能", "Update original")}</button>}
        {run.previousSkill && <button onClick={restore}>{t("恢复上一版", "Restore previous")}</button>}
        {skill.enabled && <button onClick={disable}>{t("停用", "Disable")}</button>}
        <button onClick={() => {
          const body = "---\nname: ub-" + skill.id + "\ndescription: " + JSON.stringify(description) + "\n---\n\n# " + name + "\n\n" + procedure + "\n";
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([body], { type: "text/markdown" }));
          a.download = "SKILL.md"; a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        }}>{t("导出 SKILL.md", "Export SKILL.md")}</button>
      </div>
    </fieldset>
  </details>;
}
