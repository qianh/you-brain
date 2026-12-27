// Alma desktop-native/internal/app/bd_page.go and bd_dialogs.go (MIT).
// Copyright (c) 2025–2026 yetone. See packages/core/src/harness/LICENSE.alma.
import { useEffect, useRef, useState } from "react";
import type { BoardCommand, MissionBoard, MissionCard, MissionOptions } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { Icon } from "../components/icons.js";

const columns = ["todo", "doing", "review", "done"] as const;
type Editor = { card?: MissionCard; column?: MissionCard["column"]; board?: MissionBoard; settings?: boolean };

export function MissionBoards({ options, close, open }: { options: MissionOptions; close: () => void; open: (id: string) => void }) {
  const { client, language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const labels = [t("待办", "To do"), t("进行中", "In progress"), t("待验收", "Review"), t("完成", "Done")];
  const [boards, set] = useState<MissionBoard[]>();
  const [id, select] = useState("");
  const [editing, edit] = useState<Editor>();
  const [busy, lock] = useState(false);
  const [error, report] = useState("");
  const dragging = useRef<string>("");
  const board = boards?.find(b => b.id === id) ?? boards?.[0];
  const reload = useRef(0);
  useEffect(() => {
    if (editing || busy) return;
    let running = false;
    const tick = async () => {
      if (running || document.hidden) return;
      const stamp = ++reload.current;
      running = true;
      try {
        const r = await client.missionBoards({ action: "list" });
        if (stamp === reload.current) { set(r.boards); report(""); }
      } catch (e) { if (stamp === reload.current) report(String(e)); }
      finally { running = false; }
    };
    void tick();
    const timer = setInterval(() => void tick(), 3000);
    return () => { ++reload.current; clearInterval(timer); };
  }, [client, editing, busy]);
  async function change(cmd: BoardCommand) {
    if (busy) return;
    ++reload.current;
    lock(true); report("");
    try {
      const r = await client.missionBoards(cmd.action === "create" ? cmd : { id: board?.id, version: board?.version, ...cmd });
      set(r.boards);
      if (cmd.action === "create") select(r.boards[0]!.id);
      edit(undefined);
    } catch (e) { report(String(e)); }
    finally { lock(false); }
  }
  function move(card: string, column: MissionCard["column"], index?: number) {
    if (!board?.cards.some(c => c.id === card)) return;
    void change({ action: "move", card, column, index });
  }
  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const field = (name: string) => String(data.get(name) || "").trim();
    if (editing?.settings) {
      const value = field("choice");
      void change({ action: editing.board ? "settings" : "create", name: field("name"),
        projectId: field("project"), parallel: data.has("auto") ? Number(field("parallel")) : 0,
        mobile: data.has("mobile"), choice: value ? JSON.parse(value) : null });
    } else void change({ action: editing?.card ? "edit" : "add", card: editing?.card?.id,
      title: field("title"), body: field("body"), column: editing?.column });
  }
  const add = t("新建看板", "New board");
  const settings = t("看板设置", "Board settings");
  const addCard = t("添加卡片", "Add card");
  return <dialog className="ms-boards" aria-label={t("看板", "Boards")} ref={el => { if (el && !el.open) el.showModal(); }}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header>
      <button aria-label={t("返回", "Back")} onClick={close} disabled={busy}>‹</button>
      <b>{t("看板", "Boards")}</b>
      {board && <>
        <select aria-label={t("选择看板", "Select board")} value={board.id} onChange={e => select(e.target.value)}>
          {boards?.map(b => <option value={b.id} key={b.id}>{b.name}</option>)}
        </select>
        <small>{options.projects.find(p => p.id === board.projectId)?.name}</small>
        {board.parallel > 0 && <small>{t("自动运行", "Auto-run")} · {board.parallel}</small>}
        <button aria-label={settings} onClick={() => edit({ settings: true, board })}><Icon name="settings" size={15}/></button>
      </>}
      <button onClick={() => edit({ settings: true })}>＋ {add}</button>
    </header>
    {error && !editing && <p role="alert">{error}</p>}
    {!board && boards && <section className="ms-board-empty">{t("为智能体安排工作", "Plan work for your agents")}
      <button onClick={() => edit({ settings: true })}>{add}</button></section>}
    {board && <article>{columns.map((column, i) => {
      const cards = board.cards.filter(c => c.column === column);
      return <section key={column} data-column={column}
        onDragOver={e => { if (dragging.current) e.preventDefault(); }}
        onDrop={e => { e.preventDefault(); move(dragging.current, column); }}>
        <header><b>{labels[i]}</b><small>{cards.length}</small>
          <button disabled={busy} aria-label={addCard + " · " + labels[i]} onClick={() => edit({ column })}>＋</button></header>
        <div>{cards.map((card, index) => <div key={card.id} draggable={!busy} className="ms-board-card"
          onDragStart={e => { dragging.current = card.id; e.dataTransfer.setData("text/plain", card.title); }}
          onDragEnd={() => { dragging.current = ""; }}
          onDrop={e => {
            e.preventDefault(); e.stopPropagation();
            if (dragging.current === card.id) return;
            const r = e.currentTarget.getBoundingClientRect();
            const at = cards.findIndex(c => c.id === dragging.current);
            move(dragging.current, column, index + Number(e.clientY > r.top + r.height / 2) - Number(at >= 0 && at < index));
          }}>
          <button className="ms-board-title" onClick={() => edit({ card })}>{card.title}</button>
          {card.needsYou && <small>{t("等你处理", "Needs you")}</small>}
          {(card.error || card.lastReply || card.body) && <p role={card.error ? "alert" : undefined}>{card.error || card.lastReply || card.body}</p>}
          <footer>
            {card.mission && <button onClick={() => { close(); open(card.mission!); }}>{t("打开会话", "Open chat")}</button>}
            {column === "review" && <button disabled={busy} onClick={() => move(card.id, "done")}>{t("验收", "Accept")}</button>}
            {column === "todo" && <button disabled={busy} onClick={() => move(card.id, "doing")}>{t("运行", "Run")}</button>}
            <select disabled={busy} aria-label={t("移动", "Move") + " · " + card.title} value={column}
              onChange={e => move(card.id, e.target.value as MissionCard["column"])}>
              {columns.map((col, j) => <option key={col} value={col}>{labels[j]}</option>)}
            </select>
          </footer>
        </div>)}</div>
      </section>;
    })}</article>}
    {editing && <dialog className="ms-schedule" ref={el => { if (el && !el.open) el.showModal(); }}
      onCancel={e => { e.preventDefault(); e.stopPropagation(); if (!busy) edit(undefined); }}>
      <form onSubmit={e => { e.preventDefault(); submit(e.currentTarget); }}>
        {editing.settings ? <>
          <strong>{editing.board ? settings : add}</strong>
          <input name="name" required autoFocus maxLength={100} defaultValue={editing.board?.name} placeholder={t("看板名称", "Board name")}/>
          <select name="project" aria-label={t("工作区", "Workspace")} required defaultValue={editing.board?.projectId}>
            {options.projects.filter(p => !editing.board || p.id === editing.board.projectId).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select name="choice" aria-label={t("模型", "Model")} defaultValue={editing.board?.choice ? JSON.stringify(editing.board.choice) : ""}>
            <option value="">{t("默认模型", "Default model")}</option>
            {options.providers?.filter(p => p.enabled).flatMap(p => p.models.filter(m => !p.hidden.includes(m)).map(model =>
              <option key={p.id + model} value={JSON.stringify({ profile: p.id, model })}>{p.name} · {model}</option>))}
          </select>
          <label><input type="checkbox" name="auto" defaultChecked={editing.board?.parallel !== 0}/>{t("自动运行", "Auto-run")}
            <input type="number" aria-label={t("并发数量", "Parallelism")} name="parallel" min="1" max="20" defaultValue={editing.board?.parallel || 5}/></label>
          <label><input type="checkbox" name="mobile" defaultChecked={editing.board?.mobile}/>{t("允许获授权的手机管理此看板", "Share this board with authorized phones")}</label>
        </> : <>
          <strong>{editing.card ? t("编辑卡片", "Edit card") : addCard}</strong>
          <input required autoFocus name="title" maxLength={200} placeholder={t("标题", "Title")} defaultValue={editing.card?.title}/>
          <textarea name="body" rows={6} maxLength={9500} placeholder={t("描述任务…", "Describe the task…")} defaultValue={editing.card?.body}/>
        </>}
        {error && <p role="alert">{error}</p>}
        <footer>
          {(editing.board || editing.card) && <button type="button" disabled={busy} onClick={() => {
            if (window.confirm(t("删除后会保留已创建的会话。确定删除？", "Delete and keep existing chats?")))
              void change(editing.card ? { action: "remove", card: editing.card.id } : { action: "delete" });
          }}>{t("删除", "Delete")}</button>}
          <button type="button" disabled={busy} onClick={() => { edit(undefined); report(""); }}>{t("取消", "Cancel")}</button>
          <button className="ms-primary" disabled={busy}>{t("保存", "Save")}</button>
        </footer>
      </form>
    </dialog>}
  </dialog>;
}
