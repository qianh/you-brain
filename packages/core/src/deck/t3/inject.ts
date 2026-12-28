/**
 * 经 T3 转发（proxy.ts）插进 T3 首页的脚本，在 T3 页面里运行，只和嵌着它的 U-Brain 指挥台用 postMessage 通信：
 *
 * - 主题：开口要一次 U-Brain 当前主题，之后宿主切主题会推送；自定义主题（多巴胺、极光、黑金、天青、砂岩）覆盖 T3 的颜色变量，
 *   并把 T3 自己的明暗模式（t3code:theme-appearance-mode）同步成宿主的深浅，浅色宿主下不会出现深色 T3，反之亦然。
 * - 引用：在 T3 输入框（ProseMirror，data-testid="composer-editor"）里快速连敲 `;;`（或全角 `；；`，间隔不超过 0.6 秒）时，删掉这两个分号，
 *   通知宿主弹 U-Brain 引用选择器；宿主选好后把 `@/路径.md ` 发回来，插到原来的光标处。
 *   单个分号照常输入；`@` 不拦截，留给 T3 自己的文件菜单。
 *   直接关掉选择器不留下分号；在选择器里又敲一个分号时宿主发 passthrough，这里把敲的那两个分号插回去。
 *
 * 只接受父窗口、且父窗口是本机地址（127.0.0.1 / localhost / tauri）的消息。
 */
import atelier from "../atelier.json" with { type: "json" };

export const T3_INJECT_PATH = "/__u-brain/t3.js";

// 选择器不再依赖 T3 当前是浅色还是深色：底色、文字色一并覆盖，T3 的明暗由下面脚本里的 syncMode 跟着宿主走。
const DOPAMINE = 'html[data-ub-theme][data-ub-theme="dopamine"]';
const CELADON = 'html[data-ub-theme][data-ub-theme="celadon"]';
const SANDSTONE = 'html[data-ub-theme][data-ub-theme="sandstone"]';
const AURORA = 'html[data-ub-theme][data-ub-theme="aurora"]';
const OBSIDIAN = 'html[data-ub-theme][data-ub-theme="obsidian"]';

interface T3Palette {
  bg: string;
  surface: string;
  surface2: string;
  surface3: string;
  fg: string;
  mutedFg: string;
  primary: string;
  primaryFg: string;
  primaryHover: string;
  hover: string;
  border: string;
  input: string;
}

function buildT3ThemeCss(selector: string, p: T3Palette): string {
  return (
    `${selector}, ${selector} [data-app-sidebar] {` +
    [
      `--background:${p.bg}`,
      `--app-chrome-background:${p.bg}`,
      `--toolbar-background:${p.bg}`,
      `--toolbar-foreground:${p.fg}`,
      `--toolbar-border:${p.border}`,
      `--toolbar-control:${p.surface}`,
      `--toolbar-control-foreground:${p.fg}`,
      `--toolbar-control-hover:${p.surface2}`,
      `--surface-raised:${p.surface}`,
      `--foreground:${p.fg}`,
      `--card:${p.surface}`,
      `--card-foreground:${p.fg}`,
      `--popover:${p.surface}`,
      `--popover-foreground:${p.fg}`,
      `--primary:${p.primary}`,
      `--primary-foreground:${p.primaryFg}`,
      `--secondary:${p.surface2}`,
      `--secondary-foreground:${p.fg}`,
      `--muted:${p.surface2}`,
      `--muted-foreground:${p.mutedFg}`,
      `--placeholder:${p.mutedFg}`,
      `--accent:${p.surface2}`,
      `--accent-foreground:${p.fg}`,
      `--message-surface:${p.surface3}`,
      `--message-foreground:${p.fg}`,
      `--message-action:${p.primary}`,
      `--message-action-foreground:${p.primaryFg}`,
      `--message-action-hover:${p.primaryHover}`,
      `--border:${p.border}`,
      `--input:${p.input}`,
      `--ring:${p.primary}`,
      `--sidebar:${p.surface2}`,
      `--sidebar-foreground:${p.fg}`,
      `--sidebar-muted-foreground:${p.mutedFg}`,
      `--sidebar-control-surface:${p.surface3}`,
      `--sidebar-row-hover:${p.hover}`,
      `--sidebar-row-active:${p.surface}`,
      `--sidebar-row-selected:${p.surface}`,
      `--sidebar-border:${p.border}`,
      `--sidebar-stage-fade:${p.surface2}`,
      `--code-background:${p.surface2}`,
    ]
      .map((declaration) => `${declaration} !important`)
      .join(";") +
    "}" +
    `${selector} body{background-color:${p.bg} !important}`
  );
}

/** 与 apps/web/src/styles/tokens.css 的各主题同一套颜色。 */
export const T3_DOPAMINE_CSS = buildT3ThemeCss(DOPAMINE, {
  bg: "#fcefe4",
  surface: "#fff9f4",
  surface2: "#fbe7ec",
  surface3: "#f6d7e1",
  fg: "#2b1a33",
  mutedFg: "#755d7c",
  primary: "#cc2f69",
  primaryFg: "#ffffff",
  primaryHover: "#b5285c",
  hover: "rgba(204,47,105,0.06)",
  border: "rgba(110,40,80,0.11)",
  input: "rgba(110,40,80,0.22)",
});

export const T3_THEME_CSS =
  Object.entries(atelier).map(([name, colors]) => buildT3ThemeCss(`html[data-ub-theme][data-ub-theme="${name}"]`, {
    bg: colors.bg, surface: colors.surface, surface2: colors.surface2, surface3: colors.surface3,
    fg: colors.text, mutedFg: colors.muted, primary: colors.solid, primaryFg: "#ffffff",
    primaryHover: `color-mix(in srgb, ${colors.solid} 90%, black)`,
    hover: `${colors.text}0f`, border: `${colors.text}1e`, input: `${colors.text}3a`,
  })).join("") +
  T3_DOPAMINE_CSS +
  buildT3ThemeCss(CELADON, {
    bg: "#f6f9f8",
    surface: "#ffffff",
    surface2: "#e7efec",
    surface3: "#d1e4dc",
    fg: "#112a29",
    mutedFg: "#526c66",
    primary: "#00745b",
    primaryFg: "#ffffff",
    primaryHover: "#0b5c56",
    hover: "rgba(0,104,83,0.065)",
    border: "rgba(20,63,56,0.14)",
    input: "rgba(20,63,56,0.25)",
  }) +
  buildT3ThemeCss(SANDSTONE, {
    bg: "#f4ede3",
    surface: "#fcf9f4",
    surface2: "#ece2d5",
    surface3: "#e0d3c2",
    fg: "#241c16",
    mutedFg: "#736356",
    primary: "#ab3f1f",
    primaryFg: "#ffffff",
    primaryHover: "#933418",
    hover: "rgba(184,70,36,0.055)",
    border: "rgba(84,54,32,0.11)",
    input: "rgba(84,54,32,0.22)",
  }) +
  buildT3ThemeCss(AURORA, {
    bg: "#0c1322",
    surface: "#121c30",
    surface2: "#19263f",
    surface3: "#223352",
    fg: "#e8f2fa",
    mutedFg: "#7a93ae",
    primary: "#0b8075",
    primaryFg: "#ffffff",
    primaryHover: "#0a6f66",
    hover: "rgba(56,232,210,0.065)",
    border: "rgba(148,197,255,0.11)",
    input: "rgba(148,197,255,0.22)",
  }) +
  buildT3ThemeCss(OBSIDIAN, {
    bg: "#131110",
    surface: "#1b1917",
    surface2: "#25221e",
    surface3: "#312c27",
    fg: "#f3eee6",
    mutedFg: "#93887b",
    primary: "#9c6812",
    primaryFg: "#ffffff",
    primaryHover: "#875a0f",
    hover: "rgba(232,176,75,0.065)",
    border: "rgba(235,200,140,0.11)",
    input: "rgba(235,200,140,0.22)",
  });

// 主画布透出宿主的折射层。浮层、编辑器和终端沿用自己的实色背景。
const T3_GLASS_CSS = `
html[data-ub-glass] {
  --ub-tint: light-dark(#f7fbff, #121827);
  --ub-wash: 50%;
  --ub-side: 38%;
  --ub-edge: light-dark(#ffffff99, #e4ecff35);
  background: transparent !important;
}
html[data-ub-glass="liquid"] {
  --ub-wash: 25%;
  --ub-side: 23%;
  --ub-edge: light-dark(#ffffffce, #e4ecff60);
}
html[data-ub-glass].dark { color-scheme: dark; }
html[data-ub-glass]:not(.dark) { color-scheme: light; }
html[data-ub-glass][data-ub-glass] body {
  background: color-mix(in srgb, var(--ub-tint) var(--ub-wash), transparent) !important;
}
html[data-ub-glass][data-ub-glass], html[data-ub-glass][data-ub-glass] [data-app-sidebar] {
  --background: transparent !important;
  --app-chrome-background: transparent !important;
  --toolbar-background: color-mix(in srgb, var(--ub-tint) 42%, transparent) !important;
  --sidebar: color-mix(in srgb, var(--ub-tint) var(--ub-side), transparent) !important;
  --sidebar-stage-fade: transparent !important;
  --sidebar-border: var(--ub-edge) !important;
  --sidebar-row-selected: color-mix(in srgb, var(--ub-tint) 76%, transparent) !important;
  --message-surface: color-mix(in srgb, var(--card) 80%, transparent) !important;
  --surface-raised: color-mix(in srgb, var(--card) 90%, transparent) !important;
}
html[data-ub-glass] [role=dialog] [data-app-sidebar],
html[data-ub-glass] [role=dialog][data-app-sidebar] { --sidebar: var(--ub-tint) !important; }
html[data-ub-glass] [data-app-sidebar] { box-shadow: inset -1px 0 var(--ub-edge); }
html[data-ub-glass] :is([role=dialog], [role=menu], [role=listbox], .monaco-editor, .xterm, pre, [data-testid=composer-editor]) {
  --background: var(--ub-tint) !important;
}
`;

export const T3_INJECT_SCRIPT = `(() => {
  if (window.parent === window || window.__uBrainT3) return;
  window.__uBrainT3 = true;
  var EDITOR = '[data-testid="composer-editor"]';
  var CUSTOM_THEMES = Object.assign(Object.create(null), { dopamine: 1, celadon: 1, sandstone: 1, aurora: 1, obsidian: 1 }, ${JSON.stringify(Object.fromEntries(Object.keys(atelier).map((name) => [name, 1])))});
  var DARK_THEMES = Object.assign(Object.create(null), { dark: 1, aurora: 1, obsidian: 1 }, ${JSON.stringify(Object.fromEntries(Object.entries(atelier).map(([name, colors]) => [name, colors.dark])))});
  var MODE_KEY = "t3code:theme-appearance-mode";
  var HOST_THEME_KEY = "u-brain:host-theme";
  var root = document.documentElement;
  var style = document.createElement("style");
  style.setAttribute("data-u-brain", "");
  style.textContent = ${JSON.stringify(T3_THEME_CSS + T3_GLASS_CSS)};
  (document.head || root).appendChild(style);

  // 让 T3 自己的明暗模式跟着宿主：写它的偏好键，再补发一个 storage 事件让它重新应用（同窗口写 localStorage 不会触发该事件）。
  function notifyMode() {
    try {
      window.dispatchEvent(new StorageEvent("storage", { key: MODE_KEY }));
    } catch (error) {}
  }
  function syncMode(dark) {
    var mode = dark ? "dark" : "light";
    root.classList.toggle("dark", dark);
    try {
      if (window.localStorage.getItem(MODE_KEY) !== mode) window.localStorage.setItem(MODE_KEY, mode);
    } catch (error) {}
    notifyMode();
  }
  function applyHostTheme(theme) {
    if (typeof theme !== "string" || (theme !== "light" && theme !== "dark" && !CUSTOM_THEMES[theme])) {
      delete root.dataset.ubTheme;
      return;
    }
    if (CUSTOM_THEMES[theme]) root.dataset.ubTheme = theme;
    else delete root.dataset.ubTheme;
    try {
      window.localStorage.setItem(HOST_THEME_KEY, theme);
    } catch (error) {}
    syncMode(!!DARK_THEMES[theme]);
    // T3 的界面挂载得比这里晚：它订阅 storage 事件之后再补发两次，保证切到宿主的明暗。
    setTimeout(notifyMode, 600);
    setTimeout(notifyMode, 2000);
  }
  (function restoreHostTheme() {
    var saved = null;
    try {
      saved = window.localStorage.getItem(HOST_THEME_KEY);
    } catch (error) {}
    if (saved) applyHostTheme(saved);
  })();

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
      if (data.glass === "liquid" || data.glass === "frosted") root.dataset.ubGlass = data.glass;
      else delete root.dataset.ubGlass;
      applyHostTheme(data.theme);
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
