//! dsh 把随机端口哈希进 30 天有效的登录 Cookie 名，而 Cookie 不分端口，旧端口的会越积越多。
//! 打开新的 dsh 页面前只清掉本机回环下 dsh 自己的那批，其他登录状态不动。两个壳共用。

pub const PREFIX: &str = "dsh-auth-";

/// dsh 的登录 Cookie 名：前缀加 43 位 base64url（SHA-256）。
pub fn is_name(name: &str) -> bool {
    name.strip_prefix(PREFIX).is_some_and(|hash| {
        hash.len() == 43 && hash.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    })
}

/// 该不该删：本机回环、根路径、dsh 的名字，且不是当前要留的那个。
pub fn is_stale(domain: Option<&str>, path: Option<&str>, name: &str, keep: Option<&str>) -> bool {
    domain == Some("127.0.0.1") && path == Some("/") && is_name(name) && keep != Some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(hash: char) -> String {
        format!("{PREFIX}{}", hash.to_string().repeat(43))
    }

    #[test]
    fn removes_old_ports_but_keeps_the_active_session() {
        let (active, old) = (name('a'), name('b'));
        assert!(is_stale(Some("127.0.0.1"), Some("/"), &old, None));
        assert!(is_stale(Some("127.0.0.1"), Some("/"), &old, Some(&active)));
        assert!(!is_stale(Some("127.0.0.1"), Some("/"), &active, Some(&active)));
    }

    #[test]
    fn preserves_other_domains_paths_and_cookie_names() {
        let cookie = name('a');
        assert!(!is_stale(Some("example.com"), Some("/"), &cookie, None));
        assert!(!is_stale(Some("127.0.0.1"), Some("/another-app"), &cookie, None));
        assert!(!is_stale(None, Some("/"), &cookie, None));
        for other in ["login", "dsh-auth-settings", "dsh-auth-", "dsh-auth-中文"] {
            assert!(!is_stale(Some("127.0.0.1"), Some("/"), other, None));
        }
    }

    #[test]
    fn accepts_only_sha256_base64url_cookie_names() {
        assert!(is_name(&format!("{PREFIX}{}", "a-_0".repeat(10) + "ABC")));
        for hash in ["a".repeat(42), "a".repeat(44), "+".repeat(43), "=".repeat(43)] {
            assert!(!is_name(&format!("{PREFIX}{hash}")));
        }
    }
}
