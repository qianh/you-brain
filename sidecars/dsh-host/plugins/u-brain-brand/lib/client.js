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

		// 与 apps/web/src/components/brand-logo.ts 同一张图。
		const LOGO = "data:image/png;base64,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";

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
				bg: "#fcefe4", surface: "#fff9f4", surface2: "#fbe7ec", surface3: "#f6d7e1",
				hover: "rgba(204,47,105,0.06)", active: "rgba(204,47,105,0.11)", activeAccent: "rgba(204,47,105,0.15)", bubbleHi: "#efc2d2",
			}) +
			dshThemeCss("celadon", false, {
				bg: "#ecf3f0", surface: "#f9fcfb", surface2: "#e2ece7", surface3: "#d3e2db",
				hover: "rgba(15,118,110,0.055)", active: "rgba(15,118,110,0.105)", activeAccent: "rgba(15,118,110,0.15)", bubbleHi: "#c2d8cf",
			}) +
			dshThemeCss("sandstone", false, {
				bg: "#f4ede3", surface: "#fcf9f4", surface2: "#ece2d5", surface3: "#e0d3c2",
				hover: "rgba(184,70,36,0.055)", active: "rgba(184,70,36,0.105)", activeAccent: "rgba(184,70,36,0.15)", bubbleHi: "#d4c3ae",
			}) +
			dshThemeCss("aurora", true, {
				bg: "#0c1322", surface: "#121c30", surface2: "#19263f", surface3: "#223352",
				hover: "rgba(56,232,210,0.065)", active: "rgba(56,232,210,0.12)", activeAccent: "rgba(45,212,191,0.18)", bubbleHi: "#2b4168",
			}) +
			dshThemeCss("obsidian", true, {
				bg: "#131110", surface: "#1b1917", surface2: "#25221e", surface3: "#312c27",
				hover: "rgba(232,176,75,0.065)", active: "rgba(232,176,75,0.12)", activeAccent: "rgba(232,176,75,0.18)", bubbleHi: "#3d362f",
			});
		const CUSTOM_THEMES = { dopamine: true, celadon: true, sandstone: true, aurora: true, obsidian: true };
		const DARK_THEMES = { dark: true, aurora: true, obsidian: true };

		function Mark(props) {
			const size = props.size || 24;
			return h("img", { src: LOGO, alt: "", width: size, height: size, className: props.className, style: { borderRadius: Math.round(size * 0.24), display: "block" } });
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
			style.textContent = '[class*="previewBadge"]:empty{display:none}' + THEME_CSS;
			document.head.appendChild(style);

			// 跟随 U-Brain 宿主的主题：DSH 跨源读不到宿主，开口要一次，之后宿主切主题会主动推。
			const root = document.documentElement;
			const receiveTheme = (event) => {
				if (event.source !== window.parent || event.data?.type !== "u-brain:theme") return;
				const theme = event.data.theme;
				if (typeof theme === "string" && CUSTOM_THEMES[theme]) root.dataset.ubTheme = theme;
				else delete root.dataset.ubTheme;
				// 把 DSH 自己的明暗也切到宿主的深浅：上面的自定义配色只在明暗对得上时才生效，
				// 浅色宿主下 DSH 若还停在跟随系统的深色，配色就整个落空。
				if (theme === "light" || theme === "dark" || CUSTOM_THEMES[theme]) {
					try {
						ctx.theme.setTheme(DARK_THEMES[theme] ? "dark" : "light");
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
