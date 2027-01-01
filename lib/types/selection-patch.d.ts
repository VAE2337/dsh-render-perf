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
export declare const SELECTION_MARKER = "__DSH_SEL_PERF__";
/** 选区补丁修订号。 */
export declare const SELECTION_REVISION = "11";
/** 各子补丁标记注释：用于幂等判断与自检。 */
export declare const SELECTION_PART_MARKERS: {
    readonly prelude: "/*__dshSelP__*/";
    readonly filter: "/*__dshSelA__*/";
    readonly fastRead: "/*__dshSelB__*/";
    readonly timing: "/*__dshSelT__*/";
};
/** 补丁选项。 */
export interface SelectionPatchOptions {
    /** 默认启用；false 时原样返回。 */
    enabled?: boolean;
}
/** 补丁结果。 */
export interface SelectionPatchResult {
    /** 最终代码（完全失败时等于入参）。 */
    code: string;
    /** 至少应用了一项（或已是补丁态）。 */
    applied: boolean;
    /** A：候选过滤顺序调整是否生效。 */
    filter: boolean;
    /** B：点击引用快速复用是否生效。 */
    fastRead: boolean;
    /** 只读计时包装是否生效。 */
    timing: boolean;
    /** 未完全应用时的原因摘要 / already-patched。 */
    reason?: string;
    /** 失配的子项名称。 */
    failed?: string[];
}
/**
 * 对聊天客户端 bundle（或包含它的组合 bundle）应用选区补丁。
 * @param source - bundle 源码。
 * @param options - 选项（enabled=false 时直接返回原样）。
 * @returns 补丁结果与各子项状态。
 */
export declare function applySelectionPatch(source: string, options?: SelectionPatchOptions): SelectionPatchResult;
