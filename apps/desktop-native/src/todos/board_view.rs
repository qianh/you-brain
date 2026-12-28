//! 看板：任务按处理流程分列（规则在 `logic::board_columns`），只在宽窗口出现。
//! 卡片不能拖：状态对应派发、核对、合并这些真实动作，只能用卡片上的按钮推进。

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::logic::{self, Column};
use super::model::{Project, Status, Task};
use super::render::{MONO, local_offset, priority_badge, status_tint};
use super::view::Todos;
use crate::deck::ui::{Variant, button, color, icon};

/// 列再窄标题就放不下了；放不下所有列时整个看板横向滚动。
const COLUMN_MIN: f32 = 216.0;
/// 「已完成」列默认只放最近这么多条。
const RECENT_DONE: usize = 10;

impl Todos {
    pub(super) fn board_view(&self, tasks: &[Task], projects: &[Project], cx: &mut Context<Self>) -> Stateful<Div> {
        let mut board = div().id("todos-board").flex_1().min_w_0().min_h_0().flex().flex_row().gap(px(12.0)).overflow_x_scroll().restrict_scroll_to_axis();
        for (column, own) in logic::board_columns(tasks, &self.project) {
            board = board.child(self.board_column(column, &own, projects, cx));
        }
        board
    }

    fn board_column(&self, column: Column, tasks: &[&Task], projects: &[Project], cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let tint = match column {
            Column::Queued => p.text_3,
            Column::Active => p.accent,
            Column::Review => p.warn,
            Column::Failed => p.danger,
            Column::Done => p.success,
        };
        let header = div()
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .h(px(40.0))
            .px(px(12.0))
            .child(div().flex_none().size(px(8.0)).rounded_full().bg(color(tint)))
            .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text)).child(self.text(column.text_key())))
            .child(div().flex_none().font_family(MONO).text_size(px(11.0)).text_color(color(p.text_3)).child(tasks.len().to_string()));
        let foldable = column == Column::Done && tasks.len() > RECENT_DONE;
        let shown = if foldable && !self.all_done { RECENT_DONE } else { tasks.len() };
        let mut cards = div().flex().flex_col().gap(px(8.0)).px(px(8.0)).pb(px(8.0));
        for task in &tasks[..shown] {
            cards = cards.child(self.board_card(task, projects, cx));
        }
        if foldable {
            let label = if self.all_done { self.text("tasksDoneShowRecent") } else { self.text_with("tasksDoneShowAll", &[("count", &tasks.len().to_string())]) };
            cards = cards.child(button("todos-board-all-done", label, Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| {
                this.all_done = !this.all_done;
                cx.notify();
            })));
        }
        crate::glass::panel(p)
            .flex_1()
            .min_w(px(COLUMN_MIN))
            .h_full()
            .flex()
            .flex_col()
            .child(header)
            .child(
                div()
                    .id(SharedString::from(format!("todos-column-{}", column.text_key())))
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .restrict_scroll_to_axis()
                    .child(cards),
            )
    }

    /// 一张卡片：点上半部分展开详情和全部操作，收起时只留最该点的一个按钮。
    fn board_card(&self, task: &Task, projects: &[Project], cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let expanded = self.expanded.contains(&task.id);
        let blocked = task.status == Status::Failed && task.worktree_block.is_some();
        // 列名已经说明状态的不重复写；「进行中」里分需求确认、处理中等，失败的可能只是等处理文件。
        let status = (Column::of(task.status) == Column::Active || blocked).then(|| {
            div()
                .min_w_0()
                .overflow_hidden()
                .whitespace_nowrap()
                .text_ellipsis()
                .text_size(px(11.0))
                .text_color(color(status_tint(task.status, blocked, p)))
                .child(logic::task_status_label(task, self.language))
        });
        let toggle_id = task.id.clone();
        let mut summary = div()
            .id(SharedString::from(format!("todos-card-{}", task.id)))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .px(px(12.0))
            .pt(px(10.0))
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.expanded.remove(&toggle_id) {
                    this.expanded.insert(toggle_id.clone());
                }
                cx.notify();
            }))
            .child(div().flex().flex_row().items_center().justify_between().gap(px(8.0)).child(priority_badge(task.priority, p)).children(status))
            .child(
                div()
                    .text_size(px(13.0))
                    .line_height(px(19.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(color(if task.status == Status::Done { p.text_2 } else { p.text }))
                    .when(!expanded, |title| title.line_clamp(2).text_ellipsis())
                    .child(task.title.clone()),
            );
        let card = div().flex_none().min_w_0().overflow_hidden().flex().flex_col().rounded(px(11.0))
            .border_1().border_color(color(if p.theme.is_dark() { 0xffffff29 } else { 0xffffffdf }))
            .bg(crate::glass::paper(p))
            .shadow(vec![BoxShadow {
                color: color(if p.theme.is_dark() { 0x00000029 } else { 0x14375012 }).into(),
                offset: point(px(0.0), px(2.0)), blur_radius: px(4.0), spread_radius: px(-1.0), inset: false,
            }])
            .hover(move |card| {
                let surface = if crate::glass::liquid(p) { color(p.surface).alpha(0.72) } else { color(p.surface) };
                card.border_color(color(p.border_strong)).bg(surface)
            });
        if expanded {
            return card.child(summary).child(self.task_detail(task, 12.0)).child(self.task_actions(task, false, cx).px(px(12.0)).pb(px(8.0)));
        }
        // 已经按项目筛选时不再重复项目名，跨项目任务除外。
        let linked = task.project_ids();
        if self.project == "all" || linked.len() > 1 {
            let mut name = match linked.first() {
                Some(id) => projects.iter().find(|project| project.id == *id).map_or_else(|| self.text("tasksUnknownProject"), |project| project.name.clone()),
                None => self.text("tasksUnassigned"),
            };
            if linked.len() > 1 {
                name.push_str(&format!(" +{}", linked.len() - 1));
            }
            summary = summary.child(
                div().flex().flex_row().child(
                    div()
                        .min_w_0()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .px(px(6.0))
                        .py(px(2.0))
                        .rounded(px(6.0))
                        .bg(color(p.surface_2))
                        .text_size(px(11.0))
                        .text_color(color(p.text_2))
                        .child(icon("folder", 12.0, p.text_3))
                        .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(name)),
                ),
            );
        }
        let updated = logic::format_relative(Some(&task.updated_at), self.language, local_offset, crate::app::now_ms());
        card.child(summary).child(
            div()
                .flex()
                .flex_row()
                .flex_wrap()
                .items_center()
                .justify_between()
                .gap_x(px(8.0))
                .min_h(px(32.0))
                .px(px(12.0))
                .pt(px(4.0))
                .pb(px(6.0))
                .child(div().whitespace_nowrap().text_size(px(11.0)).text_color(color(p.text_3)).child(updated))
                .child(self.task_actions(task, true, cx)),
        )
    }
}
