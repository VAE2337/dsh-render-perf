# ⚡ dsh-render-perf（DSH Desktop 桌面端渲染性能插件）

DeepSeek Harness（DSH）**桌面端**渲染性能插件。面向 DSH Desktop 中公式密集、历史较长的会话，在运行时向桌面端内嵌的 DSH 客户端插件组合 bundle 注入渲染缓存与样式；**不修改 DSH Desktop 安装目录**，所有改动都在本插件自己的代码与运行时内完成。

当前版本：`0.4.0-rc.2-rev.11`（补丁修订 11；`engines.dsh: ^0.4.0-rc.1`，同时接受 `0.4.0-rc.2`）。

> **兼容性说明**：`package.json` 中 `dsh.client.platform` 保持为 `"web"`。这是 DSH Desktop 当前客户端插件加载器唯一识别的平台标识（DSH Desktop 内嵌同一套客户端插件运行时）；改成 `desktop` 会导致加载器跳过本插件。本插件是 **DSH Desktop 桌面端插件**，不依赖外部浏览器。

## 功能

- **KaTeX 公式缓存**：按 `KaTeX 版本 + 补丁修订 + 显示模式 + LaTeX 源码` 缓存渲染结果，跳过重复的 `renderToString`、`DOMParser` 与 DOM→React 构造。
- **整消息 settle 缓存**：已定稿消息再次挂载时复用 React 元素描述树，跳过 Markdown 解析与块渲染；带条目数/文本权重双预算。
- **L2 持久化缓存**：将压缩后的 KaTeX HTML 存入 `localStorage`（`dshRP3:` 前缀，双哈希 key + 长度，上限 3,000,000），刷新后跳过重复编译。
- **流式预热**：输出流式文本中的公式候选提前编译进缓存。
- **引用文本选区优化**：
  - A：收窄 `readTextSelection` 的候选扫描（先判断当前 turn / assistant prose，再做可见性样式检查）。
  - B：点击“引用文本”时，在 DOM 版本未变、无流式输出、实时选区与已校验范围完全一致时复用松手时算好的文本；否则回退原全量校验。
- **渲染裁剪修复**：为 `.katex-display`、compact 视图公式容器以及含 KaTeX 的消息行补足底部留白，避免分式、下标下降部被 `overflow-y:hidden` 或行级 `content-visibility` 裁掉。
- **视口外跳过**：按消息行启用 `content-visibility:auto` 与 `contain-intrinsic-size:auto 1200px`。
- **诊断**：DSH Desktop → 设置 → 插件 → 桌面端渲染性能；公式/settle/L2/选区统计、长任务、堆占用、前端错误与 10 秒帧率采样。
- **自检端点**：`/render-perf-status`（JSON）与 `?format=html`（诊断页），仅接受本机回环请求；桌面端客户端 beacon 通过带 `x-dsh-render-perf: 1` 头的 POST JSON 上报（32KB 上限）。

## 在 DSH Desktop 中安装

### 方式一：Release 预构建包

1. 打开 **DSH Desktop → 插件**，点击**添加插件**；
2. 粘贴预构建包地址：

```text
https://github.com/VAE2337/dsh-render-perf/releases/download/v0.4.0-rc.2-rev.11/dsh-external-dsh-render-perf-0.4.0-rc.2-rev.11.tgz
```

### 方式二：DSH Desktop 自定义插件索引

在 DSH Desktop 插件页启用实验性“自定义插件索引”，在**发现 → 添加索引源**填写：

```text
https://raw.githubusercontent.com/VAE2337/dsh-render-perf/main/index.json
```

索引中的版本固定到本仓库的完整提交，包已包含预构建的 `lib/`。

### 方式三：本地开发安装

本地插件目录通过 DSH Desktop profile 的 junction 挂载（`profiles/desktop/node_modules/@dsh-external/dsh-render-perf` → 本插件目录）。修改源码后：

```powershell
npm install
npm run build
npm run test
# 然后重启 DSH Desktop 使 host 端与客户端 bundle 更新
```

`npm run build` 会生成 `lib/`（host 端 + 桌面端客户端）；`npm run test` 运行单测和真实 `app.asar` bundle 校验。

## 配置

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 总开关；关闭时不注册路由与样式，桌面端客户端保持惰性 |
| `mode` | `'element' \| 'html'` | `element` | 公式缓存返回形态；`html` 为试验模式 |
| `cacheSettled` | boolean | `true` | 整消息 settle 缓存 |
| `useL2` | boolean | `true` | localStorage 持久化 KaTeX 缓存 |
| `optimizeSelection` | boolean | `true` | 引用文本选区优化（A + B） |
| `verbose` | boolean | `false` | 输出注入/命中日志 |

## 工作方式

- Host 精确接管 DSH Desktop 本机服务的 `/plugins/` 组合 bundle 响应：读取 `clientModules.fetchBundle()` 的响应文本，命中锚点后注入运行时；任何锚点失配或异常都原样透传。
- 公式/settle 缓存状态挂在 `globalThis.__DSH_RENDER_PERF__`，选区优化统计挂在 `globalThis.__DSH_SEL_PERF__`；两者均提供给桌面端诊断面板读取。
- 所有补丁只包裹原逻辑，不重写渲染语义；DSH Desktop 升级导致锚点变化时自动降级。

## 目录结构

```text
src/
  index.ts             Host 入口：路由、配置、状态端点
  patch.ts             公式缓存 / settle 缓存 / L2 / 预热补丁
  selection-patch.ts   引用文本选区优化 A/B + 计时
  styles.ts            注入样式与 KaTeX 防裁剪
  client/index.ts      桌面端诊断面板、beacon、预热调度
scripts/
  unit-test.mjs        运行时逻辑单测（fixture + 注入运行时）
  verify-patch.mjs     真实 app.asar bundle 校验（primitives + chat）
lib/                   预构建产物（host + desktop client）
```

## 已知限制

- 运行时补丁依赖 DSH Desktop 0.4.0-rc.2 的压缩 bundle 结构；DSH 升级若改写锚点，插件会 fail-safe 原样下发并记录原因。
- L2 与公式缓存是页面进程内状态，刷新后 L1 清空、L2 重读。
- 流式输出期间主动禁用引用文本 B 快速路径，待输出结束后恢复。
- 状态端点仅服务本机回环访问；远程/局域网访问不会激活桌面端客户端诊断层。
- 整消息缓存复用 React 元素描述，依赖 React 的元素复用语义；`fileMentions` 身份变化或路径图片解析器变化会使对应缓存失效。

## License

MIT，详见 [LICENSE](./LICENSE)。
