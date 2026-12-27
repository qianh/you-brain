//! 状态页界面（网页 `pages/status.tsx`、`status/`）：页头、概况横幅、需要处理、统计四格、连接、来源采集、错误日志。
//! 规则在 `logic.rs`，数据解析在 `model.rs`。

use std::time::{Duration, Instant};

use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};
use you_brain_desktop_core::client::ClientError;

use super::logic::{self, ConsolidationView, DotTone, HeroFault, HeroInput, HeroKind, Screen, SyncTone, WarningAction, WebLine};
use super::model::{self, Status};
use crate::deck::Endpoint;
use crate::deck::ui::{Variant, button, button_with_icon, color, icon};
use crate::settings::account::{DriveState, drive_email, drive_state};
use crate::settings::capture_view::source_tile_sized;
use crate::settings::logic::source_label;
use crate::settings::t;
use crate::theme::Palette;
use crate::todos::logic::format_relative;
use crate::todos::local_offset;
use crate::todos::widgets::{Tone, banner, disabled};
use crate::topbar::Language;

const POLL: Duration = Duration::from_secs(5);
const CONFIG_POLL: Duration = Duration::from_secs(30);
const SYNC_WAIT: Duration = Duration::from_secs(30);
/// 登录接口会阻塞到用户在浏览器里完成授权。
const LOGIN_WAIT: Duration = Duration::from_secs(600);
const TOAST_FOR: Duration = Duration::from_secs(4);
const PAGE_PAD: f32 = 20.0;

pub enum StatusEvent {
    /// 站内链接：设置分区、搜索页。
    Navigate(String),
}

struct Toast {
    id: u64,
    message: String,
    danger: bool,
}

pub struct StatusPage {
    endpoint: Endpoint,
    language: Language,
    palette: Palette,
    visible: bool,
    status: Option<Status>,
    /// 设置里各来源的开关；读不到时来源卡按固定来源列出。
    sources: Option<Vec<(String, bool)>>,
    capture_filter: Option<bool>,
    loading: bool,
    error: Option<String>,
    refreshing: bool,
    syncing: bool,
    login_busy: bool,
    sequence: u64,
    last_load: Option<Instant>,
    last_config: Option<Instant>,
    toast: Option<Toast>,
    toast_seq: u64,
    scroll: ScrollHandle,
}

impl EventEmitter<StatusEvent> for StatusPage {}

impl StatusPage {
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, cx: &mut Context<Self>) -> Self {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(500)).await;
                if this.update(cx, |this, cx| this.tick(cx)).is_err() {
                    return;
                }
            }
        })
        .detach();
        Self {
            endpoint,
            language,
            palette,
            visible: false,
            status: None,
            sources: None,
            capture_filter: None,
            loading: true,
            error: None,
            refreshing: false,
            syncing: false,
            login_busy: false,
            sequence: 0,
            last_load: None,
            last_config: None,
            toast: None,
            toast_seq: 0,
            scroll: ScrollHandle::new(),
        }
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.last_load = None;
            self.last_config = None;
            self.tick(cx);
        }
        cx.notify();
    }

    pub fn set_palette(&mut self, palette: Palette, cx: &mut Context<Self>) {
        self.palette = palette;
        cx.notify();
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        cx.notify();
    }

    /// 外壳的「刷新」：重新读状态和设置。
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.load(false, true, cx);
    }

    fn text(&self, key: &str) -> String {
        t(self.language, key, &[])
    }

    fn text_with(&self, key: &str, params: &[(&str, &str)]) -> String {
        t(self.language, key, params)
    }

    fn rel(&self, iso: Option<&str>) -> String {
        format_relative(iso, self.language, local_offset, now_ms())
    }

    // ---- 读取 ----

    fn tick(&mut self, cx: &mut Context<Self>) {
        if !self.visible {
            return;
        }
        let now = Instant::now();
        if self.last_load.is_none_or(|at| now.duration_since(at) >= POLL) {
            self.last_load = Some(now);
            let with_config = self.last_config.is_none_or(|at| now.duration_since(at) >= CONFIG_POLL);
            if with_config {
                self.last_config = Some(now);
            }
            self.load(false, with_config, cx);
        }
    }

    /// `manual` 是点了「刷新」：读失败要提示（网页 `refresh`）。
    fn load(&mut self, manual: bool, with_config: bool, cx: &mut Context<Self>) {
        if manual {
            self.refreshing = true;
        }
        self.sequence += 1;
        let mine = self.sequence;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move {
            let status = client.get_json("/api/status");
            let config = with_config.then(|| client.get_json("/api/config").ok());
            (status, config)
        });
        cx.spawn(async move |this, cx| {
            let (status, config) = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence {
                    return;
                }
                this.loading = false;
                this.refreshing = false;
                let failed = status.is_err();
                match status {
                    Ok(value) => {
                        this.status = Some(model::parse(&value));
                        this.error = None;
                    }
                    Err(ClientError::Unreachable) => this.error = Some("daemon_unreachable".into()),
                    Err(other) => this.error = Some(other.to_string()),
                }
                if let Some(Some(config)) = config {
                    this.sources = model::source_enabled(&config);
                }
                if manual && failed {
                    this.push_toast(this.text("refreshFailed"), true, cx);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 操作 ----

    fn open(&mut self, path: &str, cx: &mut Context<Self>) {
        cx.emit(StatusEvent::Navigate(path.to_string()));
    }

    fn push_toast(&mut self, message: String, danger: bool, cx: &mut Context<Self>) {
        self.toast_seq += 1;
        let id = self.toast_seq;
        self.toast = Some(Toast { id, message, danger });
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(TOAST_FOR).await;
            let _ = this.update(cx, |this, cx| {
                if this.toast.as_ref().is_some_and(|toast| toast.id == id) {
                    this.toast = None;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn sync(&mut self, cx: &mut Context<Self>) {
        if self.syncing {
            return;
        }
        self.syncing = true;
        let client = self.endpoint.client();
        let result = cx.background_executor().spawn(async move { client.send_json_within("POST", "/api/actions/sync", &json!({}), SYNC_WAIT) });
        cx.spawn(async move |this, cx| {
            let result = result.await;
            let _ = this.update(cx, |this, cx| {
                this.syncing = false;
                match result {
                    Ok(body) if body.get("started").and_then(Value::as_bool) == Some(true) => {
                        this.push_toast(this.text("syncStarted"), false, cx);
                        this.load(false, false, cx);
                    }
                    _ => this.push_toast(this.text("syncFailed"), true, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn login(&mut self, cx: &mut Context<Self>) {
        if self.login_busy {
            return;
        }
        self.login_busy = true;
        let client = self.endpoint.client();
        let result = cx.background_executor().spawn(async move { client.send_json_within("POST", "/api/actions/google-login", &json!({}), LOGIN_WAIT) });
        cx.spawn(async move |this, cx| {
            let result = result.await;
            let _ = this.update(cx, |this, cx| {
                this.login_busy = false;
                match result {
                    Ok(body) => {
                        let message = body.get("message").and_then(Value::as_str).unwrap_or("").to_string();
                        this.push_toast(if message.is_empty() { this.text("loginStarted") } else { message }, false, cx);
                        this.load(false, false, cx);
                    }
                    Err(message) => this.push_toast(if message.trim().is_empty() { this.text("actionFailed") } else { message }, true, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

// ---- 小零件 ----

fn card(p: Palette) -> Div {
    div().flex().flex_col().min_w_0().overflow_hidden().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface))
}

/// 把 `top` 按比例叠在 `base` 上（RGBA，各通道线性混合）；网页横幅是从色块渐变到透明，取一个居中的底色近似。
fn mix(base: u32, top: u32, ratio: f32) -> u32 {
    let channel = |shift: u32| {
        let (a, b) = (((base >> shift) & 0xff) as f32, ((top >> shift) & 0xff) as f32);
        (a + (b - a) * ratio).round() as u32 & 0xff
    };
    (channel(24) << 24) | (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

fn dot_color(tone: DotTone, p: Palette) -> u32 {
    match tone {
        DotTone::Ok => p.success,
        DotTone::Warn => p.warn,
        DotTone::Bad => p.danger,
        DotTone::Muted => p.text_3,
    }
}

/// 一个小圆点加一句话（`DotText`）。
fn dot_text(tone: DotTone, text: String, p: Palette) -> Div {
    div().flex().flex_row().items_center().gap(px(4.0)).min_w_0().child(div().flex_none().size(px(6.0)).rounded_full().bg(color(dot_color(tone, p)))).child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(text))
}

fn chip(text: String, tone: Option<DotTone>, p: Palette) -> Div {
    let (fg, bg, border) = match tone {
        Some(DotTone::Ok) => (p.success_text, p.success_soft, p.success_soft),
        Some(DotTone::Warn) => (p.warn_text, p.warn_soft, p.warn_soft),
        _ => (p.text_2, p.surface_2, p.border),
    };
    div().flex_none().flex().items_center().h(px(20.0)).px(px(7.0)).rounded(px(6.0)).border_1().border_color(color(border)).bg(color(bg)).text_color(color(fg)).text_size(px(10.0)).font_weight(FontWeight::MEDIUM).whitespace_nowrap().child(text)
}

fn tile(inner: AnyElement, p: Palette) -> Div {
    div().flex_none().flex().items_center().justify_center().size(px(32.0)).rounded(px(8.0)).border_1().border_color(color(p.border)).bg(color(p.surface_2)).text_color(color(p.text_2)).child(inner)
}

/// 一行（`Row`）：图标块、标题加副标题、右侧附件。
fn row(first: bool, mark: AnyElement, title: String, subtitle: Div, trailing: Option<Div>, p: Palette) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(12.0))
        .min_h(px(56.0))
        .px(px(16.0))
        .py(px(11.0))
        .when(!first, |row| row.border_t_1().border_color(color(p.border)))
        .child(mark)
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .flex_1()
                .min_w_0()
                .child(div().text_size(px(13.0)).line_height(px(18.0)).font_weight(FontWeight::MEDIUM).overflow_hidden().whitespace_nowrap().child(title))
                .child(div().min_w_0().text_size(px(12.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(subtitle)),
        )
        .children(trailing)
}

fn section(title: String, actions: Option<AnyElement>, body: AnyElement) -> Div {
    div()
        .flex()
        .flex_col()
        .gap(px(8.0))
        .child(div().flex().flex_row().items_center().justify_between().gap(px(12.0)).min_h(px(28.0)).child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).child(title)).children(actions))
        .child(body)
}

impl StatusPage {
    // ---- 页头 ----

    fn header(&self, ready: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut actions = div().flex_none().flex().flex_row().items_center().gap(px(8.0));
        if ready {
            let refresh = button_with_icon("status-refresh", "refresh", self.text("reload"), Variant::Secondary, false, p);
            let refresh = if self.refreshing { disabled(refresh) } else { refresh.on_click(cx.listener(|this, _, _, cx| this.load(true, true, cx))) };
            let sync = button_with_icon("status-sync", "refresh", self.text("cmdSync"), Variant::Primary, false, p);
            let sync = if self.syncing { disabled(sync) } else { sync.on_click(cx.listener(|this, _, _, cx| this.sync(cx))) };
            actions = actions.child(refresh).child(sync);
        }
        div()
            .flex()
            .flex_row()
            .items_start()
            .justify_between()
            .gap(px(16.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .min_w_0()
                    .child(div().text_size(px(17.0)).line_height(px(21.25)).font_weight(FontWeight::SEMIBOLD).child(self.text("statusPage")))
                    .child(div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(self.text("statusLead"))),
            )
            .child(actions)
    }

    fn empty_state(&self, icon_name: &str, title: String, body: Option<String>, action: Option<AnyElement>) -> Div {
        let p = self.palette;
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(8.0))
            .pt(px(16.0))
            .child(div().size(px(48.0)).flex().items_center().justify_center().rounded(px(12.0)).bg(color(p.surface_2)).child(icon(icon_name, 24.0, p.text_2)))
            .child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).child(title))
            .children(body.map(|body| div().max_w(px(420.0)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(body)))
            .children(action.map(|action| div().mt(px(8.0)).child(action)))
    }

    // ---- 派生数据 ----

    fn drive_state_of(status: &Status) -> DriveState {
        drive_state(status.drive_reachable, &drive_email(status.account_email.as_deref()))
    }

    fn consolidation_view_of(status: &Status) -> ConsolidationView {
        logic::consolidation_view(status.consolidation_present, status.consolidation_enabled, status.consolidation_status.as_deref(), status.consolidation_stale, status.consolidation_finished_at.as_deref())
    }

    // ---- 概况横幅 ----

    fn hero(&self, status: &Status, kind: HeroKind, fault: Option<HeroFault>, attention_count: usize, line: &logic::SyncLine) -> Div {
        let p = self.palette;
        let refine_error = status.refine_error.as_deref().map(str::trim).unwrap_or("");
        let (title, body) = match kind {
            HeroKind::Loading => (self.text("statusLoadingTitle"), self.text("statusLoadingBody")),
            HeroKind::Danger => match fault {
                Some(HeroFault::Refine) => (self.text("statusRefineBroken"), if refine_error.is_empty() { self.text("statusRefineBroken") } else { refine_error.to_string() }),
                Some(HeroFault::Drive) => (self.text("statusDriveOffline"), self.text("statusDriveOfflineBody")),
                _ => (self.text("statusSyncBroken"), line.message.clone().unwrap_or_else(|| self.text("statusSyncBrokenBody"))),
            },
            HeroKind::Warn => (self.text_with("statusNeedsWork", &[("count", &attention_count.to_string())]), self.text("statusNeedsWorkBody")),
            HeroKind::Ok => (self.text("statusAllClear"), self.text("statusAllClearBody")),
        };
        let (wash, ink, glyph) = match kind {
            HeroKind::Ok => (p.success_soft, p.success, "check"),
            HeroKind::Warn => (p.warn_soft, p.warn, "alert"),
            HeroKind::Danger => (p.danger_soft, p.danger, "x"),
            HeroKind::Loading => (p.surface_2, p.text_2, "activity"),
        };
        let (sync_label, sync_value) = match line.tone {
            SyncTone::Bad => (self.text("statusSyncErrorLabel"), line.at.as_deref().map(|at| self.text_with("statusSyncFailedAt", &[("time", &self.rel(Some(at)))]))),
            SyncTone::Ok => (self.text("lastSync"), Some(self.rel(line.at.as_deref()))),
            SyncTone::Muted => (self.text("lastSync"), Some(self.text("neverSynced"))),
        };
        let mut sync = div().flex_none().flex().flex_col().items_end().gap(px(2.0)).child(div().text_size(px(10.0)).line_height(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text_3)).child(sync_label));
        if let Some(message) = &line.message {
            sync = sync.child(div().max_w(px(256.0)).text_size(px(12.0)).line_height(px(16.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.danger)).child(message.clone()));
        } else if let Some(value) = sync_value {
            sync = sync.child(div().text_size(px(12.0)).line_height(px(16.0)).font_weight(FontWeight::MEDIUM).child(value));
        }
        div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(16.0))
            .min_w_0()
            .p(px(20.0))
            .border_l_4()
            .border_color(color(ink))
            .bg(color(mix(p.surface, wash, 0.5)))
            .child(div().flex_none().size(px(48.0)).flex().items_center().justify_center().rounded_full().bg(color(wash)).child(icon(glyph, 20.0, ink)))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .flex_1()
                    .min_w_0()
                    .child(div().text_size(px(15.0)).line_height(px(22.0)).font_weight(FontWeight::SEMIBOLD).child(title))
                    .child(div().text_size(px(13.0)).line_height(px(20.0)).text_color(color(p.text_2)).child(body)),
            )
            .child(sync)
    }

    // ---- 需要处理 ----

    fn attention(&self, items: &[logic::AttentionItem], cx: &mut Context<Self>) -> Option<Div> {
        if items.is_empty() {
            return None;
        }
        let p = self.palette;
        let mut list = div().flex().flex_col().gap(px(8.0));
        for (index, item) in items.iter().enumerate() {
            let action = match item.action {
                WarningAction::None => None,
                WarningAction::Sync => {
                    let sync = button(("status-attn-sync", index), self.text("cmdSync"), Variant::Ghost, true, p);
                    Some(if self.syncing { disabled(sync) } else { sync.on_click(cx.listener(|this, _, _, cx| this.sync(cx))) })
                }
                WarningAction::Model => Some(button(("status-attn-model", index), self.text("statusModelSettings"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.open("/settings?section=model", cx)))),
                WarningAction::Login => {
                    let login = button(("status-attn-login", index), self.text("statusGoLogin"), Variant::Ghost, true, p);
                    Some(if self.login_busy { disabled(login) } else { login.on_click(cx.listener(|this, _, _, cx| this.login(cx))) })
                }
            };
            list = list.child(banner(Tone::Warn, item.message.clone(), action.map(IntoElement::into_any_element), p));
        }
        Some(section(self.text("statusNeedsTitle"), None, list.into_any_element()))
    }

    // ---- 统计 ----

    #[allow(clippy::too_many_arguments)]
    fn stat_block(&self, id: &'static str, value: String, label: String, hint: String, compact: bool, last: bool, on_select: Option<&'static str>, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let label = if self.language == Language::En { label.to_uppercase() } else { label };
        let block = div()
            .id(id)
            .flex_1()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .min_w_0()
            .p(px(16.0))
            .when(!last, |block| block.border_r_1().border_color(color(p.border)))
            .child(div().text_size(px(if compact { 14.0 } else { 24.0 })).line_height(px(if compact { 19.0 } else { 26.4 })).font_weight(FontWeight::SEMIBOLD).child(value))
            .child(div().text_size(px(10.0)).line_height(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text_3)).child(label))
            .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(hint));
        match on_select {
            Some(path) => block.cursor_pointer().hover(move |block| block.bg(color(p.surface_2))).on_click(cx.listener(move |this, _, _, cx| this.open(path, cx))),
            None => block,
        }
    }

    fn consolidation_hint(&self, view: ConsolidationView, status: &Status) -> String {
        match view {
            ConsolidationView::Disabled | ConsolidationView::Unknown => self.text("statusConsolidationOff"),
            ConsolidationView::Stale => self.text("consolidationStale"),
            _ => match status.consolidation_finished_at.as_deref().filter(|at| !at.is_empty()) {
                Some(at) => self.text_with("statusLastRun", &[("time", &self.rel(Some(at)))]),
                None => self.text("consolidationNever"),
            },
        }
    }

    fn stats(&self, status: &Status, view: ConsolidationView, cx: &mut Context<Self>) -> Div {
        let sessions_first = status.pending_outbox_sessions > 0;
        let pending_value = if sessions_first { status.pending_outbox_sessions } else { status.pending_outbox };
        let pending_hint = if status.pending_outbox == 0 {
            self.text("statusAllSynced")
        } else if sessions_first {
            self.text_with("outboxSessionLine", &[("sessions", &status.pending_outbox_sessions.to_string()), ("count", &status.pending_outbox.to_string())])
        } else {
            self.text_with("outboxLine", &[("count", &status.pending_outbox.to_string())])
        };
        let docs_hint = match status.search_progress {
            Some((done, total)) => self.text_with("statusIndexing", &[("done", &done.to_string()), ("total", &total.to_string())]),
            None if status.search_ready => self.text("statusIndexReady"),
            None => self.text("notReady"),
        };
        let refine_hint = if status.refine_pending == 0 { self.text("statusNoBacklog") } else { self.text_with("statusRefineBusy", &[("count", &status.refine_pending.to_string())]) };
        let off = matches!(view, ConsolidationView::Disabled | ConsolidationView::Unknown);
        let grid = div()
            .flex()
            .flex_row()
            .child(self.stat_block("status-stat-pending", pending_value.to_string(), self.text("statPending"), pending_hint, false, false, None, cx))
            .child(self.stat_block("status-stat-docs", status.search_documents.to_string(), self.text("statusStatDocs"), docs_hint, false, false, Some("/search"), cx))
            .child(self.stat_block("status-stat-refine", status.refine_pending.to_string(), self.text("statusStatRefine"), refine_hint, false, false, None, cx))
            .child(self.stat_block("status-stat-daily", self.text(if off { "disabledLabel" } else { "statusEnabled" }), self.text("statusStatDaily"), self.consolidation_hint(view, status), true, true, Some("/settings?section=capture"), cx));
        card(self.palette).child(grid)
    }

    // ---- 连接 ----

    fn mark_icon(&self, name: &str) -> AnyElement {
        tile(icon(name, 16.0, self.palette.text_2).into_any_element(), self.palette).into_any_element()
    }

    fn drive_line(&self, status: &Status) -> String {
        let email = drive_email(status.account_email.as_deref());
        match Self::drive_state_of(status) {
            DriveState::Connected if email.is_empty() => self.text("driveOk"),
            DriveState::Connected => format!("{} · {email}", self.text("driveOk")),
            DriveState::Offline => format!("{} · {email}", self.text("driveDown")),
            DriveState::SignedOut => self.text("driveSignedOutLine"),
            DriveState::Checking => self.text("driveCheckingLine"),
        }
    }

    fn connections(&self, status: &Status, view: ConsolidationView) -> Div {
        let p = self.palette;
        let docs = self.text_with("documents", &[("count", &status.search_documents.to_string())]);
        let search = match status.search_progress {
            Some((done, total)) => format!("{} · {docs}", self.text_with("statusIndexing", &[("done", &done.to_string()), ("total", &total.to_string())])),
            None if status.search_ready => format!("{} · {docs}", self.text("ready")),
            None if status.search_documents > 0 => format!("{} · {docs}", self.text("notReady")),
            None => self.text("notReady"),
        };
        let refine_error = status.refine_error.as_deref().map(str::trim).unwrap_or("");
        let refine = if !refine_error.is_empty() {
            refine_error.to_string()
        } else if status.refine_pending == 0 {
            self.text("statusRefineIdle")
        } else {
            self.text_with("statusRefineBusy", &[("count", &status.refine_pending.to_string())])
        };
        let letter = div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child("G");
        let mut rows = card(p)
            .child(row(true, tile(letter.into_any_element(), p).into_any_element(), self.text("statusDrive"), dot_text(logic::drive_tone(Self::drive_state_of(status)), self.drive_line(status), p), None, p))
            .child(row(false, self.mark_icon("search"), self.text("searchIndex"), dot_text(logic::search_tone(status.search_ready, status.search_documents), search, p), None, p))
            .child(row(false, self.mark_icon("sparkles"), self.text("groupRefine"), dot_text(logic::refine_tone(status.refine_pending, status.refine_error.as_deref()), refine, p), None, p));
        match logic::web_session_line(status.web_is_local_processor, status.web_pending) {
            WebLine::Hidden => {}
            WebLine::Pending(count) => rows = rows.child(row(false, self.mark_icon("globe"), self.text("statusWebTitle"), dot_text(DotTone::Warn, self.text_with("statusWebPending", &[("count", &count.to_string())]), p), None, p)),
            WebLine::Done => rows = rows.child(row(false, self.mark_icon("globe"), self.text("statusWebTitle"), dot_text(DotTone::Ok, self.text("statusWebDone"), p), None, p)),
        }
        let enabled = !matches!(view, ConsolidationView::Disabled | ConsolidationView::Unknown);
        let text = if !enabled {
            self.text("statusConsolidationOff")
        } else {
            match status.consolidation_finished_at.as_deref().filter(|at| !at.is_empty()) {
                Some(at) => self.text_with("statusLastRun", &[("time", &self.rel(Some(at)))]),
                None => self.text("consolidationNever"),
            }
        };
        let tone = match view {
            ConsolidationView::Stale => DotTone::Warn,
            ConsolidationView::Ready => DotTone::Ok,
            _ => DotTone::Muted,
        };
        let badge = chip(self.text(if enabled { "statusEnabled" } else { "disabledLabel" }), if view == ConsolidationView::Stale { Some(DotTone::Warn) } else if enabled { Some(DotTone::Ok) } else { None }, p);
        rows = rows.child(row(false, self.mark_icon("calendar"), self.text("statusStatDaily"), dot_text(tone, text, p), Some(div().flex_none().child(badge)), p));
        rows
    }

    // ---- 来源采集 ----

    fn capture_card(&self, view: &logic::CaptureView) -> Div {
        let p = self.palette;
        let name = source_label(&view.source).to_string();
        let state = match (&view.error, &view.last_capture_at) {
            (Some(error), _) if !error.is_empty() => error.clone(),
            (_, Some(at)) => format!("{} {}", self.text("statusLastCapture"), self.rel(Some(at))),
            _ => self.text("capturedNever"),
        };
        let top = div()
            .flex()
            .flex_row()
            .items_start()
            .gap(px(12.0))
            .min_w_0()
            .child(source_tile_sized(&view.source, p, 32.0, 8.0, 16.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .flex_1()
                    .min_w_0()
                    .child(div().text_size(px(13.0)).line_height(px(18.0)).font_weight(FontWeight::MEDIUM).overflow_hidden().whitespace_nowrap().child(name))
                    .child(div().flex().flex_row().items_start().gap(px(4.0)).text_size(px(12.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(div().flex_none().mt(px(5.0)).size(px(6.0)).rounded_full().bg(color(dot_color(logic::capture_tone(view), p)))).child(div().min_w_0().child(state))),
            )
            .child(chip(self.text(if view.enabled { "statusEnabled" } else { "disabledLabel" }), None, p));
        let mut body = card(p).flex_1().gap(px(8.0)).p(px(16.0)).child(top);
        if let Some(count) = view.count {
            body = body.child(div().text_size(px(12.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(self.text_with("statusCapturedCount", &[("count", &count.to_string())])));
        }
        body
    }

    fn captures(&self, status: &Status, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut rows = logic::capture_views(&status.captures, &status.capture_counts, self.sources.as_deref());
        let mut filters = div().flex().flex_row().flex_wrap().gap(px(6.0));
        for (key, value) in [("filterAll", None), ("statusEnabled", Some(true)), ("disabledLabel", Some(false))] {
            let count = rows.iter().filter(|row| value.is_none_or(|enabled| row.enabled == enabled)).count();
            let label = format!("{} {count}", self.text(key));
            let variant = if self.capture_filter == value { Variant::Secondary } else { Variant::Ghost };
            filters = filters.child(button(key, label, variant, true, p).on_click(cx.listener(move |this, _, _, cx| {
                this.capture_filter = value;
                cx.notify();
            })));
        }
        rows.retain(|row| self.capture_filter.is_none_or(|enabled| row.enabled == enabled));
        let settings = button_with_icon("status-capture-settings", "chevron-right", self.text("statusCaptureSettings"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.open("/settings?section=capture", cx)));
        let body: AnyElement = if rows.is_empty() {
            self.empty_state("inbox", self.text("emptyCaptures"), None, None).into_any_element()
        } else {
            let width = f32::from(window.viewport_size().width) - crate::topbar::RAIL_WIDTH - PAGE_PAD * 2.0;
            let columns = ((width / 300.0).floor() as usize).clamp(1, 4);
            let mut grid = div().flex().flex_col().gap(px(12.0));
            for chunk in rows.chunks(columns) {
                let mut line = div().flex().flex_row().gap(px(12.0)).items_stretch();
                for view in chunk {
                    line = line.child(div().flex().flex_col().flex_1().min_w_0().child(self.capture_card(view)));
                }
                for _ in chunk.len()..columns {
                    line = line.child(div().flex_1().min_w_0());
                }
                grid = grid.child(line);
            }
            grid.into_any_element()
        };
        section(self.text("statusSources"), Some(settings.into_any_element()), div().flex().flex_col().gap(px(10.0)).child(filters).child(body).into_any_element())
    }

    // ---- 错误日志 ----

    fn logs(&self, logs: &[&(Option<String>, String)]) -> Option<Div> {
        if logs.is_empty() {
            return None;
        }
        let p = self.palette;
        let mut list = card(p);
        for (index, (at, message)) in logs.iter().map(|entry| (&entry.0, &entry.1)).enumerate() {
            let when = match at {
                Some(at) => self.rel(Some(at)),
                None => self.text("noneYet"),
            };
            let mark = div().flex_none().size(px(6.0)).rounded_full().bg(color(p.warn)).into_any_element();
            list = list.child(row(index == 0, div().flex_none().w(px(32.0)).flex().items_center().justify_center().child(mark).into_any_element(), message.clone(), div().child(when), None, p));
        }
        Some(section(self.text("errorLog"), None, list.into_any_element()))
    }

    // ---- 提示条 ----

    fn toast_view(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let p = self.palette;
        let toast = self.toast.as_ref()?;
        let tint = if toast.danger { p.danger } else { p.success };
        let close = div()
            .id("status-toast-close")
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .size(px(20.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .hover(move |close| close.bg(color(p.hover)))
            .child(icon("x", 12.0, p.text_3))
            .on_click(cx.listener(|this, _, _, cx| {
                this.toast = None;
                cx.notify();
            }));
        Some(
            div()
                .absolute()
                .bottom(px(24.0))
                .left_0()
                .w_full()
                .flex()
                .justify_center()
                .child(
                    div()
                        .occlude()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(10.0))
                        .max_w(px(480.0))
                        .px(px(14.0))
                        .py(px(8.0))
                        .rounded(px(10.0))
                        .border_1()
                        .border_color(color(p.border_strong))
                        .bg(color(p.surface))
                        .shadow(vec![BoxShadow { color: color(p.shadow_pop).into(), offset: point(px(0.0), px(6.0)), blur_radius: px(20.0), spread_radius: px(0.0), inset: false }])
                        .text_size(px(12.0))
                        .text_color(color(p.text))
                        .child(div().flex_none().size(px(8.0)).rounded_full().bg(color(tint)))
                        .child(div().min_w_0().child(toast.message.clone()))
                        .child(close),
                )
                .into_any_element(),
        )
    }
}

impl Render for StatusPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let screen = logic::screen(self.loading, self.status.is_some(), self.error.as_deref());
        let mut children: Vec<AnyElement> = Vec::new();
        match (screen, self.status.clone()) {
            (Screen::Offline, _) => {
                let reconnect = button("status-reconnect", self.text("statusReconnect"), Variant::Primary, false, p);
                let reconnect = if self.refreshing { disabled(reconnect) } else { reconnect.on_click(cx.listener(|this, _, _, cx| this.load(true, true, cx))) };
                children.push(self.empty_state("activity", self.text("statusOfflineTitle"), Some(self.text("statusOfflineBody")), Some(reconnect.into_any_element())).into_any_element());
            }
            (Screen::Error, _) => {
                let retry = button("status-retry", self.text("retry"), Variant::Primary, false, p);
                let retry = if self.refreshing { disabled(retry) } else { retry.on_click(cx.listener(|this, _, _, cx| this.load(true, true, cx))) };
                children.push(self.empty_state("alert-circle", self.text("statusUnavailable"), Some(self.text("statusUnavailableBody")), Some(retry.into_any_element())).into_any_element());
            }
            (Screen::Ready, Some(status)) => {
                let view = Self::consolidation_view_of(&status);
                let drive = Self::drive_state_of(&status);
                let codes: Vec<&str> = status.warnings.iter().map(|warning| warning.code.as_str()).collect();
                let warnings = logic::with_drive_signed_out_warning(
                    &logic::with_consolidation_warning(&status.warnings, view == ConsolidationView::Stale, &self.text("consolidationStale")),
                    logic::needs_drive_login(drive, &codes),
                    &self.text("statusDriveSignedOut"),
                );
                let items = logic::attention_items(&warnings);
                let line = logic::sync_line(status.sync_error.as_deref(), status.sync_error_at.as_deref(), status.last_sync_at.as_deref());
                let hero_input = HeroInput { has_status: true, drive_reachable: status.drive_reachable, drive_email: status.account_email.as_deref(), refine_error: status.refine_error.as_deref(), sync_error: line.message.as_deref(), warning_count: items.len() };
                let (kind, fault) = (logic::hero_kind(&hero_input), logic::hero_fault(&hero_input));
                children.push(self.hero(&status, kind, fault, items.len(), &line).flex_none().into_any_element());
                if let Some(attention) = self.attention(&items, cx) {
                    children.push(attention.flex_none().into_any_element());
                }
                children.push(self.stats(&status, view, cx).flex_none().into_any_element());
                children.push(section(self.text("statusConnections"), None, self.connections(&status, view).into_any_element()).flex_none().into_any_element());
                children.push(self.captures(&status, window, cx).flex_none().into_any_element());
                let logs = logic::logs_beside_warnings(&status.logs, &warnings);
                if let Some(logs) = self.logs(&logs) {
                    children.push(logs.flex_none().into_any_element());
                }
            }
            _ => {}
        }
        div()
            .relative()
            .size_full()
            .bg(color(if p.theme.is_dark() { p.bg } else { p.surface }))
            .text_color(color(p.text))
            .font_family(".SystemUIFont")
            .flex().flex_col()
            .child(self.header(screen == Screen::Ready, cx).flex_none().px(px(PAGE_PAD)).py(px(14.0)).border_b_1().border_color(color(p.border)).bg(color(p.surface)))
            .child(div().id("status-scroll").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.scroll).flex().flex_col().gap(px(24.0)).px(px(PAGE_PAD)).py(px(16.0)).children(children))
            .children(self.toast_view(cx))
    }
}
