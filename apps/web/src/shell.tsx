import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Banner } from "./components/banner.js";
import { Button } from "./components/button.js";
import { CommandPalette } from "./components/command-palette.js";
import { ContentGlass } from "./components/content-glass.js";
import { warmSearch } from "./lib/search-warm.js";
import { BrandMark, Icon, type IconName } from "./components/icons.js";
import { Kbd } from "./components/kbd.js";
import { Segmented } from "./components/segmented.js";
import { useShortcuts } from "./components/shortcuts.js";
import { StatusCapsule } from "./components/status-capsule.js";
import { themeLabel, ThemeSwitcher } from "./components/theme-switcher.js";
import { useToast } from "./components/toast.js";
import { QuotaStrip } from "./components/quota-strip.js";
import { DeckRail } from "./components/deck-rail.js";
import { MemoryTabs, MemoryTabsInHeader } from "./pages/memory-tabs.js";
import { Tooltip } from "./components/tooltip.js";
import { useQuota } from "./pages/panel/use-quota.js";
import { useDaemon } from "./daemon-context.js";
import { useActiveDevice } from "./active-device-context.js";
import { devOverlayAllowed } from "./lib/dev-overlay.js";
import { EMBEDDED, postToShell } from "./lib/embedded.js";
import { parseThemeChoice, THEME_CHOICES } from "./lib/theme.js";
import { useTheme } from "./theme-context.js";
import { capsuleFromStatus, capsuleWarningCount, type CapsuleKind, type CapsuleStatus } from "./lib/health.js";
import { prefs } from "./lib/prefs.js";
import { useRailIndicator } from "./components/rail-indicator.js";
import { applyShellPref } from "./lib/shell-pref.js";
import { routeFadeAnimationEnded, useRouteEnter } from "./lib/route-fade.js";
import { MEMORY_NAV, MEMORY_TAB_KEY, isPrimaryNavActive, primaryNavTarget, readQuery, settingsHref } from "./lib/route.js";
import { modLabel, shortcutMod } from "./lib/shortcuts.js";
import { isUnreachableError } from "./pages/status/logic.js";
import { useRoute } from "./router.js";
import type { MessageKey } from "./i18n/messages.js";

const TABS: ReadonlyArray<{ key: MessageKey; href: string; icon: IconName }> = [
  { key: "navDeck", href: "/deck", icon: "command" },
  { key: "navTasks", href: "/todos", icon: "check-circle" },
  { key: "navKnowledge", href: "/knowledge", icon: "book-open" },
  { key: "navMemory", href: MEMORY_NAV, icon: "sparkles" },
  { key: "navMail", href: "/mail", icon: "mail" },
  { key: "navCommunity", href: "/community", icon: "globe" },
  { key: "navDpaas", href: "/dpaas", icon: "send" },
];

const QUICK_LINKS = [
  { key: "navToday", href: "/today", icon: "calendar" },
  { key: "navTopicsActive", href: "/topics", icon: "book" },
  { key: "navTopicsHistory", href: "/topics/history", icon: "clock" },
] as const;

function RouteFade({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { entering, clear } = useRouteEnter(pathname);
  return (
    // 没有 key：主导航页面常驻挂载（App 的 KeepAlive），重挂载会把状态丢掉。
    <div
      className={entering ? "route-fade is-entering" : "route-fade"}
      onAnimationEnd={(event) => {
        if (routeFadeAnimationEnded(event.target, event.currentTarget)) clear();
      }}
    >
      {children}
    </div>
  );
}

export function shellCapsuleKind(input: { loading: boolean; status: CapsuleStatus | null }): CapsuleKind {
  return capsuleFromStatus(input.status, {
    connected: input.status !== null,
    syncing: input.loading && input.status === null,
  });
}

function capsuleText(kind: CapsuleKind, count: number, t: (key: MessageKey, vars?: Record<string, string | number>) => string): string {
  if (kind === "offline") return t("capsuleOffline");
  if (kind === "loading") return t("capsuleLoading");
  if (kind === "refine-error") return t("capsuleRefineError");
  if (kind === "sync-error") return t("capsuleSyncError");
  if (kind === "warn") return t("capsuleWarn", { count });
  return t("healthy");
}

export function Shell({ children }: { children: ReactNode }) {
  const { t, error, streamError, reload, loading, status, language, client } = useDaemon();
  const { activeDevice, selectDevice } = useActiveDevice();
  const { cards: quotaCards, nowMs: quotaNow, reload: reloadQuota } = useQuota();
  const { push } = useToast();
  const { choice, resolved, setChoice } = useTheme();
  const { href, location, navigate } = useRoute();
  const [refreshing, setRefreshing] = useState(false);
  const [pinned, setPinned] = useState(() => prefs.getItem("you-brain.nav.expanded"));
  const compact = pinned === null ? resolved === "dark" : pinned === "false";
  const overlay = devOverlayAllowed(location.pathname, import.meta.env.DEV);
  const offlineHome =
    (location.pathname === "/" || location.pathname === "/today") && status === null && isUnreachableError(error);
  const forceScrolled = overlay && readQuery(href, "scrolled") === "1";
  const [scrolled, setScrolled] = useState(forceScrolled);
  const requested = overlay ? readQuery(href, "open") : null;
  const [palette, setPalette] = useState(requested === "palette");
  const preset = requested === "palette" ? (readQuery(href, "pq") ?? "") : "";
  useEffect(() => {
    if (palette) warmSearch(client);
  }, [palette, client]);
  const settings = location.pathname === "/settings";
  const bleed = location.pathname === "/knowledge" || location.pathname === "/mail";
  const deck = location.pathname === "/deck";
  const overlayTitlebar = !EMBEDDED && typeof window !== "undefined" && window.__TAURI__ !== undefined && /Mac/.test(navigator.platform);
  const mod = shortcutMod(typeof navigator === "undefined" ? "" : navigator.platform);
  const chord = (key: string): string => `${modLabel(mod)}${mod === "meta" ? "" : "+"}${key}`;

  const refresh = useCallback(async () => {
    setRefreshing(true);
    const ok = await reload("all");
    void reloadQuota();
    setRefreshing(false);
    if (!ok) push({ message: t("refreshFailed"), tone: "danger" });
  }, [push, reload, reloadQuota, t]);

  useEffect(() => {
    // 偏好写回 daemon 失败时只提示一次；本次的值在内存里仍然有效。
    const onPrefsError = (): void => { push({ message: t("prefsSaveFailed"), tone: "danger" }); };
    window.addEventListener("you-brain:prefs-error", onPrefsError);
    return () => window.removeEventListener("you-brain:prefs-error", onPrefsError);
  }, [push, t]);

  useEffect(() => {
    const onScroll = (): void => setScrolled(forceScrolled || window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [forceScrolled]);

  useEffect(() => {
    document.documentElement.classList.toggle("shell-overlay", overlayTitlebar);
    return () => document.documentElement.classList.remove("shell-overlay");
  }, [overlayTitlebar]);

  // 原生壳内嵌：顶栏和命令面板由外壳画。网页告诉外壳 TODO 分段要显示的设备名；
  // 外壳命令面板里换主题、同步的结果交给网页（主题偏好由网页保存，提示条用网页的）。
  useEffect(() => {
    if (!EMBEDDED) return;
    document.documentElement.classList.add("shell-embedded");
    const onSetTheme = (event: Event): void => {
      const choice = parseThemeChoice(String((event as CustomEvent<unknown>).detail));
      if (choice) setChoice(choice);
    };
    const onToast = (event: Event): void => {
      const detail = (event as CustomEvent<{ message?: unknown; tone?: unknown }>).detail;
      if (typeof detail?.message !== "string") return;
      push({ message: detail.message, tone: detail.tone === "danger" ? "danger" : "success" });
    };
    // 原生指挥台换了当前设备：TODO 跟着换（detail 为设备 ID，null 为本机）。
    const onSelectDevice = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail;
      selectDevice(typeof detail === "string" && detail !== "" ? detail : null);
    };
    // 原生设置页改了偏好：网页的内存副本跟着更新，网页里的设置页和各页面才不会读到旧值。
    const onSetPref = (event: Event): void => {
      const detail = (event as CustomEvent<{ key?: unknown; value?: unknown }>).detail;
      if (typeof detail?.key === "string" && typeof detail.value === "string") applyShellPref(detail.key, detail.value);
    };
    window.addEventListener("you-brain:set-theme", onSetTheme);
    window.addEventListener("you-brain:set-pref", onSetPref);
    window.addEventListener("you-brain:toast", onToast);
    window.addEventListener("you-brain:select-device", onSelectDevice);
    return () => {
      document.documentElement.classList.remove("shell-embedded");
      window.removeEventListener("you-brain:set-theme", onSetTheme);
      window.removeEventListener("you-brain:set-pref", onSetPref);
      window.removeEventListener("you-brain:toast", onToast);
      window.removeEventListener("you-brain:select-device", onSelectDevice);
    };
  }, [push, setChoice, selectDevice]);
  const activeDeviceName = activeDevice?.name ?? null;
  const activeDeviceId = activeDevice?.id ?? null;
  useEffect(() => {
    postToShell({ type: "device", id: activeDeviceId, name: activeDeviceName });
  }, [activeDeviceId, activeDeviceName]);

  // 常驻页面各自记住滚动位置：切回时回到原来的位置，第一次到某页才回顶部。
  const scrollMemory = useRef(new Map<string, number>());
  const previousPathname = useRef(location.pathname);
  useEffect(() => {
    if (previousPathname.current === location.pathname) return;
    scrollMemory.current.set(previousPathname.current, window.scrollY);
    window.scrollTo(0, scrollMemory.current.get(location.pathname) ?? 0);
    previousPathname.current = location.pathname;
  }, [location.pathname]);

  useEffect(() => {
    const onRefresh = (): void => {
      void refresh();
    };
    window.addEventListener("you-brain-refresh", onRefresh);
    return () => window.removeEventListener("you-brain-refresh", onRefresh);
  }, [refresh]);

  // 每个顶部菜单最后停留的完整地址，切回时回到那里（见 primaryNavTarget）。
  const lastByTab = useRef(new Map<string, string>());
  const activeTab = TABS.find((tab) => isPrimaryNavActive(location.pathname, tab.href))?.href;
  if (activeTab !== undefined) lastByTab.current.set(activeTab, href);
  const tabTarget = useCallback((tabHref: string): string => {
    let stored: string | null = null;
    try { stored = prefs.getItem(MEMORY_TAB_KEY); } catch { /* 读不到就按没记过。 */ }
    return primaryNavTarget(tabHref, lastByTab.current, stored);
  }, []);

  const shortcuts = useMemo(
    () => ({
      onPalette: () => setPalette(true),
      onNav: (index: number) => {
        const tab = TABS[index - 1];
        if (tab) navigate(tabTarget(tab.href));
      },
      onSettings: () => navigate(settingsHref("account")),
      onRefresh: () => {
        void refresh();
      },
      onTheme: () => {
        const next = THEME_CHOICES[(THEME_CHOICES.indexOf(choice) + 1) % THEME_CHOICES.length] ?? "system";
        setChoice(next);
        push({ message: `${t("themeQuickSwitch")}：${themeLabel(next, language, t)}`, tone: "success" });
      },
      onSlash: () => {
        document.querySelector<HTMLElement>("[data-page-search]")?.focus();
      },
      onEscape: () => setPalette(false),
      // 原生壳内嵌时顶栏在外壳里：这几个交给外壳，和点顶栏按钮走同一条路。
      ...(EMBEDDED
        ? {
            onPalette: () => postToShell({ type: "shortcut", action: "palette" }),
            onNav: (index: number) => postToShell({ type: "shortcut", action: "nav", index }),
            onSettings: () => postToShell({ type: "shortcut", action: "settings" }),
            onRefresh: () => postToShell({ type: "shortcut", action: "refresh" }),
            onTheme: () => postToShell({ type: "shortcut", action: "theme" }),
          }
        : {}),
    }),
    [navigate, refresh, tabTarget, choice, setChoice, push, language, t],
  );
  useShortcuts(shortcuts);

  const current = activeTab ?? "";
  // The search page has no tab of its own; the top-bar trigger is where it lives now.
  const onSearch = location.pathname === "/search";
  const kind = shellCapsuleKind({ loading, status });

  const railRef = useRef<HTMLElement>(null);
  const glideRef = useRef<HTMLDivElement>(null);
  const [peeking, setPeeking] = useState(false);
  const peekTimer = useRef<number | undefined>(undefined);
  const closePreview = useCallback(() => {
    window.clearTimeout(peekTimer.current);
    setPeeking(false);
  }, []);
  useEffect(() => {
    closePreview();
    return () => window.clearTimeout(peekTimer.current);
  }, [compact, closePreview]);
  const toggleRail = () => {
    prefs.setItem("you-brain.nav.expanded", String(compact));
    setPinned(String(compact));
    closePreview();
  };
  useRailIndicator(railRef, glideRef, location.pathname, compact);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    if (EMBEDDED) return;
    const media = matchMedia("(min-width: 1100px)");
    const sync = () => {
      setWide(media.matches);
      if (!media.matches) closePreview();
    };
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [closePreview]);

  return (
    <div className={deck ? "app app-deck" : "app"} data-compact={compact}>
      <a className="skip" href="#content">
        {t("skip")}
      </a>
      {!EMBEDDED && <aside
        className="workspace-rail"
        id="workspace-rail"
        ref={railRef}
        data-peek={compact && peeking}
        onPointerMove={(event) => {
          if (compact && !peeking && event.pointerType === "mouse") {
            window.clearTimeout(peekTimer.current);
            if (overlayTitlebar && event.target instanceof Element && event.target.closest(".workspace-logo")) return;
            peekTimer.current = window.setTimeout(() => setPeeking(true), 245);
          }
        }}
        onPointerLeave={closePreview}
        onFocus={(event) => {
          if (compact && event.target.matches(":focus-visible")) setPeeking(true);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) closePreview();
        }}
        onKeyDown={(event) => { if (event.key === "Escape") closePreview(); }}
      >
        <div className="rail-glide" aria-hidden="true" ref={glideRef} />
        <div className="workspace-logo" {...(overlayTitlebar ? { "data-tauri-drag-region": "" } : {})}>
          <a href="/today" className="brand" aria-label={t("brand")} onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            navigate("/today");
          }}>
            <span className="rail-monogram"><BrandMark size={23} /></span>
            <span className="rail-label">{t("brand")}</span>
          </a>
          <button
            type="button"
            className="icon-btn workspace-rail-btn"
            aria-label={t(compact ? "expandNav" : "collapseNav")}
            title={t(compact ? "expandNav" : "collapseNav")}
            aria-expanded={!compact}
            aria-controls="workspace-rail"
            onClick={toggleRail}
          >
            <Icon name="panel-left" size={18} />
          </button>
        </div>
        <nav aria-label={t("workspaceNav")}>
          <strong>{t("workspaceNav")}</strong>
          {TABS.map((tab, index) => (
            <a key={tab.href} data-rail-key={tab.href} href={tabTarget(tab.href)} aria-label={t(tab.key)} title={`${t(tab.key)}  ${chord(String(index + 1))}`}
              aria-current={current === tab.href ? "page" : undefined}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                navigate(tabTarget(tab.href));
              }}>
              <Icon name={tab.icon} size={18} /><span>{t(tab.key)}</span>
            </a>
          ))}
        </nav>
        <nav aria-label={t("quickAccess")}>
          <strong>{t("quickAccess")}</strong>
          {QUICK_LINKS.map((item) => (
            <a key={item.href} data-rail-key={item.href} href={item.href} aria-label={t(item.key)} title={t(item.key)}
              aria-current={location.pathname === item.href ? "page" : undefined}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                navigate(item.href);
              }}>
              <Icon name={item.icon} size={16} /><span>{t(item.key)}</span>
            </a>
          ))}
        </nav>
        <div className="workspace-rail-foot">
          <a data-rail-key="/status" href="/status" title={t("navStatus")} aria-label={t("navStatus")}
            aria-current={location.pathname === "/status" ? "page" : undefined}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigate("/status");
            }}>
            <Icon name="activity" size={18} /><span>{t("navStatus")}</span>
            <i className={`rail-health is-${kind}`} aria-hidden="true" />
          </a>
          <a
            className="rail-settings"
            data-rail-key="/settings"
            href="/settings"
            aria-label={t("navSettings")}
            title={`${t("navSettings")}  ${chord(",")}`}
            aria-current={settings ? "page" : undefined}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigate(settingsHref("account"));
            }}
          >
            <Icon name="settings" size={18} /><span>{t("navSettings")}</span>
          </a>
        </div>
      </aside>}
      {EMBEDDED ? null : <header className={scrolled ? "topbar is-scrolled" : "topbar"} {...(overlayTitlebar ? { "data-tauri-drag-region": "" } : {})}>
        <div className="top-left" {...(overlayTitlebar ? { "data-tauri-drag-region": "" } : {})}>
        <button type="button" className="icon-btn workspace-toggle" aria-label={t(compact ? "expandNav" : "collapseNav")}
          title={t(compact ? "expandNav" : "collapseNav")} aria-expanded={!compact} aria-controls="workspace-rail" onClick={toggleRail}>
          <Icon name="panel-left" size={18} />
        </button>
        <strong className="workspace-title">
          {t(TABS.find((tab) => tab.href === current)?.key ?? (settings ? "navSettings" : onSearch ? "navSearch" : location.pathname === "/status" ? "navStatus" : "brand"))}
        </strong>
        <a
          className="brand"
          aria-label={t("brand")}
          href="/today"
          onClick={(event) => {
            event.preventDefault();
            navigate("/today");
          }}
        >
          <BrandMark size={22} />
          <span>{t("brand")}</span>
        </a>
        {wide && current === MEMORY_NAV && (
          <div className="top-memory">
            <MemoryTabs current={location.pathname === "/today" ? "today" : location.pathname === "/memory-items" ? "items" : "topics"} />
          </div>
        )}
        <QuotaStrip cards={quotaCards} nowMs={quotaNow} language={language} />
        </div>
        <div className="top-nav" {...(overlayTitlebar ? { "data-tauri-drag-region": "" } : {})}>
          <div className="nav-fade">
            <Segmented
              className="nav-tabs"
              label={t("brand")}
              value={current}
              onChange={(value) => navigate(tabTarget(value))}
              options={TABS.map((tab) => ({
                value: tab.href,
                label:
                  tab.href === "/todos" && activeDevice !== null
                    ? `${t(tab.key)} · ${activeDevice.name}`
                    : t(tab.key),
                icon: <Icon name={tab.icon} size={14} />,
              }))}
            />
          </div>
        </div>
        <div className="top-actions" {...(overlayTitlebar ? { "data-tauri-drag-region": "" } : {})}>
          <Tooltip content={t("searchTrigger")} shortcut={chord("K")}>
            <button
              type="button"
              className={onSearch ? "search-trigger is-current" : "search-trigger"}
              aria-label={t("openPalette")}
              {...(onSearch ? { "aria-current": "page" as const } : {})}
              onClick={() => setPalette(true)}
            >
              <Icon name="search" />
              <span>{t("searchTrigger")}</span>
              <Kbd>{chord("K")}</Kbd>
            </button>
          </Tooltip>
          <StatusCapsule kind={kind} label={capsuleText(kind, capsuleWarningCount(status), t)} onClick={() => navigate("/status")} />
          <ThemeSwitcher shortcut={mod === "meta" ? "⇧⌘T" : `${modLabel(mod)}+Shift+T`} />
          <Tooltip content={t("reload")} shortcut={chord("R")}>
            <button
              type="button"
              className={refreshing ? "icon-btn is-spinning" : "icon-btn"}
              aria-label={t("reload")}
              onClick={() => void refresh()}
            >
              <Icon name="refresh" />
            </button>
          </Tooltip>
          <Tooltip content={t("navSettings")} shortcut={chord(",")}>
            <a
              className="icon-btn top-settings"
              href="/settings"
              aria-label={t("navSettings")}
              {...(settings ? { "aria-current": "page" as const } : {})}
              onClick={(event) => {
                event.preventDefault();
                navigate(settingsHref("account"));
              }}
            >
              <Icon name="settings" />
            </a>
          </Tooltip>
        </div>
      </header>}
      <main
        id="content"
        className={
          deck
            ? "main main-wide main-deck"
            : bleed
              ? "main main-wide main-bleed"
              : "main main-wide"
        }
      >
        <ContentGlass theme={resolved} deck={deck} />
        {error && !offlineHome ? (
          <Banner tone="danger" action={<Button size="sm" onClick={() => void refresh()}>{t("retry")}</Button>}>
            {error}
          </Banner>
        ) : null}
        {streamError && !offlineHome ? <Banner tone="warn">{t("streamDown")}</Banner> : null}
        <MemoryTabsInHeader.Provider value={wide}>
          <RouteFade pathname={location.pathname}>{children}</RouteFade>
        </MemoryTabsInHeader.Provider>
      </main>
      {deck ? null : <DeckRail label={t("navDeck")} moveLabel={t("navDeckRailMove")} onOpen={(target) => navigate(target)} />}
      <CommandPalette open={palette} onClose={() => setPalette(false)} initialQuery={preset} tabTarget={tabTarget} />
    </div>
  );
}
