//! 连 daemon 的 `/api/deck/tty7/terminal`（协议见 `packages/core/src/http/terminal.ts`，这里不改语义）：
//! 首帧认证，之后二进制帧是终端字节，文本帧是控制消息。每个连接一个线程，跑单线程 tokio。

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;

/// 发出去还没写进连接的输入超过这么多，就断开（同网页的 1 MB 上限），不自动重发。
pub const INPUT_BACKLOG_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
    pub cell_w: u16,
    pub cell_h: u16,
}

impl Size {
    fn to_json(self) -> Value {
        json!({ "cols": self.cols, "rows": self.rows, "cell_w": self.cell_w, "cell_h": self.cell_h })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub port: u16,
    pub token: String,
    pub pane: u32,
    /// 别的设备上的会话；本机为 None。
    pub device_id: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum LinkEvent {
    Ready,
    /// 回放结束，此后是实时输出；之前的终端查询不能回答。
    Live,
    Output(Vec<u8>),
    /// tty7 那边的尺寸（cols, rows）。
    Size(u16, u16),
    /// 接下来的回放是按这个尺寸生成的。
    ReplaySize(u16, u16),
    ReplayEnd,
    /// 后台认得「这一端正在被使用」的消息（旧版后台收到会断开终端，所以要先等它说）。
    Focusable,
    Warning(String),
    Exit,
    Error(String),
    /// 连接断了（含连不上），附原因。
    Closed(String),
}

#[derive(Debug)]
pub enum LinkCmd {
    Input(Vec<u8>),
    Resize(Size),
    /// 已经处理（解析进终端状态）的字节数，daemon 据此解除背压。
    Ack(usize),
    /// 这一端开始或停止被使用。
    Focus(bool),
}

pub fn connect_frame(target: &Target, size: Size) -> String {
    // reflow：这端会按自己的宽度重排，上报的尺寸只是窗口大小，会话归几列由后台按最宽的一端定。
    let mut frame = json!({ "type": "connect", "token": target.token, "pane": target.pane, "size": size.to_json(), "reflow": true });
    if let Some(device) = &target.device_id {
        frame["deviceId"] = Value::from(device.as_str());
    }
    frame.to_string()
}

pub fn control_event(text: &str) -> Option<LinkEvent> {
    let value: Value = serde_json::from_str(text).ok()?;
    let message = || value.get("message").and_then(Value::as_str).map(str::to_string);
    let dims = || {
        let size = value.get("size")?;
        let dim = |key: &str| size.get(key).and_then(Value::as_u64).and_then(|v| u16::try_from(v).ok());
        Some((dim("cols")?, dim("rows")?))
    };
    Some(match value.get("type")?.as_str()? {
        "ready" => LinkEvent::Ready,
        "live" => LinkEvent::Live,
        "size" => dims().map(|(cols, rows)| LinkEvent::Size(cols, rows))?,
        "replaySize" => dims().map(|(cols, rows)| LinkEvent::ReplaySize(cols, rows))?,
        "replayEnd" => LinkEvent::ReplayEnd,
        "focusable" => LinkEvent::Focusable,
        "warning" => LinkEvent::Warning(message()?),
        "exit" => LinkEvent::Exit,
        "error" => LinkEvent::Error(message()?),
        _ => return None,
    })
}

/// 第 `attempt` 次（从 0 起）重连前等多久：指数退避加抖动，取 [一半, 全部] 之间，
/// 最慢 15 秒一次（网页 `terminalReconnectDelay`）。`random` 取 [0, 1)。
pub fn reconnect_delay(attempt: u32, random: f64) -> Duration {
    let base = (1_000.0 * 2f64.powi(attempt.min(10) as i32)).min(15_000.0);
    Duration::from_millis((base / 2.0 + random * (base / 2.0)).round() as u64)
}

/// 这些错误重连也不会好（令牌、参数不对，或对端根本没有终端服务）。
const PERMANENT_ERRORS: [&str; 7] = ["访问令牌", "尺寸不正确", "会话编号不正确", "目标设备编号不正确", "没有提供实时终端服务", "控制消息不正确", "请先认证"];

/// 本机终端的错误多半是会话本身的问题，不重连；远程终端的错误大多是隧道一时断开，重连。
pub fn is_retryable(message: &str, remote: bool) -> bool {
    remote && !PERMANENT_ERRORS.iter().any(|text| message.contains(text))
}

pub struct Link {
    pub events: UnboundedReceiver<LinkEvent>,
    commands: UnboundedSender<LinkCmd>,
    /// 已排队、还没写进连接的输入字节数。
    backlog: Arc<AtomicUsize>,
}

impl Link {
    /// 排队发送输入；积压超限返回 false（调用方断开连接并提示）。
    /// 连接线程已经结束时不算积压：随后会收到 Closed，按断线处理。
    pub fn input(&self, bytes: Vec<u8>) -> bool {
        if self.backlog.load(Ordering::Relaxed) + bytes.len() > INPUT_BACKLOG_LIMIT {
            return false;
        }
        self.send(LinkCmd::Input(bytes));
        true
    }

    /// 输入都在这里计入积压（包括终端查询的自动应答），和连接线程发完后的扣减对应；漏记会让计数减成负数。
    pub fn send(&self, command: LinkCmd) {
        if let LinkCmd::Input(bytes) = &command {
            self.backlog.fetch_add(bytes.len(), Ordering::Relaxed);
        }
        let _ = self.commands.unbounded_send(command);
    }
}

pub fn spawn(target: Target, size: Size) -> Link {
    let (event_tx, events) = unbounded();
    let (commands, command_rx) = unbounded();
    let backlog = Arc::new(AtomicUsize::new(0));
    let thread_backlog = backlog.clone();
    let pane = target.pane;
    let spawned = std::thread::Builder::new().name(format!("tty7-link-{pane}")).spawn(move || {
        let reason = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => match runtime.block_on(run(target, size, event_tx.clone(), command_rx, thread_backlog)) {
                Ok(()) => "连接已关闭".to_string(),
                Err(error) => format!("连接失败：{error}"),
            },
            Err(error) => format!("连接失败：{error}"),
        };
        let _ = event_tx.unbounded_send(LinkEvent::Closed(reason));
    });
    if let Err(error) = spawned {
        eprintln!("u-brain-native: 终端连接线程起不来：{error}");
    }
    Link { events, commands, backlog }
}

type Failure = Box<dyn std::error::Error + Send + Sync>;

async fn run(
    target: Target,
    size: Size,
    events: UnboundedSender<LinkEvent>,
    mut commands: UnboundedReceiver<LinkCmd>,
    backlog: Arc<AtomicUsize>,
) -> Result<(), Failure> {
    let origin = format!("http://127.0.0.1:{}", target.port);
    let mut request = format!("ws://127.0.0.1:{}/api/deck/tty7/terminal", target.port).into_client_request()?;
    // daemon 只接受同源连接。
    request.headers_mut().insert("origin", origin.parse()?);
    let (socket, _) = tokio_tungstenite::connect_async(request).await?;
    let (mut sink, mut stream) = socket.split();
    sink.send(Message::text(connect_frame(&target, size))).await?;
    loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(message) = incoming else { return Ok(()) };
                let message = message?;
                if std::env::var_os("U_BRAIN_TERMINAL_DEBUG").is_some() {
                    match &message {
                        Message::Text(text) => eprintln!("u-brain-native: 终端控制消息 {}", text.chars().take(120).collect::<String>()),
                        Message::Binary(bytes) => eprintln!("u-brain-native: 终端二进制帧 {} 字节", bytes.len()),
                        other => eprintln!("u-brain-native: 终端其他帧 {other:?}"),
                    }
                }
                let event = match message {
                    Message::Binary(bytes) => Some(LinkEvent::Output(bytes.to_vec())),
                    Message::Text(text) => match control_event(&text) {
                        Some(event) => Some(event),
                        None if serde_json::from_str::<Value>(&text).is_err() => {
                            let _ = events.unbounded_send(LinkEvent::Error("无法解析终端数据，请重新连接".into()));
                            return Ok(());
                        }
                        None => None,
                    },
                    Message::Close(_) => return Ok(()),
                    _ => None,
                };
                if let Some(event) = event {
                    if events.unbounded_send(event).is_err() { return Ok(()) }
                }
            }
            command = commands.next() => {
                let Some(command) = command else { return Ok(()) };
                let message = match command {
                    LinkCmd::Input(bytes) => {
                        let length = bytes.len();
                        let sent = sink.send(Message::binary(bytes)).await;
                        backlog.fetch_sub(length, Ordering::Relaxed);
                        sent?;
                        continue;
                    }
                    LinkCmd::Resize(size) => Message::text(json!({ "type": "resize", "size": size.to_json() }).to_string()),
                    LinkCmd::Ack(bytes) => Message::text(json!({ "type": "ack", "bytes": bytes }).to_string()),
                    LinkCmd::Focus(active) => Message::text(json!({ "type": "focus", "active": active }).to_string()),
                };
                sink.send(message).await?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_control_messages() {
        assert_eq!(control_event(r#"{"type":"live"}"#), Some(LinkEvent::Live));
        assert_eq!(control_event(r#"{"type":"size","size":{"cols":80,"rows":24}}"#), Some(LinkEvent::Size(80, 24)));
        assert_eq!(control_event(r#"{"type":"replaySize","size":{"cols":200,"rows":50}}"#), Some(LinkEvent::ReplaySize(200, 50)));
        assert_eq!(control_event(r#"{"type":"replayEnd"}"#), Some(LinkEvent::ReplayEnd));
        assert_eq!(control_event(r#"{"type":"focusable"}"#), Some(LinkEvent::Focusable));
        // 谁在控制尺寸跟重排的客户端无关。
        assert_eq!(control_event(r#"{"type":"lease","by":"tty7"}"#), None);
        assert_eq!(control_event(r#"{"type":"error","message":"x"}"#), Some(LinkEvent::Error("x".into())));
        assert_eq!(control_event(r#"{"type":"exit","code":0}"#), Some(LinkEvent::Exit));
        assert_eq!(control_event(r#"{"type":"unknown"}"#), None);
        assert_eq!(control_event("not json"), None);
    }

    /// 终端查询的自动应答走 `send`，发完同样扣减：漏记时计数会绕回成极大值，之后敲一个键就被当成积压断开。
    #[test]
    fn replies_count_towards_the_backlog() {
        let (_events, events) = unbounded();
        let (commands, mut sent) = unbounded();
        let link = Link { events, commands, backlog: Arc::new(AtomicUsize::new(0)) };
        link.send(LinkCmd::Input(b"\x1b[?6c".to_vec()));
        link.send(LinkCmd::Ack(100));
        while let Ok(Some(command)) = sent.try_next() {
            if let LinkCmd::Input(bytes) = command {
                link.backlog.fetch_sub(bytes.len(), Ordering::Relaxed);
            }
        }
        assert_eq!(link.backlog.load(Ordering::Relaxed), 0);
        assert!(link.input(b"a".to_vec()));
        assert!(!link.input(vec![0; INPUT_BACKLOG_LIMIT]));
        // 连接线程已经结束：不是积压。
        drop(sent);
        assert!(link.input(b"b".to_vec()));
    }

    #[test]
    fn connect_frame_carries_pane_size_and_device() {
        let size = Size { cols: 80, rows: 24, cell_w: 7, cell_h: 14 };
        let mut target = Target { port: 1, token: "t".into(), pane: 3, device_id: None };
        let frame: Value = serde_json::from_str(&connect_frame(&target, size)).unwrap();
        assert_eq!((frame["type"].as_str(), frame["pane"].as_u64(), frame["size"]["cell_h"].as_u64()), (Some("connect"), Some(3), Some(14)));
        assert!(frame.get("deviceId").is_none());
        assert_eq!(frame["reflow"], true);
        target.device_id = Some("mac-b".into());
        let frame: Value = serde_json::from_str(&connect_frame(&target, size)).unwrap();
        assert_eq!(frame["deviceId"], "mac-b");
    }

    #[test]
    fn reconnect_backs_off_with_jitter() {
        assert_eq!(reconnect_delay(0, 0.0), Duration::from_millis(500));
        assert_eq!(reconnect_delay(0, 0.999), Duration::from_millis(1_000));
        assert_eq!(reconnect_delay(3, 0.0), Duration::from_millis(4_000));
        assert_eq!(reconnect_delay(20, 0.0), Duration::from_millis(7_500));
    }

    #[test]
    fn only_remote_transient_errors_retry() {
        assert!(!is_retryable("隧道断开", false));
        assert!(is_retryable("隧道断开", true));
        assert!(!is_retryable("访问令牌不正确", true));
    }
}
