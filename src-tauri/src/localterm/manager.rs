//! 本地会话管理器：与 SSH 的 `SessionManager` 并列的独立会话池。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use log::debug;
use tokio::sync::{RwLock, mpsc};
use uuid::Uuid;

use super::session::LocalSession;
use super::{LocalShellConfig, LocalTermError};
use crate::ssh::session::ExecOutput;

/// 会话池：session_id (uuid v4) → 本地 PTY 会话句柄
pub struct LocalTermManager {
    sessions: Arc<RwLock<HashMap<String, Arc<LocalSession>>>>,
}

impl Default for LocalTermManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalTermManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// 启动新会话：spawn 成功后注册进会话池，返回 (session_id, 帧接收端)
    pub async fn create(
        &self,
        cfg: LocalShellConfig,
    ) -> Result<(String, mpsc::Receiver<Vec<u8>>), LocalTermError> {
        let id = Uuid::new_v4().to_string();
        let sid = id.chars().take(6).collect::<String>();
        let (session, frame_rx) = LocalSession::spawn(cfg)?;
        self.sessions
            .write()
            .await
            .insert(id.clone(), Arc::new(session));
        debug!("本地会话注册: {}", sid);
        Ok((id, frame_rx))
    }

    /// 向指定会话写入前端输入（复制 Arc 后释放读锁，不持锁 await）
    pub async fn write(&self, session_id: &str, data: Vec<u8>) -> Result<(), LocalTermError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(session_id).cloned()
        };
        match session {
            Some(s) => s.write(data).await,
            None => Err(LocalTermError::NotFound),
        }
    }

    /// 同步 PTY 窗口尺寸（复制 Arc 后释放读锁）
    pub async fn resize(
        &self,
        session_id: &str,
        cols: u32,
        rows: u32,
    ) -> Result<(), LocalTermError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(session_id).cloned()
        };
        match session {
            Some(s) => s.resize(cols, rows),
            None => Err(LocalTermError::NotFound),
        }
    }

    /// 断开并移除会话（不存在视为成功，与 SSH 侧幂等语义一致）
    pub async fn disconnect(&self, session_id: &str) -> bool {
        let session = self.sessions.write().await.remove(session_id);
        if let Some(s) = session {
            debug!("本地会话注销: {session_id}");
            s.shutdown();
            true
        } else {
            false
        }
    }

    /// 关闭全部会话（应用退出时调用），返回关闭数量
    pub async fn shutdown_all(&self) -> usize {
        let mut sessions = self.sessions.write().await;
        let count = sessions.len();
        for (_, s) in sessions.drain() {
            s.shutdown();
        }
        count
    }

    /// 当前存活会话数（退出事件 kv 用）
    pub async fn session_count(&self) -> usize {
        self.sessions.read().await.len()
    }

    /// 会话是否存在（双池路由门控）
    pub async fn has_session(&self, session_id: &str) -> bool {
        self.sessions.read().await.contains_key(session_id)
    }

    /// 旁路执行：复用 PTY shell 配置无交互跑命令（给 AI 只读工具用）
    pub async fn exec_collect(
        &self,
        session_id: &str,
        script: &str,
        timeout: Duration,
    ) -> Result<ExecOutput, LocalTermError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(session_id).cloned()
        };
        match session {
            Some(s) => s.exec_collect(script, timeout).await,
            None => Err(LocalTermError::NotFound),
        }
    }

}
