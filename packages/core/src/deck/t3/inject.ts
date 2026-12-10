/**
 * 经 T3 转发（proxy.ts）插进 T3 首页的脚本，在 T3 页面里运行，只和嵌着它的 U-Brain 指挥台用 postMessage 通信：
 *
 * - 主题：开口要一次 U-Brain 当前主题，之后宿主切主题会推送；多巴胺时覆盖 T3 的颜色变量
 *   （只在 T3 是浅色时覆盖，T3 深色时文字是浅色，套亮底会看不清）。
 * - 引用：在 T3 输入框（ProseMirror，data-testid="composer-editor"）里快速连敲 `;;`（或全角 `；；`，间隔不超过 0.6 秒）时，删掉这两个分号，
 *   通知宿主弹 U-Brain 引用选择器；宿主选好后把 `@/路径.md ` 发回来，插到原来的光标处。
 *   单个分号照常输入；`@` 不拦截，留给 T3 自己的文件菜单。
 *   直接关掉选择器不留下分号；在选择器里又敲一个分号时宿主发 passthrough，这里把敲的那两个分号插回去。
 *
 * 只接受父窗口、且父窗口是本机地址（127.0.0.1 / localhost / tauri）的消息。
 */
export const T3_INJECT_PATH = "/__u-brain/t3.js";

const DOPAMINE = 'html[data-ub-theme][data-ub-theme="dopamine"]:not(.dark)';

/** 与 apps/web/src/styles/tokens.css 的 [data-theme="dopamine"] 同一套颜色。 */
export const T3_DOPAMINE_CSS =
  `${DOPAMINE}, ${DOPAMINE} [data-app-sidebar] {` +
  [
    "--background:#fcefe4",
    "--app-chrome-background:#fcefe4",
    "--toolbar-background:#fcefe4",
    "--toolbar-foreground:#2b1a33",
    "--toolbar-border:rgba(110,40,80,0.11)",
    "--toolbar-control:#fff9f4",
    "--toolbar-control-foreground:#2b1a33",
    "--toolbar-control-hover:#fbe7ec",
    "--surface-raised:#fff9f4",
    "--foreground:#2b1a33",
    "--card:#fff9f4",
    "--card-foreground:#2b1a33",
    "--popover:#fff9f4",
    "--popover-foreground:#2b1a33",
    "--primary:#cc2f69",
    "--primary-foreground:#ffffff",
    "--secondary:#fbe7ec",
    "--secondary-foreground:#2b1a33",
    "--muted:#fbe7ec",
    "--muted-foreground:#8e7b95",
    "--placeholder:#8e7b95",
    "--accent:#fbe7ec",
    "--accent-foreground:#2b1a33",
    "--message-surface:#f6d7e1",
    "--message-foreground:#2b1a33",
    "--message-action:#cc2f69",
    "--message-action-foreground:#ffffff",
    "--message-action-hover:#b5285c",
    "--border:rgba(110,40,80,0.11)",
    "--input:rgba(110,40,80,0.22)",
    "--ring:#cc2f69",
    "--sidebar:#fbe7ec",
    "--sidebar-foreground:#2b1a33",
    "--sidebar-muted-foreground:#8e7b95",
    "--sidebar-control-surface:#f6d7e1",
    "--sidebar-row-hover:rgba(204,47,105,0.06)",
    "--sidebar-row-active:#fff9f4",
    "--sidebar-row-selected:#fff9f4",
    "--sidebar-border:rgba(110,40,80,0.11)",
    "--sidebar-stage-fade:#fbe7ec",
    "--code-background:#fbe7ec",
  ].join(";") +
  "}" +
  `${DOPAMINE} body{background-color:#fcefe4}`;

export const T3_INJECT_SCRIPT = `(() => {
  if (window.parent === window || window.__uBrainT3) return;
  window.__uBrainT3 = true;
  var EDITOR = '[data-testid="composer-editor"]';
  var root = document.documentElement;
  var style = document.createElement("style");
  style.setAttribute("data-u-brain", "");
  style.textContent = ${JSON.stringify(T3_DOPAMINE_CSS)};
  (document.head || root).appendChild(style);

  function trustedHost(origin) {
    try {
      var url = new URL(origin);
      return url.protocol === "tauri:" || url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "tauri.localhost";
    } catch (error) {
      return false;
    }
  }
  function post(message) {
    window.parent.postMessage(message, "*");
  }

  var lastEditor = null;
  var savedRange = null;
  var passthrough = false;
  function editorOf(target) {
    return target instanceof Element ? target.closest(EDITOR) : null;
  }
  document.addEventListener("focusin", function (event) {
    var editor = editorOf(event.target);
    if (editor) lastEditor = editor;
  }, true);

  function openPicker(editor) {
    lastEditor = editor;
    var selection = window.getSelection();
    savedRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
    post({ type: "u-brain:t3-ref:open" });
  }
  function isTrigger(value) {
    return value === ";" || value === "\\uff1b";
  }
  // 上一个分号进输入框的时间；之后又有别的输入就清掉。
  var triggerAt = 0;
  // 唤起时实际敲的两个字符（半角或全角），要打分号本身时插回去。
  var typed = ";;";
  // 光标前的两个字符。
  function beforeCaret(editor) {
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return "";
    var caret = selection.getRangeAt(0);
    if (!caret.collapsed || !editor.contains(caret.startContainer)) return "";
    var range = document.createRange();
    range.setStart(editor, 0);
    range.setEnd(caret.startContainer, caret.startOffset);
    return range.toString().slice(-2);
  }
  // 在字进了输入框之后判断：各家输入法发 keydown、beforeinput 的方式不一样，input 事件都有。
  document.addEventListener("input", function (event) {
    if (passthrough || event.isComposing || event.inputType === "deleteCompositionText") return;
    var editor = editorOf(event.target);
    if (!editor || !isTrigger(event.data)) {
      triggerAt = 0;
      return;
    }
    var now = Date.now();
    var pair = beforeCaret(editor);
    if (now - triggerAt > 600 || pair.length !== 2 || !isTrigger(pair[0]) || !isTrigger(pair[1])) {
      triggerAt = now;
      return;
    }
    triggerAt = 0;
    typed = pair;
    // 等编辑器处理完这次输入再删。
    setTimeout(function () {
      document.execCommand("delete");
      document.execCommand("delete");
      openPicker(editor);
    }, 0);
  }, true);

  // ⌘⇧2 / Ctrl+Shift+2：焦点在 T3 里时宿主收不到按键，转告宿主打开选择器（取消时不还 @）。
  var mac = /Mac|iPhone|iPad/.test(navigator.platform);
  document.addEventListener("keydown", function (event) {
    var mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (mod && event.shiftKey && !event.altKey && (event.key === "2" || event.key === "@")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      var editor = editorOf(event.target) || document.querySelector(EDITOR);
      if (editor) lastEditor = editor;
      var selection = window.getSelection();
      savedRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
      post({ type: "u-brain:t3-ref:shortcut" });
    }
  }, true);

  function insert(text) {
    var editor = lastEditor && lastEditor.isConnected ? lastEditor : document.querySelector(EDITOR);
    if (!editor) return;
    editor.focus();
    if (savedRange && editor.contains(savedRange.startContainer)) {
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(savedRange);
    }
    savedRange = null;
    passthrough = true;
    try {
      document.execCommand("insertText", false, text);
    } finally {
      passthrough = false;
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent || !trustedHost(event.origin)) return;
    var data = event.data;
    if (!data || typeof data.type !== "string") return;
    if (data.type === "u-brain:theme") {
      if (data.theme === "dopamine") root.dataset.ubTheme = "dopamine";
      else delete root.dataset.ubTheme;
    } else if (data.type === "u-brain:t3-ref:insert" && typeof data.text === "string" && data.text.length <= 4096) {
      insert(data.text);
    } else if (data.type === "u-brain:t3-ref:passthrough") {
      insert(typed);
    }
  });
  post({ type: "u-brain:theme:request" });
  post({ type: "u-brain:t3-ref:ready" });
})();
`;
