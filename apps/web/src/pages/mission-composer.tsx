// Alma Agent's first and subsequent composers share the same card.
// Ported from hds_worktree.go, hdc_composer.go and composer_expand.go.
// MIT © 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { MissionChoice, MissionOptions } from "@you-brain/core/http/types.js";
import { Icon } from "../components/icons.js";
import { usePageActive } from "../page-active.js";
import { useDaemon } from "../daemon-context.js";
import { Attachment } from "./mission-attachments.js";
import { maxFiles, type Editor } from "./mission-drafts.js";
import { outMention, useWorkspaceMentions } from "./mission-workspace.js";
import { routedHere } from "./mission-split.js";
import { SendDialog, type SetSend } from "./mission-schedule.js";
import { modelName } from "./mission-models.js";

export interface Shortcut { name: string; description: string; run: () => void }

export function matchCommands(text: string, actions: Shortcut[], files: string[]) {
  const query = text.match(/^\/([^\s/]*)$/u);
  const mention = text.match(/(?:^|\s)@([^\s]*)$/u);
  const search = (query?.[1] ?? mention?.[1] ?? "").toLowerCase();
  if (query) return actions.filter(x => (x.name + " " + x.description).toLowerCase().includes(search));
  if (mention) return files.filter(f => f.toLowerCase().includes(search)).map(name => ({ name, description: "", run: undefined }));
  return [];
}

export function ModelControl({ options, choice, value, change, manage, disabled }: {
  options: MissionOptions | undefined; choice: MissionChoice | undefined; value: string;
  change: (next: MissionChoice) => void; manage: () => void; disabled: boolean;
}) {
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const ref = useRef<HTMLDivElement>(null);
  const [open, show] = useState(false);
  const [query, setQuery] = useState("");
  const providers = options?.providers?.filter(p => p.enabled) ?? [];
  const selected = providers.find(p => p.id === choice?.profile);
  const models = providers.flatMap(p => p.models.filter(m => !p.hidden.includes(m) &&
    (p.name + " " + m).toLowerCase().includes(query.trim().toLowerCase())).map(m => ({ p, m })));
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) show(false); };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  return <>
    <div ref={ref} className="ms-model-pick" onKeyDown={e => { if (e.key === "Escape") show(false); }}>
      <button type="button" title={value} className="ms-model" aria-label={t("选择模型", "Select model")}
        onClick={() => { setQuery(""); show(!open); }} aria-expanded={open} disabled={disabled}>
        <span>{value}</span><Icon name="chevron-down" size={11}/>
      </button>
      {open && <div className="ms-pop ms-model-pop">
        <label className="ub-search"><Icon name="search" size={13}/>
          <input autoFocus type="search" placeholder={t("搜索模型", "Search models")} value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && models[0]) {
              e.preventDefault(); show(false); change({ profile: models[0].p.id, model: models[0].m });
            } }}/>
        </label>
        <div>
          {models.map(({ p, m }, i) => <section key={JSON.stringify([p.id, m])}>
            {models[i - 1]?.p !== p && <small>{p.name}</small>}
            <button type="button" disabled={disabled} onClick={() => {
              show(false);
              change({ profile: p.id, model: m, ...(p.provider === "codex-cli" && choice?.effort ? { effort: choice.effort } : {}) });
            }}>
              <span>{modelName(p, m, p.name)}</span>
              {p.favorites?.includes(m) && <Icon name="star" size={12}/>}
              {p.id === choice?.profile && choice.model === m && <Icon name="check" size={13}/>}
            </button>
          </section>)}
          {!models.length && <small>{t("没有匹配的模型", "No matching models")}</small>}
        </div>
        <button type="button" onClick={() => { show(false); manage(); }}><Icon name="settings" size={13}/>{t("模型与服务商", "Models and providers")}</button>
      </div>}
    </div>
    {choice && selected?.provider === "codex-cli" && <label className="ms-pick">
      <select aria-label={t("思考强度", "Thinking effort")} disabled={disabled} value={choice.effort ?? ""}
        onChange={e => change({ ...choice, effort: (e.target.value || undefined) as MissionChoice["effort"] })}>
        <option value="">{t("默认", "Default")}</option><option value="low">{t("低", "Low")}</option>
        <option value="medium">{t("中", "Medium")}</option><option value="high">{t("高", "High")}</option>
      </select><Icon name="chevron-down" size={11}/>
    </label>}
  </>;
}

export function MissionComposer({ editor, reference, supports, busy, disabled, start, placeholder, send, onSend, tools,
  actions, files = [], edit, improve, improved, schedule, projectId }: {
  projectId?: string | undefined;
  schedule?: SetSend | undefined;
  editor: Editor; reference: RefObject<HTMLTextAreaElement | null>; supports: boolean; busy: boolean;
  disabled: boolean; start?: boolean; placeholder: string; send: string; onSend: () => void;
  tools: React.ReactNode; actions: Shortcut[]; files?: string[]; edit?: () => void;
  improve?: () => void; improved?: boolean;
}) {
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const [scheduled, showSchedule] = useState(false);
  const [expanded, expand] = useState(false);
  const [dragging, drag] = useState(false);
  const [closed, close] = useState("");
  const [selected, select] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menu = useId();
  const active = usePageActive();
  const limit = start ? 12000 : 3000;
  const warning = t("此设备版本不支持附件，请更新该设备的 U-Brain。", "Update U-Brain on this host to attach files.");
  const canSend = !disabled && !busy && !editor.warning && editor.filled && editor.ready && editor.message.length <= limit && (supports || !editor.files.length);
  const mentions = useWorkspaceMentions(closed === editor.text || busy || disabled ? undefined : projectId, editor.text);
  const commands = closed === editor.text ? [] : matchCommands(editor.text, actions, [...new Set([...files, ...mentions.files])]);
  const at = selected < commands.length ? selected : 0;
  const focus = () => requestAnimationFrame(() => reference.current?.focus());
  const write = (value: string) => { close(""); select(0); edit?.(); editor.write(value); };
  const pick = (i: number) => {
    const cmd = commands[i];
    if (!cmd) return;
    if (cmd.run) { write(""); cmd.run(); }
    else {
      const prefix = editor.text.replace(/@[^\s]*$/u, "");
      const next = outMention(prefix, cmd.name);
      write(cmd.name.endsWith("/") && !/\s/.test(cmd.name) ? next.trimEnd() : next);
      focus();
    }
  };
  useEffect(() => {
    if (commands.length) list.current?.children[at]?.scrollIntoView({ block: "nearest" });
  }, [at, commands.length]);
  function attach(sources: File[]) {
    if (busy) return;
    if (supports) editor.add(sources);
    else editor.warn(warning);
    focus();
  }
  // hdc_typefocus.go redirects stray typing and pastes after a click
  // on the transcript. Do not intercept another pane or a settings field.
  useEffect(() => {
    const field = reference.current;
    const pane = field?.closest("main");
    if (!active || !field || !pane || busy) return;
    const stray = (e: Event) => {
      const target = e.target;
      return target instanceof Element && routedHere(pane, target) && (target === document.body || pane.contains(target)) &&
        !target.closest("input,textarea,select,[contenteditable],dialog,.ms-pop") &&
        !document.querySelector("dialog[open]") && !!field.getClientRects().length &&
        !pane.querySelector("#ms-advanced:not([hidden])");
    };
    const append = (value: string) => {
      const next = editor.read().text + value;
      if (next.length > limit) { editor.warn(t("文字过长，请缩短后重试", "This message is too long")); return; }
      write(next);
      focus();
    };
    const key = (e: KeyboardEvent) => {
      if (!stray(e) || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing ||
        e.key.length !== 1 || !e.key.trim()) return;
      e.preventDefault(); append(e.key);
    };
    const paste = (e: ClipboardEvent) => {
      if (!stray(e) || e.defaultPrevented || !e.clipboardData) return;
      if (e.clipboardData.files.length) { e.preventDefault(); attach(Array.from(e.clipboardData.files)); }
      else if (e.clipboardData.getData("text/plain")) { e.preventDefault(); append(e.clipboardData.getData("text/plain")); }
    };
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.files.length) return;
      e.preventDefault();
      if (!pane.querySelector("#ms-advanced:not([hidden])") && !pane.querySelector("dialog[open]")) attach(Array.from(e.dataTransfer.files));
    };
    document.addEventListener("keydown", key);
    document.addEventListener("paste", paste);
    pane.addEventListener("dragover", over);
    pane.addEventListener("drop", drop);
    return () => {
      document.removeEventListener("keydown", key); document.removeEventListener("paste", paste);
      pane.removeEventListener("dragover", over); pane.removeEventListener("drop", drop);
    };
  }, [active, busy, editor.read, supports, reference, limit, language]);
  return <div className="ms-editor" onDragOver={e => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault(); e.dataTransfer.dropEffect = busy ? "none" : "copy"; drag(!busy);
  }} onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) drag(false); }} onDrop={e => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault(); drag(false);
  }}>
    <div className="ms-upload-errors">
      {editor.files.map(f => f.error && <div role="alert" key={f.attachment.id}>{f.attachment.name} · {f.error}
      <button type="button" disabled={busy || !supports} onClick={() => editor.add([f.source], f.attachment.id)}>{t("重试", "Retry")}</button></div>)}
      {editor.warning && <div role="alert">{editor.warning}<button type="button" aria-label={t("忽略提示", "Dismiss warning")} onClick={() => editor.warn("")}><Icon name="x" size={12}/></button></div>}
      {editor.message.length > limit && <div role="alert">{t("正文和引用超过字数限制", "Message with quotes exceeds the limit")} · {editor.message.length}/{limit}</div>}
    </div>
    <div className="ms-composer" data-expanded={expanded} data-dragging={dragging}>
      {commands.length > 0 && <div className="ms-pop ms-commands" id={menu} ref={list} role="listbox">
        {commands.map((cmd, i) => <button key={i} id={menu + i} type="button" role="option" aria-selected={i === at} disabled={busy}
          onMouseMove={() => select(i)} onMouseDown={e => e.preventDefault()} onClick={() => pick(i)}>
          <Icon name={cmd.run ? "command" : "file"} size={14}/>
          <span>{cmd.run ? "/" : "@"}{cmd.name}{cmd.description && <small>{cmd.description}</small>}</span>
        </button>)}
      </div>}
      <div className="ms-quote-list">{editor.citations.map((q, i) => <div className="ms-quote" key={i}><Icon name="quote" size={13}/><span title={q}>{q}</span>
        <button type="button" disabled={busy} aria-label={t("取消引用", "Remove quote")} onClick={() => editor.dropQuote(i)}><Icon name="x" size={12}/></button></div>)}</div>
      {!!editor.files.length && <div className="ms-attachments">
        {editor.files.map(({ attachment, source, offset }) => <Attachment key={attachment.id}
          item={attachment} progress={offset / source.size} local={source} editor={editor} disabled={busy} remove={() => editor.remove(attachment.id)}/>)}
      </div>}
      <div className="ms-field">
        <textarea ref={reference} rows={1} aria-label={start ? t("任务目标", "Goal") : placeholder} value={editor.text}
          aria-controls={commands.length ? menu : undefined} aria-activedescendant={commands.length ? menu + at : undefined}
          disabled={busy} maxLength={limit} placeholder={placeholder} onChange={e => write(e.target.value)}
          onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); attach(Array.from(e.clipboardData.files)); } }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (!commands.length && mentions.loading && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); return; }
            if (commands.length) {
              const next = e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey) || (e.ctrlKey && e.key === "n");
              if (next || e.key === "ArrowUp" || e.key === "Tab" || (e.ctrlKey && e.key === "p")) {
                e.preventDefault(); select((at + (next ? 1 : -1) + commands.length) % commands.length); return;
              }
              if (e.key === "Escape") { e.preventDefault(); close(editor.text); return; }
              if (e.key === "Enter") { e.preventDefault(); pick(at); return; }
            }
            if (expanded && e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
              const { value, selectionStart: start, selectionEnd: end } = e.currentTarget;
              const list = value.slice(0, start).match(/(?:^|\n)([ \t]*)([-+*]|(\d+)\.)([ \t]+)([^\n]*)$/u);
              if (list && start === end) {
                e.preventDefault();
                const prefix = list[3] ? (Number(list[3]) + 1) + "." : list[2];
                const before = list[5]?.trim() ? value.slice(0, start) + "\n" + list[1] + prefix + " " :
                  value.slice(0, start - list[0].length + Number(list[0].startsWith("\n")));
                write(before + value.slice(end));
                requestAnimationFrame(() => reference.current?.setSelectionRange(before.length, before.length));
                return;
              }
            }
            if (expanded && e.key === "Escape") { e.preventDefault(); expand(false); }
            if (e.key === "Enter" && !e.shiftKey && !e.altKey && (!expanded || e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              if (canSend && !e.repeat) {
                if (start) e.currentTarget.form?.requestSubmit();
                else onSend();
              }
            }
          }}/>
        <button type="button" title={expanded ? t("收起", "Collapse") : t("展开", "Expand")}
          aria-expanded={expanded} onClick={() => { expand(!expanded); focus(); }}><Icon name={expanded ? "chevron-down" : "maximize"} size={13}/></button>
      </div>
      <div className="ms-toolbar">
        <input type="file" hidden multiple ref={picker} onChange={e => { attach(Array.from(e.target.files ?? [])); e.target.value = ""; }}/>
        <button type="button" aria-label={t("添加附件", "Attach files")} title={supports ? t("添加图片、视频或文件", "Attach images, videos or files") : warning}
          disabled={busy || editor.files.length >= maxFiles} onClick={() => supports ? picker.current?.click() : editor.warn(warning)}>
          <Icon name="paperclip" size={13}/>
        </button>
        {schedule && <button type="button" disabled={!canSend} aria-label={t("定时发送", "Schedule a send")}
          title={t("定时发送…", "Schedule a send…")} onClick={() => showSchedule(true)}><Icon name="clock" size={13}/></button>}
        {tools}
        <div className="ms-spacer"/>
        {improve && !!editor.text.trim() && !improved && <button type="button" disabled={busy} onClick={improve}
          title={t("优化提示词", "Improve prompt")}><Icon name="sparkles" size={13}/></button>}
        <button type={start ? "submit" : "button"} className="ms-send" aria-label={send}
          title={send + (expanded ? " · ⌘ Enter" : " · Enter")} disabled={!canSend} onClick={start ? undefined : onSend}>
          <Icon name={busy ? "refresh" : "arrow-up"} size={11.375}/></button>
      </div>
    </div>
    {schedule && scheduled && <SendDialog text={editor.message} files={editor.attachments} busy={busy}
      schedule={schedule} limit={limit} close={() => showSchedule(false)}/>}
  </div>;
}
