//! 设置页的草稿、保存条和离开确认（网页 `use-draft.ts`、`save-bar.tsx`、`use-leave-guard.ts`、`settings.tsx`）。
//! 草稿是配置和角色的副本；改动先改草稿，点保存才写回 daemon。规则在 `logic.rs`。

use std::collections::HashSet;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::logic::{self, Section};
use super::view::Settings;
use crate::deck::ui::{self, DialogParts, Variant, button, color, icon};
use crate::todos::widgets::disabled;

/// 草稿里文本框对应的字段。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TextField {
    Model,
    BaseUrl,
    /// 话题的活跃上限（配置）。
    Limit,
    /// 每日沉淀时间（角色）。
    Time,
}

pub(super) struct DraftState {
    pub config: Option<Value>,
    pub roles: Option<Value>,
    /// 上次保存的角色（配置的已保存值是 `Settings::config`）。
    pub saved_roles: Option<Value>,
    /// 用户改过草稿：之后轮询到新配置时只更新 `ui`，不覆盖草稿。
    pub touched: bool,
    /// 草稿被整体换过（读到、撤销、保存后），文本框要重新填。
    pub inputs_stale: bool,
    pub model_input: Entity<InputState>,
    pub base_input: Entity<InputState>,
    pub key_input: Entity<InputState>,
    pub limit_input: Entity<InputState>,
    pub time_input: Entity<InputState>,
    pub replacing_key: bool,
    /// 本次运行里保存过或测试通过的密钥所属来源（和网页一样，启动时不知道哪些已保存）。
    pub stored_keys: HashSet<String>,
    pub busy: bool,
    pub error: Option<String>,
    pub pending_leave: Option<String>,
    /// 确认放弃后放行下一次导航。
    pub allow_next: bool,
    /// 密钥输入框要清空（要有窗口，由定时器处理）。
    pub clear_key_pending: bool,
}

impl Settings {
    pub(super) fn build_draft(window: &mut Window, cx: &mut Context<Self>) -> DraftState {
        let model_input = cx.new(|cx| InputState::new(window, cx));
        let base_input = cx.new(|cx| InputState::new(window, cx).placeholder("https://"));
        let key_input = cx.new(|cx| InputState::new(window, cx).masked(true));
        let limit_input = cx.new(|cx| InputState::new(window, cx));
        let time_input = cx.new(|cx| InputState::new(window, cx).placeholder("HH:mm"));
        let inputs = [
            (&model_input, Some(TextField::Model)),
            (&base_input, Some(TextField::BaseUrl)),
            (&key_input, None),
            (&limit_input, Some(TextField::Limit)),
            (&time_input, Some(TextField::Time)),
        ];
        for (input, field) in inputs {
            cx.subscribe_in(input, window, move |this, input, event: &InputEvent, _window, cx| {
                if let InputEvent::Change = event {
                    let value = input.read(cx).value().to_string();
                    match field {
                        Some(field) => this.edit_text(field, value, cx),
                        None => {
                            // 敲了密钥就算改过草稿（只看有没有内容，值不进日志）。
                            this.draft.touched = true;
                            this.draft.error = None;
                        }
                    }
                }
                if let InputEvent::PressEnter { .. } = event {
                    this.save(cx);
                }
                cx.notify();
            })
            .detach();
        }
        DraftState {
            config: None,
            roles: None,
            saved_roles: None,
            touched: false,
            inputs_stale: false,
            model_input,
            base_input,
            key_input,
            limit_input,
            time_input,
            replacing_key: false,
            stored_keys: HashSet::new(),
            busy: false,
            error: None,
            pending_leave: None,
            allow_next: false,
            clear_key_pending: false,
        }
    }

    // ---- 草稿读写 ----

    pub(super) fn draft_str(&self, pointer: &str) -> String {
        self.draft.config.as_ref().and_then(|config| config.pointer(pointer)).and_then(Value::as_str).unwrap_or("").to_string()
    }

    pub(super) fn draft_provider(&self) -> String {
        self.draft_str("/llm/provider")
    }

    fn edit_text(&mut self, field: TextField, value: String, cx: &mut Context<Self>) {
        let current = match field {
            TextField::Model => self.draft_str("/llm/model"),
            TextField::BaseUrl => self.draft_str("/llm/baseUrl"),
            TextField::Limit => logic::number_text(self.draft.config.as_ref().and_then(|config| config.pointer("/topics/activeLimit"))),
            TextField::Time => self.draft.roles.as_ref().and_then(|roles| roles.pointer("/consolidation/time")).and_then(Value::as_str).unwrap_or("").to_string(),
        };
        // 程序填入的值（同步草稿）和草稿一致，不算用户改动。
        if current == value {
            return;
        }
        match field {
            TextField::Model => self.edit_llm("model", Value::String(value), cx),
            TextField::BaseUrl => self.edit_llm("baseUrl", Value::String(value), cx),
            TextField::Limit => self.edit_config(&["topics", "activeLimit"], logic::number_value(&value), cx),
            TextField::Time => self.edit_roles(&["consolidation", "time"], Value::String(value), cx),
        }
    }

    pub(super) fn edit_llm(&mut self, key: &str, value: Value, cx: &mut Context<Self>) {
        let Some(config) = self.draft.config.as_mut() else { return };
        config["llm"][key] = value;
        self.draft.touched = true;
        self.draft.error = None;
        cx.notify();
    }

    /// 改草稿配置里 `path` 指的字段（路径上缺的对象会补上）。
    pub(super) fn edit_config(&mut self, path: &[&str], value: Value, cx: &mut Context<Self>) {
        let Some(config) = self.draft.config.as_mut() else { return };
        set_path(config, path, value);
        self.draft.touched = true;
        self.draft.error = None;
        cx.notify();
    }

    /// 改草稿角色里 `path` 指的字段。
    pub(super) fn edit_roles(&mut self, path: &[&str], value: Value, cx: &mut Context<Self>) {
        let Some(roles) = self.draft.roles.as_mut() else { return };
        set_path(roles, path, value);
        self.draft.touched = true;
        self.draft.error = None;
        cx.notify();
    }

    pub(super) fn is_dirty(&self, cx: &App) -> bool {
        let (Some(draft), Some(saved), Some(roles), Some(saved_roles)) = (&self.draft.config, &self.config, &self.draft.roles, &self.draft.saved_roles) else {
            return false;
        };
        logic::is_dirty(draft, saved, roles, saved_roles, &self.draft.key_input.read(cx).value())
    }

    pub(super) fn issues(&self) -> Vec<&'static str> {
        match (&self.draft.config, &self.draft.roles) {
            (Some(config), Some(roles)) => logic::validate(config, roles),
            _ => Vec::new(),
        }
    }

    /// 读到已保存的配置和角色：没改过草稿就整体换成它；改过就只更新界面设置。
    pub(super) fn adopt_saved(&mut self, config: &Value, roles: Option<Value>) {
        if let Some(roles) = roles {
            self.draft.saved_roles = Some(roles);
        }
        if self.draft.config.is_none() || !self.draft.touched {
            if self.draft.config.as_ref() != Some(config) {
                self.draft.config = Some(config.clone());
                self.draft.inputs_stale = true;
            }
            if self.draft.roles != self.draft.saved_roles {
                self.draft.roles = self.draft.saved_roles.clone();
                self.draft.inputs_stale = true;
            }
        } else {
            if self.draft.roles.is_none() {
                self.draft.roles = self.draft.saved_roles.clone();
                self.draft.inputs_stale = true;
            }
            // 改过草稿：只更新界面设置，别的字段保留用户的改动。
            if let (Some(draft), Some(ui)) = (self.draft.config.as_mut(), config.get("ui")) {
                draft["ui"] = ui.clone();
            }
        }
    }

    /// 把草稿里的值填进文本框（要有窗口，由定时器调用）。
    pub(super) fn sync_inputs(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.draft.clear_key_pending {
            self.draft.clear_key_pending = false;
            self.clear_key(window, cx);
        }
        if !self.draft.inputs_stale || self.draft.config.is_none() {
            return;
        }
        self.draft.inputs_stale = false;
        let (model, base) = (self.draft_str("/llm/model"), self.draft_str("/llm/baseUrl"));
        let limit = logic::number_text(self.draft.config.as_ref().and_then(|config| config.pointer("/topics/activeLimit")));
        let time = self.draft.roles.as_ref().and_then(|roles| roles.pointer("/consolidation/time")).and_then(Value::as_str).unwrap_or("").to_string();
        for (input, value) in [(&self.draft.limit_input, limit), (&self.draft.time_input, time)] {
            input.update(cx, |input, cx| {
                if input.value() != value.as_str() {
                    input.set_value(value.clone(), window, cx);
                }
            });
        }
        self.draft.model_input.update(cx, |input, cx| {
            if input.value() != model.as_str() {
                input.set_value(model.clone(), window, cx);
            }
        });
        self.draft.base_input.update(cx, |input, cx| {
            if input.value() != base.as_str() {
                input.set_value(base.clone(), window, cx);
            }
        });
        cx.notify();
    }

    pub(super) fn clear_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.draft.key_input.update(cx, |input, cx| input.set_value("", window, cx));
    }

    // ---- 撤销改动、保存 ----

    pub(super) fn revert(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.draft.config = self.config.clone();
        self.draft.roles = self.draft.saved_roles.clone();
        self.draft.replacing_key = false;
        self.draft.error = None;
        self.draft.touched = false;
        self.draft.inputs_stale = true;
        self.clear_key(window, cx);
        self.sync_inputs(window, cx);
        cx.notify();
    }

    pub(super) fn save(&mut self, cx: &mut Context<Self>) {
        if self.draft.busy || !self.is_dirty(cx) {
            return;
        }
        let (Some(draft), Some(saved), Some(roles)) = (self.draft.config.clone(), self.config.clone(), self.draft.roles.clone()) else { return };
        if !self.issues().is_empty() {
            self.draft.error = Some(self.text("fieldError"));
            cx.notify();
            return;
        }
        let secret = self.draft.key_input.read(cx).value().to_string();
        let body = logic::config_save_body(&saved, &draft);
        self.draft.busy = true;
        self.draft.error = None;
        let client = self.endpoint.client();
        let failed = self.text("actionFailed");
        let work = cx.background_executor().spawn(async move {
            let config = client.send_json("PUT", "/api/config", &body)?;
            let roles = client.send_json("PUT", "/api/roles", &roles)?;
            let key = match logic::llm_key_payload(config.pointer("/llm/provider").and_then(Value::as_str).unwrap_or(""), &secret) {
                Some((provider, api_key)) => {
                    client.send_json("PUT", "/api/secrets/llm", &json!({ "provider": provider, "apiKey": api_key }))?;
                    Some(provider)
                }
                None => None,
            };
            Ok::<_, String>((config, roles, key))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.draft.busy = false;
                match result {
                    Ok((config, roles, key)) => {
                        this.config = Some(config.clone());
                        this.draft.config = Some(config);
                        this.draft.saved_roles = Some(roles.clone());
                        this.draft.roles = Some(roles);
                        this.draft.touched = false;
                        this.draft.inputs_stale = true;
                        if let Some(provider) = key {
                            this.draft.stored_keys.insert(provider);
                            this.draft.replacing_key = false;
                            this.draft.clear_key_pending = true;
                        }
                        let saved = this.text("settingsSaved");
                        this.show_toast(saved, false, cx);
                        if let Some(path) = this.draft.pending_leave.take() {
                            this.leave(path, cx);
                        }
                    }
                    Err(message) => this.draft.error = Some(if message.trim().is_empty() { failed } else { message }),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 离开确认 ----

    /// 外壳要换页面：有没保存的改动且分区变了就先问（返回 true 表示拦下，由确认框决定）。
    pub fn guard_leave(&mut self, from: &str, to: &str, cx: &mut Context<Self>) -> bool {
        if self.draft.allow_next {
            self.draft.allow_next = false;
            return false;
        }
        if logic::should_confirm_leave(self.is_dirty(cx), from, to) {
            self.draft.pending_leave = Some(to.to_string());
            cx.notify();
            return true;
        }
        false
    }

    /// 放弃改动并去目标页面。
    pub(super) fn leave(&mut self, path: String, cx: &mut Context<Self>) {
        self.draft.allow_next = true;
        self.draft.config = self.config.clone();
        self.draft.roles = self.draft.saved_roles.clone();
        self.draft.touched = false;
        self.draft.inputs_stale = true;
        self.draft.replacing_key = false;
        self.draft.clear_key_pending = true;
        cx.emit(super::view::SettingsEvent::Navigate(path));
    }

    // ---- 画面 ----

    /// 浮在内容区底部的保存条（`.settings-save`），宽度和内容列对齐。
    pub(super) fn save_bar(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        if !self.is_dirty(cx) {
            return None;
        }
        let busy = self.draft.busy;
        let left = 20.0 + super::render::NAV_WIDTH + 24.0;
        let width = f32::from(window.viewport_size().width) - left - 20.0;
        let revert = button("settings-revert", self.text("settingsRevert"), Variant::Ghost, true, p);
        let revert = if busy { disabled(revert) } else { revert.on_click(cx.listener(|this, _, window, cx| this.revert(window, cx))) };
        let kbd = div()
            .px(px(5.0))
            .h(px(16.0))
            .flex()
            .items_center()
            .rounded(px(4.0))
            .border_1()
            .border_color(color(0xffffff52))
            .bg(color(0xffffff29))
            .text_size(px(10.0))
            .child("⌘S");
        let save_button = button("settings-save", self.text("settingsSave"), Variant::Primary, true, p).child(kbd);
        let save_button = if busy { disabled(save_button) } else { save_button.on_click(cx.listener(|this, _, _, cx| this.save(cx))) };
        let mut bar = div()
            .absolute()
            .bottom(px(16.0))
            .left(px(left))
            .w(px(width))
            .occlude()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .py(px(12.0))
            .pl(px(16.0))
            .pr(px(12.0))
            .rounded(px(12.0))
            .border_1()
            .border_color(color(p.border_strong))
            .bg(color(p.surface))
            .shadow(vec![BoxShadow { color: color(p.shadow_pop).into(), offset: point(px(0.0), px(10.0)), blur_radius: px(30.0), spread_radius: px(0.0), inset: false }])
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(12.0))
                    .child(div().flex_1().min_w_0().flex().flex_row().items_center().gap(px(8.0)).text_size(px(12.0)).font_weight(FontWeight::MEDIUM).child(icon("info", 16.0, p.accent)).child(self.text("settingsDirty")))
                    .child(div().flex_none().flex().flex_row().items_center().gap(px(8.0)).child(revert).child(save_button)),
            );
        if let Some(error) = &self.draft.error {
            bar = bar.child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.danger_text)).child(error.clone()));
        }
        Some(bar)
    }

    pub(super) fn discard_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let p = self.palette;
        self.draft.pending_leave.as_ref()?;
        let stay = button("settings-stay", self.text("settingsStay"), Variant::Ghost, false, p).on_click(cx.listener(|this, _, _, cx| {
            this.draft.pending_leave = None;
            cx.notify();
        }));
        let discard = button("settings-discard", self.text("settingsDiscard"), Variant::Primary, false, p).on_click(cx.listener(|this, _, _, cx| {
            if let Some(path) = this.draft.pending_leave.take() {
                this.leave(path, cx);
            }
        }));
        let entity = cx.entity();
        Some(
            ui::modal(
                "settings-discard-dialog",
                window,
                p,
                DialogParts { title: self.text("settingsDiscardTitle").into(), description: Some(self.text("settingsDiscardBody").into()), body: None, footer: div().child(stay).child(discard), wide: false },
                move |_, cx| {
                    entity.update(cx, |this, cx| {
                        this.draft.pending_leave = None;
                        cx.notify();
                    })
                },
            )
            .into_any_element(),
        )
    }

    /// 分区是否有可编辑的草稿（模型、采集与记忆）。
    pub(super) fn section_has_draft(section: Section) -> bool {
        matches!(section, Section::Model | Section::Capture | Section::Integrations)
    }
}

/// 把 `value` 写到 `root` 的 `path` 处，路径上不是对象的地方换成空对象。
fn set_path(root: &mut Value, path: &[&str], value: Value) {
    let mut node = root;
    for key in path {
        if !node.is_object() {
            *node = json!({});
        }
        node = &mut node[*key];
    }
    *node = value;
}
