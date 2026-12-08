//! 单实例：数据目录里放一个文件锁，拿到锁的是主实例，并在旁边的 Unix 套接字上收后来者的参数；
//! 拿不到锁的把自己的参数转给主实例，然后退出。

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;
use std::time::Duration;

const LOCK_FILE: &str = "native-shell.lock";
const SOCKET_FILE: &str = "native-shell.sock";
/// 主实例拿到锁后要一会儿才开始监听；后来者最多等这么久。
const CONNECT_TRIES: u32 = 20;
const CONNECT_GAP: Duration = Duration::from_millis(100);

pub enum Acquired {
    Primary(Instance),
    /// 已有主实例，参数已转过去。
    Forwarded,
}

/// 主实例：持有锁直到进程退出，期间收后来者的参数。
pub struct Instance {
    _lock: File,
    messages: Receiver<Vec<String>>,
}

impl Instance {
    /// 后来者转来的参数。经方法取而不是直接拿字段：闭包只捕获用到的字段，
    /// 只拿 `messages` 会让锁文件被提前关掉，单实例就失效了。
    pub fn try_message(&self) -> Result<Vec<String>, TryRecvError> {
        self.messages.try_recv()
    }
}

pub fn acquire(dir: &Path, args: &[String]) -> io::Result<Acquired> {
    std::fs::create_dir_all(dir)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(LOCK_FILE))?;
    // SAFETY: flock 只读写这个打开的文件描述符的锁状态，描述符在 `lock` 存活期间有效。
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
            forward(&dir.join(SOCKET_FILE), args)?;
            return Ok(Acquired::Forwarded);
        }
        return Err(error);
    }
    let (sender, messages) = mpsc::channel();
    // 拿到锁就说明没有别的主实例，旧套接字是上次异常退出留下的。
    let socket = dir.join(SOCKET_FILE);
    let _ = std::fs::remove_file(&socket);
    match UnixListener::bind(&socket) {
        Ok(listener) => {
            thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    if let Some(args) = read_message(stream) {
                        if sender.send(args).is_err() {
                            return;
                        }
                    }
                }
            });
        }
        // 路径太长等原因绑定不了时仍是主实例，只是收不到后来者的参数。
        Err(error) => eprintln!("u-brain-native: 单实例套接字不可用（{}）：{error}", socket.display()),
    }
    Ok(Acquired::Primary(Instance { _lock: lock, messages }))
}

fn forward(socket: &PathBuf, args: &[String]) -> io::Result<()> {
    let mut last = None;
    for _ in 0..CONNECT_TRIES {
        match UnixStream::connect(socket) {
            Ok(mut stream) => return stream.write_all(encode(args).as_bytes()),
            Err(error) => last = Some(error),
        }
        thread::sleep(CONNECT_GAP);
    }
    Err(last.unwrap_or_else(|| io::Error::other("主实例没有响应")))
}

fn read_message(stream: UnixStream) -> Option<Vec<String>> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut text = String::new();
    stream.take(64 * 1024).read_to_string(&mut text).ok()?;
    Some(decode(&text))
}

/// 参数里不会有 NUL，用它分隔。
fn encode(args: &[String]) -> String {
    args.join("\0")
}

fn decode(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split('\0').map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_survive_the_round_trip() {
        let args = vec!["/deck?pane=3".to_string(), "带 空格".to_string(), String::new()];
        assert_eq!(decode(&encode(&args)), args);
        assert_eq!(decode(&encode(&[])), Vec::<String>::new());
    }

    #[test]
    fn a_second_instance_forwards_its_arguments_to_the_first() {
        let dir = std::env::temp_dir().join(format!("u-brain-native-single-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let Acquired::Primary(first) = acquire(&dir, &[]).expect("first") else {
            panic!("first launch must be the primary instance");
        };
        let args = vec!["/todos".to_string()];
        assert!(matches!(acquire(&dir, &args).expect("second"), Acquired::Forwarded));
        let received = first.messages.recv_timeout(Duration::from_secs(2)).expect("message");
        assert_eq!(received, args);
        drop(first);
        // 主实例退出（锁释放）后，下一次启动又是主实例。
        assert!(matches!(acquire(&dir, &[]).expect("third"), Acquired::Primary(_)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
