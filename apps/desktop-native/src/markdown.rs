//! 数字分身文档用的 Markdown 解析（网页 `apps/web/src/lib/markdown.ts` 的移植）：
//! 块级解析、行内解析、标题锚点、「A · B」章节按前缀聚合、目录。只做解析，画面在各页面里。

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InlineKind {
    Text,
    Strong,
    Em,
    Code,
    Link,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InlineNode {
    pub kind: InlineKind,
    pub text: String,
    pub href: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Center,
    Right,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Block {
    Heading { level: u8, text: String, id: String },
    Paragraph { text: String, meta: bool },
    List { ordered: bool, items: Vec<String>, checks: Option<Vec<bool>> },
    Quote { text: String },
    Code { text: String, lang: Option<String> },
    Table { header: Vec<String>, rows: Vec<Vec<String>>, align: Vec<Align> },
    Rule,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TocItem {
    pub id: String,
    pub level: u8,
    pub text: String,
    /// 「A · B」聚合出的虚拟父项：没有自己的锚点，点击跳到组内第一条。
    pub virtual_item: bool,
}

/// 只放行 http(s) 和 mailto；协议不分大小写，带控制字符的一律拒绝（`isSafeHref`）。
pub fn is_safe_href(href: &str) -> bool {
    let trimmed = href.trim();
    if trimmed.is_empty() || trimmed.chars().any(|ch| ch <= '\u{1f}' || ch == '\u{7f}') {
        return false;
    }
    let lower = trimmed.to_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 去掉行内标记，只留文字（`plainInline`）：链接留文字，`*`、`_`、反引号去掉，空白压成一个空格。
pub fn plain_inline(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut stripped = String::new();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '[' {
            if let Some(close) = chars[index + 1..].iter().position(|&ch| ch == ']').map(|at| at + index + 1) {
                if close > index + 1 && chars.get(close + 1) == Some(&'(') {
                    if let Some(end) = chars[close + 2..].iter().position(|&ch| ch == ')').map(|at| at + close + 2) {
                        stripped.extend(&chars[index + 1..close]);
                        index = end + 1;
                        continue;
                    }
                }
            }
        }
        stripped.push(chars[index]);
        index += 1;
    }
    let cleaned: String = stripped.chars().filter(|ch| !matches!(ch, '*' | '_' | '`')).collect();
    collapse_spaces(&cleaned)
}

/// 标题锚点：小写，非字母数字的连续字符换成 `-`，首尾的 `-` 去掉，空了就是 `section`（`slugify`）。
pub fn slugify(text: &str) -> String {
    let lower = plain_inline(text).to_lowercase();
    let mut slug = String::new();
    let mut pending_dash = false;
    for ch in lower.chars() {
        if ch.is_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(ch);
        } else {
            pending_dash = true;
        }
    }
    if slug.is_empty() { "section".to_string() } else { slug }
}

fn heading_id(text: &str, seen: &mut std::collections::HashMap<String, usize>) -> String {
    let base = slugify(text);
    let count = seen.entry(base.clone()).and_modify(|count| *count += 1).or_insert(1);
    if *count == 1 { base } else { format!("{base}-{count}") }
}

/// 「A · B」的前缀 A（最长 40 个字符，取最短的能匹配的那个）；没有「·」分隔返回 `None`。
fn prefix_of(text: &str) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    for take in 1..=40.min(chars.len()) {
        let mut at = take;
        while chars.get(at).is_some_and(|ch| ch.is_whitespace()) {
            at += 1;
        }
        if chars.get(at) != Some(&'·') {
            continue;
        }
        at += 1;
        while chars.get(at).is_some_and(|ch| ch.is_whitespace()) {
            at += 1;
        }
        if chars.get(at).is_some_and(|ch| !ch.is_whitespace()) {
            let prefix: String = chars[..take].iter().collect();
            let prefix = prefix.trim().to_string();
            return if prefix.is_empty() { None } else { Some(prefix) };
        }
    }
    None
}

fn strip_leading_symbols(text: &str) -> String {
    text.trim_start_matches(|ch: char| !ch.is_alphanumeric()).trim().to_string()
}

fn skip_chars(text: &str, count: usize) -> String {
    text.chars().skip(count).collect()
}

/// 正文聚合：连续的「## A · B」章节（连续不少于 2 条）收拢成「## A」项目标题加「### B」子标题，锚点和内容顺序不变。
pub fn group_sections_by_prefix(blocks: &[Block]) -> Vec<Block> {
    struct Section {
        heading: Block,
        sub: Option<Block>,
        body: Vec<Block>,
    }
    struct Run {
        prefix: String,
        sections: Vec<Section>,
    }
    fn flush(run: &mut Option<Run>, out: &mut Vec<Block>) {
        let Some(run) = run.take() else { return };
        let grouped = run.sections.len() >= 2;
        for (index, section) in run.sections.into_iter().enumerate() {
            if grouped {
                if index == 0 {
                    if let Block::Heading { level, id, .. } = &section.heading {
                        out.push(Block::Heading { level: *level, text: run.prefix.clone(), id: id.clone() });
                    }
                }
                if let Some(sub) = section.sub {
                    out.push(sub);
                }
            } else {
                out.push(section.heading);
            }
            out.extend(section.body);
        }
    }
    let mut out = Vec::new();
    let mut run: Option<Run> = None;
    for block in blocks {
        if let Block::Heading { level: 2, text, id } = block {
            if let Some(prefix) = prefix_of(&plain_inline(text)) {
                let same = run.as_ref().is_some_and(|run| run.prefix == prefix);
                if !same {
                    flush(&mut run, &mut out);
                }
                let sub_text = strip_leading_symbols(&skip_chars(text, prefix.chars().count()));
                let sub = (!sub_text.is_empty()).then(|| Block::Heading { level: 3, text: sub_text, id: if same { id.clone() } else { format!("{id}-sub") } });
                let current = run.get_or_insert_with(|| Run { prefix: prefix.clone(), sections: Vec::new() });
                current.sections.push(Section { heading: block.clone(), sub, body: Vec::new() });
                continue;
            }
        }
        if matches!(block, Block::Heading { .. }) {
            flush(&mut run, &mut out);
            out.push(block.clone());
            continue;
        }
        match run.as_mut().and_then(|run| run.sections.last_mut()) {
            Some(section) => section.body.push(block.clone()),
            None => out.push(block.clone()),
        }
    }
    flush(&mut run, &mut out);
    out
}

/// 数字分身文档的统一解析入口：正文按项目前缀聚合，目录和渲染共用（`parsePortraitMarkdown`）。
pub fn parse_portrait_markdown(source: &str) -> Vec<Block> {
    group_sections_by_prefix(&parse_markdown(source))
}

/// 目录：标题列表，「项目 · 小节」按项目归组（前缀出现两次以上时前缀成为虚拟父项）。
pub fn extract_toc(blocks: &[Block]) -> Vec<TocItem> {
    let items: Vec<TocItem> = blocks
        .iter()
        .filter_map(|block| match block {
            Block::Heading { level, text, id } => Some(TocItem { id: id.clone(), level: *level, text: plain_inline(text), virtual_item: false }),
            _ => None,
        })
        .collect();
    group_toc_by_prefix(&items)
}

fn group_toc_by_prefix(items: &[TocItem]) -> Vec<TocItem> {
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for item in items {
        if let Some(prefix) = prefix_of(&item.text) {
            *counts.entry(prefix).or_insert(0) += 1;
        }
    }
    let mut out = Vec::new();
    let mut emitted = std::collections::HashSet::new();
    for item in items {
        let Some(prefix) = prefix_of(&item.text).filter(|prefix| counts.get(prefix).copied().unwrap_or(0) >= 2) else {
            out.push(item.clone());
            continue;
        };
        if emitted.insert(prefix.clone()) {
            out.push(TocItem { id: item.id.clone(), level: item.level, text: prefix.clone(), virtual_item: true });
        }
        let rest = strip_leading_symbols(&skip_chars(&item.text, prefix.chars().count()));
        out.push(TocItem { id: item.id.clone(), level: if item.level == 3 { 3 } else { item.level + 1 }, text: if rest.is_empty() { item.text.clone() } else { rest }, virtual_item: false });
    }
    out
}

/// 目录至少两项才显示（`shouldShowToc`）。
pub fn should_show_toc(items: &[TocItem]) -> bool {
    items.len() >= 2
}

/// 行内标记：`**粗体**`、`` `代码` ``、`[文字](链接)`（只认安全链接）、`*斜体*`（`parseInline`）。
pub fn parse_inline(input: &str) -> Vec<InlineNode> {
    let chars: Vec<char> = input.chars().collect();
    let find = |needle: &[char], from: usize| -> Option<usize> {
        if from > chars.len() || needle.is_empty() {
            return None;
        }
        (from..=chars.len().saturating_sub(needle.len())).find(|&at| chars[at..at + needle.len()] == *needle)
    };
    let text_of = |from: usize, to: usize| chars[from..to].iter().collect::<String>();
    let mut nodes = Vec::new();
    let mut buffer = String::new();
    let mut index = 0;
    fn flush(buffer: &mut String, nodes: &mut Vec<InlineNode>) {
        if !buffer.is_empty() {
            nodes.push(InlineNode { kind: InlineKind::Text, text: std::mem::take(buffer), href: None });
        }
    }
    while index < chars.len() {
        if chars[index] == '*' && chars.get(index + 1) == Some(&'*') {
            if let Some(end) = find(&['*', '*'], index + 2).filter(|&end| end > index + 2) {
                flush(&mut buffer, &mut nodes);
                nodes.push(InlineNode { kind: InlineKind::Strong, text: text_of(index + 2, end), href: None });
                index = end + 2;
                continue;
            }
        }
        let current = chars[index];
        if current == '`' {
            if let Some(end) = find(&['`'], index + 1) {
                flush(&mut buffer, &mut nodes);
                nodes.push(InlineNode { kind: InlineKind::Code, text: text_of(index + 1, end), href: None });
                index = end + 1;
                continue;
            }
        }
        if current == '[' {
            if let Some(close) = find(&[']'], index + 1) {
                if chars.get(close + 1) == Some(&'(') {
                    if let Some(end) = find(&[')'], close + 2) {
                        let href = text_of(close + 2, end).trim().to_string();
                        if is_safe_href(&href) {
                            flush(&mut buffer, &mut nodes);
                            nodes.push(InlineNode { kind: InlineKind::Link, text: text_of(index + 1, close), href: Some(href) });
                            index = end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        if current == '*' && chars.get(index + 1) != Some(&'*') {
            if let Some(end) = find(&['*'], index + 1).filter(|&end| end > index + 1) {
                flush(&mut buffer, &mut nodes);
                nodes.push(InlineNode { kind: InlineKind::Em, text: text_of(index + 1, end), href: None });
                index = end + 1;
                continue;
            }
        }
        buffer.push(current);
        index += 1;
    }
    flush(&mut buffer, &mut nodes);
    nodes
}

fn is_divider(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.contains('-') {
        return false;
    }
    let inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    let cell_ok = |cell: &str| {
        let cell = cell.trim();
        let cell = cell.strip_prefix(':').unwrap_or(cell);
        let cell = cell.strip_suffix(':').unwrap_or(cell);
        cell.len() >= 3 && cell.chars().all(|ch| ch == '-')
    };
    inner.split('|').all(cell_ok)
}

fn is_table_start(lines: &[&str], index: usize) -> bool {
    let line = lines.get(index).copied().unwrap_or("");
    let next = lines.get(index + 1).copied().unwrap_or("");
    line.contains('|') && next.contains('|') && is_divider(next)
}

fn split_cells(line: &str) -> Vec<String> {
    let text = line.trim();
    let text = text.strip_prefix('|').unwrap_or(text);
    let text = text.strip_suffix('|').unwrap_or(text);
    text.split('|').map(|cell| cell.trim().to_string()).collect()
}

fn cell_align(cell: &str) -> Align {
    let cell = cell.trim();
    match (cell.starts_with(':'), cell.ends_with(':')) {
        (true, true) => Align::Center,
        (_, true) => Align::Right,
        _ => Align::Left,
    }
}

fn is_rule(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.chars().count() >= 3 && (trimmed.chars().all(|ch| ch == '-') || trimmed.chars().all(|ch| ch == '*'))
}

/// `^(#{1,3})\s+(.+)$`：返回级别和标题文字。
fn heading_of(line: &str) -> Option<(u8, String)> {
    let marks = line.chars().take_while(|&ch| ch == '#').count();
    if !(1..=3).contains(&marks) {
        return None;
    }
    let rest = &line[marks..];
    let spaces = rest.len() - rest.trim_start().len();
    if spaces == 0 {
        return None;
    }
    let body = rest.trim_start();
    // 只剩空白时，`\s+` 要让出一个字符给 `.+`，至少得有 2 个空白。
    if body.is_empty() && rest.chars().count() < 2 {
        return None;
    }
    Some((marks as u8, body.trim().to_string()))
}

/// 以 `- [ ]` / `- [x]` 开头的任务行：返回是否勾选和文字。
fn task_of(line: &str) -> Option<(bool, String)> {
    let rest = line.trim_start().strip_prefix(['-', '*'])?;
    let spaced = rest.trim_start();
    if spaced.len() == rest.len() {
        return None;
    }
    let inner = spaced.strip_prefix('[')?;
    let mut chars = inner.chars();
    let mark = chars.next().filter(|ch| matches!(ch, ' ' | 'x' | 'X'))?;
    let after = chars.as_str().strip_prefix(']')?;
    Some((mark != ' ', after.trim_start().to_string()))
}

fn bullet_of(line: &str) -> Option<String> {
    let rest = line.trim_start().strip_prefix(['-', '*'])?;
    let spaced = rest.trim_start();
    (spaced.len() != rest.len()).then(|| spaced.to_string())
}

fn ordered_of(line: &str) -> Option<String> {
    let rest = line.trim_start();
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    let rest = rest[digits..].strip_prefix(['.', ')'])?;
    let spaced = rest.trim_start();
    (spaced.len() != rest.len()).then(|| spaced.to_string())
}

/// 块级解析（`parseMarkdown`）：代码块、分割线、标题（1～3 级）、表格、引用、任务、列表、段落。
pub fn parse_markdown(source: &str) -> Vec<Block> {
    let normalized = source.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut blocks: Vec<Block> = Vec::new();
    let mut seen = std::collections::HashMap::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if line.trim().is_empty() {
            index += 1;
            continue;
        }
        if let Some(raw_lang) = line.strip_prefix("```") {
            let raw_lang = raw_lang.trim();
            let lang = (!raw_lang.is_empty() && raw_lang.chars().count() <= 32 && raw_lang.chars().all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '+' | '-'))).then(|| raw_lang.to_string());
            index += 1;
            let mut body = Vec::new();
            while index < lines.len() && !lines[index].starts_with("```") {
                body.push(lines[index]);
                index += 1;
            }
            if index < lines.len() {
                index += 1;
            }
            blocks.push(Block::Code { text: body.join("\n"), lang });
            continue;
        }
        if is_rule(line) {
            blocks.push(Block::Rule);
            index += 1;
            continue;
        }
        if let Some((level, text)) = heading_of(line) {
            let id = heading_id(&text, &mut seen);
            blocks.push(Block::Heading { level, text, id });
            index += 1;
            continue;
        }
        if is_table_start(&lines, index) {
            let header = split_cells(line);
            let align = split_cells(lines[index + 1]).iter().map(|cell| cell_align(cell)).collect();
            index += 2;
            let mut rows = Vec::new();
            while index < lines.len() && lines[index].contains('|') && !lines[index].trim().is_empty() {
                rows.push(split_cells(lines[index]));
                index += 1;
            }
            blocks.push(Block::Table { header, rows, align });
            continue;
        }
        if line.starts_with('>') {
            let mut body = Vec::new();
            while index < lines.len() && lines[index].starts_with('>') {
                let rest = &lines[index][1..];
                body.push(rest.strip_prefix(|ch: char| ch.is_whitespace()).unwrap_or(rest).to_string());
                index += 1;
            }
            blocks.push(Block::Quote { text: body.join("\n") });
            continue;
        }
        if task_of(line).is_some() {
            let (mut items, mut checks) = (Vec::new(), Vec::new());
            while let Some((checked, text)) = lines.get(index).and_then(|line| task_of(line)) {
                checks.push(checked);
                items.push(text);
                index += 1;
            }
            blocks.push(Block::List { ordered: false, items, checks: Some(checks) });
            continue;
        }
        if bullet_of(line).is_some() {
            let mut items = Vec::new();
            while let Some(text) = lines.get(index).filter(|line| task_of(line).is_none()).and_then(|line| bullet_of(line)) {
                items.push(text);
                index += 1;
            }
            blocks.push(Block::List { ordered: false, items, checks: None });
            continue;
        }
        if ordered_of(line).is_some() {
            let mut items = Vec::new();
            while let Some(text) = lines.get(index).and_then(|line| ordered_of(line)) {
                items.push(text);
                index += 1;
            }
            blocks.push(Block::List { ordered: true, items, checks: None });
            continue;
        }
        let mut body = vec![line];
        index += 1;
        while index < lines.len() {
            let next = lines[index];
            if next.trim().is_empty() {
                break;
            }
            if next.starts_with("```") || next.starts_with('>') || heading_of(next).is_some() || is_table_start(&lines, index) || task_of(next).is_some() || bullet_of(next).is_some() || ordered_of(next).is_some() || is_rule(next) {
                break;
            }
            body.push(next);
            index += 1;
        }
        let text = body.join(" ");
        let meta = matches!(blocks.last(), Some(Block::Heading { level: 1, .. })) && is_version_line(&text) && text.chars().count() <= 160;
        blocks.push(Block::Paragraph { text, meta });
    }
    blocks
}

/// `^v\d`（不分大小写）：标题下面那行版本说明。
fn is_version_line(text: &str) -> bool {
    let mut chars = text.chars();
    matches!(chars.next(), Some('v' | 'V')) && chars.next().is_some_and(|ch| ch.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn heading(level: u8, text: &str, id: &str) -> Block {
        Block::Heading { level, text: text.into(), id: id.into() }
    }

    #[test]
    fn safe_links_only() {
        assert!(is_safe_href("https://a.b") && is_safe_href(" HTTP://a.b ") && is_safe_href("mailto:x@y.z"));
        assert!(!is_safe_href("javascript:alert(1)") && !is_safe_href("") && !is_safe_href("file:///etc/passwd"));
        assert!(!is_safe_href("https://a.b/\u{0}x") && !is_safe_href("data:text/html,x"));
    }

    #[test]
    fn inline_text_and_slugs() {
        assert_eq!(plain_inline("**粗** [链接](https://x.y) `代码` *斜*"), "粗 链接 代码 斜");
        assert_eq!(slugify("Hello, World!"), "hello-world");
        assert_eq!(slugify("ashare-ledger · 定位"), "ashare-ledger-定位");
        assert_eq!(slugify("***"), "section");
        let mut seen = std::collections::HashMap::new();
        assert_eq!((heading_id("A", &mut seen), heading_id("A", &mut seen), heading_id("a", &mut seen)), ("a".into(), "a-2".into(), "a-3".into()));
    }

    #[test]
    fn inline_nodes() {
        let nodes = parse_inline("前 **粗** `c` [x](https://a.b) *斜* [坏](javascript:1) 后");
        let kinds: Vec<_> = nodes.iter().map(|node| (&node.kind, node.text.as_str())).collect();
        assert_eq!(kinds[1], (&InlineKind::Strong, "粗"));
        assert_eq!(kinds[3], (&InlineKind::Code, "c"));
        assert_eq!(nodes[5].href.as_deref(), Some("https://a.b"));
        assert_eq!(kinds[7], (&InlineKind::Em, "斜"));
        assert!(nodes.iter().any(|node| node.kind == InlineKind::Text && node.text.contains("[坏](javascript:1)")));
        assert_eq!(parse_inline("a ** b").len(), 1);
        assert_eq!(parse_inline("**不闭合").len(), 1);
    }

    #[test]
    fn blocks_cover_every_kind() {
        let source = "# 标题\nv1.2 更新\n\n正文第一行\n续行\n\n- a\n- b\n\n1. x\n2) y\n\n- [ ] 待办\n- [x] 完成\n\n> 引\n> 用\n\n---\n\n```rust\nlet a = 1;\n```\n\n| 列一 | 列二 |\n| :--- | ---: |\n| 1 | 2 |\n\n## 小节\n";
        let blocks = parse_markdown(source);
        assert_eq!(blocks[0], heading(1, "标题", "标题"));
        assert_eq!(blocks[1], Block::Paragraph { text: "v1.2 更新".into(), meta: true });
        assert_eq!(blocks[2], Block::Paragraph { text: "正文第一行 续行".into(), meta: false });
        assert_eq!(blocks[3], Block::List { ordered: false, items: vec!["a".into(), "b".into()], checks: None });
        assert_eq!(blocks[4], Block::List { ordered: true, items: vec!["x".into(), "y".into()], checks: None });
        assert_eq!(blocks[5], Block::List { ordered: false, items: vec!["待办".into(), "完成".into()], checks: Some(vec![false, true]) });
        assert_eq!(blocks[6], Block::Quote { text: "引\n用".into() });
        assert_eq!(blocks[7], Block::Rule);
        assert_eq!(blocks[8], Block::Code { text: "let a = 1;".into(), lang: Some("rust".into()) });
        assert_eq!(blocks[9], Block::Table { header: vec!["列一".into(), "列二".into()], rows: vec![vec!["1".into(), "2".into()]], align: vec![Align::Left, Align::Right] });
        assert_eq!(blocks[10], heading(2, "小节", "小节"));
        assert_eq!(blocks.len(), 11);
    }

    #[test]
    fn headings_stop_at_three_levels_and_need_a_space() {
        assert!(matches!(parse_markdown("#### 四级")[0], Block::Paragraph { .. }));
        assert!(matches!(parse_markdown("#没空格")[0], Block::Paragraph { .. }));
        assert_eq!(parse_markdown("###   三级  ")[0], heading(3, "三级", "三级"));
        assert!(matches!(parse_markdown("正文\n# 紧跟的标题")[1], Block::Heading { level: 1, .. }));
    }

    #[test]
    fn lone_dashes_are_a_rule_and_a_table_needs_pipes() {
        assert_eq!(parse_markdown("---")[0], Block::Rule);
        assert!(matches!(parse_markdown("a\n---")[0], Block::Paragraph { .. }));
        assert!(matches!(parse_markdown("| a |\n| --- |\n| b |")[0], Block::Table { .. }));
        assert!(matches!(parse_markdown("a | b\n--- | ---")[0], Block::Table { .. }));
    }

    #[test]
    fn unclosed_code_fence_runs_to_the_end() {
        assert_eq!(parse_markdown("```\nabc\ndef")[0], Block::Code { text: "abc\ndef".into(), lang: None });
        assert_eq!(parse_markdown("```not a lang!\nx\n```")[0], Block::Code { text: "x".into(), lang: None });
    }

    #[test]
    fn sections_with_a_shared_prefix_are_grouped() {
        let blocks = parse_portrait_markdown("# 画像\n\n## ashare · 定位\n甲\n\n## ashare · 偏好\n乙\n\n## 其他\n丙\n\n## solo · 唯一\n丁");
        let headings: Vec<_> = blocks.iter().filter_map(|block| match block { Block::Heading { level, text, id } => Some((*level, text.as_str(), id.as_str())), _ => None }).collect();
        assert_eq!(headings, vec![(1, "画像", "画像"), (2, "ashare", "ashare-定位"), (3, "定位", "ashare-定位-sub"), (3, "偏好", "ashare-偏好"), (2, "其他", "其他"), (2, "solo · 唯一", "solo-唯一")]);
        // 内容一条不丢，顺序不变。
        let paragraphs: Vec<_> = blocks.iter().filter_map(|block| match block { Block::Paragraph { text, .. } => Some(text.as_str()), _ => None }).collect();
        assert_eq!(paragraphs, vec!["甲", "乙", "丙", "丁"]);
    }

    #[test]
    fn toc_groups_prefixes_seen_twice() {
        let toc = extract_toc(&parse_markdown("# 总\n## a · x\n## a · y\n## b · z\n### 深"));
        let view: Vec<_> = toc.iter().map(|item| (item.text.as_str(), item.level, item.virtual_item)).collect();
        assert_eq!(view, vec![("总", 1, false), ("a", 2, true), ("x", 3, false), ("y", 3, false), ("b · z", 2, false), ("深", 3, false)]);
        assert!(should_show_toc(&toc));
        assert!(!should_show_toc(&toc[..1]));
        assert_eq!(prefix_of("项目 · 小节").as_deref(), Some("项目"));
        assert_eq!(prefix_of("没有分隔"), None);
        assert_eq!(prefix_of("尾 ·"), None);
    }
}
