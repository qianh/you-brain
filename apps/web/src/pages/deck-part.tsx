import { useEffect, useState } from "react";

import { postToShell } from "../lib/embedded.js";
import { readQuery } from "../lib/route.js";
import { parseThemeChoice } from "../lib/theme.js";
import { useRoute } from "../router.js";
import { useTheme } from "../theme-context.js";
import { DeckMusePanel } from "./deck-muse.js";
import { DeckRemoteDesktopPane } from "./deck-remote-desktop.js";

/** 外壳发来的指令（`you-brain:deck-part` 事件的 detail）。 */
export type DeckPartCommand = "muse-settings" | "muse-reconnect" | "reload";

export function parseDeckPartCommand(detail: unknown): DeckPartCommand | null {
  return detail === "muse-settings" || detail === "muse-reconnect" || detail === "reload" ? detail : null;
}

/**
 * 原生指挥台暂时嵌入的单块网页（`/deck-part?part=muse` 或 `?part=rd&device=…&name=…&t3=1`）：
 * 工具栏、设备标签由外壳原生画，这里只放 Muse 或某台设备的远程桌面。外壳的按钮通过
 * `you-brain:deck-part` 事件传进来；远程桌面「回到 T3」经 postToShell 交给外壳。
 */
export function DeckPartPage() {
  const { href } = useRoute();
  const part = readQuery(href, "part");
  const { setChoice } = useTheme();
  const [museSettingsOpen, setMuseSettingsOpen] = useState(false);
  const [museReconnect, setMuseReconnect] = useState(0);
  const [reloadCount, setReloadCount] = useState(0);

  useEffect(() => {
    const onCommand = (event: Event): void => {
      const command = parseDeckPartCommand((event as CustomEvent<unknown>).detail);
      if (command === "muse-settings") setMuseSettingsOpen(true);
      else if (command === "muse-reconnect") setMuseReconnect((value) => value + 1);
      else if (command === "reload") setReloadCount((value) => value + 1);
    };
    const onSetTheme = (event: Event): void => {
      const choice = parseThemeChoice(String((event as CustomEvent<unknown>).detail));
      if (choice) setChoice(choice);
    };
    window.addEventListener("you-brain:deck-part", onCommand);
    window.addEventListener("you-brain:set-theme", onSetTheme);
    return () => {
      window.removeEventListener("you-brain:deck-part", onCommand);
      window.removeEventListener("you-brain:set-theme", onSetTheme);
    };
  }, [setChoice]);

  let body = null;
  if (part === "muse") {
    body = (
      <DeckMusePanel
        active
        reconnectVersion={museReconnect}
        settingsOpen={museSettingsOpen}
        onSettingsChange={setMuseSettingsOpen}
      />
    );
  } else if (part === "rd") {
    const deviceId = readQuery(href, "device") ?? "";
    body = deviceId === "" ? null : (
      <DeckRemoteDesktopPane
        deviceId={deviceId}
        deviceName={readQuery(href, "name") ?? deviceId}
        active
        canBackToT3={readQuery(href, "t3") === "1"}
        reloadCount={reloadCount}
        onBackToT3={() => postToShell({ type: "rd-back", deviceId })}
      />
    );
  }
  return (
    <div className="deck-part">
      <div className="dsh-deck-view">{body}</div>
    </div>
  );
}
