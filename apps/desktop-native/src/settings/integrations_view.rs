//! 「接入」分区（网页 `integrations.tsx`）：编码画像注入、Telegram 桥与中转、跨设备派活策略、Notion、搜索后端。
//! 编码画像开关走草稿和保存条；其余都是即时请求。密钥和邀请码只在输入框里，提交时清空，绝不回显。

use std::time::{Duration, Instant};

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};
use you_brain_desktop_core::client::ClientError;

use super::capture_view::source_tile;
use super::integrations::{self as rules, EnrollInput};
use super::logic::{self, Section};
use super::model_view::{chip, tone_colors};
use super::account::Tone as ChipTone;
use super::view::Settings;
use crate::deck::ui::{Variant, button, color, field, toggle};
use crate::todos::widgets::{Tone, banner, disabled, segmented};

const PAIR_POLL: Duration = Duration::from_secs(3);

pub(super) struct IntegState {
    pub loaded: bool,
    pub notion: Option<Value>,
    pub notion_busy: bool,
    pub search: Option<Value>,
    pub search_busy: bool,
    pub devices: Option<Value>,
    pub dispatch_unsupported: bool,
    pub policy: Option<Value>,
    pub policy_unavailable: Option<String>,
    pub policy_error: Option<String>,
    pub policy_saving: bool,
    pub tg: Option<Value>,
    pub tg_unsupported: bool,
    pub tg_enrolled: bool,
    pub tg_busy: bool,
    pub tg_invite: Option<Value>,
    pub tg_direct_open: bool,
    pub notion_input: Entity<InputState>,
    pub exa_input: Entity<InputState>,
    pub tavily_input: Entity<InputState>,
    pub tg_token_input: Entity<InputState>,
    pub tg_url_input: Entity<InputState>,
    pub tg_code_input: Entity<InputState>,
    pub tg_name_input: Entity<InputState>,
    /// 要清空的输入框（要有窗口，由定时器处理）。
    pub pending_clear: Vec<Entity<InputState>>,
    last_pair_poll: Option<Instant>,
}

struct Loaded {
    notion: Option<Value>,
    search: Option<Value>,
    devices: Result<Value, ClientError>,
    policy: Result<Value, ClientError>,
    policy_message: Option<String>,
    tg: Option<Value>,
}

fn text_of<'a>(value: &'a Value, pointer: &str) -> &'a str {
    value.pointer(pointer).and_then(Value::as_str).unwrap_or("")
}

impl Settings {
    pub(super) fn build_integ(window: &mut Window, cx: &mut Context<Self>) -> IntegState {
        let secret = |window: &mut Window, cx: &mut Context<Self>| cx.new(|cx| InputState::new(window, cx).masked(true));
        let (notion_input, exa_input, tavily_input, tg_token_input, tg_code_input) = (secret(window, cx), secret(window, cx), secret(window, cx), secret(window, cx), secret(window, cx));
        let tg_url_input = cx.new(|cx| InputState::new(window, cx).placeholder("https://relay.example.com"));
        let tg_name_input = cx.new(|cx| InputState::new(window, cx));
        for input in [&notion_input, &exa_input, &tavily_input, &tg_token_input, &tg_code_input, &tg_url_input, &tg_name_input] {
            cx.subscribe_in(input, window, |_, _, event: &InputEvent, _, cx| {
                if let InputEvent::Change = event {
                    cx.notify();
                }
            })
            .detach();
        }
        IntegState {
            loaded: false,
            notion: None,
            notion_busy: false,
            search: None,
            search_busy: false,
            devices: None,
            dispatch_unsupported: false,
            policy: None,
            policy_unavailable: None,
            policy_error: None,
            policy_saving: false,
            tg: None,
            tg_unsupported: false,
            tg_enrolled: false,
            tg_busy: false,
            tg_invite: None,
            tg_direct_open: false,
            notion_input,
            exa_input,
            tavily_input,
            tg_token_input,
            tg_url_input,
            tg_code_input,
            tg_name_input,
            pending_clear: Vec::new(),
            last_pair_poll: None,
        }
    }

    pub(super) fn on_integrations(&self) -> bool {
        self.section == Section::Integrations
    }

    fn typed(&self, input: &Entity<InputState>, cx: &App) -> String {
        input.read(cx).value().to_string()
    }

    /// 输入框里提交过的内容立刻清掉（密钥、邀请码不留在界面里）。
    fn clear_later(&mut self, input: &Entity<InputState>) {
        self.integ.pending_clear.push(input.clone());
    }

    pub(super) fn drain_integ_clears(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for input in std::mem::take(&mut self.integ.pending_clear) {
            input.update(cx, |input, cx| input.set_value("", window, cx));
        }
    }

    // ---- 读取 ----

    pub(super) fn load_integrations(&mut self, cx: &mut Context<Self>) {
        self.integ.loaded = true;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move {
            let policy = client.get_json("/api/dispatch/policy");
            // 409 表示这台设备没法用策略，原因在 daemon 的说明里。
            let policy_message = match &policy {
                Err(ClientError::Status(409)) => client.read_json("/api/dispatch/policy", Duration::from_secs(8)).err(),
                _ => None,
            };
            Loaded {
                notion: client.get_json("/api/notion").ok(),
                search: client.get_json("/api/search-provider").ok(),
                devices: client.get_json("/api/dispatch/devices"),
                policy,
                policy_message,
                tg: client.get_json("/api/deck/telegram").ok(),
            }
        });
        cx.spawn(async move |this, cx| {
            let loaded = read.await;
            let _ = this.update(cx, |this, cx| {
                this.apply_loaded(loaded);
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_loaded(&mut self, loaded: Loaded) {
        let integ = &mut self.integ;
        integ.notion = loaded.notion;
        integ.search = loaded.search;
        match &loaded.devices {
            Ok(devices) => {
                integ.devices = Some(devices.clone());
                integ.dispatch_unsupported = false;
            }
            Err(ClientError::Status(404)) => integ.dispatch_unsupported = true,
            Err(_) => {}
        }
        match loaded.policy {
            Ok(policy) => {
                integ.policy = Some(policy);
                integ.policy_unavailable = None;
                integ.policy_error = None;
            }
            Err(ClientError::Status(404)) => {}
            Err(ClientError::Status(409)) => {
                integ.policy = None;
                integ.policy_error = None;
                integ.policy_unavailable = Some(loaded.policy_message.filter(|message| !message.trim().is_empty()).unwrap_or_else(|| super::t(self.language, "dispatchLoadError", &[])));
            }
            Err(_) => integ.policy_error = Some(super::t(self.language, "dispatchLoadError", &[])),
        }
        let integ = &mut self.integ;
        match loaded.tg {
            Some(status) => {
                integ.tg_unsupported = false;
                if status.get("relay").is_none_or(Value::is_null) {
                    integ.tg_enrolled = false;
                } else if let Ok(devices) = &loaded.devices {
                    integ.tg_enrolled = devices.get("enrolled").and_then(Value::as_bool) == Some(true);
                }
                integ.tg = Some(status);
            }
            None => integ.tg_unsupported = true,
        }
    }

    /// 等手机上点「开始」：绑定中时每 3 秒刷新 Telegram 状态。
    pub(super) fn poll_pairing(&mut self, cx: &mut Context<Self>) {
        let pairing = self.integ.tg.as_ref().is_some_and(|status| status.get("pairing").is_some_and(|pairing| !pairing.is_null()));
        if !self.on_integrations() || !pairing || self.integ.last_pair_poll.is_some_and(|at| at.elapsed() < PAIR_POLL) {
            return;
        }
        self.integ.last_pair_poll = Some(Instant::now());
        self.load_integrations(cx);
    }

    pub(super) fn call(&mut self, method: &'static str, path: &'static str, body: Value, wait: Duration, cx: &mut Context<Self>, done: impl FnOnce(&mut Self, Result<Value, String>, &mut Context<Self>) + 'static) {
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move { client.send_json_within(method, path, &body, wait) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| done(this, result, cx));
        })
        .detach();
    }

    pub(super) fn failure(&self, message: String) -> String {
        if message.trim().is_empty() { self.text("actionFailed") } else { message }
    }

    // ---- Notion ----

    fn notion_save(&mut self, cx: &mut Context<Self>) {
        let token = self.typed(&self.integ.notion_input, cx).trim().to_string();
        if token.is_empty() || self.integ.notion_busy {
            return;
        }
        self.integ.notion_busy = true;
        self.clear_later(&self.integ.notion_input.clone());
        self.call("PUT", "/api/secrets/notion", json!({ "token": token }), Duration::from_secs(15), cx, |this, result, cx| {
            this.integ.notion_busy = false;
            match result {
                Ok(_) => {
                    let message = this.text("knowledgeTokenSaved");
                    this.show_toast(message, false, cx);
                    this.load_integrations(cx);
                }
                Err(message) => {
                    let message = this.failure(message);
                    this.show_toast(message, true, cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    fn notion_test(&mut self, cx: &mut Context<Self>) {
        if self.integ.notion_busy {
            return;
        }
        self.integ.notion_busy = true;
        self.call("POST", "/api/actions/notion-test", json!({}), Duration::from_secs(60), cx, |this, result, cx| {
            this.integ.notion_busy = false;
            match result {
                Ok(response) if response.get("ok").and_then(Value::as_bool) == Some(true) => {
                    let name = response.get("workspaceName").and_then(Value::as_str).or_else(|| response.get("name").and_then(Value::as_str)).unwrap_or("");
                    let message = super::t(this.language, "knowledgeConnectionOk", &[("name", name)]);
                    this.show_toast(message, false, cx);
                }
                Ok(response) => {
                    let message = response.get("error").and_then(Value::as_str).filter(|error| !error.is_empty()).unwrap_or("failed").to_string();
                    this.show_toast(message, true, cx);
                }
                Err(message) => {
                    let message = this.failure(message);
                    this.show_toast(message, true, cx);
                }
            }
            this.load_integrations(cx);
            cx.notify();
        });
        cx.notify();
    }

    fn notion_sync(&mut self, cx: &mut Context<Self>) {
        if self.integ.notion_busy {
            return;
        }
        self.integ.notion_busy = true;
        self.call("POST", "/api/actions/notion-sync", json!({}), Duration::from_secs(900), cx, |this, result, cx| {
            this.integ.notion_busy = false;
            match result {
                Ok(summary) => {
                    let pages = summary.get("pagesSynced").and_then(Value::as_i64).unwrap_or(0).to_string();
                    let pending = summary.get("pending").and_then(Value::as_i64).unwrap_or(0).to_string();
                    let message = super::t(this.language, "knowledgeSyncDone", &[("pages", &pages), ("pending", &pending)]);
                    this.show_toast(message, false, cx);
                }
                Err(error) => {
                    let message = super::t(this.language, "knowledgeSyncFailed", &[("error", &error)]);
                    this.show_toast(message, true, cx);
                }
            }
            this.load_integrations(cx);
            cx.notify();
        });
        cx.notify();
    }

    // ---- 搜索后端 ----

    fn search_save_key(&mut self, provider: &'static str, name: &'static str, cx: &mut Context<Self>) {
        let input = if provider == "exa" { self.integ.exa_input.clone() } else { self.integ.tavily_input.clone() };
        let key = self.typed(&input, cx).trim().to_string();
        if key.is_empty() || self.integ.search_busy {
            return;
        }
        self.integ.search_busy = true;
        self.clear_later(&input);
        self.call("PUT", "/api/secrets/search", json!({ "provider": provider, "apiKey": key }), Duration::from_secs(15), cx, move |this, result, cx| {
            this.integ.search_busy = false;
            match result {
                Ok(_) => {
                    let message = super::t(this.language, "searchKeySaved", &[("name", name)]);
                    this.show_toast(message, false, cx);
                    this.load_integrations(cx);
                }
                Err(message) => {
                    let message = this.failure(message);
                    this.show_toast(message, true, cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    fn search_set_active(&mut self, active: Option<&'static str>, cx: &mut Context<Self>) {
        if self.integ.search_busy {
            return;
        }
        self.integ.search_busy = true;
        self.call("PUT", "/api/search-provider", json!({ "active": active }), Duration::from_secs(15), cx, |this, result, cx| {
            this.integ.search_busy = false;
            match result {
                Ok(settings) => this.integ.search = Some(settings),
                Err(message) => {
                    let message = this.failure(message);
                    this.show_toast(message, true, cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    // ---- 派活策略 ----

    fn save_policy(&mut self, patch: Value, cx: &mut Context<Self>) {
        let Some(previous) = self.integ.policy.clone() else { return };
        if self.integ.policy_saving {
            return;
        }
        self.integ.policy = Some(rules::apply_policy_patch(&previous, &patch));
        self.integ.policy_saving = true;
        let fallback = self.text("dispatchPolicySaveFailed");
        self.call("PUT", "/api/dispatch/policy", patch, Duration::from_secs(15), cx, move |this, result, cx| {
            this.integ.policy_saving = false;
            match result {
                Ok(saved) => {
                    this.integ.policy = Some(saved);
                    this.integ.policy_error = None;
                }
                Err(message) => {
                    this.integ.policy = Some(previous);
                    let message = if message.trim().is_empty() { fallback } else { message };
                    this.show_toast(message, true, cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    // ---- Telegram ----

    fn tg_action(&mut self, body: Value, success: Option<&'static str>, cx: &mut Context<Self>, after: impl FnOnce(&mut Self, bool, &mut Context<Self>) + 'static) {
        if self.integ.tg_busy {
            return;
        }
        self.integ.tg_busy = true;
        let clearing_relay = body.get("action").and_then(Value::as_str) == Some("clear-relay");
        self.call("POST", "/api/deck/telegram", body, Duration::from_secs(60), cx, move |this, result, cx| {
            this.integ.tg_busy = false;
            let ok = result.is_ok();
            match result {
                Ok(status) => {
                    if clearing_relay {
                        this.integ.tg_enrolled = false;
                        this.integ.tg_invite = None;
                    }
                    let name = text_of(&status, "/bot/username").to_string();
                    this.integ.tg = Some(status);
                    if let Some(key) = success {
                        let message = super::t(this.language, key, &[("name", &name)]);
                        this.show_toast(message, false, cx);
                    }
                }
                Err(message) => {
                    let message = this.failure(message);
                    this.show_toast(message, true, cx);
                }
            }
            after(this, ok, cx);
            cx.notify();
        });
        cx.notify();
    }

    fn tg_enroll(&mut self, cx: &mut Context<Self>) {
        let url = self.typed(&self.integ.tg_url_input, cx);
        let code = self.typed(&self.integ.tg_code_input, cx);
        let name = self.typed(&self.integ.tg_name_input, cx);
        let Some(body) = rules::enroll_body(&EnrollInput { url: &url, code: &code, name: &name }) else { return };
        if self.integ.tg_busy {
            return;
        }
        // 提交的瞬间就清掉邀请码，成功失败都不再留着。
        self.clear_later(&self.integ.tg_code_input.clone());
        self.integ.tg_busy = true;
        self.call("POST", "/api/deck/telegram", body, Duration::from_secs(60), cx, move |this, result, cx| {
            this.integ.tg_busy = false;
            match result {
                Ok(status) => {
                    this.integ.tg = Some(status);
                    this.integ.tg_enrolled = true;
                    let message = this.text("telegramRelayEnrolledOk");
                    this.show_toast(message, false, cx);
                }
                Err(message) => {
                    let message = rules::sanitize_error(&this.failure(message), &code);
                    this.show_toast(message, true, cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    fn tg_new_invite(&mut self, cx: &mut Context<Self>) {
        if self.integ.tg_busy {
            return;
        }
        self.integ.tg_busy = true;
        self.call("POST", "/api/deck/telegram/enroll-invite", json!({}), Duration::from_secs(30), cx, |this, result, cx| {
            this.integ.tg_busy = false;
            match result {
                Ok(invite) => this.integ.tg_invite = Some(invite),
                Err(message) => {
                    let message = this.failure(message);
                    this.show_toast(message, true, cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    fn tg_copy_invite(&mut self, cx: &mut Context<Self>) {
        let Some(uri) = self.integ.tg_invite.as_ref().map(|invite| text_of(invite, "/pairingUri").to_string()) else { return };
        cx.write_to_clipboard(ClipboardItem::new_string(uri));
        let message = self.text("telegramRelayMobilePairCopied");
        self.show_toast(message, false, cx);
    }

    // ---- 画面零件 ----

    fn integ_card(&self) -> Div {
        super::render::card(self.palette)
    }

    fn integ_form(&self) -> Div {
        div().flex().flex_col().gap(px(8.0)).pt(px(12.0)).px(px(16.0)).pb(px(16.0))
    }

    fn integ_label(&self, text: String) -> Div {
        div().text_size(px(13.0)).line_height(px(18.0)).text_color(color(self.palette.text_2)).child(text)
    }

    fn integ_status(&self, parts: Vec<String>) -> Div {
        let mut row = div().flex().flex_row().flex_wrap().items_center().gap_x(px(16.0)).gap_y(px(4.0)).text_size(px(12.5)).text_color(color(self.palette.text_2));
        for part in parts {
            row = row.child(part);
        }
        row
    }

    fn integ_buttons(&self) -> Div {
        div().flex().flex_row().flex_wrap().items_center().gap(px(8.0))
    }

    fn input_box(&self, input: &Entity<InputState>, window: &Window, cx: &App) -> Div {
        let p = self.palette;
        let focused = input.read(cx).focus_handle(cx).is_focused(window);
        let view = Input::new(input).appearance(false).px_0().text_size(px(12.0)).font_family("Menlo").text_color(color(p.text));
        div().flex_1().min_w(px(220.0)).child(field(focused, false, p).child(view))
    }

    fn small_button(&self, id: &'static str, label: String, variant: Variant, enabled: bool, cx: &mut Context<Self>, handler: impl Fn(&mut Self, &mut Context<Self>) + 'static) -> Stateful<Div> {
        let base = button(id, label, variant, true, self.palette);
        if enabled { base.on_click(cx.listener(move |this, _, _, cx| handler(this, cx))) } else { disabled(base) }
    }

    pub(super) fn integrations_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let Some(config) = self.draft.config.as_ref() else { return div().h(px(180.0)) };
        let mut stack = div().flex().flex_col().gap(px(24.0)).min_w_0().child(self.portrait_section(config, cx));
        if !self.integ.tg_unsupported && self.integ.tg.is_some() {
            stack = stack.child(self.telegram_section(window, cx));
        }
        if !self.integ.dispatch_unsupported && self.integ.devices.is_some() {
            stack = stack.child(self.dispatch_section(cx));
        }
        stack.child(self.notion_section(window, cx)).child(self.search_section(window, cx))
    }

    fn titled(&self, title: String, children: Vec<AnyElement>) -> Div {
        div().flex().flex_col().gap(px(8.0)).min_w_0().child(self.section_title(title, None)).children(children)
    }

    fn portrait_section(&self, config: &Value, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let selected: Vec<String> = config.pointer("/integrations/codingPortraitClients").and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect()).unwrap_or_default();
        let mut card = self.integ_card();
        for (index, source) in rules::PORTRAIT_INJECTABLE_CLIENTS.iter().enumerate() {
            let on = selected.iter().any(|item| item == source);
            let (next, source_id) = (selected.clone(), source.to_string());
            let switch = toggle(format!("settings-portrait-{source}"), on, p).on_click(cx.listener(move |this, _, _, cx| {
                let list = rules::toggle_member(&next, &source_id, !on);
                this.edit_config(&["integrations", "codingPortraitClients"], json!(list), cx);
            }));
            card = card.child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(12.0))
                    .min_h(px(56.0))
                    .px(px(16.0))
                    .py(px(12.0))
                    .when(index > 0, |row| row.border_t_1().border_color(color(p.border)))
                    .child(source_tile(source, p))
                    .child(div().flex_1().min_w_0().text_size(px(13.0)).font_weight(FontWeight::MEDIUM).child(logic::source_label(source).to_string()))
                    .child(div().flex_none().child(switch)),
            );
        }
        self.titled(self.text("codingPortrait"), vec![card.into_any_element()])
    }

    fn notion_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let busy = self.integ.notion_busy;
        let status = self.integ.notion.as_ref();
        let has_token = status.and_then(|status| status.get("hasToken")).and_then(Value::as_bool) == Some(true);
        let typed = self.typed(&self.integ.notion_input, cx);
        let save = self.small_button("settings-notion-save", self.text("knowledgeNotionSave"), Variant::Secondary, !busy && !typed.trim().is_empty(), cx, |this, cx| this.notion_save(cx));
        let mut token_row = self.integ_buttons().child(self.input_box(&self.integ.notion_input, window, cx)).child(save);
        if has_token {
            token_row = token_row.child(self.small_button("settings-notion-test", self.text("knowledgeNotionTest"), Variant::Ghost, !busy, cx, |this, cx| this.notion_test(cx)));
        }
        let mut form = self.integ_form().child(self.integ_label(self.text("knowledgeNotionTokenLabel"))).child(token_row);
        if let Some(status) = status {
            let pages = status.get("pages").and_then(Value::as_i64).unwrap_or(0);
            let synced = crate::todos::logic::short_stamp(status.get("lastSyncAt").and_then(Value::as_str), self.language, crate::todos::local_offset);
            let mut line = div().flex().flex_row().flex_wrap().items_center().gap_x(px(16.0)).gap_y(px(4.0)).text_size(px(12.5)).text_color(color(p.text_2)).child(format!("{}: {pages}", self.text("knowledgeNotionPages"))).child(format!("{}: {synced}", self.text("knowledgeNotionStatus")));
            if has_token {
                let syncing = status.get("syncing").and_then(Value::as_bool) == Some(true);
                let label = self.text(if syncing { "knowledgeSyncing" } else { "knowledgeSyncNow" });
                line = line.child(self.small_button("settings-notion-sync", label, Variant::Ghost, !busy && !syncing, cx, |this, cx| this.notion_sync(cx)));
            }
            form = form.child(line);
        }
        let mut children = vec![self.integ_card().child(form).into_any_element(), banner(Tone::Info, self.text("knowledgeShareHint"), None, p).into_any_element()];
        if let Some(error) = status.and_then(|status| status.get("lastError")).and_then(Value::as_str).filter(|error| !error.is_empty()) {
            children.push(banner(Tone::Danger, error.to_string(), None, p).into_any_element());
        }
        self.titled("Notion".into(), children)
    }

    fn search_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let busy = self.integ.search_busy;
        let settings = self.integ.search.clone().unwrap_or_else(|| json!({}));
        let mut form = self.integ_form().child(self.integ_status(vec![self.text("searchHint")]));
        for (id, name) in rules::SEARCH_PROVIDERS {
            let has_key = rules::search_has_key(&settings, id);
            let is_active = settings.get("active").and_then(Value::as_str) == Some(id);
            let input = if id == "exa" { &self.integ.exa_input } else { &self.integ.tavily_input };
            let typed = self.typed(input, cx);
            let heading = format!("{name} · {}", self.text(if has_key { "searchKeyHas" } else { "searchKeyNone" }));
            let save = self.small_button(if id == "exa" { "settings-search-save-exa" } else { "settings-search-save-tavily" }, self.text("searchKeySave"), Variant::Secondary, !busy && !typed.trim().is_empty(), cx, move |this, cx| this.search_save_key(id, name, cx));
            let can_toggle = !busy && (has_key || is_active);
            let mut switch = toggle(format!("settings-search-active-{id}"), is_active, p);
            switch = if can_toggle { switch.on_click(cx.listener(move |this, _, _, cx| this.search_set_active(if is_active { None } else { Some(id) }, cx))) } else { switch.opacity(0.45).cursor_default() };
            let mut block = div().flex().flex_col().gap(px(8.0)).child(self.integ_label(heading)).child(self.integ_buttons().child(self.input_box(input, window, cx)).child(save).child(switch));
            if !has_key {
                block = block.child(self.integ_status(vec![self.text("searchNeedKey")]));
            }
            form = form.child(block);
        }
        let summary = match rules::search_active_name(&settings) {
            Some(name) => super::t(self.language, "searchActive", &[("name", name)]),
            None => self.text("searchFallback"),
        };
        form = form.child(self.integ_status(vec![summary]));
        self.titled(self.text("searchTitle"), vec![self.integ_card().child(form).into_any_element()])
    }

    fn dispatch_section(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let integ = &self.integ;
        let head = div().flex().flex_col().gap(px(2.0)).pt(px(12.0)).px(px(16.0)).child(div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(self.text("dispatchPolicyTitle")));
        let mut card = self.integ_card().child(head);
        let devices = integ.devices.as_ref();
        let notice = |tone: Tone, text: String, action: Option<AnyElement>| div().pt(px(12.0)).px(px(16.0)).pb(px(4.0)).child(banner(tone, text, action, p));
        if let Some(devices) = devices {
            let enrolled = devices.get("enrolled").and_then(Value::as_bool) == Some(true);
            let connected = devices.get("connected").and_then(Value::as_bool) == Some(true);
            if !enrolled {
                card = card.child(notice(Tone::Warn, self.text("dispatchNotEnrolledHint"), None));
            } else if !connected {
                card = card.child(notice(Tone::Info, self.text("dispatchDisconnectedHint"), None));
            }
        }
        if let Some(message) = &integ.policy_unavailable {
            card = card.child(notice(Tone::Info, message.clone(), None));
        }
        if let Some(message) = &integ.policy_error {
            let retry = button("settings-policy-retry", self.text("retry"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.load_integrations(cx))).into_any_element();
            card = card.child(notice(Tone::Danger, message.clone(), Some(retry)));
        }
        if let Some(policy) = integ.policy.as_ref() {
            let rows = [("enabled", "dispatchPolicyEnabled", "dispatchPolicyEnabledHint"), ("viewT3", "dispatchPolicyViewT3", "dispatchPolicyViewT3Hint"), ("remoteDesktop", "dispatchPolicyRemoteDesktop", "dispatchPolicyRemoteDesktopHint"), ("browse", "dispatchPolicyBrowse", "dispatchPolicyBrowseHint")];
            for (index, (field, title, hint)) in rows.into_iter().enumerate() {
                let on = rules::policy_flag(policy, field);
                let mut switch = toggle(format!("settings-policy-{field}"), on, p);
                switch = if integ.policy_saving { switch.opacity(0.45).cursor_default() } else { switch.on_click(cx.listener(move |this, _, _, cx| this.save_policy(json!({ field: !on }), cx))) };
                card = card.child(self.row(index == 0, self.text(title), Some(self.text(hint)), switch));
            }
        }
        self.titled(self.text("dispatchTitle"), vec![card.into_any_element()])
    }

    fn telegram_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let integ = &self.integ;
        let Some(status) = integ.tg.as_ref() else { return div() };
        let busy = integ.tg_busy;
        let relay = status.get("relay").filter(|relay| !relay.is_null());
        let connection = self.text(rules::connection_key(text_of(status, "/connection")));
        let mut cards: Vec<AnyElement> = Vec::new();

        // 中转：当前状态、切换、入网或邀请手机。
        let mut form = self.integ_form().child(self.integ_label(self.text("telegramRelayTitle")));
        if let Some(relay) = relay {
            form = form.child(self.integ_status(vec![
                format!("{}: {}", self.text("telegramRelayCurrent"), text_of(relay, "/url")),
                format!("{}: {connection}", self.text("telegramConnection")),
                format!("{}: {}", self.text("telegramRelayDevices"), rules::relay_devices_line(relay, &self.text("telegramRelaySelf"), &self.text("telegramRelayOffline"))),
            ]));
            if let Some(directory) = relay.get("directory").filter(|directory| !directory.is_null()) {
                form = form.child(self.relay_switcher(relay, directory, busy, cx));
            }
        }
        if integ.tg_enrolled {
            let (fg, bg, border) = tone_colors(ChipTone::Success, p);
            let mut row = self.integ_buttons().child(chip(self.text("telegramRelayEnrolled"), fg, bg, border));
            row = row.child(self.small_button("settings-tg-invite", self.text("telegramRelayMobilePairBtn"), Variant::Secondary, !busy, cx, |this, cx| this.tg_new_invite(cx)));
            if relay.is_some() {
                row = row.child(self.small_button("settings-tg-clear-relay", self.text("telegramRelayClear"), Variant::Ghost, !busy, cx, |this, cx| this.tg_action(json!({ "action": "clear-relay" }), None, cx, |_, _, _| {})));
            }
            form = form.child(row);
            if let Some(invite) = integ.tg_invite.as_ref() {
                let uri = text_of(invite, "/pairingUri").to_string();
                let block = div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .pt(px(12.0))
                    .mt(px(8.0))
                    .border_t_1()
                    .border_color(color(p.border))
                    .child(self.integ_label(self.text("telegramRelayMobilePairHint")))
                    .child(self.integ_status(vec![text_of(invite, "/code").to_string(), text_of(invite, "/url").to_string()]))
                    .child(
                        self.integ_buttons()
                            .child(div().flex_1().min_w(px(220.0)).h(px(28.0)).px(px(12.0)).flex().items_center().overflow_hidden().rounded(px(8.0)).bg(color(p.surface_2)).font_family("Menlo").text_size(px(11.0)).child(uri))
                            .child(self.small_button("settings-tg-copy", self.text("telegramRelayMobilePairCopy"), Variant::Secondary, true, cx, |this, cx| this.tg_copy_invite(cx))),
                    );
                form = form.child(block);
            }
        } else {
            let (url, code) = (self.typed(&integ.tg_url_input, cx), self.typed(&integ.tg_code_input, cx));
            let ready = !url.trim().is_empty() && !code.trim().is_empty();
            let mut actions = self.integ_buttons().child(self.input_box(&integ.tg_name_input, window, cx));
            actions = actions.child(self.small_button("settings-tg-enroll", self.text("telegramRelayEnrollSubmit"), Variant::Primary, !busy && ready, cx, |this, cx| this.tg_enroll(cx)));
            if relay.is_some() {
                actions = actions.child(self.small_button("settings-tg-clear-relay", self.text("telegramRelayClear"), Variant::Ghost, !busy, cx, |this, cx| this.tg_action(json!({ "action": "clear-relay" }), None, cx, |_, _, _| {})));
            }
            form = form
                .child(div().text_size(px(11.0)).font_weight(FontWeight::SEMIBOLD).child(self.text("telegramRelayEnrollTitle")))
                .child(self.integ_label(self.text("telegramRelayAutoEnrollHint")))
                .child(self.integ_label(self.text("telegramRelayUrl")))
                .child(div().flex().child(self.input_box(&integ.tg_url_input, window, cx)))
                .child(self.integ_label(self.text("telegramRelayEnrollCode")))
                .child(div().flex().child(self.input_box(&integ.tg_code_input, window, cx)))
                .child(self.integ_label(self.text("telegramRelayName")))
                .child(actions);
        }
        cards.push(self.integ_card().child(form).into_any_element());

        // 中转上的 Bot：绑定私聊、测试。
        let direct = rules::has_direct_bot(status);
        if rules::has_relay_bot(status) {
            cards.push(self.integ_card().child(self.integ_form().child(self.integ_label(self.text("telegramOptionalBotTitle"))).child(self.bot_block(status, false, cx))).into_any_element());
        }
        // 没走中转：直连 Bot Token。
        if relay.is_none() {
            let typed = self.typed(&integ.tg_token_input, cx);
            let save = self.small_button("settings-tg-token-save", self.text("telegramSave"), Variant::Secondary, !busy && !typed.trim().is_empty(), cx, |this, cx| {
                let token = this.typed(&this.integ.tg_token_input, cx).trim().to_string();
                if token.is_empty() {
                    return;
                }
                this.clear_later(&this.integ.tg_token_input.clone());
                this.tg_action(json!({ "action": "set-token", "token": token }), Some("telegramSaved"), cx, |_, _, _| {});
            });
            let token_input = self.input_box(&integ.tg_token_input, window, cx);
            let form = if direct {
                let clear = self.small_button("settings-tg-token-clear", self.text("telegramClear"), Variant::Ghost, !busy, cx, |this, cx| this.tg_action(json!({ "action": "clear-token" }), None, cx, |_, _, _| {}));
                self.integ_form()
                    .child(self.integ_label(self.text("telegramTokenLabel")))
                    .child(self.integ_buttons().child(token_input).child(save).child(clear))
                    .child(self.bot_block(status, true, cx))
            } else {
                let arrow = if integ.tg_direct_open { "▾" } else { "▸" };
                let summary = div()
                    .id("settings-tg-direct")
                    .cursor_pointer()
                    .text_size(px(13.0))
                    .text_color(color(p.text_2))
                    .child(format!("{arrow} {}", self.text("telegramDirectBotSummary")))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.integ.tg_direct_open = !this.integ.tg_direct_open;
                        cx.notify();
                    }));
                let mut form = self.integ_form().child(summary);
                if integ.tg_direct_open {
                    form = form.child(self.integ_label(self.text("telegramTokenLabel"))).child(self.integ_buttons().child(token_input).child(save));
                }
                form
            };
            cards.push(self.integ_card().child(form).into_any_element());
        }
        cards.push(banner(Tone::Info, self.text("telegramRelayHint"), None, p).into_any_element());
        if direct || rules::has_relay_bot(status) {
            cards.push(banner(Tone::Info, self.text("telegramHint"), None, p).into_any_element());
        }
        if let Some(error) = status.get("error").and_then(Value::as_str).filter(|error| !error.is_empty()) {
            cards.push(banner(Tone::Danger, error.to_string(), None, p).into_any_element());
        }
        self.titled(self.text("telegramTitle"), cards)
    }

    fn relay_switcher(&self, relay: &Value, directory: &Value, busy: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let options = rules::relay_options(directory, &self.text("telegramRelayAuto"));
        let value = rules::relay_value(relay, directory);
        let entity = cx.entity();
        let picked = value.clone();
        let switcher = segmented("settings-relay-switch", &options, &value, p, move |next: String, _, cx| {
            if busy || next == picked {
                return;
            }
            entity.update(cx, |this, cx| this.tg_action(json!({ "action": "switch-relay", "target": next }), Some("telegramRelaySwitchOk"), cx, |_, _, _| {}));
        });
        let mut now = format!("{}: {}", self.text("telegramRelaySwitchNow"), rules::relay_current_label(relay, directory));
        if relay.get("pinned").and_then(Value::as_bool) != Some(true) {
            now.push_str(&format!(" · {}", self.text("telegramRelaySwitchAutoHint")));
        }
        let mut block = div().flex().flex_col().items_start().gap(px(8.0)).child(self.integ_label(self.text("telegramRelaySwitchTitle"))).child(switcher).child(self.integ_label(now));
        if let Some(error) = relay.get("switchError").and_then(Value::as_str).filter(|error| !error.is_empty()) {
            block = block.child(banner(Tone::Warn, error.to_string(), None, p));
        }
        block
    }

    /// Bot 名、绑定状态和对应按钮；直连时多一项连接状态。
    fn bot_block(&self, status: &Value, with_connection: bool, cx: &mut Context<Self>) -> Div {
        let busy = self.integ.tg_busy;
        let bot = status.pointer("/bot/username").and_then(Value::as_str).map(|name| format!("@{name}")).unwrap_or_else(|| "—".into());
        let bound = status.pointer("/bound/name").and_then(Value::as_str);
        let mut parts = vec![format!("{}: {bot}", self.text("telegramBot"))];
        if with_connection {
            parts.push(format!("{}: {}", self.text("telegramConnection"), self.text(rules::connection_key(text_of(status, "/connection")))));
        }
        parts.push(match bound {
            Some(name) => format!("{}: {name}", self.text("telegramBound")),
            None => self.text("telegramUnbound"),
        });
        let mut actions = self.integ_buttons();
        if bound.is_some() {
            actions = actions
                .child(self.small_button("settings-tg-test", self.text("telegramTest"), Variant::Ghost, !busy, cx, |this, cx| this.tg_action(json!({ "action": "test" }), Some("telegramTestOk"), cx, |_, _, _| {})))
                .child(self.small_button("settings-tg-unbind", self.text("telegramUnbind"), Variant::Ghost, !busy, cx, |this, cx| this.tg_action(json!({ "action": "unbind" }), None, cx, |_, _, _| {})));
        } else {
            let has_bot = status.get("bot").is_some_and(|bot| !bot.is_null());
            actions = actions.child(self.small_button("settings-tg-pair", self.text("telegramPair"), Variant::Secondary, !busy && has_bot, cx, |this, cx| this.tg_action(json!({ "action": "pair" }), None, cx, |_, _, _| {})));
        }
        let mut block = div().flex().flex_col().gap(px(8.0)).child(self.integ_status(parts)).child(actions);
        if let (Some(pairing), None) = (status.get("pairing").filter(|pairing| !pairing.is_null()), bound) {
            let link = text_of(pairing, "/link").to_string();
            let code = text_of(pairing, "/code").to_string();
            let mut line = self.integ_status(Vec::new());
            if rules::is_web_link(&link) {
                let target = link.clone();
                line = line.child(div().id("settings-tg-link").cursor_pointer().text_color(color(self.palette.accent)).hover(|link| link.underline()).child(link).on_click(cx.listener(move |_, _, _, cx| cx.open_url(&target))));
            } else {
                line = line.child(link);
            }
            block = block.child(line.child(super::t(self.language, "telegramPairHint", &[("code", &code)])));
        }
        block
    }
}
