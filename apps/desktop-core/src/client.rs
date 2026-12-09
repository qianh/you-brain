use std::io::Read;
use std::time::Duration;

use crate::daemon::shared_shortcut;
use crate::notices::{parse_deck_notices, DeckNotices};
use crate::reminders::{parse_reminders_response, RemindersSnapshot};
use crate::status_view::{parse_status_json, StatusSnapshot};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientError {
    Unreachable,
    Status(u16),
    BadBody,
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unreachable => formatter.write_str("无法连接 daemon"),
            Self::Status(code) => write!(formatter, "daemon 返回 HTTP {code}"),
            Self::BadBody => formatter.write_str("daemon 返回的不是 JSON"),
        }
    }
}

pub struct LoopbackClient {
    base: String,
    token: String,
    agent: ureq::Agent,
}

impl LoopbackClient {
    pub fn new(port: u16, token: &str) -> Self {
        Self {
            base: format!("http://127.0.0.1:{port}"),
            token: token.to_string(),
            agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(2))
                .timeout_read(Duration::from_secs(4))
                .redirects(0)
                .build(),
        }
    }

    pub fn get_status(&self) -> Result<StatusSnapshot, ClientError> {
        parse_status_json(&self.get_text("/api/status")?).map_err(|_| ClientError::BadBody)
    }

    /// HTTP status of a loopback GET. `None` when the socket never answered.
    pub fn http_status(&self, path: &str) -> Option<u16> {
        match self
            .agent
            .get(&format!("{}{path}", self.base))
            .set("Authorization", &self.authorization())
            .call()
        {
            Ok(response) => Some(response.status()),
            Err(ureq::Error::Status(code, _)) => Some(code),
            Err(ureq::Error::Transport(_)) => None,
        }
    }

    pub fn reminders(&self) -> Result<RemindersSnapshot, ClientError> {
        parse_reminders_response(&self.get_text("/api/reminders")?)
            .map_err(|_| ClientError::BadBody)
    }

    /// 终端会话提醒（`GET /api/deck/notices`）。
    pub fn deck_notices(&self) -> Result<DeckNotices, ClientError> {
        parse_deck_notices(&self.get_text("/api/deck/notices")?).map_err(|_| ClientError::BadBody)
    }

    /// `POST /api/activity` with `{}`. The daemon stamps the time.
    pub fn report_activity(&self) -> Result<(), ClientError> {
        let response = self
            .agent
            .post(&format!("{}/api/activity", self.base))
            .set("Authorization", &self.authorization())
            .set("Content-Type", "application/json")
            .send_bytes(b"{}")
            .map_err(classify_transport)?;
        if !(200..300).contains(&response.status()) {
            return Err(ClientError::Status(response.status()));
        }
        Ok(())
    }

    pub fn shared_shortcut(&self) -> Result<Option<String>, ClientError> {
        Ok(shared_shortcut(&self.get_json("/api/config")?))
    }

    /// 界面偏好的一个键（`GET /api/ui-prefs`）；没设过为 `None`。
    pub fn ui_pref(&self, key: &str) -> Result<Option<String>, ClientError> {
        Ok(ui_pref_value(&self.get_json("/api/ui-prefs")?, key))
    }

    pub fn sync(&self) -> Result<(), ClientError> {
        let response = self
            .agent
            .post(&format!("{}/api/actions/sync", self.base))
            .set("Authorization", &self.authorization())
            .send_bytes(&[])
            .map_err(classify_transport)?;
        if !(200..300).contains(&response.status()) {
            return Err(ClientError::Status(response.status()));
        }
        Ok(())
    }

    pub fn open_events(&self) -> Result<Box<dyn Read + Send>, ClientError> {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(2))
            .timeout_read(Duration::from_secs(120))
            .redirects(0)
            .build();
        let response = agent
            .get(&format!("{}/api/events", self.base))
            .set("Authorization", &self.authorization())
            .set("Accept", "text/event-stream")
            .call()
            .map_err(classify_transport)?;
        if response.status() != 200 {
            return Err(ClientError::Status(response.status()));
        }
        Ok(Box::new(response.into_reader()))
    }

    /// 任一 loopback GET 接口的 JSON（原生顶栏读状态、用量、偏好、配置用）。
    pub fn get_json(&self, path: &str) -> Result<serde_json::Value, ClientError> {
        let body = self.get_text(path)?;
        serde_json::from_str(&body).map_err(|_| ClientError::BadBody)
    }

    /// 写操作（`POST`/`PUT` 一个 JSON）。失败时带上 daemon 给的错误说明，可直接给用户看。
    pub fn send_json(&self, method: &str, path: &str, body: &serde_json::Value) -> Result<serde_json::Value, String> {
        let response = self
            .agent
            .request(method, &format!("{}{path}", self.base))
            .set("Authorization", &self.authorization())
            .set("Content-Type", "application/json")
            .send_string(&body.to_string());
        written(response)
    }

    /// 同 `send_json`，但等待时间由调用方定：开始任务要建工作区并派发到 T3，可能超过默认的几秒。
    pub fn send_json_within(&self, method: &str, path: &str, body: &serde_json::Value, wait: Duration) -> Result<serde_json::Value, String> {
        let response = self
            .agent
            .request(method, &format!("{}{path}", self.base))
            .timeout(wait)
            .set("Authorization", &self.authorization())
            .set("Content-Type", "application/json")
            .send_string(&body.to_string());
        written(response)
    }

    /// 上传一段原始字节（如粘贴的图片），按 `content_type` 区分类型。远程设备可能慢，等 30 秒。
    pub fn post_bytes(&self, path: &str, content_type: &str, body: &[u8]) -> Result<serde_json::Value, String> {
        let response = self
            .agent
            .post(&format!("{}{path}", self.base))
            .timeout(Duration::from_secs(30))
            .set("Authorization", &self.authorization())
            .set("Content-Type", content_type)
            .send_bytes(body);
        written(response)
    }

    fn get_text(&self, path: &str) -> Result<String, ClientError> {
        let response = self
            .agent
            .get(&format!("{}{path}", self.base))
            .set("Authorization", &self.authorization())
            .call()
            .map_err(classify_transport)?;
        let status = response.status();
        if !(200..300).contains(&status) {
            return Err(ClientError::Status(status));
        }
        response.into_string().map_err(|_| ClientError::BadBody)
    }

    fn authorization(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

fn classify_transport(error: ureq::Error) -> ClientError {
    match error {
        ureq::Error::Status(code, _) => ClientError::Status(code),
        ureq::Error::Transport(_) => ClientError::Unreachable,
    }
}

/// 写操作的结果：2xx 返回 JSON（空响应当 null）；daemon 拒绝时取它的 `error.message`。
fn written(response: Result<ureq::Response, ureq::Error>) -> Result<serde_json::Value, String> {
    match response {
        Ok(response) => {
            let text = response.into_string().map_err(|_| ClientError::BadBody.to_string())?;
            if text.trim().is_empty() {
                return Ok(serde_json::Value::Null);
            }
            serde_json::from_str(&text).map_err(|_| ClientError::BadBody.to_string())
        }
        Err(ureq::Error::Status(code, response)) => {
            let body = response.into_string().unwrap_or_default();
            Err(error_message(&body).unwrap_or_else(|| ClientError::Status(code).to_string()))
        }
        Err(ureq::Error::Transport(_)) => Err(ClientError::Unreachable.to_string()),
    }
}

/// daemon 的错误响应 `{"error":{"code","message"}}` 里的说明。
fn error_message(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    value.get("error")?.get("message")?.as_str().map(str::to_string).filter(|message| !message.is_empty())
}

/// `{"prefs": {...}}` 里取一个字符串键。
fn ui_pref_value(body: &serde_json::Value, key: &str) -> Option<String> {
    body.get("prefs")?.get(key)?.as_str().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::{error_message, ui_pref_value};

    #[test]
    fn reads_daemon_error_messages() {
        assert_eq!(error_message(r#"{"error":{"code":"INVALID_INPUT","message":"图片超过 10 MB"}}"#).as_deref(), Some("图片超过 10 MB"));
        assert_eq!(error_message("<html>"), None);
        assert_eq!(error_message(r#"{"error":{"message":""}}"#), None);
    }

    #[test]
    fn reads_one_ui_pref() {
        let body = serde_json::json!({ "prefs": { "you-brain-theme": "dark", "n": 3 } });
        assert_eq!(ui_pref_value(&body, "you-brain-theme").as_deref(), Some("dark"));
        assert_eq!(ui_pref_value(&body, "missing"), None);
        assert_eq!(ui_pref_value(&body, "n"), None);
        assert_eq!(ui_pref_value(&serde_json::json!({}), "you-brain-theme"), None);
    }
}
