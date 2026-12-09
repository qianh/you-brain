//! 「采集与记忆」分区（网页 `capture.tsx`）：各来源采集开关、话题上限、每日沉淀、提醒与通知。
//! 草稿和保存条见 `draft.rs`；终端会话提醒是偏好，勾选即时生效。

use std::time::Duration;

use gpui_kit::component::input::Input;
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::account::Tone;
use super::logic::{self, ConsolidateGate};
use super::model_view::{chip, now_ms, tone_colors};
use super::view::Settings;
use crate::assets;
use crate::deck::ui::{Variant, button, color, field, toggle};
use crate::palette::tile_colors;
use crate::theme::{self, Palette, Resolved};
use crate::todos::widgets::disabled;

fn resolved(p: Palette) -> Resolved {
    if !p.raised {
        Resolved::Dark
    } else if p == theme::palette(Resolved::Dopamine) {
        Resolved::Dopamine
    } else {
        Resolved::Light
    }
}

/// `SourceTile`：32 见方，底 12%（深色 14%）、描边 22% 的来源主色，里面是 16 的线稿；不认识的来源显示首字母。
pub(crate) fn source_tile(source: &str, p: Palette) -> Div {
    source_tile_sized(source, p, 32.0, 8.0, 16.0)
}

/// 同一个来源图标块，尺寸可调（今日页的来源标签用小号：20 见方、6 圆角、12 的线稿）。
pub(crate) fn source_tile_sized(source: &str, p: Palette, size: f32, radius: f32, glyph: f32) -> Div {
    let theme = resolved(p);
    let (tile, ink) = tile_colors(source, theme, p);
    let with_alpha = |value: u32, alpha: f32| (value & 0xffffff00) | ((alpha * 255.0).round() as u32).min(255);
    let block = div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(size))
        .rounded(px(radius))
        .border_1()
        .border_color(color(with_alpha(tile, 0.22)))
        .bg(color(with_alpha(tile, if theme == Resolved::Dark { 0.14 } else { 0.12 })))
        .text_color(color(ink));
    match assets::source(source) {
        Some(path) => block.child(svg().path(path).size(px(glyph)).text_color(color(ink))),
        None => {
            let letter = source.trim().chars().next().map(|ch| ch.to_uppercase().to_string()).unwrap_or_else(|| "·".into());
            block.child(div().text_size(px(if size < 24.0 { 10.0 } else { 13.0 })).font_weight(FontWeight::SEMIBOLD).child(letter))
        }
    }
}

impl Settings {
    fn local_device(&self) -> Option<String> {
        self.model.status.as_ref()?.get("deviceId")?.as_str().map(str::to_string)
    }

    fn consolidation_status(&self, key: &str) -> Option<&Value> {
        self.model.status.as_ref()?.get("consolidation")?.get(key)
    }

    fn consolidation_gate(&self) -> ConsolidateGate {
        let enabled = self.consolidation_status("enabled").and_then(Value::as_bool) == Some(true);
        let main = self.draft.saved_roles.as_ref().and_then(|roles| roles.get("mainDevice")).and_then(Value::as_str);
        logic::consolidate_gate(enabled, self.local_device().as_deref(), main)
    }

    fn toggle_source(&mut self, source: &str, on: bool, cx: &mut Context<Self>) {
        self.edit_config(&["capture", "sources", source, "enabled"], json!(on), cx);
    }

    fn set_terminal_notify(&mut self, on: bool, cx: &mut Context<Self>) {
        self.set_pref(logic::TERMINAL_NOTIFY_PREF, logic::terminal_notify_value(on), cx);
    }

    fn consolidate_now(&mut self, cx: &mut Context<Self>) {
        let backend_running = self.consolidation_status("running").and_then(Value::as_bool) == Some(true);
        if self.model.consolidating || backend_running || self.consolidation_gate() != ConsolidateGate::Ready {
            return;
        }
        self.model.consolidating = true;
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move { client.send_json_within("POST", "/api/actions/consolidate", &json!({ "force": true }), Duration::from_secs(900)) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.model.consolidating = false;
                match result {
                    Ok(response) => {
                        let ok = response.get("ok").and_then(Value::as_bool).unwrap_or(false);
                        let failed = response.get("steps").and_then(Value::as_array).and_then(|steps| steps.iter().find(|step| step.get("ok").and_then(Value::as_bool) != Some(true))).and_then(|step| step.get("error")).and_then(Value::as_str).filter(|error| !error.is_empty()).map(str::to_string);
                        let message = if ok { this.text("consolidateDone") } else { failed.unwrap_or_else(|| this.text("actionFailed")) };
                        this.show_toast(message, !ok, cx);
                    }
                    Err(message) => {
                        let message = if message.trim().is_empty() { this.text("actionFailed") } else { message };
                        this.show_toast(message, true, cx);
                    }
                }
                this.load_extras(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn toggle_row(&self, id: String, first: bool, title: String, hint: Option<String>, on: bool, cx: &mut Context<Self>, change: impl Fn(&mut Self, bool, &mut Context<Self>) + 'static) -> Div {
        let switch = toggle(id, on, self.palette).on_click(cx.listener(move |this, _, _, cx| change(this, !on, cx)));
        self.row(first, title, hint, switch)
    }

    fn input_control(&self, input: &Entity<gpui_kit::component::input::InputState>, mono: bool, error: Option<String>, window: &Window, cx: &App) -> Div {
        let p = self.palette;
        let focused = input.read(cx).focus_handle(cx).is_focused(window);
        let mut view = Input::new(input).appearance(false).px_0().text_size(px(if mono { 11.0 } else { 12.0 })).text_color(color(p.text));
        if mono {
            view = view.font_family("Menlo");
        }
        let mut column = div().flex().flex_col().gap(px(4.0)).w(px(220.0)).child(field(focused, error.is_some(), p).child(view));
        if let Some(error) = error {
            column = column.child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.danger_text)).child(error));
        }
        column
    }

    pub(super) fn capture_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let Some(config) = self.draft.config.as_ref() else {
            return div().h(px(180.0));
        };
        let issues = self.issues();
        let counts = self.model.status.as_ref().map(logic::capture_counts).unwrap_or_default();
        let card = || super::render::card(p);

        // 各来源采集开关。
        let mut sources = card();
        for (index, source) in logic::CAPTURE_SOURCES.iter().enumerate() {
            let on = config.pointer(&format!("/capture/sources/{source}/enabled")).and_then(Value::as_bool).unwrap_or(false);
            let (tone, label) = if on { (Tone::Success, self.text("enabled")) } else { (Tone::Neutral, self.text("disabledLabel")) };
            let (fg, bg, border) = tone_colors(tone, p);
            let mut sub = div().flex().flex_row().flex_wrap().items_center().gap(px(8.0)).child(chip(label, fg, bg, border));
            if let Some(count) = counts.get(*source) {
                sub = sub.child(div().text_size(px(11.0)).text_color(color(p.text_3)).child(super::t(self.language, "statusCapturedCount", &[("count", &count.to_string())])));
            }
            let source_id = source.to_string();
            let switch = toggle(format!("settings-capture-{source}"), on, p).on_click(cx.listener(move |this, _, _, cx| this.toggle_source(&source_id, !on, cx)));
            let name = logic::source_label(source).to_string();
            let text = div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .min_w_0()
                .flex_1()
                .child(div().text_size(px(13.0)).line_height(px(18.2)).font_weight(FontWeight::MEDIUM).child(name))
                .child(sub);
            sources = sources.child(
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
                    .child(text)
                    .child(div().flex_none().child(switch)),
            );
        }

        // 记忆与沉淀。
        let limit_error = issues.contains(&"invalidLimit").then(|| self.text("invalidLimit"));
        let time_valid = self.draft.roles.as_ref().and_then(|roles| roles.pointer("/consolidation/time")).and_then(Value::as_str).is_some_and(logic::is_time_of_day);
        let time_error = (issues.contains(&"invalidTime") && !time_valid).then(|| self.text("invalidTime"));
        let consolidation_on = self.draft.roles.as_ref().and_then(|roles| roles.pointer("/consolidation/enabled")).and_then(Value::as_bool).unwrap_or(false);
        let finished = self.consolidation_status("lastFinishedAt").and_then(Value::as_str);
        let when = match finished {
            Some(at) => div().text_size(px(12.0)).text_color(color(p.text_2)).child(crate::todos::logic::format_relative(Some(at), self.language, crate::todos::local_offset, now_ms())),
            None => div().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text("consolidationNever")),
        };
        let last_run = self.consolidation_status("lastRun").filter(|run| run.is_object());
        let run_hint = last_run.map(|run| {
            let ok = run.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let detail = logic::format_consolidation_run(
                run.get("day").and_then(Value::as_str).unwrap_or(""),
                ok,
                run.get("error").and_then(Value::as_str).unwrap_or(""),
                &self.text("consolidateSucceeded"),
                &self.text("consolidateFailedRun"),
            );
            let text = super::t(self.language, "consolidateLastRun", &[("detail", &detail)]);
            div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(if ok { p.text_2 } else { p.danger_text })).child(text).into_any_element()
        });
        let gate = self.consolidation_gate();
        let backend_running = self.consolidation_status("running").and_then(Value::as_bool) == Some(true);
        let running = self.model.consolidating || backend_running;
        let blocked = match gate {
            ConsolidateGate::Ready if backend_running => Some(self.text("consolidateRunning")),
            ConsolidateGate::Ready => None,
            ConsolidateGate::NotMain => Some(self.text("consolidateNotMain")),
            ConsolidateGate::Off => Some(self.text("consolidateOff")),
        };
        let now_button = button("settings-consolidate-now", self.text("consolidateNow"), Variant::Primary, true, p);
        let now_button = if gate != ConsolidateGate::Ready || running { disabled(now_button) } else { now_button.on_click(cx.listener(|this, _, _, cx| this.consolidate_now(cx))) };
        let limit_control = self.input_control(&self.draft.limit_input, false, limit_error, window, cx);
        let time_control = self.input_control(&self.draft.time_input, false, time_error, window, cx);
        let memory = card()
            .child(self.row(true, self.text("activeLimit"), Some(self.text("topicsHint")), limit_control))
            .child(self.toggle_row("settings-consolidation-on".into(), false, self.text("consolidationOn"), None, consolidation_on, cx, |this, on, cx| this.edit_roles(&["consolidation", "enabled"], json!(on), cx)))
            .child(self.row(false, self.text("consolidationTime"), None, time_control))
            .child(self.row_with(false, self.text("consolidation"), run_hint, when))
            .child(self.row(false, self.text("consolidateNow"), blocked, now_button));

        // 提醒与通知。
        let notifications = config.pointer("/reminders/notifications").and_then(Value::as_bool).unwrap_or(false);
        let notify_on = logic::terminal_notify_on(self.prefs.get(logic::TERMINAL_NOTIFY_PREF).map(String::as_str));
        let alerts = card()
            .child(self.toggle_row("settings-notifications".into(), true, self.text("notifications"), None, notifications, cx, |this, on, cx| this.edit_config(&["reminders", "notifications"], json!(on), cx)))
            .child(self.toggle_row("settings-terminal-notify".into(), false, self.text("terminalNotify"), Some(self.text("terminalNotifyHint")), notify_on, cx, |this, on, cx| this.set_terminal_notify(on, cx)));

        div()
            .flex()
            .flex_col()
            .gap(px(24.0))
            .min_w_0()
            .child(div().flex().flex_col().gap(px(8.0)).child(self.section_title(self.text("groupCapture"), None)).child(sources))
            .child(div().flex().flex_col().gap(px(8.0)).child(self.section_title(self.text("captureMemoryTitle"), None)).child(memory))
            .child(div().flex().flex_col().gap(px(8.0)).child(self.section_title(self.text("captureAlertsTitle"), Some(self.text("remindersHint")))).child(alerts))
    }
}
