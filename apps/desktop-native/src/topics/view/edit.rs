//! 话题页的写操作（网页 `use-topic-actions.ts`、`topic-dialogs.tsx` 和详情里各块的编辑部分）：
//! 改名、改状态、别名增删、待办完成/放弃、加结论、合并、拆分、复制链接，以及撤销提示。
//!
//! 和网页一样先改界面再发请求（乐观更新），失败就恢复并提示；每次写操作都占用 `busy`，
//! 期间各个控件不可点。请求成功后重新读列表和这条话题的详情。

use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use serde_json::{Value, json};

use super::*;
use crate::deck::ui::{self, DialogParts, button_with_icon, field, field_label};
use crate::todos::widgets::{disabled, select_popup, select_trigger};
use logic::{AliasChange, ListPatch};

/// 提示条上「撤销」要做的事。
#[derive(Clone)]
pub(super) enum Undo {
    Rename { name: String, aliases: Vec<String>, message: String },
    Status { status: Status, label: String },
    Todo { todo_id: String, text: String, to: String },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ToastTone {
    Success,
    Danger,
}

pub(super) struct Toast {
    id: u64,
    message: String,
    tone: ToastTone,
    undo: Option<Undo>,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum AliasSaving {
    Add,
    Remove(String),
}

pub(super) struct MergeForm {
    target: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SplitKind {
    Create,
    Assign,
}

pub(super) struct SplitForm {
    key: String,
    title: String,
    kind: SplitKind,
    target: String,
}

#[derive(Clone)]
enum SplitTarget {
    Create(String),
    Assign(String),
}

/// 写请求成功后读回来的列表和详情。
struct Fresh {
    list: Option<Value>,
    detail: Option<Value>,
}

type Done = Box<dyn FnOnce(&mut Topics, bool, &mut Context<Topics>)>;

fn noop() -> Done {
    Box::new(|_, _, _| {})
}

const TOAST_MS: u64 = 6000;
const TOAST_FAIL_MS: u64 = 7000;
const QUOTE_MAX: usize = 36;

pub(super) struct Edit {
    pub(super) busy: bool,
    epoch: u64,
    /// 刚把历史区的话题改回「进行中」：提示它还在历史区。
    pub(super) note_topic: Option<String>,
    patch: Option<ListPatch>,
    pub(super) renaming: bool,
    rename: Entity<InputState>,
    status_open: bool,
    menu_open: bool,
    alias_adding: bool,
    alias: Entity<InputState>,
    alias_saving: Option<AliasSaving>,
    conclusion_open: bool,
    /// 上一条结论提交成功，下次打开表单时清掉草稿。
    conclusion_clear: bool,
    conclusion: Entity<TextareaState>,
    conclusion_session: String,
    conclusion_select: bool,
    merge: Option<MergeForm>,
    split: Option<SplitForm>,
    pick_query: Entity<InputState>,
    split_name: Entity<InputState>,
    session_menu: Option<usize>,
    toast: Option<Toast>,
    toast_seq: u64,
}

impl Edit {
    pub(super) fn new(language: Language, window: &mut Window, cx: &mut Context<Topics>) -> Self {
        let rename = cx.new(|cx| InputState::new(window, cx));
        let alias = cx.new(|cx| InputState::new(window, cx).placeholder(t(language, "aliasPlaceholder", &[])));
        let conclusion = cx.new(|cx| TextareaState::new(window, cx).rows(3).placeholder(t(language, "conclusionPlaceholder", &[])));
        let pick_query = cx.new(|cx| InputState::new(window, cx).placeholder(t(language, "searchTopics", &[])));
        let split_name = cx.new(|cx| InputState::new(window, cx).placeholder(t(language, "topicName", &[])));
        cx.subscribe_in(&rename, window, |this, _, event: &InputEvent, _, cx| match event {
            InputEvent::PressEnter { .. } | InputEvent::Blur => this.commit_rename(cx),
            _ => {}
        })
        .detach();
        cx.subscribe_in(&alias, window, |this, _, event: &InputEvent, _, cx| match event {
            InputEvent::PressEnter { .. } | InputEvent::Blur => this.commit_alias(cx),
            _ => {}
        })
        .detach();
        for input in [&pick_query, &split_name] {
            cx.subscribe_in(input, window, |_, _, event: &InputEvent, _, cx| {
                if let InputEvent::Change = event {
                    cx.notify();
                }
            })
            .detach();
        }
        cx.observe(&conclusion, |_, _, cx| cx.notify()).detach();
        Self {
            busy: false,
            epoch: 0,
            note_topic: None,
            patch: None,
            renaming: false,
            rename,
            status_open: false,
            menu_open: false,
            alias_adding: false,
            alias,
            alias_saving: None,
            conclusion_open: false,
            conclusion_clear: false,
            conclusion,
            conclusion_session: String::new(),
            conclusion_select: false,
            merge: None,
            split: None,
            pick_query,
            split_name,
            session_menu: None,
            toast: None,
            toast_seq: 0,
        }
    }

    /// 换了话题：各处草稿和弹出层都收起来（网页各块的 `useEffect([topicId])`）。
    pub(super) fn reset_for_topic(&mut self) {
        self.renaming = false;
        self.status_open = false;
        self.menu_open = false;
        self.alias_adding = false;
        self.alias_saving = None;
        self.conclusion_open = false;
        self.conclusion_select = false;
        self.merge = None;
        self.split = None;
        self.session_menu = None;
    }
}

// ---- 请求 ----

impl Topics {
    /// 把还没落地的乐观改动盖到列表上（轮询读回来的列表是旧的）。
    pub(super) fn apply_patch_to_list(&mut self) {
        let patch = self.edit.patch.clone();
        if patch.is_none() {
            return;
        }
        for topic in &mut self.topics {
            logic::apply_list_patch(topic, patch.as_ref());
        }
    }

    fn quote(&self, text: &str) -> String {
        logic::toast_quote(text, QUOTE_MAX)
    }

    /// 发一个写请求，成功就接着读列表和 `reread` 这条话题的详情；`finish` 收到 `None` 表示写失败。
    fn send(&mut self, path: String, body: Value, reread: String, cx: &mut Context<Self>, finish: impl FnOnce(&mut Self, Option<Fresh>, &mut Context<Self>) + 'static) {
        let client = self.endpoint.client();
        let detail_path = format!("/api/topics/{}", crate::deck::encode_query(&reread));
        let work = cx.background_executor().spawn(async move {
            client.send_json("POST", &path, &body).ok()?;
            let list = client.get_json("/api/topics").ok();
            let detail = client.get_json(&detail_path).ok();
            Some(Fresh { list, detail })
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                finish(this, result, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn topic_path(id: &str) -> String {
        format!("/api/topics/{}", crate::deck::encode_query(id))
    }

    /// 收下读回来的列表，返回读回来的详情。
    fn adopt(&mut self, fresh: &Fresh) -> Option<Detail> {
        if let Some(list) = &fresh.list {
            self.topics = model::parse_topics(list);
            self.loaded = true;
            self.apply_patch_to_list();
        }
        fresh.detail.as_ref().and_then(model::parse_detail)
    }

    fn begin(&mut self) -> u64 {
        self.edit.epoch += 1;
        self.edit.busy = true;
        self.edit.epoch
    }

    /// 写失败：恢复到改之前，提示一声，下一次轮询把列表读回真实状态。
    fn fail(&mut self, previous: Option<Detail>, cx: &mut Context<Self>) {
        if let Some(previous) = previous {
            if self.detail.as_ref().is_some_and(|detail| detail.id == previous.id) {
                self.detail = Some(previous);
            }
        }
        self.edit.patch = None;
        self.last_load = None;
        self.push_toast(self.text("saveFailedRestored"), ToastTone::Danger, TOAST_FAIL_MS, None, cx);
    }

    pub(super) fn push_toast(&mut self, message: String, tone: ToastTone, millis: u64, undo: Option<Undo>, cx: &mut Context<Self>) {
        self.edit.toast_seq += 1;
        let id = self.edit.toast_seq;
        self.edit.toast = Some(Toast { id, message, tone, undo });
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(millis)).await;
            let _ = this.update(cx, |this, cx| {
                if this.edit.toast.as_ref().is_some_and(|toast| toast.id == id) {
                    this.edit.toast = None;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn run_undo(&mut self, undo: Undo, cx: &mut Context<Self>) {
        if self.edit.busy {
            return;
        }
        self.edit.toast = None;
        match undo {
            Undo::Rename { name, aliases, message } => self.rename_with(name, aliases, message, None, noop(), cx),
            Undo::Status { status, label } => self.restore_status(status, label, cx),
            Undo::Todo { todo_id, text, to } => self.restore_todo(todo_id, text, to, cx),
        }
        cx.notify();
    }

    // ---- 改名、别名 ----

    fn rename_with(&mut self, name: String, aliases: Vec<String>, announce: String, undo: Option<Undo>, on_done: Done, cx: &mut Context<Self>) {
        let (Some(current), next) = (self.detail.clone(), name.trim().to_string()) else { return on_done(self, false, cx) };
        if next.is_empty() {
            return on_done(self, false, cx);
        }
        let token = self.begin();
        let id = current.id.clone();
        if let Some(detail) = self.detail.as_mut() {
            detail.name = next.clone();
            detail.aliases = aliases.clone();
            detail.user_locked = true;
        }
        self.edit.patch = Some(ListPatch { topic_id: id.clone(), name: Some(next.clone()), aliases: Some(aliases.clone()), ..Default::default() });
        self.apply_patch_to_list();
        let body = json!({ "op": "rename", "name": next, "aliases": aliases });
        self.send(Self::topic_path(&id), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh);
                    if this.edit.epoch == token {
                        if let Some(detail) = detail.filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str())) {
                            this.detail = Some(detail);
                        }
                        this.edit.patch = None;
                    }
                    this.push_toast(announce, ToastTone::Success, TOAST_MS, undo, cx);
                    on_done(this, true, cx);
                }
                None => {
                    if this.edit.epoch == token {
                        this.fail(Some(current), cx);
                    }
                    on_done(this, false, cx);
                }
            }
        });
        cx.notify();
    }

    pub(super) fn start_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.edit.busy {
            return;
        }
        let Some(name) = self.detail.as_ref().map(|detail| detail.name.clone()) else { return };
        self.edit.renaming = true;
        let input = self.edit.rename.clone();
        input.update(cx, |input, cx| {
            input.set_value(name, window, cx);
            input.focus(window, cx);
        });
        // 输入框画出来以后再全选，否则选区不显示。
        cx.defer_in(window, move |_, window, cx| input.update(cx, |input, cx| input.select_all(window, cx)));
        cx.notify();
    }

    pub(super) fn cancel_rename(&mut self, cx: &mut Context<Self>) {
        if self.edit.renaming {
            self.edit.renaming = false;
            cx.notify();
        }
    }

    fn commit_rename(&mut self, cx: &mut Context<Self>) {
        if !self.edit.renaming {
            return;
        }
        self.edit.renaming = false;
        let next = self.edit.rename.read(cx).value().trim().to_string();
        let Some(current) = self.detail.clone() else { return };
        cx.notify();
        if next.is_empty() || next == current.name {
            return;
        }
        let announce = self.text_with("renamedAs", &[("name", &self.quote(&next))]);
        let undo = Undo::Rename { name: current.name.clone(), aliases: current.aliases.clone(), message: self.text_with("renameRestored", &[("name", &self.quote(&current.name))]) };
        self.rename_with(next, current.aliases, announce, Some(undo), noop(), cx);
    }

    fn change_aliases(&mut self, aliases: Vec<String>, add: bool, name: &str, on_done: Done, cx: &mut Context<Self>) {
        let Some(current) = self.detail.clone() else { return on_done(self, false, cx) };
        let quoted = self.quote(name);
        let announce = self.text_with(if add { "aliasAdded" } else { "aliasRemoved" }, &[("name", &quoted)]);
        let undo = Undo::Rename { name: current.name.clone(), aliases: current.aliases.clone(), message: self.text("aliasesRestored") };
        self.rename_with(current.name, aliases, announce, Some(undo), on_done, cx);
    }

    fn start_alias(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.edit.busy {
            return;
        }
        self.edit.alias_adding = true;
        let input = self.edit.alias.clone();
        input.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.focus(window, cx);
        });
        cx.notify();
    }

    pub(super) fn cancel_alias(&mut self, cx: &mut Context<Self>) {
        if self.edit.alias_adding && self.edit.alias_saving.is_none() {
            self.edit.alias_adding = false;
            cx.notify();
        }
    }

    fn commit_alias(&mut self, cx: &mut Context<Self>) {
        if !self.edit.alias_adding || self.edit.alias_saving.is_some() {
            return;
        }
        let Some(current) = self.detail.clone() else { return };
        let draft = self.edit.alias.read(cx).value().trim().to_string();
        let Some(next) = logic::next_aliases(&current.aliases, AliasChange::Add(&draft)) else {
            // 空的或已经有了：收起输入框，已有的提一声（不然像点击被吞了）。
            self.edit.alias_adding = false;
            if !draft.is_empty() {
                self.push_toast(self.text_with("aliasExists", &[("name", &draft)]), ToastTone::Danger, TOAST_MS, None, cx);
            }
            cx.notify();
            return;
        };
        self.edit.alias_saving = Some(AliasSaving::Add);
        self.change_aliases(
            next,
            true,
            &draft,
            Box::new(|this, ok, cx| {
                this.edit.alias_saving = None;
                // 失败时留着输入框让人改了再试。
                this.edit.alias_adding = !ok;
                cx.notify();
            }),
            cx,
        );
    }

    fn remove_alias(&mut self, name: &str, cx: &mut Context<Self>) {
        if self.edit.busy || self.edit.alias_saving.is_some() {
            return;
        }
        let Some(current) = self.detail.clone() else { return };
        let Some(next) = logic::next_aliases(&current.aliases, AliasChange::Remove(name)) else { return };
        self.edit.alias_saving = Some(AliasSaving::Remove(name.to_string()));
        self.change_aliases(
            next,
            false,
            name,
            Box::new(|this, _, cx| {
                this.edit.alias_saving = None;
                cx.notify();
            }),
            cx,
        );
    }

    // ---- 状态 ----

    fn set_status(&mut self, status: Status, cx: &mut Context<Self>) {
        let Some(current) = self.detail.clone() else { return };
        if current.status == status || self.edit.busy {
            return;
        }
        let token = self.begin();
        let id = current.id.clone();
        self.edit.note_topic = None;
        if let Some(detail) = self.detail.as_mut() {
            detail.status = status;
            detail.user_locked = true;
        }
        self.edit.patch = Some(ListPatch { topic_id: id.clone(), status: Some(status), ..Default::default() });
        self.apply_patch_to_list();
        let body = json!({ "op": "status", "status": status.wire() });
        self.send(Self::topic_path(&id), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh).filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str()));
                    if let Some(detail) = detail {
                        if detail.zone != this.route.zone {
                            cx.emit(TopicsEvent::Navigate(logic::topic_href(detail.zone, Some(&detail.id), this.route.session.as_deref())));
                        } else if this.edit.epoch == token {
                            this.edit.note_topic = (status == Status::Active && detail.zone == Zone::History).then(|| detail.id.clone());
                        }
                        if this.edit.epoch == token {
                            this.detail = Some(detail);
                        }
                    }
                    if this.edit.epoch == token {
                        this.edit.patch = None;
                    }
                    let label = this.text(current.status.label_key());
                    let message = this.text_with("statusUpdated", &[("status", &this.text(status.label_key()))]);
                    this.push_toast(message, ToastTone::Success, TOAST_MS, Some(Undo::Status { status: current.status, label }), cx);
                }
                None => {
                    if this.edit.epoch == token {
                        this.fail(Some(current), cx);
                    }
                }
            }
        });
        cx.notify();
    }

    fn restore_status(&mut self, status: Status, label: String, cx: &mut Context<Self>) {
        let Some(current) = self.detail.clone() else { return };
        let token = self.begin();
        let id = current.id.clone();
        let body = json!({ "op": "status", "status": status.wire() });
        self.send(Self::topic_path(&id), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh).filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str()));
                    if let Some(detail) = detail {
                        if detail.zone != this.route.zone {
                            cx.emit(TopicsEvent::Navigate(logic::topic_href(detail.zone, Some(&detail.id), this.route.session.as_deref())));
                        }
                        if this.edit.epoch == token {
                            this.detail = Some(detail);
                        }
                    }
                    if this.edit.epoch == token {
                        this.edit.patch = None;
                    }
                    this.edit.note_topic = None;
                    this.push_toast(this.text_with("statusRestored", &[("status", &label)]), ToastTone::Success, TOAST_MS, None, cx);
                }
                None => {
                    if this.edit.epoch == token {
                        let live = this.detail.clone();
                        this.fail(live, cx);
                    }
                }
            }
        });
    }

    // ---- 待办 ----

    pub(super) fn set_todo(&mut self, todo_id: &str, text: &str, from: &str, to: &str, cx: &mut Context<Self>) {
        let Some(topic) = self.detail.clone() else { return };
        if from == to || self.edit.busy {
            return;
        }
        let token = self.begin();
        let id = topic.id.clone();
        let listed = self.topics.iter().find(|item| item.id == id).map(|item| item.open_todo_count);
        let patched = self.edit.patch.as_ref().filter(|patch| patch.topic_id == id).and_then(|patch| patch.open_todo_count);
        let base = patched.or(listed).unwrap_or_else(|| topic.todos.iter().filter(|todo| todo.status == "open").count() as u64);
        if let Some(detail) = self.detail.as_mut() {
            detail.todos = logic::with_todo_status(&detail.todos, todo_id, to);
        }
        self.edit.patch = Some(ListPatch { topic_id: id.clone(), open_todo_count: Some(logic::open_todo_count_after(base, from, to)), ..Default::default() });
        self.apply_patch_to_list();
        let quoted = self.quote(text);
        let (todo_id, text, from, to) = (todo_id.to_string(), text.to_string(), from.to_string(), to.to_string());
        let body = json!({ "todoId": todo_id, "status": to });
        self.send("/api/actions/todo".into(), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh);
                    if this.edit.epoch == token {
                        if let Some(detail) = detail.filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str())) {
                            this.detail = Some(detail);
                        }
                        this.edit.patch = None;
                    }
                    let key = match to.as_str() {
                        "dropped" => "todoDroppedToast",
                        "done" => "todoCompleted",
                        _ => "todoRestored",
                    };
                    let undo = (to != "open").then(|| Undo::Todo { todo_id, text, to: from });
                    this.push_toast(this.text_with(key, &[("text", &quoted)]), ToastTone::Success, TOAST_MS, undo, cx);
                }
                None => {
                    if this.edit.epoch == token {
                        this.fail(Some(topic), cx);
                    }
                }
            }
        });
        cx.notify();
    }

    fn restore_todo(&mut self, todo_id: String, text: String, to: String, cx: &mut Context<Self>) {
        let Some(live) = self.detail.clone() else { return };
        let token = self.begin();
        let id = live.id.clone();
        if let Some(detail) = self.detail.as_mut() {
            detail.todos = logic::with_todo_status(&detail.todos, &todo_id, &to);
        }
        let quoted = self.quote(&text);
        let body = json!({ "todoId": todo_id, "status": to });
        self.send("/api/actions/todo".into(), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh);
                    if this.edit.epoch == token {
                        if let Some(detail) = detail.filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str())) {
                            this.detail = Some(detail);
                        }
                        this.edit.patch = None;
                    }
                    this.push_toast(this.text_with("todoRestored", &[("text", &quoted)]), ToastTone::Success, TOAST_MS, None, cx);
                }
                None => {
                    if this.edit.epoch == token {
                        this.fail(Some(live), cx);
                    }
                }
            }
        });
        cx.notify();
    }

    // ---- 结论 ----

    fn toggle_conclusion(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.edit.conclusion_open = !self.edit.conclusion_open;
        self.edit.conclusion_select = false;
        if self.edit.conclusion_open && self.edit.conclusion_clear {
            self.edit.conclusion_clear = false;
            self.edit.conclusion.update(cx, |input, cx| input.set_value("", window, cx));
        }
        cx.notify();
    }

    /// 选中的会话：没选或选的已经不在了，就取第一条。
    fn conclusion_session_key(&self, detail: &Detail) -> String {
        let current = &self.edit.conclusion_session;
        if !current.is_empty() && detail.sessions.iter().any(|session| &session.key == current) {
            return current.clone();
        }
        detail.sessions.first().map(|session| session.key.clone()).unwrap_or_default()
    }

    fn submit_conclusion(&mut self, cx: &mut Context<Self>) {
        let Some(current) = self.detail.clone() else { return };
        let body_text = self.edit.conclusion.read(cx).value().trim().to_string();
        let session_key = self.conclusion_session_key(&current);
        if body_text.is_empty() || session_key.is_empty() || self.edit.busy {
            return;
        }
        let token = self.begin();
        let id = current.id.clone();
        if let Some(detail) = self.detail.as_mut() {
            detail.conclusions.push(model::Conclusion { id: format!("pending-{token}"), text: body_text.clone(), ts: logic::iso_utc(now_ms()) });
        }
        let body = json!({ "topicId": id, "text": body_text, "sessionKey": session_key });
        self.send("/api/actions/conclusion".into(), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh);
                    if this.edit.epoch == token {
                        if let Some(detail) = detail.filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str())) {
                            this.detail = Some(detail);
                        }
                    }
                    this.push_toast(this.text("conclusionAdded"), ToastTone::Success, TOAST_MS, None, cx);
                    this.edit.conclusion_open = false;
                    // 提交成功才清草稿，失败时留着让人再试；清空要 window，等下次打开表单时清。
                    this.edit.conclusion_clear = true;
                }
                None => {
                    if this.edit.epoch == token {
                        this.fail(Some(current), cx);
                    }
                }
            }
        });
        cx.notify();
    }

    // ---- 合并、拆分 ----

    fn open_merge(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.edit.menu_open = false;
        self.edit.merge = Some(MergeForm { target: String::new() });
        self.edit.pick_query.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.focus(window, cx);
        });
        cx.notify();
    }

    fn open_split(&mut self, index: usize, kind: SplitKind, window: &mut Window, cx: &mut Context<Self>) {
        self.edit.session_menu = None;
        let Some(session) = self.detail.as_ref().and_then(|detail| detail.sessions.get(index)).cloned() else { return };
        let title = if session.title.trim().is_empty() { self.text("conversation") } else { session.title.trim().to_string() };
        self.edit.split = Some(SplitForm { key: session.key, title, kind, target: String::new() });
        self.edit.split_name.update(cx, |input, cx| input.set_value("", window, cx));
        self.edit.pick_query.update(cx, |input, cx| input.set_value("", window, cx));
        cx.notify();
    }

    fn close_dialogs(&mut self, cx: &mut Context<Self>) {
        if self.edit.busy {
            return;
        }
        self.edit.merge = None;
        self.edit.split = None;
        cx.notify();
    }

    fn merge_into(&mut self, into_id: String, on_done: Done, cx: &mut Context<Self>) {
        let Some(current) = self.detail.clone() else { return on_done(self, false, cx) };
        if into_id.is_empty() || self.edit.busy {
            return on_done(self, false, cx);
        }
        let target_name = self.topics.iter().find(|topic| topic.id == into_id).map(|topic| topic.name.clone()).unwrap_or_else(|| into_id.clone());
        let target_zone = self.topics.iter().find(|topic| topic.id == into_id).map(|topic| topic.zone);
        let token = self.begin();
        let body = json!({ "op": "merge", "intoTopicId": into_id });
        self.send(Self::topic_path(&current.id), body, into_id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh).filter(|detail| detail.id == into_id);
                    let zone = detail.map(|detail| detail.zone).or(target_zone).unwrap_or(Zone::Active);
                    cx.emit(TopicsEvent::Navigate(logic::topic_href(zone, Some(&into_id), None)));
                    let message = this.text_with("mergedToast", &[("source", &this.quote(&current.name)), ("target", &this.quote(&target_name))]);
                    this.push_toast(message, ToastTone::Success, TOAST_MS, None, cx);
                    on_done(this, true, cx);
                }
                None => {
                    if this.edit.epoch == token {
                        this.push_toast(this.text("actionFailed"), ToastTone::Danger, TOAST_FAIL_MS, None, cx);
                    }
                    on_done(this, false, cx);
                }
            }
        });
        cx.notify();
    }

    fn split_session(&mut self, session_key: String, session_title: String, target: SplitTarget, on_done: Done, cx: &mut Context<Self>) {
        let Some(current) = self.detail.clone() else { return on_done(self, false, cx) };
        if self.edit.busy {
            return on_done(self, false, cx);
        }
        let token = self.begin();
        let id = current.id.clone();
        let (target_json, target_name, creating) = match &target {
            SplitTarget::Create(name) => (json!({ "action": "create", "name": name.trim() }), name.trim().to_string(), true),
            SplitTarget::Assign(topic_id) => (json!({ "action": "assign", "topicId": topic_id }), self.topics.iter().find(|topic| &topic.id == topic_id).map(|topic| topic.name.clone()).unwrap_or_else(|| topic_id.clone()), false),
        };
        if let Some(detail) = self.detail.as_mut() {
            detail.sessions.retain(|session| session.key != session_key);
        }
        let body = json!({ "op": "split", "sessionKey": session_key, "target": target_json });
        self.send(Self::topic_path(&id), body, id.clone(), cx, move |this, fresh, cx| {
            this.edit.busy = false;
            match fresh {
                Some(fresh) => {
                    let detail = this.adopt(&fresh);
                    if this.edit.epoch == token {
                        if let Some(detail) = detail.filter(|detail| this.route.id.as_deref() == Some(detail.id.as_str())) {
                            this.detail = Some(detail);
                        }
                    }
                    let key = if creating { "splitToast" } else { "moveToast" };
                    let message = this.text_with(key, &[("session", &this.quote(&session_title)), ("target", &this.quote(&target_name))]);
                    this.push_toast(message, ToastTone::Success, TOAST_MS, None, cx);
                    on_done(this, true, cx);
                }
                None => {
                    if this.edit.epoch == token {
                        this.fail(Some(current), cx);
                    }
                    on_done(this, false, cx);
                }
            }
        });
        cx.notify();
    }

    fn copy_link(&mut self, cx: &mut Context<Self>) {
        self.edit.menu_open = false;
        let Some(detail) = self.detail.as_ref() else { return };
        let url = format!("http://127.0.0.1:{}{}", self.endpoint.port, logic::topic_href(detail.zone, Some(&detail.id), None));
        cx.write_to_clipboard(ClipboardItem::new_string(url));
        self.push_toast(self.text("linkCopied"), ToastTone::Success, TOAST_MS, None, cx);
    }
}

// ---- 界面 ----

/// 输入框外面那层带描边的容器（`.field`），点哪里都聚焦输入。
fn input_box(id: &'static str, state: &Entity<InputState>, focused: bool, p: Palette, cx: &mut Context<Topics>) -> Stateful<Div> {
    let focus = state.clone();
    field(focused, false, p)
        .id(id)
        .cursor_text()
        .on_mouse_down(MouseButton::Left, cx.listener(move |_, _, window, cx| focus.update(cx, |input, cx| input.focus(window, cx))))
        .child(div().flex_1().min_w_0().child(Input::new(state).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text))))
}

fn square_button(id: impl Into<ElementId>, p: Palette) -> Stateful<Div> {
    div()
        .id(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(28.0))
        .rounded(px(8.0))
        .cursor_pointer()
        .text_size(px(16.0))
        .text_color(color(p.text_2))
        .hover(move |button| button.bg(color(p.hover)))
}

fn more_button(id: impl Into<ElementId>, p: Palette) -> Stateful<Div> {
    square_button(id, p).child("⋯")
}

impl Topics {
    /// 页头那一行：标题（或改名输入框）、铅笔、状态下拉、更多菜单。
    pub(super) fn title_row(&self, detail: &Detail, others: usize, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let busy = self.edit.busy;
        let title: AnyElement = if self.edit.renaming {
            let focused = self.edit.rename.read(cx).focus_handle(cx).is_focused(window);
            input_box("topics-rename", &self.edit.rename, focused, p, cx).flex_1().min_w_0().into_any_element()
        } else {
            div().flex_1().min_w_0().text_size(px(17.0)).line_height(px(21.25)).font_weight(FontWeight::SEMIBOLD).child(detail.name.clone()).into_any_element()
        };
        let pencil: Option<AnyElement> = (!self.edit.renaming).then(|| {
            let edit = square_button("topics-rename-start", p).child(icon("pencil", 14.0, p.text_2));
            let edit = if busy { disabled(edit) } else { edit.on_click(cx.listener(|this, _, window, cx| this.start_rename(window, cx))) };
            edit.into_any_element()
        });

        // 状态下拉
        let options: Vec<(Status, String)> = Status::ALL.iter().map(|status| (*status, self.text(status.label_key()))).collect();
        let open = self.edit.status_open;
        let trigger = select_trigger("topics-status-trigger", self.text(detail.status.label_key()), open, p);
        let trigger = if busy {
            disabled(trigger)
        } else {
            trigger.on_click(cx.listener(|this, _, _, cx| {
                this.edit.status_open = !this.edit.status_open;
                cx.notify();
            }))
        };
        let mut status = div().relative().flex_none().w(px(140.0)).child(trigger);
        if open {
            let (pick, close) = (cx.entity(), cx.entity());
            status = status.child(select_popup(
                "topics-status",
                &options,
                &detail.status,
                p,
                move |status: Status, _, cx| {
                    pick.update(cx, |this, cx| {
                        this.edit.status_open = false;
                        this.set_status(status, cx);
                    })
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.edit.status_open {
                            this.edit.status_open = false;
                            cx.notify();
                        }
                    })
                },
                1,
            ));
        }

        // 更多菜单
        let mut more = div().relative().flex_none().child(more_button("topics-more", p).on_click(cx.listener(|this, _, _, cx| {
            this.edit.menu_open = !this.edit.menu_open;
            cx.notify();
        })));
        if self.edit.menu_open {
            let mut items: Vec<(&'static str, String)> = Vec::new();
            if others > 0 {
                items.push(("merge", self.text("mergeIntoOther")));
            }
            items.push(("copy", self.text("copyTopicLink")));
            let (pick, close) = (cx.entity(), cx.entity());
            more = more.child(select_popup(
                "topics-more-menu",
                &items,
                &"",
                p,
                move |item: &'static str, window, cx| {
                    pick.update(cx, |this, cx| match item {
                        "merge" if !this.edit.busy => this.open_merge(window, cx),
                        "copy" => this.copy_link(cx),
                        _ => {
                            this.edit.menu_open = false;
                            cx.notify();
                        }
                    })
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.edit.menu_open {
                            this.edit.menu_open = false;
                            cx.notify();
                        }
                    })
                },
                1,
            ));
        }
        div().flex().flex_row().items_center().gap(px(8.0)).child(title).children(pencil).child(status).child(more)
    }

    /// 刚改回「进行中」但话题还在历史区时的提示条。
    pub(super) fn history_note(&self, detail: &Detail) -> Option<Div> {
        (self.edit.note_topic.as_deref() == Some(detail.id.as_str())).then(|| crate::todos::widgets::banner(crate::todos::widgets::Tone::Info, self.text("historyNote"), None, self.palette))
    }

    /// 待办前面的勾选圈（未完成可点）和右边的「放弃」按钮。
    pub(super) fn todo_check(&self, todo: &model::TodoItem, cx: &mut Context<Self>) -> AnyElement {
        let p = self.palette;
        let ring = div().flex_none().size(px(16.0)).flex().items_center().justify_center().rounded_full().border_1().border_color(color(p.border_strong)).text_color(color(p.text_3));
        if todo.status != "open" {
            return ring
                .bg(color(p.surface_2))
                .when(todo.status == "done", |mark| mark.child(icon("check", 12.0, p.text_3)))
                .when(todo.status == "dropped", |mark| mark.child(icon("x", 12.0, p.text_3)))
                .into_any_element();
        }
        let (id, text) = (todo.id.clone(), todo.text.clone());
        let busy = self.edit.busy;
        let ring = ring.id(SharedString::from(format!("topics-todo-check-{id}"))).cursor_pointer().hover(move |ring| ring.border_color(color(p.accent)));
        if busy {
            return disabled(ring).into_any_element();
        }
        ring.on_click(cx.listener(move |this, _, _, cx| this.set_todo(&id, &text, "open", "done", cx))).into_any_element()
    }

    pub(super) fn todo_drop(&self, todo: &model::TodoItem, cx: &mut Context<Self>) -> AnyElement {
        let p = self.palette;
        let (id, text) = (todo.id.clone(), todo.text.clone());
        let drop = button(SharedString::from(format!("topics-todo-drop-{id}")), self.text("dropTodo"), Variant::Ghost, true, p);
        if self.edit.busy {
            return disabled(drop).into_any_element();
        }
        drop.on_click(cx.listener(move |this, _, _, cx| this.set_todo(&id, &text, "open", "dropped", cx))).into_any_element()
    }

    /// 「添加结论」按钮（放在结论一节标题右边）。
    pub(super) fn conclusion_action(&self, detail: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let p = self.palette;
        let add = button_with_icon("topics-conclusion-add", "plus", self.text("addConclusion"), Variant::Secondary, true, p);
        if detail.sessions.is_empty() {
            return disabled(add).into_any_element();
        }
        add.on_click(cx.listener(|this, _, window, cx| this.toggle_conclusion(window, cx))).into_any_element()
    }

    /// 结论一节下面的新增表单和没有会话时的说明。
    pub(super) fn conclusion_form(&self, detail: &Detail, window: &Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let p = self.palette;
        let mut out: Vec<AnyElement> = Vec::new();
        if detail.sessions.is_empty() {
            out.push(empty_line(self.text("conclusionNeedSession"), p).into_any_element());
            return out;
        }
        if !self.edit.conclusion_open {
            return out;
        }
        let key = self.conclusion_session_key(detail);
        let label = detail.sessions.iter().find(|session| session.key == key).map(|session| if session.title.trim().is_empty() { self.text("conversation") } else { session.title.trim().to_string() }).unwrap_or_default();
        let open = self.edit.conclusion_select;
        let trigger = select_trigger("topics-conclusion-session", label, open, p).on_click(cx.listener(|this, _, _, cx| {
            this.edit.conclusion_select = !this.edit.conclusion_select;
            cx.notify();
        }));
        let mut picker = div().relative().w_full().child(trigger);
        if open {
            let options: Vec<(String, String)> = detail.sessions.iter().map(|session| (session.key.clone(), if session.title.trim().is_empty() { self.text("conversation") } else { session.title.trim().to_string() })).collect();
            let (pick, close) = (cx.entity(), cx.entity());
            picker = picker.child(select_popup(
                "topics-conclusion-session-pop",
                &options,
                &key,
                p,
                move |value: String, _, cx| {
                    pick.update(cx, |this, cx| {
                        this.edit.conclusion_session = value;
                        this.edit.conclusion_select = false;
                        cx.notify();
                    })
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.edit.conclusion_select {
                            this.edit.conclusion_select = false;
                            cx.notify();
                        }
                    })
                },
                1,
            ));
        }
        let text = self.edit.conclusion.read(cx).value().to_string();
        let can_submit = !text.trim().is_empty() && !key.is_empty() && !self.edit.busy;
        let focused = self.edit.conclusion.read(cx).focus_handle(cx).is_focused(window);
        let area = div()
            .id("topics-conclusion-box")
            .w_full()
            .px(px(12.0))
            .py(px(6.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(color(if focused { p.accent } else { 0x00000000 }))
            .bg(color(if focused { p.surface } else { p.surface_2 }))
            .text_size(px(12.0))
            .text_color(color(p.text))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                let modifiers = &event.keystroke.modifiers;
                if event.keystroke.key == "enter" && (modifiers.platform || modifiers.control) {
                    this.submit_conclusion(cx);
                }
            }))
            .child(Textarea::new(&self.edit.conclusion).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)));
        let submit = button("topics-conclusion-submit", self.text("conclusionAdd"), Variant::Primary, true, p);
        let submit = if can_submit { submit.on_click(cx.listener(|this, _, _, cx| this.submit_conclusion(cx))) } else { disabled(submit) };
        let hint = div().text_size(px(11.0)).text_color(color(p.text_3)).child(format!("⌘ Enter {}", self.text("submitHint")));
        out.push(
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .p(px(12.0))
                .rounded(px(10.0))
                .border_1()
                .border_color(color(p.border))
                .child(div().flex().flex_col().gap(px(4.0)).child(field_label(self.text("sessionForConclusion"), p)).child(picker))
                .child(area)
                .child(div().flex().flex_row().items_center().justify_between().child(hint).child(submit))
                .into_any_element(),
        );
        out
    }

    /// 会话行右边的「更多」按钮和菜单。
    pub(super) fn session_menu(&self, index: usize, others: usize, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut menu = div().relative().flex_none().child(more_button(SharedString::from(format!("topics-session-more-{index}")), p).on_click(cx.listener(move |this, _, _, cx| {
            this.edit.session_menu = if this.edit.session_menu == Some(index) { None } else { Some(index) };
            cx.notify();
        })));
        if self.edit.session_menu == Some(index) {
            let mut items: Vec<(&'static str, String)> = vec![("create", self.text("splitToNew"))];
            if others > 0 {
                items.push(("assign", self.text("moveToOther")));
            }
            let (pick, close) = (cx.entity(), cx.entity());
            menu = menu.child(select_popup(
                "topics-session-menu",
                &items,
                &"",
                p,
                move |item: &'static str, window, cx| {
                    let kind = if item == "assign" { SplitKind::Assign } else { SplitKind::Create };
                    pick.update(cx, |this, cx| this.open_split(index, kind, window, cx))
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.edit.session_menu == Some(index) {
                            this.edit.session_menu = None;
                            cx.notify();
                        }
                    })
                },
                1,
            ));
        }
        menu
    }

    /// 别名一节：每个别名带删除叉，末尾是新增入口或输入框。
    pub(super) fn alias_chips(&self, detail: &Detail, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let busy = self.edit.busy || self.edit.alias_saving.is_some();
        let mut row = div().flex().flex_row().flex_wrap().items_center().gap(px(8.0));
        for (index, alias) in detail.aliases.iter().enumerate() {
            let pending = self.edit.alias_saving == Some(AliasSaving::Remove(alias.clone()));
            let name = alias.clone();
            let cross = div()
                .id(SharedString::from(format!("topics-alias-x-{index}")))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .size(px(16.0))
                .rounded_full()
                .child(icon("x", 12.0, if pending { p.text_3 } else { p.text_2 }));
            let cross = if busy { disabled(cross) } else { cross.cursor_pointer().hover(move |cross| cross.bg(color(p.hover))).on_click(cx.listener(move |this, _, _, cx| this.remove_alias(&name, cx))) };
            row = row.child(chip(alias.clone(), None, p).h(px(24.0)).gap(px(4.0)).text_size(px(12.0)).child(cross));
        }
        if self.edit.alias_adding {
            let focused = self.edit.alias.read(cx).focus_handle(cx).is_focused(window);
            row = row.child(input_box("topics-alias-input", &self.edit.alias, focused, p, cx).w(px(180.0)).h(px(24.0)));
        } else {
            let add = div()
                .id("topics-alias-add")
                .flex_none()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .h(px(24.0))
                .px(px(8.0))
                .rounded(px(6.0))
                .border_1()
                .border_color(color(p.border))
                .text_size(px(12.0))
                .text_color(color(p.text_2))
                .cursor_pointer()
                .hover(move |add| add.bg(color(p.hover)))
                .child(icon("plus", 12.0, p.text_2))
                .child(self.text("addAlias"));
            row = row.child(if self.edit.busy { disabled(add) } else { add.on_click(cx.listener(|this, _, window, cx| this.start_alias(window, cx))) });
        }
        row
    }

    /// 合并、拆分弹框里的话题选择：搜索框加一列可点的话题。
    fn topic_picker(&self, selected: &str, exclude: &str, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let needle = self.edit.pick_query.read(cx).value().trim().to_lowercase();
        let focused = self.edit.pick_query.read(cx).focus_handle(cx).is_focused(window);
        let mut list = div().id("topics-pick-list").flex().flex_col().max_h(px(220.0)).overflow_y_scroll().rounded(px(8.0)).border_1().border_color(color(p.border));
        let mut any = false;
        for topic in self.topics.iter().filter(|topic| topic.id != exclude && (needle.is_empty() || topic.name.to_lowercase().contains(&needle) || topic.aliases.iter().any(|alias| alias.to_lowercase().contains(&needle)))) {
            any = true;
            let on = topic.id == selected;
            let id = topic.id.clone();
            list = list.child(
                div()
                    .id(SharedString::from(format!("topics-pick-{}", topic.id)))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .min_h(px(30.0))
                    .px(px(10.0))
                    .text_size(px(12.0))
                    .cursor_pointer()
                    .when(on, |row| row.bg(color(p.accent_soft)))
                    .hover(move |row| row.bg(color(if on { p.accent_soft } else { p.hover })))
                    .child(dot(topic.status, p))
                    .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(topic.name.clone()))
                    .when(on, |row| row.child(icon("check", 14.0, p.accent)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(merge) = this.edit.merge.as_mut() {
                            merge.target = id.clone();
                        }
                        if let Some(split) = this.edit.split.as_mut() {
                            split.target = id.clone();
                        }
                        cx.notify();
                    })),
            );
        }
        if !any {
            list = list.child(div().p(px(12.0)).text_size(px(12.0)).text_color(color(p.text_3)).child(self.text("searchEmptyTitle")));
        }
        div().flex().flex_col().gap(px(8.0)).child(input_box("topics-pick-search", &self.edit.pick_query, focused, p, cx).rounded_full()).child(list)
    }

    pub(super) fn edit_dialogs(&self, window: &Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let p = self.palette;
        let Some(detail) = self.detail.as_ref() else { return Vec::new() };
        let busy = self.edit.busy;
        let mut out: Vec<AnyElement> = Vec::new();
        let entity = cx.entity();

        if let Some(merge) = &self.edit.merge {
            let others: Vec<&TopicItem> = self.topics.iter().filter(|topic| topic.id != detail.id).collect();
            let target_name = others.iter().find(|topic| topic.id == merge.target).map(|topic| topic.name.clone()).unwrap_or_default();
            let count = detail.sessions.len().to_string();
            let impact = if target_name.is_empty() { self.text_with("mergeImpactPending", &[("count", &count)]) } else { self.text_with("mergeImpact", &[("count", &count), ("target", &target_name)]) };
            let ready = !merge.target.is_empty() && !others.is_empty() && !busy;
            let cancel = button("topics-merge-cancel", self.text("cancel"), Variant::Ghost, false, p);
            let cancel = if busy { disabled(cancel) } else { cancel.on_click(cx.listener(|this, _, _, cx| this.close_dialogs(cx))) };
            let confirm = button("topics-merge-ok", self.text("mergeConfirm"), Variant::Primary, false, p);
            let target = merge.target.clone();
            let confirm = if ready {
                confirm.on_click(cx.listener(move |this, _, _, cx| {
                    this.merge_into(
                        target.clone(),
                        Box::new(|this, ok, cx| {
                            if ok {
                                this.edit.merge = None;
                            }
                            cx.notify();
                        }),
                        cx,
                    )
                }))
            } else {
                disabled(confirm)
            };
            let body = (!others.is_empty()).then(|| self.topic_picker(&merge.target, &detail.id, window, cx).into_any_element());
            let dismiss = entity.clone();
            out.push(
                ui::modal(
                    "topics-merge",
                    window,
                    p,
                    DialogParts {
                        title: self.text_with("mergeTitle", &[("name", &detail.name)]).into(),
                        description: Some(if others.is_empty() { self.text("mergeEmpty") } else { impact }.into()),
                        body,
                        footer: div().child(cancel).child(confirm),
                        wide: false,
                    },
                    move |_, cx| dismiss.update(cx, |this, cx| this.close_dialogs(cx)),
                )
                .into_any_element(),
            );
        }

        if let Some(split) = &self.edit.split {
            let others: Vec<&TopicItem> = self.topics.iter().filter(|topic| topic.id != detail.id).collect();
            let name = self.edit.split_name.read(cx).value().trim().to_string();
            let target_name = others.iter().find(|topic| topic.id == split.target).map(|topic| topic.name.clone()).unwrap_or_default();
            let creating = split.kind == SplitKind::Create;
            let impact = if creating {
                if name.is_empty() { self.text_with("splitImpactNeedName", &[("source", &detail.name)]) } else { self.text_with("splitImpactCreate", &[("source", &detail.name), ("target", &name)]) }
            } else if target_name.is_empty() {
                self.text_with("splitImpactNeedTarget", &[("source", &detail.name)])
            } else {
                self.text_with("splitImpactAssign", &[("source", &detail.name), ("target", &target_name)])
            };
            let ready = !busy && if creating { !name.is_empty() } else { !split.target.is_empty() && !others.is_empty() };
            let kinds = [(SplitKind::Create, self.text("newTopic")), (SplitKind::Assign, self.text("existingTopic"))];
            let switch_entity = entity.clone();
            let switcher = segmented("topics-split-kind", &kinds, &split.kind, p, move |kind: SplitKind, _, cx| {
                switch_entity.update(cx, |this, cx| {
                    if let Some(split) = this.edit.split.as_mut() {
                        split.kind = kind;
                    }
                    cx.notify();
                })
            });
            let content: AnyElement = if creating {
                let focused = self.edit.split_name.read(cx).focus_handle(cx).is_focused(window);
                div().flex().flex_col().gap(px(4.0)).child(field_label(self.text("topicName"), p)).child(input_box("topics-split-name", &self.edit.split_name, focused, p, cx)).into_any_element()
            } else if others.is_empty() {
                empty_line(self.text("mergeEmpty"), p).into_any_element()
            } else {
                self.topic_picker(&split.target, &detail.id, window, cx).into_any_element()
            };
            let body = div().flex().flex_col().gap(px(12.0)).child(div().flex().child(switcher)).child(content);
            let cancel = button("topics-split-cancel", self.text("cancel"), Variant::Ghost, false, p);
            let cancel = if busy { disabled(cancel) } else { cancel.on_click(cx.listener(|this, _, _, cx| this.close_dialogs(cx))) };
            let confirm = button("topics-split-ok", self.text(if creating { "splitConfirm" } else { "moveConfirm" }), Variant::Primary, false, p);
            let (key, title, target) = (split.key.clone(), split.title.clone(), if creating { SplitTarget::Create(name.clone()) } else { SplitTarget::Assign(split.target.clone()) });
            let confirm = if ready {
                confirm.on_click(cx.listener(move |this, _, _, cx| {
                    this.split_session(
                        key.clone(),
                        title.clone(),
                        target.clone(),
                        Box::new(|this, ok, cx| {
                            if ok {
                                this.edit.split = None;
                            }
                            cx.notify();
                        }),
                        cx,
                    )
                }))
            } else {
                disabled(confirm)
            };
            let dismiss = entity.clone();
            out.push(
                ui::modal(
                    "topics-split",
                    window,
                    p,
                    DialogParts {
                        title: self.text_with("splitTitle", &[("name", &split.title)]).into(),
                        description: Some(impact.into()),
                        body: Some(body.into_any_element()),
                        footer: div().child(cancel).child(confirm),
                        wide: false,
                    },
                    move |_, cx| dismiss.update(cx, |this, cx| this.close_dialogs(cx)),
                )
                .into_any_element(),
            );
        }
        out
    }

    /// 页面底部的提示条（成功、失败，带「撤销」）。
    pub(super) fn toast_view(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let p = self.palette;
        let toast = self.edit.toast.as_ref()?;
        let tint = if toast.tone == ToastTone::Danger { p.danger } else { p.success };
        let undo = toast.undo.clone().map(|undo| {
            button("topics-toast-undo", self.text("undo"), Variant::Ghost, true, p).on_click(cx.listener(move |this, _, _, cx| this.run_undo(undo.clone(), cx)))
        });
        let close = div()
            .id("topics-toast-close")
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
                this.edit.toast = None;
                cx.notify();
            }));
        Some(
            div().absolute().bottom(px(24.0)).left_0().w_full().flex().justify_center().child(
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
                    .bg(crate::glass::floating(p))
                    .shadow(vec![BoxShadow { color: color(p.shadow_pop).into(), offset: point(px(0.0), px(6.0)), blur_radius: px(20.0), spread_radius: px(0.0), inset: false }])
                    .text_size(px(12.0))
                    .text_color(color(p.text))
                    .child(div().flex_none().size(px(8.0)).rounded_full().bg(color(tint)))
                    .child(div().min_w_0().child(toast.message.clone()))
                    .children(undo)
                    .child(close),
            )
            .into_any_element(),
        )
    }
}
