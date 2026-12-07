//! 读 daemon.json 拿端口和令牌，调本机 daemon 接口。令牌只放在内存里，不打印。

use std::path::PathBuf;

use anyhow::{Context as _, Result, anyhow};
use serde::Deserialize;

#[derive(Clone)]
pub struct Endpoint {
    pub port: u16,
    pub token: String,
}

#[derive(Deserialize)]
struct DaemonJson {
    port: u16,
    token: String,
}

fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("YOU_BRAIN_DATA_DIR") {
        return PathBuf::from(dir);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    PathBuf::from(home).join("Library/Application Support/you-brain")
}

impl Endpoint {
    pub fn read() -> Result<Self> {
        let path = data_dir().join("daemon.json");
        let text = std::fs::read_to_string(&path).with_context(|| format!("读不到 {}", path.display()))?;
        let parsed: DaemonJson = serde_json::from_str(&text).context("daemon.json 格式不对")?;
        Ok(Self { port: parsed.port, token: parsed.token })
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn get_json(&self, path: &str) -> Result<serde_json::Value> {
        let response = ureq::get(&format!("{}{}", self.origin(), path))
            .set("authorization", &format!("Bearer {}", self.token))
            .timeout(std::time::Duration::from_secs(10))
            .call()
            .map_err(|error| anyhow!("请求 {path} 失败：{error}"))?;
        Ok(serde_json::from_str(&response.into_string()?)?)
    }
}

#[derive(Clone, Debug)]
pub struct Session {
    pub pane: u32,
    pub label: String,
    pub agent: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Appearance {
    /// tty7 配置的字体列表，按顺序取本机装了的第一个。
    pub families: Vec<String>,
    pub font_size: f32,
    pub line_height: f32,
}

impl Default for Appearance {
    fn default() -> Self {
        Self { families: vec!["Menlo".into()], font_size: 12.0, line_height: 1.2 }
    }
}

/// `"JetBrains Mono", Menlo, monospace` 拆成字体名列表（去掉通用的 monospace）。
fn families(css: &str) -> Vec<String> {
    css.split(',')
        .map(|name| name.trim().trim_matches(|c| c == '"' || c == '\'').trim().to_string())
        .filter(|name| !name.is_empty() && name != "monospace")
        .collect()
}

pub fn sessions(endpoint: &Endpoint) -> Result<(Vec<Session>, Appearance)> {
    let view = endpoint.get_json("/api/deck/tty7/sessions")?;
    let mut list = Vec::new();
    for item in view["sessions"].as_array().into_iter().flatten() {
        let Some(pane) = item["pane"].as_u64() else { continue };
        let label = item["tabLabel"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| item["cwd"].as_str().unwrap_or("").rsplit('/').next().unwrap_or("").to_string());
        list.push(Session { pane: pane as u32, label, agent: item["agent"].as_str().map(str::to_string) });
    }
    let mut appearance = Appearance::default();
    if let Some(a) = view.get("appearance").filter(|a| !a.is_null()) {
        let list = a["fontFamily"].as_str().map(families).unwrap_or_default();
        if !list.is_empty() {
            appearance.families = list;
        }
        if let Some(size) = a["fontSize"].as_f64() {
            appearance.font_size = size as f32;
        }
        if let Some(height) = a["lineHeight"].as_f64() {
            appearance.line_height = height as f32;
        }
    }
    Ok((list, appearance))
}

#[cfg(test)]
mod tests {
    use super::families;

    #[test]
    fn splits_font_families() {
        assert_eq!(families("\"JetBrains Mono\", Menlo, monospace"), vec!["JetBrains Mono", "Menlo"]);
        assert!(families("monospace").is_empty());
    }
}
