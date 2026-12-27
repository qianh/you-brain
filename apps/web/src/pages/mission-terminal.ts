import type { DeckTerminalSize, DockCommand, DockResult } from "@you-brain/core/http/types.js";
import type { TerminalTransport } from "./deck-tty7-terminal.js";

// Adapt task RPC to the existing xterm renderer. Only one write may be
// outstanding. Losing a reply never causes a keystroke to be re-sent.
export function missionTerminal(ask: (cmd: DockCommand) => Promise<DockResult>, pane: number, initial: DeckTerminalSize): TerminalTransport {
  let offset = 0, first = true, sending = false, closed = false;
  let resize: Pick<DeckTerminalSize, "cols" | "rows"> | undefined = initial;
  let timer: ReturnType<typeof setTimeout>;
  let input = new Uint8Array(0);
  let delay = 40;
  const emit = (data: string | ArrayBuffer) => socket.onmessage?.(new MessageEvent("message", { data }));
  const control = (type: string, message?: string) => emit(JSON.stringify({ type, message }));
  const socket: TerminalTransport = {
    get readyState() { return closed ? WebSocket.CLOSED : WebSocket.OPEN; },
    get bufferedAmount() { return input.length; },
    onmessage:null, onclose:null, onerror:null,
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      socket.onclose?.();
    },
    send(data) {
      if (closed) return;
      if (typeof data === "string") {
        const cmd = JSON.parse(data);
        if (cmd.type !== "resize") return;
        resize = cmd.size;
      } else {
        const buf = new Uint8Array(input.length + data.length);
        buf.set(input); buf.set(data,input.length); input = buf;
      }
      if (!sending) { clearTimeout(timer); timer = setTimeout(pump, 8); }
    },
  };
  async function pump() {
    if (closed || sending) return;
    sending = true;
    const chunk = input.slice(0,32768);
    input = input.slice(chunk.length);
    const size = resize;
    resize = undefined;
    try {
      const result = await ask({ action:"terminal", terminal:"stream", pane, offset,
        ...(size && {cols:size.cols,rows:size.rows}), ...(chunk.length && {bytes:btoa(String.fromCharCode(...chunk))}) });
      if (closed) return;
      if (first) control("ready");
      offset = result.offset ?? offset;
      if (result.bytes) emit(Uint8Array.from(atob(result.bytes), ch => ch.charCodeAt(0)).buffer);
      if (first) { first = false; control("live"); }
      if (result.exited) { control("exit"); socket.close(); return; }
      delay = result.bytes || chunk.length ? 35 : Math.min(1200,delay * 2);
      timer = setTimeout(pump,input.length || resize ? 0 : document.hidden ? 3000 : delay);
    } catch (e) {
      if (!closed) { control("error", e instanceof Error ? e.message : "终端已断开"); socket.close(); }
    } finally { sending = false; }
  }
  timer = setTimeout(pump,0);
  return socket;
}
