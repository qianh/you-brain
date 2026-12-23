//! 今日页的提醒区（网页 `pages/reminders/list.tsx`，今日布局）：普通提醒卡片和早报卡片。

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::reminders::{self, Digest, Reminder, Snooze};
use super::view::Today;
use crate::deck::ui::{Variant, alpha, button, color, icon};
use crate::theme::Palette;
use crate::todos::widgets::{disabled, select_popup};

/// 折叠前露出几条，其余点一下展开。
const PREVIEW: usize = 2;
const NOTICE_FOR: Duration = Duration::from_secs(4);

/// 早报卡片里展开的是哪一块。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Section {
    Conclusions,
    Todos,
}

/// 提醒详情接口的返回（`/api/reminder-detail`）。
#[derive(Clone)]
pub(super) enum Detail {
    Loading,
    Failed,
    Loaded { text: Option<String>, todos: Option<Vec<DetailTodo>> },
}

#[derive(Clone)]
pub(super) struct DetailTodo {
    pub text: String,
    pub topic_id: String,
    pub session_key: Option<String>,
}

fn parse_detail(value: &Value) -> Detail {
    let todos = value.get("todos").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .map(|item| DetailTodo {
                text: item.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                topic_id: item.get("topicId").and_then(Value::as_str).unwrap_or("").to_string(),
                session_key: item.get("sessionKey").and_then(Value::as_str).map(str::to_string),
            })
            .collect()
    });
    Detail::Loaded { text: value.get("detail").and_then(Value::as_str).map(str::to_string), todos }
}

#[derive(Default)]
pub(super) struct RemindersState {
    pub list: Vec<Reminder>,
    pub show_all: bool,
    /// 正在处理的提醒和动作（同一时间只处理一个，其余按钮暂时点不了）。
    pub busy: Option<(String, &'static str)>,
    pub sections: HashMap<String, Section>,
    pub details: HashMap<String, Detail>,
    /// 普通提醒里展开了「查看详情」的。
    pub detail_open: HashSet<String>,
    /// 打开着「稍后提醒」菜单的提醒。
    pub snooze_menu: Option<String>,
    /// 结果提示：文字、是否成功、出现时间。
    pub notice: Option<(String, bool, Instant)>,
}

impl RemindersState {
    pub fn tick(&mut self) -> bool {
        if self.notice.as_ref().is_some_and(|(_, _, at)| at.elapsed() >= NOTICE_FOR) {
            self.notice = None;
            return true;
        }
        false
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// 提醒卡片的外壳：左边信息图标，右边内容；底栏按钮靠右（`.banner` + `actionBelow`）。
fn shell(body: Vec<AnyElement>, footer: Div, p: Palette) -> Div {
    div()
        .flex()
        .flex_row()
        .items_start()
        .gap(px(8.0))
        .px(px(12.0))
        .py(px(10.0))
        .rounded(px(10.0))
        .border_1()
        .border_color(color(alpha(p.accent, 0x33)))
        .bg(color(p.accent_soft))
        .text_size(px(12.0))
        .line_height(px(18.0))
        .text_color(color(p.text))
        .child(div().flex_none().mt(px(2.0)).child(icon("info", 14.0, p.accent)))
        .child(div().flex_1().min_w_0().flex().flex_col().gap(px(6.0)).children(body).child(footer))
}

fn footer_row() -> Div {
    div().flex().flex_row().flex_wrap().items_center().justify_end().gap(px(6.0))
}

/// 卡片里的文字链接（`.reminder-expand`）。
fn link(id: impl Into<ElementId>, text: impl Into<SharedString>, p: Palette) -> Stateful<Div> {
    div().id(id).flex_none().cursor_pointer().text_size(px(12.0)).text_color(color(p.accent)).hover(|link| link.underline()).child(text.into())
}

impl Today {
    // ---- 数据 ----

    pub(super) fn apply_reminders(&mut self, value: &Value) {
        self.reminders.list = reminders::parse_reminders(value);
        let known: HashSet<&str> = self.reminders.list.iter().map(|reminder| reminder.id.as_str()).collect();
        self.reminders.sections.retain(|id, _| known.contains(id.as_str()));
        self.reminders.details.retain(|id, _| known.contains(id.as_str()));
        self.reminders.detail_open.retain(|id| known.contains(id.as_str()));
        if self.reminders.snooze_menu.as_ref().is_some_and(|id| !known.contains(id.as_str())) {
            self.reminders.snooze_menu = None;
        }
    }

    fn remind_notice(&mut self, message: String, ok: bool) {
        self.reminders.notice = Some((message, ok, Instant::now()));
    }

    /// 在后台做一件提醒的事；做完刷新页面数据。`work` 返回 `Err` 就提示失败。
    fn remind_run(&mut self, id: &str, action: &'static str, success: Option<String>, work: impl FnOnce(&you_brain_desktop_core::client::LoopbackClient) -> Result<(), String> + Send + 'static, cx: &mut Context<Self>) {
        if self.reminders.busy.is_some() {
            return;
        }
        self.reminders.busy = Some((id.to_string(), action));
        self.reminders.snooze_menu = None;
        cx.notify();
        let client = self.endpoint.client();
        let task = cx.background_executor().spawn(async move { work(&client) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |this, cx| {
                this.reminders.busy = None;
                match result {
                    Ok(()) => {
                        if let Some(message) = success {
                            this.remind_notice(message, true);
                        }
                    }
                    Err(_) => {
                        let message = this.text("actionFailed");
                        this.remind_notice(message, false);
                    }
                }
                this.load(false, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn remind_action(&mut self, reminder: &Reminder, action: &'static str, until: Option<String>, cx: &mut Context<Self>) {
        let mut body = json!({ "reminderId": reminder.id, "action": action });
        if let Some(until) = until {
            body["until"] = Value::String(until);
        }
        self.remind_run(&reminder.id.clone(), action, None, move |client| client.send_json("POST", "/api/actions/reminder", &body).map(|_| ()), cx);
    }

    fn remind_snooze(&mut self, reminder: &Reminder, choice: Snooze, cx: &mut Context<Self>) {
        let until = reminders::snooze_until(now_ms(), crate::todos::local_offset, choice.days());
        self.remind_action(reminder, "snooze", Some(until), cx);
    }

    /// 转成待办：新建任务（不指定项目），再把提醒收掉（弹出式提醒记一句回复，其余标记完结）。
    fn remind_add_todo(&mut self, reminder: &Reminder, cx: &mut Context<Self>) {
        let task = reminders::reminder_to_task(&reminder.text, reminder.topic_name.as_deref(), None);
        let (id, recall, note) = (reminder.id.clone(), reminders::is_recall(reminder), self.text("popupTodoReplyNote"));
        let done = self.text("reminderAddedTodo");
        self.remind_run(&reminder.id.clone(), "todo", Some(done), move |client| {
            client.send_json("POST", "/api/tasks", &task)?;
            let (path, body) = if recall { ("/api/actions/reminder-reply", json!({ "reminderId": id, "text": note })) } else { ("/api/actions/reminder", json!({ "reminderId": id, "action": "done" })) };
            client.send_json("POST", path, &body).map(|_| ())
        }, cx);
    }

    /// 取提醒被截短的原文（早报的结论全文、待办明细）。
    fn remind_fetch_detail(&mut self, id: &str, cx: &mut Context<Self>) {
        if matches!(self.reminders.details.get(id), Some(Detail::Loading)) {
            return;
        }
        self.reminders.details.insert(id.to_string(), Detail::Loading);
        cx.notify();
        let client = self.endpoint.client();
        let path = format!("/api/reminder-detail?id={}", crate::deck::encode_query(id));
        let key = id.to_string();
        let task = cx.background_executor().spawn(async move { client.get_json(&path) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |this, cx| {
                let detail = result.map_or(Detail::Failed, |value| parse_detail(&value));
                if let Detail::Loaded { text: None, .. } = &detail {
                    // 没有更多内容：普通提醒不再显示「查看详情」，早报显示「暂无明细」。
                    this.reminders.detail_open.remove(&key);
                }
                this.reminders.details.insert(key, detail);
                cx.notify();
            });
        })
        .detach();
    }

    fn toggle_section(&mut self, id: &str, section: Section, cx: &mut Context<Self>) {
        if self.reminders.sections.get(id) == Some(&section) {
            self.reminders.sections.remove(id);
        } else {
            self.reminders.sections.insert(id.to_string(), section);
            if !self.reminders.details.contains_key(id) {
                self.remind_fetch_detail(id, cx);
            }
        }
        cx.notify();
    }

    fn toggle_plain_detail(&mut self, id: &str, cx: &mut Context<Self>) {
        if !self.reminders.detail_open.remove(id) {
            self.reminders.detail_open.insert(id.to_string());
            if !self.reminders.details.contains_key(id) {
                self.remind_fetch_detail(id, cx);
            }
        }
        cx.notify();
    }

    /// 点话题：有出处会话就带上，页面定位到那段。
    fn open_reminder_topic(&mut self, topic_id: &str, session: Option<&str>, cx: &mut Context<Self>) {
        let mut path = self.topic_path(topic_id);
        if let Some(session) = session {
            path.push_str(&format!("&session={}", crate::deck::encode_query(session)));
        }
        self.open(path, cx);
    }

    // ---- 界面 ----

    fn action_button(&self, id: String, label: String, variant: Variant, action: &'static str, reminder: &Reminder) -> Stateful<Div> {
        let p = self.palette;
        let mine = self.reminders.busy.as_ref().is_some_and(|(busy, _)| busy == &reminder.id);
        let working = mine && self.reminders.busy.as_ref().is_some_and(|(_, busy)| *busy == action);
        let label = if working { format!("{label}…") } else { label };
        let base = button(id, label, variant, true, p);
        if self.reminders.busy.is_some() { disabled(base) } else { base }
    }

    fn reminder_busy(&self) -> bool {
        self.reminders.busy.is_some()
    }

    fn plain_reminder(&self, reminder: &Reminder, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let id = reminder.id.clone();
        let digest = reminders::is_digest(reminder);
        let detail = self.reminders.details.get(&reminder.id);
        // 通知正文被截短了的早报、保真评测提醒：点「查看详情」现取原文或评测明细；取回来没有内容就不再给入口。
        let can_detail = (reminder.kind == "morning_digest" || reminder.kind == "portrait_eval") && !matches!(detail, Some(Detail::Loaded { text: None, .. }));
        let detail_open = self.reminders.detail_open.contains(&reminder.id);

        let mut copy = div().flex().flex_row().items_start().gap(px(6.0));
        if reminders::is_recall(reminder) {
            copy = copy.child(div().flex_none().mt(px(1.0)).h(px(18.0)).px(px(6.0)).rounded(px(5.0)).bg(color(p.surface_2)).text_color(color(p.text_2)).text_size(px(10.0)).flex().items_center().child(self.text("reminderKindRecall")));
        }
        let mut body = vec![copy.child(div().flex_1().min_w_0().child(reminder.text.clone())).into_any_element()];
        if let Some(reply) = &reminder.reply {
            body.push(div().text_size(px(11.0)).text_color(color(p.text_2)).child(format!("{}：“{reply}”", self.text("reminderReplyLabel"))).into_any_element());
        }
        if can_detail {
            let toggle = {
                let id = id.clone();
                link(SharedString::from(format!("reminder-detail-{id}")), if detail_open { self.text("reminderDetailHide") } else if matches!(detail, Some(Detail::Loading)) { format!("{}…", self.text("reminderDetail")) } else { self.text("reminderDetail") }, p)
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle_plain_detail(&id, cx)))
            };
            body.push(div().flex().flex_row().child(toggle).into_any_element());
            if detail_open {
                if let Some(Detail::Loaded { text: Some(text), .. }) = detail {
                    body.push(self.detail_box(text.clone()).into_any_element());
                }
            }
        }

        let mut footer = footer_row();
        macro_rules! handle {
            ($action:expr) => {{
                let reminder = reminder.clone();
                cx.listener(move |this: &mut Self, _, _, cx| {
                    if !this.reminder_busy() {
                        this.remind_action(&reminder, $action, None, cx);
                    }
                })
            }};
        }
        if digest {
            footer = footer.child(self.action_button(format!("reminder-ignore-{id}"), self.text("reminderIgnoreRead"), Variant::Ghost, "ignore", reminder).on_click(handle!("ignore")));
        } else {
            let todo = {
                let reminder = reminder.clone();
                self.action_button(format!("reminder-todo-{id}"), self.text("reminderAddTodo"), Variant::Secondary, "todo", &reminder).on_click(cx.listener(move |this, _, _, cx| {
                    if !this.reminder_busy() {
                        this.remind_add_todo(&reminder, cx);
                    }
                }))
            };
            footer = footer
                .child(todo)
                .child(self.action_button(format!("reminder-reactivate-{id}"), self.text("reminderReactivate"), Variant::Secondary, "reactivate", reminder).on_click(handle!("reactivate")))
                .child(self.action_button(format!("reminder-done-{id}"), self.text("reminderDone"), Variant::Ghost, "done", reminder).on_click(handle!("done")))
                .child(self.snooze_control(reminder, cx))
                .child(self.action_button(format!("reminder-mute-{id}"), self.text("reminderMute"), Variant::Ghost, "mute", reminder).on_click(handle!("mute")));
            if let Some(topic) = &reminder.topic_id {
                let (topic, session) = (topic.clone(), reminder.session_key.clone());
                let label = self.text(if reminder.session_key.is_some() { "reminderViewSource" } else { "todayViewTopic" });
                let open = button(format!("reminder-source-{id}"), label, Variant::Ghost, true, p).on_click(cx.listener(move |this, _, _, cx| this.open_reminder_topic(&topic, session.as_deref(), cx)));
                footer = footer.child(if self.reminder_busy() { disabled(open) } else { open });
            }
            let ignore = div()
                .id(SharedString::from(format!("reminder-ignore-{id}")))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .size(px(24.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .hover(move |button| button.bg(color(p.hover)))
                .child(icon("x", 14.0, p.text_2))
                .on_click(handle!("ignore"));
            footer = footer.child(if self.reminder_busy() { disabled(ignore) } else { ignore });
        }
        shell(body, footer, p)
    }

    /// 「稍后提醒」按钮和下拉三选项。
    fn snooze_control(&self, reminder: &Reminder, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let id = reminder.id.clone();
        let open = self.reminders.snooze_menu.as_deref() == Some(reminder.id.as_str());
        let toggle = {
            let id = id.clone();
            self.action_button(format!("reminder-snooze-{id}"), self.text("reminderSnooze"), Variant::Ghost, "snooze", reminder).on_click(cx.listener(move |this, _, _, cx| {
                if this.reminder_busy() {
                    return;
                }
                this.reminders.snooze_menu = if this.reminders.snooze_menu.as_deref() == Some(id.as_str()) { None } else { Some(id.clone()) };
                cx.notify();
            }))
        };
        let mut control = div().relative().flex_none().child(toggle);
        if open {
            let options: Vec<(Option<Snooze>, String)> = Snooze::ALL.iter().map(|choice| (Some(*choice), self.text(choice.text_key()))).collect();
            let entity = cx.entity();
            let (pick, close) = (entity.clone(), entity);
            let target = reminder.clone();
            control = control.child(select_popup(
                "reminder-snooze-menu",
                &options,
                &None,
                p,
                move |choice: Option<Snooze>, _, cx| {
                    if let Some(choice) = choice {
                        let target = target.clone();
                        pick.update(cx, |this, cx| this.remind_snooze(&target, choice, cx));
                    }
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.reminders.snooze_menu.is_some() {
                            this.reminders.snooze_menu = None;
                            cx.notify();
                        }
                    })
                },
                1,
            ));
        }
        control
    }

    fn detail_box(&self, text: String) -> Div {
        let p = self.palette;
        div().p(px(8.0)).rounded(px(8.0)).bg(color(p.surface)).border_1().border_color(color(p.border)).text_color(color(p.text_2)).child(text)
    }

    fn digest_stat(&self, id: String, value: u64, label: String, expanded: bool, on_toggle: Option<Box<dyn Fn(&mut Self, &mut Context<Self>)>>, cx: &mut Context<Self>) -> AnyElement {
        let p = self.palette;
        let content = div()
            .flex()
            .flex_row()
            .items_baseline()
            .gap(px(4.0))
            .child(div().text_size(px(16.0)).font_weight(FontWeight::SEMIBOLD).child(value.to_string()))
            .child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(label));
        match on_toggle {
            Some(toggle) => div()
                .id(SharedString::from(id))
                .flex_none()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .cursor_pointer()
                .child(content)
                .child(icon(if expanded { "chevron-up" } else { "chevron-down" }, 14.0, p.text_2))
                .on_click(cx.listener(move |this, _, _, cx| toggle(this, cx)))
                .into_any_element(),
            None => div().flex_none().child(content).into_any_element(),
        }
    }

    fn digest_reminder(&self, reminder: &Reminder, digest: &Digest, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let id = reminder.id.clone();
        let section = self.reminders.sections.get(&reminder.id).copied();
        let detail = self.reminders.details.get(&reminder.id);
        let can_conclusions = digest.conclusions > 0;
        let can_todos = digest.recent && digest.todos.is_some_and(|count| count > 0);
        let todo_label = self.text(if digest.recent { "digestRecentTodos" } else { "digestTodos" });
        let toggle = |section: Section, id: String| -> Box<dyn Fn(&mut Self, &mut Context<Self>)> { Box::new(move |this, cx| this.toggle_section(&id, section, cx)) };

        let mut stats = div().flex().flex_row().flex_wrap().items_center().gap_x(px(16.0)).gap_y(px(4.0)).child(self.digest_stat(format!("digest-conclusions-{id}"), digest.conclusions, self.text("digestConclusions"), section == Some(Section::Conclusions), can_conclusions.then(|| toggle(Section::Conclusions, id.clone())), cx));
        if let Some(todos) = digest.todos {
            stats = stats.child(self.digest_stat(format!("digest-todos-{id}"), todos, todo_label.clone(), section == Some(Section::Todos), can_todos.then(|| toggle(Section::Todos, id.clone())), cx));
        }
        let mut body = vec![div().font_weight(FontWeight::SEMIBOLD).child(self.text("digestTitle")).into_any_element()];
        // 现在的早报不放数字：先列今日接续，再列昨天各话题定下的结论。
        if digest.decided.is_none() {
            body.push(stats.into_any_element());
        }
        if let Some(note) = &digest.note {
            body.push(div().text_size(px(11.0)).text_color(color(p.text_2)).child(note.clone()).into_any_element());
        }
        // 现在的早报既没有接续也没有结论时，照原文说一句，别只剩标题。
        if digest.decided.as_ref().is_some_and(Vec::is_empty) && digest.suggestions.is_empty() {
            body.push(div().text_size(px(11.0)).text_color(color(p.text_2)).child(reminder.text.replace('\n', " ")).into_any_element());
        }
        let links = reminders::digest_topic_links(&digest.suggestions, reminder.digest_topic_ids.as_deref(), &self.topic_names, digest.items);
        if !links.is_empty() {
            let mut list = div().flex().flex_col().gap(px(2.0));
            for (index, (name, topic)) in links.into_iter().enumerate() {
                let rank = div().flex_none().w(px(16.0)).text_size(px(11.0)).text_color(color(p.text_3)).child((index + 1).to_string());
                let mut row = div().flex().flex_row().items_center().gap(px(4.0)).min_w_0().child(rank);
                row = match topic {
                    Some(topic) => row.child(
                        div()
                            .id(SharedString::from(format!("digest-follow-{id}-{index}")))
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(2.0))
                            .min_w_0()
                            .cursor_pointer()
                            .text_color(color(p.accent))
                            .hover(|row| row.underline())
                            .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(name))
                            .child(icon("chevron-right", 13.0, p.accent))
                            .on_click(cx.listener(move |this, _, _, cx| this.open_reminder_topic(&topic, None, cx))),
                    ),
                    None => row.child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(name)),
                };
                list = list.child(row);
            }
            body.push(div().flex().flex_col().gap(px(2.0)).child(div().text_size(px(11.0)).text_color(color(p.text_2)).child(self.text(if digest.recent { "digestContinue" } else { "digestFollow" }))).child(list).into_any_element());
        }
        if let Some(decided) = digest.decided.as_ref().filter(|decided| !decided.is_empty()) {
            let links = reminders::digest_decided_links(decided, reminder.digest_decided_topic_ids.as_deref(), &self.topic_names);
            let mut list = div().flex().flex_col().gap(px(6.0));
            for (index, ((name, text), topic)) in decided.iter().zip(links).enumerate() {
                let name = name.clone();
                let label = div().text_size(px(11.0)).min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis();
                let label = match topic {
                    Some(topic) => label
                        .id(SharedString::from(format!("digest-decided-{id}-{index}")))
                        .cursor_pointer()
                        .text_color(color(p.accent))
                        .hover(|row| row.underline())
                        .child(name)
                        .on_click(cx.listener(move |this, _, _, cx| this.open_reminder_topic(&topic, None, cx)))
                        .into_any_element(),
                    None => label.text_color(color(p.text_2)).child(name).into_any_element(),
                };
                list = list.child(div().flex().flex_col().gap(px(1.0)).min_w_0().child(label).child(div().min_w_0().child(text.clone())));
            }
            body.push(div().flex().flex_col().gap(px(2.0)).child(div().text_size(px(11.0)).text_color(color(p.text_2)).child(self.text("digestDecided"))).child(list).into_any_element());
        }
        if let Some(section) = section {
            body.push(self.digest_detail(reminder, digest, section, detail, cx).into_any_element());
        }

        let mut footer = footer_row();
        if can_conclusions {
            let open = section == Some(Section::Conclusions);
            let target = id.clone();
            footer = footer.child(link(SharedString::from(format!("digest-view-{id}")), self.text(if open { "digestHideConclusions" } else { "digestViewConclusions" }), p).on_click(cx.listener(move |this, _, _, cx| this.toggle_section(&target, Section::Conclusions, cx))));
        }
        let ignore = {
            let reminder = reminder.clone();
            self.action_button(format!("reminder-ignore-{id}"), self.text("reminderIgnoreRead"), Variant::Ghost, "ignore", &reminder).on_click(cx.listener(move |this, _, _, cx| {
                if !this.reminder_busy() {
                    this.remind_action(&reminder, "ignore", None, cx);
                }
            }))
        };
        shell(body, footer.child(ignore), p)
    }

    fn digest_detail(&self, reminder: &Reminder, digest: &Digest, section: Section, detail: Option<&Detail>, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let note = |text: String| div().text_size(px(11.0)).text_color(color(p.text_2)).child(text);
        let panel = div().flex().flex_col().gap(px(4.0)).max_h(px(260.0)).overflow_hidden();
        match detail {
            None | Some(Detail::Loading) => note(self.text("digestDetailLoading")),
            Some(Detail::Failed) => {
                let id = reminder.id.clone();
                div().flex().flex_row().items_center().gap(px(6.0)).child(note(self.text("actionFailed"))).child(link(SharedString::from(format!("digest-retry-{id}")), self.text("retry"), p).on_click(cx.listener(move |this, _, _, cx| this.remind_fetch_detail(&id, cx))))
            }
            Some(Detail::Loaded { text, todos }) => match section {
                Section::Todos => {
                    let mut list = panel;
                    let shown = todos.as_deref().unwrap_or(&[]);
                    for (index, todo) in shown.iter().enumerate() {
                        let name = self.topic_names.iter().find(|(id, _)| id == &todo.topic_id).map(|(_, name)| name.clone());
                        let mut row = div().flex().flex_row().items_baseline().gap(px(8.0)).child(div().flex_1().min_w_0().child(format!("{}. {}", index + 1, todo.text)));
                        if let Some(name) = name {
                            let (topic, session) = (todo.topic_id.clone(), todo.session_key.clone());
                            row = row.child(link(SharedString::from(format!("digest-todo-{}-{index}", reminder.id)), name, p).on_click(cx.listener(move |this, _, _, cx| this.open_reminder_topic(&topic, session.as_deref(), cx))));
                        }
                        list = list.child(row);
                    }
                    if todos.is_none() || shown.len() < digest.todos.unwrap_or(0) as usize {
                        list = list.child(note(self.text("digestTodosUnavailable")));
                    }
                    list
                }
                Section::Conclusions => match text.as_deref().and_then(reminders::parse_digest_detail) {
                    Some(parsed) => {
                        let mut list = panel;
                        for (index, (text, topic)) in parsed.conclusions.iter().enumerate() {
                            let mut row = div().flex().flex_row().items_baseline().gap(px(8.0)).child(div().flex_1().min_w_0().child(format!("{}. {text}", index + 1)));
                            if let Some(topic) = topic {
                                row = row.child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_2)).child(topic.clone()));
                            }
                            list = list.child(row);
                        }
                        if let Some(extra) = parsed.note {
                            list = list.child(note(extra));
                        }
                        list
                    }
                    None => div().child(self.detail_box(text.clone().unwrap_or_else(|| self.text("digestDetailUnavailable")))),
                },
            },
        }
    }

    /// 提醒区：标题加数量、前两条、其余折叠、结果提示。没有提醒时不画。
    pub(super) fn reminders_block(&self, window: &Window, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        let list = &self.reminders.list;
        if list.is_empty() {
            return None;
        }
        let shown = if self.reminders.show_all { list.len() } else { PREVIEW.min(list.len()) };
        let mut head = div().flex().flex_row().items_center().justify_between().gap(px(12.0)).child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .text_size(px(12.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(color(p.text_2))
                .child(self.text("reminders"))
                .child(div().text_size(px(11.0)).text_color(color(p.text_3)).child(list.len().to_string())),
        );
        if list.len() > PREVIEW {
            let label = if self.reminders.show_all { self.text("todayRemindersCollapse") } else { self.text_with("todayRemindersShowAll", &[("count", &(list.len() - PREVIEW).to_string())]) };
            head = head.child(button("today-reminders-toggle", label, Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| {
                this.reminders.show_all = !this.reminders.show_all;
                cx.notify();
            })));
        }
        let mut cards = div().flex().flex_col().gap(px(8.0)).min_w_0();
        for reminder in &list[..shown] {
            let digest = (reminder.kind == "morning_digest").then(|| reminders::parse_digest(&reminder.text)).flatten();
            cards = cards.child(match digest {
                Some(digest) => self.digest_reminder(reminder, &digest, cx),
                None => self.plain_reminder(reminder, cx),
            });
        }
        // 展开后列表很长时自己滚动，不把后面的会话挤出第一屏。
        let cards = if self.reminders.show_all {
            div().id("today-reminders-list").max_h(window.viewport_size().height * 0.6).overflow_y_scroll().pr(px(4.0)).child(cards).into_any_element()
        } else {
            cards.into_any_element()
        };
        let mut block = div().flex().flex_col().gap(px(8.0)).min_w_0().child(head);
        if let Some((message, ok, _)) = &self.reminders.notice {
            let tone = if *ok { crate::todos::widgets::Tone::Info } else { crate::todos::widgets::Tone::Danger };
            block = block.child(crate::todos::widgets::banner(tone, message.clone(), None, p));
        }
        Some(block.child(cards))
    }
}
