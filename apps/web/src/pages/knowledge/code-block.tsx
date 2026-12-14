import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import type { NotionBlockModel } from "@you-brain/core/http/types.js";

import { Icon } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";
import { highlightCode } from "../../lib/highlight.js";
import { prefs } from "../../lib/prefs.js";
import { DiagramView, useDiagram } from "./diagram.js";
import { NOTION_LANGUAGES, segmentsText } from "./logic.js";
import { MenuPanel } from "./menu-panel.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** 语言菜单里排在最前面的常用项;其余按字母顺序跟在后面。 */
const COMMON_LANGUAGES = ["plain text", "bash", "python", "javascript", "typescript", "json", "yaml", "sql", "markdown", "html", "css", "go", "rust", "java", "swift"];
const ORDERED_LANGUAGES = [...COMMON_LANGUAGES, ...NOTION_LANGUAGES.filter((language) => !COMMON_LANGUAGES.includes(language))];

/** 超过这么多行就先折叠,点「展开」或点进去编辑时显示全部。 */
const FOLD_LINES = 24;

// 「自动换行」是整个知识库共用的显示偏好,切一次所有代码块一起变。
const NOWRAP_KEY = "knowledge-code-nowrap";
const wrapListeners = new Set<() => void>();
const wrapStore = {
  subscribe(listener: () => void): () => void {
    wrapListeners.add(listener);
    return () => wrapListeners.delete(listener);
  },
  get: (): boolean => prefs.getItem(NOWRAP_KEY) !== "1",
  toggle(): void {
    prefs.setItem(NOWRAP_KEY, wrapStore.get() ? "1" : "0");
    for (const listener of wrapListeners) listener();
  },
};

/** 可搜索的语言菜单。 */
function LanguageMenu({ current, t, onPick, onClose }: { current: string; t: Translate; onPick: (language: string) => void; onClose: () => void }): ReactNode {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const needle = query.trim().toLowerCase();
  const all = ORDERED_LANGUAGES.includes(current) ? ORDERED_LANGUAGES : [current, ...ORDERED_LANGUAGES];
  const options = all.filter((language) => language.includes(needle));
  return (
    <MenuPanel className="nb-code-languages" label={t("knowledgeCodeLanguage")} onClose={onClose}>
      <input
        className="nb-menu-filter"
        autoFocus
        value={query}
        placeholder={t("knowledgeCodeLanguageSearch")}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || options.length === 0) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setActive((value) => (value + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
          } else if (event.key === "Enter") {
            event.preventDefault();
            const picked = options[active];
            if (picked) onPick(picked);
          }
        }}
      />
      <div className="nb-menu-scroll">
        {options.map((language, index) => (
          <button
            key={language}
            ref={index === active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
            type="button"
            role="menuitemradio"
            aria-checked={language === current}
            className={index === active ? "is-active" : ""}
            onMouseMove={() => index !== active && setActive(index)}
            onClick={() => onPick(language)}
          >
            {language}
            {language === current ? <span className="nb-menu-key"><Icon name="check" size={14} /></span> : null}
          </button>
        ))}
        {options.length === 0 ? <div className="nb-slash-empty">{t("knowledgeCodeLanguageEmpty")}</div> : null}
      </div>
    </MenuPanel>
  );
}

/** 代码块行内编辑(Notion 同款):直接在块里改,语法高亮跟着变,停顿后自动保存。 */
export function CodeBlock({
  block,
  t,
  focusRequested,
  onFocusHandled,
  onSave,
  onEmptyBackspace,
  onEscape,
}: {
  block: Extract<NotionBlockModel, { kind: "code" }>;
  t: Translate;
  focusRequested: boolean;
  onFocusHandled: () => void;
  onSave: (text: string, language: string) => void;
  /** 空代码块里退格:变回普通段落。 */
  onEmptyBackspace: () => void;
  /** Esc:退出编辑并选中整块。 */
  onEscape: () => void;
}): ReactNode {
  const [text, setText] = useState(block.text);
  const [copied, setCopied] = useState(false);
  const [picking, setPicking] = useState(false);
  const [expanded, setExpanded] = useState(false);
  /** mermaid 默认只显示图;点「编辑源码」后源码和图一起显示。 */
  const [sourceOpen, setSourceOpen] = useState(false);
  const wrap = useSyncExternalStore(wrapStore.subscribe, wrapStore.get);
  const area = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<string | null>(null);
  const latest = useRef({ onSave, language: block.language });
  latest.current = { onSave, language: block.language };

  // 别处改了(撤销、同步):不在编辑时跟着更新。
  useEffect(() => {
    if (document.activeElement !== area.current) setText(block.text);
  }, [block.text]);

  const language = block.language || "plain text";
  const diagram = useDiagram(language === "mermaid" ? text : null);
  const isDiagram = language === "mermaid" && text.trim() !== "";
  // 画不出来时源码自动露出来,方便直接改。
  const showSource = !isDiagram || sourceOpen || diagram.error !== null;

  useEffect(() => {
    if (!focusRequested) return;
    if (!showSource) {
      setSourceOpen(true);
      return;
    }
    const el = area.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    onFocusHandled();
  }, [focusRequested, onFocusHandled, showSource]);

  const flush = (): void => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (pending.current === null) return;
    const value = pending.current;
    pending.current = null;
    latest.current.onSave(value, latest.current.language);
  };
  useEffect(() => () => flush(), []);

  const change = (value: string): void => {
    setText(value);
    pending.current = value;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 700);
  };

  const html = useMemo(() => `${highlightCode(text, language)}\n`, [text, language]);
  const lines = useMemo(() => text.split("\n").length, [text]);
  const folded = lines > FOLD_LINES && !expanded;
  const caption = segmentsText(block.caption ?? []);

  /** 方向键在首行/末行继续走到相邻块(和正文一样)。 */
  const leave = (dir: -1 | 1): boolean => {
    const el = area.current;
    if (!el) return false;
    const all = Array.from(document.querySelectorAll<HTMLElement>(".knowledge-blocks [contenteditable='true'], .knowledge-blocks textarea.nb-code-input"));
    const next = all[all.indexOf(el) + dir];
    if (!next) return false;
    flush();
    next.focus();
    if (next instanceof HTMLTextAreaElement) {
      const at = dir > 0 ? 0 : next.value.length;
      next.setSelectionRange(at, at);
    } else {
      const range = document.createRange();
      range.selectNodeContents(next);
      range.collapse(dir > 0);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    return true;
  };

  return (
    <figure className="nb-code nb-code-live" data-wrap={wrap ? "true" : "false"} data-folded={folded ? "true" : "false"} data-diagram={isDiagram ? "true" : undefined}>
      <div className="nb-code-bar">
        <span className="nb-code-language-wrap">
          <button type="button" className="nb-code-language" aria-label={t("knowledgeCodeLanguage")} aria-haspopup="menu" aria-expanded={picking} onClick={() => setPicking(true)}>
            {language}
            <Icon name="chevron-down" size={12} />
          </button>
          {picking ? (
            <LanguageMenu
              current={language}
              t={t}
              onClose={() => setPicking(false)}
              onPick={(next) => {
                setPicking(false);
                if (timer.current) clearTimeout(timer.current);
                pending.current = null;
                setSourceOpen(true);
                onSave(text, next);
              }}
            />
          ) : null}
        </span>
        <span className="nb-code-tools">
          {isDiagram ? (
            <button
              type="button"
              className={showSource ? "is-on" : ""}
              aria-pressed={showSource}
              aria-label={t("knowledgeDiagramSource")}
              title={t("knowledgeDiagramSource")}
              disabled={diagram.error !== null}
              onClick={() => {
                flush();
                setSourceOpen(!sourceOpen);
              }}
            >
              <Icon name="code" size={15} />
            </button>
          ) : null}
          {showSource ? (
            <button type="button" className={wrap ? "is-on" : ""} aria-pressed={wrap} aria-label={t("knowledgeCodeWrap")} title={t("knowledgeCodeWrap")} onClick={wrapStore.toggle}>
              <Icon name="wrap-text" size={15} />
            </button>
          ) : null}
          <button
            type="button"
            className="nb-code-copy"
            aria-label={t("knowledgeCodeCopy")}
            title={t("knowledgeCodeCopy")}
            onClick={() => {
              void navigator.clipboard.writeText(text).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              });
            }}
          >
            <Icon name={copied ? "check" : "copy"} size={15} />
            {copied ? <span role="status">{t("knowledgeCodeCopied")}</span> : null}
          </button>
        </span>
      </div>
      {showSource ? (
        <>
          <div className="nb-code-editor">
            <div className="nb-code-canvas">
              <pre aria-hidden="true">
                <code dangerouslySetInnerHTML={{ __html: html }} />
              </pre>
              <textarea
                ref={area}
                className="nb-code-input"
                value={text}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder={t("knowledgeCodePlaceholder")}
                aria-label={t("knowledgeTypeCode")}
                onFocus={() => {
                  setExpanded(true);
                  setSourceOpen(true);
                }}
                onChange={(event) => change(event.target.value)}
                onBlur={flush}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  const el = event.currentTarget;
                  if (event.key === "Tab") {
                    // Tab 缩进两个空格,Shift+Tab 去掉行首缩进。
                    event.preventDefault();
                    const { selectionStart: start, selectionEnd: end, value } = el;
                    if (event.shiftKey) {
                      const lineStart = value.lastIndexOf("\n", start - 1) + 1;
                      const strip = value.slice(lineStart, lineStart + 2).match(/^ {1,2}/u)?.[0].length ?? 0;
                      if (strip === 0) return;
                      const next = value.slice(0, lineStart) + value.slice(lineStart + strip);
                      change(next);
                      requestAnimationFrame(() => el.setSelectionRange(Math.max(lineStart, start - strip), Math.max(lineStart, end - strip)));
                    } else {
                      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
                      change(next);
                      requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
                    }
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    flush();
                    el.blur();
                    onEscape();
                    return;
                  }
                  if (event.key === "Backspace" && el.value === "") {
                    event.preventDefault();
                    if (timer.current) clearTimeout(timer.current);
                    pending.current = null;
                    onEmptyBackspace();
                    return;
                  }
                  if (event.key === "ArrowUp" && !event.shiftKey && el.selectionStart === el.selectionEnd && !el.value.slice(0, el.selectionStart).includes("\n")) {
                    if (leave(-1)) event.preventDefault();
                    return;
                  }
                  if (event.key === "ArrowDown" && !event.shiftKey && el.selectionStart === el.selectionEnd && !el.value.slice(el.selectionEnd).includes("\n")) {
                    if (leave(1)) event.preventDefault();
                  }
                }}
              />
            </div>
          </div>
          {lines > FOLD_LINES ? (
            <button type="button" className="nb-code-fold" aria-expanded={!folded} onClick={() => setExpanded(folded)}>
              <Icon name="chevron-down" size={13} />
              {folded ? t("knowledgeCodeExpand", { count: lines }) : t("knowledgeCodeCollapse")}
            </button>
          ) : null}
        </>
      ) : null}
      {isDiagram ? <DiagramView state={diagram} caption={caption} t={t} /> : null}
      {caption !== "" ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}
