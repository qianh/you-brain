import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useDaemon } from "../daemon-context.js";
import type { MessageKey } from "../i18n/messages.js";
import { THEME_CHOICES, THEME_GROUPS, type ThemeChoice } from "../lib/theme.js";
import { atelier, isAtelier, type AtelierTheme } from "../lib/atelier.js";
import { useTheme } from "../theme-context.js";
import { Icon } from "./icons.js";
import { Popover } from "./popover.js";
import { Tooltip } from "./tooltip.js";

const THEME_LABEL_KEYS: Record<Exclude<ThemeChoice, AtelierTheme>, MessageKey> = {
  system: "themeSystem",
  light: "themeLight",
  dark: "themeDark",
  dopamine: "themeDopamine",
  aurora: "themeAurora",
  obsidian: "themeObsidian",
  celadon: "themeCeladon",
  sandstone: "themeSandstone",
};

const THEME_SUB_KEYS: Record<Exclude<ThemeChoice, AtelierTheme>, MessageKey> = {
  system: "themeSubSystem",
  light: "themeSubLight",
  dark: "themeSubDark",
  dopamine: "themeSubDopamine",
  aurora: "themeSubAurora",
  obsidian: "themeSubObsidian",
  celadon: "themeSubCeladon",
  sandstone: "themeSubSandstone",
};

export function themeLabel(theme: ThemeChoice, language: "zh" | "en", translate: (key: MessageKey) => string): string {
  return isAtelier(theme) ? atelier[theme][language] : translate(THEME_LABEL_KEYS[theme]);
}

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
  const { t, language } = useDaemon();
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
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'));
    const count = THEME_CHOICES.length;
    const current = THEME_CHOICES.indexOf(choice);
    const targets: Record<string, number> = {
      ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: count - 1,
    };
    const selected = buttons[current];
    if (selected && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const rows = [...new Set(buttons.map((button) => button.offsetTop))];
      const row = rows.indexOf(selected.offsetTop);
      const next = rows[(row + (event.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length];
      const distance = (button: HTMLElement) => Math.abs(button.offsetLeft + button.offsetWidth / 2 - selected.offsetLeft - selected.offsetWidth / 2);
      const nearest = buttons.filter((button) => button.offsetTop === next).sort((left, right) => distance(left) - distance(right))[0];
      if (nearest) targets[event.key] = buttons.indexOf(nearest);
    }
    const target = targets[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const index = (target + count) % count;
    const next = THEME_CHOICES[index];
    if (!next) return;
    setChoice(next);
    buttons[index]?.focus();
  };

  return (
    <div ref={listRef} className="theme-groups" role="radiogroup" aria-label={t("themeLabel")} onKeyDown={onKeyDown}>
      {THEME_GROUPS.map((group) => (
        <div className="theme-group" key={group.en}>
          <div className="theme-group-title">{group[language]}</div>
          <div className="theme-grid">
            {group.choices.map((theme) => (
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
                  {themeLabel(theme, language, t)}
                  {choice === theme ? <Icon name="check" size={14} /> : null}
                </span>
                <span className="theme-sub">
                  {isAtelier(theme) ? atelier[theme][language === "en" ? "detail" : "subtitle"] : t(THEME_SUB_KEYS[theme])}
                </span>
              </button>
            ))}
          </div>
        </div>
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
