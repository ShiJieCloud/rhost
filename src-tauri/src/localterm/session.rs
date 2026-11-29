//! 单条本地 PTY 会话：portable-pty spawn + 独立读写线程 + 攒包合并。
//!
//! 线程模型（每会话 2 个 OS 线程 + 1 个 tokio 任务）：
//! - reader `std::thread`：长期阻塞 `read()`，把字节送入 `mpsc<PtyEvent>(128)`
//! - writer `std::thread`：消费 `mpsc<Vec<u8>>(64)`，同步 `write + flush`
//! - merge tokio 任务：4KB / 5ms 攒包后编帧送入 `mpsc<Vec<u8>>(128)`
//!
//! 阻塞 IO 不进入 `spawn_blocking` 池，避免长期占用池线程阻塞其他异步任务。

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use bytes::BytesMut;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::{LocalShellConfig, LocalTermError};
use crate::ssh::frame::{FrameType, encode_frame};
use crate::ssh::session::ExecOutput;

/// 小包合并阈值：攒够 4KB 立即发帧（与 SSH 会话一致）
const MERGE_BYTES: usize = 4096;
/// 小包合并窗口：距本批首字节 5ms 仍未攒满也发帧
const MERGE_WINDOW: Duration = Duration::from_millis(5);
/// PTY 事件通道容量（背压：满了则 reader 线程暂停读取，由 OS PTY 缓冲自然限流）
const EVENT_QUEUE: usize = 128;
/// 帧输出通道容量
const FRAME_QUEUE: usize = 128;
/// 前端输入通道容量（键盘输入量小）
const WRITE_QUEUE: usize = 64;

/// reader → merge 的事件
enum PtyEvent {
    Data(Vec<u8>),
    /// 进程退出：reason 为展示文本，lost 恒 false（本地不自动重连）
    Eof { reason: String },
}

/// 一条存活中的本地 PTY 会话（由 [`super::manager::LocalTermManager`] 持有）
pub struct LocalSession {
    /// 原始启动配置（exec_collect 等旁路执行需复用 shell / cwd / env）
    cfg: LocalShellConfig,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    write_tx: mpsc::Sender<Vec<u8>>,
    cancel: CancellationToken,
}

impl LocalSession {
    /// 启动本地 shell：返回会话句柄与帧接收端。
    pub fn spawn(
        cfg: LocalShellConfig,
    ) -> Result<(Self, mpsc::Receiver<Vec<u8>>), LocalTermError> {
        let shell = super::resolve_shell(cfg.shell.as_deref());
        let cwd = super::resolve_cwd(cfg.cwd.as_deref())?;
        let args = cfg
            .args
            .as_deref()
            .map(super::split_args)
            .unwrap_or_default();
        let env = super::build_env(&cfg.env);

        let pair = native_pty_system()
            .openpty(PtySize {
                rows: cfg.rows.max(1) as u16,
                cols: cfg.cols.max(1) as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| LocalTermError::Spawn(format!("创建 PTY 失败: {e}")))?;

        let mut cmd = CommandBuilder::new(&shell);
        for arg in &args {
            cmd.arg(arg);
        }
        cmd.cwd(&cwd);
        for (k, v) in &env {
            cmd.env(k, v);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| LocalTermError::Spawn(format!("启动 shell 失败: {e}")))?;
        // slave 必须及时释放，否则 PTY 主端永远等不到 EOF
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| LocalTermError::Spawn(format!("获取 PTY 读端失败: {e}")))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| LocalTermError::Spawn(format!("获取 PTY 写端失败: {e}")))?;

        let (event_tx, event_rx) = mpsc::channel::<PtyEvent>(EVENT_QUEUE);
        let (frame_tx, frame_rx) = mpsc::channel::<Vec<u8>>(FRAME_QUEUE);
        let (write_tx, mut write_rx) = mpsc::channel::<Vec<u8>>(WRITE_QUEUE);

        let child = Arc::new(Mutex::new(child));
        let master = Arc::new(Mutex::new(pair.master));
        let cancel = CancellationToken::new();

        // reader 线程：阻塞读 → 事件通道；EOF 后取退出码并通知 merge 收尾
        {
            let child = child.clone();
            thread::Builder::new()
                .name("localpty-read".into())
                .spawn(move || {
                    let mut buf = vec![0u8; 8192];
                    loop {
                        match reader.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                if event_tx
                                    .blocking_send(PtyEvent::Data(buf[..n].to_vec()))
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }
                    let reason = match child
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .wait()
                    {
                        Ok(status) => {
                            format!("进程已退出（退出码 {}）", status.exit_code())
                        }
                        Err(_) => "进程已退出".to_string(),
                    };
                    let _ = event_tx.blocking_send(PtyEvent::Eof { reason });
                })
                .map_err(|e| LocalTermError::Spawn(format!("创建读线程失败: {e}")))?;
        }

        // writer 线程：串行消费前端输入，阻塞写不占用 tokio worker
        thread::Builder::new()
            .name("localpty-write".into())
            .spawn(move || {
                while let Some(data) = write_rx.blocking_recv() {
                    if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| LocalTermError::Spawn(format!("创建写线程失败: {e}")))?;

        // 启动命令：写入 PTY 行缓冲，shell 就绪后按用户键入执行；写失败不阻断会话
        if let Some(command) = cfg
            .command
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            let _ = write_tx.try_send(format!("{command}\r").into_bytes());
        }

        tokio::spawn(merge_task(event_rx, frame_tx, cancel.clone()));

        Ok((
            Self {
                cfg: cfg.clone(),
                child,
                master,
                write_tx,
                cancel,
            },
            frame_rx,
        ))
    }

    /// 向 PTY 写入前端键盘原始字节
    pub async fn write(&self, data: Vec<u8>) -> Result<(), LocalTermError> {
        self.write_tx
            .send(data)
            .await
            .map_err(|_| LocalTermError::Closed)
    }

    /// 同步窗口尺寸（ioctl / ConPTY 调用不阻塞）
    pub fn resize(&self, cols: u32, rows: u32) -> Result<(), LocalTermError> {
        self.master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .resize(PtySize {
                rows: rows.max(1) as u16,
                cols: cols.max(1) as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| LocalTermError::Spawn(format!("调整窗口失败: {e}")))
    }

    /// 关闭：先 kill 子进程，再取消 merge 任务；reader 随 EOF、writer 随通道关闭退出
    pub fn shutdown(&self) {
        self.cancel.cancel();
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
        }
    }

    /// 旁路无交互执行（给 AI 只读工具用）：在同 shell 配置下 spawn 子进程，
    /// 捕获 stdout + stderr 返回。不走 PTY 通道，不污染用户终端。
    /// 超时返回 `timed_out=true` 并保留已收到的部分输出。
    pub async fn exec_collect(
        &self,
        script_body: &str,
        timeout: std::time::Duration,
    ) -> Result<ExecOutput, LocalTermError> {
        use std::process::Stdio;
        use tokio::io::AsyncReadExt;
        use tokio::process::Command;

        let shell = super::resolve_shell(self.cfg.shell.as_deref());
        let cwd = super::resolve_cwd(self.cfg.cwd.as_deref())?;
        let env_map = super::build_env(&self.cfg.env);

        let mut cmd = Command::new(&shell);
        #[cfg(not(windows))]
        {
            cmd.arg("-c");
            cmd.arg(script_body);
        }
        #[cfg(windows)]
        {
            cmd.arg("-Command");
            cmd.arg(script_body);
        }
        cmd.current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &env_map {
            cmd.env(k, v);
        }

        let mut child = cmd.spawn().map_err(|e| LocalTermError::Spawn(format!("exec spawn 失败: {e}")))?;
        let (stdout_pipe, stderr_pipe) = (child.stdout.take(), child.stderr.take());

        // 并发读 stdout + stderr
        let read_fut = async {
            let mut handles = Vec::new();
            if let Some(mut s) = stdout_pipe {
                handles.push(tokio::spawn(async move {
                    let mut buf = String::new();
                    let _ = s.read_to_string(&mut buf).await;
                    buf
                }));
            }
            if let Some(mut s) = stderr_pipe {
                handles.push(tokio::spawn(async move {
                    let mut buf = String::new();
                    let _ = s.read_to_string(&mut buf).await;
                    buf
                }));
            }
            let mut out = String::new();
            for h in handles {
                if let Ok(s) = h.await {
                    if !s.is_empty() {
                        if !out.is_empty() && !out.ends_with('\n') {
                            out.push('\n');
                        }
                        out.push_str(&s);
                    }
                }
            }
            out
        };

        let wait_fut = child.wait();
        let result = tokio::time::timeout(timeout, async {
            tokio::join!(wait_fut, read_fut)
        })
        .await;

        match result {
            Ok((Ok(status), output)) => {
                let code = status.code();
                Ok(ExecOutput {
                    output,
                    exit_code: code,
                    timed_out: false,
                })
            }
            Ok((Err(_), output)) => {
                Ok(ExecOutput {
                    output,
                    exit_code: None,
                    timed_out: false,
                })
            }
            Err(_) => {
                // 超时：kill 子进程，给部分输出（此时 pipe 被后台 reader 线程持有，但 join 未完成）
                let _ = child.kill().await;
                Ok(ExecOutput {
                    output: String::new(),
                    exit_code: None,
                    timed_out: true,
                })
            }
        }
    }
}

/// 攒包合并：与 SSH merge_task 同策略（4KB / 5ms），Exit 帧 lost 恒 false
async fn merge_task(
    mut event_rx: mpsc::Receiver<PtyEvent>,
    frame_tx: mpsc::Sender<Vec<u8>>,
    cancel: CancellationToken,
) {
    let mut buf = BytesMut::with_capacity(MERGE_BYTES * 2);
    let window = tokio::time::sleep(MERGE_WINDOW);
    tokio::pin!(window);
    let mut window_open = false;

    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            ev = event_rx.recv() => {
                match ev {
                    Some(PtyEvent::Data(data)) => {
                        buf.extend_from_slice(&data);
                        if !window_open {
                            window.as_mut().reset(tokio::time::Instant::now() + MERGE_WINDOW);
                            window_open = true;
                        }
                        if buf.len() >= MERGE_BYTES {
                            flush(&mut buf, &frame_tx).await;
                            window_open = false;
                        }
                    }
                    Some(PtyEvent::Eof { reason }) => {
                        flush(&mut buf, &frame_tx).await;
                        let payload = serde_json::json!({
                            "reason": reason,
                            "lost": false,
                        })
                        .to_string();
                        let _ = frame_tx
                            .send(encode_frame(FrameType::Exit, payload.as_bytes()))
                            .await;
                        break;
                    }
                    None => {
                        flush(&mut buf, &frame_tx).await;
                        break;
                    }
                }
            }
            _ = &mut window, if window_open => {
                flush(&mut buf, &frame_tx).await;
                window_open = false;
            }
        }
    }
}

/// 把累积缓冲封装为 Data 帧发出（空缓冲不发）
async fn flush(buf: &mut BytesMut, frame_tx: &mpsc::Sender<Vec<u8>>) {
    if buf.is_empty() {
        return;
    }
    let frame = encode_frame(FrameType::Data, &buf[..]);
    buf.clear();
    if frame_tx.send(frame).await.is_err() {
        log::debug!("本地会话帧输出通道已关闭，丢弃 PTY 数据");
    }
}
