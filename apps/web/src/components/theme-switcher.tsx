import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useDaemon } from "../daemon-context.js";
import type { MessageKey } from "../i18n/messages.js";
import { THEME_CHOICES, type ThemeChoice } from "../lib/theme.js";
import { useTheme } from "../theme-context.js";
import { Icon } from "./icons.js";
import { Popover } from "./popover.js";
import { Tooltip } from "./tooltip.js";

export const THEME_LABEL_KEYS: Record<ThemeChoice, MessageKey> = {
  system: "themeSystem",
  light: "themeLight",
  dark: "themeDark",
  dopamine: "themeDopamine",
  aurora: "themeAurora",
  obsidian: "themeObsidian",
  celadon: "themeCeladon",
  sandstone: "themeSandstone",
};

export const THEME_SUB_KEYS: Record<ThemeChoice, MessageKey> = {
  system: "themeSubSystem",
  light: "themeSubLight",
  dark: "themeSubDark",
  dopamine: "themeSubDopamine",
  aurora: "themeSubAurora",
  obsidian: "themeSubObsidian",
  celadon: "themeSubCeladon",
  sandstone: "themeSubSandstone",
};

function ThemePreview({ theme }: { theme: ThemeChoice }) {
  const panes = theme === "system" ? ["light", "dark"] : [theme];
  return (
    <span className="theme-preview" aria-hidden="true">
      {panes.map((pane) => (
        <span key={pane} className="theme-window" data-theme={pane}>
          <span className="theme-rail" />
          <span className="theme-stage">
            <span className="theme-toolbar" />
            <span className="theme-line" />
            <span className="theme-line short" />
          </span>
        </span>
      ))}
    </span>
  );
}

export function ThemeGrid({ focusSelected = false }: { focusSelected?: boolean }) {
  const { t } = useDaemon();
  const { choice, setChoice } = useTheme();
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!focusSelected) return;
    const frame = window.requestAnimationFrame(() => {
      listRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusSelected]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(" ").length;
    const count = THEME_CHOICES.length;
    const current = THEME_CHOICES.indexOf(choice);
    const targets: Record<string, number> = {
      ArrowUp: current - columns, ArrowDown: current + columns,
      ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: count - 1,
    };
    const target = targets[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const index = (target + count) % count;
    const next = THEME_CHOICES[index];
    if (!next) return;
    setChoice(next);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[index]?.focus();
  };

  return (
    <div ref={listRef} className="theme-grid" role="radiogroup" aria-label={t("themeLabel")} onKeyDown={onKeyDown}>
      {THEME_CHOICES.map((theme) => (
        <button
          key={theme}
          type="button"
          role="radio"
          aria-checked={choice === theme}
          tabIndex={choice === theme ? 0 : -1}
          className="theme-option"
          onClick={() => setChoice(theme)}
        >
          <ThemePreview theme={theme} />
          <span className="theme-name">
            {t(THEME_LABEL_KEYS[theme])}
            {choice === theme ? <Icon name="check" size={14} /> : null}
          </span>
          <span className="theme-sub">{t(THEME_SUB_KEYS[theme])}</span>
        </button>
      ))}
    </div>
  );
}

export function ThemeSwitcher({ shortcut }: { shortcut: string }) {
  const { t } = useDaemon();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  return (
    <Popover
      open={open}
      onClose={close}
      label={t("themeQuickSwitch")}
      className="theme-pop"
      trigger={
        <Tooltip content={t("themeQuickSwitch")} shortcut={shortcut} disabled={open}>
          <button
            type="button"
            className={open ? "icon-btn is-active-pop" : "icon-btn"}
            aria-label={t("themeQuickSwitch")}
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
          >
            <Icon name="palette" />
          </button>
        </Tooltip>
      }
    >
      <div className="theme-pop-head">{t("themeQuickSwitch")}</div>
      <ThemeGrid focusSelected />
    </Popover>
  );
}
