//! 设置页的状态和数据：配置、偏好、当前分区。画面在 `render.rs`。
//! 数据走 daemon 现有接口：`/api/config`（语言）、`/api/ui-prefs`（主题、指挥台页面、渲染开关）。

use std::collections::HashMap;
use std::time::Duration;

use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Map, Value, json};

use super::account_view::{AccountState, Undo};
use super::draft::DraftState;
use super::integrations_view::IntegState;
use super::portrait_view::PortraitState;
use super::model_view::ModelState;
use super::logic::{self, Section};
use super::t;
use crate::deck::Endpoint;
use crate::theme::{self, Palette, ThemeChoice};
use crate::topbar::Language;

const TOAST_SHORT: Duration = Duration::from_secs(3);
const TOAST_LONG: Duration = Duration::from_secs(6);
const PREFS_POLL: Duration = Duration::from_secs(5);

/// 设置页告诉外壳的事。
pub enum SettingsEvent {
    /// 去别的页面（未做成原生的分区、记忆）。
    Navigate(String),
    /// 主题换了：外壳立刻换颜色。
    Theme(ThemeChoice),
    /// 语言换了：外壳和各原生页立刻换文案。
    Language(Language),
    /// 偏好改了（渲染开关、指挥台页面启用）：外壳按新值重选，并同步给网页。
    Pref { key: String, value: String },
}

pub(super) struct Toast {
    pub text: String,
    pub danger: bool,
    pub sequence: u64,
    /// 提示条上的按钮（「撤销」）和点它做的事。
    pub action: Option<(String, Undo)>,
}

pub struct Settings {
    pub(super) endpoint: Endpoint,
    pub(super) language: Language,
    pub(super) palette: Palette,
    pub(super) theme_choice: ThemeChoice,
    visible: bool,
    pub(super) section: Section,
    pub(crate) web_panel: Option<Entity<gpui_webview::WebView>>,
    /// 上次保存的配置（`/api/config`）；读到之前是 None。
    pub(super) config: Option<Value>,
    pub(super) loading: bool,
    pub(super) load_error: Option<String>,
    /// 偏好的当前值（`/api/ui-prefs`）。
    pub(super) prefs: HashMap<String, String>,
    last_load: Option<std::time::Instant>,
    sequence: u64,
    pub(super) toast: Option<Toast>,
    toast_sequence: u64,
    pub(super) scroll: ScrollHandle,
    pub(super) account: AccountState,
    pub(super) draft: DraftState,
    pub(super) model: ModelState,
    pub(super) integ: IntegState,
    pub(super) portrait: PortraitState,
    pub(super) focus: FocusHandle,
    /// 侧栏的键盘焦点：上下键切换分区（网页 `nav.tsx` 的 tablist）。
    pub(super) nav_focus: FocusHandle,
    focus_pending: bool,
}

impl EventEmitter<SettingsEvent> for Settings {}

// 只调整设置页的文字和控件底色，保留弹窗、下拉菜单使用的 surface。
fn settings_palette(mut p: Palette) -> Palette {
    if crate::glass::enabled() {
        let ink = |value, strength| rgba(value).blend(rgba(p.text).alpha(strength)).into();
        p.text_3 = ink(p.text_2, 0.23);
        p.text_2 = ink(p.text_2, 0.50);
        p.success_text = ink(p.success_text, 0.29);
        p.accent = ink(p.accent, 0.18);
        p.surface_2 = rgba(p.surface_2).alpha(if p.theme.is_dark() { 0.54 } else { 0.33 }).into();
        p.surface_3 = rgba(p.surface_3).alpha(0.62).into();
    }
    p
}

impl Settings {
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, theme_choice: ThemeChoice, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(500)).await;
                let alive = this.update_in(cx, |this, window, cx| {
                    this.tick(cx);
                    this.sync_inputs(window, cx);
                    this.maybe_load_gateway(cx);
                    this.drain_integ_clears(window, cx);
                    this.drain_portrait_clears(window, cx);
                    this.sync_portrait_scroll(cx);
                    this.poll_pairing(cx);
                    if this.focus_pending {
                        this.focus_pending = false;
                        this.focus.focus(window, cx);
                    }
                });
                if alive.is_err() {
                    return;
                }
            }
        })
        .detach();
        let draft = Self::build_draft(window, cx);
        let integ = Self::build_integ(window, cx);
        let portrait = Self::build_portrait(window, cx);
        Self {
            endpoint,
            language,
            palette: settings_palette(palette),
            theme_choice,
            visible: false,
            section: Section::Appearance,
            web_panel: None,
            config: None,
            loading: true,
            load_error: None,
            prefs: HashMap::new(),
            last_load: None,
            sequence: 0,
            toast: None,
            toast_sequence: 0,
            scroll: ScrollHandle::new(),
            account: AccountState::default(),
            draft,
            model: ModelState::default(),
            integ,
            portrait,
            focus: cx.focus_handle(),
            nav_focus: cx.focus_handle(),
            focus_pending: false,
        }
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.focus_pending = true;
            self.last_load = None;
            self.tick(cx);
        }
        cx.notify();
    }

    pub fn set_web_panel(&mut self, panel: Option<Entity<gpui_webview::WebView>>, cx: &mut Context<Self>) {
        if self.web_panel != panel {
            self.web_panel = panel;
            cx.notify();
        }
    }

    /// 路由换分区（网页的 `?section=`）。
    pub fn set_section(&mut self, section: Section, cx: &mut Context<Self>) {
        if self.section != section {
            self.section = section;
            self.close_account_popups();
            self.integ.loaded = false;
            self.portrait.loaded = false;
            self.scroll.set_offset(point(px(0.0), px(0.0)));
            self.last_load = None;
            cx.notify();
        }
    }

    pub fn set_palette(&mut self, palette: Palette, cx: &mut Context<Self>) {
        self.palette = settings_palette(palette);
        cx.notify();
    }

    pub fn set_theme_choice(&mut self, choice: ThemeChoice, cx: &mut Context<Self>) {
        if self.theme_choice != choice {
            self.theme_choice = choice;
            cx.notify();
        }
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        cx.notify();
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.last_load = None;
        self.tick(cx);
    }

    pub(super) fn text(&self, key: &str) -> String {
        t(self.language, key, &[])
    }

    // ---- 读取 ----

    fn tick(&mut self, cx: &mut Context<Self>) {
        if !self.visible {
            return;
        }
        let now = std::time::Instant::now();
        if self.last_load.is_some_and(|at| now.duration_since(at) < PREFS_POLL) {
            return;
        }
        self.last_load = Some(now);
        self.load(cx);
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        if self.on_account() {
            self.load_account(cx);
        }
        if self.on_model() || self.section == Section::Capture || self.on_portrait() {
            self.load_extras(cx);
        }
        if self.on_integrations() && !self.integ.loaded {
            self.load_integrations(cx);
        }
        if self.on_portrait() && !self.portrait.loaded {
            self.load_portrait(cx);
        }
        self.sequence += 1;
        let mine = self.sequence;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { (client.read_json("/api/config", Duration::from_secs(8)), client.get_json("/api/ui-prefs").ok()) });
        cx.spawn(async move |this, cx| {
            let (config, prefs) = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence {
                    return;
                }
                this.loading = false;
                match config {
                    Ok(config) => {
                        this.adopt_saved(&config, None);
                        this.config = Some(config);
                        this.load_error = None;
                    }
                    Err(error) => this.load_error = Some(error),
                }
                if let Some(map) = prefs.as_ref().and_then(|prefs| prefs.get("prefs")).and_then(Value::as_object) {
                    this.prefs = map.iter().filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_string()))).collect();
                    this.theme_choice = theme::parse_choice(this.prefs.get(theme::THEME_PREF_KEY).map(String::as_str));
                }
                cx.notify();
            });
        })
        .detach();
    }

    // ---- 写入 ----

    /// 存一个偏好（`None` 是删除），立即生效，后台写回 daemon。
    pub(super) fn set_pref(&mut self, key: &str, value: Option<&str>, cx: &mut Context<Self>) {
        match value {
            Some(value) => self.prefs.insert(key.to_string(), value.to_string()),
            None => self.prefs.remove(key),
        };
        let patch = logic::pref_patch(key, value);
        if let Some(value) = value {
            cx.emit(SettingsEvent::Pref { key: key.to_string(), value: value.to_string() });
        }
        let client = self.endpoint.client();
        let failed = self.text("actionFailed");
        cx.spawn(async move |this, cx| {
            let sent = cx.background_executor().spawn(async move { client.send_json("PUT", "/api/ui-prefs", &patch) }).await;
            if sent.is_err() {
                let _ = this.update(cx, |this, cx| this.show_toast(failed, true, cx));
            }
        })
        .detach();
        cx.notify();
    }

    pub(super) fn choose_theme(&mut self, choice: ThemeChoice, cx: &mut Context<Self>) {
        if self.theme_choice == choice {
            return;
        }
        self.theme_choice = choice;
        self.set_pref(theme::THEME_PREF_KEY, Some(choice.as_str()), cx);
        cx.emit(SettingsEvent::Theme(choice));
    }

    /// 渲染开关（TODO、设置、指挥台）：存偏好再通知外壳重选。
    pub(super) fn choose_renderer(&mut self, key: &str, value: &str, cx: &mut Context<Self>) {
        self.set_pref(key, Some(value), cx);
    }

    /// 语言写进配置：外观只改 `ui`，写在上次保存的配置上，失败就还原（网页 `persistAppearance`）。
    pub(super) fn choose_language(&mut self, language: Language, cx: &mut Context<Self>) {
        let Some(saved) = self.config.clone() else { return };
        if self.language == language {
            return;
        }
        let previous = self.language;
        let mut patch = Map::new();
        patch.insert("language".into(), json!(if language == Language::En { "en" } else { "zh" }));
        let next = logic::appearance_config(&saved, &patch);
        self.language = language;
        self.config = Some(next.clone());
        cx.emit(SettingsEvent::Language(language));
        let client = self.endpoint.client();
        cx.spawn(async move |this, cx| {
            let saved = cx.background_executor().spawn(async move { client.send_json("PUT", "/api/config", &next) }).await;
            let _ = this.update(cx, |this, cx| match saved {
                Ok(config) => {
                    this.config = Some(config);
                    cx.notify();
                }
                Err(error) => {
                    this.config = Some(saved_config_with(&this.config, previous));
                    this.language = previous;
                    cx.emit(SettingsEvent::Language(previous));
                    this.show_toast(error, true, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn show_toast(&mut self, text: String, danger: bool, cx: &mut Context<Self>) {
        self.show_toast_with(text, danger, None, cx);
    }

    pub(super) fn show_toast_with(&mut self, text: String, danger: bool, action: Option<(String, Undo)>, cx: &mut Context<Self>) {
        self.toast_sequence += 1;
        let sequence = self.toast_sequence;
        let wait = if danger || action.is_some() { TOAST_LONG } else { TOAST_SHORT };
        self.toast = Some(Toast { text, danger, sequence, action });
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(wait).await;
            let _ = this.update(cx, |this, cx| {
                if this.toast.as_ref().is_some_and(|toast| toast.sequence == sequence) {
                    this.toast = None;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn open_section(&mut self, section: Section, cx: &mut Context<Self>) {
        if logic::is_native(section) {
            // 分区由外壳在导航成功后设置（有没保存的改动时导航会被拦下确认）。
            cx.emit(SettingsEvent::Navigate(logic::section_href(section)));
        } else {
            let stored = self.prefs.get("you-brain.memory.tab").map(String::as_str);
            cx.emit(SettingsEvent::Navigate(logic::section_target(section, stored)));
        }
    }
}

/// 把配置里的语言写回 `previous`（保存失败时还原）。
fn saved_config_with(config: &Option<Value>, previous: Language) -> Value {
    let mut patch = Map::new();
    patch.insert("language".into(), json!(if previous == Language::En { "en" } else { "zh" }));
    logic::appearance_config(config.as_ref().unwrap_or(&Value::Null), &patch)
}
