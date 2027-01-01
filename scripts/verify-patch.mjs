/**
 * 补丁自检脚本（0.4.0-rc.2 本地适配版 0.4.0-rc.2-rev.7）。
 *
 * 用法：
 *   node scripts/verify-patch.mjs [bundle.js 路径] [--mode=element|html] [--no-settled] [--asar=<app.asar>]
 *
 * 不传 bundle 路径时，直接从本机 DSH 安装的 app.asar 里读出真实的
 * @deepseek-ai/dsh-client-ui-primitives/lib/client.js 与 dsh-client-ui-chat/lib/client.js，
 * 拼成与线上组合 bundle 相近的输入 —— 不再需要手工抽出。
 *
 * 检查项：applyPatch 命中、公式函数/settle 注入、选区优化 A/B（filter/fastRead/timing）注入、幂等、node --check 语法校验。
 * 退出码：0 = 全部通过；1 = 补丁未应用或校验失败；2 = 找不到 bundle。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { applyPatch } from '../lib/patch.js'

/** 解析命令行参数。 */
function parseArgs(argv) {
  const args = { bundle: undefined, mode: 'element', settled: true, asar: undefined }
  for (const a of argv) {
    if (a === '--no-settled') args.settled = false
    else if (a.startsWith('--mode=')) args.mode = a.slice(7) === 'html' ? 'html' : 'element'
    else if (a.startsWith('--asar=')) args.asar = a.slice(7)
    else if (/\.js$/.test(a) && existsSync(a)) args.bundle = a
  }
  return args
}

/** 候选的 app.asar 位置。 */
function asarCandidates() {
  const list = []
  if (process.env.DSH_DESKTOP_ASAR) list.push(process.env.DSH_DESKTOP_ASAR)
  if (process.env.DSH_DESKTOP) list.push(join(process.env.DSH_DESKTOP, 'resources', 'app.asar'))
  list.push('D:/DSH Desktop/resources/app.asar')
  list.push(join(process.env.LOCALAPPDATA ?? '', 'Programs', 'dsh-desktop', 'resources', 'app.asar'))
  return list.filter((p) => p && existsSync(p))
}

/**
 * 读取 asar 里某个文件的字节。最小实现：只解析头部 JSON + 偏移。
 * @param asarPath - app.asar 路径。
 * @param entryPath - 以 / 开头的归档内路径。
 * @returns 文件字节；找不到返回 undefined。
 */
function readAsarFile(asarPath, entryPath) {
  const fd = openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(64)
    readSync(fd, head, 0, 64, 0)
    const headerPickleSize = head.readUInt32LE(4)
    const jsonLen = head.readUInt32LE(12)
    const hb = Buffer.alloc(jsonLen)
    readSync(fd, hb, 0, jsonLen, 16)
    const header = JSON.parse(hb.toString('utf8'))
    const base = 8 + headerPickleSize
    let node = header
    for (const part of entryPath.split('/').filter(Boolean)) {
      node = node.files?.[part]
      if (!node) return undefined
    }
    if (node.files) return undefined
    if (node.unpacked) {
      const real = asarPath.replace(/\.asar$/, '.asar.unpacked') + entryPath
      return existsSync(real) ? readFileSync(real) : undefined
    }
    const buf = Buffer.alloc(node.size)
    readSync(fd, buf, 0, node.size, base + Number(node.offset))
    return buf
  } finally {
    closeSync(fd)
  }
}

/** 从 app.asar 里读当前版本的指定 client.js。 */
function loadEntryFromAsar(asar, entryPath) {
  if (!existsSync(asar)) return undefined
  const buf = readAsarFile(asar, entryPath)
  return buf ? { source: buf.toString('utf8'), label: asar + entryPath } : undefined
}

/** 从 app.asar 里读当前版本的 primitives + chat client.js（组合 bundle 的核心两块）。 */
function loadFromAsar(args) {
  const candidates = args.asar ? [args.asar] : asarCandidates()
  for (const asar of candidates) {
    const primitives = loadEntryFromAsar(asar, '/dsh/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js')
    if (!primitives) continue
    const chat = loadEntryFromAsar(asar, '/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js')
    return {
      source: chat ? primitives.source + '\n' + chat.source : primitives.source,
      label: primitives.label + (chat ? ' + ' + chat.label : ''),
      hasChat: chat !== undefined,
    }
  }
  return undefined
}

const args = parseArgs(process.argv.slice(2))
let target
let source
if (args.bundle) {
  target = args.bundle
  source = readFileSync(args.bundle, 'utf8')
} else {
  const got = loadFromAsar(args)
  if (!got) {
    console.error('verify-patch: 找不到 DSH 的 app.asar 或其中的 primitives bundle；请显式传入 bundle 路径或 --asar=<path>')
    process.exit(2)
  }
  target = got.label
  source = got.source
  var hasChat = got.hasChat
}

console.log('bundle   :', target)
console.log('bytes    :', source.length)
console.log('mode     :', args.mode, '| cacheSettled:', args.settled)

const result = applyPatch(source, { mode: args.mode, cacheSettled: args.settled })
console.log('applied  :', result.applied, '| reason:', result.reason ?? '-', '| function:', result.functionName ?? '-')
console.log('settled  :', result.settled ?? false, '| reason:', result.settledReason ?? '-')
console.log(
  'selection:',
  result.selection === true,
  '| filter:', result.selectionFilter === true,
  '| fastRead:', result.selectionFastRead === true,
  '| timing:', result.selectionTiming === true,
  '| reason:', result.selectionReason ?? '-',
)
console.log('delta    :', result.code.length - source.length, 'bytes')

if (!result.applied) process.exit(1)

const again = applyPatch(result.code, { mode: args.mode, cacheSettled: args.settled })
const idempotent = again.applied && again.code === result.code
console.log('idempotent:', idempotent, '(reason: ' + String(again.reason) + ')')

const out = join(tmpdir(), 'dsh-render-perf-patched.js')
writeFileSync(out, result.code)
let syntaxOk = true
try {
  execFileSync(process.execPath, ['--check', out], { stdio: 'pipe' })
} catch (error) {
  syntaxOk = false
  console.error(String(error.stderr ?? error.message).slice(0, 800))
}
console.log('syntax   :', syntaxOk ? 'OK' : 'FAILED', '(', out, ')')

const selectionExpected = hasChat === true
const selectionOk = result.selection === true
  && result.selectionFilter === true
  && result.selectionFastRead === true
  && result.selectionTiming === true
if (!idempotent || !syntaxOk || (args.settled && !result.settled) || (selectionExpected && !selectionOk)) process.exit(1)
console.log('verify: PASS')
