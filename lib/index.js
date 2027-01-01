/**
 * @dsh-external/dsh-render-perf —— host 端（DSH Desktop 桌面端插件，0.4.0-rc.2-rev.11）。
 *
 * 职责：在不修改 npm 安装目录任何文件的前提下，拦截 DSH Desktop 桌面端「客户端插件
 * bundle」的 HTTP 响应，在响应流中注入「公式渲染结果缓存」补丁（见 ./patch.ts）
 * 与「引用文本」选区优化 A/B 补丁（见 ./selection-patch.ts）。
 *
 * 为什么不再拦 /assets/index-*.js（原始设计的前提已失效）：
 *   dsh 0.1.6-alpha 时代，公式渲染函数在前端主 bundle 里，由
 *   @deepseek-ai/dsh-host-frontend-static 走 fallback 座位下发。0.3.0 起前端壳
 *   只剩一个 431KB 的启动器（实测 0 处 katex），KaTeX 与渲染函数 renderTexToReact
 *   已迁进客户端插件 @deepseek-ai/dsh-client-ui-primitives 的 lib/client.js。
 *
 * 现在的下发链路（读 @deepseek-ai/dsh-client-modules 源码确认）：
 *   clientModules 用 webServer.register({ kind:'prefix', path:'/plugins',
 *     auth:'anonymous', resource: req => this.fetchBundle(req) }) 统一下发；
 *   浏览器端的组合 URL 形如 `/plugins/??@deepseek-ai/dsh-client-ui-primitives/client.js&rev=<hash>`，
 *   即 pathname 恒为 `/plugins/`，包名与文件名都在 query 里。
 *
 * 注入点：
 *   精确路由 `/plugins/`（exact 先于 prefix 匹配，且 (kind,path) 与上游不重复）
 *   → 原样透传 ctx.clientModules.fetchBundle(request) → 读到 body 文本
 *   → 命中 renderTexToReact 就改写 → 以 no-store 下发。
 *   任何异常都退回「原样透传」，页面行为至少等同未安装。
 *
 * 卸载即净：两条 webServer 绑定都通过 ctx.effect 挂在本插件 fiber 上。
 */
import { createRequire } from 'node:module';
import z from '@deepseek-ai/schemastery';
import { applyPatch, PATCH_MARKER, PATCH_REVISION } from './patch.js';
import { injectStyles, STYLE_ID } from './styles.js';
/** 稳定插件名。 */
export const name = '@dsh-external/dsh-render-perf';
/** 插件版本：运行时直接读 package.json（单一来源，避免与版本号漂移）。 */
const pkgRequire = createRequire(import.meta.url);
export const version = pkgRequire('../package.json').version ?? '0.0.0';
/** 需要 webServer（注册路由）与 clientModules（取原始 bundle）就绪后才 apply。 */
export const inject = ['webServer', 'clientModules'];
/**
 * 组合 bundle 的精确下发路径。pathname 恒为 `/plugins/`，包名在 query 里。
 * 只接管这一个 pathname：chunk 请求走 `/plugins/<pkg>/<file>`，仍归上游 prefix 路由。
 */
const COMBO_PATH = '/plugins/';
/** 改写过结果的缓存上限（每条 = 一份组合 bundle 文本，实测 1~3 MB）。 */
const PATCH_CACHE_LIMIT = 6;
/** 自检端点：返回本插件的注入统计与目标包的真实下发 URL（只读诊断，不含敏感信息）。 */
const STATUS_PATH = '/render-perf-status';
/**
 * 插件配置 schema（schemastery）。
 *
 * 导出 Config 后，本插件才会在「设置 → 插件」里带出可配置项。
 */
export const Config = z.object({
    /** 总开关。关闭时不注册任何路由与样式。 */
    enabled: z.boolean().default(true),
    /** 补丁模式：element（默认，实测更快）/ html（试验：innerHTML 变体，上游实测更慢，仅单测覆盖）。 */
    mode: z.union([z.const('element'), z.const('html')]).default('element'),
    /** 整消息 settle 缓存：再次挂载同一段已定稿的消息时复用其 React 元素描述树。 */
    cacheSettled: z.boolean().default(true),
    /** L2 持久化缓存：localStorage 存压缩后的 KaTeX HTML（dshRP3:），跨刷新免编译（仍需 DOMParser + DOM→React）。 */
    useL2: z.boolean().default(true),
    /** 引用文本选区优化：A 收窄候选扫描 + B 点击引用复用松手时文本。 */
    optimizeSelection: z.boolean().default(true),
    /** 诊断日志：命中/未命中时往 host 日志打一行。 */
    verbose: z.boolean().default(false),
});
/**
 * 插件入口。
 * @param ctx - cordis 上下文（含 webServer / clientModules 服务）。
 * @param config - 插件配置。
 */
export function apply(ctx, config = {}) {
    const logger = ctx.logger ? ctx.logger('render-perf') : console;
    if (config.enabled === false) {
        logger.info?.('[dsh-render-perf] 已禁用，未注册任何路由');
        return;
    }
    const mode = config.mode ?? 'element';
    const verbose = config.verbose === true;
    const cacheSettled = config.cacheSettled !== false;
    const useL2 = config.useL2 !== false;
    const optimizeSelection = config.optimizeSelection !== false;
    const startedAt = Date.now();
    // ① 视口外 turn 渲染跳过：把样式注入 index.html（幂等，随 fiber 卸载摘除）
    ctx.effect(() => {
        const dispose = ctx.webServer.tapIndex((html) => injectStyles(html));
        logger.info?.('[dsh-render-perf] 已注入视口渲染跳过样式 #' + STYLE_ID);
        return () => {
            dispose();
            logger.info?.('[dsh-render-perf] 已摘除 index.html 样式 tap');
        };
    }, 'dsh-render-perf: viewport render skip styles');
    // ② 公式渲染缓存：接管客户端插件组合 bundle 的精确路由
    const modules = ctx.get('clientModules');
    if (modules === undefined || typeof modules.fetchBundle !== 'function') {
        logger.warn?.('[dsh-render-perf] 未找到 clientModules.fetchBundle，公式缓存未启用（仅样式生效）');
        return;
    }
    /** 已改写结果缓存：key = 请求 URL（含 rev），value = 改写后文本。 */
    const patchedByUrl = new Map();
    /** 是否已经报过「锚点未命中」，避免每次请求刷屏。 */
    let warnedMissingAnchor = false;
    /** 自检统计：只记录计数与最近一次请求的结果，供 /render-perf-status 查询。 */
    const stats = {
        requests: 0,
        patched: 0,
        missedAnchor: 0,
        relayed: 0,
        errors: 0,
        lastUrl: '',
        lastBytes: 0,
        lastPatchedBytes: 0,
        lastReason: '',
        lastError: '',
        lastFunction: '',
        lastMath: true,
        lastSettled: false,
        lastSettledReason: '',
        lastSelection: false,
        lastSelectionFilter: false,
        lastSelectionFastRead: false,
        lastSelectionTiming: false,
        lastSelectionReason: '',
        skipped: 0,
    };
    /** 客户端侧最近一次上报（由桌面端诊断面板 beacon 而来）。 */
    let browserStats = null;
    let browserStatsAt = 0;
    /**
     * 把一次 bundle 文本改写成带缓存的版本。
     * @param source - 原始组合 bundle 文本。
     * @param url - 请求 URL（仅用于日志）。
     * @returns 要下发的文本（失败时等于入参）。
     */
    const patchContent = (source, url) => {
        try {
            // 其他插件的 bundle（例如我们自己带 PATCH_MARKER 字面量的客户端包）不参与处理
            if (source.includes(PATCH_MARKER) && source.indexOf('renderTexToReact') < 0) {
                stats.skipped++;
                return source;
            }
            const result = applyPatch(source, { mode, cacheSettled, useL2, optimizeSelection });
            stats.lastUrl = url;
            stats.lastBytes = source.length;
            if (result.applied) {
                stats.patched++;
                stats.lastPatchedBytes = result.code.length;
                stats.lastReason = result.reason === 'already-patched' ? 'already-patched' : 'patched';
                stats.lastMath = result.math !== false;
                if (result.math === false)
                    stats.lastReason = 'selection-only';
                stats.lastFunction = String(result.functionName ?? '');
                stats.lastSettled = result.settled === true;
                stats.lastSettledReason = String(result.settledReason ?? '');
                stats.lastSelection = result.selection === true;
                stats.lastSelectionFilter = result.selectionFilter === true;
                stats.lastSelectionFastRead = result.selectionFastRead === true;
                stats.lastSelectionTiming = result.selectionTiming === true;
                stats.lastSelectionReason = String(result.selectionReason ?? '');
                if (verbose) {
                    const how = result.reason === 'already-patched'
                        ? '已带补丁标记'
                        : '命中函数 ' + String(result.functionName) + '，settle 缓存 ' + (result.settled ? 'on' : 'off');
                    logger.info?.('[dsh-render-perf] 渲染缓存已注入（' + how + '，' + source.length + ' → ' + result.code.length + ' 字节）');
                }
                return result.code;
            }
            stats.missedAnchor++;
            stats.lastReason = String(result.reason);
            stats.lastMath = result.math === true;
            stats.lastPatchedBytes = source.length;
            stats.lastSelection = false;
            stats.lastSelectionReason = 'skipped-math-anchor-missing';
            if (!warnedMissingAnchor) {
                warnedMissingAnchor = true;
                logger.warn?.('[dsh-render-perf] 组合 bundle 内未找到公式渲染函数（' + String(result.reason) +
                    '），已回退原样下发；如 DSH 升级改写了渲染器，请更新锚点。url=' + url);
            }
            return source;
        }
        catch (error) {
            stats.errors++;
            stats.lastError = String(error);
            logger.warn?.('[dsh-render-perf] 补丁异常，回退原样下发: ' + String(error));
            return source;
        }
    };
    /**
     * 构造与浏览器同 URL 的 Request，交给 clientModules 计算响应。
     * @param req - Node 入站请求。
     * @returns fetch 风格 Request。
     */
    const buildRequest = (req) => {
        let origin = 'http://127.0.0.1';
        try {
            origin = ctx.webServer.getOrigin();
        }
        catch { /* 未 listen 时用兜底 origin，pathname 才是选择依据 */ }
        const url = new URL(String(req.url ?? '/'), origin);
        return new Request(url, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: { accept: 'text/javascript,*/*' } });
    };
    /**
     * 原样透传一个 Response（非 JS 资源 / 非 200 / 异常兜底路径）。
     * @param res - Node 响应对象。
     * @param response - clientModules 计算出的 Response。
     */
    const relay = async (res, response) => {
        const body = Buffer.from(await response.arrayBuffer());
        const headers = { 'cache-control': 'no-store' };
        const contentType = response.headers.get('content-type');
        if (contentType !== null)
            headers['content-type'] = contentType;
        res.writeHead(response.status, headers);
        res.end(body);
    };
    /**
     * exact 路由处理：透传 clientModules 的下发结果，命中文档时改写后再返回。
     * @param req - Node 入站请求。
     * @param res - Node 响应对象。
     */
    const handler = async (req, res) => {
        let response;
        stats.requests++;
        try {
            const request = buildRequest(req);
            response = await modules.fetchBundle(request);
            const contentType = response.headers.get('content-type') ?? '';
            const isScript = /javascript|ecmascript/i.test(contentType);
            if (!response.ok || !isScript) {
                stats.relayed++;
                await relay(res, response);
                return;
            }
            const key = String(req.url ?? '/');
            const cached = patchedByUrl.get(key);
            if (cached !== undefined) {
                stats.patched++;
                stats.lastUrl = key;
                res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
                res.end(req.method === 'HEAD' ? undefined : cached);
                return;
            }
            const source = await response.text();
            // 只对 primitives 的 bundle（或确实含渲染函数的文本）计入补丁结果，避免别的插件包把 lastReason 冲掉
            const patched = key.includes('dsh-client-ui-primitives') || source.includes('renderTexToReact')
                ? patchContent(source, key)
                : (stats.skipped++, source);
            if (patchedByUrl.size >= PATCH_CACHE_LIMIT) {
                patchedByUrl.delete(patchedByUrl.keys().next().value);
            }
            patchedByUrl.set(key, patched);
            res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : patched);
        }
        catch (error) {
            logger.warn?.('[dsh-render-perf] 下发失败，尝试原样透传: ' + String(error));
            try {
                const fallback = response ?? (await modules.fetchBundle(buildRequest(req)));
                await relay(res, fallback);
            }
            catch (second) {
                logger.error?.('[dsh-render-perf] 透传也失败: ' + String(second));
                try {
                    res.writeHead(500);
                    res.end();
                }
                catch { /* 响应已发出，忽略 */ }
            }
        }
    };
    ctx.effect(() => {
        const dispose = ctx.webServer.register({
            kind: 'exact',
            path: COMBO_PATH,
            auth: 'anonymous',
            handler,
        });
        logger.info?.('[dsh-render-perf] 已接管客户端插件组合路由 ' + COMBO_PATH + '（mode: ' + mode + '）');
        return () => {
            dispose();
            patchedByUrl.clear();
            logger.info?.('[dsh-render-perf] 已释放 ' + COMBO_PATH);
        };
    }, 'dsh-render-perf: patched client bundle route');
    /**
     * 组装状态载荷：host 侧注入统计 + 浏览器侧 beacon + 目标包下发 URL。
     * @returns 可 JSON 序列化的状态对象。
     */
    const statusPayload = () => {
        let target;
        try {
            const graph = typeof modules.graph === 'function' ? modules.graph() : undefined;
            const plugins = Array.isArray(graph?.plugins)
                ? graph.plugins
                : Array.isArray(graph?.entries)
                    ? graph.entries
                    : [];
            const entry = plugins.find((p) => p?.id === '@deepseek-ai/dsh-client-ui-primitives');
            target = {
                entries: plugins.length,
                primitives: entry === undefined ? null : { url: entry.url, rev: entry.rev },
            };
        }
        catch (error) {
            target = { error: String(error) };
        }
        // 探针：tapIndex 是否仍注册着（对空 head 跑一遍 transform，不依赖真实请求）
        let styleTap = false;
        try {
            styleTap = String(ctx.webServer.applyIndexTaps('<head></head>')).includes(STYLE_ID);
        }
        catch { /* 忽略 */ }
        return {
            plugin: name,
            version,
            revision: PATCH_REVISION,
            enabled: true,
            mode,
            cacheSettled,
            useL2,
            selectionPatch: {
                enabled: optimizeSelection,
                applied: stats.lastSelection,
                filter: stats.lastSelectionFilter,
                fastRead: stats.lastSelectionFastRead,
                timing: stats.lastSelectionTiming,
                reason: stats.lastSelectionReason,
            },
            styleTap,
            uptimeMs: Date.now() - startedAt,
            host: stats,
            browser: browserStats,
            browserAgeMs: browserStatsAt === 0 ? null : Date.now() - browserStatsAt,
            target,
        };
    };
    // ③ 只读自检端点：JSON / ?format=html / ?b=<浏览器 beacon>
    ctx.effect(() => {
        const dispose = ctx.webServer.register({
            kind: 'exact',
            path: STATUS_PATH,
            auth: 'anonymous',
            handler: async (req, res) => {
                const method = String(req.method ?? 'GET').toUpperCase();
                const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
                if (!isLoopbackRequest(req)) {
                    res.writeHead(403, jsonHeaders);
                    res.end(JSON.stringify({ error: 'loopback-only' }));
                    return;
                }
                try {
                    if (method === 'POST') {
                        // beacon 只接受同源页面带自定义头（text/plain 跨站简单请求无法伪造）且限 32KB 的 JSON。
                        const marker = String(req.headers?.['x-dsh-render-perf'] ?? '');
                        const contentType = String(req.headers?.['content-type'] ?? '');
                        if (marker !== '1' || !/^application\/json\b/i.test(contentType)) {
                            res.writeHead(403, jsonHeaders);
                            res.end(JSON.stringify({ error: 'beacon-header-required' }));
                            return;
                        }
                        let raw;
                        try {
                            raw = await readRequestBody(req, 32768);
                        }
                        catch (error) {
                            const tooLarge = error.code === 'TOO_LARGE';
                            res.writeHead(tooLarge ? 413 : 400, jsonHeaders);
                            res.end(JSON.stringify({ error: tooLarge ? 'body-too-large' : 'body-unreadable' }));
                            return;
                        }
                        let parsed;
                        try {
                            parsed = JSON.parse(raw);
                        }
                        catch {
                            parsed = undefined;
                        }
                        if (parsed === null || parsed === undefined || typeof parsed !== 'object' || Array.isArray(parsed)) {
                            res.writeHead(400, jsonHeaders);
                            res.end(JSON.stringify({ error: 'invalid-json-object' }));
                            return;
                        }
                        browserStats = parsed;
                        browserStatsAt = Date.now();
                        res.writeHead(200, jsonHeaders);
                        res.end('{"ok":true}');
                        return;
                    }
                    if (method !== 'GET' && method !== 'HEAD') {
                        res.writeHead(405, { allow: 'GET, HEAD, POST', 'cache-control': 'no-store' });
                        res.end();
                        return;
                    }
                    const url = new URL(String(req.url ?? '/'), 'http://local');
                    const data = statusPayload();
                    if (url.searchParams.get('format') === 'html') {
                        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(renderStatusHtml(data));
                        return;
                    }
                    res.writeHead(200, jsonHeaders);
                    res.end(JSON.stringify(data, null, 2));
                }
                catch (error) {
                    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ error: String(error) }));
                }
            },
        });
        return () => dispose();
    }, 'dsh-render-perf: status endpoint');
    if (verbose)
        logger.info?.('[dsh-render-perf] 标记 ' + PATCH_MARKER + ' 会在命中后写入浏览器 globalThis');
}
/** 判定请求是否来自本机回环地址（非 socket 的进程内调用按本机处理）。 */
function isLoopbackRequest(req) {
    const raw = String(req?.socket?.remoteAddress ?? '');
    if (raw === '')
        return true;
    return raw === '::1' || raw.startsWith('127.') || raw.startsWith('::ffff:127.');
}
/** 读取请求体并限制大小；超过上限抛 code=TOO_LARGE。 */
async function readRequestBody(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > limit) {
            const error = new Error('request-body-too-large');
            error.code = 'TOO_LARGE';
            throw error;
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
}
/** 把字符串转义成可放进 HTML 文本/属性里的形式。 */
function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/**
 * 渲染人类可读的诊断页（/render-perf-status?format=html）。
 * @param data - statusPayload() 的结果。
 * @returns 完整 HTML 文本。
 */
function renderStatusHtml(data) {
    const host = data.host ?? {};
    const browser = data.browser ?? null;
    const b = browser ?? {};
    const s = b.settled ?? {};
    const sel = b.selection ?? null;
    const selPatch = data.selectionPatch ?? {};
    const total = Number(b.hits ?? 0) + Number(b.misses ?? 0);
    const rate = total > 0 ? ((Number(b.hits ?? 0) / total) * 100).toFixed(1) + '%' : '—';
    const sTotal = Number(s.hits ?? 0) + Number(s.misses ?? 0);
    const sRate = sTotal > 0 ? ((Number(s.hits ?? 0) / sTotal) * 100).toFixed(1) + '%' : '—';
    const num = (v) => (typeof v === 'number' ? v.toLocaleString('zh-CN') : '—');
    const cell = (label, value) => '<tr><td style="padding:6px 14px 6px 0;opacity:.7">' + escapeHtml(label) + '</td><td><b>' + value + '</b></td></tr>';
    const patchState = host.lastReason === 'patched' || host.lastReason === 'already-patched'
        ? '<span style="color:#16a34a">已生效</span>'
        : host.patched > 0 ? '<span style="color:#16a34a">已下发</span>' : '<span style="color:#d97706">尚未命中</span>';
    const browserState = browser === null
        ? '<span style="color:#d97706">等待客户端上报（打开插件详情页或等页面加载）</span>'
        : (b.patched === true || b.rev !== undefined ? '<span style="color:#16a34a">补丁已加载</span>' : '<span style="color:#d97706">未见补丁标记</span>');
    const page = b.page ?? {};
    const errors = Array.isArray(b.errors) ? b.errors : [];
    return [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
        '<title>dsh-render-perf 诊断</title></head>',
        '<body style="font:14px/1.7 system-ui,Segoe UI,Microsoft YaHei,sans-serif;margin:0;background:#0f172a;color:#e2e8f0">',
        '<main style="max-width:960px;margin:0 auto;padding:28px 20px">',
        '<h1 style="font-size:22px;margin:0 0 4px">⚡ dsh-render-perf 诊断</h1>',
        '<p style="margin:0 0 18px;opacity:.7">' + escapeHtml(data.plugin) + ' · v' + escapeHtml(data.version) +
            ' · 补丁修订 ' + escapeHtml(data.revision) + ' · 模式 ' + escapeHtml(data.mode) +
            ' · settle 缓存 ' + (data.cacheSettled ? 'on' : 'off') + '</p>',
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px">',
        '<section style="background:#1e293b;border-radius:12px;padding:16px 18px">',
        '<h2 style="font-size:15px;margin:0 0 8px">Host 注入</h2>',
        '<table style="border-collapse:collapse;font-size:13px">',
        cell('状态', patchState),
        cell('请求 / 已打补丁 / 未命中锚点', num(host.requests) + ' / ' + num(host.patched) + ' / ' + num(host.missedAnchor)),
        cell('最近原因', escapeHtml(host.lastReason || '—')),
        cell('最近函数', escapeHtml(host.lastFunction || '—')),
        cell('settle 缓存', host.lastSettled === true ? '已注入' : escapeHtml(host.lastSettledReason || '未注入')),
        cell('选区优化补丁（A/B）', selPatch.applied === true
            ? '已注入：A ' + (selPatch.filter === true ? '✓' : '✗') + ' / B ' + (selPatch.fastRead === true ? '✓' : '✗') + ' / 计时 ' + (selPatch.timing === true ? '✓' : '✗')
            : escapeHtml(selPatch.reason || '未注入')),
        cell('最近字节', num(host.lastBytes) + ' → ' + num(host.lastPatchedBytes)),
        '</table></section>',
        '<section style="background:#1e293b;border-radius:12px;padding:16px 18px">',
        '<h2 style="font-size:15px;margin:0 0 8px">客户端侧（引用文本优化）</h2>',
        '<table style="border-collapse:collapse;font-size:13px">',
        cell('状态', sel === null ? '等待选区/引用操作或未注入' : '已加载 · 修订 ' + escapeHtml(sel.rev || '—')),
        cell('A 候选扫描收窄 / B 点击复用 / 计时', sel === null ? '—' : ((sel.filter === true ? '已启用' : '未启用') + ' / ' + (sel.fastRead === true ? '已启用' : '未启用') + ' / ' + (sel.timing === true ? '已启用' : '未启用'))),
        cell('readTextSelection 调用 / 总耗时 / 最大', sel && sel.readTextSelection ? num(sel.readTextSelection.calls) + ' / ' + (Number(sel.readTextSelection.ms ?? 0).toFixed(1)) + ' ms / ' + (Number(sel.readTextSelection.maxMs ?? 0).toFixed(1)) + ' ms' : '—'),
        cell('selectedText 调用 / 总耗时 / 最大', sel && sel.selectedText ? num(sel.selectedText.calls) + ' / ' + (Number(sel.selectedText.ms ?? 0).toFixed(1)) + ' ms / ' + (Number(sel.selectedText.maxMs ?? 0).toFixed(1)) + ' ms' : '—'),
        cell('点击引用 readText 调用 / 快速命中 / 回退全量 / 总耗时', sel && sel.readText ? num(sel.readText.calls) + ' / ' + num(sel.readText.fastHits) + ' / ' + num(sel.readText.slowHits) + ' / ' + (Number(sel.readText.ms ?? 0).toFixed(1)) + ' ms' : '—'),
        '</table></section>',
        '<section style="background:#1e293b;border-radius:12px;padding:16px 18px">',
        '<h2 style="font-size:15px;margin:0 0 8px">客户端侧（公式缓存）</h2>',
        '<table style="border-collapse:collapse;font-size:13px">',
        cell('状态', browserState + (data.browserAgeMs !== null ? '<span style="opacity:.6;font-weight:400"> · ' + Math.round(data.browserAgeMs / 1000) + 's 前</span>' : '')),
        cell('命中 / 未命中', num(b.hits) + ' / ' + num(b.misses)),
        cell('命中率', rate),
        cell('缓存条目 / 权重', num(b.entries) + ' / ' + num(b.weight)),
        cell('未命中总耗时', typeof b.missMs === 'number' ? b.missMs.toFixed(1) + ' ms' : '—'),
        cell('淘汰次数', num(b.evictions)),
        cell('L2 命中 / 写入 / 配额错误', num(b.l2?.hits) + ' / ' + num(b.l2?.writes) + ' / ' + num(b.l2?.quotaErrors)),
        cell('L2 占用（条 / 字节 / 上限）', num(b.l2?.keys) + ' / ' + num(b.l2?.bytes) + ' / ' + num(b.l2?.max)),
        cell('流式预热（调用 / 命中 / 候选）', num(b.warm?.calls) + ' / ' + num(b.warm?.hits) + ' / ' + num(b.warmed)),
        cell('KaTeX / 修订', escapeHtml((b.katex || '—') + ' / ' + (b.rev || '—'))),
        '</table></section>',
        '<section style="background:#1e293b;border-radius:12px;padding:16px 18px">',
        '<h2 style="font-size:15px;margin:0 0 8px">客户端侧（整消息 settle 缓存）</h2>',
        '<table style="border-collapse:collapse;font-size:13px">',
        cell('启用', s.enabled === true ? '是' : '否'),
        cell('命中 / 未命中', num(s.hits) + ' / ' + num(s.misses)),
        cell('命中率', sRate),
        cell('条目 / 权重', num(s.entries) + ' / ' + num(s.weight)),
        cell('淘汰次数', num(s.evictions)),
        '</table></section>',
        '<section style="background:#1e293b;border-radius:12px;padding:16px 18px">',
        '<h2 style="font-size:15px;margin:0 0 8px">页面</h2>',
        '<table style="border-collapse:collapse;font-size:13px">',
        cell('公式数 / DOM 节点', num(page.katexCount) + ' / ' + num(page.nodeCount)),
        cell('视口跳过样式', page.styleOn === true ? '已启用' : '未启用'),
        cell('长任务累计（次 / ms）/ 最长', num(b.perf?.ltTotal) + ' / ' + num(b.perf?.ltTotalMs) + ' / ' + num(b.perf?.ltMax)),
        cell('最近 30s 长任务（次 / ms）', num(b.perf?.ltRecent) + ' / ' + num(b.perf?.ltRecentMs)),
        cell('前端错误 / 噪声', String(browser === null ? '—' : errors.length) + ' / ' + num(b.perf?.noise)),
        '</table>',
        errors.length > 0
            ? '<ul style="font-size:12px;opacity:.8;margin:8px 0 0;padding-left:18px">' +
                errors.map((e) => '<li>' + escapeHtml(e) + '</li>').join('') + '</ul>'
            : '',
        '</section>',
        '</div>',
        '<p style="margin:16px 0 0;font-size:12px;opacity:.55">JSON: <a href="?format=json" style="color:#93c5fd">/render-perf-status</a> · 刷新本页即可重新读取</p>',
        '</main></body></html>',
    ].join('');
}
//# sourceMappingURL=index.js.map