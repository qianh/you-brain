//! 连 daemon 的 `/api/deck/tty7/terminal`：首帧认证，之后二进制帧是终端字节，文本帧是控制消息。
//! 协议见 packages/core/src/http/terminal.ts，这里不改任何语义。

use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use futures::{SinkExt as _, StreamExt as _};
use serde::{Deserialize, Serialize};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;

use crate::daemon::Endpoint;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct SizeMsg {
    pub cols: u16,
    pub rows: u16,
    pub cell_w: u16,
    pub cell_h: u16,
}

#[derive(Debug)]
pub enum LinkEvent {
    Ready,
    /// 回放结束，此后是实时输出；之前的终端查询不能回答。
    Live,
    Output(Vec<u8>),
    Size(SizeMsg),
    Notice(String),
    Closed(String),
}

#[derive(Debug)]
pub enum LinkCmd {
    Input(Vec<u8>),
    Resize(SizeMsg),
    /// 已经处理（解析进终端状态）的字节数，daemon 据此解除背压。
    Ack(usize),
}

#[derive(Deserialize)]
struct Control {
    #[serde(rename = "type")]
    kind: String,
    size: Option<SizeMsg>,
    message: Option<String>,
    by: Option<String>,
    code: Option<i64>,
}

pub fn control_event(text: &str) -> Option<LinkEvent> {
    let control: Control = serde_json::from_str(text).ok()?;
    Some(match control.kind.as_str() {
        "ready" => LinkEvent::Ready,
        "live" => LinkEvent::Live,
        "size" => LinkEvent::Size(control.size?),
        "lease" => LinkEvent::Notice(format!("尺寸租约：{}", control.by.unwrap_or_else(|| "已释放".into()))),
        "warning" => LinkEvent::Notice(control.message.unwrap_or_default()),
        "exit" => LinkEvent::Closed(format!("会话已退出（{:?}）", control.code)),
        "error" => LinkEvent::Closed(control.message.unwrap_or_else(|| "终端出错".into())),
        _ => return None,
    })
}

pub fn connect_frame(token: &str, pane: u32, size: SizeMsg) -> String {
    serde_json::json!({ "type": "connect", "token": token, "pane": pane, "size": size }).to_string()
}

pub fn spawn(endpoint: Endpoint, pane: u32, size: SizeMsg) -> (UnboundedReceiver<LinkEvent>, UnboundedSender<LinkCmd>) {
    let (event_tx, event_rx) = unbounded();
    let (cmd_tx, cmd_rx) = unbounded();
    std::thread::Builder::new()
        .name(format!("tty7-link-{pane}"))
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio runtime");
            let result = runtime.block_on(run(endpoint, pane, size, event_tx.clone(), cmd_rx));
            let reason = match result {
                Ok(()) => "连接已关闭".to_string(),
                Err(error) => format!("连接失败：{error:#}"),
            };
            let _ = event_tx.unbounded_send(LinkEvent::Closed(reason));
        })
        .expect("spawn link thread");
    (event_rx, cmd_tx)
}

async fn run(
    endpoint: Endpoint,
    pane: u32,
    size: SizeMsg,
    events: UnboundedSender<LinkEvent>,
    mut commands: UnboundedReceiver<LinkCmd>,
) -> anyhow::Result<()> {
    let mut request = format!("ws://127.0.0.1:{}/api/deck/tty7/terminal", endpoint.port).into_client_request()?;
    // daemon 只接受同源连接。
    request.headers_mut().insert("origin", endpoint.origin().parse()?);
    let (socket, _) = tokio_tungstenite::connect_async(request).await?;
    let (mut sink, mut stream) = socket.split();
    sink.send(Message::text(connect_frame(&endpoint.token, pane, size))).await?;
    loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(message) = incoming else { return Ok(()) };
                match message? {
                    Message::Binary(bytes) => {
                        if events.unbounded_send(LinkEvent::Output(bytes.to_vec())).is_err() { return Ok(()) }
                    }
                    Message::Text(text) => {
                        if let Some(event) = control_event(&text) {
                            if events.unbounded_send(event).is_err() { return Ok(()) }
                        }
                    }
                    Message::Close(_) => return Ok(()),
                    _ => {}
                }
            }
            command = commands.next() => {
                let Some(command) = command else { return Ok(()) };
                let message = match command {
                    LinkCmd::Input(bytes) => Message::binary(bytes),
                    LinkCmd::Resize(size) => Message::text(serde_json::json!({ "type": "resize", "size": size }).to_string()),
                    LinkCmd::Ack(bytes) => Message::text(serde_json::json!({ "type": "ack", "bytes": bytes }).to_string()),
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
        assert!(matches!(control_event(r#"{"type":"live"}"#), Some(LinkEvent::Live)));
        assert!(matches!(
            control_event(r#"{"type":"size","size":{"cols":80,"rows":24,"cell_w":7,"cell_h":14}}"#),
            Some(LinkEvent::Size(SizeMsg { cols: 80, rows: 24, .. }))
        ));
        assert!(matches!(control_event(r#"{"type":"error","message":"x"}"#), Some(LinkEvent::Closed(m)) if m == "x"));
        assert!(control_event(r#"{"type":"unknown"}"#).is_none());
    }

    #[test]
    fn connect_frame_carries_pane_and_size() {
        let frame: serde_json::Value =
            serde_json::from_str(&connect_frame("t", 3, SizeMsg { cols: 80, rows: 24, cell_w: 7, cell_h: 14 })).unwrap();
        assert_eq!(frame["type"], "connect");
        assert_eq!(frame["pane"], 3);
        assert_eq!(frame["size"]["cols"], 80);
    }
}
