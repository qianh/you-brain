//! 导航：左侧导航栏的入口和标题栏的页面标题。前三项和网页顶栏（`apps/web/src/shell.tsx` 的 `TABS`，
//! `lib/route.ts`）同一套入口和规则，⌘1–3 对应它们。

#[derive(Clone, Copy)]
pub struct Tab {
    pub label_zh: &'static str,
    pub label_en: &'static str,
    pub path: &'static str,
    pub icon: &'static str,
}

/// ⌘1–3 对应的三个主入口（和网页顶栏一样）。
pub const TABS: [Tab; 3] = [
    Tab { label_zh: "指挥台", label_en: "Command Deck", path: "/deck", icon: "command" },
    Tab { label_zh: "TODO", label_en: "TODO", path: "/todos", icon: "check-circle" },
    Tab { label_zh: "知识库", label_en: "Knowledge", path: "/knowledge", icon: "book-open" },
];

/// 左侧导航栏：三个主入口，加「记忆」（今日、话题册、历史）、「邮箱」、「社区」和「DPaas 发布」。
pub const RAIL: [Tab; 7] = [
    TABS[0],
    TABS[1],
    TABS[2],
    Tab { label_zh: "记忆", label_en: "Memory", path: "/today", icon: "sparkles" },
    Tab { label_zh: "邮箱", label_en: "Mail", path: "/mail", icon: "mail" },
    Tab { label_zh: "社区", label_en: "Community", path: "/community", icon: "globe" },
    Tab { label_zh: "DPaas 发布", label_en: "DPaas Releases", path: "/dpaas", icon: "send" },
];

/// 打开窗口时默认的页面。
pub const HOME: &str = "/deck";
/// 设置按钮去的页面（网页的 `settingsHref("account")`）。
pub const SETTINGS_TARGET: &str = "/settings?section=account";
pub const STATUS_TARGET: &str = "/status";

fn pathname(path: &str) -> &str {
    path.split(['?', '#']).next().unwrap_or("")
}

/// 哪个分段高亮：路径名和入口完全一样才算（网页的 `isPrimaryNavActive`）。
pub fn active_tab(path: &str) -> Option<usize> {
    let bare = pathname(path);
    TABS.iter().position(|tab| bare == tab.path)
}

/// 指挥台（原生绘制，不经过网页）。
pub fn is_deck(path: &str) -> bool {
    pathname(path) == "/deck"
}

/// 今日页（网页或原生，看设置里的 `you-brain.native.today`）。
pub fn is_today(path: &str) -> bool {
    pathname(path) == "/today"
}

/// 话题册（活跃和历史两个分区；网页或原生，看设置里的 `you-brain.native.topics`）。
pub fn is_topics(path: &str) -> bool {
    matches!(pathname(path), "/topics" | "/topics/history")
}

/// 状态页（网页或原生，看设置里的 `you-brain.native.status`）。
pub fn is_status(path: &str) -> bool {
    pathname(path) == "/status"
}

/// 搜索页（网页或原生，看设置里的 `you-brain.native.search`）。
pub fn is_search(path: &str) -> bool {
    pathname(path) == "/search"
}

/// TODO 页（网页或原生，看设置里的 `you-brain.native.todos`）。
pub fn is_todos(path: &str) -> bool {
    pathname(path) == "/todos"
}

/// 设置按钮高亮：只有设置页（记忆在导航栏里有自己的入口）。
pub fn settings_active(path: &str) -> bool {
    pathname(path) == "/settings"
}

/// 导航栏哪一项高亮：主入口和邮箱按路径名完全一致；今日、话题册、历史都算「记忆」。
pub fn rail_active(path: &str) -> Option<usize> {
    active_tab(path).or_else(|| match pathname(path) {
        "/today" | "/topics" | "/topics/history" | "/memory-items" => Some(3),
        "/mail" => Some(4),
        "/community" => Some(5),
        "/dpaas" => Some(6),
        _ => None,
    })
}

/// 标题栏左边的页面名。
pub fn page_title(path: &str, zh: bool) -> &'static str {
    let pick = |zh_text: &'static str, en_text: &'static str| if zh { zh_text } else { en_text };
    match pathname(path) {
        "/deck" => pick("指挥台", "Command Deck"),
        "/todos" => pick("TODO", "TODO"),
        "/today" | "/memory-items" | "/topics" | "/topics/history" => pick("记忆", "Memory"),
        "/status" => pick("运行状态", "Status"),
        "/search" => pick("搜索", "Search"),
        "/settings" => pick("设置", "Settings"),
        "/mail" => pick("邮箱", "Mail"),
        "/community" => pick("社区", "Community"),
        "/dpaas" => pick("DPaas 发布", "DPaas Releases"),
        bare if bare.starts_with("/knowledge") => pick("知识库", "Knowledge"),
        _ => "U-Brain",
    }
}

/// 搜索页没有自己的分段，由搜索框显示"在这里"。
pub fn search_active(path: &str) -> bool {
    pathname(path) == "/search"
}

/// 侧栏每个入口最后停留的完整地址。
#[derive(Default)]
pub struct LastByTab([Option<String>; RAIL.len()]);

impl LastByTab {
    pub fn remember(&mut self, path: &str) {
        if let Some(index) = rail_active(path) {
            self.0[index] = Some(path.to_string());
        }
    }

    pub fn target(&self, index: usize) -> String {
        self.0[index].clone().unwrap_or_else(|| RAIL[index].path.to_string())
    }
}

/// 内嵌网页的地址：daemon 源加站内路径，再带上 `embedded=1`，让网页不画自己的顶栏。
pub fn page_url(origin: &str, path: &str) -> String {
    let (before_hash, hash) = match path.find('#') {
        Some(at) => path.split_at(at),
        None => (path, ""),
    };
    let separator = if before_hash.contains('?') { '&' } else { '?' };
    format!("{origin}{before_hash}{separator}embedded=1{hash}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlights_only_the_exact_page_like_the_web() {
        assert_eq!(active_tab("/deck"), Some(0));
        assert_eq!(active_tab("/deck?pane=3&embedded=1"), Some(0));
        assert_eq!(active_tab("/todos"), Some(1));
        assert_eq!(active_tab("/knowledge?id=abc"), Some(2));
        assert_eq!(active_tab("/knowledge/page-1"), None);
        assert_eq!(active_tab("/settings?section=account"), None);
        assert_eq!(active_tab("/decks"), None);
        assert!(settings_active("/settings?section=account#model"));
        assert!(!settings_active("/today"));
        assert!(!settings_active("/status"));
        assert!(search_active("/search?q=x"));
    }

    #[test]
    fn memory_pages_light_up_the_memory_entry() {
        assert_eq!(rail_active("/deck?pane=3"), Some(0));
        assert_eq!(rail_active("/today"), Some(3));
        assert_eq!(rail_active("/topics/history"), Some(3));
        assert_eq!(page_title("/today", true), "记忆");
        assert_eq!(page_title("/topics/history", false), "Memory");
        assert_eq!(rail_active("/settings?section=memory"), None);
        assert_eq!(rail_active("/mail?account=a&id=7"), Some(4));
        assert_eq!(page_title("/mail?id=7", true), "邮箱");
        assert_eq!(page_title("/knowledge/page-1", true), "知识库");
        assert_eq!(page_title("/status", false), "Status");
    }

    #[test]
    fn returns_to_the_last_address_of_each_tab() {
        let mut last = LastByTab::default();
        assert_eq!(last.target(2), "/knowledge");
        assert_eq!(last.target(3), "/today");
        last.remember("/topics/history?id=topic-7");
        last.remember("/knowledge?id=abc");
        last.remember("/settings?section=model");
        assert_eq!(last.target(2), "/knowledge?id=abc");
        assert_eq!(last.target(3), "/topics/history?id=topic-7");
        assert_eq!(last.target(0), "/deck");
        assert_eq!(last.target(4), "/mail");
        assert_eq!(last.target(6), "/dpaas");
        assert_eq!(rail_active("/dpaas?embedded=1"), Some(6));
        assert_eq!(page_title("/dpaas", true), "DPaas 发布");
        assert_eq!(last.target(5), "/community");
        assert_eq!(rail_active(&last.target(5)), Some(5));
        last.remember("/mail?id=7");
        assert_eq!(last.target(4), "/mail?id=7");
    }

    #[test]
    fn adds_the_embedded_flag_without_breaking_query_or_hash() {
        let origin = "http://127.0.0.1:4802";
        assert_eq!(page_url(origin, "/deck"), "http://127.0.0.1:4802/deck?embedded=1");
        assert_eq!(page_url(origin, "/deck?pane=3"), "http://127.0.0.1:4802/deck?pane=3&embedded=1");
        assert_eq!(
            page_url(origin, "/settings?section=account#model"),
            "http://127.0.0.1:4802/settings?section=account&embedded=1#model"
        );
        assert_eq!(page_url(origin, "/todos#top"), "http://127.0.0.1:4802/todos?embedded=1#top");
    }
}
