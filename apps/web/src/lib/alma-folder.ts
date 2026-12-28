type FolderRequest = Pick<MessageEvent, "source" | "origin" | "data" | "ports">;
type OpenFolder = () => Promise<string | string[] | null>;

// One private reply port belongs to one Alma document. Neither the path nor
// the native dialog API is exposed to other frames or a later navigation.
export function almaFolderPicker(
  frame: HTMLIFrameElement,
  origin: string,
  open: OpenFolder | undefined,
  failed: (reason: "unavailable" | "failed") => void,
) {
  let pending: MessagePort | null = null;

  function finish(port: MessagePort, path: string | null) {
    if (pending === port) pending = null;
    port.postMessage(path);
    port.close();
  }

  function cancel() {
    if (pending) finish(pending, null);
  }

  async function receive(event: FolderRequest) {
    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== origin ||
        event.data?.type !== "u-brain:alma-pick-folder" || event.ports.length !== 1) return;
    const port = event.ports[0]!;
    if (pending || frame.hidden || !frame.isConnected) return finish(port, null);
    if (!open) {
      failed("unavailable");
      return finish(port, null);
    }
    pending = port;
    try {
      const picked = await open();
      if (pending !== port) return;
      const path = Array.isArray(picked) ? picked[0] : picked;
      finish(port, frame.isConnected && !frame.hidden && path?.startsWith("/") ? path : null);
    } catch {
      if (pending !== port) return;
      finish(port, null);
      failed("failed");
    }
  }

  return { receive, cancel };
}
