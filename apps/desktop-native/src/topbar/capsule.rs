//! 顶栏状态胶囊：和网页 `apps/web/src/lib/health.ts`、`drive-state.ts` 以及
//! `shell.tsx` 的 `shellCapsuleKind` 同一套判断。

use serde_json::Value;

use super::Language;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Offline,
    RefineError,
    SyncError,
    Warn,
    Ok,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Drive {
    Checking,
    SignedOut,
    Offline,
    Connected,
}

fn text<'a>(value: Option<&'a Value>) -> &'a str {
    value.and_then(Value::as_str).map(str::trim).unwrap_or("")
}

fn drive(status: &Value) -> Drive {
    let drive = status.get("drive");
    match drive.and_then(|drive| drive.get("reachable")).and_then(Value::as_bool) {
        None => Drive::Checking,
        Some(true) => Drive::Connected,
        Some(false) if text(drive.and_then(|drive| drive.get("accountEmail"))).is_empty() => Drive::SignedOut,
        Some(false) => Drive::Offline,
    }
}

fn warning_codes(status: &Value) -> impl Iterator<Item = &str> {
    status
        .get("warnings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|warning| text(warning.get("code")))
}

/// daemon 的警告数，加上没登录 Drive 而 daemon 还没报对应警告的那一条。
pub fn warning_count(status: &Value) -> usize {
    let listed = warning_codes(status).count();
    let needs_login = drive(status) == Drive::SignedOut
        && !warning_codes(status).any(|code| {
            let code = code.to_ascii_uppercase();
            code == "AUTH_REQUIRED" || code.contains("DRIVE")
        });
    listed + usize::from(needs_login)
}

/// 没读到过状态就是后台未连接；读到过之后一直按最后一次的结果显示。
/// 优先级：未连接 > 提炼出错 > 同步异常 > 有警告 > 正常。
pub fn kind(status: Option<&Value>) -> Kind {
    let Some(status) = status else { return Kind::Offline };
    if !text(status.pointer("/refine/lastError")).is_empty() {
        return Kind::RefineError;
    }
    if !text(status.pointer("/sync/lastError")).is_empty() || drive(status) == Drive::Offline {
        return Kind::SyncError;
    }
    if warning_count(status) > 0 {
        return Kind::Warn;
    }
    Kind::Ok
}

pub fn label(kind: Kind, count: usize, language: Language) -> String {
    let zh = language == Language::Zh;
    match kind {
        Kind::Offline => if zh { "后台未连接" } else { "Daemon is offline" }.to_string(),
        Kind::RefineError => if zh { "提炼出错" } else { "Refine failed" }.to_string(),
        Kind::SyncError => if zh { "同步异常" } else { "Sync problem" }.to_string(),
        Kind::Warn if zh => format!("{count} 项需要处理"),
        Kind::Warn => format!("{count} to handle"),
        Kind::Ok => if zh { "运行正常" } else { "Running normally" }.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn status(drive: Value, refine: Value, sync: Value, warnings: Value) -> Value {
        json!({ "drive": drive, "refine": { "lastError": refine }, "sync": { "lastError": sync }, "warnings": warnings })
    }

    #[test]
    fn follows_the_web_priority() {
        let ok_drive = json!({ "reachable": true, "accountEmail": "a@b" });
        assert_eq!(kind(None), Kind::Offline);
        assert_eq!(kind(Some(&status(ok_drive.clone(), json!("boom"), json!("x"), json!([])))), Kind::RefineError);
        assert_eq!(kind(Some(&status(ok_drive.clone(), json!(" "), json!("x"), json!([])))), Kind::SyncError);
        let offline = json!({ "reachable": false, "accountEmail": "a@b" });
        assert_eq!(kind(Some(&status(offline, json!(null), json!(null), json!([])))), Kind::SyncError);
        let warned = status(ok_drive.clone(), json!(null), json!(null), json!([{ "code": "CONSOLIDATION_STALE" }]));
        assert_eq!(kind(Some(&warned)), Kind::Warn);
        assert_eq!(warning_count(&warned), 1);
        assert_eq!(kind(Some(&status(ok_drive, json!(null), json!(null), json!([])))), Kind::Ok);
    }

    #[test]
    fn a_signed_out_drive_is_one_more_warning_unless_already_reported() {
        let signed_out = json!({ "reachable": false, "accountEmail": null });
        let bare = status(signed_out.clone(), json!(null), json!(null), json!([]));
        assert_eq!(kind(Some(&bare)), Kind::Warn);
        assert_eq!(warning_count(&bare), 1);
        let reported = status(signed_out, json!(null), json!(null), json!([{ "code": "auth_required" }]));
        assert_eq!(warning_count(&reported), 1);
        let unknown = status(json!({ "reachable": null }), json!(null), json!(null), json!([]));
        assert_eq!(kind(Some(&unknown)), Kind::Ok);
    }

    #[test]
    fn labels_match_the_web_texts() {
        assert_eq!(label(Kind::Warn, 1, Language::Zh), "1 项需要处理");
        assert_eq!(label(Kind::Ok, 0, Language::Zh), "运行正常");
        assert_eq!(label(Kind::Offline, 0, Language::En), "Daemon is offline");
    }
}
