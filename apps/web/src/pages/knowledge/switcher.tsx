import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Highlight } from "../../components/command-palette.js";
import { Icon } from "../../components/icons.js";
import { Kbd } from "../../components/kbd.js";
import type { MessageKey } from "../../i18n/messages.js";
import { useImeGuard } from "../../lib/ime-guard.js";
import { fuzzyFilter, type FlatPage } from "./logic.js";
import { PageGlyph } from "./page-tree.js";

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
  search: (query: string) => Promise<Array<{ pageId: string; title: string; excerpt: string }>>;
  onPick: (id: string) => void;
  onClose: () => void;
  t: Translate;
}): ReactNode {
  const [input, setInput] = useState("");
  const [active, setActive] = useState(0);
  const [hits, setHits] = useState<Array<{ pageId: string; title: string; excerpt: string }>>([]);
  const field = useRef<HTMLInputElement>(null);
  const ime = useImeGuard();
  const query = input.trim();

  useEffect(() => field.current?.focus(), []);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (query === "") {
      setHits([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      search(query)
        .then((found) => alive && setHits(found))
        .catch(() => alive && setHits([]));
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, search]);

  const groups = useMemo(() => {
    const byId = new Map(pages.map((page) => [page.id, page]));
    const entry = (page: FlatPage, detail?: string): Entry => ({ id: page.id, title: page.title, icon: page.icon, object: page.object, detail: detail ?? paths.get(page.id) ?? "" });
    if (query === "") {
      const recent = recents.flatMap((id) => byId.get(id) ?? []).slice(0, 8);
      return [{ label: recent.length > 0 ? t("knowledgeRecent") : t("knowledgeSwitcherPages"), items: (recent.length > 0 ? recent : pages.slice(0, 12)).map((page) => entry(page)) }];
    }
    const titled = fuzzyFilter(pages, query, 8);
    const seen = new Set(titled.map((page) => page.id));
    const content = hits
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

  let index = -1;
  return (
    <div className="knowledge-scrim" onMouseDown={onClose} role="presentation">
      <div className="knowledge-switcher" role="dialog" aria-modal="true" aria-label={t("knowledgeSwitcherTitle")} onMouseDown={(event) => event.stopPropagation()}>
        <div className="knowledge-switcher-head">
          <Icon name="search" size={16} />
          <input
            ref={field}
            type="text"
            placeholder={t("knowledgeSwitcherHint")}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={(event) => {
              // 输入法选词的回车、方向键不算操作。
              if (ime.isComposing(event)) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (flat.length > 0) setActive((current + (event.key === "ArrowDown" ? 1 : -1) + flat.length) % flat.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const picked = flat[current];
                if (picked) onPick(picked.id);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            }}
          />
        </div>
        <div className="knowledge-switcher-list" role="listbox">
          {groups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label}>
              <div className="knowledge-switcher-group">{group.label}</div>
              {group.items.map((item) => {
                index += 1;
                const at = index;
                return (
                  <button
                    key={item.id}
                    ref={at === current ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                    type="button"
                    role="option"
                    aria-selected={at === current}
                    className={at === current ? "is-active" : ""}
                    // 用 move 而不是 enter:键盘滚动列表时,停着不动的鼠标不抢选中项。
                    onMouseMove={() => at !== current && setActive(at)}
                    onClick={() => onPick(item.id)}
                  >
                    <PageGlyph icon={item.icon} object={item.object} />
                    <span className="knowledge-switcher-text">
                      <span className="knowledge-switcher-title">
                        <Highlight text={item.title || t("knowledgeUntitled")} query={query} />
                      </span>
                      {item.detail !== "" ? (
                        <span className="knowledge-switcher-detail">
                          <Highlight text={item.detail} query={query} />
                        </span>
                      ) : null}
                    </span>
                    {at === current ? <Icon name="corner-down-left" size={14} /> : null}
                  </button>
                );
              })}
            </div>
          ))}
          {flat.length === 0 ? <p className="knowledge-hint">{t("knowledgeSwitcherEmpty")}</p> : null}
        </div>
        <footer className="knowledge-switcher-foot">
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
    </div>
  );
}
