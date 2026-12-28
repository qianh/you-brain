import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  MailAccountView,
  MailDetail,
  MailFolderView,
  MailListView,
  MailOverview,
  MailSearchView,
  MailSummary,
} from "@you-brain/core/mail/types.js";

import { Banner } from "../components/banner.js";
import { Button, IconButton } from "../components/button.js";
import { ConfirmDialog } from "../components/dialog.js";
import { EmptyState } from "../components/empty.js";
import { Icon, type IconName } from "../components/icons.js";
import { SearchField } from "../components/input.js";
import { Segmented } from "../components/segmented.js";
import { useToast } from "../components/toast.js";
import { useDaemon } from "../daemon-context.js";
import type { MessageKey } from "../i18n/messages.js";
import { formatRelative } from "../lib/format.js";
import { nextIndex } from "../lib/list-nav.js";
import { prefs } from "../lib/prefs.js";
import { usePageActive } from "../page-active.js";
import { useRoute } from "../router.js";
import { MailAccountDialog } from "./mail/account-dialog.js";
import { blankCompose, draftCompose, hasOthers, replyCompose, unpackUnsent, type Compose, type ReplyKind, type Unfinished } from "./mail/compose-logic.js";
import { MailComposer } from "./mail/composer.js";
import { addressName, keepOpened, mailHref, parseCollapsed, parseMailPlace, troubledAccount } from "./mail/logic.js";
import { MailReader } from "./mail/reader.js";
import { takeParked } from "./mail/unsent.js";

type Filter = "all" | "unread" | "flagged";

const COLLAPSED_KEY = "you-brain.mail.collapsed";
const PAGE_SIZE = 50;
const DETAILS_KEPT = 50;
const SEARCH_DELAY_MS = 200;

const ROLE_ICONS: Record<NonNullable<MailFolderView["role"]>, IconName> = {
  inbox: "inbox",
  sent: "send",
  drafts: "pencil",
  junk: "shield",
  trash: "trash",
  archive: "folder",
  all: "mail",
  flagged: "star",
};

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function MailPage() {
  const { client, t, language, timeZone, mailRevision } = useDaemon();
  const { push } = useToast();
  const { href, navigate } = useRoute();
  const active = usePageActive();
  const [foldersOpen, setFoldersOpen] = useState(false);
  const panes = useRef<HTMLDivElement>(null);
  const showFolders = (open: boolean) => {
    setFoldersOpen(open);
    // Keep keyboard focus in the visible pane when the layout is one column.
    requestAnimationFrame(() => {
      panes.current?.querySelector<HTMLButtonElement>(open ? ".mail-folder-back" : ".mail-folder-switch")?.focus({ preventScroll: true });
    });
  };
  const place = useMemo(() => parseMailPlace(href), [href]);

  const [overview, setOverview] = useState<MailOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [list, setList] = useState<(MailListView & { key: string }) | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<(MailSearchView & { query: string; remote: boolean }) | null>(null);
  const [searchingServer, setSearchingServer] = useState(false);
  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ account: MailAccountView | null } | null>(null);

  const [collapsed, setCollapsed] = useState(() => parseCollapsed(prefs.getItem(COLLAPSED_KEY)));
  const [confirmReadAll, setConfirmReadAll] = useState(false);
  const [readingAll, setReadingAll] = useState(false);

  /** 正在写的信，一次一封；`key` 变了就是另一封，写信窗口重新挂载。 */
  const [writing, setWriting] = useState<{ key: number; compose: Compose; resumed: Unfinished | null; note: string | null } | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const writingRef = useRef(writing);
  writingRef.current = writing;
  const [minimized, setMinimized] = useState(false);
  const writingDirty = useRef(false);
  const writingKey = useRef(0);
  const unsentChecked = useRef(false);

  const accounts = overview?.accounts ?? [];
  const account = accounts.find((item) => item.id === place.accountId) ?? null;
  const listKey = `${place.accountId ?? ""}\n${place.folder ?? ""}\n${filter}`;
  const needle = query.trim();
  const target = useMemo(
    () => ({
      ...(place.accountId ? { accountId: place.accountId } : {}),
      ...(place.folder ? { folder: place.folder } : {}),
    }),
    [place.accountId, place.folder],
  );

  const listRef = useRef(list);
  listRef.current = list;
  const listKeyRef = useRef(listKey);
  listKeyRef.current = listKey;
  const openedRef = useRef(place.id);
  openedRef.current = place.id;
  /** 搜索结果只在搜索词和所在邮箱都没变时才采用。 */
  const searchKey = `${place.accountId ?? ""}\n${place.folder ?? ""}\n${needle}`;
  const searchKeyRef = useRef(searchKey);
  searchKeyRef.current = searchKey;
  const overviewRun = useRef(0);
  /** 列表要保持的长度，和最近一次读取的序号：刷新和翻页会同时发生，后发的不能把列表缩短。 */
  const wanted = useRef({ key: "", count: 0, run: 0 });
  const details = useRef(new Map<number, MailDetail>());
  const rows = useRef<HTMLDivElement>(null);

  const loadOverview = useCallback(async () => {
    const run = (overviewRun.current += 1);
    try {
      const loaded = await client.mailOverview();
      // 几次读取会同时在路上，只采用最后发出的那次，免得旧结果盖掉新的。
      if (overviewRun.current !== run) return;
      setOverview(loaded);
      setLoadError(null);
    } catch (caught) {
      if (overviewRun.current === run) setLoadError(errorMessage(caught));
    }
  }, [client]);

  /** 重新读到至少 `count` 封：刷新后已经翻出来的部分不会缩回第一页。 */
  const loadList = useCallback(
    async (atLeast: number) => {
      const key = listKey;
      // 从旧界面里发起的（例如等全部已读时切走了），不能拿旧文件夹的邮件填新列表。
      if (listKeyRef.current !== key) return;
      const count = wanted.current.key === key ? Math.max(wanted.current.count, atLeast) : atLeast;
      const run = wanted.current.run + 1;
      wanted.current = { key, count, run };
      const messages: MailSummary[] = [];
      let cursor: string | null = null;
      let olderOnServer = false;
      do {
        const page: MailListView = await client.mailMessages({
          ...target,
          ...(filter === "all" ? {} : { filter }),
          ...(cursor === null ? {} : { cursor }),
          limit: Math.min(200, Math.max(PAGE_SIZE, count - messages.length)),
        });
        messages.push(...page.messages);
        ({ cursor, olderOnServer } = page);
      } while (cursor !== null && messages.length < count);
      // 期间换了文件夹或筛选，或又发起了一次更新的读取：这次的结果作废。
      if (listKeyRef.current !== key || wanted.current.run !== run) return;
      // 别处改过的已读和星标，正在看的这封也要跟上。
      setDetail((current) => {
        const row = current && messages.find((item) => item.id === current.id);
        return row && (row.seen !== current.seen || row.flagged !== current.flagged) ? { ...current, seen: row.seen, flagged: row.flagged } : current;
      });
      setList((previous) => ({
        key,
        cursor,
        olderOnServer,
        messages: filter !== "all" && previous?.key === key ? keepOpened(messages, previous.messages, openedRef.current) : messages,
      }));
    },
    [client, filter, listKey, target],
  );

  // 换文件夹、换筛选或 daemon 收到变化时，重读本地索引。
  useEffect(() => {
    if (!active) return;
    void loadOverview();
    const shown = listRef.current?.key === listKey ? listRef.current.messages.length : 0;
    loadList(shown).catch((caught: unknown) => setLoadError(errorMessage(caught)));
  }, [active, listKey, loadList, loadOverview, mailRevision]);

  useEffect(() => {
    setMoreError(null);
    if (rows.current) rows.current.scrollTop = 0;
  }, [listKey]);

  const write = useCallback((compose: Compose, resumed: Unfinished | null = null, note: string | null = null) => {
    writingKey.current += 1;
    writingDirty.current = resumed !== null;
    setMinimized(false);
    setWriting({ key: writingKey.current, compose, resumed, note });
  }, []);

  // 上次没写完就退出了，打开页面时找回来。
  useEffect(() => {
    if (!active || !overview || overview.accounts.length === 0 || unsentChecked.current) return;
    unsentChecked.current = true;
    const resume = (found: Unfinished, parked: boolean): void => {
      // 原来的邮箱移除了，只能换一个发，要让用户知道。
      const sender = overview.accounts.find((item) => item.id === found.compose.accountId);
      const used = sender ?? overview.accounts[0]!;
      const notes = [
        found.sending ? t("mailRestoredSending") : "",
        sender ? "" : t("mailRestoredSender", { email: used.email }),
        found.lost > 0 ? t("mailRestoredLost", { count: found.lost }) : "",
      ].filter((line) => line !== "");
      write({ ...found.compose, accountId: used.id }, found, notes.length > 0 ? notes.join(" ") : parked ? null : t("mailRestored"));
    };
    const parked = takeParked();
    if (parked) {
      resume(parked, true);
      return;
    }
    client.mailUnsent().then(
      (text) => {
        const found = unpackUnsent(text);
        if (found && !writingDirty.current) resume(found, false);
      },
      () => {
        unsentChecked.current = false;
      },
    );
  }, [active, client, overview, t, write]);

  /** 有一封写到一半时不覆盖它，把它展开并提示。 */
  const startWriting = (compose: Compose): void => {
    if (writingRef.current && writingDirty.current) {
      setMinimized(false);
      push({ message: t("mailBusyWriting"), tone: "warn" });
      return;
    }
    write(compose);
  };

  const reply = (kind: ReplyKind): void => {
    if (detail) startWriting(replyCompose(detail, kind, accounts, { reply: t("mailReplyPrefix"), forward: t("mailForwardPrefix") }));
  };

  const editDraft = async (id: number): Promise<void> => {
    try {
      startWriting(draftCompose(await client.mailDraft(id)));
    } catch (caught) {
      push({ message: t("mailDraftOpenFailed", { error: errorMessage(caught) }), tone: "danger" });
    }
  };

  // 收件箱由 daemon 定时收取；其他文件夹在打开时收一次。失败会显示在邮箱状态里。
  useEffect(() => {
    if (!active || !place.accountId || !place.folder) return;
    client.mailSync({ accountId: place.accountId, folder: place.folder }).catch(() => undefined);
  }, [active, client, place.accountId, place.folder]);

  // 邮箱被移除后，地址里还指着它就回到全部收件箱。
  useEffect(() => {
    if (overview && place.accountId && !overview.accounts.some((item) => item.id === place.accountId)) navigate("/mail", "replace");
  }, [navigate, overview, place.accountId]);

  const patchMessages = useCallback((ids: readonly number[], patch: { seen?: boolean; flagged?: boolean }) => {
    const apply = <T extends MailSummary>(item: T): T => (ids.includes(item.id) ? { ...item, ...patch } : item);
    setList((current) => current && { ...current, messages: current.messages.map(apply) });
    setSearch((current) => current && { ...current, messages: current.messages.map(apply) });
    setDetail((current) => current && apply(current));
    for (const id of ids) {
      const cached = details.current.get(id);
      if (cached) details.current.set(id, apply(cached));
    }
  }, []);

  const flag = useCallback(
    async (id: number, patch: { seen?: boolean; flagged?: boolean }) => {
      patchMessages([id], patch);
      try {
        await client.mailFlag({ ids: [id], ...patch });
      } catch (caught) {
        patchMessages([id], {
          ...(patch.seen === undefined ? {} : { seen: !patch.seen }),
          ...(patch.flagged === undefined ? {} : { flagged: !patch.flagged }),
        });
        push({ message: t("mailFlagFailed", { error: errorMessage(caught) }), tone: "danger" });
      }
    },
    [client, patchMessages, push, t],
  );

  const [openAttempt, setOpenAttempt] = useState(0);
  useEffect(() => {
    const id = place.id;
    setDetailError(null);
    if (id === null) {
      setDetail(null);
      return;
    }
    const cached = details.current.get(id) ?? null;
    setDetail(cached);
    let stale = false;
    void (async () => {
      try {
        const loaded = cached ?? (await client.mailMessage(id));
        if (stale) return;
        details.current.delete(id);
        details.current.set(id, loaded);
        const oldest = details.current.keys().next().value;
        if (details.current.size > DETAILS_KEPT && oldest !== undefined) details.current.delete(oldest);
        setDetail(loaded);
        if (!loaded.seen) void flag(id, { seen: true });
      } catch (caught) {
        if (!stale) setDetailError(errorMessage(caught));
      }
    })();
    return () => {
      stale = true;
    };
  }, [client, flag, openAttempt, place.id]);

  // 边输边搜本地；服务器上的搜索慢，由用户点。
  useEffect(() => {
    if (needle === "") {
      setSearch(null);
      return;
    }
    const timer = window.setTimeout(() => {
      client
        .mailSearch(needle, place.accountId ? { accountId: place.accountId } : {})
        .then((found) => {
          if (searchKeyRef.current === searchKey) setSearch({ ...found, query: needle, remote: false });
        })
        .catch((caught: unknown) => push({ message: errorMessage(caught), tone: "danger" }));
    }, SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [client, needle, place.accountId, push, searchKey]);

  const searchServer = async (): Promise<void> => {
    if (needle === "" || searchingServer) return;
    setSearchingServer(true);
    try {
      const found = await client.mailSearch(needle, { ...target, remote: true });
      if (searchKeyRef.current === searchKey) setSearch({ ...found, query: needle, remote: true });
    } catch (caught) {
      push({ message: errorMessage(caught), tone: "danger" });
    } finally {
      setSearchingServer(false);
    }
  };

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await client.mailSync(target);
    } catch (caught) {
      push({ message: t("mailRefreshFailed", { error: errorMessage(caught) }), tone: "danger" });
    } finally {
      void loadOverview();
      setRefreshing(false);
    }
  };

  const loadMore = async (): Promise<void> => {
    const current = listRef.current;
    if (!current || loadingMore || (current.cursor === null && !current.olderOnServer)) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      if (current.cursor === null) await client.mailOlder(target);
      await loadList(current.messages.length + PAGE_SIZE);
    } catch (caught) {
      setMoreError(errorMessage(caught));
    } finally {
      setLoadingMore(false);
    }
  };

  const toggleAccount = (id: string): void => {
    const next = collapsed.includes(id) ? collapsed.filter((item) => item !== id) : [...collapsed, id];
    setCollapsed(next);
    prefs.setItem(COLLAPSED_KEY, JSON.stringify(next));
  };

  // 当前看的文件夹；合并视图和单个邮箱都指收件箱。
  const viewed = place.accountId === null ? accounts : accounts.filter((item) => item.id === place.accountId);
  const viewedFolder = place.folder === null ? null : (account?.folders.find((item) => item.path === place.folder) ?? null);
  const viewedUnread = viewedFolder ? viewedFolder.unread : viewed.reduce((sum, item) => sum + item.unread, 0);
  const viewedName = viewedFolder
    ? viewedFolder.role ? t(`mailRole_${viewedFolder.role}` as MessageKey) : viewedFolder.name
    : t(place.accountId === null && accounts.length > 1 ? "mailAllInboxes" : "mailRole_inbox");

  const readAll = async (): Promise<void> => {
    setReadingAll(true);
    try {
      const { count } = await client.mailReadAll(target);
      // 看过的正文带着旧标记，丢掉重读；列表由 daemon 的变更通知刷新。
      details.current.clear();
      push({ message: t("mailReadAllDone", { count }), tone: "success" });
    } catch (caught) {
      push({ message: t("mailFlagFailed", { error: errorMessage(caught) }), tone: "danger" });
    } finally {
      setReadingAll(false);
      setConfirmReadAll(false);
      void loadOverview();
      loadList(0).catch(() => undefined);
    }
  };

  const go = (accountId: string | null, folder: string | null): void => {
    if (foldersOpen) showFolders(false);
    setQuery("");
    navigate(mailHref({ accountId, folder }), "replace");
  };
  const open = (id: number | null): void => navigate(mailHref({ ...place, id }), "replace");

  const searching = needle !== "";
  const shown = searching ? (search?.messages ?? null) : list?.key === listKey ? list.messages : null;
  const troubled = troubledAccount(accounts, place.accountId);

  const moveSelection = (event: React.KeyboardEvent): void => {
    if (!shown || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const next = shown[nextIndex(shown.findIndex((item) => item.id === place.id), shown.length, event.key as "ArrowDown" | "ArrowUp")];
    if (!next) return;
    open(next.id);
    rows.current?.querySelector<HTMLElement>(`[data-id="${next.id}"]`)?.focus();
  };

  const dialogs = dialog ? (
    <MailAccountDialog
      account={dialog.account}
      onClose={() => setDialog(null)}
      onSaved={() => {
        setDialog(null);
        void loadOverview();
      }}
      onRemoved={() => {
        setDialog(null);
        details.current.clear();
        navigate("/mail", "replace");
        void loadOverview();
      }}
    />
  ) : null;

  if (overview === null) {
    return (
      <div className="mail mail-blank">
        {loadError ? (
          <EmptyState icon="alert-circle" title={loadError} action={<Button onClick={() => void loadOverview()}>{t("mailRetry")}</Button>} />
        ) : null}
      </div>
    );
  }
  if (accounts.length === 0) {
    return (
      <div className="mail mail-blank">
        <EmptyState
          icon="mail"
          title={t("mailEmptyTitle")}
          description={t("mailEmptyBody")}
          action={<Button variant="primary" onClick={() => setDialog({ account: null })}>{t("mailAdd")}</Button>}
        />
        {dialogs}
      </div>
    );
  }

  return (
    <div className="mail" ref={panes} data-reading={place.id !== null || undefined} data-folders={foldersOpen && place.id === null || undefined}>
      <nav className="mail-sidebar" id="mail-folders" aria-label={t("mailFolders")}
        onKeyDown={(event) => {
          if (event.key === "Escape" && foldersOpen && !event.defaultPrevented) showFolders(false);
        }}>
        <Button className="mail-folder-back" variant="ghost" icon={<Icon name="chevron-left" size={16} />} onClick={() => showFolders(false)}>
          {t("mailBack")}
        </Button>
        <Button
          variant="primary"
          className="mail-write"
          icon={<Icon name="pencil" size={14} />}
          onClick={() => startWriting(blankCompose(place.accountId ?? accounts[0]!.id))}
        >
          {t("mailWrite")}
        </Button>
        <div className="mail-sidebar-scroll">
          {accounts.length > 1 ? (
            <FolderButton
              icon="inbox"
              name={t("mailAllInboxes")}
              unread={accounts.reduce((sum, item) => sum + item.unread, 0)}
              current={place.accountId === null}
              onClick={() => go(null, null)}
            />
          ) : null}
          {accounts.map((item) => (
            <section key={item.id} className="mail-account">
              <header>
                <button
                  type="button"
                  className="mail-account-toggle"
                  title={t(collapsed.includes(item.id) ? "mailExpand" : "mailCollapse", { name: item.email })}
                  aria-expanded={!collapsed.includes(item.id)}
                  onClick={() => toggleAccount(item.id)}
                >
                  <Icon name={collapsed.includes(item.id) ? "chevron-right" : "chevron-down"} size={14} />
                  <span className="mail-account-name">{item.label}</span>
                  {collapsed.includes(item.id) && item.unread > 0 ? <em>{item.unread > 999 ? "999+" : item.unread}</em> : null}
                </button>
                {item.state === "auth" || item.state === "error" ? (
                  <span className="mail-account-alert" title={item.error ?? ""}><Icon name="alert" size={14} /></span>
                ) : null}
                <IconButton className="sm" label={t("mailWriteFrom", { name: item.label })} onClick={() => startWriting(blankCompose(item.id))}>
                  <Icon name="pencil" size={14} />
                </IconButton>
                <IconButton className="sm" label={t("mailEdit", { name: item.label })} onClick={() => setDialog({ account: item })}>
                  <Icon name="settings" size={14} />
                </IconButton>
              </header>
              {collapsed.includes(item.id) ? null : item.folders.map((folder) => (
                <FolderButton
                  key={folder.path}
                  icon={folder.role ? ROLE_ICONS[folder.role] : "folder"}
                  name={folder.role ? t(`mailRole_${folder.role}` as MessageKey) : folder.name}
                  unread={folder.role === "inbox" || folder.role === null ? folder.unread : 0}
                  depth={folder.role ? 0 : folder.depth}
                  disabled={!folder.selectable}
                  current={
                    folder.role === "inbox"
                      ? place.folder === null && (place.accountId === item.id || (place.accountId === null && accounts.length === 1))
                      : place.accountId === item.id && place.folder === folder.path
                  }
                  onClick={() => go(item.id, folder.role === "inbox" ? null : folder.path)}
                />
              ))}
            </section>
          ))}
        </div>
        <Button variant="ghost" size="sm" className="mail-add" icon={<Icon name="plus" size={14} />} onClick={() => setDialog({ account: null })}>
          {t("mailAdd")}
        </Button>
      </nav>

      <section className="mail-list" aria-label={t("mailList")}>
        <div className="mail-phone-head">
          <Button className="mail-folder-switch" variant="ghost" icon={<Icon name="panel-left" />}
            aria-controls="mail-folders" aria-expanded={foldersOpen} aria-label={t("mailFolders")} onClick={() => showFolders(true)}>
            <span>{viewedName}</span>
          </Button>
          <Button variant="primary" icon={<Icon name="pencil" size={15} />}
            onClick={() => startWriting(blankCompose(place.accountId ?? accounts[0]!.id))}>
            {t("mailWrite")}
          </Button>
        </div>
        <div className="mail-list-head">
          <SearchField value={query} onChange={setQuery} placeholder={t("mailSearch")} label={t("mailSearch")} onSubmit={() => void searchServer()} />
          <IconButton className={refreshing ? "is-spinning" : ""} label={t(refreshing ? "mailSyncing" : "mailRefresh")} disabled={refreshing} onClick={() => void refresh()}>
            <Icon name="refresh" />
          </IconButton>
        </div>
        {searching ? (
          <div className="mail-list-search">
            {search?.remote ? (
              <span>{t("mailSearchServerDone")}</span>
            ) : (
              <Button variant="ghost" size="sm" loading={searchingServer} onClick={() => void searchServer()}>
                {t(searchingServer ? "mailSearchingServer" : "mailSearchServer")}
              </Button>
            )}
          </div>
        ) : (
          <div className="mail-filter-row">
            <Segmented
              className="mail-filter"
              label={t("mailFilterLabel")}
              value={filter}
              onChange={(value) => setFilter(value as Filter)}
              options={FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))}
            />
            <Button variant="ghost" size="sm" disabled={viewedUnread === 0} onClick={() => setConfirmReadAll(true)}>{t("mailReadAll")}</Button>
          </div>
        )}
        {searching
          ? search?.failed.map((item) => (
              <Banner key={item.accountId} tone="warn">
                {t("mailSearchServerFailed", { name: accounts.find((row) => row.id === item.accountId)?.label ?? "", error: item.message })}
              </Banner>
            ))
          : troubled ? (
              <Banner
                tone="warn"
                actionBelow
                action={
                  troubled.state === "auth" ? (
                    <Button size="sm" onClick={() => setDialog({ account: troubled })}>{t("mailFixPassword")}</Button>
                  ) : (
                    <Button size="sm" loading={refreshing} onClick={() => void refresh()}>{t("mailRetry")}</Button>
                  )
                }
              >
                {accounts.length > 1 ? `${troubled.label}：` : ""}{troubled.error}
              </Banner>
            ) : null}
        <div
          ref={rows}
          className="mail-rows"
          onKeyDown={moveSelection}
          onScroll={(event) => {
            const box = event.currentTarget;
            if (!searching && moreError === null && box.scrollHeight - box.scrollTop - box.clientHeight < 400) void loadMore();
          }}
        >
          {shown?.map((item) => (
            <MessageRow
              key={item.id}
              item={item}
              current={item.id === place.id}
              accountName={place.accountId === null && accounts.length > 1 ? (accounts.find((row) => row.id === item.accountId)?.label ?? null) : null}
              time={formatRelative(item.date, language, timeZone)}
              onOpen={() => open(item.id)}
            />
          ))}
          {shown !== null && shown.length === 0 ? (
            <EmptyState size="sm" icon={searching ? "search-x" : "inbox"} title={emptyTitle(searching, filter, needle, accounts, account, t)} />
          ) : null}
          {!searching && list?.key === listKey && (list.cursor !== null || list.olderOnServer) ? (
            <div className="mail-more">
              {moreError ? <p>{t("mailLoadOlderFailed", { error: moreError })}</p> : null}
              <Button variant="ghost" size="sm" loading={loadingMore} onClick={() => void loadMore()}>{t("mailLoadOlder")}</Button>
            </div>
          ) : null}
        </div>
      </section>

      <section className="mail-reader" aria-label={t("mailBodyTitle")}>
        {place.id !== null ? (
          <Button variant="ghost" size="sm" className="mail-back" icon={<Icon name="chevron-left" size={14} />} onClick={() => open(null)}>
            {t("mailBack")}
          </Button>
        ) : null}
        {place.id === null ? (
          <EmptyState icon="mail-open" title={t("mailPickTitle")} />
        ) : detailError ? (
          <EmptyState icon="alert-circle" title={detailError} action={<Button onClick={() => setOpenAttempt((value) => value + 1)}>{t("mailRetry")}</Button>} />
        ) : detail && detail.id === place.id ? (
          <MailReader
            key={detail.id}
            detail={detail}
            others={hasOthers(detail, accounts)}
            onFlag={(patch) => void flag(detail.id, patch)}
            onReply={reply}
            onEditDraft={
              accounts.find((item) => item.id === detail.accountId)?.folders.find((item) => item.path === detail.folder)?.role === "drafts"
                ? () => void editDraft(detail.id)
                : null
            }
          />
        ) : (
          <p className="mail-reader-loading">{t("mailLoading")}</p>
        )}
      </section>
      <ConfirmDialog
        open={confirmReadAll}
        onClose={() => { if (!readingAll) setConfirmReadAll(false); }}
        onConfirm={() => void readAll()}
        title={t("mailReadAllTitle", { name: viewedName })}
        description={t("mailReadAllBody", { count: viewedUnread })}
        confirmLabel={t("mailReadAll")}
        cancelLabel={t("mailCancel")}
        loading={readingAll}
      />
      {writing ? (
        <MailComposer
          key={writing.key}
          initial={writing.compose}
          resumed={writing.resumed}
          note={writing.note}
          accounts={accounts}
          minimized={minimized}
          onMinimize={setMinimized}
          onDirty={() => { if (writingKey.current === writing.key) writingDirty.current = true; }}
          onClose={(stored) => {
            // 等发送结果时可能已经换成另一封，不能关错。
            if (writingKey.current !== writing.key) return;
            writingDirty.current = false;
            setWriting(null);
            // 草稿已经发出或另存了新的一份，正开着的旧草稿不在了。
            if (stored && activeRef.current && place.id !== null && place.id === writing.compose.draftId) open(null);
          }}
        />
      ) : null}
      {dialogs}
    </div>
  );
}

const FILTERS: ReadonlyArray<{ value: Filter; label: MessageKey }> = [
  { value: "all", label: "mailFilterAll" },
  { value: "unread", label: "mailFilterUnread" },
  { value: "flagged", label: "mailFilterFlagged" },
];

function emptyTitle(
  searching: boolean,
  filter: Filter,
  needle: string,
  accounts: readonly MailAccountView[],
  account: MailAccountView | null,
  t: ReturnType<typeof useDaemon>["t"],
): string {
  if (searching) return t("mailSearchNone", { query: needle });
  if ((account ? [account] : accounts).some((item) => item.state === "syncing")) return t("mailSyncing");
  if (filter === "unread") return t("mailListEmptyUnread");
  return t(filter === "flagged" ? "mailListEmptyFlagged" : "mailListEmpty");
}

function FolderButton({
  icon,
  name,
  unread,
  depth = 0,
  disabled = false,
  current,
  onClick,
}: {
  icon: IconName;
  name: string;
  unread: number;
  depth?: number;
  disabled?: boolean;
  current: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="mail-folder"
      disabled={disabled}
      title={name}
      {...(current ? { "aria-current": "page" as const } : {})}
      {...(depth > 0 ? { style: { paddingLeft: 10 + Math.min(depth, 4) * 12 } } : {})}
      onClick={onClick}
    >
      <Icon name={icon} size={15} />
      <span>{name}</span>
      {unread > 0 ? <em>{unread > 999 ? "999+" : unread}</em> : null}
    </button>
  );
}

function MessageRow({
  item,
  current,
  accountName,
  time,
  onOpen,
}: {
  item: MailSummary;
  current: boolean;
  accountName: string | null;
  time: string;
  onOpen: () => void;
}) {
  const { t } = useDaemon();
  return (
    <button
      type="button"
      className={item.seen ? "mail-row" : "mail-row is-unread"}
      data-id={item.id}
      {...(current ? { "aria-current": "true" as const } : {})}
      onClick={onOpen}
    >
      <span className="mail-row-top">
        {item.seen ? null : <span className="mail-dot" role="img" aria-label={t("mailUnread")} />}
        <span className="mail-row-from">{addressName(item.from) || t("mailUnknownSender")}</span>
        <time>{time}</time>
      </span>
      <span className="mail-row-subject">
        <span>{item.subject || t("mailNoSubject")}</span>
        {item.hasAttachments ? <span role="img" aria-label={t("mailHasAttachments")}><Icon name="paperclip" size={13} /></span> : null}
        {item.flagged ? <span className="mail-star is-on" role="img" aria-label={t("mailFilterFlagged")}><Icon name="star" size={13} /></span> : null}
      </span>
      <span className="mail-row-snippet">
        {accountName ? <em>{accountName}</em> : null}
        {item.snippet}
      </span>
    </button>
  );
}
