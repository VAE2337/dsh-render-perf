/**
 * DSH Desktop 桌面端渲染性能样式（host 端通过 webServer.tapIndex 注入 index.html）。
 *
 * 实测 DOM 层级（2026-09-15，dsh 0.1.6-alpha.1）：
 *   div.wSkVaW_scrollBody[data-conversation-scroll]        ← 会话滚动容器
 *     └ div.EvIC1a_column[data-chat-flow]                  ← 消息列
 *         └ div.EvIC1a_flowItem[data-chat-turn][data-chat-flow-key]  ← 单条 turn（落点）
 *             └ div.hWmORq_body > div._markdown_5pusd_5 > .katex
 *
 * 选择器刻意使用 data 属性而非 CSS Modules 哈希类名（EvIC1a_flowItem 这类
 * 哈希随构建变化，data 属性是稳定契约）。
 *
 * content-visibility:auto 让视口外的 turn 跳过样式计算/布局/绘制/合成，
 * 直接削减 GPU 与显存压力；contain-intrinsic-size 提供占位高度，
 * 并用 auto 关键字记住上次实测尺寸，抑制滚动条跳动。
 */
/** 注入到 <head> 的样式元素 id（幂等标记）。 */
export const STYLE_ID = 'dsh-render-perf-style';
/** 渲染性能样式表（rev.10：Turbo CSS 已移除；行内公式行加底部留白防止行级 paint containment 裁剪）。 */
export const RENDER_PERF_STYLES = '[data-chat-turn][data-chat-flow-key]{content-visibility:auto;contain-intrinsic-size:auto 1200px}' +
    /*
     * 行级防裁剪：content-visibility:auto 会给消息行建立 paint containment；正文体没有 compact 的 1px 补偿，
     * 行尾内联 KaTeX 的下降部会被行底裁掉。给含公式的消息行补底部留白，保持原视口跳过收益。
     */
    '[data-chat-turn][data-chat-flow-key]:has(.katex){padding-bottom:0.3em}' +
    /*
     * KaTeX 底部防裁剪（2027-01-01，rev.9）：DSH 0.4.0-rc.2 的 compact 视图对含公式的
     * p/ul/ol/h1-h6 设了 overflow-y:hidden + padding-bottom:1px，.katex-display 也设了
     * overflow-y:hidden 且无补偿；分式/下标的下降部在分数像素行盒边缘会被裁掉一条。
     * 这里只给公式容器补底部留白，不改内容、字号、行高与选区分辨逻辑。
     */
    '[data-chat-turn] [data-markdown-variant="compact"] :is(p,ul,ol,h1,h2,h3,h4,h5,h6):has(.katex){padding-bottom:0.3em !important}' +
    '[data-chat-turn] .katex-display{padding-bottom:0.25em !important}';
/**
 * 把样式插入 index.html 的 </head> 之前（幂等：已存在则原样返回）。
 * @param html - 原始 index.html 文本。
 * @returns 注入样式后的 HTML。
 */
export function injectStyles(html) {
    if (html.includes(STYLE_ID))
        return html;
    const tag = '<style id="' + STYLE_ID + '">' + RENDER_PERF_STYLES + '</style>';
    if (/<\/head>/i.test(html))
        return html.replace(/<\/head>/i, tag + '</head>');
    return tag + html;
}
//# sourceMappingURL=styles.js.map