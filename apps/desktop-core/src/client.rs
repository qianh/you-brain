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

    pub fn community_alerts(&self) -> Result<Vec<String>, ClientError> {
        let items = self.get_json("/api/community/alerts")?;
        Ok(items.as_array().ok_or(ClientError::BadBody)?.iter()
            .filter_map(|item| item.get("id")?.as_str().map(|id| format!("community-{id}")))
            .collect())
    }

    pub fn reminders(&self) -> Result<RemindersSnapshot, ClientError> {
        parse_reminders_response(&self.get_text("/api/reminders")?)
            .map_err(|_| ClientError::BadBody)
    }

    /// 外部任务提醒（`GET /api/deck/notices`）。
    pub fn deck_notices(&self) -> Result<DeckNotices, ClientError> {
        parse_deck_notices(&self.get_text("/api/deck/notices")?).map_err(|_| ClientError::BadBody)
    }

    /// 新邮件提醒（`GET /api/mail/notices`），形状和会话提醒相同。
    pub fn mail_notices(&self) -> Result<DeckNotices, ClientError> {
        parse_deck_notices(&self.get_text("/api/mail/notices")?).map_err(|_| ClientError::BadBody)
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

    /// 同 `get_json`，但等待时间由调用方定：读远端设备的数据要经中转，比本机慢。
    pub fn get_json_within(&self, path: &str, wait: Duration) -> Result<serde_json::Value, ClientError> {
        let response = self
            .agent
            .get(&format!("{}{path}", self.base))
            .timeout(wait)
            .set("Authorization", &self.authorization())
            .call()
            .map_err(classify_transport)?;
        let status = response.status();
        if !(200..300).contains(&status) {
            return Err(ClientError::Status(status));
        }
        let body = response.into_string().map_err(|_| ClientError::BadBody)?;
        serde_json::from_str(&body).map_err(|_| ClientError::BadBody)
    }

    /// 读一个 JSON，失败时带上 daemon 给的错误说明（如钉钉读取失败的原因），可直接给用户看。
    pub fn read_json(&self, path: &str, wait: Duration) -> Result<serde_json::Value, String> {
        written(self.agent.get(&format!("{}{path}", self.base)).timeout(wait).set("Authorization", &self.authorization()).call())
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

    /// 带附件的写操作：`task` 字段放 JSON，每个附件一个 `images` 字段（同网页 `taskMutationBody`）。
    pub fn send_multipart(
        &self,
        method: &str,
        path: &str,
        task: &serde_json::Value,
        files: &[Attachment],
        wait: Duration,
    ) -> Result<serde_json::Value, String> {
        let boundary = format!("----u-brain-{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_nanos()));
        let body = multipart_body(&boundary, &task.to_string(), files);
        let response = self
            .agent
            .request(method, &format!("{}{path}", self.base))
            .timeout(wait)
            .set("Authorization", &self.authorization())
            .set("Content-Type", &format!("multipart/form-data; boundary={boundary}"))
            .send_bytes(&body);
        written(response)
    }

    /// 下载一段二进制（任务附件）。失败时给出可直接显示的说明。
    pub fn get_bytes(&self, path: &str, wait: Duration) -> Result<Vec<u8>, String> {
        let response = self
            .agent
            .get(&format!("{}{path}", self.base))
            .timeout(wait)
            .set("Authorization", &self.authorization())
            .call()
            .map_err(|error| match error {
                ureq::Error::Status(code, _) => ClientError::Status(code).to_string(),
                ureq::Error::Transport(_) => ClientError::Unreachable.to_string(),
            })?;
        let mut bytes = Vec::new();
        response.into_reader().take(64 * 1024 * 1024).read_to_end(&mut bytes).map_err(|_| ClientError::BadBody.to_string())?;
        Ok(bytes)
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

/// 上传的附件。
pub struct Attachment {
    pub name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// `multipart/form-data` 请求体：`task` 字段在前，附件按顺序跟在后面。
pub fn multipart_body(boundary: &str, task_json: &str, files: &[Attachment]) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"task\"\r\n\r\n{task_json}\r\n").as_bytes());
    for file in files {
        // 文件名里的引号和换行会破坏头部，换成下划线。
        let name: String = file.name.chars().map(|character| if matches!(character, '"' | '\r' | '\n' | '\\') { '_' } else { character }).collect();
        let mime: String = file.mime_type.chars().filter(|character| !character.is_control()).collect();
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"images\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(&file.bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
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
    use super::{error_message, multipart_body, ui_pref_value, Attachment};

    #[test]
    fn multipart_body_has_the_task_field_then_each_file() {
        let files = [Attachment { name: "a\"b.png".into(), mime_type: "image/png".into(), bytes: vec![1, 2, 3] }];
        let body = multipart_body("B", "{\"title\":\"x\"}", &files);
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with("--B\r\nContent-Disposition: form-data; name=\"task\"\r\n\r\n{\"title\":\"x\"}\r\n--B\r\n"));
        assert!(text.contains("name=\"images\"; filename=\"a_b.png\"\r\nContent-Type: image/png\r\n\r\n"));
        assert!(body.ends_with(b"\x01\x02\x03\r\n--B--\r\n"));
        assert_eq!(multipart_body("B", "{}", &[]), b"--B\r\nContent-Disposition: form-data; name=\"task\"\r\n\r\n{}\r\n--B--\r\n");
    }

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
