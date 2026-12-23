//! 「画像」分区（网页 `portrait.tsx` 和 `portrait/`）：数字分身文档、层切换、目录、文件信息、
//! 编码建议、待确认的探针、纠正和历史版本。文档解析见 `crate::markdown`，规则见 `portrait.rs`。

use std::collections::HashSet;
use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::logic::Section;
use super::model_view::{chip, now_ms};
use super::portrait as rules;
use super::view::Settings;
use crate::deck::encode_query;
use crate::deck::ui::{Variant, button, button_with_icon, color, field, icon};
use crate::markdown::{self, Block, TocItem};
use crate::todos::widgets::{Tone, banner, disabled, segmented};

/// 侧栏宽度（网页 `minmax(200px, 260px)`，设置页里取上限）。
const SIDE_WIDTH: f32 = 260.0;
#[derive(Clone, Copy, PartialEq, Eq)]
enum ChipTone {
    Neutral,
    Warn,
    Success,
}

const DEFAULT_VARIANTS: [&str; 3] = ["full", "coding", "projects"];

pub(super) struct PortraitState {
    pub loaded: bool,
    pub variant: Option<String>,
    pub body: Option<Value>,
    pub loaded_for: Option<String>,
    pub snapshots: Vec<Value>,
    pub error: Option<String>,
    pub loading: bool,
    sequence: u64,
    pub proposals: Vec<Value>,
    pub proposals_error: Option<String>,
    pub proposal_busy: Option<String>,
    pub editing: Option<String>,
    pub edit_input: Entity<TextareaState>,
    pub probes: Vec<Value>,
    pub probes_error: Option<String>,
    pub probe_busy: Option<(String, &'static str)>,
    /// 点了「全部丢弃」、等第二次确认。
    pub probe_confirm_all: bool,
    /// 上次保真评测的明细（`/api/portrait/eval` 的 report），没有时为 None。
    pub eval: Option<Value>,
    pub eval_error: Option<String>,
    pub eval_busy: Option<(String, &'static str)>,
    pub corrections: Vec<Value>,
    pub corrections_error: Option<String>,
    pub form_open: bool,
    pub section_input: Entity<InputState>,
    pub text_input: Entity<TextareaState>,
    pub saving: bool,
    pub expanded: HashSet<String>,
    pub main_scroll: ScrollHandle,
    pub side_scroll: ScrollHandle,
    /// 要清空的输入框（要有窗口，由定时器处理）。
    pub clear_form: bool,
    /// 切层后文档回到顶部。
    pub reset_scroll: bool,
    /// 上次画目录高亮时文档顶部的块；滚动后和它不同就重画。
    pub last_top: usize,
    /// 正在整层编辑文档（同网页 `portrait/editor.tsx`）。
    pub doc_editing: bool,
    pub doc_input: Entity<TextareaState>,
    /// 进入编辑时的全文；保存时一起发出，daemon 据此发现期间别处的更新。
    pub doc_base: String,
    pub doc_saving: bool,
}

/// 侧栏里各自读取的列表。
#[derive(Clone, Copy)]
enum ListKind {
    Proposals,
    Probes,
    Corrections,
}

impl ListKind {
    fn key(self) -> &'static str {
        match self {
            Self::Proposals => "proposals",
            Self::Probes => "probes",
            Self::Corrections => "corrections",
        }
    }

    fn set(self, state: &mut PortraitState, (items, error): (Vec<Value>, Option<String>)) {
        let (list, slot) = match self {
            Self::Proposals => (&mut state.proposals, &mut state.proposals_error),
            Self::Probes => (&mut state.probes, &mut state.probes_error),
            Self::Corrections => (&mut state.corrections, &mut state.corrections_error),
        };
        *list = items;
        *slot = error;
    }
}

impl Settings {
    pub(super) fn build_portrait(window: &mut Window, cx: &mut Context<Self>) -> PortraitState {
        let edit_input = cx.new(|cx| TextareaState::new(window, cx).rows(3));
        let section_input = cx.new(|cx| InputState::new(window, cx));
        let text_input = cx.new(|cx| TextareaState::new(window, cx).rows(4));
        let doc_input = cx.new(|cx| TextareaState::new(window, cx).rows(30));
        cx.subscribe_in(&section_input, window, |_, _, event: &InputEvent, _, cx| {
            if let InputEvent::Change = event {
                cx.notify();
            }
        })
        .detach();
        for input in [&edit_input, &text_input, &doc_input] {
            cx.subscribe_in(input, window, |_, _, event: &InputEvent, _, cx| {
                if let InputEvent::Change = event {
                    cx.notify();
                }
            })
            .detach();
        }
        PortraitState {
            loaded: false,
            variant: None,
            body: None,
            loaded_for: None,
            snapshots: Vec::new(),
            error: None,
            loading: false,
            sequence: 0,
            proposals: Vec::new(),
            proposals_error: None,
            proposal_busy: None,
            editing: None,
            edit_input,
            probes: Vec::new(),
            probes_error: None,
            probe_busy: None,
            probe_confirm_all: false,
            eval: None,
            eval_error: None,
            eval_busy: None,
            corrections: Vec::new(),
            corrections_error: None,
            form_open: false,
            section_input,
            text_input,
            saving: false,
            expanded: HashSet::new(),
            main_scroll: ScrollHandle::new(),
            side_scroll: ScrollHandle::new(),
            clear_form: false,
            reset_scroll: false,
            last_top: 0,
            doc_editing: false,
            doc_input,
            doc_base: String::new(),
            doc_saving: false,
        }
    }

    pub(super) fn on_portrait(&self) -> bool {
        self.section == Section::Portrait
    }

    /// 配置里的层（缺省是全量、编码、项目）。
    fn portrait_variants(&self) -> Vec<String> {
        let from = |config: &Value| {
            config.pointer("/portrait/variants").and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string)).collect::<Vec<_>>())
        };
        let ids = self.config.as_ref().and_then(from).filter(|ids| !ids.is_empty());
        ids.unwrap_or_else(|| DEFAULT_VARIANTS.iter().map(|id| id.to_string()).collect())
    }

    fn current_variant(&self) -> String {
        let variants = self.portrait_variants();
        match &self.portrait.variant {
            Some(variant) if variants.contains(variant) => variant.clone(),
            _ => variants.first().cloned().unwrap_or_else(|| "full".into()),
        }
    }

    /// 清掉纠正表单、编辑框（要有窗口，由定时器调用）。
    pub(super) fn drain_portrait_clears(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if std::mem::take(&mut self.portrait.clear_form) {
            self.portrait.section_input.update(cx, |input, cx| input.set_value("", window, cx));
            self.portrait.text_input.update(cx, |input, cx| input.set_value("", window, cx));
        }
        if std::mem::take(&mut self.portrait.reset_scroll) {
            self.portrait.main_scroll.set_offset(point(px(0.0), px(0.0)));
            self.portrait.side_scroll.set_offset(point(px(0.0), px(0.0)));
        }
    }

    /// 文档滚动后目录高亮要跟着变；滚轮不会通知视图，由定时器发现后重画。
    pub(super) fn sync_portrait_scroll(&mut self, cx: &mut Context<Self>) {
        if !self.on_portrait() {
            return;
        }
        // 先读到的层和现在该显示的层对不上（比如读的时候配置还没到，后来配置里的层变了），重读一次，
        // 免得页面一直空着。
        let state = &self.portrait;
        if state.loaded && !state.loading && state.error.is_none() && state.loaded_for.as_deref() != Some(self.current_variant().as_str()) {
            self.load_portrait(cx);
            return;
        }
        let top = self.portrait.main_scroll.top_item();
        if top != self.portrait.last_top {
            self.portrait.last_top = top;
            cx.notify();
        }
    }

    // ---- 读取 ----

    pub(super) fn load_portrait(&mut self, cx: &mut Context<Self>) {
        self.portrait.loaded = true;
        self.portrait.loading = true;
        self.portrait.error = None;
        self.portrait.sequence += 1;
        let mine = self.portrait.sequence;
        let variant = self.current_variant();
        let wait = Duration::from_secs(15);
        let want = variant.clone();
        // 文档只等正文和历史版本两个接口（同网页 `portrait.tsx`）；纠正、编码提案、探针各读各的，
        // 回来一个填一个侧栏块。探针要从云盘读，常常要好几秒，不能拖住文档。
        if self.portrait.loaded_for.as_deref() != Some(variant.as_str()) {
            self.portrait.proposals.clear();
            self.portrait.probes.clear();
            self.portrait.corrections.clear();
            self.portrait.eval = None;
            self.portrait.eval_error = None;
        }
        let executor = cx.background_executor().clone();
        let read = |path: String| {
            let client = self.endpoint.client();
            executor.spawn(async move { client.read_json(&path, wait) })
        };
        let portrait = read(format!("/api/portrait?variant={}", encode_query(&want)));
        let snapshots = read("/api/portrait/snapshots".into());
        cx.spawn(async move |this, cx| {
            let (portrait, snapshots) = (portrait.await, snapshots.await);
            let _ = this.update(cx, |this, cx| {
                if mine != this.portrait.sequence {
                    return;
                }
                let load_failed = this.text("loadFailed");
                let state = &mut this.portrait;
                state.loading = false;
                match (portrait, snapshots) {
                    (Ok(body), Ok(list)) => {
                        state.body = Some(body);
                        state.snapshots = list.get("snapshots").and_then(Value::as_array).cloned().unwrap_or_default();
                        state.loaded_for = Some(variant.clone());
                    }
                    (Err(message), _) | (_, Err(message)) => {
                        state.body = None;
                        state.loaded_for = None;
                        state.error = Some(if message.trim().is_empty() { load_failed } else { message });
                    }
                }
                cx.notify();
            });
        })
        .detach();
        let lists: [(ListKind, Option<String>); 3] = [
            (ListKind::Proposals, (want == "coding").then(|| "/api/portrait/proposals".to_string())),
            (ListKind::Probes, (want == "full" || want == "coding").then(|| "/api/portrait/probes".to_string())),
            (ListKind::Corrections, Some(format!("/api/portrait/corrections?variant={}", encode_query(&want)))),
        ];
        if want == "full" || want == "coding" {
            let task = read("/api/portrait/eval".into());
            cx.spawn(async move |this, cx| {
                let result = task.await;
                let _ = this.update(cx, |this, cx| {
                    if mine != this.portrait.sequence {
                        return;
                    }
                    let load_failed = this.text("loadFailed");
                    match result {
                        Ok(body) => {
                            this.portrait.eval = body.get("report").filter(|report| report.is_object()).cloned();
                            this.portrait.eval_error = None;
                        }
                        Err(message) => {
                            this.portrait.eval = None;
                            this.portrait.eval_error = Some(if message.trim().is_empty() { load_failed } else { message });
                        }
                    }
                    cx.notify();
                });
            })
            .detach();
        } else {
            self.portrait.eval = None;
            self.portrait.eval_error = None;
        }
        for (kind, path) in lists {
            let Some(path) = path else {
                kind.set(&mut self.portrait, (Vec::new(), None));
                continue;
            };
            let task = read(path);
            cx.spawn(async move |this, cx| {
                let result = task.await;
                let _ = this.update(cx, |this, cx| {
                    if mine != this.portrait.sequence {
                        return;
                    }
                    let load_failed = this.text("loadFailed");
                    let value = match result {
                        Ok(body) => (body.get(kind.key()).and_then(Value::as_array).cloned().unwrap_or_default(), None),
                        Err(message) => (Vec::new(), Some(if message.trim().is_empty() { load_failed } else { message })),
                    };
                    kind.set(&mut this.portrait, value);
                    cx.notify();
                });
            })
            .detach();
        }
        cx.notify();
    }

    fn pick_variant(&mut self, variant: String, cx: &mut Context<Self>) {
        if self.current_variant() == variant {
            return;
        }
        if self.portrait.doc_editing && self.doc_dirty(cx) {
            let message = self.text("portraitEditLeave");
            self.show_toast(message, true, cx);
            return;
        }
        self.portrait.doc_editing = false;
        self.portrait.variant = Some(variant);
        self.portrait.form_open = false;
        self.portrait.editing = None;
        self.portrait.expanded.clear();
        self.portrait.clear_form = true;
        self.portrait.reset_scroll = true;
        self.load_portrait(cx);
    }

    // ---- 操作 ----

    fn doc_dirty(&self, cx: &App) -> bool {
        self.portrait.doc_input.read(cx).value().as_ref() != self.portrait.doc_base.as_str()
    }

    fn start_doc_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let content = self.portrait.body.as_ref().and_then(|body| body.get("content")).and_then(Value::as_str).unwrap_or("").to_string();
        self.portrait.doc_base = content.clone();
        self.portrait.doc_input.update(cx, |input, cx| input.set_value(content, window, cx));
        self.portrait.doc_editing = true;
        cx.notify();
    }

    /// 整层写回：daemon 写 Google Drive、升 patch 版本并刷新本机；其他设备下次同步时拉取。
    fn save_doc_edit(&mut self, cx: &mut Context<Self>) {
        if self.portrait.doc_saving {
            return;
        }
        let content = self.portrait.doc_input.read(cx).value().to_string();
        if content == self.portrait.doc_base {
            self.portrait.doc_editing = false;
            let message = self.text("portraitEditUnchanged");
            self.show_toast(message, false, cx);
            cx.notify();
            return;
        }
        let body = json!({ "variant": self.current_variant(), "content": content, "base": self.portrait.doc_base });
        self.portrait.doc_saving = true;
        self.call("PUT", "/api/portrait", body, Duration::from_secs(60), cx, |this, result, cx| {
            this.portrait.doc_saving = false;
            match result {
                Ok(response) => {
                    this.portrait.doc_editing = false;
                    let message = match response.get("version").and_then(Value::as_str) {
                        Some(version) => super::t(this.language, "portraitEditSaved", &[("version", version)]),
                        None => this.text("portraitEditUnchanged"),
                    };
                    if let Some(portrait) = response.get("portrait") {
                        this.portrait.body = Some(portrait.clone());
                    }
                    this.show_toast(message, false, cx);
                    this.load_portrait(cx);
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

    fn copy_text(&mut self, text: String, toast_key: &'static str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        let message = self.text(toast_key);
        self.show_toast(message, false, cx);
    }

    fn review_proposal(&mut self, id: String, approve: bool, cx: &mut Context<Self>) {
        if self.portrait.proposal_busy.is_some() {
            return;
        }
        let editing = self.portrait.editing.as_deref() == Some(id.as_str());
        let edited = self.portrait.edit_input.read(cx).value().to_string();
        let mut body = json!({ "id": id, "action": if approve { "approve" } else { "reject" } });
        if approve && editing {
            if !rules::proposal_line_ok(&edited) {
                return;
            }
            body["editedLine"] = json!(edited.trim());
        }
        self.portrait.proposal_busy = Some(id);
        self.call("POST", "/api/portrait/proposals", body, Duration::from_secs(60), cx, move |this, result, cx| {
            this.portrait.proposal_busy = None;
            match result {
                Ok(response) => {
                    this.portrait.proposals = response.get("proposals").and_then(Value::as_array).cloned().unwrap_or_default();
                    if editing {
                        this.portrait.editing = None;
                    }
                    let message = this.text(if approve { "proposalApproved" } else { "proposalRejected" });
                    this.show_toast(message, false, cx);
                    if approve {
                        this.load_portrait(cx);
                    }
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

    fn review_probe(&mut self, id: String, keep: bool, cx: &mut Context<Self>) {
        if self.portrait.probe_busy.is_some() {
            return;
        }
        let action: &'static str = if keep { "keep" } else { "drop" };
        self.portrait.probe_busy = Some((id.clone(), action));
        self.call("POST", "/api/portrait/probes", json!({ "id": id, "action": action }), Duration::from_secs(30), cx, move |this, result, cx| {
            this.portrait.probe_busy = None;
            match result {
                Ok(response) => {
                    this.portrait.probes = response.get("probes").and_then(Value::as_array).cloned().unwrap_or_default();
                    let message = this.text(if keep { "probeKept" } else { "probeDropped" });
                    this.show_toast(message, false, cx);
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

    /// 上次评测答错的题：adopt 把人格修正建议记成分身修正，drop 把题移出题库。
    fn eval_action(&mut self, id: String, action: &'static str, cx: &mut Context<Self>) {
        if self.portrait.eval_busy.is_some() {
            return;
        }
        self.portrait.eval_busy = Some((id.clone(), action));
        self.call("POST", "/api/portrait/eval", json!({ "id": id, "action": action }), Duration::from_secs(30), cx, move |this, result, cx| {
            this.portrait.eval_busy = None;
            match result {
                Ok(response) => {
                    this.portrait.eval = response.get("report").filter(|report| report.is_object()).cloned();
                    let message = this.text(if action == "adopt" { "probeEvalAdoptedToast" } else { "probeEvalDroppedToast" });
                    this.show_toast(message, false, cx);
                    if action == "adopt" {
                        // 采纳会多出一条待合入的修正，侧栏的修正列表要跟着刷新。
                        this.load_portrait(cx);
                    }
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

    /// 一次丢弃当前列出的全部待审题；只发列表里的题号，期间新出的题不受影响。
    fn drop_all_probes(&mut self, cx: &mut Context<Self>) {
        if self.portrait.probe_busy.is_some() {
            return;
        }
        let ids: Vec<String> = self.portrait.probes.iter().filter_map(|probe| probe.get("id").and_then(Value::as_str)).map(str::to_string).collect();
        if ids.is_empty() {
            return;
        }
        let count = ids.len().to_string();
        self.portrait.probe_busy = Some(("*".to_string(), "drop"));
        self.call("POST", "/api/portrait/probes", json!({ "ids": ids, "action": "drop" }), Duration::from_secs(30), cx, move |this, result, cx| {
            this.portrait.probe_busy = None;
            this.portrait.probe_confirm_all = false;
            match result {
                Ok(response) => {
                    this.portrait.probes = response.get("probes").and_then(Value::as_array).cloned().unwrap_or_default();
                    let message = super::t(this.language, "probeDroppedAll", &[("count", count.as_str())]);
                    this.show_toast(message, false, cx);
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

    fn submit_correction(&mut self, cx: &mut Context<Self>) {
        let section = self.portrait.section_input.read(cx).value().to_string();
        let text = self.portrait.text_input.read(cx).value().to_string();
        if !rules::correction_can_submit(&section, &text, self.portrait.saving) {
            return;
        }
        self.portrait.saving = true;
        let variant = self.current_variant();
        let on = rules::correction_hint_on(self.consolidation_on());
        let body = json!({ "variant": variant, "section": section.trim(), "text": text.trim() });
        self.call("POST", "/api/portrait/corrections", body, Duration::from_secs(30), cx, move |this, result, cx| {
            this.portrait.saving = false;
            match result {
                Ok(_) => {
                    let message = this.text(if on { "correctionSaved" } else { "correctionSavedOff" });
                    this.show_toast(message, false, cx);
                    this.portrait.form_open = false;
                    this.portrait.clear_form = true;
                    this.load_portrait(cx);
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

    /// 每日沉淀明确开着才算开（网页 `status?.consolidation.enabled === true`）。
    fn consolidation_on(&self) -> bool {
        self.model.status.as_ref().and_then(|status| status.pointer("/consolidation/enabled")).and_then(Value::as_bool) == Some(true)
    }

    // ---- 小零件 ----

    fn kicker(&self, text: String) -> Div {
        div().text_size(px(10.0)).line_height(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(self.palette.text_3)).child(text)
    }

    fn note(&self, text: String) -> Div {
        div().text_size(px(11.0)).line_height(px(17.0)).text_color(color(self.palette.text_2)).child(text)
    }

    fn tone_chip(&self, text: String, tone: ChipTone) -> Div {
        let p = self.palette;
        let (fg, bg, border) = match tone {
            ChipTone::Neutral => (p.text_2, p.surface_2, p.border),
            ChipTone::Warn => (p.warn_text, p.warn_soft, p.border),
            ChipTone::Success => (p.success_text, p.success_soft, p.border),
        };
        chip(text, fg, bg, border)
    }

    fn count_chip(&self, count: usize, warn: bool) -> Div {
        self.tone_chip(count.to_string(), if warn { ChipTone::Warn } else { ChipTone::Neutral })
    }

    fn block_divider(&self, first: bool) -> Div {
        let p = self.palette;
        div().flex().flex_col().min_w_0().when(!first, |block| block.mt(px(16.0)).pt(px(16.0)).border_t_1().border_color(color(p.border)))
    }

    fn rel_time(&self, iso: Option<&str>) -> String {
        crate::todos::logic::format_relative(iso, self.language, crate::todos::local_offset, now_ms())
    }

    // ---- 正文 ----

    /// 行内标记变成一段富文本；有链接时可以点开。
    fn inline_text(&self, id: String, text: &str, size: f32, line_height: f32, base: u32, bold: bool) -> AnyElement {
        crate::markdown_view::inline_text(self.palette, id, text, size, line_height, base, bold)
    }

    fn prose_block(&self, index: usize, block: &Block, previous: Option<&Block>) -> AnyElement {
        crate::markdown_view::prose_block(self.palette, "portrait", index, block, previous)
    }

    fn doc_card(&self, blocks: &[Block]) -> impl IntoElement {
        let p = self.palette;
        let mut prose = div().id("portrait-doc").flex().flex_col().min_w_0().size_full().overflow_y_scroll().track_scroll(&self.portrait.main_scroll).p(px(12.0));
        for (index, block) in blocks.iter().enumerate() {
            prose = prose.child(self.prose_block(index, block, index.checked_sub(1).and_then(|at| blocks.get(at))));
        }
        div().flex_1().min_h_0().min_w_0().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface)).overflow_hidden().child(prose)
    }

    /// 整层 Markdown 编辑区：提示、文本框、字节数和保存按钮。
    fn doc_editor(&self, variant: &str, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let state = &self.portrait;
        let saving = state.doc_saving;
        let bytes = state.doc_input.read(cx).value().len();
        let limit = match variant {
            "full" => Some(12_288),
            "coding" => Some(6_144),
            _ => None,
        };
        let size = match limit {
            Some(limit) => super::t(self.language, "portraitEditBytesLimit", &[("count", &bytes.to_string()), ("limit", &limit.to_string())]),
            None => super::t(self.language, "portraitEditBytes", &[("count", &bytes.to_string())]),
        };
        let over = limit.is_some_and(|limit| bytes >= limit);
        let cancel = button("portrait-doc-cancel", self.text("portraitEditCancel"), Variant::Ghost, true, p);
        let cancel = if saving {
            disabled(cancel)
        } else {
            cancel.on_click(cx.listener(|this, _, _, cx| {
                this.portrait.doc_editing = false;
                cx.notify();
            }))
        };
        let save = button("portrait-doc-save", self.text("portraitEditSave"), Variant::Primary, true, p);
        let save = if saving { disabled(save) } else { save.on_click(cx.listener(|this, _, _, cx| this.save_doc_edit(cx))) };
        let area = div().flex_1().min_h_0().rounded(px(8.0)).border_1().border_color(if over { color(p.danger) } else { color(p.border) }).bg(color(p.surface_2)).px(px(12.0)).py(px(8.0)).child(
            Textarea::new(&state.doc_input).appearance(false).h(relative(1.0)).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(saving),
        );
        let bar = div()
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(div().text_size(px(11.0)).text_color(color(if over { p.danger } else { p.text_3 })).child(size))
            .child(div().flex().flex_row().gap(px(8.0)).child(cancel).child(save));
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .gap(px(8.0))
            .rounded(px(14.0))
            .border_1()
            .border_color(color(p.border))
            .bg(color(p.surface))
            .p(px(12.0))
            .child(self.note(self.text("portraitEditHint")))
            .child(area)
            .child(bar)
    }

    // ---- 侧栏 ----

    fn toc_block(&self, toc: &[TocItem], blocks: &[Block], cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let first_index = |id: &str| blocks.iter().position(|block| matches!(block, Block::Heading { id: block_id, .. } if block_id == id));
        let top = self.portrait.main_scroll.top_item();
        let active = toc.iter().enumerate().filter(|(_, item)| !item.virtual_item).filter(|(_, item)| first_index(&item.id).is_some_and(|at| at <= top)).map(|(at, _)| at).last().or_else(|| toc.iter().position(|item| !item.virtual_item));
        let mut list = div().flex().flex_col();
        for (at, item) in toc.iter().enumerate() {
            let current = active == Some(at);
            let jump = first_index(&item.id);
            let indent = match item.level {
                1 => 8.0,
                2 => 16.0,
                _ => 24.0,
            };
            list = list.child(
                div()
                    .id(SharedString::from(format!("portrait-toc-{at}")))
                    .py(px(4.0))
                    .pl(px(indent))
                    .pr(px(8.0))
                    .rounded(px(6.0))
                    .text_size(px(11.0))
                    .line_height(px(17.0))
                    .cursor_pointer()
                    .when(item.level == 1, |row| row.font_weight(FontWeight::SEMIBOLD))
                    .text_color(color(if current { p.text } else { p.text_2 }))
                    .when(current, |row| row.bg(color(p.accent_soft)).border_l_2().border_color(color(p.accent)))
                    .when(!current, |row| row.hover(move |row| row.bg(color(p.hover)).text_color(color(p.text))))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(index) = jump {
                            this.portrait.main_scroll.scroll_to_top_of_item(index);
                            cx.notify();
                        }
                    }))
                    .child(item.text.clone()),
            );
        }
        self.block_divider(true).child(div().mb(px(8.0)).child(self.kicker(self.text("portraitToc")))).child(list)
    }

    fn file_block(&self, first: bool, body: &Value, words: String, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let path = body.get("path").and_then(Value::as_str).unwrap_or("").to_string();
        let content = body.get("content").and_then(Value::as_str).unwrap_or("").to_string();
        let copy_path = path.clone();
        let path_row = div()
            .flex()
            .flex_row()
            .items_start()
            .gap(px(4.0))
            .child(div().flex_1().min_w_0().font_family("Menlo").text_size(px(10.0)).line_height(px(14.5)).text_color(color(p.text_2)).child(path))
            .child(
                div()
                    .id("portrait-copy-path")
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(24.0))
                    .rounded(px(8.0))
                    .cursor_pointer()
                    .hover(move |button| button.bg(color(p.hover)))
                    .child(icon("copy", 14.0, p.text_2))
                    .on_click(cx.listener(move |this, _, _, cx| this.copy_text(copy_path.clone(), "portraitCopiedPath", cx))),
            );
        let mut block = self.block_divider(first).child(div().mb(px(8.0)).child(self.kicker(self.text("portraitFile")))).child(path_row);
        if let Some(updated) = body.get("updatedAt").and_then(Value::as_str).filter(|updated| !updated.is_empty()) {
            let line = super::t(self.language, "portraitUpdatedAt", &[("time", &self.rel_time(Some(updated)))]);
            block = block.child(div().mt(px(4.0)).child(self.meta_line(line)));
        }
        block = block.child(div().mt(px(4.0)).child(self.meta_line(super::t(self.language, "portraitWords", &[("count", &words)]))));
        let copy_all = button_with_icon("portrait-copy-all", "copy", self.text("portraitCopyAll"), Variant::Secondary, true, p).w_full().on_click(cx.listener(move |this, _, _, cx| this.copy_text(content.clone(), "portraitCopied", cx)));
        block.child(div().mt(px(12.0)).child(copy_all))
    }

    fn meta_line(&self, text: String) -> Div {
        div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(self.palette.text_2)).child(text)
    }

    fn proposals_block(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let state = &self.portrait;
        let mut block = self.block_divider(false).child(
            div().flex().flex_row().items_center().justify_between().gap(px(8.0)).mb(px(8.0)).child(self.kicker(self.text("proposalTitle"))).child(self.count_chip(state.proposals.len(), !state.proposals.is_empty())),
        );
        block = block.child(self.note(self.text("proposalHint")));
        if let Some(error) = &state.proposals_error {
            block = block.child(div().mt(px(8.0)).child(self.note(error.clone())));
        } else if state.proposals.is_empty() {
            block = block.child(div().mt(px(8.0)).child(self.note(self.text("proposalEmpty"))));
        }
        let mut list = div().flex().flex_col().mt(px(12.0));
        for (at, proposal) in state.proposals.iter().enumerate() {
            let id = proposal.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let editing = state.editing.as_deref() == Some(id.as_str());
            let busy = state.proposal_busy.as_deref() == Some(id.as_str());
            let any_busy = state.proposal_busy.is_some();
            let replace = proposal.get("action").and_then(Value::as_str) == Some("replace");
            let proposed = proposal.get("proposedLine").and_then(Value::as_str).unwrap_or("").to_string();
            let head = div()
                .flex()
                .flex_row()
                .items_start()
                .justify_between()
                .gap(px(8.0))
                .child(div().flex_1().min_w_0().text_size(px(11.0)).line_height(px(16.0)).font_weight(FontWeight::SEMIBOLD).child(rules::proposal_section(proposal.get("section").and_then(Value::as_str).unwrap_or(""))))
                .child(self.tone_chip(self.text(if replace { "proposalActionReplace" } else { "proposalActionAdd" }), if replace { ChipTone::Warn } else { ChipTone::Neutral }));
            let mut item = div().flex().flex_col().gap(px(4.0)).min_w_0().when(at > 0, |item| item.mt(px(12.0)).pt(px(12.0)).border_t_1().border_color(color(p.border))).child(head);
            if let Some(target) = proposal.get("targetLine").and_then(Value::as_str).filter(|target| !target.is_empty()) {
                item = item.child(self.note(format!("{}{target}", self.text("proposalTarget"))));
            }
            item = if editing {
                let focused = false;
                let _ = focused;
                item.child(div().rounded(px(8.0)).bg(color(p.surface_2)).px(px(12.0)).py(px(6.0)).text_size(px(12.0)).child(Textarea::new(&state.edit_input).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(busy)))
            } else {
                item.child(div().text_size(px(11.0)).line_height(px(17.0)).text_color(color(p.text_2)).child(proposed.clone()))
            };
            if let Some(reason) = proposal.get("reason").and_then(Value::as_str).filter(|reason| !reason.is_empty()) {
                item = item.child(self.note(reason.to_string()));
            }
            let edited_ok = !editing || rules::proposal_line_ok(&state.edit_input.read(cx).value());
            let (approve_id, reject_id, edit_id) = (id.clone(), id.clone(), id.clone());
            let approve = button("portrait-approve", self.text("proposalApprove"), Variant::Primary, true, p);
            let approve = if any_busy || !edited_ok { disabled(approve) } else { approve.on_click(cx.listener(move |this, _, _, cx| this.review_proposal(approve_id.clone(), true, cx))) };
            let edit = button("portrait-edit", self.text(if editing { "proposalCancelEdit" } else { "proposalEdit" }), Variant::Ghost, true, p);
            let edit = if any_busy {
                disabled(edit)
            } else {
                edit.on_click(cx.listener(move |this, _, window, cx| {
                    if this.portrait.editing.as_deref() == Some(edit_id.as_str()) {
                        this.portrait.editing = None;
                    } else {
                        this.portrait.editing = Some(edit_id.clone());
                        this.portrait.edit_input.update(cx, |input, cx| input.set_value(proposed.clone(), window, cx));
                    }
                    cx.notify();
                }))
            };
            let reject = button("portrait-reject", self.text("proposalReject"), Variant::Ghost, true, p);
            let reject = if any_busy { disabled(reject) } else { reject.on_click(cx.listener(move |this, _, _, cx| this.review_proposal(reject_id.clone(), false, cx))) };
            let _ = busy;
            list = list.child(item.child(div().flex().flex_row().flex_wrap().gap(px(8.0)).mt(px(4.0)).child(approve).child(edit).child(reject)));
        }
        block.child(list)
    }

    fn probes_block(&self, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        let state = &self.portrait;
        if state.probes.is_empty() && state.probes_error.is_none() {
            return None;
        }
        let mut block = self.block_divider(false).child(div().flex().flex_row().items_center().justify_between().gap(px(8.0)).mb(px(8.0)).child(self.kicker(self.text("probeTitle"))).child(self.count_chip(state.probes.len(), !state.probes.is_empty())));
        block = block.child(self.note(self.text("probeHint")));
        if let Some(error) = &state.probes_error {
            block = block.child(div().mt(px(8.0)).child(self.note(error.clone())));
        }
        let busy = state.probe_busy.as_ref();
        if state.probes.len() > 1 {
            let mut bulk = div().flex().flex_row().flex_wrap().gap(px(8.0)).mt(px(8.0));
            if state.probe_confirm_all {
                let count = state.probes.len().to_string();
                let sure = button("portrait-probe-drop-all-confirm", super::t(self.language, "probeDropAllConfirm", &[("count", count.as_str())]), Variant::Primary, true, p);
                let sure = if busy.is_some() { disabled(sure) } else { sure.on_click(cx.listener(|this, _, _, cx| this.drop_all_probes(cx))) };
                let back = button("portrait-probe-drop-all-cancel", self.text("probeDropAllCancel"), Variant::Ghost, true, p);
                let back = if busy.is_some() {
                    disabled(back)
                } else {
                    back.on_click(cx.listener(|this, _, _, cx| {
                        this.portrait.probe_confirm_all = false;
                        cx.notify();
                    }))
                };
                bulk = bulk.child(sure).child(back);
            } else {
                let all = button("portrait-probe-drop-all", self.text("probeDropAll"), Variant::Secondary, true, p);
                let all = if busy.is_some() {
                    disabled(all)
                } else {
                    all.on_click(cx.listener(|this, _, _, cx| {
                        this.portrait.probe_confirm_all = true;
                        cx.notify();
                    }))
                };
                bulk = bulk.child(all);
            }
            block = block.child(bulk);
        }
        let mut list = div().flex().flex_col().mt(px(12.0));
        for (at, probe) in state.probes.iter().enumerate() {
            let id = probe.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let day = probe.get("day").and_then(Value::as_str).filter(|day| !day.is_empty());
            let title = format!("{id}{}", day.map(|day| format!(" · {day}")).unwrap_or_default());
            let layer = self.text(if probe.get("layer").and_then(Value::as_str) == Some("coding") { "probeLayerCoding" } else { "probeLayerPersona" });
            let head = div().flex().flex_row().items_start().justify_between().gap(px(8.0)).child(div().flex_1().min_w_0().text_size(px(11.0)).line_height(px(16.0)).font_weight(FontWeight::SEMIBOLD).child(title)).child(self.tone_chip(layer, ChipTone::Neutral));
            let (keep_id, drop_id) = (id.clone(), id.clone());
            let keep = button("portrait-probe-keep", self.text("probeKeep"), Variant::Primary, true, p);
            let keep = if busy.is_some() { disabled(keep) } else { keep.on_click(cx.listener(move |this, _, _, cx| this.review_probe(keep_id.clone(), true, cx))) };
            let drop = button("portrait-probe-drop", self.text("probeDrop"), Variant::Ghost, true, p);
            let drop = if busy.is_some() { disabled(drop) } else { drop.on_click(cx.listener(move |this, _, _, cx| this.review_probe(drop_id.clone(), false, cx))) };
            list = list.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .min_w_0()
                    .when(at > 0, |item| item.mt(px(12.0)).pt(px(12.0)).border_t_1().border_color(color(p.border)))
                    .child(head)
                    .child(div().text_size(px(11.0)).line_height(px(17.0)).text_color(color(p.text_2)).child(probe.get("situation").and_then(Value::as_str).unwrap_or("").to_string()))
                    .child(self.note(format!("{}{}", self.text("probeExpect"), probe.get("expect").and_then(Value::as_str).unwrap_or(""))))
                    .child(div().flex().flex_row().flex_wrap().gap(px(8.0)).mt(px(4.0)).child(keep).child(drop)),
            );
        }
        Some(block.child(list))
    }

    /// 上次保真评测里这一层答错的题（同网页 `portrait/eval.tsx`）。
    fn eval_block(&self, variant: &str, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        let state = &self.portrait;
        if state.eval.is_none() && state.eval_error.is_none() {
            return None;
        }
        let layer = if variant == "coding" { "coding" } else { "persona" };
        let str_of = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        let num_of = |value: &Value, key: &str| value.get(key).and_then(Value::as_u64).unwrap_or(0).to_string();
        let wrong: Vec<&Value> = state
            .eval
            .as_ref()
            .and_then(|report| report.get("probes"))
            .and_then(Value::as_array)
            .map(|probes| {
                probes
                    .iter()
                    .filter(|probe| {
                        probe.get("layer").and_then(Value::as_str) == Some(layer)
                            && probe.get("twin").and_then(Value::as_bool) == Some(false)
                            && probe.get("dropped").and_then(Value::as_str).is_none()
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut block = self.block_divider(false).child(div().flex().flex_row().items_center().justify_between().gap(px(8.0)).mb(px(8.0)).child(self.kicker(self.text("probeEvalTitle"))).child(self.count_chip(wrong.len(), !wrong.is_empty())));
        if let Some(error) = &state.eval_error {
            block = block.child(self.note(error.clone()));
        }
        if let Some(report) = &state.eval {
            let day = str_of(report, "day");
            if let Some(current) = report.get("current") {
                let (total, twin, blank, generic) = (num_of(current, "total"), num_of(current, "twin"), num_of(current, "blank"), num_of(current, "generic"));
                block = block.child(self.note(super::t(self.language, "probeEvalScore", &[("day", day.as_str()), ("total", total.as_str()), ("twin", twin.as_str()), ("blank", blank.as_str()), ("generic", generic.as_str())])));
            }
            if let Some(held) = report.get("heldOut").filter(|held| held.is_object()) {
                let (total, twin, blank, generic) = (num_of(held, "total"), num_of(held, "twin"), num_of(held, "blank"), num_of(held, "generic"));
                block = block.child(self.note(super::t(self.language, "probeEvalHeldOut", &[("total", total.as_str()), ("twin", twin.as_str()), ("blank", blank.as_str()), ("generic", generic.as_str())])));
            }
            block = block.child(div().mt(px(4.0)).child(self.note(self.text("probeEvalHint"))));
            if wrong.is_empty() {
                block = block.child(div().mt(px(8.0)).child(self.note(self.text("probeEvalNoneWrong"))));
            }
        }
        let busy = state.eval_busy.as_ref();
        let mut list = div().flex().flex_col().mt(px(12.0));
        for (at, probe) in wrong.iter().enumerate() {
            let id = str_of(probe, "id");
            let day = probe.get("day").and_then(Value::as_str).filter(|day| !day.is_empty());
            let title = format!("{id}{}", day.map(|day| format!(" · {day}")).unwrap_or_default());
            let answer = str_of(probe, "answer");
            let mut item = div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .min_w_0()
                .when(at > 0, |item| item.mt(px(12.0)).pt(px(12.0)).border_t_1().border_color(color(p.border)))
                .child(div().text_size(px(11.0)).line_height(px(16.0)).font_weight(FontWeight::SEMIBOLD).child(title))
                .child(div().text_size(px(11.0)).line_height(px(17.0)).text_color(color(p.text_2)).child(str_of(probe, "situation")))
                .child(self.note(format!("{}{}", self.text("probeExpect"), str_of(probe, "expect"))))
                .child(self.note(format!("{}{}", self.text("probeEvalAnswer"), if answer.trim().is_empty() { "—".to_string() } else { answer })));
            let fix = probe.get("fix").filter(|fix| fix.is_object());
            let suggests_drop = fix.and_then(|fix| fix.get("verdict")).and_then(Value::as_str) == Some("drop");
            if let Some(fix) = fix {
                if suggests_drop {
                    item = item.child(self.note(format!("{}{}", self.text("probeEvalFixDrop"), str_of(fix, "reason"))));
                } else {
                    let section = str_of(fix, "section");
                    let section = section.trim_start_matches('#').trim();
                    let place = if section.is_empty() { String::new() } else { format!("「{section}」") };
                    item = item.child(div().text_size(px(11.0)).line_height(px(17.0)).text_color(color(p.text)).child(format!("{}{place}{}", self.text("probeEvalFix"), str_of(fix, "text"))));
                    let target = str_of(fix, "targetLine");
                    if !target.is_empty() {
                        item = item.child(self.note(format!("{}{target}", self.text("proposalTarget"))));
                    }
                    item = item.child(self.note(format!("{}{}", self.text("probeEvalReason"), str_of(fix, "reason"))));
                    let proposal = str_of(fix, "proposalId");
                    if !proposal.is_empty() {
                        item = item.child(self.note(super::t(self.language, "probeEvalProposal", &[("id", proposal.as_str())])));
                    }
                    let adopted = str_of(fix, "adopted");
                    if !adopted.is_empty() {
                        item = item.child(self.note(super::t(self.language, "probeEvalAdoptedOn", &[("day", adopted.as_str())])));
                    }
                }
            }
            let mut actions = div().flex().flex_row().flex_wrap().gap(px(8.0)).mt(px(4.0));
            if probe.get("canAdopt").and_then(Value::as_bool) == Some(true) {
                let adopt_id = id.clone();
                let adopt = button(SharedString::from(format!("portrait-eval-adopt-{id}")), self.text("probeEvalAdopt"), Variant::Primary, true, p);
                let adopt = if busy.is_some() { disabled(adopt) } else { adopt.on_click(cx.listener(move |this, _, _, cx| this.eval_action(adopt_id.clone(), "adopt", cx))) };
                actions = actions.child(adopt);
            }
            let drop_id = id.clone();
            let drop = button(SharedString::from(format!("portrait-eval-drop-{id}")), self.text("probeEvalDrop"), if suggests_drop { Variant::Primary } else { Variant::Ghost }, true, p);
            let drop = if busy.is_some() { disabled(drop) } else { drop.on_click(cx.listener(move |this, _, _, cx| this.eval_action(drop_id.clone(), "drop", cx))) };
            list = list.child(item.child(actions.child(drop)));
        }
        Some(block.child(list))
    }

    fn corrections_block(&self, toc: &[TocItem], window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let state = &self.portrait;
        let variant = self.current_variant();
        let allows = rules::correction_allows_form(&variant);
        let hint_on = self.consolidation_on();
        let mut block = self.block_divider(false).child(div().mb(px(8.0)).child(self.kicker(self.text("correctionTitle")))).child(self.note(self.text(if hint_on { "correctionHintOn" } else { "correctionHintOff" })));
        if !allows {
            block = block.child(div().mt(px(8.0)).child(self.note(self.text("correctionFullOnly"))));
        }
        if allows && !state.form_open {
            let open = button("portrait-propose", self.text("correctionPropose"), Variant::Secondary, true, p).w_full().on_click(cx.listener(|this, _, _, cx| {
                this.portrait.form_open = true;
                cx.notify();
            }));
            block = block.child(div().mt(px(12.0)).child(open));
        }
        if allows && state.form_open {
            let section = state.section_input.read(cx).value().to_string();
            let text = state.text_input.read(cx).value().to_string();
            let over = rules::correction_count(&text) > rules::CORRECTION_TEXT_LIMIT;
            let focused = state.section_input.read(cx).focus_handle(cx).is_focused(window);
            let mut form = div().flex().flex_col().gap(px(12.0)).mt(px(12.0));
            form = form.child(self.form_field(self.text("correctionSection"), Some(self.text("correctionSectionHint")), field(focused, false, p).child(Input::new(&state.section_input).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)))));
            if !toc.is_empty() {
                let mut picks = div().flex().flex_row().flex_wrap().gap(px(4.0));
                for (at, item) in toc.iter().enumerate() {
                    let label: String = item.text.trim().chars().take(rules::CORRECTION_SECTION_LIMIT).collect();
                    let fill = label.clone();
                    picks = picks.child(
                        div()
                            .id(SharedString::from(format!("portrait-pick-{at}")))
                            .max_w_full()
                            .px(px(8.0))
                            .py(px(4.0))
                            .rounded(px(6.0))
                            .border_1()
                            .border_color(color(p.border))
                            .bg(color(p.surface_2))
                            .text_size(px(10.0))
                            .line_height(px(14.5))
                            .text_color(color(p.text_2))
                            .cursor_pointer()
                            .hover(move |pick| pick.bg(color(p.hover)).text_color(color(p.text)))
                            .on_click(cx.listener(move |this, _, window, cx| this.portrait.section_input.update(cx, |input, cx| input.set_value(fill.clone(), window, cx))))
                            .child(label),
                    );
                }
                form = form.child(picks);
            }
            let count = super::t(self.language, "correctionCount", &[("count", &rules::correction_count(&text).to_string()), ("limit", &rules::CORRECTION_TEXT_LIMIT.to_string())]);
            let area = div().rounded(px(8.0)).border_1().border_color(if over { color(p.danger) } else { color(0x00000000) }).bg(color(p.surface_2)).px(px(12.0)).py(px(6.0)).child(Textarea::new(&state.text_input).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)));
            form = form.child(self.form_field(self.text("correctionText"), Some(count), area));
            let can = rules::correction_can_submit(&section, &text, state.saving);
            let submit = button("portrait-submit", self.text("correctionSubmit"), Variant::Primary, true, p);
            let submit = if can { submit.on_click(cx.listener(|this, _, _, cx| this.submit_correction(cx))) } else { disabled(submit) };
            let cancel = button("portrait-cancel", self.text("correctionCancel"), Variant::Ghost, true, p);
            let cancel = if state.saving {
                disabled(cancel)
            } else {
                cancel.on_click(cx.listener(|this, _, _, cx| {
                    this.portrait.form_open = false;
                    this.portrait.clear_form = true;
                    cx.notify();
                }))
            };
            block = block.child(form.child(div().flex().flex_row().flex_wrap().gap(px(8.0)).child(submit).child(cancel)));
        }
        if let Some(error) = &state.corrections_error {
            block = block.child(div().mt(px(12.0)).child(self.note(error.clone())));
        } else if state.corrections.is_empty() {
            block = block.child(div().mt(px(12.0)).child(self.note(self.text("correctionEmpty"))));
        }
        let mut list = div().flex().flex_col().mt(px(12.0));
        for (at, item) in state.corrections.iter().enumerate() {
            let id = item.get("correctionId").and_then(Value::as_str).unwrap_or("").to_string();
            let (applied, version) = rules::correction_status(item.get("status").and_then(Value::as_str).unwrap_or(""), item.get("snapshot").and_then(Value::as_str));
            let chip = if applied {
                self.tone_chip(if version.is_empty() { self.text("correctionApplied") } else { format!("{} {version}", self.text("correctionApplied")) }, ChipTone::Success)
            } else {
                self.tone_chip(self.text("correctionPending"), ChipTone::Warn)
            };
            let text = item.get("text").and_then(Value::as_str).unwrap_or("");
            let (excerpt, clipped) = rules::correction_excerpt(text, rules::CORRECTION_EXCERPT);
            let expanded = state.expanded.contains(&id);
            let shown = if expanded { text.to_string() } else { excerpt };
            let toggle_id = id.clone();
            let mut row = div().flex().flex_col().gap(px(4.0)).min_w_0().when(at > 0, |row| row.mt(px(12.0)).pt(px(12.0)).border_t_1().border_color(color(p.border))).child(
                div().flex().flex_row().items_start().justify_between().gap(px(8.0)).child(div().flex_1().min_w_0().text_size(px(11.0)).line_height(px(16.0)).font_weight(FontWeight::SEMIBOLD).child(item.get("section").and_then(Value::as_str).unwrap_or("").to_string())).child(chip),
            );
            row = row.child(div().text_size(px(11.0)).line_height(px(17.0)).text_color(color(p.text_2)).child(shown));
            if clipped {
                row = row.child(
                    div()
                        .id(SharedString::from(format!("portrait-more-{at}")))
                        .cursor_pointer()
                        .text_size(px(10.0))
                        .text_color(color(p.accent))
                        .child(self.text(if expanded { "correctionCollapse" } else { "correctionExpand" }))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if !this.portrait.expanded.remove(&toggle_id) {
                                this.portrait.expanded.insert(toggle_id.clone());
                            }
                            cx.notify();
                        })),
                );
            }
            row = row.child(div().text_size(px(10.0)).text_color(color(p.text_3)).child(self.rel_time(item.get("createdAt").and_then(Value::as_str))));
            list = list.child(row);
        }
        block.child(list)
    }

    fn form_field(&self, label: String, hint: Option<String>, control: impl IntoElement) -> Div {
        let p = self.palette;
        let mut column = div().flex().flex_col().gap(px(4.0)).child(div().text_size(px(12.0)).font_weight(FontWeight::MEDIUM).text_color(color(p.text_2)).child(label)).child(control);
        if let Some(hint) = hint {
            column = column.child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(hint));
        }
        column
    }

    fn history_block(&self) -> Div {
        let p = self.palette;
        let snapshots = &self.portrait.snapshots;
        let mut block = self.block_divider(false).child(div().flex().flex_row().items_center().justify_between().gap(px(8.0)).mb(px(8.0)).child(self.kicker(self.text("portraitHistory"))).child(self.count_chip(snapshots.len(), false)));
        if snapshots.is_empty() {
            return block.child(self.meta_line(self.text("portraitNoHistory")));
        }
        let mut list = div().flex().flex_col();
        for (at, snapshot) in snapshots.iter().enumerate() {
            let name = snapshot.get("name").and_then(Value::as_str).unwrap_or("");
            list = list.child(
                div()
                    .flex()
                    .flex_row()
                    .items_baseline()
                    .justify_between()
                    .gap(px(12.0))
                    .min_h(px(28.0))
                    .py(px(8.0))
                    .when(at > 0, |row| row.border_t_1().border_color(color(p.border)))
                    .child(div().min_w_0().text_size(px(11.0)).line_height(px(16.0)).font_weight(FontWeight::MEDIUM).child(rules::snapshot_version(name)))
                    .child(div().flex_none().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(self.rel_time(snapshot.get("updatedAt").and_then(Value::as_str)))),
            );
        }
        block = block.child(list);
        block
    }

    // ---- 整页 ----

    /// 层切换加文档和侧栏（设置里的画像分区）；撑满分区剩下的高度，文档和侧栏各自滚动。
    pub(super) fn portrait_page(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let state = &self.portrait;
        let variant = self.current_variant();
        let options: Vec<(String, String)> = self.portrait_variants().into_iter().map(|id| (id.clone(), rules::variant_name(&id, self.language))).collect();
        let entity = cx.entity();
        let switcher = segmented("portrait-variant", &options, &variant, p, move |next: String, _, cx| entity.update(cx, |this, cx| this.pick_variant(next, cx)));
        let mut column = div().flex().flex_col().gap(px(20.0)).flex_1().min_h_0().min_w_0().child(div().flex().items_center().child(switcher));

        // 同一层重读时先留着上次的内容，不清空成一片空白。
        let ready = state.error.is_none() && state.body.is_some() && state.loaded_for.as_deref() == Some(variant.as_str());
        let content = if ready { state.body.as_ref().and_then(|body| body.get("content")).and_then(Value::as_str).unwrap_or("").to_string() } else { String::new() };
        let empty = ready && content.trim().is_empty();
        let blocks = markdown::parse_portrait_markdown(&content);
        let toc = markdown::extract_toc(&blocks);

        let main: AnyElement = if let Some(error) = &state.error {
            let retry = button("portrait-retry", self.text("retry"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.load_portrait(cx))).into_any_element();
            div().flex().flex_col().gap(px(20.0)).child(banner(Tone::Danger, error.clone(), Some(retry), p)).into_any_element()
        } else if !ready {
            div().flex_1().min_h_0().pt(px(8.0)).text_size(px(12.0)).text_color(color(p.text_3)).child(self.text("portraitLoading")).into_any_element()
        } else if empty {
            self.empty_state(&variant, cx).into_any_element()
        } else if state.doc_editing {
            self.doc_editor(&variant, cx).into_any_element()
        } else {
            let edit = button("portrait-doc-edit", self.text("portraitEdit"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, window, cx| this.start_doc_edit(window, cx)));
            div().flex().flex_col().flex_1().min_h_0().gap(px(8.0)).child(div().flex().flex_row().justify_end().child(edit)).child(self.doc_card(&blocks)).into_any_element()
        };
        let mut layout = div().flex().flex_row().flex_1().min_h_0().min_w_0().gap(px(24.0)).child(div().flex().flex_col().flex_1().min_w_0().min_h_0().child(main));
        if ready && !empty {
            let body = state.body.clone().unwrap_or_else(|| json!({}));
            let words = rules::format_reading_count(rules::count_reading_chars(&content));
            let mut side = div().id("portrait-side").flex().flex_col().w(px(SIDE_WIDTH)).flex_none().h_full().overflow_y_scroll().track_scroll(&state.side_scroll).pr(px(2.0)).pb(px(8.0));
            let has_toc = markdown::should_show_toc(&toc);
            if has_toc {
                side = side.child(self.toc_block(&toc, &blocks, cx));
            }
            side = side.child(self.file_block(!has_toc, &body, words, cx));
            if variant == "coding" {
                side = side.child(self.proposals_block(cx));
            }
            if variant == "full" || variant == "coding" {
                if let Some(probes) = self.probes_block(cx) {
                    side = side.child(probes);
                }
                if let Some(eval) = self.eval_block(&variant, cx) {
                    side = side.child(eval);
                }
            }
            side = side.child(self.corrections_block(&toc, window, cx)).child(self.history_block());
            layout = layout.child(div().flex_none().h_full().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface)).p(px(16.0)).child(side));
        }
        column = column.child(layout);
        column
    }

    fn empty_state(&self, variant: &str, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let consolidation = self.model.status.as_ref().and_then(|status| status.get("consolidation")).cloned();
        let time = self.draft.saved_roles.as_ref().and_then(|roles| roles.pointer("/consolidation/time")).and_then(Value::as_str).map(str::to_string);
        let copy = rules::empty_copy(consolidation.as_ref(), time.as_deref());
        let (body, off) = match &copy {
            rules::EmptyCopy::Off => (self.text("portraitEmptyOffBody"), true),
            rules::EmptyCopy::Scheduled(time) => (super::t(self.language, "portraitEmptyBodyAt", &[("time", time)]), false),
            rules::EmptyCopy::Default => (self.text("portraitEmptyBody"), false),
        };
        let action = if off {
            button("portrait-empty-action", self.text("portraitEnableConsolidation"), Variant::Primary, false, p).on_click(cx.listener(|this, _, _, cx| this.open_section(Section::Capture, cx)))
        } else {
            button("portrait-empty-action", self.text("portraitViewStatus"), Variant::Primary, false, p).on_click(cx.listener(|_, _, _, cx| cx.emit(super::view::SettingsEvent::Navigate("/status".into()))))
        };
        let mut column = div().flex().flex_col().gap(px(24.0)).flex_1().items_center().justify_center().child(
            div()
                .flex()
                .flex_col()
                .items_center()
                .gap(px(8.0))
                .child(div().size(px(40.0)).flex().items_center().justify_center().rounded(px(10.0)).bg(color(p.surface_2)).child(icon("user", 20.0, p.text_2)))
                .child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).child(self.text("portraitEmptyTitle")))
                .child(div().max_w(px(360.0)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(body))
                .child(div().mt(px(8.0)).child(action)),
        );
        if variant == "coding" {
            column = column.child(div().w(px(360.0)).max_w_full().child(self.proposals_block(cx)));
        }
        column
    }
}
