import { AgentWorkspace } from "./agent-workspace.js";
import { lazy, Suspense, useEffect, useState } from "react";

import { EMBEDDED, postToShell } from "../lib/embedded.js";
import { deckMission, readQuery } from "../lib/route.js";
import { parseThemeChoice } from "../lib/theme.js";
import { PageActiveContext } from "../page-active.js";
import { useRoute } from "../router.js";
import { useTheme } from "../theme-context.js";
import { DeckMusePanel } from "./deck-muse.js";
import { DeckReferencePicker } from "./deck-reference-picker.js";
import { DeckRemoteDesktopPane } from "./deck-remote-desktop.js";

const Missions = lazy(() => import("./missions.js"));

/** 外壳发来的指令（`you-brain:deck-part` 事件的 detail）。 */
export type DeckPartCommand = "muse-settings" | "muse-reconnect" | "reload";

export function parseDeckPartCommand(detail: unknown): DeckPartCommand | null {
  return detail === "muse-settings" || detail === "muse-reconnect" || detail === "reload" ? detail : null;
}

export type DeckPartReferenceMode = "terminal" | "t3" | "t3-insert";

export function parseReferenceMode(raw: string | null): DeckPartReferenceMode {
  return raw === "t3" || raw === "t3-insert" ? raw : "terminal";
}

/**
 * 原生指挥台暂时嵌入的单块网页（`/deck-part?part=muse`、`?part=rd&device=…&name=…&t3=1`
 * 或 `?part=ref&mode=…&from=1`）：工具栏、设备标签由外壳原生画，这里只放 Muse、某台设备的远程桌面，
 * 或盖在窗口上的引用选择器。外壳的按钮通过 `you-brain:deck-part` 事件传进来；远程桌面「回到 T3」、
 * 选择器的结果经 postToShell 交给外壳。
 */
export function DeckPartPage() {
  const { href } = useRoute();
  const part = readQuery(href, "part");
  const { setChoice } = useTheme();
  const [active, setActive] = useState(true);
  const [mission, setMission] = useState(() => deckMission(readQuery(href, "mission")));
  const [museSettingsOpen, setMuseSettingsOpen] = useState(false);
  const [museReconnect, setMuseReconnect] = useState(0);
  const [reloadCount, setReloadCount] = useState(0);

  useEffect(() => {
    const onCommand = (event: Event): void => {
      const detail = (event as CustomEvent<{ mission?: unknown; active?: unknown }>).detail;
      if (typeof detail?.active === "boolean") setActive(detail.active);
      const target = deckMission(detail?.mission);
      if (target) setMission(target);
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

  if (part === "missions") {
    return <PageActiveContext.Provider value={active}>
      <Suspense fallback={null}><Missions target={mission} reloadVersion={reloadCount}/></Suspense>
    </PageActiveContext.Provider>;
  }
  if (part === "agents") {
    const pane = readQuery(href, "pane");
    const device = readQuery(href, "device");
    const workspace = <AgentWorkspace tasks={mission ?? (readQuery(href, "view") === "missions")} {...(pane && /^\d+$/.test(pane) ? { initial: { pane: Number(pane), device } } : {})}
      {...(EMBEDDED && readQuery(href, "docked") === "1" ? { onOpenMissions: () => postToShell({ type: "missions-open" }) } : {})}
      onClose={() => postToShell({ type: "ref-close" })} />;
    // This picker covers the native title bar, unlike the other embedded deck panes.
    return EMBEDDED && /Mac/.test(navigator.platform) ? <div className="agent-mac-window">{workspace}</div> : workspace;
  }
  if (part === "ref") {
    return <DeckPartReference mode={parseReferenceMode(readQuery(href, "mode"))} fromAt={readQuery(href, "from") === "1"} />;
  }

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
    const mode = readQuery(href, "mode");
    body = deviceId === "" ? null : (
      <DeckRemoteDesktopPane
        key={`${deviceId}:${mode}`}
        mode={mode === "view" || mode === "files" ? mode : "control"}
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

/**
 * 引用选择器：网页透明，只画弹框和遮罩。选中的引用（`ref-insert`）由外壳写进终端或 T3；
 * 关掉（`ref-close`）后外壳收起这个网页；带 `literal` 表示是真要打分号，外壳把敲的 `;;` 写回去。
 */
function DeckPartReference({ mode, fromAt }: { mode: DeckPartReferenceMode; fromAt: boolean }) {
  const [open, setOpen] = useState(true);
  const close = (literal: boolean): void => {
    setOpen(false);
    postToShell({ type: "ref-close", literal });
  };
  return (
    <div className="deck-part-overlay">
      <DeckReferencePicker
        open={open}
        mode={mode}
        onClose={() => close(false)}
        onInsert={(text) => postToShell({ type: "ref-insert", text })}
        onOpenTerminal={(pane) => postToShell({ type: "ref-open-terminal", pane })}
        {...(fromAt ? { onPassthrough: () => close(true) } : {})}
      />
    </div>
  );
}
