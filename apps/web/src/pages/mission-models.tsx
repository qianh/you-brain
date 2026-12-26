import { useEffect, useRef, useState } from "react";
import type { MissionChoice, MissionProvider, ModelCommand, ModelMenu } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { Icon } from "../components/icons.js";
import { prefs } from "../lib/prefs.js";
import "./missions.css";
import "./mission-models.css";

const lastKey = "you-brain.missions.model";
const itemKey = (id: string, model: string) => JSON.stringify([id, model]);
function read<T>(key: string, fallback: T): T {
  try { return JSON.parse(prefs.getItem(key) || "null") ?? fallback; } catch { return fallback; }
}
function save(key: string, value: unknown) {
  try { prefs.setItem(key, JSON.stringify(value)); } catch { /* Selection still applies in this window. */ }
}
export function rememberModel(choice: MissionChoice) { save(lastKey, choice); }
export function lastModel(): MissionChoice | undefined { return read(lastKey, undefined); }
export function available(providers: MissionProvider[], choice?: MissionChoice) {
  return !!choice && providers.some(p => p.enabled && p.id === choice.profile && p.models.includes(choice.model) && !p.hidden.includes(choice.model));
}
export function modelName(profile: MissionProvider | undefined, model: string | undefined, fallback: string) {
  return model || profile?.name.replace(/（本机订阅）$/u, "") || fallback;
}

export function ModelSheet({ choice, change, close, update, task, initialManage = false }: {
  choice?: MissionChoice | undefined;
  change: (choice: MissionChoice) => void;
  close: () => void;
  update: (options: MissionProvider[]) => void;
  task: boolean;
  initialManage?: boolean;
}) {
  const { client, language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const ref = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<ModelMenu>();
  const [query, setQuery] = useState("");
  const [manage, settings] = useState(initialManage);
  const [adding, add] = useState(false);
  const [busy, pending] = useState(false);
  const [notice, inform] = useState("");
  const [error, report] = useState("");
  const [kind, type] = useState("openai");
  const [selected, select] = useState(choice);
  const providers = menu?.providers ?? [];
  const selectedProvider = providers.find(p => p.id === selected?.profile);
  const preset = menu?.types.find(p => p.provider === kind);
  const match = query.trim().toLowerCase();
  const visible = providers.filter(p => p.enabled).sort((a, b) => a.name.localeCompare(b.name)).map(p => ({ ...p, models: p.models.filter(m =>
    !p.hidden.includes(m) && (p.name + " " + m).toLowerCase().includes(match)) })).filter(p => p.models.length);
  const favorite = visible.flatMap(p => p.models.filter(m => p.favorites?.includes(m)).map(m => ({ p, m })));
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    search.current?.focus();
    let dead = false;
    void client.missionModels({ action: "list" }).then(result => {
      if (!dead) setMenu(result);
    }).catch(e => { if (!dead) report(String(e)); });
    return () => { dead = true; node.close(); };
  }, [client]);

  async function send(cmd: ModelCommand) {
    if (busy) return;
    report(""); inform(""); pending(true);
    try {
      const result = await client.missionModels(cmd);
      setMenu(result);
      update(result.providers);
      inform(result.message ?? "");
      if (cmd.action === "add") add(false);
    } catch (e) { report(e instanceof Error ? e.message : String(e)); }
    finally { pending(false); }
  }
  const edit = (p: MissionProvider, patch: Partial<Pick<MissionProvider, "models" | "hidden" | "enabled">>) =>
    void send({ action: "change", id: p.id, models: p.models, enabled: p.enabled, hidden: p.hidden, ...patch });
  const option = (p: MissionProvider, m: string) => {
    const key = itemKey(p.id, m);
    const checked = selected?.profile === p.id && selected.model === m;
    const pinned = !!p.favorites?.includes(m);
    return <div className="mp-row" key={key} data-picked={checked}>
      <button type="button" aria-pressed={checked} disabled={busy} onClick={() => {
        const value = checked ? selected : { profile: p.id, model: m };
        if (p.provider === "codex-cli") select(value);
        else change(value);
      }}>
        <span>{modelName(p, m, p.name)}{!m && <small>{t("自动", "Auto")}</small>}</span>
        {checked && <Icon name="check" size={16}/>}
      </button>
      <button type="button" title={pinned ? t("取消收藏", "Unfavorite") : t("收藏", "Favorite")} aria-pressed={pinned}
        disabled={busy} onClick={() => void send({ action: "favorite", id: p.id, model: m, starred: !pinned })}>
        {pinned ? "★" : "☆"}
      </button>
    </div>;
  };
  const back = () => { if (adding) add(false); else settings(false); report(""); inform(""); };
  return <dialog className="mp-dialog" ref={ref} aria-label={t("选择模型", "Select model")}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}
    onClick={e => { if (e.target === ref.current && !busy) close(); }}>
    <div className="mp-body">
      <header>
        {manage && <button type="button" disabled={busy} onClick={back} aria-label={t("返回", "Back")}><Icon name="chevron-left"/></button>}
        <strong>{adding ? t("添加服务商", "Add provider") : manage ? t("模型与服务商", "Models & providers") : t("选择模型", "Select model")}</strong>
        <button type="button" disabled={busy} aria-label={t("关闭", "Close")} onClick={close}><Icon name="x"/></button>
      </header>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!manage && <label className="ub-search"><Icon name="search" size={16}/><input type="search" ref={search}
        placeholder={t("搜索模型或服务商", "Search models or providers")} value={query} onChange={e => setQuery(e.target.value)}/></label>}
      <div className="mp-scroll">
        {!menu && !error && <small>{t("正在读取模型…", "Loading models…")}</small>}
        {!manage ? <>
          {favorite.length > 0 && <section><h4>{t("收藏", "Favorites")}</h4>{favorite.map(({ p, m }) => option(p, m))}</section>}
          {visible.map(p => <section key={p.id}><h4>{p.name}</h4>{p.models.map(m => option(p, m))}</section>)}
          {menu && !visible.length && <p>{match ? t("没有匹配的模型", "No matching models") : t("请先添加或启用一个模型。", "Add or enable a model first.")}</p>}
        </> : adding ? <form className="mp-add" onSubmit={e => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const value = (k: string) => String(form.get(k) || "").trim();
          void send({ action: "add", provider: kind, name: value("name"), baseUrl: value("url"), apiKey: value("secret"),
            models: value("model") ? [value("model")] : [] });
        }}>
          <label>{t("服务类型", "Provider type")}<select value={kind} onChange={e => type(e.target.value)}>
            {menu?.types.map(p => <option key={p.provider} value={p.provider}>{p.label}</option>)}
          </select></label>
          <div key={kind}>
            <label>{t("显示名称", "Name")}<input name="name" required maxLength={64} defaultValue={preset?.label}/></label>
            <label>{t("服务地址", "Base URL")}<input type="url" name="url" required defaultValue={preset?.baseUrl} placeholder="https://…/v1"/></label>
            <label>API Key<input name="secret" type="password" autoComplete="new-password" required={!!preset?.needsKey} maxLength={8192}/></label>
            <label>{t("模型 ID（可选）", "Model ID (optional)")}<input name="model" maxLength={180} placeholder={preset?.defaultModel || t("保存时获取模型列表", "Fetch models on save")}/></label>
          </div>
          <small>{t("凭据仅保存在本机。可为同一服务添加多个账号。", "Credentials stay on this computer. You can add multiple accounts.")}</small>
          <button className="ms-primary" disabled={busy}>{busy ? t("正在连接…", "Connecting…") : t("保存并获取模型", "Save and fetch models")}</button>
        </form> : <>
          <p>{t("管理此设备的自主任务模型。本机命令行助手沿用各自的登录。", "Manage agent models on this device. Local CLIs use their own sign-ins.")}</p>
          <label>{t("工具模型", "Tool model")}
            <select value={menu?.toolModel ? itemKey(menu.toolModel.profile, menu.toolModel.model) : ""}
              disabled={busy || !menu} onChange={e => {
                const [profile, model] = JSON.parse(e.target.value || "[]");
                void send({ action: "toolModel", choice: profile ? { profile, model } : null });
              }}>
              <option value="">{t("自动 · 跟随当前会话", "Auto · use chat model")}</option>
              {menu?.toolModel && !available(providers, menu.toolModel) &&
                <option disabled value={itemKey(menu.toolModel.profile, menu.toolModel.model)}>{t("当前模型不可用", "Unavailable")}</option>}
              {providers.filter(p => p.enabled).map(p => <optgroup key={p.id} label={p.name}>
                {p.models.filter(m => !p.hidden.includes(m)).map(m =>
                  <option key={m} value={itemKey(p.id, m)}>{p.name} · {m || t("自动", "Auto")}</option>)}
              </optgroup>)}
            </select>
          </label>
          <small>{t("优化提示词时仅发送输入框中的文字。任务仍使用会话模型。", "Prompt editing sends only your draft. Tasks use the chat model.")}</small>
          {providers.map(p => <details key={p.id}>
            <summary>{p.name}<small>{p.enabled ? p.models.filter(m => !p.hidden.includes(m)).length : t("已停用", "Disabled")}</small></summary>
            <div className="mp-buttons">
              <label className="ms-check"><input type="checkbox" checked={p.enabled} disabled={busy} onChange={e => edit(p,{enabled:e.target.checked})}/>{t("启用", "Enabled")}</label>
              <button type="button" disabled={busy} onClick={() => void send({ action: "refresh", id: p.id })}><Icon name="refresh" size={14}/>{t("刷新列表", "Refresh")}</button>
            </div>
            {p.models.map(m => <div key={m} className="mp-buttons">
              <label className="ms-check"><input type="checkbox" disabled={busy} checked={!p.hidden.includes(m)}
                onChange={e => edit(p, { hidden:e.target.checked ? p.hidden.filter(x=>x!==m) : [...p.hidden, m] })}/>{m || t("自动选择", "Auto")}</label>
              <button type="button" disabled={busy || !p.enabled || p.hidden.includes(m)}
                onClick={() => void send({ action: "test", choice: {profile:p.id,model:m} })}>{t("测试连接", "Test")}</button>
            </div>)}
            <form className="mp-buttons" onSubmit={e => {
              e.preventDefault();
              const input = e.currentTarget.elements.namedItem("model") as HTMLInputElement;
              if (input.value.trim()) edit(p, { models:[...p.models, input.value.trim()] });
              input.value="";
            }}>
              <input name="model" maxLength={180} placeholder={t("输入模型 ID", "Model ID")}/>
              <button disabled={busy}>{t("添加", "Add")}</button>
            </form>
          </details>)}
        </>}
      </div>
      {!manage && selectedProvider?.provider === "codex-cli" && selected && <div className="mp-effort">
        {t("推理强度", "Reasoning")}
        <select aria-label={t("推理强度", "Reasoning")} value={selected.effort ?? ""} onChange={e => {
          const { effort: _, ...rest } = selected;
          select(e.target.value ? { ...rest, effort:e.target.value as "low" | "medium" | "high" } : rest);
        }}>
          <option value="">{t("自动", "Auto")}</option><option value="low">{t("低", "Low")}</option>
          <option value="medium">{t("中", "Medium")}</option><option value="high">{t("高", "High")}</option>
        </select>
      </div>}
      <footer>
        {!manage ? <>
          <button type="button" onClick={() => {settings(true); inform("");}}><Icon name="settings" size={15}/>{t("管理服务商", "Providers")}</button>
          <button type="button" className="ms-primary" disabled={busy || !available(providers, selected)}
            onClick={() => { if (selected) change(selected); }}>{task ? t("在此会话使用", "Use in chat") : t("使用模型", "Use model")}</button>
        </> : !adding && <>
          <button type="button" onClick={back} disabled={busy}>{t("返回列表", "Back")}</button>
          <button type="button" className="ms-primary" disabled={busy || !menu} onClick={() => add(true)}><Icon name="plus" size={14}/>{t("添加服务商", "Add provider")}</button>
        </>}
      </footer>
    </div>
  </dialog>;
}
