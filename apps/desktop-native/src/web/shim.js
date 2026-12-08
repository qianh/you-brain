// 给内嵌网页提供 Tauri 壳同样的入口：window.__TAURI__.core.invoke 和 dialog.open。
// 调用经 wry IPC 交给外壳（src/web/bridge.rs），外壳做完后调 __uBrainBridge.settle 兑现 Promise。
(() => {
  if (window.top !== window || window.__TAURI__) return;
  const pending = new Map();
  let next = 0;
  const invoke = (command, args) =>
    new Promise((resolve, reject) => {
      next += 1;
      const id = next;
      pending.set(id, { resolve, reject });
      try {
        window.ipc.postMessage(JSON.stringify({ type: "invoke", id, command: String(command), args: args ?? {} }));
      } catch (error) {
        pending.delete(id);
        reject(String(error));
      }
    });
  Object.defineProperty(window, "__uBrainBridge", {
    value: Object.freeze({
      settle(id, ok, value) {
        const call = pending.get(id);
        if (!call) return;
        pending.delete(id);
        if (ok) call.resolve(value);
        else call.reject(value);
      },
    }),
  });
  Object.defineProperty(window, "__TAURI__", {
    value: Object.freeze({
      core: Object.freeze({ invoke }),
      dialog: Object.freeze({ open: (options) => invoke("plugin:dialog|open", { options: options ?? {} }) }),
    }),
  });
})();
