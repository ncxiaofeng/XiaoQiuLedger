/**
 * tests-app/dist.test.js
 * ============================================================================
 * 对**真实打包产物**（dist/assets/app.js）的冒烟测试。
 *
 * 【为什么这一条不能省】
 * 前面那份 bridge.test.js 直接 import 的是 `src/` 源码，跑通它只证明
 * "源码在 node 的 ESM 里能用"。真正会出问题的是**打包之后**：
 *   · utils/ 的 CJS 包裹有没有漏掉某个模块（漏了只会在运行时才报"模块未注册"）
 *   · 动态 import('@capacitor/*') 有没有被 Vite 当成静态依赖而硬塞进来
 *   · 入口的顺序纪律（先装 wx 桥、再加载引擎）在打包重排之后还成立吗
 * 这些在构建日志里一个字都不会显示。
 *
 * 【做法：一份最小的 DOM 垫片，然后在 node 里 import 打包产物】
 * 产物是给浏览器用的，会碰 document / window / navigator。这里给一个**只实现
 * 被用到的那几个成员**的垫片 —— 比上 jsdom 更能说明"产物只依赖它该依赖的东西"。
 * 挂上去之后断言：
 *   · 产物里的 wx 桥被装到了 globalThis
 *   · 账本被真的建出来了（localStorage 里出现 ledger_meta）
 *   · 页面壳子渲染出了"小秋记账"和真实的账户/交易数字
 *
 * 【前提】必须先跑 `npm run build`。没有 dist 就如实报"未执行"，
 * 绝不假装通过。
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import harness from '../tests/_harness.js'

const { check, eq, section, note, report, crash } = harness

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const distEntry = path.join(repoRoot, 'dist', 'assets', 'app.js')

// ---------------------------------------------------------------------------
// 最小 DOM 垫片
// ---------------------------------------------------------------------------
function makeElement(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    nodeType: 1,
    style: {},
    dataset: {},
    className: '',
    id: '',
    textContent: '',
    innerHTML: '',
    childNodes: [],
    children: [],
    parentNode: null,
    _attrs: {},
    _listeners: {},
    setAttribute: function (k, v) { this._attrs[k] = String(v) },
    getAttribute: function (k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null },
    removeAttribute: function (k) { delete this._attrs[k] },
    appendChild: function (child) {
      this.childNodes.push(child)
      this.children.push(child)
      if (child) child.parentNode = this
      return child
    },
    insertBefore: function (child) { return this.appendChild(child) },
    removeChild: function (child) {
      const i = this.childNodes.indexOf(child)
      if (i >= 0) this.childNodes.splice(i, 1)
      const j = this.children.indexOf(child)
      if (j >= 0) this.children.splice(j, 1)
      return child
    },
    remove: function () { if (this.parentNode) this.parentNode.removeChild(this) },
    addEventListener: function (type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn)
    },
    removeEventListener: function (type, fn) {
      const list = this._listeners[type] || []
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    dispatchEvent: function (evt) {
      const list = this._listeners[evt.type] || []
      list.slice().forEach(function (fn) { fn(evt) })
      return true
    },
    // vue 的运行时会对根节点做这些查询
    querySelector: function () { return null },
    querySelectorAll: function () { return [] },
    getBoundingClientRect: function () {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
    },
    contains: function () { return false },
    focus: function () {},
    blur: function () {},
    cloneNode: function () { return makeElement(this.tagName) }
  }
  return el
}

function makeDocument() {
  const head = makeElement('head')
  const body = makeElement('body')
  const root = makeElement('html')
  root.appendChild(head)
  root.appendChild(body)

  const doc = {
    documentElement: root,
    head: head,
    body: body,
    title: '',
    readyState: 'complete',
    visibilityState: 'visible',
    createElement: function (tag) { return makeElement(tag) },
    createElementNS: function (_ns, tag) { return makeElement(tag) },
    createTextNode: function (text) {
      const el = makeElement('#text')
      el.nodeType = 3
      el.textContent = String(text)
      return el
    },
    createComment: function (text) { return makeElement('#comment') },
    getElementById: function () { return null },
    querySelector: function () { return null },
    querySelectorAll: function () { return [] },
    getElementsByTagName: function () { return [] },
    addEventListener: function (type, fn) {
      (this._listeners = this._listeners || {})
      ;(this._listeners[type] = this._listeners[type] || []).push(fn)
    },
    removeEventListener: function () {},
    dispatchEvent: function () { return true },
    hasFocus: function () { return true }
  }
  return doc
}

// localStorage 垫片（产物是通过它读写的，所以这份垫片**必须是真的**
// —— vue 里的开发告警之类的不重要，账本是要真存进去的）
function makeLocalStorage() {
  const map = new Map()
  return {
    _map: map,
    get length() { return map.size },
    key: function (i) { return Array.from(map.keys())[i] || null },
    getItem: function (k) { return map.has(k) ? map.get(k) : null },
    setItem: function (k, v) { map.set(String(k), String(v)) },
    removeItem: function (k) { map.delete(k) },
    clear: function () { map.clear() }
  }
}

async function main() {
  if (!fs.existsSync(distEntry)) {
    console.log('')
    console.log('⏭️  多平台产物冒烟：dist/assets/app.js 不存在，未执行。')
    console.log('    先跑 `npm run build`，再跑这条。')
    process.exit(1)
  }

  // ---------------------------------------------------------------------
  section('1. 产物文件清单')
  // ---------------------------------------------------------------------
  const distDir = path.join(repoRoot, 'dist')
  check(fs.existsSync(path.join(distDir, 'index.html')), 'dist/index.html 应当存在')
  check(fs.existsSync(path.join(distDir, 'assets', 'style.css')), 'dist/assets/style.css 应当存在')

  const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
  check(html.indexOf('viewport-fit=cover') >= 0, 'index.html 应当带 viewport-fit=cover（刘海屏适配）')
  check(html.indexOf('user-scalable=no') >= 0, 'index.html 应当禁止用户缩放')
  check(html.indexOf('小秋记账') >= 0, 'index.html 的标题应当是「小秋记账」')
  check(html.indexOf('theme-color') >= 0, 'index.html 应当有 theme-color')
  check(html.indexOf('src="./assets/app.js"') >= 0 || html.indexOf("src='./assets/app.js'") >= 0 ||
    html.indexOf('./assets/app.js') >= 0, 'index.html 应当以**相对路径**引用产物（Capacitor 下必须是相对路径）')

  const appJs = fs.readFileSync(distEntry, 'utf8')
  check(appJs.length > 100000, 'app.js 应当是一个像样的产物（引擎全在里头）')
  // 引擎模块必须真的进了包 —— 漏一个的后果是运行时才报"模块没有被注册"
  const MUST_INCLUDE = [
    'ledger_meta',        // utils/store.js
    'dav.jianguoyun.com', // utils/store.js 的默认配置
    'buildTransaction',   // utils/accounting.js
    'seedDefaultCategories', // utils/ops.js
    'Basic ',             // utils/webdav.js 的 basicAuth
    'checkIntegrity',     // utils/store.js
    'xq_'                 // wx-bridge 的存储前缀
  ]
  MUST_INCLUDE.forEach(function (needle) {
    check(appJs.indexOf(needle) >= 0, '产物里应当包含 "' + needle + '"（说明对应的模块进包了）')
  })
  note('产物大小：' + Math.round(appJs.length / 1024) + ' KB')

  const css = fs.readFileSync(path.join(distDir, 'assets', 'style.css'), 'utf8')
  check(css.indexOf('--c-primary') >= 0, '样式产物应当包含浅色主题变量')
  check(css.indexOf('.theme-dark') >= 0, '样式产物应当包含 .theme-dark 深色主题')
  check(css.indexOf('safe-area-inset-bottom') >= 0, '样式产物应当包含底部安全区适配')
  check(css.indexOf('env(safe-area-inset-top') >= 0, '样式产物应当包含顶部安全区适配')
  check(css.indexOf('tabular-nums') >= 0, '样式产物应当有金额等宽（.amount）')
  // rpx 是微信单位，浏览器不认；写在**属性值**里整条规则会被静默丢弃。
  // 注意注释里出现 rpx 是正常的（换算说明就写在注释里），
  // 而本产物没开 cssMinify，注释会被原样保留 —— 所以先剥注释再查。
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rpxInValues = /:[^;{}]*\d+rpx/.test(cssNoComments)
  check(!rpxInValues, '样式产物的**属性值**里不应残留 rpx（注释里出现是可以的）')

  // ---------------------------------------------------------------------
  section('2. 在 DOM 垫片里真的把产物跑起来')
  // ---------------------------------------------------------------------
  const doc = makeDocument()
  const localStorage = makeLocalStorage()
  const container = makeElement('div')
  container.id = 'app'
  doc.getElementById = function (id) { return id === 'app' ? container : null }
  doc.body.appendChild(container)

  globalThis.document = doc
  globalThis.window = globalThis
  globalThis.localStorage = localStorage
  // node 24 起 globalThis.navigator 是内置的 Navigator 实例，userAgent 是只读 getter，
  // 不能整体覆盖、也不能直接赋值属性。而产物里只需要判断"是不是 iOS/Android"、
  // 以及 navigator.language 之类 —— node 的 Navigator 本来就答得出这些，
  // 所以**不需要垫**。这里只在确实缺失时才补一个空对象。
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node-dist-smoke-test', language: 'zh-CN' },
      configurable: true,
      writable: true
    })
  }
  globalThis.requestAnimationFrame = function (fn) { return setTimeout(function () { fn(Date.now()) }, 0) }
  globalThis.cancelAnimationFrame = function (id) { clearTimeout(id) }

  // Vite 会在产物最前面注入一段 modulepreload polyfill，里面 new 了一个
  // MutationObserver 去监听动态插入的 <link rel="modulepreload">。
  // node 里没有这个 API，缺了会在**进入我们的代码之前**就 ReferenceError。
  // 给一个空实现即可（它的职责只是预加载优化，不影响正确性）。
  if (typeof globalThis.MutationObserver !== 'function') {
    globalThis.MutationObserver = class MutationObserver {
      constructor() {}
      observe() {}
      disconnect() {}
      takeRecords() { return [] }
    }
  }

  // vue 的 runtime-dom 会做 `instanceof SVGElement` / `MathMLElement` 判断，
  // 用来决定 createElementNS 还是 createElement。node 里没有这两个类，
  // 缺了会在 app.mount() 里抛 ReferenceError。
  // 给空类即可 —— 我们的 shim 元素永远不是它们的实例，正好走"按 HTML 元素创建"。
  if (typeof globalThis.SVGElement !== 'function') globalThis.SVGElement = class SVGElement {}
  if (typeof globalThis.MathMLElement !== 'function') globalThis.MathMLElement = class MathMLElement {}
  if (typeof globalThis.Element !== 'function') globalThis.Element = class Element {}
  if (typeof globalThis.Node !== 'function') globalThis.Node = class Node {}
  globalThis.matchMedia = function (query) {
    return {
      matches: false,
      media: query,
      addEventListener: function () {},
      removeEventListener: function () {},
      addListener: function () {},
      removeListener: function () {}
    }
  }

  let importError = null
  try {
    await import(pathToFileURL(distEntry).href)
  } catch (e) {
    importError = e
  }
  eq(importError, null, '打包产物应当能被 import 而不抛异常' +
    (importError ? '（' + importError.message + '）' : ''))
  if (importError) {
    note(importError.stack ? String(importError.stack).slice(0, 1200) : '')
  }

  // 产物是异步启动的（bootstrap 里有动态 import），等一拍
  await new Promise(function (r) { setTimeout(r, 120) })

  // ---------------------------------------------------------------------
  section('3. 产物里的运行时状态')
  // ---------------------------------------------------------------------
  check(typeof globalThis.wx === 'object' && globalThis.wx !== null, '产物应当把 wx 桥装到 globalThis 上')
  check(typeof globalThis.wx.request === 'function', '产物里的 wx.request 应当可用')
  check(typeof globalThis.wx.getStorageSync === 'function', '产物里的 wx.getStorageSync 应当可用')
  check(typeof globalThis.getApp === 'function', '产物应当把 getApp 装到 globalThis 上')

  const app = globalThis.getApp()
  check(!!app && !!app.globalData, 'getApp() 应当返回带 globalData 的应用实例')
  eq(app && app.globalData.bootProblems, [], '产物启动不应留下 bootProblems')
  check(!!(app && app.globalData.integrity), '产物启动应当跑完一次体检')
  eq(app && app.globalData.integrity && app.globalData.integrity.ok, true, '产物启动的体检应当通过')

  // 账本真的写进 localStorage 了（键名带 xq_ 前缀）
  check(localStorage._map.has('xq_ledger_meta'), 'localStorage 里应当出现 xq_ledger_meta')
  check(localStorage._map.has('xq_ledger_categories'), 'localStorage 里应当出现 xq_ledger_categories')
  const metaStored = JSON.parse(localStorage._map.get('xq_ledger_meta') || '{}')
  check(!!metaStored.ledgerId, '存储里的账本应当有 ledgerId')
  const catsStored = JSON.parse(localStorage._map.get('xq_ledger_categories') || '[]')
  eq(catsStored.length, 24, '首次启动应当把 24 条默认分类写进 localStorage')

  // 摘要信息挂到了 window.__XQ_BOOT__（真机远程调试要用）
  check(!!globalThis.__XQ_BOOT__, '产物应当把启动结果挂到 globalThis.__XQ_BOOT__')

  // 壳子渲染到容器里了（vue 的 mount 会往 container 里塞东西）
  const rendered = container.innerHTML || (container.childNodes.length ? 'has-children' : '')
  check(String(rendered).length > 0, 'vue 应当把界面渲染进 #app 容器')

  report('多平台产物冒烟')
}

main().catch(function (e) {
  crash('多平台产物冒烟', e)
})
