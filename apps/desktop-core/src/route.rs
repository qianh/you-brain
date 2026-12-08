//! 站内路径：校验外部传进来的路径只能指向 daemon 自己的页面，以及在已加载的单页应用里切路由。

pub const MAX_APP_PATH: usize = 512;

/// Same-origin path only: starts with `/`, not `//`, no scheme, at most 512 bytes.
/// Query and hash are kept. Anything else is an error so the caller can open `/`.
pub fn normalize_app_path(raw: &str) -> Result<String, String> {
    if raw.len() > MAX_APP_PATH {
        return Err("路径过长".to_string());
    }
    if !raw.starts_with('/') || raw.starts_with("//") {
        return Err("路径必须是站内路径".to_string());
    }
    if raw.contains("://") || raw.contains('\\') || raw.chars().any(char::is_control) {
        return Err("路径必须是站内路径".to_string());
    }
    let base =
        url::Url::parse("http://127.0.0.1/").map_err(|_| "路径必须是站内路径".to_string())?;
    let joined = base
        .join(raw)
        .map_err(|_| "路径必须是站内路径".to_string())?;
    if joined.scheme() != "http"
        || joined.host_str() != Some("127.0.0.1")
        || joined.port().is_some()
    {
        return Err("路径必须是站内路径".to_string());
    }
    let path = joined.path();
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("路径必须是站内路径".to_string());
    }
    Ok(raw.to_string())
}

/// The SPA router reads `popstate`. `location.assign` and webview `navigate`
/// both load a new document, so an already-open daemon page stays in place.
pub fn spa_route_script(path: &str) -> String {
    let literal = serde_json::to_string(path).unwrap_or_else(|_| "\"/\"".to_string());
    format!(
        "history.pushState(null,\"\",{literal});dispatchEvent(new PopStateEvent(\"popstate\"));"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_same_origin_paths() {
        assert_eq!(normalize_app_path("/").as_deref(), Ok("/"));
        assert_eq!(normalize_app_path("/today").as_deref(), Ok("/today"));
        assert_eq!(
            normalize_app_path("/topics/history").as_deref(),
            Ok("/topics/history")
        );
        assert_eq!(
            normalize_app_path("/settings?section=account#model").as_deref(),
            Ok("/settings?section=account#model")
        );
        assert_eq!(
            normalize_app_path("/search?q=hello#top").as_deref(),
            Ok("/search?q=hello#top")
        );
        let max = format!("/{}", "a".repeat(MAX_APP_PATH - 1));
        assert_eq!(max.len(), MAX_APP_PATH);
        assert!(normalize_app_path(&max).is_ok());
    }

    #[test]
    fn rejects_open_redirects_and_overlong_paths() {
        assert!(normalize_app_path("//evil.com").is_err());
        assert!(normalize_app_path("///evil.com").is_err());
        assert!(normalize_app_path("https://x").is_err());
        assert!(normalize_app_path("http://127.0.0.1/today").is_err());
        assert!(normalize_app_path("today").is_err());
        assert!(normalize_app_path("").is_err());
        assert!(normalize_app_path("/\\\\evil.com").is_err());
        assert!(normalize_app_path("/foo\n/bar").is_err());
        let long = format!("/{}", "a".repeat(MAX_APP_PATH));
        assert!(long.len() > MAX_APP_PATH);
        assert!(normalize_app_path(&long).is_err());
    }

    #[test]
    fn routes_inside_the_loaded_document() {
        let script = spa_route_script("/settings?section=account#model");
        assert!(script.contains("history.pushState"));
        assert!(script.contains("PopStateEvent"));
        assert!(!script.contains("location.assign"));
        assert!(script.contains("/settings?section=account#model"));
    }
}
