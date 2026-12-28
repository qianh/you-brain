import { expect, test } from "bun:test";
import { almaFolderPicker } from "../../src/lib/alma-folder.js";

const origin = "http://127.0.0.1:4171";
function fixture(open?: Parameters<typeof almaFolderPicker>[2]) {
  const frame = { contentWindow: {} as Window, hidden: false, isConnected: true };
  const errors: string[] = [];
  const picker = almaFolderPicker(frame as HTMLIFrameElement, origin, open, (error) => errors.push(error));
  function request() {
    const replies: unknown[] = [];
    const port = { postMessage: (path: unknown) => { replies.push(path); }, close: () => {} } as MessagePort;
    const event = { source: frame.contentWindow, origin, data: { type: "u-brain:alma-pick-folder" }, ports: [port] };
    return { event, replies };
  }
  return { ...picker, frame, errors, request };
}

test("only the visible, connected Alma frame with its own reply port can open the picker", async () => {
  let calls = 0;
  const { frame, request, receive } = fixture(async () => { calls++; return null; });
  const { event } = request();
  await receive({ ...event, source: null });
  await receive({ ...event, origin: origin + "0" });
  await receive({ ...event, ports: [] });
  await receive({ ...event, data: { type: "other" } });
  frame.hidden = true;
  await receive(request().event);
  frame.hidden = false;
  frame.isConnected = false;
  await receive(request().event);
  expect(calls).toBe(0);
});

test("returns one absolute path without altering Unicode, spaces or quotes", async () => {
  const path = "/tmp/项目 'sample' #1";
  const values = [path, [path], null, "relative"];
  const { request, receive, errors } = fixture(async () => values.shift() ?? null);
  for (const expected of [path, path, null, null]) {
    const { event, replies } = request();
    await receive(event);
    expect(replies).toEqual([expected]);
  }
  expect(errors).toEqual([]);
});

test("a duplicate or a navigation cannot receive the pending path", async () => {
  let resolve!: (path: string) => void;
  const { request, receive, cancel } = fixture(() => new Promise<string>((done) => { resolve = done; }));
  const first = request();
  const second = request();
  const pending = receive(first.event);
  await receive(second.event);
  cancel();
  resolve("/tmp/stale");
  await pending;
  expect(first.replies).toEqual([null]);
  expect(second.replies).toEqual([null]);
});

test("switching away while the panel is open discards the path and allows a fresh pick", async () => {
  const { request, receive, frame } = fixture(async () => "/tmp/picked");
  const first = request();
  const pending = receive(first.event);
  frame.hidden = true;
  await pending;
  expect(first.replies).toEqual([null]);
  frame.hidden = false;
  const second = request();
  await receive(second.event);
  expect(second.replies).toEqual(["/tmp/picked"]);
});

test("missing and failed native pickers give a visible error and release the request", async () => {
  for (const open of [undefined, async () => { throw new Error("unavailable"); }]) {
    const { request, receive, errors } = fixture(open);
    const { event, replies } = request();
    await receive(event);
    expect(replies).toEqual([null]);
    expect(errors).toEqual([open ? "failed" : "unavailable"]);
  }
});
