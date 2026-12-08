//! shell 集成标记：tty7 的 shell 集成在输出里发 OSC 133（`A` 提示符开始、`B` 输入开始、
//! `C;<命令>` 开始执行、`D;<退出码>` 结束、`V;1/0` 是否 vi 模式）和 OSC 7（当前目录）。
//! 命令提示、补全菜单靠它们知道光标是不是停在命令行上、输入从哪一格开始。
//!
//! 输出是一块一块到的，标记可能被拆在两块里，所以识别器跨块保留状态。这些字节照样交给
//! alacritty（它不认识就忽略），这里只负责告诉调用方「这一块的第几个字节处有个标记」。

/// OSC 正文最多收这么长；再长的不是 133/7（命令原文 tty7 已截到 512 字节，转义后最多三倍）。
const MAX_OSC: usize = 4096;

#[derive(Clone, Debug, PartialEq)]
pub enum Mark {
    PromptStart,
    InputStart,
    /// 命令开始执行，带命令原文（旧版集成可能不带）。
    Command(Option<String>),
    /// 命令结束，带退出码。
    Finished(Option<i32>),
    ViMode(bool),
    Cwd(String),
}

#[derive(Default)]
enum State {
    #[default]
    Ground,
    Esc,
    Osc(Vec<u8>),
    /// OSC 里遇到 ESC，下一个字节是 `\` 就是 ST 结束。
    OscEsc(Vec<u8>),
}

#[derive(Default)]
pub struct Scanner {
    state: State,
}

impl Scanner {
    /// 找出这一块里的标记：返回（标记最后一个字节之后的偏移，标记）。
    pub fn scan(&mut self, bytes: &[u8]) -> Vec<(usize, Mark)> {
        let mut marks = Vec::new();
        for (index, &byte) in bytes.iter().enumerate() {
            let state = std::mem::take(&mut self.state);
            self.state = match state {
                State::Ground | State::Esc if byte == 0x1b => State::Esc,
                State::Ground => State::Ground,
                State::Esc if byte == b']' => State::Osc(Vec::new()),
                State::Esc => State::Ground,
                State::Osc(body) | State::OscEsc(body) if byte == 0x07 => {
                    if let Some(mark) = parse(&body) {
                        marks.push((index + 1, mark));
                    }
                    State::Ground
                }
                State::OscEsc(body) if byte == b'\\' => {
                    if let Some(mark) = parse(&body) {
                        marks.push((index + 1, mark));
                    }
                    State::Ground
                }
                // ESC 后面不是 `\`：这个 OSC 作废，ESC 开始新的序列。
                State::OscEsc(_) => {
                    if byte == b']' {
                        State::Osc(Vec::new())
                    } else {
                        State::Ground
                    }
                }
                State::Osc(body) if byte == 0x1b => State::OscEsc(body),
                // CAN、SUB 取消序列。
                State::Osc(_) if byte == 0x18 || byte == 0x1a => State::Ground,
                State::Osc(mut body) => {
                    if body.len() < MAX_OSC {
                        body.push(byte);
                    }
                    State::Osc(body)
                }
            };
        }
        marks
    }
}

fn parse(body: &[u8]) -> Option<Mark> {
    if body.len() >= MAX_OSC {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    if let Some(rest) = text.strip_prefix("133;") {
        let (kind, params) = rest.split_once(';').unwrap_or((rest, ""));
        return match kind {
            "A" => Some(Mark::PromptStart),
            "B" => Some(Mark::InputStart),
            "C" => Some(Mark::Command((!params.is_empty()).then(|| percent_decode(params)))),
            "D" => Some(Mark::Finished(params.split(';').next().and_then(|code| code.trim().parse().ok()))),
            "V" => Some(Mark::ViMode(params.starts_with('1'))),
            _ => None,
        };
    }
    if let Some(uri) = text.strip_prefix("7;") {
        let rest = uri.strip_prefix("file://")?;
        let path = &rest[rest.find('/')?..];
        return Some(Mark::Cwd(percent_decode(path)));
    }
    None
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = |byte: u8| (byte as char).to_digit(16);
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan_all(chunks: &[&[u8]]) -> Vec<(usize, usize, Mark)> {
        let mut scanner = Scanner::default();
        chunks
            .iter()
            .enumerate()
            .flat_map(|(chunk, bytes)| scanner.scan(bytes).into_iter().map(move |(end, mark)| (chunk, end, mark)))
            .collect()
    }

    #[test]
    fn finds_prompt_marks_with_offsets() {
        let out = b"\x1b]133;A\x07hong % \x1b]133;B\x07ls";
        assert_eq!(scan_all(&[out]), vec![(0, 8, Mark::PromptStart), (0, 23, Mark::InputStart)]);
    }

    #[test]
    fn decodes_command_exit_mode_and_cwd() {
        let out = b"\x1b]133;C;echo 100%25 done%0Anext\x07\x1b]133;D;130\x07\x1b]133;V;1\x1b\\\x1b]7;file://Mac.local/tmp/a%20b\x07";
        let marks: Vec<Mark> = scan_all(&[out]).into_iter().map(|(_, _, mark)| mark).collect();
        assert_eq!(
            marks,
            vec![
                Mark::Command(Some("echo 100% done\nnext".into())),
                Mark::Finished(Some(130)),
                Mark::ViMode(true),
                Mark::Cwd("/tmp/a b".into()),
            ]
        );
        assert_eq!(scan_all(&[b"\x1b]133;C\x07\x1b]133;D\x07"]).into_iter().map(|(_, _, m)| m).collect::<Vec<_>>(), vec![
            Mark::Command(None),
            Mark::Finished(None)
        ]);
    }

    #[test]
    fn marks_split_across_chunks() {
        let marks = scan_all(&[b"abc\x1b", b"]13", b"3;B\x1b", b"\\x"]);
        assert_eq!(marks, vec![(3, 1, Mark::InputStart)]);
    }

    #[test]
    fn ignores_other_and_broken_sequences() {
        // 标题、OSC 8 链接、CSI、被 CAN 取消的、ESC 打断的都不算。
        let out = b"\x1b]0;title\x07\x1b]8;;http://x\x07\x1b[31m\x1b]133;A\x18\x1b]133;B\x1b[0m";
        assert!(scan_all(&[out]).is_empty());
        let long = [b"\x1b]133;C;".as_slice(), &vec![b'x'; MAX_OSC + 10], b"\x07"].concat();
        assert!(scan_all(&[&long]).is_empty());
        // 坏掉的百分号转义原样保留。
        assert_eq!(scan_all(&[b"\x1b]133;C;a%zz%4\x07"])[0].2, Mark::Command(Some("a%zz%4".into())));
        assert_eq!(scan_all(&["\x1b]133;C;中%文\x07".as_bytes()])[0].2, Mark::Command(Some("中%文".into())));
    }
}
