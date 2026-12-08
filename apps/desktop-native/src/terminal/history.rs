//! 命令历史：读 tty7 的历史文件（每行 `时间戳\t退出码\t目录\t命令`，tty7 那边有新命令时重读），
//! 再加上本进程里各终端执行过的命令。灰字建议和 Ctrl+R 搜索都用它，所有终端共用一份。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use super::tty7;

/// 文件改了没有，最多这么久看一次。
const RECHECK: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub command: String,
    pub cwd: String,
}

#[derive(Default)]
pub struct History {
    path: Option<PathBuf>,
    modified: Option<SystemTime>,
    checked: Option<Instant>,
    /// 文件里的，旧的在前。
    saved: Vec<Entry>,
    /// 本进程里执行的，旧的在前。
    added: Vec<Entry>,
}

pub fn shared() -> &'static Mutex<History> {
    static SHARED: OnceLock<Mutex<History>> = OnceLock::new();
    SHARED.get_or_init(|| Mutex::new(History::new(tty7::history_file())))
}

pub fn parse(text: &str) -> Vec<Entry> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.splitn(4, '\t');
            let (_time, _code, cwd, command) = (fields.next()?, fields.next()?, fields.next()?, fields.next()?);
            (!command.trim().is_empty()).then(|| Entry { command: command.to_string(), cwd: cwd.to_string() })
        })
        .collect()
}

impl History {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self { path, ..Self::default() }
    }

    fn refresh(&mut self) {
        if self.checked.is_some_and(|checked| checked.elapsed() < RECHECK) {
            return;
        }
        self.checked = Some(Instant::now());
        let Some(path) = &self.path else { return };
        let modified = std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
        if modified.is_none() || modified == self.modified {
            return;
        }
        if let Ok(text) = std::fs::read_to_string(path) {
            self.saved = parse(&text);
            self.modified = modified;
        }
    }

    pub fn record(&mut self, command: &str, cwd: Option<&str>) {
        let command = command.trim_end();
        if command.trim().is_empty() {
            return;
        }
        self.added.push(Entry { command: command.to_string(), cwd: cwd.unwrap_or_default().to_string() });
    }

    fn newest_first(&self) -> impl Iterator<Item = &Entry> {
        self.added.iter().rev().chain(self.saved.iter().rev())
    }

    /// 灰字建议：以已输入内容开头、比它长的最近一条；当前目录用过的优先。
    pub fn suggest(&mut self, typed: &str, cwd: Option<&str>) -> Option<String> {
        if typed.trim().is_empty() || typed.contains('\n') {
            return None;
        }
        self.refresh();
        let fits = |entry: &&Entry| entry.command.len() > typed.len() && entry.command.starts_with(typed);
        let here = cwd.and_then(|cwd| self.newest_first().filter(fits).find(|entry| entry.cwd == cwd));
        here.or_else(|| self.newest_first().find(fits)).map(|entry| entry.command.clone())
    }

    /// Ctrl+R：连续出现的排前面，其次是字母按顺序出现（不必相连）的；同档里当前目录的优先，
    /// 再按新旧。不区分大小写，重复的只留最新一条。
    pub fn search(&mut self, query: &str, cwd: Option<&str>, limit: usize) -> Vec<String> {
        self.refresh();
        let query = query.to_lowercase();
        let mut seen = std::collections::HashSet::new();
        let mut hits: Vec<(u8, bool, usize, &str)> = Vec::new();
        for (order, entry) in self.newest_first().enumerate() {
            if !seen.insert(entry.command.as_str()) {
                continue;
            }
            let lower = entry.command.to_lowercase();
            let score = if query.is_empty() || lower.contains(&query) {
                2
            } else if subsequence(&query, &lower) {
                1
            } else {
                continue;
            };
            hits.push((score, cwd == Some(entry.cwd.as_str()), order, entry.command.as_str()));
        }
        hits.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
        hits.into_iter().take(limit).map(|hit| hit.3.to_string()).collect()
    }
}

fn subsequence(query: &str, text: &str) -> bool {
    let mut chars = text.chars();
    query.chars().all(|wanted| chars.any(|c| c == wanted))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history(lines: &str) -> History {
        let mut history = History::new(None);
        history.saved = parse(lines);
        history
    }

    #[test]
    fn parses_tty7_lines() {
        let entries = parse("1700000000\t0\t/repo\tgit status\n1700000001\t\t/tmp\tls -la\tx\nbroken line\n1\t0\t/a\t  \n");
        assert_eq!(entries, vec![
            Entry { command: "git status".into(), cwd: "/repo".into() },
            Entry { command: "ls -la\tx".into(), cwd: "/tmp".into() },
        ]);
    }

    #[test]
    fn suggests_newest_prefix_match_preferring_cwd() {
        let mut history = history("1\t0\t/repo\tgit status\n2\t0\t/other\tgit stash pop\n3\t0\t/other\tgit st\n");
        assert_eq!(history.suggest("git st", Some("/repo")).as_deref(), Some("git status"));
        assert_eq!(history.suggest("git st", Some("/elsewhere")).as_deref(), Some("git stash pop"));
        assert_eq!(history.suggest("git status", None), None);
        assert_eq!(history.suggest("  ", None), None);
        // 本进程刚执行的算最新。
        history.record("git stage -p", Some("/x"));
        assert_eq!(history.suggest("git st", None).as_deref(), Some("git stage -p"));
    }

    #[test]
    fn searches_substring_then_fuzzy_then_cwd_then_recency() {
        let mut history = history(
            "1\t0\t/a\tcargo build --release\n2\t0\t/b\tcat Cargo.toml\n3\t0\t/b\tcargo test\n4\t0\t/a\tcargo test\n",
        );
        assert_eq!(history.search("cargo", Some("/a"), 10), vec!["cargo test", "cargo build --release", "cat Cargo.toml"]);
        // 「cbr」不连续，只能模糊命中。
        assert_eq!(history.search("cbr", None, 10), vec!["cargo build --release"]);
        assert_eq!(history.search("", None, 2), vec!["cargo test", "cat Cargo.toml"]);
    }
}
