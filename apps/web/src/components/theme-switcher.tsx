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

function SwatchOrb({ theme }: { theme: ThemeChoice }) {
  if (theme === "system") {
    return (
      <span className="theme-orb is-split" aria-hidden="true">
        <span className="theme-orb-half" data-theme="light">
          <span className="theme-orb-dot" />
        </span>
        <span className="theme-orb-half" data-theme="dark">
          <span className="theme-orb-dot" />
        </span>
      </span>
    );
  }
  return (
    <span className="theme-orb" data-theme={theme} aria-hidden="true">
      <span className="theme-orb-dot" />
    </span>
  );
}

export function ThemeSwitcher({ shortcut }: { shortcut: string }) {
  const { t } = useDaemon();
  const { choice, setChoice } = useTheme();
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  // 引用要稳定：Popover 在 onClose 变化时会把焦点还给触发按钮，切一次主题就丢焦点。
  const close = useCallback(() => setOpen(false), []);

  // 打开后焦点落在当前主题上，上下键直接可用。面板先隐藏定位，下一帧才能拿焦点。
  useEffect(() => {
    if (!open) return undefined;
    const frame = window.requestAnimationFrame(() => {
      listRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const index = (THEME_CHOICES.indexOf(choice) + delta + THEME_CHOICES.length) % THEME_CHOICES.length;
    const next = THEME_CHOICES[index];
    if (!next) return;
    setChoice(next);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[index]?.focus();
  };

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
      <div ref={listRef} className="theme-pop-list" role="radiogroup" aria-label={t("themeLabel")} onKeyDown={onKeyDown}>
        {THEME_CHOICES.map((theme) => {
          const selected = choice === theme;
          return (
            <button
              key={theme}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              className={selected ? "theme-pop-item is-selected" : "theme-pop-item"}
              onClick={() => {
                setChoice(theme);
              }}
            >
              <SwatchOrb theme={theme} />
              <span className="theme-pop-copy">
                <span className="theme-pop-name">{t(THEME_LABEL_KEYS[theme])}</span>
                <span className="theme-pop-sub">{t(THEME_SUB_KEYS[theme])}</span>
              </span>
              {selected ? (
                <span className="theme-pop-check">
                  <Icon name="check" size={14} />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </Popover>
  );
}
