//! `/api/search` 的响应（网页 `SearchResponse`）。

use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub struct Hit {
    pub score: f64,
    pub source: String,
    pub conversation_id: String,
    pub updated_at: Option<String>,
    pub excerpt: String,
    pub device: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Response {
    pub index_stale: bool,
    pub keyword_mode: bool,
    pub hits: Vec<Hit>,
    /// （code，message）。
    pub warnings: Vec<(Option<String>, String)>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

pub fn parse(value: &Value) -> Response {
    Response {
        index_stale: value.get("indexStatus").and_then(Value::as_str) == Some("stale"),
        keyword_mode: value.get("searchMode").and_then(Value::as_str) == Some("keyword"),
        hits: value
            .get("results")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| Hit {
                        score: item.get("score").and_then(Value::as_f64).unwrap_or(0.0),
                        source: text(item, "source").unwrap_or_default(),
                        conversation_id: text(item, "conversationId").unwrap_or_default(),
                        updated_at: text(item, "updatedAt"),
                        excerpt: text(item, "excerpt").unwrap_or_default(),
                        device: text(item, "device").filter(|device| !device.is_empty()),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        warnings: value
            .get("warnings")
            .and_then(Value::as_array)
            .map(|items| items.iter().map(|item| (text(item, "code"), text(item, "message").unwrap_or_default())).collect())
            .unwrap_or_default(),
    }
}

/// 话题的名字和最近活跃时间，空状态里「试试搜索」按它挑名字。
pub fn parse_topic_names(value: &Value) -> Vec<(String, Option<String>)> {
    value
        .get("topics")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| Some((text(item, "name")?, text(item, "lastActive")))).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_hits_and_flags() {
        let response = parse(&json!({
            "query": "x", "indexStatus": "stale", "searchMode": "keyword",
            "results": [
                { "score": 0.8, "source": "codex", "conversationId": "c1", "updatedAt": "2026-12-09T01:00:00Z", "excerpt": "摘录", "device": "d1" },
                { "source": "pi" }
            ],
            "warnings": [{ "code": "EMBED_UNAVAILABLE", "message": "挂了" }, { "message": "只有消息" }]
        }));
        assert!(response.index_stale && response.keyword_mode);
        assert_eq!(response.hits.len(), 2);
        assert_eq!((response.hits[0].score, response.hits[0].device.as_deref(), response.hits[0].updated_at.as_deref()), (0.8, Some("d1"), Some("2026-12-09T01:00:00Z")));
        assert_eq!((response.hits[1].score, response.hits[1].conversation_id.as_str(), response.hits[1].device.clone()), (0.0, "", None));
        assert_eq!(response.warnings, vec![(Some("EMBED_UNAVAILABLE".to_string()), "挂了".to_string()), (None, "只有消息".to_string())]);
        assert_eq!(parse(&json!({})), Response::default());
    }

    #[test]
    fn topic_names_keep_the_last_active_time() {
        let names = parse_topic_names(&json!({ "topics": [{ "name": "甲", "lastActive": "2026-12-01" }, { "name": "乙" }, { "lastActive": "无名" }] }));
        assert_eq!(names, vec![("甲".to_string(), Some("2026-12-01".to_string())), ("乙".to_string(), None)]);
    }
}
