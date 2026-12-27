import { useEffect, useRef, useState } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import type { DeckTerminalSize } from "@you-brain/core/http/types.js";
import "@xterm/xterm/css/xterm.css";

import { useDaemon } from "../daemon-context.js";
import { useTheme } from "../theme-context.js";
import { atelier, isAtelier } from "../lib/atelier.js";
import { isReferenceTrigger, preserveTerminalImeInput, terminalDroppedPaths } from "./deck-terminal-input.js";
import { createOscLinkHandler, createUrlLinkProvider, openTerminalUrl } from "./deck-terminal-links.js";
import { createLatencyProbe } from "./deck-terminal-latency.js";
import { createBatchedTerminalOutput } from "./deck-terminal-output.js";
import { isRetryableTerminalError, terminalReconnectDelay } from "./deck-terminal-reconnect.js";
import { muteReplayReplies } from "./deck-terminal-replies.js";
import type { TerminalAppearance } from "./deck-terminal-font.js";

type Status = "connecting" | "ready" | "disconnected" | "exited";

function terminalTheme(host: HTMLElement): ITheme {
  const name = document.documentElement.dataset.theme ?? "";
  const background = getComputedStyle(host).getPropertyValue("--term-bg").trim();
  if (!isAtelier(name)) {
    return { ...(background && { background }), foreground: "#e4e4e7", cursor: "#f4f4f5", selectionBackground: "#53617f99" };
  }
  const colors = atelier[name];
  const paper = name === "porcelain" ? {
    black: "#252521", red: "#9f2f23", green: "#16623e", yellow: "#835607", blue: "#26599a", magenta: "#824880", cyan: "#006568", white: "#686760",
    brightBlack: "#66655c", brightRed: "#ae3325", brightGreen: "#146c45", brightYellow: "#805403", brightBlue: "#275f9e", brightMagenta: "#894083", brightCyan: "#096366", brightWhite: "#363530",
  } : {};
  return { ...paper, background, foreground: colors.console, cursor: colors.signal, cursorAccent: background, selectionBackground: `${colors.signal}40` };
}

/** 回放期间这么久没有新数据，就当历史已放完。 */
const REPLAY_QUIET_MS = 150;
/** 历史再长也最多藏这么久，之后边放边显示。 */
const REPLAY_MAX_MS = 2000;

/** 仅开发模式：地址带 ?webgl=off 时不加载 GPU 渲染，用来和开启时对比延迟。正式包里恒为 false。 */
function webglDisabledForDebug(): boolean {
  return import.meta.env.DEV && new URLSearchParams(window.location.search).get("webgl") === "off";
}

/** 当前已创建的终端上要重新排版时用：字体变化、GPU 渲染回退都会改变单元格尺寸。 */
interface LiveTerminal {
  terminal: Terminal;
  relayout(claimLease?: boolean): void;
}

/**
 * 同一真实 pane 的终端客户端；xterm 负责终端协议、输入法和按键编码，组件不编辑指令。
 * `appearance` 只改 xterm 的选项并重新排版，不重建终端和连接。
 */
export interface TerminalTransport {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  close(): void;
  onmessage: ((event: MessageEvent<string | ArrayBuffer>) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export function DeckTty7Terminal({
  connect,
  pane,
  deviceId = null,
  appearance,
  active = true,
  pendingPaste,
  onPasteHandled,
  onReferenceKey,
}: {
  connect?: ((size: DeckTerminalSize) => TerminalTransport) | undefined;
  pane: number;
  deviceId?: string | null;
  appearance: TerminalAppearance;
  /** 非当前标签时保持连接，只隐藏不卸载。 */
  active?: boolean;
  /** 由 @ 引用选择器触发的待粘贴文本。 */
  pendingPaste?: { seq: number; text: string; raw?: boolean } | null;
  onPasteHandled?: (seq: number) => void;
  /** 提供时，单独敲下的 `@` 不发给会话，改为打开 U-Brain 引用选择器（只给 AI CLI 会话）。 */
  onReferenceKey?: ((typed: string) => void) | undefined;
}) {
  const { client, t } = useDaemon();
  const { resolved } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  // 建终端时读最新的外观；它不进建连 effect 的依赖，后续变化由下面单独的 effect 处理。
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const liveRef = useRef<LiveTerminal | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const translateRef = useRef(t);
  translateRef.current = t;
  const handledPasteRef = useRef(0);
  const onReferenceKeyRef = useRef(onReferenceKey);
  onReferenceKeyRef.current = onReferenceKey;
  /** 正在把分号原样还给会话（用户取消了选择器），这一次不再拦截。 */
  const passthroughRef = useRef(false);
  /** 上一次发给会话的输入，用来判断分号是不是连敲的第二个。 */
  const lastInputRef = useRef("");
  const lastInputAtRef = useRef(0);
  const [revision, setRevision] = useState(0);
  /** 连续重连失败的次数，决定下次等多久；连上（ready）后清零。跨 revision 保留，所以放 ref。 */
  const reconnectAttemptsRef = useRef(0);
  const [status, setStatus] = useState<Status>("connecting");
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  /** tty7 把终端尺寸收回去了；后来 U-Brain 又拿到尺寸时清除。 */
  const [leaseLost, setLeaseLost] = useState(false);
  const [pasting, setPasting] = useState(false);
  /** 历史回放期间终端先藏起来，放完直接停在最新内容，不让用户看到从头滚到尾。 */
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let connected = false;
    let failed = false;
    /** 收到的错误是隧道一时断开之类，断线后照样自动重连。 */
    let retryableError = false;
    let exited = false;
    let hasLease = true;
    let lastServerSize: { cols: number; rows: number } | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let sizeSyncTimer: ReturnType<typeof setTimeout> | undefined;
    let layoutFrame = 0;
    let pendingClaimLease = false;
    let webglFrame = 0;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    let shown = false;
    let replayStart = 0;
    let replayBytes = 0;
    // 收到 daemon 的 live 之前写入的都是历史回放，其中的终端查询不作答。
    let replaying = true;
    setStatus("connecting");
    setError(null);
    setWarning(null);
    setLeaseLost(false);
    setPasting(false);
    setRevealed(false);
    // 背景色只有一个来源：和屏幕、状态条同用 --term-bg，内边距处才不会出现色差。
    const { fontFamily, fontSize, lineHeight } = appearanceRef.current;
    const openUrl = (url: string): void => openTerminalUrl(url, (target, name, features) => window.open(target, name, features));
    const terminal = new Terminal({
      linkHandler: createOscLinkHandler(openUrl),
      cursorBlink: true,
      cursorStyle: "block",
      cursorInactiveStyle: "outline",
      fontFamily,
      fontSize,
      lineHeight,
      scrollback: 10_000,
      minimumContrastRatio: 1,
      macOptionIsMeta: true,
      disableStdin: true,
      theme: terminalTheme(host),
    });
    const replies = muteReplayReplies(terminal.parser, () => replaying);
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.registerLinkProvider(createUrlLinkProvider(terminal, openUrl));
    terminal.open(host);
    host.addEventListener("keydown", preserveTerminalImeInput, true);
    let webgl: WebglAddon | undefined;
    const canMeasure = (): boolean => host.clientWidth > 0 && host.clientHeight > 0;
    if (canMeasure()) fit.fit();
    const measure = (): DeckTerminalSize => {
      const grid = canMeasure() ? fit.proposeDimensions() : undefined;
      const screen = host.querySelector<HTMLElement>(".xterm-screen");
      const cols = Math.max(2, Math.min(1000, grid?.cols ?? terminal.cols));
      const rows = Math.max(1, Math.min(1000, grid?.rows ?? terminal.rows));
      return {
        cols,
        rows,
        cell_w: Math.round((screen?.clientWidth ?? 0) / Math.max(1, terminal.cols)),
        cell_h: Math.round((screen?.clientHeight ?? 0) / Math.max(1, terminal.rows)),
      };
    };
    const socket = connect ? connect(measure()) : client.deckTty7Terminal(pane, measure(), deviceId);
    const control = (body: unknown): void => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body));
    };
    // 字体、容器或渲染方式变化后单元格尺寸会变：先 fit 更新本地网格，持有（或主动收回）租约时同步给对端 tty7。
    const relayout = (claimLease = false): void => {
      if (disposed || !canMeasure()) return;
      if (claimLease && !hasLease) {
        hasLease = true;
        setLeaseLost(false);
      }
      if (hasLease) {
        fit.fit();
        if (connected && activeRef.current) {
          const nextSize = measure();
          lastServerSize = { cols: nextSize.cols, rows: nextSize.rows };
          control({ type: "resize", size: nextSize });
        }
      }
    };
    const scheduleRelayout = (claimLease = false): void => {
      if (claimLease) pendingClaimLease = true;
      cancelAnimationFrame(layoutFrame);
      layoutFrame = requestAnimationFrame(() => {
        const shouldClaim = pendingClaimLease;
        pendingClaimLease = false;
        relayout(shouldClaim);
      });
    };
    const reclaimLeaseOnInteract = (): void => {
      if (!hasLease && connected && activeRef.current) relayout(true);
    };
    liveRef.current = { terminal, relayout: scheduleRelayout };
    // GPU 渲染延后到连接建立后，避免首帧与回放争抢主线程。
    const loadWebgl = (): void => {
      if (disposed || webgl !== undefined || webglDisabledForDebug()) return;
      try {
        webgl = new WebglAddon();
        const addon = webgl;
        addon.onContextLoss(() => {
          addon.dispose();
          if (webgl === addon) webgl = undefined;
          if (!disposed) scheduleRelayout();
        });
        terminal.loadAddon(addon);
        scheduleRelayout();
      } catch {
        try { webgl?.dispose(); } catch { /* 半途失败的扩展释放不了也不影响默认渲染。 */ }
        webgl = undefined;
      }
    };
    // 仅开发模式：输入到写入完成的延迟，正式包里这段会被整体删掉。
    const probe = import.meta.env.DEV
      ? createLatencyProbe({
        batch: 50,
        now: () => performance.now(),
        report: (stats) => console.info(
          `[终端延迟] webgl=${webgl === undefined ? "off" : "on"} 最近 ${stats.count} 次 中位数 ${stats.median.toFixed(1)}ms 95分位 ${stats.p95.toFixed(1)}ms`),
      })
      : null;
    const send = (bytes: Uint8Array): void => {
      if (!connected || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount + bytes.length > 1024 * 1024) {
        failed = true;
        setError("终端输入积压，连接已断开；未自动重发");
        socket.close();
        return;
      }
      socket.send(bytes);
    };
    const data = terminal.onData((text) => {
      const gap = performance.now() - lastInputAtRef.current;
      if (isReferenceTrigger(text, onReferenceKeyRef.current !== undefined, passthroughRef.current, lastInputRef.current, gap)) {
        // 第一个分号已经发给会话，退格删掉；没选引用时会把敲的两个一起还回去。
        const typed = lastInputRef.current + text;
        lastInputRef.current = "";
        send(new TextEncoder().encode("\x7f"));
        onReferenceKeyRef.current?.(typed);
        return;
      }
      // 还回去的 `;;` 不能让下一个分号接着唤起。
      lastInputRef.current = passthroughRef.current ? "" : text;
      lastInputAtRef.current = performance.now();
      probe?.input();
      send(new TextEncoder().encode(text));
    });
    // 非 UTF-8 的鼠标报告等必须逐字节发送，不经过 TextEncoder。
    const binary = terminal.onBinary((text) => send(Uint8Array.from(text, (char) => char.charCodeAt(0))));
    const output = createBatchedTerminalOutput(
      {
        writeBinary(bytes, onComplete) {
          terminal.write(bytes, () => {
            probe?.written();
            onComplete();
          });
        },
        ack(bytes) {
          if (!disposed) control({ type: "ack", bytes });
        },
      },
      () => disposed,
    );
    // 回放写完后再显示：先一次写完攒下的历史，重新铺满当前屏幕并滚到底，再显示并加载 GPU 渲染。
    const reveal = (reason: string): void => {
      if (shown || disposed) return;
      shown = true;
      clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      output.setHolding(false);
      void output.whenIdle().then(() => {
        if (disposed) return;
        if (hasLease && canMeasure()) fit.fit();
        terminal.scrollToBottom();
        setRevealed(true);
        if (import.meta.env.DEV && replayStart !== 0) {
          console.info(`[终端回放] pane=${pane} ${Math.round(performance.now() - replayStart)}ms ${replayBytes} 字节 触发=${reason}`);
        }
        webglFrame = requestAnimationFrame(() => {
          loadWebgl();
          if (activeRef.current) terminal.focus();
        });
      });
    };
    const armQuiet = (): void => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => reveal("静默"), REPLAY_QUIET_MS);
    };
    const scheduleServerSizeCheck = (): void => {
      clearTimeout(sizeSyncTimer);
      sizeSyncTimer = setTimeout(() => {
        if (disposed || !connected || !hasLease || !activeRef.current || !canMeasure()) return;
        const target = measure();
        if (!lastServerSize || lastServerSize.cols !== target.cols || lastServerSize.rows !== target.rows) {
          relayout(false);
        }
      }, 60);
    };
    output.setHolding(true);
    socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (disposed) return;
      if (event.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(event.data);
        if (!shown) {
          replayBytes += bytes.length;
          armQuiet();
        }
        output.pushBinary(bytes);
        return;
      }
      let message: { type: string; size?: { cols: number; rows: number }; message?: string; by?: string | null };
      try {
        message = JSON.parse(event.data);
      } catch {
        failed = true;
        setError("无法解析终端数据，请重新连接");
        socket.close();
        return;
      }
      output.enqueue(() => {
        if (disposed) return;
        if (message.type === "ready") {
          connected = true;
          reconnectAttemptsRef.current = 0;
          terminal.options.disableStdin = false;
          setStatus("ready");
          relayout(true);
          replayStart = performance.now();
          armQuiet();
          maxTimer = setTimeout(() => reveal("上限"), REPLAY_MAX_MS);
        } else if (message.type === "live") {
          replaying = false;
          if (shown) {
            if (hasLease) scheduleRelayout(false);
            terminal.scrollToBottom();
          } else {
            reveal("live");
          }
          scheduleServerSizeCheck();
        } else if (message.type === "size" && message.size) {
          lastServerSize = { cols: message.size.cols, rows: message.size.rows };
          if (!hasLease) {
            terminal.resize(message.size.cols, message.size.rows);
          } else if (!replaying) {
            // 若对端回显的仍是旧半屏尺寸（而没有紧跟着的 lease 被抢通知），60ms 后以当前全屏尺寸重新对齐。
            scheduleServerSizeCheck();
          }
        } else if (message.type === "warning" && typeof message.message === "string") {
          setWarning(message.message);
        } else if (message.type === "lease") {
          const ours = message.by === "U-Brain" || message.by === null;
          hasLease = ours;
          setLeaseLost(!ours);
          clearTimeout(sizeSyncTimer);
          if (!ours && lastServerSize) {
            terminal.resize(lastServerSize.cols, lastServerSize.rows);
          } else if (ours) {
            scheduleRelayout(false);
          }
        } else if (message.type === "exit") {
          exited = true;
          connected = false;
          terminal.options.disableStdin = true;
          setStatus("exited");
          reveal("exit");
        } else if (message.type === "error" && typeof message.message === "string") {
          failed = true;
          retryableError = isRetryableTerminalError(message.message, deviceId !== null);
          setError(message.message);
        }
      });
    };
    socket.onclose = () => {
      connected = false;
      if (disposed) return;
      terminal.options.disableStdin = true;
      reveal("close");
      // 等排队的 exit/error 事件处理完，避免误把会话结束当成网络断线。
      void output.whenIdle().finally(() => {
        if (disposed || exited) return;
        setStatus("disconnected");
        if (failed && !retryableError) return;
        const attempt = reconnectAttemptsRef.current;
        reconnectAttemptsRef.current = attempt + 1;
        retry = setTimeout(reconnectNow, terminalReconnectDelay(attempt));
      });
    };
    // 正在等重连时网络恢复或页面回到前台（手机切回、电脑唤醒），不必等完退避。
    const reconnectNow = (): void => {
      if (disposed || retry === undefined) return;
      clearTimeout(retry);
      retry = undefined;
      setRevision((value) => value + 1);
    };
    const onOnline = (): void => reconnectNow();
    const onVisible = (): void => {
      if (document.visibilityState === "visible") reconnectNow();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    socket.onerror = () => { /* close 负责重连和显示连接状态。 */ };
    const observer = new ResizeObserver(() => {
      if (activeRef.current) scheduleRelayout(false);
      else if (hasLease && canMeasure()) fit.fit();
    });
    observer.observe(host);
    void document.fonts?.ready.then(() => {
      if (!disposed) scheduleRelayout(false);
    });
    const onPointerDown = (): void => {
      reclaimLeaseOnInteract();
    };
    // 抢回尺寸只看用户操作。发送通道里还有 xterm 对程序查询的自动应答，放在那里会在别的设备接管后自己抢回来。
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) reclaimLeaseOnInteract();
    };
    const onFocus = (): void => setFocused(true);
    const onBlur = (): void => setFocused(false);
    host.addEventListener("pointerdown", onPointerDown);
    host.addEventListener("keydown", onKeyDown, true);
    host.addEventListener("focusin", onFocus);
    host.addEventListener("focusout", onBlur);
    const onPaste = (event: ClipboardEvent): void => {
      reclaimLeaseOnInteract();
      const images = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
      if (images.length === 0) return; // 文本由 xterm 根据真实 bracketed-paste 模式处理。
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!connected) return;
      setPasting(true);
      void (async () => {
        try {
          const paths: string[] = [];
          for (const image of images) paths.push((await client.deckTty7PasteImage(image, deviceId)).path);
          if (!disposed && connected) {
            terminal.paste(paths.join(" "));
            terminal.focus();
          }
        } catch (caught) {
          if (!disposed) setError(caught instanceof Error ? caught.message : String(caught));
        } finally { if (!disposed) setPasting(false); }
      })();
    };
    host.addEventListener("paste", onPaste, true);
    const onFileDrop = (event: Event): void => {
      if (deviceId !== null || !connected || !activeRef.current) return;
      reclaimLeaseOnInteract();
      const text = terminalDroppedPaths((event as CustomEvent<unknown>).detail);
      if (text === null) {
        setError(translateRef.current("deckTty7DropInvalid"));
        return;
      }
      setError(null);
      terminal.paste(text);
      terminal.focus();
    };
    host.addEventListener("you-brain:terminal-file-drop", onFileDrop);
    const focusFrame = activeRef.current ? requestAnimationFrame(() => terminal.focus()) : 0;
    return () => {
      disposed = true;
      connected = false;
      clearTimeout(retry);
      clearTimeout(sizeSyncTimer);
      clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      if (focusFrame !== 0) cancelAnimationFrame(focusFrame);
      cancelAnimationFrame(layoutFrame);
      cancelAnimationFrame(webglFrame);
      if (liveRef.current?.terminal === terminal) liveRef.current = null;
      observer.disconnect();
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("keydown", onKeyDown, true);
      host.removeEventListener("focusin", onFocus);
      host.removeEventListener("focusout", onBlur);
      host.removeEventListener("keydown", preserveTerminalImeInput, true);
      host.removeEventListener("paste", onPaste, true);
      host.removeEventListener("you-brain:terminal-file-drop", onFileDrop);
      socket.close();
      data.dispose();
      binary.dispose();
      replies.dispose();
      terminal.dispose();
    };
  }, [client, pane, deviceId, revision, connect]);

  useEffect(() => {
    const live = liveRef.current;
    if (live && hostRef.current) live.terminal.options.theme = terminalTheme(hostRef.current);
  }, [resolved]);

  useEffect(() => {
    if (!active) return;
    const live = liveRef.current;
    if (live === null) return;
    live.relayout(true);
    live.terminal.focus();
  }, [active]);

  // 外观变化：只改 xterm 选项并重新排版，不重建终端和连接。
  const { fontFamily, fontSize, lineHeight } = appearance;
  useEffect(() => {
    const live = liveRef.current;
    if (live === null) return;
    const { options } = live.terminal;
    if (options.fontFamily === fontFamily && options.fontSize === fontSize && options.lineHeight === lineHeight) return;
    options.fontFamily = fontFamily;
    options.fontSize = fontSize;
    options.lineHeight = lineHeight;
    live.relayout();
  }, [fontFamily, fontSize, lineHeight]);

  useEffect(() => {
    if (!active || !pendingPaste || status !== "ready") return;
    if (handledPasteRef.current === pendingPaste.seq) return;
    const live = liveRef.current;
    if (live === null) return;
    handledPasteRef.current = pendingPaste.seq;
    if (pendingPaste.raw === true) {
      // 当作用户亲手敲的字符发出（不走 bracketed paste），和用户亲手敲的一样。
      passthroughRef.current = true;
      try {
        live.terminal.input(pendingPaste.text, true);
      } finally {
        passthroughRef.current = false;
      }
    } else {
      live.terminal.paste(pendingPaste.text);
    }
    const seq = pendingPaste.seq;
    onPasteHandled?.(seq);
    const frame = requestAnimationFrame(() => live.terminal.focus());
    return () => cancelAnimationFrame(frame);
  }, [active, pendingPaste, status, onPasteHandled]);

  const connectionText = status === "ready" ? (revealed ? null : t("deckTty7Connecting"))
    : t(status === "connecting" ? "deckTty7Connecting" : status === "exited" ? "deckTty7Exited" : "deckTty7Disconnected");
  const hasFloat = connectionText !== null || pasting || error !== null || warning !== null || leaseLost;
  return (
    <div className={[
      "deck-tty7-terminal",
      focused && active ? "is-focused" : "",
      active ? "is-active" : "is-inactive",
    ].filter(Boolean).join(" ")}>
      <div ref={hostRef} className={revealed ? "deck-tty7-xterm" : "deck-tty7-xterm is-replaying"} aria-label={t("deckTty7ScreenLabel")}
        // xterm 已编码这些按键；不要让应用快捷键再处理。
        onKeyDown={(event) => event.stopPropagation()}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = deviceId === null && active && status === "ready" && window.__TAURI__ && navigator.platform.startsWith("Mac") ? "copy" : "none";
        }}
        onDrop={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault();
        }} />
      {/* 状态悬浮在终端右下角，只在有内容时出现，不占终端的行列。 */}
      {hasFloat && <div className="deck-tty7-float">
        {connectionText !== null && <p className="deck-tty7-float-item" role="status">
          {connectionText}
          {status === "disconnected" && <button type="button" className="btn small quiet"
            onClick={() => setRevision((value) => value + 1)}>{t("deckTty7Reconnect")}</button>}
        </p>}
        {pasting && <p className="deck-tty7-float-item" role="status">{t("deckTty7Pasting")}</p>}
        {error !== null && <p className="deck-tty7-float-item is-error" role="alert">{error}</p>}
        {warning !== null && <p className="deck-tty7-float-item" role="status">{warning}</p>}
        {leaseLost && <p className="deck-tty7-float-item" role="status">{t("deckTty7LeaseLost")}</p>}
      </div>}
    </div>
  );
}
