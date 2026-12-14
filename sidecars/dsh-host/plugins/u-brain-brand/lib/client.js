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

		const SYMBOL = "M6 17H8C15.732 17 22 23.268 22 31V58.5C22 65.3 25.6 69.5 31.25 69.5C36.9 69.5 40.5 65.3 40.5 58.5V31C40.5 23.268 46.768 17 54.5 17H56.5V38.4C60.22 36.1 64.46 35 69.6 35C83.37 35 94 45.35 94 59C94 72.65 83.19 83 69.18 83C58.4 83 49.49 78.37 44.7 70.8C40.87 78.82 34.62 83 26.85 83C14.55 83 6 73.2 6 59.5Z M66.85 48.85C66.85 43.47 63.97 43.09 60.86 45.48C57.17 48.32 54.68 52.53 54.68 55.53C54.68 57.35 55.75 58.5 57.45 59C55.75 59.5 54.68 60.65 54.68 62.47C54.68 65.47 57.17 69.68 60.86 72.52C63.97 74.91 66.85 74.53 66.85 69.15C66.85 65.2 66.05 62.61 66.05 59C66.05 55.39 66.85 52.8 66.85 48.85Z M71.15 48.85C71.15 43.47 74.03 43.09 77.14 45.48C80.83 48.32 83.32 52.53 83.32 55.53C83.32 57.35 82.25 58.5 80.55 59C82.25 59.5 83.32 60.65 83.32 62.47C83.32 65.47 80.83 69.68 77.14 72.52C74.03 74.91 71.15 74.53 71.15 69.15C71.15 65.2 71.95 62.61 71.95 59C71.95 55.39 71.15 52.8 71.15 48.85Z";
		const SMALL = "M6.25 16.75H8.25C15.85 16.75 22 22.9 22 30.5V59C22 73 40.5 73 40.5 59V30.5C40.5 22.9 46.65 16.75 54.25 16.75H56.25V38.2C72.5 28 94 39.8 94 59C94 83.6 62.5 92.8 45.2 72.1C32.5 91.8 6.25 84.6 6.25 59Z M66.5 48.5C66.5 39.4 49.5 50.8 56 59C49.5 67.2 66.5 78.6 66.5 69.5Z M71.5 48.5C71.5 39.4 88.5 50.8 82 59C88.5 67.2 71.5 78.6 71.5 69.5Z";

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
				const { theme, palette } = event.data;
				if (typeof theme !== "string") return;
				const customCss = atelierCss(theme, palette);
				style.textContent = baseCss + customCss;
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
			}, "u-brain-brand: restore");
		};
		return module.exports;
	}
});
