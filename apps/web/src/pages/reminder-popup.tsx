import { useCallback, useEffect, useRef, useState } from "react";
import { ChoiceList } from "./agent-choices.js";
import type { ConversationView, DeckSessionNotice, ReminderView } from "@you-brain/core/http/types.js";
import type { MailNotice } from "@you-brain/core/mail/types.js";

import { createBrowserDaemon, type BrowserDaemon } from "../api/client.js";
import { Button, IconButton } from "../components/button.js";
import { Icon } from "../components/icons.js";
import { Spinner } from "../components/spinner.js";
import { translate, type MessageKey } from "../i18n/messages.js";
import type { Language } from "../lib/format.js";
import { deckMission, deckPaneHref, topicHref } from "../lib/route.js";
import { browserWindowBridge } from "../lib/window.js";
import { mailHref } from "./mail/logic.js";
import { buildPopupQueue, mailNoticeToTaskInput, popupSelection, type PopupItem } from "./popup-queue.js";
import { reminderToTaskInput } from "./reminders/model.js";

const POLL_MS = 2_000;

type BusyAction = "reply" | "done" | "todo" | "ignore" | "open" | null;
type SettledAction = "reply" | "done" | "todo" | "ignore" | "terminal_sent" | "mail_read" | null;

function formatIssuedTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * 置顶提醒弹框（桌面壳的独立小窗，路由 /reminder-popup）：
 * 统一承载「聊到时记忆提醒」、「tty7 终端会话提醒（等你回复 / 已完成）」与「重要邮件提醒」。
 * 页面轮询待处理队列；终端提醒可直接回复，重要邮件可直达邮件、转 TODO、标为已读或忽略；队列清空后自动收起。
 */
export function ReminderPopupPage() {
  const clientRef = useRef<BrowserDaemon | null>(null);
  if (clientRef.current === null) clientRef.current = createBrowserDaemon();
  const client = clientRef.current;

  const [language, setLanguage] = useState<Language>("zh");
  const [queue, setQueue] = useState<PopupItem[] | null>(null);
  const [offline, setOffline] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [settled, setSettled] = useState<SettledAction>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => translate(language, key, vars),
    [language],
  );
  const settledRef = useRef<SettledAction>(null);
  settledRef.current = settled;
  /** 记住已经转过 TODO 的邮件提醒，dismiss 失败后重试不重复创建任务。 */
  const createdMailTodosRef = useRef<Set<string>>(new Set());
  /** 最近一次成功拿到的邮件提醒，避免接口偶发失败把队列清空误关弹框。 */
  const lastMailNoticesRef = useRef<MailNotice[]>([]);

  const hideWindow = useCallback((): void => {
    const bridge = browserWindowBridge();
    if (bridge.invoke) {
      void bridge.invoke("hide_reminder_popup").catch(() => undefined);
    } else {
      window.close();
    }
  }, []);

  const openMainAt = useCallback(async (path: string): Promise<boolean> => {
    const bridge = browserWindowBridge();
    if (bridge.invoke) {
      try {
        await bridge.invoke("open_main_window", { path });
        return true;
      } catch {
        return false;
      }
    }
    const url = new URL(path, bridge.pageUrl).toString();
    bridge.open(url, "you-brain-main", "width=1100,height=760");
    return true;
  }, []);

  const refresh = useCallback(
    async (options: { withConfig?: boolean } = {}): Promise<PopupItem[]> => {
      try {
        const [listed, deckNotices, mailNotices] = await Promise.all([
          client.reminders().catch(() => null),
          client.deckNotices().catch((): { notices: DeckSessionNotice[] } => ({ notices: [] })),
          client.mailNotices().catch(() => null),
        ]);
        if (options.withConfig === true) {
          const config = await client.config();
          setLanguage(config.ui.language);
        }
        const silentNotifications = (await browserWindowBridge().invoke?.("get_silent_notifications")
          .catch(() => false)) === true;
        if (listed === null && !silentNotifications) {
          setOffline(true);
          return [];
        }
        if (mailNotices !== null) {
          lastMailNoticesRef.current = mailNotices.notices;
        }
        const effectiveMailNotices = mailNotices !== null ? mailNotices.notices : lastMailNoticesRef.current;
        const merged = buildPopupQueue(listed?.reminders ?? [], deckNotices.notices, silentNotifications, effectiveMailNotices);
        setQueue(merged);
        setOffline(false);
        return merged;
      } catch {
        setOffline(true);
        return [];
      }
    },
    [client],
  );

  useEffect(() => {
    void refresh({ withConfig: true });
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden" || settledRef.current !== null) return;
      void refresh();
    }, POLL_MS);
    const onFocus = (): void => {
      if (settledRef.current !== null) return;
      void refresh();
    };
    const onNotificationModeChange = (): void => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("you-brain-silent-notifications-changed", onNotificationModeChange);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("you-brain-silent-notifications-changed", onNotificationModeChange);
    };
  }, [refresh]);

  const { index, current } = popupSelection(queue, selectedKey);
  const activeKey = current?.key ?? null;
  const reply = activeKey ? drafts[activeKey] ?? "" : "";
  function editReply(value: string): void {
    if (!activeKey) return;
    setSelectedKey(activeKey);
    setDrafts((previous) => ({ ...previous, [activeKey]: value }));
  }

  useEffect(() => {
    if (!queue) return;
    const keys = new Set(queue.map((item) => item.key));
    if (selectedKey && !keys.has(selectedKey)) setSelectedKey(null);
    setDrafts((previous) => Object.keys(previous).some((key) => !keys.has(key))
      ? Object.fromEntries(Object.entries(previous).filter(([key]) => keys.has(key)))
      : previous);
  }, [queue, selectedKey]);

  useEffect(() => {
    setError(null);
  }, [activeKey]);

  useEffect(() => {
    if (queue === null || current !== null || offline) return;
    hideWindow();
  }, [queue, current, offline, hideWindow]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key !== "Escape") return;
      event.preventDefault();
      hideWindow();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hideWindow]);

  const settle = useCallback(
    async (done: Exclude<SettledAction, null>): Promise<void> => {
      if (activeKey) setDrafts((previous) => ({ ...previous, [activeKey]: "" }));
      setSettled(done);
      await new Promise<void>((resolve) => setTimeout(resolve, done === "todo" ? 1_350 : 850));
      setSettled(null);
      const rest = await refresh();
      if (rest.length === 0) {
        hideWindow();
      }
    },
    [activeKey, hideWindow, refresh],
  );

  const sendReminderReply = useCallback(
    async (reminder: ReminderView): Promise<void> => {
      if (busy !== null || reply.trim() === "") return;
      setBusy("reply");
      setError(null);
      try {
        await client.reminderReply(reminder.reminderId, reply.trim());
        await settle("reply");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, reply, settle, t],
  );

  const acknowledgeReminder = useCallback(
    async (reminder: ReminderView): Promise<void> => {
      if (busy !== null) return;
      setBusy("done");
      setError(null);
      try {
        await client.reminderAction(reminder.reminderId, "done");
        await settle("done");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, settle, t],
  );

  const addToTodo = useCallback(
    async (reminder: ReminderView): Promise<void> => {
      if (busy !== null) return;
      setBusy("todo");
      setError(null);
      try {
        const note = reply.trim();
        await client.createTask(reminderToTaskInput(reminder, note));
        // 同时记录已转入 TODO 并关掉提醒，避免后续同话题再次对同一件事弹窗。
        await client.reminderReply(reminder.reminderId, note !== "" ? note : t("popupTodoReplyNote"));
        await settle("todo");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, reply, settle, t],
  );

  const ignoreReminder = useCallback(
    async (reminder: ReminderView): Promise<void> => {
      if (busy !== null) return;
      setBusy("ignore");
      setError(null);
      try {
        await client.reminderAction(reminder.reminderId, "ignore");
        await settle("ignore");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, settle, t],
  );

  const sendTerminalReply = useCallback(
    async (notice: DeckSessionNotice): Promise<void> => {
      if (busy !== null || reply.trim() === "") return;
      setBusy("reply");
      setError(null);
      try {
        if (notice.source === "mission" && notice.externalTarget?.agentId.startsWith("question:")) {
          await client.missionAction(notice.externalTarget.taskId.slice("mission:".length), {
            action: "resume", version: Number(notice.externalTarget.agentId.split(":")[1]), note: reply.trim(),
          });
        } else if (notice.source === "grok-bot" && notice.externalTarget?.taskId) {
          await client.deckGrokBotFollowup(notice.externalTarget.taskId, { message: reply.trim() });
        } else {
          if (!notice.stamp) throw new Error("无法核实此提醒，请在原终端回复");
          const result = await client.conversation({ action: "send", stamp: notice.stamp, pane: notice.pane, text: reply.trim() });
          if (!result.ok) throw new Error(result.error);
        }
        await client.deckNoticeDismiss({ seq: notice.seq });
        await settle("terminal_sent");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, reply, settle, t],
  );

  const dismissTerminal = useCallback(
    async (notice: DeckSessionNotice, action: "done" | "ignore"): Promise<void> => {
      if (busy !== null) return;
      setBusy(action);
      setError(null);
      try {
        // 忽略 = 这个会话之后不再提醒（直到会话关闭）；知道了 = 只关这一条。
        await client.deckNoticeDismiss(action === "ignore" ? { seq: notice.seq, mute: true } : { seq: notice.seq });
        await settle(action);
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, settle, t],
  );

  const openTerminalSession = useCallback(
    async (notice: DeckSessionNotice): Promise<void> => {
      if (busy !== null) return;
      setBusy("open");
      setError(null);
      try {
        if (notice.source === "mission") {
          const target = deckMission(notice.externalTarget?.taskId.replace(/^mission:/, ""));
          openMainAt(target ? "/deck?mission=" + target.id : "/deck");
        } else if (notice.source === "grok-bot") {
          await client.deckGrokBotOpen();
        } else {
          openMainAt(deckPaneHref(notice.pane));
        }
        await client.deckNoticeDismiss({ seq: notice.seq }).catch(() => undefined);
        const rest = await refresh();
        if (rest.length === 0) {
          hideWindow();
        }
      } finally {
        setBusy(null);
      }
    },
    [busy, client, hideWindow, openMainAt, refresh],
  );

  const openMail = useCallback(
    async (mailNotice: MailNotice): Promise<void> => {
      if (busy !== null) return;
      setBusy("open");
      setError(null);
      try {
        const opened = await openMainAt(mailHref({ accountId: mailNotice.accountId, id: mailNotice.mailId ?? null }));
        if (!opened) {
          setError(t("actionFailed"));
          return;
        }
        await client
          .mailNoticeDismiss({ seq: mailNotice.seq, ...(mailNotice.mailId !== undefined ? { mailId: mailNotice.mailId } : {}) })
          .catch(() => undefined);
        const rest = await refresh();
        if (rest.length === 0) {
          hideWindow();
        }
      } finally {
        setBusy(null);
      }
    },
    [busy, client, hideWindow, openMainAt, refresh, t],
  );

  const addMailToTodo = useCallback(
    async (mailNotice: MailNotice): Promise<void> => {
      if (busy !== null) return;
      setBusy("todo");
      setError(null);
      const todoKey = `mail:${mailNotice.seq}:${mailNotice.mailId ?? ""}`;
      try {
        if (!createdMailTodosRef.current.has(todoKey)) {
          await client.createTask(mailNoticeToTaskInput(mailNotice));
          createdMailTodosRef.current.add(todoKey);
        }
        await client.mailNoticeDismiss({
          seq: mailNotice.seq,
          ...(mailNotice.mailId !== undefined ? { mailId: mailNotice.mailId } : {}),
        });
        createdMailTodosRef.current.delete(todoKey);
        await settle("todo");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, settle, t],
  );

  const markMailRead = useCallback(
    async (mailNotice: MailNotice): Promise<void> => {
      if (busy !== null) return;
      setBusy("done");
      setError(null);
      try {
        if (mailNotice.mailId !== undefined) {
          await client.mailFlag({ ids: [mailNotice.mailId], seen: true });
        }
        await client
          .mailNoticeDismiss({ seq: mailNotice.seq, ...(mailNotice.mailId !== undefined ? { mailId: mailNotice.mailId } : {}) })
          .catch(() => undefined);
        await settle("mail_read");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, settle, t],
  );

  const ignoreMail = useCallback(
    async (mailNotice: MailNotice): Promise<void> => {
      if (busy !== null) return;
      setBusy("ignore");
      setError(null);
      try {
        await client.mailNoticeDismiss({
          seq: mailNotice.seq,
          ...(mailNotice.mailId !== undefined ? { mailId: mailNotice.mailId } : {}),
        });
        await settle("ignore");
      } catch (caught) {
        setError(caught instanceof Error && caught.message !== "" ? caught.message : t("actionFailed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, client, settle, t],
  );

  const settledMessage =
    settled === "todo"
      ? t("popupTodoAdded")
      : settled === "terminal_sent"
        ? t("popupTerminalSent")
        : settled === "mail_read"
          ? t("popupMarkedRead")
          : settled === "reply"
            ? t("popupReplied")
            : settled === "done"
              ? t("popupMarkedDone")
              : t("popupIgnored");

  const notice = current?.type === "terminal" ? current.notice : null;
  const mail = current?.type === "mail" ? current.notice : null;
  const reminder = current?.type === "reminder" ? current.reminder : null;
  const [loaded, setQuestion] = useState<{ origin: string; view: ConversationView }>();
  const canReply = notice?.source !== "mission" || notice.externalTarget?.agentId.startsWith("question:");
  const ask = notice?.kind === "waiting" && notice.source !== "mission" && notice.source !== "grok-bot" ? notice : null;
  const question = loaded && loaded.origin === ask?.stamp ? loaded.view : undefined;
  const hasChoices = !!question?.choices.length;
  useEffect(() => {
    if (!ask?.stamp) { setQuestion(undefined); return; }
    let ignore = false;
    void client.conversation({ action: "read", pane: ask.pane, brief: true }).then(r => {
      if (!ignore) setQuestion(r.ok && r.view && ask.stamp && r.view.stamp === ask.stamp ? { origin: ask.stamp, view: r.view } : undefined);
    }).catch(() => { if (!ignore) setQuestion(undefined); });
    return () => { ignore = true; };
  }, [client, ask?.pane, ask?.stamp]);
  async function choose(index: number) {
    if (!ask?.stamp || !question || busy) return;
    setBusy("reply"); setError(null);
    try {
      const r = await client.conversation({ pane: ask.pane, action: "choose", index, stamp: question.stamp });
      if (!r.ok) throw new Error(r.error);
      if (question.choices[index]?.checked != null) {
        await new Promise(resolve => setTimeout(resolve, 350));
        const next = await client.conversation({ pane: ask.pane, action: "read", brief: true });
        if (!next.ok || !next.view || !question.questionId || next.view.questionId !== question.questionId) {
          setQuestion(undefined);
          throw new Error("题目已经变化，请查看原终端");
        }
        setQuestion({ origin: ask.stamp, view: next.view });
      } else {
        await client.deckNoticeDismiss({ seq: ask.seq }).catch(() => undefined);
        await settle("terminal_sent");
      }
    } catch (e) { setError(String(e)); } finally { setBusy(null); }
  }
  const issuedClock = current ? formatIssuedTime(current.at) : "";
  const placeholder = notice
    ? t(notice.kind === "waiting" ? "popupTerminalWaitingPlaceholder" : "popupTerminalDonePlaceholder")
    : t("popupReplyPlaceholder");
  const tone = notice?.kind ?? (mail?.category === "security" ? "security" : "recall");

  function submitReply(): void {
    if (busy !== null) return;
    if (!reply.trim()) {
      input.current?.focus();
      return;
    }
    if (notice) void sendTerminalReply(notice);
    if (reminder) void sendReminderReply(reminder);
  }

  return (
    <div className="popup-page" data-tone={tone} lang={language}>
      <header className="popup-head" data-tauri-drag-region="">
        <PopupHeading current={current} language={language} />
        <span className="popup-pin" data-tauri-drag-region="">{t("popupPinned")}</span>
        <IconButton className="popup-close" label={t("popupHide")} shortcut="Esc" onClick={hideWindow}>
          <Icon name="x" size={14} />
        </IconButton>
      </header>

      {offline && queue === null ? (
        <p className="popup-state" role="status">
          <Spinner /> {t("popupOffline")}
          <Button variant="ghost" size="sm" onClick={() => void refresh({ withConfig: true })}>{t("retry")}</Button>
        </p>
      ) : current === null && queue !== null && !offline ? (
        <p className="popup-state">{t("popupEmpty")}</p>
      ) : current !== null ? (
        <>
          <div className="popup-meta">
            {notice ? (
              <button
                type="button"
                className="popup-source"
                disabled={busy !== null}
                onClick={() => void openTerminalSession(notice)}
                title={
                  notice.source === "mission" ? notice.sessionName : notice.source === "grok-bot"
                    ? ["Grok Bot", notice.sessionName, notice.task].filter(Boolean).join(" · ")
                    : [notice.sessionName, `%${notice.pane}`, notice.cwd].filter(Boolean).join(" · ")
                }
              >
                {notice.source === "mission" ? <span>{notice.sessionName}</span> : notice.source === "grok-bot" ? (
                  <>
                    <span>{["Grok Bot", notice.sessionName, notice.task].filter(Boolean).join(" · ")}</span>
                    <Icon name="external-link" size={12} />
                  </>
                ) : mail ? (
            <footer className="popup-actions">
              <Button
                variant="primary"
                loading={busy === "open"}
                disabled={busy !== null}
                onClick={() => void openMail(mail)}
              >
                {t("popupOpenMail")}
              </Button>
              <Button
                loading={busy === "todo"}
                disabled={busy !== null}
                onClick={() => void addMailToTodo(mail)}
              >
                {t("popupAddTodo")}
              </Button>
              <Button
                loading={busy === "done"}
                disabled={busy !== null}
                onClick={() => void markMailRead(mail)}
              >
                {t("popupMarkRead")}
              </Button>
              <Button
                loading={busy === "ignore"}
                disabled={busy !== null}
                onClick={() => void ignoreMail(mail)}
              >
                {t("popupIgnore")}
              </Button>
              {queue && queue.length > 1 ? (
                <span className="popup-navigation">
                  <IconButton label={t("popupPrevious")} disabled={index === 0 || busy !== null} onClick={() => setSelectedKey(queue[index - 1]?.key ?? null)}>
                    <Icon name="chevron-left" size={14} />
                  </IconButton>
                  <span aria-live="polite">{index + 1} / {queue.length}</span>
                  <IconButton label={t("popupNext")} disabled={index === queue.length - 1 || busy !== null} onClick={() => setSelectedKey(queue[index + 1]?.key ?? null)}>
                    <Icon name="chevron-right" size={14} />
                  </IconButton>
                </span>
              ) : null}
            </footer>
          ) : (
                  <>
                    <span>{[t("popupTerminal"), notice.task || notice.sessionName, notice.agent].filter(Boolean).join(" · ")}</span>
                    <span className="popup-pane">%{notice.pane}</span>
                    <Icon name="external-link" size={12} />
                  </>
                )}
              </button>
            ) : mail ? (
              <button
                type="button"
                className="popup-source"
                disabled={busy !== null}
                onClick={() => void openMail(mail)}
                title={[mail.sender, mail.accountLabel, mail.subject].filter(Boolean).join(" · ")}
              >
                <span>{[mail.sender || mail.title, mail.accountLabel].filter(Boolean).join(" · ")}</span>
                <Icon name="external-link" size={12} />
              </button>
            ) : reminder?.topicId ? (
              <button
                type="button"
                className="popup-source"
                onClick={() => openMainAt(topicHref("active", reminder.topicId ?? "", reminder.sessionKey ?? null))}
                aria-label={[reminder.topicName, t(reminder.sessionKey ? "reminderViewSource" : "todayViewTopic")].filter(Boolean).join(" · ")}
                title={t(reminder.sessionKey ? "reminderViewSource" : "todayViewTopic")}
              >
                <span>{reminder.topicName ? `${t("popupTopic")} · ${reminder.topicName}` : t("todayViewTopic")}</span>
                <Icon name="external-link" size={12} />
              </button>
            ) : reminder?.topicName ? (
              <span className="popup-source"><span>{t("popupTopic")} · {reminder.topicName}</span></span>
            ) : null}
            {issuedClock ? <time dateTime={current.at}>{issuedClock}</time> : null}
          </div>
          <div className="popup-content" key={current.key}>
            {hasChoices && question && !settled ?
              <ChoiceList view={question} disabled={!!busy || offline} choose={index => void choose(index)}/> :
              <p className="popup-text"><PopupText current={current} language={language} /></p>}
          </div>
          {error ? (
            <p className="popup-error" role="alert">
              <Icon name="alert-circle" size={13} />
              <span>{error}</span>
            </p>
          ) : null}

          {settled !== null ? (
            <div className="popup-settled-box" role="status">
              <span className="popup-settled">
                <Icon name="check-circle" size={15} />
                <span>{settledMessage}</span>
              </span>
              {settled === "todo" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  iconRight={<Icon name="external-link" size={12} />}
                  onClick={() => openMainAt("/todos")}
                >
                  {t("popupOpenTodo")}
                </Button>
              ) : null}
            </div>
          ) : mail ? (
            <footer className="popup-actions">
              <Button
                variant="primary"
                loading={busy === "open"}
                disabled={busy !== null}
                onClick={() => void openMail(mail)}
              >
                {t("popupOpenMail")}
              </Button>
              <Button
                loading={busy === "todo"}
                disabled={busy !== null}
                onClick={() => void addMailToTodo(mail)}
              >
                {t("popupAddTodo")}
              </Button>
              <Button
                loading={busy === "done"}
                disabled={busy !== null}
                onClick={() => void markMailRead(mail)}
              >
                {t("popupMarkRead")}
              </Button>
              <Button
                loading={busy === "ignore"}
                disabled={busy !== null}
                onClick={() => void ignoreMail(mail)}
              >
                {t("popupIgnore")}
              </Button>
              {queue && queue.length > 1 ? (
                <span className="popup-navigation">
                  <IconButton label={t("popupPrevious")} disabled={index === 0 || busy !== null} onClick={() => setSelectedKey(queue[index - 1]?.key ?? null)}>
                    <Icon name="chevron-left" size={14} />
                  </IconButton>
                  <span aria-live="polite">{index + 1} / {queue.length}</span>
                  <IconButton label={t("popupNext")} disabled={index === queue.length - 1 || busy !== null} onClick={() => setSelectedKey(queue[index + 1]?.key ?? null)}>
                    <Icon name="chevron-right" size={14} />
                  </IconButton>
                </span>
              ) : null}
            </footer>
          ) : (
            <>
              {canReply && !hasChoices && <textarea
                ref={input}
                key={current.key}
                className="popup-input"
                value={reply}
                placeholder={placeholder}
                rows={1}
                disabled={busy !== null}
                aria-label={placeholder}
                onChange={(event) => editReply(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                    event.preventDefault();
                    submitReply();
                  }
                }}
              />}
              <footer className="popup-actions">
                {canReply && !hasChoices && <Button
                  variant="primary"
                  loading={busy === "reply"}
                  disabled={busy !== null}
                  title={notice ? t("popupTerminalSend") : t("popupReplySend")}
                  onClick={submitReply}
                >
                  {t("popupReplySend")}
                </Button>}
                <Button
                  loading={busy === "todo" || busy === "open"}
                  disabled={busy !== null}
                  onClick={() => notice ? void openTerminalSession(notice) : reminder ? void addToTodo(reminder) : undefined}
                >
                  {notice?.source === "mission" ? (language === "en" ? "Open task" : "打开任务") : t(notice ? "popupOpenTerminal" : "popupAddTodo")}
                </Button>
                <Button
                  loading={busy === "done"}
                  disabled={busy !== null}
                  onClick={() => notice ? void dismissTerminal(notice, "done") : reminder ? void acknowledgeReminder(reminder) : undefined}
                >
                  {hasChoices ? language === "zh" ? "仅关闭" : "Dismiss" : t("popupDone")}
                </Button>
                <Button
                  loading={busy === "ignore"}
                  disabled={busy !== null}
                  onClick={() => notice ? void dismissTerminal(notice, "ignore") : reminder ? void ignoreReminder(reminder) : undefined}
                >
                  {hasChoices ? language === "zh" ? "不再提醒" : "Mute" : t("popupIgnore")}
                </Button>
                {queue && queue.length > 1 ? (
                  <span className="popup-navigation">
                    <IconButton label={t("popupPrevious")} disabled={index === 0 || busy !== null} onClick={() => setSelectedKey(queue[index - 1]?.key ?? null)}>
                      <Icon name="chevron-left" size={14} />
                    </IconButton>
                    <span aria-live="polite">{index + 1} / {queue.length}</span>
                    <IconButton label={t("popupNext")} disabled={index === queue.length - 1 || busy !== null} onClick={() => setSelectedKey(queue[index + 1]?.key ?? null)}>
                      <Icon name="chevron-right" size={14} />
                    </IconButton>
                  </span>
                ) : null}
              </footer>
            </>
          )}
        </>
      ) : (
        <p className="popup-state">
          <Spinner />
        </p>
      )}
    </div>
  );
}

export function PopupHeading({ current, language }: { current: PopupItem | null; language: Language }) {
  const terminal = current?.type === "terminal";
  if (terminal && current.notice.source === "mission") {
    const en = language === "en";
    const status = current.notice.kind === "done" ? (en ? "Completed" : "已完成")
      : current.notice.externalTarget?.agentId.startsWith("question:") ? (en ? "Needs a reply" : "等你回复")
      : (en ? "Needs attention" : "需处理");
    return <span className="popup-brand" data-tauri-drag-region="">
      <Icon name="sparkles" size={18}/>{en ? "Agent tasks" : "自主任务"}
      <span className="popup-status-pill">{status}</span>
    </span>;
  }
  const mail = current?.type === "mail";
  const badge: MessageKey | null = terminal
    ? current.notice.kind === "waiting" ? "popupTerminalWaiting" : "popupTerminalDone"
    : mail
      ? current.notice.category === "security"
        ? "popupMailSecurity"
        : current.notice.unjudged
          ? "popupMailUnjudged"
          : null
      : current?.reminder.recall?.grade === "important" ? "popupImportant" : null;
  const icon = terminal ? "terminal" : mail ? "mail" : "bell";
  const titleKey: MessageKey = terminal ? "popupTerminalTitle" : mail ? "popupMailTitle" : "popupTitle";
  return (
    <span className="popup-brand" data-tauri-drag-region="">
      <Icon name={icon} size={18} />
      {translate(language, titleKey)}
      {badge ? <span className="popup-status-pill">{translate(language, badge)}</span> : null}
    </span>
  );
}

export function PopupText({ current, language = "zh" }: { current: PopupItem; language?: Language }) {
  if (current.type === "terminal") return current.notice.body || current.notice.title;
  if (current.type === "mail") {
    const summary = current.notice.summary?.trim() ?? "";
    const subject = current.notice.subject?.trim() ?? "";
    if (summary) {
      return (
        <>
          {summary}
          {subject && subject !== summary ? <span className="popup-mail-subject">{subject}</span> : null}
        </>
      );
    }
    if (current.notice.unjudged && subject) {
      return (
        <>
          {subject}
          <span className="popup-mail-subject">{translate(language, "popupMailFallback")}</span>
        </>
      );
    }
    return current.notice.body || subject || current.notice.title;
  }
  const { text, recall } = current.reminder;
  const highlight = recall?.highlight;
  if (!highlight) return text;
  const start = text.indexOf(highlight);
  if (start < 0) return text;
  return <>{text.slice(0, start)}<strong>{highlight}</strong>{text.slice(start + highlight.length)}</>;
}
