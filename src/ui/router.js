/**
 * src/ui/router.js
 * ============================================================================
 * 页面栈 + 底部 TabBar 的**唯一真相**。
 *
 * 【为什么自己写，不接 vue-router】
 * 这个应用只有 6 个页面、两级结构（4 个 tab 页 + 2 个栈页），而**业务代码里到处是
 * `wx.switchTab` / `wx.navigateTo`**（utils/ 的导入流程、设置页、统计页都会调）。
 * 接一个通用路由进来，就得把那些调用一条条翻译成 router.push，还得对齐
 * "tab 页之间是平级、不压栈"这类语义差异 —— 不如把 wx 的四种跳转**原样实现一遍**，
 * 再通过桥接层的 router delegate 接上去：页面代码一行都不用改。
 *
 * 【语义必须与小程序一致】
 *   switchTab     切 tab，清空栈（tab 页在真机上就是平级的）
 *   navigateTo    压栈
 *   navigateBack  出栈（支持 delta）
 *   redirectTo    替换栈顶
 *   reLaunch      清栈并落到目标页
 *
 * ⚠️ 每个方法都要**回调 opt.success**。理由和 wx-bridge 默认实现里写的一样：
 * 页面里 `wx.switchTab({...})` 后面紧跟的清理逻辑依赖那个回调真的被调用。
 * ============================================================================
 */

import { reactive } from 'vue'

// 4 个主 Tab。顺序与 app.json 的 tabBar.list 一致。
export const TAB_PAGES = [
  { path: '/pages/index/index', label: '首页', title: '首页' },
  { path: '/pages/list/list', label: '明细', title: '明细' },
  { path: '/pages/monthly/monthly', label: '统计', title: '统计' },
  { path: '/pages/settings/settings', label: '设置', title: '设置' }
]

// 2 个二级栈页：带顶部导航栏与返回按钮
export const STACK_PAGES = [
  { path: '/pages/accounts/accounts', title: '账户管理' },
  { path: '/pages/import/import', title: '账单导入' }
]

export const HOME_PATH = '/pages/index/index'

const BY_PATH = {}
TAB_PAGES.forEach(function (p) { BY_PATH[p.path] = p })
STACK_PAGES.forEach(function (p) { BY_PATH[p.path] = p })

/**
 * 当前路由状态。
 *
 * stack 里存的是**字符串路径**（不是页面实例）—— 我们没有页面实例这回事，
 * 视图由 App.vue 按 path 渲染，出栈时把 path 换回去就等于"回到那一页"。
 * 换回去的那一页会重新 mount 并 refresh 一次，这正是小程序 onShow 的效果。
 */
export const routeState = reactive({
  path: HOME_PATH,
  stack: [],
  query: {}
})

function safeCall(fn, arg) {
  if (typeof fn !== 'function') return
  try { fn(arg) } catch (e) { console.error('[router] 回调抛异常：', e) }
}

/** '/pages/index/index?from=monthly' → { path: '/pages/index/index', query: { from: 'monthly' } } */
export function parseUrl(url) {
  const raw = String(url == null ? '' : url).trim()
  if (!raw) return { path: '', query: {} }
  const q = raw.indexOf('?')
  let path = q >= 0 ? raw.slice(0, q) : raw
  const query = {}
  if (q >= 0) {
    raw.slice(q + 1).split('&').forEach(function (pair) {
      if (!pair) return
      const i = pair.indexOf('=')
      const k = i >= 0 ? pair.slice(0, i) : pair
      const v = i >= 0 ? pair.slice(i + 1) : ''
      try { query[decodeURIComponent(k)] = decodeURIComponent(v) } catch (e) { query[k] = v }
    })
  }
  if (path.charAt(0) !== '/') path = '/' + path
  // 容忍 '/pages/list/list/' 这种尾斜杠
  if (path.length > 1 && path.charAt(path.length - 1) === '/') path = path.slice(0, -1)
  return { path: path, query: query }
}

export function metaOf(path) {
  return BY_PATH[path] || { path: path, title: '小秋记账', label: '' }
}

export function isTabPath(path) {
  for (let i = 0; i < TAB_PAGES.length; i++) if (TAB_PAGES[i].path === path) return true
  return false
}

export function isKnownPath(path) {
  return !!BY_PATH[path]
}

export function canGoBack() {
  return routeState.stack.length > 0
}

export function currentTitle() {
  return metaOf(routeState.path).title
}

/** 内部：把路由切到 path。isTab 决定要不要清栈。 */
function commit(path, query, clearStack) {
  if (clearStack) routeState.stack = []
  routeState.path = path
  routeState.query = query || {}
  try {
    // 页面标题跟着走一步（浏览器标签页 / 原生状态栏都会用到）
    if (typeof document !== 'undefined' && document) {
      document.title = '小秋记账 · ' + metaOf(path).title
    }
  } catch (e) { /* 没有 document 时不影响跳转 */ }
}

/** 没注册这个路径时**不白屏**：退到首页并把原因喊出来（与"绝不白屏"的启动纪律一致） */
function commitOrHome(path, query, clearStack, opt) {
  if (isKnownPath(path)) {
    commit(path, query, clearStack)
    return true
  }
  console.warn('[router] 没有这个页面：' + path + '，已退回首页')
  commit(HOME_PATH, {}, true)
  safeCall(opt && opt.fail, { errMsg: 'navigateTo:fail page "' + path + '" is not found' })
  return false
}

// ============================================================================
// 与 wx 同名的四个跳转
// ============================================================================

export function switchTab(opt) {
  const p = opt || {}
  const { path, query } = parseUrl(p.url)
  if (!commitOrHome(path, query, true, p)) return false
  safeCall(p.success, { errMsg: 'switchTab:ok' })
  return true
}

export function navigateTo(opt) {
  const p = opt || {}
  const { path, query } = parseUrl(p.url)
  if (!isKnownPath(path)) {
    console.warn('[router] 没有这个页面：' + path)
    safeCall(p.fail, { errMsg: 'navigateTo:fail page "' + path + '" is not found' })
    return false
  }
  // 栈深保护：真机上小程序最多 10 层。这里也拦一道，
  // 否则"账户页 → 账户页"这种误操作会把栈堆到几十层。
  if (routeState.stack.length >= 10) {
    safeCall(p.fail, { errMsg: 'navigateTo:fail webview count limit exceed' })
    return false
  }
  routeState.stack = routeState.stack.concat([routeState.path])
  commit(path, query, false)
  safeCall(p.success, { errMsg: 'navigateTo:ok' })
  return true
}

export function navigateBack(opt) {
  const p = opt || {}
  const delta = Math.max(1, Number(p.delta) || 1)
  if (!routeState.stack.length) {
    // 已经在最底层：不抛、也不做危险动作（与桥接层的"安全默认"同一纪律）
    safeCall(p.fail, { errMsg: 'navigateBack:fail cannot navigate back at first page' })
    return false
  }
  const stack = routeState.stack.slice()
  const target = stack.splice(Math.max(0, stack.length - delta), 1)[0] || HOME_PATH
  routeState.stack = stack
  commit(target, {}, false)
  safeCall(p.success, { errMsg: 'navigateBack:ok' })
  return true
}

export function redirectTo(opt) {
  const p = opt || {}
  const { path, query } = parseUrl(p.url)
  if (!commitOrHome(path, query, false, p)) return false
  safeCall(p.success, { errMsg: 'redirectTo:ok' })
  return true
}

export function reLaunch(opt) {
  const p = opt || {}
  const { path, query } = parseUrl(p.url)
  if (!commitOrHome(path, query, true, p)) return false
  safeCall(p.success, { errMsg: 'reLaunch:ok' })
  return true
}

/** 直接按 path 切（TabBar 按钮用；它不该经过 wx 那一层） */
export function goTab(path) {
  if (routeState.path === path) return
  switchTab({ url: path })
}

/** 给桥接层用的 delegate 形状 */
export const routerDelegate = {
  switchTab: switchTab,
  navigateTo: navigateTo,
  navigateBack: navigateBack,
  redirectTo: redirectTo,
  reLaunch: reLaunch
}

export default routerDelegate
