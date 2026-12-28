//! 新建/编辑 TODO 对话框的状态、操作和画面（网页 `TaskEditor`、`ProjectPicker`）。规则在 `editor.rs`。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use you_brain_desktop_core::client::Attachment;

use super::editor::{self, AttachmentError, Commit, ProjectChoice};
use super::logic::{self, PickerRow};
use super::model::{Image, Task};
use super::view::{Editor, NewImage, Picker, Preview, Todos};
use super::widgets::{disabled, select_popup, select_trigger};
use crate::deck::ui::{self, DialogParts, Variant, button, button_with_icon, color, field, field_label, icon};
use crate::theme::Palette;

const SAVE_WAIT: Duration = Duration::from_secs(120);
const IMAGE_WAIT: Duration = Duration::from_secs(30);

/// 把读到的图片字节做成能显示的图（认不出格式就没有预览）。
fn preview_of(mime: &str, bytes: &[u8]) -> Option<Arc<gpui::Image>> {
    editor::is_previewable(mime).then(|| gpui::ImageFormat::from_mime_type(mime)).flatten().map(|format| Arc::new(gpui::Image::from_bytes(format, bytes.to_vec())))
}

impl Todos {
    // ---- 打开、关闭 ----

    /// `task` 为 None 是新建。
    pub(super) fn open_editor(&mut self, task: Option<Task>, window: &mut Window, cx: &mut Context<Self>) {
        let projects = self.board().map(|board| board.projects.clone()).unwrap_or_default();
        let choice = editor::initial_choice(task.as_ref(), &self.project, &projects);
        let title = cx.new(|cx| InputState::new(window, cx).placeholder(self.text("tasksTitlePlaceholder")).default_value(task.as_ref().map(|task| task.title.clone()).unwrap_or_default()));
        let description = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(5)
                .placeholder(self.text("tasksDescriptionPlaceholder"))
                .default_value(task.as_ref().map(|task| task.description.clone()).unwrap_or_default())
        });
        // 超长的输入截回上限（网页是输入框的 maxLength）。
        let limit_title = cx.subscribe_in(&title, window, |_, input, event: &InputEvent, window, cx| {
            if let InputEvent::Change = event {
                let value = input.read(cx).value();
                if value.chars().count() > editor::TITLE_MAX {
                    let cut: String = value.chars().take(editor::TITLE_MAX).collect();
                    input.update(cx, |input, cx| input.set_value(cut, window, cx));
                }
            }
            cx.notify();
        });
        let limit_description = cx.subscribe_in(&description, window, |_, input, event: &InputEvent, window, cx| {
            if let InputEvent::Change = event {
                let value = input.read(cx).value();
                if value.chars().count() > editor::DESCRIPTION_MAX {
                    let cut: String = value.chars().take(editor::DESCRIPTION_MAX).collect();
                    input.update(cx, |input, cx| input.set_value(cut, window, cx));
                }
            }
        });
        let saved = task.as_ref().map(|task| task.images.clone()).unwrap_or_default();
        let priority = task.as_ref().map_or(2, |task| task.priority);
        if let Some(task) = &task {
            for image in saved.iter().filter(|image| editor::is_previewable(&image.mime_type) || image.kind.as_deref() == Some("image")) {
                self.load_preview(&task.id, image, cx);
            }
        }
        self.editor = Some(Editor {
            task,
            title: title.clone(),
            description,
            choice,
            priority,
            saved,
            added: Vec::new(),
            error: None,
            next_image: 0,
            picker: None,
            priority_open: false,
            primary_open: false,
            _subscriptions: vec![limit_title, limit_description],
        });
        title.update(cx, |input, cx| input.focus(window, cx));
        cx.notify();
    }

    pub(super) fn close_editor(&mut self, cx: &mut Context<Self>) {
        if !self.busy {
            self.editor = None;
            cx.notify();
        }
    }

    // ---- 附件 ----

    fn preview_key(&self, task_id: &str, image_id: &str) -> String {
        format!("{}/{task_id}/{image_id}", self.device_key())
    }

    /// 从 daemon 下载已保存附件的预览（`GET /api/tasks/image`）。
    pub(super) fn load_preview(&mut self, task_id: &str, image: &Image, cx: &mut Context<Self>) {
        let key = self.preview_key(task_id, &image.id);
        if self.previews.contains_key(&key) {
            return;
        }
        self.previews.insert(key.clone(), Preview::Loading);
        let mut path = format!("/api/tasks/image?task={}&id={}", crate::deck::encode_query(task_id), crate::deck::encode_query(&image.id));
        if let Some(device) = &self.device {
            path.push_str(&format!("&device={}", crate::deck::encode_query(device)));
        }
        let mime = if image.mime_type.is_empty() { editor::mime_for_name(&image.name).to_string() } else { image.mime_type.clone() };
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_bytes(&path, IMAGE_WAIT) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                let state = match result.ok().and_then(|bytes| preview_of(&mime, &bytes)) {
                    Some(image) => Preview::Ready(image),
                    None => Preview::Failed,
                };
                this.previews.insert(key, state);
                cx.notify();
            });
        })
        .detach();
    }

    /// 加新附件：先查数量和大小，通过了才加。
    pub(super) fn add_attachments(&mut self, items: Vec<(String, String, Vec<u8>)>, cx: &mut Context<Self>) {
        let busy = self.busy;
        let language_text = |key: &str| self.text(key);
        let (count_error, size_error) = (language_text("tasksImageCountLimit"), language_text("tasksImageTypeLimit"));
        let Some(editor) = self.editor.as_mut().filter(|_| !busy && !items.is_empty()) else { return };
        let sizes: Vec<usize> = items.iter().map(|(_, _, bytes)| bytes.len()).collect();
        match editor::check_attachments(editor.saved.len() + editor.added.len(), &sizes) {
            Err(AttachmentError::Count) => editor.error = Some(count_error),
            Err(AttachmentError::Size) => editor.error = Some(size_error),
            Ok(()) => {
                editor.error = None;
                for (name, mime, bytes) in items {
                    editor.next_image += 1;
                    let preview = preview_of(&mime, &bytes);
                    editor.added.push(NewImage { id: editor.next_image, name, mime, bytes, preview });
                }
            }
        }
        cx.notify();
    }

    /// 剪贴板里的图片（截图常是 TIFF，先转成 PNG）。
    pub(super) fn paste_attachments(&mut self, item: &ClipboardItem, cx: &mut Context<Self>) -> bool {
        let mut items = Vec::new();
        let mut taken = false;
        for entry in item.entries() {
            if let ClipboardEntry::Image(image) = entry {
                taken = true;
                if let Ok((mime, bytes)) = uploadable(image.format.mime_type(), image.bytes.clone()) {
                    let extension = if mime == "image/jpeg" { "jpg" } else { mime.rsplit('/').next().unwrap_or("png") };
                    items.push((format!("clipboard.{extension}"), mime, bytes));
                }
            }
        }
        if taken {
            self.add_attachments(items, cx);
        }
        taken
    }

    /// 读本机文件当附件（选文件、拖入）。
    pub(super) fn add_files(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let read = cx.background_executor().spawn(async move {
            paths
                .into_iter()
                .filter_map(|path| {
                    let name = path.file_name()?.to_string_lossy().into_owned();
                    let bytes = std::fs::read(&path).ok()?;
                    Some((name.clone(), editor::mime_for_name(&name).to_string(), bytes))
                })
                .collect::<Vec<_>>()
        });
        cx.spawn(async move |this, cx| {
            let items = read.await;
            let _ = this.update(cx, |this, cx| this.add_attachments(items, cx));
        })
        .detach();
    }

    fn pick_files(&mut self, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: true, prompt: Some(self.text("tasksAddImage").into()) });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = picked.await {
                let _ = this.update(cx, |this, cx| this.add_files(paths, cx));
            }
        })
        .detach();
    }

    // ---- 项目选择器 ----

    fn max_projects(&self) -> usize {
        if self.device.is_none() { editor::PROJECT_MAX_COUNT } else { 1 }
    }

    /// 选择器里的候选行（已选但列表里没有的项目显示为「未知项目」）。
    fn picker_projects(&self) -> Vec<super::model::Project> {
        let mut candidates = self.board().map(|board| board.projects.clone()).unwrap_or_default();
        if let Some(editor) = &self.editor {
            for id in editor.choice.selected_ids() {
                if !candidates.iter().any(|project| project.id == id) {
                    candidates.push(super::model::Project { id, name: self.text("tasksUnknownProject"), cwd: String::new(), enabled: false });
                }
            }
        }
        candidates
    }

    fn open_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let placeholder = self.text("tasksProjectSearch");
        let Some(editor) = self.editor.as_mut() else { return };
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let subscription = cx.subscribe_in(&query, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                if let Some(picker) = this.editor.as_mut().and_then(|editor| editor.picker.as_mut()) {
                    picker.active = 0;
                }
                cx.notify();
            }
            InputEvent::PressEnter { .. } => this.commit_active(window, cx),
            _ => {}
        });
        query.update(cx, |input, cx| input.focus(window, cx));
        editor.picker = Some(Picker { query, active: 0, _subscription: subscription });
        editor.priority_open = false;
        editor.primary_open = false;
        cx.notify();
    }

    fn close_picker(&mut self, cx: &mut Context<Self>) {
        if let Some(editor) = self.editor.as_mut() {
            editor.picker = None;
        }
        cx.notify();
    }

    fn picker_query(&self, cx: &App) -> String {
        self.editor.as_ref().and_then(|editor| editor.picker.as_ref()).map(|picker| picker.query.read(cx).value().to_string()).unwrap_or_default()
    }

    fn move_active(&mut self, step: isize, cx: &mut Context<Self>) {
        let query = self.picker_query(cx);
        let projects = self.picker_projects();
        let count = logic::project_picker_rows(&projects, &query, self.device.is_none(), true).len();
        if let Some(picker) = self.editor.as_mut().and_then(|editor| editor.picker.as_mut()) {
            if count > 0 {
                picker.active = (picker.active as isize + step).rem_euclid(count as isize) as usize;
            }
        }
        cx.notify();
    }

    fn commit_active(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let query = self.picker_query(cx);
        let projects = self.picker_projects();
        let rows = logic::project_picker_rows(&projects, &query, self.device.is_none(), true);
        let active = self.editor.as_ref().and_then(|editor| editor.picker.as_ref()).map_or(0, |picker| picker.active);
        if let Some(row) = rows.get(active) {
            self.commit_row(row, window, cx);
        }
    }

    fn commit_row(&mut self, row: &PickerRow, _window: &mut Window, cx: &mut Context<Self>) {
        let max = self.max_projects();
        let Some(editor) = self.editor.as_mut() else { return };
        match editor::commit_row(&editor.choice, row, max) {
            Commit::Ignore => {}
            Commit::Choose { choice, close } => {
                editor.choice = choice;
                if close {
                    editor.picker = None;
                }
            }
            Commit::PickFolder => {
                editor.picker = None;
                let picked = cx.prompt_for_paths(PathPromptOptions { files: false, directories: true, multiple: false, prompt: Some(self.text("tasksProjectAddFolder").into()) });
                cx.spawn(async move |this, cx| {
                    if let Ok(Ok(Some(paths))) = picked.await {
                        if let Some(cwd) = paths.first().map(|path| path.to_string_lossy().into_owned()) {
                            let _ = this.update(cx, |this, cx| {
                                let projects = this.board().map(|board| board.projects.clone()).unwrap_or_default();
                                let max = this.max_projects();
                                if let Some(editor) = this.editor.as_mut() {
                                    editor.choice = editor::add_folder(&projects, &editor.choice, &cwd, max);
                                }
                                cx.notify();
                            });
                        }
                    }
                })
                .detach();
            }
        }
        cx.notify();
    }

    // ---- 保存 ----

    pub(super) fn save_editor(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(editor) = self.editor.as_ref() else { return };
        let title = editor.title.read(cx).value().to_string();
        if title.trim().is_empty() {
            return;
        }
        let description = editor.description.read(cx).value().to_string();
        let local = self.device.is_none();
        let retain: Vec<String> = editor.saved.iter().map(|image| image.id.clone()).collect();
        let edit = editor.task.as_ref().map(|task| task.id.clone());
        let body = editor::save_body(&title, &description, &editor.choice, editor.priority, local, edit.as_deref().map(|id| (id, retain.as_slice())));
        let files: Vec<Attachment> = editor.added.iter().map(|image| Attachment { name: image.name.clone(), mime_type: image.mime.clone(), bytes: image.bytes.clone() }).collect();
        let path = self.tasks_path();
        let method = if edit.is_some() { "PUT" } else { "POST" };
        let success = self.text(if edit.is_some() { "tasksSaved" } else { "tasksCreated" });
        self.mutate(
            move |client| {
                if files.is_empty() {
                    client.send_json_within(method, &path, &body, SAVE_WAIT)
                } else {
                    client.send_multipart(method, &path, &body, &files, SAVE_WAIT)
                }
            },
            move |_| Some(success),
            None,
            cx,
        );
    }

    // ---- 画面 ----

    fn image_tile(&self, id: SharedString, name: &str, size: u64, preview: Option<&Preview>, new_preview: Option<&Arc<gpui::Image>>, on_remove: impl Fn(&mut Window, &mut App) + 'static) -> Div {
        let p = self.palette;
        let body: AnyElement = match (new_preview, preview) {
            (Some(image), _) | (None, Some(Preview::Ready(image))) => img(image.clone()).size_full().object_fit(ObjectFit::Contain).rounded(px(6.0)).into_any_element(),
            (None, Some(Preview::Loading)) => div().size_full().into_any_element(),
            (None, Some(Preview::Failed)) => div().text_size(px(11.0)).text_color(color(p.danger_text)).child(self.text("tasksImageUnavailable")).into_any_element(),
            (None, None) => div()
                .size_full()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(2.0))
                .px(px(6.0))
                .child(icon("file", 18.0, p.text_2))
                .child(div().max_w_full().overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(px(11.0)).text_color(color(p.text)).child(name.to_string()))
                .child(div().text_size(px(10.0)).text_color(color(p.text_3)).child(logic::format_attachment_size(size)))
                .into_any_element(),
        };
        div()
            .relative()
            .flex_none()
            .w(px(80.0))
            .h(px(64.0))
            .flex()
            .items_center()
            .justify_center()
            .overflow_hidden()
            .rounded(px(6.0))
            .border_1()
            .border_color(color(p.border))
            .bg(color(p.surface_2))
            .child(body)
            .child(
                div()
                    .id(id)
                    .absolute()
                    .top(px(2.0))
                    .right(px(2.0))
                    .size(px(20.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(6.0))
                    .bg(color(p.surface))
                    .cursor_pointer()
                    .hover(move |button| button.bg(color(p.hover)))
                    .on_click(move |_, window, cx| on_remove(window, cx))
                    .child(icon("x", 13.0, p.text_2)),
            )
    }

    fn picker_trigger_label(&self, p: Palette) -> AnyElement {
        let Some(editor) = &self.editor else { return div().into_any_element() };
        let projects = self.board().map(|board| board.projects.as_slice()).unwrap_or(&[]);
        let badge = |text: String| div().flex_none().px(px(6.0)).rounded_full().bg(color(p.accent_soft)).text_color(color(p.accent)).text_size(px(10.0)).line_height(px(18.0)).font_weight(FontWeight::SEMIBOLD).child(text);
        let name = |text: String| div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(text);
        let row = div().flex().flex_row().items_center().gap(px(8.0)).min_w_0();
        match &editor.choice {
            ProjectChoice::New { name: text, cwd } => row
                .child(icon(if cwd.is_some() { "folder" } else { "plus" }, 14.0, p.text_3))
                .child(name(text.clone()))
                .child(badge(self.text("tasksProjectNewBadge")))
                .into_any_element(),
            ProjectChoice::Existing { project_id, .. } if project_id.is_empty() => row.child(div().text_color(color(p.text_3)).child(self.text("tasksUnassigned"))).into_any_element(),
            choice @ ProjectChoice::Existing { project_id, .. } => match projects.iter().find(|project| &project.id == project_id) {
                Some(project) => {
                    let more = choice.selected_ids().len();
                    row.child(icon("folder", 14.0, p.text_3)).child(name(project.name.clone())).when(more > 1, |row| row.child(badge(format!("+{}", more - 1)))).into_any_element()
                }
                None => row.child(div().text_color(color(p.text_3)).child(self.text("tasksUnknownProject"))).into_any_element(),
            },
        }
    }

    fn picker_popup(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        let editor = self.editor.as_ref()?;
        let picker = editor.picker.as_ref()?;
        let _ = window;
        let query = picker.query.read(cx).value().to_string();
        let projects = self.picker_projects();
        let rows = logic::project_picker_rows(&projects, &query, self.device.is_none(), true);
        let selected = editor.choice.selected_ids();
        let max = self.max_projects();
        let mut list = div().id("todos-picker-list").flex().flex_col().max_h(px(264.0)).overflow_y_scroll().p(px(2.0));
        let is_action = |row: &PickerRow| matches!(row, PickerRow::Create(_) | PickerRow::Folder);
        for (index, row) in rows.iter().enumerate() {
            let chosen = match row {
                PickerRow::None => matches!(&editor.choice, ProjectChoice::Existing { project_id, .. } if project_id.is_empty()),
                PickerRow::Project { project, .. } => selected.contains(&project.id),
                _ => false,
            };
            let action = is_action(row);
            let full = max > 1 && matches!(row, PickerRow::Project { .. }) && !chosen && selected.len() >= max;
            if action && index > 0 && !is_action(&rows[index - 1]) {
                list = list.child(div().h(px(1.0)).mx(px(8.0)).my(px(4.0)).bg(color(p.border)));
            }
            let label: AnyElement = match row {
                PickerRow::None => div().text_color(color(p.text_3)).child(self.text("tasksUnassigned")).into_any_element(),
                PickerRow::Project { project, hint } => div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .min_w_0()
                    .flex_1()
                    .child(icon("folder", 14.0, p.text_3))
                    .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(project.name.clone()))
                    .when_some(hint.clone(), |label, hint| label.child(div().flex_none().ml_auto().text_size(px(10.0)).text_color(color(p.text_3)).child(hint)))
                    .into_any_element(),
                PickerRow::Create(name) => div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_color(color(p.accent))
                    .child(icon("plus", 14.0, p.accent))
                    .child(self.text_with("tasksProjectCreate", &[("name", name)]))
                    .into_any_element(),
                PickerRow::Folder => div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .flex_1()
                    .text_color(color(p.accent))
                    .child(icon("folder", 14.0, p.accent))
                    .child(self.text("tasksProjectAddFolder"))
                    .child(div().flex_none().ml_auto().text_size(px(10.0)).text_color(color(p.text_3)).child(self.text("tasksProjectAddFolderHint")))
                    .into_any_element(),
            };
            let active = index == picker.active;
            let owned = match row {
                PickerRow::None => OwnedRow::None,
                PickerRow::Project { project, .. } => OwnedRow::Project(project.id.clone()),
                PickerRow::Create(name) => OwnedRow::Create(name.clone()),
                PickerRow::Folder => OwnedRow::Folder,
            };
            let multi_project = max > 1 && matches!(row, PickerRow::Project { .. });
            let mut item = div()
                .id(SharedString::from(format!("todos-picker-row-{index}")))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .min_h(px(28.0))
                .px(px(8.0))
                .rounded(px(6.0))
                .text_size(px(12.0))
                .text_color(color(p.text))
                .when(active, |item| item.bg(color(p.hover)))
                .when(chosen && !multi_project, |item| item.bg(color(p.accent_soft)))
                .child(
                    div()
                        .flex_none()
                        .size(px(14.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .when(multi_project, |slot| slot.rounded(px(3.0)).border_1().border_color(color(if chosen { p.accent } else { p.border })))
                        .when(chosen, |slot| slot.child(icon("check", 12.0, p.accent))),
                )
                .child(label);
            item = if full {
                item.opacity(0.45)
            } else {
                item.cursor_pointer().on_click(cx.listener(move |this, _, window, cx| {
                    let projects = this.picker_projects();
                    let query = this.picker_query(cx);
                    let rows = logic::project_picker_rows(&projects, &query, this.device.is_none(), true);
                    let found = rows.iter().find(|row| owned.matches(row)).cloned();
                    if let Some(row) = found {
                        this.commit_row(&row, window, cx);
                    }
                }))
            };
            list = list.child(item);
        }
        if rows.is_empty() {
            list = list.child(div().p(px(12.0)).text_size(px(11.0)).text_color(color(p.text_3)).child(self.text("tasksProjectNoMatch")));
        }
        let entity = cx.entity();
        Some(
            deferred(
                anchored().offset(point(px(0.0), px(32.0))).snap_to_window_with_margin(px(8.0)).child(
                    div()
                        .id("todos-picker-pop")
                        .occlude()
                        .w(px(300.0))
                        .flex()
                        .flex_col()
                        .rounded(px(12.0))
                        .border_1()
                        .border_color(color(p.border_strong))
                        .bg(color(p.surface))
                        .shadow(vec![BoxShadow {
                            color: color(p.shadow_pop).into(),
                            offset: point(px(0.0), px(10.0)),
                            blur_radius: px(30.0),
                            spread_radius: px(0.0),
                            inset: false,
                        }])
                        .on_mouse_down_out(move |_, _, cx| entity.update(cx, |this, cx| this.close_picker(cx)))
                        .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| match event.keystroke.key.as_str() {
                            "down" => this.move_active(1, cx),
                            "up" => this.move_active(-1, cx),
                            "escape" => this.close_picker(cx),
                            _ => {}
                        }))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(8.0))
                                .mx(px(4.0))
                                .mt(px(4.0))
                                .mb(px(8.0))
                                .h(px(28.0))
                                .px(px(10.0))
                                .rounded(px(8.0))
                                .bg(color(p.surface_2))
                                .child(icon("search", 15.0, p.text_3))
                                .child(Input::new(&picker.query).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text))),
                        )
                        .child(list),
                ),
            )
            .with_priority(12),
        )
    }

    /// 对话框盖在页面上；返回 None 表示没开。
    pub(super) fn editor_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        let editor = self.editor.as_ref()?;
        let busy = self.busy;
        let entity = cx.entity();
        let editing = editor.task.is_some();
        let title_text = self.text(if editing { "tasksEdit" } else { "tasksNew" });
        let heading = match self.device_name() {
            Some(name) => format!("{title_text} · {name}"),
            None => title_text,
        };
        let title_focused = editor.title.read(cx).focus_handle(cx).is_focused(window);
        let desc_focused = editor.description.read(cx).focus_handle(cx).is_focused(window);
        let can_save = !busy && !editor.title.read(cx).value().trim().is_empty();

        let title_field = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(field_label(self.text("tasksTitle"), p))
            .child(field(title_focused, false, p).child(Input::new(&editor.title).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text)).disabled(busy)));

        let paste_target = entity.clone();
        let drop_target = entity.clone();
        let description_box = div()
            .min_h(px(100.0))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(color(if desc_focused { p.accent } else { 0x00000000 }))
            .bg(color(if desc_focused { p.surface } else { p.surface_2 }))
            .text_size(px(12.0))
            .text_color(color(p.text))
            .on_drop(cx.listener(move |this, paths: &ExternalPaths, _, cx| this.add_files(paths.paths().to_vec(), cx)))
            .child(
                Textarea::new(&editor.description)
                    .appearance(false)
                    .px_0()
                    .text_size(px(12.0))
                    .text_color(color(p.text))
                    .disabled(busy)
                    .on_paste(move |item, _, cx| paste_target.update(cx, |this, cx| this.paste_attachments(item, cx))),
            );
        let _ = drop_target;

        let mut previews = div().flex().flex_row().flex_wrap().gap(px(8.0));
        let task_id = editor.task.as_ref().map(|task| task.id.clone()).unwrap_or_default();
        for image in &editor.saved {
            let key = self.preview_key(&task_id, &image.id);
            let id = image.id.clone();
            let remove = entity.clone();
            previews = previews.child(self.image_tile(
                SharedString::from(format!("todos-saved-{}", image.id)),
                &image.name,
                image.size_bytes,
                self.previews.get(&key),
                None,
                move |_, cx| {
                    remove.update(cx, |this, cx| {
                        if let Some(editor) = this.editor.as_mut().filter(|_| !this.busy) {
                            editor.saved.retain(|image| image.id != id);
                            editor.error = None;
                        }
                        cx.notify();
                    })
                },
            ));
        }
        for image in &editor.added {
            let id = image.id;
            let remove = entity.clone();
            previews = previews.child(self.image_tile(SharedString::from(format!("todos-new-{id}")), &image.name, image.bytes.len() as u64, None, image.preview.as_ref(), move |_, cx| {
                remove.update(cx, |this, cx| {
                    if let Some(editor) = this.editor.as_mut().filter(|_| !this.busy) {
                        editor.added.retain(|image| image.id != id);
                        editor.error = None;
                    }
                    cx.notify();
                })
            }));
        }
        let count = editor.saved.len() + editor.added.len();
        let add = button_with_icon("todos-add-image", "plus", self.text("tasksAddImage"), Variant::Ghost, true, p);
        let add = if busy || count >= editor::IMAGE_MAX_COUNT { disabled(add) } else { add.on_click(cx.listener(|this, _, _, cx| this.pick_files(cx))) };
        let toolbar = div()
            .flex()
            .flex_row()
            .flex_wrap()
            .items_center()
            .gap(px(8.0))
            .child(add)
            .when_some(editor.error.clone(), |toolbar, error| toolbar.child(div().text_size(px(11.0)).text_color(color(p.danger_text)).child(error)));
        let description_field = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(field_label(self.text("tasksDescription"), p))
            .child(description_box)
            .when(count > 0, |field| field.child(previews))
            .child(toolbar);

        // 项目选择器和优先级并排（3:2）。
        let picker_open = editor.picker.is_some();
        let trigger_box = div()
            .id("todos-picker-trigger")
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .w_full()
            .h(px(28.0))
            .pl(px(12.0))
            .pr(px(8.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(color(if picker_open { p.accent } else { 0x00000000 }))
            .bg(color(if picker_open { p.surface } else { p.surface_2 }))
            .text_size(px(12.0))
            .text_color(color(p.text))
            .cursor_pointer()
            .hover(move |trigger| trigger.border_color(color(if picker_open { p.accent } else { p.border_strong })))
            .on_click(cx.listener(|this, _, window, cx| {
                if this.editor.as_ref().is_some_and(|editor| editor.picker.is_some()) {
                    this.close_picker(cx);
                } else {
                    this.open_picker(window, cx);
                }
            }))
            .child(div().min_w_0().flex_1().overflow_hidden().child(self.picker_trigger_label(p)))
            .child(icon("chevron-down", 14.0, p.text_3));
        let project_field = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .min_w_0()
            .flex_grow(3.0)
            .flex_basis(px(0.0))
            .child(field_label(self.text("tasksProject"), p))
            .child(div().relative().child(trigger_box).children(self.picker_popup(window, cx)));

        let priorities: Vec<(u8, String)> = logic::PRIORITY_KEYS.iter().enumerate().map(|(index, key)| (index as u8, self.text(key))).collect();
        let current_priority = priorities.iter().find(|(value, _)| *value == editor.priority).map(|(_, label)| label.clone()).unwrap_or_default();
        let priority_trigger = select_trigger("todos-priority-trigger", current_priority, editor.priority_open, p).on_click(cx.listener(|this, _, _, cx| {
            if let Some(editor) = this.editor.as_mut() {
                editor.priority_open = !editor.priority_open;
                editor.picker = None;
                editor.primary_open = false;
            }
            cx.notify();
        }));
        let mut priority_box = div().relative().w_full().child(priority_trigger);
        if editor.priority_open {
            let (pick, close) = (entity.clone(), entity.clone());
            priority_box = priority_box.child(select_popup(
                "todos-priority",
                &priorities,
                &editor.priority,
                p,
                move |value: u8, _, cx| {
                    pick.update(cx, |this, cx| {
                        if let Some(editor) = this.editor.as_mut() {
                            editor.priority = value;
                            editor.priority_open = false;
                        }
                        cx.notify();
                    })
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if let Some(editor) = this.editor.as_mut() {
                            editor.priority_open = false;
                        }
                        cx.notify();
                    })
                },
                12,
            ));
        }
        let priority_field = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .min_w(px(100.0))
            .flex_grow(2.0)
            .flex_basis(px(0.0))
            .child(field_label(self.text("tasksPriority"), p))
            .child(priority_box);
        let pair = div().flex().flex_row().gap(px(12.0)).child(project_field).child(priority_field);

        // 选了多个项目时，可以指定哪个是主项目。
        let selected = editor.choice.selected_ids();
        let primary = (selected.len() > 1).then(|| {
            let projects = self.picker_projects();
            let options: Vec<(String, String)> = selected
                .iter()
                .map(|id| (id.clone(), projects.iter().find(|project| &project.id == id).map(|project| project.name.clone()).unwrap_or_default()))
                .collect();
            let current = options.first().map(|(_, name)| name.clone()).unwrap_or_default();
            let trigger = select_trigger("todos-primary-trigger", current, editor.primary_open, p).on_click(cx.listener(|this, _, _, cx| {
                if let Some(editor) = this.editor.as_mut() {
                    editor.primary_open = !editor.primary_open;
                    editor.picker = None;
                    editor.priority_open = false;
                }
                cx.notify();
            }));
            let mut wrapper = div().relative().w_full().child(trigger);
            if editor.primary_open {
                let (pick, close) = (entity.clone(), entity.clone());
                let first = selected[0].clone();
                wrapper = wrapper.child(select_popup(
                    "todos-primary",
                    &options,
                    &first,
                    p,
                    move |id: String, _, cx| {
                        pick.update(cx, |this, cx| {
                            if let Some(editor) = this.editor.as_mut() {
                                let mut ids = vec![id.clone()];
                                ids.extend(editor.choice.selected_ids().into_iter().filter(|item| *item != id));
                                editor.choice = editor::choose_existing(&ids);
                                editor.primary_open = false;
                            }
                            cx.notify();
                        })
                    },
                    move |_, cx| {
                        close.update(cx, |this, cx| {
                            if let Some(editor) = this.editor.as_mut() {
                                editor.primary_open = false;
                            }
                            cx.notify();
                        })
                    },
                    12,
                ));
            }
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .text_size(px(11.0))
                .text_color(color(p.text_2))
                .child(self.text("tasksPrimaryProject"))
                .child(wrapper)
        });

        let hint = match &editor.choice {
            ProjectChoice::New { name, cwd } => Some(self.text_with(if cwd.is_some() { "tasksProjectWillAdd" } else { "tasksProjectWillCreate" }, &[("name", name)])),
            _ => None,
        };

        let body = div()
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(title_field)
            .child(description_field)
            .child(pair)
            .children(primary)
            .when_some(hint, |body, hint| {
                body.child(
                    div().flex().flex_row().items_center().gap(px(8.0)).mt(px(-8.0)).text_size(px(11.0)).text_color(color(p.text_3)).child(icon("info", 13.0, p.text_3)).child(hint),
                )
            });

        let cancel = button("todos-editor-cancel", self.text("cancel"), Variant::Ghost, false, p);
        let cancel = if busy { disabled(cancel) } else { cancel.on_click(cx.listener(|this, _, _, cx| this.close_editor(cx))) };
        let save = button("todos-editor-save", self.text(if editing { "tasksSave" } else { "tasksCreate" }), Variant::Primary, false, p);
        let save = if can_save { save.on_click(cx.listener(|this, _, _, cx| this.save_editor(cx))) } else { disabled(save) };
        Some(ui::modal(
            "todos-editor",
            window,
            p,
            DialogParts { title: heading.into(), description: None, body: Some(body.into_any_element()), footer: div().child(cancel).child(save), wide: false },
            move |_, cx| entity.update(cx, |this, cx| this.close_editor(cx)),
        ))
    }
}

/// 选择器一行的身份（用来在点击时重新找到那一行，行本身借用着项目列表）。
#[derive(Clone)]
enum OwnedRow {
    None,
    Project(String),
    Create(String),
    Folder,
}

impl OwnedRow {
    fn matches(&self, row: &PickerRow) -> bool {
        match (self, row) {
            (Self::None, PickerRow::None) | (Self::Folder, PickerRow::Folder) => true,
            (Self::Project(id), PickerRow::Project { project, .. }) => &project.id == id,
            (Self::Create(name), PickerRow::Create(other)) => name == other,
            _ => false,
        }
    }
}

/// daemon 只收这几种；网页版由浏览器读剪贴板时已转好，原生这边要自己转。
const UPLOADABLE: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// macOS 截图放进剪贴板的常常只有 TIFF：daemon 不收的格式先转成 PNG。
fn uploadable(content_type: &str, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
    if UPLOADABLE.contains(&content_type) {
        return Ok((content_type.to_string(), bytes));
    }
    let image = image::load_from_memory(&bytes).map_err(|_| format!("不支持的图片类型：{content_type}"))?;
    let mut png = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|error| format!("图片转 PNG 失败：{error}"))?;
    Ok(("image/png".to_string(), png))
}

#[cfg(test)]
mod clipboard_tests {
    use super::uploadable;

    #[test]
    fn tiff_becomes_png_and_png_passes_through() {
        let pixel = image::RgbaImage::from_pixel(2, 2, image::Rgba([16, 16, 20, 255]));
        let mut tiff = Vec::new();
        image::DynamicImage::ImageRgba8(pixel)
            .write_to(&mut std::io::Cursor::new(&mut tiff), image::ImageFormat::Tiff)
            .unwrap();
        let (kind, png) = uploadable("image/tiff", tiff).unwrap();
        assert_eq!(kind, "image/png");
        assert!(png.starts_with(b"\x89PNG"));
        let decoded = image::load_from_memory(&png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 2));

        let (kind, same) = uploadable("image/png", png.clone()).unwrap();
        assert_eq!((kind.as_str(), same), ("image/png", png));
        assert!(uploadable("image/tiff", b"not an image".to_vec()).unwrap_err().contains("image/tiff"));
    }
}
