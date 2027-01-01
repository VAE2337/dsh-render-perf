import { applySelectionPatch } from './selection-patch.js'

/**
 * DSH Desktop 桌面端前端「公式渲染缓存 + 整消息 settle 缓存」运行时补丁 —— 纯字符串变换，无副作用。
 *
 * 适配对象：DSH 0.4.0-rc.1 的 @deepseek-ai/dsh-client-ui-primitives/lib/client.js
 * （0.4.0-rc.1 起 renderSettled 新增第 6 个参数 textInteractionSource，需进 settle 缓存 key）
 *
 * 两个注入点（都只包裹不改写，失败即原样返回）：
 *
 * ① renderTexToReact(value, displayMode)  —— 公式级
 *    命中：跳过 KaTeX 编译 + DOMParser + DOM→React 映射。
 *
 * ② renderSettled(text, labels, fileMentions, pathImages, omitHtml[, textInteractionSource]) —— 整消息级
 *    MarkdownText 在非流式（settled）时调用它：parseGfmWithMath → renderBlocks。
 *    同一段消息再次挂载（切走再切回、重开会话）时，直接复用上次的 React 元素描述数组，
 *    跳过整个 markdown 解析 + 块渲染（其中所有公式也随之跳过）。
 *    键 = text + labels 的 JSON 结构签名 + omitHtml (+ textInteractionSource)，再校验 fileMentions/pathImages 身份。
 *    用结构签名而不是对象身份，是因为 labels 对象跨组件挂载会换身份，但内容相同应命中；
 *    语言切换时签名变化，自然失效。
 *
 * 缓存引擎（参考社区 dataelement/dsh-desktop#888 的权重预算方案）：
 *   - 真 LRU：命中时 delete+set 续期（原版 2 万条 Map 是 FIFO 且无上限）
 *   - 双预算：条目数 + 估算权重（element 模式 html.length + 32×元素数），单条过大不缓存
 *   - key 带 katex.version + 补丁修订号：升级 KaTeX 或改补丁后自动失效
 *   - 统计：hits/misses/evictions/entries/weight/missMs 等，写入 globalThis.__DSH_RENDER_PERF__
 *   - 错误分支不缓存
 */

/** 幂等标记：出现在 bundle 中即视为已打过补丁。 */
export const PATCH_MARKER = '__DSH_RENDER_PERF__'

/** 补丁修订号：参与缓存 key，补丁逻辑变化时递增。 */
export const PATCH_REVISION = '11'

/**
 * 更精确的「公式补丁已存在」判据：必须真的出现公式缓存 prelude 赋值，
 * 而不是任意 bundle 里引用了全局名（例如本插件自己的 client bundle）。
 */
export function hasMathPatch(source: string): boolean {
  return source.includes('globalThis.' + PATCH_MARKER + '=__dshRPS')
}

/** 补丁模式：element = 缓存 React 元素数组（实测最快）；html = 缓存 HTML + 批量建 DOM。 */
export type PatchMode = 'html' | 'element'

/** 补丁选项。 */
export interface PatchOptions {
  /** 默认 element；html 为可选变体（上游实测更慢）。 */
  mode?: PatchMode
  /** 是否同时注入整消息 settle 缓存。默认 true。 */
  cacheSettled?: boolean
  /** 公式缓存条目上限。 */
  maxEntries?: number
  /** 公式缓存估算权重上限（字节）。 */
  maxWeight?: number
  /** 单条公式超过该权重时不缓存。 */
  entryMaxWeight?: number
  /** 整消息缓存条目上限。 */
  settledMaxEntries?: number
  /** 整消息缓存总权重上限（按 text.length 计）。 */
  settledMaxWeight?: number
  /** 单条消息 text 超过该长度时不缓存。 */
  settledEntryMaxWeight?: number
  /** 是否启用 L2 持久化缓存（localStorage 存 KaTeX HTML，跨刷新免编译）。默认 true。 */
  useL2?: boolean
  /** 是否启用「引用文本」选区优化（A 候选过滤收窄 + B 点击引用复用）。默认 true。 */
  optimizeSelection?: boolean
}

/** 补丁结果。 */
export interface PatchResult {
  /** 最终要发给桌面端客户端的代码（失败时等于入参）。 */
  code: string
  /** 是否处于「已打补丁」状态（含本来就打过的幂等命中）。 */
  applied: boolean
  /** 未应用时的原因，用于日志诊断。 */
  reason?: string
  /** 命中的公式渲染函数名，便于排查上游改名。 */
  functionName?: string
  /** 实际采用的模式。 */
  mode?: PatchMode
  /** 整消息缓存是否注入成功。 */
  settled?: boolean
  /** 整消息缓存未注入的原因。 */
  settledReason?: string
  /** 公式/settle 补丁是否生效；false 时可能仅选区补丁生效（selection-only）。 */
  math?: boolean
  /** 选区/引用优化是否注入成功。 */
  selection?: boolean
  /** 选区优化 A：候选过滤顺序是否生效。 */
  selectionFilter?: boolean
  /** 选区优化 B：点击引用快速复用是否生效。 */
  selectionFastRead?: boolean
  /** 选区优化只读计时是否生效。 */
  selectionTiming?: boolean
  /** 选区优化结果原因（首项失配/partial/already-patched/disabled）。 */
  selectionReason?: string
}

const DEFAULTS = {
  maxEntries: 2048,
  maxWeight: 8_000_000,
  entryMaxWeight: 400_000,
  settledMaxEntries: 128,
  settledMaxWeight: 2_000_000,
  settledEntryMaxWeight: 250_000,
}

/**
 * L2 压缩用静态字典：KaTeX HTML 里高频出现的片段（类名 / 标签 / 属性）。
 * 编码时按「长串优先」替换为 \u0001 + 单个私有区字符，解码可逆；与具体公式内容无关。
 */
const L2_DICT = [
  '</span></span>', '<span class="', '</span>', 'aria-hidden="true"', 'style="height:',
  'style="top:', 'style="font-size:', 'style="vertical-align:', 'style="margin-right:',
  'style="margin-left:', 'style="border-bottom-width:', 'style="border-right-width:',
  'style="padding-left:', 'style="padding-right:', 'style="margin-right:', 'style="margin-left:',
  'xmlns="http://www.w3.org/1998/Math/MathML"', '<annotation encoding="application/x-tex">',
  '</annotation>', '<semantics>', '</semantics>', '<mrow>', '</mrow>', '<math xmlns', '</math>',
  'katex-html', 'katex-mathml', 'katex-display', 'mord mathnormal', 'mord mathrm', 'mord mathsf',
  'mord text', 'mathnormal', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathcal',
  'mathbb', 'mathscr', 'mathfrak', 'mathdefault', 'mopen', 'mclose', 'mbin', 'mrel', 'mord',
  'mspace', 'mfrac', 'mroot', 'msqrt', 'msup', 'msub', 'msubsup', 'mtable', 'mstyle', 'mtext',
  'strut', 'pstrut', 'vlist-t', 'vlist-r', 'vlist', 'sizing', 'reset-size', 'mtight', 'msupsub',
  'frac-line', 'delimsizing', 'col-align', 'arraycolsep', 'nulldelimiter', 'thinspace', 'quad',
  'size1', 'size2', 'size3', 'size4', 'size5', 'size6', 'size7', 'size8', 'size9', 'size10',
  'size11', 'merror', 'fontsize-ensurer', '<mo>', '</mo>', '<mi>', '</mi>', '<mn>', '</mn>',
  '<mtext>', '</mtext>', '<msup>', '</msup>', '<msub>', '</msub>', '<msubsup>', '</msubsup>',
  '<mfrac>', '</mfrac>', '<msqrt>', '</msqrt>', '<mroot>', '</mroot>', '<mtable>', '</mtable>',
  '<mtr>', '</mtr>', '<mtd>', '</mtd>', '<mstyle>', '</mstyle>', '<mpadded>', '</mpadded>',
  '<mphantom>', '</mphantom>', '<mover>', '</mover>', '<munder>', '</munder>', '<munderover>',
  '</munderover>', '<ms>', '</ms>', '<mspace ', ';"><', '</span>', '"></span>', '"></span>',
]

/** L2 压缩字典（按长度降序，供正则交替分支按最长优先匹配）。 */
const L2_DICT_SORTED = [...L2_DICT].sort((a, b) => b.length - a.length)

/** 生成供 prelude 内嵌的正则源与字典 JSON。 */
function l2CompressionLiterals(): { arrayJson: string; regexSrc: string } {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  return {
    arrayJson: JSON.stringify(L2_DICT_SORTED),
    regexSrc: JSON.stringify(L2_DICT_SORTED.map(escape).join('|')),
  }
}

/** 运行时预置代码所需的参数。 */
interface PreludeOptions {
  mode: PatchMode
  katexVar: string
  maxEntries: number
  maxWeight: number
  entryMaxWeight: number
  settledEnabled: boolean
  settledMaxEntries: number
  settledMaxWeight: number
  settledEntryMaxWeight: number
  revision: string
  l2Enabled: boolean
}

/**
 * 生成注入到模块顶层的运行时：缓存表、LRU 工具、统计对象。
 * @param o - 运行时参数。
 * @returns 顶层声明源码。
 */
function prelude(o: PreludeOptions): string {
  const s: string[] = []
  s.push(
    'const __dshRPC=new Map(),__dshRPX=' + o.maxEntries + ',__dshRPWmax=' + o.maxWeight +
      ',__dshRPEW=' + o.entryMaxWeight + ',__dshRPStyle={display:"contents"},' +
      '__dshRPS={hits:0,misses:0,evictions:0,entries:0,weight:0,max:' + o.maxEntries +
      ',maxWeight:' + o.maxWeight + ',missMs:0,lastMissMs:0,mode:"' + o.mode + '",rev:"' + o.revision +
      '",patched:true,settled:{enabled:' + (o.settledEnabled ? 'true' : 'false') +
      ',hits:0,misses:0,evictions:0,entries:0,weight:0,max:' + o.settledMaxEntries +
      ',maxWeight:' + o.settledMaxWeight + '},warm:{calls:0,hits:0}};',
  )
  // katex 版本进缓存 key：升级即失效
  s.push('__dshRPS.katex=String(' + o.katexVar + '.version||"");globalThis.' + PATCH_MARKER + '=__dshRPS;__dshRPS.cache=__dshRPC;')
  s.push('let __dshRPW=0,__dshRSWcur=0,__dshRPWarmFlag=0;const __dshRSM=new Map();')
  s.push(
    'const __dshRPN=typeof performance!=="undefined"&&performance.now?function(){return performance.now()}:function(){return Date.now()};',
  )
  // 真 LRU：命中时把条目挪到最近使用
  s.push(
    'function __dshRPGet(k){const h=__dshRPC.get(k);if(h===void 0)return;__dshRPC.delete(k);__dshRPC.set(k,h);return h}',
  )
  s.push(
    'function __dshRPSet(k,n,w){if(w>__dshRPEW)return;const old=__dshRPC.get(k);if(old!==void 0){__dshRPW-=old.w;__dshRPC.delete(k)}while(__dshRPC.size>=__dshRPX||__dshRPW+w>__dshRPWmax){const o=__dshRPC.values().next().value;if(o===void 0)break;__dshRPC.delete(__dshRPC.keys().next().value);__dshRPW-=o.w;__dshRPS.evictions++}__dshRPC.set(k,{n:n,w:w,wm:__dshRPWarmFlag>0?1:0});__dshRPW+=w;__dshRPS.entries=__dshRPC.size;__dshRPS.weight=__dshRPW}',
  )
  if (o.l2Enabled) {
    // L2（v2）：localStorage 存「压缩后的 KaTeX HTML」——跨刷新跳过 renderToString 编译。
    // 存储前缀 dshRP3:（启动时清理旧的 dshRP2: 键）；key = 双 32 位哈希 + 原始 key 长度。
    // 压缩：静态字典 \u0001+私有区字符 的代换，可逆；\u0001 自身转义为 \u0001\u0001。
    s.push(
      'const __dshRPL2Max=3000000,__dshRPL2Pref="dshRP3:",__dshRPL2Idx="dshRP3:index";' +
        'let __dshRPL2Mem=null,__dshRPL2Bytes=0,__dshRPL2FlushId=0,__dshRPL2Ok=false;' +
        'try{__dshRPL2Ok=(typeof localStorage!=="undefined"&&localStorage!==null)}catch(e){}' +
        '__dshRPS.l2={enabled:__dshRPL2Ok,hits:0,writes:0,evicted:0,quotaErrors:0,bytes:0,keys:0,max:__dshRPL2Max};' +
        'try{const __old=[];for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k&&k.indexOf("dshRP2:")===0)__old.push(k)}for(let i=0;i<__old.length;i++)localStorage.removeItem(__old[i])}catch(e){}',
    )
    s.push(
      'const __dshRPL2D=' + l2CompressionLiterals().arrayJson + ';' +
        'const __dshRPL2Re=new RegExp(' + l2CompressionLiterals().regexSrc + ',"g");' +
        'const __dshRPL2Map={};for(let i=0;i<__dshRPL2D.length;i++)__dshRPL2Map[__dshRPL2D[i]]="\\u0001"+String.fromCharCode(57344+i);' +
        'function __dshRPL2Enc(s){if(s.indexOf("\\u0001")>=0)s=s.split("\\u0001").join("\\u0001\\u0001");return s.replace(__dshRPL2Re,function(m){return __dshRPL2Map[m]||m})}' +
        'function __dshRPL2Dec(s){if(s.indexOf("\\u0001")<0)return s;let o="";for(let i=0;i<s.length;i++){const c=s[i];if(c!=="\\u0001"){o+=c;continue}const n=s[++i];if(n==="\\u0001")o+="\\u0001";else o+=__dshRPL2D[n.charCodeAt(0)-57344]||""}return o}',
    )
    s.push(
      'function __dshRPL2H(k){let a=2166136261,b=5381;for(let i=0;i<k.length;i++){const c=k.charCodeAt(i);a^=c;a=Math.imul(a,16777619);b=(Math.imul(b,33)+c)|0;b^=b>>>16}return (a>>>0).toString(36)+"."+(b>>>0).toString(36)+"."+k.length.toString(36)}' +
        'function __dshRPL2Load(){if(__dshRPL2Mem!==null)return __dshRPL2Mem;let m=[];try{const raw=localStorage.getItem(__dshRPL2Idx);if(raw)m=JSON.parse(raw)}catch(e){}__dshRPL2Mem=Array.isArray(m)?m.filter(function(x){return Array.isArray(x)&&typeof x[0]==="string"&&typeof x[1]==="number"}):[];__dshRPL2Bytes=0;for(const x of __dshRPL2Mem)__dshRPL2Bytes+=x[1];return __dshRPL2Mem}' +
        'function __dshRPL2Flush(){if(__dshRPL2FlushId)return;__dshRPL2FlushId=setTimeout(function(){__dshRPL2FlushId=0;try{localStorage.setItem(__dshRPL2Idx,JSON.stringify(__dshRPL2Mem))}catch(e){}},200)}' +
        'function __dshRPL2Get(k){if(!__dshRPL2Ok)return void 0;const h=__dshRPL2H(k);let raw;try{raw=localStorage.getItem(__dshRPL2Pref+h)}catch(e){return void 0}if(raw===null||raw===void 0)return void 0;let html;try{html=__dshRPL2Dec(raw)}catch(e){return void 0}const idx=__dshRPL2Load(),i=idx.findIndex(function(x){return x[0]===h});if(i>=0){const e=idx.splice(i,1)[0];idx.push(e);__dshRPL2Flush()}else{idx.push([h,raw.length]);__dshRPL2Flush()}__dshRPS.l2.hits++;return html}' +
        'function __dshRPL2Set(k,html){if(!__dshRPL2Ok||typeof html!=="string"||html.length<16||html.length>200000)return;let h,idx,old,enc;try{h=__dshRPL2H(k);idx=__dshRPL2Load();enc=__dshRPL2Enc(html);old=idx.findIndex(function(x){return x[0]===h})}catch(e){return}if(old>=0){__dshRPL2Bytes-=idx[old][1];idx.splice(old,1)}' +
        'let stored=false;try{localStorage.setItem(__dshRPL2Pref+h,enc);stored=true}catch(e){__dshRPS.l2.quotaErrors++;const drop=Math.max(1,Math.ceil(idx.length*0.25));for(let i=0;i<drop&&idx.length>0;i++){const x=idx.shift();__dshRPL2Bytes-=x[1];try{localStorage.removeItem(__dshRPL2Pref+x[0])}catch(_e){}__dshRPS.l2.evicted++}try{localStorage.setItem(__dshRPL2Pref+h,enc);stored=true}catch(e2){__dshRPL2Ok=false;__dshRPS.l2.enabled=false}}' +
        'if(!stored){__dshRPS.l2.bytes=__dshRPL2Bytes;__dshRPS.l2.keys=idx.length;__dshRPL2Flush();return}idx.push([h,enc.length]);__dshRPL2Bytes+=enc.length;' +
        'while(__dshRPL2Bytes>__dshRPL2Max&&idx.length>0){const x=idx.shift();__dshRPL2Bytes-=x[1];try{localStorage.removeItem(__dshRPL2Pref+x[0])}catch(e){}__dshRPS.l2.evicted++}' +
        '__dshRPS.l2.writes++;__dshRPS.l2.bytes=__dshRPL2Bytes;__dshRPS.l2.keys=idx.length;__dshRPL2Flush()}' +
        'try{__dshRPL2Load();__dshRPS.l2.bytes=__dshRPL2Bytes;__dshRPS.l2.keys=__dshRPL2Mem.length}catch(e){}',
    )
  }
  // 供客户端预热：流式期间提前编译候选公式，settle 时直接命中 L1。
  s.push(
    'globalThis.__DSH_RENDER_PERF_WARM__=function(t,d){__dshRPS.warm.calls++;__dshRPWarmFlag++;try{return renderTexToReact(String(t),d===true)}catch(e){}finally{__dshRPWarmFlag--}};',
  )
  return s.join('') + '\n'
}

/**
 * 公式函数头部的缓存查询代码。
 * @param argLatex - 原函数第一个参数（LaTeX 源码）。
 * @param argDisplay - 原函数第二个参数（是否 displayMode）。
 * @param jsxFactory - jsx 工厂模块名（仅 html 模式用）。
 * @param mode - 补丁模式。
 * @returns 注入源码。
 */
function headCode(argLatex: string, argDisplay: string, jsxFactory: string, mode: PatchMode, l2: boolean): string {
  const key =
    'const __dshRPT=__dshRPN(),__dshRPK=__dshRPS.katex+"|"+__dshRPS.rev+"|"+(' + argDisplay +
    '?"D":"I")+' + argLatex + ',__dshRPH=__dshRPGet(__dshRPK);'
  const hit = mode === 'html'
    ? 'if(__dshRPH!==void 0){__dshRPS.hits++;if(__dshRPH.wm){__dshRPH.wm=0;__dshRPS.warm.hits++}return (0,' + jsxFactory +
      '.jsx)("span",{style:__dshRPStyle,dangerouslySetInnerHTML:{__html:__dshRPH.n}})}'
    : 'if(__dshRPH!==void 0){__dshRPS.hits++;if(__dshRPH.wm){__dshRPH.wm=0;__dshRPS.warm.hits++}return __dshRPH.n}'
  return key + hit + '__dshRPS.misses++;' + (l2 ? 'const __dshRPL2h=__dshRPL2Get(__dshRPK);' : '')
}

/**
 * 公式函数结尾的写缓存代码。
 * @param varHtml - 承载 renderToString 结果的变量名。
 * @param mapper - DOM 节点转换器名。
 * @param jsxFactory - jsx 工厂模块名。
 * @param mode - 补丁模式。
 * @returns 替换源码（含结尾 `}`）。
 */
function tailCode(varHtml: string, mapper: string, jsxFactory: string, mode: PatchMode, l2: boolean): string {
  // l2 开启时函数中段把 `let x;try{` 改成了 `let x=__dshRPL2h;if(x===void 0){try{`，这里补上关闭 `}` 与 L2 写入
  const close = l2 ? '}if(__dshRPWarmFlag===0&&__dshRPL2h===void 0)__dshRPL2Set(__dshRPK,' + varHtml + ');' : ''
  if (mode === 'html') {
    return (
      close + 'const __dshRPW2=' + varHtml + '.length;__dshRPSet(__dshRPK,' + varHtml + ',__dshRPW2);' +
      '__dshRPS.lastMissMs=__dshRPN()-__dshRPT;__dshRPS.missMs+=__dshRPS.lastMissMs;' +
      'return (0,' + jsxFactory + '.jsx)("span",{style:__dshRPStyle,dangerouslySetInnerHTML:{__html:' + varHtml + '}})}'
    )
  }
  return (
    close + 'const __dshRPD=new DOMParser().parseFromString(' + varHtml + ',"text/html"),' +
    '__dshRPW2=' + varHtml + '.length+32*__dshRPD.body.querySelectorAll("*").length,' +
    '__dshRPO=[...__dshRPD.body.childNodes].map(' + mapper + ');' +
    '__dshRPSet(__dshRPK,__dshRPO,__dshRPW2);' +
    '__dshRPS.lastMissMs=__dshRPN()-__dshRPT;__dshRPS.missMs+=__dshRPS.lastMissMs;return __dshRPO}'
  )
}

/**
 * 函数头锚点：function 名(参数A,参数B){
 * 捕获组：1=函数名 2=参数A(LaTeX) 3=参数B(display)
 */
const FUNC_RE = /function\s+([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{/g

/**
 * 函数体特征锚点（紧跟在 `{` 之后）：let 变量;try{变量=KaTeX对象.renderToString(
 * 捕获组 2 = KaTeX 对象变量名。
 */
const BODY_RE = /^let\s+([A-Za-z_$][\w$]*);try\{\1=([A-Za-z_$][\w$]*)\.renderToString\(/

/**
 * 结尾锚点：return[...new DOMParser().parseFromString(<var>,<q>text/html<q>).body.childNodes].map(<mapper>)}
 * 引号形态兼容 "、' 与模板字符串反引号（0.3.0-rc.2 起用反引号）。
 */
const TAIL_RE = /return\[\.\.\.new DOMParser\(\)\.parseFromString\(([A-Za-z_$][\w$]*),["'`]text\/html["'`]\)\.body\.childNodes\]\.map\(([A-Za-z_$][\w$]*)\)\}/

/**
 * jsx 工厂锚点：从 KaTeX 错误分支提取工厂模块名。
 * 兼容 u.jsx(...) 与 (0,react_jsx_runtime.jsx)(...) 两种写法。
 */
const JSX_RE = /(?:\(0,\s*)?([A-Za-z_$][\w$]*)\.jsx\)?\(\s*["'`]span["'`]\s*,\s*\{\s*className\s*:\s*["'`]katex-error/

/** 整消息渲染函数的函数头锚点。捕获组 1 = 参数列表。 */
const SETTLED_FN_RE = /function\s+renderSettled\s*\(([^)]*)\)\s*\{/

/**
 * 整消息函数的结尾锚点：return section===null?blocks:[...blocks,`\n`,section]}
 * 捕获组 1 = 完整 return 表达式（不含 return 与结尾大括号）。
 */
const SETTLED_TAIL_RE = /return\s+(([A-Za-z_$][\w$]*)===null\?blocks:\[\.\.\.blocks,`(?:\n|\\n)`,\2\])\}/

/**
 * 在 bundle 中定位数学渲染函数。
 * @param source - bundle 源码。
 * @returns 命中信息（含 KaTeX 对象名），未命中返回 null。
 */
function findMathRenderFunction(source: string): { match: RegExpExecArray; katexVar: string } | null {
  const re = new RegExp(FUNC_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    const after = source.slice(m.index + m[0].length)
    const bm = BODY_RE.exec(after)
    if (bm !== null) return { match: m, katexVar: bm[2] as string }
  }
  return null
}

/**
 * 对前端 bundle 源码应用公式渲染缓存补丁（并可选注入整消息 settle 缓存）。
 *
 * @param source - 前端 bundle（或组合 bundle）的完整文本。
 * @param options - 补丁选项。
 * @returns 补丁结果；`applied=false` 时 `code` 与入参逐字节相同。
 */
export function applyPatch(source: string, options: PatchOptions = {}): PatchResult {
  const mode: PatchMode = options.mode ?? 'element'
  const selectionOption = { enabled: options.optimizeSelection !== false }

  /** 公式锚点失配时仍尝试选区补丁；失败则原样返回。 */
  const selectionOnly = (baseReason: string, functionName?: string): PatchResult => {
    const selection = applySelectionPatch(source, selectionOption)
    if (selection.applied) {
      return {
        code: selection.code,
        applied: true,
        reason: 'selection-only',
        mode,
        math: false,
        functionName,
        settled: false,
        settledReason: baseReason,
        selection: true,
        selectionFilter: selection.filter,
        selectionFastRead: selection.fastRead,
        selectionTiming: selection.timing,
        selectionReason: selection.reason,
      }
    }
    return {
      code: source,
      applied: false,
      reason: baseReason,
      mode,
      math: false,
      functionName,
      selection: false,
      selectionReason: selectionOption.enabled ? selection.reason : 'disabled',
    }
  }

  if (hasMathPatch(source)) {
    const selection = applySelectionPatch(source, selectionOption)
    const code = selection.applied && selection.code !== source ? selection.code : source
    return {
      code,
      applied: true,
      reason: code === source ? 'already-patched' : 'already-patched+selection',
      mode,
      math: true,
      selection: selection.applied,
      selectionFilter: selection.filter,
      selectionFastRead: selection.fastRead,
      selectionTiming: selection.timing,
      selectionReason: selection.reason,
    }
  }

  const fm = findMathRenderFunction(source)
  if (fm === null) {
    return selectionOnly('anchor-not-found')
  }

  const fnName = fm.match[1] as string
  const argLatex = fm.match[2] as string
  const argDisplay = fm.match[3] as string
  const afterBrace = fm.match.index + fm.match[0].length // 函数体 '{' 之后的位置

  const rest = source.slice(afterBrace)
  const tm = TAIL_RE.exec(rest)
  if (tm === null) {
    return selectionOnly('tail-not-found', fnName)
  }
  const tailStart = afterBrace + tm.index
  const tailEnd = tailStart + tm[0].length
  const varHtml = tm[1] as string
  const mapper = tm[2] as string

  // jsx 工厂名从 KaTeX 错误分支提取（html 模式必需）
  const body = source.slice(afterBrace, tailEnd)
  const jm = JSX_RE.exec(body)
  if (jm === null) {
    return selectionOnly('jsx-factory-not-found', fnName)
  }
  const jsxFactory = jm[1] as string

  // ② 整消息 settle 缓存的锚点
  const wantSettled = options.cacheSettled !== false
  let settledHit: { headStart: number; headEnd: number; tailStart: number; tailEnd: number; params: string[] } | null = null
  let settledReason: string | undefined
  if (wantSettled) {
    const sm = SETTLED_FN_RE.exec(source)
    if (sm === null) {
      settledReason = 'settled-fn-not-found'
    } else {
      const params = sm[1]!.split(',').map((x) => x.trim())
      if (params.length !== 5 && params.length !== 6) {
        settledReason = 'settled-params-unexpected'
      } else {
        const settledBodyStart = sm.index + sm[0].length
        const settledRest = source.slice(settledBodyStart)
        const st = SETTLED_TAIL_RE.exec(settledRest)
        if (st === null || st.index > 4000) {
          settledReason = 'settled-tail-not-found'
        } else {
          settledHit = {
            headStart: settledBodyStart,
            headEnd: settledBodyStart,
            tailStart: settledBodyStart + st.index,
            tailEnd: settledBodyStart + st.index + st[0].length,
            params,
          }
        }
      }
    }
  }

  // L2（跨刷新免编译）：函数中段 `let x;try{` → `let x=__dshRPL2h;if(x===void 0){try{`
  let mid = source.slice(afterBrace, tailStart)
  const midRe = /^let\s+([A-Za-z_$][\w$]*);try\{/
  const l2 = options.useL2 !== false && midRe.test(mid)
  if (l2) mid = mid.replace(midRe, 'let $1=__dshRPL2h;if($1===void 0){try{')

  const pre = prelude({
    mode,
    katexVar: fm.katexVar,
    maxEntries: options.maxEntries ?? DEFAULTS.maxEntries,
    maxWeight: options.maxWeight ?? DEFAULTS.maxWeight,
    entryMaxWeight: options.entryMaxWeight ?? DEFAULTS.entryMaxWeight,
    settledEnabled: settledHit !== null,
    settledMaxEntries: options.settledMaxEntries ?? DEFAULTS.settledMaxEntries,
    settledMaxWeight: options.settledMaxWeight ?? DEFAULTS.settledMaxWeight,
    settledEntryMaxWeight: options.settledEntryMaxWeight ?? DEFAULTS.settledEntryMaxWeight,
    revision: PATCH_REVISION,
    l2Enabled: l2,
  })

  // ---- 组装：公式函数 ----
  let code =
    source.slice(0, fm.match.index) + // 函数声明之前
    pre + // 顶层运行时
    source.slice(fm.match.index, afterBrace) + // function renderTexToReact(value,displayMode){
    headCode(argLatex, argDisplay, jsxFactory, mode, l2) + // 缓存命中查询
    mid + // 原函数中段（渲染 + 错误分支）原样保留；l2 时外套一层 if
    tailCode(varHtml, mapper, jsxFactory, mode, l2) + // 写缓存 + 返回
    source.slice(tailEnd) // 函数之后的 bundle 其余部分

  // ---- 整消息 settle 缓存（偏移随上面的改动平移）----
  if (settledHit !== null) {
    const delta = code.length - source.length
    const p = settledHit.params as [string, string, string, string, string, string?]
    const [text, labels, mentions, images, omitHtml] = p
    /** 0.4.0-rc.1 新增的第 6 个参数（textInteractionSource，布尔；影响链接是否可拖拽等）。 */
    const interaction = p[5]
    const head =
      'const __dshRSG=(function(){try{return JSON.stringify(' + labels + ')}catch(e){return String(' + labels + ')}})(),' +
      '__dshRSK=' + text + '+"\\u0000"+__dshRSG+"\\u0000"+(' + omitHtml + '?"1":"0")' +
      (interaction === undefined ? '' : '+("\\u0000")+((' + interaction + ')?\"1\":\"0\")') +
      ',__dshRSH=__dshRSM.get(__dshRSK);' +
      'if(__dshRSH!==void 0&&__dshRSH.m===' + mentions + '&&(__dshRSH.i===' + images + '||(' + images + '&&__dshRSH.i&&typeof __dshRSH.i.resolve==="function"&&typeof ' + images + '.resolve==="function"&&__dshRSH.b===((typeof document!=="undefined"&&document.baseURI)||"")))){' +
      '__dshRSM.delete(__dshRSK);__dshRSM.set(__dshRSK,__dshRSH);__dshRPS.settled.hits++;return __dshRSH.o}' +
      '__dshRPS.settled.misses++;'
    const tail =
      'const __dshRSO=' + 'EXPR' + ',__dshRSW=' + text + '.length;' +
      'if(__dshRSW<=' + (options.settledEntryMaxWeight ?? DEFAULTS.settledEntryMaxWeight) + '){' +
      'while(__dshRSM.size>=' + (options.settledMaxEntries ?? DEFAULTS.settledMaxEntries) +
      '||__dshRSWcur+__dshRSW>' + (options.settledMaxWeight ?? DEFAULTS.settledMaxWeight) + '){' +
      'const __dshRSe=__dshRSM.values().next().value;if(__dshRSe===void 0)break;' +
      '__dshRSM.delete(__dshRSM.keys().next().value);__dshRSWcur-=__dshRSe.w;__dshRPS.settled.evictions++}' +
      'const __dshRSo=__dshRSM.get(__dshRSK);if(__dshRSo!==void 0)__dshRSWcur-=__dshRSo.w;' +
      '__dshRSM.set(__dshRSK,{o:__dshRSO,w:__dshRSW,m:' + mentions + ',i:' + images + ',b:(typeof document!=="undefined"&&document.baseURI)||""});' +
      '__dshRSWcur+=__dshRSW;__dshRPS.settled.entries=__dshRSM.size;__dshRPS.settled.weight=__dshRSWcur}' +
      'return __dshRSO}'

    // 原始 tail 匹配文本形如 return <expr>}，取 <expr>
    const orig = source.slice(settledHit.tailStart, settledHit.tailEnd)
    const expr = orig.replace(/^return\s+/, '').replace(/\}$/, '')
    const sStart = settledHit.headStart + delta
    const sTailStart = settledHit.tailStart + delta
    const sTailEnd = settledHit.tailEnd + delta
    code = code.slice(0, sStart) + head + code.slice(sStart, sTailStart) + tail.replace('EXPR', expr) + code.slice(sTailEnd)
  }

  // ---- 「引用文本」选区优化（A 收窄候选扫描 + B 点击引用复用），附加在组合 bundle 上 ----
  let selection: ReturnType<typeof applySelectionPatch> | undefined
  if (options.optimizeSelection !== false) {
    selection = applySelectionPatch(code)
    code = selection.code
  }

  return {
    code,
    applied: true,
    math: true,
    functionName: fnName,
    mode,
    settled: settledHit !== null,
    settledReason,
    selection: selection?.applied === true,
    selectionFilter: selection?.filter === true,
    selectionFastRead: selection?.fastRead === true,
    selectionTiming: selection?.timing === true,
    selectionReason: options.optimizeSelection === false ? 'disabled' : selection?.reason,
  }
}
