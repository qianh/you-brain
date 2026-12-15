//! tty7 会话列表的数据和排序（对应 `apps/web/src/pages/deck-tty7-sessions.ts`）。
//! 排序、分组、筛选都是纯函数，和网页逐项对齐，存的偏好格式也一样，两边可以互读。

use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Idle,
    Working,
    Waiting,
    Done,
}

impl Status {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "idle" => Some(Self::Idle),
            "working" => Some(Self::Working),
            "waiting" => Some(Self::Waiting),
            "done" => Some(Self::Done),
            _ => None,
        }
    }

    pub fn label(self, zh: bool) -> &'static str {
        match (self, zh) {
            (Self::Working, true) => "运行中",
            (Self::Waiting, true) => "等你回复",
            (Self::Done, true) => "已完成",
            (Self::Idle, true) => "空闲",
            (Self::Working, false) => "Working",
            (Self::Waiting, false) => "Needs you",
            (Self::Done, false) => "Done",
            (Self::Idle, false) => "Idle",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Session {
    pub pane: u32,
    pub workspace_id: String,
    pub tab_id: String,
    pub tab_label: Option<String>,
    pub tab_named: bool,
    pub task: Option<String>,
    pub agent: Option<String>,
    pub cwd: String,
    pub hibernated: bool,
    pub status: Option<Status>,
    pub status_message: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionsView {
    pub available: bool,
    pub home_dir: Option<String>,
    pub detail: String,
    pub sessions: Vec<Session>,
    pub harnesses: Vec<Choice>,
    pub workspaces: Vec<Choice>,
    /// tty7 的字体设置，原样交给终端的 `appearance::resolve`。
    pub appearance: Option<Value>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_string)
}

fn choices(value: Option<&Value>, label_key: &str) -> Vec<Choice> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| Some(Choice { id: text(item, "id")?, label: text(item, label_key)? }))
                .collect()
        })
        .unwrap_or_default()
}

/// `GET /api/deck/tty7/sessions` 的响应。格式不对的会话条目跳过，不让一条坏数据拖垮整个列表。
pub fn parse_view(body: &Value) -> SessionsView {
    let sessions = body
        .get("sessions")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_session).collect())
        .unwrap_or_default();
    SessionsView {
        available: body.get("available").and_then(Value::as_bool).unwrap_or(false),
        home_dir: text(body, "homeDir"),
        detail: text(body, "detail").unwrap_or_default(),
        sessions,
        harnesses: choices(body.get("harnesses"), "label"),
        workspaces: choices(body.get("workspaces"), "name"),
        appearance: body.get("appearance").filter(|value| !value.is_null()).cloned(),
    }
}

fn parse_session(item: &Value) -> Option<Session> {
    Some(Session {
        pane: u32::try_from(item.get("pane")?.as_u64()?).ok()?,
        workspace_id: text(item, "workspaceId").unwrap_or_default(),
        tab_id: text(item, "tabId").unwrap_or_default(),
        tab_label: text(item, "tabLabel"),
        tab_named: item.get("tabNamed").and_then(Value::as_bool).unwrap_or(false),
        task: text(item, "task").filter(|task| !task.is_empty()),
        agent: text(item, "agent"),
        cwd: text(item, "cwd").unwrap_or_default(),
        hibernated: item.get("hibernated").and_then(Value::as_bool).unwrap_or(false),
        status: item.get("status").and_then(Value::as_str).and_then(Status::parse),
        status_message: text(item, "statusMessage"),
    })
}

/// 路径的最后一段；路径全空时原样返回。
pub fn base_name(path: &str) -> &str {
    path.split('/').rfind(|part| !part.is_empty()).unwrap_or(path)
}

pub fn group_key(session: &Session) -> &str {
    base_name(&session.cwd)
}

/// 和网页的 `JSON.stringify([tabId, pane])` 一字不差，存下来的排序两边通用。
pub fn session_key(session: &Session) -> String {
    json!([session.tab_id, session.pane]).to_string()
}

/// 原始标题：tty7 标签名，否则目录名，否则 %pane。
pub fn session_label(session: &Session) -> String {
    match &session.tab_label {
        Some(label) => label.clone(),
        None if session.cwd.is_empty() => format!("%{}", session.pane),
        None => base_name(&session.cwd).to_string(),
    }
}

/// 显示名：最近一轮的任务名优先（手动起过名的除外），否则原始标题。
pub fn session_title(session: &Session) -> String {
    match &session.task {
        Some(task) if !session.tab_named => task.clone(),
        _ => session_label(session),
    }
}

/// 等你回复的会话个数，用于工具栏角标。
pub fn waiting_count(sessions: &[Session]) -> usize {
    sessions.iter().filter(|session| session.status == Some(Status::Waiting)).count()
}

pub fn is_working(session: &Session) -> bool {
    session.status == Some(Status::Working) && !session.hibernated
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Order {
    pub groups: Vec<String>,
    pub sessions: Vec<String>,
}

fn unique_strings(value: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in value.and_then(Value::as_array).into_iter().flatten() {
        if let Some(id) = item.as_str() {
            if !out.iter().any(|seen| seen == id) {
                out.push(id.to_string());
            }
        }
    }
    out
}

/// 读存下来的排序；格式不对当没存过。
pub fn read_order(raw: Option<&str>) -> Order {
    let parsed = raw.and_then(|raw| serde_json::from_str::<Value>(raw).ok()).unwrap_or(Value::Null);
    Order { groups: unique_strings(parsed.get("groups")), sessions: unique_strings(parsed.get("sessions")) }
}

pub fn write_order(order: &Order) -> String {
    json!({ "groups": order.groups, "sessions": order.sessions }).to_string()
}

/// 新出现的组和会话追加到末尾，已消失的会话去掉；组只增不减（和网页一致）。
pub fn reconcile(order: &Order, sessions: &[Session]) -> Order {
    let mut groups = order.groups.clone();
    let mut incoming: Vec<String> = Vec::new();
    for session in sessions {
        let group = group_key(session);
        if !groups.iter().any(|seen| seen == group) {
            groups.push(group.to_string());
        }
        let key = session_key(session);
        if !incoming.contains(&key) {
            incoming.push(key);
        }
    }
    let mut kept = Vec::new();
    for id in &order.sessions {
        if let Some(index) = incoming.iter().position(|key| key == id) {
            incoming.remove(index);
            kept.push(id.clone());
        }
    }
    kept.extend(incoming);
    Order { groups, sessions: kept }
}

/// 按排序列出要显示的组和组里的会话：「只看活跃」去掉休眠且没状态的，筛选词匹配标题、任务、agent、状态、目录、%pane。
pub fn visible_groups<'a>(sessions: &'a [Session], order: &Order, filter: &str, active_only: bool) -> Vec<(String, Vec<&'a Session>)> {
    let needle = filter.trim().to_lowercase();
    let mut members: Vec<(String, Vec<&'a Session>)> = Vec::new();
    for id in &order.sessions {
        let Some(session) = sessions.iter().find(|session| &session_key(session) == id) else { continue };
        if active_only && session.status.is_none() && session.hibernated {
            continue;
        }
        if !needle.is_empty() {
            let status = session.status.map(|status| match status {
                Status::Idle => "idle",
                Status::Working => "working",
                Status::Waiting => "waiting",
                Status::Done => "done",
            });
            let pane = format!("%{}", session.pane);
            let fields = [
                session.tab_label.as_deref().unwrap_or(""),
                session.task.as_deref().unwrap_or(""),
                session.agent.as_deref().unwrap_or(""),
                status.unwrap_or(""),
                session.cwd.as_str(),
                pane.as_str(),
            ];
            if !fields.iter().any(|field| field.to_lowercase().contains(&needle)) {
                continue;
            }
        }
        let group = group_key(session);
        match members.iter_mut().find(|(name, _)| name == group) {
            Some((_, items)) => items.push(session),
            None => members.push((group.to_string(), vec![session])),
        }
    }
    order
        .groups
        .iter()
        .filter_map(|group| {
            let index = members.iter().position(|(name, _)| name == group)?;
            Some(members.swap_remove(index))
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub group: String,
    pub session: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Placement {
    Before,
    After,
}

/// 组只能和组换位置，会话只能在同组内换位置。
pub fn can_move(source: &Target, target: &Target) -> bool {
    match (&source.session, &target.session) {
        (None, None) => source.group != target.group,
        (Some(from), Some(to)) => source.group == target.group && from != to,
        _ => false,
    }
}

pub fn move_item(order: &Order, sessions: &[Session], source: &Target, target: &Target, placement: Placement) -> Order {
    if !can_move(source, target) {
        return order.clone();
    }
    let matches = |item: &Target| {
        sessions.iter().any(|session| {
            group_key(session) == item.group && item.session.as_ref().is_none_or(|key| &session_key(session) == key)
        })
    };
    if !matches(source) || !matches(target) {
        return order.clone();
    }
    let from = source.session.clone().unwrap_or_else(|| source.group.clone());
    let to = target.session.clone().unwrap_or_else(|| target.group.clone());
    let mut next = order.clone();
    let list = if source.session.is_none() { &mut next.groups } else { &mut next.sessions };
    list.retain(|id| id != &from);
    // 网页用 indexOf：目标不在列表里时得 -1，「之前」插到 -1（splice 从倒数第一个前插）、「之后」插到 0。
    let index = match list.iter().position(|id| id == &to) {
        Some(index) => index + usize::from(placement == Placement::After),
        None if placement == Placement::After => 0,
        None => list.len().saturating_sub(1),
    };
    list.insert(index.min(list.len()), from);
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(pane: u32, tab: &str, cwd: &str) -> Session {
        Session {
            pane,
            workspace_id: "w".into(),
            tab_id: tab.into(),
            tab_label: None,
            tab_named: false,
            task: None,
            agent: None,
            cwd: cwd.into(),
            hibernated: false,
            status: None,
            status_message: None,
        }
    }

    #[test]
    fn parses_the_daemon_response() {
        let body = json!({
            "available": true, "detail": "", "homeDir": "/home/demo",
            "workspaces": [{"id": "w1", "name": "主", "attached": true}],
            "harnesses": [{"id": "claude", "label": "Claude Code"}],
            "appearance": null,
            "sessions": [
                {"pane": 3, "workspaceId": "w1", "workspaceName": "主", "tabId": "t", "tabLabel": null, "agent": "Codex",
                 "cwd": "/a/b", "hibernated": false, "status": "waiting", "statusMessage": "确认", "model": null, "task": ""},
                {"pane": "坏数据"}
            ]
        });
        let view = parse_view(&body);
        assert!(view.available);
        assert_eq!(view.home_dir.as_deref(), Some("/home/demo"));
        assert_eq!(view.sessions.len(), 1);
        let first = &view.sessions[0];
        assert_eq!((first.pane, first.status, first.task.as_deref()), (3, Some(Status::Waiting), None));
        assert_eq!(view.harnesses, vec![Choice { id: "claude".into(), label: "Claude Code".into() }]);
        assert_eq!(view.workspaces[0].label, "主");
        assert!(view.appearance.is_none());
        assert_eq!(waiting_count(&view.sessions), 1);
    }

    #[test]
    fn titles_follow_the_web() {
        let mut item = session(7, "t", "/x/you-brain/");
        assert_eq!(base_name("/x/you-brain/"), "you-brain");
        assert_eq!(session_title(&item), "you-brain");
        item.cwd.clear();
        assert_eq!(session_label(&item), "%7");
        item.tab_label = Some("标签".into());
        item.task = Some("修 Tab".into());
        assert_eq!(session_title(&item), "修 Tab");
        item.tab_named = true;
        assert_eq!(session_title(&item), "标签");
        assert_eq!(session_key(&item), r#"["t",7]"#);
    }

    #[test]
    fn reconciles_and_groups_in_saved_order() {
        let sessions = vec![session(1, "a", "/p/one"), session(2, "b", "/p/two"), session(3, "c", "/p/one")];
        let saved = read_order(Some(r#"{"groups":["two"],"sessions":["[\"c\",3]","[\"gone\",9]"]}"#));
        let order = reconcile(&saved, &sessions);
        assert_eq!(order.groups, vec!["two", "one"]);
        assert_eq!(order.sessions, vec![r#"["c",3]"#, r#"["a",1]"#, r#"["b",2]"#]);
        let groups = visible_groups(&sessions, &order, "", false);
        let panes: Vec<(String, Vec<u32>)> = groups.into_iter().map(|(g, items)| (g, items.iter().map(|s| s.pane).collect())).collect();
        assert_eq!(panes, vec![("two".to_string(), vec![2]), ("one".to_string(), vec![3, 1])]);
        assert_eq!(read_order(Some(&write_order(&order))), order);
        assert_eq!(read_order(Some("坏")), Order::default());
    }

    #[test]
    fn filters_and_hides_sleeping_sessions() {
        let mut sleeping = session(1, "a", "/p/one");
        sleeping.hibernated = true;
        let mut busy = session(2, "b", "/p/two");
        busy.status = Some(Status::Working);
        let sessions = vec![sleeping, busy];
        let order = reconcile(&Order::default(), &sessions);
        assert_eq!(visible_groups(&sessions, &order, "", true).len(), 1);
        assert_eq!(visible_groups(&sessions, &order, "WORK", false)[0].1[0].pane, 2);
        assert_eq!(visible_groups(&sessions, &order, "%1", false)[0].1[0].pane, 1);
    }

    #[test]
    fn moves_like_the_web() {
        let sessions = vec![session(1, "a", "/p/one"), session(2, "b", "/p/one"), session(3, "c", "/p/two")];
        let order = reconcile(&Order::default(), &sessions);
        let group = |name: &str| Target { group: name.into(), session: None };
        let moved = move_item(&order, &sessions, &group("two"), &group("one"), Placement::Before);
        assert_eq!(moved.groups, vec!["two", "one"]);
        let item = |pane: u32, tab: &str| Target { group: "one".into(), session: Some(format!(r#"["{tab}",{pane}]"#)) };
        let moved = move_item(&order, &sessions, &item(1, "a"), &item(2, "b"), Placement::After);
        assert_eq!(moved.sessions, vec![r#"["b",2]"#, r#"["a",1]"#, r#"["c",3]"#]);
        // 跨组移动会话不允许。
        let cross = Target { group: "two".into(), session: Some(r#"["c",3]"#.into()) };
        assert_eq!(move_item(&order, &sessions, &item(1, "a"), &cross, Placement::Before), order);
    }
}
