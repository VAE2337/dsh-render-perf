/**
 * @dsh-external/dsh-render-perf —— 桌面端 client 端（DSH Desktop 0.4.0-rc.2，rev.11）。
 *
 * 三件事：
 *   1) 门控：启动先探测 host 的 /render-perf-status，只有 host 插件处于启用状态才激活
 *      （样式兜底、beacon、预热、面板）。host 配置 enabled:false 时客户端完全惰性。
 *   2) 观测：公式/settle/L2 缓存统计、选区/引用优化统计（__DSH_SEL_PERF__）、
 *      长任务（全量累计 + 最近 30s 窗口）、JS 堆、ResizeObserver 噪声与真错误分开统计、10 秒帧率采样。
 *   3) 面板：注册 `plugins.row.config`（key = 包名#行 id），在 插件 → 渲染性能 的配置页显示。
 */
import * as React from 'react'
import { RENDER_PERF_STYLES, STYLE_ID } from '../styles.js'

export const name = '@dsh-external/dsh-render-perf'

/** 使用 slots 服务。 */
export const inject = ['slots']

/** 诊断面板挂载键：<包名>#<bundle 行 id>。 */
const ROW_KEY = '@dsh-external/dsh-render-perf#render-perf'

/** host 状态端点。 */
const STATUS_URL = '/render-perf-status'

/** beacon 周期。 */
const BEACON_MS = 2000

/** 流式预热调度周期。 */
const PREWARM_MS = 300

/** 单次预热 tick 的候选预算。 */
const PREWARM_BUDGET = 32

/** 真错误最多保留条数（ResizeObserver 噪声单独计数）。 */
const MAX_ERRORS = 8

/** 帧率采样默认时长。 */
const BENCH_MS = 10000

/** 记录最近的前端错误（已排除 ResizeObserver 噪声）。 */
const recentErrors: string[] = []

/** ResizeObserver loop 噪声计数（Chromium 常见无害提示）。 */
let noiseCount = 0

/** 长任务：全量累计标量 + 最近 200 条环形（只用于最近 30s 窗口）。 */
const longTasks: { t: number; d: number }[] = []
let ltCount = 0
let ltTotalMs = 0
let ltMax = 0

/** 已预热过的公式候选（避免重复调用）。 */
const warmed = new Set<string>()

/** 帧率采样状态。 */
interface BenchResult {
  at: number
  ms: number
  frames: number
  avgFps: number
  p95: number
  max: number
  jank: number
  ltCount: number
  ltMs: number
}
let benchRunning = false
let benchProgress = 0
let benchResult: BenchResult | null = null
let benchRaf = 0

/** 桌面端客户端统计对象的形状（来自注入的补丁）。 */
interface L2Stats {
  enabled?: boolean
  hits?: number
  writes?: number
  evicted?: number
  quotaErrors?: number
  bytes?: number
  keys?: number
  max?: number
}
interface WarmStats {
  calls?: number
  hits?: number
}
interface TimingStat {
  calls?: number
  ms?: number
  maxMs?: number
}
interface SelectionPerfStats {
  rev?: string
  patched?: boolean
  filter?: boolean
  fastRead?: boolean
  timing?: boolean
  readTextSelection?: TimingStat
  selectedText?: TimingStat
  readText?: {
    calls?: number
    fastHits?: number
    slowHits?: number
    ms?: number
    maxMs?: number
  }
}
interface RenderPerfStats {
  hits: number
  misses: number
  evictions: number
  entries: number
  weight: number
  max: number
  maxWeight: number
  missMs: number
  lastMissMs: number
  mode?: string
  rev?: string
  katex?: string
  patched?: boolean
  l2?: L2Stats
  warm?: WarmStats
  settled?: {
    enabled?: boolean
    hits?: number
    misses?: number
    evictions?: number
    entries?: number
    weight?: number
    max?: number
    maxWeight?: number
  }
}

/** 运行时健康快照。 */
interface PerfSnapshot {
  ltTotal: number
  ltTotalMs: number
  ltRecent: number
  ltRecentMs: number
  ltMax: number
  heapMB: number | null
  noise: number
}

/** 统计 longtask / 堆内存 / 噪声。 */
function perfInfo(): PerfSnapshot {
  const now = Date.now()
  let recent = 0
  let recentMs = 0
  for (const t of longTasks) {
    if (now - t.t <= 30000) {
      recent++
      recentMs += t.d
    }
  }
  const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
  return {
    ltTotal: ltCount,
    ltTotalMs: Math.round(ltTotalMs),
    ltRecent: recent,
    ltRecentMs: Math.round(recentMs),
    ltMax: Math.round(ltMax * 10) / 10,
    heapMB: mem && typeof mem.usedJSHeapSize === 'number'
      ? Math.round((mem.usedJSHeapSize / 1048576) * 10) / 10
      : null,
    noise: noiseCount,
  }
}

/** 读补丁写到桌面端客户端全局的统计对象。 */
function readStats(): RenderPerfStats | undefined {
  return (globalThis as { __DSH_RENDER_PERF__?: RenderPerfStats }).__DSH_RENDER_PERF__
}

/** 读选区/引用优化补丁写到桌面端客户端全局的统计对象。 */
function readSelectionStats(): SelectionPerfStats | undefined {
  return (globalThis as { __DSH_SEL_PERF__?: SelectionPerfStats }).__DSH_SEL_PERF__
}

/** 页面侧观测：公式数、DOM 节点数、样式是否生效。 */
function pageInfo(): { katexCount: number; nodeCount: number; styleOn: boolean } {
  return {
    katexCount: document.querySelectorAll('.katex').length,
    nodeCount: document.querySelectorAll('*').length,
    styleOn: document.getElementById(STYLE_ID) !== null,
  }
}

/**
 * 从流式文本里提取公式候选：$$...$$（display）与同一行内成对的 $...$（inline）。
 * 仅用于预热，误判只会多占一点缓存，不影响渲染。
 */
function extractFormulas(text: string): { tex: string; display: boolean }[] {
  const out: { tex: string; display: boolean }[] = []
  const n = text.length
  let i = 0
  while (i < n && out.length < 256) {
    if (text.startsWith('$$', i)) {
      const j = text.indexOf('$$', i + 2)
      if (j < 0) break
      const tex = text.slice(i + 2, j).trim()
      if (tex !== '') out.push({ tex, display: true })
      i = j + 2
      continue
    }
    if (text[i] === '$') {
      let j = i + 1
      while (j < n && text[j] !== '\n' && text[j] !== '$') j++
      if (j < n && text[j] === '$' && j > i + 1) {
        const tex = text.slice(i + 1, j)
        if (tex.trim() !== '') out.push({ tex, display: false })
        i = j + 1
        continue
      }
    }
    i++
  }
  return out
}

/** 流式阶段预热：把候选公式提前喂给渲染缓存（每次 tick 有预算）。 */
function prewarmTick(budget: number): void {
  try {
    const warm = (globalThis as { __DSH_RENDER_PERF_WARM__?: (tex: string, display: boolean) => unknown })
      .__DSH_RENDER_PERF_WARM__
    if (typeof warm !== 'function') return
    const streaming = document.querySelectorAll('[data-streaming]')
    if (streaming.length === 0) return
    let text = ''
    for (const el of streaming) text += (el.textContent || '') + '\n'
    const candidates = extractFormulas(text)
    let left = budget
    for (const c of candidates) {
      if (left <= 0) break
      const key = (c.display ? 'D' : 'I') + c.tex
      if (warmed.has(key)) continue
      warmed.add(key)
      if (warmed.size > 4000) warmed.clear()
      warm(c.tex, c.display)
      left--
    }
  } catch { /* 预热失败不影响渲染 */ }
}

/** 启动 10 秒帧率采样（rAF 帧间隔 + 同窗口长任务增量）。 */
function startFrameBench(ms: number = BENCH_MS): void {
  if (benchRunning) return
  try {
    if (typeof requestAnimationFrame !== 'function') return
  } catch { return }
  benchRunning = true
  benchProgress = 0
  const deltas: number[] = []
  let last = 0
  const start = performance.now()
  const lt0 = ltCount
  const ltMs0 = ltTotalMs
  const loop = (ts: number): void => {
    if (last > 0) deltas.push(ts - last)
    last = ts
    const elapsed = performance.now() - start
    benchProgress = Math.min(1, elapsed / ms)
    if (elapsed >= ms) {
      const sorted = deltas.slice().sort((a, b) => a - b)
      const n = sorted.length
      const avgFps = elapsed > 0 ? n / (elapsed / 1000) : 0
      const p95 = n > 0 ? sorted[Math.min(n - 1, Math.floor(n * 0.95))]! : 0
      const max = n > 0 ? sorted[n - 1]! : 0
      let jank = 0
      for (const d of deltas) if (d > 50) jank++
      benchResult = {
        at: Date.now(),
        ms: Math.round(elapsed),
        frames: n,
        avgFps: Math.round(avgFps * 10) / 10,
        p95: Math.round(p95 * 10) / 10,
        max: Math.round(max * 10) / 10,
        jank,
        ltCount: ltCount - lt0,
        ltMs: Math.round(ltTotalMs - ltMs0),
      }
      benchRunning = false
      benchRaf = 0
      return
    }
    benchRaf = requestAnimationFrame(loop)
  }
  benchRaf = requestAnimationFrame(loop)
}

/** 停止帧率采样（清理用）。 */
function stopFrameBench(): void {
  try {
    if (benchRaf) cancelAnimationFrame(benchRaf)
  } catch { /* 忽略 */ }
  benchRaf = 0
  benchRunning = false
}

/** 记录一条前端错误（噪声单独计数）。 */
function recordError(msg: string): void {
  if (/ResizeObserver loop/i.test(msg)) {
    noiseCount++
    return
  }
  recentErrors.push(msg.slice(0, 300))
  if (recentErrors.length > MAX_ERRORS) recentErrors.shift()
}

/** 构造发给 host 的 beacon 载荷。 */
function buildBeacon(): string {
  const s = readStats()
  const payload = {
    patched: s?.patched === true,
    rev: s?.rev ?? '',
    katex: s?.katex ?? '',
    mode: s?.mode ?? '',
    hits: s?.hits ?? 0,
    misses: s?.misses ?? 0,
    evictions: s?.evictions ?? 0,
    entries: s?.entries ?? 0,
    weight: s?.weight ?? 0,
    max: s?.max ?? 0,
    maxWeight: s?.maxWeight ?? 0,
    missMs: s?.missMs ?? 0,
    lastMissMs: s?.lastMissMs ?? 0,
    settled: s?.settled ?? { enabled: false },
    selection: readSelectionStats() ?? null,
    l2: s?.l2 ?? null,
    warm: s?.warm ?? null,
    page: pageInfo(),
    perf: perfInfo(),
    warmed: warmed.size,
    warmReady: typeof (globalThis as { __DSH_RENDER_PERF_WARM__?: unknown }).__DSH_RENDER_PERF_WARM__ === 'function',
    bench: benchResult,
    errors: recentErrors.slice(-MAX_ERRORS),
  }
  return JSON.stringify(payload)
}

/** 把一次统计推给 host。失败静默。 */
function sendBeacon(): void {
  try {
    void fetch(STATUS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-render-perf': '1' },
      body: buildBeacon(),
      cache: 'no-store',
    }).catch(() => {})
  } catch { /* 忽略 */ }
}

/**
 * 客户端入口：先探测 host 状态，启用时才激活全部客户端行为（否则完全惰性）。
 * @param ctx - 客户端 cordis 上下文。
 */
export function apply(ctx: any): void {
  ctx.effect(() => {
    let disposed = false
    let cleanup: (() => void) | undefined
    let attempts = 0
    const probe = (): void => {
      try {
        fetch(STATUS_URL, { cache: 'no-store' })
          .then((r) => {
            if (!r.ok) throw new Error('status ' + r.status)
            return r.json()
          })
          .then((j: { enabled?: boolean } | null) => {
            if (disposed) return
            if (j && j.enabled !== false) cleanup = activate(ctx)
          })
          .catch(() => {
            if (disposed) return
            attempts++
            if (attempts < 3) window.setTimeout(probe, 600)
          })
      } catch { /* 忽略 */ }
    }
    probe()
    return () => {
      disposed = true
      try {
        cleanup?.()
      } catch { /* 忽略 */ }
    }
  }, 'dsh-render-perf: client gated by host status')
}

/**
 * 被 host 启用后真正安装客户端行为；返回统一清理函数。
 * @param ctx - 客户端 cordis 上下文。
 * @returns 清理函数。
 */
function activate(ctx: any): () => void {
  const disposers: Array<() => void> = []
  const add = (fn: () => void): void => {
    disposers.push(fn)
  }

  // ① 视口跳过样式兜底（host tapIndex 已注入时不重复）
  try {
    if (document.getElementById(STYLE_ID) === null) {
      const el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = RENDER_PERF_STYLES
      document.head.appendChild(el)
      add(() => el.remove())
    }
  } catch { /* 忽略 */ }

  // ② 清理旧版 Turbo CSS（该功能已于 rev.10 删除）
  try {
    document.getElementById('dsh-render-perf-turbo')?.remove()
    localStorage.removeItem('dshRenderPerfTurbo')
  } catch { /* 忽略 */ }

  // ③ 诊断：错误/长任务观测、beacon、流式预热
  try {
    const onError = (event: ErrorEvent): void => {
      recordError('error: ' + String(event.message || event.error || 'unknown'))
    }
    const onReject = (event: PromiseRejectionEvent): void => {
      const reason = event.reason
      recordError(
        'rejection: ' + String((reason && (reason.stack || reason.message)) || reason || 'unknown'),
      )
    }
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onReject)
    add(() => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onReject)
    })

    let po: PerformanceObserver | undefined
    try {
      po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const d = entry.duration || 0
          ltCount++
          ltTotalMs += d
          if (d > ltMax) ltMax = d
          longTasks.push({ t: Date.now(), d })
          if (longTasks.length > 200) longTasks.shift()
        }
      })
      po.observe({ entryTypes: ['longtask'] })
      add(() => {
        try {
          po?.disconnect()
        } catch { /* 忽略 */ }
      })
    } catch { /* 不支持 longtask 则忽略 */ }

    sendBeacon()
    const timer = window.setInterval(sendBeacon, BEACON_MS)
    add(() => window.clearInterval(timer))

    const scheduleWarm = (): void => {
      const run = (): void => prewarmTick(PREWARM_BUDGET)
      const ric = (window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number
      }).requestIdleCallback
      if (typeof ric === 'function') ric(run, { timeout: 400 })
      else run()
    }
    const warmTimer = window.setInterval(scheduleWarm, PREWARM_MS)
    add(() => window.clearInterval(warmTimer))
    add(() => stopFrameBench())
  } catch { /* 忽略 */ }

  // ④ 诊断面板
  try {
    const maybe = ctx.slots.inject('plugins.row.config', () =>
      ctx.slots.register(
        { name: 'plugins.row.config', key: ROW_KEY },
        (slotProps: { view?: string }) =>
          slotProps && slotProps.view === 'summary'
            ? React.createElement(Summary)
            : React.createElement(Panel),
      ),
    )
    if (typeof maybe === 'function') add(maybe as () => void)
  } catch { /* 忽略 */ }

  return () => {
    for (let i = disposers.length - 1; i >= 0; i--) {
      try {
        disposers[i]!()
      } catch { /* 忽略 */ }
    }
  }
}

/** 行内摘要（插件列表 / bundle 页的 summary 视图）。 */
function Summary(): React.ReactElement {
  const [, setTick] = React.useState(0)
  React.useEffect(() => {
    const t = window.setInterval(() => setTick((v) => v + 1), 1500)
    return () => window.clearInterval(t)
  }, [])
  const s = readStats()
  if (s === undefined) {
    return React.createElement('span', null, '公式缓存：未生效（刷新页面后加载补丁）')
  }
  const total = s.hits + s.misses
  const rate = total > 0 ? ((s.hits / total) * 100).toFixed(1) + '%' : '—'
  const st = s.settled
  const stTotal = (st?.hits ?? 0) + (st?.misses ?? 0)
  const sel = readSelectionStats()
  return React.createElement(
    'span',
    null,
    '公式缓存已启用 · 命中率 ' + rate + '（' + s.hits + '/' + total + '） · 整消息缓存 ' +
      (st?.enabled ? (stTotal > 0 ? ((Number(st.hits) / stTotal) * 100).toFixed(1) + '%' : '待命中') : '关') +
      ' · 引用优化 ' + (sel?.fastRead ? '已启用（快速命中 ' + (sel.readText?.fastHits ?? 0) + '）' : '未启用'),
  )
}

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,.28))',
  borderRadius: 10,
  padding: '12px 14px',
  marginBottom: 12,
  fontSize: 13,
  lineHeight: 1.7,
}
const titleStyle: React.CSSProperties = { fontSize: 15, margin: '0 0 8px', fontWeight: 600 }
const tableStyle: React.CSSProperties = { borderCollapse: 'collapse', fontSize: 12.5 }
const tdLabel: React.CSSProperties = { padding: '2px 14px 2px 0', opacity: 0.72, whiteSpace: 'nowrap' }
const tdValue: React.CSSProperties = { padding: '2px 0' }
const buttonStyle: React.CSSProperties = {
  fontSize: 12,
  padding: '4px 10px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,.35))',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
}

/** 渲染一行 label/value。 */
function row(label: string, value: string, key?: string): React.ReactElement {
  return React.createElement(
    'tr',
    { key: key ?? label },
    React.createElement('td', { style: tdLabel }, label),
    React.createElement('td', { style: tdValue }, React.createElement('b', null, value)),
  )
}

/**
 * 诊断面板（page 视图）：每秒刷新客户端统计，并读一次 host 状态。
 */
function Panel(): React.ReactElement {
  const [, setTick] = React.useState(0)
  const [host, setHost] = React.useState<Record<string, any> | null>(null)
  const [hostError, setHostError] = React.useState('')
  const [copied, setCopied] = React.useState('')

  React.useEffect(() => {
    const t = window.setInterval(() => setTick((v) => v + 1), 1000)
    return () => window.clearInterval(t)
  }, [])

  React.useEffect(() => {
    let alive = true
    const load = (): void => {
      fetch(STATUS_URL, { cache: 'no-store' })
        .then((r) => r.json())
        .then((j) => {
          if (!alive) return
          setHost(j)
          setHostError('')
        })
        .catch((e) => {
          if (!alive) return
          setHostError(String(e))
        })
    }
    load()
    const t = window.setInterval(load, 3000)
    return () => {
      alive = false
      window.clearInterval(t)
    }
  }, [])

  const s = readStats()
  const page = pageInfo()
  const total = s ? s.hits + s.misses : 0
  const rate = s && total > 0 ? ((s.hits / total) * 100).toFixed(1) + '%' : '—'
  const st = s?.settled
  const stTotal = (st?.hits ?? 0) + (st?.misses ?? 0)
  const stRate = stTotal > 0 ? ((Number(st?.hits) / stTotal) * 100).toFixed(1) + '%' : '—'
  const hostStats = host?.host ?? {}
  const perf = perfInfo()
  const l2 = s?.l2
  const warm = s?.warm
  const sel = readSelectionStats()
  const selRts = sel?.readTextSelection
  const selSt = sel?.selectedText
  const selRead = sel?.readText

  const onReset = (): void => {
    const cur = readStats()
    if (cur !== undefined) {
      cur.hits = 0
      cur.misses = 0
      cur.evictions = 0
      cur.missMs = 0
      cur.lastMissMs = 0
      if (cur.settled) {
        cur.settled.hits = 0
        cur.settled.misses = 0
        cur.settled.evictions = 0
      }
      if (cur.l2) cur.l2.hits = 0
      if (cur.warm) {
        cur.warm.calls = 0
        cur.warm.hits = 0
      }
    }
    const sp = readSelectionStats()
    if (sp) {
      for (const key of ['readTextSelection', 'selectedText'] as const) {
        const t = sp[key]
        if (t) {
          t.calls = 0
          t.ms = 0
          t.maxMs = 0
        }
      }
      if (sp.readText) {
        sp.readText.calls = 0
        sp.readText.fastHits = 0
        sp.readText.slowHits = 0
        sp.readText.ms = 0
        sp.readText.maxMs = 0
      }
    }
    noiseCount = 0
    ltCount = 0
    ltTotalMs = 0
    ltMax = 0
    longTasks.length = 0
    recentErrors.length = 0
    setTick((v) => v + 1)
  }

  return React.createElement(
    'div',
    { style: { maxWidth: 760 } },
    React.createElement('h3', { style: titleStyle }, '⚡ DSH 桌面端渲染性能诊断'),
    React.createElement(
      'div',
      { style: cardStyle },
      React.createElement('div', { style: titleStyle }, '公式渲染缓存'),
      React.createElement(
        'div',
        { style: { marginBottom: 6 } },
        s
          ? '状态：已启用（补丁修订 ' + (s.rev ?? '?') + '，KaTeX ' + (s.katex || '?') + '，' + (s.mode ?? '?') + ' 模式）'
          : '状态：未生效（刷新页面后加载补丁）',
      ),
      React.createElement(
        'table',
        { style: tableStyle },
        React.createElement(
          'tbody',
          null,
          row('缓存命中 / 未命中', s ? s.hits + ' / ' + s.misses : '—'),
          row('命中率', rate),
          row('缓存条目 / 上限', s ? s.entries + ' / ' + s.max : '—'),
          row('估算权重 / 上限', s ? s.weight.toLocaleString() + ' / ' + s.maxWeight.toLocaleString() : '—'),
          row('淘汰次数', s ? String(s.evictions) : '—'),
          row('未命中总耗时 / 最近一次', s ? s.missMs.toFixed(1) + ' ms / ' + s.lastMissMs.toFixed(1) + ' ms' : '—'),
          row(
            '整消息 settle 缓存',
            st?.enabled ? '已启用 · ' + (st.hits ?? 0) + ' / ' + (stTotal) + '（' + stRate + '）' : (s ? '未启用' : '—'),
          ),
          row('settle 缓存条目 / 权重', st?.enabled ? (st?.entries ?? 0) + ' / ' + (st?.weight ?? 0).toLocaleString() : '—'),
          row('当前页面公式数 / DOM 节点', page.katexCount + ' / ' + page.nodeCount.toLocaleString()),
          row('视口跳过样式', page.styleOn ? '已启用' : '未启用'),
        ),
      ),
      React.createElement(
        'p',
        { style: { fontSize: 12, opacity: 0.65, margin: '8px 0 0' } },
        '切回已打开过的会话时：未命中数不应增长，命中次数增加即为缓存生效。',
      ),
      React.createElement(
        'div',
        { style: { marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' } },
        React.createElement('button', { type: 'button', onClick: onReset, style: buttonStyle }, '清零客户端计数'),
        React.createElement(
          'button',
          {
            type: 'button',
            style: buttonStyle,
            onClick: () => {
              try {
                void navigator.clipboard.writeText(
                  JSON.stringify(
                    { browser: readStats(), selection: readSelectionStats(), page, perf, l2, warm, bench: benchResult, warmed: warmed.size, errors: recentErrors, noise: noiseCount },
                    null,
                    2,
                  ),
                )
                setCopied('已复制')
                window.setTimeout(() => setCopied(''), 1500)
              } catch {
                setCopied('复制失败')
              }
            },
          },
          '复制统计',
        ),
        copied ? React.createElement('span', { style: { fontSize: 12, opacity: 0.7, alignSelf: 'center' } }, copied) : null,
      ),
    ),
    React.createElement(
      'div',
      { style: cardStyle },
      React.createElement('div', { style: titleStyle }, '引用文本优化（选区 / 引用）'),
      React.createElement(
        'div',
        { style: { marginBottom: 6 } },
        sel
          ? '状态：已启用（补丁修订 ' + (sel.rev ?? '?') + '，A 扫描收窄' + (sel.filter ? '开' : '关') + '，B 点击复用' + (sel.fastRead ? '开' : '关') + '）'
          : '状态：未生效（刷新页面后加载补丁）',
      ),
      React.createElement(
        'table',
        { style: tableStyle },
        React.createElement(
          'tbody',
          null,
          row('A 候选扫描收窄', sel?.filter ? '已启用' : (sel ? '未启用' : '—')),
          row('B 点击引用复用', sel?.fastRead ? '已启用' : (sel ? '未启用' : '—')),
          row(
            'readTextSelection 调用 / 总耗时 / 最大',
            selRts
              ? (selRts.calls ?? 0) + ' / ' + Number(selRts.ms ?? 0).toFixed(1) + ' ms / ' + Number(selRts.maxMs ?? 0).toFixed(1) + ' ms'
              : '—',
          ),
          row(
            'selectedText 调用 / 总耗时 / 最大',
            selSt
              ? (selSt.calls ?? 0) + ' / ' + Number(selSt.ms ?? 0).toFixed(1) + ' ms / ' + Number(selSt.maxMs ?? 0).toFixed(1) + ' ms'
              : '—',
          ),
          row(
            '点击引用 readText 调用 / 快速命中 / 回退全量',
            selRead ? (selRead.calls ?? 0) + ' / ' + (selRead.fastHits ?? 0) + ' / ' + (selRead.slowHits ?? 0) : '—',
          ),
          row(
            'readText 总耗时 / 最大',
            selRead
              ? Number(selRead.ms ?? 0).toFixed(1) + ' ms / ' + Number(selRead.maxMs ?? 0).toFixed(1) + ' ms'
              : '—',
          ),
        ),
      ),
      React.createElement(
        'p',
        { style: { fontSize: 12, opacity: 0.65, margin: '8px 0 0' } },
        '在目标长会话里框选并点击“引用文本”：B 生效时「快速命中」应增加，而 readTextSelection 不应随这次点击增加；A 生效时松手阶段的 readTextSelection 最大耗时应明显下降。',
      ),
    ),
    React.createElement(
      'div',
      { style: cardStyle },
      React.createElement('div', { style: titleStyle }, '运行时健康 / 加速层'),
      React.createElement(
        'table',
        { style: tableStyle },
        React.createElement(
          'tbody',
          null,
          row('长任务（累计 次 / ms）', perf.ltTotal + ' / ' + perf.ltTotalMs),
          row('最近 30s 长任务（次 / ms）', perf.ltRecent + ' / ' + perf.ltRecentMs),
          row('最长一条长任务', perf.ltMax + ' ms'),
          row('JS 堆占用', perf.heapMB === null ? '—' : perf.heapMB + ' MB'),
          row('前端错误 / 噪声（ResizeObserver）', recentErrors.length + ' / ' + perf.noise),
          row(
            'L2 持久化（localStorage）',
            l2 && l2.enabled !== false
              ? '已启用 · 命中 ' + (l2.hits ?? 0) + ' / 写入 ' + (l2.writes ?? 0) + ' / 配额错误 ' + (l2.quotaErrors ?? 0)
              : '未启用',
          ),
          row(
            'L2 占用（条数 / 字节）',
            l2
              ? (l2.keys ?? 0) + ' / ' + Number(l2.bytes ?? 0).toLocaleString() + '（上限 ' + Number(l2.max ?? 0).toLocaleString() + '）'
              : '—',
          ),
          row(
            '流式预热（调用 / 命中 / 已预热候选）',
            (warm?.calls ?? 0) + ' / ' + (warm?.hits ?? 0) + ' / ' + warmed.size,
          ),
          row(
            '帧率采样（10s）',
            benchRunning
              ? '采样中… ' + Math.round(benchProgress * 100) + '%'
              : benchResult
                ? benchResult.avgFps + ' fps · p95 ' + benchResult.p95 + 'ms · max ' + benchResult.max +
                  'ms · >50ms 帧 ' + benchResult.jank + ' · longtask +' + benchResult.ltCount + '/' + benchResult.ltMs + 'ms'
                : '—',
          ),
        ),
      ),
      React.createElement(
        'div',
        { style: { marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' } },
        React.createElement(
          'button',
          {
            type: 'button',
            style: buttonStyle,
            onClick: () => {
              startFrameBench(BENCH_MS)
              setTick((v) => v + 1)
            },
          },
          benchRunning ? '采样中…' : '采样 10 秒帧率',
        ),
      ),
      React.createElement(
        'p',
        { style: { fontSize: 12, opacity: 0.65, margin: '8px 0 0' } },
        '帧率采样期间请保持窗口可见，可顺手滚动做 A/B 对比。',
      ),
    ),
    React.createElement(
      'div',
      { style: cardStyle },
      React.createElement('div', { style: titleStyle }, 'Host 注入状态（/render-perf-status）'),
      host === null
        ? React.createElement('div', null, hostError ? '读取失败：' + hostError : '读取中…')
        : React.createElement(
            'table',
            { style: tableStyle },
            React.createElement(
              'tbody',
              null,
              row('最近原因', String(hostStats.lastReason || '—')),
              row('最近命中函数', String(hostStats.lastFunction || '—')),
              row('settle 注入', hostStats.lastSettled ? '已注入' : String(hostStats.lastSettledReason || '未注入')),
              row(
                '选区优化注入（A/B）',
                host?.selectionPatch?.applied === true
                  ? '已注入：A ' + (host.selectionPatch.filter === true ? '✓' : '✗') + ' / B ' + (host.selectionPatch.fastRead === true ? '✓' : '✗')
                  : String(host?.selectionPatch?.reason || '未注入'),
              ),
              row(
                '请求 / 已打补丁 / 未命中锚点',
                String(hostStats.requests ?? 0) + ' / ' + String(hostStats.patched ?? 0) + ' / ' + String(hostStats.missedAnchor ?? 0),
              ),
              row('最近字节', String(hostStats.lastBytes ?? 0) + ' → ' + String(hostStats.lastPatchedBytes ?? 0)),
              row('版本', host?.plugin + ' ' + host?.version + ' · 修订 ' + host?.revision),
            ),
          ),
    ),
  )
}
