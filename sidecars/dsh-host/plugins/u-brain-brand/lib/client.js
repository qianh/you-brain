// u-brain-brand 的浏览器半边：顶掉官方品牌包，把 DeepSeek 的 logo / 名称 / 首屏标题换成 U-Brain 的。
// 手写的 DSH 客户端模块（格式与它自己构建的 lib/client.js 一致），不依赖它们 monorepo 的构建链。
window.__ModuleLoader__.load({
	id: "u-brain-brand",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;

		const SYMBOL = "M5 23H9C15.08 23 20 27.92 20 34V58C20 63.52 24.48 68 30 68C47.5 68 33 23 67 23C82.46 23 95 34.64 95 49V51C95 65.36 83.36 77 69 77C54 77 48 68 44 58C41.5 69 35.5 77 25 77C13.95 77 5 68.05 5 57Z M48 50C50 60.8 55.5 68 65 68C73.28 68 80 61.28 80 53V47C80 38.72 73.28 32 65 32C55.5 32 50 39.2 48 50Z M29 23H32C37.9 23 42.5 27.45 43 33C39.7 37 37.6 43.5 36.5 49V38C36.5 32 34 26.5 29 23Z";
		const SMALL = "M5 22H9C15.35 22 20.5 27.15 20.5 33.5V57C20.5 62.25 24.75 66.5 30 66.5C45.5 66.5 33 22 67 22C82.5 22 95 34 95 49V51C95 66 83 78 68 78C55 78 48.5 70.5 44 60C41 70.5 35.5 78 25.5 78C14.18 78 5 68.82 5 57.5Z M49.5 50C51.5 60 56 67 65 67C73 67 79.5 60.5 79.5 52.5V47.5C79.5 39.5 73 33 65 33C56 33 51.5 40 49.5 50Z M28.5 22H31.5C37 22 41 26 41.5 31C38.5 34.5 36 39.5 34.5 45V37C34.5 30.5 32.5 25 28.5 22Z";

		// 首屏文案：DSH 把它放在 conversation 命名空间的 hero.headline / hero.preview，没有插槽可换，
		// 只能在翻译层改写；“预览版”角标是 DSH 自己的版本标，U-Brain 不沿用，置空后用样式收起。
		const COPY = {
			"hero.headline": { zh: "你的第二大脑，随时待命", en: "Your second brain, on call" },
			"hero.preview": { zh: "", en: "" },
		};

		// 自定义主题：与 apps/web/src/styles/tokens.css 的各主题同一套底色。
		// 只换底色不换文字色；亮主题只在 DSH 浅色下生效，暗主题只在 DSH 深色下生效，确保对比度始终清晰。
		function dshThemeCss(name, dark, p) {
			const cond = dark ? "body[data-ds-dark-theme]" : "body:not([data-ds-dark-theme])";
			return (
				'html[data-ub-theme="' + name + '"]:has(' + cond + "){background:" + p.bg + "}" +
				'html[data-ub-theme="' + name + '"] ' + cond + "{" +
				"--ub-brand:" + p.accent + ";" +
				"--dsw-alias-bg-base:" + p.bg + ";" +
				"--dsw-alias-bg-layer-1:" + p.surface + ";" +
				"--dsw-alias-bg-layer-2:" + p.surface + ";" +
				"--dsw-alias-bg-layer-3:" + p.surface + ";" +
				"--dsw-alias-bg-document-preview:" + p.surface + ";" +
				"--dsw-alias-bg-module-platform:" + p.surface2 + ";" +
				"--dsw-alias-bg-overlay:" + p.surface3 + ";" +
				"--dsw-alias-markdown-code-block:" + p.surface2 + ";" +
				"--dsw-alias-markdown-code-block-banner:" + p.surface3 + ";" +
				"--dsw-alias-markdown-code-segment-selected:" + p.surface + ";" +
				"--dsw-alias-markdown-code-segment-unselected:" + p.surface3 + ";" +
				"--dsw-alias-interactive-bg-hover:" + p.hover + ";" +
				"--dsw-alias-interactive-bg-active:" + p.active + ";" +
				"--dsw-alias-interactive-bg-hover-solid:" + p.surface3 + ";" +
				"--dsw-specific-sidebar-fill:" + p.surface2 + ";" +
				"--dsw-specific-sidebar-nav-item-hover:" + p.hover + ";" +
				"--dsw-specific-sidebar-nav-item-active:" + p.active + ";" +
				"--dsw-specific-sidebar-nav-item-active-accent:" + p.activeAccent + ";" +
				"--dsw-specific-input-major:" + p.surface + ";" +
				"--dsw-specific-bubble:" + p.surface3 + ";" +
				"--dsw-specific-bubble-highlight:" + p.bubbleHi + ";" +
				"--dsw-specific-selector:" + p.surface2 + ";" +
				"--dsw-specific-tip:" + p.surface2 + ";" +
				"background-color:" + p.bg + "}"
			);
		}
		// 只在宿主发来材质后让主画面透光，编辑器和浮层保留原有底色。
		const GLASS_CSS = `
			html[data-ub-glass] {
				color-scheme: light;
				--ub-wash: 50%; --ub-side: 38%; --ub-bubble: 87%;
				background: transparent !important;
			}
			html[data-ub-glass="liquid"] { --ub-wash: 25%; --ub-side: 24%; --ub-bubble: 74%; }
			html[data-ub-glass] body {
				--ub-paper: #f7fbff;
				--dsw-specific-sidebar-fill: color-mix(in srgb, var(--ub-paper) var(--ub-side), transparent) !important;
				--dsw-specific-input-major: color-mix(in srgb, var(--ub-paper) 91%, transparent) !important;
				--dsw-specific-bubble: color-mix(in srgb, var(--ub-paper) var(--ub-bubble), transparent) !important;
				background: color-mix(in srgb, var(--ub-paper) var(--ub-wash), transparent) !important;
			}
			html[data-ub-glass]:has(body[data-ds-dark-theme]) { color-scheme: dark; }
			html[data-ub-glass] body[data-ds-dark-theme] { --ub-paper: #151c29; }
			html[data-ub-glass] :is(#root, [class^="_frame_"], [class^="_backing_"],
				[class*="_tabHost_"]:not([class*="_float_"]), [class*="_emptyTabHost_"]) {
				background-color: transparent !important;
			}
		`;
		const THEME_CSS =
			dshThemeCss("dopamine", false, {
				bg: "#fcefe4", surface: "#fff9f4", surface2: "#fbe7ec", surface3: "#f6d7e1", accent: "#b3235b",
				hover: "rgba(204,47,105,0.06)", active: "rgba(204,47,105,0.11)", activeAccent: "rgba(204,47,105,0.15)", bubbleHi: "#efc2d2",
			}) +
			dshThemeCss("celadon", false, {
				bg: "#ecf3f0", surface: "#f9fcfb", surface2: "#e2ece7", surface3: "#d3e2db", accent: "#006653",
				hover: "rgba(15,118,110,0.055)", active: "rgba(15,118,110,0.105)", activeAccent: "rgba(15,118,110,0.15)", bubbleHi: "#c2d8cf",
			}) +
			dshThemeCss("sandstone", false, {
				bg: "#f4ede3", surface: "#fcf9f4", surface2: "#ece2d5", surface3: "#e0d3c2", accent: "#ab3f1f",
				hover: "rgba(184,70,36,0.055)", active: "rgba(184,70,36,0.105)", activeAccent: "rgba(184,70,36,0.15)", bubbleHi: "#d4c3ae",
			}) +
			dshThemeCss("aurora", true, {
				bg: "#0c1322", surface: "#121c30", surface2: "#19263f", surface3: "#223352", accent: "#2dd4bf",
				hover: "rgba(56,232,210,0.065)", active: "rgba(56,232,210,0.12)", activeAccent: "rgba(45,212,191,0.18)", bubbleHi: "#2b4168",
			}) +
			dshThemeCss("obsidian", true, {
				bg: "#131110", surface: "#1b1917", surface2: "#25221e", surface3: "#312c27", accent: "#e8b04b",
				hover: "rgba(232,176,75,0.065)", active: "rgba(232,176,75,0.12)", activeAccent: "rgba(232,176,75,0.18)", bubbleHi: "#3d362f",
			});
		const CUSTOM_THEMES = { dopamine: true, celadon: true, sandstone: true, aurora: true, obsidian: true };
		const DARK_THEMES = { dark: true, aurora: true, obsidian: true };
		function atelierCss(name, palette) {
			if (!palette || typeof palette.dark !== "boolean" || !/^[a-z]+$/.test(name)) return "";
			if (!["bg", "surface", "surface2", "surface3", "accent", "text"].every(key =>
				typeof palette[key] === "string" && /^#[\da-f]{6}$/i.test(palette[key]))) return "";
			return dshThemeCss(name, palette.dark, {
				...palette, hover: palette.text + "0f", active: palette.text + "1a",
				activeAccent: palette.accent + "26", bubbleHi: palette.accent + "33",
			});
		}

		function Mark(props) {
			const size = props.size || 24;
			return h("svg", {
				width: size, height: size, className: props.className, viewBox: "0 0 100 100",
				fill: "currentColor", fillRule: "evenodd", "aria-hidden": true,
				style: { display: "block", color: "var(--ub-brand, inherit)" },
			}, h("path", { d: size <= 32 ? SMALL : SYMBOL }));
		}

		function Name() {
			return h("span", { style: { fontWeight: 700, fontSize: 17, letterSpacing: 0.2 } }, "U-Brain");
		}

		exports.inject = ["slots", "locale", "theme"];

		exports.apply = function apply(ctx) {
			ctx.slots.inject("sidebar.brand.mark", () =>
				ctx.slots.inject("sidebar.brand.name", function* () {
					yield ctx.slots.register({ name: "sidebar.brand.mark" }, Mark);
					yield ctx.slots.register({ name: "sidebar.brand.name" }, Name);
				}),
			);
			ctx.slots.inject("conversation.hero.brand.mark", () => ctx.slots.register({ name: "conversation.hero.brand.mark" }, Mark));

			const locale = ctx.locale;
			const translate = locale.translate;
			locale.translate = function (ns, key, params) {
				const copy = ns === "conversation" ? COPY[key] : undefined;
				if (copy !== undefined) return String(this.snapshot.active).toLowerCase().startsWith("zh") ? copy.zh : copy.en;
				return translate.call(this, ns, key, params);
			};
			const style = document.createElement("style");
			const baseCss = '[class*="previewBadge"]:empty{display:none}' + THEME_CSS;
			style.textContent = baseCss;
			document.head.appendChild(style);

			// 跟随 U-Brain 宿主的主题：DSH 跨源读不到宿主，开口要一次，之后宿主切主题会主动推。
			const root = document.documentElement;
			const receiveTheme = (event) => {
				if (event.source !== window.parent || event.data?.type !== "u-brain:theme") return;
				const { theme, palette, glass } = event.data;
				if (typeof theme !== "string") return;
				const customCss = atelierCss(theme, palette);
				style.textContent = baseCss + customCss + GLASS_CSS;
				if (glass === "liquid" || glass === "frosted") root.dataset.ubGlass = glass;
				else delete root.dataset.ubGlass;
				if (customCss || Object.hasOwn(CUSTOM_THEMES, theme)) root.dataset.ubTheme = theme;
				else delete root.dataset.ubTheme;
				// 把 DSH 自己的明暗也切到宿主的深浅：上面的自定义配色只在明暗对得上时才生效，
				// 浅色宿主下 DSH 若还停在跟随系统的深色，配色就整个落空。
				if (theme === "light" || theme === "dark" || customCss || Object.hasOwn(CUSTOM_THEMES, theme)) {
					try {
						const dark = customCss ? palette.dark : DARK_THEMES[theme];
						ctx.theme.setTheme(dark ? "dark" : "light");
					} catch {
						// 取不到主题服务时只保留配色。
					}
				}
			};
			window.addEventListener("message", receiveTheme);
			if (window.parent !== window) window.parent.postMessage({ type: "u-brain:theme:request" }, "*");

			ctx.effect(() => () => {
				locale.translate = translate;
				style.remove();
				window.removeEventListener("message", receiveTheme);
				delete root.dataset.ubTheme;
				delete root.dataset.ubGlass;
			}, "u-brain-brand: restore");
		};
		return module.exports;
	}
});
