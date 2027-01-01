# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0-rc.2-rev.11] - 2027-01-01

### Changed

- **全面转为 DSH Desktop 桌面端插件**：README、package 描述/关键词、locale、诊断面板与状态页文案统一改为桌面端定位；保留 `dsh.client.platform: "web"`（DSH Desktop 客户端插件加载器唯一识别的平台标识），并在 README 中说明。
- 版本 `0.4.0-rc.2-rev.10` → `0.4.0-rc.2-rev.11`；`PATCH_REVISION` / `SELECTION_REVISION` → 11；`package.json`、`package-lock.json`、`cordis.patch.yml`、插件索引与 Release 标签同步为 `v0.4.0-rc.2-rev.11`。
- 更新 `index.json`：桌面端插件标题/描述，版本固定到 rev.11 的预构建提交。

### Removed

- 从公开仓库与本地源码中移除旧在线版本/原项目相关的 README 存档、`FORK-NOTES.md` 及对外链接（MIT 许可证要求的版权声明保留在 `LICENSE`）。

## [0.4.0-rc.2-rev.10] - 2027-01-01

### Removed

- **Turbo CSS 功能整体删除**：移除可选块级视口跳过样式、面板开关、`pageInfo.turboOn` 与 host 状态页对应行；激活时清理旧 localStorage 与旧样式节点。

### Fixed

- **已补丁 bundle 丢弃选区补丁**：`applyPatch` 的已补丁分支现在返回 `applySelectionPatch` 的 `code`，并使用更精确的 `hasMathPatch()` 判据；实测先 `optimizeSelection:false` 再默认应用会真正补上选区补丁。
- **行尾内联公式仍可能被行级 paint containment 裁剪**：给含 `.katex` 的消息行增加 `padding-bottom:0.3em`。
- **流式期间引用竞态**：B 快速路径在存在流式输出行时禁用，回退全量校验。
- **公式锚点失配连坐选区补丁**：数学锚点失败时仍独立尝试选区补丁，返回 `selection-only`。
- **`onReset` 提前返回**：公式统计对象缺失时仍清零选区统计。

### Security / Robustness

- `/render-perf-status` 仅接受回环请求；beacon 改为需自定义头的 POST JSON，限 32KB，消除 URL 超长静默失败与跨站简单请求伪造；不再支持 `?b=`。
- 单测新增流式禁快路径、selection-only、partial-upgrade、样式断言；`verify-patch` 仍校验真实 primitives+chat 组合。
- 版本 `0.4.0-rc.2-rev.10`；`PATCH_REVISION` / `SELECTION_REVISION` → 10。

## [0.4.0-rc.2-rev.9] - 2027-01-01

### Fixed

- **KaTeX 底部被裁一小块**：DSH 0.4.0-rc.2 的 compact 视图对含公式的 `p/ul/ol/h1-h6` 使用 `overflow-y:hidden` + 仅 1px `padding-bottom`，`.katex-display` 也使用 `overflow-y:hidden` 且无补偿，分式/下标下降部会被裁掉。插件注入样式新增：
  - `[data-chat-turn] [data-markdown-variant="compact"] :is(p,ul,ol,h1,h2,h3,h4,h5,h6):has(.katex){padding-bottom:0.3em !important}`
  - `[data-chat-turn] .katex-display{padding-bottom:0.25em !important}`

### Changed

- 版本 `0.4.0-rc.2-rev.8` → `0.4.0-rc.2-rev.9`；`PATCH_REVISION` / `SELECTION_REVISION` → 9；`package.json`、`package-lock.json`、README 同步。公式缓存 key 随修订号刷新（重建一次）。

### Verified

- `npm run build`、`npm run test`、`verify-patch` 全部通过；重启后用户切回数学会话复查截图确认公式底部弧线完整、裁剪消失；`/render-perf-status` 显示 `version 0.4.0-rc.2-rev.9`、`revision 9`、`browser.rev 9`、`styleOn=true`，无前端错误。

## [0.4.0-rc.2-rev.8] - 2027-01-01

### Added

- **引用文本选区优化 A（候选扫描收窄）**：`readTextSelection` 的候选过滤改为先判当前 `turn` 与 assistant prose，再对当前 turn 的少量候选执行 `isEnabledSource`（逐级 `getComputedStyle`），避免长会话中每次选区都扫描全部历史消息的文本源。
- **引用文本选区优化 B（点击引用复用）**：点击“引用文本”时，若 DOM 版本未变且实时选区范围与已校验 `range` 完全相同，复用松手时算好的 `current.text`，跳过第二次 `readTextSelection` + `selectedText`；否则回退原 `forceRecheckText=true` 全量校验。
- **诊断**：新增 `globalThis.__DSH_SEL_PERF__`（`readTextSelection` / `selectedText` 调用、总耗时、最大耗时；`readText` 调用、`fastHits`、`slowHits`）并接入客户端 beacon、诊断面板与 `/render-perf-status`（JSON + HTML）。

### Changed

- 版本号 `0.4.0-rc.2-rev.7` → `0.4.0-rc.2-rev.8`（本地第 8 次修改）；`PATCH_REVISION` / `SELECTION_REVISION` → 8；`package.json`、`package-lock.json`、README 同步；`engines.dsh` 保持 `^0.4.0-rc.1`。
- Config 新增 `optimizeSelection`（默认 `true`）；`src/patch.ts` 通过新模块 `src/selection-patch.ts` 注入选区补丁，所有子项独立 fail-safe（锚点失配只跳过对应项）。
- `scripts/verify-patch.mjs` 改用真实 primitives + chat bundle 组合校验；`scripts/unit-test.mjs` 新增选区 A/B、计时、部分降级与组合补丁用例。

### Verified

- `npm run build`、`npm run test`、`node scripts/verify-patch.mjs --mode=html` 全部通过；真实 app.asar 校验 `selection: true | filter: true | fastRead: true | timing: true`、幂等、语法 OK。
- 重启后 `/render-perf-status` 显示 `version 0.4.0-rc.2-rev.8`、`revision 8`、`selectionPatch.applied=true`、浏览器 `rev 8`。
- 用户在原先很卡的长数学会话复验后反馈“确实快多了”；实测 `browser.selection.readText {calls:2, fastHits:2, slowHits:0}`（B 快速复用 2/2 命中）、`selectedText {calls:6, ms:0.2}`、`readTextSelection {calls:124, ms:90.3, maxMs:24.8}`。

## [0.4.0-rc.2-rev.7] - 2026-12-30

### Changed (仅版本号元数据，补丁修订 7)

- **版本号**：`0.4.0-rc.1-rev.6` → `0.4.0-rc.2-rev.7`（本地第 7 次修改）；`package.json`、`package-lock.json`、README 顶部同步；`engines.dsh` 保持 `^0.4.0-rc.1`，功能与补丁修订 7 不变。
- **兼容性验证**：DSH 0.4.0-rc.2 下 `npm run test` 全过；`verify-patch` 对当前实际 primitives bundle PASS；无 rc.1→rc.2 迁移项。

## [0.4.0-rc.1-rev.6] - 2026-12-27

### Changed (适配 DSH 0.4.0-rc.1，补丁修订 7)

- **版本/兼容**：`version` → `0.4.0-rc.1-rev.6`（第6次修改）；`engines.dsh` → `^0.4.0-rc.1`（此前 `^0.3.0-rc.5` 不接受 0.4.x，DSH 会跳过该 bundle）。
- **`renderSettled` 新增第 6 参数 `textInteractionSource`**（0.4.0-rc.1 primitives bundle）：补丁参数校验接受 5 或 6 个参数；有第 6 参时把它（`"1"`/`"0"`）追加进 settle 缓存 key，`undefined` 与 `false` 同 key、`true` 独立条目，避免串缓存；旧 5 参数签名仍兼容。
- **`PATCH_REVISION` 6 → 7**：缓存 key 自动失效重建。
- 其他选择器/插槽复核（`data-chat-turn`、`data-chat-flow-key`、`data-streaming`、`data-markdown-variant`、`plugins.row.config`）仍存在；0.4.0-rc.1 的 upgrade-guide（v0.4.0-alpha.1/2/3）均不涉及本插件表面。
- 单测新增 `textInteractionSource` 缓存键用例与旧 5 参数兼容用例。

## [0.3.0-rc.5-rev.5] - 2026-12-25

### Changed

- **版本号改名（仅元数据）**：版本号改为 `<DSH版本>-rev.<修改次数>`，即 `0.3.0-rc.5-rev.5`（SemVer 预发布后缀，纯 ASCII，第 5 次修改）；`package.json`、`package-lock.json`、README 顶部同步；`/render-perf-status` 的 `version` 字段（运行时读 `package.json`）随之显示新名字。前一版 `0.5.0-local.1` 对应第4次修改，功能无变化。
- 补丁修订 `PATCH_REVISION` 仍为 6。

## [0.5.0-local.1] - 2026-12-25

### Fixed (本地全面修复，补丁修订 6，适配 DSH 0.3.0-rc.5)

- **`enabled:false` 真正生效**：host 状态加 `enabled`；客户端启动先探测 `/render-perf-status`（重试 3×600ms），host 活跃才激活样式兜底/turbo/观测/beacon/预热/面板；禁用时客户端完全惰性。
- **L2 加固**：双 32 位哈希（FNV-1a + djb2）+ key 长度；存储前缀升 `dshRP3:` 并启动清理旧 `dshRP2:*`；KaTeX 高频片段静态字典可逆压缩（`\u0001`+私有区字符）；上限 3,000,000；QuotaExceeded 淘汰最旧 25% 重试一次（仍失败才禁用），新增 `l2.quotaErrors`。
- **预热增强**：调度 700→300ms、预算 16→32、idle timeout；新增 `warm.calls` / `warm.hits`（预热条目后来被真实渲染命中）；预热不写 L2。
- **turbo CSS 收窄**：只对 `[data-markdown-variant]` 直接子块与 `.katex-display` 应用（旧版对任意后代 p/li 生效）；仍默认关。
- **长任务统计修正**：`ltTotal/ltTotalMs/ltMax` 全量累计（不再被 200 条环截断）；最近 30s 窗口仍用环。
- **错误分类**：`ResizeObserver loop…` 单独计 `perf.noise`，真实 errors 只留最近 8 条。

### Added

- **10 秒帧率采样**（面板按钮）：avgFps / p95 帧 / max 帧 / >50ms 卡顿帧 / 同窗口 longtask 增量，供 turbo CSS 开/关 A/B。
- 单测：L2 压缩往返、前缀迁移、双哈希格式、配额回退、预热统计、html 模式用例。
- 文档/元数据：版本 `0.5.0-local.1`；`engines.dsh: ^0.3.0-rc.5`；`src/index.ts` 的 version 改为运行时读 `package.json`（`createRequire`）；README 更新。

### Known limits (不可在插件内修复)

- 真虚拟化 / keep-alive：需接管DSH `conversation.chat.flow` 渲染树。
- 带 `fileMentions` 的消息命中 settle 缓存：DSH `forClosing()` 每次新造闭包对象，无安全等价判据。
- DSH 重写 `renderTexToReact`/`renderSettled` 锚点时只能 fail-safe 原样下发（状态 `lastReason` 可见）。

## [0.4.0-local.1] - 2026-12-16

### Added (本地进化版 0.4，补丁修订 5)

- **L2 持久化缓存**：`localStorage` 存 KaTeX HTML（索引 `dshRP2:index` 带 LRU，总量 2.5MB，单条 >200KB 不存），刷新后首次渲染命中 L2 跳过 `renderToString` 编译；`config.useL2` 可关；统计 `l2.hits/writes/bytes/keys/evicted`。
- **流式 settle 预热**：补丁暴露 `globalThis.__DSH_RENDER_PERF_WARM__(tex, display)`；客户端在 `[data-streaming]` 期间空闲时提取 `$$…$$`/`$…$` 候选并预热（每次 ≤16 个、去重），settle 时直接命中 L1。
- **运行时健康观测**：`PerformanceObserver('longtask')` 累计/最近 30s 次数与时长、最长一条、`performance.memory` 堆占用，进面板新卡片与 beacon。
- **turbo CSS（可选，默认关）**：面板按钮开关（存 localStorage `dshRenderPerfTurbo`），额外对 `[data-chat-turn]` 内块级元素（p/ul/ol/pre/blockquote/table/h1-h6/.katex-display）应用 `content-visibility:auto;contain-intrinsic-size:auto 4em`。
- 面板显示 L2 命中/写入/占用、已预热候选数、turbo CSS 状态与开关、`warmReady`。

### Fixed

- host 只对 primitives 的 bundle（或含 `renderTexToReact` 的文本）计入补丁结果，避免别的插件包把 `lastReason` 覆盖成 `anchor-not-found`；新增 `skipped` 计数。
- `scripts/unit-test.mjs` 增加 L2 持久化用例（模拟刷新后 L2 命中、`useL2=false` 不注入）。

## [0.3.0-local.1] - 2026-12-15

### Added (本地进化版，面向 DSH 0.3.0-rc.2)

- **缓存引擎 2.0**：真 LRU（命中续期）+ 条目/权重双预算（2048 条 / 8MB，单条 >400KB 不缓存）+ `katex.version`/补丁修订号进 key；统计新增 `evictions/entries/weight/missMs/lastMissMs`。
- **整消息 settle 缓存**：记忆 `renderSettled(text, labels, fileMentions, pathImages, omitHtml)` 结果（128 条 / 2MB），再次挂载已定稿消息时跳过 `parseGfmWithMath` + `renderBlocks`；`config.cacheSettled` 可关，锚点失配自动降级为公式缓存。
- **诊断面板回归**：客户端模块通过 `plugins.row.config`（key=`@dsh-external/dsh-render-perf#render-perf`）在「插件 → 渲染性能」配置页显示实时统计；每 2s beacon 到 host。
- **状态端点**：`/render-perf-status` 新增 `?format=html` 诊断页与 `?b=` beacon 汇总。
- **自检升级**：`npm run verify` 直接解析 `D:\DSH Desktop\resources\app.asar` 的当前 bundle；新增 `scripts/unit-test.mjs`（LRU/权重/签名失效/抛错行为）。

### Changed

- `package.json` 增加 `dsh.client`、`./client` 导出与 `build:client`；版本 `0.3.0-local.1`；Config 新增 `cacheSettled`。

## [0.2.0-local.1] - 2026-12-15

### Changed

- 首个 0.3.0-rc.2 本地适配：注入点从 `/assets/index-*.js` 改为 `/plugins/` exact 路由 + `clientModules.fetchBundle`；锚点升级到 `renderTexToReact`（反引号、`(0,react_jsx_runtime.jsx)`）；`tapIndex` 样式保留；客户端面板因槽位消失被移除；新增 `/render-perf-status`。
## [0.1.0] - 2026-09-16

### Added

- **公式渲染结果缓存（host 端，不修改 DSH 安装目录）**：注册 `webServer` exact 路由拦截
  `/assets/index-<hash>.js` 响应，在响应流中为数学渲染函数注入 `(displayMode, LaTeX) → React 元素数组`
  的 LRU 缓存（上限 20000 条）。命中时跳过 KaTeX 编译、DOMParser 解析与递归 React 元素构造。
- **视口外渲染跳过（client 端样式 / host 端 tapIndex 注入）**：对 `[data-chat-turn][data-chat-flow-key]`
  应用 `content-visibility: auto` + `contain-intrinsic-size: auto 1200px`，让滚动视口外的 turn
  不参与样式计算、布局、绘制与合成。
- **设置中心诊断面板**：实时显示缓存命中/未命中次数、命中率、缓存条目、视口跳过状态与当前页面规模。
- **补丁自检脚本** `scripts/verify-patch.mjs`：对真实前端 bundle 应用补丁并做幂等与语法校验。
- **fail-safe 设计**：补丁锚点匹配失败时原样返回未修改产物并在日志告警，页面行为等同未安装。

### Performance

实测会话「公式密集型长会话」（34,414 DOM 元素 / 502 个 KaTeX 表达式，
Chrome 151 / PerformanceObserver longtask）：

| 场景 | 优化前 | 优化后 | 变化 |
|---|---|---|---|
| 切走再切回（热，公式全命中缓存） | 1832 ms | 455 ms | −75% |
| 打开会话（冷 / 部分命中） | ~2000 ms | 535 ms | −73% |
| 热切回时缓存 miss 增长 | — | 0 | 零重复编译 |
| JS 堆 | 110 MB | 72 MB | 下降 |

按 DOM 元素归一化：每元素渲染成本 0.0671 ms → 0.0132 ms（约 5×）。

### Notes

- 补丁模式默认为 `element`（缓存 React 元素数组）。另提供 `html` 模式
  （缓存 HTML 字符串 + `dangerouslySetInnerHTML`），实测**更慢**（699~774 ms），
  已在代码中保留但默认不启用。
- 跨会话切换时 React 仍需为新挂载的 fiber 创建 DOM 节点（剩余约 455 ms），
  要进一步消除需要前端源码级的 keep-alive 或虚拟化。
- Electron 桌面端走 `file://` 协议，不经 webserver，本插件不适用。
