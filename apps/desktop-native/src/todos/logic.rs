//! TODO 页的筛选、排序、统计和显示规则，逐条对照网页 `pages/tasks/logic.ts` 与 `lib/format.ts`，
//! 测试用例也取自网页的测试。

use super::model::{Project, Status, Task, WorktreeBlock};
use super::t;
use crate::topbar::Language;

/// 网页 `TASK_STATUS_KEYS`。
pub fn status_key(status: Status) -> &'static str {
    match status {
        Status::Queued => "tasksQueued",
        Status::Preparing => "tasksPreparing",
        Status::Planning => "tasksPlanning",
        Status::Running => "tasksRunning",
        Status::Review => "tasksReview",
        Status::Merging => "tasksMerging",
        Status::Done => "tasksDone",
        Status::Failed => "tasksFailed",
    }
}

pub const PRIORITY_KEYS: [&str; 4] = ["tasksPriority0", "tasksPriority1", "tasksPriority2", "tasksPriority3"];

/// 备好、规划、运行、合并都算「进行中」；review 和 failed 不算。
pub fn is_active(status: Status) -> bool {
    matches!(status, Status::Preparing | Status::Planning | Status::Running | Status::Merging)
}

/// `project` 是 `all`、`unassigned` 或项目编号。
fn matches_project(task: &Task, project: &str) -> bool {
    project == "all" || if project == "unassigned" { task.project_id.is_none() } else { task.project_ids().contains(&project) }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub all: usize,
    pub queued: usize,
    pub active: usize,
    pub review: usize,
    pub done: usize,
}

/// 失败的只计入 `all`。
pub fn task_counts(tasks: &[Task], project: &str) -> Counts {
    let mut counts = Counts::default();
    for task in tasks.iter().filter(|task| matches_project(task, project)) {
        counts.all += 1;
        if is_active(task.status) {
            counts.active += 1;
        } else {
            match task.status {
                Status::Queued => counts.queued += 1,
                Status::Review => counts.review += 1,
                Status::Done => counts.done += 1,
                _ => {}
            }
        }
    }
    counts
}

/// 失败且工作区有未处理文件时，状态显示「等待处理」而不是「失败」。
pub fn task_status_key(task: &Task) -> &'static str {
    if task.status == Status::Failed && task.worktree_block.is_some() { "tasksWorktreeBlocked" } else { status_key(task.status) }
}

/// 网页 `taskStatusLabel`：未提交的工作树直接说有几个文件没提交。
pub fn task_status_label(task: &Task, language: Language) -> String {
    match task.worktree_block.as_ref().filter(|_| task.status == Status::Failed) {
        Some(block) => t(language, "tasksWorktreeBlocked", &[("count", &(block.uncommitted + block.untracked).to_string())]),
        None => t(language, task_status_key(task), &[]),
    }
}

/// 网页 `canAskT3ToCommit`：与服务端 `commit` 动作的条件一致。
pub fn can_ask_t3_to_commit(task: &Task) -> bool {
    task.status == Status::Failed
        && task.worktree_block.is_some()
        && task.run.as_ref().is_some_and(|run| {
            run.thread_id.as_deref().is_some_and(|id| !id.is_empty()) && run.branch.is_some() && !run.merged && !run.pending_feedback && !run.batch.as_ref().is_some_and(|batch| batch.approved)
        })
}

/// `can_commit` 为假（如已批准的批量交付）时没有“让 T3 提交”，也不会自动转待核对。
pub fn worktree_hint(block: &WorktreeBlock, language: Language, can_commit: bool) -> String {
    let key = if block.uncommitted > 0 {
        if block.untracked > 0 { "tasksWorktreeMixed" } else { "tasksWorktreeUncommitted" }
    } else {
        "tasksWorktreeUntracked"
    };
    let params = [("uncommitted", block.uncommitted.to_string()), ("untracked", block.untracked.to_string())];
    let params: Vec<(&str, &str)> = params.iter().map(|(name, value)| (*name, value.as_str())).collect();
    let space = if language == Language::En { " " } else { "" };
    format!("{}{space}{}", t(language, key, &params), t(language, if can_commit { "tasksWorktreeRecheck" } else { "tasksWorktreeManual" }, &[]))
}

/// `status` 是 `all`、`active` 或某个状态名。先按优先级（P0 最高），再按创建时间。
pub fn visible_tasks<'a>(tasks: &'a [Task], project: &str, status: &str) -> Vec<&'a Task> {
    let mut shown: Vec<&Task> = tasks
        .iter()
        .filter(|task| {
            matches_project(task, project)
                && (status == "all" || if status == "active" { is_active(task.status) } else { task.status.as_str() == status })
        })
        .collect();
    shown.sort_by(|left, right| left.priority.cmp(&right.priority).then_with(|| left.created_at.cmp(&right.created_at)));
    shown
}

pub fn merge_candidates<'a>(tasks: &'a [Task], target: &Task, remote: bool) -> Vec<&'a Task> {
    let projects = target.project_ids();
    let mut candidates: Vec<_> = visible_tasks(tasks, "all", "queued").into_iter().filter(|task| target.can_merge_with(task, remote)).collect();
    candidates.sort_by_key(|task| task.project_id != target.project_id && !task.project_ids().iter().any(|id| projects.contains(id)));
    candidates
}

pub const TASKS_VIEW_PREF: &str = "you-brain.todos.view";

/// TODO 页任务的排法（只有原生页有看板）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TasksView {
    Board,
    List,
}

/// 没选过或认不出的值按看板。
pub fn parse_tasks_view(value: Option<&str>) -> TasksView {
    if value == Some("list") { TasksView::List } else { TasksView::Board }
}

/// 从 `GET /api/ui-prefs` 的返回（`{"prefs": {…}}`）里读保存的排法。
pub fn saved_tasks_view(body: &serde_json::Value) -> TasksView {
    parse_tasks_view(body.get("prefs").and_then(|prefs| prefs.get(TASKS_VIEW_PREF)).and_then(serde_json::Value::as_str))
}

pub fn tasks_view_value(view: TasksView) -> &'static str {
    match view {
        TasksView::Board => "board",
        TasksView::List => "list",
    }
}

/// 看板的列，按处理流程从左到右。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Column {
    Queued,
    Active,
    Review,
    Failed,
    Done,
}

impl Column {
    pub const ALL: [Column; 5] = [Self::Queued, Self::Active, Self::Review, Self::Failed, Self::Done];

    pub fn of(status: Status) -> Self {
        match status {
            Status::Queued => Self::Queued,
            Status::Preparing | Status::Planning | Status::Running | Status::Merging => Self::Active,
            Status::Review => Self::Review,
            Status::Failed => Self::Failed,
            Status::Done => Self::Done,
        }
    }

    pub fn text_key(self) -> &'static str {
        match self {
            Self::Queued => "tasksQueued",
            Self::Active => "tasksActive",
            Self::Review => "tasksReview",
            Self::Failed => "tasksFailed",
            Self::Done => "tasksDone",
        }
    }
}

/// 某个项目的任务分到各列。没有失败的任务时不出「需要处理」列；
/// 已完成按更新时间从新到旧，其余和列表一样按优先级、创建时间。
pub fn board_columns<'a>(tasks: &'a [Task], project: &str) -> Vec<(Column, Vec<&'a Task>)> {
    let shown = visible_tasks(tasks, project, "all");
    Column::ALL
        .into_iter()
        .map(|column| {
            let mut own: Vec<&Task> = shown.iter().copied().filter(|task| Column::of(task.status) == column).collect();
            if column == Column::Done {
                own.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
            }
            (column, own)
        })
        .filter(|(column, own)| *column != Column::Failed || !own.is_empty())
        .collect()
}

/// 任务链接来自本机 T3：只认回环地址的 http(s)，不带账号密码，不把任意协议当成可点击链接。
pub fn thread_url(value: Option<&str>) -> Option<String> {
    let value = value?;
    let (scheme, rest) = value.split_once("://")?;
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https") {
        return None;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if authority.contains('@') {
        return None;
    }
    let host = match authority.strip_prefix('[') {
        Some(inner) => format!("[{}", inner.split_once(']').map(|(host, _)| format!("{host}]"))?),
        None => authority.rsplit_once(':').map_or(authority, |(host, _)| host).to_string(),
    };
    if !["127.0.0.1", "localhost", "[::1]"].contains(&host.to_ascii_lowercase().as_str()) {
        return None;
    }
    Some(format!("{}://{authority}{}", scheme.to_ascii_lowercase(), if tail.is_empty() { "/" } else { tail }))
}

/// 在应用里打开这条 T3 会话的内部链接（`/deck?t3Thread=…&device=…`）。
pub fn thread_href(value: Option<&str>, device_id: Option<&str>) -> Option<String> {
    let url = thread_url(value)?;
    let mut href = format!("/deck?t3Thread={}", crate::deck::encode_query(&url));
    if let Some(device) = device_id.filter(|device| !device.is_empty()) {
        href.push_str(&format!("&device={}", crate::deck::encode_query(device)));
    }
    Some(href)
}

pub fn format_attachment_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.*} KB", usize::from(bytes < 10 * 1024), bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// 项目内未结束的任务：执行中优先，其次待核对，最后受阻。同一项目可并行多项。
pub fn project_tasks<'a>(tasks: &'a [Task], project_id: &str) -> Vec<&'a Task> {
    let rank = |task: &Task| match task.status {
        Status::Review => 1,
        Status::Failed => 2,
        _ => 0,
    };
    let mut open: Vec<&Task> = tasks
        .iter()
        .filter(|task| matches_project(task, project_id) && task.status != Status::Queued && task.status != Status::Done)
        .collect();
    open.sort_by_key(|task| rank(task));
    open
}

pub fn project_task<'a>(tasks: &'a [Task], project_id: &str) -> Option<&'a Task> {
    project_tasks(tasks, project_id).into_iter().next()
}

#[derive(Clone, Debug, PartialEq)]
pub enum PickerRow<'a> {
    None,
    Project { project: &'a Project, hint: Option<String> },
    Create(String),
    Folder,
}

/// 路径的最后一段，作为文件夹项目的默认名称。
pub fn folder_name(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or(path).to_string()
}

fn normalized(value: &str) -> String {
    value.trim().to_lowercase()
}

/// 项目选择器的候选行：只按名称搜索，不展示完整路径；同名项目才用上级目录名区分。
/// 输入了列表里没有的名称时给出「新建项目」，本机可选文件夹时始终保留「添加文件夹」。
pub fn project_picker_rows<'a>(projects: &'a [Project], query: &str, can_pick_folder: bool, allow_new: bool) -> Vec<PickerRow<'a>> {
    let needle = normalized(query);
    let same_name = |project: &Project| projects.iter().filter(|other| normalized(&other.name) == normalized(&project.name)).count();
    let mut matches: Vec<&Project> = projects.iter().filter(|project| needle.is_empty() || normalized(&project.name).contains(&needle)).collect();
    // 前缀匹配的排前面，其余保持原顺序（稳定排序）。
    matches.sort_by_key(|project| !normalized(&project.name).starts_with(&needle));
    let mut rows = Vec::new();
    if needle.is_empty() {
        rows.push(PickerRow::None);
    }
    for project in matches {
        let hint = if same_name(project) > 1 {
            let parent = project.cwd.trim_end_matches('/').rsplit_once('/').map_or("", |(parent, _)| parent);
            Some(folder_name(parent)).filter(|name| !name.is_empty() && !parent.is_empty())
        } else {
            None
        };
        rows.push(PickerRow::Project { project, hint });
    }
    if allow_new && !needle.is_empty() && !projects.iter().any(|project| normalized(&project.name) == needle) {
        rows.push(PickerRow::Create(query.trim().to_string()));
    }
    if can_pick_folder {
        rows.push(PickerRow::Folder);
    }
    rows
}

// ---- 相对时间（网页 `formatRelative`）----

/// 解析 `2026-10-18T02:00:00.000Z` 或带 `+08:00` 偏移的时间，返回毫秒时间戳。
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    let text = text.trim();
    let (date, time) = text.split_once(['T', ' '])?;
    let mut date_parts = date.split('-');
    let (year, month, day) = (date_parts.next()?.parse::<i64>().ok()?, date_parts.next()?.parse::<i64>().ok()?, date_parts.next()?.parse::<i64>().ok()?);
    if date_parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let zone_at = time.rfind(['Z', 'z', '+']).or_else(|| time.rfind('-'));
    let (clock, zone) = zone_at.map_or((time, ""), |at| time.split_at(at));
    let offset_secs = match zone {
        "" | "Z" | "z" => 0,
        zone => {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let (hours, minutes) = zone[1..].split_once(':').unwrap_or((&zone[1..], "0"));
            sign * (hours.parse::<i64>().ok()? * 3600 + minutes.parse::<i64>().ok()? * 60)
        }
    };
    let mut clock_parts = clock.split(':');
    let hour = clock_parts.next()?.parse::<i64>().ok()?;
    let minute = clock_parts.next()?.parse::<i64>().ok()?;
    let seconds = clock_parts.next().unwrap_or("0");
    let (whole, fraction) = seconds.split_once('.').unwrap_or((seconds, ""));
    let second = whole.parse::<i64>().ok()?;
    let millis = format!("{fraction:0<3}")[..3].parse::<i64>().ok()?;
    if !(0..24).contains(&hour) || !(0..60).contains(&minute) || !(0..61).contains(&second) {
        return None;
    }
    Some(((days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset_secs) * 1000) + millis)
}

pub(crate) fn days_from_civil_pub(year: i64, month: i64, day: i64) -> i64 {
    days_from_civil(year, month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

pub(crate) struct Zoned {
    pub(crate) days: i64,
    pub(crate) year: i64,
    pub(crate) month: i64,
    pub(crate) day: i64,
    pub(crate) hour: i64,
    pub(crate) minute: i64,
}

pub(crate) fn zoned(ms: i64, offset_secs: i64) -> Zoned {
    let local = ms.div_euclid(1000) + offset_secs;
    let days = local.div_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let in_day = local.rem_euclid(86_400);
    Zoned { days, year, month, day, hour: in_day / 3600, minute: in_day % 3600 / 60 }
}

fn absolute_stamp(parts: &Zoned, language: Language, with_year: bool) -> String {
    let clock = format!("{:02}:{:02}", parts.hour, parts.minute);
    if language == Language::Zh {
        let date = format!("{}月{}日", parts.month, parts.day);
        return if with_year { format!("{}年{date} {clock}", parts.year) } else { format!("{date} {clock}") };
    }
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let month = MONTHS[(parts.month - 1) as usize];
    if with_year { format!("{month} {}, {}, {clock}", parts.day, parts.year) } else { format!("{month} {}, {clock}", parts.day) }
}

fn ago(count: i64, language: Language, zh: &str, en_one: &str, en_many: &str) -> String {
    match language {
        Language::Zh => format!("{count} {zh}前"),
        Language::En => format!("{count} {} ago", if count == 1 { en_one } else { en_many }),
    }
}

/// 短日期时间（网页 `Intl.DateTimeFormat` 的 `dateStyle: short, timeStyle: short`）：
/// 中文「2026/12/9 14:30」，英文「12/9/26, 2:30 PM」。空值写 `—`，解析不了的原样返回。
pub fn short_stamp(iso: Option<&str>, language: Language, offset_secs: impl Fn(i64) -> i64) -> String {
    let Some(iso) = iso.filter(|iso| !iso.trim().is_empty()) else { return "—".to_string() };
    let Some(ms) = parse_iso_ms(iso) else { return iso.to_string() };
    let at = zoned(ms, offset_secs(ms.div_euclid(1000)));
    match language {
        Language::Zh => format!("{}/{}/{} {:02}:{:02}", at.year, at.month, at.day, at.hour, at.minute),
        Language::En => {
            let (hour12, meridiem) = match at.hour {
                0 => (12, "AM"),
                1..=11 => (at.hour, "AM"),
                12 => (12, "PM"),
                hour => (hour - 12, "PM"),
            };
            format!("{}/{}/{:02}, {}:{:02} {}", at.month, at.day, at.year.rem_euclid(100), hour12, at.minute, meridiem)
        }
    }
}

/// 1 分钟内「刚刚」，1 小时内「N 分钟前」，同一天内「N 小时前」，前一个日历日「昨天 HH:mm」，
/// 同年「M月D日 HH:mm」，跨年带年份。`offset_secs(utc 秒)` 给出显示时区相对 UTC 的偏移。
pub fn format_relative(iso: Option<&str>, language: Language, offset_secs: impl Fn(i64) -> i64, now_ms: i64) -> String {
    let Some(iso) = iso.filter(|iso| !iso.trim().is_empty()) else { return "—".to_string() };
    let Some(then_ms) = parse_iso_ms(iso) else { return iso.to_string() };
    let diff = now_ms - then_ms;
    let abs = diff.abs();
    let then = zoned(then_ms, offset_secs(then_ms.div_euclid(1000)));
    let now = zoned(now_ms, offset_secs(now_ms.div_euclid(1000)));
    if abs < 60_000 {
        return if language == Language::Zh { "刚刚" } else { "Just now" }.to_string();
    }
    if diff < 0 {
        return absolute_stamp(&then, language, then.year != now.year);
    }
    if abs < 3_600_000 {
        return ago((abs / 60_000).max(1), language, "分钟", "minute", "minutes");
    }
    if then.days == now.days {
        return ago((abs / 3_600_000).max(1), language, "小时", "hour", "hours");
    }
    if then.days == now.days - 1 {
        let clock = format!("{:02}:{:02}", then.hour, then.minute);
        return if language == Language::Zh { format!("昨天 {clock}") } else { format!("Yesterday {clock}") };
    }
    absolute_stamp(&then, language, then.year != now.year)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::todos::model::parse_task;
    use serde_json::json;

    fn task(id: &str, patch: impl FnOnce(&mut Task)) -> Task {
        let mut task = parse_task(&json!({
            "id": id, "title": id, "description": "", "priority": 2, "projectId": "one", "status": "queued",
            "createdAt": "2026-11-16T00:00:00Z", "updatedAt": "2026-11-16T00:00:00Z", "run": null
        }))
        .unwrap();
        patch(&mut task);
        task
    }

    fn ids(tasks: &[&Task]) -> Vec<String> {
        tasks.iter().map(|task| task.id.clone()).collect()
    }

    #[test]
    fn merge_only_other_queued_tasks_and_prefer_shared_projects() {
        let tasks = vec![
            task("target", |_| {}),
            task("other", |task| task.project_id = Some("two".into())),
            task("running", |task| task.status = Status::Running),
            task("related", |task| {
                task.project_id = Some("three".into());
                task.related_project_ids.push("one".into());
            }),
            task("done", |task| task.status = Status::Done),
        ];
        assert_eq!(ids(&merge_candidates(&tasks, &tasks[0], false)), ["related", "other"]);
        assert!(merge_candidates(&tasks, &tasks[0], true).is_empty());
        assert!(tasks[0].can_delete(true));
        assert!(tasks[2].can_delete(false));
        assert!(!tasks[3].can_delete(true));
        assert!(tasks[4].can_delete(false));
        assert!(!task("merging", |task| task.status = Status::Merging).can_delete(false));
        let pending = parse_task(&json!({ "id": "done", "title": "done", "priority": 2, "status": "done", "pendingCleanupProjectIds": ["one"] })).unwrap();
        assert!(pending.can_delete(false));
        assert!(!pending.delete_leaves_workspace());
        let run = json!({ "branch": "task/r", "worktreePath": "/w/r", "threadId": "t" });
        let running = parse_task(&json!({ "id": "r", "title": "r", "priority": 2, "status": "running", "run": run })).unwrap();
        assert!(running.delete_leaves_workspace());
        let cleaning = parse_task(&json!({ "id": "c", "title": "c", "priority": 2, "status": "done", "run": run, "pendingCleanupProjectIds": ["one"] })).unwrap();
        assert!(cleaning.delete_leaves_workspace());
        let cleaned = parse_task(&json!({ "id": "d", "title": "d", "priority": 2, "status": "done", "run": run })).unwrap();
        assert!(!cleaned.delete_leaves_workspace() && !tasks[0].delete_leaves_workspace());
        let unassigned = parse_task(&json!({ "id": "u", "title": "u", "priority": 2, "status": "running", "run": { "branch": null, "threadId": "t" } })).unwrap();
        assert!(unassigned.can_delete(false) && !unassigned.delete_leaves_workspace());
    }

    #[test]
    fn keeps_priority_then_creation_order_and_filters_projects_by_exact_id() {
        let tasks = vec![
            task("p3", |t| t.priority = 3),
            task("p0-new", |t| {
                t.priority = 0;
                t.created_at = "2026-11-16T01:00:00Z".into();
            }),
            task("p0-old", |t| t.priority = 0),
            task("other", |t| {
                t.priority = 0;
                t.project_id = Some("two".into());
            }),
            task("no-project", |t| t.project_id = None),
        ];
        assert_eq!(ids(&visible_tasks(&tasks, "one", "all")), ["p0-old", "p0-new", "p3"]);
        assert_eq!(ids(&visible_tasks(&tasks, "unassigned", "all")), ["no-project"]);
        assert_eq!(tasks[0].id, "p3");
    }

    #[test]
    fn planning_counts_as_active_unlike_review_and_failures() {
        let tasks = vec![
            task("waiting", |t| t.status = Status::Review),
            task("running", |t| {
                t.status = Status::Running;
                t.project_id = Some("two".into());
            }),
            task("preparing", |t| {
                t.status = Status::Preparing;
                t.project_id = Some("three".into());
            }),
            task("planning", |t| {
                t.status = Status::Planning;
                t.project_id = None;
            }),
            task("failed", |t| t.status = Status::Failed),
            task("done", |t| t.status = Status::Done),
        ];
        assert_eq!(project_task(&tasks, "one").map(|t| t.id.as_str()), Some("waiting"));
        assert_eq!(ids(&visible_tasks(&tasks, "all", "active")), ["running", "preparing", "planning"]);
        assert_eq!(ids(&visible_tasks(&tasks, "one", "review")), ["waiting"]);
    }

    #[test]
    fn a_multi_project_task_is_visible_under_either_project_without_increasing_the_total() {
        let batch = task("batch", |t| {
            t.related_project_ids = vec!["two".into()];
            t.status = Status::Running;
        });
        let tasks = vec![batch];
        assert_eq!(ids(&visible_tasks(&tasks, "two", "active")), ["batch"]);
        assert_eq!(ids(&project_tasks(&tasks, "two")), ["batch"]);
        assert_eq!(task_counts(&tasks, "all").all, 1);
    }

    #[test]
    fn project_card_lists_unfinished_tasks_with_running_ones_first() {
        let tasks = vec![
            task("failed", |t| t.status = Status::Failed),
            task("waiting", |t| t.status = Status::Review),
            task("queued", |_| {}),
            task("planning", |t| t.status = Status::Planning),
            task("running", |t| t.status = Status::Running),
            task("done", |t| t.status = Status::Done),
        ];
        assert_eq!(ids(&project_tasks(&tasks, "one")), ["planning", "running", "waiting", "failed"]);
    }

    #[test]
    fn board_puts_every_task_in_one_column_and_hides_the_empty_failed_column() {
        let mut tasks: Vec<Task> = Status::ALL.into_iter().map(|status| task(status.as_str(), |t| t.status = status)).collect();
        let board = board_columns(&tasks, "all");
        let shape: Vec<(Column, Vec<String>)> = board.iter().map(|(column, own)| (*column, ids(own))).collect();
        let own = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
        assert_eq!(
            shape,
            [
                (Column::Queued, own(&["queued"])),
                (Column::Active, own(&["preparing", "planning", "running", "merging"])),
                (Column::Review, own(&["review"])),
                (Column::Failed, own(&["failed"])),
                (Column::Done, own(&["done"])),
            ]
        );
        tasks.retain(|task| task.status == Status::Queued);
        let columns: Vec<Column> = board_columns(&tasks, "all").into_iter().map(|(column, _)| column).collect();
        assert_eq!(columns, [Column::Queued, Column::Active, Column::Review, Column::Done]);
        assert!(board_columns(&tasks, "two").iter().all(|(_, own)| own.is_empty()));
    }

    #[test]
    fn board_lists_the_latest_completed_first_and_the_rest_by_priority() {
        let done = |id: &str, updated: &str, priority: u8| {
            task(id, |t| {
                t.status = Status::Done;
                t.updated_at = updated.into();
                t.priority = priority;
            })
        };
        let tasks = vec![
            done("old", "2026-11-16T00:00:00Z", 0),
            done("new", "2026-12-01T00:00:00Z", 3),
            task("later", |t| t.priority = 2),
            task("urgent", |t| t.priority = 0),
        ];
        let board = board_columns(&tasks, "all");
        assert_eq!(ids(&board[0].1), ["urgent", "later"]);
        assert_eq!(ids(&board.last().unwrap().1), ["new", "old"]);
    }

    #[test]
    fn tasks_view_defaults_to_the_board() {
        assert_eq!(saved_tasks_view(&json!({ "prefs": {} })), TasksView::Board);
        assert_eq!(parse_tasks_view(Some("grid")), TasksView::Board);
        for view in [TasksView::Board, TasksView::List] {
            assert_eq!(saved_tasks_view(&json!({ "prefs": { TASKS_VIEW_PREF: tasks_view_value(view) } })), view);
        }
    }

    #[test]
    fn all_counts_every_status_within_the_selected_project() {
        let tasks = vec![
            task("queued", |_| {}),
            task("failed", |t| t.status = Status::Failed),
            task("review", |t| t.status = Status::Review),
            task("merging", |t| t.status = Status::Merging),
            task("done", |t| {
                t.status = Status::Done;
                t.project_id = Some("two".into());
            }),
            task("unassigned", |t| t.project_id = None),
        ];
        assert_eq!(task_counts(&tasks, "all"), Counts { all: 6, queued: 2, active: 1, review: 1, done: 1 });
        assert_eq!(task_counts(&tasks, "one"), Counts { all: 4, queued: 1, active: 1, review: 1, done: 0 });
        assert_eq!(task_counts(&tasks, "unassigned"), Counts { all: 1, queued: 1, active: 0, review: 0, done: 0 });
        assert!(ids(&visible_tasks(&tasks, "one", "all")).contains(&"failed".to_string()));
    }

    #[test]
    fn the_completed_view_shows_task_status_regardless_of_how_it_was_completed() {
        let tasks = vec![
            task("manual", |t| t.status = Status::Done),
            task("merged", |t| t.status = Status::Done),
            task("no-project", |t| {
                t.status = Status::Done;
                t.project_id = None;
            }),
            task("queued", |_| {}),
        ];
        assert_eq!(task_counts(&tasks, "all").done, 3);
        let completed = visible_tasks(&tasks, "all", "done");
        assert_eq!(ids(&completed), ["manual", "merged", "no-project"]);
        assert!(completed.iter().all(|task| task_status_key(task) == "tasksDone"));
    }

    #[test]
    fn worktree_blockers_show_the_ended_run_and_exact_counts_unlike_t3_failures() {
        let block = |uncommitted, untracked| WorktreeBlock { uncommitted, untracked, files: Vec::new() };
        let only_untracked = block(0, 1);
        let blocked = task("blocked", |t| {
            t.status = Status::Failed;
            t.worktree_block = Some(block(12, 1));
        });
        assert_eq!(task_status_key(&blocked), "tasksWorktreeBlocked");
        assert_eq!(task_status_label(&blocked, Language::Zh), "13 个文件未提交");
        assert_eq!(task_status_key(&task("failed", |t| t.status = Status::Failed)), "tasksFailed");
        assert_eq!(task_status_label(&task("failed", |t| t.status = Status::Failed), Language::Zh), "需要处理");
        assert_eq!(worktree_hint(&only_untracked, Language::Zh, true), "等待处理 1 个未跟踪文件。可点「让 T3 提交」，或自己在 T3 中提交；提交后约 1 分钟内自动转为待核对。不需要的改动请在 T3 中撤销。");
        assert!(worktree_hint(&block(2, 0), Language::Zh, true).contains("等待处理 2 个有未提交改动的文件"));
        assert!(worktree_hint(&block(2, 3), Language::Zh, true).contains("2 个有未提交改动的文件和 3 个未跟踪文件"));
        assert_eq!(worktree_hint(&block(2, 0), Language::Zh, false), "等待处理 2 个有未提交改动的文件。请在 T3 中处理这些文件后再继续。");
        assert_eq!(
            worktree_hint(&only_untracked, Language::En, true),
            "Resolve untracked files (1). Choose “Ask T3 to commit” or commit in T3 yourself; the task moves to review within about a minute. Discard unwanted changes in T3."
        );
    }

    #[test]
    fn only_offers_asking_t3_to_commit_for_a_dirty_worktree_it_can_still_hand_back() {
        let dirty = |id: &str, run: serde_json::Value| {
            let mut task = parse_task(&json!({
                "id": id, "title": id, "priority": 2, "projectId": "one", "status": "failed",
                "createdAt": "2026-11-16T00:00:00Z", "updatedAt": "2026-11-16T00:00:00Z",
                "run": run, "worktreeBlock": { "uncommitted": 1, "untracked": 0 }
            }))
            .unwrap();
            task.status = Status::Failed;
            task
        };
        let run = json!({ "threadId": "thread", "branch": "task/x", "worktreePath": "/w", "summary": "" });
        assert!(can_ask_t3_to_commit(&dirty("dirty", run.clone())));
        let mut merged = run.clone();
        merged["merged"] = json!(true);
        assert!(!can_ask_t3_to_commit(&dirty("merged", merged)));
        let mut pending = run.clone();
        pending["pendingFeedback"] = json!({ "commandId": "c", "prompt": "p" });
        assert!(!can_ask_t3_to_commit(&dirty("pending", pending)));
        assert!(!can_ask_t3_to_commit(&dirty("no-thread", json!({ "threadId": "", "branch": "task/x", "worktreePath": "/w", "summary": "" }))));
        assert!(!can_ask_t3_to_commit(&task("failed", |t| t.status = Status::Failed)));
    }

    #[test]
    fn only_offers_local_http_t3_links_without_embedded_credentials() {
        assert_eq!(thread_url(Some("http://127.0.0.1:3773/thread/task-id")).as_deref(), Some("http://127.0.0.1:3773/thread/task-id"));
        assert_eq!(thread_url(Some("https://[::1]:3773/thread/task-id")).as_deref(), Some("https://[::1]:3773/thread/task-id"));
        for url in ["javascript:alert(1)", "file:///tmp/task", "https://example.com/thread", "http://user:pass@localhost:3773/thread", "not-a-url", "http://localhost.evil.com/x"] {
            assert_eq!(thread_url(Some(url)), None, "{url}");
        }
        assert_eq!(thread_url(None), None);
    }

    #[test]
    fn routes_a_saved_todo_conversation_to_the_matching_thread() {
        let url = "http://127.0.0.1:3773/desk/thread-123";
        assert_eq!(thread_href(Some(url), None).as_deref(), Some("/deck?t3Thread=http%3A%2F%2F127.0.0.1%3A3773%2Fdesk%2Fthread-123"));
        assert_eq!(
            thread_href(Some(url), Some("dev-vps")).as_deref(),
            Some("/deck?t3Thread=http%3A%2F%2F127.0.0.1%3A3773%2Fdesk%2Fthread-123&device=dev-vps")
        );
        assert_eq!(thread_href(Some("https://example.com/thread"), None), None);
        assert_eq!(format_attachment_size(512), "512 B");
        assert_eq!(format_attachment_size(2048), "2.0 KB");
        assert_eq!(format_attachment_size(20 * 1024), "20 KB");
        assert_eq!(format_attachment_size(5 * 1024 * 1024 / 2), "2.5 MB");
    }

    #[test]
    fn project_picker_searches_by_name_offers_a_new_project_and_hides_paths_unless_names_clash() {
        let project = |id: &str, name: &str, cwd: &str| Project { id: id.into(), name: name.into(), cwd: cwd.into(), enabled: false };
        let projects = vec![
            project("a", "legal-ai", "/Users/me/Dzg/ai/legal-ai"),
            project("b", "you-brain", "/Users/me/John/ai/you-brain"),
            project("c", "you-brain", "/Users/me/Work/you-brain/"),
            project("d", "chat-legal", "/x/chat-legal"),
        ];
        let kind = |row: &PickerRow| match row {
            PickerRow::None => "none".to_string(),
            PickerRow::Project { project, .. } => project.id.clone(),
            PickerRow::Create(_) => "create".to_string(),
            PickerRow::Folder => "folder".to_string(),
        };
        let kinds = |rows: &[PickerRow]| rows.iter().map(kind).collect::<Vec<_>>();
        assert_eq!(kinds(&project_picker_rows(&projects, "", true, true)), ["none", "a", "b", "c", "d", "folder"]);
        assert_eq!(kinds(&project_picker_rows(&projects, "  LEGAL", false, true)), ["a", "d", "create"]);
        assert!(!project_picker_rows(&projects, "Legal-AI", false, true).iter().any(|row| matches!(row, PickerRow::Create(_))));
        assert!(!project_picker_rows(&projects, "new", false, false).iter().any(|row| matches!(row, PickerRow::Create(_))));
        let hints = |query: &str| {
            project_picker_rows(&projects, query, false, true)
                .into_iter()
                .filter_map(|row| if let PickerRow::Project { hint, .. } = row { Some(hint) } else { None })
                .collect::<Vec<_>>()
        };
        assert_eq!(hints("you"), [Some("ai".to_string()), Some("Work".to_string())]);
        assert_eq!(hints("legal"), [None, None]);
        assert_eq!(project_picker_rows(&[], " New App ", false, true), [PickerRow::Create("New App".into())]);
        assert_eq!(folder_name("/Users/me/new-app/"), "new-app");
    }

    #[test]
    fn prefix_matches_come_before_other_matches() {
        let project = |id: &str, name: &str| Project { id: id.into(), name: name.into(), cwd: format!("/w/{name}"), enabled: false };
        let projects = vec![project("a", "chat-legal"), project("b", "legal-ai")];
        let rows = project_picker_rows(&projects, "legal", false, true);
        let order: Vec<_> = rows.iter().filter_map(|row| if let PickerRow::Project { project, .. } = row { Some(project.id.as_str()) } else { None }).collect();
        assert_eq!(order, ["b", "a"]);
    }

    // ---- 相对时间：用例取自网页 `lib/format.test.ts`（显示时区 Asia/Shanghai，UTC+8）----

    fn rel(iso: &str, language: Language) -> String {
        let now = parse_iso_ms("2026-10-18T02:00:00.000Z").unwrap();
        format_relative(Some(iso), language, |_| 8 * 3600, now)
    }

    #[test]
    fn short_stamp_matches_the_browser_short_format() {
        let utc = |_: i64| 0;
        assert_eq!(short_stamp(Some("2026-12-09T14:30:00Z"), Language::Zh, utc), "2026/12/9 14:30");
        assert_eq!(short_stamp(Some("2026-12-09T14:05:00Z"), Language::En, utc), "12/9/26, 2:05 PM");
        assert_eq!(short_stamp(Some("2026-12-09T00:00:00Z"), Language::En, utc), "12/9/26, 12:00 AM");
        assert_eq!(short_stamp(Some("2026-12-09T12:00:00Z"), Language::En, utc), "12/9/26, 12:00 PM");
        assert_eq!(short_stamp(Some("2026-12-09T14:30:00Z"), Language::Zh, |_| 8 * 3600), "2026/12/9 22:30");
        assert_eq!(short_stamp(None, Language::Zh, utc), "—");
        assert_eq!(short_stamp(Some("garbage"), Language::Zh, utc), "garbage");
    }

    #[test]
    fn relative_time_keeps_empty_and_invalid_values_readable() {
        let now = parse_iso_ms("2026-10-18T02:00:00.000Z").unwrap();
        assert_eq!(format_relative(None, Language::Zh, |_| 28_800, now), "—");
        assert_eq!(format_relative(Some("  "), Language::En, |_| 28_800, now), "—");
        assert_eq!(format_relative(Some("yesterday"), Language::En, |_| 28_800, now), "yesterday");
    }

    #[test]
    fn relative_time_says_just_now_inside_a_minute_including_a_short_future() {
        assert_eq!(rel("2026-10-18T01:59:20.000Z", Language::Zh), "刚刚");
        assert_eq!(rel("2026-10-18T02:00:30.000Z", Language::En), "Just now");
    }

    #[test]
    fn relative_time_counts_minutes_and_hours_before_it_crosses_a_calendar_day() {
        assert_eq!(rel("2026-10-18T01:55:00.000Z", Language::Zh), "5 分钟前");
        assert_eq!(rel("2026-10-18T01:59:00.000Z", Language::En), "1 minute ago");
        assert_eq!(rel("2026-10-18T01:30:00.000Z", Language::En), "30 minutes ago");
        assert_eq!(rel("2026-10-17T23:00:00.000Z", Language::Zh), "3 小时前");
        assert_eq!(rel("2026-10-17T23:00:00.000Z", Language::En), "3 hours ago");
    }

    #[test]
    fn relative_time_keeps_a_short_midnight_span_in_minutes() {
        let midnight = parse_iso_ms("2026-10-17T16:20:00.000Z").unwrap();
        assert_eq!(format_relative(Some("2026-10-17T15:50:00.000Z"), Language::Zh, |_| 28_800, midnight), "30 分钟前");
    }

    #[test]
    fn relative_time_uses_yesterday_same_year_and_cross_year_stamps() {
        assert_eq!(rel("2026-10-17T08:05:00.000Z", Language::Zh), "昨天 16:05");
        assert_eq!(rel("2026-10-17T08:05:00.000Z", Language::En), "Yesterday 16:05");
        assert_eq!(rel("2026-10-01T08:05:00.000Z", Language::Zh), "10月1日 16:05");
        assert_eq!(rel("2026-10-01T08:05:00.000Z", Language::En), "Oct 1, 16:05");
        assert_eq!(rel("2025-10-18T08:05:00.000Z", Language::Zh), "2025年10月18日 16:05");
        assert_eq!(rel("2025-10-18T08:05:00.000Z", Language::En), "Oct 18, 2025, 16:05");
    }

    #[test]
    fn parses_offsets_and_fractions() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("1970-01-01T08:00:00+08:00"), Some(0));
        assert_eq!(parse_iso_ms("1970-01-01T00:00:01.5Z"), Some(1500));
        assert_eq!(parse_iso_ms("1969-12-31T19:00:00-05:00"), Some(0));
        assert_eq!(parse_iso_ms("nope"), None);
    }
}
