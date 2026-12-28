//! 状态页的显示规则：照搬网页 `pages/status/logic.ts`、`lib/drive-state.ts` 和 `lib/copy.ts` 的 `consolidationView`。
//! 同输入对照过网页函数（见测试里的期望值）。

use std::collections::HashSet;

use crate::settings::account::{DriveState, drive_email, drive_state};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeroKind {
    Loading,
    Ok,
    Warn,
    Danger,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeroFault {
    Refine,
    Sync,
    Drive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WarningAction {
    Model,
    Sync,
    Login,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen {
    Loading,
    Offline,
    Error,
    Ready,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DotTone {
    Ok,
    Warn,
    Bad,
    Muted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConsolidationView {
    Unknown,
    Disabled,
    Stale,
    Ready,
    Idle,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Warning {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttentionItem {
    pub key: String,
    pub code: String,
    pub message: String,
    pub action: WarningAction,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct HeroInput<'a> {
    pub has_status: bool,
    pub drive_reachable: Option<bool>,
    pub drive_email: Option<&'a str>,
    pub refine_error: Option<&'a str>,
    pub sync_error: Option<&'a str>,
    pub warning_count: usize,
}

fn filled(text: Option<&str>) -> bool {
    text.is_some_and(|text| !text.trim().is_empty())
}

fn drive_of(input: &HeroInput) -> DriveState {
    drive_state(input.drive_reachable, &drive_email(input.drive_email))
}

pub fn hero_kind(input: &HeroInput) -> HeroKind {
    if !input.has_status {
        return HeroKind::Loading;
    }
    if filled(input.refine_error) || drive_of(input) == DriveState::Offline || filled(input.sync_error) {
        return HeroKind::Danger;
    }
    if input.warning_count > 0 { HeroKind::Warn } else { HeroKind::Ok }
}

/// 危险时标题点名哪一项：提炼和同步的错误优先，Drive 连不上只在没有别的错时才点名。
pub fn hero_fault(input: &HeroInput) -> Option<HeroFault> {
    if hero_kind(input) != HeroKind::Danger {
        return None;
    }
    if filled(input.refine_error) {
        return Some(HeroFault::Refine);
    }
    if filled(input.sync_error) {
        return Some(HeroFault::Sync);
    }
    if drive_of(input) == DriveState::Offline {
        return Some(HeroFault::Drive);
    }
    Some(HeroFault::Sync)
}

pub fn warning_action(code: &str) -> WarningAction {
    let mut normalized = String::new();
    let mut gap = false;
    for ch in code.trim().to_uppercase().chars() {
        if ch.is_whitespace() || ch == '-' {
            gap = true;
            continue;
        }
        if gap {
            normalized.push('_');
            gap = false;
        }
        normalized.push(ch);
    }
    if gap {
        normalized.push('_');
    }
    if normalized.is_empty() {
        return WarningAction::None;
    }
    if normalized.starts_with("LLM_") {
        return WarningAction::Model;
    }
    if normalized == "AUTH_REQUIRED" || normalized.contains("DRIVE") {
        return WarningAction::Login;
    }
    if ["SYNC_", "INDEX_", "SEARCH_"].iter().any(|prefix| normalized.starts_with(prefix)) {
        return WarningAction::Sync;
    }
    WarningAction::None
}

/// 去掉空消息和重复（同 code 同消息）的警告。
pub fn attention_items(warnings: &[Warning]) -> Vec<AttentionItem> {
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for warning in warnings {
        let message = warning.message.trim();
        if message.is_empty() {
            continue;
        }
        let code = warning.code.trim();
        let key = format!("{code}:{message}");
        if !seen.insert(key.clone()) {
            continue;
        }
        items.push(AttentionItem { key, code: code.to_string(), message: message.to_string(), action: warning_action(code) });
    }
    items
}

/// 没登录 Drive 要补一行登录提示，除非 daemon 已经报了（`needsDriveLogin`）。
pub fn needs_drive_login(state: DriveState, warning_codes: &[&str]) -> bool {
    state == DriveState::SignedOut
        && !warning_codes.iter().any(|code| {
            let code = code.trim().to_uppercase();
            code == "AUTH_REQUIRED" || code.contains("DRIVE")
        })
}

pub fn with_drive_signed_out_warning(warnings: &[Warning], needs_login: bool, message: &str) -> Vec<Warning> {
    let mut all = warnings.to_vec();
    if needs_login && !message.trim().is_empty() {
        all.push(Warning { code: "DRIVE_SIGNED_OUT".into(), message: message.to_string() });
    }
    all
}

/// 沉淀过期而 daemon 没报时补一行。
pub fn with_consolidation_warning(warnings: &[Warning], stale: bool, message: &str) -> Vec<Warning> {
    let mut all = warnings.to_vec();
    if stale && !message.trim().is_empty() && !warnings.iter().any(|warning| warning.code.trim().to_uppercase() == "CONSOLIDATION_STALE") {
        all.push(Warning { code: "CONSOLIDATION_STALE".into(), message: message.to_string() });
    }
    all
}

pub fn consolidation_view(present: bool, enabled: Option<bool>, status: Option<&str>, stale: Option<bool>, last_finished_at: Option<&str>) -> ConsolidationView {
    if !present {
        return ConsolidationView::Unknown;
    }
    if status == Some("disabled") || enabled == Some(false) {
        return ConsolidationView::Disabled;
    }
    if status == Some("stale") || stale == Some(true) {
        return ConsolidationView::Stale;
    }
    if last_finished_at.is_some_and(|at| !at.is_empty()) { ConsolidationView::Ready } else { ConsolidationView::Idle }
}

pub fn is_unreachable_error(message: Option<&str>) -> bool {
    let Some(message) = message.map(str::trim).filter(|message| !message.is_empty()) else { return false };
    let lower = message.to_lowercase();
    ["failed to fetch", "load failed", "networkerror", "network error", "无法连接", "连不上", "不是 json", "invalid_response", "daemon_unreachable", "econnrefused", "fetch failed", "socket hang up"].iter().any(|needle| lower.contains(needle))
}

pub fn screen(loading: bool, has_status: bool, error: Option<&str>) -> Screen {
    if has_status {
        return Screen::Ready;
    }
    if loading {
        return Screen::Loading;
    }
    if error.is_some_and(|error| !error.is_empty()) && !is_unreachable_error(error) { Screen::Error } else { Screen::Offline }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncTone {
    Bad,
    Muted,
    Ok,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncLine {
    pub tone: SyncTone,
    pub message: Option<String>,
    pub at: Option<String>,
}

/// 同步这一行：有错误就是失败，没同步过是灰色，其余是上次同步时间；积压不改变颜色。
pub fn sync_line(last_error: Option<&str>, last_error_at: Option<&str>, last_sync_at: Option<&str>) -> SyncLine {
    let message = last_error.map(str::trim).unwrap_or("");
    if !message.is_empty() {
        let at = last_error_at.map(str::trim).unwrap_or("");
        return SyncLine { tone: SyncTone::Bad, message: Some(message.to_string()), at: (!at.is_empty()).then(|| at.to_string()) };
    }
    let at = last_sync_at.map(str::trim).unwrap_or("");
    if at.is_empty() {
        return SyncLine { tone: SyncTone::Muted, message: None, at: None };
    }
    SyncLine { tone: SyncTone::Ok, message: None, at: Some(at.to_string()) }
}

pub fn drive_tone(state: DriveState) -> DotTone {
    match state {
        DriveState::Connected => DotTone::Ok,
        DriveState::Offline => DotTone::Bad,
        DriveState::SignedOut => DotTone::Warn,
        DriveState::Checking => DotTone::Muted,
    }
}

pub fn refine_tone(pending: u64, last_error: Option<&str>) -> DotTone {
    if filled(last_error) {
        DotTone::Bad
    } else if pending > 0 {
        DotTone::Warn
    } else {
        DotTone::Ok
    }
}

pub fn search_tone(ready: bool, documents: u64) -> DotTone {
    if ready {
        DotTone::Ok
    } else if documents > 0 {
        DotTone::Warn
    } else {
        DotTone::Muted
    }
}

/// 网页会话这一行只在负责提炼网页会话的那台设备上显示。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WebLine {
    Hidden,
    Pending(u64),
    Done,
}

pub fn web_session_line(is_local_processor: Option<bool>, pending: f64) -> WebLine {
    if is_local_processor != Some(true) {
        return WebLine::Hidden;
    }
    if !pending.is_finite() || pending <= 0.0 { WebLine::Done } else { WebLine::Pending(pending.floor() as u64) }
}

/// 错误日志里去掉已经作为警告显示过的行。
pub fn logs_beside_warnings<'a>(logs: &'a [(Option<String>, String)], warnings: &[Warning]) -> Vec<&'a (Option<String>, String)> {
    let shown: HashSet<&str> = warnings.iter().map(|warning| warning.message.trim()).filter(|message| !message.is_empty()).collect();
    logs.iter().filter(|(_, message)| !message.trim().is_empty() && !shown.contains(message.trim())).collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureView {
    pub source: String,
    pub last_capture_at: Option<String>,
    pub error: Option<String>,
    pub count: Option<i64>,
    pub enabled: bool,
}

pub fn capture_tone(row: &CaptureView) -> DotTone {
    if row.error.as_deref().is_some_and(|error| !error.is_empty()) {
        DotTone::Bad
    } else if !row.enabled || row.last_capture_at.is_none() {
        DotTone::Muted
    } else {
        DotTone::Ok
    }
}

const SOURCE_ORDER: [&str; 9] = ["claude-code", "codex", "grok-build", "cursor", "gemini-cli", "pi", "t3-code", "zcode", "alma"];

/// 已知来源在前，daemon 多报的来源在后；有设置时按设置里的来源（`captureViews`）。
pub fn capture_views(rows: &[(String, Option<String>, Option<String>)], counts: &std::collections::HashMap<String, i64>, enabled: Option<&[(String, bool)]>) -> Vec<CaptureView> {
    let base: Vec<&str> = match enabled {
        Some(enabled) => enabled.iter().map(|(source, _)| source.as_str()).collect(),
        None => SOURCE_ORDER.to_vec(),
    };
    let mut order: Vec<&str> = Vec::new();
    let mut seen = HashSet::new();
    for source in base.into_iter().chain(rows.iter().map(|(source, _, _)| source.as_str())) {
        if source.trim().is_empty() || !seen.insert(source) {
            continue;
        }
        order.push(source);
    }
    order
        .into_iter()
        .map(|source| {
            let row = rows.iter().find(|(name, _, _)| name == source);
            CaptureView {
                source: source.to_string(),
                last_capture_at: row.and_then(|row| row.1.clone()),
                error: row.and_then(|row| row.2.clone()),
                count: counts.get(source).copied(),
                enabled: enabled.and_then(|enabled| enabled.iter().find(|(name, _)| name == source)).is_none_or(|(_, on)| *on),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn warn(code: &str, message: &str) -> Warning {
        Warning { code: code.into(), message: message.into() }
    }

    fn input<'a>(refine: Option<&'a str>, sync: Option<&'a str>, reachable: Option<bool>, email: Option<&'a str>, warnings: usize) -> HeroInput<'a> {
        HeroInput { has_status: true, drive_reachable: reachable, drive_email: email, refine_error: refine, sync_error: sync, warning_count: warnings }
    }

    #[test]
    fn hero_kind_and_fault_follow_the_web() {
        assert_eq!(hero_kind(&HeroInput::default()), HeroKind::Loading);
        assert_eq!(hero_kind(&input(None, None, Some(true), Some("a@b"), 0)), HeroKind::Ok);
        assert_eq!(hero_kind(&input(None, None, Some(true), Some("a@b"), 2)), HeroKind::Warn);
        // 没登录是警告，不是故障。
        assert_eq!(hero_kind(&input(None, None, Some(false), None, 1)), HeroKind::Warn);
        assert_eq!(hero_kind(&input(None, None, Some(false), Some("a@b"), 0)), HeroKind::Danger);
        assert_eq!(hero_kind(&input(Some(" "), None, None, None, 0)), HeroKind::Ok);
        let both = input(Some("提炼挂了"), Some("同步挂了"), Some(false), Some("a@b"), 3);
        assert_eq!((hero_kind(&both), hero_fault(&both)), (HeroKind::Danger, Some(HeroFault::Refine)));
        let sync = input(None, Some("同步挂了"), Some(false), Some("a@b"), 0);
        assert_eq!(hero_fault(&sync), Some(HeroFault::Sync));
        let drive = input(None, None, Some(false), Some("a@b"), 0);
        assert_eq!(hero_fault(&drive), Some(HeroFault::Drive));
        assert_eq!(hero_fault(&input(None, None, Some(true), Some("a@b"), 0)), None);
    }

    #[test]
    fn warning_actions_by_code() {
        let cases = [
            ("LLM_NO_KEY", WarningAction::Model),
            ("llm_x", WarningAction::Model),
            ("AUTH_REQUIRED", WarningAction::Login),
            ("auth-required", WarningAction::Login),
            ("DRIVE_OFFLINE", WarningAction::Login),
            ("MY DRIVE", WarningAction::Login),
            ("SYNC_FAILED", WarningAction::Sync),
            ("INDEX_STALE", WarningAction::Sync),
            ("search_down", WarningAction::Sync),
            ("CONSOLIDATION_STALE", WarningAction::None),
            ("", WarningAction::None),
            ("  ", WarningAction::None),
        ];
        for (code, expected) in cases {
            assert_eq!(warning_action(code), expected, "{code}");
        }
    }

    #[test]
    fn attention_drops_blank_and_duplicate_rows() {
        let items = attention_items(&[warn(" A ", " 一 "), warn("A", "一"), warn("A", "  "), warn("B", "一"), warn("LLM_X", "模型")]);
        let keys: Vec<&str> = items.iter().map(|item| item.key.as_str()).collect();
        assert_eq!(keys, ["A:一", "B:一", "LLM_X:模型"]);
        assert_eq!(items[0].code, "A");
        assert_eq!(items[2].action, WarningAction::Model);
    }

    #[test]
    fn extra_warnings() {
        assert!(needs_drive_login(DriveState::SignedOut, &[]));
        assert!(!needs_drive_login(DriveState::SignedOut, &["auth_required"]));
        assert!(!needs_drive_login(DriveState::SignedOut, &["DRIVE_X"]));
        assert!(!needs_drive_login(DriveState::Offline, &[]));
        let base = [warn("A", "x")];
        assert_eq!(with_drive_signed_out_warning(&base, true, "未登录").len(), 2);
        assert_eq!(with_drive_signed_out_warning(&base, true, " ").len(), 1);
        assert_eq!(with_drive_signed_out_warning(&base, false, "未登录").len(), 1);
        assert_eq!(with_consolidation_warning(&base, true, "过期")[1].code, "CONSOLIDATION_STALE");
        assert_eq!(with_consolidation_warning(&[warn(" consolidation_stale ", "x")], true, "过期").len(), 1);
        assert_eq!(with_consolidation_warning(&base, false, "过期").len(), 1);
    }

    #[test]
    fn consolidation_views() {
        assert_eq!(consolidation_view(false, None, None, None, None), ConsolidationView::Unknown);
        assert_eq!(consolidation_view(true, Some(false), Some("ok"), None, Some("t")), ConsolidationView::Disabled);
        assert_eq!(consolidation_view(true, Some(true), Some("disabled"), None, None), ConsolidationView::Disabled);
        assert_eq!(consolidation_view(true, Some(true), Some("stale"), None, Some("t")), ConsolidationView::Stale);
        assert_eq!(consolidation_view(true, Some(true), Some("ok"), Some(true), None), ConsolidationView::Stale);
        assert_eq!(consolidation_view(true, Some(true), Some("ok"), Some(false), Some("t")), ConsolidationView::Ready);
        assert_eq!(consolidation_view(true, Some(true), Some("ok"), Some(false), None), ConsolidationView::Idle);
    }

    #[test]
    fn screens() {
        assert_eq!(screen(true, true, Some("x")), Screen::Ready);
        assert_eq!(screen(true, false, None), Screen::Loading);
        assert_eq!(screen(false, false, None), Screen::Offline);
        assert_eq!(screen(false, false, Some("Failed to fetch")), Screen::Offline);
        assert_eq!(screen(false, false, Some("无法连接 daemon")), Screen::Offline);
        assert_eq!(screen(false, false, Some("HTTP 500")), Screen::Error);
        assert!(is_unreachable_error(Some("ECONNREFUSED 127.0.0.1")));
        assert!(!is_unreachable_error(Some("  ")));
        assert!(!is_unreachable_error(None));
    }

    #[test]
    fn sync_line_and_tones() {
        let bad = sync_line(Some(" 失败 "), Some(" 2026-12-09T01:00:00Z "), Some("2026-12-08T01:00:00Z"));
        assert_eq!((bad.tone, bad.message.as_deref(), bad.at.as_deref()), (SyncTone::Bad, Some("失败"), Some("2026-12-09T01:00:00Z")));
        assert_eq!(sync_line(Some("失败"), Some(" "), None).at, None);
        assert_eq!(sync_line(Some(" "), None, Some("t")).tone, SyncTone::Ok);
        assert_eq!(sync_line(None, None, Some(" ")).tone, SyncTone::Muted);
        assert_eq!(drive_tone(DriveState::SignedOut), DotTone::Warn);
        assert_eq!(drive_tone(DriveState::Checking), DotTone::Muted);
        assert_eq!(refine_tone(3, Some(" ")), DotTone::Warn);
        assert_eq!(refine_tone(0, Some("x")), DotTone::Bad);
        assert_eq!(refine_tone(0, None), DotTone::Ok);
        assert_eq!((search_tone(true, 0), search_tone(false, 5), search_tone(false, 0)), (DotTone::Ok, DotTone::Warn, DotTone::Muted));
    }

    #[test]
    fn web_line_and_logs() {
        assert_eq!(web_session_line(Some(false), 3.0), WebLine::Hidden);
        assert_eq!(web_session_line(None, 3.0), WebLine::Hidden);
        assert_eq!(web_session_line(Some(true), 0.0), WebLine::Done);
        assert_eq!(web_session_line(Some(true), f64::NAN), WebLine::Done);
        assert_eq!(web_session_line(Some(true), 2.9), WebLine::Pending(2));
        let logs = vec![(None, "a".to_string()), (Some("t".to_string()), " b ".to_string()), (None, "  ".to_string())];
        let shown = logs_beside_warnings(&logs, &[warn("X", " a ")]);
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].1, " b ");
    }

    #[test]
    fn captures_follow_the_enabled_list_then_extras() {
        let rows = vec![("codex".to_string(), Some("2026-12-09T01:00:00Z".to_string()), None), ("mystery".to_string(), None, Some("坏了".to_string()))];
        let counts = std::collections::HashMap::from([("codex".to_string(), 7)]);
        let plain = capture_views(&rows, &counts, None);
        let names: Vec<&str> = plain.iter().map(|row| row.source.as_str()).collect();
        assert_eq!(names, ["claude-code", "codex", "grok-build", "cursor", "gemini-cli", "pi", "t3-code", "zcode", "alma", "mystery"]);
        assert_eq!(plain[1].count, Some(7));
        assert!(plain.iter().all(|row| row.enabled));
        let enabled = vec![("pi".to_string(), false), ("codex".to_string(), true)];
        let listed = capture_views(&rows, &counts, Some(&enabled));
        let names: Vec<&str> = listed.iter().map(|row| row.source.as_str()).collect();
        assert_eq!(names, ["pi", "codex", "mystery"]);
        assert_eq!((listed[0].enabled, listed[1].enabled, listed[2].enabled), (false, true, true));
        assert_eq!((capture_tone(&listed[0]), capture_tone(&listed[1]), capture_tone(&listed[2])), (DotTone::Muted, DotTone::Ok, DotTone::Bad));
    }
}
