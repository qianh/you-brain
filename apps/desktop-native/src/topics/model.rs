//! 话题页读到的数据：`/api/topics`（列表）和 `/api/topics/<id>`（详情）。

use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active,
    FollowUp,
    Done,
    Parked,
}

impl Status {
    pub const ALL: [Status; 4] = [Status::Active, Status::FollowUp, Status::Done, Status::Parked];

    pub fn parse(value: &str) -> Status {
        match value {
            "follow_up" => Status::FollowUp,
            "done" => Status::Done,
            "parked" => Status::Parked,
            _ => Status::Active,
        }
    }

    #[allow(dead_code)] // 写操作（改状态）用
    pub fn wire(self) -> &'static str {
        match self {
            Status::Active => "active",
            Status::FollowUp => "follow_up",
            Status::Done => "done",
            Status::Parked => "parked",
        }
    }

    /// 文案键（`statusActiveLabel` 等）。
    pub fn label_key(self) -> &'static str {
        match self {
            Status::Active => "statusActiveLabel",
            Status::FollowUp => "statusFollowLabel",
            Status::Done => "statusDoneLabel",
            Status::Parked => "statusParkedLabel",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Zone {
    Active,
    History,
}

impl Zone {
    pub fn parse(value: &str) -> Zone {
        if value == "history" { Zone::History } else { Zone::Active }
    }

    pub fn path(self) -> &'static str {
        match self {
            Zone::Active => "/topics",
            Zone::History => "/topics/history",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TopicItem {
    pub id: String,
    pub name: String,
    pub aliases: Vec<String>,
    pub status: Status,
    pub summary: String,
    pub next_step: String,
    pub last_active: Option<String>,
    pub zone: Zone,
    pub open_todo_count: u64,
    /// 旧 daemon 的列表不带会话数。
    pub session_count: Option<u64>,
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn optional(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn aliases(value: &Value) -> Vec<String> {
    value.get("aliases").and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

pub fn parse_topics(value: &Value) -> Vec<TopicItem> {
    value
        .get("topics")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    Some(TopicItem {
                        id: item.get("topicId")?.as_str()?.to_string(),
                        name: text(item, "name"),
                        aliases: aliases(item),
                        status: Status::parse(&text(item, "status")),
                        summary: text(item, "summary"),
                        next_step: text(item, "nextStep"),
                        last_active: optional(item, "lastActive"),
                        zone: Zone::parse(&text(item, "zone")),
                        open_todo_count: item.get("openTodoCount").and_then(Value::as_u64).unwrap_or(0),
                        // 负数、小数、缺省都当作没给（网页 `listSessionCount` 的 `readCount`）。
                        session_count: item.get("sessionCount").and_then(Value::as_u64),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conclusion {
    pub id: String,
    pub text: String,
    pub ts: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TodoItem {
    pub id: String,
    pub text: String,
    /// `open` / `done` / `dropped`。
    pub status: String,
    pub by_user: bool,
    pub confidence: f64,
    pub ts: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionLink {
    pub key: String,
    pub source: String,
    pub device: String,
    pub file_id: Option<String>,
    pub title: String,
    pub summary: String,
    pub updated_at: Option<String>,
}

/// 话题页（`wiki/topics`）：整份 Markdown、生成日、被后来结论取代的结论编号。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page {
    pub markdown: String,
    pub day: String,
    pub superseded: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Detail {
    pub id: String,
    pub name: String,
    pub aliases: Vec<String>,
    pub status: Status,
    pub summary: String,
    pub next_step: String,
    pub last_active: Option<String>,
    pub zone: Zone,
    pub user_locked: bool,
    pub conclusions: Vec<Conclusion>,
    pub todos: Vec<TodoItem>,
    pub sessions: Vec<SessionLink>,
    pub page: Option<Page>,
}

pub fn parse_detail(value: &Value) -> Option<Detail> {
    let list = |key: &str| value.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    Some(Detail {
        id: value.get("topicId")?.as_str()?.to_string(),
        name: text(value, "name"),
        aliases: aliases(value),
        status: Status::parse(&text(value, "status")),
        summary: text(value, "summary"),
        next_step: text(value, "nextStep"),
        last_active: optional(value, "lastActive"),
        zone: Zone::parse(&text(value, "zone")),
        user_locked: value.get("userLocked").and_then(Value::as_bool).unwrap_or(false),
        conclusions: list("conclusions").iter().map(|item| Conclusion { id: text(item, "conclusionId"), text: text(item, "text"), ts: text(item, "ts") }).collect(),
        todos: list("todos")
            .iter()
            .map(|item| TodoItem {
                id: text(item, "todoId"),
                text: text(item, "text"),
                status: text(item, "status"),
                by_user: item.get("statusBy").and_then(Value::as_str) == Some("user"),
                confidence: item.get("confidence").and_then(Value::as_f64).unwrap_or(0.0),
                ts: text(item, "ts"),
            })
            .collect(),
        sessions: list("sessions")
            .iter()
            .map(|item| SessionLink {
                key: text(item, "sessionKey"),
                source: text(item, "source"),
                device: text(item, "device"),
                file_id: optional(item, "fileId").filter(|id| !id.is_empty()),
                title: text(item, "title"),
                summary: text(item, "summary"),
                updated_at: optional(item, "updatedAt"),
            })
            .collect(),
        page: value.get("page").filter(|page| page.is_object()).map(|page| Page {
            markdown: text(page, "markdown"),
            day: text(page, "day"),
            superseded: page.get("superseded").and_then(Value::as_array).map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_parses_zone_status_and_counts() {
        let list = parse_topics(&json!({ "topics": [
            { "topicId": "a", "name": "甲", "aliases": ["x", 1], "status": "follow_up", "summary": "s", "nextStep": "n", "lastActive": "2026-12-09T01:00:00Z", "zone": "history", "openTodoCount": 3, "sessionCount": 0 },
            { "topicId": "b", "name": "乙", "status": "weird", "sessionCount": -1 },
            { "name": "没有编号" },
        ] }));
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].status, list[0].zone, list[0].open_todo_count, list[0].session_count, list[0].aliases.clone()), (Status::FollowUp, Zone::History, 3, Some(0), vec!["x".to_string()]));
        assert_eq!((list[1].status, list[1].zone, list[1].session_count, list[1].last_active.clone()), (Status::Active, Zone::Active, None, None));
        assert!(parse_topics(&json!({})).is_empty());
    }

    #[test]
    fn detail_parses_all_parts() {
        let detail = parse_detail(&json!({
            "topicId": "a", "name": "甲", "aliases": ["别名"], "status": "done", "statusBy": "user", "summary": "摘要", "nextStep": "", "lastActive": null,
            "zone": "active", "mergedInto": null, "userLocked": true,
            "conclusions": [{ "conclusionId": "c1", "text": "结", "ts": "2026-12-09T01:00:00Z" }],
            "todos": [{ "todoId": "t1", "text": "做", "status": "open", "statusBy": "user", "confidence": 0.8, "ts": "2026-12-09T01:00:00Z" }, { "todoId": "t2", "text": "好", "status": "done", "statusBy": "auto" }],
            "sessions": [{ "sessionKey": "s", "source": "codex", "device": "d", "fileId": "", "title": "T", "summary": "S", "updatedAt": "2026-12-09T02:00:00Z" }],
            "page": { "markdown": "## 现状", "day": "2026-12-08", "superseded": ["c1"] },
        }))
        .unwrap();
        assert_eq!((detail.status, detail.user_locked, detail.conclusions.len(), detail.todos.len()), (Status::Done, true, 1, 2));
        assert_eq!((detail.todos[0].by_user, detail.todos[1].by_user, detail.todos[1].confidence), (true, false, 0.0));
        assert_eq!((detail.sessions[0].file_id.clone(), detail.page.clone().map(|page| page.superseded)), (None, Some(vec!["c1".to_string()])));
        assert!(parse_detail(&json!({ "name": "没有编号" })).is_none());
        assert!(parse_detail(&json!({ "topicId": "a", "page": null })).unwrap().page.is_none());
    }

    #[test]
    fn status_round_trips() {
        for status in Status::ALL {
            assert_eq!(Status::parse(status.wire()), status);
        }
        assert_eq!(Zone::History.path(), "/topics/history");
    }
}
