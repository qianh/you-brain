//! 连接 daemon：后台线程按健康文件找到 daemon，健康就直接用；不健康时，打包好的 App 按现有的
//! `LaunchSequence` 拉起 sidecar，开发运行（不在 .app 里）只连接、不拉起。状态变化经通道交给界面。

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::Duration;

use you_brain_desktop_core::daemon::{self, DaemonEndpoint, LaunchSequence, LaunchSpec, SuperviseAction};
use you_brain_desktop_core::health::{inspect_daemon, wait_healthy};

const DAEMON_WAIT: Duration = Duration::from_secs(30);
/// 连上之后多久复查一次健康（daemon 重启会换端口和令牌）。
const HEALTH_POLL: Duration = Duration::from_secs(10);
const RETRY_GAP: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkEvent {
    Connected(DaemonEndpoint),
    Starting,
    Problem(String),
}

/// 能不能拉起 daemon，以及拉起时用的资源目录。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Launcher {
    exe: PathBuf,
    resources: Option<PathBuf>,
}

impl Launcher {
    pub fn current() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        Some(Self { resources: bundle_resources(&exe), exe })
    }

    /// 只有从 .app 里运行才拉起 daemon；开发运行时 U-Brain.app 通常也开着，拉起第二个会抢同一个数据目录。
    fn can_launch(&self) -> bool {
        self.resources.is_some()
    }

    fn sequence(&self) -> Result<LaunchSequence, String> {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let sidecar = daemon::resolve_sidecar(self.resources.as_deref(), &self.exe, manifest, env!("YOU_BRAIN_TARGET_TRIPLE"));
        let env_cmd = std::env::var("YOU_BRAIN_DAEMON_CMD").ok();
        daemon::launch_sequence(sidecar, env_cmd.as_deref()).map_err(|error| match error {
            daemon::LaunchError::BadCommand => "YOU_BRAIN_DAEMON_CMD 无法解析".to_string(),
            daemon::LaunchError::Missing => "找不到 daemon：App 里没有 sidecar，也没有设置 YOU_BRAIN_DAEMON_CMD".to_string(),
        })
    }
}

/// `.../X.app/Contents/MacOS/exe` → `.../X.app/Contents/Resources`；不在 .app 里为 `None`。
fn bundle_resources(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let in_bundle = macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension().is_some_and(|ext| ext == "app");
    in_bundle.then(|| contents.join("Resources"))
}

/// 第一次用主方式，失败后改用备用（`YOU_BRAIN_DAEMON_CMD`），和 Tauri 壳一致。
fn spec_for_attempt(sequence: &LaunchSequence, attempt: u32) -> &LaunchSpec {
    match (&sequence.fallback, attempt) {
        (Some(fallback), 1..) => fallback,
        _ => &sequence.primary,
    }
}

pub fn spawn(data_dir: PathBuf) -> Receiver<LinkEvent> {
    let (sender, events) = mpsc::channel();
    thread::spawn(move || supervise(&data_dir, Launcher::current(), &sender));
    events
}

struct Attempts {
    count: u32,
    launching: Option<u32>,
}

fn supervise(data_dir: &Path, launcher: Option<Launcher>, sender: &Sender<LinkEvent>) {
    let mut attempts = Attempts { count: 0, launching: None };
    let mut last: Option<LinkEvent> = None;
    loop {
        let event = match ensure(data_dir, launcher.as_ref(), &mut attempts, sender) {
            Ok(endpoint) => LinkEvent::Connected(endpoint),
            Err(message) => LinkEvent::Problem(message),
        };
        let connected = matches!(event, LinkEvent::Connected(_));
        if last.as_ref() != Some(&event) {
            if sender.send(event.clone()).is_err() {
                return;
            }
            last = Some(event);
        }
        thread::sleep(if connected { HEALTH_POLL } else { RETRY_GAP });
    }
}

fn ensure(
    data_dir: &Path,
    launcher: Option<&Launcher>,
    attempts: &mut Attempts,
    sender: &Sender<LinkEvent>,
) -> Result<DaemonEndpoint, String> {
    let (state, endpoint) = inspect_daemon(data_dir);
    if let Some(endpoint) = endpoint.filter(|_| !daemon::should_launch(state)) {
        attempts.count = 0;
        attempts.launching = None;
        return Ok(endpoint);
    }
    let Some(launcher) = launcher.filter(|launcher| launcher.can_launch()) else {
        return Err(match state {
            daemon::EndpointState::Unreachable => "daemon 正在启动，等它就绪…".to_string(),
            _ => "没有在运行的 daemon。开发运行只连接、不拉起：请先打开 U-Brain。".to_string(),
        });
    };
    let child_alive = attempts.launching.is_some_and(daemon::process_is_alive);
    let _ = sender.send(LinkEvent::Starting);
    if daemon::supervise_action(state, child_alive) == SuperviseAction::Poll {
        return wait_healthy(data_dir, DAEMON_WAIT).ok_or_else(|| "daemon 进程已在，HTTP 尚未就绪".to_string());
    }
    let sequence = launcher.sequence()?;
    let spec = spec_for_attempt(&sequence, attempts.count);
    let pid = daemon::spawn_detached(spec, data_dir, launcher.resources.as_deref())
        .map_err(|error| format!("拉起 daemon 失败：{error}"))?;
    attempts.launching = Some(pid);
    attempts.count = attempts.count.saturating_add(1);
    wait_healthy(data_dir, DAEMON_WAIT).ok_or_else(|| "daemon 没有在 30 秒内就绪".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launches_only_from_an_app_bundle() {
        assert_eq!(
            bundle_resources(Path::new("/Applications/U-Brain Native.app/Contents/MacOS/u-brain-native")),
            Some(PathBuf::from("/Applications/U-Brain Native.app/Contents/Resources"))
        );
        assert_eq!(bundle_resources(Path::new("/repo/apps/desktop-native/target/release/u-brain-native")), None);
        assert_eq!(bundle_resources(Path::new("/tmp/Contents/MacOS/u-brain-native")), None);
    }

    #[test]
    fn falls_back_after_the_first_attempt() {
        let primary = LaunchSpec::Sidecar(PathBuf::from("/a/you-brain"));
        let fallback = LaunchSpec::Command { program: "bun".into(), args: vec!["daemon".into()] };
        let both = LaunchSequence { primary: primary.clone(), fallback: Some(fallback.clone()) };
        assert_eq!(spec_for_attempt(&both, 0), &primary);
        assert_eq!(spec_for_attempt(&both, 1), &fallback);
        assert_eq!(spec_for_attempt(&both, 5), &fallback);
        let only = LaunchSequence { primary: primary.clone(), fallback: None };
        assert_eq!(spec_for_attempt(&only, 3), &primary);
    }

    #[test]
    fn a_dev_run_without_a_daemon_reports_instead_of_launching() {
        let dir = std::env::temp_dir().join(format!("u-brain-native-link-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (sender, events) = mpsc::channel();
        let dev = Launcher { exe: PathBuf::from("/repo/target/u-brain-native"), resources: None };
        let mut attempts = Attempts { count: 0, launching: None };
        let result = ensure(&dir, Some(&dev), &mut attempts, &sender);
        assert!(result.unwrap_err().contains("请先打开 U-Brain"));
        assert!(events.try_recv().is_err(), "nothing was launched");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
