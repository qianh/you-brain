import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ReminderView, StatusResponse, TodayResponse, TopicListItem } from "@you-brain/core/http/types.js";
import type { DeviceRecord, Roles, SharedConfig } from "@you-brain/protocol";

import {
  BrowserDaemonError,
  createBrowserDaemon,
  type BrowserDaemon,
  type ReminderActionName,
} from "./api/client.js";
import { ActiveDeviceProvider } from "./active-device-context.js";
import { driveStillChecking } from "./lib/drive-state.js";
import type { Language } from "./lib/format.js";
import { translate, type MessageKey } from "./i18n/messages.js";
import { snapshotStorage } from "./lib/window.js";
import { pageHidden } from "./lib/visibility.js";

export interface DaemonSnapshot {
  config: SharedConfig | null;
  roles: Roles | null;
  today: TodayResponse | null;
  topics: TopicListItem[];
  devices: DeviceRecord[];
  status: StatusResponse | null;
  reminders: ReminderView[];
}

const BOOT_SNAPSHOT_KEY = "you-brain.boot-snapshot";

/**
 * 再次加载时先用上次的启动快照渲染
 * (stale-while-revalidate),boot 屏只在第一次真的没有缓存时出现。
 */
function readBootSnapshot(): DaemonSnapshot | null {
  try {
    const raw = snapshotStorage().getItem(BOOT_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonSnapshot> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (!parsed.config || !parsed.roles || !parsed.status) return null;
    return {
      config: parsed.config,
      roles: parsed.roles,
      today: parsed.today ?? null,
      topics: Array.isArray(parsed.topics) ? parsed.topics : [],
      devices: Array.isArray(parsed.devices) ? parsed.devices : [],
      status: parsed.status,
      reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
    };
  } catch {
    return null;
  }
}

function writeBootSnapshot(snapshot: DaemonSnapshot): void {
  try {
    if (!snapshot.config || !snapshot.roles || !snapshot.status) return;
    snapshotStorage().setItem(BOOT_SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // 存不下就算了(隐私模式/超限),只影响下次启动的秒开。
  }
}

export interface DaemonValue extends DaemonSnapshot {
  client: BrowserDaemon;
  language: Language;
  setLanguage: (language: Language) => void;
  loading: boolean;
  error: string | null;
  streamError: string | null;
  detailRevision: number;
  /** daemon 每完成一次有变化的 Notion 同步就加一;知识库页据此重读当前页和目录。 */
  notionRevision: number;
  /** 邮箱列表、邮件或收取状态每变一次就加一；邮箱页据此重读。 */
  mailRevision: number;
  timeZone: string;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  reload: (scope?: "today" | "topics" | "status" | "all") => Promise<boolean>;
  reminderAction: (reminderId: string, action: ReminderActionName, until?: string) => Promise<void>;
  replaceConfig: (config: SharedConfig) => void;
  replaceRoles: (roles: Roles) => void;
}

const DaemonContext = createContext<DaemonValue | null>(null);

function errorText(error: unknown, language: Language): string {
  if (error instanceof BrowserDaemonError) return error.message;
  if (error instanceof Error && error.name === "AbortError") return "";
  if (error instanceof Error && error.message) return error.message;
  return translate(language, "loadFailed");
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

const DRIVE_CHECK_POLL_MS = 3000;

export function DaemonProvider({ children }: { children: ReactNode }) {
  const client = useMemo(() => createBrowserDaemon(), []);
  const hydrated = useMemo(() => readBootSnapshot(), []);
  const [snapshot, setSnapshot] = useState<DaemonSnapshot>(
    hydrated ?? {
      config: null,
      roles: null,
      today: null,
      topics: [],
      devices: [],
      status: null,
      reminders: [],
    },
  );
  const [language, setLanguageState] = useState<Language>("zh");
  const languageRef = useRef<Language>("zh");
  const userChoseLanguage = useRef(false);
  // 有缓存快照就不挡 boot 屏:后台刷新会在数据到达后覆盖。
  const [loading, setLoading] = useState(hydrated === null);
  const [error, setError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);
  const [notionRevision, setNotionRevision] = useState(0);
  const [mailRevision, setMailRevision] = useState(0);
  const alive = useRef(true);

  const setLanguage = useCallback((next: Language) => {
    userChoseLanguage.current = true;
    languageRef.current = next;
    setLanguageState(next);
  }, []);

  const applyLanguage = useCallback((config: SharedConfig | null) => {
    if (!config || userChoseLanguage.current) return;
    languageRef.current = config.ui.language;
    setLanguageState(config.ui.language);
  }, []);

  const reload = useCallback(
    async (
      scope: "today" | "topics" | "status" | "devices" | "all" = "all",
    ): Promise<boolean> => {
      const currentLanguage = languageRef.current;
      try {
        if (scope === "all") {
          const [config, roles, today, topics, devices, status, reminders] = await Promise.all([
            client.config(),
            client.roles(),
            client.today(),
            client.topics(),
            client.devices(),
            client.status(),
            client.reminders(),
          ]);
          if (!alive.current) return false;
          applyLanguage(config);
          const next: DaemonSnapshot = {
            config,
            roles,
            today,
            topics: topics.topics,
            devices: devices.devices,
            status,
            reminders: reminders.reminders,
          };
          setSnapshot(next);
          writeBootSnapshot(next);
          setError(null);
          return true;
        }
        if (scope === "today") {
          const today = await client.today();
          if (!alive.current) return false;
          setSnapshot((current) => ({ ...current, today }));
          setDetailRevision((value) => value + 1);
          return true;
        }
        if (scope === "topics") {
          const topics = await client.topics();
          if (!alive.current) return false;
          setSnapshot((current) => ({ ...current, topics: topics.topics }));
          setDetailRevision((value) => value + 1);
          return true;
        }
        if (scope === "devices") {
          const devices = await client.devices();
          if (!alive.current) return false;
          setSnapshot((current) => ({ ...current, devices: devices.devices }));
          return true;
        }
        const [status, reminders] = await Promise.all([client.status(), client.reminders()]);
        if (!alive.current) return false;
        setSnapshot((current) => ({ ...current, status, reminders: reminders.reminders }));
        return true;
      } catch (caught) {
        if (!alive.current) return false;
        const message = errorText(caught, currentLanguage);
        if (message) setError(message);
        return false;
      }
    },
    [applyLanguage, client],
  );

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    // One upload can invalidate the same view repeatedly in a single burst.
    // Bound the delay from the first event, even during continuous sync.
    const dirty = new Set<NonNullable<Parameters<typeof reload>[0]>>();
    let flush: ReturnType<typeof setTimeout> | undefined;
    function queue(scope: NonNullable<Parameters<typeof reload>[0]>) {
      dirty.add(scope);
      flush ??= setTimeout(() => {
        flush = undefined;
        if (dirty.has("all")) void reload("all");
        else for (const key of dirty) void reload(key);
        dirty.clear();
      }, 80);
    }
    void (async () => {
      await reload("all");
      if (alive.current) setLoading(false);
      while (alive.current && !controller.signal.aborted) {
        try {
          await client.events((event) => {
            // deck（外部任务提醒）只给桌面壳用，网页不处理。
            if (event.kind === "ready" || event.kind === "portrait" || event.kind === "deck") return;
            // 知识库页自己管理刷新(见 notionRevision);这里只处理会话域的变更。
            if (event.kind === "notion") {
              setNotionRevision((value) => value + 1);
              return;
            }
            if (event.kind === "mail") {
              setMailRevision((value) => value + 1);
              return;
            }
            queue(event.kind);
          }, { signal: controller.signal });
          setStreamError(null);
        } catch (caught) {
          if (!alive.current || controller.signal.aborted) return;
          const message = errorText(caught, languageRef.current);
          if (message) setStreamError(message);
        }
        if (!alive.current || controller.signal.aborted) return;
        await pause(2000, controller.signal);
      }
    })();
    return () => {
      alive.current = false;
      clearTimeout(flush);
      controller.abort();
    };
  }, [client, reload]);

  // The daemon announces when its Drive check ends. Polling covers a missed announcement.
  const driveChecking = driveStillChecking(snapshot.status);
  useEffect(() => {
    if (!driveChecking) return;
    const timer = setInterval(() => {
      if (pageHidden()) return;
      void reload("status");
    }, DRIVE_CHECK_POLL_MS);
    return () => clearInterval(timer);
  }, [driveChecking, reload]);

  useEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  }, [language]);

  const reminderAction = useCallback(
    async (reminderId: string, action: ReminderActionName, until?: string): Promise<void> => {
      await client.reminderAction(reminderId, action, until);
      await reload("status");
    },
    [client, reload],
  );

  const timeZone = snapshot.roles?.timezone || snapshot.today?.timeZone || "Asia/Shanghai";

  // 窗口常开着过夜或电脑休眠后,没有事件推来,页面会停在旧的一天(及旧的同步状态)。
  // 两个兜底:窗口重新可见/获得焦点时刷新(30 秒内不重复);每分钟检查一次日期,跨天就刷新。
  const todayDateRef = useRef<string | null>(null);
  todayDateRef.current = snapshot.today?.date ?? null;
  useEffect(() => {
    const STALE_AFTER_MS = 30_000;
    let lastRefresh = Date.now();
    const refresh = (): void => {
      lastRefresh = Date.now();
      void reload("all");
    };
    const onWake = (): void => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - lastRefresh < STALE_AFTER_MS) return;
      refresh();
    };
    const dayFormat = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const timer = setInterval(() => {
      const shown = todayDateRef.current;
      if (shown !== null && shown !== dayFormat.format(new Date())) refresh();
    }, 60_000);
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [reload, timeZone]);

  // 上传写入会话表后会推 today。这里再兜一层：待上传还在时自己拉今日列表，
  // 窗口一直停在前台、收不到焦点事件时也不会停在打开时的空快照。
  const uploadQueued = (snapshot.status?.upload?.pending ?? 0) > 0;
  useEffect(() => {
    if (!uploadQueued) return;
    const pull = (): void => {
      void reload("today");
    };
    pull();
    const timer = setInterval(() => {
      if (!pageHidden()) pull();
    }, 4_000);
    return () => {
      clearInterval(timer);
      pull();
    };
  }, [uploadQueued, reload]);

  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => translate(language, key, vars),
    [language],
  );

  const value = useMemo<DaemonValue>(
    () => ({
      ...snapshot,
      client,
      language,
      setLanguage,
      loading,
      error,
      streamError,
      detailRevision,
      notionRevision,
      mailRevision,
      timeZone,
      t,
      reload,
      reminderAction,
      replaceConfig: (config) => {
        applyLanguage(config);
        setSnapshot((current) => ({ ...current, config }));
      },
      replaceRoles: (roles) => setSnapshot((current) => ({ ...current, roles })),
    }),
    [
      snapshot,
      client,
      language,
      setLanguage,
      loading,
      error,
      streamError,
      detailRevision,
      notionRevision,
      mailRevision,
      timeZone,
      t,
      reload,
      reminderAction,
      applyLanguage,
    ],
  );

  return (
    <DaemonContext.Provider value={value}>
      <ActiveDeviceProvider client={client}>{children}</ActiveDeviceProvider>
    </DaemonContext.Provider>
  );
}

/**
 * 隐藏的常驻页面用：`frozen` 时继续提供隐藏那一刻的值，daemon 推送更新时这些页面不跟着重渲染；
 * 重新显示时接上最新值。方法（client、reload 等）照常可用。
 */
export function FrozenDaemon({ frozen, children }: { frozen: boolean; children: ReactNode }) {
  const live = useContext(DaemonContext);
  const held = useRef(live);
  if (!frozen) held.current = live;
  return <DaemonContext.Provider value={held.current}>{children}</DaemonContext.Provider>;
}

export function useDaemon(): DaemonValue {
  const value = useContext(DaemonContext);
  if (!value) throw new Error("useDaemon must be used inside DaemonProvider");
  return value;
}
