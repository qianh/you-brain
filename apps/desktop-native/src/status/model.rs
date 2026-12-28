//! `/api/status` 里状态页用到的字段（网页 `StatusResponse`）。缺字段按"没有"处理，和网页读旧 daemon 时一样。

use serde_json::Value;

use super::logic::Warning;
use crate::settings::logic::capture_counts;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub drive_reachable: Option<bool>,
    pub account_email: Option<String>,
    pub last_sync_at: Option<String>,
    pub pending_outbox: u64,
    pub pending_outbox_sessions: u64,
    pub sync_error: Option<String>,
    pub sync_error_at: Option<String>,
    pub search_ready: bool,
    pub search_documents: u64,
    /// 正在更新索引时的（已处理，总数）。
    pub search_progress: Option<(u64, u64)>,
    pub refine_pending: u64,
    pub refine_error: Option<String>,
    pub consolidation_present: bool,
    pub consolidation_enabled: Option<bool>,
    pub consolidation_status: Option<String>,
    pub consolidation_stale: Option<bool>,
    pub consolidation_finished_at: Option<String>,
    pub web_is_local_processor: Option<bool>,
    pub web_pending: f64,
    pub warnings: Vec<Warning>,
    /// （来源，最近采集时间，错误）。
    pub captures: Vec<(String, Option<String>, Option<String>)>,
    pub capture_counts: std::collections::HashMap<String, i64>,
    /// 错误日志（时间，内容）。
    pub logs: Vec<(Option<String>, String)>,
}

fn text(value: &Value, pointer: &str) -> Option<String> {
    value.pointer(pointer).and_then(Value::as_str).map(str::to_string)
}

fn count(value: &Value, pointer: &str) -> u64 {
    value.pointer(pointer).and_then(Value::as_u64).unwrap_or(0)
}

pub fn parse(value: &Value) -> Status {
    let consolidation = value.get("consolidation").filter(|value| value.is_object());
    Status {
        drive_reachable: value.pointer("/drive/reachable").and_then(Value::as_bool),
        account_email: text(value, "/drive/accountEmail"),
        last_sync_at: text(value, "/sync/lastSyncAt"),
        pending_outbox: count(value, "/sync/pendingOutbox"),
        pending_outbox_sessions: count(value, "/sync/pendingOutboxSessions"),
        sync_error: text(value, "/sync/lastError"),
        sync_error_at: text(value, "/sync/lastErrorAt"),
        search_ready: value.pointer("/search/ready").and_then(Value::as_bool).unwrap_or(false),
        search_documents: count(value, "/search/documents"),
        search_progress: match (value.pointer("/search/progress/done").and_then(Value::as_u64), value.pointer("/search/progress/total").and_then(Value::as_u64)) {
            (Some(done), Some(total)) => Some((done, total)),
            _ => None,
        },
        refine_pending: count(value, "/refine/pending"),
        refine_error: text(value, "/refine/lastError"),
        consolidation_present: consolidation.is_some(),
        consolidation_enabled: consolidation.and_then(|item| item.get("enabled")).and_then(Value::as_bool),
        consolidation_status: consolidation.and_then(|item| item.get("status")).and_then(Value::as_str).map(str::to_string),
        consolidation_stale: consolidation.and_then(|item| item.get("stale")).and_then(Value::as_bool),
        consolidation_finished_at: consolidation.and_then(|item| item.get("lastFinishedAt")).and_then(Value::as_str).map(str::to_string),
        web_is_local_processor: value.pointer("/web/isLocalProcessor").and_then(Value::as_bool),
        web_pending: value.pointer("/web/pending").and_then(Value::as_f64).unwrap_or(0.0),
        warnings: value
            .get("warnings")
            .and_then(Value::as_array)
            .map(|items| items.iter().map(|item| Warning { code: item.get("code").and_then(Value::as_str).unwrap_or("").to_string(), message: item.get("message").and_then(Value::as_str).unwrap_or("").to_string() }).collect())
            .unwrap_or_default(),
        captures: value
            .get("captures")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let source = item.get("source").and_then(Value::as_str)?.to_string();
                        Some((source, item.get("lastCaptureAt").and_then(Value::as_str).map(str::to_string), item.get("error").and_then(Value::as_str).map(str::to_string)))
                    })
                    .collect()
            })
            .unwrap_or_default(),
        capture_counts: capture_counts(value),
        logs: value
            .get("logs")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(|item| Some((item.get("at").and_then(Value::as_str).map(str::to_string), item.get("message").and_then(Value::as_str)?.to_string()))).collect())
            .unwrap_or_default(),
    }
}

/// 设置里各来源的开关（同网页 `sourceEnabled`：按固定来源顺序，缺的算关）；读不到设置为 `None`。
pub fn source_enabled(config: &Value) -> Option<Vec<(String, bool)>> {
    config.pointer("/capture/sources")?;
    Some(
        crate::settings::logic::CAPTURE_SOURCES
            .iter()
            .map(|source| ((*source).to_string(), config.pointer(&format!("/capture/sources/{source}/enabled")).and_then(Value::as_bool).unwrap_or(false)))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_a_full_status_and_tolerates_an_old_daemon() {
        let status = parse(&json!({
            "drive": { "reachable": false, "accountEmail": "a@b.c" },
            "sync": { "lastSyncAt": "2026-12-09T01:00:00Z", "pendingOutbox": 40, "pendingOutboxSessions": 2, "lastError": "断网", "lastErrorAt": "2026-12-09T02:00:00Z" },
            "search": { "ready": false, "documents": 12, "progress": { "done": 3, "total": 9 } },
            "refine": { "pending": 4, "lastError": null },
            "consolidation": { "enabled": true, "status": "stale", "stale": true, "lastFinishedAt": "2026-12-07T01:00:00Z" },
            "web": { "isLocalProcessor": true, "pending": 5 },
            "warnings": [{ "code": "LLM_X", "message": "没配模型" }],
            "captures": [{ "source": "codex", "lastCaptureAt": "2026-12-09T01:00:00Z", "sessionCount": 7 }, { "lastCaptureAt": "丢弃" }],
            "logs": [{ "at": "2026-12-09T01:00:00Z", "message": "坏了" }, { "at": null, "message": "无时间" }, { "at": "x" }]
        }));
        assert_eq!((status.drive_reachable, status.account_email.as_deref(), status.pending_outbox, status.pending_outbox_sessions), (Some(false), Some("a@b.c"), 40, 2));
        assert_eq!((status.sync_error.as_deref(), status.search_progress, status.refine_pending, status.refine_error), (Some("断网"), Some((3, 9)), 4, None));
        assert!(status.consolidation_present);
        assert_eq!((status.consolidation_status.as_deref(), status.consolidation_stale, status.web_is_local_processor, status.web_pending), (Some("stale"), Some(true), Some(true), 5.0));
        assert_eq!(status.warnings, vec![Warning { code: "LLM_X".into(), message: "没配模型".into() }]);
        assert_eq!(status.captures.len(), 1);
        assert_eq!(status.capture_counts.get("codex"), Some(&7));
        assert_eq!(status.logs, vec![(Some("2026-12-09T01:00:00Z".to_string()), "坏了".to_string()), (None, "无时间".to_string())]);

        let old = parse(&json!({ "drive": { "reachable": null } }));
        assert!(!old.consolidation_present);
        assert_eq!((old.drive_reachable, old.search_progress, old.captures.len(), old.logs.len(), old.web_is_local_processor), (None, None, 0, 0, None));
    }

    #[test]
    fn enabled_list_follows_the_fixed_source_order() {
        assert_eq!(source_enabled(&json!({})), None);
        let list = source_enabled(&json!({ "capture": { "sources": { "codex": { "enabled": true }, "pi": { "enabled": false } } } })).unwrap();
        assert_eq!(list.len(), 11);
        assert_eq!(list.last(), Some(&("alma".to_string(), false)));
        assert_eq!(list[0], ("claude-code".to_string(), false));
        assert_eq!(list[1], ("codex".to_string(), true));
    }
}
