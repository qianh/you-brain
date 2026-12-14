//! 「账号与设备」分区的状态、操作和画面（网页 `account.tsx`、`devices.tsx`、`devices/*`）。规则在 `account.rs`。
//! 数据走 daemon 现有接口：`/api/status`、`/api/devices`、`/api/roles`、`/api/dispatch/{devices,policy,trust-device,devices/rename}`、
//! `/api/actions/google-{login,logout,switch}`。

use std::collections::HashSet;
use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::account::{self, Device, RelayPeer, Tone};
use super::logic::Section;
use super::view::Settings;
use crate::deck::ui::{self, DialogParts, Variant, alpha, button, color, field, field_label, icon};
use crate::theme::Palette;
use crate::todos::logic::format_relative;
use crate::todos::widgets::{disabled, select_popup, select_trigger};

const ACTION_WAIT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Confirm {
    SignOut,
    Switch,
}

pub(super) struct Rename {
    id: String,
    name: String,
    input: Entity<InputState>,
}

/// 提示条上「撤销」要做的事。
#[derive(Clone)]
pub(super) enum Undo {
    /// 把主设备改回去（`webProcessor` 的原值一起还原）。
    Role { main: Option<String>, web: Option<String> },
    /// 取消隐藏中转设备。
    Hide(String),
}

#[derive(Default)]
pub(super) struct AccountState {
    status: Option<Value>,
    devices: Option<Vec<Device>>,
    roles: Option<Value>,
    relay: Option<account::Relay>,
    trusted: Option<HashSet<String>>,
    loaded: bool,
    error: Option<String>,
    sequence: u64,
    /// 角色保存的先后：只认最后一次的结果。
    roles_generation: u64,
    roles_pending: u32,
    busy: bool,
    confirm: Option<Confirm>,
    message: Option<String>,
    action_error: Option<String>,
    trusting: HashSet<String>,
    peer_to_hide: Option<RelayPeer>,
    hiding: bool,
    rename: Option<Rename>,
    renaming: bool,
    role_menu: bool,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// `swatch-8` 的颜色（设备图标块用）：与 `tokens.css` 的各主题 `--swatch-8` / `--swatch-8-ink` 一致。
pub(super) fn swatch_8(p: Palette) -> (u32, u32) {
    match p.theme {
        crate::theme::Resolved::Light => (0x52525bff, 0x3f3f46ff),
        crate::theme::Resolved::Dopamine => (0x6e5a78ff, 0x4a3854ff),
        crate::theme::Resolved::Celadon => (0x465e57ff, 0x2a3d37ff),
        crate::theme::Resolved::Sandstone => (0x5c4e43ff, 0x3d332bff),
        crate::theme::Resolved::Dark => (0xe4e4e7ff, 0xe4e4e7ff),
        crate::theme::Resolved::Aurora => (0xcbd5e1ff, 0xcbd5e1ff),
        crate::theme::Resolved::Obsidian => (0xe2d8c9ff, 0xe2d8c9ff),
        crate::theme::Resolved::Atelier(_) => (p.text_2, p.text),
    }
}

/// `.tile`：32（小号 24）见方，描边 22%、底 12～14% 的主色。
fn tile(content: impl IntoElement, small: bool, p: Palette) -> Div {
    let (tile_color, _) = swatch_8(p);
    div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(if small { 24.0 } else { 32.0 }))
        .rounded(px(if small { 6.0 } else { 8.0 }))
        .border_1()
        .border_color(color(alpha(tile_color, 56)))
        .bg(color(alpha(tile_color, if p.raised { 31 } else { 36 })))
        .child(content)
}

fn device_tile(kind: &str, small: bool, p: Palette) -> Div {
    let (_, ink) = swatch_8(p);
    tile(icon(account::device_icon(kind), if small { 12.0 } else { 16.0 }, ink), small, p)
}

/// `.chip`（带语气、可带圆点）。
fn tone_chip(label: impl Into<SharedString>, tone: Tone, dot: bool, p: Palette) -> Div {
    let (fg, bg, border) = match tone {
        Tone::Neutral => (p.text_2, p.surface_2, p.border),
        Tone::Accent => (p.accent, p.accent_soft, alpha(p.accent, 71)),
        Tone::Success => (p.success_text, p.success_soft, alpha(p.success, 71)),
        Tone::Danger => (p.danger_text, p.danger_soft, alpha(p.danger, 71)),
    };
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
        .when(dot, |chip| chip.child(div().size(px(6.0)).rounded_full().bg(color(fg))))
        .child(label.into())
}

fn card(p: Palette) -> Div {
    div().flex().flex_col().min_w_0().overflow_hidden().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface))
}

impl Settings {
    fn acct_text(&self, key: &str, params: &[(&str, &str)]) -> String {
        super::t(self.language, key, params)
    }

    // ---- 读取 ----

    pub(super) fn load_account(&mut self, cx: &mut Context<Self>) {
        self.account.sequence += 1;
        let mine = self.account.sequence;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move {
            let get = |path: &str| client.read_json(path, Duration::from_secs(8));
            (get("/api/status"), get("/api/devices"), get("/api/roles"), client.get_json("/api/dispatch/devices").ok(), client.get_json("/api/dispatch/policy").ok())
        });
        cx.spawn(async move |this, cx| {
            let (status, devices, roles, relay, policy) = read.await;
            let _ = this.update(cx, |this, cx| {
                let account = &mut this.account;
                if mine != account.sequence {
                    return;
                }
                account.loaded = true;
                let mut error = None;
                match status {
                    Ok(status) => account.status = Some(status),
                    Err(message) => error = Some(message),
                }
                match devices {
                    Ok(devices) => account.devices = Some(account::parse_devices(&devices)),
                    Err(message) => error = Some(message),
                }
                // 保存角色的请求还没回来时不拿旧数据盖掉界面上的新值。
                match roles {
                    Ok(roles) => {
                        if !account.busy_roles() {
                            account.roles = Some(roles);
                        }
                    }
                    Err(message) => error = Some(message),
                }
                if let Some(relay) = relay {
                    account.relay = Some(account::parse_relay(&relay));
                }
                if let Some(policy) = policy {
                    account.trusted = account::parse_trusted(&policy);
                }
                account.error = error;
                cx.notify();
            });
        })
        .detach();
    }

    // ---- Google 账号 ----

    fn google_login(&mut self, cx: &mut Context<Self>) {
        self.google_call("/api/actions/google-login", None, cx);
    }

    fn google_confirmed(&mut self, confirm: Confirm, cx: &mut Context<Self>) {
        let path = if confirm == Confirm::Switch { "/api/actions/google-switch" } else { "/api/actions/google-logout" };
        self.google_call(path, Some(confirm), cx);
    }

    fn google_call(&mut self, path: &'static str, confirm: Option<Confirm>, cx: &mut Context<Self>) {
        if self.account.busy {
            return;
        }
        self.account.busy = true;
        self.account.message = None;
        self.account.action_error = None;
        let client = self.endpoint.client();
        let result = cx.background_executor().spawn(async move { client.send_json_within("POST", path, &json!({}), ACTION_WAIT) });
        cx.spawn(async move |this, cx| {
            let result = result.await;
            let _ = this.update(cx, |this, cx| {
                this.account.busy = false;
                this.account.confirm = None;
                match result {
                    Ok(body) => {
                        let message = body.get("message").and_then(Value::as_str).unwrap_or_default().to_string();
                        this.account.message = Some(match confirm {
                            None if message.is_empty() => this.acct_text("loginStarted", &[]),
                            Some(Confirm::Switch) => this.acct_text("switchRestarting", &[]),
                            _ => message,
                        });
                        if confirm == Some(Confirm::SignOut) {
                            this.account.sequence += 1;
                            this.load_account(cx);
                        }
                    }
                    Err(message) => this.account.action_error = Some(if message.trim().is_empty() { this.acct_text("actionFailed", &[]) } else { message }),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 角色 ----

    fn main_device(&self) -> Option<String> {
        self.account.roles.as_ref()?.get("mainDevice")?.as_str().map(str::to_string)
    }

    fn web_processor(&self) -> Option<String> {
        self.account.roles.as_ref()?.get("webProcessor")?.as_str().map(str::to_string)
    }

    /// 改角色：先改界面，请求失败再还原（网页 `save`）。`undoable` 时提示条带「撤销」。
    pub(super) fn save_roles(&mut self, main: Option<String>, web: Option<String>, message: String, undoable: bool, cx: &mut Context<Self>) {
        let Some(mut roles) = self.account.roles.clone() else { return };
        let previous = roles.clone();
        let (previous_main, previous_web) = (self.main_device(), self.web_processor());
        if let Some(map) = roles.as_object_mut() {
            map.insert("mainDevice".into(), main.clone().map_or(Value::Null, Value::String));
            map.insert("webProcessor".into(), web.clone().map_or(Value::Null, Value::String));
        }
        self.account.roles = Some(roles);
        self.account.roles_generation += 1;
        self.account.roles_pending += 1;
        let generation = self.account.roles_generation;
        let patch = json!({ "mainDevice": main, "webProcessor": web });
        let client = self.endpoint.client();
        let result = cx.background_executor().spawn(async move { client.send_json("PUT", "/api/roles", &patch) });
        cx.spawn(async move |this, cx| {
            let result = result.await;
            let _ = this.update(cx, |this, cx| {
                this.account.roles_pending = this.account.roles_pending.saturating_sub(1);
                if this.account.roles_generation != generation {
                    return;
                }
                this.account.roles_generation += 1;
                match result {
                    Ok(saved) => {
                        this.account.roles = Some(saved);
                        let action = undoable.then(|| (this.acct_text("undo", &[]), Undo::Role { main: previous_main, web: previous_web }));
                        this.show_toast_with(message, false, action, cx);
                    }
                    Err(_) => {
                        this.account.roles = Some(previous);
                        let failed = this.acct_text("roleReverted", &[]);
                        this.show_toast_with(failed, true, None, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn run_undo(&mut self, undo: Undo, cx: &mut Context<Self>) {
        match undo {
            Undo::Role { main, web } => {
                let message = self.acct_text("roleUndone", &[]);
                self.save_roles(main, web, message, false, cx);
            }
            Undo::Hide(id) => self.set_peer_hidden(&id, false, cx),
        }
    }

    // ---- 中转设备：信任、隐藏、改名 ----

    fn trust_device(&mut self, id: String, name: String, cx: &mut Context<Self>) {
        if !self.account.trusting.insert(id.clone()) {
            return;
        }
        let client = self.endpoint.client();
        let body = json!({ "deviceId": id });
        let result = cx.background_executor().spawn(async move { client.send_json("POST", "/api/dispatch/trust-device", &body) });
        cx.spawn(async move |this, cx| {
            let result = result.await;
            let _ = this.update(cx, |this, cx| {
                this.account.trusting.remove(&id);
                match result {
                    Ok(policy) => {
                        this.account.trusted = account::parse_trusted(&policy);
                        let message = this.acct_text("dispatchTrustDeviceOk", &[("name", &name)]);
                        this.show_toast_with(message, false, None, cx);
                    }
                    Err(message) => {
                        let message = if message.trim().is_empty() { this.acct_text("dispatchPolicySaveFailed", &[]) } else { message };
                        this.show_toast_with(message, true, None, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn hidden_peers(&self) -> HashSet<String> {
        account::read_hidden_peers(self.prefs.get(account::HIDDEN_PEERS_PREF).map(String::as_str))
    }

    fn set_peer_hidden(&mut self, id: &str, hide: bool, cx: &mut Context<Self>) {
        let mut hidden = self.hidden_peers();
        if hide {
            hidden.insert(id.to_string());
        } else {
            hidden.remove(id);
        }
        let value = account::hidden_peers_value(&hidden);
        self.set_pref(account::HIDDEN_PEERS_PREF, Some(&value), cx);
    }

    /// 确认隐藏：先重读中转，对方已上线就不能隐藏（`hidePeer`）。
    fn hide_peer(&mut self, cx: &mut Context<Self>) {
        let Some(peer) = self.account.peer_to_hide.clone() else { return };
        if self.account.hiding {
            return;
        }
        self.account.hiding = true;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/dispatch/devices").ok() });
        cx.spawn(async move |this, cx| {
            let current = read.await;
            let _ = this.update(cx, |this, cx| {
                this.account.hiding = false;
                match current.as_ref().map(account::parse_relay) {
                    None => {
                        let failed = this.acct_text("devicesHideRelayPeerFailed", &[]);
                        this.show_toast_with(failed, true, None, cx);
                    }
                    Some(relay) => {
                        this.account.peer_to_hide = None;
                        let latest = relay.devices.iter().find(|item| item.id == peer.id).cloned();
                        this.account.relay = Some(relay);
                        if latest.as_ref().is_some_and(|latest| !account::can_hide_peer(latest)) {
                            let message = this.acct_text("devicesHideRelayPeerUnavailable", &[("name", &peer.name)]);
                            this.show_toast_with(message, true, None, cx);
                        } else {
                            this.set_peer_hidden(&peer.id, true, cx);
                            let message = this.acct_text("devicesHideRelayPeerOk", &[("name", &peer.name)]);
                            let action = (this.acct_text("undo", &[]), Undo::Hide(peer.id.clone()));
                            this.show_toast_with(message, false, Some(action), cx);
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn open_rename(&mut self, id: String, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(name.clone()));
        let limit = cx.subscribe_in(&input, window, |this, input, event: &InputEvent, window, cx| {
            match event {
                InputEvent::Change => {
                    let value = input.read(cx).value();
                    if value.chars().count() > account::DEVICE_NAME_MAX {
                        let cut: String = value.chars().take(account::DEVICE_NAME_MAX).collect();
                        input.update(cx, |input, cx| input.set_value(cut, window, cx));
                    }
                }
                InputEvent::PressEnter { .. } => this.submit_rename(cx),
                _ => {}
            }
            cx.notify();
        });
        limit.detach();
        input.update(cx, |input, cx| input.focus(window, cx));
        self.account.rename = Some(Rename { id, name, input });
        cx.notify();
    }

    fn submit_rename(&mut self, cx: &mut Context<Self>) {
        let Some(rename) = &self.account.rename else { return };
        if self.account.renaming {
            return;
        }
        let name = account::clean_device_name(&rename.input.read(cx).value());
        if name.is_empty() {
            return;
        }
        if name == rename.name {
            self.account.rename = None;
            cx.notify();
            return;
        }
        let id = rename.id.clone();
        self.account.renaming = true;
        let client = self.endpoint.client();
        let body = json!({ "deviceId": id, "name": name });
        let result = cx.background_executor().spawn(async move { client.send_json("POST", "/api/dispatch/devices/rename", &body) });
        cx.spawn(async move |this, cx| {
            let result = result.await;
            let _ = this.update(cx, |this, cx| {
                this.account.renaming = false;
                match result {
                    Ok(next) => {
                        let relay = account::parse_relay(&next);
                        let saved = relay.devices.iter().find(|item| item.id == id).map_or(name, |item| item.name.clone());
                        this.account.relay = Some(relay);
                        this.account.rename = None;
                        let message = this.acct_text("deviceRenameOk", &[("name", &saved)]);
                        this.show_toast_with(message, false, None, cx);
                    }
                    Err(reason) => {
                        let message = if reason.trim().is_empty() { this.acct_text("deviceRenameUnsupported", &[]) } else { this.acct_text("deviceRenameFailed", &[("reason", &reason)]) };
                        this.show_toast_with(message, true, None, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 画面 ----

    pub(super) fn account_section(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let acct = &self.account;
        let mut stack = div().flex().flex_col().gap(px(24.0)).min_w_0().child(self.account_card(cx));
        let waiting = !acct.loaded && acct.devices.is_none() && acct.roles.is_none();
        let failed = acct.loaded && acct.devices.is_none() && acct.roles.is_none() && acct.error.is_some();
        if waiting {
            return stack.child(div().h(px(180.0)));
        }
        if failed {
            let retry = button("settings-devices-retry", self.acct_text("retry", &[]), Variant::Primary, false, p).on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
            return stack.child(
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(8.0))
                    .py(px(32.0))
                    .child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).child(self.acct_text("devicesUnavailable", &[])))
                    .child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.acct_text("devicesUnavailableBody", &[])))
                    .child(retry),
            );
        }
        let ordered = account::order_devices(acct.devices.as_deref().unwrap_or(&[]), self.local_device_id().as_deref());
        if acct.roles.is_some() {
            stack = stack.child(self.roles_section(&ordered, cx));
        }
        stack = stack.child(self.devices_section(&ordered, window, cx));
        stack
    }

    fn local_device_id(&self) -> Option<String> {
        self.account.status.as_ref()?.get("deviceId")?.as_str().map(str::to_string)
    }

    fn account_card(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let acct = &self.account;
        let drive = acct.status.as_ref().and_then(|status| status.get("drive"));
        let reachable = drive.and_then(|drive| drive.get("reachable")).and_then(Value::as_bool);
        let email = account::drive_email(drive.and_then(|drive| drive.get("accountEmail")).and_then(Value::as_str));
        let view = account::account_view(account::drive_state(reachable, &email), &email);
        let email_text = view.email_key.map_or_else(|| view.email.clone(), |key| self.acct_text(key, &[]));

        let head = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .min_h(px(46.0))
            .px(px(16.0))
            .py(px(11.0))
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(32.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(color(p.border))
                    .bg(color(p.surface_2))
                    .text_size(px(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(color(p.text_2))
                    .child("G"),
            )
            .child(div().flex_1().min_w_0().text_size(px(13.0)).font_weight(FontWeight::MEDIUM).child(self.acct_text("signedInAs", &[])))
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(tone_chip(self.acct_text(view.chip_key, &[]), view.chip_tone, true, p))
                    .child(div().max_w(px(220.0)).overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(px(11.0)).font_weight(FontWeight::MEDIUM).child(email_text)),
            );
        let mut card = card(p).child(head);

        let busy = acct.busy;
        if view.login_key.is_some() || view.manage || acct.message.is_some() || acct.action_error.is_some() {
            let mut actions = div().flex().flex_row().flex_wrap().items_center().gap(px(8.0)).px(px(16.0)).py(px(12.0)).border_t_1().border_color(color(p.border));
            if let Some(key) = view.login_key {
                let login = button("settings-google-login", self.acct_text(key, &[]), Variant::Secondary, false, p);
                actions = actions.child(if busy { disabled(login) } else { login.on_click(cx.listener(|this, _, _, cx| this.google_login(cx))) });
            }
            if view.manage {
                let switch = button("settings-google-switch", self.acct_text("switchGoogle", &[]), Variant::Secondary, false, p);
                let sign_out = button("settings-google-signout", self.acct_text("signOutGoogle", &[]), Variant::Ghost, false, p);
                actions = actions
                    .child(if busy {
                        disabled(switch)
                    } else {
                        switch.on_click(cx.listener(|this, _, _, cx| {
                            this.account.confirm = Some(Confirm::Switch);
                            cx.notify();
                        }))
                    })
                    .child(if busy {
                        disabled(sign_out)
                    } else {
                        sign_out.on_click(cx.listener(|this, _, _, cx| {
                            this.account.confirm = Some(Confirm::SignOut);
                            cx.notify();
                        }))
                    });
            }
            if let Some(message) = &acct.message {
                actions = actions.child(div().text_size(px(11.0)).text_color(color(p.success_text)).child(message.clone()));
            }
            if let Some(error) = &acct.action_error {
                actions = actions.child(div().text_size(px(11.0)).text_color(color(p.danger_text)).child(error.clone()));
            }
            card = card.child(actions);
        }

        if let Some(hint) = acct.status.as_ref().and_then(account::parse_login) {
            let mut block = div().flex().flex_col().items_start().gap(px(8.0)).px(px(16.0)).py(px(12.0)).border_t_1().border_color(color(p.border)).text_size(px(11.0)).line_height(px(16.0));
            block = block.child(div().text_color(color(p.text_2)).child(self.acct_text("loginNeedsTunnel", &[])));
            if let Some(tunnel) = hint.tunnel {
                block = block.child(
                    div()
                        .max_w_full()
                        .px(px(12.0))
                        .py(px(8.0))
                        .rounded(px(8.0))
                        .bg(color(p.surface_2))
                        .text_color(color(p.text))
                        .font_family("Menlo")
                        .overflow_hidden()
                        .child(tunnel),
                );
            }
            let url = hint.authorization_url;
            block = block
                .child(
                    div()
                        .id("settings-login-open")
                        .cursor_pointer()
                        .text_color(color(p.accent))
                        .font_weight(FontWeight::MEDIUM)
                        .hover(|link| link.underline())
                        .child(self.acct_text("loginOpenUrl", &[]))
                        .on_click(move |_, _, cx| cx.open_url(&url)),
                )
                .child(div().text_color(color(p.text_3)).child(self.acct_text("loginTunnelHint", &[])));
            card = card.child(block);
        }
        card
    }

    pub(super) fn section_title(&self, title: String, hint: Option<String>) -> Div {
        let p = self.palette;
        div()
            .flex()
            .flex_row()
            .items_baseline()
            .justify_between()
            .gap(px(12.0))
            .min_h(px(28.0))
            .child(div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(title))
            .children(hint.map(|hint| div().text_size(px(11.0)).text_color(color(p.text_3)).child(hint)))
    }

    fn roles_section(&self, ordered: &[Device], cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let main_id = self.main_device();
        let candidates = account::main_candidates(ordered, main_id.as_deref());
        let mut options: Vec<(String, String)> = candidates.iter().map(|device| (device.id.clone(), device.name.clone())).collect();
        if let Some(current) = main_id.as_deref().filter(|id| !id.is_empty() && !options.iter().any(|(value, _)| value == id)) {
            options.push((current.to_string(), current.to_string()));
        }
        let blocked = options.is_empty();
        let current_label = main_id.as_deref().and_then(|id| options.iter().find(|(value, _)| value == id)).map_or_else(|| self.acct_text("rolePickMain", &[]), |(_, label)| label.clone());
        let open = self.account.role_menu && !blocked;
        let trigger = select_trigger("settings-role-main", current_label, open, p);
        let trigger = if blocked {
            disabled(trigger)
        } else {
            trigger.on_click(cx.listener(|this, _, _, cx| {
                this.account.role_menu = !this.account.role_menu;
                cx.notify();
            }))
        };
        let mut select = div().relative().w(px(220.0)).flex_none().child(trigger);
        if open {
            let entity = cx.entity();
            let close = entity.clone();
            let devices = ordered.to_vec();
            select = select.child(select_popup(
                "settings-role-main-menu",
                &options,
                &main_id.clone().unwrap_or_default(),
                p,
                move |value: String, _, cx| {
                    let devices = devices.clone();
                    entity.update(cx, |this, cx| {
                        this.account.role_menu = false;
                        if value.is_empty() || Some(&value) == this.main_device().as_ref() {
                            cx.notify();
                            return;
                        }
                        let message = this.acct_text("roleMainSet", &[("name", &account::device_label(&value, &devices))]);
                        this.save_roles(Some(value), None, message, true, cx);
                    });
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.account.role_menu {
                            this.account.role_menu = false;
                            cx.notify();
                        }
                    })
                },
                5,
            ));
        }
        let (_, ink) = swatch_8(p);
        let row = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .min_h(px(46.0))
            .px(px(16.0))
            .py(px(11.0))
            .child(tile(icon("shield", 16.0, ink), false, p))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().text_size(px(13.0)).line_height(px(18.2)).font_weight(FontWeight::MEDIUM).child(self.acct_text("roleMainTitle", &[])))
                    .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(self.acct_text("roleMainHint", &[]))),
            )
            .child(select);
        div().flex().flex_col().gap(px(8.0)).child(self.section_title(self.acct_text("devicesRoles", &[]), None)).child(card(p).child(row))
    }

    fn devices_section(&self, ordered: &[Device], window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let relay = self.account.relay.clone().unwrap_or_default();
        let hidden = self.hidden_peers();
        let extra = account::extra_peers(ordered, &relay, &hidden);
        let total = ordered.len() + extra.len();
        let hint = (total > 0).then(|| self.acct_text("devicesCount", &[("count", &total.to_string())]));
        let mut section = div().flex().flex_col().gap(px(8.0)).child(self.section_title(self.acct_text("devices", &[]), hint));
        if total == 0 {
            return section.child(
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(4.0))
                    .py(px(32.0))
                    .child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).child(self.acct_text("emptyDevices", &[])))
                    .child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.acct_text("devicesEmptyBody", &[]))),
            );
        }
        let local = self.local_device_id();
        let main = self.main_device();
        let trusted = self.account.trusted.as_ref();
        let now = now_ms();
        let mut cards: Vec<AnyElement> = Vec::new();
        for (index, device) in ordered.iter().enumerate() {
            let peer = relay.devices.iter().find(|peer| peer.id == device.id);
            let is_local = local.as_deref() == Some(device.id.as_str());
            let is_trusted = !is_local && trusted.is_some_and(|trusted| trusted.contains(&device.id));
            let show_trust = !is_local && account::show_trust_button(false, peer.is_some_and(|peer| peer.enrolled), trusted, &device.id);
            // 中转里的名字是统一名称（可被改过），优先于设备自报的名字。
            let name = peer.map_or_else(|| device.name.clone(), |peer| if peer.name.is_empty() { device.name.clone() } else { peer.name.clone() });
            let can_rename = peer.is_some() && relay.enrolled;
            cards.push(self.device_card(index, device, name, is_local, main.as_deref() == Some(device.id.as_str()), peer.map(|peer| peer.online), is_trusted, show_trust, can_rename, now, cx).into_any_element());
        }
        for (offset, peer) in extra.iter().enumerate() {
            let is_trusted = !peer.is_self && trusted.is_some_and(|trusted| trusted.contains(&peer.id));
            let show_trust = account::show_trust_button(peer.is_self, peer.enrolled, trusted, &peer.id);
            cards.push(self.peer_card(ordered.len() + offset, peer, is_trusted, show_trust, relay.enrolled, cx).into_any_element());
        }
        let wide = f32::from(window.viewport_size().width) >= 700.0 + 220.0 + 24.0 + 40.0;
        if cards.len() == 1 || !wide {
            let mut list = div().flex().flex_col().gap(px(12.0));
            for item in cards {
                list = list.child(item);
            }
            section = section.child(list);
        } else {
            let mut grid = div().flex().flex_col().gap(px(12.0));
            let mut iter = cards.into_iter();
            while let Some(first) = iter.next() {
                let second = iter.next();
                grid = grid.child(
                    div()
                        .flex()
                        .flex_row()
                        .items_stretch()
                        .gap(px(12.0))
                        .child(div().flex_1().flex_basis(px(0.0)).min_w_0().flex().flex_col().child(first))
                        .child(div().flex_1().flex_basis(px(0.0)).min_w_0().flex().flex_col().children(second)),
                );
            }
            section = section.child(grid);
        }
        if account::show_add_device_hint(total) {
            section = section.child(
                div()
                    .flex()
                    .flex_row()
                    .items_start()
                    .gap(px(12.0))
                    .p(px(16.0))
                    .rounded(px(14.0))
                    .border_1()
                    .border_dashed()
                    .border_color(color(p.border_strong))
                    .child(div().flex_none().size(px(32.0)).rounded(px(8.0)).bg(color(p.surface_2)).flex().items_center().justify_center().child(icon("plus", 16.0, p.text_3)))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .min_w_0()
                            .child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).child(self.acct_text("devicesAddTitle", &[])))
                            .child(div().text_size(px(12.0)).line_height(px(19.0)).text_color(color(p.text_2)).child(self.acct_text("devicesAddBody", &[]))),
                    ),
            );
        }
        section
    }

    fn name_row(&self, group: SharedString, name: String, rename: Option<(String, String)>, chips: Vec<Div>, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut row = div().flex().flex_row().flex_wrap().items_center().gap(px(4.0)).min_w_0().child(
            div().min_w_0().max_w_full().overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(px(13.0)).line_height(px(18.2)).font_weight(FontWeight::MEDIUM).child(name),
        );
        if let Some((id, name)) = rename {
            let hover_group = group.clone();
            row = row.child(
                div()
                    .id(SharedString::from(format!("{group}-rename")))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(22.0))
                    .rounded(px(6.0))
                    .cursor_pointer()
                    .opacity(0.0)
                    .group_hover(hover_group, |button| button.opacity(1.0))
                    .hover(move |button| button.bg(color(p.hover)))
                    .child(icon("pencil", 13.0, p.text_2))
                    .on_click(cx.listener(move |this, _, window, cx| this.open_rename(id.clone(), name.clone(), window, cx))),
            );
        }
        for chip in chips {
            row = row.child(chip);
        }
        row
    }

    #[allow(clippy::too_many_arguments)]
    fn device_card(&self, index: usize, device: &Device, name: String, local: bool, main: bool, relay_online: Option<bool>, trusted: bool, show_trust: bool, can_rename: bool, now: i64, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let language = self.language;
        let online = account::is_device_online(&device.last_seen_at, now);
        let seen = format_relative(Some(&device.last_seen_at), language, crate::todos::local_offset, now);
        let group = SharedString::from(format!("settings-device-{index}"));
        let mut chips = Vec::new();
        if local {
            chips.push(tone_chip(self.acct_text("thisDevice", &[]), Tone::Accent, false, p));
        }
        if main {
            chips.push(tone_chip(self.acct_text("mainBadge", &[]), Tone::Success, false, p));
        }
        if trusted {
            chips.push(tone_chip(self.acct_text("dispatchDeviceTrusted", &[]), Tone::Success, false, p));
        }
        if let Some(online) = relay_online {
            chips.push(tone_chip(self.acct_text(if online { "dispatchDeviceOnline" } else { "dispatchDeviceOffline" }, &[]), if online { Tone::Success } else { Tone::Neutral }, true, p));
        }
        let rename = can_rename.then(|| (device.id.clone(), name.clone()));
        let dot = |on: bool| div().flex_none().size(px(6.0)).rounded_full().bg(color(if on { p.success } else { p.text_3 }));
        let mut top = div().flex().flex_row().items_start().gap(px(12.0)).min_w_0().child(device_tile(&device.kind, false, p)).child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(self.name_row(group.clone(), name, rename, chips, cx))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .line_height(px(16.0))
                        .text_color(color(p.text_2))
                        .child(dot(online))
                        .child(self.acct_text(if online { "devicesOnline" } else { "devicesOffline" }, &[]))
                        .child("·")
                        .child(seen),
                ),
        );
        if show_trust {
            top = top.child(self.trust_button(index, &device.id, &device.name, cx));
        }
        let meta = format!("{} · {} · v{}", self.acct_text(account::kind_key(&device.kind), &[]), self.acct_text(account::platform_key(&device.platform), &[]), device.app_version);
        let mut body = div().flex().flex_col().gap(px(8.0)).p(px(16.0)).size_full().child(top).child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(meta));
        if !device.capabilities.is_empty() {
            let mut caps = div().flex().flex_row().flex_wrap().gap(px(4.0));
            for cap in &device.capabilities {
                caps = caps.child(tone_chip(self.acct_text(account::capability_key(cap), &[]), Tone::Neutral, false, p));
            }
            body = body.child(caps);
        }
        let active = if account::has_recorded_activity(&device.last_active_at) {
            format!("{} {}", self.acct_text("lastActive", &[]), format_relative(Some(&device.last_active_at), language, crate::todos::local_offset, now))
        } else {
            self.acct_text("lastActiveNever", &[])
        };
        body = body.child(div().mt_auto().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(active));
        card(p).id(group.clone()).size_full().group(group).child(body)
    }

    fn peer_card(&self, index: usize, peer: &RelayPeer, trusted: bool, show_trust: bool, can_rename: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let group = SharedString::from(format!("settings-device-{index}"));
        let mut chips = Vec::new();
        if peer.is_self {
            chips.push(tone_chip(self.acct_text("thisDevice", &[]), Tone::Accent, false, p));
        }
        if trusted {
            chips.push(tone_chip(self.acct_text("dispatchDeviceTrusted", &[]), Tone::Success, false, p));
        }
        chips.push(tone_chip(self.acct_text(if peer.enrolled { "dispatchDeviceEnrolled" } else { "dispatchDeviceNotEnrolled" }, &[]), if peer.enrolled { Tone::Success } else { Tone::Neutral }, false, p));
        let rename = can_rename.then(|| (peer.id.clone(), peer.name.clone()));
        let mut top = div().flex().flex_row().items_start().gap(px(12.0)).min_w_0().child(device_tile("virtual", false, p)).child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(self.name_row(group.clone(), peer.name.clone(), rename, chips, cx))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .line_height(px(16.0))
                        .text_color(color(p.text_2))
                        .child(div().flex_none().size(px(6.0)).rounded_full().bg(color(if peer.online { p.success } else { p.text_3 })))
                        .child(self.acct_text(if peer.online { "dispatchDeviceOnline" } else { "dispatchDeviceOffline" }, &[])),
                ),
        );
        let can_hide = account::can_hide_peer(peer);
        if show_trust || can_hide {
            let mut actions = div().flex_none().flex().flex_row().flex_wrap().justify_end().gap(px(4.0));
            if show_trust {
                actions = actions.child(self.trust_button(index, &peer.id, &peer.name, cx));
            }
            if can_hide {
                let target = peer.clone();
                actions = actions.child(
                    button(SharedString::from(format!("settings-hide-{index}")), self.acct_text("devicesHideRelayPeer", &[]), Variant::Ghost, true, p).on_click(cx.listener(move |this, _, _, cx| {
                        this.account.peer_to_hide = Some(target.clone());
                        cx.notify();
                    })),
                );
            }
            top = top.child(actions);
        }
        card(p).id(group.clone()).size_full().group(group).child(div().p(px(16.0)).size_full().child(top))
    }

    fn trust_button(&self, index: usize, id: &str, name: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let busy = self.account.trusting.contains(id);
        let (id, name) = (id.to_string(), name.to_string());
        let trust = button(SharedString::from(format!("settings-trust-{index}")), self.acct_text("dispatchTrustDeviceBtn", &[]), Variant::Secondary, true, p);
        if busy { disabled(trust) } else { trust.on_click(cx.listener(move |this, _, _, cx| this.trust_device(id.clone(), name.clone(), cx))) }
    }

    pub(super) fn account_dialogs(&self, window: &Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let p = self.palette;
        let acct = &self.account;
        let mut dialogs = Vec::new();
        let entity = cx.entity();
        if let Some(confirm) = acct.confirm {
            let switch = confirm == Confirm::Switch;
            let busy = acct.busy;
            let cancel = button("settings-confirm-cancel", self.acct_text("cancel", &[]), Variant::Ghost, false, p);
            let cancel = if busy {
                disabled(cancel)
            } else {
                cancel.on_click(cx.listener(|this, _, _, cx| {
                    this.account.confirm = None;
                    cx.notify();
                }))
            };
            let ok = button("settings-confirm-ok", self.acct_text(if switch { "switchGoogle" } else { "signOutGoogle" }, &[]), Variant::Primary, false, p);
            let ok = if busy { disabled(ok) } else { ok.on_click(cx.listener(move |this, _, _, cx| this.google_confirmed(confirm, cx))) };
            let dismiss = entity.clone();
            dialogs.push(
                ui::modal(
                    "settings-confirm",
                    window,
                    p,
                    DialogParts {
                        title: self.acct_text(if switch { "switchTitle" } else { "signOutTitle" }, &[]).into(),
                        description: Some(self.acct_text(if switch { "switchBody" } else { "signOutBody" }, &[]).into()),
                        body: None,
                        footer: div().child(cancel).child(ok),
                        wide: false,
                    },
                    move |_, cx| {
                        dismiss.update(cx, |this, cx| {
                            if !this.account.busy {
                                this.account.confirm = None;
                                cx.notify();
                            }
                        })
                    },
                )
                .into_any_element(),
            );
        }
        if let Some(peer) = &acct.peer_to_hide {
            let hiding = acct.hiding;
            let cancel = button("settings-hide-cancel", self.acct_text("cancel", &[]), Variant::Ghost, false, p);
            let cancel = if hiding {
                disabled(cancel)
            } else {
                cancel.on_click(cx.listener(|this, _, _, cx| {
                    this.account.peer_to_hide = None;
                    cx.notify();
                }))
            };
            let ok = button("settings-hide-ok", self.acct_text("devicesHideRelayPeer", &[]), Variant::Primary, false, p);
            let ok = if hiding { disabled(ok) } else { ok.on_click(cx.listener(|this, _, _, cx| this.hide_peer(cx))) };
            let dismiss = entity.clone();
            dialogs.push(
                ui::modal(
                    "settings-hide",
                    window,
                    p,
                    DialogParts {
                        title: self.acct_text("devicesHideRelayPeerTitle", &[("name", &peer.name)]).into(),
                        description: Some(self.acct_text("devicesHideRelayPeerDescription", &[]).into()),
                        body: None,
                        footer: div().child(cancel).child(ok),
                        wide: false,
                    },
                    move |_, cx| {
                        dismiss.update(cx, |this, cx| {
                            if !this.account.hiding {
                                this.account.peer_to_hide = None;
                                cx.notify();
                            }
                        })
                    },
                )
                .into_any_element(),
            );
        }
        if let Some(rename) = &acct.rename {
            let busy = acct.renaming;
            let focused = rename.input.read(cx).focus_handle(cx).is_focused(window);
            let empty = account::clean_device_name(&rename.input.read(cx).value()).is_empty();
            let cancel = button("settings-rename-cancel", self.acct_text("cancel", &[]), Variant::Ghost, false, p);
            let cancel = if busy {
                disabled(cancel)
            } else {
                cancel.on_click(cx.listener(|this, _, _, cx| {
                    this.account.rename = None;
                    cx.notify();
                }))
            };
            let save = button("settings-rename-save", self.acct_text("deviceRenameSave", &[]), Variant::Primary, false, p);
            let save = if busy || empty { disabled(save) } else { save.on_click(cx.listener(|this, _, _, cx| this.submit_rename(cx))) };
            let body = div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(field_label(self.acct_text("deviceRenameLabel", &[]), p))
                .child(field(focused, false, p).child(Input::new(&rename.input).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(busy)))
                .into_any_element();
            let dismiss = entity.clone();
            dialogs.push(
                ui::modal(
                    "settings-rename",
                    window,
                    p,
                    DialogParts {
                        title: self.acct_text("deviceRenameTitle", &[("name", &rename.name)]).into(),
                        description: Some(self.acct_text("deviceRenameDescription", &[]).into()),
                        body: Some(body),
                        footer: div().child(cancel).child(save),
                        wide: false,
                    },
                    move |_, cx| {
                        dismiss.update(cx, |this, cx| {
                            if !this.account.renaming {
                                this.account.rename = None;
                                cx.notify();
                            }
                        })
                    },
                )
                .into_any_element(),
            );
        }
        dialogs
    }

    /// 切走或关闭设置页时收起弹框和菜单。
    pub(super) fn close_account_popups(&mut self) {
        self.account.role_menu = false;
        self.account.confirm = None;
        self.account.peer_to_hide = None;
        self.account.rename = None;
    }

    pub(super) fn on_account(&self) -> bool {
        self.section == Section::Account
    }
}

impl AccountState {
    /// 还有保存角色的请求没回来。
    fn busy_roles(&self) -> bool {
        self.roles_pending > 0
    }
}
