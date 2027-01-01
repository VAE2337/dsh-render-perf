/**
 * 「引用文本」选区链路运行时补丁（DSH 0.4.0-rc.2 的 @deepseek-ai/dsh-client-ui-chat/lib/client.js）。
 *
 * 只做两件事（外加只读统计）：
 *
 * A. readTextSelection 的候选过滤顺序调整
 *    原实现：for (candidate of root.querySelectorAll('[data-text-interaction-source]'))
 *              if (!isEnabledSource(root, candidate) || !isAssistantProseSource(candidate)
 *                  || turnOf(candidate, root) !== turn) continue
 *    isEnabledSource 会逐级 getComputedStyle，对长会话里所有历史消息的文本源都要付费。
 *    改为先判便宜的 turn / assistant prose，再对当前 turn 的少量候选做可见性检查。
 *    三个条件均为纯判定，逻辑等价（只是短路顺序变化）。
 *
 * B. 点击“引用文本”时复用松手时算好的文本
 *    原 readText() 每次都用 forceRecheckText=true 再跑一遍 readTextSelection + selectedText。
 *    若 DOM 版本未变（verifiedVersion === 当前 domVersion）、当前会话没有正在流式输出的行
 *    （避免 observer 刚挂载前的流式变更竞态），且实时 DOM 选区的 start/end 容器与偏移和
 *    已校验的 range 完全一致，直接复用 current.text；任一条件不满足就回退原
 *    available(..., true, ...) 路径，选区或内容变化不会读到旧文本。
 *
 * 所有替换都是结构化锚点；任一锚点失配只跳过该项并记录原因，不会破坏原代码。
 */

/** 桌面端客户端全局统计对象名（与公式缓存的 __DSH_RENDER_PERF__ 分开）。 */
export const SELECTION_MARKER = '__DSH_SEL_PERF__'

/** 选区补丁修订号。 */
export const SELECTION_REVISION = '11'

/** 各子补丁标记注释：用于幂等判断与自检。 */
export const SELECTION_PART_MARKERS = {
  prelude: '/*__dshSelP__*/',
  filter: '/*__dshSelA__*/',
  fastRead: '/*__dshSelB__*/',
  timing: '/*__dshSelT__*/',
} as const

/** 补丁选项。 */
export interface SelectionPatchOptions {
  /** 默认启用；false 时原样返回。 */
  enabled?: boolean
}

/** 补丁结果。 */
export interface SelectionPatchResult {
  /** 最终代码（完全失败时等于入参）。 */
  code: string
  /** 至少应用了一项（或已是补丁态）。 */
  applied: boolean
  /** A：候选过滤顺序调整是否生效。 */
  filter: boolean
  /** B：点击引用快速复用是否生效。 */
  fastRead: boolean
  /** 只读计时包装是否生效。 */
  timing: boolean
  /** 未完全应用时的原因摘要 / already-patched。 */
  reason?: string
  /** 失配的子项名称。 */
  failed?: string[]
}

const MARK = SELECTION_PART_MARKERS

/**
 * A 的锚点：for(const candidate of root.querySelectorAll(`[data-text-interaction-source]`)){if(!isEnabledSource(root,candidate)||!isAssistantProseSource(candidate)||turnOf(candidate,root)!==turn)continue;
 * 捕获组：1=候选变量 2=根容器变量 3=turnOf 函数名 4=turn 变量名。
 */
const FILTER_RE = /for\(const ([A-Za-z_$][\w$]*) of ([A-Za-z_$][\w$]*)\.querySelectorAll\(`\[data-text-interaction-source\]`\)\)\{if\(!isEnabledSource\(\2,\1\)\|\|!isAssistantProseSource\(\1\)\|\|([A-Za-z_$][\w$]*)\(\1,\2\)!==([A-Za-z_$][\w$]*)\)continue;/

/**
 * B 的锚点：readText 回调里对 available 的强制复检调用。
 * 捕获组：1=available 函数名。
 */
const READTEXT_COND_RE = /if\(root===null\|\|current===null\|\|!([A-Za-z_$][\w$]*)\(root,current,domVersion\.current,true,readMarkdown\)\)return null;/

/** 注入运行时的锚点：useTextInteraction 函数声明。 */
const HOOK_ANCHOR = 'function useTextInteraction('

/** readTextSelection / selectedText 函数头（用于计时包装）。 */
const RTS_FN_RE = /function readTextSelection\(([A-Za-z_$][\w$]*(?:,[A-Za-z_$][\w$]*)*)\)\{/
const ST_FN_RE = /function selectedText\(([A-Za-z_$][\w$]*(?:,[A-Za-z_$][\w$]*)*)\)\{/

/** 统计用运行时 + B 的快速复用 helper；flags 用占位符，最后按实际生效结果替换。 */
const RUNTIME_PRELUDE =
  MARK.prelude +
  'const __dshSelNow=typeof performance!=="undefined"&&performance.now?function(){return performance.now()}:function(){return Date.now()},' +
  '__dshSelPerf=globalThis.' + SELECTION_MARKER + '||(globalThis.' + SELECTION_MARKER + '={rev:"' + SELECTION_REVISION +
  '",patched:true,filter:@filter@,fastRead:@fastRead@,timing:@timing@,' +
  'readTextSelection:{calls:0,ms:0,maxMs:0},selectedText:{calls:0,ms:0,maxMs:0},' +
  'readText:{calls:0,fastHits:0,slowHits:0,ms:0,maxMs:0}});' +
  'function __dshSelReadText(root,current,version,readMarkdown,available){' +
  'const __S=__dshSelPerf.readText,__t=__dshSelNow();__S.calls++;try{' +
  'if(current!==null&&current.text!==null&&current.verifiedVersion===version&&current.selection!==null&&current.selection!==void 0&&' +
  '!(root.querySelector&&root.querySelector(`[data-streaming],[data-running],[data-state="running"],[data-state="preparing"]`))){' +
  'const __d=root.ownerDocument,__w=__d&&__d.defaultView,__l=__w&&__w.getSelection();' +
  'if(__l!==null&&__l!==void 0&&__l.rangeCount===1&&!__l.isCollapsed){' +
  'const __lr=__l.getRangeAt(0),__sr=current.selection.range;' +
  'if(__lr.startContainer===__sr.startContainer&&__lr.startOffset===__sr.startOffset&&__lr.endContainer===__sr.endContainer&&__lr.endOffset===__sr.endOffset&&' +
  'available(root,current,version,false,readMarkdown)){__S.fastHits++;return true}' +
  '}}__S.slowHits++;return available(root,current,version,true,readMarkdown)' +
  '}finally{const __e=__dshSelNow()-__t;__S.ms+=__e;if(__e>__S.maxMs)__S.maxMs=__e}}'

/** 统计是只读辅助：即使包装失败，A 仍可单独生效。 */
function wrapTimedFunction(
  code: string,
  fnName: string,
  coreName: string,
  statKey: 'readTextSelection' | 'selectedText',
): { code: string; ok: boolean } {
  const re = new RegExp('function ' + fnName + '\\(([A-Za-z_$][\\w$]*(?:,[A-Za-z_$][\\w$]*)*)\\)\\{')
  const match = re.exec(code)
  if (match === null) return { code, ok: false }
  if (code.includes('function ' + coreName + '(')) return { code, ok: false }
  const params = match[1] as string
  const args = params.split(',').map(part => part.trim()).join(',')
  const renamed = 'function ' + coreName + '(' + params + '){'
  // 先改原名（声明处），再在其前插入包装函数，避免递归包装。
  let next = code.slice(0, match.index) + renamed + code.slice(match.index + match[0].length)
  const wrapper =
    MARK.timing + 'function ' + fnName + '(' + params + '){' +
    'const __t=__dshSelNow();try{return ' + coreName + '(' + args + ')}' +
    'finally{const __d=__dshSelNow()-__t,__s=__dshSelPerf.' + statKey + ';' +
    '__s.calls++;__s.ms+=__d;if(__d>__s.maxMs)__s.maxMs=__d}}'
  next = next.slice(0, match.index) + wrapper + next.slice(match.index)
  return { code: next, ok: true }
}

/**
 * 对聊天客户端 bundle（或包含它的组合 bundle）应用选区补丁。
 * @param source - bundle 源码。
 * @param options - 选项（enabled=false 时直接返回原样）。
 * @returns 补丁结果与各子项状态。
 */
export function applySelectionPatch(source: string, options: SelectionPatchOptions = {}): SelectionPatchResult {
  if (options.enabled === false) {
    return { code: source, applied: false, filter: false, fastRead: false, timing: false, reason: 'disabled' }
  }
  if (source.includes(MARK.prelude) || source.includes(MARK.filter) || source.includes(MARK.fastRead)) {
    return {
      code: source,
      applied: true,
      filter: source.includes(MARK.filter),
      fastRead: source.includes(MARK.fastRead),
      timing: source.includes(MARK.timing),
      reason: 'already-patched',
    }
  }

  let code = source
  const failed: string[] = []

  const filterMatch = FILTER_RE.exec(source)
  const fastMatch = READTEXT_COND_RE.exec(source)
  const hookOk = countOccurrences(source, HOOK_ANCHOR) === 1
  const rtsMatch = RTS_FN_RE.exec(source)
  const stMatch = ST_FN_RE.exec(source)

  const wantInstrument = hookOk && (fastMatch !== null || rtsMatch !== null || stMatch !== null)
  let preludeInjected = false
  if (wantInstrument) {
    const hookIndex = source.indexOf(HOOK_ANCHOR)
    code = code.slice(0, hookIndex) + RUNTIME_PRELUDE + code.slice(hookIndex)
    preludeInjected = true
  }

  // A：调整候选过滤顺序
  let filterOk = false
  if (filterMatch !== null) {
    const [whole, candidate, rootVar, turnOfFn, turnVar] = filterMatch
    const replacement =
      MARK.filter + 'for(const ' + candidate + ' of ' + rootVar + '.querySelectorAll(`[data-text-interaction-source]`)){' +
      'if(' + turnOfFn + '(' + candidate + ',' + rootVar + ')!==' + turnVar +
      '||!isAssistantProseSource(' + candidate + ')' +
      '||!isEnabledSource(' + rootVar + ',' + candidate + '))continue;'
    if (code.includes(whole)) {
      code = code.replace(whole, () => replacement)
      filterOk = true
    } else {
      failed.push('filter')
    }
  } else {
    failed.push('filter')
  }

  // B：点击引用快速复用
  let fastOk = false
  if (fastMatch !== null && preludeInjected) {
    const [whole, availableFn] = fastMatch
    const replacement =
      MARK.fastRead + 'if(root===null||current===null||!__dshSelReadText(root,current,domVersion.current,readMarkdown,' +
      availableFn + '))return null;'
    if (code.includes(whole)) {
      code = code.replace(whole, () => replacement)
      fastOk = true
    } else {
      failed.push('fastRead')
    }
  } else {
    failed.push('fastRead')
  }

  // 只读计时包装：readTextSelection / selectedText
  let timingOk = false
  if (preludeInjected) {
    let timingCode = code
    let timingCount = 0
    const r = wrapTimedFunction(timingCode, 'readTextSelection', '__dshSelReadTextSelectionCore', 'readTextSelection')
    if (r.ok) {
      timingCode = r.code
      timingCount++
    }
    const s = wrapTimedFunction(timingCode, 'selectedText', '__dshSelSelectedTextCore', 'selectedText')
    if (s.ok) {
      timingCode = s.code
      timingCount++
    }
    if (timingCount > 0) {
      code = timingCode
      timingOk = true
    }
    if (timingCount < (rtsMatch !== null ? 1 : 0) + (stMatch !== null ? 1 : 0)) failed.push('timing')
  } else {
    failed.push('timing')
  }

  if (preludeInjected) {
    code = code
      .replace('filter:@filter@', 'filter:' + (filterOk ? 'true' : 'false'))
      .replace('fastRead:@fastRead@', 'fastRead:' + (fastOk ? 'true' : 'false'))
      .replace('timing:@timing@', 'timing:' + (timingOk ? 'true' : 'false'))
  }

  const applied = filterOk || fastOk || timingOk
  if (!applied) {
    return {
      code: source,
      applied: false,
      filter: false,
      fastRead: false,
      timing: false,
      reason: failed.length > 0 ? 'anchor-not-found:' + failed.join(',') : 'anchor-not-found',
      failed,
    }
  }
  const reason = failed.length === 0 ? 'patched' : 'partial:' + failed.join(',')
  return { code, applied: true, filter: filterOk, fastRead: fastOk, timing: timingOk, reason, failed: failed.length > 0 ? failed : undefined }
}

/** 统计字面量子串出现次数（不依赖正则）。 */
function countOccurrences(text: string, needle: string): number {
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at < 0) return count
    count++
    from = at + needle.length
  }
}
