//! 终端输出里的网址和文件路径。网址同网页 `deck-terminal-links.ts`：只认 http(s)，去掉句末标点和
//! 多出来的右括号，自动折到下一行的长网址仍按一个链接处理。同 tty7，按住 ⌘ 点击才打开。
//! 文件路径只认磁盘上确实存在的，可以带 `:行:列`。

use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::process::Command;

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

/// 路径到这些字符为止。
fn path_break(c: char) -> bool {
    c.is_whitespace() || c.is_control() || "\"'`()[]{}<>|│,;=*，。；：（）「」『』【】《》、“”‘’".contains(c)
}

#[derive(Debug, PartialEq)]
pub struct FileLink {
    /// 在文本里的起止字符下标（end 不含），含 `:行:列`。
    pub start: usize,
    pub end: usize,
    pub path: PathBuf,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

/// `index` 处的文件路径。相对路径按 `cwd` 找；磁盘上没有就不算链接。
pub fn file_at(chars: &[char], index: usize, cwd: Option<&str>, home: Option<&str>) -> Option<FileLink> {
    if path_break(*chars.get(index)?) {
        return None;
    }
    let start = chars[..index].iter().rposition(|&c| path_break(c)).map_or(0, |at| at + 1);
    let end = chars[index..].iter().position(|&c| path_break(c)).map_or(chars.len(), |at| index + at);
    let token: String = chars[start..end].iter().collect();
    let token = token.trim_end_matches(['.', ':', '!', '?']);
    let resolve = |text: &str| -> Option<PathBuf> {
        if text.is_empty() || text == "." || text == ".." || text.contains("://") {
            return None;
        }
        let path = match (text.strip_prefix("~/"), home) {
            (Some(rest), Some(home)) => Path::new(home).join(rest),
            _ if text.starts_with('/') => PathBuf::from(text),
            _ => Path::new(cwd?).join(text),
        };
        path.exists().then_some(path)
    };
    let found = |length: usize, path, line, column| (index < start + length).then_some(FileLink { start, end: start + length, path, line, column });
    // 文件名里本身带冒号的先整个试。
    if let Some(path) = resolve(token) {
        return found(token.chars().count(), path, None, None);
    }
    // `路径:行:列`，后面可能还跟着内容（grep、编译器的输出）。
    let mut parts = token.split(':');
    let name = parts.next()?;
    let path = resolve(name)?;
    let mut length = name.chars().count();
    let mut number = || {
        let part = parts.next()?;
        let value: u32 = part.parse().ok()?;
        length += 1 + part.len();
        Some(value)
    };
    let line = number();
    let column = line.and_then(|_| number());
    found(length, path, line, column)
}

/// OSC 8 超链接里的 `file://` 地址（Claude Code、Antigravity 等这样标文件）。路径是百分号编码的，
/// 可以带 `#L行`、`#L起-L止`；磁盘上没有就不算链接。
pub fn file_uri(uri: &str) -> Option<FileLink> {
    let rest = uri.strip_prefix("file://")?;
    // `file://主机名/路径`：主机名不看。
    let rest = &rest[rest.find('/')?..];
    let (encoded, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    let path = PathBuf::from(OsString::from_vec(percent_decode(encoded)));
    let line = fragment.strip_prefix('L').and_then(|text| text.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok());
    path.exists().then_some(FileLink { start: 0, end: 0, path, line, column: None })
}

/// `%XX` 还原成字节；不成对的 `%` 原样保留。
fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let hex = |at: usize| bytes.get(at).and_then(|&b| (b as char).to_digit(16));
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match (bytes[index], hex(index + 1), hex(index + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                index += 3;
            }
            (byte, ..) => {
                out.push(byte);
                index += 1;
            }
        }
    }
    out
}

/// 点开一个文件路径时怎么办。
#[derive(Debug, PartialEq)]
enum Opening {
    /// 用默认应用（目录在访达里打开）。
    Default,
    /// 用默认文本编辑器，脚本也只是打开看，不会被运行。
    Editor,
    /// 只在访达里指出来：应用包、安装包、可执行文件等一点就会跑的东西。
    Reveal,
}

/// 用默认应用打开不会执行任何东西的类型。
const SAFE: &[&str] = &[
    "md", "markdown", "txt", "log", "json", "jsonl", "toml", "yaml", "yml", "xml", "csv", "tsv", "lock", "sql",
    "rs", "go", "c", "h", "cpp", "hpp", "java", "kt", "swift", "ts", "tsx", "js", "jsx", "vue", "svelte", "css", "scss",
    "html", "htm", "svg", "png", "jpg", "jpeg", "gif", "webp", "heic", "pdf", "mp3", "wav", "mp4", "mov",
    "docx", "xlsx", "pptx", "pages", "numbers", "key",
];
const BUNDLES: &[&str] = &["app", "bundle", "workflow", "prefpane", "plugin", "kext", "pkg", "mpkg", "saver", "appex", "xpc", "service", "action", "scptd", "qlgenerator", "component"];

fn opening(path: &Path) -> Opening {
    let extension = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).unwrap_or_default();
    if path.is_dir() {
        return if BUNDLES.contains(&extension.as_str()) { Opening::Reveal } else { Opening::Default };
    }
    if SAFE.contains(&extension.as_str()) {
        return Opening::Default;
    }
    // 其余看内容：开头没有零字节的当文本。
    let mut head = [0u8; 4096];
    let read = std::fs::File::open(path).and_then(|mut file| std::io::Read::read(&mut file, &mut head));
    match read {
        Ok(length) if !head[..length].contains(&0) => Opening::Editor,
        _ => Opening::Reveal,
    }
}

/// tty7 的 `link_file_command`：按空格分开，替换 `{path}`、`{line}`、`{column}`。不经过 shell，
/// 文件名里的特殊字符不会被当命令。
fn expand(template: &str, link: &FileLink) -> Vec<String> {
    let path = link.path.to_string_lossy();
    let (line, column) = (link.line.unwrap_or(1).to_string(), link.column.unwrap_or(1).to_string());
    template.split_whitespace().map(|part| part.replace("{line}", &line).replace("{column}", &column).replace("{path}", &path)).collect()
}

pub fn open_file(link: FileLink, command: Option<&str>) {
    if let Some(args) = command.map(|template| expand(template, &link)).filter(|args| !args.is_empty()) {
        if let Err(error) = Command::new(&args[0]).args(&args[1..]).spawn() {
            eprintln!("u-brain-native: 运行打开文件的命令失败：{error}");
        }
        return;
    }
    std::thread::spawn(move || {
        let run = |flag: Option<&str>| {
            let mut open = Command::new("/usr/bin/open");
            if let Some(flag) = flag {
                open.arg(flag);
            }
            open.arg(&link.path).status().is_ok_and(|status| status.success())
        };
        let done = match opening(&link.path) {
            // 没有关联应用时退回文本编辑器。
            Opening::Default => run(None) || (link.path.is_file() && run(Some("-t"))),
            Opening::Editor => run(Some("-t")),
            Opening::Reveal => run(Some("-R")),
        };
        if !done {
            eprintln!("u-brain-native: 打开文件失败");
        }
    });
}

/// 交给系统浏览器打开；只放行 http(s)。
pub fn open(url: &str) {
    if !is_browser_url(url) {
        return;
    }
    if let Err(error) = Command::new("open").arg(url).spawn() {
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
    fn finds_existing_paths_with_line_numbers() {
        let root = std::env::temp_dir().join(format!("u-brain-links-{}", std::process::id()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/main.rs"), "x").unwrap();
        std::fs::write(root.join("中文.txt"), "x").unwrap();
        let cwd = root.to_str().unwrap();
        let at = |text: &str, needle: &str| {
            let chars: Vec<char> = text.chars().collect();
            let index = text[..text.find(needle).unwrap()].chars().count();
            file_at(&chars, index, Some(cwd), Some(cwd)).map(|link| {
                let shown: String = chars[link.start..link.end].iter().collect();
                (shown, link.line, link.column)
            })
        };
        assert_eq!(at("  --> src/main.rs:12:5", "main"), Some(("src/main.rs:12:5".into(), Some(12), Some(5))));
        assert_eq!(at("src/main.rs:3:let x = 1;", "src"), Some(("src/main.rs:3".into(), Some(3), None)));
        assert_eq!(at("见（中文.txt）。", "中"), Some(("中文.txt".into(), None, None)));
        assert_eq!(at("open ~/src/main.rs.", "src"), Some(("~/src/main.rs".into(), None, None)));
        assert_eq!(at("cd src && ls", "src"), Some(("src".into(), None, None)));
        // 点在行号后面的内容上、不存在的、网址、点和点点都不算。
        assert_eq!(at("src/main.rs:3:let x = 1;", "let"), None);
        assert_eq!(at("src/missing.rs", "missing"), None);
        assert_eq!(at("https://a.io/src", "a.io"), None);
        assert_eq!(at("cd ..", ".."), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn reads_file_hyperlinks() {
        let root = std::env::temp_dir().join(format!("u-brain-file-uri-{}", std::process::id()));
        std::fs::create_dir_all(root.join("a b")).unwrap();
        let file = root.join("a b/中.html");
        std::fs::write(&file, "x").unwrap();
        let base = format!("{}/a%20b/%E4%B8%AD.html", root.display());
        let read = |uri: String| file_uri(&uri).map(|link| (link.path, link.line));
        assert_eq!(read(format!("file://{base}")), Some((file.clone(), None)));
        assert_eq!(read(format!("file://localhost{base}#L44-L48")), Some((file.clone(), Some(44))));
        assert_eq!(read(format!("file://{base}#section")), Some((file, None)));
        assert_eq!(read(format!("file://{}/missing", root.display())), None);
        assert_eq!(read("mailto:a@b.c".into()), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn never_runs_what_it_opens() {
        let root = std::env::temp_dir().join(format!("u-brain-opening-{}", std::process::id()));
        std::fs::create_dir_all(root.join("Some.app")).unwrap();
        for name in ["a.command", "b.sh", "c.py", "Makefile"] {
            std::fs::write(root.join(name), "echo hi").unwrap();
            assert_eq!(opening(&root.join(name)), Opening::Editor, "{name}");
        }
        std::fs::write(root.join("tool"), [0xcf, 0xfa, 0, 0]).unwrap();
        std::fs::write(root.join("d.md"), "x").unwrap();
        assert_eq!(opening(&root.join("tool")), Opening::Reveal);
        assert_eq!(opening(&root.join("Some.app")), Opening::Reveal);
        assert_eq!(opening(&root.join("d.md")), Opening::Default);
        assert_eq!(opening(&root), Opening::Default);
        std::fs::remove_dir_all(&root).unwrap();
        let link = FileLink { start: 0, end: 0, path: "/tmp/a b".into(), line: Some(7), column: None };
        assert_eq!(expand("code -g {path}:{line}:{column}", &link), ["code", "-g", "/tmp/a b:7:1"]);
    }

    #[test]
    fn reports_character_offsets() {
        assert_eq!(find_urls("链接 https://a.io 后"), vec![(3, 15, "https://a.io".to_string())]);
        assert_eq!(find_urls("a https://x.io b http://y.io").len(), 2);
    }
}
