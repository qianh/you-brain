//! 导入会议纪要对话框和钉钉收件箱（网页 `MeetingImportDialog`、`DingTalkInbox`）。数据和请求体在 `meeting.rs`。
//! 只有本机的任务板有这个功能；项目选择用单选下拉（网页的选择器还能多选关联项目，这里保留草稿里已有的关联项目）。

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::Value;

use super::logic::{self, PRIORITY_KEYS};
use super::meeting::{self, DraftItem, Empty, ImportAction, ImportView, InboxErrorCode, MinutesPage};
use super::model::Action;
use super::render::local_offset;
use super::view::{Tab, Todos};
use super::widgets::{Tone, banner, disabled, segmented, select_popup, select_trigger};
use crate::deck::ui::{self, DialogParts, Variant, button, button_with_icon, color, field, field_label, icon};
use crate::theme::Palette;

const QUICK_WAIT: Duration = Duration::from_secs(60);
/// 分析、调整、读钉钉要调模型或外部服务，等得久一些。
const SLOW_WAIT: Duration = Duration::from_secs(300);
const FEEDBACK_MAX: usize = 3000;
const LINK_MAX: usize = 4096;
const QUERY_MAX: usize = 200;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Source {
    DingTalk,
    File,
}

#[derive(Clone, Copy, PartialEq)]
enum Busy {
    List,
    Import,
    Analyse,
    Revise,
    Confirm,
    Discard,
    Select,
    Load,
}

#[derive(Clone, PartialEq)]
enum Popup {
    Bulk,
    Project(String),
    Priority(String),
}

pub(super) struct Meeting {
    view: Option<ImportView>,
    error: Option<String>,
    /// 选好、还没导入的文件（名称、内容）。
    file: Option<(String, String)>,
    source: Option<Source>,
    show_recent: bool,
    link: Entity<InputState>,
    query: Entity<InputState>,
    feedback: Entity<TextareaState>,
    listed_query: String,
    meetings: Option<MinutesPage>,
    empty: Option<Empty>,
    bulk_project: String,
    busy: Option<Busy>,
    discarding: bool,
    popup: Option<Popup>,
    search_open: bool,
    /// 收件箱里每条听记勾选的行动项。
    checked: HashMap<String, HashSet<String>>,
    expanded: HashSet<String>,
    recent: Option<MinutesPage>,
    recent_loading: bool,
    recent_error: Option<String>,
    week_ending_at: String,
    _subscriptions: Vec<Subscription>,
}

/// 听记开始时间，按本机时区显示成 `2026-12-09 09:00`。
fn local_time(raw: &str) -> Option<String> {
    let iso = meeting::start_time_iso(raw)?;
    let ms = logic::parse_iso_ms(&iso)?;
    let shifted = meeting::iso_from_ms(ms + local_offset(ms / 1000) * 1000);
    Some(shifted[..16].replace('T', " "))
}

impl Todos {
    // ---- 打开、关闭、请求 ----

    pub(super) fn open_meeting(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let link = cx.new(|cx| InputState::new(window, cx).placeholder("https://shanji.dingtalk.com/…"));
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(self.text("tasksDingTalkQuery")));
        let feedback = cx.new(|cx| TextareaState::new(window, cx).rows(4).placeholder(self.text("tasksMeetingEditPlaceholder")));
        let mut subscriptions = Vec::new();
        for (input, max) in [(&link, LINK_MAX), (&query, QUERY_MAX)] {
            subscriptions.push(cx.subscribe_in(input, window, move |this, input, event: &InputEvent, window, cx| match event {
                InputEvent::Change => {
                    let value = input.read(cx).value();
                    if value.chars().count() > max {
                        let cut: String = value.chars().take(max).collect();
                        input.update(cx, |input, cx| input.set_value(cut, window, cx));
                    }
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => {
                    if input.entity_id() == this.meeting.as_ref().map_or(input.entity_id(), |m| m.link.entity_id()) {
                        this.load_link(window, cx);
                    } else {
                        this.search_meetings(None, window, cx);
                    }
                }
                _ => {}
            }));
        }
        subscriptions.push(cx.subscribe_in(&feedback, window, |_, input, event: &InputEvent, window, cx| {
            if let InputEvent::Change = event {
                let value = input.read(cx).value();
                if value.chars().count() > FEEDBACK_MAX {
                    let cut: String = value.chars().take(FEEDBACK_MAX).collect();
                    input.update(cx, |input, cx| input.set_value(cut, window, cx));
                }
                cx.notify();
            }
        }));
        self.meeting = Some(Meeting {
            view: None,
            error: None,
            file: None,
            source: None,
            show_recent: false,
            link,
            query,
            feedback,
            listed_query: String::new(),
            meetings: None,
            empty: None,
            bulk_project: String::new(),
            busy: None,
            discarding: false,
            popup: None,
            search_open: false,
            checked: HashMap::new(),
            expanded: HashSet::new(),
            recent: None,
            recent_loading: false,
            recent_error: None,
            week_ending_at: meeting::iso_from_ms(crate::app::now_ms()),
            _subscriptions: subscriptions,
        });
        self.load_import_view(window, cx);
        cx.notify();
    }

    pub(super) fn close_meeting(&mut self, cx: &mut Context<Self>) {
        if self.meeting.as_ref().is_some_and(|meeting| meeting.busy.is_none()) {
            self.meeting = None;
            cx.notify();
        }
    }

    /// 发请求（`body` 为 None 是 GET），回来时把结果交给 `done`；对话框已关就丢弃。
    fn call(
        &mut self,
        path: String,
        body: Option<Value>,
        wait: Duration,
        window: &mut Window,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self, Result<Value, String>, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move {
            match body {
                Some(body) => client.send_json_within("POST", &path, &body, wait),
                None => client.read_json(&path, wait),
            }
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = work.await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.meeting.is_some() {
                    done(this, result, window, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn load_import_view(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.call("/api/tasks/meeting-import".into(), None, QUICK_WAIT, window, cx, |this, result, _, _| {
            if let Some(meeting) = this.meeting.as_mut() {
                match result {
                    Ok(body) => meeting.view = Some(meeting::parse_import_view(&body)),
                    Err(error) => meeting.error = Some(error),
                }
            }
        });
    }

    /// 导入、分析、调整、选择、确认、放弃：同一时间只做一件。
    fn send(&mut self, action: ImportAction, window: &mut Window, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_mut().filter(|meeting| meeting.busy.is_none()) else { return };
        let (busy, wait) = match &action {
            ImportAction::Import { .. } | ImportAction::ImportDingTalk { .. } => (Busy::Import, SLOW_WAIT),
            ImportAction::Analyse { .. } => (Busy::Analyse, SLOW_WAIT),
            ImportAction::Revise { .. } => (Busy::Revise, SLOW_WAIT),
            ImportAction::Select { .. } => (Busy::Select, QUICK_WAIT),
            ImportAction::Discard { .. } => (Busy::Discard, QUICK_WAIT),
            ImportAction::Confirm { .. } => (Busy::Confirm, SLOW_WAIT),
        };
        meeting.busy = Some(busy);
        meeting.error = None;
        meeting.empty = None;
        meeting.popup = None;
        let consent = meeting.view.as_ref().and_then(|view| view.model.as_ref()).and_then(|model| model.consent_key.clone());
        let imports = matches!(action, ImportAction::Import { .. });
        let revises = matches!(action, ImportAction::Revise { .. });
        let discards = matches!(action, ImportAction::Discard { .. });
        let local = self.device_key();
        self.call("/api/tasks/meeting-import".into(), Some(action.body()), wait, window, cx, move |this, result, window, cx| {
            let Some(meeting) = this.meeting.as_mut() else { return };
            meeting.busy = None;
            match result {
                Ok(body) => {
                    let result = meeting::parse_import_result(&body);
                    meeting.view = Some(result.view.clone());
                    meeting.empty = result.empty;
                    if revises || discards {
                        meeting.feedback.update(cx, |input, cx| input.set_value("", window, cx));
                    }
                    if discards {
                        meeting.discarding = false;
                    }
                    if let Some((count, board)) = result.created {
                        this.boards.insert(local, super::model::parse_board(&board));
                        this.tab = Tab::Tasks;
                        this.project = "all".into();
                        this.status = "all".into();
                        this.meeting = None;
                        let text = this.text_with("tasksMeetingAdded", &[("count", &count.to_string())]);
                        this.show_toast(text, false, cx);
                        return;
                    }
                    // 文件导入后立刻分析（网页同样）。
                    if let (true, Some(key), Some(draft)) = (imports, consent, result.view.draft) {
                        meeting.file = None;
                        this.send(ImportAction::Analyse { id: draft.id, revision: draft.revision, consent_key: key }, window, cx);
                    }
                }
                Err(error) => {
                    meeting.error = Some(error);
                    // 草稿版本冲突或服务暂时不可用时，重新读一次当前草稿。
                    this.load_import_view(window, cx);
                }
            }
        });
    }

    fn select_items(&mut self, window: &mut Window, cx: &mut Context<Self>, change: impl Fn(&mut DraftItem)) {
        let Some(draft) = self.meeting.as_ref().and_then(|meeting| meeting.view.as_ref()).and_then(|view| view.draft.as_ref()) else { return };
        let mut items = draft.items.clone();
        items.iter_mut().for_each(change);
        let action = ImportAction::Select { id: draft.id.clone(), revision: draft.revision, items };
        self.send(action, window, cx);
    }

    fn analyse_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_ref() else { return };
        let Some(key) = meeting.view.as_ref().and_then(|view| view.model.as_ref()).and_then(|model| model.consent_key.clone()) else { return };
        let draft = meeting.view.as_ref().and_then(|view| view.draft.clone());
        let action = match (draft, meeting.file.clone()) {
            (Some(draft), _) => ImportAction::Analyse { id: draft.id, revision: draft.revision, consent_key: key },
            (None, Some((file_name, text))) => ImportAction::Import { file_name, text },
            _ => return,
        };
        self.send(action, window, cx);
    }

    fn load_link(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_ref() else { return };
        let url = meeting.link.read(cx).value().trim().to_string();
        if !url.is_empty() {
            self.send(ImportAction::ImportDingTalk { task_uuid: None, url: Some(url) }, window, cx);
        }
    }

    // ---- 文件 ----

    fn pick_import_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: false, prompt: Some(self.text("tasksMeetingFile").into()) });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(paths))) = picked.await {
                let _ = this.update(cx, |this, cx| this.load_import_file(paths, cx));
            }
        })
        .detach();
    }

    pub(super) fn load_import_file(&mut self, paths: Vec<std::path::PathBuf>, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_mut().filter(|meeting| meeting.busy.is_none()) else { return };
        meeting.error = None;
        meeting.file = None;
        let invalid = self.text("tasksMeetingFileInvalid");
        // 只收一个文件；先读文件头判断大小，避免把超大文件整个读进内存。
        let read = cx.background_executor().spawn(async move {
            let [path] = paths.as_slice() else { return None };
            let name = path.file_name()?.to_string_lossy().into_owned();
            let file = std::fs::File::open(path).ok()?;
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut std::io::Read::take(file, meeting::IMPORT_MAX_BYTES as u64 + 1), &mut bytes).ok()?;
            let text = meeting::read_import_file(&name, &bytes)?;
            Some((name, text))
        });
        cx.spawn(async move |this, cx| {
            let file = read.await;
            let _ = this.update(cx, |this, cx| {
                if let Some(meeting) = this.meeting.as_mut() {
                    match file {
                        Some(file) => meeting.file = Some(file),
                        None => meeting.error = Some(invalid),
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 听记搜索、最近 7 天 ----

    fn search_meetings(&mut self, cursor: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_mut().filter(|meeting| meeting.busy.is_none()) else { return };
        let keyword = if cursor.is_some() { meeting.listed_query.clone() } else { meeting.query.read(cx).value().trim().to_string() };
        meeting.busy = Some(Busy::List);
        meeting.error = None;
        meeting.empty = None;
        if cursor.is_none() {
            meeting.meetings = None;
        }
        let mut path = format!("/api/tasks/meeting-import/dingtalk?query={}", crate::deck::encode_query(&keyword));
        if let Some(cursor) = &cursor {
            path.push_str(&format!("&cursor={}", crate::deck::encode_query(cursor)));
        }
        let append = cursor.is_some();
        self.call(path, None, SLOW_WAIT, window, cx, move |this, result, _, _| {
            let Some(meeting) = this.meeting.as_mut() else { return };
            meeting.busy = None;
            match result {
                Ok(body) => {
                    let page = meeting::parse_minutes_page(&body);
                    meeting.listed_query = keyword;
                    match (&mut meeting.meetings, append) {
                        (Some(previous), true) => previous.append(page),
                        (slot, _) => *slot = Some(page),
                    }
                }
                Err(error) => meeting.error = Some(error),
            }
        });
    }

    fn load_recent(&mut self, cursor: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_mut().filter(|meeting| !meeting.recent_loading) else { return };
        meeting.recent_loading = true;
        meeting.recent_error = None;
        let mut path = format!("/api/tasks/meeting-import/dingtalk?weekEndingAt={}", crate::deck::encode_query(&meeting.week_ending_at));
        if let Some(cursor) = &cursor {
            path.push_str(&format!("&cursor={}", crate::deck::encode_query(cursor)));
        }
        self.call(path, None, SLOW_WAIT, window, cx, |this, result, _, _| {
            let Some(meeting) = this.meeting.as_mut() else { return };
            meeting.recent_loading = false;
            match result {
                Ok(body) => {
                    let page = meeting::parse_minutes_page(&body);
                    match &mut meeting.recent {
                        Some(previous) => previous.append(page),
                        slot => *slot = Some(page),
                    }
                }
                Err(error) => meeting.recent_error = Some(error),
            }
        });
    }

    fn show_recent(&mut self, recent: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(meeting) = self.meeting.as_mut() else { return };
        meeting.show_recent = recent;
        meeting.popup = None;
        if recent && meeting.recent.is_none() && !meeting.recent_loading {
            self.load_recent(None, window, cx);
        }
        cx.notify();
    }

    // ---- 收件箱操作 ----

    fn inbox_act(&mut self, make: impl FnOnce() -> Action, toast_count: Option<usize>, cx: &mut Context<Self>) {
        let action = make();
        let path = format!("/api/tasks/action{}", self.device_query_pub());
        let body = action.body();
        let text = toast_count.map(|count| self.text_with("tasksMeetingAdded", &[("count", &count.to_string())]));
        if toast_count.is_some() {
            self.reveal_all = true;
        }
        self.mutate(move |client| client.send_json_within("POST", &path, &body, Duration::from_secs(120)), move |_| text, None, cx);
    }

    fn toggle_checked(&mut self, task_uuid: &str, id: &str, cx: &mut Context<Self>) {
        if let Some(meeting) = self.meeting.as_mut() {
            let set = meeting.checked.entry(task_uuid.to_string()).or_default();
            if !set.remove(id) {
                set.insert(id.to_string());
            }
        }
        cx.notify();
    }

    // ---- 画面 ----

    fn current_source(&self, meeting: &Meeting, has_inbox: bool) -> Source {
        let draft_source = meeting.view.as_ref().and_then(|view| view.draft.as_ref()).map(|draft| if draft.dingtalk.is_some() { Source::DingTalk } else { Source::File });
        meeting.source.or(draft_source).unwrap_or(if has_inbox { Source::DingTalk } else { Source::File })
    }

    fn muted(&self, text: impl Into<SharedString>) -> Div {
        div().text_size(px(12.0)).line_height(px(18.6)).text_color(color(self.palette.text_3)).child(text.into())
    }

    fn text_field(&self, input: &Entity<InputState>, window: &Window, cx: &App, p: Palette, locked: bool) -> impl IntoElement {
        let focused = input.read(cx).focus_handle(cx).is_focused(window);
        field(focused, false, p).child(Input::new(input).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(locked))
    }

    fn minutes_row(&self, id: String, minutes: &meeting::Minutes, p: Palette, on_click: impl Fn(&mut Window, &mut App) + 'static, locked: bool) -> Stateful<Div> {
        let row = div()
            .id(SharedString::from(id))
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .min_h(px(32.0))
            .px(px(12.0))
            .rounded(px(8.0))
            .text_size(px(12.0))
            .text_color(color(p.text))
            .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(minutes.title.clone()))
            .when_some(minutes.start_time.as_deref().and_then(local_time), |row, time| row.child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).child(time)));
        if locked { row.opacity(0.5) } else { row.cursor_pointer().hover(move |row| row.bg(color(p.hover))).on_click(move |_, window, cx| on_click(window, cx)) }
    }

    fn minutes_list(&self, page: &MinutesPage, prefix: &'static str, open_source: bool, locked: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut list = div().flex().flex_col().gap(px(2.0)).p(px(4.0)).rounded(px(8.0)).border_1().border_color(color(p.border));
        for item in &page.items {
            let uuid = item.task_uuid.clone();
            let handler = cx.listener(move |this, _: &ClickEvent, window, cx| {
                if open_source {
                    cx.open_url(&meeting::minutes_url(&uuid));
                } else {
                    this.send(ImportAction::ImportDingTalk { task_uuid: Some(uuid.clone()), url: None }, window, cx);
                }
            });
            list = list.child(self.minutes_row(format!("{prefix}-{}", item.task_uuid), item, p, move |_, _| {}, locked).on_click(handler));
        }
        list
    }

    fn inbox_panel(&self, window: &Window, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        let meeting = self.meeting.as_ref()?;
        let inbox = self.board()?.inbox.as_ref()?;
        let busy = self.busy;
        let entity = cx.entity();
        let pending = self.text_with("tasksDingTalkPending", &[("count", &inbox.pending().to_string())]);
        let tabs = [(false, pending), (true, self.text("tasksDingTalkRecent"))];
        let switch = segmented("todos-inbox-tab", &tabs, &meeting.show_recent, p, move |recent, window, cx| entity.update(cx, |this, cx| this.show_recent(recent, window, cx)));
        let sync = button_with_icon("todos-inbox-sync", "refresh", self.text("tasksDingTalkSyncNow"), Variant::Ghost, true, p);
        let sync = if busy || inbox.needs_setup() || inbox.setup.is_some() || inbox.syncing { disabled(sync) } else { sync.on_click(cx.listener(|this, _, _, cx| this.inbox_act(|| Action::InboxSync, None, cx))) };
        let when = inbox.last_synced_at.as_deref().map(|at| logic::format_relative(Some(at), self.language, local_offset, crate::app::now_ms()));
        let toolbar = div().flex().flex_row().items_center().justify_between().gap(px(12.0)).child(switch).child(
            div().flex().flex_row().items_center().gap(px(8.0)).when_some(when, |row, when| row.child(div().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text_with("tasksDingTalkLastChecked", &[("when", &when)])))).child(sync),
        );
        let mut panel = div().flex().flex_col().gap(px(12.0)).child(toolbar);
        // 未安装/未登录时，提示里直接给处理按钮。
        let setup_button = inbox.error_code.map(|code| {
            let (id, key, action): (&'static str, &str, fn() -> Action) = match code {
                InboxErrorCode::NotInstalled => ("todos-inbox-install", "tasksDingTalkInstall", || Action::InboxInstall),
                InboxErrorCode::AuthRequired => ("todos-inbox-login", "tasksDingTalkLogin", || Action::InboxLogin),
            };
            let setup = button(id, self.text(key), Variant::Primary, true, p);
            (if busy { disabled(setup) } else { setup.on_click(cx.listener(move |this, _, _, cx| this.inbox_act(action, None, cx))) }).into_any_element()
        });
        if let Some(setup) = &inbox.setup {
            let key = if setup.installing { "tasksDingTalkInstalling" } else if setup.login_url.is_some() { "tasksDingTalkLoggingIn" } else { "tasksDingTalkPreparingLogin" };
            let link = setup.login_url.clone().map(|url| {
                div().id("todos-login-link").text_size(px(12.0)).text_color(color(p.accent)).cursor_pointer().on_click(move |_, _, cx| cx.open_url(&url)).child(self.text("tasksDingTalkLoginLink")).into_any_element()
            });
            panel = panel.child(banner(Tone::Info, self.text(key), link, p));
        } else if let Some(error) = inbox.error.as_ref().filter(|_| !inbox.syncing || setup_button.is_some()) {
            panel = panel.child(banner(Tone::Warn, error.clone(), setup_button, p));
        }
        if !meeting.show_recent {
            if inbox.meetings.is_empty() && inbox.error.is_none() && !inbox.syncing && inbox.setup.is_none() {
                panel = panel.child(self.muted(self.text("tasksDingTalkInboxEmpty")));
            }
            for item in &inbox.meetings {
                panel = panel.child(self.inbox_meeting(item, window, cx));
            }
        } else if !inbox.needs_setup() && inbox.setup.is_none() {
            if let Some(page) = &meeting.recent {
                if page.items.is_empty() && page.next_cursor.is_none() && !meeting.recent_loading {
                    panel = panel.child(self.muted(self.text("tasksDingTalkNoMeetings")));
                } else {
                    panel = panel.child(self.minutes_list(page, "todos-recent", true, false, cx));
                }
            }
            if meeting.recent_loading {
                panel = panel.child(self.muted(self.text("tasksDingTalkRecentLoading")));
            }
            if let Some(error) = &meeting.recent_error {
                let retry = button("todos-recent-retry", self.text("retry"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, window, cx| {
                    let cursor = this.meeting.as_ref().and_then(|meeting| meeting.recent.as_ref()).and_then(|page| page.next_cursor.clone());
                    this.load_recent(cursor, window, cx);
                }));
                panel = panel.child(banner(Tone::Warn, error.clone(), Some(retry.into_any_element()), p));
            } else if let Some(cursor) = meeting.recent.as_ref().and_then(|page| page.next_cursor.clone()) {
                let more = button("todos-recent-more", self.text("tasksDingTalkMore"), Variant::Secondary, true, p);
                panel = panel.child(div().flex().child(if meeting.recent_loading { disabled(more) } else { more.on_click(cx.listener(move |this, _, window, cx| this.load_recent(Some(cursor.clone()), window, cx))) }));
            }
        }
        Some(panel)
    }

    fn inbox_meeting(&self, item: &meeting::InboxMeeting, _window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let Some(meeting) = self.meeting.as_ref() else { return div() };
        let busy = self.busy;
        let open = meeting.expanded.contains(&item.task_uuid);
        let checked = meeting.checked.get(&item.task_uuid);
        let ids: Vec<String> = item.items.iter().filter(|row| checked.is_some_and(|set| set.contains(&row.id))).map(|row| row.id.clone()).collect();
        let uuid = item.task_uuid.clone();
        let head = div()
            .id(SharedString::from(format!("todos-inbox-head-{}", item.task_uuid)))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .h(px(36.0))
            .px(px(12.0))
            .cursor_pointer()
            .on_click(cx.listener({
                let uuid = uuid.clone();
                move |this, _, _, cx| {
                    if let Some(meeting) = this.meeting.as_mut() {
                        if !meeting.expanded.remove(&uuid) {
                            meeting.expanded.insert(uuid.clone());
                        }
                    }
                    cx.notify();
                }
            }))
            .child(icon(if open { "chevron-down" } else { "chevron-right" }, 14.0, p.text_3))
            .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(px(12.0)).font_weight(FontWeight::MEDIUM).text_color(color(p.text)).child(item.title.clone()))
            .child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text_with("tasksCount", &[("count", &item.items.len().to_string())])));
        let mut block = div().flex().flex_col().rounded(px(8.0)).border_1().border_color(color(p.border)).child(head);
        if open {
            let mut rows = div().flex().flex_col().gap(px(4.0)).px(px(12.0)).pb(px(8.0));
            for row in &item.items {
                let (uuid, id) = (item.task_uuid.clone(), row.id.clone());
                let on = checked.is_some_and(|set| set.contains(&row.id));
                let click = cx.listener(move |this, _, _, cx| {
                    if !this.busy {
                        this.toggle_checked(&uuid, &id, cx);
                    }
                });
                rows = rows.child(
                    div().id(SharedString::from(format!("todos-inbox-item-{}-{}", item.task_uuid, row.id))).flex().flex_row().items_start().gap(px(8.0)).py(px(4.0)).cursor_pointer().on_click(click)
                        .child(self.checkbox(on, p))
                        .child(div().flex_1().min_w_0().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text)).child(row.description.clone())),
                );
            }
            let source_uuid = item.task_uuid.clone();
            let ignore = button(SharedString::from(format!("todos-inbox-ignore-{}", item.task_uuid)), self.text("tasksDingTalkIgnoreSelected"), Variant::Ghost, true, p);
            let queue = button_with_icon(SharedString::from(format!("todos-inbox-queue-{}", item.task_uuid)), "check", self.text_with("tasksDingTalkQueueSelected", &[("count", &ids.len().to_string())]), Variant::Primary, true, p);
            let (ignore, queue) = if busy || ids.is_empty() {
                (disabled(ignore), disabled(queue))
            } else {
                let (uuid_a, ids_a) = (item.task_uuid.clone(), ids.clone());
                let (uuid_b, ids_b) = (item.task_uuid.clone(), ids.clone());
                (
                    ignore.on_click(cx.listener(move |this, _, _, cx| {
                        this.inbox_act(|| Action::InboxIgnore { task_uuid: uuid_a.clone(), ids: ids_a.clone() }, None, cx);
                        this.clear_checked(&uuid_a);
                    })),
                    queue.on_click(cx.listener(move |this, _, _, cx| {
                        let count = ids_b.len();
                        this.inbox_act(|| Action::InboxConfirm { task_uuid: uuid_b.clone(), ids: ids_b.clone() }, Some(count), cx);
                        this.clear_checked(&uuid_b);
                    })),
                )
            };
            block = block.child(rows).child(
                div().flex().flex_row().items_center().justify_between().gap(px(8.0)).px(px(12.0)).pb(px(8.0))
                    .child(div().id(SharedString::from(format!("todos-inbox-source-{}", item.task_uuid))).text_size(px(11.0)).text_color(color(p.accent)).cursor_pointer().on_click(move |_, _, cx| cx.open_url(&meeting::minutes_url(&source_uuid))).child(self.text("tasksDingTalkOpenSource")))
                    .child(div().flex().flex_row().gap(px(8.0)).child(ignore).child(queue)),
            );
        }
        block
    }

    fn clear_checked(&mut self, task_uuid: &str) {
        if let Some(meeting) = self.meeting.as_mut() {
            meeting.checked.remove(task_uuid);
        }
    }

    fn item_controls(&self, item: &DraftItem, locked: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let Some(meeting) = self.meeting.as_ref() else { return div() };
        let entity = cx.entity();
        let projects = self.board().map(|board| board.projects.clone()).unwrap_or_default();
        let mut options: Vec<(String, String)> = vec![(String::new(), self.text("tasksUnassigned"))];
        options.extend(projects.iter().map(|project| (project.id.clone(), project.name.clone())));
        let current = item.project_id.clone().unwrap_or_default();
        let label = options.iter().find(|(id, _)| *id == current).map(|(_, name)| name.clone()).unwrap_or_else(|| self.text("tasksUnknownProject"));
        let project_open = meeting.popup == Some(Popup::Project(item.id.clone()));
        let id = item.id.clone();
        let trigger = select_trigger(SharedString::from(format!("todos-item-project-{}", item.id)), label, project_open, p).on_click(cx.listener({
            let id = id.clone();
            move |this, _, _, cx| this.toggle_popup(Popup::Project(id.clone()), cx)
        }));
        let mut project_box = div().relative().flex_grow(3.0).flex_basis(px(0.0)).min_w_0().child(trigger);
        if project_open && !locked {
            let (pick, close, item_id) = (entity.clone(), entity.clone(), item.id.clone());
            project_box = project_box.child(select_popup("todos-item-project", &options, &current, p, move |value: String, window, cx| {
                let item_id = item_id.clone();
                pick.update(cx, |this, cx| this.select_items(window, cx, move |row| {
                    if row.id == item_id && row.project_id.clone().unwrap_or_default() != value {
                        row.project_id = (!value.is_empty()).then(|| value.clone());
                        row.related_project_ids.clear();
                    }
                }));
            }, move |_, cx| close.update(cx, |this, cx| this.close_popup(cx)), 12));
        }
        let priorities: Vec<(u8, String)> = PRIORITY_KEYS.iter().enumerate().map(|(index, key)| (index as u8, self.text(key))).collect();
        let priority_label = priorities.iter().find(|(value, _)| *value == item.priority).map(|(_, label)| label.clone()).unwrap_or_default();
        let priority_open = meeting.popup == Some(Popup::Priority(item.id.clone()));
        let trigger = select_trigger(SharedString::from(format!("todos-item-priority-{}", item.id)), priority_label, priority_open, p).on_click(cx.listener({
            let id = id.clone();
            move |this, _, _, cx| this.toggle_popup(Popup::Priority(id.clone()), cx)
        }));
        let mut priority_box = div().relative().flex_grow(2.0).flex_basis(px(0.0)).min_w(px(100.0)).child(trigger);
        if priority_open && !locked {
            let (pick, close, item_id) = (entity.clone(), entity, item.id.clone());
            priority_box = priority_box.child(select_popup("todos-item-priority", &priorities, &item.priority, p, move |value: u8, window, cx| {
                let item_id = item_id.clone();
                pick.update(cx, |this, cx| this.select_items(window, cx, move |row| {
                    if row.id == item_id {
                        row.priority = value;
                    }
                }));
            }, move |_, cx| close.update(cx, |this, cx| this.close_popup(cx)), 12));
        }
        div().flex().flex_row().gap(px(12.0)).child(project_box).child(priority_box)
    }

    fn toggle_popup(&mut self, popup: Popup, cx: &mut Context<Self>) {
        if let Some(meeting) = self.meeting.as_mut().filter(|meeting| meeting.busy.is_none() && !meeting.discarding) {
            meeting.popup = if meeting.popup.as_ref() == Some(&popup) { None } else { Some(popup) };
        }
        cx.notify();
    }

    fn close_popup(&mut self, cx: &mut Context<Self>) {
        if let Some(meeting) = self.meeting.as_mut() {
            meeting.popup = None;
        }
        cx.notify();
    }

    pub(super) fn meeting_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        let meeting = self.meeting.as_ref()?;
        let entity = cx.entity();
        let has_inbox = self.board().is_some_and(|board| board.inbox.is_some());
        let busy = meeting.busy;
        let locked = busy.is_some() || meeting.discarding;
        let draft_source = meeting.view.as_ref().and_then(|view| view.draft.as_ref()).map(|draft| if draft.dingtalk.is_some() { Source::DingTalk } else { Source::File });
        let source = self.current_source(meeting, has_inbox);
        let other_draft = draft_source.is_some_and(|draft| draft != source);
        let draft = if other_draft { None } else { meeting.view.as_ref().and_then(|view| view.draft.as_ref()) };
        let consent = meeting.view.as_ref().and_then(|view| view.model.as_ref()).and_then(|model| model.consent_key.clone());
        let model_name = meeting.view.as_ref().and_then(|view| view.model.as_ref()).map(|model| model.name.clone());
        let model_line = match (&consent, &model_name) {
            (Some(_), Some(name)) => self.text_with("tasksMeetingModel", &[("model", name)]),
            _ => self.text("tasksMeetingNoModel"),
        };
        let dingtalk_draft = draft.and_then(|draft| draft.dingtalk.clone());
        let selected = draft.map_or(0, |draft| draft.selected());
        let projects = self.board().map(|board| board.projects.clone()).unwrap_or_default();

        let mut body = div().flex().flex_col().gap(px(16.0));
        // 来源切换
        let sources = [(Source::DingTalk, self.text("tasksDingTalk")), (Source::File, self.text("tasksMeetingSourceFile"))];
        let switch_entity = entity.clone();
        body = body.child(div().flex().child(segmented("todos-meeting-source", &sources, &source, p, move |next, _, cx| {
            switch_entity.update(cx, |this, cx| {
                if let Some(meeting) = this.meeting.as_mut().filter(|meeting| meeting.busy.is_none() && !meeting.discarding) {
                    meeting.error = None;
                    meeting.empty = None;
                    meeting.popup = None;
                    meeting.source = Some(next);
                }
                cx.notify();
            })
        })));
        if source == Source::DingTalk {
            if let Some(panel) = self.inbox_panel(window, cx) {
                body = body.child(panel);
            }
        }
        if let Some(error) = &meeting.error {
            let retry = meeting.view.is_none().then(|| {
                button("todos-meeting-retry", self.text("retry"), Variant::Secondary, true, p)
                    .on_click(cx.listener(|this, _, window, cx| {
                        if let Some(meeting) = this.meeting.as_mut() {
                            meeting.error = None;
                        }
                        this.load_import_view(window, cx);
                    }))
                    .into_any_element()
            });
            body = body.child(banner(Tone::Danger, error.clone(), retry, p));
        }
        if meeting.view.is_none() && meeting.error.is_none() {
            body = body.child(div().py(px(24.0)).flex().justify_center().child(self.muted(self.text("loading"))));
        }
        if meeting.view.is_some() {
            if other_draft {
                let resume = button("todos-meeting-resume", self.text("tasksMeetingResumeDraft"), Variant::Secondary, true, p).on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(meeting) = this.meeting.as_mut() {
                        meeting.error = None;
                        meeting.source = draft_source;
                    }
                    cx.notify();
                }));
                body = body.child(banner(Tone::Info, self.text("tasksMeetingExistingDraft"), Some(resume.into_any_element()), p));
            }
            // 文件来源：选文件（也可以拖入）
            if draft.is_none() && !other_draft && source == Source::File {
                let pick = button_with_icon("todos-meeting-pick", "folder", self.text("tasksMeetingFile"), Variant::Secondary, false, p);
                let pick = if locked { disabled(pick) } else { pick.on_click(cx.listener(|this, _, window, cx| this.pick_import_file(window, cx))) };
                let hint = meeting.file.as_ref().map(|(name, _)| name.clone()).unwrap_or_else(|| self.text("tasksMeetingFileHint"));
                body = body.child(
                    div().id("todos-meeting-drop").flex().flex_row().items_center().gap(px(12.0)).p(px(16.0)).rounded(px(8.0)).border_1().border_color(color(p.border_strong)).bg(color(p.surface_2))
                        .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| this.load_import_file(paths.paths().to_vec(), cx)))
                        .child(pick)
                        .child(div().min_w_0().text_size(px(12.0)).text_color(color(p.text_2)).child(hint)),
                );
            }
            // 钉钉来源：搜索听记或粘贴链接
            if draft.is_none() && !other_draft && source == Source::DingTalk {
                let open = meeting.search_open;
                let toggle = div().id("todos-meeting-extra").flex().flex_row().items_center().gap(px(6.0)).cursor_pointer().text_size(px(12.0)).text_color(color(p.text_2))
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(meeting) = this.meeting.as_mut() {
                            meeting.search_open = !meeting.search_open;
                        }
                        cx.notify();
                    }))
                    .child(icon(if open { "chevron-down" } else { "chevron-right" }, 14.0, p.text_3))
                    .child(self.text("tasksDingTalkSearchOrLink"));
                let mut extra = div().flex().flex_col().gap(px(12.0)).child(toggle);
                if open {
                    let load = button("todos-link-load", self.text("tasksDingTalkLoad"), Variant::Secondary, false, p);
                    let load = if locked || meeting.link.read(cx).value().trim().is_empty() { disabled(load) } else { load.on_click(cx.listener(|this, _, window, cx| this.load_link(window, cx))) };
                    let search = button_with_icon("todos-meeting-search", "search", self.text("tasksDingTalkSearch"), Variant::Secondary, false, p);
                    let search = if locked { disabled(search) } else { search.on_click(cx.listener(|this, _, window, cx| this.search_meetings(None, window, cx))) };
                    extra = extra
                        .child(div().flex().flex_col().gap(px(8.0)).child(field_label(self.text("tasksDingTalkLink"), p)).child(div().flex().flex_row().gap(px(8.0)).items_center().child(div().flex_1().child(self.text_field(&meeting.link, window, cx, p, locked))).child(load)))
                        .child(div().flex().flex_col().gap(px(8.0)).child(field_label(self.text("tasksDingTalkQuery"), p)).child(div().flex().flex_row().gap(px(8.0)).items_center().child(div().flex_1().child(self.text_field(&meeting.query, window, cx, p, locked))).child(search)));
                    if let Some(empty) = meeting.empty {
                        extra = extra.child(banner(Tone::Info, self.text(if empty == Empty::NoActions { "tasksDingTalkNoActions" } else { "tasksDingTalkAllImported" }), None, p));
                    }
                    if busy == Some(Busy::Import) {
                        extra = extra.child(self.muted(self.text("tasksDingTalkLoading")));
                    }
                    if let Some(page) = &meeting.meetings {
                        if page.items.is_empty() {
                            if busy.is_none() {
                                extra = extra.child(self.muted(self.text("tasksDingTalkNoMeetings")));
                            }
                        } else {
                            extra = extra.child(self.minutes_list(page, "todos-found", false, locked, cx));
                        }
                        if let Some(cursor) = page.next_cursor.clone() {
                            let more = button("todos-found-more", self.text("tasksDingTalkMore"), Variant::Secondary, true, p);
                            let stale = meeting.query.read(cx).value().trim() != meeting.listed_query;
                            extra = extra.child(div().flex().child(if locked || stale { disabled(more) } else { more.on_click(cx.listener(move |this, _, window, cx| this.search_meetings(Some(cursor.clone()), window, cx))) }));
                        }
                    }
                }
                body = body.child(extra);
            }
            if let Some(draft) = draft {
                let origin = match &dingtalk_draft {
                    Some((uuid, title)) => {
                        let uuid = uuid.clone();
                        div().id("todos-draft-source").text_size(px(12.0)).text_color(color(p.accent)).cursor_pointer().on_click(move |_, _, cx| cx.open_url(&meeting::minutes_url(&uuid))).child(self.text_with("tasksDingTalkSource", &[("title", title)])).into_any_element()
                    }
                    None => div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(draft.file_name.clone()).into_any_element(),
                };
                body = body.child(div().flex().flex_row().items_center().gap(px(8.0)).child(icon("file", 14.0, p.text_3)).child(origin));
                if !draft.analysed {
                    body = body.child(self.muted(self.text("tasksMeetingPending")));
                }
            }
            if busy == Some(Busy::Analyse) {
                body = body.child(self.muted(self.text("tasksMeetingAnalysing")));
            }
            if meeting.discarding {
                body = body.child(banner(Tone::Warn, self.text(if dingtalk_draft.is_some() { "tasksDingTalkDiscardHint" } else { "tasksMeetingDiscardHint" }), None, p));
            }
            if let Some(draft) = draft.filter(|draft| draft.analysed) {
                body = body.child(self.draft_review(draft, &projects, dingtalk_draft.is_some(), consent.is_some(), &model_line, window, cx));
            } else if draft.is_some() || (source == Source::File && !other_draft) {
                body = body.child(self.muted(model_line.clone()));
            }
        }

        // 页脚
        let entity_close = entity.clone();
        let mut footer = div().flex_wrap().justify_between();
        if draft.is_some_and(|draft| draft.analysed) && selected > 0 && !meeting.discarding {
            footer = footer.child(div().flex_1().min_w_0().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text(if dingtalk_draft.is_some() { "tasksDingTalkQueueHint" } else { "tasksMeetingQueueHint" })));
        }
        if let Some(draft) = draft.filter(|_| !meeting.discarding) {
            let _ = draft;
            let discard = button_with_icon("todos-meeting-discard", "trash", self.text("tasksMeetingDiscard"), Variant::Ghost, false, p);
            footer = footer.child(if busy.is_some() { disabled(discard) } else { discard.on_click(cx.listener(|this, _, _, cx| {
                if let Some(meeting) = this.meeting.as_mut() {
                    meeting.discarding = true;
                    meeting.popup = None;
                }
                cx.notify();
            })) });
        }
        let mut actions = div().flex().flex_row().gap(px(8.0));
        if meeting.discarding {
            let cancel = button("todos-discard-cancel", self.text("cancel"), Variant::Ghost, false, p);
            let confirm = button("todos-discard-confirm", self.text("tasksMeetingDiscard"), Variant::Secondary, false, p);
            let target = draft.map(|draft| (draft.id.clone(), draft.revision));
            actions = actions
                .child(if busy.is_some() { disabled(cancel) } else { cancel.on_click(cx.listener(|this, _, _, cx| {
                    if let Some(meeting) = this.meeting.as_mut() {
                        meeting.discarding = false;
                    }
                    cx.notify();
                })) })
                .child(match target {
                    Some((id, revision)) if busy.is_none() => confirm.on_click(cx.listener(move |this, _, window, cx| this.send(ImportAction::Discard { id: id.clone(), revision }, window, cx))),
                    _ => disabled(confirm),
                });
        } else {
            let close = button("todos-meeting-close", self.text("tasksMeetingClose"), Variant::Ghost, false, p);
            actions = actions.child(if busy.is_some() { disabled(close) } else { close.on_click(cx.listener(|this, _, _, cx| this.close_meeting(cx))) });
            if let Some(draft) = draft.filter(|draft| draft.analysed) {
                let confirm = button("todos-meeting-confirm", self.text_with("tasksMeetingConfirm", &[("count", &selected.to_string())]), Variant::Primary, false, p);
                let (id, revision) = (draft.id.clone(), draft.revision);
                actions = actions.child(if locked || selected == 0 { disabled(confirm) } else { confirm.on_click(cx.listener(move |this, _, window, cx| this.send(ImportAction::Confirm { id: id.clone(), revision }, window, cx))) });
            } else if draft.is_some() || (source == Source::File && !other_draft) {
                let analyse = button("todos-meeting-analyse", self.text("tasksMeetingAnalyse"), Variant::Primary, false, p);
                let ready = meeting.view.is_some() && (meeting.file.is_some() || draft.is_some()) && consent.is_some();
                actions = actions.child(if locked || !ready { disabled(analyse) } else { analyse.on_click(cx.listener(|this, _, window, cx| this.analyse_draft(window, cx))) });
            }
        }
        footer = footer.child(actions);
        Some(ui::modal_sized(
            "todos-meeting",
            window,
            p,
            DialogParts { title: self.text("tasksMeetingImport").into(), description: None, body: Some(body.into_any_element()), footer, wide: true },
            1000.0,
            move |_, cx| entity_close.update(cx, |this, cx| this.close_meeting(cx)),
        ))
    }

    /// 分析完的草稿：左边是待确认的条目，文件来源的右边是澄清问题和给 AI 的调整意见。
    #[allow(clippy::too_many_arguments)]
    fn draft_review(&self, draft: &meeting::Draft, projects: &[super::model::Project], dingtalk: bool, consent: bool, model_line: &str, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let Some(meeting) = self.meeting.as_ref() else { return div() };
        let busy = meeting.busy;
        let locked = busy.is_some() || meeting.discarding;
        let entity = cx.entity();
        let selected = draft.selected();
        let mut items = div().flex().flex_col().gap(px(12.0)).min_w_0().flex_1().child(
            div().flex().flex_row().items_baseline().justify_between()
                .child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(self.text("tasksMeetingItems")))
                .child(div().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text_with("tasksMeetingSelected", &[("count", &selected.to_string())]))),
        );
        if draft.items.is_empty() {
            items = items.child(self.muted(self.text("tasksMeetingNoItems")));
        } else {
            if !projects.is_empty() {
                let mut options: Vec<(String, String)> = vec![(String::new(), self.text("tasksUnassigned"))];
                options.extend(projects.iter().map(|project| (project.id.clone(), project.name.clone())));
                let label = options.iter().find(|(id, _)| *id == meeting.bulk_project).map(|(_, name)| name.clone()).unwrap_or_default();
                let open = meeting.popup == Some(Popup::Bulk);
                let trigger = select_trigger("todos-bulk-project", label, open, p).on_click(cx.listener(|this, _, _, cx| this.toggle_popup(Popup::Bulk, cx)));
                let mut bulk = div().relative().w(px(240.0)).child(trigger);
                if open && !locked {
                    let (pick, close) = (entity.clone(), entity.clone());
                    bulk = bulk.child(select_popup("todos-bulk", &options, &meeting.bulk_project, p, move |value: String, _, cx| pick.update(cx, |this, cx| {
                        if let Some(meeting) = this.meeting.as_mut() {
                            meeting.bulk_project = value;
                            meeting.popup = None;
                        }
                        cx.notify();
                    }), move |_, cx| close.update(cx, |this, cx| this.close_popup(cx)), 12));
                }
                let apply = button("todos-bulk-apply", self.text("tasksMeetingApplyProject"), Variant::Secondary, true, p);
                let apply = if locked || selected == 0 { disabled(apply) } else {
                    apply.on_click(cx.listener(|this, _, window, cx| {
                        let project = this.meeting.as_ref().map(|meeting| meeting.bulk_project.clone()).unwrap_or_default();
                        this.select_items(window, cx, move |row| {
                            if row.selected {
                                row.project_id = (!project.is_empty()).then(|| project.clone());
                                row.related_project_ids.clear();
                            }
                        });
                    }))
                };
                items = items.child(div().flex().flex_row().items_center().gap(px(8.0)).child(field_label(self.text("tasksMeetingBulkProject"), p)).child(bulk).child(apply));
            }
            for (index, item) in draft.items.iter().enumerate() {
                let id = item.id.clone();
                let on = item.selected;
                let toggle = cx.listener(move |this, _, window, cx| {
                    if this.meeting.as_ref().is_some_and(|meeting| meeting.busy.is_none() && !meeting.discarding) {
                        let id = id.clone();
                        this.select_items(window, cx, move |row| {
                            if row.id == id {
                                row.selected = !row.selected;
                            }
                        });
                    }
                });
                let mut card = div().flex().flex_col().gap(px(8.0)).p(px(12.0)).rounded(px(8.0)).border_1().border_color(color(p.border)).child(
                    div().id(SharedString::from(format!("todos-draft-item-{}", item.id))).flex().flex_row().items_start().gap(px(8.0)).cursor_pointer().on_click(toggle)
                        .child(self.checkbox(on, p))
                        .child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).mt(px(2.0)).child(format!("{:02}", index + 1)))
                        .child(div().flex_1().min_w_0().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(item.title.clone())),
                );
                if !dingtalk || item.description != item.title {
                    card = card.child(div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(item.description.clone()));
                }
                if !dingtalk {
                    card = card.child(match &item.quote {
                        Some(quote) => div().pl(px(10.0)).border_l_2().border_color(color(p.border_strong)).text_size(px(11.0)).line_height(px(17.0)).text_color(color(p.text_3)).child(format!("{}：{quote}", self.text("tasksMeetingSource"))),
                        None => div().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text("tasksMeetingUserSource")),
                    });
                }
                items = items.child(card.child(self.item_controls(item, locked, cx)));
            }
        }
        let mut review = div().flex().flex_row().items_start().gap(px(20.0)).child(items);
        if !dingtalk {
            let mut aside = div().flex().flex_col().gap(px(12.0)).w(px(280.0)).flex_none();
            if !draft.questions.is_empty() {
                let mut questions = div().flex().flex_col().gap(px(4.0)).child(div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(self.text("tasksMeetingQuestions")));
                for question in &draft.questions {
                    questions = questions.child(div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(format!("• {question}")));
                }
                aside = aside.child(questions);
            }
            if let Some(text) = &draft.clarification {
                aside = aside.child(banner(Tone::Warn, text.clone(), None, p));
            }
            if !draft.message.is_empty() {
                aside = aside.child(self.muted(draft.message.clone()));
            }
            let focused = meeting.feedback.read(cx).focus_handle(cx).is_focused(window);
            let has_feedback = !meeting.feedback.read(cx).value().trim().is_empty();
            let revise = button("todos-meeting-revise", self.text("tasksMeetingRevise"), Variant::Secondary, false, p);
            let (id, revision) = (draft.id.clone(), draft.revision);
            let revise = if locked || !has_feedback || !consent { disabled(revise) } else {
                revise.on_click(cx.listener(move |this, _, window, cx| {
                    let Some(meeting) = this.meeting.as_ref() else { return };
                    let key = meeting.view.as_ref().and_then(|view| view.model.as_ref()).and_then(|model| model.consent_key.clone());
                    let feedback = meeting.feedback.read(cx).value().trim().to_string();
                    if let (Some(consent_key), false) = (key, feedback.is_empty()) {
                        this.send(ImportAction::Revise { id: id.clone(), revision, consent_key, feedback }, window, cx);
                    }
                }))
            };
            aside = aside
                .child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.text("tasksMeetingEdit")))
                .child(
                    div().min_h(px(80.0)).px(px(12.0)).py(px(8.0)).rounded(px(8.0)).border_1().border_color(color(if focused { p.accent } else { 0x00000000 })).bg(color(if focused { p.surface } else { p.surface_2 }))
                        .text_size(px(12.0)).text_color(color(p.text))
                        .child(Textarea::new(&meeting.feedback).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(locked || !consent)),
                )
                .child(div().flex().flex_row().items_center().gap(px(8.0)).child(revise).when(busy == Some(Busy::Revise), |row| row.child(self.muted(self.text("tasksMeetingRevising")))))
                .child(self.muted(model_line.to_string()));
            review = review.child(aside);
        }
        review
    }
}
