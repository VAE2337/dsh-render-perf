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
export declare const PATCH_MARKER = "__DSH_RENDER_PERF__";
/** 补丁修订号：参与缓存 key，补丁逻辑变化时递增。 */
export declare const PATCH_REVISION = "11";
/**
 * 更精确的「公式补丁已存在」判据：必须真的出现公式缓存 prelude 赋值，
 * 而不是任意 bundle 里引用了全局名（例如本插件自己的 client bundle）。
 */
export declare function hasMathPatch(source: string): boolean;
/** 补丁模式：element = 缓存 React 元素数组（实测最快）；html = 缓存 HTML + 批量建 DOM。 */
export type PatchMode = 'html' | 'element';
/** 补丁选项。 */
export interface PatchOptions {
    /** 默认 element；html 为可选变体（上游实测更慢）。 */
    mode?: PatchMode;
    /** 是否同时注入整消息 settle 缓存。默认 true。 */
    cacheSettled?: boolean;
    /** 公式缓存条目上限。 */
    maxEntries?: number;
    /** 公式缓存估算权重上限（字节）。 */
    maxWeight?: number;
    /** 单条公式超过该权重时不缓存。 */
    entryMaxWeight?: number;
    /** 整消息缓存条目上限。 */
    settledMaxEntries?: number;
    /** 整消息缓存总权重上限（按 text.length 计）。 */
    settledMaxWeight?: number;
    /** 单条消息 text 超过该长度时不缓存。 */
    settledEntryMaxWeight?: number;
    /** 是否启用 L2 持久化缓存（localStorage 存 KaTeX HTML，跨刷新免编译）。默认 true。 */
    useL2?: boolean;
    /** 是否启用「引用文本」选区优化（A 候选过滤收窄 + B 点击引用复用）。默认 true。 */
    optimizeSelection?: boolean;
}
/** 补丁结果。 */
export interface PatchResult {
    /** 最终要发给桌面端客户端的代码（失败时等于入参）。 */
    code: string;
    /** 是否处于「已打补丁」状态（含本来就打过的幂等命中）。 */
    applied: boolean;
    /** 未应用时的原因，用于日志诊断。 */
    reason?: string;
    /** 命中的公式渲染函数名，便于排查上游改名。 */
    functionName?: string;
    /** 实际采用的模式。 */
    mode?: PatchMode;
    /** 整消息缓存是否注入成功。 */
    settled?: boolean;
    /** 整消息缓存未注入的原因。 */
    settledReason?: string;
    /** 公式/settle 补丁是否生效；false 时可能仅选区补丁生效（selection-only）。 */
    math?: boolean;
    /** 选区/引用优化是否注入成功。 */
    selection?: boolean;
    /** 选区优化 A：候选过滤顺序是否生效。 */
    selectionFilter?: boolean;
    /** 选区优化 B：点击引用快速复用是否生效。 */
    selectionFastRead?: boolean;
    /** 选区优化只读计时是否生效。 */
    selectionTiming?: boolean;
    /** 选区优化结果原因（首项失配/partial/already-patched/disabled）。 */
    selectionReason?: string;
}
/**
 * 对前端 bundle 源码应用公式渲染缓存补丁（并可选注入整消息 settle 缓存）。
 *
 * @param source - 前端 bundle（或组合 bundle）的完整文本。
 * @param options - 补丁选项。
 * @returns 补丁结果；`applied=false` 时 `code` 与入参逐字节相同。
 */
export declare function applyPatch(source: string, options?: PatchOptions): PatchResult;
