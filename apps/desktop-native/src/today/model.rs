//! 「今日」页读到的数据：`/api/today`、`/api/topics`、`/api/status` 里用到的字段。

use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conclusion {
    pub id: String,
    pub text: String,
    pub ts: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Todo {
    pub id: String,
    pub text: String,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub key: String,
    pub source: String,
    pub device: String,
    pub file_id: Option<String>,
    pub title: String,
    pub summary: String,
    pub started_at: Option<String>,
    pub updated_at: Option<String>,
    pub msg_count: Option<u64>,
    pub topic_id: Option<String>,
    pub topic_name: Option<String>,
    pub conclusions: Vec<Conclusion>,
    pub todos: Vec<Todo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Day {
    pub date: String,
    pub time_zone: String,
    pub sessions: Vec<Session>,
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn optional(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

pub fn parse_day(value: &Value) -> Day {
    let sessions = value.get("sessions").and_then(Value::as_array).map(|items| items.iter().filter_map(parse_session).collect()).unwrap_or_default();
    Day { date: text(value, "date"), time_zone: text(value, "timeZone"), sessions }
}

fn parse_session(value: &Value) -> Option<Session> {
    let key = value.get("sessionKey")?.as_str()?.to_string();
    let conclusions = value
        .get("conclusions")
        .and_then(Value::as_array)
        .map(|items| items.iter().map(|item| Conclusion { id: text(item, "conclusionId"), text: text(item, "text"), ts: text(item, "ts") }).collect())
        .unwrap_or_default();
    let todos = value
        .get("todos")
        .and_then(Value::as_array)
        .map(|items| items.iter().map(|item| Todo { id: text(item, "todoId"), text: text(item, "text"), status: text(item, "status") }).collect())
        .unwrap_or_default();
    Some(Session {
        key,
        source: text(value, "source"),
        device: text(value, "device"),
        file_id: optional(value, "fileId").filter(|id| !id.is_empty()),
        title: text(value, "title"),
        summary: text(value, "summary"),
        started_at: optional(value, "startedAt"),
        updated_at: optional(value, "updatedAt"),
        msg_count: value.get("msgCount").and_then(Value::as_u64),
        topic_id: optional(value, "topicId"),
        topic_name: optional(value, "topicName"),
        conclusions,
        todos,
    })
}

/// 话题所在的区（活跃或历史），用来决定点话题打开哪个列表。
pub fn parse_topic_zones(value: &Value) -> Vec<(String, String)> {
    value
        .get("topics")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| Some((item.get("topicId")?.as_str()?.to_string(), item.get("zone").and_then(Value::as_str).unwrap_or("active").to_string()))).collect())
        .unwrap_or_default()
}

/// 话题编号和名字（`/api/topics`），缺名字的用空串。
pub fn parse_topic_names(value: &Value) -> Vec<(String, String)> {
    value
        .get("topics")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| Some((item.get("topicId")?.as_str()?.to_string(), item.get("name").and_then(Value::as_str).unwrap_or("").to_string()))).collect())
        .unwrap_or_default()
}

/// 状态里今日页用到的几项。
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct StatusView {
    pub drive_reachable: Option<bool>,
    pub account_email: Option<String>,
    pub warning_codes: Vec<String>,
    pub last_sync_at: Option<String>,
    /// 待上传的会话数。
    pub upload_pending: u64,
    /// 已解析、还没处理完的会话数。
    pub capture_parsed: u64,
}

pub fn parse_status(value: &Value) -> StatusView {
    StatusView {
        drive_reachable: value.pointer("/drive/reachable").and_then(Value::as_bool),
        account_email: value.pointer("/drive/accountEmail").and_then(Value::as_str).map(str::to_string),
        warning_codes: value.get("warnings").and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.get("code").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default(),
        last_sync_at: value.pointer("/sync/lastSyncAt").and_then(Value::as_str).map(str::to_string),
        upload_pending: value.pointer("/upload/pending").and_then(Value::as_u64).unwrap_or(0),
        capture_parsed: value.pointer("/capture/parsed").and_then(Value::as_u64).unwrap_or(0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn day_keeps_sessions_with_a_key() {
        let day = parse_day(&json!({
            "date": "2026-12-09", "timeZone": "Asia/Shanghai",
            "sessions": [
                { "sessionKey": "a", "source": "codex", "device": "d1", "fileId": "", "title": "T", "summary": "S", "startedAt": null, "updatedAt": "2026-12-09T01:00:00Z",
                  "msgCount": 12, "topicId": "t1", "topicName": "话题", "conclusions": [{ "conclusionId": "c1", "text": "结论", "ts": "2026-12-09T01:00:00Z" }],
                  "todos": [{ "todoId": "x", "text": "待办", "status": "open" }] },
                { "source": "没有键的丢弃" },
            ]
        }));
        assert_eq!((day.date.as_str(), day.time_zone.as_str(), day.sessions.len()), ("2026-12-09", "Asia/Shanghai", 1));
        let session = &day.sessions[0];
        assert_eq!((session.file_id.clone(), session.msg_count, session.topic_id.as_deref(), session.started_at.clone()), (None, Some(12), Some("t1"), None));
        assert_eq!((session.conclusions[0].text.as_str(), session.todos[0].status.as_str()), ("结论", "open"));
        assert!(parse_day(&json!({})).sessions.is_empty());
    }

    #[test]
    fn status_and_topics() {
        let status = parse_status(&json!({
            "drive": { "reachable": false, "accountEmail": "a@b.c" }, "warnings": [{ "code": "LLM_X" }, { "message": "无码" }],
            "sync": { "lastSyncAt": "2026-12-09T01:00:00Z" }, "upload": { "pending": 3 }, "capture": { "parsed": 2 }
        }));
        assert_eq!((status.drive_reachable, status.account_email.as_deref(), status.warning_codes.clone(), status.upload_pending, status.capture_parsed), (Some(false), Some("a@b.c"), vec!["LLM_X".to_string()], 3, 2));
        assert_eq!(parse_status(&json!({})), StatusView::default());
        assert_eq!(parse_topic_zones(&json!({ "topics": [{ "topicId": "t1", "zone": "history" }, { "topicId": "t2" }, {}] })), vec![("t1".to_string(), "history".to_string()), ("t2".to_string(), "active".to_string())]);
    }
}
