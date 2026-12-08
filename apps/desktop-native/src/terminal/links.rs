//! 终端输出里的网址（网页 `deck-terminal-links.ts`）：只认 http(s)，去掉句末标点和多出来的右括号，
//! 自动折到下一行的长网址仍按一个链接处理。点击交给系统浏览器。

/// 网址可用字符（RFC 3986）。不收中文等非 ASCII，紧跟网址的中文说明才不会被并进去。
fn url_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "-._~:/?#[]@!$&'()*+,;=%".contains(c)
}

/// 换行续接的一段最多看这么多行。
pub const MAX_WRAPPED_LINES: usize = 32;

pub fn is_browser_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"));
    // 要有主机名。
    rest.is_some_and(|rest| rest.chars().next().is_some_and(|c| c != '/' && c != '?' && c != '#'))
}

fn trim_url(raw: &str) -> &str {
    let mut url = raw;
    loop {
        let trimmed = url.trim_end_matches(['.', ',', ';', ':', '!', '?', '\'', '"']);
        let opening = match trimmed.chars().last() {
            Some(')') => Some(('(', ')')),
            Some(']') => Some(('[', ']')),
            _ => None,
        };
        // Markdown 的 `[文字](https://…)` 和括号里的网址：多出来的右括号不算网址。
        if let Some((open, close)) = opening {
            if trimmed.matches(close).count() > trimmed.matches(open).count() {
                url = &trimmed[..trimmed.len() - 1];
                continue;
            }
        }
        return trimmed;
    }
}

/// 文本里的网址及其起止字符下标（end 不含）。
pub fn find_urls(text: &str) -> Vec<(usize, usize, String)> {
    let chars: Vec<char> = text.chars().collect();
    let mut found = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        let rest: String = chars[index..chars.len().min(index + 8)].iter().collect();
        let lower = rest.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            index += 1;
            continue;
        }
        let mut end = index;
        while end < chars.len() && url_char(chars[end]) {
            end += 1;
        }
        let raw: String = chars[index..end].iter().collect();
        let url = trim_url(&raw);
        let length = url.chars().count();
        if is_browser_url(url) {
            found.push((index, index + length, url.to_string()));
        }
        index = end.max(index + 1);
    }
    found
}

/// 交给系统浏览器打开；只放行 http(s)。
pub fn open(url: &str) {
    if !is_browser_url(url) {
        return;
    }
    if let Err(error) = std::process::Command::new("open").arg(url).spawn() {
        eprintln!("u-brain-native: 用浏览器打开链接失败：{error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn urls(text: &str) -> Vec<String> {
        find_urls(text).into_iter().map(|(_, _, url)| url).collect()
    }

    #[test]
    fn finds_urls_and_trims_trailing_punctuation() {
        assert_eq!(urls("见 https://example.com/a?b=1。"), ["https://example.com/a?b=1"]);
        assert_eq!(urls("Go to http://x.dev/path."), ["http://x.dev/path"]);
        assert_eq!(urls("[docs](https://a.io/b_(c))"), ["https://a.io/b_(c)"]);
        assert_eq!(urls("(see https://a.io/x)"), ["https://a.io/x"]);
        assert_eq!(urls("https://a.io/中文说明"), ["https://a.io/"]);
        assert!(urls("ftp://a.io file:///etc https:// http:///x").is_empty());
    }

    #[test]
    fn reports_character_offsets() {
        assert_eq!(find_urls("链接 https://a.io 后"), vec![(3, 15, "https://a.io".to_string())]);
        assert_eq!(find_urls("a https://x.io b http://y.io").len(), 2);
    }
}
