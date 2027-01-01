import z from '@deepseek-ai/schemastery';
/** 稳定插件名。 */
export declare const name = "@dsh-external/dsh-render-perf";
export declare const version: string;
/** 需要 webServer（注册路由）与 clientModules（取原始 bundle）就绪后才 apply。 */
export declare const inject: string[];
/**
 * 插件配置 schema（schemastery）。
 *
 * 导出 Config 后，本插件才会在「设置 → 插件」里带出可配置项。
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    /** 总开关。关闭时不注册任何路由与样式。 */
    enabled: z<boolean, boolean, "defined">;
    /** 补丁模式：element（默认，实测更快）/ html（试验：innerHTML 变体，上游实测更慢，仅单测覆盖）。 */
    mode: z<"html" | "element", "html" | "element", "defined">;
    /** 整消息 settle 缓存：再次挂载同一段已定稿的消息时复用其 React 元素描述树。 */
    cacheSettled: z<boolean, boolean, "defined">;
    /** L2 持久化缓存：localStorage 存压缩后的 KaTeX HTML（dshRP3:），跨刷新免编译（仍需 DOMParser + DOM→React）。 */
    useL2: z<boolean, boolean, "defined">;
    /** 引用文本选区优化：A 收窄候选扫描 + B 点击引用复用松手时文本。 */
    optimizeSelection: z<boolean, boolean, "defined">;
    /** 诊断日志：命中/未命中时往 host 日志打一行。 */
    verbose: z<boolean, boolean, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    /** 总开关。关闭时不注册任何路由与样式。 */
    enabled: z<boolean, boolean, "defined">;
    /** 补丁模式：element（默认，实测更快）/ html（试验：innerHTML 变体，上游实测更慢，仅单测覆盖）。 */
    mode: z<"html" | "element", "html" | "element", "defined">;
    /** 整消息 settle 缓存：再次挂载同一段已定稿的消息时复用其 React 元素描述树。 */
    cacheSettled: z<boolean, boolean, "defined">;
    /** L2 持久化缓存：localStorage 存压缩后的 KaTeX HTML（dshRP3:），跨刷新免编译（仍需 DOMParser + DOM→React）。 */
    useL2: z<boolean, boolean, "defined">;
    /** 引用文本选区优化：A 收窄候选扫描 + B 点击引用复用松手时文本。 */
    optimizeSelection: z<boolean, boolean, "defined">;
    /** 诊断日志：命中/未命中时往 host 日志打一行。 */
    verbose: z<boolean, boolean, "defined">;
}>>, "plain">;
/** 解析后的配置形态。 */
export interface ConfigShape {
    enabled: boolean;
    mode: 'element' | 'html';
    cacheSettled: boolean;
    useL2: boolean;
    optimizeSelection: boolean;
    verbose: boolean;
}
/**
 * 插件入口。
 * @param ctx - cordis 上下文（含 webServer / clientModules 服务）。
 * @param config - 插件配置。
 */
export declare function apply(ctx: any, config?: Partial<ConfigShape>): void;
