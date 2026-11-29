import { reactive, ref } from 'vue'
import { onConfigLoad, persistSectionNow } from './appConfig'
import { applyAccent, applyTheme } from '../styles/theme'

/** 设置弹窗显隐（模块级单例，同 showNewConn 模式） */
export const showSettings = ref(false)

/** 请求设置弹窗打开后定位到的分区（如 'security'）；弹窗消费后自行清空 */
export const pendingSettingsSection = ref<string | null>(null)

/** 打开设置面板并定位到指定分区（如 toast 引导场景） */
export function openSettingsSection(section: string) {
  pendingSettingsSection.value = section
  showSettings.value = true
}

export interface EnvVar {
  key: string
  value: string
}

export interface AppSettings {
  /* ---- 外观 ---- */
  uiTheme: string
  accent: string
  /** 启动动画最短展示时长（ms，200~5000，消费侧夹取）；呼吸动画不受影响，重启生效 */
  splashDurationMs: number
  /** 启动动画背景：true 透明悬浮桌面（需 macOSPrivateApi）/ false 深色底 + LOGO；重启生效 */
  splashTransparent: boolean
  /* ---- 字体 ---- */
  fontFamily: string
  fontSize: number
  /** 行高百分比（100~200），消费侧 /100 转倍数 */
  lineHeight: number
  /** 字重，持久化为字符串（'300'/'400'/'500'/'700'），消费侧 Number() 转换 */
  fontWeight: string
  /* ---- 终端 ---- */
  /** 登录后为无颜色的远端 shell 注入彩色提示符（PS1 由远端生成，透传不变） */
  colorPrompt: boolean
  /** 连接成功后采集服务器状态绘制 Rhost MOTD；开启同时抑制 sshd 原生 MOTD/Last login */
  motd: boolean
  /** 启用自定义 MOTD LOGO：开启用 motdLogo 文本替换内置 LOGO，关闭显示内置（内容保留） */
  motdLogoOn: boolean
  /** 自定义 MOTD ASCII LOGO（多行文本）；仅 motdLogoOn 开启时生效 */
  motdLogo: string
  scrollback: number
  /** 历史命令面板每会话保留的最大条数（10~500，消费侧夹取）；内存态，关闭会话即清空 */
  commandHistoryLimit: number
  trimOnCopy: boolean
  pasteGuard: boolean
  rightClick: string
  /** 终端光标样式：block 方块 / bar 竖线 / underline 下划线 */
  cursorStyle: string
  /** 终端光标空闲 1 秒后闪烁 */
  cursorBlink: boolean
  /** 网络异常断开时自动重连（远端主动 exit、手动断开不触发；退避 1s 起指数增长，封顶 30s） */
  autoReconnect: boolean
  /** 自动重连最大尝试次数，0 表示不限次数 */
  autoReconnectMaxAttempts: number
  env: EnvVar[]
  /* ---- 本地终端（仅对新打开的本地会话生效，已打开会话不变） ---- */
  /** 默认 shell 路径：空 = 按平台自动检测 */
  localShell: string
  /** 启动参数：按空白切分，空 = 无参数 */
  localArgs: string
  /** 工作目录：空 = 用户主目录 */
  localCwd: string
  /** 环境变量：每行一条 KEY=VALUE */
  localEnv: string
  /** 启动命令：进入后自动执行，空 = 不执行 */
  localCommand: string
  /* ---- 快捷键 ---- */
  'key.newTab': string
  'key.closeTab': string
  'key.splitV': string
  'key.splitH': string
  'key.clear': string
  'key.palette': string
  'key.find': string
  'key.settings': string
  /* ---- 高级 ---- */
  gpuAccel: boolean
  /* ---- 监控 ---- */
  /** 工具内存采集间隔（秒），驱动底部状态栏内存指标轮询 */
  memInterval: number
  /** 远端主机动态指标（CPU/内存/网络/磁盘/进程/GPU）采集间隔（秒），1~10，后端再夹取 */
  metricsInterval: number
  /** 工作台不可见（回首页/窗口最小化）时暂停内存采集 */
  memPauseHidden: boolean
  /** 内存告警阈值（MB）：主进程 RSS 持续超过该值时状态栏告警 */
  memAlertMb: number
  /* ---- 安全（应用锁 / 会话锁；密码哈希存后端独立 lock.json，不在配置文件中） ---- */
  /** 应用锁总开关；置 true 前必须已设置应用锁密码。关闭仅停用锁屏，不清除密码 */
  appLockEnabled: boolean
  /** 无操作自动锁屏秒数，取值必须 ∈ APP_LOCK_IDLE_OPTIONS；0 = 关闭 */
  appLockIdleSec: number
  /** 窗口失焦即锁屏 */
  appLockLockOnBlur: boolean
  /* ---- AI 助手 ---- */
  /** AI 功能总开关：关闭后右侧栏隐藏 AI 入口 */
  aiEnabled: boolean
  /** 模型服务商预设：custom 自定义 / openai / deepseek / ollama（仅快捷填充 aiBaseUrl，不锁定） */
  aiProvider: string
  /** 模型服务地址（OpenAI 兼容 API） */
  aiBaseUrl: string
  /** API 密钥（仅保存时一次性使用，真实值存于系统钥匙串；此处常态为空，留空表示不修改） */
  aiApiKey: string
  /** 模型名称 */
  aiModel: string
  /** 启用技能注入（app_config_dir/ai/skills/ 目录下的 .md 文件） */
  aiSkillsEnabled: boolean
  /** 技能禁用名单：fileName 数组，命中即不注入（默认 [] 全部启用） */
  aiSkillsDisabled: string[]
  /** 启用规则注入（app_config_dir/ai/rules/ 目录下的 .md 文件） */
  aiRulesEnabled: boolean
  /** 规则禁用名单：fileName 数组，命中即不注入（默认 [] 全部启用） */
  aiRulesDisabled: string[]
  /** 启用跨会话记忆 */
  aiMemoryEnabled: boolean
  /** 记忆条数上限，超出后淘汰最旧记录 */
  aiMemoryLimit: number
  /** 允许多行命令直接执行：关闭时含多行的命令仅可插入终端人工编辑（M2） */
  aiMultilineExec: boolean
  /** 直接执行确认模式：always 每次确认 / risky 高危命令确认（默认）/ never 不确认（M2） */
  aiExecConfirmMode: 'always' | 'risky' | 'never'
  /** 自定义高危命令关键词：一行一条，直接执行的命令包含即视为高危，纯子串匹配（M2） */
  aiRiskKeywords: string
  /** 执行结果自动回传：开启后，AI 提案命令执行完成时捕获终端输出作为 tool 结果
   *  回传模型，实现自主多步执行；关闭时保持零回传（M2.1 隐私边界） */
  aiAutoReturnOutput: boolean
  /* ---- SFTP 文件传输 ---- */
  /** 传输分块大小（KB）：上传/下载单次读写长度，越大吞吐越高、进度粒度越粗 */
  sftpChunkKb: number
  /** 断点续传：同名文件未传完时从已有偏移续传；关闭后一律全量重传 */
  sftpResume: boolean
  /** 断点校验方式：size 文件大小 / sizeMtime 大小+mtime / sha256 哈希
   *  （半成品为同目录 .filepart，其 mtime 是写入时间，sizeMtime 实际退化为 size） */
  sftpResumeCheck: string
  /** 目标同名文件已存在时的处理：overwrite 直接覆盖 / skip 跳过 /
   *  newer 仅当源文件更新时覆盖 / ask 每次询问 */
  sftpOverwritePolicy: string
  /** 保留文件元数据：传输时同步修改时间与权限属性（逻辑待实现） */
  sftpPreserveMeta: boolean
  /** 全局最大并发传输任务数（跨所有主机） */
  sftpGlobalConcurrency: number
  /** 单主机最大并发传输任务数（受单 SFTP 通道约束，建议保持 1） */
  sftpHostConcurrency: number
  /** 全局带宽限速 KB/s，0 不限速 */
  sftpGlobalRateKb: number
  /** 单任务带宽限速 KB/s，0 不限速 */
  sftpTaskRateKb: number
  /* ---- 日志 ---- */
  /** 日志采集：关闭后不再采集和显示日志 */
  logCollect: boolean
  /** 日志级别：低于该级别的日志不会被采集（debug/info/warn/error） */
  logLevel: string
  /** 内存中保留的日志行数上限，超出后丢弃最旧的行 */
  logMaxLines: number
  /** 持久化到磁盘：关闭后日志仅存在于内存，退出即丢失 */
  logPersist: boolean
  /** 日志存储路径：会话日志文件的存放目录 */
  logStoragePath: string
  /** 日志文件名模板：${date} 为按切割策略格式化的日期，如 rhost_app_20260102.log */
  logNaming: string
  /** 日志切割策略：daily 按天 / weekly 按周 / monthly 按月 / none 不切割 */
  logRotate: string
  /** 保留的日志文件数上限，超出后删除最旧的文件；0 表示不限制 */
  logMaxFiles: number
  /** 日志文件保留天数，超过后按时间清理旧文件 */
  logRetentionDays: number
  /** SFTP 子通道空闲超时秒数，超时自动关闭（SSH 终端不受影响），0 不自动关闭 */
  sftpIdleTimeoutSec: number
  /** 传输完成后对整文件做 SHA256 完整性校验 */
  sftpVerifyHash: boolean
  /** 上传黑名单 glob，一行一条，命中则跳过不创建任务 */
  sftpBlacklist: string
  /** 文件树显示以 . 开头的隐藏文件（本地/远端两侧均生效） */
  sftpShowHidden: boolean
  /* ---- 端口转发（tunnel；引擎见 src-tauri/src/ssh/tunnel.rs，store 见 stores/tunnels.ts） ---- */
  /** SSH 连接建立后自动启用该主机已保存的端口转发规则 */
  tunnelAutoStart: boolean
  /** 本地监听端口被占用时的处理：stop 终止规则 / skip 跳过规则 / next 顺延端口 */
  tunnelPortConflict: string
  /** 转发通道建立失败时的自动重试次数，0 不重试 */
  tunnelRetryCount: number
  /** 转发通道中断后自动重建 */
  tunnelReconnect: boolean
  /** 通道保活间隔（秒）——TODO 未消费：主连接 RTT 心跳（30s 周期）已覆盖 NAT 保活作用 */
  tunnelKeepaliveSec: number
  /** 通道空闲自动断开（秒），0 不断开 */
  tunnelIdleTimeoutSec: number
  /** 动态转发（SOCKS）域名解析位置：local 本地 / remote 远端 */
  tunnelDnsResolve: string
  /* ---- 关于 ---- */
  autoUpdate: boolean
  updateChannel: string
}

export const DEFAULT_SETTINGS: AppSettings = {
  uiTheme: 'dark',
  accent: '#3ddc84',
  splashDurationMs: 400,
  splashTransparent: true,

  fontFamily: 'JetBrains Mono',
  fontSize: 13,
  lineHeight: 145,
  fontWeight: '400',

  colorPrompt: true,
  motd: true,
  motdLogoOn: false,
  motdLogo: '',
  scrollback: 10000,
  commandHistoryLimit: 50,
  trimOnCopy: true,
  pasteGuard: false,
  rightClick: 'menu',
  cursorStyle: 'bar',
  cursorBlink: true,
  autoReconnect: true,
  autoReconnectMaxAttempts: 5,
  env: [
    { key: 'EDITOR', value: 'nvim' },
    { key: 'LANG', value: 'zh_CN.UTF-8' },
  ],

  localShell: '',
  localArgs: '',
  localCwd: '',
  localEnv: '',
  localCommand: '',

  'key.newTab': '⌘+T',
  'key.closeTab': '⌘+W',
  'key.splitV': '⌘+D',
  'key.splitH': '⌘+E',
  'key.clear': '⌘+L',
  'key.palette': '⌘+K',
  'key.find': '⌘+F',
  'key.settings': '⌘+,',

  gpuAccel: true,

  memInterval: 2,
  metricsInterval: 3,
  memPauseHidden: true,
  memAlertMb: 300,

  appLockEnabled: false,
  appLockIdleSec: 300,
  appLockLockOnBlur: false,

  aiEnabled: true,
  aiProvider: 'custom',
  aiBaseUrl: '',
  aiApiKey: '',
  aiModel: '',
  aiSkillsEnabled: true,
  aiSkillsDisabled: [],
  aiRulesEnabled: true,
  aiRulesDisabled: [],
  aiMemoryEnabled: true,
  aiMemoryLimit: 100,
  aiMultilineExec: false,
  aiExecConfirmMode: 'risky',
  aiRiskKeywords: '',
  aiAutoReturnOutput: false,

  sftpChunkKb: 64,
  sftpResume: true,
  sftpResumeCheck: 'size',
  sftpOverwritePolicy: 'overwrite',
  sftpPreserveMeta: false,
  sftpGlobalConcurrency: 3,
  sftpHostConcurrency: 1,
  sftpGlobalRateKb: 0,
  sftpTaskRateKb: 0,

  logCollect: true,
  logLevel: 'info',
  logMaxLines: 5000,
  logPersist: true,
  logStoragePath: '',
  logNaming: 'rhost_app_${date}.log',
  logRotate: 'daily',
  logMaxFiles: 100,
  logRetentionDays: 30,
  sftpIdleTimeoutSec: 300,
  sftpVerifyHash: false,
  sftpBlacklist: '.DS_Store\nThumbs.db',
  sftpShowHidden: false,

  tunnelAutoStart: false,
  tunnelPortConflict: 'stop',
  tunnelRetryCount: 3,
  tunnelReconnect: true,
  tunnelKeepaliveSec: 15,
  tunnelIdleTimeoutSec: 0,
  tunnelDnsResolve: 'local',

  autoUpdate: true,
  updateChannel: 'stable',
}

/* ---- 持久化：后端 app_config.json settings 节（唯一真相源，localStorage 已下线） ---- */

/** 闲置自动锁屏下拉档位（秒）；0 = 关闭。前后端消费侧均以此白名单为准 */
export const APP_LOCK_IDLE_OPTIONS = [0, 60, 180, 300, 600, 1800] as const

/** 非白名单值（手改配置 / 旧版本脏值）统一回退默认 300（5 分钟） */
export function normalizeAppLockIdleSec(v: unknown): number {
  return typeof v === 'number' && (APP_LOCK_IDLE_OPTIONS as readonly number[]).includes(v)
    ? v
    : 300
}

function cloneDefaults(): AppSettings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as AppSettings
}

/** 启动初始/后端不可用时为默认值；loadAppConfig 后由快照 hydrate 覆盖 */
export const savedSettings = reactive<AppSettings>(cloneDefaults())

/** 终端实际使用的渲染器（运行时状态，由 TerminalPane 初始化时设置） */
export const activeRenderer = ref<string>('')

/** settings 节（非 log* 键，后端 camelCase 原样）灌入内存态 */
function applySettingsSection(section: Record<string, unknown>) {
  Object.assign(savedSettings, section)
  // 锁参数强类型夹取：手改脏值回退默认，拒绝半启用状态
  savedSettings.appLockEnabled = section.appLockEnabled === true
  savedSettings.appLockIdleSec = normalizeAppLockIdleSec(section.appLockIdleSec)
  savedSettings.appLockLockOnBlur = section.appLockLockOnBlur === true
}

/** logs 节字段（磁盘 snake_case，与后端 LogsSection 序列化一致）→ savedSettings 的 log* 字段；
 *  类型一致才采纳，拒绝手改脏值。注意不要按 LogConfigPayload 的 camelCase 读——
 *  快照透传的是落盘形态（snake_case），曾因此导致 storagePath/maxLines 等多词字段回填丢失 */
function applyLogsSection(logs: Record<string, unknown>) {
  const mapping: Array<[string, keyof AppSettings]> = [
    ['collect', 'logCollect'],
    ['level', 'logLevel'],
    ['max_lines', 'logMaxLines'],
    ['persist', 'logPersist'],
    ['storage_path', 'logStoragePath'],
    ['rotate', 'logRotate'],
    ['max_files', 'logMaxFiles'],
    ['retention_days', 'logRetentionDays'],
  ]
  for (const [from, to] of mapping) {
    const v = logs[from]
    if (v !== undefined && v !== null && typeof v === typeof savedSettings[to]) {
      // log* 字段仅 string/boolean/number 三类，typeof 窄化后赋值安全
      ;(savedSettings as Record<string, unknown>)[to] = v
    }
  }
}

// 快照到达/导入刷新时 hydrate（注册在模块顶层，import 即生效）
onConfigLoad(snap => {
  applySettingsSection(snap.settings)
  applyLogsSection(snap.logs)
  applyTheme(savedSettings.uiTheme)
  applyAccent(savedSettings.accent)
})

/**
 * 写穿设置：log* 键由调用方经 syncLogConfig（set_log_config）通道处理，
 * 本函数只写 settings 节；schema 校验失败后端拒绝且零写入。
 */
export function persistSettings() {
  const all = JSON.parse(JSON.stringify(savedSettings)) as Record<string, unknown>
  // log* 属 logs 节，绝不写入 settings（后端 SettingsSection 亦无这些字段）
  for (const k of Object.keys(all)) {
    if (k.startsWith('log')) delete all[k]
  }
  persistSectionNow('settings', all).catch(e => console.error('设置写穿失败:', e))
}

/** 强调色与主题在启动时立即应用；配置快照到达后由 onConfigLoad 再次覆盖 */
applyTheme(savedSettings.uiTheme)
applyAccent(savedSettings.accent)

export function saveSettings(draft: AppSettings) {
  const next = JSON.parse(JSON.stringify(draft)) as AppSettings
  Object.assign(savedSettings, next)
  persistSettings()
  applyTheme(savedSettings.uiTheme)
  applyAccent(savedSettings.accent)
}

/** 等宽字体回退链：首选字体未安装时逐级回退，最终落到系统通用等宽 */
const MONO_FALLBACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

/**
 * 设置中的字体名 → 可直接用于 CSS / xterm fontFamily 的字体栈。
 * 'monospace' 表示系统等宽（不前置具名字体）；其余值作为首选字体加引号，
 * 防止含空格/数字的字体名被解析成多个族名。设置面板预览与终端共用此函数。
 */
export function resolveTerminalFontFamily(name: string): string {
  return name === 'monospace' ? MONO_FALLBACK : `"${name}", ${MONO_FALLBACK}`
}
