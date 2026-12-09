//! Markdown 块的画法：数字分身文档和话题页共用（解析在 `markdown.rs`）。

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::deck::ui::{color, icon};
use crate::markdown::{self, Align, Block, InlineKind};
use crate::theme::Palette;

/// 行内标记变成一段富文本；有链接时可以点开。
pub fn inline_text(p: Palette, id: String, text: &str, size: f32, line_height: f32, base: u32, bold: bool) -> AnyElement {
    let mut plain = String::new();
    let mut highlights: Vec<(std::ops::Range<usize>, HighlightStyle)> = Vec::new();
    let mut links: Vec<(std::ops::Range<usize>, String)> = Vec::new();
    for node in markdown::parse_inline(text) {
        let start = plain.len();
        plain.push_str(&node.text);
        let range = start..plain.len();
        if range.is_empty() {
            continue;
        }
        match node.kind {
            InlineKind::Text => {}
            InlineKind::Strong => highlights.push((range, HighlightStyle { font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() })),
            InlineKind::Em => highlights.push((range, HighlightStyle { font_style: Some(FontStyle::Italic), ..Default::default() })),
            InlineKind::Code => highlights.push((range, HighlightStyle { background_color: Some(color(p.surface_2).into()), color: Some(color(p.text).into()), ..Default::default() })),
            InlineKind::Link => {
                highlights.push((range.clone(), HighlightStyle { color: Some(color(p.accent).into()), underline: Some(UnderlineStyle { thickness: px(1.0), color: Some(color(p.accent).into()), wavy: false }), ..Default::default() }));
                if let Some(href) = node.href {
                    links.push((range, href));
                }
            }
        }
    }
    let styled = StyledText::new(plain).with_highlights(highlights);
    let holder = div().text_size(px(size)).line_height(px(line_height)).text_color(color(base)).when(bold, |holder| holder.font_weight(FontWeight::SEMIBOLD)).min_w_0();
    if links.is_empty() {
        return holder.child(styled).into_any_element();
    }
    let ranges = links.iter().map(|(range, _)| range.clone()).collect();
    let hrefs: Vec<String> = links.into_iter().map(|(_, href)| href).collect();
    holder.child(InteractiveText::new(SharedString::from(id), styled).on_click(ranges, move |index, _, cx| cx.open_url(&hrefs[index]))).into_any_element()
}

pub fn prose_block(p: Palette, prefix: &str, index: usize, block: &Block, previous: Option<&Block>) -> AnyElement {
    let id = |name: &str| format!("{prefix}-{name}-{index}");
    match block {
        Block::Heading { level, text, .. } => {
            let (size, line, top, bottom) = match level {
                1 => (21.0, 26.25, 0.0, 8.0),
                2 => (16.0, 21.6, if matches!(previous, Some(Block::Heading { level: 1, .. })) { 16.0 } else { 28.0 }, 8.0),
                _ => (13.0, 18.2, 20.0, 8.0),
            };
            let top = if previous.is_none() { 0.0 } else { top };
            div().mt(px(top)).mb(px(bottom)).child(inline_text(p, id("h"), text, size, line, p.text, true)).into_any_element()
        }
        Block::Paragraph { text, meta } => {
            if *meta {
                div().mb(px(20.0)).child(inline_text(p, id("p"), text, 11.0, 16.0, p.text_2, false)).into_any_element()
            } else {
                div().mb(px(12.0)).child(inline_text(p, id("p"), text, 13.0, 22.75, p.text, false)).into_any_element()
            }
        }
        Block::List { ordered, items, checks } => {
            let mut list = div().flex().flex_col().gap(px(6.0)).mb(px(12.0));
            for (at, item) in items.iter().enumerate() {
                let marker: AnyElement = match checks {
                    Some(checks) => {
                        let checked = checks.get(at).copied().unwrap_or(false);
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .mt(px(3.0))
                            .size(px(13.0))
                            .rounded(px(6.0))
                            .border_1()
                            .border_color(color(if checked { p.accent } else { p.border_strong }))
                            .when(checked, |box_| box_.bg(color(p.accent_soft)).child(icon("check", 12.0, p.accent)))
                            .into_any_element()
                    }
                    None => div().flex_none().w(px(20.0)).text_size(px(13.0)).line_height(px(20.0)).text_color(color(p.text_3)).child(if *ordered { format!("{}.", at + 1) } else { "•".to_string() }).into_any_element(),
                };
                list = list.child(div().flex().flex_row().items_start().gap(px(if checks.is_some() { 8.0 } else { 0.0 })).child(marker).child(div().flex_1().min_w_0().child(inline_text(p, format!("{prefix}-li-{index}-{at}"), item, 13.0, 20.15, p.text, false))));
            }
            list.into_any_element()
        }
        Block::Quote { text } => {
            let mut quote = div().flex().flex_col().gap(px(8.0)).my(px(16.0)).py(px(4.0)).pl(px(16.0)).border_l_2().border_color(color(p.border_strong));
            for (at, line) in text.split('\n').enumerate() {
                quote = quote.child(inline_text(p, format!("{prefix}-q-{index}-{at}"), line, 13.0, 22.75, p.text_2, false));
            }
            quote.into_any_element()
        }
        Block::Code { text, lang } => {
            let mut code = div().flex().flex_col().gap(px(8.0)).mb(px(16.0)).px(px(16.0)).py(px(12.0)).rounded(px(10.0)).border_1().border_color(color(p.border)).bg(color(p.surface_2));
            if let Some(lang) = lang {
                code = code.child(div().text_size(px(10.0)).line_height(px(13.0)).text_color(color(p.text_3)).child(lang.clone()));
            }
            code.child(div().id(SharedString::from(id("code"))).overflow_x_scroll().font_family("Menlo").text_size(px(11.0)).line_height(px(17.0)).whitespace_nowrap().child(text.clone())).into_any_element()
        }
        Block::Table { header, rows, align } => {
            let cell = |at: usize, content: &str, head: bool, last: bool, key: String| {
                let alignment = align.get(at).copied().unwrap_or(Align::Left);
                let mut cell = div().flex_1().min_w(px(40.0)).px(px(12.0)).py(px(8.0)).when(!last, |cell| cell.border_r_1().border_color(color(p.border))).when(head, |cell| cell.bg(color(p.surface_2)));
                cell = match alignment {
                    Align::Left => cell,
                    Align::Center => cell.flex().justify_center(),
                    Align::Right => cell.flex().justify_end(),
                };
                cell.child(inline_text(p, key, content, 11.0, 17.05, p.text, head))
            };
            let columns = header.len();
            let mut table = div().flex().flex_col().my(px(16.0)).border_1().border_color(color(p.border));
            let head = div().flex().flex_row().children(header.iter().enumerate().map(|(at, content)| cell(at, content, true, at + 1 == columns, format!("{prefix}-th-{index}-{at}"))));
            table = table.child(head);
            for (row_at, row) in rows.iter().enumerate() {
                let line = div().flex().flex_row().border_t_1().border_color(color(p.border)).children(row.iter().enumerate().map(|(at, content)| cell(at, content, false, at + 1 == columns.max(row.len()), format!("{prefix}-td-{index}-{row_at}-{at}"))));
                table = table.child(line);
            }
            table.into_any_element()
        }
        Block::Rule => div().my(px(24.0)).h(px(1.0)).bg(color(p.border)).into_any_element(),
    }
}

