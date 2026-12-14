import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Highlight } from "../../components/command-palette.js";
import { Dialog } from "../../components/dialog.js";
import { Icon } from "../../components/icons.js";
import { SearchField } from "../../components/input.js";
import { Kbd } from "../../components/kbd.js";
import type { MessageKey } from "../../i18n/messages.js";
import { useImeGuard } from "../../lib/ime-guard.js";
import { nextIndex } from "../../lib/list-nav.js";
import { fuzzyFilter, type FlatPage } from "./logic.js";
import { PageGlyph } from "./page-tree.js";
import { usePageSearch, type PageSearch } from "./use-page-search.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

interface Entry {
  id: string;
  title: string;
  icon: string | null;
  object: "page" | "database";
  /** 所在路径,或正文里命中的片段。 */
  detail: string;
}

/** ⌘P:空着时列最近打开的页面;输入后先按标题找,再补上正文里命中的页面。 */
export function Switcher({
  pages,
  paths,
  recents,
  search,
  onPick,
  onClose,
  t,
}: {
  pages: readonly FlatPage[];
  paths: ReadonlyMap<string, string>;
  recents: readonly string[];
  search: PageSearch;
  onPick: (id: string) => void;
  onClose: () => void;
  t: Translate;
}): ReactNode {
  const [input, setInput] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const keyboard = useRef(true);
  const ime = useImeGuard();
  const query = input.trim();
  const { hits, pending, failed, retry } = usePageSearch(query, search, 180);

  const groups = useMemo(() => {
    const byId = new Map(pages.map((page) => [page.id, page]));
    const entry = (page: FlatPage, detail?: string): Entry => ({ id: page.id, title: page.title, icon: page.icon, object: page.object, detail: detail ?? paths.get(page.id) ?? "" });
    if (query === "") {
      const recent = recents.flatMap((id) => byId.get(id) ?? []).slice(0, 8);
      return [{ label: recent.length > 0 ? t("knowledgeRecent") : t("knowledgeSwitcherPages"), items: (recent.length > 0 ? recent : pages.slice(0, 12)).map((page) => entry(page)) }];
    }
    const titled = fuzzyFilter(pages, query, 8);
    const seen = new Set(titled.map((page) => page.id));
    const content = (hits ?? [])
      .filter((hit) => !seen.has(hit.pageId))
      .slice(0, 8)
      .map((hit) => entry(byId.get(hit.pageId) ?? { id: hit.pageId, title: hit.title, icon: null, object: "page", depth: 0 }, hit.excerpt));
    return [
      { label: t("knowledgeSwitcherPages"), items: titled.map((page) => entry(page)) },
      { label: t("knowledgeSwitcherContent"), items: content },
    ].filter((group) => group.items.length > 0);
  }, [hits, pages, paths, query, recents, t]);
  const flat = groups.flatMap((group) => group.items);
  const current = Math.min(active, Math.max(0, flat.length - 1));
  useLayoutEffect(() => {
    if (keyboard.current) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, query, flat.length]);

  let index = -1;
  return (
    <Dialog open onClose={onClose} title={t("knowledgeSwitcherTitle")} size="lg" placement="top" className="palette-dialog knowledge-switcher">
      <div className="palette">
        <div
          className="palette-search"
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyDown={(event) => {
            if (!(event.target instanceof HTMLInputElement)) return;
            if (ime.isComposing(event) || event.nativeEvent.keyCode === 229) {
              event.stopPropagation();
              return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
              event.preventDefault();
              keyboard.current = true;
              if (flat.length) setActive(nextIndex(current, flat.length, event.key));
            } else if (event.key === "Enter") {
              event.preventDefault();
              const picked = flat[current];
              if (picked) onPick(picked.id);
            }
          }}
        >
          <SearchField
            label={t("knowledgeSwitcherHint")}
            placeholder={t("knowledgeSwitcherHint")}
            value={input}
            onChange={(value) => {
              setInput(value);
              setActive(0);
              keyboard.current = true;
              list.current?.scrollTo(0, 0);
            }}
            inputProps={{
              role: "combobox",
              "aria-autocomplete": "list",
              "aria-expanded": true,
              "aria-controls": listId,
              "aria-activedescendant": flat.length ? `${listId}-${current}` : undefined,
            }}
          />
        </div>
        <div className="palette-list" ref={list} id={listId} role="listbox" aria-label={t("knowledgeSwitcherTitle")} aria-busy={pending}>
          {groups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label}>
              <div className="palette-group">{group.label}</div>
              {group.items.map((item) => {
                index += 1;
                const at = index;
                return (
                  <button
                    key={item.id}
                    id={`${listId}-${at}`}
                    tabIndex={-1}
                    type="button"
                    role="option"
                    aria-selected={at === current}
                    className={at === current ? "palette-item is-active" : "palette-item"}
                    // 用 move 而不是 enter:键盘滚动列表时,停着不动的鼠标不抢选中项。
                    onMouseMove={() => {
                      keyboard.current = false;
                      if (at !== current) setActive(at);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onPick(item.id)}
                  >
                    <PageGlyph icon={item.icon} object={item.object} />
                    <span className="palette-copy">
                      <strong>
                        <Highlight text={item.title || t("knowledgeUntitled")} query={query} />
                      </strong>
                      {item.detail !== "" ? (
                        <small>
                          <Highlight text={item.detail} query={query} />
                        </small>
                      ) : null}
                    </span>
                    {at === current ? <Icon name="corner-down-left" size={14} /> : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {pending || failed || !flat.length ? (
          <div className="knowledge-search-status" role="status">
            {t(pending ? "knowledgeSearching" : failed ? "knowledgeSearchFailed" : "knowledgeSwitcherEmpty")}
            {failed ? <button type="button" onClick={() => { list.current?.parentElement?.querySelector("input")?.focus(); retry(); }}>{t("retry")}</button> : null}
          </div>
        ) : null}
        <footer className="palette-foot">
          <span>
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> {t("knowledgeKeySelect")}
          </span>
          <span>
            <Kbd>↵</Kbd> {t("knowledgeKeyOpen")}
          </span>
          <span>
            <Kbd>esc</Kbd> {t("knowledgeClose")}
          </span>
        </footer>
      </div>
    </Dialog>
  );
}
