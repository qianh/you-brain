//! 核对变更对话框（网页 `TaskReviewDialog`、`RepositoryDiff`）：读任务分支的变更，勾选确认后合并，或写反馈退回 T3。

use std::time::Duration;

use gpui_kit::component::input::{Textarea, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::*;

use super::logic;
use super::model::{Action, Diff, Phase, Review, Task};
use super::view::Todos;
use super::widgets::{Tone, banner, disabled};
use crate::deck::ui::{self, DialogParts, Variant, button, color, icon};
use crate::theme::Palette;

const MONO: &str = "Menlo";
const REVIEW_WAIT: Duration = Duration::from_secs(60);
const DIFF_LINE: f32 = 18.7;
const FEEDBACK_MAX: usize = 10_000;

pub(super) enum ReviewData {
    Loading,
    Ready(Review),
    Failed(String),
}

/// 差异按行切好，列表只画看得见的行。
pub(super) struct DiffLines {
    pub lines: Vec<SharedString>,
    pub longest: usize,
    pub scroll: UniformListScrollHandle,
}

impl DiffLines {
    fn new(text: &str) -> Self {
        let lines: Vec<SharedString> = text.lines().map(|line| SharedString::from(line.replace('\t', "  "))).collect();
        let longest = lines.iter().enumerate().max_by_key(|(_, line)| line.chars().count()).map_or(0, |(index, _)| index);
        Self { lines, longest, scroll: UniformListScrollHandle::new() }
    }
}

pub(super) struct Reviewing {
    pub task: Task,
    pub data: ReviewData,
    /// 读取或操作失败的说明。
    pub error: Option<String>,
    pub ack: bool,
    pub feedback: Entity<TextareaState>,
    /// 点「刷新」「重试」加一，让旧响应作废。
    revision: u64,
    /// 主仓库（或批次里每个仓库）的差异，按显示顺序。
    pub diffs: Vec<DiffLines>,
    pub _subscription: Subscription,
}

impl Reviewing {
    pub fn is_batch(&self) -> bool {
        matches!(&self.data, ReviewData::Ready(review) if review.batch.is_some())
    }
}

impl Todos {
    pub(super) fn open_review(&mut self, task: Task, window: &mut Window, cx: &mut Context<Self>) {
        let feedback = cx.new(|cx| TextareaState::new(window, cx).rows(3).placeholder(self.text("tasksFeedbackPlaceholder")));
        let limit = cx.subscribe_in(&feedback, window, |_, input, event: &gpui_kit::component::input::InputEvent, window, cx| {
            if let gpui_kit::component::input::InputEvent::Change = event {
                let value = input.read(cx).value();
                if value.chars().count() > FEEDBACK_MAX {
                    let cut: String = value.chars().take(FEEDBACK_MAX).collect();
                    input.update(cx, |input, cx| input.set_value(cut, window, cx));
                }
                cx.notify();
            }
        });
        self.review = Some(Reviewing { task, data: ReviewData::Loading, error: None, ack: false, feedback, revision: 0, diffs: Vec::new(), _subscription: limit });
        self.load_review(cx);
        cx.notify();
    }

    fn load_review(&mut self, cx: &mut Context<Self>) {
        let Some(review) = self.review.as_mut() else { return };
        review.revision += 1;
        review.data = ReviewData::Loading;
        review.error = None;
        review.ack = false;
        let revision = review.revision;
        let id = review.task.id.clone();
        let mut path = format!("/api/tasks/review?id={}", crate::deck::encode_query(&id));
        if let Some(device) = &self.device {
            path.push_str(&format!("&device={}", crate::deck::encode_query(device)));
        }
        let client = self.endpoint.client();
        let wait = if self.device.is_some() { Duration::from_secs(120) } else { REVIEW_WAIT };
        let read = cx.background_executor().spawn(async move { client.read_json(&path, wait) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                let Some(review) = this.review.as_mut().filter(|review| review.revision == revision && review.task.id == id) else { return };
                match result {
                    Ok(body) => match super::model::parse_review(&body) {
                        Some(loaded) => {
                            review.diffs = match &loaded.batch {
                                Some(batch) => batch.repositories.iter().filter_map(|repo| repo.diff.as_ref()).map(|diff| DiffLines::new(&diff.diff)).collect(),
                                None => vec![DiffLines::new(&loaded.diff.diff)],
                            };
                            review.data = ReviewData::Ready(loaded);
                        }
                        None => review.data = ReviewData::Failed("daemon 返回的数据不完整".to_string()),
                    },
                    Err(error) => review.data = ReviewData::Failed(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn close_review(&mut self, cx: &mut Context<Self>) {
        if !self.busy {
            self.review = None;
            cx.notify();
        }
    }

    /// 批准（要先勾选确认）或退回（要有反馈）。
    fn decide(&mut self, approve: bool, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(review) = self.review.as_mut() else { return };
        let ReviewData::Ready(loaded) = &review.data else { return };
        let feedback = review.feedback.read(cx).value().trim().to_string();
        if (approve && !review.ack) || (!approve && feedback.is_empty()) {
            return;
        }
        review.error = None;
        let id = review.task.id.clone();
        let action = match (approve, &loaded.batch) {
            (true, Some(batch)) => Action::ApproveBatch { id: id.clone(), review_token: batch.token.clone() },
            (true, None) => Action::Approve { id: id.clone(), review_sha: loaded.diff.head_sha.clone() },
            (false, _) => Action::Reject { id: id.clone(), feedback },
        };
        let (approved, synced, rejected) = (self.text("tasksApproved"), self.text("tasksApproveSynced"), self.text("tasksRejected"));
        let path = format!("/api/tasks/action{}", self.device_query_pub());
        let body = action.body();
        self.mutate(
            move |client| client.send_json_within("POST", &path, &body, Duration::from_secs(120)),
            move |board| {
                if !approve {
                    return Some(rejected);
                }
                // 合并时发现 develop 有新提交并冲突：任务被交回 T3（又在运行），提示和成功不同。
                let running = board.tasks.iter().find(|task| task.id == id).is_some_and(|task| task.status == super::model::Status::Running);
                Some(if running { synced } else { approved })
            },
            None,
            cx,
        );
    }

    // ---- 画面 ----

    fn meta_row(&self, label: String, value: String, mono: bool, p: Palette) -> Div {
        div()
            .flex()
            .flex_row()
            .gap(px(12.0))
            .child(div().w(px(110.0)).flex_none().text_color(color(p.text_3)).child(label))
            .child(div().flex_1().min_w_0().when(mono, |value| value.font_family(MONO).text_size(px(11.0))).child(value))
    }

    fn diff_section(&self, index: usize, diff: &Diff, branch: Option<&str>, path: Option<&str>, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let review = self.review.as_ref();
        let meta = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(12.0))
            .rounded(px(8.0))
            .bg(color(p.surface_2))
            .text_size(px(12.0))
            .child(self.meta_row(self.text("tasksBranch"), branch.unwrap_or_default().to_string(), true, p))
            .child(self.meta_row(self.text("tasksCommit"), diff.head_sha.clone(), true, p))
            .child(self.meta_row(self.text("tasksBaseCommit"), diff.base_sha.clone(), true, p))
            .child(self.meta_row(self.text("tasksWorktree"), path.unwrap_or_default().to_string(), true, p));
        let heading = |key: &str| div().mb(px(8.0)).text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(self.text(key));
        let boxed = |content: AnyElement| {
            div().p(px(12.0)).rounded(px(8.0)).border_1().border_color(color(p.border)).bg(color(p.surface_2)).font_family(MONO).text_size(px(11.0)).text_color(color(p.text)).child(content)
        };
        let stat = boxed(div().id(SharedString::from(format!("todos-stat-{index}"))).max_h(px(180.0)).overflow_y_scroll().whitespace_nowrap().child(diff.stat.clone()).into_any_element());
        let lines = review.and_then(|review| review.diffs.get(index));
        let diff_box = lines.map(|lines| {
            let count = lines.lines.len();
            let longest = lines.longest;
            let list = uniform_list(
                SharedString::from(format!("todos-diff-{index}")),
                count,
                cx.processor(move |this, range: std::ops::Range<usize>, _window, _cx| {
                    let p = this.palette;
                    let Some(lines) = this.review.as_ref().and_then(|review| review.diffs.get(index)) else { return Vec::new() };
                    range
                        .map(|row| {
                            div().h(px(DIFF_LINE)).whitespace_nowrap().text_color(color(p.text)).child(lines.lines.get(row).cloned().unwrap_or_default())
                        })
                        .collect()
                }),
            )
            .track_scroll(&lines.scroll)
            .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
            .with_width_from_item(Some(longest))
            .h(px((count as f32 * DIFF_LINE).min(366.0)));
            boxed(list.into_any_element())
        });
        div()
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(meta)
            .child(div().child(heading("tasksChanges")).child(stat))
            .child(
                div()
                    .child(heading("tasksDiff"))
                    .when(diff.truncated, |section| section.child(div().mb(px(8.0)).child(banner(Tone::Warn, self.text("tasksTruncated"), None, p))))
                    .when_some(diff_box, |section, diff_box| section.child(diff_box)),
            )
    }

    pub(super) fn checkbox(&self, checked: bool, p: Palette) -> Div {
        div()
            .flex_none()
            .mt(px(2.0))
            .size(px(14.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(3.0))
            .border_1()
            .border_color(color(if checked { p.accent } else { p.border_strong }))
            .bg(color(if checked { p.accent_solid } else { p.surface }))
            .when(checked, |box_| box_.child(icon("check", 11.0, p.on_accent)))
    }

    pub(super) fn review_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        let review = self.review.as_ref()?;
        let busy = self.busy;
        let entity = cx.entity();
        let title = match self.device_name() {
            Some(name) => format!("{} · {name}", self.text("tasksReviewTitle")),
            None => self.text("tasksReviewTitle"),
        };
        let loaded = match &review.data {
            ReviewData::Ready(loaded) => Some(loaded),
            _ => None,
        };
        let batch = loaded.is_some_and(|loaded| loaded.batch.is_some());
        let description = self.text(if batch { "tasksBatchReviewHint" } else { "tasksReviewHint" });
        let mut body = div().flex().flex_col().gap(px(16.0));
        if let Some(error) = &review.error {
            let reload = button("todos-review-reload", self.text(if loaded.is_some() { "reload" } else { "retry" }), Variant::Secondary, true, p);
            let reload = if busy { disabled(reload) } else { reload.on_click(cx.listener(|this, _, _, cx| this.load_review(cx))) };
            body = body.child(banner(Tone::Danger, error.clone(), Some(reload.into_any_element()), p));
        }
        if let ReviewData::Failed(error) = &review.data {
            let retry = button("todos-review-retry", self.text("retry"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| this.load_review(cx)));
            body = body.child(banner(Tone::Danger, error.clone(), Some(retry.into_any_element()), p));
        }
        if matches!(review.data, ReviewData::Loading) && review.error.is_none() {
            body = body.child(div().flex().items_center().justify_center().min_h(px(150.0)).text_size(px(12.0)).text_color(color(p.text_2)).child(self.text("tasksLoadingReview")));
        }
        if let Some(loaded) = loaded {
            let task = &loaded.task;
            let run = task.run.as_ref();
            let thread = logic::thread_href(run.and_then(|run| run.thread_url.as_deref()), self.device.as_deref());
            let mut head = div().flex().flex_row().flex_wrap().items_center().justify_between().gap(px(12.0)).child(
                div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(task.title.clone()),
            );
            if let Some(href) = thread {
                head = head.child(
                    div()
                        .id("todos-review-thread")
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .text_color(color(p.accent))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.review = None;
                            cx.emit(super::view::TodosEvent::Navigate(href.clone()));
                            cx.notify();
                        }))
                        .child(self.text("tasksOpenT3"))
                        .child(icon("chevron-right", 12.0, p.accent)),
                );
            }
            let summary = run.map(|run| run.summary.clone()).filter(|summary| !summary.is_empty()).unwrap_or_else(|| self.text("tasksNoSummary"));
            body = body.child(head).child(
                div()
                    .child(div().mb(px(8.0)).text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(self.text("tasksSummary")))
                    .child(div().text_size(px(12.0)).line_height(px(18.6)).text_color(color(p.text_2)).child(summary)),
            );
            match &loaded.batch {
                Some(batch) => {
                    let mut shown = 0;
                    for repo in &batch.repositories {
                        let run_repo = run.filter(|run| run.branch.is_some()).and_then(|run| run.batch.as_ref()).and_then(|batch| batch.repositories.iter().find(|item| item.project_id == repo.project_id));
                        let mark = if task.project_id.as_deref() == Some(repo.project_id.as_str()) { format!(" · {}", self.text("tasksPrimaryProject")) } else { String::new() };
                        let mut section = div().flex().flex_col().gap(px(8.0)).child(div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(format!("{}{mark}", repo.name)));
                        section = match &repo.diff {
                            Some(diff) => {
                                let index = shown;
                                shown += 1;
                                section.child(self.diff_section(index, diff, run_repo.map(|repo| repo.branch.as_str()), run_repo.map(|repo| repo.worktree_path.as_str()), cx))
                            }
                            None => {
                                let key = if repo.phase == Phase::Pending { "tasksRepoUnchanged" } else { repo.phase.text_key() };
                                section.child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.text(key)))
                            }
                        };
                        body = body.child(section);
                    }
                }
                None => {
                    body = body.child(self.diff_section(0, &loaded.diff, run.and_then(|run| run.branch.as_deref()), run.and_then(|run| run.worktree_path.as_deref()), cx));
                }
            }
            let ack = review.ack;
            let ack_row = div()
                .id("todos-review-ack")
                .flex()
                .flex_row()
                .items_start()
                .gap(px(8.0))
                .p(px(12.0))
                .rounded(px(8.0))
                .bg(color(p.success_soft))
                .text_size(px(12.0))
                .line_height(px(18.0))
                .cursor_pointer()
                .on_click(cx.listener(|this, _, _, cx| {
                    if !this.busy {
                        if let Some(review) = this.review.as_mut() {
                            review.ack = !review.ack;
                        }
                    }
                    cx.notify();
                }))
                .child(self.checkbox(ack, p))
                .child(div().flex_1().child(self.text(if batch { "tasksBatchAcknowledged" } else { "tasksAcknowledged" })));
            let focused = review.feedback.read(cx).focus_handle(cx).is_focused(window);
            let feedback = div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.text("tasksFeedback")))
                .child(
                    div()
                        .min_h(px(64.0))
                        .px(px(12.0))
                        .py(px(8.0))
                        .rounded(px(8.0))
                        .border_1()
                        .border_color(color(if focused { p.accent } else { 0x00000000 }))
                        .bg(color(if focused { p.surface } else { p.surface_2 }))
                        .text_size(px(12.0))
                        .text_color(color(p.text))
                        .child(Textarea::new(&review.feedback).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(busy)),
                );
            body = body.child(ack_row).child(feedback);
        }

        let feedback_empty = review.feedback.read(cx).value().trim().is_empty();
        let approve_label = if batch {
            self.text("tasksApproveBatch")
        } else if let Some(name) = self.device_name() {
            self.text_with("tasksApproveDevice", &[("device", &name)])
        } else {
            self.text("tasksApprove")
        };
        let close = button("todos-review-close", self.text("tasksMeetingClose"), Variant::Ghost, false, p);
        let close = if busy { disabled(close) } else { close.on_click(cx.listener(|this, _, _, cx| this.close_review(cx))) };
        let reject = button("todos-review-reject", self.text("tasksReject"), Variant::Secondary, false, p);
        let reject = if busy || loaded.is_none() || feedback_empty { disabled(reject) } else { reject.on_click(cx.listener(|this, _, _, cx| this.decide(false, cx))) };
        let approve = button("todos-review-approve", approve_label, Variant::Primary, false, p);
        let approve = if loaded.is_none() || !review.ack || busy { disabled(approve) } else { approve.on_click(cx.listener(|this, _, _, cx| this.decide(true, cx))) };
        Some(ui::modal(
            "todos-review",
            window,
            p,
            DialogParts { title: title.into(), description: Some(description.into()), body: Some(body.into_any_element()), footer: div().child(close).child(reject).child(approve), wide: true },
            move |_, cx| entity.update(cx, |this, cx| this.close_review(cx)),
        ))
    }
}
