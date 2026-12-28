//! TODO 页的画面，尺寸和颜色照 `apps/web/src/styles/pages/tasks.css`。

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::logic::{self, Counts, TasksView};
use super::model::{Action, Phase, Status, Task, TaskVersion};
use super::view::{Confirm, Menu, Tab, Todos};
use super::widgets::{Tone, banner, disabled, segmented, select_popup, select_trigger};
use crate::deck::ui::{self, DialogParts, Variant, alpha, button, button_with_icon, color, icon};
use crate::theme::Palette;
use crate::motion::{self, Motion};
use std::time::Instant;

pub(super) const MONO: &str = "Menlo";
const PAGE_PAD: f32 = 20.0;
/// 窗口至少这么宽时任务页左边加一栏项目，右边是看板，或视图卡片和任务列表。
const SIDEBAR_FROM: f32 = 1180.0;
const SIDEBAR_WIDTH: f32 = 200.0;

/// 显示时区相对 UTC 的偏移（秒），取系统当前时区。
pub(crate) fn local_offset(utc_secs: i64) -> i64 {
    let time = utc_secs as libc::time_t;
    let mut parts = unsafe { std::mem::zeroed::<libc::tm>() };
    unsafe { libc::localtime_r(&time, &mut parts) };
    parts.tm_gmtoff
}

pub(super) fn status_tint(status: Status, worktree_blocked: bool, palette: Palette) -> u32 {
    if worktree_blocked {
        return palette.warn_text;
    }
    match status {
        Status::Review => palette.warn_text,
        Status::Preparing | Status::Planning | Status::Running | Status::Merging => palette.accent,
        Status::Failed => palette.danger_text,
        Status::Done => palette.success_text,
        Status::Queued => palette.text_3,
    }
}

pub(super) fn priority_badge(priority: u8, p: Palette) -> Div {
    let (bg, fg) = match priority {
        0 => (p.danger_soft, p.danger_text),
        1 => (p.warn_soft, p.warn_text),
        _ => (p.surface_2, p.text_2),
    };
    div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .min_w(px(28.0))
        .h(px(24.0))
        .rounded(px(6.0))
        .bg(color(bg))
        .text_color(color(fg))
        .font_family(MONO)
        .text_size(px(11.0))
        .font_weight(FontWeight::SEMIBOLD)
        .child(format!("P{priority}"))
}

/// 后片、任务纸页、半透明前片。只画当前项目中未完成的任务，最多三张。
fn project_folder(p: Palette, enabled: bool, count: usize, open: f32) -> Div {
    let tint = if enabled { p.success_text } else { p.accent };
    let mut stack = div().relative().w(px(54.0)).h(px(48.0)).flex_none()
        .child(div().absolute().left(px(4.0)).bottom(px(26.0)).w(px(21.0)).h(px(12.0))
            .rounded_t(px(5.0)).bg(color(alpha(tint, 0x92))))
        .child(div().absolute().left(px(4.0)).bottom(px(2.0)).w(px(46.0)).h(px(32.0))
            .rounded(px(6.0)).bg(color(alpha(tint, 0x92))));
    for i in 0..count.min(3) {
        let side = match (count, i) { (1, _) | (_, 2) => 0.0, (_, 0) => -1.0, _ => 1.0 };
        let x = 14.0 + side * (5.0 + 9.0 * open);
        let y = 9.0 + open * if side == 0.0 { 13.0 } else { 7.0 };
        let angle = radians((side * (8.0 + 15.0 * open)).to_radians());
        for (inset, ink) in [(1.0, p.border_strong), (0.0, if p.theme.is_dark() { p.text_2 } else { p.surface })] {
            stack = stack.child(svg().path(crate::assets::SHEET).absolute()
                .left(px(x - inset)).bottom(px(y - inset))
                .w(px(26.0 + 2.0 * inset)).h(px(30.0 + 2.0 * inset))
                .text_color(color(ink)).with_transformation(Transformation::rotate(angle)));
        }
    }
    stack.child(div().absolute().left(px(2.0 - open)).bottom(px(1.0))
        .w(px(50.0 + 2.0 * open)).h(px(26.0 - open * 7.0))
        .rounded(px(6.0)).border_1().border_color(color(0xffffff77))
        .bg(linear_gradient(165.0, linear_color_stop(color(alpha(p.surface, 0xbd)), 0.0),
            linear_color_stop(color(alpha(tint, 0xc2)), 1.0))))
}

impl Todos {
    fn entity(cx: &mut Context<Self>) -> Entity<Self> {
        cx.entity()
    }

    /// 窗口够宽才有左栏和看板；窄窗口只有列表。
    fn wide(window: &Window) -> bool {
        f32::from(window.viewport_size().width) >= SIDEBAR_FROM
    }

    fn header(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let entity = Self::entity(cx);
        let tabs = [(Tab::Tasks, self.text("tasksTabTasks")), (Tab::Projects, self.text("tasksTabProjects"))];
        let switch = segmented("todos-tab", &tabs, &self.tab, p, {
            let entity = entity.clone();
            move |tab, _, cx| {
                entity.update(cx, |this, cx| {
                    this.tab = tab;
                    this.menu = None;
                    cx.notify();
                })
            }
        });
        let views = (Self::wide(window) && self.tab == Tab::Tasks).then(|| {
            let entity = Self::entity(cx);
            let views = [(TasksView::Board, self.text("tasksViewBoard")), (TasksView::List, self.text("tasksViewList"))];
            segmented("todos-view", &views, &self.view, p, move |view, _, cx| entity.update(cx, |this, cx| this.set_view(view, cx)))
        });
        let reload = self.text("reload");
        let refresh = ui::icon_button("todos-refresh", "refresh", p, true)
            .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(reload.clone()).build(window, cx))
            .on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
        let create = button_with_icon("todos-new", "plus", self.text("tasksNew"), Variant::Primary, false, p);
        // 需求来源的角标：听记和聊天里待确认的事项合计。
        let pending = self.board().map_or(0, |board| board.inbox.as_ref().map_or(0, |inbox| inbox.pending()) + board.chat.as_ref().map_or(0, |chat| chat.pending()));
        let import = self.device.is_none().then(|| {
            let mut import = button_with_icon("todos-import", "inbox", self.text("tasksSources"), Variant::Secondary, false, p);
            if pending > 0 {
                import = import.child(div().min_w(px(18.0)).h(px(18.0)).px(px(5.0)).flex().items_center().justify_center().rounded_full().bg(color(p.accent)).text_color(color(p.on_accent)).text_size(px(10.0)).font_weight(FontWeight::SEMIBOLD).child(pending.to_string()));
            }
            if self.busy { disabled(import) } else { import.on_click(cx.listener(|this, _, window, cx| this.open_meeting(window, cx))) }
        });
        let create = if self.can_write() { create.on_click(cx.listener(|this, _, window, cx| this.open_editor(None, window, cx))) } else { disabled(create) };
        div()
            .flex()
            .flex_row()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(
                div().flex().items_center().gap(px(8.0)).child(switch).children(views)
                    .children(self.device_name().map(|name| div().max_w(px(160.0)).truncate().text_size(px(12.0)).text_color(color(p.text_2)).child(name.to_string()))),
            )
            .child(div().flex().flex_wrap().items_center().justify_end().ml_auto().gap(px(8.0)).child(refresh).children(import).child(create))
    }

    fn device_bar(&self, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        if self.devices.is_empty() {
            return None;
        }
        let mut items: Vec<(Option<String>, String, bool)> = vec![(None, self.text("dshDeckT3Local"), true)];
        items.extend(self.devices.iter().map(|device| (Some(device.id.clone()), device.name.clone(), device.online)));
        let mut bar = div().flex().flex_row().items_center().gap(px(4.0)).pb(px(2.0)).overflow_hidden();
        for (index, (id, name, online)) in items.into_iter().enumerate() {
            let selected = id == self.device;
            let key = id.clone().unwrap_or_else(|| "local".to_string());
            let review = self.boards.get(&key).map_or(0, |board| board.tasks.iter().filter(|task| task.status == Status::Review).count());
            let (fg, bg, border) = if selected { (p.accent, p.accent_soft, p.accent) } else { (p.text_2, p.surface, p.border) };
            let target = id.clone();
            let tab = div()
                .id(SharedString::from(format!("todos-device-{index}")))
                .flex_none()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .h(px(24.0))
                .max_w(px(210.0))
                .px(px(10.0))
                .rounded(px(8.0))
                .border_1()
                .border_color(color(border))
                .bg(color(bg))
                .text_size(px(12.0))
                .text_color(color(fg))
                .when(selected, |tab| tab.font_weight(FontWeight::SEMIBOLD))
                .when(!online, |tab| tab.opacity(0.72))
                .cursor_pointer()
                .hover(move |tab| if selected { tab } else { tab.bg(color(p.hover)).text_color(color(p.text)) })
                .on_click(cx.listener(move |this, _, _, cx| this.select_device(target.clone(), cx)))
                .child(icon(if id.is_none() { "laptop" } else { "monitor" }, 14.0, fg))
                .when(id.is_some(), |tab| tab.child(div().size(px(6.0)).flex_none().rounded_full().bg(color(if online { p.success } else { p.text_3 }))))
                .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(name))
                .when(review > 0, |tab| {
                    tab.child(
                        div()
                            .flex_none()
                            .min_w(px(16.0))
                            .h(px(16.0))
                            .px(px(5.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded_full()
                            .bg(color(p.warn))
                            .text_color(color(0xffffffff))
                            .font_family(MONO)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(review.to_string()),
                    )
                });
            bar = bar.child(tab);
        }
        Some(bar)
    }

    fn banners(&self, cx: &mut Context<Self>) -> Vec<Div> {
        let p = self.palette;
        let mut out = Vec::new();
        let board = self.board();
        let name = self.device_name().unwrap_or_default();
        if self.remote_offline() && board.is_some() {
            let back = button("todos-back-local", self.text("tasksBackToLocal"), Variant::Secondary, true, p)
                .on_click(cx.listener(|this, _, _, cx| this.select_device(None, cx)))
                .into_any_element();
            out.push(banner(Tone::Warn, self.text_with("tasksDeviceOfflineCache", &[("name", &name)]), Some(back), p));
        }
        if self.remote_no_dispatch() && board.is_some() {
            out.push(banner(Tone::Warn, self.text("tasksDeviceNoDispatchHint"), None, p));
        }
        if let Some(error) = self.errors.get(&self.device_key()).filter(|_| !self.remote_offline() && !self.remote_no_dispatch()) {
            let retry = button("todos-retry", self.text("retry"), Variant::Secondary, true, p)
                .on_click(cx.listener(|this, _, _, cx| this.refresh(cx)))
                .into_any_element();
            out.push(banner(Tone::Danger, format!("{}: {error}", self.text("tasksLoadFailed")), Some(retry), p));
        }
        if let Some(detail) = board.and_then(|board| board.connection_error.as_deref()) {
            out.push(banner(Tone::Warn, self.text_with("tasksConnection", &[("detail", detail)]), None, p));
        }
        out
    }

    /// 按状态分的视图卡片，点一下筛选、再点回到全部。`failed` 是当前项目里失败的任务数。
    fn metrics(&self, counts: Counts, failed: usize, compact: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let pending = self.board().is_none();
        let cells = [
            ("all", "tasksAll", counts.all, p.text_2, p.surface_3),
            ("queued", "tasksQueued", counts.queued, p.text_2, p.surface_3),
            ("active", "tasksActive", counts.active, p.accent, p.accent_soft),
            ("review", "tasksReview", counts.review, p.warn_text, p.warn_soft),
            ("failed", "tasksFailed", failed, p.danger_text, p.danger_soft),
            ("done", "tasksDone", counts.done, p.success_text, p.success_soft),
        ];
        let mut row = div().flex_none().flex().flex_row().flex_wrap().gap(px(4.0)).border_b_1().border_color(color(p.border));
        for (key, label, value, tint, background) in cells {
            let selected = self.status == key;
            let highlight = selected && matches!(key, "all" | "queued");
            row = row.child(
                div()
                    .id(SharedString::from(format!("todos-metric-{key}")))
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(if compact { 4.0 } else { 8.0 }))
                    .h(px(if compact { 34.0 } else { 40.0 }))
                    .px(px(if compact { 5.0 } else { 12.0 }))
                    .border_b_2()
                    .border_color(color(if selected { p.accent } else { 0x00000000 }))
                    .cursor_pointer()
                    .hover(move |cell| cell.bg(color(p.hover)))
                    .active(move |cell| cell.bg(color(p.pressed)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.status = if this.status == key { "all".to_string() } else { key.to_string() };
                        cx.notify();
                    }))
                    .child(div().text_size(px(if compact { 12.0 } else { 13.0 })).font_weight(FontWeight::MEDIUM).text_color(color(if selected { p.accent } else { p.text_2 })).child(self.text(label)))
                    .child(
                        div()
                            .min_w(px(22.0)).px(px(5.0)).rounded(px(5.0)).text_center()
                            .bg(color(if highlight { p.accent_soft } else { background }))
                            .text_size(px(12.0)).line_height(px(20.0)).font_weight(FontWeight::SEMIBOLD)
                            .text_color(color(if pending { p.text_3 } else if highlight { p.accent } else { tint }))
                            .child(if pending { "—".to_string() } else { value.to_string() }),
                    ),
            );
        }
        row
    }

    fn filter_select(
        &self,
        kind: Menu,
        options: Vec<(String, String)>,
        value: &str,
        label_key: &'static str,
        cx: &mut Context<Self>,
    ) -> Div {
        let p = self.palette;
        let open = self.menu == Some(kind);
        let current = options.iter().find(|(option, _)| option == value).map(|(_, label)| label.clone()).unwrap_or_default();
        let id = match kind {
            Menu::Project => "todos-project-filter",
            Menu::Status => "todos-status-filter",
        };
        let _ = label_key;
        let entity = Self::entity(cx);
        let trigger = select_trigger(id, current, open, p).on_click(cx.listener(move |this, _, _, cx| {
            this.menu = if this.menu == Some(kind) { None } else { Some(kind) };
            cx.notify();
        }));
        // 网页是两列各 170 宽的网格，下拉本身 140 宽靠左。
        let mut wrapper = div().relative().w(px(140.0)).child(trigger);
        if open {
            let pick = entity.clone();
            let close = entity;
            wrapper = wrapper.child(select_popup(
                id,
                &options,
                &value.to_string(),
                p,
                move |chosen: String, _, cx| {
                    pick.update(cx, |this, cx| {
                        match kind {
                            Menu::Project => this.project = chosen,
                            Menu::Status => this.status = chosen,
                        }
                        this.menu = None;
                        cx.notify();
                    })
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.menu == Some(kind) {
                            this.menu = None;
                            cx.notify();
                        }
                    })
                },
                5,
            ));
        }
        wrapper
    }

    fn tasks_view(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let wide = Self::wide(window);
        let empty = Vec::new();
        let tasks = self.board().map_or(&empty, |board| &board.tasks);
        let projects = self.board().map_or(&[][..], |board| board.projects.as_slice());
        // 还没读到任务、或一条都没有时用列表那套加载和空状态。
        if wide && self.view == TasksView::Board && !tasks.is_empty() {
            return div().flex_1().min_h_0().flex().flex_row().gap(px(16.0)).child(self.sidebar(tasks, projects, cx)).child(self.board_view(tasks, projects, cx));
        }
        let filtered = logic::visible_tasks(tasks, &self.project, &self.status);
        let counts = logic::task_counts(tasks, &self.project);
        let failed = logic::visible_tasks(tasks, &self.project, Status::Failed.as_str()).len();
        let pending = self.board().is_none();
        let shown = if pending { "—".to_string() } else { filtered.len().to_string() };

        let mut project_options = vec![("all".to_string(), self.text("tasksAllProjects")), ("unassigned".to_string(), self.text("tasksUnassigned"))];
        project_options.extend(projects.iter().map(|project| (project.id.clone(), project.name.clone())));
        let mut status_options = vec![("all".to_string(), self.text("tasksAllStates")), ("active".to_string(), self.text("tasksActive"))];
        status_options.extend(Status::ALL.iter().map(|status| (status.as_str().to_string(), self.text(logic::status_key(*status)))));

        let toolbar = div()
            .flex()
            .flex_row()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .px(px(16.0))
            .py(px(12.0))
            .border_b_1()
            .border_color(color(p.border))
            .text_size(px(12.0))
            .text_color(color(p.text_2))
            .child(div().flex().items_center().gap(px(8.0)).min_h(px(24.0))
                .child(self.text_with("tasksCount", &[("count", &shown)]))
                .when(self.project != "all" || self.status != "all", |group| group.child(
                    button_with_icon("tasks-reset", "x", crate::settings::t(self.language, "searchClearFilters", &[]), Variant::Ghost, true, p)
                        .text_color(color(p.accent))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.project = "all".into();
                            this.status = "all".into();
                            cx.notify();
                        })),
                )))
            .when(!wide, |toolbar| toolbar.child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(8.0))
                    .w(px(348.0))
                    .max_w_full()
                    .child(div().w(px(170.0)).child(self.filter_select(Menu::Project, project_options, &self.project.clone(), "tasksProjectFilter", cx)))
                    .child(div().w(px(170.0)).child(self.filter_select(Menu::Status, status_options, &self.status.clone(), "tasksStatusFilter", cx))),
            ));

        let body = if pending && self.loading {
            div().flex().items_center().justify_center().min_h(px(150.0)).p(px(20.0)).text_size(px(12.0)).text_color(color(p.text_2)).child(self.text("tasksLoadingBoard"))
        } else if filtered.is_empty() {
            let title = self.text(if tasks.is_empty() { "tasksNoTasks" } else { "tasksNoMatches" });
            let mut state = div().flex().flex_col().items_center().justify_center().gap(px(8.0)).py(px(32.0)).px(px(16.0)).text_align(TextAlign::Center);
            state = state.child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(title));
            if tasks.is_empty() && self.can_write() {
                state = state.child(div().max_w(px(480.0)).text_size(px(12.0)).line_height(px(18.6)).text_color(color(p.text_2)).child(self.text("tasksNoTasksHint")));
                state = state.child(button("todos-empty-new", self.text("tasksNew"), Variant::Secondary, false, p).on_click(cx.listener(|this, _, window, cx| this.open_editor(None, window, cx))));
            }
            state
        } else {
            let mut list = div().flex().flex_col();
            let last = filtered.len() - 1;
            for (index, task) in filtered.iter().enumerate() {
                list = list.child(self.task_row(task, index == last, cx));
            }
            list
        };

        let note = div()
            .flex()
            .flex_row()
            .items_start()
            .gap(px(8.0))
            .px(px(16.0))
            .py(px(12.0))
            .border_t_1()
            .border_color(color(p.border))
            .text_size(px(11.0))
            .line_height(px(17.0))
            .text_color(color(p.text_3))
            .child(div().mt(px(2.0)).child(icon("info", 13.0, p.text_3)))
            .child(div().flex_1().min_w_0().child(self.text("tasksQueueHint")));

        // 只有任务行滚动：卡片随剩余高度收缩，筛选栏和底部说明固定。
        let rows = div().id("todos-list").min_h_0().overflow_y_scroll().track_scroll(&self.list_scroll).child(body);
        let queue = div().min_w_0().min_h_0().flex().flex_col().flex_1().border_t_1().border_color(color(p.border)).bg(color(p.surface)).child(toolbar).child(rows).child(note);
        let compact = f32::from(window.viewport_size().width) < 920.0;
        let main = div().min_w_0().min_h_0().flex_1().flex().flex_col().child(self.metrics(counts, failed, compact, cx)).child(queue);
        if wide {
            return div().flex_1().min_h_0().flex().flex_row().gap(px(16.0)).child(self.sidebar(tasks, projects, cx)).child(main.flex_1());
        }
        main
    }

    /// 宽窗口的左栏：按项目筛选。
    fn sidebar(&self, tasks: &[Task], projects: &[super::model::Project], cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let pending = self.board().is_none();
        let heading = |text: String| div().px(px(10.0)).pt(px(14.0)).pb(px(4.0)).text_size(px(11.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text_3)).child(text);
        let entry = |id: SharedString, label: String, count: Option<usize>, glyph: &'static str, selected: bool| {
            let tint = if selected { p.accent } else { p.text_2 };
            div()
                .id(id)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .h(px(38.0))
                .px(px(10.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(px(14.0))
                .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                .text_color(color(if selected { p.accent } else { p.text }))
                .when(selected, |entry| entry.bg(color(p.accent_soft)))
                .when(!selected, |entry| entry.hover(|entry| entry.bg(color(p.hover))))
                .child(icon(glyph, 14.0, tint))
                .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(label))
                .children(count.map(|count| div().font_family(MONO).text_size(px(11.0)).text_color(color(p.text_3)).child(count.to_string())))
        };
        let mut column = div().flex().flex_col().child(heading(self.text("tasksTabProjects")).pt(px(4.0)));
        let mut options: Vec<(String, String)> = vec![("all".to_string(), self.text("tasksAllProjects")), ("unassigned".to_string(), self.text("tasksUnassigned"))];
        options.extend(projects.iter().map(|project| (project.id.clone(), project.name.clone())));
        for (index, (id, name)) in options.into_iter().enumerate() {
            let selected = self.project == id;
            let count = logic::task_counts(tasks, &id).all;
            column = column.child(
                entry(SharedString::from(format!("todos-project-{index}")), name, (!pending).then_some(count), if index < 2 { "check-circle" } else { "folder" }, selected).on_click(cx.listener(move |this, _, _, cx| {
                    this.project = id.clone();
                    cx.notify();
                })),
            );
        }
        div()
            .id("todos-sidebar")
            .flex_none()
            .w(px(SIDEBAR_WIDTH))
            .pr(px(12.0)).border_r_1().border_color(color(p.border))
            .min_h_0()
            .overflow_y_scroll()
            .child(column)
    }

    /// 一行任务：操作按钮在行右侧，点一下在行下方展开详情。
    fn task_row(&self, task: &Task, last: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let expanded = self.expanded.contains(&task.id);
        let worktree_block = task.worktree_block.as_ref().filter(|_| task.status == Status::Failed);

        let toggle_id = task.id.clone();
        let summary = div()
            .id(SharedString::from(format!("todos-item-{}", task.id)))
            .flex_1()
            .min_w(px(176.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .min_h(px(28.0))
            .py(px(8.0))
            .cursor_pointer()
            .hover(move |row| row.bg(color(p.hover)))
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.expanded.remove(&toggle_id) {
                    this.expanded.insert(toggle_id.clone());
                }
                cx.notify();
            }))
            .child(crate::deck::ui::mono_icon("chevron-right", 14.0, if expanded { p.accent } else { p.text_3 }).when(expanded, |chevron| chevron.with_transformation(Transformation::rotate(percentage(0.25)))))
            .child(priority_badge(task.priority, p))
            .child(
                div()
                    .min_w_0()
                    .when(!expanded, |title| title.overflow_hidden().whitespace_nowrap().text_ellipsis())
                    .text_size(px(13.0))
                    .line_height(px(20.15))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(color(if task.status == Status::Done { p.text_2 } else { p.text }))
                    .child(task.title.clone()),
            )
            .child(
                div()
                    .flex_none()
                    .ml_auto()
                    .px(px(8.0))
                    .whitespace_nowrap()
                    .text_size(px(11.0))
                    .text_color(color(status_tint(task.status, worktree_block.is_some(), p)))
                    .child(logic::task_status_label(task, self.language)),
            );

        let mut item = div()
            .flex()
            .flex_col()
            .when(!last, |item| item.border_b_1().border_color(color(p.border)))
            .when(task.status == Status::Review, |item| item.bg(color(alpha(p.warn_soft, ((p.warn_soft & 0xff) * 35 / 100) as u8))))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .flex_wrap()
                    .items_center()
                    .gap_x(px(8.0))
                    .px(px(16.0))
                    .child(summary)
                    .child(self.task_actions(task, false, cx).justify_end().ml_auto()),
            );
        if expanded {
            item = item.child(self.task_detail(task, 16.0 + 42.0 + 16.0));
        }
        item
    }

    /// `main_only` 只留这个状态下最该点的一个（看板上没展开的卡片）。
    pub(super) fn task_actions(&self, task: &Task, main_only: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let board = self.board();
        let batch = task.run.as_ref().filter(|run| run.branch.is_some()).and_then(|run| run.batch.as_ref());
        let connection_error = board.is_some_and(|board| board.connection_error.is_some());
        let can_write = self.can_write();
        let mut actions = div().flex().flex_row().flex_wrap().items_center().gap(px(8.0)).py(px(4.0));
        if task.status == Status::Queued {
            let id = task.id.clone();
            let launching = self.launching.as_deref() == Some(task.id.as_str());
            let label = format!("{}{}", self.text("tasksStartOne"), if launching { "…" } else { "" });
            let start = button_with_icon(SharedString::from(format!("todos-start-{}", task.id)), "play", label, Variant::Secondary, true, p);
            actions = actions.child(if can_write && !connection_error {
                start.on_click(cx.listener(move |this, _, _, cx| this.start_task(id.clone(), cx)))
            } else {
                disabled(start)
            });
        }
        if !main_only && !task.images.is_empty() {
            let shown = task.clone();
            actions = actions.child(
                button(SharedString::from(format!("todos-images-{}", task.id)), self.text_with("tasksImages", &[("count", &task.images.len().to_string())]), Variant::Ghost, true, p)
                    .on_click(cx.listener(move |this, _, _, cx| this.open_gallery(&shown, cx))),
            );
        }
        if !main_only && task.status == Status::Queued {
            let edit = button_with_icon(SharedString::from(format!("todos-edit-{}", task.id)), "pencil", self.text("tasksEdit"), Variant::Ghost, true, p);
            let editing = task.clone();
            actions = actions.child(if can_write {
                edit.on_click(cx.listener(move |this, _, window, cx| this.open_editor(Some(editing.clone()), window, cx)))
            } else {
                disabled(edit)
            });
        }
        if task.status == Status::Review {
            let inspect = button(SharedString::from(format!("todos-inspect-{}", task.id)), self.text("tasksInspect"), Variant::Primary, true, p);
            let reviewing = task.clone();
            actions = actions.child(if can_write {
                inspect.on_click(cx.listener(move |this, _, window, cx| this.open_review(reviewing.clone(), window, cx)))
            } else {
                disabled(inspect)
            });
        }
        let ask_commit = logic::can_ask_t3_to_commit(task);
        if ask_commit {
            let id = task.id.clone();
            let commit = button(SharedString::from(format!("todos-commit-{}", task.id)), self.text("tasksAskCommit"), Variant::Primary, true, p);
            actions = actions.child(if can_write {
                commit.on_click(cx.listener(move |this, _, _, cx| this.act(Action::Commit(id.clone()), None, None, cx)))
            } else {
                disabled(commit)
            });
        }
        // 收起的卡片只留一个主按钮：能交给 T3 提交时就不再放“重新检查”。
        if task.status == Status::Failed && !(main_only && ask_commit) {
            let id = task.id.clone();
            let blocked = task.worktree_block.is_some();
            let label = self.text(if batch.is_some_and(|batch| batch.approved) { "tasksResumeDelivery" } else if blocked { "tasksRecheck" } else { "tasksRetry" });
            let retry = button(SharedString::from(format!("todos-retry-{}", task.id)), label, Variant::Secondary, true, p);
            actions = actions.child(if can_write {
                retry.on_click(cx.listener(move |this, _, _, cx| this.act(Action::Retry(id.clone()), None, None, cx)))
            } else {
                disabled(retry)
            });
        }
        if !main_only && Self::complete_allowed(task.status) {
            let id = task.id.clone();
            let complete = button_with_icon(SharedString::from(format!("todos-complete-{}", task.id)), "check", self.text("tasksComplete"), Variant::Ghost, true, p);
            actions = actions.child(if can_write {
                complete.on_click(cx.listener(move |this, _, _, cx| {
                    this.confirm = Some(Confirm::Complete(id.clone()));
                    cx.notify();
                }))
            } else {
                disabled(complete)
            });
        }
        let remote = self.device.is_some();
        if !main_only && task.can_merge() && board.is_some_and(|board| board.tasks.iter().any(|other| task.can_merge_with(other, remote))) {
            let target = task.version();
            let merge = button_with_icon(SharedString::from(format!("todos-merge-{}", task.id)), "move-to", self.text("tasksMerge"), Variant::Ghost, true, p);
            actions = actions.child(if can_write {
                merge.on_click(cx.listener(move |this, _, _, cx| {
                    this.confirm = Some(Confirm::Merge { target: target.clone(), source: None });
                    cx.notify();
                }))
            } else {
                disabled(merge)
            });
        }
        if task.can_delete(remote) {
            let version = task.version();
            let id = SharedString::from(format!("todos-delete-{}", task.id));
            // 收起的卡片只放一个垃圾桶图标，不用先展开。
            let delete = if main_only {
                ui::tool_button(id, "trash", p, p.danger_text, p.danger_soft)
            } else {
                button_with_icon(id, "trash", self.text("tasksDelete"), Variant::Ghost, true, p)
                    .hover(move |button| button.bg(color(p.danger_soft)).text_color(color(p.danger_text)))
            };
            actions = actions.child(if can_write {
                delete.on_click(cx.listener(move |this, _, _, cx| {
                    this.confirm = Some(Confirm::Delete(version.clone()));
                    cx.notify();
                }))
            } else {
                disabled(delete)
            });
        }
        let thread = logic::thread_href(task.run.as_ref().and_then(|run| run.thread_url.as_deref()), self.device.as_deref());
        let has_main = matches!(task.status, Status::Queued | Status::Review | Status::Failed);
        if let Some(href) = thread.filter(|_| !main_only || !has_main) {
            actions = actions.child(
                div()
                    .id(SharedString::from(format!("todos-thread-{}", task.id)))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .text_size(px(11.0))
                    .text_color(color(p.accent))
                    .whitespace_nowrap()
                    .cursor_pointer()
                    .on_click(cx.listener(move |_, _, _, cx| cx.emit(super::view::TodosEvent::Navigate(href.clone()))))
                    .child(self.text("tasksOpenT3"))
                    .child(icon("chevron-right", 12.0, p.accent)),
            );
        }

        actions
    }

    /// 任务详情：说明、钉钉来源、项目和分支、各仓库进度、错误。`pad_left` 是左边留白（就地展开时和标题对齐）。
    pub(super) fn task_detail(&self, task: &Task, pad_left: f32) -> Div {
        let p = self.palette;
        let board = self.board();
        let projects = board.map_or(&[][..], |board| board.projects.as_slice());
        let linked = task.project_ids();
        let project_name = |id: &str| projects.iter().find(|project| project.id == id).map(|project| project.name.clone()).unwrap_or_else(|| self.text("tasksUnknownProject"));
        let batch = task.run.as_ref().filter(|run| run.branch.is_some()).and_then(|run| run.batch.as_ref());
        let worktree_block = task.worktree_block.as_ref().filter(|_| task.status == Status::Failed);
        let task_error = task.error.clone().or_else(|| task.run.as_ref().and_then(|run| run.error.clone())).filter(|error| !error.is_empty());
        {
            let mut detail = div().min_w_0().flex().flex_col().pr(px(16.0)).pb(px(12.0)).pl(px(pad_left));
            if !task.description.is_empty() {
                detail = detail.child(div().mt(px(8.0)).text_size(px(12.0)).line_height(px(18.6)).text_color(color(p.text_2)).child(task.description.clone()));
            }
            if let Some(source) = &task.dingtalk {
                let url = format!("https://shanji.dingtalk.com/app/transcribes/{}", crate::deck::encode_query(&source.task_uuid));
                detail = detail.child(
                    div()
                        .id(SharedString::from(format!("todos-ding-{}", task.id)))
                        .mt(px(8.0))
                        .text_size(px(11.0))
                        .text_color(color(p.accent))
                        .cursor_pointer()
                        .on_click(move |_, _, cx| cx.open_url(&url))
                        .child(self.text_with("tasksDingTalkSource", &[("title", &source.title)])),
                );
            }
            let names = if linked.is_empty() {
                self.text("tasksUnassigned")
            } else {
                linked
                    .iter()
                    .map(|id| {
                        let mark = if linked.len() > 1 && task.project_id.as_deref() == Some(*id) { format!(" ({})", self.text("tasksPrimaryProject")) } else { String::new() };
                        format!("{}{mark}", project_name(id))
                    })
                    .collect::<Vec<_>>()
                    .join(" · ")
            };
            let updated = logic::format_relative(Some(&task.updated_at), self.language, local_offset, crate::app::now_ms());
            let mut meta = div()
                .mt(px(8.0))
                .flex()
                .flex_row()
                .flex_wrap()
                .items_center()
                .gap_x(px(12.0))
                .gap_y(px(8.0))
                .text_size(px(11.0))
                .text_color(color(p.text_3))
                .child(div().flex().items_center().gap(px(4.0)).child(icon("folder", 12.0, p.text_3)).child(names));
            if let Some(branch) = task.run.as_ref().and_then(|run| run.branch.clone()) {
                meta = meta.child(div().max_w_full().overflow_hidden().whitespace_nowrap().text_ellipsis().font_family(MONO).child(branch));
            }
            detail = detail.child(meta.child(self.text_with("tasksUpdated", &[("when", &updated)])));
            if let Some(batch) = batch.filter(|batch| {
                task.status == Status::Failed || task.status == Status::Merging || batch.repositories.iter().any(|repo| repo.phase != Phase::Pending)
            }) {
                let mut list = div().mt(px(8.0)).flex().flex_row().flex_wrap().gap_x(px(12.0)).gap_y(px(4.0)).text_size(px(11.0)).text_color(color(p.text_2));
                for id in &linked {
                    let phase = batch.repositories.iter().find(|repo| repo.project_id == *id).map_or(Phase::Pending, |repo| repo.phase);
                    list = list.child(format!("{} · {}", project_name(id), self.text(phase.text_key())));
                }
                detail = detail.child(list);
            }
            if let Some(block) = worktree_block {
                let lead = match (&batch, &task_error) {
                    (Some(_), Some(error)) => format!("{error}。"),
                    _ => String::new(),
                };
                detail = detail.child(div().mt(px(8.0)).text_size(px(11.0)).text_color(color(p.warn_text)).child(format!("{lead}{}", logic::worktree_hint(block, self.language, logic::can_ask_t3_to_commit(task)))));
                if !block.files.is_empty() {
                    let mut files = div().mt(px(4.0)).flex().flex_col().gap(px(2.0)).text_size(px(11.0)).text_color(color(p.text_2));
                    for file in &block.files {
                        files = files.child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().font_family(MONO).child(file.clone()));
                    }
                    let more = (block.uncommitted + block.untracked) as usize;
                    if more > block.files.len() {
                        files = files.child(self.text_with("tasksWorktreeMore", &[("count", &(more - block.files.len()).to_string())]));
                    }
                    detail = detail.child(files);
                }
            } else if let Some(error) = task_error {
                detail = detail.child(div().mt(px(8.0)).text_size(px(11.0)).text_color(color(p.danger_text)).child(error));
            }
            detail
        }
    }

    fn projects_view(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let empty = Vec::new();
        let tasks = self.board().map_or(&empty, |board| &board.tasks);
        let projects = self.board().map_or(&[][..], |board| board.projects.as_slice());
        let connection_error = self.board().is_some_and(|board| board.connection_error.is_some());
        let can_write = self.can_write();
        let available = crate::topbar::workspace_width(window, cx) - PAGE_PAD * 2.0;
        let columns = (((available + 16.0) / (280.0 + 16.0)).floor() as usize).min(projects.len()).max(1);
        let mut grid = div().grid().grid_cols(columns as u16).gap(px(16.0));
        let reduced = motion::reduced();
        let now = Instant::now();
        for project in projects {
            let unfinished = logic::project_tasks(tasks, &project.id);
            let current = unfinished.first().copied();
            let queued = tasks.iter().filter(|task| task.project_id.as_deref() == Some(project.id.as_str()) && task.status == Status::Queued).count();
            let selected = self.project == project.id;
            let pick = project.id.clone();
            let fan = window.use_keyed_state(SharedString::from(format!("todos-fan-{}", project.id)), cx, |_, _| Motion::default());
            let frame = fan.read(cx).frame(now);
            if frame.running { window.request_animation_frame(); }
            let head = div()
                .id(SharedString::from(format!("todos-project-{}", project.id)))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(12.0))
                .min_w_0()
                .px(px(16.0))
                .pt(px(16.0))
                .cursor_pointer()
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.project = pick.clone();
                    this.tab = Tab::Tasks;
                    cx.notify();
                }))
                .on_hover(move |inside, _, cx| {
                    fan.update(cx, |fan, cx| {
                        fan.move_to(if *inside { 1.0 } else { 0.0 }, Instant::now(), reduced);
                        cx.notify();
                    });
                })
                .child(project_folder(p, project.enabled, unfinished.len() + queued, frame.value))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(div().overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(px(14.0)).line_height(px(19.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(project.name.clone()))
                        .child(div().overflow_hidden().whitespace_nowrap().text_ellipsis().font_family(MONO).text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(project.cwd.clone())),
                )
                .child(
                    div()
                        .flex_none()
                        .self_start()
                        .min_w(px(24.0))
                        .px(px(8.0))
                        .py(px(1.0))
                        .rounded_full()
                        .flex()
                        .justify_center()
                        .bg(color(if queued > 0 { p.accent_soft } else { p.surface_2 }))
                        .text_color(color(if queued > 0 { p.accent } else { p.text_3 }))
                        .font_family(MONO)
                        .text_size(px(11.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(queued.to_string()),
                );
            let body = div().flex_1().min_h_0().flex().items_center().px(px(16.0)).py(px(12.0)).text_size(px(12.0)).line_height(px(18.6));
            let body = match current {
                Some(current) => {
                    let (label_key, tint) = match current.status {
                        Status::Review => ("tasksProjectReview", p.warn_text),
                        Status::Failed => ("tasksProjectFailed", p.danger_text),
                        other => (logic::status_key(other), p.text_2),
                    };
                    let more = if unfinished.len() > 1 { format!(" +{}", unfinished.len() - 1) } else { String::new() };
                    body.child(
                        div()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(div().text_size(px(11.0)).font_weight(FontWeight::MEDIUM).text_color(color(tint)).child(self.text(label_key)))
                            .child(div().max_h(px(38.0)).overflow_hidden().text_color(color(p.text)).child(format!("{}{more}", current.title))),
                    )
                }
                None if queued > 0 => body.child(div().text_color(color(p.text_2)).child(self.text_with("tasksProjectQueued", &[("count", &queued.to_string())]))),
                None => body.child(div().text_color(color(p.text_3)).child(self.text("tasksProjectIdle"))),
            };
            let toggle_id = project.id.clone();
            let enabled = project.enabled;
            let action = button_with_icon(
                SharedString::from(format!("todos-toggle-{}", project.id)),
                if enabled { "minus" } else { "play" },
                self.text(if enabled { "tasksPause" } else { "tasksStart" }),
                if enabled { Variant::Ghost } else { Variant::Secondary },
                true,
                p,
            );
            let action = if can_write && (enabled || !connection_error) {
                action.on_click(cx.listener(move |this, _, _, cx| {
                    if enabled {
                        this.act(Action::Project { project_id: toggle_id.clone(), enabled: false }, None, None, cx);
                    } else {
                        this.confirm = Some(Confirm::StartProject(toggle_id.clone()));
                        cx.notify();
                    }
                }))
            } else {
                disabled(action)
            };
            let foot = div()
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .min_h(px(48.0))
                .py(px(8.0))
                .pl(px(16.0))
                .pr(px(12.0))
                .border_t_1()
                .border_color(color(p.border))
                .bg(color(alpha(p.surface_2, 0x73)))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .min_w_0()
                        .text_size(px(11.0))
                        .text_color(color(p.text_2))
                        .whitespace_nowrap()
                        .child(div().size(px(7.0)).flex_none().rounded_full().bg(color(if enabled { p.success } else { p.text_3 })))
                        .child(self.text(if enabled { "tasksEnabled" } else { "tasksPaused" })),
                )
                .child(action);
            grid = grid.child(
                div()
                    .min_w_0()
                    .h(px(206.0))
                    .flex()
                    .flex_col()
                    .overflow_hidden()
                    .rounded(px(14.0))
                    .border_1()
                    .border_color(color(if selected { p.accent } else { p.border }))
                    .bg(color(p.surface))
                    .hover(move |card| if selected { card } else { card.border_color(color(p.border_strong)) })
                    .child(head)
                    .child(body)
                    .child(foot),
            );
        }
        if projects.is_empty() && !self.loading {
            grid = grid.child(
                div()
                    .w_full()
                    .px(px(12.0))
                    .py(px(16.0))
                    .text_size(px(12.0))
                    .line_height(px(18.6))
                    .text_color(color(p.text_2))
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(self.text("tasksNoProjects")))
                    .child(div().mt(px(8.0)).text_color(color(p.text_3)).child(self.text("tasksNoProjectsHint"))),
            );
        }
        grid
    }

    fn device_empty(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let offline = self.remote_offline();
        let name = self.device_name().unwrap_or_default();
        let retry = button("todos-empty-retry", self.text("retry"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
        let back = button("todos-empty-back", self.text("tasksBackToLocal"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.select_device(None, cx)));
        div()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(px(8.0))
            .py(px(48.0))
            .text_align(TextAlign::Center)
            .child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(self.text_with(if offline { "tasksDeviceOffline" } else { "tasksDeviceNoDispatch" }, &[("name", &name)])))
            .child(div().max_w(px(480.0)).text_size(px(12.0)).line_height(px(18.6)).text_color(color(p.text_2)).child(self.text(if offline { "tasksDeviceOfflineHint" } else { "tasksDeviceNoDispatchHint" })))
            .child(div().flex().flex_row().gap(px(8.0)).mt(px(8.0)).child(retry).child(back))
    }

    fn merge_choices(&self, candidates: &[&Task], source: Option<&TaskVersion>, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let projects = self.board().map_or(&[][..], |board| board.projects.as_slice());
        let mut choices = div().flex().flex_col().gap(px(6.0));
        for task in candidates {
            let selected = source.is_some_and(|version| version.matches(task));
            let version = task.version();
            let mut meta: Vec<_> = task.project_ids().iter().map(|id| {
                projects.iter().find(|project| project.id == *id).map_or_else(|| self.text("tasksUnknownProject"), |project| project.name.clone())
            }).collect();
            if meta.is_empty() {
                meta.push(self.text("tasksUnassigned"));
            }
            if !task.images.is_empty() {
                meta.push(format!("{} {}", self.text("tasksAttachments"), task.images.len()));
            }
            let row = div()
                .id(SharedString::from(format!("todos-merge-choice-{}", task.id)))
                .flex_none().flex().flex_row().items_center().gap(px(8.0)).p(px(10.0)).rounded(px(8.0))
                .border_1().border_color(color(if selected { p.accent } else { p.border }))
                .when(selected, |row| row.bg(color(p.accent_soft)))
                .child(priority_badge(task.priority, p))
                .child(div().flex_1().min_w_0().flex().flex_col().gap(px(3.0))
                    .child(div().font_weight(FontWeight::MEDIUM).child(task.title.clone()))
                    .when(!task.description.is_empty(), |row| row.child(div().text_color(color(p.text_2)).line_clamp(2).text_ellipsis().child(task.description.clone())))
                    .child(div().text_size(px(11.0)).text_color(color(p.text_3)).child(meta.join(" · "))))
                .when(selected, |row| row.child(icon("check", 16.0, p.accent)))
                .when(!self.busy, |row| row.cursor_pointer().hover(move |row| row.border_color(color(p.accent))).on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(Confirm::Merge { source, .. }) = &mut this.confirm {
                        *source = Some(version.clone());
                        cx.notify();
                    }
                })));
            choices = choices.child(row);
        }
        choices
    }

    fn confirm_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        let confirm = self.confirm.as_ref()?;
        let board = self.board();
        let mut body = None;
        let (title, description, label, action, success) = match confirm {
            Confirm::Complete(id) => {
                let title = board.and_then(|board| board.tasks.iter().find(|task| &task.id == id)).map(|task| task.title.clone()).unwrap_or_default();
                (
                    format!("{} · {title}", self.text("tasksComplete")),
                    self.text("tasksCompleteHint"),
                    self.text("tasksComplete"),
                    Some(Action::Complete(id.clone())),
                    Some(self.text("tasksCompleted")),
                )
            }
            Confirm::Delete(version) => {
                let task = board.and_then(|board| board.tasks.iter().find(|task| version.matches(task) && task.can_delete(self.device.is_some())));
                let title = task.map_or_else(|| self.text("tasksDelete"), |task| format!("{} · {}", self.text("tasksDelete"), task.title));
                let hint = self.text(match task {
                    Some(task) if task.delete_leaves_workspace() => "tasksDeleteActiveHint",
                    Some(_) => "tasksDeleteHint",
                    None => "tasksChanged",
                });
                (title, hint, self.text("tasksDelete"), task.map(|_| Action::Delete(version.clone())), Some(self.text("tasksDeleted")))
            }
            Confirm::Merge { target, source } => {
                let tasks = board.map_or(&[][..], |board| board.tasks.as_slice());
                let current = tasks.iter().find(|task| target.matches(task) && task.can_merge());
                let candidates = current.map(|task| logic::merge_candidates(tasks, task, self.device.is_some())).unwrap_or_default();
                let selected = source.as_ref().filter(|version| candidates.iter().any(|task| version.matches(task)));
                let action = selected.map(|source| Action::Merge { target: target.clone(), source: source.clone() });
                let hint = if candidates.is_empty() || (source.is_some() && selected.is_none()) {
                    self.text("tasksChanged")
                } else {
                    self.text_with("tasksMergeHint", &[("title", &current?.title)])
                };
                if !candidates.is_empty() {
                    body = Some(self.merge_choices(&candidates, selected, cx).into_any_element());
                }
                (self.text("tasksMergeTitle"), hint, self.text("tasksMergeConfirm"), action, Some(self.text("tasksMerged")))
            }
            Confirm::StartProject(id) => {
                let name = board.and_then(|board| board.projects.iter().find(|project| &project.id == id)).map(|project| project.name.clone()).unwrap_or_default();
                let prefix = self.device_name().map(|device| format!("{device} / ")).unwrap_or_default();
                (format!("{} · {prefix}{name}", self.text("tasksStart")), self.text("tasksStartHint"), self.text("tasksStart"), Some(Action::Project { project_id: id.clone(), enabled: true }), None)
            }
        };
        let busy = self.busy;
        let entity = Self::entity(cx);
        let cancel = button("todos-confirm-cancel", self.text("cancel"), Variant::Ghost, false, p);
        let cancel = if busy {
            disabled(cancel)
        } else {
            cancel.on_click(cx.listener(|this, _, _, cx| {
                this.confirm = None;
                cx.notify();
            }))
        };
        let palette = if matches!(confirm, Confirm::Delete(_)) { Palette { accent_solid: p.danger, ..p } } else { p };
        let ok = button("todos-confirm-ok", label, Variant::Primary, false, palette);
        let ok = match action {
            Some(action) if self.can_write() => ok.on_click(cx.listener(move |this, _, _, cx| this.act(action.clone(), success.clone(), None, cx))),
            _ => disabled(ok),
        };
        Some(ui::modal(
            "todos-confirm",
            window,
            p,
            DialogParts { title: title.into(), description: Some(description.into()), body, footer: div().child(cancel).child(ok), wide: matches!(confirm, Confirm::Merge { .. }) },
            move |_, cx| {
                entity.update(cx, |this, cx| {
                    if !this.busy {
                        this.confirm = None;
                        cx.notify();
                    }
                })
            },
        ))
    }

    fn toast_view(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let toast = self.toast.as_ref()?;
        let p = self.palette;
        let size = window.viewport_size();
        let card = div()
            .id("todos-toast")
            .occlude()
            .max_w(px(480.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .py(px(8.0))
            .px(px(12.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(p.border_strong))
            .bg(color(p.surface))
            .text_size(px(12.0))
            .text_color(color(if toast.danger { p.danger_text } else { p.text }))
            .shadow(vec![BoxShadow {
                color: color(p.shadow_pop).into(),
                offset: point(px(0.0), px(10.0)),
                blur_radius: px(30.0),
                spread_radius: px(0.0),
                inset: false,
            }])
            .cursor_pointer()
            .child(div().size(px(6.0)).rounded_full().flex_none().bg(color(if toast.danger { p.danger } else { p.success })))
            .child(toast.text.clone())
            .on_click(cx.listener(|this, _, _, cx| {
                this.toast = None;
                cx.notify();
            }));
        Some(deferred(anchored().position(point(px(0.0), size.height - px(64.0))).child(div().w(size.width).flex().justify_center().child(card))).with_priority(11))
    }
}

impl Render for Todos {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let mut page = div().flex().flex_col().gap(px(16.0)).child(self.header(window, cx));
        if let Some(bar) = self.device_bar(cx) {
            page = page.child(bar);
        }
        for banner in self.banners(cx) {
            page = page.child(banner);
        }
        page = if self.board().is_none() && (self.remote_offline() || self.remote_no_dispatch()) {
            page.child(self.device_empty(cx))
        } else if self.tab == Tab::Projects {
            page.child(self.projects_view(window, cx))
        } else {
            // 任务页占满一屏，列表自己滚动；窗口太矮时退回整页滚动。
            page.h_full().min_h(px(520.0)).child(self.tasks_view(window, cx))
        };
        div()
            .relative()
            .size_full()
            .bg(color(p.canvas()))
            .text_color(color(p.text))
            .font_family(".SystemUIFont")
            .child(
                div()
                    .id("todos-scroll")
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .px(px(PAGE_PAD))
                    .py(px(12.0))
                    .child(page),
            )
            .children(self.editor_dialog(window, cx))
            .children(self.review_dialog(window, cx))
            .children(self.meeting_dialog(window, cx))
            .children(self.gallery_dialog(window, cx))
            .children(self.confirm_dialog(window, cx))
            .children(self.toast_view(window, cx))
    }
}
