import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ReminderDetailResponse, ReminderView, TopicListItem } from "@you-brain/core/http/types.js";

import { EvaluationCard } from "./evaluation.js";
import { Banner } from "../../components/banner.js";
import { Button, IconButton } from "../../components/button.js";
import { Icon } from "../../components/icons.js";
import { Menu, type MenuItem } from "../../components/menu.js";
import { Spinner } from "../../components/spinner.js";
import { useToast } from "../../components/toast.js";
import type { MessageKey } from "../../i18n/messages.js";
import {
  digestDecidedLinks,
  digestTopicLinks,
  isDigestReminder,
  isRecallReminder,
  parseDigest,
  parseDigestDetail,
  reminderFailureMessage,
  reminderFirstLine,
  snoozeChoiceUntil,
  type DigestSummary,
  type ReminderActionName,
  type SnoozeChoice,
} from "./model.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

const SNOOZE_LABEL: Record<SnoozeChoice, MessageKey> = {
  tomorrow: "reminderSnoozeTomorrow",
  threeDays: "reminderSnoozeThreeDays",
  nextWeek: "reminderSnoozeNextWeek",
};

type PendingKind = ReminderActionName | "todo";
type LoadDetail = (reminderId: string) => Promise<ReminderDetailResponse>;
type DigestTopic = Pick<TopicListItem, "topicId" | "name">;

export function ReminderList({
  reminders,
  topics,
  layout,
  timeZone,
  t,
  onAction,
  onOpenTopic,
  onAddTodo,
  loadDetail,
}: {
  reminders: readonly ReminderView[];
  topics: readonly DigestTopic[];
  layout: "today" | "panel";
  timeZone: string;
  t: Translate;
  onAction: (reminderId: string, action: ReminderActionName, until?: string) => Promise<void>;
  /** 打开话题;提醒记着出处会话时一并传入,由页面定位到那段会话。 */
  onOpenTopic: (topicId: string, sessionKey: string | null) => void;
  /** 快速把提醒内容转入 /todos 跟进。 */
  onAddTodo?: ((reminder: ReminderView) => Promise<void>) | undefined;
  /** 取提醒被截短的原文;不传就不显示「查看详情」。 */
  loadDetail?: LoadDetail | undefined;
}) {
  const { push } = useToast();
  const [pending, setPending] = useState<{ id: string; action: PendingKind } | null>(null);

  const run = async (reminderId: string, action: ReminderActionName, until?: string): Promise<void> => {
    if (pending) return;
    setPending({ id: reminderId, action });
    try {
      await onAction(reminderId, action, until);
    } catch (error) {
      push({ message: reminderFailureMessage(error, t("actionFailed")), tone: "danger" });
    } finally {
      setPending(null);
    }
  };

  const runAddTodo = async (reminder: ReminderView): Promise<void> => {
    if (pending || !onAddTodo) return;
    setPending({ id: reminder.reminderId, action: "todo" });
    try {
      await onAddTodo(reminder);
    } catch (error) {
      push({ message: reminderFailureMessage(error, t("actionFailed")), tone: "danger" });
    } finally {
      setPending(null);
    }
  };

  return (
    <>
      {reminders.map((reminder) => (
        <ReminderCard
          key={reminder.reminderId}
          reminder={reminder}
          topics={topics}
          layout={layout}
          timeZone={timeZone}
          busy={pending?.id === reminder.reminderId ? pending.action : null}
          locked={pending !== null}
          t={t}
          onAction={(action, until) => void run(reminder.reminderId, action, until)}
          onOpenTopic={onOpenTopic}
          {...(onAddTodo ? { onAddTodo: () => void runAddTodo(reminder) } : {})}
          loadDetail={loadDetail}
        />
      ))}
    </>
  );
}

type CardProps = {
  reminder: ReminderView;
  topics?: readonly DigestTopic[] | undefined;
  layout: "today" | "panel";
  timeZone: string;
  busy: PendingKind | null;
  locked: boolean;
  t: Translate;
  onAction: (action: ReminderActionName, until?: string) => void;
  onOpenTopic: (topicId: string, sessionKey: string | null) => void;
  onAddTodo?: (() => void) | undefined;
  loadDetail?: LoadDetail | undefined;
};

export function ReminderCard(props: CardProps) {
  if (props.reminder.kind === "portrait_eval" && props.loadDetail && props.layout === "panel") {
    return <EvaluationCard key={props.reminder.reminderId + props.reminder.issuedAt}
      reminder={props.reminder} t={props.t} locked={props.locked} loadDetail={props.loadDetail}
      dismiss={() => props.onAction("ignore")} />;
  }
  const summary = props.reminder.kind === "morning_digest" ? parseDigest(props.reminder.text) : null;
  return summary ? (
    <DigestCard key={`${props.reminder.issuedAt}|${props.reminder.text}`} {...props} summary={summary} />
  ) : <PlainReminderCard {...props} />;
}

type DigestSection = "conclusions" | "todos";

/**
 * 晨间摘要:现在的早报先列今日接续的具体待办,再列昨天各话题定下的一条结论,不放数字。
 * 旧早报只放结论数和接续内容(更早的还有待办数和话题)。
 * 结论全文按需从详情接口取来,逐条列出并标出所在话题。按钮统一放在底栏。
 */
function DigestCard({ reminder, topics = [], busy, locked, t, onAction, onOpenTopic, loadDetail, summary }: CardProps & { summary: DigestSummary }) {
  const detailId = useId();
  const [detail, setDetail] = useState<ReminderDetailResponse>();
  const [section, setSection] = useState<DigestSection | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const parsed = detail?.detail ? parseDigestDetail(detail.detail) : null;
  const canConclusions = loadDetail !== undefined && summary.conclusions > 0;
  const canTodos = loadDetail !== undefined && summary.recent === true && summary.todos !== undefined && summary.todos > 0;
  const fetchDetail = (): void => {
    if (!loadDetail || detailLoading) return;
    setDetailLoading(true);
    setDetailFailed(false);
    void loadDetail(reminder.reminderId)
      .then(setDetail)
      .catch(() => setDetailFailed(true))
      .finally(() => setDetailLoading(false));
  };
  const toggleDetail = (next: DigestSection): void => {
    if (section === next) {
      setSection(null);
      return;
    }
    setSection(next);
    if (detail === undefined) fetchDetail();
  };
  const suggestions = digestTopicLinks(summary.suggestions, reminder.digestFollowUpTopicIds, topics, summary.items === true);
  const decided = summary.decided && digestDecidedLinks(summary.decided, reminder.digestDecidedTopicIds, topics);
  const todoLabel = t(summary.recent ? "digestRecentTodos" : "digestTodos");

  const footer = (
    <>
      {canConclusions ? (
        <span className="reminder-links">
          <button
            type="button"
            className="reminder-expand"
            aria-controls={detailId}
            aria-expanded={section === "conclusions"}
            onClick={() => toggleDetail("conclusions")}
          >
            {t(section === "conclusions" ? "digestHideConclusions" : "digestViewConclusions")}
          </button>
        </span>
      ) : null}
      <Button size="sm" variant="ghost" loading={busy === "ignore"} disabled={locked} onClick={() => onAction("ignore")}>
        {t("reminderIgnoreRead")}
      </Button>
    </>
  );

  return (
    <Banner tone="info" className="reminder-banner digest-banner" action={footer} actionBelow>
      <span className="digest-title">{t("digestTitle")}</span>
      {decided ? null : <span className="digest-stats">
        <DigestStat
          value={summary.conclusions}
          label={t("digestConclusions")}
          detailId={detailId}
          expanded={section === "conclusions"}
          onToggle={canConclusions ? () => toggleDetail("conclusions") : undefined}
        />
        {summary.todos === undefined ? null : (
          <DigestStat
            value={summary.todos}
            label={todoLabel}
            detailId={detailId}
            expanded={section === "todos"}
            onToggle={canTodos ? () => toggleDetail("todos") : undefined}
          />
        )}
      </span>}
      {summary.note ? <span className="digest-note">{summary.note}</span> : null}
      {decided && decided.length === 0 && suggestions.length === 0 ? (
        <span className="digest-note">{reminder.text.replaceAll("\n", " ")}</span>
      ) : null}
      {suggestions.length > 0 ? (
        <span className="digest-follow">
          <span className="digest-label">{t(summary.recent ? "digestContinue" : "digestFollow")}</span>
          <ol className={summary.items ? "digest-follow-list digest-follow-items" : "digest-follow-list"}>
            {suggestions.map(({ name, topicId }, index) => {
              const content = (
                <>
                  <span className="digest-follow-rank" aria-hidden="true">{index + 1}</span>
                  <span className="digest-follow-name">{name}</span>
                </>
              );
              return (
                <li key={`${index}:${name}`} className="digest-follow-item" title={name}>
                  {topicId === null ? <span className="digest-follow-content">{content}</span> : (
                    <button type="button" className="digest-follow-content" onClick={() => onOpenTopic(topicId, null)}>
                      {content}
                      <Icon name="chevron-right" size={13} />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        </span>
      ) : null}
      {decided && decided.length > 0 ? (
        <span className="digest-follow">
          <span className="digest-label">{t("digestDecided")}</span>
          <ul className="digest-follow-list digest-decided-list">
            {decided.map(({ topic, text, topicId }, index) => (
              <li key={`${index}:${topic}`} className="digest-follow-item digest-decided-item">
                {topicId === null ? <span className="digest-decided-topic">{topic}</span> : (
                  <button type="button" className="digest-decided-topic" onClick={() => onOpenTopic(topicId, null)}>{topic}</button>
                )}
                <span className="digest-decided-text">{text}</span>
              </li>
            ))}
          </ul>
        </span>
      ) : null}
      <div id={detailId} hidden={section === null}>
        {section === null ? null : detailLoading ? (
          <span className="digest-note" role="status">{t("digestDetailLoading")}</span>
        ) : detailFailed ? (
          <span className="digest-note" role="status">
            {t("actionFailed")} <button type="button" className="reminder-expand" onClick={fetchDetail}>{t("retry")}</button>
          </span>
        ) : section === "todos" ? (
          <div className="digest-detail" tabIndex={0} aria-label={todoLabel}>
            {detail?.todos?.length ? (
              <ol className="digest-list">
                {detail.todos.map((todo) => {
                  const topic = topics.find(({ topicId }) => topicId === todo.topicId);
                  return (
                    <li key={todo.todoId}>
                      <span className="digest-item-text">{todo.text}</span>
                      {topic ? (
                        <button type="button" className="reminder-expand digest-item-topic" onClick={() => onOpenTopic(topic.topicId, todo.sessionKey)}>
                          {topic.name}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            ) : null}
            {detail?.todos === undefined || detail.todos.length < (summary.todos ?? 0) ? (
              <span className="digest-note">{t("digestTodosUnavailable")}</span>
            ) : null}
          </div>
        ) : parsed ? (
          <div className="digest-detail" tabIndex={0} aria-label={t("digestConclusions")}>
            <ol className="digest-list">
              {parsed.conclusions.map((item, index) => (
                <li key={index}>
                  <span className="digest-item-text">{item.text}</span>
                  {item.topic ? <span className="digest-item-topic">{item.topic}</span> : null}
                </li>
              ))}
            </ol>
            {parsed.note ? <span className="digest-note">{parsed.note}</span> : null}
          </div>
        ) : (
          <div className="reminder-detail">{detail?.detail ?? t("digestDetailUnavailable")}</div>
        )}
      </div>
    </Banner>
  );
}

function DigestStat({ value, label, detailId, expanded, onToggle }: {
  value: number;
  label: string;
  detailId: string;
  expanded: boolean;
  onToggle: (() => void) | undefined;
}) {
  const content = (
    <>
      <span className="digest-stat-value">{value}</span>
      <span className="digest-stat-label">{label}</span>
    </>
  );
  return onToggle ? (
    <button type="button" className="digest-stat" aria-controls={detailId} aria-expanded={expanded} onClick={onToggle}>
      {content}
      <Icon name={expanded ? "chevron-up" : "chevron-down"} size={14} />
    </button>
  ) : <span className="digest-stat">{content}</span>;
}

function PlainReminderCard({
  reminder,
  layout,
  timeZone,
  busy,
  locked,
  t,
  onAction,
  onOpenTopic,
  onAddTodo,
  loadDetail,
}: CardProps) {
  const [open, setOpen] = useState(false);
  // 正文为通知被截短了(「…」结尾)时,点「查看详情」现取原文。undefined = 还没取过。
  const [detail, setDetail] = useState<string | null | undefined>(undefined);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  // 早报有被截短的原文，评测提醒有那次评测的明细（答错的题、分身的回答和修正建议）。
  const canDetail =
    loadDetail !== undefined && (reminder.kind === "morning_digest" || reminder.kind === "portrait_eval") && detail !== null;
  const toggleDetail = (): void => {
    if (detailOpen) {
      setDetailOpen(false);
      return;
    }
    if (detail !== undefined || loadDetail === undefined) {
      setDetailOpen(true);
      return;
    }
    setDetailLoading(true);
    void loadDetail(reminder.reminderId)
      .then(({ detail: text }) => {
        setDetail(text);
        setDetailOpen(text !== null);
      })
      .catch(() => setDetail(null))
      .finally(() => setDetailLoading(false));
  };
  const digest = isDigestReminder(reminder);
  const preview = reminderFirstLine(reminder.text);
  const panelClamp = layout === "panel" && !open;
  const shown = panelClamp && preview.more ? preview.line : reminder.text;
  // 托盘里折成一行时,一行很长也会被省略号截掉;量一下是否真的放不下,放不下才给「展开」。
  const copyRef = useRef<HTMLSpanElement>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const node = copyRef.current;
    if (!panelClamp || node === null) return;
    const measure = (): void => setOverflows(node.scrollWidth > node.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [panelClamp, shown]);
  const canExpand = layout === "panel" && (preview.more || overflows);
  const snooze = (choice: SnoozeChoice): void => {
    onAction("snooze", snoozeChoiceUntil(new Date(), timeZone, choice));
  };

  // 展开/收起和查看详情排成一行;托盘里展开时整行挪到底栏,和按钮并排(链接靠左、按钮靠右)。
  const links =
    canExpand || canDetail ? (
      <span className="reminder-links">
        {canExpand ? (
          <button
            type="button"
            className="reminder-expand"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? t("reminderCollapse") : t("reminderExpand")}
          </button>
        ) : null}
        {canDetail ? (
          <button
            type="button"
            className="reminder-expand"
            aria-expanded={detailOpen}
            disabled={detailLoading}
            onClick={toggleDetail}
          >
            {detailOpen ? t("reminderDetailHide") : detailLoading ? `${t("reminderDetail")}…` : t("reminderDetail")}
          </button>
        ) : null}
      </span>
    ) : null;
  const linksInFooter = layout === "panel" && open;

  const copy = (
    <>
      <span ref={copyRef} className={panelClamp ? "reminder-copy is-clamped" : "reminder-copy"}>
        {isRecallReminder(reminder) ? <span className="reminder-kind">{t("reminderKindRecall")}</span> : null}
        {shown}
      </span>
      {reminder.reply ? (
        <span className="reminder-reply">
          {t("reminderReplyLabel")}：“{reminder.reply}”
        </span>
      ) : null}
      {linksInFooter ? null : links}
      {detailOpen && detail ? <div className="reminder-detail">{detail}</div> : null}
    </>
  );

  const ignoreIcon = (
    <IconButton label={t("reminderIgnore")} disabled={locked} onClick={() => onAction("ignore")}>
      {busy === "ignore" ? <Spinner /> : <Icon name="x" />}
    </IconButton>
  );

  let action: ReactNode = null;
  if (digest) {
    action = (
      <Button
        size="sm"
        variant="ghost"
        loading={busy === "ignore"}
        disabled={locked}
        onClick={() => onAction("ignore")}
      >
        {t("reminderIgnoreRead")}
      </Button>
    );
  } else if (layout === "panel") {
    action = (
      <>
        <Button
          size="sm"
          variant="secondary"
          loading={busy === "reactivate"}
          disabled={locked}
          onClick={() => onAction("reactivate")}
        >
          {t("reminderReactivate")}
        </Button>
        {ignoreIcon}
        <Menu
          label={t("reminderMore")}
          trigger={
            <Button size="sm" variant="ghost" icon={<Icon name="more" />} disabled={locked}>
              {t("reminderMore")}
            </Button>
          }
          items={panelItems(reminder, t, snooze, onAction, onOpenTopic, onAddTodo)}
        />
      </>
    );
  } else {
    action = (
      <>
        {onAddTodo ? (
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon name="plus" size={13} />}
            loading={busy === "todo"}
            disabled={locked}
            onClick={onAddTodo}
          >
            {t("reminderAddTodo")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          loading={busy === "reactivate"}
          disabled={locked}
          onClick={() => onAction("reactivate")}
        >
          {t("reminderReactivate")}
        </Button>
        <Button size="sm" variant="ghost" loading={busy === "done"} disabled={locked} onClick={() => onAction("done")}>
          {t("reminderDone")}
        </Button>
        <Menu
          label={t("reminderSnooze")}
          trigger={
            <Button size="sm" variant="ghost" disabled={locked}>
              {t("reminderSnooze")}
            </Button>
          }
          items={snoozeItems(t, snooze)}
        />
        <Button size="sm" variant="ghost" loading={busy === "mute"} disabled={locked} onClick={() => onAction("mute")}>
          {t("reminderMute")}
        </Button>
        {reminder.topicId ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={locked}
            onClick={() => onOpenTopic(reminder.topicId ?? "", reminder.sessionKey ?? null)}
          >
            {t(sourceLabel(reminder))}
          </Button>
        ) : null}
        {ignoreIcon}
      </>
    );
  }

  return (
    <Banner
      tone="info"
      className="reminder-banner"
      action={
        linksInFooter && links ? (
          <>
            {links}
            {action}
          </>
        ) : (
          action
        )
      }
      actionBelow={linksInFooter}
    >
      {copy}
    </Banner>
  );
}

/** 记着出处会话的提醒去那段会话;旧提醒和没有单一出处的,仍去话题。 */
function sourceLabel(reminder: ReminderView): MessageKey {
  return reminder.sessionKey ? "reminderViewSource" : "todayViewTopic";
}

function snoozeItems(t: Translate, snooze: (choice: SnoozeChoice) => void): MenuItem[] {
  return (Object.keys(SNOOZE_LABEL) as SnoozeChoice[]).map((choice) => ({
    id: choice,
    label: t(SNOOZE_LABEL[choice]),
    onSelect: () => snooze(choice),
  }));
}

function panelItems(
  reminder: ReminderView,
  t: Translate,
  snooze: (choice: SnoozeChoice) => void,
  onAction: (action: ReminderActionName, until?: string) => void,
  onOpenTopic: (topicId: string, sessionKey: string | null) => void,
  onAddTodo?: (() => void) | undefined,
): MenuItem[] {
  const items: MenuItem[] = [
    ...(onAddTodo ? [{ id: "todo", label: t("reminderAddTodo"), onSelect: onAddTodo }] : []),
    { id: "done", label: t("reminderDone"), onSelect: () => onAction("done") },
    ...snoozeItems(t, snooze),
    { id: "mute", label: t("reminderMute"), onSelect: () => onAction("mute") },
  ];
  if (reminder.topicId) {
    const topicId = reminder.topicId;
    const sessionKey = reminder.sessionKey ?? null;
    items.push({ id: "topic", label: t(sourceLabel(reminder)), onSelect: () => onOpenTopic(topicId, sessionKey) });
  }
  return items;
}
