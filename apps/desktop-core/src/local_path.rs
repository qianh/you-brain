//! 网页里点本地路径时由桌面壳打开：文件按默认程序打开，目录在 Finder 里打开，
//! 不在白名单里的类型（可执行文件、脚本、安装包、.app 等）只定位不启动。两个壳共用。

use std::path::PathBuf;

/// 直接用系统默认程序打开的文件类型;其余(可执行文件、脚本、安装包、.app 等)只在 Finder 里定位,
/// 免得页面里的一段路径文字就能启动程序。
pub const OPENABLE_EXTENSIONS: &[&str] = &[
    "html", "htm", "md", "markdown", "txt", "log", "pdf", "json", "csv", "tsv", "xml", "yaml", "yml",
    "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "mp3", "m4a", "wav", "mp4", "mov",
    "doc", "docx", "xls", "xlsx", "ppt", "pptx", "key", "pages", "numbers",
];

/// 知识库里点行内代码形式的本地路径:文件按默认程序打开,目录在 Finder 里打开,
/// 不在白名单里的类型只定位不打开。路径不存在时返回错误,由页面提示。
pub fn open(path: &str) -> Result<(), String> {
    let raw = path.trim();
    let expanded = match raw.strip_prefix("~/") {
        Some(rest) => match std::env::var_os("HOME") {
            Some(home) => PathBuf::from(home).join(rest),
            None => return Err("无法解析 ~".to_string()),
        },
        None => PathBuf::from(raw),
    };
    if !expanded.is_absolute() {
        return Err("只支持绝对路径".to_string());
    }
    let resolved = expanded
        .canonicalize()
        .map_err(|_| "路径不存在".to_string())?;
    let openable = resolved.is_dir()
        || resolved
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| OPENABLE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
            .unwrap_or(false);
    // 带 .app 之类后缀的目录是应用包:只定位,不启动。
    let is_bundle = resolved.is_dir()
        && resolved
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| !ext.is_empty())
            .unwrap_or(false);
    let reveal = !openable || is_bundle;
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        if reveal {
            command.arg("-R");
        }
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("explorer");
        if reveal {
            command.arg("/select,");
        }
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = {
        let _ = reveal;
        std::process::Command::new("xdg-open")
    };
    command
        .arg(&resolved)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("打开失败: {err}"))
}

#[cfg(test)]
mod tests {
    use super::open;

    #[test]
    fn refuses_relative_and_missing_paths_without_opening_anything() {
        assert_eq!(open("notes/today.md"), Err("只支持绝对路径".to_string()));
        assert_eq!(open("  "), Err("只支持绝对路径".to_string()));
        assert_eq!(open("/definitely/not/here/u-brain-test.md"), Err("路径不存在".to_string()));
    }
}
