//! 原生命令面板（⌘K），照网页命令面板原样画：遮罩、顶部弹框、搜索框、分组列表、底部按键提示。
//! 尺寸和颜色对照 `apps/web/src/styles/components/{dialog,command-palette,input,tile}.css`。
//! 由外壳用 `deferred` 画在覆盖层上，GPUI Fast 把覆盖层放在内嵌网页上方。

pub mod items;

use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use you_brain_desktop_core::client::LoopbackClient;
use you_brain_desktop_core::daemon::DaemonEndpoint;

use crate::assets;
use crate::theme::{Palette, Resolved};
use crate::topbar::Language;
use items::{Glyph, Hit, Item, ListKey, Page, Run, Topic};

actions!(command_palette, [SelectUp, SelectDown, SelectFirst, SelectLast, Dismiss]);

const CONTEXT: &str = "CommandPalette";
/// 停止输入这么久才去搜（网页一样）。
const SEARCH_DEBOUNCE: Duration = Duration::from_millis(200);

/// 面板里的上下键、Home、End、Esc 归列表，不归输入框（网页在面板上拦下这些键）。
pub fn key_bindings() -> Vec<KeyBinding> {
    let context = Some("CommandPalette > Input");
    vec![
        KeyBinding::new("up", SelectUp, context),
        KeyBinding::new("down", SelectDown, context),
        KeyBinding::new("home", SelectFirst, context),
        KeyBinding::new("end", SelectLast, context),
        KeyBinding::new("escape", Dismiss, context),
    ]
}

pub enum PaletteEvent {
    Run(Run),
    Dismiss,
}

pub struct CommandPalette {
    input: Entity<InputState>,
    query: String,
    hits: Vec<Hit>,
    pages: Vec<Page>,
    topics: Vec<Topic>,
    active: Option<String>,
    language: Language,
    colors: Palette,
    theme: Resolved,
    endpoint: Option<DaemonEndpoint>,
    search: Option<Task<()>>,
    page_search: Option<Task<()>>,
    scroll: ScrollHandle,
    _subscription: Subscription,
}

impl EventEmitter<PaletteEvent> for CommandPalette {}

impl CommandPalette {
    pub fn new(colors: Palette, theme: Resolved, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx));
        let subscription = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, _, cx| match event {
            InputEvent::Change => this.on_query(cx),
            InputEvent::PressEnter { .. } => this.confirm(cx),
            _ => {}
        });
        Self {
            input,
            query: String::new(),
            hits: Vec::new(),
            pages: Vec::new(),
            topics: Vec::new(),
            active: None,
            language: Language::Zh,
            colors,
            theme,
            endpoint: None,
            search: None,
            page_search: None,
            scroll: ScrollHandle::new(),
            _subscription: subscription,
        }
    }

    /// 打开：上次的词还在就全选（直接输入就是换词），再读一遍最近话题。
    pub fn open(
        &mut self,
        endpoint: Option<DaemonEndpoint>,
        language: Language,
        colors: Palette,
        theme: Resolved,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.endpoint = endpoint;
        self.language = language;
        self.colors = colors;
        self.theme = theme;
        self.active = None;
        self.scroll.scroll_to_item(0);
        let placeholder = items::texts(language).placeholder;
        self.input.update(cx, |input, cx| {
            input.set_placeholder(placeholder, window, cx);
            input.focus(window, cx);
            input.select_all(window, cx);
        });
        self.load_topics(cx);
        cx.notify();
    }

    pub fn set_colors(&mut self, colors: Palette, theme: Resolved, cx: &mut Context<Self>) {
        self.colors = colors;
        self.theme = theme;
        cx.notify();
    }

    fn client(&self) -> Option<LoopbackClient> {
        self.endpoint.as_ref().map(|endpoint| LoopbackClient::new(endpoint.port, &endpoint.token))
    }

    fn load_topics(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.client() else { return };
        let read = cx.background_executor().spawn(async move { client.get_json("/api/topics").ok() });
        cx.spawn(async move |this, cx| {
            let Some(body) = read.await else { return };
            let _ = this.update(cx, |this, cx| {
                this.topics = items::parse_topics(&body);
                this.reveal_selection();
                cx.notify();
            });
        })
        .detach();
    }

    fn on_query(&mut self, cx: &mut Context<Self>) {
        let query = self.input.read(cx).value().to_string();
        if query == self.query {
            return;
        }
        self.query = query;
        self.active = None;
        self.scroll.scroll_to_item(0);
        self.search = None;
        self.page_search = None;
        self.hits.clear();
        self.pages.clear();
        cx.notify();
        let Some(text) = items::search_query(&self.query).map(str::to_string) else {
            return;
        };
        let Some(client) = self.client() else { return };
        let encoded = items::encode_component(&text);
        let path = format!("/api/search?q={encoded}&limit={}", items::SEARCH_LIMIT);
        let page_path = format!("/api/notion/search?q={encoded}&limit={}", items::GROUP_LIMIT);
        let page_client = self.client();
        // 知识库和会话分开搜，谁先回来先显示。
        self.page_search = page_client.map(|client| {
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(SEARCH_DEBOUNCE).await;
                let read = cx.background_executor().spawn(async move { client.get_json(&page_path).ok() });
                let body = read.await;
                let _ = this.update(cx, |this, cx| {
                    // 没接知识库时这个接口会报错，那一组不出现就行。
                    this.pages = body.as_ref().map(items::parse_pages).unwrap_or_default();
                    this.reveal_selection();
                    cx.notify();
                });
            })
        });
        self.search = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SEARCH_DEBOUNCE).await;
            let read = cx.background_executor().spawn(async move { client.get_json(&path).ok() });
            let body = read.await;
            let _ = this.update(cx, |this, cx| {
                // 搜不到（或出错）就清空命中，和网页一样。
                this.hits = body.as_ref().map(items::parse_hits).unwrap_or_default();
                this.reveal_selection();
                cx.notify();
            });
        }));
    }

    fn items(&self) -> Vec<Item> {
        let language = self.language;
        let now = crate::app::now_ms();
        items::items(&self.query, &self.hits, &self.pages, &self.topics, language, &|iso| {
            items::format_relative(iso, language, now, &items::local_parts)
        })
    }

    fn reveal_selection(&self) {
        if self.active.is_some() {
            self.scroll.scroll_to_item(items::active_index(&self.items(), self.active.as_deref()));
        }
    }

    fn move_active(&mut self, key: ListKey, cx: &mut Context<Self>) {
        let list = self.items();
        let current = items::active_index(&list, self.active.as_deref());
        let index = items::next_index(current, list.len(), key);
        self.active = list.get(index).map(|item| item.id.clone());
        self.scroll.scroll_to_item(index);
        cx.notify();
    }

    fn confirm(&mut self, cx: &mut Context<Self>) {
        let list = self.items();
        let index = items::active_index(&list, self.active.as_deref());
        if let Some(item) = list.into_iter().nth(index) {
            cx.emit(PaletteEvent::Run(item.run));
        }
    }
}

fn color(value: u32) -> Rgba {
    rgba(value)
}

/// 遮罩色和弹框阴影随主题（`tokens.css` 的 `--scrim`、`--shadow-pop`）。
fn scrim(colors: Palette) -> Hsla {
    rgba(colors.scrim).into()
}

fn shadow_pop(theme: Resolved, colors: Palette) -> BoxShadow {
    let (offset, blur): (f32, f32) = if theme.is_dark() { (16.0, 42.0) } else { (14.0, 36.0) };
    BoxShadow {
        color: rgba(colors.shadow_pop).into(),
        offset: point(px(0.0), px(offset)),
        blur_radius: px(blur),
        spread_radius: px(0.0),
        inset: false,
    }
}

/// 来源图标块的底色和线稿色（`tokens.css` 的 `--tile-*`、`--tile-*-ink`）。
pub(crate) fn tile_colors(source: &str, theme: Resolved, colors: Palette) -> (u32, u32) {
    let index = match source {
        "claude-code" => 0,
        "codex" => 1,
        "grok-build" => 2,
        "cursor" => 3,
        "gemini-cli" => 4,
        _ => return (colors.text_2, colors.text_2),
    };
    let table: [[(u32, u32); 5]; 7] = [
        // Light
        [(0xd97757, 0xc2410c), (0x0d9488, 0x0f766e), (0x27272a, 0x18181b), (0x2563eb, 0x1d4ed8), (0x5046e5, 0x4338ca)],
        // Dopamine
        [(0xff7a45, 0xb44516), (0x1fbf8f, 0x0c7154), (0x4a3854, 0x4a3854), (0x4c6fff, 0x2f4fd6), (0x9b6bf2, 0x6a3fcc)],
        // Dark
        [(0xd97757, 0xd97757), (0x2dd4bf, 0x2dd4bf), (0xe4e4e7, 0xe4e4e7), (0x60a5fa, 0x60a5fa), (0x8b84f5, 0x8b84f5)],
        // Aurora
        [(0xfb923c, 0xfb923c), (0x2dd4bf, 0x2dd4bf), (0xdbeafe, 0xdbeafe), (0x38bdf8, 0x38bdf8), (0x818cf8, 0x818cf8)],
        // Obsidian
        [(0xe58e5c, 0xe58e5c), (0x4ec9b0, 0x4ec9b0), (0xede5d8, 0xede5d8), (0x73aef2, 0x73aef2), (0xe8b04b, 0xe8b04b)],
        // Celadon
        [(0xc96846, 0xa34727), (0x0f766e, 0x0b5c56), (0x283b35, 0x1b2b26), (0x21689c, 0x17507a), (0x4c5fd5, 0x3949b0)],
        // Sandstone
        [(0xc95834, 0x9e3d1e), (0x1d7a6c, 0x145e53), (0x382d24, 0x261e18), (0x2a5f8f, 0x1d4970), (0x6b4fa8, 0x533a8a)],
    ];
    let row = match theme {
        Resolved::Light => 0,
        Resolved::Dopamine => 1,
        Resolved::Dark => 2,
        Resolved::Aurora => 3,
        Resolved::Obsidian => 4,
        Resolved::Celadon => 5,
        Resolved::Sandstone => 6,
        Resolved::Atelier(_) => usize::from(theme.is_dark()),
    };
    let (tile, ink) = table[row][index];
    (tile << 8 | 0xff, ink << 8 | 0xff)
}

fn with_alpha(value: u32, alpha: f32) -> u32 {
    (value & 0xffffff00) | ((alpha * 255.0).round() as u32).min(255)
}

fn source_tile(source: &str, theme: Resolved, colors: Palette) -> Div {
    let (tile, ink) = tile_colors(source, theme, colors);
    // 浅色系底色 12%，深色系 14%；描边 22%（`tile.css`）。
    let fill = if theme.is_dark() { 0.14 } else { 0.12 };
    let block = div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(24.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(color(with_alpha(tile, 0.22)))
        .bg(color(with_alpha(tile, fill)))
        .text_color(color(ink));
    match assets::source(source) {
        Some(path) => block.child(svg().path(path).size(px(12.0)).text_color(color(ink))),
        None => {
            let letter = source.trim().chars().next().map(|ch| ch.to_uppercase().to_string()).unwrap_or("·".into());
            block.child(div().text_size(px(11.0)).font_weight(FontWeight::SEMIBOLD).child(letter))
        }
    }
}

fn kbd(text: &'static str, colors: Palette) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .h(px(18.0))
        .px(px(5.0))
        .border_1()
        .border_color(color(colors.border_strong))
        .rounded(px(4.0))
        .bg(color(colors.surface_2))
        .text_color(color(colors.text_2))
        .font_family("Menlo")
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .child(text)
}

/// 标题里和查询相同的那一段加底色（网页 `<mark>`）。
fn highlighted(text: &str, query: &str, colors: Palette) -> StyledText {
    let styled = StyledText::new(text.to_string());
    match items::highlight(text, query) {
        Some(range) => styled.with_highlights([(
            range,
            HighlightStyle { color: Some(color(colors.accent).into()), font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() },
        )]),
        None => styled,
    }
}

impl Render for CommandPalette {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let colors = self.colors;
        let texts = items::texts(self.language);
        let list = self.items();
        let selected = items::active_index(&list, self.active.as_deref());
        let viewport = window.viewport_size();
        let width = (f32::from(viewport.width) - 32.0).min(600.0);
        let body_max = (f32::from(viewport.height) * 0.7).min(520.0);

        let has_value = !self.query.is_empty();
        let search = div()
            .flex_none()
            .border_b_1()
            .border_color(color(colors.border))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .h(px(54.0))
                    .pl(px(18.0)).pr(px(10.0))
                    .bg(color(colors.surface))
                    .child(svg().path(assets::icon("search")).size(px(19.0)).flex_none().text_color(color(colors.accent)))
                    .child(
                        div().flex_1().min_w_0().ml(px(6.0)).child(
                            Input::new(&self.input).appearance(false).text_size(px(15.0)).text_color(color(colors.text)),
                        ),
                    )
                    .when(has_value, |field| {
                        field.child(
                            div()
                                .id("palette-clear")
                                .flex_none()
                                .flex()
                                .items_center()
                                .justify_center()
                                .size(px(28.0))
                                .mr(px(2.0))
                                .rounded(px(8.0))
                                .cursor_pointer()
                                .hover(|button| button.bg(color(colors.hover)))
                                .child(svg().path(assets::icon("x")).size(px(16.0)).text_color(color(colors.text_2)))
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.input.update(cx, |input, cx| {
                                        input.set_value("", window, cx);
                                        input.focus(window, cx);
                                    });
                                })),
                        )
                    }),
            );

        let mut rows = div()
            .id("palette-list")
            .min_h_0()
            .flex()
            .flex_col()
            .p(px(8.0))
            .overflow_y_scroll()
            .track_scroll(&self.scroll);
        if list.is_empty() {
            rows = rows.child(
                div().px(px(16.0)).py(px(24.0)).text_center().text_color(color(colors.text_2)).child(texts.empty),
            );
        }
        let mut last_group = "";
        for (index, item) in list.iter().enumerate() {
            // 第一行"查看全部会话"的分组名是空的，不画标题。
            let header = (item.group != last_group).then_some(item.group);
            last_group = item.group;
            let active = index == selected;
            let id = item.id.clone();
            let run = item.run.clone();
            let glyph: AnyElement = match &item.glyph {
                Glyph::Icon(name) => assets::render_icon(name, 16.0, if active { colors.accent } else { colors.text_2 }),
                Glyph::Source(source) => source_tile(source, self.theme, colors).into_any_element(),
            };
            let mut copy = div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_ellipsis()
                        .text_size(px(13.0))
                        .font_weight(FontWeight::MEDIUM)
                        .child(highlighted(&item.title, &self.query, colors)),
                );
            if let Some(hint) = &item.hint {
                copy = copy.child(
                    div()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_ellipsis()
                        .text_size(px(11.0))
                        .text_color(color(colors.text_2))
                        .child(highlighted(hint, &self.query, colors)),
                );
            }
            let row = div()
                .id(("palette-item", index))
                .relative()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(12.0))
                .min_h(px(38.0))
                .px(px(12.0))
                .py(px(6.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_color(color(colors.text))
                .when(active, |row| {
                    row.bg(color(colors.accent_soft)).child(
                        div()
                            .absolute()
                            .left(px(0.0))
                            .top(px(6.0))
                            .bottom(px(6.0))
                            .w(px(2.5))
                            .rounded(px(2.0))
                            .bg(color(colors.accent)),
                    )
                })
                .on_mouse_move(cx.listener(move |this, _, _, cx| {
                    if this.active.as_ref() != Some(&id) {
                        this.active = Some(id.clone());
                        cx.notify();
                    }
                }))
                .on_click(cx.listener(move |_, _, _, cx| cx.emit(PaletteEvent::Run(run.clone()))))
                .child(glyph)
                .child(copy)
                .when_some(item.aside.clone(), |row, aside| {
                    row.child(div().flex_none().text_size(px(11.0)).text_color(color(colors.text_2)).child(aside))
                });
            // 分组标题和条目放在同一个子元素里，列表第 N 个子元素就是第 N 条，滚动定位才对得上。
            rows = rows.child(
                div()
                    .flex_none()
                    .when_some(header, |wrap, header| {
                        wrap.child(
                            div()
                                .mx(px(8.0))
                                .mt(px(8.0))
                                .mb(px(4.0))
                                .text_size(px(11.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(color(colors.text_3))
                                .child(header),
                        )
                    })
                    .child(row),
            );
        }

        let foot = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .px(px(16.0))
            .py(px(8.0))
            .border_t_1()
            .border_color(color(colors.border))
            .bg(color(colors.surface_2))
            .text_size(px(11.0))
            .text_color(color(colors.text_2))
            .child(div().flex().items_center().gap(px(4.0)).child(kbd("↑↓", colors)).child(texts.select))
            .child(div().flex().items_center().gap(px(4.0)).child(kbd("↵", colors)).child(texts.open))
            .child(div().flex().items_center().gap(px(4.0)).child(kbd("esc", colors)).child(texts.close));

        let dialog = div()
            .id("palette-dialog")
            .w(px(width))
            .flex()
            .flex_col()
            .rounded(px(16.0))
            .border_1()
            .border_color(color(colors.border_strong))
            .bg(color(colors.surface))
            .text_color(color(colors.text))
            .text_size(px(12.0))
            .shadow(vec![shadow_pop(self.theme, colors)])
            .overflow_hidden()
            // 点在弹框里不算点遮罩。
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(div().flex().flex_col().max_h(px(body_max)).overflow_hidden().child(search).child(rows))
            .child(foot);

        div()
            .id("palette-scrim")
            .key_context(CONTEXT)
            .on_action(cx.listener(|this, _: &SelectUp, _, cx| this.move_active(ListKey::Up, cx)))
            .on_action(cx.listener(|this, _: &SelectDown, _, cx| this.move_active(ListKey::Down, cx)))
            .on_action(cx.listener(|this, _: &SelectFirst, _, cx| this.move_active(ListKey::Home, cx)))
            .on_action(cx.listener(|this, _: &SelectLast, _, cx| this.move_active(ListKey::End, cx)))
            .on_action(cx.listener(|_, _: &Dismiss, _, cx| cx.emit(PaletteEvent::Dismiss)))
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .flex_col()
            .items_center()
            .pt(viewport.height * 0.12)
            .px(px(16.0))
            .bg(scrim(colors))
            .on_mouse_down(MouseButton::Left, cx.listener(|_, _, _, cx| cx.emit(PaletteEvent::Dismiss)))
            .child(dialog)
    }
}

#[cfg(test)]
mod tests {
    use super::{tile_colors, with_alpha};
    use crate::theme::{palette, Resolved};

    #[test]
    fn tiles_use_the_theme_colours() {
        let colors = palette(Resolved::Light);
        assert_eq!(tile_colors("codex", Resolved::Light, colors), (0x0d9488ff, 0x0f766eff));
        assert_eq!(tile_colors("codex", Resolved::Dark, colors), (0x2dd4bfff, 0x2dd4bfff));
        assert_eq!(tile_colors("someone", Resolved::Light, colors), (colors.text_2, colors.text_2));
        assert_eq!(with_alpha(0xd97757ff, 0.22), 0xd9775738);
    }
}
