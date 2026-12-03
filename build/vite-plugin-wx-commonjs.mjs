/**
 * build/vite-plugin-wx-commonjs.mjs
 * ============================================================================
 * 让 Vite 能正确加载仓库原有的 CommonJS 代码（`utils/**` 与 `data/*.js`）。
 *
 * 【为什么不能直接把 utils 当 ESM 处理】
 * `utils/` 与 `data/` 是**纯 CommonJS**（`require` + `module.exports`），而且
 * `utils/accounting.js` 里有一处**故意写在函数体内**的 require：
 *
 *     function buildTransaction(opts) { ... const validator = require('./validator.js') ... }
 *
 * 注释里写明了原因：validator.js 顶部就拿 accounting.js 的 typeMeta / netWorthDelta，
 * 两边都放顶部就成环。CJS 的 require 是**运行时调用**，所以"函数体内 require"
 * 天然把这条边推迟到调用时刻，模块加载期的环就不成立了。
 *
 * 现成的 CJS→ESM 转换插件（如 vite-plugin-commonjs）会把**所有** require
 * 提升成顶层 import（README 里明确写了非顶层作用域也会被提升）。
 * 一旦提升，accounting ↔ validator 就变成 ESM 静态环，求值顺序变成
 * "validator 先跑、这时 accounting 还没求值" → 直接 ReferenceError / TDZ。
 * 也就是说：**提升 require 会破坏这份代码刻意维持的加载顺序**。
 *
 * 【本插件的做法：保留 CJS 的运行时语义，而不是把它改写成 ESM】
 * 每个被包裹的文件变成这样（原文一个字符都不改，只是包进工厂函数）：
 *
 *     import { registerModule, requireModule } from '../src/core/cjs-runtime.js'
 *     import './util.js'                       // ① 只有【顶层】依赖被提升，且只是副作用 import
 *     export const __factory__ = function (module, exports, require) {
 *       ...原文件内容...
 *     }
 *     registerModule('utils/money.js', __factory__)
 *     export default requireModule('utils/money.js')   // ② 求值时执行，与 Node 的 CJS 一致
 *
 *   · 顶层 require → 提升**副作用 import**（保证被依赖模块先注册），
 *     取值仍然走运行时 `require`，语义和 Node 一样。
 *   · 函数体内 require → **原样保留**，调用时才解析。这正是 accounting.js 需要的。
 *   · 运行时先入表再执行，所以即使出现环也拿到"半成品"而不是崩溃 ——
 *     与 Node 的 CJS 循环依赖行为一致。
 *
 * 【铁律】本插件**不修改** utils/ 与 data/ 的源码：只读原文、原样包裹。
 * ============================================================================
 */

import path from 'node:path'
import * as acorn from 'acorn'

const PLUGIN_NAME = 'xq:wx-commonjs'

// 从仓库根算起，哪些路径属于"要被包裹的 CommonJS 模块"
const CJS_PATTERNS = [/^utils\/.*\.js$/, /^data\/[^/]+\.js$/]

const RUNTIME_ID = 'src/core/cjs-runtime.js'

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function cleanId(id) {
  return id.replace(/[?#].*$/, '')
}

function isCjsId(rel) {
  return CJS_PATTERNS.some(function (re) { return re.test(rel) })
}

/**
 * 找出所有 `require('字面量')` 调用，区分它是不是**顶层**（不在任何函数体内）。
 * 只认字面量：本仓库没有任何变量形式的 require ——
 * utils/importer.js 的注释写明了原因（小程序编译器要静态扫描字面量才能注入模块）。
 */
function collectRequires(ast) {
  const topLevel = []
  const nested = []

  function walk(node, insideFunction) {
    if (!node || typeof node !== 'object') return

    if (Array.isArray(node)) {
      for (const item of node) walk(item, insideFunction)
      return
    }
    if (!node.type) return

    const entersFunction =
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    const nextInside = insideFunction || entersFunction

    if (
      node.type === 'CallExpression' &&
      node.callee &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'require' &&
      Array.isArray(node.arguments) &&
      node.arguments.length === 1 &&
      node.arguments[0].type === 'Literal' &&
      typeof node.arguments[0].value === 'string'
    ) {
      const spec = node.arguments[0].value
      ;(insideFunction ? nested : topLevel).push(spec)
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue
      const value = node[key]
      if (value && typeof value === 'object') walk(value, nextInside)
    }
  }

  walk(ast, false)
  return { topLevel: topLevel, nested: nested }
}

export default function wxCommonJsPlugin(options) {
  const opts = options || {}
  const root = opts.root ? path.resolve(opts.root) : process.cwd()

  // 顶层依赖图：id → [被依赖的 id]，用于环检测
  const graph = new Map()

  function relativeId(file) {
    return toPosix(path.relative(root, file))
  }

  function resolveRelative(parentId, spec) {
    if (spec.charAt(0) !== '.') {
      throw new Error(
        '[' + PLUGIN_NAME + '] ' + parentId + ' 里出现了非相对路径 require("' + spec + '")。' +
        '本仓库的 utils/ 与 data/ 应当是零依赖的纯 CommonJS；新加的 npm 依赖请写在 src/ 里用 import。'
      )
    }
    return path.posix.normalize(path.posix.join(path.posix.dirname(parentId), spec))
  }

  function runtimeSpecifier(parentId) {
    let rel = path.posix.relative(path.posix.dirname(parentId), RUNTIME_ID)
    if (rel.charAt(0) !== '.') rel = './' + rel
    return rel
  }

  function assertAcyclic(fromId) {
    const stack = []
    const visiting = new Set()
    const done = new Set()
    function dfs(node) {
      if (done.has(node)) return
      if (visiting.has(node)) {
        throw new Error(
          '[' + PLUGIN_NAME + '] 顶层 require 里出现了环：' + stack.concat(node).join(' → ') + '。' +
          '被提升的副作用 import 无法表达这种环；请把其中一条改成函数体内的 require（accounting.js 就是这么做的）。'
        )
      }
      visiting.add(node)
      stack.push(node)
      for (const child of graph.get(node) || []) dfs(child)
      stack.pop()
      visiting.delete(node)
      done.add(node)
    }
    dfs(fromId)
  }

  return {
    name: PLUGIN_NAME,
    enforce: 'pre',

    buildStart() {
      graph.clear()
    },

    buildEnd() {
      // 构建结束时把整张图再查一遍（transform 期间子节点可能还没入图）
      for (const id of graph.keys()) assertAcyclic(id)
    },

    transform(code, rawId) {
      const file = cleanId(rawId)
      if (!/\.js$/.test(file)) return null
      const id = relativeId(file)
      if (id.startsWith('..') || !isCjsId(id)) return null

      let ast
      try {
        ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true })
      } catch (e) {
        throw new Error('[' + PLUGIN_NAME + '] ' + id + ' 解析失败（它应当是 CommonJS）：' + e.message)
      }

      const found = collectRequires(ast)

      // 顶层依赖：只保留同一批 CJS 模块（都变成副作用 import）。
      // 非 CJS 的相对路径（例如指向 src/）不提升，交给运行时 require 处理会失败，
      // 所以这里直接拦下并给出可读的理由。
      const deps = []
      const depIds = []
      for (const spec of found.topLevel) {
        const target = resolveRelative(id, spec)
        if (isCjsId(target)) {
          deps.push(spec)
          depIds.push(target)
        }
      }
      graph.set(id, depIds)
      assertAcyclic(id)

      const lines = []
      lines.push('// ——— 由 ' + PLUGIN_NAME + ' 自动包裹 ' + id + '（源码未改动）———')
      lines.push('import { registerModule, requireModule } from ' + JSON.stringify(runtimeSpecifier(id)))
      for (const spec of deps) lines.push('import ' + JSON.stringify(spec))
      lines.push('export const __factory__ = function (module, exports, require) {')
      lines.push(code)
      lines.push('\n}')
      lines.push('registerModule(' + JSON.stringify(id) + ', __factory__)')
      lines.push('export default requireModule(' + JSON.stringify(id) + ')')

      return {
        code: lines.join('\n'),
        // 包裹后的字符位置与原文件不再对应；显式给空 map，避免 Rollup 拿旧位置告警
        map: { mappings: '' }
      }
    }
  }
}
