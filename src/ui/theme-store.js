/**
 * src/ui/theme-store.js
 * ============================================================================
 * 把 `utils/theme.js`（小程序的写法的主题模块）接到 Vue 的响应式上。
 *
 * 【难点在哪】utils/theme.js 的入口是 `theme.apply(pageInstance)`，它靠
 * `pageInstance.setData({ themeClass, isDark })` 把结果交回页面。而 Vue 里没有
 * setData，也没有"页面实例"这回事。
 *
 * 【解法：给主题模块一个**长得像页面实例**的代理】
 * 只实现一个 `setData(patch)`，把 patch 写进 Vue 的 reactive 状态。
 * 于是：
 *   · 六个页面的 `theme.apply(this)` 那套纪律一行不用改（在 Vue 里是 apply()）；
 *   · `theme.setTheme(value, pageInstance)` 也一样能直接用；
 *   · `theme.resolve(setting)` / `theme.THEME_OPTIONS` 这些纯函数照旧。
 * 这是"不在组件里重写规则"这条要求的具体做法：主题判定**只有** utils/theme.js 一份。
 *
 * 【系统主题变化也要跟上】
 * utils/theme.js 的 onThemeChange 回调最终走到 applyCurrentTheme()，而那里读
 * `getCurrentPages()` —— 桥接层给它的是**永远空栈**（浏览器里没有页面栈这概念），
 * 于是它只会去 syncNative()，不会通知我们的 reactive 状态。
 * 所以这里**另外**订阅一次 wx.onThemeChange，重新解析一次当前设置。
 * 两条路都留着，谁也不替代谁：
 *   · utils/theme.js 那条负责原生外观（状态栏、meta theme-color）
 *   · 这一条负责界面该不该加 .theme-dark
 * ============================================================================
 */

import { reactive, computed } from 'vue'
// ⚠️ 顺序：bridge-singleton 必须排在 engine 之前。
// （ESM 按 import 出现顺序深度优先求值；本文件经由 App.vue → views 加载，
//  而 main.js 已经把 bridge-singleton 放在最前面。这里再显式排一次，
//  是为了让"单独 import 本文件"的路径也安全 —— 比如 tests-app 里的静态检查。）
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'

const theme = engine.theme
const ops = engine.ops

/** 界面读取的唯一主题状态 */
export const themeState = reactive({
  // 设置里的值：'auto' | 'light' | 'dark'
  setting: 'auto',
  // 实际生效的明暗
  isDark: false,
  // 系统当前是深还是浅（'auto' 时用）
  systemTheme: 'light'
})

/**
 * 给 utils/theme.js 的"页面实例"。
 *
 * ⚠️ 它必须**只**有两个成员语义：setData 收到什么就写什么。
 * 不要在这里加"顺便刷新一下"之类的副作用 —— theme.apply 会在 onShow 里被频繁调用，
 * 多一个副作用就多一处"切个页面主题闪一下"的来源。
 */
const pageProxy = {
  setData: function (patch) {
    if (!patch) return
    if (typeof patch.isDark === 'boolean') themeState.isDark = patch.isDark
  },
  data: {}
}

/** 读一遍设置里的主题（ops.getSettings 会补默认值，裸读键会拿到 {}） */
function readSetting() {
  let s = 'auto'
  try { s = ops.getSettings().theme || 'auto' } catch (e) { s = 'auto' }
  if (['auto', 'light', 'dark'].indexOf(s) < 0) s = 'auto'
  return s
}

/**
 * 重新解析并生效。页面的"onShow"里调它。
 * 返回 { isDark }，方便调用方在同一次里做别的判断。
 */
export function applyTheme() {
  themeState.setting = readSetting()
  const r = theme.apply(pageProxy)
  themeState.isDark = !!r.isDark
  try {
    themeState.systemTheme = wallet.wx.getAppBaseInfo().theme === 'dark' ? 'dark' : 'light'
  } catch (e) {
    themeState.systemTheme = themeState.isDark ? 'dark' : 'light'
  }
  return r
}

/** 设置页切主题。写回设置并立刻生效。 */
export function setTheme(value) {
  const next = theme.setTheme(value, pageProxy)
  themeState.setting = next || 'auto'
  const r = theme.resolve(themeState.setting)
  themeState.isDark = !!r.isDark
  // 切完把原生外观也同步一遍：theme.setTheme 内部已经做了，
  // 但 'auto' 那条分支要重新读一次系统主题，否则从"浅色"切回"跟随系统"
  // 而系统正好是深色时，状态栏会停在浅色。
  try { theme.initSystemTheme() } catch (e) { /* 读不到系统主题就按当前设置走 */ }
  return themeState.setting
}

/** 设置页直接渲染这个 */
export const themeOptions = computed(function () {
  return theme.THEME_OPTIONS.map(function (o) {
    return { value: o.value, label: o.label, active: o.value === themeState.setting }
  })
})

let listenerRegistered = false

/**
 * 启动时调一次：订阅系统主题。
 * 重复调用不会重复订阅（和 utils/theme.js 里的 registered 标记同一思路）。
 */
export function initTheme() {
  applyTheme()
  if (listenerRegistered) return themeState
  listenerRegistered = true
  try {
    wallet.wx.onThemeChange(function (res) {
      const next = res && res.theme === 'dark' ? 'dark' : 'light'
      themeState.systemTheme = next
      // 'auto' 才跟着系统走；用户手动选了浅/深就是他的选择，系统不该压掉它
      // —— 这条判断本身也在 utils/theme.js 的 resolve 里，这里只是照它的结论更新状态
      applyTheme()
    })
  } catch (e) {
    console.warn('[theme-store] 订阅系统主题失败，界面仍可用（只是不跟着系统切）', e)
  }
  return themeState
}

/** 根节点绑这个类 */
export const themeClass = computed(function () {
  return themeState.isDark ? 'theme-dark' : ''
})

export default { themeState, themeClass, themeOptions, applyTheme, setTheme, initTheme }
