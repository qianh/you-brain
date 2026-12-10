//! 会议纪要导入和钉钉收件箱的数据（网页 `tasks/meeting-import.tsx`、`dingtalk-inbox.tsx`，类型见 `packages/core/src/tasks/types.ts`）。

use serde_json::{Value, json};

/// 导入的文件最多 64 KiB（`MEETING_IMPORT_MAX_BYTES`）。
pub const IMPORT_MAX_BYTES: usize = 64 * 1024;

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_string)
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value.get(key).and_then(Value::as_array).into_iter().flatten()
}

pub fn minutes_url(task_uuid: &str) -> String {
    format!("https://shanji.dingtalk.com/app/transcribes/{}", crate::deck::encode_query(task_uuid))
}

// ---- 收件箱 ----

#[derive(Clone, Debug, PartialEq)]
pub struct InboxItem {
    pub id: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct InboxMeeting {
    pub task_uuid: String,
    pub title: String,
    pub items: Vec<InboxItem>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum InboxErrorCode {
    NotInstalled,
    AuthRequired,
}

#[derive(Clone, Debug, PartialEq)]
pub struct InboxSetup {
    /// true 是安装，false 是登录。
    pub installing: bool,
    pub login_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Inbox {
    pub meetings: Vec<InboxMeeting>,
    pub last_synced_at: Option<String>,
    pub error: Option<String>,
    pub error_code: Option<InboxErrorCode>,
    pub syncing: bool,
    pub setup: Option<InboxSetup>,
}

impl Inbox {
    pub fn pending(&self) -> usize {
        self.meetings.iter().map(|meeting| meeting.items.len()).sum()
    }

    /// 未安装/未登录时在提示里给处理按钮；有这种错误时不能手动同步。
    pub fn needs_setup(&self) -> bool {
        self.error_code.is_some()
    }
}

fn error_code(value: &Value) -> Option<InboxErrorCode> {
    match text(value, "errorCode").as_deref() {
        Some("DINGTALK_NOT_INSTALLED") => Some(InboxErrorCode::NotInstalled),
        Some("DINGTALK_AUTH_REQUIRED") => Some(InboxErrorCode::AuthRequired),
        _ => None,
    }
}

pub fn parse_inbox(value: &Value) -> Inbox {
    Inbox {
        meetings: items(value, "meetings")
            .filter_map(|meeting| {
                let source = meeting.get("source")?;
                Some(InboxMeeting {
                    task_uuid: text(source, "taskUuid")?,
                    title: text(source, "title").unwrap_or_default(),
                    items: items(meeting, "items").filter_map(|item| Some(InboxItem { id: text(item, "id")?, description: text(item, "description").unwrap_or_default() })).collect(),
                })
            })
            .collect(),
        last_synced_at: text(value, "lastSyncedAt"),
        error: text(value, "error").filter(|error| !error.is_empty()),
        error_code: error_code(value),
        syncing: value.get("syncing").and_then(Value::as_bool).unwrap_or(false),
        setup: value.get("setup").filter(|setup| setup.is_object()).map(|setup| InboxSetup {
            installing: text(setup, "step").as_deref() == Some("install"),
            login_url: text(setup, "loginUrl").filter(|url| !url.is_empty()),
        }),
    }
}

// ---- 钉钉聊天识别出的待办（`DingTalkChatView`）----

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ChatKind {
    /// 别人请我做。
    Ask,
    /// 我答应做。
    Promise,
    /// 需要我推动。
    Follow,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChatItem {
    pub id: String,
    pub kind: ChatKind,
    pub title: String,
    pub description: String,
    pub quote: String,
    pub sender: String,
    pub mine: bool,
    pub at: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChatGroup {
    pub conversation_id: String,
    pub title: String,
    pub single: bool,
    pub items: Vec<ChatItem>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChatInbox {
    pub enabled: bool,
    /// 模型换了，识别暂停，等用户确认用新模型。
    pub paused: bool,
    pub model: Option<ImportModel>,
    pub groups: Vec<ChatGroup>,
    pub last_synced_at: Option<String>,
    pub error: Option<String>,
    pub error_code: Option<InboxErrorCode>,
    pub syncing: bool,
}

impl ChatInbox {
    pub fn pending(&self) -> usize {
        self.groups.iter().map(|group| group.items.len()).sum()
    }
}

pub fn parse_chat(value: &Value) -> ChatInbox {
    ChatInbox {
        enabled: value.get("enabled").and_then(Value::as_bool).unwrap_or(false),
        paused: value.get("paused").and_then(Value::as_bool).unwrap_or(false),
        model: value.get("model").filter(|model| model.is_object()).map(|model| ImportModel {
            name: text(model, "name").unwrap_or_default(),
            consent_key: text(model, "consentKey").filter(|key| !key.is_empty()),
        }),
        groups: items(value, "conversations")
            .filter_map(|group| {
                let source = group.get("source")?;
                Some(ChatGroup {
                    conversation_id: text(source, "conversationId")?,
                    title: text(source, "title").unwrap_or_default(),
                    single: source.get("single").and_then(Value::as_bool).unwrap_or(false),
                    items: items(group, "items")
                        .filter_map(|item| {
                            Some(ChatItem {
                                id: text(item, "id")?,
                                kind: match text(item, "kind")?.as_str() {
                                    "ask" => ChatKind::Ask,
                                    "promise" => ChatKind::Promise,
                                    "follow" => ChatKind::Follow,
                                    _ => return None,
                                },
                                title: text(item, "title")?,
                                description: text(item, "description").unwrap_or_default(),
                                quote: text(item, "quote").unwrap_or_default(),
                                sender: text(item, "sender").unwrap_or_default(),
                                mine: item.get("mine").and_then(Value::as_bool).unwrap_or(false),
                                at: text(item, "at").unwrap_or_default(),
                            })
                        })
                        .collect(),
                })
            })
            .filter(|group| !group.items.is_empty())
            .collect(),
        last_synced_at: text(value, "lastSyncedAt"),
        error: text(value, "error").filter(|error| !error.is_empty()),
        error_code: error_code(value),
        syncing: value.get("syncing").and_then(Value::as_bool).unwrap_or(false),
    }
}

// ---- 听记列表（搜索、最近）----

#[derive(Clone, Debug, PartialEq)]
pub struct Minutes {
    pub task_uuid: String,
    pub title: String,
    /// 开始时间（毫秒时间戳或 ISO 文本，原样保留，显示时再解析）。
    pub start_time: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct MinutesPage {
    pub items: Vec<Minutes>,
    pub next_cursor: Option<String>,
}

pub fn parse_minutes_page(value: &Value) -> MinutesPage {
    MinutesPage {
        items: items(value, "items")
            .filter_map(|item| {
                Some(Minutes {
                    task_uuid: text(item, "taskUuid")?,
                    title: text(item, "title").unwrap_or_default(),
                    start_time: match item.get("startTime") {
                        Some(Value::String(time)) => Some(time.clone()),
                        Some(Value::Number(time)) => Some(time.to_string()),
                        _ => None,
                    },
                })
            })
            .collect(),
        next_cursor: text(value, "nextCursor").filter(|cursor| !cursor.is_empty()),
    }
}

impl MinutesPage {
    /// 翻页：新一页追加在后面，已有的条目不重复。
    pub fn append(&mut self, next: MinutesPage) {
        for item in next.items {
            if !self.items.iter().any(|existing| existing.task_uuid == item.task_uuid) {
                self.items.push(item);
            }
        }
        self.next_cursor = next.next_cursor;
    }
}

/// 开始时间转成 ISO 文本（毫秒数或 ISO 文本；解析不了就不显示）。
pub fn start_time_iso(raw: &str) -> Option<String> {
    if raw.chars().all(|c| c.is_ascii_digit()) && !raw.is_empty() {
        let ms: i64 = raw.parse().ok()?;
        return Some(iso_from_ms(ms));
    }
    super::logic::parse_iso_ms(raw).map(iso_from_ms)
}

pub fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rest = ms.rem_euclid(86_400_000);
    // 公历日期（Howard Hinnant 的 civil_from_days）。
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

// ---- 草稿 ----

#[derive(Clone, Debug, PartialEq)]
pub struct DraftItem {
    pub id: String,
    pub title: String,
    pub description: String,
    pub quote: Option<String>,
    pub project_id: Option<String>,
    pub related_project_ids: Vec<String>,
    pub priority: u8,
    pub selected: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Draft {
    pub id: String,
    pub revision: u64,
    pub file_name: String,
    /// 钉钉来源（文件来源为 None）。
    pub dingtalk: Option<(String, String)>,
    pub analysed: bool,
    pub items: Vec<DraftItem>,
    pub questions: Vec<String>,
    pub message: String,
    pub clarification: Option<String>,
}

impl Draft {
    pub fn selected(&self) -> usize {
        self.items.iter().filter(|item| item.selected).count()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImportModel {
    pub name: String,
    pub consent_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImportView {
    pub draft: Option<Draft>,
    pub model: Option<ImportModel>,
}

fn parse_draft(value: &Value) -> Option<Draft> {
    Some(Draft {
        id: text(value, "id")?,
        revision: value.get("revision")?.as_u64()?,
        file_name: text(value, "fileName").unwrap_or_default(),
        dingtalk: value.get("dingtalk").filter(|source| source.is_object()).and_then(|source| Some((text(source, "taskUuid")?, text(source, "title").unwrap_or_default()))),
        analysed: value.get("analysed").and_then(Value::as_bool).unwrap_or(false),
        items: items(value, "items")
            .filter_map(|item| {
                let priority = item.get("priority")?.as_u64().filter(|priority| *priority <= 3)? as u8;
                Some(DraftItem {
                    id: text(item, "id")?,
                    title: text(item, "title").unwrap_or_default(),
                    description: text(item, "description").unwrap_or_default(),
                    quote: text(item, "quote").filter(|quote| !quote.is_empty()),
                    project_id: text(item, "projectId").filter(|id| !id.is_empty()),
                    related_project_ids: items(item, "relatedProjectIds").filter_map(|id| id.as_str().map(str::to_string)).collect(),
                    priority,
                    selected: item.get("selected").and_then(Value::as_bool).unwrap_or(false),
                })
            })
            .collect(),
        questions: items(value, "questions").filter_map(|question| question.as_str().map(str::to_string)).collect(),
        message: text(value, "message").unwrap_or_default(),
        clarification: text(value, "clarification").filter(|text| !text.is_empty()),
    })
}

pub fn parse_import_view(value: &Value) -> ImportView {
    ImportView {
        draft: value.get("draft").filter(|draft| draft.is_object()).and_then(parse_draft),
        model: value.get("model").filter(|model| model.is_object()).map(|model| ImportModel {
            name: text(model, "name").unwrap_or_default(),
            consent_key: text(model, "consentKey").filter(|key| !key.is_empty()),
        }),
    }
}

/// 导入结果多出：已建好的任务数和新的任务板，或钉钉没有可导入的内容。
#[derive(Clone, Debug, PartialEq)]
pub struct ImportResult {
    pub view: ImportView,
    pub created: Option<(usize, Value)>,
    pub empty: Option<Empty>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Empty {
    NoActions,
    AlreadyImported,
}

pub fn parse_import_result(value: &Value) -> ImportResult {
    ImportResult {
        view: parse_import_view(value),
        created: value.get("created").and_then(|created| Some((created.get("count")?.as_u64()? as usize, created.get("board")?.clone()))),
        empty: match text(value, "dingtalkEmpty").as_deref() {
            Some("no-actions") => Some(Empty::NoActions),
            Some("already-imported") => Some(Empty::AlreadyImported),
            _ => None,
        },
    }
}

/// 导入前先检查文件：只收一个 .md/.txt、不超过 64 KiB、是 UTF-8、不为空且不含 NUL。
pub fn read_import_file(name: &str, bytes: &[u8]) -> Option<String> {
    let lower = name.to_lowercase();
    if !(lower.ends_with(".md") || lower.ends_with(".txt")) || bytes.len() > IMPORT_MAX_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    (!text.trim().is_empty() && !text.contains('\0')).then(|| text.to_string())
}

/// `POST /api/tasks/meeting-import` 的请求体。
#[derive(Clone, Debug)]
pub enum ImportAction {
    Import { file_name: String, text: String },
    ImportDingTalk { task_uuid: Option<String>, url: Option<String> },
    Analyse { id: String, revision: u64, consent_key: String },
    Revise { id: String, revision: u64, consent_key: String, feedback: String },
    Select { id: String, revision: u64, items: Vec<DraftItem> },
    Discard { id: String, revision: u64 },
    Confirm { id: String, revision: u64 },
}

impl ImportAction {
    pub fn body(&self) -> Value {
        match self {
            Self::Import { file_name, text } => json!({ "action": "import", "fileName": file_name, "text": text }),
            Self::ImportDingTalk { task_uuid, url } => {
                let mut body = json!({ "action": "import-dingtalk" });
                if let Some(task_uuid) = task_uuid {
                    body["taskUuid"] = json!(task_uuid);
                }
                if let Some(url) = url {
                    body["url"] = json!(url);
                }
                body
            }
            Self::Analyse { id, revision, consent_key } => json!({ "action": "analyse", "id": id, "revision": revision, "consentKey": consent_key }),
            Self::Revise { id, revision, consent_key, feedback } => json!({ "action": "revise", "id": id, "revision": revision, "consentKey": consent_key, "feedback": feedback }),
            Self::Select { id, revision, items } => json!({
                "action": "select", "id": id, "revision": revision,
                "items": items.iter().map(|item| json!({
                    "id": item.id, "selected": item.selected, "priority": item.priority,
                    "projectId": item.project_id, "relatedProjectIds": item.related_project_ids,
                })).collect::<Vec<_>>(),
            }),
            Self::Discard { id, revision } => json!({ "action": "discard", "id": id, "revision": revision }),
            Self::Confirm { id, revision } => json!({ "action": "confirm", "id": id, "revision": revision }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_inbox_and_its_setup_states() {
        let inbox = parse_inbox(&json!({
            "meetings": [
                { "source": { "taskUuid": "u1", "title": "周会" }, "items": [{ "id": "a", "title": "t", "description": "做 A" }, { "title": "没有 id" }] },
                { "source": { "title": "缺 uuid" }, "items": [] }
            ],
            "lastSyncedAt": "2026-12-09T01:00:00.000Z", "error": "未登录", "errorCode": "DINGTALK_AUTH_REQUIRED", "syncing": false,
            "setup": { "step": "login", "loginUrl": "https://login" }
        }));
        assert_eq!(inbox.meetings.len(), 1);
        assert_eq!(inbox.pending(), 1);
        assert_eq!(inbox.error_code, Some(InboxErrorCode::AuthRequired));
        assert!(inbox.needs_setup());
        assert_eq!(inbox.setup, Some(InboxSetup { installing: false, login_url: Some("https://login".into()) }));
        let quiet = parse_inbox(&json!({ "meetings": [], "lastSyncedAt": null, "error": null, "errorCode": null, "syncing": true, "setup": null }));
        assert!(!quiet.needs_setup() && quiet.syncing && quiet.setup.is_none() && quiet.error.is_none());
    }

    #[test]
    fn parses_chat_todos_and_skips_unknown_kinds() {
        let chat = parse_chat(&json!({
            "enabled": true, "paused": false, "model": { "name": "Magpie / gpt", "consentKey": "k" },
            "conversations": [
                { "source": { "conversationId": "g1", "title": "项目群", "single": false }, "items": [
                    { "id": "a", "kind": "ask", "title": "发方案", "description": "", "quote": "把方案发我", "sender": "张三", "mine": false, "at": "2026-12-10T01:00:00.000Z" },
                    { "id": "b", "kind": "other", "title": "x" }
                ] },
                { "source": { "conversationId": "g2", "title": "空" }, "items": [] }
            ],
            "lastSyncedAt": null, "error": null, "errorCode": "DINGTALK_AUTH_REQUIRED", "syncing": true
        }));
        assert!(chat.enabled && !chat.paused && chat.syncing);
        assert_eq!(chat.groups.len(), 1, "没有条目的会话不显示");
        assert_eq!(chat.pending(), 1);
        assert_eq!(chat.groups[0].items[0].kind, ChatKind::Ask);
        assert_eq!(chat.error_code, Some(InboxErrorCode::AuthRequired));
        assert_eq!(chat.model.as_ref().and_then(|model| model.consent_key.as_deref()), Some("k"));
    }

    #[test]
    fn minutes_pages_merge_without_duplicates_and_format_times() {
        let mut page = parse_minutes_page(&json!({ "items": [{ "taskUuid": "a", "title": "一", "startTime": 1_765_242_000_000_i64 }, { "taskUuid": "b", "title": "二", "startTime": "2026-12-09T01:00:00Z" }], "nextCursor": "c1" }));
        page.append(parse_minutes_page(&json!({ "items": [{ "taskUuid": "b", "title": "二" }, { "taskUuid": "c", "title": "三" }], "nextCursor": null })));
        assert_eq!(page.items.iter().map(|item| item.task_uuid.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        assert_eq!(page.next_cursor, None);
        assert_eq!(start_time_iso("1765242000000").as_deref(), Some("2025-12-09T01:00:00.000Z"));
        assert_eq!(start_time_iso("2026-12-09T01:00:00Z").as_deref(), Some("2026-12-09T01:00:00.000Z"));
        assert_eq!(start_time_iso("昨天"), None);
        assert_eq!(minutes_url("a b"), "https://shanji.dingtalk.com/app/transcribes/a%20b");
    }

    #[test]
    fn parses_drafts_results_and_builds_requests() {
        let result = parse_import_result(&json!({
            "draft": { "id": "d1", "revision": 3, "fileName": "周会.md", "analysed": true, "message": "", "clarification": null, "questions": ["谁负责？"],
                       "items": [
                         { "id": "i1", "title": "A", "description": "做 A", "source": "meeting", "quote": "原话", "projectId": "p1", "relatedProjectIds": ["p2"], "priority": 1, "selected": true },
                         { "id": "i2", "title": "B", "description": "做 B", "quote": null, "projectId": null, "priority": 9, "selected": false }
                       ] },
            "model": { "name": "Codex", "consentKey": "k" },
            "created": { "count": 2, "board": { "tasks": [] } }, "dingtalkEmpty": "no-actions"
        }));
        let draft = result.view.draft.as_ref().unwrap();
        assert_eq!(draft.items.len(), 1, "优先级越界的条目被跳过");
        assert_eq!(draft.selected(), 1);
        assert_eq!(draft.items[0].related_project_ids, ["p2"]);
        assert_eq!(result.view.model.as_ref().unwrap().consent_key.as_deref(), Some("k"));
        assert_eq!(result.created.as_ref().map(|created| created.0), Some(2));
        assert_eq!(result.empty, Some(Empty::NoActions));
        let body = ImportAction::Select { id: "d1".into(), revision: 3, items: draft.items.clone() }.body();
        assert_eq!(body["items"][0], json!({ "id": "i1", "selected": true, "priority": 1, "projectId": "p1", "relatedProjectIds": ["p2"] }));
        assert_eq!(ImportAction::ImportDingTalk { task_uuid: None, url: Some("https://x".into()) }.body(), json!({ "action": "import-dingtalk", "url": "https://x" }));
        assert_eq!(ImportAction::Confirm { id: "d1".into(), revision: 3 }.body(), json!({ "action": "confirm", "id": "d1", "revision": 3 }));
        assert_eq!(ImportAction::Revise { id: "d".into(), revision: 1, consent_key: "k".into(), feedback: "改".into() }.body()["feedback"], "改");
    }

    #[test]
    fn import_files_are_checked_like_the_web() {
        assert_eq!(read_import_file("a.MD", "内容".as_bytes()).as_deref(), Some("内容"));
        assert!(read_import_file("a.pdf", b"x").is_none());
        assert!(read_import_file("a.txt", b"   \n").is_none());
        assert!(read_import_file("a.txt", b"a\0b").is_none());
        assert!(read_import_file("a.txt", &[0xff, 0xfe]).is_none());
        assert!(read_import_file("a.txt", &vec![b'a'; IMPORT_MAX_BYTES + 1]).is_none());
        assert!(read_import_file("a.txt", &vec![b'a'; IMPORT_MAX_BYTES]).is_some());
    }
}
