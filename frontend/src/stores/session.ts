import { computed, reactive, ref, shallowRef, triggerRef, watch } from 'vue'
import { Channel, invoke } from '@tauri-apps/api/core'
import type { Host, LocalProfile } from '../types'
import { addHost, hosts } from './hosts'
import { savedSettings } from './settings'
import { clearSessionTunnels, handleTunnelFrame, restoreOnReconnect, startSavedOnConnect, tunnelSnapshots } from './tunnels'
import { isTauri } from '../lib/tauri'
import { getSnapshot, onConfigLoad, patchUiState } from './appConfig'
import { promptPassword } from '../composables/usePasswordPrompt'
import { confirmHostKey, parseHostKeyError } from '../composables/useHostKeyPrompt'
import { toast } from '../composables/useToast'
import { appLocked } from './appLock'
import { recordTerminalInput, clearCommandHistory } from './commandHistory'

export type SessionState = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline'
export type AppView = 'home' | 'workbench'

/** 会话类型：本地 PTY 与远程 SSH 在连接、重连与周边面板上分流 */
export type SessionKind = 'ssh' | 'local'

export interface Session {
  /** 前端本地会话 id（uuid，非主机 id；同一主机复用同一会话） */
  id: string
  host: Host
  /** 连接类型，由 host.connType 派生（缺省 ssh） */
  kind: SessionKind
  state: SessionState
  startedAt: number
  /** 后端 SSH 会话 id（connect_ssh 返回的 uuid）；未连接/已断开为 undefined */
  backendId?: string
  /** 断线/失败原因（仅离线/重连浮层展示，绝不写入终端缓冲以保留断线前画面）；在线为 '' */
  disconnectReason: string
  /** 下次自动重连尝试的 epoch 毫秒（浮层倒计时用）；无等待为 null */
  retryAt: number | null
  /** 建连成功序号：每次成功自增，TerminalPane 监听后 term.reset() 清空旧画面，
   *  让全新 PTY 从干净 shell 提示符开始 */
  resetSeq: number
  /** 标签自定义别名；空字符串表示无别名，UI 回落展示 host.id */
  alias: string
}

export const appView = ref<AppView>('home')
export const sessions = ref<Session[]>([])
export const activeSessionId = ref<string | null>(null)

export const activeSession = computed(
  () => sessions.value.find(s => s.id === activeSessionId.value) ?? null,
)
export const activeHost = computed(() => activeSession.value?.host ?? null)
export const connected = computed(() => activeSession.value?.state === 'online')

/* ---- Dock / 面板 UI 状态 ---- */
export const sidebarVisible = ref(true)
/** 左侧面板当前页签（主机列表 / 命令片段互斥，与右侧面板互不影响） */
export const leftPanelTab = ref<'hosts' | 'snippets'>('hosts')

/** Dock 展开高度（px）；折叠态下该值保留，展开时无缝恢复 */
export const dockHeight = ref(286)
export const DOCK_DEFAULT_HEIGHT = 286

/* ---- 工作区布局持久化：app_config.json ui_state 节（全局使用习惯，不绑会话） ---- */

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const bool = (v: unknown, dflt: boolean) => (typeof v === 'boolean' ? v : dflt)

/** 右侧面板显隐（全局共享：首页折叠→工作台也折叠）；false 时仅常驻右侧图标栏 */
export const rightPanelVisible = ref(false)
/** 右侧面板当前页签（监控 / AI 助手 / 历史命令，均为当前会话 scope） */
export const rightPanelTab = ref<'monitor' | 'ai' | 'history'>('monitor')
/** 右侧面板宽度（px）；拖拽左缘调整，普通模式夹取 280~动态上限 */
export const rightPanelWidth = ref(320)
/** 右侧面板专注模式：占满主区（隐藏中央内容），用于沉浸式 AI 对话 */
export const rightPanelMaximized = ref(false)
export const dockCollapsed = ref(false)
export const dockVisible = ref(true)
/** Dock 当前激活页签 */
export const dockTab = ref<'sftp' | 'log' | 'tunnel'>('sftp')

/** SFTP 双栏左侧（本地）宽度占比；夹取 0.2~0.8 */
export const sftpLocalRatio = ref(0.5)

/** SFTP 传输队列展开高度（px）；折叠态下保留，展开无缝恢复 */
export const sftpQueueHeight = ref(180)
/** SFTP 传输队列折叠状态；初始折叠，用户调整后跨重启保留 */
export const sftpQueueCollapsed = ref(true)

/** hydrate 当次的批量赋值不回写（watch flush sync 同步拦截） */
let layoutHydrated = false

onConfigLoad(snap => {
  const ui = snap.uiState
  layoutHydrated = false
  const savedDockH = num(ui.dockHeight)
  if (savedDockH !== null) dockHeight.value = savedDockH // 视口级 clamp 由 DockPanel 挂载时完成
  // 旧字段 inspectorVisible 一次性映射为 rightPanelVisible（兼容老配置，下次落盘即清除）
  const rpVisible = ui.rightPanelVisible !== undefined ? ui.rightPanelVisible : ui.inspectorVisible
  rightPanelVisible.value = bool(rpVisible, false)
  rightPanelTab.value =
    ui.rightPanelTab === 'ai' || ui.rightPanelTab === 'monitor' || ui.rightPanelTab === 'history'
      ? ui.rightPanelTab
      : 'monitor'
  leftPanelTab.value = ui.leftPanelTab === 'snippets' || ui.leftPanelTab === 'hosts' ? ui.leftPanelTab : 'hosts'
  const savedRpWidth = num(ui.rightPanelWidth)
  rightPanelWidth.value = savedRpWidth !== null ? Math.min(800, Math.max(280, savedRpWidth)) : 320
  rightPanelMaximized.value = bool(ui.rightPanelMaximized, false)
  dockCollapsed.value = bool(ui.dockCollapsed, false)
  dockVisible.value = bool(ui.dockVisible, true)
  dockTab.value = ui.dockTab === 'log' || ui.dockTab === 'sftp' || ui.dockTab === 'tunnel' ? ui.dockTab : 'sftp'
  const savedRatio = num(ui.sftpLocalRatio)
  sftpLocalRatio.value =
    savedRatio !== null ? Math.min(0.8, Math.max(0.2, savedRatio)) : 0.5
  // 队列高度只做异常值防呆夹取（28 为拖拽折叠残留值，展开时组件恢复默认）；
  // 视口级适配由 DockPanel 布局自然约束
  const savedQueueH = num(ui.sftpQueueHeight)
  sftpQueueHeight.value =
    savedQueueH !== null ? Math.min(720, Math.max(28, savedQueueH)) : 180
  sftpQueueCollapsed.value = bool(ui.sftpQueueCollapsed, true)
  layoutHydrated = true
})

/** 状态变化经 ui_state 合并写落盘（patchUiState 内部 300ms 防抖合并连续变更） */
watch(
  [rightPanelVisible, rightPanelTab, rightPanelWidth, rightPanelMaximized, dockVisible, dockCollapsed, dockTab, dockHeight, sftpLocalRatio,
   sftpQueueHeight, sftpQueueCollapsed, leftPanelTab],
  () => {
    if (!isTauri || !layoutHydrated) return
    patchUiState({
      rightPanelVisible: rightPanelVisible.value,
      rightPanelTab: rightPanelTab.value,
      leftPanelTab: leftPanelTab.value,
      rightPanelWidth: rightPanelWidth.value,
      rightPanelMaximized: rightPanelMaximized.value,
      dockVisible: dockVisible.value,
      dockCollapsed: dockCollapsed.value,
      dockTab: dockTab.value,
      dockHeight: dockHeight.value,
      sftpLocalRatio: sftpLocalRatio.value,
      sftpQueueHeight: sftpQueueHeight.value,
      sftpQueueCollapsed: sftpQueueCollapsed.value,
    })
  },
  { flush: 'sync' },
)

/** 打开底部面板（取消折叠并显示，可指定页签） */
export function openDock(tab?: 'sftp' | 'log' | 'tunnel') {
  dockCollapsed.value = false
  dockVisible.value = true
  if (tab) dockTab.value = tab
}

export function toggleDock() {
  dockVisible.value = !dockVisible.value
}

/** 关闭底部面板（隐藏，可通过顶部工具栏重新打开） */
export function closeDock() {
  dockVisible.value = false
}

/** TerminalPane 监听此计数触发重连 */
export const reconnectTick = ref(0)

/** DockPanel 监听此计数唤起日志搜索 */
export const searchTick = ref(0)

/* ============================================================
 * 二进制帧协议（与后端 ssh/frame.rs 对应）
 * 1 字节类型 + 4 字节大端长度 + payload
 * ============================================================ */
const FRAME_DATA = 0x01 // PTY 原始输出
const FRAME_EXIT = 0x02 // 会话结束（payload 为可选原因文本）
const FRAME_ERROR = 0x03 // 会话内部错误
const FRAME_MOTD = 0x04 // Rhost MOTD 指令数组（JSON，先于一切 PTY 数据到达）
const FRAME_HOST_INFO = 0x05 // 主机静态信息（JSON HostInfo，连接时一次，先于 PTY 数据）
const FRAME_METRICS = 0x06 // 主机动态指标（JSON Metrics，周期推送）
const FRAME_RTT = 0x07     // 链路 RTT（JSON {"ms": 23}，建连即测 + 30s 周期）
const FRAME_CWD = 0x08     // Shell 当前工作目录（绝对路径文本，PTY cd 后后端上报）
const FRAME_ALGO = 0x09    // SSH 协商算法（JSON AlgoInfo，建连时一次，先于 PTY 数据）
const FRAME_TUNNEL = 0x0A  // 端口转发状态（JSON {"tunnels":[TunnelStatus]}，跃迁即时推/计数流量 1s 节流）

/** Exit 帧 payload 解析结果：reason 为展示文本，lost=true 表示连接意外丢失（可自动重连） */
interface ExitInfo {
  reason: string
  lost: boolean
}

/** 解析 0x02 Exit 帧。新后端 payload 为 JSON {"reason","lost"}；
 *  兼容旧版纯文本协议：空文本（Eof/Close）视为连接丢失，非空文本（退出状态/信号）视为正常退出 */
function parseExit(payload: Uint8Array): ExitInfo {
  const text = textDecoder.decode(payload)
  if (text.startsWith('{')) {
    try {
      const o = JSON.parse(text) as { reason?: unknown; lost?: unknown }
      return {
        reason: typeof o.reason === 'string' ? o.reason : '',
        lost: o.lost === true,
      }
    } catch {
      // 损坏 JSON 按文本规则回退
    }
  }
  return { reason: text, lost: text === '' }
}

/** 主机静态信息（与后端 metrics::HostInfo 字段对应，snake_case 保紧凑） */
export interface HostInfoData {
  os: string
  distro: string
  kernel: string
  arch: string
  cpu_model: string
  cores: number
  timezone: string
  uptime: string
  iface: string
  ip: string
  procfs: boolean
}

/** 每会话静态主机信息（连接到达后存入，关闭会话时清理；断线保留最后一帧） */
const hostInfoMap = reactive(new Map<string, HostInfoData>())
export const activeHostInfo = computed<HostInfoData | null>(
  () => (activeSessionId.value && hostInfoMap.get(activeSessionId.value)) || null,
)

/** SSH 握手真实协商算法（与后端 Algo 帧 JSON 对应，snake_case） */
export interface AlgoInfoData {
  /** 服务器主机密钥算法标准名（如 ssh-ed25519） */
  host_key: string
  /** 对称加密算法标准名（如 aes256-gcm@openssh.com） */
  cipher: string
  /** PTY 终端类型（我方申请值，如 xterm-256color） */
  term: string
  /** 终端字符编码（xterm.js 恒为 UTF-8） */
  enc: string
}

/** 每会话协商算法（建连时一帧；独立 Map 存放，避免污染连接持久化字段） */
const algoMap = reactive(new Map<string, AlgoInfoData>())
export const activeAlgo = computed<AlgoInfoData | null>(
  () => (activeSessionId.value && algoMap.get(activeSessionId.value)) || null,
)

/** 活动会话当前终端尺寸（列×行，xterm fit 实时更新；未挂载终端为 null） */
export const activeTermSize = computed<{ cols: number; rows: number } | null>(
  () =>
    (activeSessionId.value && termSizeMap.get(activeSessionId.value)) || null,
)

/** CPU 动态值（与后端 CpuMetricsPayload 对应） */
export interface CpuMetricsData {
  /** 总体使用率 0~100 */
  util: number
  /** 1/5/15 分钟平均负载（运行队列长度，非百分比）；无法采集为 null */
  load: [number, number, number] | null
}

/** 内存与 Swap 动态值（字节，与后端 MemMetrics 对应） */
export interface MemMetricsData {
  total: number
  available: number
  used: number
  /** Swap 总量；为 0 表示主机无 swap，前端隐藏 Swap 区块 */
  swap_total: number
  swap_free: number
  swap_used: number
}

/** 网络动态值（与后端 NetMetricsPayload 对应；速率 bytes/s，计数为累计值） */
export interface NetMetricsData {
  /** 接收速率 bytes/s */
  rx_rate: number
  /** 发送速率 bytes/s */
  tx_rate: number
  /** 累计接收字节 */
  rx_bytes: number
  /** 累计发送字节 */
  tx_bytes: number
}

/** 单个挂载点磁盘用量（字节，与后端 DiskMetrics 对应） */
export interface DiskMetricsData {
  /** 挂载点 */
  mount: string
  /** 总容量 */
  total: number
  /** 已用 */
  used: number
  /** 可用 */
  available: number
  /** 使用率 0~100 */
  pct: number
}

/** 单个 Top 进程（与后端 ProcItemPayload 对应） */
export interface ProcMetricsData {
  pid: number
  /** 进程名 comm（已去括号） */
  name: string
  /** 区间 CPU 占用 %（单核封顶 100，多核可超） */
  cpu: number
  /** 常驻内存字节（RSS） */
  rss: number
}

/** 进程区：全量进程数 + CPU Top 5 */
export interface ProcsMetricsData {
  /** 主机当前进程总数 */
  total: number
  top: ProcMetricsData[]
}

/** 主机动态指标（0x06 帧；cpu.util/load + mem/swap + net + disks + procs + gpus） */
export interface MetricsData {
  /** 后端采集序号，从 1 递增 */
  seq: number
  cpu: CpuMetricsData
  mem: MemMetricsData
  net: NetMetricsData
  /** 真实挂载点磁盘用量（后端低频夹带，非夹带轮沿用上一次结果） */
  disks: DiskMetricsData[]
  /** 进程总数与 CPU Top 5 */
  procs: ProcsMetricsData
  /** GPU 卡列表（无 GPU 主机为空数组，侧栏区块隐藏） */
  gpus: GpuMetricsData[]
}

/** 每会话最新一帧动态指标。shallowRef：每帧整体替换 value 字段，
 *  Map 按前端会话 id 隔离；关闭会话时清理，断线保留最后一帧 */
const metricsMap = shallowRef(new Map<string, MetricsData>())
/** 每会话 Shell 当前工作目录（由 0x08 帧推送，SFTP 面板据此同步） */
const sftpCwdMap = shallowRef(new Map<string, string>())
export const activeMetrics = computed<MetricsData | null>(
  () => (activeSessionId.value && metricsMap.value.get(activeSessionId.value)) || null,
)
/** 活动会话的 Shell CWD（由 0x08 帧驱动），SFTP 面板 watch 它实现 Shell→SFTP 同步 */
export const activeSftpCwd = computed<string | null>(
  () => (activeSessionId.value && sftpCwdMap.value.get(activeSessionId.value)) || null,
)

/** sparkline 采样点数（与旧右侧栏网络曲线一致） */
const NET_SPARK_LEN = 28
/** 每会话网络速率历史（bytes/s），随 0x06 帧推进；关闭会话时清理，断线冻结在最后画面 */
const netHistMap = shallowRef(new Map<string, { up: number[]; down: number[] }>())
const EMPTY_NET_HIST = {
  up: new Array(NET_SPARK_LEN).fill(0) as number[],
  down: new Array(NET_SPARK_LEN).fill(0) as number[],
}
export const activeNetHist = computed<{ up: number[]; down: number[] }>(() => {
  const id = activeSessionId.value
  return (id && netHistMap.value.get(id)) || EMPTY_NET_HIST
})

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/* ============================================================
 * MOTD 前端渲染：后端只下发结构化指令 [{t,text,cls}]，
 * 配色取 xterm 主题同色值（与 TerminalPane 主题一致）。
 * 反引号 `...` 段切换链接高亮色，反引号本身不显示。
 * ============================================================ */
interface TermCmd {
  t: string
  text?: string
  cls?: string
}
/** cls → ANSI SGR 前景色（truecolor，对齐 TerminalPane 主题） */
const MOTD_SGR: Record<string, string> = {
  brand: '38;2;57;197;207', // #39c5cf cyan
  green: '38;2;63;185;80', // #3fb950
  warn: '38;2;210;153;34', // #d29922
  err: '38;2;248;81;73', // #f85149
  cmd: '38;2;230;237;243', // #e6edf3
  white: '38;2;230;237;243',
  author: '1;38;2;242;193;78', // #f2c14e 金色 + 加粗，重点标识作者行
}
const MOTD_SGR_DIM = '38;2;110;118;129' // #6e7681
const MOTD_SGR_LINK = '38;2;79;214;224' // #4fd6e0

/** 把 Motd 帧 payload 渲染为带 ANSI 配色的终端字节（首尾各留一空行） */
function renderMotd(payload: Uint8Array): Uint8Array {
  let cmds: TermCmd[]
  try {
    cmds = JSON.parse(textDecoder.decode(payload)) as TermCmd[]
  } catch {
    return new Uint8Array(0)
  }
  if (!Array.isArray(cmds)) return new Uint8Array(0)

  let out = '\r\n'
  for (const cmd of cmds) {
    if (cmd.t !== 'print') continue
    const sgr = MOTD_SGR[cmd.cls ?? ''] ?? MOTD_SGR_DIM
    out += `\x1b[${sgr}m`
    const segs = (cmd.text ?? '').split('`')
    segs.forEach((seg, i) => {
      if (i % 2 === 1) {
        out += `\x1b[${MOTD_SGR_LINK}m${seg}\x1b[${sgr}m`
      } else {
        out += seg
      }
    })
    out += '\x1b[0m\r\n'
  }
  out += '\r\n'
  return textEncoder.encode(out)
}

/** 终端写入回调：TerminalPane 为每个会话注册，数据最终进 xterm.write */
type TermSink = (data: Uint8Array) => void
const termSinks = new Map<string, TermSink>()
/** sink 注册前到达的帧先排队，注册后补发（避免丢掉连接初期的欢迎输出） */
const pendingFrames = new Map<string, Uint8Array[]>()
/** 每个会话的 PTY 尺寸（重连时复用） */
const termSizes = new Map<string, { cols: number; rows: number }>()
/** 同上的响应式副本：供状态栏实时显示当前终端列×行（xterm fit 即更新） */
const termSizeMap = reactive(new Map<string, { cols: number; rows: number }>())

function deliver(id: string, payload: Uint8Array) {
  const sink = termSinks.get(id)
  if (sink) {
    sink(payload)
    return
  }
  const q = pendingFrames.get(id) ?? []
  q.push(payload)
  pendingFrames.set(id, q)
}

/** Tauri Channel 收到的 Vec<u8> 可能表现为 number[] / ArrayBuffer / Uint8Array，统一转换 */
function toU8(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return new Uint8Array(raw as number[])
}

/** 解析一帧并分发：DATA → xterm；EXIT/ERROR → 状态流转 + 终端提示 */
function handleFrame(id: string, frame: Uint8Array) {
  if (frame.length < 5) return
  const type = frame[0]!
  const len = ((frame[1]! << 24) | (frame[2]! << 16) | (frame[3]! << 8) | frame[4]!) >>> 0
  const payload = frame.subarray(5, Math.min(5 + len, frame.length))

  if (type === FRAME_DATA) {
    deliver(id, payload)
    return
  }
  if (type === FRAME_MOTD) {
    // MOTD 首帧：本地渲染后写入终端（此时 PTY 数据尚未到达，严格先于 PS1）
    const bytes = renderMotd(payload)
    if (bytes.length) deliver(id, bytes)
    return
  }
  if (type === FRAME_HOST_INFO) {
    // 主机静态信息：存入按会话隔离的 map，供右侧栏 Inspector 读取
    try {
      const info = JSON.parse(textDecoder.decode(payload)) as HostInfoData
      hostInfoMap.set(id, info)
    } catch {
      // 单帧解析失败不影响终端主流程
    }
    return
  }
  if (type === FRAME_ALGO) {
    // 协商算法：状态栏显示真实主机密钥/加密/终端类型/编码
    try {
      const a = JSON.parse(textDecoder.decode(payload)) as AlgoInfoData
      algoMap.set(id, a)
    } catch {
      // 单帧解析失败不影响终端主流程
    }
    return
  }
  if (type === FRAME_METRICS) {
    // 动态指标：按会话隔离存入最新一帧（CPU/内存/网络/...）
    try {
      const m = JSON.parse(textDecoder.decode(payload)) as MetricsData
      metricsMap.value.set(id, m)
      triggerRef(metricsMap)
      // 同步推进该会话的网络速率 sparkline（bytes/s；旧后端无 net 字段时跳过）
      if (m.net) {
        let hist = netHistMap.value.get(id)
        if (!hist) {
          hist = {
            up: new Array(NET_SPARK_LEN).fill(0),
            down: new Array(NET_SPARK_LEN).fill(0),
          }
          netHistMap.value.set(id, hist)
        }
        hist.up.push(m.net.tx_rate)
        hist.up.shift()
        hist.down.push(m.net.rx_rate)
        hist.down.shift()
        triggerRef(netHistMap)
      }
    } catch {
      // 单帧解析失败不影响终端主流程
    }
    return
  }
  if (type === FRAME_RTT) {
    // 链路 RTT：直写 host.lat 运行时字段。不走 updateHost——lat 不入持久化，
    // 避免 30s 周期触发一次 save_connection 写盘；s.host 是 hosts 数组项引用，
    // 改属性即响应式生效（状态栏/Inspector 消费同一字段）
    try {
      const { ms } = JSON.parse(textDecoder.decode(payload)) as { ms: number }
      const s = sessions.value.find(x => x.id === id)
      if (s && typeof ms === 'number') s.host.lat = Math.round(ms)
    } catch {
      // 单帧解析失败不影响终端主流程
    }
    return
  }
  if (type === FRAME_CWD) {
    // Shell CWD 变更：存入按会话隔离的 map，SFTP 面板 watch activeSftpCwd 后同步目录
    const path = textDecoder.decode(payload)
    if (path) {
      sftpCwdMap.value.set(id, path)
      triggerRef(sftpCwdMap)
    }
    return
  }
  if (type === FRAME_TUNNEL) {
    // 端口转发状态快照：tunnels store 内先校正期望集再整帧替换
    handleTunnelFrame(id, payload)
    return
  }
  if (type === FRAME_EXIT) {
    const s = sessions.value.find(x => x.id === id)
    // 断线即销毁后端会话：触发 cancel 令牌，隧道监听任务退出释放本地端口、
    // 后台任务收尾。不销毁则旧监听永久占用端口（重连后 startTunnel 一直报
    // 端口被占用，只能重启应用）。重复断开幂等（后端 remove 不存在视为成功）。
    const deadId = s?.backendId
    if (deadId && isTauri) {
      void invoke('disconnect_session', { sessionId: deadId }).catch(() => {})
    }
    if (s) s.backendId = undefined
    // 重连途中旧会话的 EXIT：静默收尾，不写关闭提示、不覆盖 reconnecting 状态
    if (s?.state === 'reconnecting') return
    // 用户手动断开后在途残留的 EXIT：忽略，避免重复提示与误触发自动重连
    if (manualClosed.has(id)) return
    const { reason, lost } = parseExit(payload)
    // 不向终端写任何字节：保留断线瞬间的屏幕快照（含 Vim alt buffer 画面），
    // 断线信息只进浮层字段
    if (s) s.retryAt = null
    setSessionState(id, 'offline')
    if (s) {
      s.disconnectReason = lost
        ? '连接已中断（远端无响应）'
        : (reason || '远端会话已结束')
    }
    // 断线时清理隧道快照（保留期望集供重连恢复），让用户看到状态变化
    tunnelSnapshots.value.delete(id)
    triggerRef(tunnelSnapshots)
    // 仅连接意外丢失（无远端退出状态）时自动重连；用户主动 exit 不重连
    if (lost) scheduleAutoReconnect(id)
    return
  }
  if (type === FRAME_ERROR) {
    const msg = textDecoder.decode(payload)
    setSessionState(id, 'offline')
    const s = sessions.value.find(x => x.id === id)
    // 同 EXIT 分支：销毁后端会话释放隧道监听端口与后台任务，并置空 backendId
    // （原实现未置空，后续 write/resize 会打到死会话）
    const deadId = s?.backendId
    if (deadId && isTauri) {
      void invoke('disconnect_session', { sessionId: deadId }).catch(() => {})
    }
    if (s) {
      s.backendId = undefined
      s.retryAt = null
      s.disconnectReason = `连接错误：${msg}`
    }
    // 断线时清理隧道快照（保留期望集供重连恢复），让用户看到状态变化
    tunnelSnapshots.value.delete(id)
    triggerRef(tunnelSnapshots)
    if (!manualClosed.has(id)) scheduleAutoReconnect(id)
  }
}

/** 解析登录密码：优先从系统钥匙串读取，缺失时弹专用密码框询问，
 *  用户输入后回写钥匙串（下次免询问）。Tauri 下 window.prompt 不可用。 */
async function resolvePassword(host: Host): Promise<string> {
  // 本次会话内已缓存的密码直接用（避免重连反复查钥匙串）
  if (host.password) return host.password

  // Tauri 环境：尝试从系统钥匙串读取
  if (isTauri) {
    try {
      const stored = await invoke<string | null>('get_connection_password', { id: host.id })
      if (stored) {
        host.password = stored
        return stored
      }
    } catch (e) {
      console.warn('get_connection_password 失败，回退到弹框询问:', e)
    }
  }

  // 钥匙串无密码 → 弹框询问
  const pw = await promptPassword(`输入 ${host.user}@${host.ip} 的登录密码：`)
  if (pw != null && pw !== '') {
    host.password = pw
    // 回写钥匙串，下次连接免询问
    if (isTauri) {
      invoke('save_connection_password', { id: host.id, password: pw }).catch(e =>
        console.error('save_connection_password 失败:', e),
      )
    }
  }
  return pw ?? ''
}

/**
 * 彩色提示符初始化（完全符合透传架构，前端零参与）。
 *
 * 后端经独立 exec 通道把脚本静默写入远端 /tmp 唯一临时文件，PTY 开启后
 * 立即经写队列注入 source 命令（tty 缓冲暂存，shell 就绪即执行）；
 * 初始化期间的 PTY 输出被后端 hold 住，直到脚本末尾输出不可见 OSC marker
 * 才放行——回显行、ANSI 清行、着色 PS1 在同一渲染帧到达 xterm，
 * 用户看到的第一个画面就是最终态，无任何闪烁/切换。
 * /tmp 不可写或 3s 未见 marker 时后端自动降级为直通。
 *
 * - 提示符仍完全由远端 shell 的 PS1/PROMPT 生成，Rhost 不构造、不拼接、不解析输出流；
 * - 远端已有彩色提示符（oh-my-zsh、p10k 等）时脚本自动跳过，不覆盖用户配置；
 * - 行首空格配合常见 HISTCONTROL=ignorespace 配置使其不进 bash 历史；
 * - fish 非 POSIX 语法不兼容（会显示一行错误），可在全局设置关闭彩色提示符。
 */
interface ConnectResult {
  sessionId: string
}

/**
 * 建立后端 SSH 连接：创建独立 Channel，invoke connect_ssh，帧流进 xterm。
 *
 * 主机密钥 TOFU 两阶段确认（hostkey-verification-design.md §6.6）：
 * 首连后端返回 HOSTKEY_UNKNOWN/HOSTKEY_MISMATCH 前缀错误 → 弹窗确认 →
 * 以 trustHostKey=true + 用户确认的指纹重试一次（trustFp 只在本重试传）；
 * 「仅本次连接」不写 known_hosts（trustPersist=false），下次连接重新确认。
 */
async function connectBackend(
  s: Session,
  cols: number,
  rows: number,
  trustHostKey = false,
  trustFp?: string,
  trustPersist = true,
) {
  // 本地 PTY 与 SSH 完全不同的建连路径：无密码、无主机密钥、无保活
  if (s.kind === 'local') {
    await connectLocal(s, cols, rows)
    return
  }
  if (!isTauri) {
    deliver(s.id, textEncoder.encode('\x1b[33m[dev] 浏览器模式无 Tauri 后端，无法建立 SSH 连接\x1b[0m\r\n'))
    setSessionState(s.id, 'offline')
    return
  }
  // 首次连接与重连（自动/手动）共用本函数：端口转发恢复策略按入口状态分流
  const wasReconnecting = s.state === 'reconnecting'
  setSessionState(s.id, s.state === 'reconnecting' ? 'reconnecting' : 'connecting')
  // 连接代次 +1：本次 invoke 在途期间若用户断开/再次重连，代次会失配
  const gen = (connectGen.get(s.id) ?? 0) + 1
  connectGen.set(s.id, gen)

  // 每会话独立 Channel：二进制帧直推，不经过 Emitter/JSON。
  // 代次门：旧连接的 Channel 不会被自动关闭，快速连续重连/取消后旧通道帧
  // 仍可能到达——非当前代次一律丢弃，防止两条 PTY 流混写同一终端、
  // 或孤儿输出污染断线快照
  const channel = new Channel<number[] | ArrayBuffer | Uint8Array>()
  channel.onmessage = raw => {
    if (gen !== connectGen.get(s.id)) return
    handleFrame(s.id, toU8(raw))
  }

  try {
    // 密钥认证：keyPath 存在时跳过密码询问，凭据由一键连接门禁阶段收集并暂存在 host 上
    const keyPath = s.host.keyPath
    const res = await invoke<ConnectResult>('connect_ssh', {
      payload: {
        host: s.host.ip,
        port: s.host.port,
        username: s.host.user,
        password: keyPath ? undefined : await resolvePassword(s.host),
        keyPath,
        passphrase: keyPath ? s.host.keyPassphrase : undefined,
        cols,
        rows,
        // 连接成功后由后端采集服务器状态并绘制 Rhost MOTD 欢迎面板；
        // 开启时后端同时走 exec 路径抑制 sshd 原生 MOTD/Last login
        motd: savedSettings.motd,
        // 自定义 MOTD ASCII LOGO：开关关闭（或文本为空）传空串，后端显示内置 LOGO
        motdLogo: savedSettings.motdLogoOn ? savedSettings.motdLogo : '',
        // 彩色提示符：后端在 PTY 开启后自动注入并 hold 初始化输出至脚本完成，
        // 前端首帧即着色 PS1 的最终画面，无需任何时序编排
        colorPrompt: savedSettings.colorPrompt,
        // 环境变量：随 init 脚本 export 注入远端 shell（绕过 sshd AcceptEnv 限制）
        env: savedSettings.env.map(e => [e.key, e.value]),
        // 传输层保活间隔（秒）：0 = 禁用，未配置走缺省 30s
        keepaliveSecs: s.host.keepalive ?? 30,
        // 主机密钥 TOFU 二阶段：重试时带用户确认的指纹（后端校验格式并比对本次握手）；
        // 仅本次连接 trustPersist=false，后端跳过 known_hosts 落盘
        trustHostKey,
        trustFingerprint: trustFp,
        trustHostKeyPersist: trustPersist,
      },
      channel,
    })
    // 代次失配：等待期间用户已断开或发起了更新的连接，本次结果作废。
    // 后端会话已建立但前端不再需要——主动断开这个孤儿，避免后台泄漏连接
    if (gen !== connectGen.get(s.id)) {
      void invoke('disconnect_session', { sessionId: res.sessionId }).catch(() => {})
      return
    }
    s.backendId = res.sessionId
    // 建连成功：清除自动重连计数与手动断开标记（首次连接时本就为空，幂等）
    reconnectAttemptMap.delete(s.id)
    manualClosed.delete(s.id)
    // 全新 PTY：丢弃旧连接残帧、清断线信息，并通知 TerminalPane reset 终端——
    // 断线前的屏幕快照（含 Vim alt buffer）在此刻才被清掉，进入干净 shell 提示符
    pendingFrames.delete(s.id)
    s.disconnectReason = ''
    s.retryAt = null
    s.resetSeq++
    setSessionState(s.id, 'online')
    // 建连期间 xterm 可能已 fit 到新尺寸，而那时 backendId 尚未设置，
    // resizeTerminal 会把该次变更直接丢弃且不补发，远端 PTY 便停在建连时的旧列宽：
    // 列宽偏大时远端 shell 的 PROMPT_SP 填充会折行，屏幕上残留一行 "%"。
    // 这里按最新记录尺寸补发一次（termSizes 在该尺寸被丢弃前已更新）。
    const size = termSizes.get(s.id)
    if (size) {
      void invoke('resize_terminal', {
        sessionId: res.sessionId,
        cols: size.cols,
        rows: size.rows,
      }).catch(() => {})
    }
    // 端口转发：首连按 tunnelAutoStart 批量启动 enabled 规则；重连按期望集恢复
    //（内部各自清理旧快照/期望集；失败只 toast，不回滚连接状态、不写终端缓冲）
    if (wasReconnecting) void restoreOnReconnect(s)
    else void startSavedOnConnect(s)
  } catch (e) {
    // 代次失配：失败已无关当前状态（用户已断开或更新的连接在进行），静默丢弃
    if (gen !== connectGen.get(s.id)) return
    const msg = String(e)
    // ---- 主机密钥校验失败分流（HOSTKEY_UNKNOWN / HOSTKEY_MISMATCH，§6.6）----
    const hk = parseHostKeyError(msg)
    if (hk) {
      const wasAutoReconnecting = reconnectAttemptMap.has(s.id)
      // 终止自动重连循环：该分流先于 scheduleAutoReconnect 续试判断直接返回
      clearReconnectTimer(s.id)
      reconnectAttemptMap.delete(s.id)
      // 错误信息只进浮层字段（状态点置 offline 即错误红 st-err，悬停可见全文），
      // 不写入终端缓冲（保留断线前画面）
      s.disconnectReason = `主机密钥校验失败：${hk.algo}|${hk.fingerprint}`
      s.retryAt = null
      setSessionState(s.id, 'offline')
      if (wasAutoReconnecting) {
        // 自动重连中：不弹窗（后台循环重试禁止打断用户），但不得只把信息藏在
        // disconnectReason（否则服务器密钥变更表现为「反复掉线且无解释」）——
        // 显性告知一次性 toast（本分流直接返回、循环已终止，天然只发一次）
        toast('主机密钥校验失败，请手动重新连接完成指纹确认', 'err', 4000)
        return
      }
      // 手动路径（首连/手动重连）：弹窗确认后带 trust 重试一次；取消维持失败态。
      // save/update → 落盘；once → 仅本次连接（不落盘）
      const action = await confirmHostKey({
        kind: hk.kind,
        host: s.host.ip,
        port: s.host.port,
        algo: hk.algo,
        fingerprint: hk.fingerprint,
        pubkey: hk.pubkey,
      })
      if (action !== 'reject') {
        await connectBackend(s, cols, rows, true, hk.fingerprint, action !== 'once')
      }
      return
    }
    // 错误信息只进浮层字段，不写入终端缓冲（保留断线前画面）
    s.disconnectReason = `连接失败：${msg}`
    s.retryAt = null
    setSessionState(s.id, 'offline')
    // 处于自动重连流程中（attemptMap 有记录）：失败后按退避策略续试；
    // 初次连接/手动重连失败不自动续试，等待用户操作
    if (reconnectAttemptMap.has(s.id)) scheduleAutoReconnect(s.id)
  }
}

/* =========================================================
 *  本地终端（local-terminal-design.md）
 * ========================================================= */

/** 一键打开的临时会话主机 id：不写入 hosts / connections.json，不参与重启恢复 */
const LOCAL_TEMP_HOST_ID = 'local-default'

/** 一键打开使用的内置只读主机描述对象 */
const LOCAL_TEMP_HOST: Host = {
  id: LOCAL_TEMP_HOST_ID,
  user: '',
  ip: 'localhost',
  port: 0,
  os: '本地终端',
  color: 'green',
  label: '本地',
  tag: '本地',
  status: 'online',
  lat: null,
  cpu: '—',
  mem: '—',
  uptime: '—',
  group: '默认',
  connType: 'local',
}

/** 会话实际生效的本地配置：绑定的主机配置优先，否则回落全局默认设置 */
export function resolveLocalProfile(host: Host): LocalProfile {
  if (host.local) return { ...host.local }
  return {
    shell: savedSettings.localShell,
    args: savedSettings.localArgs,
    cwd: savedSettings.localCwd,
    env: savedSettings.localEnv,
    command: savedSettings.localCommand,
  }
}

/** 多行 KEY=VALUE 文本 → 后端 env 数组；忽略空行与无 `=` 的行 */
function parseLocalEnv(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    out.push([line.slice(0, eq), line.slice(eq + 1)])
  }
  return out
}

/**
 * 建立本地 PTY 会话：复用帧处理、代次门与孤儿清理，建连成功路径与 SSH 一致。
 * 无密码解析、无主机密钥 TOFU、无 keepalive、无端口转发恢复。
 */
async function connectLocal(s: Session, cols: number, rows: number) {
  if (!isTauri) {
    deliver(s.id, textEncoder.encode('\x1b[33m[dev] 浏览器模式无 Tauri 后端，无法启动本地终端\x1b[0m\r\n'))
    setSessionState(s.id, 'offline')
    return
  }
  setSessionState(s.id, s.state === 'reconnecting' ? 'reconnecting' : 'connecting')
  const gen = (connectGen.get(s.id) ?? 0) + 1
  connectGen.set(s.id, gen)

  const channel = new Channel<number[] | ArrayBuffer | Uint8Array>()
  channel.onmessage = raw => {
    if (gen !== connectGen.get(s.id)) return
    handleFrame(s.id, toU8(raw))
  }

  try {
    const profile = resolveLocalProfile(s.host)
    const res = await invoke<ConnectResult>('connect_local', {
      payload: {
        // 空串 = 后端自动检测 / 默认值
        shell: profile.shell || undefined,
        args: profile.args || undefined,
        cwd: profile.cwd || undefined,
        env: parseLocalEnv(profile.env),
        command: profile.command || undefined,
        cols,
        rows,
      },
      channel,
    })
    if (gen !== connectGen.get(s.id)) {
      void invoke('disconnect_session', { sessionId: res.sessionId }).catch(() => {})
      return
    }
    s.backendId = res.sessionId
    reconnectAttemptMap.delete(s.id)
    manualClosed.delete(s.id)
    pendingFrames.delete(s.id)
    s.disconnectReason = ''
    s.retryAt = null
    s.resetSeq++
    setSessionState(s.id, 'online')
    // 建连期间 xterm 可能已 fit 到新尺寸，而那时 backendId 尚未设置，
    // resizeTerminal 会把该次变更直接丢弃且不补发，PTY 便停在建连时的旧列宽：
    // 列宽偏大时 zsh 的 PROMPT_SP 填充会折行，屏幕上残留一行 "%"。
    // 这里按最新记录尺寸补发一次（termSizes 在该尺寸被丢弃前已更新）。
    const size = termSizes.get(s.id)
    if (size) {
      void invoke('resize_terminal', {
        sessionId: res.sessionId,
        cols: size.cols,
        rows: size.rows,
      }).catch(() => {})
    }
  } catch (e) {
    if (gen !== connectGen.get(s.id)) return
    // 错误只进浮层字段，不写入终端缓冲
    s.disconnectReason = `启动失败：${String(e)}`
    s.retryAt = null
    setSessionState(s.id, 'offline')
  }
}

/** 空状态「本地终端」一键打开：使用全局默认配置的临时会话，零弹窗零配置 */
export function openDefaultLocal() {
  const id = crypto.randomUUID()
  appView.value = 'workbench'
  sessions.value.push({
    id,
    host: { ...LOCAL_TEMP_HOST },
    kind: 'local',
    state: 'connecting',
    startedAt: Date.now(),
    disconnectReason: '',
    retryAt: null,
    resetSeq: 0,
    alias: '',
  })
  activeSessionId.value = id
  persistSessions()
}

/** 标签右键「另存为本地配置」：把当前本地会话实际生效的参数固化为可复用主机配置，
 *  并把当前会话重新绑定到该配置（随后参与多开、别名、批量关闭与重启恢复）。 */
export async function saveSessionAsLocalProfile(sessionId: string): Promise<string | null> {
  const s = sessions.value.find(x => x.id === sessionId)
  if (!s || s.kind !== 'local') return null
  const profile = resolveLocalProfile(s.host)

  const shellName = profile.shell.trim().split(/[\\/]/).pop() || '默认 Shell'
  const base = `本地 · ${shellName}`
  let name = base
  let n = 2
  while (hosts.value.some(h => h.id === name)) name = `${base} ${n++}`

  const host: Host = {
    id: name,
    user: '',
    ip: 'localhost',
    port: 0,
    os: '本地终端',
    color: 'cyan',
    label: name.replace(/[^a-zA-Z0-9一-龥]/g, '').slice(0, 2).toUpperCase() || 'LT',
    tag: '本地',
    status: 'idle',
    lat: null,
    cpu: '—',
    mem: '—',
    uptime: '—',
    group: '默认',
    connType: 'local',
    local: profile,
  }
  await addHost(host, 'local')
  s.host = host
  if (!s.alias) s.alias = name
  persistSessions()
  return name
}

/**
 * TerminalPane 在 xterm 实例就绪后调用：
 * 注册写入回调、记录 PTY 尺寸，并在会话尚未连接时发起后端连接
 */
export function attachTerminal(id: string, sink: TermSink, cols: number, rows: number) {
  termSinks.set(id, sink)
  termSizes.set(id, { cols, rows })
  termSizeMap.set(id, { cols, rows })
  const pending = pendingFrames.get(id)
  if (pending?.length) {
    pending.forEach(sink)
    pendingFrames.delete(id)
  }
  const s = sessions.value.find(x => x.id === id)
  if (s && !s.backendId && s.state !== 'online') void connectBackend(s, cols, rows)
}

/** 注销终端数据回调（组件卸载时调用，防止 sink 闭包持有已销毁的 xterm） */
export function detachTerminal(id: string) {
  termSinks.delete(id)
}

/** 前端键盘原始字节写入 PTY（低频控制消息走 invoke/JSON 无妨）。
 *  非 online（断线/重连等待/连接中）一律静默丢弃——输入冻结，
 *  既不下发也不本地回显，终端停留在断线瞬间的静态快照。
 *  返回 invoke Promise：常规调用方无需 await；AI 工具提案写入需判定成败 */
export function sendInput(id: string, data: string | Uint8Array): Promise<void> {
  if (appLocked.value) return Promise.resolve()
  const s = sessions.value.find(x => x.id === id)
  if (!s?.backendId || !isTauri || s.state !== 'online') return Promise.resolve()
  recordTerminalInput(id, data)
  const bytes = typeof data === 'string' ? textEncoder.encode(data) : data
  // Tauri 序列化 Vec<u8> 需要普通数组（Uint8Array 会被 JSON 序列化成对象）
  return invoke('write_terminal', { sessionId: s.backendId, data: Array.from(bytes) })
}

/* ---- AI 执行结果捕获（M3.1）：开关控制，仅在 aiAutoReturnOutput=true 时启用 ---- */

/** 常见 shell 提示符模式：bash/sh/zsh/fish 的默认与常见自定义 PS1 */
const PROMPT_PATTERNS = [
  /[\$#%>]\s*$/,           // 通用结尾符 + 可选空格
  /\[[^\]]*\][\$#%>]\s*$/, // [user@host ~]$ 风格
  /root@[^:]+:.*#\s*$/,    // root@host:/path#
  /❯\s*$/,                 // starship/oh-my-zsh 常见
]

/** 检测输出是否已回到 shell 提示符（命令执行完毕的近似判定） */
function isPromptLine(text: string): boolean {
  const tail = text.split('\n').pop()?.trim() ?? ''
  return PROMPT_PATTERNS.some(re => re.test(tail))
}

/** AI 提案执行：写入命令并等待输出返回（仅 aiAutoReturnOutput=true 时调用）。
 *  捕获策略：订阅该会话帧，检测提示符出现或超时，截取写入点之后的增量输出。
 *  返回 { output: string, timedOut: boolean } */
export function sendInputAndCapture(
  id: string,
  data: string | Uint8Array,
  timeoutMs = 30000,
): Promise<{ output: string; timedOut: boolean }> {
  if (appLocked.value) return Promise.reject(new Error('应用已锁定，请先解锁'))
  const s = sessions.value.find(x => x.id === id)
  if (!s?.backendId || !isTauri || s.state !== 'online') {
    return Promise.resolve({ output: '', timedOut: false })
  }
  recordTerminalInput(id, data)
  const bytes = typeof data === 'string' ? textEncoder.encode(data) : data

  return new Promise((resolve) => {
    const chunks: string[] = []
    let done = false

    // 劫持该会话的 TermSink：先捕获，再透传给 xterm（不干扰正常渲染）
    const origSink = termSinks.get(id)
    termSinks.set(id, (payload: Uint8Array) => {
      if (!done) chunks.push(textDecoder.decode(payload, { stream: true }))
      origSink?.(payload)
    })

    const timer = window.setTimeout(() => finish(true), timeoutMs)
    // 写入命令
    void invoke('write_terminal', { sessionId: s.backendId, data: Array.from(bytes) }).catch(() => finish(false))

    /** 轮询检测提示符（每 300ms；PTY 是流式，无事件通知） */
    const checker = window.setInterval(() => {
      if (done) return
      const text = chunks.join('')
      if (isPromptLine(text)) finish(false)
    }, 300)

    function finish(timedOut: boolean) {
      if (done) return
      done = true
      window.clearTimeout(timer)
      window.clearInterval(checker)
      // 还原 sink（可能已被其他逻辑替换，只还原本 hijack）
      if (origSink) termSinks.set(id, origSink)
      else termSinks.delete(id)
      const raw = chunks.join('')
      // 截断：去头（命令回显）去尾（提示符），保留中间输出
      const lines = raw.split('\r\n')
      const body = lines.slice(1, -1).join('\n').trim()
      resolve({ output: body || raw.trim(), timedOut })
    }
  })
}

/* ============================================================
 * PTY resize：xterm fit → onResize → resize_terminal
 *
 * 时序原则（关键）：
 * 1. leading 立即发送 —— xterm 已同步按新尺寸 reflow，远端必须立刻
 *    收到 window-change 并重绘，否则会出现"新容器 + 旧全屏画面"的错乱；
 * 2. 50ms trailing 合并拖拽期间的高频变化，松手最后一次必达；
 * 3. trailing 期间只要发生过变化（dirty），最终无条件再发一次：
 *    快速"关→开"会让 xterm 多次 reflow，即使最终尺寸 == 初始尺寸，
 *    也要强制远端重绘一次来修复屏幕。
 * ============================================================ */
const RESIZE_TRAIL_MS = 50
/** trailing 定时器（存在即说明处于一次 resize 窗口内） */
const resizeTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** trailing 期间最新待发尺寸 */
const pendingResize = new Map<string, { cols: number; rows: number }>()
/** 上次真正发给后端的尺寸（leading 立即发，保证 xterm 与远端同步） */
const lastSentResize = new Map<string, { cols: number; rows: number }>()

function doResize(id: string, backendId: string, cols: number, rows: number) {
  lastSentResize.set(id, { cols, rows })
  void invoke('resize_terminal', { sessionId: backendId, cols, rows })
}

export function resizeTerminal(id: string, cols: number, rows: number) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) return
  // 先更新响应式尺寸：状态栏显示与是否连上后端无关，xterm fit 了就是这个尺寸。
  // termSizes 同步更新——断线期间顶部状态条占位会触发 fit 缩小行数，
  // 重连建连必须按最新尺寸申请 PTY，不能沿用挂载时的旧尺寸
  termSizeMap.set(id, { cols, rows })
  termSizes.set(id, { cols, rows })

  const s = sessions.value.find(x => x.id === id)
  // 后端未连上（backendId 缺失）时无需发送：建连本身就会带上当前尺寸
  if (!s?.backendId || !isTauri) return
  // 与 xterm 当前已发尺寸相同：像素抖动也会触发 fit，但结果没变
  const last = lastSentResize.get(id)
  if (last && last.cols === cols && last.rows === rows && !resizeTimers.has(id)) return

  pendingResize.set(id, { cols, rows })

  // leading：本窗口第一次变化立即发送，远端与 xterm 同步重绘
  if (!resizeTimers.has(id)) {
    doResize(id, s.backendId, cols, rows)
  }

  // trailing：合并后续变化；dirty（有 pending）即最终无条件发送
  const oldTimer = resizeTimers.get(id)
  if (oldTimer) clearTimeout(oldTimer)
  const timer = setTimeout(() => {
    resizeTimers.delete(id)
    const cur = sessions.value.find(x => x.id === id)
    const size = pendingResize.get(id)
    pendingResize.delete(id)
    if (cur?.backendId && size) doResize(id, cur.backendId, size.cols, size.rows)
  }, RESIZE_TRAIL_MS)
  resizeTimers.set(id, timer)
}

/* ============================================================
 * 断线自动重连（指数退避状态机）
 *
 * 单一闸门原则：只有「已建立连接后意外断开」（Exit 帧 lost=true / Error 帧，
 * 或自动重连尝试本身失败）才会调度。用户手动断开、关闭标签、远端主动 exit、
 * 初次连接失败、手动重连失败均不触发。
 *
 * 互斥：每会话最多一个等待定时器（reconnectTimers），重复入口直接忽略；
 * reconnectAttemptMap 的存在同时表示「该会话处于自动重连流程」，
 * connectBackend 失败时据此判断是否续试。
 * ============================================================ */
/** 首次重连等待 1s，逐次翻倍，封顶 30s */
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30_000

/** 等待中的重连定时器（存在即互斥，拒绝重复调度） */
const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** 每会话自动重连尝试次数（响应式，供状态栏/侧栏显示"第 N 次"） */
const reconnectAttemptMap = reactive(new Map<string, number>())
/** 用户手动断开的会话集合：抑制断开指令发出后在途残留的 EXIT 帧重新触发重连 */
const manualClosed = new Set<string>()
/** 连接代次令牌：每次发起/断开连接 +1。在途 invoke 返回后比对代次，
 *  不匹配说明等待期间用户已断开或发起了更新的连接——成功则关掉孤儿后端会话，
 *  失败则不碰状态，防止"已取消的连接延迟返回把状态打回 online"竞态 */
const connectGen = new Map<string, number>()

/** 活动会话当前自动重连尝试次数（0 = 未在自动重连） */
export const activeReconnectAttempt = computed(
  () => (activeSessionId.value && reconnectAttemptMap.get(activeSessionId.value)) || 0,
)

function clearReconnectTimer(id: string) {
  const t = reconnectTimers.get(id)
  if (t) {
    clearTimeout(t)
    reconnectTimers.delete(id)
  }
}

/** 放弃自动重连并清理全部痕迹；markManual 同时登记手动旗标（手动断开场景） */
function cancelAutoReconnect(id: string, markManual = false) {
  clearReconnectTimer(id)
  reconnectAttemptMap.delete(id)
  if (markManual) manualClosed.add(id)
}

/** 指数退避：1s、2s、4s…封顶 30s */
function reconnectDelayMs(attempt: number) {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1))
}
/** 对外暴露退避时长：重连弹窗的倒计时进度条按该时长做一次收缩动画 */
export function autoReconnectDelayMs(attempt: number) {
  return reconnectDelayMs(attempt)
}

/** 意外断线统一入口：按设置与退避策略调度下一次重连。可安全重复调用（互斥去重） */
function scheduleAutoReconnect(id: string) {
  if (!savedSettings.autoReconnect) return
  if (manualClosed.has(id)) return
  const s = sessions.value.find(x => x.id === id)
  if (!s || s.state === 'online') return
  if (reconnectTimers.has(id)) return // 等待中不重复调度

  const attempt = (reconnectAttemptMap.get(id) ?? 0) + 1
  const max = Math.max(0, Math.round(savedSettings.autoReconnectMaxAttempts) || 0)
  if (max > 0 && attempt > max) {
    reconnectAttemptMap.delete(id)
    // 超限只更新浮层文案，终端快照保持不动
    s.retryAt = null
    s.disconnectReason = `自动重连已停止（连续 ${max} 次失败），可手动重连`
    setSessionState(id, 'offline')
    return
  }

  reconnectAttemptMap.set(id, attempt)
  s.retryAt = Date.now() + reconnectDelayMs(attempt)
  if (!s.disconnectReason) s.disconnectReason = '连接已中断'
  setSessionState(id, 'reconnecting')

  const timer = setTimeout(() => {
    reconnectTimers.delete(id)
    const cur = sessions.value.find(x => x.id === id)
    // 等待期间被用户接管（手动断开/重连/关标签）：放弃本次
    if (!cur || cur.state !== 'reconnecting' || manualClosed.has(id)) return
    // 等待期间用户关闭了自动重连开关：回到已断开态，不再续试
    if (!savedSettings.autoReconnect) {
      reconnectAttemptMap.delete(id)
      cur.retryAt = null
      cur.disconnectReason = '连接已中断（自动重连已关闭）'
      setSessionState(id, 'offline')
      return
    }
    cur.retryAt = null // 尝试进行中，浮层转"正在重连"
    void runAutoReconnect(id)
  }, reconnectDelayMs(attempt))
  reconnectTimers.set(id, timer)
}

/** 执行一次自动重连（复用已记录的 PTY 尺寸；失败后续试由 connectBackend catch 驱动） */
async function runAutoReconnect(id: string) {
  const s = sessions.value.find(x => x.id === id)
  if (!s || manualClosed.has(id)) return
  const size = termSizes.get(id) ?? { cols: 120, rows: 32 }
  await connectBackend(s, size.cols, size.rows)
}

/** 重连：先断开后端会话，再按已记录的 PTY 尺寸重新连接。
 *  终端缓冲不在此时清理——断线快照保留到新 PTY 建连成功（resetSeq 驱动 reset） */
export async function reconnectBackend(id: string) {
  const s = sessions.value.find(x => x.id === id)
  if (!s) return
  // 用户手动接管：取消等待中的自动重连（立即执行本次）、清零计数与手动旗标
  clearReconnectTimer(id)
  reconnectAttemptMap.delete(id)
  manualClosed.delete(id)
  // 先置 reconnecting：旧会话断开产生的 EXIT 帧据此静默丢弃，不向终端写关闭提示；
  // 同时清掉旧连接断开期间排队的帧，避免新终端 attach 时补发旧输出
  s.retryAt = null
  s.disconnectReason = ''
  setSessionState(id, 'reconnecting')
  pendingFrames.delete(id)
  if (s.backendId && isTauri) {
    await invoke('disconnect_session', { sessionId: s.backendId }).catch(() => {})
    s.backendId = undefined
  }
  const size = termSizes.get(id) ?? { cols: 120, rows: 32 }
  void connectBackend(s, size.cols, size.rows)
}

/* ---- 会话管理 ---- */

/* ---- 会话持久化（冷/热启动分离）：SessionEntry[] 存 ui_state.sessions，恢复时用持久化 sessionId ---- */

function persistSessions() {
  if (!isTauri) return
  patchUiState({
    // 一键打开的临时本地会话（LOCAL_TEMP_HOST_ID）不持久化：刷新即消失，设计如此
    sessions: sessions.value
      .filter(s => s.host.id !== LOCAL_TEMP_HOST_ID)
      .map(s => ({
        sessionId: s.id,
        hostId: s.host.id,
        alias: s.alias,
      })),
  })
}

/** 启动时恢复上次未关闭的会话；有则直接进入工作台并自动重连（热启动）。
 *  持久化格式为 SessionEntry[] = [{ sessionId, hostId, alias }]；
 *  旧 string[] 格式读取失败直接清空（不迁移，会话为临时状态）。
 *  不再按 hostId 去重——同一主机的多个会话逐条恢复。 */
export function restoreSessions() {
  const raw = getSnapshot()?.uiState.sessions
  interface StoredEntry { sessionId: string; hostId: string; alias: string }
  const entries: StoredEntry[] = []
  if (Array.isArray(raw)) {
    for (const x of raw) {
      if (x && typeof x === 'object' && 'sessionId' in x && 'hostId' in x) {
        const o = x as Record<string, unknown>
        entries.push({
          sessionId: typeof o.sessionId === 'string' ? o.sessionId : '',
          hostId: typeof o.hostId === 'string' ? o.hostId : '',
          alias: typeof o.alias === 'string' ? o.alias : '',
        })
      }
    }
  }
  const valid = entries.filter(e => e.sessionId && e.hostId && hosts.value.some(h => h.id === e.hostId))
  if (!valid.length) return
  // 懒连接：仅活跃会话（最后打开的）立即建连，其余恢复为 idle（灰点"空闲"），切 tab 时再连
  const restored: Session[] = valid.map((e, i) => {
    const host = hosts.value.find(h => h.id === e.hostId)!
    return {
      id: e.sessionId,
      host,
      kind: host.connType === 'local' ? 'local' : 'ssh',
      state: (i === valid.length - 1 ? 'connecting' : 'idle') as SessionState,
      startedAt: Date.now(),
      disconnectReason: '',
      retryAt: null,
      resetSeq: 0,
      alias: e.alias,
    }
  })
  const activeId = restored[restored.length - 1]!.id
  sessions.value = restored
  activeSessionId.value = activeId
  appView.value = 'workbench'
}

export function openSession(hostId: string) {
  const host = hosts.value.find(h => h.id === hostId)
  if (!host) return
  const isLocal = host.connType === 'local'
  // 本地终端没有在线状态概念；远程主机仍拦截离线主机
  if (!isLocal && host.status === 'offline') return
  appView.value = 'workbench'
  // 同一远程主机复用已打开的会话；本地配置允许同配置多开
  if (!isLocal) {
    const existing = sessions.value.find(s => s.host.id === hostId)
    if (existing) {
      activeSessionId.value = existing.id
      return
    }
  }
  const id = crypto.randomUUID()
  sessions.value.push({
    id, host, kind: isLocal ? 'local' : 'ssh', state: 'connecting', startedAt: Date.now(),
    disconnectReason: '', retryAt: null, resetSeq: 0, alias: '',
  })
  activeSessionId.value = id
  persistSessions()
}

/** 主机被编辑（可能改名/替换对象）后，同步更新已打开会话的主机引用 */
export function rehostSession(oldHostId: string, host: Host) {
  const s = sessions.value.find(x => x.host.id === oldHostId)
  if (!s) return
  s.host = host
  persistSessions()
}

export function closeSession(id: string) {
  const idx = sessions.value.findIndex(s => s.id === id)
  if (idx === -1) return
  const s = sessions.value[idx]!
  // 关闭标签 = 停止自动重连 + 断开后端会话（触发取消令牌，后台任务退出）
  cancelAutoReconnect(id)
  manualClosed.delete(id)
  if (s.backendId && isTauri) {
    void invoke('disconnect_session', { sessionId: s.backendId }).catch(() => {})
  }
  termSinks.delete(id)
  pendingFrames.delete(id)
  termSizes.delete(id)
  connectGen.delete(id)
  hostInfoMap.delete(id)
  algoMap.delete(id)
  termSizeMap.delete(id)
  // 历史命令为会话级内存态：会话关闭即丢弃该会话的历史与未提交行缓冲
  clearCommandHistory(id)
  metricsMap.value.delete(id)
  netHistMap.value.delete(id)
  clearSessionTunnels(id)
  const timer = resizeTimers.get(id)
  if (timer) { clearTimeout(timer); resizeTimers.delete(id) }
  pendingResize.delete(id)
  lastSentResize.delete(id)
  sessions.value.splice(idx, 1)
  if (activeSessionId.value === id) {
    const rest = sessions.value
    // 关闭最后一个 Tab 留在工作台空态，不回首页
    activeSessionId.value = rest.length ? rest[rest.length - 1]!.id : null
  }
  persistSessions()
}

/* ---- 批量关闭（全部复用 closeSession，禁止另写清理路径） ---- */

/** 关闭除 id 外的全部会话；完成后激活 id */
export function closeOtherSessions(id: string) {
  const targets = sessions.value.filter(s => s.id !== id).map(s => s.id)
  targets.forEach(closeSession)
  activeSessionId.value = id
}

/** 关闭 id 左侧（按当前标签顺序）全部会话 */
export function closeSessionsToLeft(id: string) {
  const idx = sessions.value.findIndex(s => s.id === id)
  if (idx <= 0) return
  sessions.value.slice(0, idx).map(s => s.id).forEach(closeSession)
}

/** 关闭 id 右侧全部会话 */
export function closeSessionsToRight(id: string) {
  const idx = sessions.value.findIndex(s => s.id === id)
  if (idx < 0) return
  sessions.value.slice(idx + 1).map(s => s.id).forEach(closeSession)
}

/** 关闭全部 offline 标签；返回实际关闭数量（toast 用）。
 *  idle 态不属于"已断开"，不会被清理。 */
export function closeDisconnectedSessions(): number {
  const targets = sessions.value.filter(s => s.state === 'offline').map(s => s.id)
  targets.forEach(closeSession)
  return targets.length
}

/** 关闭全部标签，进入工作台空态 */
export function closeAllSessions() {
  sessions.value.map(s => s.id).forEach(closeSession)
}

/** 设置标签别名；空字符串 "" 表示清除别名，UI 回落展示 host.id。 */
export function setSessionAlias(sessionId: string, alias: string) {
  const item = sessions.value.find(s => s.id === sessionId)
  if (!item) return
  item.alias = alias
  persistSessions()
}

/* ---- 复制会话 ---- */

/** 进行中的复制会话源会话 id 集合（前端互斥，防止快速连点并发创建） */
const duplicating = new Set<string>()
const DUPLICATE_TIMEOUT_MS = 8000

/** 查询某源会话是否有进行中的复制请求（菜单项 disabled 判断用） */
export function isDuplicating(sourceSessionId: string): boolean {
  return duplicating.has(sourceSessionId)
}

/** 复制会话：基于源会话 id，创建全新独立会话，返回新 sessionId。
 *  新会话立即以 connecting 态加入 sessions；终端组件挂载后 attachTerminal
 *  自动发起 connectBackend，成功转 online，失败转 offline。
 *  并发保护：duplicating 集合互斥；8s setTimeout 兜底防止 IPC 异常导致
 *  finally 不执行、菜单项永久置灰。 */
export async function duplicateSession(sourceSessionId: string): Promise<string | null> {
  if (duplicating.has(sourceSessionId)) return null
  duplicating.add(sourceSessionId)
  const timer = setTimeout(() => duplicating.delete(sourceSessionId), DUPLICATE_TIMEOUT_MS)
  try {
    const source = sessions.value.find(s => s.id === sourceSessionId)
    if (!source) return null
    const newId = crypto.randomUUID()
    sessions.value.push({
      id: newId,
      host: source.host,
      kind: source.kind,
      state: 'connecting',
      startedAt: Date.now(),
      disconnectReason: '',
      retryAt: null,
      resetSeq: 0,
      // 继承源别名：源有别名则复制别名（与源同名，用户可自行重命名区分）；
      // 源无别名则 alias 为空，UI 回落展示 host.id（与源一致）。
      alias: source.alias,
    })
    activeSessionId.value = newId
    appView.value = 'workbench'
    persistSessions()
    return newId
  } finally {
    clearTimeout(timer)
    duplicating.delete(sourceSessionId)
  }
}

export function setSessionState(id: string, state: SessionState) {
  const s = sessions.value.find(x => x.id === id)
  if (s) s.state = state
}

/**
 * 断开连接：仅断开后端 SSH 会话，保留标签页、终端画面与输入冻结态（区别于 closeSession 关标签）。
 * 同时是自动重连的手动取消入口：等待退避期间（无 backendId）调用也生效。
 * 主动 disconnect 后后端不会再推 EXIT 帧（取消令牌直接终止转发循环），
 * 因此本地同步置 offline；不向终端写入任何字节，断线画面作为静态快照保留，
 * 登记手动旗标抑制在途残留 EXIT，之后可通过重连（reconnectBackend）恢复。
 * 返回 true 表示会话存在且已处理（已在线或处于重连等待）。
 */
export async function disconnectSession(id: string): Promise<boolean> {
  const s = sessions.value.find(x => x.id === id)
  if (!s) return false
  // 登记手动旗标并取消自动重连（含等待中的定时器），任何残留 EXIT 都不会再触发重连
  cancelAutoReconnect(id, true)
  // 代次 +1：在途 connect_ssh 即使随后成功/失败也按孤儿处理
  connectGen.set(id, (connectGen.get(id) ?? 0) + 1)
  if (s.backendId && isTauri) {
    const backendId = s.backendId
    s.backendId = undefined // 立即置空：断开的转发循环残留的 EXIT 帧不会重复处理
    try {
      await invoke('disconnect_session', { sessionId: backendId })
    } catch (e) {
      console.warn('disconnect_session 失败:', e)
    }
  }
  s.retryAt = null
  s.disconnectReason = '你已断开连接'
  setSessionState(id, 'offline')
  return true
}

/* ---- GPU 指标（0x06 帧 gpus[]；字段与后端 GpuItemPayload 对应，snake_case） ---- */
/** 单卡 GPU 指标（nvidia-smi --query-gpu；无 GPU 主机 gpus 为空数组，侧栏区块自动隐藏） */
export interface GpuMetricsData {
  /** 卡序号（nvidia-smi index） */
  index: number
  /** 型号名 */
  name: string
  /** 核心利用率 % */
  util: number
  /** 显存已用（字节） */
  mem_used: number
  /** 显存总量（字节） */
  mem_total: number
  /** 核心温度 °C */
  temp: number
  /** 当前功耗 W */
  power: number
  /** 功耗上限 W（0 表示不支持/未知，UI 隐藏功耗） */
  power_limit: number
}

/* ---- 右侧栏动态指标采集（0x06）：可见性门控启停 + 心跳续约 ---- */

/** 心跳间隔；后端 9s TTL，5s 续约留足余量 */
export const METRICS_HEARTBEAT_MS = 5000

/** 当前主机指标采集间隔（毫秒）：读全局设置，夹取 1~10s，与后端 clamp 保持一致 */
function metricsIntervalMs(): number {
  const sec = Math.min(10, Math.max(1, Math.round(savedSettings.metricsInterval) || 3))
  return sec * 1000
}

/** 启动指定后端会话的周期采集（幂等，后端重复 start 会先停旧任务）。
 *  iface 为默认路由网卡（0x05 已采集），网络计数优先取它；缺省后端汇总非 lo 网卡。
 *  intervalMs 由调用方（Inspector 门控）传入以便设置变更时热重启。 */
export async function startMetrics(
  backendId: string,
  iface?: string | null,
  intervalMs?: number,
) {
  if (!isTauri) return
  try {
    await invoke('start_metrics', {
      sessionId: backendId,
      intervalMs: intervalMs ?? metricsIntervalMs(),
      iface: iface || null,
    })
  } catch (e) {
    console.warn('start_metrics 失败:', e)
  }
}

/** 停止周期采集（Inspector 隐藏/切换会话时即时释放 exec 通道） */
export async function stopMetrics(backendId: string) {
  if (!isTauri) return
  try {
    await invoke('stop_metrics', { sessionId: backendId })
  } catch (e) {
    console.warn('stop_metrics 失败:', e)
  }
}

/** 心跳续约，维持后端采集任务存活 */
export function metricsHeartbeat(backendId: string) {
  if (!isTauri) return
  void invoke('metrics_heartbeat', { sessionId: backendId }).catch(() => {})
}
