/**
 * src/core/cjs-runtime.js
 * ============================================================================
 * 一个**极小的 CommonJS 运行时**，给 `utils/**` 与 `data/*.js` 用。
 *
 * 存在的理由写在 build/vite-plugin-wx-commonjs.mjs 的文件头，简单说：
 * 那些文件是 Node/小程序时代的纯 CommonJS，其中 `utils/accounting.js` **故意**
 * 在 `buildTransaction()` 函数体里才 `require('./validator.js')` 来规避
 * accounting ↔ validator 的加载期环。任何"把 require 提升成顶层 import"的
 * 现成方案都会把这个环重新变成 ESM 静态环，从而在浏览器里炸掉。
 *
 * 所以这里保留 CJS 的**运行时**语义：
 *   · require 是函数调用，可以出现在任何位置（含函数体内），调用时才解析；
 *   · 模块缓存**先入表再执行**，与 Node 一致（真出现环也拿到半成品而非崩溃）；
 *   · 顶层依赖由插件提升成副作用 import 保证注册顺序。
 *
 * 【铁律】本运行时只做"把查表结果交出去"，不深拷贝、不做任何变换。
 * utils/store.js 里之所以要显式 deepClone，是因为小程序真机的 storage 会反序列化；
 * 而在 CJS 里，require 出来的就是**同一个对象**（和 Node 完全一致），
 * 那份 deepClone 依然必要且依然生效 —— 不要指望这里替它兜底。
 * ============================================================================
 */

/** id → { factory, module, loaded, loading } */
const registry = new Map()

/**
 * 注册一个模块的工厂函数。插件自动调用，业务代码不需要碰它。
 *
 * ⚠️ 必须先建 module 对象再执行 factory（由 requireModule 负责），
 * 这样"模块执行到一半又 require 回自己"时才拿得到那个正在成形的 exports
 * —— 这是 Node 的行为，也是 business 代码里那处延迟 require 能成立的前提。
 */
export function registerModule(id, factory) {
  if (registry.has(id)) return registry.get(id)
  const entry = {
    factory: factory,
    module: { exports: {} },
    loaded: false,
    loading: false
  }
  registry.set(id, entry)
  return entry
}

/** 把 `../data/categories.js` 这类相对 spec 解析成注册表里的 id */
function resolveSpec(parentId, spec) {
  if (spec.charAt(0) !== '.') {
    throw new Error('[cjs-runtime] 不支持的 require("' + spec + '")（' + parentId + '）：只允许相对路径')
  }
  const parts = parentId.split('/')
  parts.pop()
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (!parts.length) throw new Error('[cjs-runtime] require("' + spec + '") 越出了模块根')
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return parts.join('/')
}

/**
 * 取出（必要时执行）一个已注册模块的 `module.exports`。
 * 语义与 Node 的 `require()` 一致，包括循环依赖时的"半成品"行为。
 */
export function requireModule(id) {
  const entry = registry.get(id)
  if (!entry) {
    throw new Error(
      '[cjs-runtime] 模块 ' + id + ' 没有被注册。' +
      '通常意味着它没有被任何入口 import 到 —— 检查 src/core/engine.js 是否漏了导出它。'
    )
  }
  if (entry.loaded) return entry.module.exports
  if (entry.loading) return entry.module.exports // 环：交出正在成形的 exports，与 Node 一致

  entry.loading = true
  try {
    const require = function (spec) {
      return requireModule(resolveSpec(id, spec))
    }
    // 按 Node 的形状传参：module.exports 的**整体赋值**要能生效，
    // exports.xxx 的形式也要能生效（utils/ 里两种都有）。
    entry.factory.call(entry.module.exports, entry.module, entry.module.exports, require)
  } finally {
    entry.loading = false
  }
  entry.loaded = true
  return entry.module.exports
}

/** 诊断用：当前注册了多少个模块（浏览器控制台 / 自检里看引擎有没有真的全加载） */
export function registeredIds() {
  return Array.from(registry.keys()).sort()
}

/** 诊断用：某个模块有没有注册过 */
export function isRegistered(id) {
  return registry.has(id)
}
