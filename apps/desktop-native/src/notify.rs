//! 托盘状态和提醒：后台线程盯着 daemon（事件流有动静、或每 30 秒）刷新一次，算出托盘标题，
//! 发系统通知，需要时请界面拉起置顶提醒弹框。规则全在 desktop-core，和 Tauri 壳的
//! `refresh_status`、`notify_session_notices`、`notify_due_reminders` 一致；另外照旧上报用户活动。
//!
//! 开发运行（不在 .app 里）时 U-Brain.app 通常也开着：只更新托盘，不弹通知、不拉弹框、
//! 不改"已提醒"记录，免得和它重复或抢走提醒。设 `U_BRAIN_NATIVE_NOTIFY=1` 可以照常弹（验收用）。

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use you_brain_desktop_core::client::LoopbackClient;
use you_brain_desktop_core::daemon::{self, DaemonEndpoint};
use you_brain_desktop_core::notices::{self, NoticeCursor, NotificationKind};
use you_brain_desktop_core::reminders::{self, RemindersSnapshot};
use you_brain_desktop_core::shortcut::effective_shortcut;
use you_brain_desktop_core::status_view::{self, TrayPresentation};
use you_brain_desktop_core::activity;

const STATUS_POLL: Duration = Duration::from_secs(30);
const APP_TITLE: &str = "you-brain";

/// 交给界面线程做的事。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Tray(TrayPresentation),
    /// 拉起提醒弹框（已按静默设置过滤）。
    Popup,
    /// 全局快捷键（共享配置优先，其次本机设置）。
    Shortcut(String),
}

enum Wake {
    Endpoint(Option<DaemonEndpoint>),
    /// 事件流有新事件，或用户点了"立即同步"后要马上刷新。
    Refresh,
    Sync,
}

pub struct Notifier {
    wake: Sender<Wake>,
    pub events: Receiver<Event>,
    silent: Arc<AtomicBool>,
    data_dir: PathBuf,
}

impl Notifier {
    pub fn spawn(data_dir: PathBuf, deliver: bool) -> Self {
        let shell = read_shell(&data_dir);
        let silent = Arc::new(AtomicBool::new(shell.silent_notifications));
        let (wake, woken) = mpsc::channel();
        let (sender, events) = mpsc::channel();
        let endpoint = Arc::new(Mutex::new(None));
        if deliver {
            if let Some(name) = bundle_name() {
                let _ = notify_rust::set_application(&notify_rust::get_bundle_identifier_or_default(&name));
            }
        }
        let watcher = Watcher {
            data_dir: data_dir.clone(),
            endpoint: endpoint.clone(),
            silent: silent.clone(),
            deliver,
            sender,
            attention: None,
            notified: None,
            community_notified: None,
            notice_cursor: None,
            mail_cursor: None,
            announced_failure: false,
        };
        let ping = wake.clone();
        let stream = endpoint.clone();
        thread::spawn(move || watch_events(&stream, &ping));
        let active = endpoint.clone();
        thread::spawn(move || report_activity(&active));
        thread::spawn(move || watcher.run(&woken));
        Self { wake, events, silent, data_dir }
    }

    pub fn set_endpoint(&self, endpoint: Option<DaemonEndpoint>) {
        let _ = self.wake.send(Wake::Endpoint(endpoint));
    }

    pub fn sync_now(&self) {
        let _ = self.wake.send(Wake::Sync);
    }

    pub fn silent(&self) -> bool {
        self.silent.load(Ordering::SeqCst)
    }

    /// 托盘面板里改静默通知：写进 `shell.json`（同 Tauri 壳），立即生效。
    pub fn set_silent(&self, enabled: bool) -> Result<(), String> {
        if self.silent() == enabled {
            return Ok(());
        }
        daemon::save_silent_notifications(&self.data_dir, enabled).map_err(|error| error.to_string())?;
        self.silent.store(enabled, Ordering::SeqCst);
        Ok(())
    }
}

pub fn read_shell(data_dir: &Path) -> daemon::ShellFile {
    match std::fs::read_to_string(daemon::shell_file(data_dir)) {
        Ok(text) => daemon::parse_shell_file(&text),
        Err(_) => daemon::ShellFile::default(),
    }
}

/// 从 .app 里运行时的应用名（系统通知按它找图标）；开发运行为 None。
pub fn bundle_name() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let macos = exe.parent()?;
    let bundle = macos.parent()?.parent()?;
    (macos.file_name()? == "MacOS").then_some(())?;
    bundle.file_name()?.to_str()?.strip_suffix(".app").map(str::to_string)
}

/// 发一条系统通知（不阻塞界面线程）。
fn send(title: &str, body: &str) {
    let (title, body) = (title.to_string(), body.to_string());
    thread::spawn(move || {
        if let Err(error) = notify_rust::Notification::new().summary(&title).body(&body).show() {
            eprintln!("u-brain-native: 系统通知没发出去：{error}");
        }
    });
}

struct Watcher {
    data_dir: PathBuf,
    endpoint: Arc<Mutex<Option<DaemonEndpoint>>>,
    silent: Arc<AtomicBool>,
    deliver: bool,
    sender: Sender<Event>,
    attention: Option<String>,
    /// 第一次刷新提醒时才读 `shell-notified.json`。
    notified: Option<Vec<String>>,
    community_notified: Option<Vec<String>>,
    /// 任务提醒取到哪了；None 是还没取过（刚启动，不补弹之前的）。
    notice_cursor: Option<NoticeCursor>,
    /// 新邮件提醒取到哪了，规则同上。
    mail_cursor: Option<NoticeCursor>,
    announced_failure: bool,
}

impl Watcher {
    fn run(mut self, woken: &Receiver<Wake>) {
        self.refresh();
        loop {
            match woken.recv_timeout(STATUS_POLL) {
                Ok(Wake::Endpoint(endpoint)) => {
                    let lost = endpoint.is_none();
                    *self.endpoint.lock().unwrap_or_else(|poison| poison.into_inner()) = endpoint;
                    if lost && !self.announced_failure {
                        self.announced_failure = true;
                        self.notify("daemon 未连接", NotificationKind::Routine);
                    } else if !lost {
                        self.announced_failure = false;
                    }
                }
                Ok(Wake::Refresh) | Err(RecvTimeoutError::Timeout) => {}
                Ok(Wake::Sync) => self.sync(),
                Err(RecvTimeoutError::Disconnected) => return,
            }
            // 一阵事件只刷新一次。
            while let Ok(wake) = woken.try_recv() {
                match wake {
                    Wake::Endpoint(endpoint) => *self.endpoint.lock().unwrap_or_else(|poison| poison.into_inner()) = endpoint,
                    Wake::Sync => self.sync(),
                    Wake::Refresh => {}
                }
            }
            self.refresh();
        }
    }

    fn client(&self) -> Option<LoopbackClient> {
        let endpoint = self.endpoint.lock().unwrap_or_else(|poison| poison.into_inner()).clone()?;
        Some(LoopbackClient::new(endpoint.port, &endpoint.token))
    }

    fn emit(&self, event: Event) {
        let _ = self.sender.send(event);
    }

    fn notify(&self, body: &str, kind: NotificationKind) {
        self.notify_titled(APP_TITLE, body, kind);
    }

    fn notify_titled(&self, title: &str, body: &str, kind: NotificationKind) {
        if self.deliver && kind.allows_interrupt(self.silent.load(Ordering::SeqCst)) {
            send(title, body);
        }
    }

    fn popup(&self, kind: NotificationKind) {
        if self.deliver && kind.allows_interrupt(self.silent.load(Ordering::SeqCst)) {
            self.emit(Event::Popup);
        }
    }

    fn sync(&mut self) {
        let Some(client) = self.client() else {
            self.notify("daemon 未连接，无法同步", NotificationKind::Routine);
            return;
        };
        if let Err(error) = client.sync() {
            self.notify(&format!("同步失败：{error}"), NotificationKind::Routine);
        }
    }

    fn refresh(&mut self) {
        let Some(client) = self.client() else {
            self.emit(Event::Tray(status_view::disconnected()));
            return;
        };
        let Ok(status) = client.get_status() else {
            self.emit(Event::Tray(status_view::disconnected()));
            return;
        };
        let snapshot = client.reminders().ok();
        let view = status_view::present(&status, snapshot.as_ref().map_or(0, |item| item.count));
        let body = status_view::notification_body(&status);
        let fire = status_view::should_notify(self.attention.as_deref(), &view.attention);
        self.attention = Some(view.attention.clone());
        self.emit(Event::Tray(view));
        if fire && !body.is_empty() {
            self.notify(&body, NotificationKind::Routine);
        }
        if let Some(snapshot) = &snapshot {
            self.due_reminders(snapshot);
        }
        self.session_notices(&client);
        self.mail_notices(&client);
        if self.deliver && !self.silent.load(Ordering::SeqCst) {
            if let Ok(ids) = client.community_alerts() {
                if reminders::record_community_alerts(&self.data_dir, &mut self.community_notified, ids) {
                    self.popup(NotificationKind::Routine);
                }
            }
        }
        if let Ok(shared) = client.shared_shortcut() {
            let local = read_shell(&self.data_dir).shortcut;
            self.emit(Event::Shortcut(effective_shortcut(shared.as_deref(), local.as_deref())));
        }
    }

    /// 任务等你回复或已完成：拉起弹框并发系统通知。请求失败时不动位置，下次再取。
    fn session_notices(&mut self, client: &LoopbackClient) {
        let Ok(response) = client.deck_notices() else { return };
        let (selected, next) = notices::select_notices(self.notice_cursor.as_ref(), &response);
        self.notice_cursor = Some(next);
        if selected.is_empty() {
            return;
        }
        let needs_input = selected.iter().any(|item| item.kind == NotificationKind::NeedsInput);
        self.popup(if needs_input { NotificationKind::NeedsInput } else { NotificationKind::Routine });
        for item in &selected {
            self.notify_titled(&item.title, &item.body, item.kind);
        }
    }

    /// 重要邮件（带 `mailId`）发系统通知并拉起置顶弹框；普通邮件提示仅发系统通知；均受静默设置约束。
    /// 首次启动时若 daemon 已保留未处理的重要邮件，补拉一次置顶弹框（不重复发系统通知），避免重启漏提醒。
    fn mail_notices(&mut self, client: &LoopbackClient) {
        let Ok(response) = client.mail_notices() else { return };
        let first_fetch = self.mail_cursor.is_none();
        let (selected, next) = notices::select_notices(self.mail_cursor.as_ref(), &response);
        self.mail_cursor = Some(next);
        if first_fetch {
            if response.notices.iter().any(|item| item.open && item.popup) {
                self.popup(NotificationKind::Routine);
            }
            return;
        }
        if selected.is_empty() {
            return;
        }
        if selected.iter().any(|item| item.popup) {
            self.popup(NotificationKind::Routine);
        }
        for item in &selected {
            self.notify_titled(&item.title, &item.body, NotificationKind::Routine);
        }
    }

    fn due_reminders(&mut self, snapshot: &RemindersSnapshot) {
        let file = daemon::notified_file(&self.data_dir);
        let existing = self.notified.get_or_insert_with(|| reminders::load_notified(&file)).clone();
        let now_ms = i64::try_from(now_millis()).unwrap_or(0);
        let selected = reminders::select_reminders_to_notify(&snapshot.reminders, snapshot.delivery.as_ref(), &existing, now_ms);
        if selected.is_empty() || !self.deliver {
            return;
        }
        // 聊到时提醒额外拉起弹框；系统通知照旧。
        let (recall, _) = reminders::partition_recall(&selected);
        if !recall.is_empty() {
            self.popup(NotificationKind::Routine);
        }
        let body = reminders::notification_text(&selected);
        if body.is_empty() {
            return;
        }
        self.notify(&body, NotificationKind::Routine);
        let updated = reminders::remember_notified(&existing, &selected);
        reminders::save_notified(&file, &updated);
        self.notified = Some(updated);
    }
}

/// 订阅 daemon 事件流，有事件就叫刷新。
fn watch_events(endpoint: &Mutex<Option<DaemonEndpoint>>, ping: &Sender<Wake>) {
    loop {
        let Some(current) = endpoint.lock().unwrap_or_else(|poison| poison.into_inner()).clone() else {
            thread::sleep(Duration::from_secs(1));
            continue;
        };
        let client = LoopbackClient::new(current.port, &current.token);
        let Ok(reader) = client.open_events() else {
            thread::sleep(Duration::from_secs(2));
            continue;
        };
        let mut reader = BufReader::new(reader);
        let mut pending = String::new();
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    pending.push_str(&line);
                    let (events, rest) = you_brain_desktop_core::sse::drain_sse(&pending);
                    if !events.is_empty() && ping.send(Wake::Refresh).is_err() {
                        return;
                    }
                    pending = rest;
                }
            }
            // daemon 换了端口：断开重连。
            if endpoint.lock().unwrap_or_else(|poison| poison.into_inner()).as_ref().map(|now| now.port) != Some(current.port) {
                break;
            }
        }
        thread::sleep(Duration::from_secs(1));
    }
}

/// 用户在用电脑时告诉 daemon（同 Tauri 壳 `report_activity`）。
fn report_activity(endpoint: &Mutex<Option<DaemonEndpoint>>) {
    let mut last_post: Option<Instant> = None;
    loop {
        let current = endpoint.lock().unwrap_or_else(|poison| poison.into_inner()).clone();
        if let Some(current) = current {
            let idle = activity::read_hid_idle_ns();
            if activity::should_post_activity(idle, last_post.map(|at| at.elapsed())) {
                let client = LoopbackClient::new(current.port, &current.token);
                if client.report_activity().is_ok() {
                    last_post = Some(Instant::now());
                }
            }
        }
        thread::sleep(activity::ACTIVITY_INTERVAL);
    }
}

fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |duration| duration.as_millis() as u64)
}
