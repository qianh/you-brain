import { prefs } from "../lib/prefs.js";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button, IconButton } from "../components/button.js";
import { Icon } from "../components/icons.js";
import { Page } from "../components/page.js";
import { Segmented } from "../components/segmented.js";
import { Spinner } from "../components/spinner.js";
import { useDaemon } from "../daemon-context.js";
import { deckMission, readQuery } from "../lib/route.js";
import { DECK_VIEW_KEY, type DeckView, isDeckView, isDeckViewEnabled, useEnabledDeckViews, visibleDeckView } from "../lib/deck-view.js";
import { postToShell } from "../lib/embedded.js";
import { isTextEntry, modLabel, shortcutMod } from "../lib/shortcuts.js";
import { PageActiveContext, usePageActive } from "../page-active.js";
import { useRoute } from "../router.js";
import { createDshCookiePreparer } from "../lib/dsh-cookies.js";
import { dshThemeMessage, isDshThemeRequest } from "../lib/dsh-theme.js";
import { t3FrameMessage } from "../lib/t3-frame.js";
import { useTheme } from "../theme-context.js";
import { isReferenceShortcut } from "./deck-reference-logic.js";
import { DeckReferencePicker } from "./deck-reference-picker.js";
import { DeckT3Panel } from "./deck-t3.js";
import { DeckMusePanel } from "./deck-muse.js";
import { pageHidden } from "../lib/visibility.js";

type DshWebView =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "ready"; url: string }
  | { state: "error"; error: string };

const Missions = lazy(() => import("./missions.js"));
const POLL_MS = 1_000;

export function DshDeckPage() {
  const { client, t } = useDaemon();
  const { href, navigate } = useRoute();
  const pageActive = usePageActive();
  const [almaTools, setAlmaTools] = useState<HTMLDivElement | null>(null);
  const [mission, setMission] = useState<{ id: string } | null>(null);
  // Old pane links lead to Alma. Pane numbers have no meaning in Herdr.
  const requestedView = readQuery(href, "pane") !== null ? "missions" : readQuery(href, "view");
  const requestedMission = readQuery(href, "mission");
  // 各页首次访问才加载（包括会启动本地服务的 DSH），切走时保留草稿和连接。
  const [{ activePage, visited }, setPages] = useState(() => {
    let stored: string | null = null;
    try { stored = prefs.getItem(DECK_VIEW_KEY); } catch { /* 读不到就按没记过。 */ }
    const initial = isDeckView(requestedView) ? requestedView : isDeckView(stored) ? stored : "missions";
    const activePage = deckMission(requestedMission) ? "missions" : visibleDeckView(initial, isDeckViewEnabled);
    return { activePage, visited: new Set<DeckView>([activePage]) };
  });
  const setActivePage = useCallback((next: DeckView) => {
    setPages(prev => prev.activePage === next ? prev : {
      activePage: next,
      visited: prev.visited.has(next) ? prev.visited : new Set(prev.visited).add(next),
    });
  }, []);
  useEffect(() => {
    postToShell({ type: "deck-active", view: activePage });
  }, [activePage]);
  // 设置里可以关掉 DSH / Muse：关掉的页面不出现在切换里，也不加载；正停在上面就回到 Alma。
  const enabledViews = useEnabledDeckViews();
  const dshEnabled = enabledViews.some((item) => item.value === "dsh");
  const loadDsh = dshEnabled && visited.has("dsh");
  const museEnabled = enabledViews.some((item) => item.value === "muse");
  useEffect(() => {
    const target = deckMission(requestedMission);
    if (!target || !pageActive) return;
    setMission(target);
    setActivePage("missions");
    navigate("/deck", "replace");
  }, [requestedMission, pageActive, navigate, setActivePage]);
  const [t3Thread, setT3Thread] = useState<{ deviceId: string | null; url: string; seq: number } | null>(null);
  const requestedT3Thread = readQuery(href, "t3Thread");
  const requestedT3Device = readQuery(href, "device");
  useEffect(() => {
    if (!requestedT3Thread || !pageActive) return;
    setT3Thread((prev) => ({
      deviceId: requestedT3Device && requestedT3Device !== "local" ? requestedT3Device : null,
      url: requestedT3Thread,
      seq: (prev?.seq ?? 0) + 1,
    }));
    setActivePage("t3");
    navigate("/deck", "replace");
  }, [requestedT3Thread, requestedT3Device, pageActive, navigate, setActivePage]);
  // 其他页面左侧快捷栏点进来时带着 ?view=，切到对应页面后把地址换回 /deck。
  useEffect(() => {
    if (requestedView === null || !pageActive) return;
    if (isDeckView(requestedView)) {
      const next = visibleDeckView(requestedView, isDeckViewEnabled);
      setActivePage(next);
      try { prefs.setItem(DECK_VIEW_KEY, next); } catch { /* 本次切换仍可用。 */ }
    }
    navigate("/deck", "replace");
  }, [requestedView, pageActive, navigate, setActivePage]);
  const [t3SettingsOpen, setT3SettingsOpen] = useState(false);
  const [t3ReloadVersion, setT3ReloadVersion] = useState(0);
  const [t3RefPickerOpen, setT3RefPickerOpen] = useState(false);
  const t3Frame = useRef<HTMLIFrameElement>(null);
  /** T3 经 daemon 转发加载、注入脚本已就绪：选中的引用直接填进 T3 输入框，否则只能复制到剪贴板。 */
  const [t3Injected, setT3Injected] = useState(false);
  /** 选择器是不是在 T3 输入框里敲 ;; 打开的；是的话要打分号本身时把 ;; 写回 T3。 */
  const t3RefFromAt = useRef(false);
  const t3RefInserted = useRef(false);
  const postToT3 = useCallback((message: unknown): void => {
    const target = t3Frame.current;
    if (!target?.contentWindow) return;
    try {
      target.contentWindow.postMessage(message, new URL(target.src).origin);
    } catch {
      // iframe 还没有地址。
    }
  }, []);
  const openT3Picker = useCallback((fromAt: boolean): void => {
    t3RefFromAt.current = fromAt;
    t3RefInserted.current = false;
    setT3RefPickerOpen(true);
  }, []);
  const closeT3Picker = (literal: boolean): void => {
    setT3RefPickerOpen(false);
    const giveBack = literal && t3RefFromAt.current && !t3RefInserted.current;
    t3RefFromAt.current = false;
    requestAnimationFrame(() => {
      t3Frame.current?.focus();
      // 分号只是唤起手势，关掉就不留；在选择器里又敲一个分号才是真要打分号。
      if (giveBack) postToT3({ type: "u-brain:t3-ref:passthrough" });
    });
  };
  const mod = shortcutMod(typeof navigator === "undefined" ? "" : navigator.platform);
  const [museSettingsOpen, setMuseSettingsOpen] = useState(false);
  const [museReconnectVersion, setMuseReconnectVersion] = useState(0);
  useEffect(() => {
    if ((activePage === "dsh" && !dshEnabled) || (activePage === "muse" && !museEnabled)) {
      setActivePage("missions");
    }
  }, [activePage, dshEnabled, museEnabled, setActivePage]);
  const [view, setView] = useState<DshWebView>({ state: "starting" });
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  // DSH 跨源读不到宿主主题，由 u-brain-brand 插件来要，宿主切主题时也主动推一次。
  const { resolved: theme } = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const prepareCookies = useMemo(() => createDshCookiePreparer(
    typeof window === "undefined" ? undefined : window.__TAURI__?.core?.invoke,
  ), []);
  const load = useCallback(async (retry: boolean): Promise<DshWebView> => {
    try {
      const next = (await client.deckDsh(retry)) as DshWebView;
      if (next.state === "ready") await prepareCookies(next.url);
      return next;
    } catch (error) {
      return { state: "error", error: error instanceof Error ? error.message : String(error) };
    }
  }, [client, prepareCookies]);

  useEffect(() => {
    if (!loadDsh) {
      setView({ state: "starting" });
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 第一次请求带 retry（点了重试，或进入页面时清掉上次的错误）；之后的轮询不带。
    const tick = async (retry: boolean): Promise<void> => {
      const next = await load(retry);
      if (cancelled) return;
      setView(next);
      // 启动中继续轮询；ready / error 即停（重试按钮会重新触发 effect）。
      if (next.state === "starting" || next.state === "stopped") timer = setTimeout(() => void tick(false), POLL_MS);
    };
    void tick(true);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [load, attempt, loadDsh]);

  // 就绪后每 3 秒确认一次：DSH 崩溃被自动拉起、或设置页里订阅登录成功后被 daemon 重启，
  // 都会换新的端口和令牌，旧地址的 iframe 会失效，要跟着换。
  const readyUrl = view.state === "ready" ? view.url : null;
  useEffect(() => {
    if (readyUrl === null) return;
    const receive = (event: MessageEvent): void => {
      if (isDshThemeRequest(event, frame.current?.contentWindow, readyUrl)) {
        frame.current?.contentWindow?.postMessage(dshThemeMessage(themeRef.current), new URL(readyUrl).origin);
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [readyUrl]);

  useEffect(() => {
    if (readyUrl === null) return;
    frame.current?.contentWindow?.postMessage(dshThemeMessage(theme), new URL(readyUrl).origin);
  }, [readyUrl, theme]);

  // T3 注入脚本（经 daemon 转发加载时才有）：要主题、报告就绪、在输入框里敲 ;; 时请求打开引用选择器。
  useEffect(() => {
    const receive = (event: MessageEvent): void => {
      const message = t3FrameMessage(event, t3Frame.current);
      if (message === "theme-request") postToT3(dshThemeMessage(themeRef.current));
      else if (message === "ready") setT3Injected(true);
      else if (message === "open") openT3Picker(true);
      else if (message === "shortcut") openT3Picker(false);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [postToT3, openT3Picker]);

  useEffect(() => {
    postToT3(dshThemeMessage(theme));
  }, [theme, postToT3]);

  // 切到别的菜单（常驻但隐藏）时不确认；切回时立即确认一次，地址变了就换。
  useEffect(() => {
    if (readyUrl === null || !pageActive || !dshEnabled) return undefined;
    const check = (): void => {
      void load(false).then((next) => {
        if (next.state === "ready" && next.url === readyUrl) return;
        setView(next);
        if (next.state === "starting") setAttempt((value) => value + 1);
      });
    };
    check();
    const timer = setInterval(() => {
      if (!pageHidden()) check();
    }, 3_000);
    return () => clearInterval(timer);
  }, [readyUrl, load, pageActive, dshEnabled]);

  useEffect(() => {
    if (!pageActive || activePage !== "t3") return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing || t3SettingsOpen || t3RefPickerOpen || isTextEntry(event.target)) return;
      if (
        !isReferenceShortcut(
          { key: event.key, meta: event.metaKey, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey },
          mod,
        )
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openT3Picker(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pageActive, activePage, mod, t3SettingsOpen, t3RefPickerOpen]);

  const switchPage = (next: string): void => {
    if (!isDeckView(next) || !isDeckViewEnabled(next)) return;
    setActivePage(next);
    try { prefs.setItem(DECK_VIEW_KEY, next); } catch { /* 本次切换仍可用。 */ }
  };

  let main;
  if (view.state === "ready") {
    main = (
      <iframe
        ref={frame}
        className="dsh-frame"
        src={view.url}
        title={t("dshDeckFrameTitle")}
        allow="clipboard-read; clipboard-write"
      />
    );
  } else if (view.state === "error") {
    main = (
      <div className="dsh-deck-state">
        <p className="dsh-deck-error">{t("dshDeckError", { message: view.error })}</p>
        <button type="button" className="btn" onClick={() => setAttempt((value) => value + 1)}>
          {t("dshDeckRetry")}
        </button>
      </div>
    );
  } else {
    main = (
      <div className="dsh-deck-state">
        <Spinner />
        <p>{t("dshDeckStarting")}</p>
        <p className="dsh-deck-hint">{t("dshDeckStartingHint")}</p>
      </div>
    );
  }

  // 各页面保留挂载，切换只隐藏。
  return (
    <Page>
      <div className="dsh-deck">
        <div className="dsh-deck-main">
          <div className="dsh-deck-toolbar">
            {enabledViews.length > 1 ? (
              <Segmented label={t("dshDeckPageSwitch")} value={activePage} options={enabledViews} onChange={switchPage} labelledBy="radiogroup" />
            ) : <span />}
            <div className="dsh-deck-actions" ref={setAlmaTools}>
              {activePage === "t3" ? (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    title={t("deckRefButtonTitle", { shortcut: `${modLabel(mod)}⇧2` })}
                    onClick={() => openT3Picker(false)}
                  >
                    {t("deckRefButton")}
                  </Button>
                  <Button size="sm" variant="ghost" icon={<Icon name="settings" />} onClick={() => setT3SettingsOpen(true)}>{t("dshDeckT3Settings")}</Button>
                  <IconButton
                    label={t("dshDeckT3Refresh")}
                    onClick={() => {
                      setT3ReloadVersion((value) => value + 1);
                    }}
                  ><Icon name="refresh" /></IconButton>
                </>
              ) : activePage === "muse" ? (
                <>
                  <Button size="sm" variant="ghost" icon={<Icon name="settings" />} onClick={() => setMuseSettingsOpen(true)}>{t("deckMuseSettings")}</Button>
                  <IconButton label={t("deckMuseReconnect")} onClick={() => setMuseReconnectVersion((value) => value + 1)}><Icon name="refresh" /></IconButton>
                </>
              ) : null}
            </div>
          </div>
          <div className="dsh-deck-view deck-missions" hidden={activePage !== "missions"}>
            {visited.has("missions") && <PageActiveContext.Provider value={pageActive && activePage === "missions"}>
              <Suspense fallback={<Spinner />}><Missions target={mission} toolbar={almaTools} /></Suspense>
            </PageActiveContext.Provider>}
          </div>
          <div className="dsh-deck-view" role="region" aria-label={t("dshDeckFrameTitle")} hidden={activePage !== "dsh"}>{loadDsh ? main : null}</div>
          <div className="dsh-deck-view" role="region" aria-label={t("dshDeckT3FrameTitle")} hidden={activePage !== "t3"}>
            {visited.has("t3") ? (
              <DeckT3Panel
                frameRef={t3Frame}
                threadUrl={t3Thread?.deviceId === null ? t3Thread.url : null}
                threadTarget={t3Thread}
                reloadVersion={t3ReloadVersion}
                settingsOpen={t3SettingsOpen}
                onSettingsChange={setT3SettingsOpen}
                onReload={() => setT3ReloadVersion((value) => value + 1)}
                onLocalReload={() => setT3Injected(false)}
              />
            ) : null}
          </div>
          <div className="dsh-deck-view" role="region" aria-label={t("deckMuseFrameTitle")} hidden={activePage !== "muse"}>
            {visited.has("muse") && museEnabled ? (
              <DeckMusePanel
                active={activePage === "muse"}
                reconnectVersion={museReconnectVersion}
                settingsOpen={museSettingsOpen}
                onSettingsChange={setMuseSettingsOpen}
              />
            ) : null}
          </div>
        </div>
      </div>
      <DeckReferencePicker
        open={t3RefPickerOpen}
        mode={t3Injected ? "t3-insert" : "t3"}
        onClose={() => closeT3Picker(false)}
        onInsert={(mentionText) => {
          t3RefInserted.current = true;
          requestAnimationFrame(() => {
            t3Frame.current?.focus();
            postToT3({ type: "u-brain:t3-ref:insert", text: mentionText });
          });
        }}
        onCopied={() => {
          requestAnimationFrame(() => t3Frame.current?.focus());
        }}
        {...(t3RefFromAt.current ? { onPassthrough: () => closeT3Picker(true) } : {})}
      />
    </Page>
  );
}
