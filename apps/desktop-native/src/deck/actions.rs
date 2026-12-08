//! 会话的改名、删除、新建和拖动排序（对应 `deck-tty7.tsx`、`deck-tty7-list.tsx` 里的同名操作）。
//! tty7 改的是整个 tab 的名字，同 tab 的其他会话也会变，所以成功后整体重新加载列表。

use std::path::PathBuf;

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::sessions::{self, Placement, Session, Target};
use super::ui::{self, Variant, color};
use super::{Deck, keys};
use crate::topbar::Language;

const HARNESS_KEY: &str = "you-brain.deck.tty7-harness";

pub(super) struct Rename {
    pub pane: u32,
    /// 在整屏终端的标签上改（否则在会话行上）。
    pub in_tab: bool,
    pub input: Entity<InputState>,
    original: String,
    _subscription: Subscription,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum FormMenu {
    Dirs,
    Harness,
    Workspace,
}

pub(super) struct NewForm {
    /// 在某个项目下新建（项目名）；None 不限项目。
    pub project: Option<String>,
    pub cwd: Entity<InputState>,
    /// 这个项目用过的目录；多于一个时改成下拉选。
    pub dirs: Vec<String>,
    pub chosen_dir: Option<String>,
    pub harness: String,
    pub workspace: String,
    pub menu: Option<FormMenu>,
    pub busy: bool,
    pub error: Option<String>,
    _subscription: Subscription,
}

/// 拖动中的东西（组或会话），预览只显示名字。
#[derive(Clone)]
pub(super) struct Dragged {
    pub target: Target,
    pub label: String,
}

pub(super) struct DragPreview {
    label: String,
    palette: crate::theme::Palette,
}

impl Render for DragPreview {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(px(8.0))
            .py(px(4.0))
            .rounded(px(6.0))
            .bg(color(self.palette.surface))
            .border_1()
            .border_color(color(self.palette.border_strong))
            .text_size(px(11.0))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(color(self.palette.text))
            .child(self.label.clone())
    }
}

fn texts(language: Language) -> (&'static str, &'static str, &'static str, &'static str, &'static str, &'static str, &'static str) {
    // （路径、AI CLI、工作区、当前窗口、启动、选择…、选择项目目录）
    match language {
        Language::Zh => ("路径", "AI CLI", "tty7 工作区", "当前窗口", "启动", "选择…", "选择项目目录"),
        Language::En => ("Path", "AI CLI", "tty7 workspace", "Current window", "Start", "Choose…", "Choose a project directory"),
    }
}

fn trimmed(dir: &str) -> String {
    let trimmed = dir.trim_end_matches('/');
    if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() }
}

fn error_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl Deck {
    // ---- 改名 ----

    pub(super) fn start_rename(&mut self, pane: u32, in_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        let original = self.session(pane).map(sessions::session_title).unwrap_or_else(|| format!("%{pane}"));
        let input = cx.new(|cx| InputState::new(window, cx).default_value(original.clone()));
        let subscription = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } | InputEvent::Blur => this.finish_rename(true, window, cx),
            _ => {}
        });
        input.update(cx, |input, cx| input.focus(window, cx));
        // 输入框画出来以后再全选，否则选区不显示。
        let select = input.clone();
        cx.defer_in(window, move |_, window, cx| select.update(cx, |input, cx| input.select_all(window, cx)));
        self.renaming = Some(Rename { pane, in_tab, input, original, _subscription: subscription });
        cx.notify();
    }

    /// 回车、失焦提交，Esc 取消；空的或没改就不提交。失败时恢复原值并提示。
    pub(super) fn finish_rename(&mut self, commit: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(rename) = self.renaming.take() else { return };
        let next = rename.input.read(cx).value().trim().to_string();
        if rename.in_tab {
            if let Some((terminal, _)) = rename_target(self, rename.pane) {
                terminal.focus_handle(cx).focus(window, cx);
            }
        }
        cx.notify();
        if !commit || next.is_empty() || next == rename.original.trim() {
            return;
        }
        let client = self.endpoint.client();
        let pane = rename.pane;
        let send = cx.background_executor().spawn(async move {
            client.send_json("POST", "/api/deck/tty7/rename", &json!({ "pane": pane, "name": next }))
        });
        cx.spawn(async move |this, cx| {
            let result = send.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(_) => this.notice = None,
                    Err(error) => this.notice = Some(format!("{}{}", rename_failed(this.language), error_text(error))),
                }
                this.reload_sessions(cx);
            });
        })
        .detach();
    }

    pub(super) fn rename_input(&self, pane: u32, in_tab: bool, cx: &mut Context<Self>) -> Option<Div> {
        let rename = self.renaming.as_ref().filter(|rename| rename.pane == pane && rename.in_tab == in_tab)?;
        let palette = self.palette;
        Some(
            div()
                .flex_1()
                .min_w_0()
                .h(px(20.0))
                .px(px(4.0))
                .rounded(px(4.0))
                .bg(color(palette.surface))
                .text_color(color(palette.text))
                .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                    if event.keystroke.key == "escape" {
                        this.finish_rename(false, window, cx);
                        cx.stop_propagation();
                    }
                }))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(Input::new(&rename.input).appearance(false).px_0().text_size(px(12.0)).text_color(color(palette.text))),
        )
    }

    // ---- 删除 ----

    pub(super) fn request_delete(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_delete = Some(pane);
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn cancel_delete(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.pending_delete = None;
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn confirm_delete(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(pane) = self.pending_delete else { return };
        if self.busy {
            return;
        }
        self.busy = true;
        let client = self.endpoint.client();
        let send = cx.background_executor().spawn(async move { client.send_json("POST", "/api/deck/tty7/delete", &json!({ "pane": pane })) });
        cx.spawn_in(window, async move |this, cx| {
            let result = send.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match result {
                    Ok(_) => {
                        this.pending_delete = None;
                        this.notice = None;
                        this.sync_webviews(window, cx);
                    }
                    Err(error) => this.notice = Some(format!("{}{}", delete_failed(this.language), error_text(error))),
                }
                // 重新加载后，整屏终端会把已不存在的会话标签去掉。
                this.reload_sessions(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// 删除确认框（`ConfirmDialog`，危险色）。
    pub(super) fn delete_dialog(&self, cx: &mut Context<Self>) -> Option<Div> {
        let pane = self.pending_delete?;
        let palette = self.palette;
        let name = self.session(pane).map(sessions::session_title).unwrap_or_else(|| format!("%{pane}"));
        let (title, body, cancel) = match self.language {
            Language::Zh => (
                "删除会话",
                format!("确定删除「{name}」（%{pane}）？这会关闭 tty7 中对应的终端，并结束其中正在运行的任务，未保存的输入将丢失。"),
                "取消",
            ),
            Language::En => (
                "Delete session",
                format!("Delete “{name}” (%{pane})? This closes the corresponding terminal in tty7 and ends its running tasks. Unsaved input will be lost."),
                "Cancel",
            ),
        };
        let confirm = div()
            .id("delete-confirm")
            .flex()
            .items_center()
            .h(px(28.0))
            .px(px(12.0))
            .rounded(px(8.0))
            .bg(color(palette.danger))
            .text_color(color(0xffffffff))
            .text_size(px(12.0))
            .font_weight(FontWeight::MEDIUM)
            .cursor_pointer()
            .when(self.busy, |button| button.opacity(0.6))
            .child(title)
            .on_click(cx.listener(|this, _, window, cx| this.confirm_delete(window, cx)));
        let dialog = div()
            .id("delete-dialog")
            .occlude()
            .w(px(420.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .p(px(20.0))
            .rounded(px(12.0))
            .border_1()
            .border_color(color(palette.border_strong))
            .bg(color(palette.surface))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, 0.2),
                offset: point(px(0.0), px(12.0)),
                blur_radius: px(32.0),
                spread_radius: px(0.0),
                inset: false,
            }])
            .child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(palette.text)).child(title))
            .child(div().text_size(px(12.0)).line_height(px(19.0)).text_color(color(palette.text_2)).child(body))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(ui::button("delete-cancel", cancel, Variant::Ghost, false, palette).on_click(
                        cx.listener(|this, _, window, cx| this.cancel_delete(window, cx)),
                    ))
                    .child(confirm),
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        Some(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .bg(rgba(0x00000052))
                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.cancel_delete(window, cx)))
                .child(dialog),
        )
    }

    // ---- 新建 ----

    pub(super) fn toggle_create(&mut self, project: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if self.creating.as_ref().is_some_and(|form| form.project == project) || (project.is_none() && self.creating.is_some()) {
            self.creating = None;
            cx.notify();
            return;
        }
        let sessions: &[Session] = self.view.as_ref().map(|view| view.sessions.as_slice()).unwrap_or(&[]);
        let mut dirs: Vec<String> = match &project {
            Some(name) => sessions
                .iter()
                .filter(|session| !session.cwd.is_empty() && sessions::base_name(&session.cwd) == name)
                .map(|session| trimmed(&session.cwd))
                .collect(),
            None => Vec::new(),
        };
        dirs.sort();
        dirs.dedup();
        let single = (dirs.len() == 1).then(|| dirs[0].clone());
        let placeholder = "/Users/…/project";
        let cwd = cx.new(|cx| {
            let state = InputState::new(window, cx).placeholder(placeholder);
            match &single {
                Some(dir) => state.default_value(dir.clone()),
                None => state,
            }
        });
        let subscription = cx.subscribe_in(&cwd, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => this.start_session(window, cx),
            InputEvent::Change => cx.notify(),
            _ => {}
        });
        let harnesses = self.view.as_ref().map(|view| view.harnesses.clone()).unwrap_or_default();
        let stored = self.pref(HARNESS_KEY).unwrap_or("claude").to_string();
        let harness = if harnesses.iter().any(|item| item.id == stored) {
            stored
        } else {
            harnesses.first().map(|item| item.id.clone()).unwrap_or(stored)
        };
        let workspace = single.as_deref().map(|dir| workspace_of(sessions, dir)).unwrap_or_default();
        if dirs.len() != 1 {
            cwd.update(cx, |input, cx| input.focus(window, cx));
        }
        self.creating = Some(NewForm {
            project,
            cwd,
            dirs,
            chosen_dir: single,
            harness,
            workspace,
            menu: None,
            busy: false,
            error: None,
            _subscription: subscription,
        });
        self.notice = None;
        cx.notify();
    }

    fn form_cwd(&self, cx: &App) -> String {
        let Some(form) = &self.creating else { return String::new() };
        if form.dirs.len() > 1 {
            return form.chosen_dir.clone().unwrap_or_default();
        }
        form.cwd.read(cx).value().trim().to_string()
    }

    fn start_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let cwd = self.form_cwd(cx);
        let Some(form) = &mut self.creating else { return };
        if form.busy || cwd.is_empty() {
            return;
        }
        form.busy = true;
        form.error = None;
        let mut body = json!({ "cwd": cwd, "harness": form.harness });
        if !form.workspace.is_empty() {
            body["workspace"] = Value::String(form.workspace.clone());
        }
        let harness = form.harness.clone();
        let client = self.endpoint.client();
        let send = cx.background_executor().spawn(async move { client.send_json("POST", "/api/deck/tty7/start", &body) });
        cx.spawn_in(window, async move |this, cx| {
            let result = send.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result.as_ref().ok().and_then(|created| created.get("pane")).and_then(Value::as_u64) {
                    Some(pane) => {
                        this.save_pref(HARNESS_KEY, Some(harness), cx);
                        this.creating = None;
                        this.filter.update(cx, |input, cx| input.set_value("", window, cx));
                        this.filter_text.clear();
                        this.open_pane(pane as u32, window, cx);
                        this.reload_sessions(cx);
                    }
                    None => {
                        if let Some(form) = &mut this.creating {
                            form.busy = false;
                            form.error = Some(match result {
                                Err(error) => error,
                                Ok(body) => body.to_string(),
                            });
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn choose_dir(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let prompt = texts(self.language).6;
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(prompt.into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(picked))) = paths.await else { return };
            let Some(dir) = picked.into_iter().next().map(|path: PathBuf| path.to_string_lossy().into_owned()) else { return };
            let _ = this.update_in(cx, |this, window, cx| {
                let sessions: Vec<Session> = this.view.as_ref().map(|view| view.sessions.clone()).unwrap_or_default();
                if let Some(form) = &mut this.creating {
                    form.cwd.update(cx, |input, cx| input.set_value(dir.clone(), window, cx));
                    form.workspace = workspace_of(&sessions, &trimmed(&dir));
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// 新建表单（`.deck-tty7-new`）：路径（项目有多个目录时是下拉）、AI CLI、工作区（多于一个时）、启动。
    pub(super) fn new_form(&self, cx: &mut Context<Self>) -> Option<Div> {
        let form = self.creating.as_ref()?;
        let palette = self.palette;
        let (path_label, harness_label, workspace_label, workspace_auto, start, browse, choose_dir) = texts(self.language);
        let view = self.view.as_ref()?;
        let label = |text: &'static str| div().text_size(px(11.0)).font_weight(FontWeight::MEDIUM).text_color(color(palette.text_2)).child(text);
        let field = || {
            div()
                .relative()
                .h(px(28.0))
                .px(px(12.0))
                .flex()
                .flex_row()
                .items_center()
                .rounded(px(8.0))
                .bg(color(palette.surface_2))
                .text_size(px(12.0))
                .text_color(color(palette.text))
        };
        let mut column = div().flex().flex_col().gap(px(8.0)).pb(px(8.0)).border_b_1().border_color(color(palette.border));
        if let Some(project) = &form.project {
            let title = match self.language {
                Language::Zh => format!("在 {project} 下新建会话"),
                Language::En => format!("New session in {project}"),
            };
            column = column.child(div().font_weight(FontWeight::BOLD).child(title));
        }
        // 路径
        let path: AnyElement = if form.dirs.len() > 1 {
            let shown = form.chosen_dir.clone().unwrap_or_else(|| choose_dir.to_string());
            self.select("form-dirs", shown, FormMenu::Dirs, form.dirs.iter().map(|dir| (dir.clone(), dir.clone())).collect(), cx)
                .into_any_element()
        } else {
            div()
                .flex()
                .flex_row()
                .gap(px(8.0))
                .child(field().flex_1().child(Input::new(&form.cwd).appearance(false).px_0().text_size(px(12.0)).text_color(color(palette.text))))
                .child(ui::button("form-browse", browse, Variant::Secondary, true, palette).h(px(28.0)).on_click(
                    cx.listener(|this, _, window, cx| this.choose_dir(window, cx)),
                ))
                .into_any_element()
        };
        column = column.child(div().flex().flex_col().gap(px(4.0)).child(label(path_label)).child(path));
        // AI CLI
        let harness_name = view
            .harnesses
            .iter()
            .find(|item| item.id == form.harness)
            .map(|item| item.label.clone())
            .unwrap_or_else(|| form.harness.clone());
        let harnesses = view.harnesses.iter().map(|item| (item.id.clone(), item.label.clone())).collect();
        column = column.child(
            div().flex().flex_col().gap(px(4.0)).child(label(harness_label)).child(self.select("form-harness", harness_name, FormMenu::Harness, harnesses, cx)),
        );
        // 工作区
        if view.workspaces.len() > 1 {
            let shown = view
                .workspaces
                .iter()
                .find(|item| item.id == form.workspace)
                .map(|item| item.label.clone())
                .unwrap_or_else(|| workspace_auto.to_string());
            let mut options = vec![(String::new(), workspace_auto.to_string())];
            options.extend(view.workspaces.iter().map(|item| (item.id.clone(), item.label.clone())));
            column = column.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(label(workspace_label))
                    .child(self.select("form-workspace", shown, FormMenu::Workspace, options, cx)),
            );
        }
        let ready = !form.busy && !self.form_cwd(cx).is_empty();
        column = column.child(
            ui::button("form-start", start, Variant::Primary, false, palette)
                .when(!ready, |button| button.opacity(0.45))
                .on_click(cx.listener(|this, _, window, cx| this.start_session(window, cx))),
        );
        if let Some(error) = &form.error {
            column = column.child(div().text_color(color(palette.danger_text)).child(error.clone()));
        }
        Some(column)
    }

    /// 仿 `<select class="field-control">`：点开在下面列出选项。
    fn select(&self, id: &'static str, shown: String, which: FormMenu, options: Vec<(String, String)>, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let open = self.creating.as_ref().is_some_and(|form| form.menu == Some(which));
        let button = div()
            .id(id)
            .h(px(28.0))
            .px(px(12.0))
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .rounded(px(8.0))
            .bg(color(palette.surface_2))
            .text_size(px(12.0))
            .text_color(color(palette.text))
            .cursor_pointer()
            .hover(|button| button.bg(color(palette.surface_3)))
            .child(div().min_w_0().overflow_hidden().text_ellipsis().whitespace_nowrap().child(shown))
            .child(ui::icon("chevron-down", 14.0, palette.text_3))
            .on_click(cx.listener(move |this, _, _, cx| {
                if let Some(form) = &mut this.creating {
                    form.menu = if form.menu == Some(which) { None } else { Some(which) };
                }
                cx.notify();
            }));
        let mut wrapper = div().relative().child(button);
        if open {
            let mut list = div()
                .id(SharedString::from(format!("{id}-menu")))
                .occlude()
                .absolute()
                .top(px(30.0))
                .left_0()
                .right_0()
                .max_h(px(240.0))
                .overflow_y_scroll()
                .p(px(4.0))
                .rounded(px(10.0))
                .border_1()
                .border_color(color(palette.border_strong))
                .bg(color(palette.surface))
                .shadow(vec![BoxShadow {
                    color: hsla(0.0, 0.0, 0.0, 0.16),
                    offset: point(px(0.0), px(6.0)),
                    blur_radius: px(18.0),
                    spread_radius: px(0.0),
                    inset: false,
                }])
                .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                    if let Some(form) = &mut this.creating {
                        form.menu = None;
                    }
                    cx.notify();
                }));
            for (index, (value, text)) in options.into_iter().enumerate() {
                list = list.child(
                    div()
                        .id((id, index))
                        .h(px(26.0))
                        .px(px(8.0))
                        .flex()
                        .items_center()
                        .rounded(px(6.0))
                        .text_size(px(12.0))
                        .cursor_pointer()
                        .hover(|item| item.bg(color(palette.hover)))
                        .child(div().overflow_hidden().text_ellipsis().whitespace_nowrap().child(text))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let sessions: Vec<Session> = this.view.as_ref().map(|view| view.sessions.clone()).unwrap_or_default();
                            if let Some(form) = &mut this.creating {
                                match which {
                                    FormMenu::Dirs => {
                                        form.workspace = workspace_of(&sessions, &value);
                                        form.chosen_dir = Some(value.clone());
                                    }
                                    FormMenu::Harness => form.harness = value.clone(),
                                    FormMenu::Workspace => form.workspace = value.clone(),
                                }
                                form.menu = None;
                            }
                            cx.notify();
                        })),
                );
            }
            wrapper = wrapper.child(deferred(list).with_priority(3));
        }
        wrapper
    }

    // ---- 拖动排序 ----

    pub(super) fn draggable<E: InteractiveElement + StatefulInteractiveElement>(&self, element: E, target: Target, label: String) -> E {
        let palette = self.palette;
        element.on_drag(Dragged { target, label }, move |dragged: &Dragged, _, _, cx| {
            cx.new(|_| DragPreview { label: dragged.label.clone(), palette })
        })
    }

    /// 拖到某行或某个组头上：按鼠标在上半还是下半决定插到前面还是后面。
    pub(super) fn drop_zone(&self, element: Div, target: Target, cx: &mut Context<Self>) -> Div {
        let marked = self.drop_target.as_ref().filter(|(item, _)| item == &target).map(|(_, placement)| *placement);
        let accent = self.palette.accent;
        let move_target = target.clone();
        let drop_target = target;
        let mut element = element
            .relative()
            .on_drag_move(cx.listener(move |this, event: &DragMoveEvent<Dragged>, _, cx| {
                let inside = event.bounds.contains(&event.event.position);
                let source = &event.drag(cx).target;
                let current = this.drop_target.as_ref().is_some_and(|(item, _)| item == &move_target);
                if inside && sessions::can_move(source, &move_target) {
                    let middle = event.bounds.origin.y + event.bounds.size.height / 2.0;
                    let placement = if event.event.position.y < middle { Placement::Before } else { Placement::After };
                    if this.drop_target.as_ref() != Some(&(move_target.clone(), placement)) {
                        this.drop_target = Some((move_target.clone(), placement));
                        cx.notify();
                    }
                } else if current && !inside {
                    this.drop_target = None;
                    cx.notify();
                }
            }))
            .on_drop(cx.listener(move |this, dragged: &Dragged, _, cx| {
                let placement = this
                    .drop_target
                    .as_ref()
                    .filter(|(item, _)| item == &drop_target)
                    .map(|(_, placement)| *placement)
                    .unwrap_or(Placement::Before);
                this.drop_target = None;
                this.move_item(&dragged.target, &drop_target, placement, cx);
            }));
        if let Some(placement) = marked {
            let line = div().absolute().left_0().right_0().h(px(2.0)).rounded(px(1.0)).bg(color(accent));
            element = element.child(match placement {
                Placement::Before => line.top_0(),
                Placement::After => line.bottom_0(),
            });
        }
        element
    }

    fn move_item(&mut self, source: &Target, target: &Target, placement: Placement, cx: &mut Context<Self>) {
        let Some(view) = self.view.as_ref().filter(|view| view.available) else { return };
        let next = sessions::move_item(&self.order, &view.sessions, source, target, placement);
        if next == self.order {
            cx.notify();
            return;
        }
        self.order = next;
        let stored = sessions::write_order(&self.order);
        self.save_pref(keys::ORDER, Some(stored), cx);
        cx.notify();
    }
}

fn rename_target(deck: &Deck, pane: u32) -> Option<&(Entity<crate::terminal::TerminalView>, Subscription)> {
    deck.terminals.get(&pane)
}

/// 目录对应的工作区：这个目录下的会话都在同一个工作区才自动选上，否则交给 tty7 决定。
fn workspace_of(sessions: &[Session], dir: &str) -> String {
    let mut ids: Vec<&str> = sessions
        .iter()
        .filter(|session| !session.cwd.is_empty() && trimmed(&session.cwd) == dir)
        .map(|session| session.workspace_id.as_str())
        .collect();
    ids.sort();
    ids.dedup();
    if ids.len() == 1 { ids[0].to_string() } else { String::new() }
}

fn rename_failed(language: Language) -> &'static str {
    match language {
        Language::Zh => "改名失败：",
        Language::En => "Could not rename the session: ",
    }
}

fn delete_failed(language: Language) -> &'static str {
    match language {
        Language::Zh => "删除会话失败：",
        Language::En => "Could not delete the session: ",
    }
}
