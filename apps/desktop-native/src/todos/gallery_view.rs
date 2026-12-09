//! 查看附件对话框（网页 `TaskAttachmentCard`）：图片显示预览，其他文件只列名称和大小，每个附件可下载。

use std::time::Duration;

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::editor;
use super::logic;
use super::model::{Image, Task};
use super::view::{Preview, Todos};
use super::widgets::disabled;
use crate::deck::ui::{self, DialogParts, Variant, button, color, icon};

const DOWNLOAD_WAIT: Duration = Duration::from_secs(60);

pub(super) struct Gallery {
    pub task_id: String,
    pub title: String,
    pub images: Vec<Image>,
    /// 正在下载的附件。
    pub downloading: Option<String>,
    /// 下载失败的附件。
    pub failed: Option<String>,
}

fn previewable(image: &Image) -> bool {
    editor::is_previewable(&image.mime_type) || image.kind.as_deref() == Some("image")
}

impl Todos {
    pub(super) fn open_gallery(&mut self, task: &Task, cx: &mut Context<Self>) {
        for image in task.images.iter().filter(|image| previewable(image)) {
            self.load_preview(&task.id, image, cx);
        }
        self.gallery = Some(Gallery { task_id: task.id.clone(), title: task.title.clone(), images: task.images.clone(), downloading: None, failed: None });
        cx.notify();
    }

    fn download(&mut self, image: Image, cx: &mut Context<Self>) {
        let Some(gallery) = self.gallery.as_mut().filter(|gallery| gallery.downloading.is_none()) else { return };
        gallery.downloading = Some(image.id.clone());
        gallery.failed = None;
        let mut path = format!("/api/tasks/image?task={}&id={}", crate::deck::encode_query(&gallery.task_id), crate::deck::encode_query(&image.id));
        if let Some(device) = &self.device {
            path.push_str(&format!("&device={}", crate::deck::encode_query(device)));
        }
        let folder = std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join("Downloads")).unwrap_or_default();
        let target = cx.prompt_for_new_path(&folder, Some(&image.name));
        let client = self.endpoint.client();
        let id = image.id.clone();
        cx.spawn(async move |this, cx| {
            let chosen = match target.await {
                Ok(Ok(Some(path))) => Some(path),
                _ => None,
            };
            let saved = match chosen {
                Some(file) => Some(cx.background_spawn(async move { client.get_bytes(&path, DOWNLOAD_WAIT).and_then(|bytes| std::fs::write(&file, bytes).map_err(|error| error.to_string())) }).await),
                None => None,
            };
            let _ = this.update(cx, |this, cx| {
                if let Some(gallery) = this.gallery.as_mut() {
                    gallery.downloading = None;
                    if matches!(saved, Some(Err(_))) {
                        gallery.failed = Some(id);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn gallery_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let p = self.palette;
        let gallery = self.gallery.as_ref()?;
        let entity = cx.entity();
        let mut body = div().flex().flex_col().gap(px(16.0));
        for image in &gallery.images {
            let key = format!("{}/{}/{}", self.device_key(), gallery.task_id, image.id);
            let shown: Option<AnyElement> = previewable(image).then(|| match self.previews.get(&key) {
                Some(Preview::Ready(picture)) => img(picture.clone()).w_full().max_h(px(360.0)).object_fit(ObjectFit::Contain).into_any_element(),
                Some(Preview::Failed) => div().text_size(px(12.0)).text_color(color(p.danger_text)).child(self.text("tasksImageUnavailable")).into_any_element(),
                _ => div().h(px(64.0)).w_full().rounded(px(8.0)).bg(color(p.surface_2)).into_any_element(),
            });
            let size = logic::format_attachment_size(image.size_bytes);
            let busy = gallery.downloading.as_deref() == Some(image.id.as_str());
            let get = button(SharedString::from(format!("todos-download-{}", image.id)), self.text("tasksDownloadAttachment"), if shown.is_some() { Variant::Ghost } else { Variant::Secondary }, true, p);
            let target = image.clone();
            let get = if gallery.downloading.is_some() { disabled(get) } else { get.on_click(cx.listener(move |this, _, _, cx| this.download(target.clone(), cx))) };
            let label = div().flex().flex_row().items_center().gap(px(8.0)).min_w_0().text_size(px(12.0)).text_color(color(p.text))
                .when(shown.is_none(), |row| row.child(icon("file", 16.0, p.text_2)))
                .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(if shown.is_some() { format!("{} ({size})", image.name) } else { image.name.clone() }))
                .when(shown.is_none(), |row| row.child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).child(size.clone())));
            let mut card = div().flex().flex_col().gap(px(8.0));
            if let Some(shown) = shown {
                card = card.child(div().flex().justify_center().rounded(px(8.0)).overflow_hidden().border_1().border_color(color(p.border)).child(shown));
            }
            card = card.child(div().flex().flex_row().items_center().justify_between().gap(px(8.0)).child(label).child(get));
            if busy {
                card = card.opacity(0.7);
            }
            if gallery.failed.as_deref() == Some(image.id.as_str()) {
                card = card.child(div().text_size(px(11.0)).text_color(color(p.danger_text)).child(self.text("tasksAttachmentDownloadFailed")));
            }
            body = body.child(card);
        }
        let close = button("todos-gallery-close", self.text("tasksMeetingClose"), Variant::Ghost, false, p).on_click(cx.listener(|this, _, _, cx| {
            this.gallery = None;
            cx.notify();
        }));
        Some(ui::modal(
            "todos-gallery",
            window,
            p,
            DialogParts { title: gallery.title.clone().into(), description: None, body: Some(body.into_any_element()), footer: div().child(close), wide: true },
            move |_, cx| entity.update(cx, |this, cx| {
                this.gallery = None;
                cx.notify();
            }),
        ))
    }
}
