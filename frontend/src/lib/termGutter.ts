/**
 * 终端左侧行元信息层（gutter）。
 *
 * xterm 的字符网格渲染没有"行侧栏"概念，本模块在 xterm 容器**之外**叠加一层
 * 只覆盖可视区的 DOM：显示绝对行号与每行写入时间戳。
 *
 * 设计约束：
 * - gutter 不在 xterm DOM 内，天然不参与 xterm 的选区与复制；
 * - 只渲染 term.rows 行，滚动/写入用 rAF 合并刷新，避免高频输出时掉帧；
 * - 行高以 `.xterm-screen` 实测高度 / rows 为准，WebGL/Canvas/DOM 三种渲染器一致；
 * - 时间戳用 xterm marker 锚定行：回滚裁剪时 marker.line 自动跟随（-1 表示已移除），
 *   不会像"绝对行号自增"那样在 scrollback 写满后失真。
 */
import type { IMarker, Terminal } from '@xterm/xterm'

/** 时间戳采样上限：只保留最近的写入批次，超出后释放最旧 marker */
const MAX_TIME_MARKS = 2000
/** marker 采样节流（ms）：进度条类高频重绘不必每次建 marker */
const MARK_INTERVAL_MS = 50
/** 行号最小宽度（px）：4 位数够用，字号更小时仍保持稳定留白 */
const MIN_CELL_WIDTH = 4

export interface GutterSettings {
  /** 显示行时间戳（需同时显示行号） */
  timeStamps: boolean
}

interface TimeMark {
  line: number
  at: number
  marker: IMarker
}

/** 两位补零 */
function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 行高：优先取 xterm-screen 实测高度（含 DPR 取整），失败时按字号 × 行高估算 */
export function measureCellHeight(term: Terminal): number {
  const screen = term.element?.querySelector<HTMLElement>('.xterm-screen')
  if (screen && term.rows > 0) {
    const h = screen.getBoundingClientRect().height
    if (h > 0) return h / term.rows
  }
  const fontSize = term.options.fontSize ?? 13
  const lineHeight = term.options.lineHeight ?? 1.2
  return Math.max(1, fontSize * lineHeight)
}

/** 内容顶部相对 gutter 容器的偏移（xterm 可能有内边距，不能假设为 0） */
export function measureTopOffset(term: Terminal, host: HTMLElement): number {
  const screen = term.element?.querySelector<HTMLElement>('.xterm-screen')
  if (!screen) return 0
  return screen.getBoundingClientRect().top - host.getBoundingClientRect().top
}

export class TermGutter {
  private readonly host: HTMLElement
  private readonly term: Terminal
  private settings: GutterSettings
  private readonly rows: HTMLElement[] = []
  private readonly disposables: Array<{ dispose(): void }> = []
  private marks: TimeMark[] = []
  private lastMarkLine = -1
  private lastMarkAt = 0
  private cellHeight = 0
  private topOffset = 0
  /** 行号列已分配的字符宽度：按回滚上限初始化，行号变长时只增不减 */
  private noDigits = 0
  /** 行号层建立时刻：用于兜底覆盖「建立前已写入」的内容（MOTD、初始提示符） */
  private baselineAt = Date.now()
  /** 清屏后的行号基线：显示行号 = 逻辑行号 - lineOffset，使清屏后首行重新从 1 开始 */
  private lineOffset = 0
  private raf = 0
  private disposed = false

  constructor(host: HTMLElement, term: Terminal, settings: GutterSettings) {
    this.host = host
    this.term = term
    this.settings = settings
    this.disposables.push(term.onScroll(() => this.schedule()))
    this.disposables.push(term.onResize(() => this.refresh()))
    this.disposables.push(term.onWriteParsed(() => {
      this.track()
      this.schedule()
    }))
    this.measure()
    this.schedule()
  }

  /** 字体/行高/渲染器变化后调用：重新测量几何并整层重绘 */
  refresh(): void {
    if (this.disposed) return
    this.measure()
    this.schedule()
  }

  /** 设置热更新：关闭时间戳时立即清空时间列 */
  update(settings: GutterSettings): void {
    this.settings = settings
    if (!settings.timeStamps) this.clearMarks()
    this.schedule()
  }

  /** 清屏后重置：行号从 1 重新开始，时间以清屏时刻为新基线 */
  reset(): void {
    if (this.disposed) return
    this.clearMarks()
    this.baselineAt = Date.now()
    this.lastMarkAt = 0
    const buf = this.term.buffer.active
    // 让清屏后视口内第一行显示 1
    this.lineOffset = Math.max(0, this.logicalAt(buf.baseY) - 1)
    this.schedule()
  }

  /** 统计 [0, line] 内的逻辑行数（折行续行不计） */
  private logicalAt(line: number): number {
    const buf = this.term.buffer.active
    const end = Math.min(line, buf.length - 1)
    let n = 0
    for (let y = 0; y <= end; y++) {
      const l = buf.getLine(y)
      if (l && !l.isWrapped) n++
    }
    return n
  }

  dispose(): void {
    this.disposed = true
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    for (const d of this.disposables) d.dispose()
    this.clearMarks()
    this.rows.length = 0
    this.host.replaceChildren()
  }

  private measure(): void {
    this.cellHeight = measureCellHeight(this.term)
    this.topOffset = measureTopOffset(this.term, this.host)
    this.syncNoWidth()
  }

  /** 行号列统一宽度：按回滚上限预留位数，实际行号超出时升级并重绘。
   *  所有行共用同一个 --tg-no-w，保证位数变化时整列同步、不出现逐行缩进。 */
  private syncNoWidth(): void {
    const scrollback = this.term.options.scrollback ?? 10000
    const maxLine = Math.max(scrollback, this.term.buffer.active.length)
    const need = Math.max(2, String(maxLine).length)
    if (need <= this.noDigits) return
    this.noDigits = need
    this.host.style.setProperty('--tg-no-w', `${need}ch`)
  }

  /** 用 xterm marker 记录"当前写入行"的时间；marker 随回滚裁剪自动失效 */
  private track(): void {
    if (!this.settings.timeStamps || this.disposed) return
    const now = Date.now()
    if (now - this.lastMarkAt < MARK_INTERVAL_MS) return
    const buf = this.term.buffer.active
    const abs = buf.baseY + buf.cursorY
    // 同一行重复写入（进度条/行内刷新）只更新时间，不堆 marker
    if (abs === this.lastMarkLine) {
      const tail = this.marks[this.marks.length - 1]
      if (tail && tail.line === abs) tail.at = now
      this.lastMarkAt = now
      return
    }
    const marker = this.term.registerMarker(0)
    if (!marker) return
    this.marks.push({ line: marker.line, at: now, marker })
    this.lastMarkLine = abs
    this.lastMarkAt = now
    this.pruneMarks()
  }

  /** 释放已被回滚裁剪的 marker；超过上限时丢弃最旧记录 */
  private pruneMarks(): void {
    if (this.marks.length <= MAX_TIME_MARKS) return
    const overflow = this.marks.length - MAX_TIME_MARKS
    const dropped = this.marks.splice(0, overflow)
    for (const m of dropped) m.marker.dispose()
  }

  private clearMarks(): void {
    for (const m of this.marks) m.marker.dispose()
    this.marks = []
    this.lastMarkLine = -1
  }

  /** 可见行 → 时间文本：取该行之前（含）最近的写入批次时间 */
  private timeAt(line: number): string {
    const a = this.marks
    // 没有 marker 落在该行之前：MOTD 等行号层建立前写入的内容，用建立时刻兜底
    if (!a.length) return this.formatTime(this.baselineAt)
    let lo = 0
    let hi = a.length - 1
    let hit = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (a[mid]!.marker.line <= line) {
        hit = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (hit < 0) return this.formatTime(this.baselineAt)
    return this.formatTime(a[hit]!.at)
  }

  private formatTime(at: number): string {
    const d = new Date(at)
    return `[${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}]`
  }

  private schedule(): void {
    if (this.disposed || this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      this.render()
    })
  }

  private render(): void {
    if (this.disposed) return
    // 行号可能已越过预留位数（长会话/大回滚），先同步列宽再绘制
    this.syncNoWidth()
    const term = this.term
    const rows = term.rows
    const buf = term.buffer.active
    if (!rows || !buf || this.cellHeight <= 0) {
      this.host.replaceChildren()
      this.rows.length = 0
      return
    }
    const first = buf.viewportY
    const cellH = this.cellHeight
    const top0 = this.topOffset
    // absolute 子元素相对 padding box 定位，offset 必须计入 translateY（padding-top 无效）
    this.host.style.height = `${rows * cellH + top0}px`

    // 行元素池：复用节点，只改文本与位移，避免高频输出时反复建删 DOM
    while (this.rows.length < rows) {
      const line = document.createElement('div')
      line.className = 'tg-line'
      const time = document.createElement('span')
      time.className = 'tg-time'
      const no = document.createElement('span')
      no.className = 'tg-no'
      line.append(time, no)
      this.host.appendChild(line)
      this.rows.push(line)
    }
    while (this.rows.length > rows) {
      this.rows.pop()!.remove()
    }

    // 以光标行为界：光标及之前的行（含 MOTD 中的空行）都显示行号/时间，
    // 光标下方的未使用空白区域不显示。空行同样占号，保证行号连续不跳。
    const cursorAbs = buf.baseY + buf.cursorY
    let logical = 0
    for (let y = 0; y < first; y++) {
      const l = buf.getLine(y)
      if (l && !l.isWrapped && y <= cursorAbs) logical++
    }

    for (let i = 0; i < rows; i++) {
      const row = this.rows[i]!
      const abs = first + i
      const line = buf.getLine(abs)
      const wrapped = line?.isWrapped === true
      const visible = abs <= cursorAbs
      if (!wrapped && visible) logical++
      row.style.transform = `translateY(${(i * cellH + top0).toFixed(2)}px)`
      row.style.height = `${cellH}px`
      const timeEl = row.firstElementChild as HTMLElement | null
      const noEl = row.lastElementChild as HTMLElement | null
      const timeText = visible && this.settings.timeStamps ? this.timeAt(abs) : ''
      if (timeEl && timeEl.textContent !== timeText) timeEl.textContent = timeText
      // 光标下方留空；折行续行显示 “-”；其余显示连续行号
      const noText = !visible ? '' : (wrapped ? '-' : String(Math.max(1, logical - this.lineOffset)))
      if (noEl && noEl.textContent !== noText) noEl.textContent = noText
    }
  }
}

/** 行号区域宽度（px）：按字号与最大行号位数动态计算，最少 MIN_CELL_WIDTH 个字符。
 *  gutter 字体是终端的 0.82 倍，字符宽需按缩放后的字号估算，否则留白偏大、内容整体右移。 */
export function gutterWidth(fontSize: number, maxLine: number, withTime: boolean): number {
  const digits = Math.max(MIN_CELL_WIDTH, String(Math.max(1, maxLine)).length)
  const charW = fontSize * 0.82 * 0.62
  const lineW = digits * charW
  const timeW = withTime ? 10 * charW + 8 : 0
  // 右侧额外预留折叠按钮位（命令块折叠按钮位于行号与内容之间）
  return Math.ceil(lineW + timeW + 12 + 18)
}
