/**
 * 运行时逻辑单测：用一份「与真实 bundle 锚点形状一致」的最小 fixture，
 * 跑 applyPatch 后在 Node 里执行注入的运行时，验证缓存语义。
 *   node scripts/unit-test.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { applyPatch, PATCH_REVISION } from '../lib/patch.js'
import { applySelectionPatch } from '../lib/selection-patch.js'
import { RENDER_PERF_STYLES, injectStyles } from '../lib/styles.js'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const fixture = `
let katex={version:'test-katex-1.0',renderToString:function(t,o){if(t==='BOOM')throw new Error('boom');if(t==='BIGTEX')return '<span class="katex"><span class="katex-html" aria-hidden="true"><span class="mord mathnormal">x</span></span></span>';return '<k d="'+(o.displayMode?1:0)+'">'+t+'</k>'}};
let __katexCalls=0;
function DOMParser(){}
DOMParser.prototype.parseFromString=function(html){const m=/<k d="(\\d)">(.*?)<\\/k>/.exec(html);const tag=m?(m[1]==='1'?'D':'I')+m[2]:'ERR';const nodes=[{tag:tag}];return {body:{childNodes:nodes,querySelectorAll:function(){return ['x','y','z']}}}};
function domToReact(node,i){return {t:'node',tag:node.tag,k:i}}
const react_jsx_runtime={jsx:function(type,props){return {t:'jsx',type:type,props:props}}};
let __parseCalls=0;
function parseGfmWithMath(text){__parseCalls++;if(text==='throw')throw new Error('parse fail');return {children:[{position:{start:{offset:0}},value:text}]}}
function createReferenceTargets(){return {}}
function collectReferenceTargets(){}
function renderBlocks(nodes,ctx){return nodes.map(function(n){return {t:'block',text:n.value,labels:ctx.labels&&ctx.labels.code&&ctx.labels.code.copyLabel,streaming:ctx.streaming,interaction:ctx.textInteractionSource===true}})}
function wrapBlockChildren(blocks){return blocks}
function renderFootnoteSection(ctx){return null}
function renderTexToReact(value,displayMode){let html;try{html=katex.renderToString(value,{displayMode,throwOnError:true})}catch(error){try{html=katex.renderToString(value,{displayMode,strict:\`ignore\`,throwOnError:false})}catch{return (0,react_jsx_runtime.jsx)(\`span\`,{className:\`katex-error\`,style:{color:\`#cc0000\`},title:String(error),children:value})}}return[...new DOMParser().parseFromString(html,\`text/html\`).body.childNodes].map(domToReact)}
function renderSettled(text,labels,fileMentions,pathImages,omitHtml,textInteractionSource){const root=parseGfmWithMath(text);const targets=createReferenceTargets();collectReferenceTargets(root.children,targets);const context={streaming:false,labels,fileMentions,pathImages,omitHtml,textInteractionSource,targets,footnoteOrder:[],footnoteCounts:new Map};const blocks=wrapBlockChildren(renderBlocks(root.children.map((node,index)=>({node,key:node.position?.start.offset??-(index+1)})),context),false);const section=renderFootnoteSection(context);return section===null?blocks:[...blocks,\`
\`,section]}
`

let failures = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok  ', name)
  else {
    failures++
    console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra))
  }
}

function run(options) {
  const r = applyPatch(fixture, options)
  if (!r.applied || !r.settled) throw new Error('patch failed: ' + JSON.stringify({ applied: r.applied, reason: r.reason, settled: r.settled, settledReason: r.settledReason }))
  // 用 vm 在独立上下文执行；fixture 自带全部依赖
  const src = r.code + '\n;return {renderTexToReact,renderSettled,stats:globalThis.__DSH_RENDER_PERF__}'
  const fn = new Function(src)
  return fn()
}

console.log('=== 公式缓存 ===')
{
  const m = run({ mode: 'element' })
  const s = m.stats
  const a = m.renderTexToReact('x^2', false)
  check('首次 miss', s.misses === 1 && s.hits === 0, s)
  const b = m.renderTexToReact('x^2', false)
  check('二次 hit 且返回同一数组', s.hits === 1 && a === b)
  check('entry 权重计入', s.weight > 0 && s.entries === 1, s)
  m.renderTexToReact('x^2', true)
  check('displayMode 不同算 miss', s.misses === 2 && s.hits === 1, s)
  const err = m.renderTexToReact('BOOM', false)
  check('错误分支返回 span 且不缓存', err && err.t === 'jsx' && s.misses === 3, { err, s })
  m.renderTexToReact('BOOM', false)
  check('错误分支再次走 miss', s.misses === 4, s)
  check('统计对象在 globalThis', typeof globalThis.__DSH_RENDER_PERF__ === 'object' && s.rev === PATCH_REVISION)
}

console.log('=== 公式缓存 LRU / 预算 ===')
{
  const m = run({ mode: 'element', maxEntries: 2 })
  const s = m.stats
  m.renderTexToReact('a', false)
  m.renderTexToReact('b', false)
  m.renderTexToReact('a', false) // 续期 a；b 变最旧
  m.renderTexToReact('c', false) // 应淘汰 b
  check('淘汰发生', s.evictions === 1 && s.entries === 2, s)
  const before = s.hits
  m.renderTexToReact('a', false)
  check('a 仍在缓存（LRU 续期生效）', s.hits === before + 1, s)
  const before2 = s.hits
  m.renderTexToReact('b', false)
  check('b 已被淘汰（重新 miss）', s.hits === before2 && s.misses === 4, s)
}
{
  const m = run({ mode: 'element', maxWeight: 200, entryMaxWeight: 1000 })
  const s = m.stats
  m.renderTexToReact('aaa', false) // weight = html.length + 32*3 ≈ 120
  check('权重超限前正常缓存', s.entries === 1, s)
  m.renderTexToReact('bbb', false)
  check('总权重超限触发淘汰', s.evictions >= 1 && s.entries <= 1, s)
}
{
  const m = run({ mode: 'element', entryMaxWeight: 10 })
  const s = m.stats
  m.renderTexToReact('aaa', false)
  check('单条超限不缓存', s.entries === 0 && s.weight === 0, s)
}

console.log('=== 整消息 settle 缓存 ===')
{
  const m = run({ mode: 'element' })
  const s = m.stats
  const labels = { code: { copyLabel: '复制', copiedLabel: '已复制' } }
  const mentions = []
  const images = []
  const o1 = m.renderSettled('hello', labels, mentions, images, false)
  check('首次 settle miss', s.settled.misses === 1 && s.settled.hits === 0, s.settled)
  const o2 = m.renderSettled('hello', labels, mentions, images, false)
  check('同 text/labels 命中且复用同一数组', s.settled.hits === 1 && o1 === o2, s.settled)
  const labels2 = { code: { copyLabel: '复制', copiedLabel: '已复制' } }
  const o3 = m.renderSettled('hello', labels2, mentions, images, false)
  check('labels 新对象但内容相同 → 命中（结构签名）', s.settled.hits === 2 && o3 === o1, s.settled)
  const labels3 = { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } }
  m.renderSettled('hello', labels3, mentions, images, false)
  check('labels 内容变化 → 失效重新渲染', s.settled.misses === 2, s.settled)
  m.renderSettled('hello', labels, mentions, [], false)
  check('fileMentions 身份变化 → 失效', s.settled.misses === 3, s.settled)
  m.renderSettled('hello', labels, mentions, images, true)
  check('omitHtml 变化 → 失效', s.settled.misses === 4, s.settled)
  m.renderSettled('world', labels, mentions, images, false)
  check('不同 text 另算一条', s.settled.entries >= 2, s.settled)
  // pathImages 跨挂载是同形状的新对象（resolve 闭包）：应视为等价命中
  const pi1 = { resolve: (v) => '/media/' + v }
  const pi2 = { resolve: (v) => '/media/' + v }
  const before = s.settled.misses
  const p1 = m.renderSettled('img', labels, undefined, pi1, false)
  const p2 = m.renderSettled('img', labels, undefined, pi2, false)
  check('pathImages 新对象同形 → 命中', p1 === p2 && s.settled.misses === before + 1, s.settled)
  m.renderSettled('img', labels, { resolve () { return null } }, pi1, false)
  check('fileMentions 由 undefined 变为已定义 → 失效', s.settled.misses === before + 2, s.settled)
  let threw = false
  try {
    m.renderSettled('throw', labels, mentions, images, false)
  } catch {
    threw = true
  }
  check('原函数抛错行为不变', threw)
}

console.log('=== cacheSettled=false ===')
{
  const r = applyPatch(fixture, { mode: 'element', cacheSettled: false })
  check('关闭时不注入 settle 补丁', r.applied === true && r.settled === false)
  check('关闭时无 __dshRSK 注入', !r.code.includes('__dshRSK'))
}

console.log('=== 整消息 settle 缓存：textInteractionSource（0.4.0-rc.1 第 6 参）===')
{
  const m = run({ mode: 'element' })
  const s = m.stats
  const labels = { code: { copyLabel: '复制', copiedLabel: '已复制' } }
  const a = m.renderSettled('link text', labels, undefined, undefined, false)
  check('缺省第 6 参（undefined）首次 miss，结果 interaction=false', s.settled.misses === 1 && !!a[0] && a[0].interaction === false, a)
  const b = m.renderSettled('link text', labels, undefined, undefined, false, false)
  check('显式 false 与缺省同 key → 命中', s.settled.hits === 1 && b === a, s.settled)
  const c = m.renderSettled('link text', labels, undefined, undefined, false, true)
  check('textInteractionSource 变化 → 不串缓存（miss，结果 interaction=true）', s.settled.misses === 2 && c !== a && !!c[0] && c[0].interaction === true, c)
  const d = m.renderSettled('link text', labels, undefined, undefined, false, true)
  check('同 true 再次 → 命中', s.settled.hits === 2 && d === c, s.settled)
  const e = m.renderSettled('link text', labels, undefined, undefined, false, false)
  check('切回 false → 命中旧条目', s.settled.hits === 3 && e === a, s.settled)
}

console.log('=== 整消息 settle 缓存：旧 5 参数签名兼容 ===')
{
  const f5 = fixture
    .replace('function renderSettled(text,labels,fileMentions,pathImages,omitHtml,textInteractionSource){', 'function renderSettled(text,labels,fileMentions,pathImages,omitHtml){')
    .replace('omitHtml,textInteractionSource,targets', 'omitHtml,targets')
  const r = applyPatch(f5, { mode: 'element' })
  check('5 参数函数仍可注入 settle 缓存', r.applied === true && r.settled === true, r.settledReason)
  const m = new Function(r.code + '\n;return {renderSettled,stats:globalThis.__DSH_RENDER_PERF__}')()
  const labels = { code: { copyLabel: '复制', copiedLabel: '已复制' } }
  const a = m.renderSettled('legacy', labels, undefined, undefined, false)
  const b = m.renderSettled('legacy', labels, undefined, undefined, false)
  check('5 参数旧版命中仍正常', m.stats.settled.hits === 1 && a === b, m.stats.settled)
}

console.log('=== L2 持久化（localStorage）===')
{
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  }
  const m1 = run({ mode: 'element' })
  const r1 = m1.renderTexToReact('l2-probe', false)
  check('首次编译写入 L2', m1.stats.l2.writes === 1 && m1.stats.l2.bytes > 0, m1.stats.l2)
  const m2 = run({ mode: 'element' })
  const r2 = m2.renderTexToReact('l2-probe', false)
  check('换一次运行（模拟刷新）从 L2 命中、免编译', m2.stats.l2.hits === 1 && m2.stats.misses === 1 && m2.stats.hits === 0, m2.stats.l2)
  check('L2 命中返回元素等价', JSON.stringify(r1) === JSON.stringify(r2))
  const off = applyPatch(fixture, { mode: 'element', useL2: false })
  check('useL2=false 不注入 L2', off.applied && !off.code.includes('__dshRPL2h'))
  delete globalThis.localStorage
}

console.log('=== html 模式（试验）===')
{
  const m = run({ mode: 'html' })
  const s = m.stats
  const a = m.renderTexToReact('h^2', false)
  check('html 首次 miss', s.misses === 1 && s.hits === 0, s)
  check(
    'html 返回带 dangerouslySetInnerHTML 的 span',
    !!a && a.t === 'jsx' && a.props && a.props.dangerouslySetInnerHTML &&
      typeof a.props.dangerouslySetInnerHTML.__html === 'string' && a.props.dangerouslySetInnerHTML.__html.includes('h^2'),
    a,
  )
  const b = m.renderTexToReact('h^2', false)
  check('html 二次 hit 且仍是 span', s.hits === 1 && !!b && b.t === 'jsx')
  const c = run({ mode: 'html' })
  c.renderTexToReact('h^2', true)
  const cs = c.stats
  const both = c.renderTexToReact('h^2', false)
  check('html 两种 displayMode key 独立', !!both && cs.misses === 2 && cs.hits === 0, cs)
  c.renderTexToReact('h^2', true)
  check('html displayMode=true 命中', cs.hits === 1 && cs.misses === 2, cs)
}

console.log('=== L2 压缩 / 新前缀 / 双哈希 ===')
{
  const store = new Map()
  store.set('dshRP2:index', '[]')
  store.set('dshRP2:legacykey', '<old>')
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
  const rawBIG = '<span class="katex"><span class="katex-html" aria-hidden="true"><span class="mord mathnormal">x</span></span></span>'
  const m1 = run({ mode: 'element' })
  const r1 = m1.renderTexToReact('BIGTEX', false)
  const dataKeys = [...store.keys()].filter((k) => k.startsWith('dshRP3:') && k !== 'dshRP3:index')
  const stored = dataKeys.length === 1 ? store.get(dataKeys[0]) : ''
  check('升级到 dshRP3 前缀并清掉旧 dshRP2 键', dataKeys.length === 1 && !store.has('dshRP2:index') && !store.has('dshRP2:legacykey'), [...store.keys()])
  check('L2 压缩生效（含 token 且明显更短）', stored.includes('\u0001') && stored.length < rawBIG.length * 0.7, { len: stored.length, raw: rawBIG.length })
  const k1 = dataKeys[0]
  check('哈希是双段 + 长度（格式 a.b.c）', /^[0-9a-z]+\.[0-9a-z]+\.[0-9a-z]+$/.test(k1.replace('dshRP3:', '')), k1)
  const m2 = run({ mode: 'element' })
  const r2 = m2.renderTexToReact('BIGTEX', false)
  check(
    '压缩内容可逆，跨运行从 L2 命中且结果等价',
    m2.stats.l2.hits === 1 && m2.stats.l2.writes === 0 && JSON.stringify(r1) === JSON.stringify(r2),
    { l2: m2.stats.l2, r1, r2, stored: JSON.stringify(stored) },
  )
  delete globalThis.localStorage
}

console.log('=== L2 配额回退 ===')
{
  const store = new Map()
  let throwOnce = 0
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      if (throwOnce > 0 && !String(k).endsWith(':index')) {
        throwOnce--
        throw new Error('QuotaExceededError')
      }
      store.set(k, String(v))
    },
    removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
  const m = run({ mode: 'element' })
  const s = m.stats
  m.renderTexToReact('quota-formula-1', false)
  m.renderTexToReact('quota-formula-2', false)
  m.renderTexToReact('quota-formula-3', false)
  check('配额正常时写入 3 条', s.l2.writes === 3 && s.l2.keys >= 3, s.l2)
  throwOnce = 1
  m.renderTexToReact('quota-formula-4', false)
  check(
    '配额异常：计 quotaErrors、淘汰旧条目后重试成功',
    s.l2.quotaErrors === 1 && s.l2.enabled !== false && s.l2.evicted >= 1 && s.l2.writes === 4,
    s.l2,
  )
  delete globalThis.localStorage
}

console.log('=== 流式预热统计 ===')
{
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
  const m = run({ mode: 'element' })
  const s = m.stats
  const warm = globalThis.__DSH_RENDER_PERF_WARM__
  check('warm 入口存在', typeof warm === 'function')
  warm('warm-probe', false)
  check('warm 调用计数且预热不写 L2', s.warm.calls === 1 && s.misses === 1 && s.entries === 1 && s.l2.writes === 0, { warm: s.warm, l2: s.l2 })
  m.renderTexToReact('warm-probe', false)
  check('预热条目被正常渲染命中并记 warm.hits', s.hits === 1 && s.warm.hits === 1, s)
  m.renderTexToReact('warm-probe', false)
  check('warm.hits 不重复计', s.warm.hits === 1 && s.hits === 2, s)
  delete globalThis.localStorage
}

console.log('=== 引用文本选区优化（A/B）===')
{
  const selectionFixture = `
const react={useCallback:function(fn){return fn}};
const __sel={enabledCalls:0,turnOfCalls:0,forceCalls:[]};
function available(root,target,currentVersion,forceRecheckText,readMarkdown){__sel.forceCalls.push(forceRecheckText);if(target.selection===null)return true;if(!forceRecheckText&&target.verifiedVersion===currentVersion)return true;const view=root.ownerDocument.defaultView;const live=view.getSelection();if(live===null||live.rangeCount!==1||live.isCollapsed)return false;const lr=live.getRangeAt(0),sr=target.selection.range;const same=lr.startContainer===sr.startContainer&&lr.startOffset===sr.startOffset&&lr.endContainer===sr.endContainer&&lr.endOffset===sr.endOffset;if(same)target.verifiedVersion=currentVersion;return same}
function isEnabledSource(root,candidate){__sel.enabledCalls++;return candidate.enabled!==false}
function isAssistantProseSource(candidate){return candidate.prose!==false}
function turnOf(candidate,root){__sel.turnOfCalls++;return candidate.turn}
function readTextSelection(root,selection,readMarkdown){const turn=\`T1\`;const slices=[];for(const candidate of root.querySelectorAll(\`[data-text-interaction-source]\`)){if(!isEnabledSource(root,candidate)||!isAssistantProseSource(candidate)||turnOf(candidate,root)!==turn)continue;slices.push(candidate.id)}return slices}
function selectedText(selection,readMarkdown){return selection.text}
function useTextInteraction(rootRef,surfaceRef,dispatchInteraction,registeredIds){const target={current:null};const domVersion={current:0};const readMarkdown=function(){return null};const readText=(0,react.useCallback)(()=>{const root=rootRef.current;const current=target.current;if(root===null||current===null||!available(root,current,domVersion.current,true,readMarkdown))return null;return current.selection===null?null:current.text},[rootRef,readMarkdown]);return {readText:readText,target:target,domVersion:domVersion}}
`
  delete globalThis.__DSH_SEL_PERF__
  const r = applySelectionPatch(selectionFixture)
  check('A/B/计时锚点全部命中', r.applied && r.filter && r.fastRead && r.timing && r.reason === 'patched', r)
  const again = applySelectionPatch(r.code)
  check('选区补丁幂等', again.applied && again.code === r.code && again.reason === 'already-patched', again.reason)

  const m = new Function(r.code + '\n;return {readTextSelection, selectedText, useTextInteraction, sel:__sel};')()
  const candidates = [
    { id: 'other-turn', turn: 'T0', enabled: true, prose: true },
    { id: 'think', turn: 'T1', enabled: true, prose: false },
    { id: 'disabled', turn: 'T1', enabled: false, prose: true },
    { id: 'good', turn: 'T1', enabled: true, prose: true },
  ]
  const root = { querySelectorAll: () => candidates }
  const slices = m.readTextSelection(root, null, null)
  check('A 结果不变：只返回当前 turn 的 prose 源', slices.length === 1 && slices[0] === 'good', slices)
  check('A 先过滤再查可见性：仅当前 turn 的 prose 候选进 isEnabledSource', m.sel.enabledCalls === 2, m.sel)
  check(
    'readTextSelection 计时包装计数',
    globalThis.__DSH_SEL_PERF__.readTextSelection.calls === 1 && globalThis.__DSH_SEL_PERF__.readTextSelection.ms >= 0,
    globalThis.__DSH_SEL_PERF__.readTextSelection,
  )
  m.selectedText({ text: 'x' }, null)
  check('selectedText 计时包装计数', globalThis.__DSH_SEL_PERF__.selectedText.calls === 1, globalThis.__DSH_SEL_PERF__.selectedText)

  const sr = { startContainer: { id: 's' }, startOffset: 1, endContainer: { id: 'e' }, endOffset: 3 }
  const live = {
    rangeCount: 1,
    isCollapsed: false,
    _r: { startContainer: sr.startContainer, startOffset: 1, endContainer: sr.endContainer, endOffset: 3 },
    getRangeAt() { return this._r },
  }
  const docRoot = { ownerDocument: { defaultView: { getSelection: () => live } } }
  const inst = m.useTextInteraction({ current: docRoot }, null, null, [])
  inst.target.current = { selection: { range: sr }, verifiedVersion: 0, text: '引用文本 $x^2$', source: docRoot }
  inst.domVersion.current = 0
  m.sel.forceCalls.length = 0
  const fast = inst.readText()
  const st = globalThis.__DSH_SEL_PERF__.readText
  check('B DOM 版本与选区范围一致：返回缓存文本', fast === '引用文本 $x^2$', fast)
  check(
    'B 快速命中：不触发 forceRecheckText=true 的全量路径',
    st.fastHits === 1 && st.slowHits === 0 && m.sel.forceCalls.length === 1 && m.sel.forceCalls[0] === false,
    { st, forceCalls: m.sel.forceCalls },
  )
  live._r = { startContainer: { id: 's2' }, startOffset: 0, endContainer: sr.endContainer, endOffset: 3 }
  const slow = inst.readText()
  check(
    'B 选区变化：回退原逻辑（强制复检）',
    st.fastHits === 1 && st.slowHits === 1 && m.sel.forceCalls.includes(true) && slow === null,
    { st, forceCalls: m.sel.forceCalls, slow },
  )
  live._r = { startContainer: sr.startContainer, startOffset: 1, endContainer: sr.endContainer, endOffset: 3 }
  inst.domVersion.current = 1
  const slow2 = inst.readText()
  check(
    'B DOM 版本变化：回退原逻辑并重新校验成功',
    st.slowHits === 2 && slow2 === '引用文本 $x^2$' && inst.target.current.verifiedVersion === 1,
    { st, slow2, verifiedVersion: inst.target.current.verifiedVersion },
  )
  const streamRoot = { ownerDocument: docRoot.ownerDocument, querySelector: () => ({}) }
  const inst2 = m.useTextInteraction({ current: streamRoot }, null, null, [])
  inst2.target.current = { selection: { range: sr }, verifiedVersion: 0, text: '引用文本 $x^2$', source: streamRoot }
  const beforeSlow = st.slowHits
  const streamed = inst2.readText()
  check(
    '存在流式输出行时禁用 B 快速路径、回退全量校验',
    streamed === '引用文本 $x^2$' && st.fastHits === 1 && st.slowHits === beforeSlow + 1,
    { st, streamed },
  )

  const noHook = selectionFixture.replace('function useTextInteraction(', 'function useTextInteractionX(')
  delete globalThis.__DSH_SEL_PERF__
  const partial = applySelectionPatch(noHook)
  check('缺少运行时锚点时 A 仍可单独生效', partial.applied && partial.filter && !partial.fastRead && !partial.timing, partial)
  const noFast = selectionFixture.replace(
    'if(root===null||current===null||!available(root,current,domVersion.current,true,readMarkdown))return null;',
    'if(root===null)return null;',
  )
  delete globalThis.__DSH_SEL_PERF__
  const partial2 = applySelectionPatch(noFast)
  check('缺少 B 锚点时 A 与计时仍生效、B 标记未生效', partial2.applied && partial2.filter && !partial2.fastRead && partial2.timing, partial2)
  delete globalThis.__DSH_SEL_PERF__

  console.log('=== 组合 bundle：公式 + 选区补丁 ===')
  delete globalThis.__DSH_RENDER_PERF__
  delete globalThis.__DSH_SEL_PERF__
  const combo = fixture + '\n' + selectionFixture
  const comboResult = applyPatch(combo, { mode: 'element' })
  check(
    '组合补丁：公式 / settle / 选区全部生效',
    comboResult.applied && comboResult.settled && comboResult.selection && comboResult.selectionFilter &&
      comboResult.selectionFastRead && comboResult.selectionTiming,
    { applied: comboResult.applied, settled: comboResult.settled, selection: comboResult.selection, selectionReason: comboResult.selectionReason },
  )
  check('组合补丁幂等', applyPatch(comboResult.code, { mode: 'element' }).code === comboResult.code)
  const comboOff = applyPatch(combo, { mode: 'element', optimizeSelection: false })
  check(
    'optimizeSelection=false 时不注入选区补丁',
    comboOff.applied && comboOff.selection === false && comboOff.selectionReason === 'disabled' && !comboOff.code.includes('__DSH_SEL_PERF__'),
    { selection: comboOff.selection, reason: comboOff.selectionReason },
  )
  delete globalThis.__DSH_SEL_PERF__
  const selectionOnly = applyPatch(selectionFixture, { mode: 'element' })
  check(
    '公式锚点缺失时仍可单独应用选区补丁（math=false / selection-only）',
    selectionOnly.applied && selectionOnly.math === false && selectionOnly.selection === true &&
      selectionOnly.selectionFilter === true && selectionOnly.selectionFastRead === true &&
      selectionOnly.selectionTiming === true && selectionOnly.code.includes('/*__dshSelA__*/'),
    { applied: selectionOnly.applied, math: selectionOnly.math, selection: selectionOnly.selection, reason: selectionOnly.reason },
  )
  const mathOnly = applyPatch(combo, { mode: 'element', optimizeSelection: false })
  const upgraded = applyPatch(mathOnly.code, { mode: 'element' })
  check(
    '公式已补丁的 bundle 再应用会补上选区补丁且返回新代码',
    upgraded.code !== mathOnly.code && upgraded.selection === true && upgraded.selectionFilter === true &&
      upgraded.selectionFastRead === true && upgraded.code.includes('/*__dshSelA__*/'),
    { reason: upgraded.reason, selection: upgraded.selection, filter: upgraded.selectionFilter },
  )
  delete globalThis.__DSH_RENDER_PERF__
  delete globalThis.__DSH_SEL_PERF__
}

console.log('=== 注入样式（rev.10）===')
{
  const html1 = injectStyles('<head></head>')
  const html2 = injectStyles(html1)
  check(
    '样式包含视口跳过 / 行级留白 / 公式底部留白',
    RENDER_PERF_STYLES.includes('content-visibility:auto') &&
      RENDER_PERF_STYLES.includes('[data-chat-turn][data-chat-flow-key]:has(.katex){padding-bottom:0.3em}') &&
      RENDER_PERF_STYLES.includes('padding-bottom:0.25em !important'),
    RENDER_PERF_STYLES,
  )
  check('injectStyles 幂等', html1 === html2 && html1.includes('id="dsh-render-perf-style"'))
}

console.log(failures === 0 ? '\nALL PASS' : '\nFAILURES: ' + failures)
process.exit(failures === 0 ? 0 : 1)
