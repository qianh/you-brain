//! Tab 补全：命令名、子命令和选项（tty7 自带的补全规格，Fig 格式）、参数建议、生成器
//! （跑一条命令，输出按行当候选，如 `git branch`）、文件路径。
//!
//! 只读光标前的内容：按 shell 的规则切词（引号、反斜杠），遇到 `|`、`&&`、`;` 重新从命令开始；
//! 当前这个词就是要补全的前缀。生成器和文件路径只在本机会话里用（跨设备会话的文件不在本机）。

use std::collections::HashMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::tty7;

/// 生成器最多跑这么久，超时就不要它的结果。
const GENERATOR_TIMEOUT: Duration = Duration::from_millis(1200);
/// 候选最多这么多。
const MAX_CANDIDATES: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Command,
    Subcommand,
    Option,
    Value,
    File,
    Folder,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Candidate {
    /// 补全后这个词的完整内容（未转义）。
    pub text: String,
    pub description: Option<String>,
    pub kind: Kind,
}

#[derive(Debug, PartialEq)]
pub struct Completion {
    /// 当前这个词已经敲了的内容（原样，含转义），补全时先删掉它再输入。
    pub typed: String,
    /// 当前这个词去掉转义、引号后的内容，候选按它筛选。
    pub word: String,
    pub candidates: Vec<Candidate>,
}

pub struct Request {
    pub line: String,
    pub cwd: Option<PathBuf>,
    /// 本机会话：可以列文件、跑生成器。
    pub local: bool,
}

// ---- 补全规格 ----

#[derive(Default)]
struct Node {
    names: Vec<String>,
    description: Option<String>,
    options: Vec<Opt>,
    subcommands: Vec<Node>,
    args: Vec<Arg>,
}

struct Opt {
    names: Vec<String>,
    description: Option<String>,
    args: Vec<Arg>,
}

#[derive(Default)]
struct Arg {
    optional: bool,
    files: bool,
    folders: bool,
    suggestions: Vec<(Vec<String>, Option<String>)>,
    generators: Vec<Vec<String>>,
}

fn strings(value: &Value, key: &str) -> Vec<String> {
    value.get(key).and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).filter(|text| !text.is_empty()).map(str::to_string)
}

fn hidden(value: &Value) -> bool {
    value.get("hidden").and_then(Value::as_bool).unwrap_or(false)
}

fn list<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn parse_arg(value: &Value) -> Arg {
    let template = strings(value, "template");
    Arg {
        optional: value.get("optional").and_then(Value::as_bool).unwrap_or(false),
        files: template.iter().any(|t| t == "filepaths"),
        folders: template.iter().any(|t| t == "folders"),
        suggestions: list(value, "suggestions").map(|s| (strings(s, "names"), text(s, "description"))).collect(),
        generators: list(value, "generators").map(|g| strings(g, "script")).filter(|script| !script.is_empty()).collect(),
    }
}

fn parse_node(value: &Value) -> Node {
    let mut names = strings(value, "names");
    if names.is_empty() {
        names.extend(text(value, "name"));
    }
    Node {
        names,
        description: text(value, "description"),
        options: list(value, "options")
            .filter(|o| !hidden(o))
            .map(|o| Opt { names: strings(o, "names"), description: text(o, "description"), args: list(o, "args").map(parse_arg).collect() })
            .collect(),
        subcommands: list(value, "subcommands").filter(|s| !hidden(s)).map(parse_node).collect(),
        args: list(value, "args").map(parse_arg).collect(),
    }
}

/// 读过的规格留着（读不到的也记下，不反复读）。
fn spec(command: &str) -> Option<Arc<Node>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<Arc<Node>>>>> = OnceLock::new();
    if command.is_empty() || command.contains(['/', '.', '\\']) {
        return None;
    }
    let cache = CACHE.get_or_init(Default::default);
    if let Some(found) = cache.lock().ok()?.get(command) {
        return found.clone();
    }
    let node = tty7::completions_dir()
        .and_then(|dir| std::fs::read(dir.join(format!("{command}.json"))).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .map(|value| Arc::new(parse_node(&value)));
    cache.lock().ok()?.insert(command.to_string(), node.clone());
    node
}

/// 有补全规格的命令名（命令位置的候选之一）。
fn spec_commands() -> Vec<String> {
    static NAMES: OnceLock<Vec<String>> = OnceLock::new();
    NAMES
        .get_or_init(|| {
            let Some(dir) = tty7::completions_dir() else { return Vec::new() };
            let mut names: Vec<String> = std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|entry| entry.file_name().to_str()?.strip_suffix(".json").map(str::to_string))
                .collect();
            names.sort();
            names
        })
        .clone()
}

// ---- 切词 ----

#[derive(Debug, PartialEq)]
struct Words {
    /// 当前命令（最后一个 `|`、`&&`、`;` 之后）已经敲完的词，去掉了转义。
    done: Vec<String>,
    /// 当前这个词：原样和去掉转义后的。
    typed: String,
    word: String,
}

const SEPARATORS: [&str; 6] = ["|", "||", "&&", ";", "&", "|&"];

fn split_words(line: &str) -> Words {
    let mut done = Vec::new();
    let (mut typed, mut word) = (String::new(), String::new());
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    let mut started = false;
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => {
                quote = None;
                typed.push(c);
            }
            Some('"') if c == '\\' => {
                typed.push(c);
                if let Some(next) = chars.next() {
                    typed.push(next);
                    word.push(next);
                }
            }
            Some(_) => {
                typed.push(c);
                word.push(c);
            }
            None if c.is_whitespace() => {
                if started {
                    done.push(std::mem::take(&mut word));
                    typed.clear();
                    started = false;
                }
            }
            None => {
                started = true;
                typed.push(c);
                match c {
                    '\'' | '"' => quote = Some(c),
                    '\\' => {
                        if let Some(next) = chars.next() {
                            typed.push(next);
                            word.push(next);
                        }
                    }
                    _ => word.push(c),
                }
            }
        }
        // 分隔符自成一词，后面重新从命令开始。
        if quote.is_none() && started && SEPARATORS.contains(&typed.as_str()) && chars.peek().is_none_or(|next| next.is_whitespace()) {
            done.clear();
            typed.clear();
            word.clear();
            started = false;
        }
    }
    // `sudo`、`env`、`time` 之类后面才是真正的命令。
    while matches!(done.first().map(String::as_str), Some("sudo" | "env" | "time" | "nohup" | "exec" | "command" | "builtin")) {
        done.remove(0);
        while done.first().is_some_and(|w| w.starts_with('-') || (w.contains('=') && !w.starts_with('='))) {
            done.remove(0);
        }
    }
    Words { done, typed, word }
}

// ---- 候选 ----

pub fn complete(request: &Request) -> Completion {
    let Words { done, typed, word } = split_words(&request.line);
    let mut candidates = if done.is_empty() {
        command_candidates(&word, request)
    } else {
        argument_candidates(&done, &word, request)
    };
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|c| c.text != word && seen.insert(c.text.clone()));
    candidates.truncate(MAX_CANDIDATES);
    Completion { typed, word, candidates }
}

fn command_candidates(word: &str, request: &Request) -> Vec<Candidate> {
    if word.contains('/') {
        return path_candidates(word, request, false);
    }
    if word.is_empty() {
        return Vec::new();
    }
    let mut names: Vec<String> = spec_commands().into_iter().filter(|name| name.starts_with(word)).collect();
    if request.local {
        names.extend(executables().iter().filter(|name| name.starts_with(word)).cloned());
    }
    names.sort();
    names.dedup();
    names.into_iter().map(|text| Candidate { text, description: None, kind: Kind::Command }).collect()
}

/// PATH 里的可执行文件名。GUI 启动的进程 PATH 很短，补上常见位置。
fn executables() -> &'static Vec<String> {
    static NAMES: OnceLock<Vec<String>> = OnceLock::new();
    NAMES.get_or_init(|| {
        let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|path| std::env::split_paths(&path).collect()).unwrap_or_default();
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            dirs.push(PathBuf::from(extra));
        }
        for extra in [".local/bin", ".cargo/bin", ".bun/bin", ".deno/bin"] {
            dirs.push(home.join(extra));
        }
        let mut names = Vec::new();
        for dir in dirs {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                use std::os::unix::fs::PermissionsExt as _;
                let executable = entry.metadata().is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0);
                if let (true, Some(name)) = (executable, entry.file_name().to_str()) {
                    names.push(name.to_string());
                }
            }
        }
        names.sort();
        names.dedup();
        names
    })
}

fn argument_candidates(done: &[String], word: &str, request: &Request) -> Vec<Candidate> {
    let Some(root) = spec(&done[0]) else {
        return path_candidates(word, request, false);
    };
    // 顺着已敲的词往下走：遇到子命令就进去，选项要参数的跳过它的参数。
    let mut node: &Node = &root;
    let mut pending: Option<&Arg> = None;
    let mut positional = 0;
    for token in &done[1..] {
        if pending.take().is_some() {
            continue;
        }
        if token.starts_with('-') && token.len() > 1 {
            let name = token.split('=').next().unwrap_or(token);
            if let Some(option) = node.options.iter().find(|o| o.names.iter().any(|n| n == name)) {
                if !token.contains('=') {
                    pending = option.args.first().filter(|arg| !arg.optional);
                }
            }
            continue;
        }
        if let Some(sub) = node.subcommands.iter().find(|s| s.names.iter().any(|n| n == token)) {
            node = sub;
            positional = 0;
            continue;
        }
        positional += 1;
    }
    let mut out = Vec::new();
    // 上一个词是要参数的选项：只补这个参数。
    if let Some(arg) = pending {
        return arg_candidates(arg, word, request);
    }
    if word.starts_with('-') {
        for option in &node.options {
            for name in option.names.iter().filter(|n| n.starts_with(word)) {
                out.push(Candidate { text: name.clone(), description: option.description.clone(), kind: Kind::Option });
            }
        }
        return out;
    }
    for sub in &node.subcommands {
        if let Some(name) = sub.names.iter().find(|n| n.starts_with(word)) {
            out.push(Candidate { text: name.clone(), description: sub.description.clone(), kind: Kind::Subcommand });
        }
    }
    let arg = node.args.get(positional).or_else(|| node.args.last());
    match arg {
        Some(arg) => out.extend(arg_candidates(arg, word, request)),
        // 规格没写参数也没有子命令：当作文件。
        None if node.subcommands.is_empty() => out.extend(path_candidates(word, request, false)),
        None => {}
    }
    out
}

fn arg_candidates(arg: &Arg, word: &str, request: &Request) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = arg
        .suggestions
        .iter()
        .flat_map(|(names, description)| {
            names.iter().filter(|n| n.starts_with(word)).map(move |n| Candidate { text: n.clone(), description: description.clone(), kind: Kind::Value })
        })
        .collect();
    if request.local {
        for script in &arg.generators {
            out.extend(run_generator(script, request.cwd.as_deref()).into_iter().filter(|v| v.starts_with(word)).map(|text| Candidate {
                text,
                description: None,
                kind: Kind::Value,
            }));
        }
    }
    if arg.files || arg.folders {
        out.extend(path_candidates(word, request, arg.folders && !arg.files));
    }
    out
}

/// 跑生成器，输出按行拆开（`git branch` 的 `* ` 前缀去掉）。JSON 输出要专门解析，先不用。
fn run_generator(script: &[String], cwd: Option<&Path>) -> Vec<String> {
    let Some((program, args)) = script.split_first() else { return Vec::new() };
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let Ok(mut child) = command.spawn() else { return Vec::new() };
    let started = Instant::now();
    let mut stdout = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        if let Some(stdout) = stdout.as_mut() {
            let _ = stdout.take(1 << 20).read_to_end(&mut out);
        }
        out
    });
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < GENERATOR_TIMEOUT => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Vec::new();
            }
        }
    }
    let output = String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned();
    generator_lines(&output)
}

fn generator_lines(output: &str) -> Vec<String> {
    if output.trim_start().starts_with(['{', '[']) {
        return Vec::new();
    }
    output
        .lines()
        .map(|line| line.trim().trim_start_matches("* ").trim())
        .filter(|line| !line.is_empty() && !line.starts_with('(') && !line.contains(" -> "))
        .map(|line| line.strip_prefix("remotes/").unwrap_or(line).to_string())
        .collect()
}

fn path_candidates(word: &str, request: &Request, folders_only: bool) -> Vec<Candidate> {
    if !request.local {
        return Vec::new();
    }
    let (dir_part, name_prefix) = match word.rfind('/') {
        Some(index) => (&word[..=index], &word[index + 1..]),
        None => ("", word),
    };
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let dir = if dir_part.is_empty() {
        request.cwd.clone()
    } else if let Some(rest) = dir_part.strip_prefix("~/") {
        home.map(|home| home.join(rest))
    } else if dir_part.starts_with('/') {
        Some(PathBuf::from(dir_part))
    } else {
        request.cwd.as_ref().map(|cwd| cwd.join(dir_part))
    };
    let Some(dir) = dir else { return Vec::new() };
    let lower = name_prefix.to_lowercase();
    let mut out: Vec<Candidate> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            if name.starts_with('.') && !name_prefix.starts_with('.') {
                return None;
            }
            // macOS 文件名不分大小写，补全也不分。
            if !name.to_lowercase().starts_with(&lower) {
                return None;
            }
            let is_dir = std::fs::metadata(entry.path()).is_ok_and(|meta| meta.is_dir());
            if folders_only && !is_dir {
                return None;
            }
            Some(Candidate {
                text: format!("{dir_part}{name}{}", if is_dir { "/" } else { "" }),
                description: None,
                kind: if is_dir { Kind::Folder } else { Kind::File },
            })
        })
        .collect();
    out.sort_by(|a, b| (a.kind != Kind::Folder).cmp(&(b.kind != Kind::Folder)).then(a.text.to_lowercase().cmp(&b.text.to_lowercase())));
    out
}

// ---- 插入 ----

/// shell 里要转义的字符（`~` 只在词首要转义，词首的 `~/` 是家目录，保留）。
fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for (index, c) in text.chars().enumerate() {
        let special = matches!(c, ' ' | '\t' | '\'' | '"' | '\\' | '$' | '`' | '!' | '*' | '?' | '[' | ']' | '(' | ')' | '{' | '}' | ';' | '&' | '|' | '<' | '>' | '#')
            || (c == '~' && index == 0 && !text.starts_with("~/"));
        if special {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// 选中候选后要发给 shell 的字节：能接着已敲的内容往后补就只发后半段，否则先退格删掉这个词再输入。
/// 文件夹后面不加空格（接着补下一层），以 `=` 结尾的选项也不加。
pub fn insertion(typed: &str, candidate: &Candidate) -> Vec<u8> {
    let quoted = typed.starts_with(['\'', '"']);
    let mut wanted = if quoted {
        // 用户开了引号就接着在引号里补，补完把引号收上。
        let quote = &typed[..1];
        let close = if matches!(candidate.kind, Kind::Folder) { "" } else { quote };
        format!("{quote}{}{close}", candidate.text)
    } else {
        escape(&candidate.text)
    };
    if !matches!(candidate.kind, Kind::Folder) && !candidate.text.ends_with('=') {
        wanted.push(' ');
    }
    match wanted.strip_prefix(typed) {
        Some(rest) => rest.as_bytes().to_vec(),
        None => {
            let mut bytes = vec![0x7f; typed.chars().count()];
            bytes.extend(wanted.as_bytes());
            bytes
        }
    }
}

/// 只补到公共前缀（还没选定，不加空格、不收引号）：返回要发的字节和补完后这个词在命令行上的样子。
pub fn extension(typed: &str, prefix: &str) -> (Vec<u8>, String) {
    let partial = Candidate { text: prefix.to_string(), description: None, kind: Kind::Folder };
    let now = if typed.starts_with(['\'', '"']) { format!("{}{prefix}", &typed[..1]) } else { escape(prefix) };
    (insertion(typed, &partial), now)
}

/// 所有候选的公共前缀比已敲的长：Tab 先补到这里（同 zsh）。
pub fn common_prefix(candidates: &[Candidate]) -> Option<String> {
    let first = candidates.first()?;
    let mut prefix = first.text.clone();
    for candidate in &candidates[1..] {
        let common = prefix.chars().zip(candidate.text.chars()).take_while(|(a, b)| a == b).count();
        prefix = prefix.chars().take(common).collect();
    }
    Some(prefix)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> (String, String, String) {
        let w = split_words(line);
        (w.done.join(","), w.typed, w.word)
    }

    #[test]
    fn splits_like_a_shell() {
        let t = |done: &str, typed: &str, word: &str| (done.to_string(), typed.to_string(), word.to_string());
        assert_eq!(words("git che"), t("git", "che", "che"));
        assert_eq!(words("git checkout "), t("git,checkout", "", ""));
        assert_eq!(words("ls my\\ fi"), t("ls", "my\\ fi", "my fi"));
        assert_eq!(words("cat 'a b"), t("cat", "'a b", "a b"));
        assert_eq!(words("echo \"x\\\"y\" z"), t("echo,x\"y", "z", "z"));
        // 管道、&&之后重新从命令开始；sudo 和它的选项跳过。
        assert_eq!(words("ls | gr"), t("", "gr", "gr"));
        assert_eq!(words("make && sudo -E git pu"), t("git", "pu", "pu"));
    }

    fn spec_node(json: Value) -> Node {
        parse_node(&json)
    }

    #[test]
    fn walks_spec_subcommands_options_and_args() {
        let root = spec_node(serde_json::json!({
            "name": "tool",
            "options": [{ "names": ["-C"], "args": [{ "name": "dir", "template": ["folders"] }] }, { "names": ["--verbose", "-v"], "description": "more" }],
            "subcommands": [
                { "names": ["checkout", "co"], "description": "switch", "args": [{ "suggestions": [{ "names": ["-"], "description": "last" }, { "names": ["main"] }] }] },
                { "names": ["hidden"], "hidden": true },
                { "names": ["commit"], "options": [{ "names": ["--message", "-m"], "args": [{ "name": "msg" }] }] }
            ]
        }));
        assert_eq!(root.subcommands.len(), 2);
        assert_eq!(root.options[1].names, vec!["--verbose", "-v"]);
        assert!(root.options[0].args[0].folders && !root.options[0].args[0].files);
        assert_eq!(root.subcommands[0].args[0].suggestions[1].0, vec!["main"]);
    }

    #[test]
    fn real_git_spec_when_tty7_is_installed() {
        if tty7::completions_dir().is_none() {
            return;
        }
        let request = |line: &str| Request { line: line.into(), cwd: None, local: false };
        let texts = |line: &str| complete(&request(line)).candidates.into_iter().map(|c| c.text).collect::<Vec<_>>();
        assert!(texts("git che").contains(&"checkout".to_string()));
        assert!(texts("git commit --am").contains(&"--amend".to_string()));
        assert!(texts("gi").contains(&"git".to_string()));
        // 已经敲完整的词不再出现在候选里。
        assert!(!texts("git checkout").contains(&"checkout".to_string()));
    }

    #[test]
    fn completes_paths_relative_to_cwd() {
        let dir = std::env::temp_dir().join(format!("u-brain-complete-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Src Dir")).unwrap();
        std::fs::write(dir.join("src.rs"), "").unwrap();
        std::fs::write(dir.join(".hidden"), "").unwrap();
        let request = |line: &str| Request { line: line.into(), cwd: Some(dir.clone()), local: true };
        let result = complete(&request("cat s"));
        let texts: Vec<_> = result.candidates.iter().map(|c| (c.text.as_str(), c.kind)).collect();
        assert_eq!(texts, vec![("Src Dir/", Kind::Folder), ("src.rs", Kind::File)]);
        assert!(complete(&request("cat ")).candidates.iter().all(|c| !c.text.starts_with('.')));
        assert_eq!(complete(&request("cat .h")).candidates[0].text, ".hidden");
        // 跨设备会话不列本机文件。
        assert!(complete(&Request { line: "cat s".into(), cwd: Some(dir.clone()), local: false }).candidates.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn inserts_suffix_or_retypes_with_escaping() {
        let file = |text: &str| Candidate { text: text.into(), description: None, kind: Kind::File };
        let folder = Candidate { text: "Src Dir/".into(), description: None, kind: Kind::Folder };
        assert_eq!(insertion("sr", &file("src.rs")), b"c.rs ");
        assert_eq!(insertion("S", &folder), b"rc\\ Dir/");
        // 大小写不同：删掉重敲。
        assert_eq!(insertion("s", &folder), [b"\x7f".as_slice(), b"Src\\ Dir/"].concat());
        assert_eq!(insertion("'S", &folder), b"rc Dir/");
        assert_eq!(insertion("'s", &file("src.rs")), b"rc.rs' ");
        assert_eq!(insertion("--fo", &Candidate { text: "--format=".into(), description: None, kind: Kind::Option }), b"rmat=");
        assert_eq!(escape("~/a b"), "~/a\\ b");
        assert_eq!(escape("~x$(y)"), "\\~x\\$\\(y\\)");
    }

    #[test]
    fn common_prefix_and_generator_output() {
        let c = |text: &str| Candidate { text: text.into(), description: None, kind: Kind::Value };
        assert_eq!(common_prefix(&[c("feature/a"), c("feature/b")]).as_deref(), Some("feature/"));
        assert_eq!(common_prefix(&[]), None);
        assert_eq!(extension("fe", "feature/"), (b"ature/".to_vec(), "feature/".to_string()));
        assert_eq!(extension("my", "my file"), (b"\\ file".to_vec(), "my\\ file".to_string()));
        assert_eq!(
            generator_lines("* main\n  dev\n  remotes/origin/HEAD -> origin/main\n  remotes/origin/dev\n(HEAD detached at 1a2b)\n"),
            vec!["main", "dev", "origin/dev"]
        );
        assert!(generator_lines("[{\"a\":1}]").is_empty());
    }
}
