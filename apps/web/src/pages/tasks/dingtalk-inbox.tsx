import { useCallback, useEffect, useState } from "react";
import { dingTalkMinutesUrl, type DingTalkInboxMeeting, type DingTalkInboxView, type DingTalkMinutesPage, type TaskActionInput } from "@you-brain/core/tasks/types.js";

import { Banner } from "../../components/banner.js";
import { Button } from "../../components/button.js";
import { Icon } from "../../components/icons.js";
import { Segmented } from "../../components/segmented.js";
import { Spinner } from "../../components/spinner.js";
import { useDaemon } from "../../daemon-context.js";
import { formatDateTime, formatRelative } from "../../lib/format.js";

export type InboxAction = Extract<TaskActionInput, { action: `dingtalk-${string}` }>;
type InboxProps = { busy: boolean; onAction: (input: InboxAction) => Promise<boolean> };

export function DingTalkInbox({ inbox, busy, onAction }: InboxProps & { inbox: DingTalkInboxView }) {
  const { t, language, timeZone } = useDaemon();
  const [tab, setTab] = useState("pending");
  const pending = t("tasksDingTalkPending", { count: inbox.meetings.reduce((total, meeting) => total + meeting.items.length, 0) });
  // 未安装 / 未登录时直接在提示里给出处理按钮，不用让用户去终端找安装命令。
  const setupAction = (code: DingTalkInboxView["errorCode"]) => {
    if (code !== "DINGTALK_NOT_INSTALLED" && code !== "DINGTALK_AUTH_REQUIRED") return undefined;
    const install = code === "DINGTALK_NOT_INSTALLED";
    return <Button size="sm" variant="primary" disabled={busy} icon={<Icon name={install ? "plus" : "key"} size={13} />}
      onClick={() => void onAction({ action: install ? "dingtalk-install" : "dingtalk-login" })}>
      {t(install ? "tasksDingTalkInstall" : "tasksDingTalkLogin")}
    </Button>;
  };
  const action = setupAction(inbox.errorCode);
  return <div className="tasks-dingtalk-inbox">
      <div className="tasks-dingtalk-toolbar">
        <Segmented label={t("tasksDingTalk")} value={tab} onChange={setTab} options={[
          { value: "pending", label: pending }, { value: "recent", label: t("tasksDingTalkRecent") },
        ]} />
        <div className="tasks-dingtalk-sync">
          {inbox.lastSyncedAt && <time dateTime={inbox.lastSyncedAt}>{t("tasksDingTalkLastChecked", { when: formatRelative(inbox.lastSyncedAt, language, timeZone) })}</time>}
          <Button size="sm" variant="ghost" loading={inbox.syncing} disabled={busy || Boolean(action || inbox.setup)} icon={<Icon name="refresh" size={13} />} onClick={() => void onAction({ action: "dingtalk-sync" })}>{t("tasksDingTalkSyncNow")}</Button>
        </div>
      </div>
      {inbox.setup
        ? <Banner tone="info">
          {t(inbox.setup.step === "install" ? "tasksDingTalkInstalling"
            : inbox.setup.loginUrl ? "tasksDingTalkLoggingIn" : "tasksDingTalkPreparingLogin")}
          {inbox.setup.loginUrl && <> <a className="text-link" href={inbox.setup.loginUrl} target="_blank" rel="noreferrer">{t("tasksDingTalkLoginLink")}</a></>}
        </Banner>
        : inbox.error && (!inbox.syncing || action) && <Banner tone="warn" action={action}>{inbox.error}</Banner>}
      {tab === "pending" ? <>
        {inbox.meetings.length === 0 && !inbox.error && !inbox.syncing && !inbox.setup && <p>{t("tasksDingTalkInboxEmpty")}</p>}
        {inbox.meetings.map((meeting) => <DingTalkMeeting key={meeting.source.taskUuid} meeting={meeting} busy={busy} onAction={onAction} />)}
      </> : !action && !inbox.setup && <DingTalkRecent />}
  </div>;
}

function DingTalkRecent() {
  const { client, t, language, timeZone } = useDaemon();
  const [weekEndingAt] = useState(() => new Date().toISOString());
  const [page, setPage] = useState<DingTalkMinutesPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async (cursor?: string) => {
    setLoading(true);
    setError("");
    try {
      const result = await client.listDingTalkMinutes(undefined, cursor, weekEndingAt);
      setPage((previous) => {
        const items = new Map((cursor && previous ? previous.items : []).map((note) => [note.taskUuid, note]));
        for (const note of result.items) items.set(note.taskUuid, note);
        return { items: [...items.values()], nextCursor: result.nextCursor };
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, [client, weekEndingAt]);
  useEffect(() => { void load(); }, [load]);

  return <div className="tasks-meeting-dingtalk">
    {page?.items.length ? <ul className="tasks-meeting-dingtalk-list">{page.items.map(({ taskUuid, title, startTime }) => {
      const date = startTime === undefined ? null : new Date(typeof startTime === "number" || /^\d+$/u.test(startTime) ? Number(startTime) : startTime);
      const time = date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
      return <li key={taskUuid}><a href={dingTalkMinutesUrl(taskUuid)} target="_blank" rel="noreferrer">
        <span>{title}</span>{time && <time dateTime={time}>{formatDateTime(time, language, timeZone)}</time>}<Icon name="external-link" size={14} />
      </a></li>;
    })}</ul> : page && !page.nextCursor && !loading && <p className="tasks-meeting-muted">{t("tasksDingTalkNoMeetings")}</p>}
    {loading && <div className="tasks-meeting-status" role="status"><Spinner />{t("tasksDingTalkRecentLoading")}</div>}
    {error && <Banner tone="warn" action={<Button size="sm" onClick={() => void load(page?.nextCursor ?? undefined)}>{t("retry")}</Button>}>{error}</Banner>}
    {!error && page?.nextCursor && <Button size="sm" disabled={loading} onClick={() => void load(page.nextCursor ?? undefined)}>{t("tasksDingTalkMore")}</Button>}
  </div>;
}

function DingTalkMeeting({ meeting, busy, onAction }: InboxProps & { meeting: DingTalkInboxMeeting }) {
  const { t } = useDaemon();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const { source, items } = meeting;
  const ids = items.filter((item) => selected.has(item.id)).map((item) => item.id);
  const act = async (action: "dingtalk-confirm" | "dingtalk-ignore"): Promise<void> => {
    if (ids.length && await onAction({ action, taskUuid: source.taskUuid, ids })) setSelected(new Set());
  };
  return <details className="tasks-dingtalk-inbox-meeting">
    <summary><span>{source.title}</span><small>{t("tasksCount", { count: items.length })}</small></summary>
    <ul className="tasks-meeting-items">
      {items.map((item) => <li key={item.id}>
        <label><input type="checkbox" checked={selected.has(item.id)} disabled={busy} onChange={(event) => {
          const next = new Set(selected);
          if (event.currentTarget.checked) next.add(item.id);
          else next.delete(item.id);
          setSelected(next);
        }} /><span>{item.description}</span></label>
      </li>)}
    </ul>
    <footer>
      <a className="text-link" href={dingTalkMinutesUrl(source.taskUuid)} target="_blank" rel="noreferrer">{t("tasksDingTalkOpenSource")}</a>
      <div>
        <Button size="sm" variant="ghost" disabled={busy || !ids.length} onClick={() => void act("dingtalk-ignore")}>{t("tasksDingTalkIgnoreSelected")}</Button>
        <Button size="sm" variant="primary" disabled={busy || !ids.length} icon={<Icon name="check" size={13} />} onClick={() => void act("dingtalk-confirm")}>{t("tasksDingTalkQueueSelected", { count: ids.length })}</Button>
      </div>
    </footer>
  </details>;
}
