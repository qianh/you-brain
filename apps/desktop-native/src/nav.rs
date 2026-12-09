//! 顶栏导航：和网页顶栏（`apps/web/src/shell.tsx` 的 `TABS`，`lib/route.ts`）同一套入口和规则。

pub struct Tab {
    pub label_zh: &'static str,
    pub label_en: &'static str,
    pub path: &'static str,
    pub icon: &'static str,
}

/// 中间的分段导航。记忆已经移进设置，网页顶栏也只有这三项。
pub const TABS: [Tab; 3] = [
    Tab { label_zh: "指挥台", label_en: "Command Deck", path: "/deck", icon: "command" },
    Tab { label_zh: "TODO", label_en: "TODO", path: "/todos", icon: "check-circle" },
    Tab { label_zh: "知识库", label_en: "Knowledge", path: "/knowledge", icon: "book-open" },
];

/// 打开窗口时默认的页面。
pub const HOME: &str = "/deck";
/// 点品牌去的页面（网页一样去今日）。
pub const BRAND_TARGET: &str = "/today";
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

/// 设置按钮高亮：设置页，以及移进设置的记忆（今日、话题册、历史）。
pub fn settings_active(path: &str) -> bool {
    matches!(pathname(path), "/settings" | "/today" | "/topics" | "/topics/history")
}

/// 搜索页没有自己的分段，由搜索框显示"在这里"。
pub fn search_active(path: &str) -> bool {
    pathname(path) == "/search"
}

/// 每个分段最后停留的完整地址，切回时回到那里（网页的 `primaryNavTarget`）。
#[derive(Default)]
pub struct LastByTab([Option<String>; 3]);

impl LastByTab {
    pub fn remember(&mut self, path: &str) {
        if let Some(index) = active_tab(path) {
            self.0[index] = Some(path.to_string());
        }
    }

    pub fn target(&self, index: usize) -> String {
        self.0[index].clone().unwrap_or_else(|| TABS[index].path.to_string())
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
        assert!(settings_active("/today"));
        assert!(settings_active("/topics/history"));
        assert!(!settings_active("/status"));
        assert!(search_active("/search?q=x"));
    }

    #[test]
    fn returns_to_the_last_address_of_each_tab() {
        let mut last = LastByTab::default();
        assert_eq!(last.target(2), "/knowledge");
        last.remember("/knowledge?id=abc");
        last.remember("/settings?section=model");
        assert_eq!(last.target(2), "/knowledge?id=abc");
        assert_eq!(last.target(0), "/deck");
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
