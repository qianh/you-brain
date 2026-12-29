import type { SharedConfig } from "@you-brain/protocol";

import { Card } from "../../components/card.js";
import { Segmented } from "../../components/segmented.js";
import { ThemeGrid } from "../../components/theme-switcher.js";
import { Toggle } from "../../components/toggle.js";
import { useDaemon } from "../../daemon-context.js";
import { setDeckRenderer, useDeckRenderer } from "../../lib/deck-renderer.js";
import { setDeckViewEnabled, useEnabledDeckViews } from "../../lib/deck-view.js";
import { EMBEDDED, postToShell } from "../../lib/embedded.js";
import { parseGlassMode, setGlassMode, useGlassMode, useWallpaper } from "../../lib/glass-mode.js";
import { setSettingsRenderer, useSettingsRenderer } from "../../lib/settings-renderer.js";
import { setTodayRenderer, useTodayRenderer } from "../../lib/today-renderer.js";
import { setSearchRenderer, useSearchRenderer } from "../../lib/search-renderer.js";
import { setStatusRenderer, useStatusRenderer } from "../../lib/status-renderer.js";
import { setTopicsRenderer, useTopicsRenderer } from "../../lib/topics-renderer.js";
import { setTodosRenderer, useTodosRenderer } from "../../lib/todos-renderer.js";
import { SettingRow } from "./setting-row.js";

export function AppearanceSection({
  onAppearance,
}: {
  onAppearance: (patch: Partial<SharedConfig["ui"]>) => Promise<void>;
}) {
  const { t, language } = useDaemon();
  const enabledViews = useEnabledDeckViews();
  const dshEnabled = enabledViews.some((item) => item.value === "dsh");
  const museEnabled = enabledViews.some((item) => item.value === "muse");
  const glassMode = useGlassMode();
  const wallpaper = useWallpaper();
  const deckRenderer = useDeckRenderer();
  const todosRenderer = useTodosRenderer();
  const settingsRenderer = useSettingsRenderer();
  const todayRenderer = useTodayRenderer();
  const topicsRenderer = useTopicsRenderer();
  const statusRenderer = useStatusRenderer();
  const searchRenderer = useSearchRenderer();

  return (
    <div className="settings-stack">
      <Card>
        <SettingRow title={t("glassMaterial")} hint={t("glassMaterialHint")} control="wide">
          <Segmented
            label={t("glassMaterial")}
            labelledBy="radiogroup"
            value={glassMode}
            options={[
              { value: "frosted", label: t("glassFrosted") },
              { value: "liquid", label: t("glassLiquid") },
            ]}
            onChange={(value) => setGlassMode(parseGlassMode(value))}
          />
        </SettingRow>
        {EMBEDDED && wallpaper && (
          <SettingRow title={t("wallpaperLabel")} hint={t("wallpaperHint")} control="wide">
            <Segmented
              label={t("wallpaperLabel")}
              labelledBy="radiogroup"
              value={wallpaper}
              options={[
                { value: "default", label: t("wallpaperDefault") },
                { value: "custom", label: t(wallpaper === "custom" ? "wallpaperReplace" : "wallpaperPick") },
                { value: "off", label: t("wallpaperOff") },
              ]}
              onChange={(value) => postToShell({ type: "wallpaper", value })}
            />
          </SettingRow>
        )}
      </Card>
      <section className="settings-themes">
        <h3>{t("themeLabel")}</h3>
        <ThemeGrid />
      </section>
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
