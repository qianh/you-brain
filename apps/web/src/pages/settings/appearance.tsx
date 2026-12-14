import type { SharedConfig } from "@you-brain/protocol";

import { Card } from "../../components/card.js";
import { Icon } from "../../components/icons.js";
import { Segmented } from "../../components/segmented.js";
import { THEME_LABEL_KEYS, THEME_SUB_KEYS } from "../../components/theme-switcher.js";
import { Toggle } from "../../components/toggle.js";
import { useDaemon } from "../../daemon-context.js";
import { setDeckRenderer, useDeckRenderer } from "../../lib/deck-renderer.js";
import { setDeckViewEnabled, useEnabledDeckViews } from "../../lib/deck-view.js";
import { EMBEDDED } from "../../lib/embedded.js";
import { setSettingsRenderer, useSettingsRenderer } from "../../lib/settings-renderer.js";
import { setTodayRenderer, useTodayRenderer } from "../../lib/today-renderer.js";
import { setSearchRenderer, useSearchRenderer } from "../../lib/search-renderer.js";
import { setStatusRenderer, useStatusRenderer } from "../../lib/status-renderer.js";
import { setTopicsRenderer, useTopicsRenderer } from "../../lib/topics-renderer.js";
import { setTodosRenderer, useTodosRenderer } from "../../lib/todos-renderer.js";
import { THEME_CHOICES } from "../../lib/theme.js";
import { useTheme, type ThemeChoice } from "../../theme-context.js";
import { SettingRow } from "./setting-row.js";

export function AppearanceSection({
  onAppearance,
}: {
  onAppearance: (patch: Partial<SharedConfig["ui"]>) => Promise<void>;
}) {
  const { t, language } = useDaemon();
  const { choice, setChoice } = useTheme();
  const enabledViews = useEnabledDeckViews();
  const dshEnabled = enabledViews.some((item) => item.value === "dsh");
  const museEnabled = enabledViews.some((item) => item.value === "muse");
  const deckRenderer = useDeckRenderer();
  const todosRenderer = useTodosRenderer();
  const settingsRenderer = useSettingsRenderer();
  const todayRenderer = useTodayRenderer();
  const topicsRenderer = useTopicsRenderer();
  const statusRenderer = useStatusRenderer();
  const searchRenderer = useSearchRenderer();

  const moveTheme = (grid: HTMLElement, delta: number): void => {
    const index = (THEME_CHOICES.indexOf(choice) + delta + THEME_CHOICES.length) % THEME_CHOICES.length;
    const next = THEME_CHOICES[index];
    if (!next) return;
    setChoice(next);
    grid.querySelectorAll<HTMLElement>('[role="radio"]')[index]?.focus();
  };

  return (
    <div className="settings-stack">
      <Card>
        <div className="settings-block-label" id="settings-theme-label">
          {t("themeLabel")}
        </div>
        <div
          className="settings-themes"
          role="radiogroup"
          aria-labelledby="settings-theme-label"
          onKeyDown={(event) => {
            if (
              event.key !== "ArrowRight" &&
              event.key !== "ArrowLeft" &&
              event.key !== "ArrowDown" &&
              event.key !== "ArrowUp"
            ) {
              return;
            }
            event.preventDefault();
            // 上下键按实际列数走（宽窗口 4 列，窄窗口 2 列）。
            const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(" ").length;
            const delta =
              event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : event.key === "ArrowDown" ? columns : -columns;
            moveTheme(event.currentTarget, delta);
          }}
        >
          {THEME_CHOICES.map((theme) => {
            const selected = choice === theme;
            const label = t(THEME_LABEL_KEYS[theme]);
            const subtitle = t(THEME_SUB_KEYS[theme]);
            return (
              <button
                key={theme}
                type="button"
                className="settings-theme"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setChoice(theme)}
              >
                <ThemePreview theme={theme} />
                <span className="settings-theme-meta">
                  <span className="settings-theme-name">
                    <span>{label}</span>
                    {selected ? <Icon name="check" size={15} /> : null}
                  </span>
                  <span className="settings-theme-sub">{subtitle}</span>
                </span>
              </button>
            );
          })}
        </div>
        <p className="settings-theme-hint">{t("themeHint")}</p>
      </Card>
      <Card>
        <SettingRow title={t("language")} control="wide">
          <Segmented
            label={t("language")}
            labelledBy="radiogroup"
            value={language}
            options={[
              { value: "zh", label: t("languageZh") },
              { value: "en", label: t("languageEn") },
            ]}
            onChange={(value) => {
              const next = value === "en" ? "en" : "zh";
              if (next !== language) void onAppearance({ language: next });
            }}
          />
        </SettingRow>
      </Card>
      <Card>
        <div className="settings-block-label">{t("deckViewsLabel")}</div>
        <SettingRow title={t("deckDshEnabled")} hint={t("deckDshEnabledHint")} control="toggle">
          <Toggle checked={dshEnabled} label={t("deckDshEnabled")} onChange={(next) => setDeckViewEnabled("dsh", next)} />
        </SettingRow>
        <SettingRow title={t("deckMuseEnabled")} hint={t("deckMuseEnabledHint")} control="toggle">
          <Toggle checked={museEnabled} label={t("deckMuseEnabled")} onChange={(next) => setDeckViewEnabled("muse", next)} />
        </SettingRow>
        {EMBEDDED ? (
          <SettingRow title={t("deckRenderer")} hint={t("deckRendererHint")} control="wide">
            <Segmented
              label={t("deckRenderer")}
              labelledBy="radiogroup"
              value={deckRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setDeckRenderer(value === "web" ? "web" : "native")}
            />
          </SettingRow>
        ) : null}
        {EMBEDDED ? (
          <SettingRow title={t("todosRenderer")} hint={t("todosRendererHint")} control="wide">
            <Segmented
              label={t("todosRenderer")}
              labelledBy="radiogroup"
              value={todosRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setTodosRenderer(value === "native" ? "native" : "web")}
            />
          </SettingRow>
        ) : null}
        {EMBEDDED ? (
          <SettingRow title={t("settingsRenderer")} hint={t("settingsRendererHint")} control="wide">
            <Segmented
              label={t("settingsRenderer")}
              labelledBy="radiogroup"
              value={settingsRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setSettingsRenderer(value === "native" ? "native" : "web")}
            />
          </SettingRow>
        ) : null}
        {EMBEDDED ? (
          <SettingRow title={t("todayRenderer")} hint={t("todayRendererHint")} control="wide">
            <Segmented
              label={t("todayRenderer")}
              labelledBy="radiogroup"
              value={todayRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setTodayRenderer(value === "native" ? "native" : "web")}
            />
          </SettingRow>
        ) : null}
        {EMBEDDED ? (
          <SettingRow title={t("topicsRenderer")} hint={t("topicsRendererHint")} control="wide">
            <Segmented
              label={t("topicsRenderer")}
              labelledBy="radiogroup"
              value={topicsRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setTopicsRenderer(value === "native" ? "native" : "web")}
            />
          </SettingRow>
        ) : null}
        {EMBEDDED ? (
          <SettingRow title={t("statusRenderer")} hint={t("statusRendererHint")} control="wide">
            <Segmented
              label={t("statusRenderer")}
              labelledBy="radiogroup"
              value={statusRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setStatusRenderer(value === "native" ? "native" : "web")}
            />
          </SettingRow>
        ) : null}
        {EMBEDDED ? (
          <SettingRow title={t("searchRenderer")} hint={t("searchRendererHint")} control="wide">
            <Segmented
              label={t("searchRenderer")}
              labelledBy="radiogroup"
              value={searchRenderer}
              options={[
                { value: "native", label: t("deckRendererNative") },
                { value: "web", label: t("deckRendererWeb") },
              ]}
              onChange={(value) => setSearchRenderer(value === "native" ? "native" : "web")}
            />
          </SettingRow>
        ) : null}
      </Card>
    </div>
  );
}

function ThemePreview({ theme }: { theme: ThemeChoice }) {
  if (theme === "system") {
    return (
      <span className="settings-preview split">
        <span className="settings-preview-pane" data-theme="light">
          <Mini />
        </span>
        <span className="settings-preview-pane" data-theme="dark">
          <Mini />
        </span>
      </span>
    );
  }
  return (
    <span className="settings-preview" data-theme={theme}>
      <Mini />
    </span>
  );
}

function Mini() {
  return (
    <span className="settings-mini">
      <span className="settings-mini-rail">
        <span className="settings-mini-nav is-on" />
        <span className="settings-mini-nav" />
      </span>
      <span className="settings-mini-stage">
        <span className="settings-mini-bar">
          <span className="settings-mini-pill" />
          <span className="settings-mini-swatches">
            <span className="settings-mini-dot is-accent" />
            <span className="settings-mini-dot is-secondary" />
          </span>
        </span>
        <span className="settings-mini-body">
          <span className="settings-mini-line" />
          <span className="settings-mini-line short" />
        </span>
      </span>
    </span>
  );
}
