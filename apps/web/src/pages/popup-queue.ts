import type { DeckSessionNotice, ReminderView } from "@you-brain/core/http/types.js";
import type { MailNotice } from "@you-brain/core/mail/types.js";
import type { TaskCreateInput } from "@you-brain/core/tasks/types.js";

export type PopupItem =
  | { type: "reminder"; key: string; at: string; reminder: ReminderView }
  | { type: "task"; key: string; at: string; notice: DeckSessionNotice }
  | { type: "mail"; key: string; at: string; notice: MailNotice };

const TYPE_RANK: Record<PopupItem["type"], number> = {
  task: 0,
  mail: 1,
  reminder: 2,
};

const MAIL_TODO_TITLE_MAX = 120;

export function popupSelection(queue: readonly PopupItem[] | null, selectedKey: string | null) {
  const index = Math.max(0, queue?.findIndex((item) => item.key === selectedKey) ?? -1);
  return { index, current: queue?.[index] ?? null };
}

export function mailNoticeToTaskInput(notice: MailNotice): TaskCreateInput {
  const sender = notice.sender?.trim() ?? "";
  const subject = notice.subject?.trim() ?? "";
  const summary = notice.summary?.trim() ?? "";
  const core = summary || subject || notice.title.trim() || "处理重要邮件";
  const rawTitle = sender && !core.includes(sender) ? `[邮件] ${sender}：${core}` : `[邮件] ${core}`;
  const title = rawTitle.length <= MAIL_TODO_TITLE_MAX ? rawTitle : `${rawTitle.slice(0, MAIL_TODO_TITLE_MAX - 1)}…`;

  const descParts: string[] = [];
  if (subject && subject !== core) descParts.push(`主题：${subject}`);
  if (summary && rawTitle.length > MAIL_TODO_TITLE_MAX) descParts.push(summary);
  const source = [notice.accountLabel?.trim(), sender].filter(Boolean).join(" · ");
  descParts.push(source ? `来源：重要邮件 · ${source}` : "来源：重要邮件");

  return {
    title,
    description: descParts.join("\n\n").slice(0, 20_000),
    projectId: null,
    priority: notice.category === "security" ? 1 : 2,
  };
}

/**
 * 合并待处理的「聊到时记忆提醒」、「任务提醒」与「重要邮件提醒」，按产生时间从新到旧排序，
 * 让刚触发弹窗的那一条总是排在第一位。
 */
export function buildPopupQueue(
  reminders: readonly ReminderView[],
  notices: readonly DeckSessionNotice[],
  silentNotifications = false,
  mailNotices: readonly MailNotice[] = [],
): PopupItem[] {
  const items: PopupItem[] = [];
  for (const reminder of silentNotifications ? [] : reminders) {
    if (reminder.kind !== "recall" || reminder.status !== "open") continue;
    items.push({
      type: "reminder",
      key: `reminder:${reminder.reminderId}`,
      at: reminder.issuedAt,
      reminder,
    });
  }
  for (const notice of notices) {
    if (notice.source !== "grok-bot" && notice.source !== "herdr") continue;
    if (!notice.externalTarget?.taskId || notice.externalTarget.appId !== notice.source) continue;
    if (notice.status !== "open") continue;
    if (silentNotifications && notice.kind !== "waiting") continue;
    items.push({
      type: "task",
      key: `task:${notice.seq}`,
      at: notice.at,
      notice,
    });
  }
  for (const notice of silentNotifications ? [] : mailNotices) {
    if (notice.status !== "open" || notice.mailId === undefined) continue;
    items.push({
      type: "mail",
      key: `mail:${notice.seq}`,
      at: notice.at,
      notice,
    });
  }
  items.sort((left, right) => {
    if (left.at !== right.at) return left.at < right.at ? 1 : -1;
    if (left.type !== right.type) return TYPE_RANK[left.type] - TYPE_RANK[right.type];
    return left.key < right.key ? 1 : -1;
  });
  return items;
}
