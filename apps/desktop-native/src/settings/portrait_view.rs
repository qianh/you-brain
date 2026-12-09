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
use crate::markdown::{self, Align, Block, InlineKind, TocItem};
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
}

impl Settings {
    pub(super) fn build_portrait(window: &mut Window, cx: &mut Context<Self>) -> PortraitState {
        let edit_input = cx.new(|cx| TextareaState::new(window, cx).rows(3));
        let section_input = cx.new(|cx| InputState::new(window, cx));
        let text_input = cx.new(|cx| TextareaState::new(window, cx).rows(4));
        cx.subscribe_in(&section_input, window, |_, _, event: &InputEvent, _, cx| {
            if let InputEvent::Change = event {
                cx.notify();
            }
        })
        .detach();
        for input in [&edit_input, &text_input] {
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
        let client = self.endpoint.client();
        let wait = Duration::from_secs(15);
        let want = variant.clone();
        let read = cx.background_executor().spawn(async move {
            let portrait = client.read_json(&format!("/api/portrait?variant={}", encode_query(&want)), wait);
            let snapshots = client.read_json("/api/portrait/snapshots", wait);
            let proposals = (want == "coding").then(|| client.read_json("/api/portrait/proposals", wait));
            let probes = (want == "full" || want == "coding").then(|| client.read_json("/api/portrait/probes", wait));
            let corrections = client.read_json(&format!("/api/portrait/corrections?variant={}", encode_query(&want)), wait);
            (portrait, snapshots, proposals, probes, corrections)
        });
        cx.spawn(async move |this, cx| {
            let (portrait, snapshots, proposals, probes, corrections) = read.await;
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
                        state.error = Some(if message.trim().is_empty() { load_failed.clone() } else { message });
                    }
                }
                let list = |result: Option<Result<Value, String>>, key: &str| -> (Vec<Value>, Option<String>) {
                    match result {
                        None => (Vec::new(), None),
                        Some(Ok(body)) => (body.get(key).and_then(Value::as_array).cloned().unwrap_or_default(), None),
                        Some(Err(message)) => (Vec::new(), Some(if message.trim().is_empty() { load_failed.clone() } else { message })),
                    }
                };
                (state.proposals, state.proposals_error) = list(proposals, "proposals");
                (state.probes, state.probes_error) = list(probes, "probes");
                (state.corrections, state.corrections_error) = list(Some(corrections), "corrections");
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn pick_variant(&mut self, variant: String, cx: &mut Context<Self>) {
        if self.current_variant() == variant {
            return;
        }
        self.portrait.variant = Some(variant);
        self.portrait.form_open = false;
        self.portrait.editing = None;
        self.portrait.expanded.clear();
        self.portrait.clear_form = true;
        self.portrait.reset_scroll = true;
        self.load_portrait(cx);
    }

    // ---- 操作 ----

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
        let p = self.palette;
        let mut plain = String::new();
        let mut highlights: Vec<(std::ops::Range<usize>, HighlightStyle)> = Vec::new();
        let mut links: Vec<(std::ops::Range<usize>, String)> = Vec::new();
        for node in markdown::parse_inline(text) {
            let start = plain.len();
            plain.push_str(&node.text);
            let range = start..plain.len();
            if range.is_empty() {
                continue;
            }
            match node.kind {
                InlineKind::Text => {}
                InlineKind::Strong => highlights.push((range, HighlightStyle { font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() })),
                InlineKind::Em => highlights.push((range, HighlightStyle { font_style: Some(FontStyle::Italic), ..Default::default() })),
                InlineKind::Code => highlights.push((range, HighlightStyle { background_color: Some(color(p.surface_2).into()), color: Some(color(p.text).into()), ..Default::default() })),
                InlineKind::Link => {
                    highlights.push((range.clone(), HighlightStyle { color: Some(color(p.accent).into()), underline: Some(UnderlineStyle { thickness: px(1.0), color: Some(color(p.accent).into()), wavy: false }), ..Default::default() }));
                    if let Some(href) = node.href {
                        links.push((range, href));
                    }
                }
            }
        }
        let styled = StyledText::new(plain).with_highlights(highlights);
        let holder = div().text_size(px(size)).line_height(px(line_height)).text_color(color(base)).when(bold, |holder| holder.font_weight(FontWeight::SEMIBOLD)).min_w_0();
        if links.is_empty() {
            return holder.child(styled).into_any_element();
        }
        let ranges = links.iter().map(|(range, _)| range.clone()).collect();
        let hrefs: Vec<String> = links.into_iter().map(|(_, href)| href).collect();
        holder.child(InteractiveText::new(SharedString::from(id), styled).on_click(ranges, move |index, _, cx| cx.open_url(&hrefs[index]))).into_any_element()
    }

    fn prose_block(&self, index: usize, block: &Block, previous: Option<&Block>) -> AnyElement {
        let p = self.palette;
        let id = |name: &str| format!("portrait-{name}-{index}");
        match block {
            Block::Heading { level, text, .. } => {
                let (size, line, top, bottom) = match level {
                    1 => (21.0, 26.25, 0.0, 8.0),
                    2 => (16.0, 21.6, if matches!(previous, Some(Block::Heading { level: 1, .. })) { 16.0 } else { 28.0 }, 8.0),
                    _ => (13.0, 18.2, 20.0, 8.0),
                };
                let top = if previous.is_none() { 0.0 } else { top };
                div().mt(px(top)).mb(px(bottom)).child(self.inline_text(id("h"), text, size, line, p.text, true)).into_any_element()
            }
            Block::Paragraph { text, meta } => {
                if *meta {
                    div().mb(px(20.0)).child(self.inline_text(id("p"), text, 11.0, 16.0, p.text_2, false)).into_any_element()
                } else {
                    div().mb(px(12.0)).child(self.inline_text(id("p"), text, 13.0, 22.75, p.text, false)).into_any_element()
                }
            }
            Block::List { ordered, items, checks } => {
                let mut list = div().flex().flex_col().gap(px(6.0)).mb(px(12.0));
                for (at, item) in items.iter().enumerate() {
                    let marker: AnyElement = match checks {
                        Some(checks) => {
                            let checked = checks.get(at).copied().unwrap_or(false);
                            div()
                                .flex_none()
                                .flex()
                                .items_center()
                                .justify_center()
                                .mt(px(3.0))
                                .size(px(13.0))
                                .rounded(px(6.0))
                                .border_1()
                                .border_color(color(if checked { p.accent } else { p.border_strong }))
                                .when(checked, |box_| box_.bg(color(p.accent_soft)).child(icon("check", 12.0, p.accent)))
                                .into_any_element()
                        }
                        None => div().flex_none().w(px(20.0)).text_size(px(13.0)).line_height(px(20.0)).text_color(color(p.text_3)).child(if *ordered { format!("{}.", at + 1) } else { "•".to_string() }).into_any_element(),
                    };
                    list = list.child(div().flex().flex_row().items_start().gap(px(if checks.is_some() { 8.0 } else { 0.0 })).child(marker).child(div().flex_1().min_w_0().child(self.inline_text(format!("portrait-li-{index}-{at}"), item, 13.0, 20.15, p.text, false))));
                }
                list.into_any_element()
            }
            Block::Quote { text } => {
                let mut quote = div().flex().flex_col().gap(px(8.0)).my(px(16.0)).py(px(4.0)).pl(px(16.0)).border_l_2().border_color(color(p.border_strong));
                for (at, line) in text.split('\n').enumerate() {
                    quote = quote.child(self.inline_text(format!("portrait-q-{index}-{at}"), line, 13.0, 22.75, p.text_2, false));
                }
                quote.into_any_element()
            }
            Block::Code { text, lang } => {
                let mut code = div().flex().flex_col().gap(px(8.0)).mb(px(16.0)).px(px(16.0)).py(px(12.0)).rounded(px(10.0)).border_1().border_color(color(p.border)).bg(color(p.surface_2));
                if let Some(lang) = lang {
                    code = code.child(div().text_size(px(10.0)).line_height(px(13.0)).text_color(color(p.text_3)).child(lang.clone()));
                }
                code.child(div().id(SharedString::from(id("code"))).overflow_x_scroll().font_family("Menlo").text_size(px(11.0)).line_height(px(17.0)).whitespace_nowrap().child(text.clone())).into_any_element()
            }
            Block::Table { header, rows, align } => {
                let cell = |at: usize, content: &str, head: bool, last: bool, key: String| {
                    let alignment = align.get(at).copied().unwrap_or(Align::Left);
                    let mut cell = div().flex_1().min_w(px(40.0)).px(px(12.0)).py(px(8.0)).when(!last, |cell| cell.border_r_1().border_color(color(p.border))).when(head, |cell| cell.bg(color(p.surface_2)));
                    cell = match alignment {
                        Align::Left => cell,
                        Align::Center => cell.flex().justify_center(),
                        Align::Right => cell.flex().justify_end(),
                    };
                    cell.child(self.inline_text(key, content, 11.0, 17.05, p.text, head))
                };
                let columns = header.len();
                let mut table = div().flex().flex_col().my(px(16.0)).border_1().border_color(color(p.border));
                let head = div().flex().flex_row().children(header.iter().enumerate().map(|(at, content)| cell(at, content, true, at + 1 == columns, format!("portrait-th-{index}-{at}"))));
                table = table.child(head);
                for (row_at, row) in rows.iter().enumerate() {
                    let line = div().flex().flex_row().border_t_1().border_color(color(p.border)).children(row.iter().enumerate().map(|(at, content)| cell(at, content, false, at + 1 == columns.max(row.len()), format!("portrait-td-{index}-{row_at}-{at}"))));
                    table = table.child(line);
                }
                table.into_any_element()
            }
            Block::Rule => div().my(px(24.0)).h(px(1.0)).bg(color(p.border)).into_any_element(),
        }
    }

    fn doc_card(&self, blocks: &[Block]) -> impl IntoElement {
        let p = self.palette;
        let mut prose = div().id("portrait-doc").flex().flex_col().min_w_0().size_full().overflow_y_scroll().track_scroll(&self.portrait.main_scroll).p(px(12.0));
        for (index, block) in blocks.iter().enumerate() {
            prose = prose.child(self.prose_block(index, block, index.checked_sub(1).and_then(|at| blocks.get(at))));
        }
        div().flex_1().min_h_0().min_w_0().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface)).overflow_hidden().child(prose)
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
        let mut list = div().flex().flex_col().mt(px(12.0));
        let busy = state.probe_busy.as_ref();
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

        let ready = !state.loading && state.error.is_none() && state.body.is_some() && state.loaded_for.as_deref() == Some(variant.as_str());
        let content = if ready { state.body.as_ref().and_then(|body| body.get("content")).and_then(Value::as_str).unwrap_or("").to_string() } else { String::new() };
        let empty = ready && content.trim().is_empty();
        let blocks = markdown::parse_portrait_markdown(&content);
        let toc = markdown::extract_toc(&blocks);

        let main: AnyElement = if let Some(error) = &state.error {
            let retry = button("portrait-retry", self.text("retry"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.load_portrait(cx))).into_any_element();
            div().flex().flex_col().gap(px(20.0)).child(banner(Tone::Danger, error.clone(), Some(retry), p)).into_any_element()
        } else if !ready {
            div().flex_1().min_h_0().into_any_element()
        } else if empty {
            self.empty_state(&variant, cx).into_any_element()
        } else {
            self.doc_card(&blocks).into_any_element()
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
