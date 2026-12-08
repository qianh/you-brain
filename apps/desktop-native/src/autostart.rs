//! 开机启动：和 Tauri 壳（tauri-plugin-autostart 的 LaunchAgent 方式）一样，在
//! `~/Library/LaunchAgents/<应用名>.plist` 放一个登录时运行本程序的启动项；关掉就删掉它。
//! 只有从 .app 里运行才设置：开发运行的二进制不该登记成开机启动。

use std::path::{Path, PathBuf};

/// 按 `shell.json` 的 `autostart`（没写时默认开，同 Tauri 壳）设置开机启动。
pub fn apply(enabled: bool) {
    let Some((label, exe)) = bundled_app() else { return };
    let Some(home) = std::env::var_os("HOME") else { return };
    let path = Path::new(&home).join("Library/LaunchAgents").join(format!("{label}.plist"));
    let result = if enabled {
        let content = plist(&label, &exe);
        if std::fs::read_to_string(&path).is_ok_and(|current| current == content) {
            return;
        }
        path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| std::fs::write(&path, content))
    } else {
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    };
    if let Err(error) = result {
        eprintln!("u-brain-native: 开机自启设置失败：{error}");
    }
}

/// `.../U-Brain Native.app/Contents/MacOS/exe` → (`U-Brain Native`, exe)；不在 .app 里为 None。
fn bundled_app() -> Option<(String, PathBuf)> {
    let exe = std::env::current_exe().ok()?;
    let bundle = exe.parent()?.parent()?.parent()?;
    let name = bundle.file_name()?.to_str()?.strip_suffix(".app")?.to_string();
    (exe.parent()?.file_name()? == "MacOS").then_some((name, exe))
}

fn plist(label: &str, exe: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#,
        escape(label),
        escape(&exe.to_string_lossy())
    )
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plist_runs_the_app_at_login() {
        let text = plist("U-Brain Native", Path::new("/Applications/U-Brain Native.app/Contents/MacOS/u-brain-native"));
        assert!(text.contains("<string>U-Brain Native</string>"));
        assert!(text.contains("<string>/Applications/U-Brain Native.app/Contents/MacOS/u-brain-native</string>"));
        assert!(text.contains("<key>RunAtLoad</key>\n  <true/>"));
    }

    #[test]
    fn escapes_xml() {
        assert_eq!(escape(r#"a&b<"c">"#), "a&amp;b&lt;&quot;c&quot;&gt;");
    }
}
