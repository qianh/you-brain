use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::Value;

use super::endpoints::{Device, LOCAL_ID};
use super::sessions::{self, Session, Status};
use super::t3::{Kind, Tab, TooltipLabel};
use super::ui::{self, Variant, button, button_with_icon, color, icon_button};
use super::windows::RemoteMode;
use super::{Deck, DeckEvent, encode_query};
use crate::terminal::extras::with_device;
use crate::todos::{logic, model};
use crate::topbar::Language;

const WAIT: Duration = Duration::from_secs(30);
const FAVORITES: &str = "you-brain.deck.service-favorites";
type Bookmarks = BTreeSet<(String, String)>;

#[derive(Default)]
pub(super) struct Overview {
    generation: Arc<()>,
    cards: HashMap<String, Card>,
}

#[derive(Default)]
struct Card {
    tasks: Option<Result<Vec<model::Task>, ()>>,
    terminals: Option<Result<Vec<Session>, ()>>,
    services: Option<Load<Vec<Service>>>,
    preview: Option<Load<Arc<gpui::Image>>>,
}

enum Load<Item> {
    Loading,
    Ready(Item),
    Failed,
}

#[derive(PartialEq, Debug)]
struct Service {
    url: String,
    label: String,
}

fn parse_services(body: &Value) -> Vec<Service> {
    body.as_array().into_iter().flatten().take(64).filter_map(|item| {
        let host = item.get("host")?.as_str()?;
        if !matches!(host, "127.0.0.1" | "[::1]") {
            return None;
        }
        let port = u16::try_from(item.get("port")?.as_u64()?).ok().filter(|value| *value >= 1024)?;
        let command = item.get("command")?.as_str()?;
        let project = item.get("project")?.as_str()?;
        let title = if project.is_empty() { command.to_string() } else { format!("{project} · {command}") };
        Some(Service { url: format!("http://{host}:{port}/"), label: format!(":{port}   {title}") })
    }).collect()
}

fn active_tasks(body: &Value) -> Result<Vec<model::Task>, ()> {
    let board = model::parse_board(body);
    if board.connection_error.is_some() || !body.get("tasks").is_some_and(Value::is_array) {
        return Err(());
    }
    Ok(board.tasks.into_iter().filter(|task| logic::is_active(task.status) || task.status == model::Status::Review).collect())
}

fn terminal_order(session: &Session) -> u8 {
    match session.status {
        Some(Status::Waiting) => 0,
        Some(Status::Working) if !session.hibernated => 1,
        _ => 2,
    }
}

impl Deck {
    pub(super) fn show_overview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.overview = Some(Overview::default());
        self.sync_webviews(window, cx);
        for tab in self.t3_tabs() {
            if matches!(tab.kind, Kind::Manual) || tab.device().is_some_and(|device| !device.online) {
                continue;
            }
            let id = tab.device().map(|device| device.id.as_str());
            let key = id.unwrap_or(LOCAL_ID);
            if tab.device().is_none_or(|device| device.can_t3) {
                let path = with_device("/api/deck/tty7/sessions", id);
                self.read_card(key, cx, move |client| {
                    let result = client.get_json_within(&path, WAIT).map_err(|_| ()).and_then(|body| {
                        let mut view = sessions::parse_view(&body);
                        if !view.available { return Err(()); }
                        view.sessions.sort_by_key(terminal_order);
                        Ok(view.sessions)
                    });
                    move |card: &mut Card| card.terminals = Some(result)
                });
            }
            if tab.device().is_none_or(|device| device.can_todo) {
                let path = id.map(|id| format!("/api/tasks?device={}", encode_query(id))).unwrap_or_else(|| "/api/tasks".into());
                self.read_card(key, cx, move |client| {
                    let result = client.get_json_within(&path, WAIT).map_err(|_| ()).and_then(|body| active_tasks(&body));
                    move |card: &mut Card| card.tasks = Some(result)
                });
            }
        }
        cx.notify();
    }

    fn read_card<Apply>(&mut self, key: &str, cx: &mut Context<Self>, read: impl FnOnce(you_brain_desktop_core::client::LoopbackClient) -> Apply + Send + 'static)
    where Apply: FnOnce(&mut Card) + Send + 'static {
        let Some(overview) = self.overview.as_mut() else { return };
        let generation = overview.generation.clone();
        let id = key.to_string();
        let client = self.endpoint.client();
        let task = cx.background_executor().spawn(async move { read(client) });
        cx.spawn(async move |this, cx| {
            let apply = task.await;
            let _ = this.update(cx, |this, cx| {
                let Some(current) = this.overview.as_mut() else { return };
                if Arc::ptr_eq(&generation, &current.generation) {
                    apply(current.cards.entry(id).or_default());
                    cx.notify();
                }
            });
        }).detach();
    }

    fn load_preview(&mut self, device: &Device, cx: &mut Context<Self>) {
        let Some(overview) = self.overview.as_mut() else { return };
        let card = overview.cards.entry(device.id.clone()).or_default();
        if matches!(card.preview, Some(Load::Loading)) { return; }
        card.preview = Some(Load::Loading);
        let path = format!("/api/deck/devices/{}/thumbnail", encode_query(&device.id));
        self.read_card(&device.id, cx, move |client| {
            let bytes = client.get_bytes(&path, WAIT);
            move |card: &mut Card| card.preview = Some(match bytes {
                Ok(data) => Load::Ready(Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, data))),
                Err(_) => Load::Failed,
            })
        });
        cx.notify();
    }

    fn load_services(&mut self, device: &Device, cx: &mut Context<Self>) {
        let Some(overview) = self.overview.as_mut() else { return };
        let card = overview.cards.entry(device.id.clone()).or_default();
        if matches!(card.services, Some(Load::Loading)) { return; }
        card.services = Some(Load::Loading);
        let path = format!("/api/deck/devices/{}/services", encode_query(&device.id));
        self.read_card(&device.id, cx, move |client| {
            let services = client.get_json_within(&path, WAIT).map(|body| parse_services(&body));
            move |card: &mut Card| card.services = Some(match services {
                Ok(items) => Load::Ready(items),
                Err(_) => Load::Failed,
            })
        });
        cx.notify();
    }

    fn close_overview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.overview = None;
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn bookmarks(&self) -> Bookmarks {
        self.pref(FAVORITES).and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default()
    }

    fn service_row(&self, device: &Device, item: &Service, marked: bool, cx: &mut Context<Self>) -> Div {
        let zh = self.language == Language::Zh;
        let palette = self.palette;
        let key = (device.id.clone(), item.url.clone());
        let target = device.clone();
        let url = item.url.clone();
        let tip = match (marked, zh) {
            (true, true) => "取消收藏", (true, false) => "Remove bookmark",
            (false, true) => "收藏服务", (false, false) => "Bookmark service",
        };
        div().flex().items_center().gap(px(4.0))
            .child(icon_button(SharedString::from(format!("bookmark-{key:?}")), "bookmark", palette, true)
                .when(marked, |item| item.bg(color(palette.accent_soft))).tooltip_label(tip)
                .on_click(cx.listener(move |this, _, _, cx| {
                    let mut saved = this.bookmarks();
                    if !saved.remove(&key) { saved.insert(key.clone()); }
                    if let Ok(value) = serde_json::to_string(&saved) { this.save_pref(FAVORITES, Some(value), cx); }
                    cx.notify();
                })))
            .child(div().id(SharedString::from(format!("service-{}-{url}", device.id))).flex_1().min_w_0()
                .overflow_hidden().text_ellipsis().whitespace_nowrap().cursor_pointer().text_color(color(palette.accent))
                .child(item.label.clone()).tooltip_label(item.url.clone())
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.close_overview(window, cx);
                    this.open_browser(&target, Some(&url), cx);
                })))
    }

    fn overview_card(&self, tab: &Tab, card: &Card, cx: &mut Context<Self>) -> Div {
        let zh = self.language == Language::Zh;
        let palette = self.palette;
        let device = tab.device();
        let online = device.is_none_or(|item| item.online);
        let note = |value: &str| div().text_size(px(11.0)).text_color(color(palette.text_3)).child(value.to_string());
        let status = match (online, zh) {
            (true, true) => "在线", (true, false) => "Online", (false, true) => "离线", (false, false) => "Offline",
        };
        let header = div().flex().items_center().gap(px(6.0))
            .child(div().size(px(7.0)).rounded_full().flex_none().bg(color(if online { palette.success } else { palette.text_3 })))
            .child(div().flex_1().min_w_0().overflow_hidden().text_ellipsis().whitespace_nowrap().font_weight(FontWeight::SEMIBOLD).child(tab.name.clone()))
            .child(note(status));
        let mut row = div().flex().flex_col().gap(px(8.0)).p(px(12.0)).border_1().border_color(color(palette.border)).rounded(px(8.0)).child(header);
        if !online { return row; }
        let mut actions = div().flex().flex_wrap().gap(px(4.0)).items_center();
        if device.is_none_or(|item| item.can_t3) {
            let target = tab.clone();
            actions = actions.child(button(SharedString::from(format!("t3-{}", tab.id)), "T3", Variant::Secondary, true, palette)
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.close_overview(window, cx);
                    this.select_tab(target.clone(), window, cx);
                })));
        }
        if let Some(device) = device {
            if device.can_rd {
                for mode in RemoteMode::ALL {
                    let target = device.clone();
                    actions = actions.child(icon_button(SharedString::from(format!("{}-{}", mode.icon(), tab.id)), mode.icon(), palette, true)
                        .tooltip_label(mode.label(zh)).on_click(cx.listener(move |_, _, _, cx| {
                            cx.emit(DeckEvent::OpenRemote { device: target.id.clone(), name: target.name.clone(), mode });
                        })));
                }
                let target = device.clone();
                actions = actions.child(icon_button(SharedString::from(format!("preview-{}", tab.id)), "image", palette, true)
                    .tooltip_label(if zh { "获取桌面快照" } else { "Capture desktop preview" })
                    .on_click(cx.listener(move |this, _, _, cx| this.load_preview(&target, cx))));
            }
            if device.can_browse {
                let target = device.clone();
                actions = actions.child(icon_button(SharedString::from(format!("browse-{}", tab.id)), "globe", palette, true)
                    .tooltip_label(if zh { "设备浏览器" } else { "Device browser" })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.close_overview(window, cx);
                        this.open_browser(&target, None, cx);
                    })));
                let target = device.clone();
                actions = actions.child(icon_button(SharedString::from(format!("services-{}", tab.id)), "code", palette, true)
                    .tooltip_label(if zh { "查找开发服务" } else { "Find development services" })
                    .on_click(cx.listener(move |this, _, _, cx| this.load_services(&target, cx))));
            }
        }
        row = row.child(actions);
        match &card.preview {
            Some(Load::Loading) => row = row.child(note(if zh { "获取快照中…" } else { "Capturing…" })),
            Some(Load::Failed) => row = row.child(note(if zh { "快照不可用，请检查屏幕录制权限和对端版本" } else { "Preview unavailable. Check recording access and peer version." })),
            Some(Load::Ready(image)) => row = row.child(img(image.clone()).w_full().h(px(170.0)).object_fit(ObjectFit::Contain)),
            None => {}
        }
        if device.is_none_or(|item| item.can_todo) {
            match &card.tasks {
                None => row = row.child(note(if zh { "读取任务中…" } else { "Loading tasks…" })),
                Some(Err(())) => row = row.child(note(if zh { "任务不可用" } else { "Tasks unavailable" })),
                Some(Ok(tasks)) => {
                    row = row.child(note(&if zh { format!("进行中或待确认 · {}", tasks.len()) } else { format!("Active or in review · {}", tasks.len()) }));
                    for task in tasks {
                        row = row.child(div().overflow_hidden().text_ellipsis().whitespace_nowrap()
                            .child(format!("{} · {}", logic::task_status_label(task, self.language), task.title)));
                    }
                }
            }
        }
        if device.is_none_or(|item| item.can_t3) {
            match &card.terminals {
                None => row = row.child(note(if zh { "读取终端中…" } else { "Loading terminals…" })),
                Some(Err(())) => row = row.child(note(if zh { "终端不可用" } else { "Terminals unavailable" })),
                Some(Ok(items)) => {
                    let waiting = sessions::waiting_count(items);
                    row = row.child(note(&if zh { format!("终端 {} · 待回复 {waiting}", items.len()) } else { format!("Terminals {} · Needs you {waiting}", items.len()) }));
                    for session in items {
                        let pane = session.pane;
                        let id = device.map(|target| target.id.clone());
                        let label = session.status.map(|status| status.label(zh)).unwrap_or("tty7");
                        let title = format!("{label} · {}", sessions::session_title(session));
                        row = row.child(div().id(SharedString::from(format!("term-{}-{pane}", tab.id)))
                            .text_color(color(if session.status == Some(Status::Waiting) { palette.accent } else { palette.text_2 }))
                            .overflow_hidden().text_ellipsis().whitespace_nowrap().cursor_pointer().hover(|item| item.text_color(color(palette.accent)))
                            .child(title.clone()).tooltip_label(title).on_click(cx.listener(move |_, _, _, cx| {
                                cx.emit(DeckEvent::OpenTerminal { device: id.clone(), pane });
                            })));
                    }
                }
            }
        }
        if let (Some(target), Some(services)) = (device, &card.services) {
            match services {
                Load::Loading => row = row.child(note(if zh { "查找服务中…" } else { "Finding services…" })),
                Load::Failed => row = row.child(note(if zh { "开发服务不可用" } else { "Services unavailable" })),
                Load::Ready(items) => {
                    let saved = self.bookmarks();
                    let mut ordered: Vec<_> = items.iter().map(|item| (saved.contains(&(target.id.clone(), item.url.clone())), item)).collect();
                    ordered.sort_by_key(|(marked, _)| !marked);
                    row = row.child(note(&if zh { format!("开发服务 · {}", items.len()) } else { format!("Developer services · {}", items.len()) }));
                    for (marked, item) in ordered { row = row.child(self.service_row(target, item, marked, cx)); }
                }
            }
        }
        row
    }

    pub(super) fn overview_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let overview = self.overview.as_ref()?;
        let palette = self.palette;
        let zh = self.language == Language::Zh;
        let mut body = div().flex().flex_wrap().gap(px(12.0)).items_start();
        let width = f32::from(window.viewport_size().width).min(1040.0) - 108.0;
        let columns = if width > 900.0 { 3.0 } else if width > 590.0 { 2.0 } else { 1.0 };
        for tab in self.t3_tabs() {
            if matches!(tab.kind, Kind::Manual) { continue; }
            let key = tab.device().map(|device| device.id.as_str()).unwrap_or(LOCAL_ID);
            let empty = Card::default();
            let card = overview.cards.get(key).unwrap_or(&empty);
            body = body.child(self.overview_card(&tab, card, cx).w(px((width + 12.0) / columns - 12.0)));
        }
        let footer = div().child(button_with_icon("overview-refresh", "refresh", if zh { "刷新" } else { "Refresh" }, Variant::Secondary, false, palette)
            .on_click(cx.listener(|this, _, window, cx| this.show_overview(window, cx))))
            .child(button("overview-close", if zh { "关闭" } else { "Close" }, Variant::Ghost, false, palette)
                .on_click(cx.listener(|this, _, window, cx| this.close_overview(window, cx))));
        let deck = cx.entity().downgrade();
        Some(ui::modal_sized("device-overview", window, palette, ui::DialogParts {
            title: (if zh { "设备总览" } else { "Device overview" }).into(), description: None,
            body: Some(body.into_any_element()), footer, wide: true,
        }, 1000.0, move |window, cx| { let _ = deck.update(cx, |this, cx| this.close_overview(window, cx)); }))
    }
}

#[cfg(test)]
mod tests {
    use super::{active_tasks, parse_services};
    use serde_json::json;

    #[test]
    fn service_urls_are_built_from_validated_loopback_and_port_only() {
        let rows = parse_services(&json!([
            {"command":"node","project":"demo","port":5173,"host":"127.0.0.1","url":"https://other.example/"},
            {"command":"bun","project":"","port":3000,"host":"[::1]"},
            {"command":"bun","project":"","port":80,"host":"127.0.0.1"},
            {"command":"bun","project":"","port":3000,"host":"127.0.0.1@example.com"},
            {"command":"bun","project":"","port":65536,"host":"127.0.0.1"}
        ]));
        assert_eq!(rows.iter().map(|item| item.url.as_str()).collect::<Vec<_>>(), ["http://127.0.0.1:5173/", "http://[::1]:3000/"]);
    }

    #[test]
    fn active_task_counts_do_not_conflate_offline_with_empty() {
        assert!(active_tasks(&json!({"tasks": [], "connectionError": "offline"})).is_err());
        assert!(active_tasks(&json!({"tasks": []})).unwrap().is_empty());
        let tasks = active_tasks(&json!({"tasks": [
            {"id":"a", "title":"A", "status":"running", "priority":1},
            {"id":"b", "title":"B", "status":"review", "priority":1},
            {"id":"c", "title":"C", "status":"done", "priority":1}
        ]})).unwrap();
        assert_eq!(tasks.len(), 2);
    }
}
