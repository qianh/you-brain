//! 「模型」分区（网页 `model.tsx`）：模型来源、模型、地址、密钥、额度展示、测试连接。编辑的是草稿，保存见 `draft.rs`。

use std::collections::HashSet;
use std::time::{Duration, Instant};

use gpui_kit::component::input::Input;
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::account::Tone;
use super::logic::{self, CliProbe};
use super::view::Settings;
use crate::deck::encode_query;
use crate::deck::ui::{Variant, alpha, button, color, field, icon};
use crate::theme::Palette;
use crate::todos::widgets::{disabled, select_popup, select_trigger};
use crate::topbar::quota;

#[derive(Default)]
pub(super) struct ModelState {
    pub provider_menu: bool,
    pub model_menu: bool,
    pub testing: bool,
    pub test_result: Option<TestResult>,
    pub status_warnings: Vec<String>,
    pub captures: Option<Value>,
    /// `/api/status` 原样（采集分区读沉淀状态、各来源计数）。
    pub status: Option<Value>,
    pub quota: Option<Value>,
    /// magpie 网关的模型目录：None 还在拉；空表示没拉到（退回手填）。
    pub gateway: Option<Vec<(String, String)>>,
    pub gateway_for: Option<String>,
    pub gateway_loading: bool,
    pub consolidating: bool,
}

pub(super) struct TestResult {
    pub ok: bool,
    pub message: String,
    pub at: Instant,
}

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

pub(super) fn tone_colors(tone: Tone, p: Palette) -> (u32, u32, u32) {
    match tone {
        Tone::Neutral => (p.text_2, p.surface_2, p.border),
        Tone::Accent => (p.accent, p.accent_soft, alpha(p.accent, 71)),
        Tone::Success => (p.success_text, p.success_soft, alpha(p.success, 71)),
        Tone::Danger => (p.danger_text, p.danger_soft, alpha(p.danger, 71)),
    }
}

/// 带圆点的语气小胶囊；`warn` 用警告色（探测「未登录」等）。
pub(super) fn chip(label: String, fg: u32, bg: u32, border: u32) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .gap(px(4.0))
        .h(px(20.0))
        .px(px(7.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(color(border))
        .bg(color(bg))
        .text_color(color(fg))
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .child(div().size(px(6.0)).rounded_full().bg(color(fg)))
        .child(label)
}

impl Settings {
    // ---- 读取 ----

    /// 模型分区要的数据：角色（草稿的一部分）、daemon 状态里的命令行告警、额度。
    pub(super) fn load_extras(&mut self, cx: &mut Context<Self>) {
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move {
            (client.read_json("/api/roles", Duration::from_secs(8)), client.get_json("/api/status").ok(), client.get_json("/api/quota").ok())
        });
        cx.spawn(async move |this, cx| {
            let (roles, status, quota) = read.await;
            let _ = this.update(cx, |this, cx| {
                if let Ok(roles) = roles {
                    match this.config.clone() {
                        Some(config) => this.adopt_saved(&config, Some(roles)),
                        None => this.draft.saved_roles = Some(roles),
                    }
                }
                if let Some(status) = status {
                    this.model.status_warnings = status.get("warnings").and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.get("code").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default();
                    this.model.captures = status.get("captures").cloned();
                    this.model.status = Some(status);
                }
                if quota.is_some() {
                    this.model.quota = quota;
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// magpie 的网关模型目录：地址变了再拉，由定时器（0.5 秒一次）合并连续输入。
    pub(super) fn maybe_load_gateway(&mut self, cx: &mut Context<Self>) {
        let magpie = self.on_model() && self.draft_provider() == "magpie";
        if !magpie {
            self.model.gateway = None;
            self.model.gateway_for = None;
            return;
        }
        let base = self.draft_str("/llm/baseUrl");
        if self.model.gateway_loading || self.model.gateway_for.as_deref() == Some(base.as_str()) {
            return;
        }
        self.model.gateway_loading = true;
        self.model.gateway_for = Some(base.clone());
        let client = self.endpoint.client();
        let path = if base.is_empty() { "/api/llm-models?provider=magpie".to_string() } else { format!("/api/llm-models?provider=magpie&baseUrl={}", encode_query(&base)) };
        let read = cx.background_executor().spawn(async move { client.get_json(&path).ok() });
        cx.spawn(async move |this, cx| {
            let view = read.await;
            let _ = this.update(cx, |this, cx| {
                this.model.gateway_loading = false;
                // 拉的过程中又改了地址：这次的结果作废，下个周期重拉。
                if this.model.gateway_for.as_deref() != Some(this.draft_str("/llm/baseUrl").as_str()) {
                    this.model.gateway_for = None;
                    return;
                }
                this.model.gateway = Some(
                    view.as_ref()
                        .and_then(|view| view.get("models"))
                        .and_then(Value::as_array)
                        .map(|models| models.iter().filter_map(|model| {
                            let id = model.get("id")?.as_str()?.to_string();
                            let name = model.get("name").and_then(Value::as_str).unwrap_or(&id).to_string();
                            Some((id, name))
                        }).collect())
                        .unwrap_or_default(),
                );
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn on_model(&self) -> bool {
        self.section == super::logic::Section::Model
    }

    // ---- 操作 ----

    fn pick_provider(&mut self, provider: &str, cx: &mut Context<Self>) {
        self.model.test_result = None;
        self.model.provider_menu = false;
        self.edit_llm("provider", Value::String(provider.to_string()), cx);
    }

    fn test_connection(&mut self, cx: &mut Context<Self>) {
        if self.model.testing {
            return;
        }
        let (provider, model, base) = (self.draft_provider(), self.draft_str("/llm/model"), self.draft_str("/llm/baseUrl"));
        let key_empty = self.draft.key_input.read(cx).value().trim().is_empty();
        self.model.testing = true;
        self.model.test_result = None;
        let client = self.endpoint.client();
        let body = json!({ "provider": provider, "model": model, "baseUrl": base });
        let work = cx.background_executor().spawn(async move { client.send_json_within("POST", "/api/actions/llm-test", &body, Duration::from_secs(90)) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.model.testing = false;
                let (ok, message) = match result {
                    Ok(response) => {
                        let ok = response.get("ok").and_then(Value::as_bool).unwrap_or(false);
                        let message = response.get("message").and_then(Value::as_str).filter(|message| !message.is_empty()).map(str::to_string).unwrap_or_else(|| this.text(if ok { "testOk" } else { "testFailed" }));
                        (ok, message)
                    }
                    Err(message) => (false, if message.trim().is_empty() { this.text("testFailed") } else { message }),
                };
                // 测试通过且没填新密钥，说明 daemon 里已有这个来源的密钥。
                if ok && !logic::is_cli_provider(&provider) && key_empty {
                    this.draft.stored_keys.insert(provider.clone());
                    this.draft.replacing_key = false;
                }
                let at = Instant::now();
                this.model.test_result = Some(TestResult { ok, message, at });
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(logic::TEST_RESULT_MS)).await;
                    let _ = this.update(cx, |this, cx| {
                        if this.model.test_result.as_ref().is_some_and(|result| result.at == at) {
                            this.model.test_result = None;
                            cx.notify();
                        }
                    });
                })
                .detach();
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn toggle_quota(&mut self, agent: &str, checked: bool, cx: &mut Context<Self>) {
        let stored = self.prefs.get(quota::DISPLAY_PREF).map(String::as_str);
        let mut selected: HashSet<String> = quota::selection(stored, self.model.captures.as_ref(), now_ms());
        if checked {
            selected.insert(agent.to_string());
        } else {
            selected.remove(agent);
        }
        let mut list: Vec<String> = selected.into_iter().collect();
        list.sort();
        let value = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
        self.set_pref(quota::DISPLAY_PREF, Some(&value), cx);
    }

    // ---- 画面 ----

    fn control_row(&self, first: bool, title: String, hint: Option<String>, control: impl IntoElement) -> Div {
        self.row(first, title, hint, div().w(px(320.0)).max_w_full().child(control))
    }

    fn text_field(&self, input: &Entity<gpui_kit::component::input::InputState>, mono: bool, error: Option<String>, window: &Window, cx: &App) -> Div {
        let p = self.palette;
        let focused = input.read(cx).focus_handle(cx).is_focused(window);
        let mut input_view = Input::new(input).appearance(false).px_0().text_size(px(if mono { 11.0 } else { 12.0 })).text_color(color(p.text));
        if mono {
            input_view = input_view.font_family("Menlo");
        }
        let mut column = div().flex().flex_col().gap(px(4.0)).w_full().child(field(focused, error.is_some(), p).child(input_view));
        if let Some(error) = error {
            column = column.child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.danger_text)).child(error));
        }
        column
    }

    pub(super) fn model_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let entity = cx.entity();
        let provider = self.draft_provider();
        let cli = logic::is_cli_provider(&provider);
        let magpie = provider == "magpie";
        let issues = self.issues();
        let saved_provider = self.config.as_ref().and_then(|config| config.pointer("/llm/provider")).and_then(Value::as_str).unwrap_or(&provider).to_string();
        let probe = logic::cli_probe(&provider, &saved_provider, &self.model.status_warnings);

        // 模型来源下拉（分组：本机订阅 / API）。
        let trigger = select_trigger("settings-provider", logic::provider_label(&provider, self.language), self.model.provider_menu, p).on_click(cx.listener(|this, _, _, cx| {
            this.model.provider_menu = !this.model.provider_menu;
            cx.notify();
        }));
        let mut provider_select = div().relative().w_full().child(trigger);
        if self.model.provider_menu {
            provider_select = provider_select.child(self.provider_popup(&provider, cx));
        }

        let note_text = if cli {
            super::t(self.language, "settingsCliNote", &[("command", &logic::cli_command(&provider))])
        } else if magpie {
            self.text("settingsMagpieNote")
        } else {
            self.text("settingsApiNote")
        };
        let mut note = div()
            .mx(px(16.0))
            .my(px(12.0))
            .p(px(12.0))
            .flex()
            .flex_col()
            .items_start()
            .gap(px(8.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(p.border))
            .bg(color(p.surface_2))
            .text_size(px(12.0))
            .line_height(px(19.0))
            .text_color(color(p.text_2))
            .child(note_text);
        if let Some(probe) = probe {
            let (fg, bg, border) = match probe {
                CliProbe::Installed => tone_colors(Tone::Success, p),
                CliProbe::Missing => tone_colors(Tone::Danger, p),
                CliProbe::Login | CliProbe::Unresponsive => (p.warn_text, p.warn_soft, alpha(p.warn, 71)),
                CliProbe::Later => tone_colors(Tone::Neutral, p),
            };
            note = note.child(chip(self.text(probe.text_key()), fg, bg, border));
        }

        // 模型：magpie 且网关给了目录时用下拉，否则手填。
        let gateway: &[(String, String)] = self.model.gateway.as_deref().unwrap_or(&[]);
        let picked = magpie && !gateway.is_empty();
        let model_value = self.draft_str("/llm/model");
        let model_hint = if cli {
            Some(self.text("modelBlankHint"))
        } else if magpie && !picked {
            Some(self.text("magpieModelHint"))
        } else {
            None
        };
        let model_control = if picked {
            let mut options: Vec<(String, String)> = Vec::new();
            if !model_value.trim().is_empty() && !gateway.iter().any(|(id, _)| id == &model_value) {
                options.push((model_value.clone(), model_value.clone()));
            }
            options.extend(gateway.iter().cloned());
            let label = options.iter().find(|(id, _)| id == &model_value).map_or_else(|| self.text("magpieModelPlaceholder"), |(_, name)| name.clone());
            let trigger = select_trigger("settings-model", label, self.model.model_menu, p).on_click(cx.listener(|this, _, _, cx| {
                this.model.model_menu = !this.model.model_menu;
                cx.notify();
            }));
            let mut select = div().relative().w_full().child(trigger);
            if self.model.model_menu {
                let (pick, close) = (entity.clone(), entity.clone());
                select = select.child(select_popup(
                    "settings-model-menu",
                    &options,
                    &model_value,
                    p,
                    move |value: String, _, cx| pick.update(cx, |this, cx| {
                        this.model.model_menu = false;
                        this.edit_llm("model", Value::String(value), cx);
                    }),
                    move |_, cx| close.update(cx, |this, cx| {
                        if this.model.model_menu {
                            this.model.model_menu = false;
                            cx.notify();
                        }
                    }),
                    5,
                ));
            }
            select
        } else {
            self.text_field(&self.draft.model_input, false, None, window, cx)
        };

        let mut card = div()
            .flex()
            .flex_col()
            .min_w_0()
            .rounded(px(14.0))
            .border_1()
            .border_color(color(p.border))
            .bg(color(p.surface))
            .child(self.control_row(true, self.text("provider"), None, provider_select))
            .child(note)
            .child(self.control_row(true, self.text("model"), model_hint, model_control));

        if !cli {
            let base_error = issues.contains(&"invalidBase").then(|| self.text("invalidBase"));
            card = card.child(self.control_row(false, self.text("baseUrl"), Some(self.text("baseUrlHint")), self.text_field(&self.draft.base_input, true, base_error, window, cx)));
            let typed = self.draft.key_input.read(cx).value().to_string();
            let stored = self.draft.stored_keys.contains(&provider);
            let key_hint = format!("{} {}", self.text(if logic::provider_needs_key(&provider) { "apiKeyHint" } else { "leaveBlank" }), self.text("settingsSecretLocal"));
            let key_control = if logic::show_stored_key(stored, self.draft.replacing_key, &typed) {
                let (fg, bg, border) = (p.success_text, p.success_soft, alpha(p.success, 71));
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .child(div().flex_none().flex().items_center().h(px(20.0)).px(px(7.0)).rounded(px(6.0)).border_1().border_color(color(border)).bg(color(bg)).text_color(color(fg)).text_size(px(10.0)).font_weight(FontWeight::MEDIUM).child(self.text("saved")))
                    .child(
                        div()
                            .id("settings-key-replace")
                            .cursor_pointer()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(color(p.accent))
                            .hover(|link| link.underline())
                            .child(self.text("settingsReplace"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.draft.replacing_key = true;
                                cx.notify();
                            })),
                    )
            } else {
                self.text_field(&self.draft.key_input, false, None, window, cx)
            };
            card = card.child(self.control_row(false, self.text("apiKey"), Some(key_hint), key_control));
        }

        card = card.child(self.quota_row(cx));
        card.child(self.test_row(&provider, cx))
    }

    fn provider_popup(&self, current: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let (pick, close) = (cx.entity(), cx.entity());
        let mut list = div().id("settings-provider-list").flex().flex_col().max_h(px(360.0)).overflow_y_scroll().p(px(6.0)).gap(px(1.0));
        let mut group: Option<bool> = None;
        for (index, (id, local)) in logic::provider_options(&logic::LLM_PROVIDERS).into_iter().enumerate() {
            if group != Some(local) {
                group = Some(local);
                let key = if local { "settingsGroupLocal" } else { "providerGroupApi" };
                list = list.child(div().px(px(8.0)).pt(px(if index == 0 { 4.0 } else { 8.0 })).pb(px(4.0)).text_size(px(10.0)).font_weight(FontWeight::MEDIUM).text_color(color(p.text_3)).child(self.text(key)));
            }
            let selected = id == current;
            let pick = pick.clone();
            list = list.child(
                div()
                    .id(SharedString::from(format!("settings-provider-{id}")))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .h(px(28.0))
                    .px(px(8.0))
                    .rounded(px(6.0))
                    .text_size(px(12.0))
                    .cursor_pointer()
                    .when(selected, |row| row.bg(color(p.accent_soft)))
                    .hover(move |row| row.bg(color(if selected { p.accent_soft } else { p.hover })))
                    .on_click(move |_, _, cx| pick.update(cx, |this, cx| this.pick_provider(id, cx)))
                    .child(div().w(px(16.0)).flex_none().when(selected, |slot| slot.child(icon("check", 14.0, p.accent))))
                    .child(logic::provider_label(id, self.language)),
            );
        }
        deferred(
            anchored().offset(point(px(0.0), px(32.0))).snap_to_window_with_margin(px(8.0)).child(
                div()
                    .id("settings-provider-pop")
                    .occlude()
                    .min_w(px(220.0))
                    .rounded(px(12.0))
                    .border_1()
                    .border_color(color(p.border_strong))
                    .bg(color(p.surface))
                    .shadow(vec![BoxShadow { color: color(p.shadow_pop).into(), offset: point(px(0.0), px(10.0)), blur_radius: px(30.0), spread_radius: px(0.0), inset: false }])
                    .on_mouse_down_out(move |_, _, cx| {
                        close.update(cx, |this, cx| {
                            if this.model.provider_menu {
                                this.model.provider_menu = false;
                                cx.notify();
                            }
                        })
                    })
                    .child(list),
            ),
        )
        .with_priority(5)
    }

    fn quota_row(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let options = self.model.quota.as_ref().map(quota::options).unwrap_or_default();
        let selected = quota::selection(self.prefs.get(quota::DISPLAY_PREF).map(String::as_str), self.model.captures.as_ref(), now_ms());
        let mut boxes = div().flex().flex_row().flex_wrap().justify_end().gap_x(px(12.0)).gap_y(px(4.0)).max_w(px(420.0)).text_size(px(11.0));
        if options.is_empty() {
            boxes = boxes.child(self.text("settingsQuotaEmpty"));
        }
        for (index, (agent, label)) in options.into_iter().enumerate() {
            let checked = selected.contains(&agent);
            boxes = boxes.child(
                div()
                    .id(SharedString::from(format!("settings-quota-{index}")))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(4.0))
                    .h(px(24.0))
                    .whitespace_nowrap()
                    .cursor_pointer()
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(14.0))
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(color(if checked { p.accent } else { p.border_strong }))
                            .bg(color(if checked { p.accent_solid } else { p.surface }))
                            .when(checked, |box_| box_.child(icon("check", 10.0, p.on_accent))),
                    )
                    .child(label)
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle_quota(&agent, !checked, cx))),
            );
        }
        self.row(false, self.text("settingsQuotaDisplay"), None, boxes)
    }

    fn test_row(&self, provider: &str, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let _ = provider;
        let testing = self.model.testing;
        let test = button("settings-test", self.text("testConnection"), Variant::Secondary, false, p);
        let test = if testing { disabled(test) } else { test.on_click(cx.listener(|this, _, _, cx| this.test_connection(cx))) };
        let mut row = div().flex().flex_row().flex_wrap().items_center().gap(px(8.0)).px(px(16.0)).py(px(12.0)).border_t_1().border_color(color(p.border)).child(test);
        match &self.model.test_result {
            Some(result) => {
                let (fg, bg, border) = tone_colors(if result.ok { Tone::Success } else { Tone::Danger }, p);
                row = row
                    .child(chip(self.text(if result.ok { "testOk" } else { "testFailed" }), fg, bg, border))
                    .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(if result.ok { p.success_text } else { p.danger_text })).child(result.message.clone()));
            }
            None => row = row.child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(self.text("testHint"))),
        }
        row
    }
}
