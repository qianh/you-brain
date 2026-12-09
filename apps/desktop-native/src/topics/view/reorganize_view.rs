//! 「重新整理」弹框（网页 `reorganize-dialog.tsx`）。规划由 daemon 在后台跑（要几分钟到十几分钟），
//! 弹框只负责问进度：关掉弹框任务照样继续，下次打开接着看。合并不能撤销，所以整份方案摊开给人看，
//! 每一组都能取消勾选。

use std::collections::HashSet;

use super::edit::ToastTone;
use super::*;
use crate::deck::ui::{self, DialogParts};
use crate::todos::logic::parse_iso_ms;
use crate::todos::widgets::disabled;
use model::parse_topics;
use reorganize::{Plan, PlanStatus};

/// 问进度的间隔，连续问不到几次就当 daemon 没了（网页 `watchReorganize`）。
const WATCH_EVERY: Duration = Duration::from_secs(2);
const MAX_MISSES: u32 = 5;

enum RPhase {
    Planning { started_at: String, queued: bool },
    Ready(Plan),
    Failed(String),
}

pub(super) struct Reorganize {
    pub(super) open: bool,
    /// 还在等第一个回答时是 `None`。
    phase: Option<RPhase>,
    declined: HashSet<String>,
    expanded: HashSet<String>,
    applying: bool,
    last_poll: Option<Instant>,
    polling: bool,
    misses: u32,
    /// 每次重新开始 +1，丢掉旧请求的回答。
    generation: u64,
}

impl Reorganize {
    pub(super) fn new() -> Self {
        Self { open: false, phase: None, declined: HashSet::new(), expanded: HashSet::new(), applying: false, last_poll: None, polling: false, misses: 0, generation: 0 }
    }
}

impl Topics {
    pub(super) fn open_reorganize(&mut self, cx: &mut Context<Self>) {
        self.reorg.open = true;
        // 已经有一份方案就直接看，不重新问。
        if matches!(self.reorg.phase, Some(RPhase::Ready(_))) {
            cx.notify();
            return;
        }
        self.reorg.phase = None;
        self.ask(false, cx);
        cx.notify();
    }

    fn close_reorganize(&mut self, cx: &mut Context<Self>) {
        if self.reorg.applying {
            return;
        }
        self.reorg.open = false;
        cx.notify();
    }

    /// 向 daemon 要当前状态；空闲就开一次新的规划，`refresh` 是丢掉旧方案重来。
    fn ask(&mut self, refresh: bool, cx: &mut Context<Self>) {
        self.reorg.generation += 1;
        let mine = self.reorg.generation;
        self.reorg.misses = 0;
        self.reorg.last_poll = Some(Instant::now());
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move {
            if refresh {
                return client.send_json("POST", "/api/actions/topics-reorganize/plan", &serde_json::json!({ "refresh": true }));
            }
            match client.get_json("/api/actions/topics-reorganize/status") {
                Ok(value) if value.get("state").and_then(|state| state.as_str()) == Some("idle") => client.send_json("POST", "/api/actions/topics-reorganize/plan", &serde_json::json!({})),
                Ok(value) => Ok(value),
                Err(_) => Err(String::new()),
            }
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.reorg.generation {
                    return;
                }
                match result.ok().as_ref().and_then(reorganize::parse_status) {
                    Some(status) => this.show_plan(status),
                    None => this.reorg.phase = Some(RPhase::Failed(this.text("reorganizeFailedBody"))),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn show_plan(&mut self, status: PlanStatus) {
        self.reorg.phase = Some(match status {
            PlanStatus::Ready(plan) => RPhase::Ready(plan),
            PlanStatus::Failed(message) => RPhase::Failed(message),
            PlanStatus::Idle => RPhase::Failed(self.text("reorganizeLost")),
            PlanStatus::Queued(started_at) => RPhase::Planning { started_at, queued: true },
            PlanStatus::Running(started_at) => RPhase::Planning { started_at, queued: false },
        });
    }

    /// 弹框开着、规划还在跑时，每隔几秒问一次（由 `tick` 调用）。
    pub(super) fn watch_reorganize(&mut self, cx: &mut Context<Self>) {
        if !self.reorg.open {
            return;
        }
        // 秒数在走，界面要跟着刷新。
        if matches!(self.reorg.phase, Some(RPhase::Planning { .. })) {
            cx.notify();
        } else {
            return;
        }
        let now = Instant::now();
        if self.reorg.polling || self.reorg.last_poll.is_some_and(|at| now.duration_since(at) < WATCH_EVERY) {
            return;
        }
        self.reorg.polling = true;
        self.reorg.last_poll = Some(now);
        let mine = self.reorg.generation;
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move { client.get_json("/api/actions/topics-reorganize/status").ok() });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.reorg.polling = false;
                if mine != this.reorg.generation || !this.reorg.open {
                    return;
                }
                match result.as_ref().and_then(reorganize::parse_status) {
                    Some(status) => {
                        this.reorg.misses = 0;
                        this.show_plan(status);
                    }
                    None => {
                        this.reorg.misses += 1;
                        if this.reorg.misses >= MAX_MISSES {
                            this.reorg.phase = Some(RPhase::Failed(this.text("reorganizeUnreachable")));
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn regenerate(&mut self, cx: &mut Context<Self>) {
        if self.reorg.applying {
            return;
        }
        self.reorg.phase = None;
        self.reorg.declined.clear();
        self.reorg.expanded.clear();
        self.ask(true, cx);
        cx.notify();
    }

    fn apply_reorganize(&mut self, cx: &mut Context<Self>) {
        let Some(RPhase::Ready(plan)) = &self.reorg.phase else { return };
        let chosen = reorganize::selected_groups(plan, &self.reorg.declined);
        if chosen.is_empty() || self.reorg.applying {
            return;
        }
        let body = reorganize::apply_body(&chosen);
        self.reorg.applying = true;
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move {
            let applied = client.send_json("POST", "/api/actions/topics-reorganize/apply", &body).ok()?;
            let merged = applied.get("merged").and_then(|merged| merged.as_u64()).unwrap_or(0);
            Some((merged, client.get_json("/api/topics").ok()))
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.reorg.applying = false;
                match result {
                    Some((merged, list)) => {
                        if let Some(list) = list {
                            this.topics = parse_topics(&list);
                            this.apply_patch_to_list();
                        }
                        this.reorg.phase = None;
                        this.reorg.open = false;
                        this.last_load = None;
                        this.push_toast(this.text_with("reorganizeDone", &[("count", &merged.to_string())]), ToastTone::Success, 6000, None, cx);
                    }
                    None => this.push_toast(this.text("reorganizeApplyFailed"), ToastTone::Danger, 7000, None, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// 页头「重新整理」按钮。
    pub(super) fn reorganize_button(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        button("topics-reorganize", self.text("reorganize"), Variant::Secondary, true, self.palette).on_click(cx.listener(|this, _, _, cx| this.open_reorganize(cx)))
    }

    fn group_row(&self, index: usize, group: &reorganize::Group, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let on = !self.reorg.declined.contains(&group.into_id);
        let open = self.reorg.expanded.contains(&group.into_id);
        let sessions: u64 = group.members.iter().map(|member| member.session_count).sum();
        let count = group.members.len().to_string();
        let counts = self.text_with(if group.archive { "reorganizeArchiveCount" } else { "reorganizeMergeCount" }, &[("count", &count), ("sessions", &sessions.to_string())]);
        let id = group.into_id.clone();
        let applying = self.reorg.applying;
        let tick = div()
            .flex_none()
            .size(px(16.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(4.0))
            .border_1()
            .border_color(color(if on { p.accent } else { p.border_strong }))
            .bg(color(if on { p.accent } else { p.surface }))
            .when(on, |tick| tick.child(icon("check", 12.0, 0xffffffff)));
        let head = div()
            .id(SharedString::from(format!("topics-reorg-head-{index}")))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .child(tick)
            .child(div().flex_1().min_w_0().text_size(px(13.0)).font_weight(FontWeight::MEDIUM).child(group.name.clone()))
            .child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).child(counts));
        let head = if applying {
            disabled(head)
        } else {
            head.cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                reorganize::toggle(&mut this.reorg.declined, &id);
                cx.notify();
            }))
        };
        let toggle_id = group.into_id.clone();
        let toggle = div()
            .id(SharedString::from(format!("topics-reorg-toggle-{index}")))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(2.0))
            .pl(px(24.0))
            .cursor_pointer()
            .text_size(px(12.0))
            .text_color(color(p.accent))
            .child(self.text(if open { "reorganizeHide" } else { "reorganizeShow" }))
            .child(icon(if open { "chevron-up" } else { "chevron-down" }, 14.0, p.accent))
            .on_click(cx.listener(move |this, _, _, cx| {
                reorganize::toggle(&mut this.reorg.expanded, &toggle_id);
                cx.notify();
            }));
        let mut item = div()
            .flex()
            .flex_col()
            .items_start()
            .gap(px(6.0))
            .px(px(12.0))
            .py(px(10.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(p.border))
            .when(!on, |item| item.opacity(0.55))
            .child(div().w_full().child(head));
        if !group.reason.is_empty() {
            item = item.child(div().pl(px(24.0)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(group.reason.clone()));
        }
        item = item.child(toggle);
        if open {
            let mut members = div().flex().flex_col().gap(px(2.0)).pl(px(24.0)).text_size(px(12.0));
            for member in &group.members {
                members = members.child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(4.0))
                        .child(div().min_w_0().child(member.name.clone()))
                        .child(div().flex_none().text_color(color(p.text_3)).child(format!("· {}", self.text_with("topicSessionCount", &[("count", &member.session_count.to_string())])))),
                );
            }
            item = item.child(members);
        }
        item
    }

    pub(super) fn reorganize_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.reorg.open {
            return None;
        }
        let p = self.palette;
        let applying = self.reorg.applying;
        let ready = match &self.reorg.phase {
            Some(RPhase::Ready(plan)) => Some(plan),
            _ => None,
        };
        let chosen = ready.map(|plan| reorganize::selected_groups(plan, &self.reorg.declined).len()).unwrap_or(0);
        let waiting_label = match &self.reorg.phase {
            Some(RPhase::Planning { queued: true, .. }) => self.text("reorganizeQueued"),
            _ => self.text("reorganizePlanning"),
        };
        let description = match (&self.reorg.phase, ready) {
            (_, Some(plan)) if plan.groups.is_empty() => self.text("reorganizeNothing"),
            (_, Some(plan)) => self.text_with("reorganizeSummary", &[("before", &plan.topic_count.to_string()), ("after", &reorganize::topics_after(plan, &self.reorg.declined).to_string())]),
            (Some(RPhase::Failed(_)), _) => self.text("reorganizeFailedTitle"),
            _ => waiting_label.clone(),
        };

        let body: AnyElement = match &self.reorg.phase {
            None => div().flex().flex_col().gap(px(8.0)).text_size(px(12.0)).text_color(color(p.text_2)).child(waiting_label.clone()).child(self.text("reorganizeWait")).into_any_element(),
            Some(RPhase::Planning { started_at, .. }) => {
                let elapsed = parse_iso_ms(started_at).map(|start| reorganize::format_elapsed(now_ms() - start)).unwrap_or_else(|| "0:00".into());
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .text_size(px(12.0))
                    .text_color(color(p.text_2))
                    .child(waiting_label.clone())
                    .child(format!("{}{}", self.text_with("reorganizeElapsed", &[("time", &elapsed)]), self.text("reorganizeWait")))
                    .into_any_element()
            }
            Some(RPhase::Failed(message)) => div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(message.clone()).into_any_element(),
            Some(RPhase::Ready(plan)) if plan.groups.is_empty() => div().into_any_element(),
            Some(RPhase::Ready(plan)) => {
                let mut list = div().flex().flex_col().gap(px(8.0));
                if plan.reviewed_count < plan.topic_count {
                    list = list.child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.text_with("reorganizePartial", &[("count", &plan.reviewed_count.to_string())])));
                }
                for (index, group) in plan.groups.iter().enumerate() {
                    list = list.child(self.group_row(index, group, cx));
                }
                list.into_any_element()
            }
        };

        let waiting = matches!(self.reorg.phase, None | Some(RPhase::Planning { .. }));
        let cancel = button("topics-reorg-cancel", self.text(if waiting { "reorganizeBackground" } else { "cancel" }), Variant::Ghost, false, p);
        let cancel = if applying { disabled(cancel) } else { cancel.on_click(cx.listener(|this, _, _, cx| this.close_reorganize(cx))) };
        let again = (ready.is_some() || matches!(self.reorg.phase, Some(RPhase::Failed(_)))).then(|| {
            let again = button("topics-reorg-again", self.text("reorganizeAgain"), Variant::Secondary, false, p);
            if applying { disabled(again) } else { again.on_click(cx.listener(|this, _, _, cx| this.regenerate(cx))) }
        });
        let apply = ready.filter(|plan| !plan.groups.is_empty()).map(|_| {
            let apply = button("topics-reorg-apply", self.text_with("reorganizeApply", &[("count", &chosen.to_string())]), Variant::Primary, false, p);
            if applying || chosen == 0 { disabled(apply) } else { apply.on_click(cx.listener(|this, _, _, cx| this.apply_reorganize(cx))) }
        });
        let dismiss = cx.entity();
        Some(
            ui::modal(
                "topics-reorganize-dialog",
                window,
                p,
                DialogParts {
                    title: self.text("reorganizeTitle").into(),
                    description: Some(description.into()),
                    body: Some(body),
                    footer: div().child(cancel).children(again).children(apply),
                    wide: true,
                },
                move |_, cx| dismiss.update(cx, |this, cx| this.close_reorganize(cx)),
            )
            .into_any_element(),
        )
    }
}
