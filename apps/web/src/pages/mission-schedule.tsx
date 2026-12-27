// Alma hdc_sched_send.go and ss_scheduled_send.go. MIT © 2025–2026 yetone.
import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/icons.js";
import { useDaemon } from "../daemon-context.js";
import type { MissionAttachment } from "@you-brain/core/http/types.js";

export type SetSend = (at: number, text: string) => Promise<boolean>;

const two = (n: number) => String(n).padStart(2, "0");
export function localClock(at: number) {
  const d = new Date(at);
  return {
    date: [d.getFullYear(), two(d.getMonth() + 1), two(d.getDate())].join("-"),
    time: two(d.getHours()) + ":" + two(d.getMinutes()),
  };
}

// Like Alma, a time earlier today means tomorrow. Keep local wall time
// across DST changes, and reject invalid dates and skipped hours.
export function scheduledTime(date: string, time: string, now: number) {
  const at = new Date(date + "T" + time + ":00");
  const check = localClock(at.getTime());
  if (check.date !== date || check.time !== time) return null;
  if (at.getTime() <= now && localClock(now).date === date) at.setDate(at.getDate() + 1);
  return at.getTime() > now && localClock(at.getTime()).time === time ? at.getTime() : null;
}

function useText() {
  const { language } = useDaemon();
  return (zh: string, en: string) => language === "en" ? en : zh;
}

function when(at: number) {
  return new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

type Props = { text: string; files: MissionAttachment[]; schedule: SetSend; limit: number; busy: boolean };
export function SendDialog({ text, files, schedule, limit, busy, close, at }: Props & { close: () => void; at?: number }) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [note, write] = useState(text);
  const [now, tick] = useState(Date.now);
  const [clock, choose] = useState(() => localClock(at ?? now + 3600000));
  const [failed, fail] = useState(false);
  const time = scheduledTime(clock.date, clock.time, now);
  const valid = !!time && !busy && !!(note.trim() || files.length) && (note.length <= limit || (!!at && note === text));
  const title = t("定时发送", "Schedule a send");
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector<HTMLInputElement>("input[type=time]")?.focus();
    const timer = setInterval(() => tick(Date.now()), 15000);
    return () => { clearInterval(timer); node.close(); };
  }, []);
  async function submit() {
    if (!valid || !time) return;
    // Never silently shift the displayed time forward at the minute boundary.
    if (time <= Date.now()) { tick(Date.now()); return; }
    fail(false);
    if (await schedule(time, note.trim())) close();
    else fail(true);
  }
  return <dialog ref={dialog} aria-label={title} className="ms-schedule" onCancel={e => { e.preventDefault(); if (!busy) close(); }}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        if (!e.repeat) void submit();
      }
    }}>
    <strong>{title}</strong>
    <textarea aria-label={t("定时消息", "Scheduled message")} disabled={busy} value={note} rows={1}
      placeholder={t("继续", "Continue")} onChange={e => write(e.target.value)}/>
    {files.length > 0 && <small><Icon name="paperclip" size={11}/> {files.map(f => f.name).join(" · ")}</small>}
    <div>
      <input type="date" aria-label={t("日期", "Date")} min={localClock(now).date} value={clock.date} disabled={busy}
        onChange={e => choose({ ...clock, date: e.target.value })}/>
      <input type="time" aria-label={t("时间", "Time")} value={clock.time} disabled={busy}
        onChange={e => choose({ ...clock, time: e.target.value })}/>
    </div>
    <div className="ms-presets">{[30, 60, 180, 300].map(min => {
      const value = now + min * 60000;
      return <button key={min} type="button" disabled={busy} aria-pressed={!!time && Math.floor(value / 60000) === time / 60000}
        onClick={() => choose(localClock(Date.now() + min * 60000))}>
        {min === 30 ? t("30 分钟", "30 min") : min / 60 + t(" 小时", min === 60 ? " hour" : " hours")}</button>;
    })}</div>
    {!time && <small>{t("请选择未来的时间", "Choose a future time")}</small>}
    {note.length > limit && !(at && note === text) && <small>{t("正文超出字数限制", "Message exceeds the limit")} · {limit}</small>}
    {failed && <small role="alert">{t("未设置成功，请重试或返回会话查看原因。", "Could not schedule. Retry or return to the chat for details.")}</small>}
    <footer>
      <button type="button" disabled={busy} onClick={close}>{t("取消", "Cancel")}</button>
      <button type="button" className="ms-primary" disabled={!valid} onClick={() => void submit()}>
        {time ? t(when(time) + " 发送", "Send at " + when(time)) : title}
      </button>
    </footer>
  </dialog>;
}

export function ScheduledSend({ at, text, files, busy, schedule, cancel }: Omit<Props, "limit"> & { at: number; cancel: () => void }) {
  const [editing, edit] = useState(false);
  const t = useText();
  const message = text.trim().replace(/\s+/g, " ") || files.map(f => f.name).join(" · ");
  const label = t(when(at) + " 发送「" + message + "」", "Sends “" + message + "” at " + when(at));
  return <div className="ms-scheduled">
    <Icon name="clock" size={13}/>
    <button type="button" title={t("修改定时消息", "Edit scheduled message")} disabled={busy} onClick={() => edit(true)}>{label}</button>
    <button type="button" disabled={busy} onClick={() => void schedule(0, text)}>{t("立即发送", "Send now")}</button>
    <button type="button" disabled={busy} aria-label={t("取消定时发送", "Cancel scheduled send")} onClick={cancel}><Icon name="x" size={13}/></button>
    {editing && <SendDialog text={text} files={files} at={at} schedule={schedule} limit={12000} busy={busy} close={() => edit(false)}/>}
  </div>;
}
