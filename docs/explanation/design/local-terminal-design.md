# 本地终端（Local Terminal）设计方案

> description: 本地 PTY Shell 会话的库选型、线程模型、帧协议复用、IPC 双池路由与三层入口设计
>
> created: 2026-11-26 18:21:22
>
> updated: 2026-11-27 09:11:19
>
> author:

## 1. 设计目标与硬约束

> 范围：在 Rhost 工作台内嵌本地 Shell 终端（macOS / Linux / Windows），复用现有 xterm 标签页、二进制帧协议与输入/resize/断开链路。入口分三层：空状态一键打开默认 shell、设置页维护全局默认配置、标签右键"另存为本地配置"。同时**移除新建连接弹窗中的 `local` 类型卡片**，该弹窗回归纯远程连接。
> 边界：不覆盖串口 / Docker / Telnet 连接类型；不覆盖本地会话的远端指标采集、SFTP 远端栏、端口转发；不实现本地 Shell → SFTP 本地栏的 CWD 同步（见 §9）。
> 关联代码：`src-tauri/src/localterm/`（新增）、`src-tauri/src/ipc.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/ssh/frame.rs`、`frontend/src/stores/session.ts`、`frontend/src/stores/hosts.ts`、`frontend/src/stores/settings.ts`、`frontend/src/types.ts`、`frontend/src/components/NewConnectionModal.vue`、`frontend/src/components/SettingsModal.vue`、`frontend/src/components/wb/TerminalPane.vue`、`frontend/src/components/wb/WbTabs.vue`、`frontend/src/components/wb/Inspector.vue`、`frontend/src/components/wb/DockPanel.vue`

| 目标 | 量化口径 |
|---|---|
| 启动延迟 | 本机默认 shell 从 `connect_local` 返回到首帧 Data 到达 ≤ 500ms（开发机手工计时） |
| 输出保真 | `find /usr`、`yes`（1s 后 Ctrl+C）等大输出场景不丢字节、不乱码；攒包策略 4KB / 5ms 与 SSH 完全一致 |
| 交互响应 | 键盘输入经单条 invoke 直达 PTY，本机回显无可感延迟；vim / htop 全屏应用可正常操作 |
| 资源占用 | 每条本地会话 ≤ 2 个 OS 线程 + 1 个 tokio 任务；通道容量 128 / 128 / 64，与 SSH 会话相同 |
| 进程清理 | 关闭标签、断开、退出应用后 1s 内本地子进程退出，`ps` 无残留 |
| 跨平台 | macOS / Linux 走 forkpty，Windows 走 ConPTY，三端均可建连与交互 |

## 2. 必须遵守的既有项目约束

- 高频终端字节流走 **Tauri `Channel<Vec<u8>>` + 自定义二进制帧**，禁止全局 Event、禁止 JSON 包装终端数据（见 [architecture.md](../architecture.md) §7）。
- `ipc.rs` 永远是薄层：只做参数校验、双池路由与错误转 String，PTY 业务逻辑全部放 `localterm/` 模块。
- `localterm/` 除 manager 外不依赖 tauri（对齐 `ssh/` 模块边界），可脱离 Tauri 跑集成测试。
- 帧类型前后端共同维护：`ssh/frame.rs` 枚举 ↔ `stores/session.ts` 的 `FRAME_*` 常量；本设计**不新增帧类型**，只复用。
- 新增 invoke 命令必须在 `lib.rs` 的 `invoke_handler!` 登记；Rust 结构体一律 `#[serde(rename_all = "camelCase")]`。
- 会话池操作统一手法：**clone Arc 后立刻释放锁，禁止持锁 await**。
- 应用锁 / 会话锁生效期间终端输入冻结（`sendInput` 既有门禁），本地会话同样生效。
- "纯 async、禁止 `spawn_blocking` 包 SSH IO" 是针对 russh 的约束；本地 PTY 不属 russh 路径，其阻塞 IO 的线程模型按 §6.2 单独论证。
- 前端组件不直接 invoke：统一经 `stores/session.ts` 封装；设置与布局持久化走 `app_config.json` / `connections.json`，密码类敏感数据入系统钥匙串（本地会话无密码）。

## 3. 现状盘点与差距

| 位置 | 现状 | 差距 |
|---|---|---|
| `NewConnectionModal.vue` L329-363 | 已有 `local` 类型表单：shell / args / cwd / env / command / tags / group，与 SSH/SFTP 并列为 6 张类型卡片 | **整卡移除**：本地终端不该走"配置一个连接对象"的路径；且 Shell 下拉把 `powershell.exe` / `cmd.exe` / `wsl.exe` 与 `/bin/zsh` 平铺，三端都会显示不适用项 |
| `NewConnectionModal.vue` `save()` L1130-1159 | 仅 `ssh` / `sftp` 进入 `addHost` 分支；`local` 直接 close + toast"已创建连接" | **假保存**：提示成功但无任何持久化。移除卡片后该分支一并删除，问题消失 |
| `SettingsModal.vue` L166-210 | 「终端」分区只有 MOTD / 字体 / 光标 / 右键 / 环境变量（远端）等 | 缺「本地终端」子组，无法维护默认 shell / cwd / env / 启动命令 |
| `WbTabs.vue` L44-60 | 标签右键菜单已有"复制会话"、别名等项 | 缺"另存为本地配置"，用户无法把当前本地会话固化为可复用配置 |
| `TerminalPane.vue` L1081-1087 | 空状态"本地终端"按钮仅 `showNewConn = true` | 无一键打开默认本地 shell 的入口 |
| `frontend/src/types.ts` L61-107 | `Host` 无 `connType` 字段；`StoredHost` 已有 `connType` + `extra` | 前端拿到 `connType` 后在 `storedToHost` 中丢弃，无法区分会话类型 |
| `stores/session.ts` L18-35 | `Session` 无 `kind` 字段；`openSession` L1118 按 hostId 单例复用 | 本地会话需要类型标记与"同配置多开"语义 |
| `src-tauri/src/` | 仅 `ssh/` 会话体系（`SessionManager` 只持有 `SshSession`）；无 PTY 依赖 | 缺本地 PTY 模块与管理器；`Cargo.toml` 需新增 `portable-pty` |
| `localfs.rs` L321-337 | `local_open_terminal` 打开的是**系统 Terminal.app** | 与应用内嵌本地终端无关，不复用、不改动 |

结论：本设计补齐三块——后端 `localterm/` PTY 模块与管理器、前端会话模型的 `kind` 分流、三层入口（一键开 / 设置默认 / 另存为配置）；同时收缩新建连接弹窗职责，删除 `local` 卡片与假保存分支。

## 4. 目标与非目标

### 目标

1. 三端本地 Shell 会话：zsh / bash / fish / sh（Unix），PowerShell / CMD / WSL（Windows）。
2. 完整终端能力：原始字节透传、UTF-8、resize、粘贴确认、命令历史、广播命令条、片段运行（这些前端能力与字节写入路径一致，天然覆盖本地会话）。
3. 全局默认配置（shell / 启动参数 / 工作目录 / env / 启动命令）在「设置 → 本地终端」维护，新打开的本地会话生效，不侵入远程连接设置。
4. 空状态"本地终端"一键打开默认 shell，零弹窗零配置；需要固化多套环境时，用标签右键"另存为本地配置"生成可复用条目。
5. shell 退出后可通过标签浮层"重新连接"重开新 shell（**不涉及断线自动重连**）。
6. 同一配置允许开多个标签；另存为产生的配置出现在主机列表并参与工作台会话恢复。

### 非目标

- 不在新建连接弹窗中保留本地终端入口（移除 `local` 卡片），不做"每个连接一份 shell 配置"的模型。
- 不做本地会话的远端指标（Metrics / RTT / HostInfo / Algo 帧）、MOTD 欢迎面板、端口转发、SFTP 远端栏。
- 不做本地 Shell → SFTP 本地栏的 CWD 双向同步（OSC 6667 钩子，见 §9）。
- 不做断线自动重连：本地进程退出即终态，`lost` 恒为 `false`。
- AI 执行工具（`exec_collect` 只读命令 / 写文件）首版不支持本地会话；AI 终端写入提案沿用既有授权弹窗，不新增通路。
- 不引入本地会话的密钥 / 密码存储，不改动 `known_hosts` 与主机密钥 TOFU 流程。

## 5. 总体架构

新增 `localterm/` 与 `ssh/` 平级，两个会话池并列由 `lib.rs` 注入；**控制命令复用、建连命令新增**：`write_terminal` / `resize_terminal` / `disconnect_session` 在 ipc 层做双池路由（先 SSH 池，未命中查本地池），前端这 3 条链路零分支。前端入口收敛为三条，全部汇入 `connectLocal`：

```text
┌────────────────────────── 前端 ──────────────────────────┐
│ TerminalPane(一键)  SettingsModal(默认)  WbTabs(另存为)   │
│      │                    │                    │         │
│      ▼                    ▼                    ▼         │
│ openDefaultLocal  savedSettings.local*   hosts.ts+local  │
│      └────────────────────┼────────────────────┘         │
│                           ▼                              │
│ stores/session.ts  Session.kind = 'ssh' | 'local'        │
│   connectBackend ──分流──► connectSsh / connectLocal     │
│   sendInput / resize / disconnect ── 复用既有命令 ──────►│
└──────────────────────────┼───────────────────────────────┘
                           │ invoke(JSON) / Channel<Vec<u8>>
┌──────────────────────────┼───────────────────────────────┐
│ ipc.rs（薄层）            ▼                               │
│   connect_local ──► LocalTermManager.create               │
│   write_terminal / resize_terminal / disconnect_session   │
│        └─ 双池路由：SessionManager → LocalTermManager     │
│                                                           │
│ localterm/session.rs   portable-pty                       │
│   reader 线程 ─► mpsc(128) ─► merge task(4KB/5ms)         │
│                              ─► frame mpsc(128) ─► Channel│
│   write 线程 ◄─ mpsc(64) ◄─ write_terminal                │
│                                                           │
│ ssh/（既有，零改动）  SessionManager → SshSession          │
└───────────────────────────────────────────────────────────┘
```

关键取舍：

| 决策点 | 选择 | 否决方案与理由 |
|---|---|---|
| PTY 库 | `portable-pty`（wezterm 维护）：Unix forkpty + Windows ConPTY，API 成熟稳定 | `pty-process`：tokio 原生异步但 Windows ConPTY 支持不满足三端目标；自写 libc forkpty：Windows 仍需 ConPTY，两套自维护成本过高 |
| 会话池 | 独立 `LocalTermManager`，与 `SessionManager` 并列 | 泛化 `SessionManager` 为统一池：侵入 SSH 核心路径，本地会话用不到 SFTP/隧道/指标等 80% 的 `SshSession` 能力 |
| 控制命令 | 复用 `write_terminal` / `resize_terminal` / `disconnect_session`，ipc 层双池路由 | 新增 `write_local_*` 命令族：前端 sendInput / resize / closeSession / Exit 清理 / disconnectSession 共 5 处调用点都要按 kind 分支，语义完全重复 |
| 帧协议 | 复用 0x01 Data / 0x02 Exit，不新增帧类型 | 新增 Local 专用帧：协议面膨胀且前端解析无差异 |
| 配置入口 | 三层：一键开默认 + 「设置 → 本地终端」全局默认 + 标签右键另存 | 沿用新建连接弹窗里的 `local` 表单：本地终端被当成"要配置的连接对象"，与"点一下就该开"的预期冲突；且三端 shell 选项只能挤在同一表单里平铺，误导且适配成本高 |

## 6. 详细设计

### 6.1 模块与数据结构

```text
src-tauri/src/localterm/
├── mod.rs        # LocalShellConfig、LocalTermError、默认 shell 解析（纯函数）
├── session.rs    # LocalSession：PTY spawn、读写线程、merge、Exit 收尾
└── manager.rs    # LocalTermManager：create/write/resize/disconnect/shutdown_all
```

```rust
/// 建连入参（ipc 层 DTO，camelCase；env 与 SSH 对齐为 [key, value] 对数组）
pub struct LocalConnectPayload {
    pub shell: Option<String>,   // 空 = 按 §6.3 默认顺序解析
    pub args: Option<String>,    // 按空白切分；空 = 无参数
    pub cwd: Option<String>,     // 空 = 用户主目录
    pub env: Vec<[String; 2]>,   // 追加注入的环境变量
    pub command: Option<String>, // 启动命令（§6.5）
    pub cols: u32,
    pub rows: u32,
}
```

`LocalSession` 内部持有：`child: Arc<std::sync::Mutex<Box<dyn Child + Send + Sync>>>`（kill / wait 共享）、`master: Arc<PtyMaster>`（resize 用）、写通道 `mpsc::Sender<Vec<u8>>`、会话标签 `sid`（uuid 前 6 位，日志用，与 SSH 一致）。

### 6.2 线程模型（每会话 2 OS 线程 + 1 tokio 任务）

`portable-pty` 的 reader / writer 是阻塞 IO 且无 tokio fd 抽象，因此：

- **reader 用独立 `std::thread`**：长期阻塞在 `read()`，不进 `spawn_blocking` 池（避免长期占用池线程）。读到字节送入 `mpsc<PtyEvent>(128)`；EOF / 读错误进入 Exit 收尾。
- **writer 用独立 `std::thread`**：消费 `mpsc<Vec<u8>>(64)`，同步 `write + flush`。PTY 内核缓冲满时写线程阻塞，**不阻塞 tokio worker**；drop sender 后写线程退出。
- **merge 用 tokio 任务**：复用 SSH 的攒包常量与策略——`MERGE_BYTES = 4096`、`MERGE_WINDOW = 5ms`、`EVENT_QUEUE = 128`、`FRAME_QUEUE = 128`（取值理由见 `ssh/session.rs` L37-46：背压由 mpsc 容量 + OS PTY 缓冲自然形成）。merge 实现放 `localterm/session.rs`，不强行与 SSH 抽共享（两处调用点，三行相似优于过早抽象）。
- `resize`：`master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })` 为同步 ioctl / ConPTY 调用，不阻塞，直接执行。
- `disconnect`：`child.kill()` → 从池中移除；reader 随 EOF 退出、writer 随 channel 关闭退出，1s 内完成清理（对应 §1 量化目标）。

### 6.3 默认 shell 与工作目录

默认 shell 解析（`shell` 为空时，纯函数可单测）：

| 平台 | 解析顺序 |
|---|---|
| macOS / Linux | `$SHELL`（非空且路径可执行）→ `/bin/zsh` → `/bin/bash` → `/bin/sh` |
| Windows | `powershell.exe` → `%COMSPEC%`（缺省 `cmd.exe`） |

- `args` 默认为空（交互非登录 shell，读 `.zshrc` 等）；需要登录 shell 时在「设置 → 本地终端」的启动参数填 `-l`，不替用户预设。
- `cwd` 为空 → `$HOME` / `%USERPROFILE%`，环境变量也缺失时继承 Rhost 进程 cwd；**`cwd` 显式指定但不存在时建连失败**，错误文案 `工作目录不存在：{path}`，不静默回退。
- 强制注入 `TERM=xterm-256color`、`COLORTERM=truecolor`（xterm.js 能力契约，与 SSH 侧 `TERM_TYPE` 常量一致），**设置项 `localEnv` 不可覆盖这两个键**；其余 env 逐项注入。

### 6.4 帧协议复用

| 帧 | 本地会话行为 |
|---|---|
| 0x01 Data | 复用：PTY stdout/stderr 合并流原样成帧 |
| 0x02 Exit | 复用：payload JSON `{"reason": "进程已退出（退出码 N）", "lost": false}`；`lost` **恒 false**，前端不触发自动重连 |
| 0x04 Motd / 0x05 HostInfo / 0x06 Metrics / 0x07 Rtt / 0x09 Algo / 0x0A Tunnel | 不发送；前端按 `kind` 降级展示（§6.7） |
| 0x08 Cwd | 首版不发送（OSC 6667 注入属非目标，见 §9） |

Exit 收尾时序：reader 线程 EOF → `child.wait()` 取退出码（阻塞但此刻进程已退出，立即返回）→ 发 Exit 帧 → merge / 转发任务随 channel 关闭结束。前端 `handleFrame` 的 Exit 分支会回调 `disconnect_session`，经双池路由命中本地池，幂等清理（与 SSH 侧"断线即销毁后端会话"语义一致）。

### 6.5 启动命令与环境注入

- `command` 非空时，spawn 完成后向写通道投入 `command + "\r"`：字节经 PTY line discipline 缓冲，shell 就绪后按用户亲手键入执行。写失败仅记日志，不阻断会话。
- 设置项 `localEnv` 文本域在前端解析为 `[key, value][]`：每行一条 `KEY=VALUE`，忽略空行，无 `=` 的行在设置保存时提示错误且不落盘。
- 与 SSH 的差异：本地不需要 init 临时脚本、不需要 hold 首屏输出——没有 MOTD / 彩色提示符注入需求，首帧即 shell 自身输出。

### 6.6 前端接入（三层入口）

1. **类型**：`Host` 增加 `connType: string`（`storedToHost` 保留该字段）与 `local?: LocalProfile`（`{ shell, args, cwd, env, command }`，与 `StoredHost.extra.local` 双向转换，转换函数集中在 `stores/hosts.ts`）。`Session` 增加 `kind: 'ssh' | 'local'`，由 `openSession` / 会话恢复按 `host.connType` 派生（缺省 `'ssh'`）。

2. **全局默认设置**：`AppSettings` 新增 5 个扁平键（沿用现有扁平命名风格，落 `app_config.json` 的 `settings` 节）：

   | 键 | 类型 | 默认 | 含义 |
   |---|---|---|---|
   | `localShell` | `string` | `''` | 空 = 按 §6.3 自动检测 |
   | `localArgs` | `string` | `''` | 空 = 无参数；按空白切分 |
   | `localCwd` | `string` | `''` | 空 = 用户主目录 |
   | `localEnv` | `EnvVar[]` | `[]` | 复用现有 `EnvVar` 类型；与远端 `env` 分离，避免"本地继承远端注入变量"的误解 |
   | `localCommand` | `string` | `''` | 空 = 不自动执行 |

   消费侧对 `localShell` 做可用性回退：为空或路径不可执行时回落 §6.3 自动检测，**不因设置写错导致打不开本地终端**。

3. **设置 UI**：`SettingsModal.vue` 的「终端」分区（`id: 'terminal'`）新增「本地终端」子组，包含上述 5 个字段（env 用 textarea，每行 `KEY=VALUE`），附注"仅对新打开的本地会话生效，已打开的会话不变"。

4. **一键入口**：空状态"本地终端"按钮改为 `openDefaultLocal()`：以 `savedSettings.local*` 构造 payload，直接 push 一个 `kind='local'` 的临时会话（`host` 用内置只读描述对象 `LOCAL_HOST`，id 固定 `local-default`，**不写入 `hosts`、不落 `connections.json`**）。临时会话**不参与** `persistSessions` / 重启恢复（否则恢复校验 `hosts.some(h => h.id === hostId)` 会失败），刷新即消失；这是"零配置快开"的代价，不做补偿。

5. **另存为配置**：`WbTabs.vue` 标签右键菜单（`MenuItem`）在本地会话上新增「另存为本地配置…」，把当前会话实际生效的参数写成一条 `StoredHost`（`connType='local'`、真实配置入 `extra.local`，列表展示字段 `user=''` / `ip='localhost'` / `port=0` / `os='本地终端'`），经 `addHost` 落 `connections.json` 并进入 `hosts`；随后用 `rehostSession` 手法把当前会话绑定到该配置。由此产生的本地配置参与多开、别名、批量关闭与重启恢复，与 SSH 主机同规格。

6. **移除卡片**：`NewConnectionModal.vue` 删除 local 相关全部内容——`ConnType` 联合类型去掉 `'local'`、`TYPES` 去掉「本地」行、local 图标与 `NODE_DEFS.local` 删除、`save()` 中的 local 空分支删除（**假保存随之消失**）。移除后弹窗只剩远程连接类型。

7. **建连**：`connectBackend` 按 `s.kind` 分流为 `connectSsh`（原逻辑原样）与 `connectLocal`。后者无密码解析、无主机密钥 TOFU、无 keepalive；成功路径共用（`backendId` / `resetSeq++` / `online`），**跳过** `startSavedOnConnect` / `restoreOnReconnect`；代次门（`connectGen`）与孤儿清理逻辑原样复用。payload 取值优先级：会话绑定的 `host.local`（另存为产生）→ 全局 `savedSettings.local*`。

8. **多开与恢复**：`openSession` 对 `local` 跳过"同主机复用"限制（每次新标签）与 `host.status === 'offline'` 拦截（本地无在线状态）；`duplicateSession`、别名、批量关闭对另存为配置自然生效。

9. **重连语义**：本地 Exit（`lost=false`）不进入指数退避自动重连；浮层"重新连接"按钮走既有 `reconnectBackend` → `connectLocal`，等价于重开一个新 shell。

### 6.7 周边面板降级矩阵

| 位置 | 本地会话表现 |
|---|---|
| Inspector 监控页签 | 不调用 `start_metrics` / 心跳（按 `kind` 门控），面板显示"本地会话无远端指标"占位 |
| Inspector / 状态栏 RTT、Algo | 显示"本地"与 shell 名；无对应帧，不残留上一会话数据（Map 按会话 id 隔离，天然满足） |
| DockPanel SFTP / Tunnel 页签 | 禁用并提示"本地会话不支持"；Log 页签不受影响 |
| 命令历史 / 广播命令条 / 片段运行 | 生效：均为 `sendInput` 字节写入，与 `kind` 无关 |
| 应用锁 / 会话锁 | 生效：`sendInput` 既有 `appLocked` 门禁覆盖本地会话 |
| 浏览器 dev 模式 | `connectLocal` 走既有 `[dev]` 黄字提示 + `offline` 降级，不报错 |

## 7. 安全与降级

- 本地 PTY 以 **Rhost 当前用户权限** spawn，不提权、不 sudo、不修改系统配置。
- `env` / `command` 仅来自用户本机配置，等价于用户亲手打开终端执行；**PTY 字节流、env 值、启动命令内容永不写入应用日志**。落盘仅两处且均为用户主动填写：`app_config.json` 的 `settings` 节（全局默认）与 `connections.json` 的 `extra.local`（另存为的配置）；建连失败日志只允许包含 shell 路径与 cwd。
- AI 执行工具（`ai_exec_tool`）首版对本地会话返回"不支持本地会话"错误，不新开后门；终端 AI 写入提案沿用既有用户授权弹窗。
- spawn 失败（shell 不存在、ConPTY 不可用）：`connect_local` 返回错误文本，前端置 `offline` 并在浮层展示原因，不影响其他会话与主流程。
- 单帧 JSON 解析失败、Exit 帧重复到达：沿用前端既有静默 / 幂等处理，不新增异常路径。
- 子进程退出码非 0 不视为错误：正常展示 `reason`，标签可重开。

## 8. 测试与验证

- **Rust 单测**（`localterm/mod.rs`）：默认 shell 解析顺序、args 空白切分、env 注入时 `TERM` / `COLORTERM` 不可覆盖、cwd 校验分支；帧编解码复用 `ssh/frame.rs` 既有单测。
- **集成测试**（`src-tauri/tests/`，不依赖 Docker）：Unix 下 spawn `/bin/sh`，写入 `echo RHOST_OK\n`，断言收到含 `RHOST_OK` 的 Data 帧；写入 `exit\n`，断言收到 `lost=false` 的 Exit 帧且池内会话被清理；Windows 下以 `cmd.exe /c echo RHOST_OK` 做对应冒烟（`#[cfg]` 隔离）。
- **前端**：`vue-tsc` 类型检查通过；`kind` 分流后 SSH 建连 / 重连 / 断开回归。
- **手工验证清单**：
  1. 空状态"本地终端"一键打开，zsh 提示符出现；同配置再开 2 个标签互不串流；
  2. 设置里分别把默认 shell 改为 zsh / bash / fish，新开本地会话生效；`localEnv` 注入生效（`echo $FOO`），启动命令自动执行；
  3. 设置里把 `localShell` 填成不存在的路径，一键打开仍能回退自动检测并正常进入 shell；
  4. vim 编辑文件 + 拖动窗口 resize + htop，画面无错位；中文与 emoji 显示正常；
  5. `find /usr` 大输出中 Ctrl+C 可中断，输出无截断；
  6. `exit` 后浮层显示退出码，点"重新连接"得到全新 shell；
  7. 关闭标签 / 退出应用后 `ps` 确认无残留子进程；
  8. 标签右键"另存为本地配置" → 主机列表出现该条目 → 重启应用后恢复正确；一键临时会话重启后不恢复（设计如此）；
  9. 新建连接弹窗中已无"本地"卡片，SSH / SFTP 建连流程无回归；
  10. Windows：PowerShell / CMD / WSL 三类型建连与 resize 手工过一遍。

## 9. 未决问题

- 本地 Shell → SFTP 本地栏 CWD 同步（OSC 6667 钩子注入 + 0x08 帧）是否纳入后续迭代，需评估对 zsh / bash / fish / PowerShell 的注入成本。
- 启动命令统一"写 PTY 字节"方案在 fish / PowerShell / WSL 下的兼容性待三端实测；若 PowerShell 存在首行吞字，再评估改为 `-NoExit -Command` 参数注入。
- 一键打开的临时会话不参与重启恢复（关闭应用即丢失标签），是否影响"下次打开还在"的预期，待体验反馈；如需保留，需让恢复校验识别内置 `LOCAL_HOST`。
- "另存为本地配置"只放在标签右键菜单是否足够被发现，是否需要主机列表"+"或设置页另加入口，待 UI 评审。
- 另存为产生的本地配置在主机列表与远端主机混排，是否需要独立分组或图标区分，待 UI 评审。
- Windows 上 WSL 会话的 cwd 映射（`\\wsl$` 路径）首版不处理，是否支持待用户反馈。
