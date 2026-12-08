//! daemon 健康检查：读 `daemon.json`，确认进程活着、`/api/status` 正常。两个壳共用。

use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::client::LoopbackClient;
use crate::daemon::{self, DaemonEndpoint, EndpointState};

pub fn read_healthy(data_dir: &Path) -> Option<DaemonEndpoint> {
    let (state, endpoint) = inspect_daemon(data_dir);
    if daemon::should_launch(state) {
        None
    } else {
        endpoint
    }
}

pub fn inspect_daemon(data_dir: &Path) -> (EndpointState, Option<DaemonEndpoint>) {
    let (parsed, endpoint) = match std::fs::read_to_string(daemon::daemon_file(data_dir)) {
        Ok(text) => match daemon::parse_daemon_json(&text) {
            Ok(endpoint) => (Some(Ok(())), Some(endpoint)),
            Err(error) => (Some(Err(error)), None),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (None, None),
        Err(_) => (Some(Err(daemon::DaemonJsonError::InvalidJson)), None),
    };
    let (alive, status_ok) = match &endpoint {
        Some(endpoint) => {
            let alive = daemon::process_is_alive(endpoint.pid);
            let status_ok = alive
                && daemon::status_is_healthy(
                    LoopbackClient::new(endpoint.port, &endpoint.token).http_status("/api/status"),
                );
            (alive, status_ok)
        }
        None => (false, false),
    };
    (
        daemon::classify_endpoint(parsed, alive, status_ok),
        endpoint,
    )
}

pub fn wait_healthy(data_dir: &Path, timeout: Duration) -> Option<DaemonEndpoint> {
    let started = std::time::Instant::now();
    loop {
        if let Some(endpoint) = read_healthy(data_dir) {
            return Some(endpoint);
        }
        if started.elapsed() >= timeout {
            return None;
        }
        thread::sleep(Duration::from_millis(200));
    }
}

pub fn current_data_dir() -> PathBuf {
    let home = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/"));
    let override_value = std::env::var("YOU_BRAIN_DATA_DIR").ok();
    let xdg = std::env::var("XDG_STATE_HOME").ok();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let platform = if cfg!(target_os = "macos") {
        daemon::DesktopPlatform::MacOs
    } else {
        daemon::DesktopPlatform::Linux
    };
    daemon::resolve_data_dir(
        platform,
        &home,
        override_value.as_deref(),
        xdg.as_deref(),
        &cwd,
    )
}
