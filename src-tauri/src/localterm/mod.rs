//! 本地 PTY 终端：与 [`crate::ssh`] 平级的独立会话体系。
//!
//! 分层职责：
//! - [`session`]：portable-pty spawn、读写线程、小包合并、Exit 收尾
//! - [`manager`]：本地会话池（与 SSH 的 `SessionManager` 并列）
//!
//! 本模块除 manager 外不依赖 tauri，可脱离 Tauri 跑集成测试；
//! 终端字节流复用 [`crate::ssh::frame`] 的二进制帧协议，不新增帧类型。

use std::path::PathBuf;

pub mod manager;
pub mod session;

pub use manager::LocalTermManager;

/// 建连入参（ipc 层 DTO 已做 camelCase 反序列化，本结构为解析后的运行时配置）
#[derive(Debug, Clone)]
pub struct LocalShellConfig {
    /// 空 = 按平台默认顺序自动检测
    pub shell: Option<String>,
    /// 按空白切分；空 = 无参数
    pub args: Option<String>,
    /// 空 = 用户主目录
    pub cwd: Option<String>,
    /// 用户追加注入的环境变量（TERM / COLORTERM 不可覆盖）
    pub env: Vec<(String, String)>,
    /// 启动命令：spawn 后写入 PTY 执行
    pub command: Option<String>,
    pub cols: u32,
    pub rows: u32,
}

/// 本地终端统一错误类型（ipc 层转字符串返回前端）
#[derive(Debug, thiserror::Error)]
pub enum LocalTermError {
    #[error("启动失败: {0}")]
    Spawn(String),
    #[error("会话不存在或已关闭")]
    NotFound,
    #[error("会话已关闭")]
    Closed,
    /// 入参非法（如工作目录不存在），payload 直接透传给前端展示
    #[error("{0}")]
    Invalid(String),
}

/// 终端能力契约：xterm.js 要求的最小环境声明，用户设置不允许覆盖这两个键
const FORCED_ENV: [(&str, &str); 2] = [("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];

/// 启动参数按空白切分，忽略连续空白产生的空项
pub fn split_args(raw: &str) -> Vec<String> {
    raw.split_whitespace().map(str::to_string).collect()
}

/// 默认 shell 解析：显式路径不可执行时回退自动检测，避免设置写错导致打不开终端。
pub fn resolve_shell(raw: Option<&str>) -> String {
    if let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) {
        if is_usable_shell(s) {
            return s.to_string();
        }
    }

    #[cfg(windows)]
    {
        // PowerShell 优先；缺失时回退 %COMSPEC%（缺省 cmd.exe）
        if is_usable_shell("powershell.exe") {
            return "powershell.exe".to_string();
        }
        if let Ok(comspec) = std::env::var("COMSPEC") {
            if !comspec.trim().is_empty() {
                return comspec;
            }
        }
        return "cmd.exe".to_string();
    }

    #[cfg(not(windows))]
    {
        if let Ok(shell) = std::env::var("SHELL") {
            if !shell.trim().is_empty() && is_usable_shell(&shell) {
                return shell;
            }
        }
        for candidate in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
            if is_usable_shell(candidate) {
                return candidate.to_string();
            }
        }
        "/bin/sh".to_string()
    }
}

/// 工作目录解析：显式指定但不存在时建连失败（不静默回退）。
pub fn resolve_cwd(raw: Option<&str>) -> Result<PathBuf, LocalTermError> {
    if let Some(dir) = raw.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(dir);
        if path.is_dir() {
            return Ok(path);
        }
        return Err(LocalTermError::Invalid(format!("工作目录不存在：{dir}")));
    }

    if let Some(home) = home_dir() {
        return Ok(home);
    }
    std::env::current_dir().map_err(|e| LocalTermError::Spawn(format!("无法解析工作目录: {e}")))
}

/// 用户主目录：Unix 读 `$HOME`，Windows 读 `%USERPROFILE%`
fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let key = "USERPROFILE";
    #[cfg(not(windows))]
    let key = "HOME";

    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// 组装注入环境变量：剔除用户对 TERM / COLORTERM 的覆盖，再追加能力契约。
pub fn build_env(user: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = user
        .iter()
        .filter(|(k, _)| {
            !FORCED_ENV
                .iter()
                .any(|(forced, _)| forced.eq_ignore_ascii_case(k))
        })
        .cloned()
        .collect();
    for (k, v) in FORCED_ENV {
        env.push((k.to_string(), v.to_string()));
    }
    env
}

/// shell 是否可用：Unix 要求存在且带可执行位；Windows 交给 PATH 解析，仅排除空白。
fn is_usable_shell(path: &str) -> bool {
    #[cfg(windows)]
    {
        !path.trim().is_empty()
    }

    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_args_ignores_blank() {
        assert_eq!(split_args("  -l   --no-rc "), vec!["-l", "--no-rc"]);
        assert!(split_args("   ").is_empty());
    }

    #[test]
    fn forced_env_cannot_be_overridden() {
        let user = vec![
            ("TERM".to_string(), "dumb".to_string()),
            ("colorterm".to_string(), "none".to_string()),
            ("FOO".to_string(), "bar".to_string()),
        ];
        let env = build_env(&user);
        assert!(env.iter().any(|(k, v)| k == "FOO" && v == "bar"));
        assert_eq!(
            env.iter().filter(|(k, _)| k == "TERM").map(|(_, v)| v.as_str()).collect::<Vec<_>>(),
            vec!["xterm-256color"]
        );
        assert_eq!(
            env.iter().filter(|(k, _)| k == "COLORTERM").map(|(_, v)| v.as_str()).collect::<Vec<_>>(),
            vec!["truecolor"]
        );
    }

    #[test]
    fn missing_cwd_is_error() {
        let err = resolve_cwd(Some("/definitely/not/a/rhost/dir")).unwrap_err();
        assert!(err.to_string().contains("工作目录不存在"));
    }

    #[test]
    fn empty_shell_falls_back() {
        #[cfg(not(windows))]
        assert!(!resolve_shell(Some("")).is_empty());
    }
}
