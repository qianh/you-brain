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

import {
  applyTheme,
  browserThemeEnv,
  parseThemeChoice,
  readThemeChoice,
  storeThemeChoice,
  THEME_STORAGE_KEY,
  type ResolvedTheme,
  type ThemeChoice,
} from "./lib/theme.js";

export type { ThemeChoice };

interface ThemeValue {
  choice: ThemeChoice;
  resolved: ResolvedTheme;
  setChoice: (choice: ThemeChoice) => void;
}

const ThemeContext = createContext<ThemeValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const channel = useRef<BroadcastChannel | null>(null);
  const [choice, setChoiceState] = useState<ThemeChoice>(() => readThemeChoice(browserThemeEnv()));
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    applyTheme(readThemeChoice(browserThemeEnv()), browserThemeEnv()),
  );

  useEffect(() => {
    setResolved(applyTheme(choice, browserThemeEnv()));
    if (choice !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = (): void => setResolved(applyTheme("system", browserThemeEnv()));
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [choice]);

  useEffect(() => {
    const popup = window.location.pathname === "/reminder-popup" || document.documentElement.hasAttribute("data-native-popover");
    const receive = (value: unknown): void => {
      const next = typeof value === "string" && parseThemeChoice(value);
      if (next) setChoiceState(next);
    };
    const onNativeTheme = (event: Event): void => receive((event as CustomEvent<unknown>).detail);
    if (popup) window.addEventListener("you-brain:set-theme", onNativeTheme);
    if (typeof window.BroadcastChannel === "function") {
      channel.current = new BroadcastChannel(THEME_STORAGE_KEY);
      if (popup) channel.current.onmessage = (event) => receive(event.data);
    }
    return () => {
      window.removeEventListener("you-brain:set-theme", onNativeTheme);
      channel.current?.close();
      channel.current = null;
    };
  }, []);

  const setChoice = useCallback((next: ThemeChoice) => {
    setChoiceState(next);
    setResolved(storeThemeChoice(next, browserThemeEnv()));
    channel.current?.postMessage(next);
  }, []);

  const value = useMemo(() => ({ choice, resolved, setChoice }), [choice, resolved, setChoice]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used inside ThemeProvider");
  return value;
}
