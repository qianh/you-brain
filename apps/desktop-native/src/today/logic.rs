//! 「今日」页的规则（网页 `pages/today/model.ts` 和 `lib/group.ts` 的会话排序）：
//! 标题日期、统计、起步引导、按小时分组、来源筛选。不碰界面，界面见 `view.rs`。

use std::collections::{HashMap, HashSet};

use crate::settings::account::{DriveState, drive_email, drive_state};
use crate::todos::logic::{parse_iso_ms, zoned};
use crate::topbar::Language;

/// 会话的分组方式。
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum TodayMode {
    #[default]
    Topic,
    Time,
}

/// 偏好里存的值（网页存在 `you-brain-today-mode`）：只认 `time`，别的都是按话题。
pub fn read_mode(stored: Option<&str>) -> TodayMode {
    if stored == Some("time") { TodayMode::Time } else { TodayMode::Topic }
}

pub fn mode_value(mode: TodayMode) -> &'static str {
    match mode {
        TodayMode::Topic => "topic",
        TodayMode::Time => "time",
    }
}

/// 日期标题（`formatDay`）：中文「2026年12月9日」，英文「Dec 9, 2026」。解析不了原样返回。
pub fn format_day(iso_date: &str, language: Language) -> String {
    let Some((year, month, day)) = parse_date(iso_date) else { return iso_date.to_string() };
    match language {
        Language::Zh => format!("{year}年{month}月{day}日"),
        Language::En => format!("{} {day}, {year}", MONTHS[(month - 1) as usize]),
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn parse_date(text: &str) -> Option<(i64, i64, i64)> {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' || !text.chars().enumerate().all(|(at, ch)| at == 4 || at == 7 || ch.is_ascii_digit()) {
        return None;
    }
    let (year, month, day) = (text[0..4].parse().ok()?, text[5..7].parse().ok()?, text[8..10].parse().ok()?);
    (1..=12).contains(&month).then_some(())?;
    (1..=31).contains(&day).then_some((year, month, day))
}

/// 标题加星期（`formatTodayHeading`）：「2026年12月9日 · 星期三」「Dec 9, 2026 · Wednesday」。
pub fn format_today_heading(iso_date: &str, language: Language) -> String {
    let Some((year, month, day)) = parse_date(iso_date) else { return iso_date.to_string() };
    // 1970-01-01 是星期四。
    let days = crate::todos::logic::days_from_civil_pub(year, month, day);
    let weekday = (days + 4).rem_euclid(7) as usize;
    let name = match language {
        Language::Zh => ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"][weekday],
        Language::En => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][weekday],
    };
    format!("{} · {name}", format_day(iso_date, language))
}

/// 千分位（`Intl.NumberFormat`，中英文都是逗号）。
pub fn format_count(value: usize) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

// ---- 统计 ----

pub struct StatSession<'a> {
    pub source: &'a str,
    pub topic_id: Option<&'a str>,
    /// 每条待办的状态。
    pub todos: Vec<&'a str>,
}

#[derive(Debug, PartialEq, Eq, Default)]
pub struct TodayStats {
    pub sessions: usize,
    pub sources: usize,
    pub topics: usize,
    pub unassigned: usize,
    pub open_todos: usize,
    pub done_todos: usize,
}

pub fn summarize_today(sessions: &[StatSession]) -> TodayStats {
    let mut sources = HashSet::new();
    let mut topics = HashSet::new();
    let mut stats = TodayStats { sessions: sessions.len(), ..TodayStats::default() };
    for session in sessions {
        if !session.source.is_empty() {
            sources.insert(session.source);
        }
        match session.topic_id {
            None => stats.unassigned += 1,
            Some(id) => {
                topics.insert(id);
            }
        }
        for status in &session.todos {
            match *status {
                "done" => stats.done_todos += 1,
                "dropped" => {}
                _ => stats.open_todos += 1,
            }
        }
    }
    stats.sources = sources.len();
    stats.topics = topics.len();
    stats
}

// ---- 起步引导 ----

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GuideId {
    Drive,
    Model,
    Capture,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GuideSection {
    Account,
    Model,
    Integrations,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct GuideStep {
    pub id: GuideId,
    pub done: bool,
    pub section: GuideSection,
    /// 只有 Drive 一步有状态和邮箱。
    pub drive: Option<(DriveState, String)>,
}

pub struct GuideInput<'a> {
    pub drive_reachable: Option<bool>,
    pub account_email: Option<&'a str>,
    pub warning_codes: Vec<&'a str>,
    pub session_count: usize,
    pub last_sync_at: Option<&'a str>,
}

pub fn guide_steps(input: &GuideInput) -> Vec<GuideStep> {
    let model_done = !input.warning_codes.iter().any(|code| code.starts_with("LLM_"));
    let capture_done = input.session_count > 0 || input.last_sync_at.is_some();
    let email = drive_email(input.account_email);
    let state = drive_state(input.drive_reachable, &email);
    vec![
        GuideStep { id: GuideId::Drive, done: state == DriveState::Connected, section: GuideSection::Account, drive: Some((state, email)) },
        GuideStep { id: GuideId::Model, done: model_done, section: GuideSection::Model, drive: None },
        GuideStep { id: GuideId::Capture, done: capture_done, section: GuideSection::Integrations, drive: None },
    ]
}

/// 一步在当前状态下的文案键；`action` 为 `None` 表示没有可点的按钮（检查中的 Drive、已完成的模型和采集）。
#[derive(Debug, PartialEq, Eq)]
pub struct GuideCopy {
    pub title: &'static str,
    pub hint: &'static str,
    pub action: Option<&'static str>,
    pub email: Option<String>,
}

pub fn guide_copy(step: &GuideStep) -> GuideCopy {
    let plain = |title, hint, action| GuideCopy { title, hint, action, email: None };
    match step.id {
        GuideId::Model if step.done => plain("todayGuideModelDone", "todayGuideModelDoneHint", None),
        GuideId::Model => plain("todayGuideModel", "todayGuideModelHint", Some("todayGuideModelAction")),
        GuideId::Capture if step.done => plain("todayGuideCaptureDone", "todayGuideCaptureDoneHint", None),
        GuideId::Capture => plain("todayGuideCapture", "todayGuideCaptureHint", Some("todayGuideCaptureAction")),
        GuideId::Drive => {
            let (state, email) = step.drive.clone().unwrap_or((DriveState::Checking, String::new()));
            match state {
                DriveState::Connected if email.is_empty() => plain("todayGuideDriveConnected", "todayGuideDriveConnectedNoEmailHint", Some("todayGuideDriveConnectedAction")),
                DriveState::Connected => GuideCopy { email: Some(email), ..plain("todayGuideDriveConnected", "todayGuideDriveConnectedHint", Some("todayGuideDriveConnectedAction")) },
                DriveState::Offline => GuideCopy { email: Some(email), ..plain("todayGuideDriveOffline", "todayGuideDriveOfflineHint", Some("todayGuideDriveOfflineAction")) },
                DriveState::Checking => plain("todayGuideDriveChecking", "todayGuideDriveCheckingHint", None),
                DriveState::SignedOut => plain("todayGuideDrive", "todayGuideDriveHint", Some("todayGuideDriveAction")),
            }
        }
    }
}

/// 没有会话时的空状态：只有明确知道采集这步没做完才算「还没配置」；状态没读到时按已连接说。
pub fn empty_capture_setup(steps: &[GuideStep]) -> bool {
    steps.iter().find(|step| step.id == GuideId::Capture).is_some_and(|step| !step.done)
}

/// 完成数、总数、是否还要显示引导（全做完就收起）。
pub fn guide_summary(steps: &[GuideStep]) -> (usize, usize, bool) {
    let done = steps.iter().filter(|step| step.done).count();
    (done, steps.len(), done < steps.len())
}

/// 已完成的步骤只有在还有没做完的时候才折成一行摘要（托盘面板的迷你引导用，P4）。
#[allow(dead_code)]
pub fn fold_guide_steps(steps: &[GuideStep]) -> (Vec<&GuideStep>, Vec<&GuideStep>, bool) {
    let (done, pending): (Vec<_>, Vec<_>) = steps.iter().partition(|step| step.done);
    let collapsed = !done.is_empty() && !pending.is_empty();
    (done, pending, collapsed)
}

#[allow(dead_code)]
pub fn join_guide_names(names: &[String], separator: &str) -> String {
    names.iter().filter(|name| !name.is_empty()).cloned().collect::<Vec<_>>().join(separator)
}

// ---- 会话时间 ----

pub struct Timed<'a> {
    pub session_key: &'a str,
    pub updated_at: Option<&'a str>,
    pub started_at: Option<&'a str>,
}

/// 会话的时间点：更新时间，没有就用开始时间（`sessionMoment`）。
pub fn session_moment<'a>(session: &Timed<'a>) -> Option<&'a str> {
    session.updated_at.filter(|at| !at.is_empty()).or_else(|| session.started_at.filter(|at| !at.is_empty()))
}

/// 解析不了的时间排最后（`sessionStamp`）。
fn stamp(moment: Option<&str>) -> f64 {
    moment.filter(|at| !at.is_empty()).and_then(parse_iso_ms).map_or(f64::NEG_INFINITY, |ms| ms as f64)
}

#[derive(Debug, PartialEq, Eq)]
pub struct HourGroup {
    pub key: String,
    pub label: String,
    /// 在传入列表里的下标，按时间新到旧。
    pub members: Vec<usize>,
}

/// 按小时分组：新的在前，同一时刻按会话键排；没有时间的归到最后一组（`groupSessionsByHour`）。
pub fn group_sessions_by_hour(sessions: &[Timed], offset_secs: impl Fn(i64) -> i64, unknown_label: &str) -> Vec<HourGroup> {
    let mut order: Vec<usize> = (0..sessions.len()).collect();
    order.sort_by(|&left, &right| {
        let delta = stamp(session_moment(&sessions[right])) - stamp(session_moment(&sessions[left]));
        if delta != 0.0 && !delta.is_nan() {
            return if delta > 0.0 { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less };
        }
        sessions[left].session_key.cmp(sessions[right].session_key)
    });
    let mut groups: Vec<HourGroup> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for at in order {
        let (key, label) = match session_moment(&sessions[at]).and_then(parse_iso_ms) {
            Some(ms) => {
                let parts = zoned(ms, offset_secs(ms.div_euclid(1000)));
                let next = (parts.hour + 1) % 24;
                (format!("{}-{:02}-{:02}-{:02}", parts.year, parts.month, parts.day, parts.hour), format!("{:02}:00 – {next:02}:00", parts.hour))
            }
            None => ("unknown".to_string(), unknown_label.to_string()),
        };
        match index.get(&key) {
            Some(&group) => groups[group].members.push(at),
            None => {
                index.insert(key.clone(), groups.len());
                groups.push(HourGroup { key, label, members: vec![at] });
            }
        }
    }
    groups
}

/// 一组会话里最近的时间点（`latestMoment`）。
pub fn latest_moment<'a>(sessions: &[Timed<'a>]) -> Option<&'a str> {
    let mut best = None;
    let mut best_stamp = f64::NEG_INFINITY;
    for session in sessions {
        let moment = session_moment(session);
        let at = stamp(moment);
        if at > best_stamp {
            best_stamp = at;
            best = moment;
        }
    }
    best
}

/// 刷新后新出现的会话键，用来闪一下（`arrivedKeys`）；第一次加载不闪。
pub fn arrived_keys<'a>(previous: Option<&HashSet<String>>, next: &'a [String]) -> Vec<&'a String> {
    match previous {
        None => Vec::new(),
        Some(previous) => next.iter().filter(|key| !previous.contains(*key)).collect(),
    }
}

/// 话题在哪个区；找不到按活跃（`topicZone`）。
pub fn topic_zone<'a>(topics: &[(&str, &'a str)], topic_id: &str) -> &'a str {
    topics.iter().find(|(id, _)| *id == topic_id).map_or("active", |(_, zone)| *zone)
}

// ---- 按话题分组 ----

#[derive(Debug, PartialEq, Eq)]
pub struct TopicGroup {
    pub topic_id: Option<String>,
    pub topic_name: String,
    /// 在传入列表里的下标，按更新时间新到旧。
    pub members: Vec<usize>,
}

pub struct Groupable<'a> {
    pub session_key: &'a str,
    pub topic_id: Option<&'a str>,
    pub topic_name: Option<&'a str>,
    pub updated_at: Option<&'a str>,
}

/// 按话题分组（`groupSessionsByTopic`）：组内新到旧，组之间按各自最新会话新到旧，同时间按话题名排；
/// 没话题的归到「未归属」，后面的会话带了话题名就改用它。
pub fn group_sessions_by_topic(sessions: &[Groupable], unassigned: &str) -> Vec<TopicGroup> {
    let mut groups: Vec<TopicGroup> = Vec::new();
    let mut index: HashMap<&str, usize> = HashMap::new();
    for (at, session) in sessions.iter().enumerate() {
        let key = session.topic_id.unwrap_or("");
        if let Some(&found) = index.get(key) {
            groups[found].members.push(at);
            if session.topic_id.is_some() && groups[found].topic_name == unassigned {
                if let Some(name) = session.topic_name.filter(|name| !name.is_empty()) {
                    groups[found].topic_name = name.to_string();
                }
            }
            continue;
        }
        let topic_name = match session.topic_id {
            None => unassigned.to_string(),
            Some(_) => session.topic_name.filter(|name| !name.is_empty()).unwrap_or(unassigned).to_string(),
        };
        index.insert(key, groups.len());
        groups.push(TopicGroup { topic_id: session.topic_id.map(str::to_string), topic_name, members: vec![at] });
    }
    let newest = |left: &usize, right: &usize| {
        let (left, right) = (&sessions[*left], &sessions[*right]);
        let delta = stamp(right.updated_at) - stamp(left.updated_at);
        if delta > 0.0 {
            std::cmp::Ordering::Greater
        } else if delta < 0.0 {
            std::cmp::Ordering::Less
        } else {
            left.session_key.cmp(right.session_key)
        }
    };
    for group in &mut groups {
        group.members.sort_by(newest);
    }
    groups.sort_by(|left, right| {
        let delta = stamp(sessions[right.members[0]].updated_at) - stamp(sessions[left.members[0]].updated_at);
        if delta > 0.0 {
            std::cmp::Ordering::Greater
        } else if delta < 0.0 {
            std::cmp::Ordering::Less
        } else {
            left.topic_name.cmp(&right.topic_name)
        }
    });
    groups
}

// ---- 来源筛选 ----

/// 各来源的会话数，多的在前，同数按来源名排（`countBySource`）。
pub fn count_by_source<'a>(sources: impl IntoIterator<Item = &'a str>) -> Vec<(String, usize)> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for source in sources {
        *counts.entry(source).or_insert(0) += 1;
    }
    let mut list: Vec<(String, usize)> = counts.into_iter().map(|(source, count)| (source.to_string(), count)).collect();
    list.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
    list
}

/// 按来源和关键字筛：标题或摘要包含（不分大小写）。`source` 为 `None` 表示全部（`filterSessions`）。
pub fn session_matches(source_filter: Option<&str>, query: &str, source: &str, title: &str, summary: &str) -> bool {
    if source_filter.is_some_and(|wanted| wanted != source) {
        return false;
    }
    let needle = query.trim().to_lowercase();
    needle.is_empty() || title.to_lowercase().contains(&needle) || summary.to_lowercase().contains(&needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(_: i64) -> i64 {
        0
    }

    #[test]
    fn mode_defaults_to_topic() {
        assert_eq!(read_mode(Some("time")), TodayMode::Time);
        assert_eq!((read_mode(Some("x")), read_mode(None)), (TodayMode::Topic, TodayMode::Topic));
        assert_eq!(mode_value(TodayMode::Time), "time");
    }

    #[test]
    fn heading_has_the_weekday() {
        assert_eq!(format_today_heading("2026-12-09", Language::Zh), "2026年12月9日 · 星期三");
        assert_eq!(format_today_heading("2026-12-09", Language::En), "Dec 9, 2026 · Wednesday");
        assert_eq!(format_today_heading("1970-01-01", Language::En), "Jan 1, 1970 · Thursday");
        assert_eq!(format_today_heading("2024-02-29", Language::Zh), "2024年2月29日 · 星期四");
        assert_eq!(format_today_heading("昨天", Language::Zh), "昨天");
        assert_eq!(format_day("2026-13-01", Language::Zh), "2026-13-01");
        assert_eq!(format_count(1234567), "1,234,567");
    }

    #[test]
    fn stats_skip_dropped_todos_and_blank_sources() {
        let sessions = [
            StatSession { source: "codex", topic_id: Some("t1"), todos: vec!["open", "done", "dropped"] },
            StatSession { source: "codex", topic_id: Some("t1"), todos: vec!["in_progress"] },
            StatSession { source: "", topic_id: None, todos: vec![] },
            StatSession { source: "claude-code", topic_id: Some("t2"), todos: vec![] },
        ];
        assert_eq!(summarize_today(&sessions), TodayStats { sessions: 4, sources: 2, topics: 2, unassigned: 1, open_todos: 2, done_todos: 1 });
        assert_eq!(summarize_today(&[]), TodayStats::default());
    }

    fn input<'a>(reachable: Option<bool>, email: Option<&'a str>, warnings: &[&'a str], sessions: usize, sync: Option<&'a str>) -> GuideInput<'a> {
        GuideInput { drive_reachable: reachable, account_email: email, warning_codes: warnings.to_vec(), session_count: sessions, last_sync_at: sync }
    }

    #[test]
    fn guide_follows_drive_model_and_capture() {
        let steps = guide_steps(&input(Some(true), Some(" a@b.c "), &[], 0, None));
        assert_eq!(steps.iter().map(|step| step.done).collect::<Vec<_>>(), vec![true, true, false]);
        assert_eq!(steps[0].drive, Some((DriveState::Connected, "a@b.c".into())));
        assert!(empty_capture_setup(&steps));
        let steps = guide_steps(&input(Some(false), None, &["LLM_KEY_MISSING", "OTHER"], 2, None));
        assert_eq!(steps.iter().map(|step| step.done).collect::<Vec<_>>(), vec![false, false, true]);
        assert!(!empty_capture_setup(&steps));
        assert!(!empty_capture_setup(&[]));
        assert_eq!(guide_summary(&steps), (1, 3, true));
        assert_eq!(guide_summary(&guide_steps(&input(Some(true), None, &[], 1, None))), (3, 3, false));
    }

    #[test]
    fn guide_copy_per_state() {
        let step = |reachable, email| guide_steps(&input(reachable, email, &[], 0, None)).remove(0);
        assert_eq!(guide_copy(&step(None, None)), GuideCopy { title: "todayGuideDriveChecking", hint: "todayGuideDriveCheckingHint", action: None, email: None });
        assert_eq!(guide_copy(&step(Some(false), None)).action, Some("todayGuideDriveAction"));
        let offline = guide_copy(&step(Some(false), Some("a@b.c")));
        assert_eq!((offline.title, offline.email.as_deref()), ("todayGuideDriveOffline", Some("a@b.c")));
        assert_eq!(guide_copy(&step(Some(true), None)).hint, "todayGuideDriveConnectedNoEmailHint");
        assert_eq!(guide_copy(&step(Some(true), Some("a@b.c"))).email.as_deref(), Some("a@b.c"));
        let rest = guide_steps(&input(Some(true), None, &["LLM_X"], 0, None));
        assert_eq!(guide_copy(&rest[1]).action, Some("todayGuideModelAction"));
        assert_eq!(guide_copy(&rest[2]).title, "todayGuideCapture");
        let done = guide_steps(&input(Some(true), None, &[], 1, None));
        assert_eq!((guide_copy(&done[1]).action, guide_copy(&done[2]).title), (None, "todayGuideCaptureDone"));
    }

    #[test]
    fn done_steps_fold_only_while_something_is_pending() {
        let steps = guide_steps(&input(Some(true), None, &["LLM_X"], 0, None));
        let (done, pending, collapsed) = fold_guide_steps(&steps);
        assert_eq!((done.len(), pending.len(), collapsed), (1, 2, true));
        let all = guide_steps(&input(Some(true), None, &[], 1, None));
        assert!(!fold_guide_steps(&all).2);
        assert_eq!(join_guide_names(&["a".into(), "".into(), "b".into()], "、"), "a、b");
    }

    fn timed<'a>(key: &'a str, updated: Option<&'a str>, started: Option<&'a str>) -> Timed<'a> {
        Timed { session_key: key, updated_at: updated, started_at: started }
    }

    #[test]
    fn sessions_group_by_hour_newest_first() {
        let sessions = [
            timed("a", Some("2026-12-09T09:10:00Z"), None),
            timed("b", Some("2026-12-09T10:59:00Z"), None),
            timed("c", None, Some("2026-12-09T09:55:00Z")),
            timed("d", None, None),
            timed("e", Some("2026-12-09T23:30:00Z"), None),
            timed("f", Some(""), Some("坏时间")),
        ];
        let groups = group_sessions_by_hour(&sessions, utc, "时间未知");
        let view: Vec<_> = groups.iter().map(|group| (group.label.as_str(), group.members.clone())).collect();
        assert_eq!(view, vec![("23:00 – 00:00", vec![4]), ("10:00 – 11:00", vec![1]), ("09:00 – 10:00", vec![2, 0]), ("时间未知", vec![3, 5])]);
        assert_eq!(groups[0].key, "2026-12-09-23");
        // 时区偏移改变所属小时和日期。
        let shifted = group_sessions_by_hour(&sessions[4..5], |_| 8 * 3600, "?");
        assert_eq!((shifted[0].key.as_str(), shifted[0].label.as_str()), ("2026-12-10-07", "07:00 – 08:00"));
        assert_eq!(latest_moment(&sessions), Some("2026-12-09T23:30:00Z"));
        assert_eq!(latest_moment(&sessions[3..4]), None);
    }

    #[test]
    fn same_moment_orders_by_key() {
        let sessions = [timed("b", Some("2026-12-09T09:00:00Z"), None), timed("a", Some("2026-12-09T09:00:00Z"), None)];
        assert_eq!(group_sessions_by_hour(&sessions, utc, "?")[0].members, vec![1, 0]);
    }

    #[test]
    fn arrivals_skip_the_first_load() {
        let next = vec!["a".to_string(), "b".to_string()];
        assert!(arrived_keys(None, &next).is_empty());
        let previous: HashSet<String> = ["a".to_string()].into();
        assert_eq!(arrived_keys(Some(&previous), &next), vec![&"b".to_string()]);
        assert_eq!(topic_zone(&[("t1", "history")], "t1"), "history");
        assert_eq!(topic_zone(&[("t1", "history")], "t2"), "active");
    }

    #[test]
    fn topic_groups_order_by_latest_session() {
        let item = |key, topic: Option<&'static str>, name: Option<&'static str>, at: Option<&'static str>| Groupable { session_key: key, topic_id: topic, topic_name: name, updated_at: at };
        let sessions = [
            item("a", Some("t1"), None, Some("2026-12-09T08:00:00Z")),
            item("b", None, None, Some("2026-12-09T09:00:00Z")),
            item("c", Some("t1"), Some("话题一"), Some("2026-12-09T10:00:00Z")),
            item("d", Some("t2"), Some("话题二"), Some("2026-12-09T07:00:00Z")),
            item("e", Some("t2"), Some("话题二"), None),
        ];
        let groups = group_sessions_by_topic(&sessions, "未归属");
        let view: Vec<_> = groups.iter().map(|group| (group.topic_id.as_deref(), group.topic_name.as_str(), group.members.clone())).collect();
        // t1 最新 10:00 在前（名字被后来的会话补上），未归属 09:00，t2 最新 07:00 最后；t2 内没时间的排后。
        assert_eq!(view, vec![(Some("t1"), "话题一", vec![2, 0]), (None, "未归属", vec![1]), (Some("t2"), "话题二", vec![3, 4])]);
        assert!(group_sessions_by_topic(&[], "x").is_empty());
    }

    #[test]
    fn source_counts_and_filters() {
        assert_eq!(count_by_source(["b", "a", "b", "c", "a", "b"]), vec![("b".into(), 3), ("a".into(), 2), ("c".into(), 1)]);
        assert_eq!(count_by_source(["y", "x"]), vec![("x".into(), 1), ("y".into(), 1)]);
        assert!(session_matches(None, "", "codex", "T", "S"));
        assert!(session_matches(Some("codex"), " ABC ", "codex", "xabcx", ""));
        assert!(session_matches(None, "摘要", "codex", "", "这是摘要"));
        assert!(!session_matches(Some("cursor"), "", "codex", "T", "S"));
        assert!(!session_matches(None, "zzz", "codex", "T", "S"));
    }
}
