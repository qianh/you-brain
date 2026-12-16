import { useCallback, useEffect, useRef, useState } from "react";
import type { DeckSessionNotice, ReminderView } from "@you-brain/core/http/types.js";

import { createBrowserDaemon, type BrowserDaemon } from "../api/client.js";
import { Button, IconButton } from "../components/button.js";
import { Icon } from "../components/icons.js";
import { Spinner } from "../components/spinner.js";
import { translate, type MessageKey } from "../i18n/messages.js";
import type { Language } from "../lib/format.js";
import { deckPaneHref, topicHref } from "../lib/route.js";
import { browserWindowBridge } from "../lib/window.js";
import { buildPopupQueue, popupSelection, type PopupItem } from "./popup-queue.js";
import { reminderToTaskInput } from "./reminders/model.js";

const POLL_MS = 2_000;

type BusyAction = "reply" | "done" | "todo" | "ignore" | "open" | null;
type SettledAction = "reply" | "done" | "todo" | "ignore" | "terminal_sent" | null;

function formatIssuedTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * 置顶提醒弹框（桌面壳的独立小窗，路由 /reminder-popup）：
 * 统一承载「聊到时记忆提醒」与「tty7 终端会话提醒（等你回复 / 已完成）」。
 * 页面轮询待处理队列；终端提醒只给一句话，详情去原终端看，也可直接输入回车发往原终端，
 * 或将记忆提醒加入 TODO / 回复 / 确认 / 忽略；队列清空后自动收起。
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

  const hideWindow = useCallback((): void => {
    const bridge = browserWindowBridge();
    if (bridge.invoke) {
      void bridge.invoke("hide_reminder_popup").catch(() => undefined);
    } else {
      window.close();
    }
  }, []);

  const openMainAt = useCallback((path: string): void => {
    const bridge = browserWindowBridge();
    if (bridge.invoke) {
      void bridge.invoke("open_main_window", { path }).catch(() => undefined);
      return;
    }
    const url = new URL(path, bridge.pageUrl).toString();
    bridge.open(url, "you-brain-main", "width=1100,height=760");
  }, []);

  const refresh = useCallback(
    async (options: { withConfig?: boolean } = {}): Promise<PopupItem[]> => {
      try {
        const [listed, deckNotices] = await Promise.all([
          client.reminders().catch(() => null),
          client.deckNotices().catch((): { notices: DeckSessionNotice[] } => ({ notices: [] })),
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
        const merged = buildPopupQueue(listed?.reminders ?? [], deckNotices.notices, silentNotifications);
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
        if (notice.source === "grok-bot" && notice.externalTarget?.taskId) {
          await client.deckGrokBotFollowup(notice.externalTarget.taskId, { message: reply.trim() });
        } else {
          await client.deckTty7Send({ pane: notice.pane, text: reply.trim(), enter: true });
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
        if (notice.source === "grok-bot") {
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

  const settledMessage =
    settled === "todo"
      ? t("popupTodoAdded")
      : settled === "terminal_sent"
        ? t("popupTerminalSent")
        : settled === "reply"
          ? t("popupReplied")
          : settled === "done"
            ? t("popupMarkedDone")
            : t("popupIgnored");

  const notice = current?.type === "terminal" ? current.notice : null;
  const reminder = current?.type === "reminder" ? current.reminder : null;
  const issuedClock = current ? formatIssuedTime(current.at) : "";
  const placeholder = notice
    ? t(notice.kind === "waiting" ? "popupTerminalWaitingPlaceholder" : "popupTerminalDonePlaceholder")
    : t("popupReplyPlaceholder");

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
    <div className="popup-page" data-tone={notice?.kind ?? "recall"} lang={language}>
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
                  notice.source === "grok-bot"
                    ? ["Grok Bot", notice.sessionName, notice.task].filter(Boolean).join(" · ")
                    : [notice.sessionName, `%${notice.pane}`, notice.cwd].filter(Boolean).join(" · ")
                }
              >
                {notice.source === "grok-bot" ? (
                  <>
                    <span>{["Grok Bot", notice.sessionName, notice.task].filter(Boolean).join(" · ")}</span>
                    <Icon name="external-link" size={12} />
                  </>
                ) : (
                  <>
                    <span>{[t("popupTerminal"), notice.task || notice.sessionName, notice.agent].filter(Boolean).join(" · ")}</span>
                    <span className="popup-pane">%{notice.pane}</span>
                    <Icon name="external-link" size={12} />
                  </>
                )}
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
            <p className="popup-text"><PopupText current={current} /></p>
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
          ) : (
            <>
              <textarea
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
              />
              <footer className="popup-actions">
                <Button
                  variant="primary"
                  loading={busy === "reply"}
                  disabled={busy !== null}
                  title={notice ? t("popupTerminalSend") : t("popupReplySend")}
                  onClick={submitReply}
                >
                  {t("popupReplySend")}
                </Button>
                <Button
                  loading={busy === "todo" || busy === "open"}
                  disabled={busy !== null}
                  onClick={() => current.type === "terminal" ? void openTerminalSession(current.notice) : void addToTodo(current.reminder)}
                >
                  {t(notice ? "popupOpenTerminal" : "popupAddTodo")}
                </Button>
                <Button
                  loading={busy === "done"}
                  disabled={busy !== null}
                  onClick={() => current.type === "terminal" ? void dismissTerminal(current.notice, "done") : void acknowledgeReminder(current.reminder)}
                >
                  {t("popupDone")}
                </Button>
                <Button
                  loading={busy === "ignore"}
                  disabled={busy !== null}
                  onClick={() => current.type === "terminal" ? void dismissTerminal(current.notice, "ignore") : void ignoreReminder(current.reminder)}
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
  const badge = terminal
    ? current.notice.kind === "waiting" ? "popupTerminalWaiting" : "popupTerminalDone"
    : current?.reminder.recall?.grade === "important" ? "popupImportant" : null;
  return (
    <span className="popup-brand" data-tauri-drag-region="">
      <Icon name={terminal ? "terminal" : "bell"} size={18} />
      {translate(language, terminal ? "popupTerminalTitle" : "popupTitle")}
      {badge ? <span className="popup-status-pill">{translate(language, badge)}</span> : null}
    </span>
  );
}

export function PopupText({ current }: { current: PopupItem }) {
  if (current.type === "terminal") return current.notice.body || current.notice.title;
  const { text, recall } = current.reminder;
  const highlight = recall?.highlight;
  if (!highlight) return text;
  const start = text.indexOf(highlight);
  if (start < 0) return text;
  return <>{text.slice(0, start)}<strong>{highlight}</strong>{text.slice(start + highlight.length)}</>;
}
