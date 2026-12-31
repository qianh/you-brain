import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { NotionSearchHitView, SearchHit } from "@you-brain/core/http/types.js";

import { useDaemon } from "../daemon-context.js";
import { formatRelative } from "../lib/format.js";
import { nextIndex, type ListKey } from "../lib/list-nav.js";
import { PALETTE_GROUP_LIMIT, matchTopics, oneLine } from "../lib/palette.js";
import { searchHref, settingsHref, topicHref } from "../lib/route.js";
import { useRoute } from "../router.js";
import { useTheme } from "../theme-context.js";
import { atelier, atelierThemes, isAtelier } from "../lib/atelier.js";
import { Dialog } from "./dialog.js";
import { Icon, type IconName } from "./icons.js";
import { SearchField } from "./input.js";
import { Kbd } from "./kbd.js";
import { SourceTile } from "./tile.js";
import { useToast } from "./toast.js";

interface PaletteItem {
  id: string;
  group: string;
  title: string;
  hint?: string;
  icon: ReactNode;
  excerpt?: string;
  aside?: string;
  run: () => void;
}

function matches(label: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") return true;
  return label.toLocaleLowerCase().includes(needle);
}

export function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  if (needle === "") return <>{text}</>;
  const index = text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (index < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + needle.length)}</mark>
      {text.slice(index + needle.length)}
    </>
  );
}

export function CommandPalette({
  open,
  onClose,
  initialQuery = "",
  tabTarget,
}: {
  open: boolean;
  onClose: () => void;
  initialQuery?: string;
  tabTarget: (href: string) => string;
}) {
  const { client, language, timeZone, topics, t } = useDaemon();
  const { navigate } = useRoute();
  const { setChoice } = useTheme();
  const { push } = useToast();
  const [query, setQuery] = useState(initialQuery);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [pages, setPages] = useState<NotionSearchHitView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const keyboard = useRef(true);

  const changeQuery = (value: string): void => {
    if (value === query) return;
    setQuery(value);
    setHits([]);
    setPages([]);
    setSelectedId(null);
    keyboard.current = true;
    listRef.current?.scrollTo(0, 0);
  };

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q.length < 2) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void client
        .search({ query: q, limit: 5 })
        .then((response) => {
          if (!cancelled) setHits(response.results.slice(0, 5));
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        });
      void client
        .notionSearch(q, PALETTE_GROUP_LIMIT)
        .then((response) => {
          if (!cancelled) setPages(response.hits.slice(0, PALETTE_GROUP_LIMIT));
        })
        .catch(() => {
          // 没接知识库时这个接口会报错，那一组不出现就行。
          if (!cancelled) setPages([]);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, client]);

  const go = (href: string): void => {
    navigate(href);
    onClose();
  };

  const items = useMemo(() => {
    const list: PaletteItem[] = [];
    const q = query.trim();
    if (q.length >= 2) {
      // First row on purpose: Enter after typing should show the full result page, not
      // open whichever result happened to rank first. No group header above it.
      list.push({
        id: "search-all",
        group: "",
        title: t("cmdSearchAll", { query: q }),
        icon: <Icon name="search" />,
        run: () => go(searchHref(q)),
      });
      for (const page of pages) {
        list.push({
          id: `page-${page.pageId}`,
          group: t("cmdKnowledge"),
          title: page.title.trim() || t("cmdUntitled"),
          hint: oneLine(page.excerpt),
          icon: <Icon name="book-open" />,
          run: () => go(`/knowledge?id=${encodeURIComponent(page.pageId)}`),
        });
      }
      for (const topic of matchTopics(topics, q)) {
        list.push({
          id: `topic-${topic.topicId}`,
          group: t("cmdTopics"),
          title: topic.name,
          hint: topic.summary,
          icon: <Icon name="book" />,
          run: () => go(topicHref(topic.zone, topic.topicId)),
        });
      }
      for (const hit of hits) {
        list.push({
          id: `hit-${hit.conversationId}`,
          group: t("cmdSessions"),
          title: hit.excerpt.split("\n")[0] ?? hit.excerpt,
          excerpt: hit.excerpt,
          aside: formatRelative(hit.updatedAt, language, timeZone),
          icon: <SourceTile source={hit.source} size="sm" />,
          run: () => go(searchHref(q)),
        });
      }
    } else if (q === "") {
      const recent = [...topics].sort((a, b) => (b.lastActive ?? "").localeCompare(a.lastActive ?? "")).slice(0, 3);
      for (const topic of recent) {
        list.push({
          id: `topic-${topic.topicId}`,
          group: t("cmdRecent"),
          title: topic.name,
          hint: topic.summary,
          icon: <Icon name="book" />,
          run: () => go(topicHref(topic.zone, topic.topicId)),
        });
      }
    }
    const jumps: Array<{ href: string; label: string; icon: IconName }> = [
      { href: "/search", label: t("navSearch"), icon: "search" },
      { href: "/deck", label: t("navDeck"), icon: "command" },
      { href: "/todos", label: t("navTasks"), icon: "check-circle" },
      { href: "/dpaas", label: t("navDpaas"), icon: "send" },
      { href: "/knowledge", label: t("navKnowledge"), icon: "book-open" },
      { href: "/mail", label: t("navMail"), icon: "mail" },
      { href: "/today", label: t("navToday"), icon: "calendar" },
      { href: "/topics", label: t("topicsBook"), icon: "book" },
      { href: settingsHref("portrait"), label: t("navPortrait"), icon: "user" },
      { href: "/status", label: t("navStatus"), icon: "activity" },
      { href: settingsHref("account"), label: t("navSettings"), icon: "settings" },
      { href: settingsHref("appearance"), label: t("navAppearance"), icon: "palette" },
    ];
    for (const jump of jumps) {
      if (!matches(jump.label, q)) continue;
      list.push({
        id: `jump-${jump.href}`,
        group: t("cmdJumps"),
        title: jump.label,
        icon: <Icon name={jump.icon} />,
        run: () => go(tabTarget(jump.href)),
      });
    }
    if (q !== "") {
      const actions: Array<{ id: string; label: string; icon: IconName; run: () => void }> = [
        {
          id: "sync",
          label: t("cmdSync"),
          icon: "refresh",
          run: () => {
            void client
              .sync()
              .then(() => push({ message: t("syncStarted"), tone: "success" }))
              .catch(() => push({ message: t("syncFailed"), tone: "danger" }));
            onClose();
          },
        },
        {
          id: "refresh",
          label: t("reload"),
          icon: "refresh",
          run: () => {
            onClose();
            window.dispatchEvent(new CustomEvent("you-brain-refresh"));
          },
        },
        { id: "light", label: t("cmdThemeToLight"), icon: "sun", run: () => { setChoice("light"); onClose(); } },
        { id: "dark", label: t("cmdThemeToDark"), icon: "moon", run: () => { setChoice("dark"); onClose(); } },
        { id: "system", label: t("cmdThemeToSystem"), icon: "monitor", run: () => { setChoice("system"); onClose(); } },
        ...atelierThemes.map((id) => ({
          id, label: language === "zh" ? `切换到${atelier[id].zh}主题` : `Switch to ${atelier[id].en}`,
          icon: "palette" as const, run: () => { setChoice(id); onClose(); },
        })),
        { id: "dopamine", label: t("cmdThemeToDopamine"), icon: "sparkles", run: () => { setChoice("dopamine"); onClose(); } },
        { id: "aurora", label: t("cmdThemeToAurora"), icon: "sparkles", run: () => { setChoice("aurora"); onClose(); } },
        { id: "obsidian", label: t("cmdThemeToObsidian"), icon: "palette", run: () => { setChoice("obsidian"); onClose(); } },
        { id: "celadon", label: t("cmdThemeToCeladon"), icon: "palette", run: () => { setChoice("celadon"); onClose(); } },
        { id: "sandstone", label: t("cmdThemeToSandstone"), icon: "palette", run: () => { setChoice("sandstone"); onClose(); } },
      ];
      for (const action of actions) {
        const themeGroup = action.id !== "sync" && action.id !== "refresh" && matches(t("themeLabel"), q);
        if (!themeGroup && !matches(action.label, q) && !(isAtelier(action.id) && matches(action.id, q))) continue;
        list.push({
          id: action.id,
          group: t("cmdActions"),
          title: action.label,
          icon: <Icon name={action.icon} />,
          run: action.run,
        });
      }
    }
    return list;
    // go closes over navigate; listed below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, hits, pages, topics, t, language, timeZone, client, navigate, onClose, push, setChoice, tabTarget]);

  const active = Math.max(0, items.findIndex((item) => item.id === selectedId));
  useLayoutEffect(() => {
    if (!open || !keyboard.current) return;
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active, selectedId, query]);

  // 面板关掉再打开时，上次的词还在：全选它，直接输入就是换词，不会接在后面。
  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      keyboard.current = true;
      return;
    }
    const input = document.activeElement;
    if (input instanceof HTMLInputElement && input.closest(".palette-search")) input.select();
  }, [open]);

  const onKey = (event: ReactKeyboardEvent): void => {
    if (!(event.target instanceof HTMLInputElement) || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      keyboard.current = true;
      setSelectedId(items[nextIndex(active, items.length, event.key as ListKey)]?.id ?? null);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = items[active];
      item?.run();
    }
  };

  let lastGroup = "";
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("openPalette")}
      size="lg"
      placement="top"
      className="palette-dialog"
    >
      <div className="palette" onKeyDown={onKey}>
        <div className="palette-search">
          <SearchField
            value={query}
            onChange={changeQuery}
            placeholder={t("cmdPlaceholder")}
            label={t("cmdPlaceholder")}
            inputProps={{
              role: "combobox",
              "aria-controls": listId,
              "aria-expanded": true,
              "aria-autocomplete": "list",
              "aria-activedescendant": items.length ? `${listId}-${active}` : undefined,
            }}
          />
        </div>
        <div className="palette-list" ref={listRef} id={listId} role="listbox" aria-label={t("openPalette")}>
          {items.length === 0 ? <p className="palette-empty">{t("cmdEmpty")}</p> : null}
          {items.map((item, index) => {
            const header = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {header ? <div className="palette-group">{header}</div> : null}
                <button
                  type="button"
                  role="option"
                  id={`${listId}-${index}`}
                  tabIndex={-1}
                  aria-selected={index === active}
                  className={index === active ? "palette-item is-active" : "palette-item"}
                  onMouseMove={() => {
                    keyboard.current = false;
                    setSelectedId(item.id);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={item.run}
                >
                  {item.icon}
                  <span className="palette-copy">
                    <strong>
                      <Highlight text={item.title} query={query} />
                    </strong>
                    {item.hint ? (
                      <small>
                        <Highlight text={item.hint} query={query} />
                      </small>
                    ) : null}
                  </span>
                  {item.aside ? <small>{item.aside}</small> : null}
                </button>
              </div>
            );
          })}
        </div>
      </div>
      <div className="palette-foot">
        <span>
          <Kbd>↑↓</Kbd> {t("kbdSelect")}
        </span>
        <span>
          <Kbd>↵</Kbd> {t("kbdOpen")}
        </span>
        <span>
          <Kbd>esc</Kbd> {t("kbdClose")}
        </span>
      </div>
    </Dialog>
  );
}
