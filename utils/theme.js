// utils/theme.js
// 深浅色主题的唯一出口。方案沿用霓虹小虫（那套已经真机跑过）：
// 颜色全部是 CSS 变量，两套值分别挂在 `page`（浅色）和 `.theme-dark`（深色）上，
// 页面根节点写 `<view class="page {{themeClass}}">`，靠类名整套换变量。
//
// ⚠️ 【为什么主题类必须挂在 .page 包裹视图，不能挂在 page 根节点】
// `page` 是组件树的根，它加不了动态类（wxml 里没有可绑定的节点），
// 于是写在 `page {}` 上的 var(--c-text) 永远只能解析成浅色值。
// 而 CSS 变量是"继承计算后的值"：深色主题下子节点继承了浅色文字色，
// 页面背景却是深的 —— 白底白字那类问题就是这么来的。
// 所以：**任何要跟着主题变的属性都不要写在 `page` 上**，`page` 只放字体。
//
// ⚠️ 【为什么不用 @media (prefers-color-scheme: dark)】
// 用户在设置里手动选了浅色，媒体查询覆盖不了他的选择 —— 手动选择会被系统主题压掉。

const ops = require('./ops.js')

// 设置页直接用这个数组渲染主题选项
const THEME_OPTIONS = [
  { value: 'auto', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' }
]

// 系统主题的缓存。'auto' 时读它。
// ⚠️ 拿不到系统主题时**回落到 light**，不猜 dark：
// 猜错的话用户会在明亮环境里突然看到一块黑屏。
let systemTheme = 'light'
let systemThemeListener = null
let systemThemeListenerRegistered = false

function readSystemTheme() {
  // ⚠️ wx.getSystemInfoSync 已被官方标记废弃（控制台会每次都警告一句）。
  // 新接口 wx.getAppBaseInfo() 从 2.25.3 起带有 theme 字段。
  // 但**基础库版本是用户那边的**，所以先试新接口、不行再退回旧的 ——
  // 不能因为"新接口更好"就让低版本用户拿不到主题。
  try {
    if (typeof wx.getAppBaseInfo === 'function') {
      const info = wx.getAppBaseInfo()
      if (info && info.theme) return info.theme === 'dark' ? 'dark' : 'light'
    }
  } catch (e) { /* 落到下面的旧接口 */ }
  try {
    const info = wx.getSystemInfoSync()
    return info && info.theme === 'dark' ? 'dark' : 'light'
  } catch (e) {
    return 'light'
  }
}

// 订阅系统主题变化。app.js 启动和每次回到前台时都会调；重复调用不会重复订阅。
function initSystemTheme() {
  const next = readSystemTheme()
  const changed = next !== systemTheme
  systemTheme = next

  if (typeof wx.onThemeChange === 'function' && !systemThemeListenerRegistered) {
    if (!systemThemeListener) {
      systemThemeListener = function (res) {
        systemTheme = res && (res.theme === 'dark' || res.theme === 'light')
          ? res.theme
          : readSystemTheme()
        applyCurrentTheme()
      }
    }
    try {
      wx.onThemeChange(systemThemeListener)
      systemThemeListenerRegistered = true
    } catch (e) { /* onShow 仍会重新读取系统主题 */ }
  }

  // onShow 会再次读取主题，以覆盖应用退到后台期间漏掉的系统切换事件。
  if (changed) applyCurrentTheme()
  return systemTheme
}

function applyCurrentTheme() {
  let pages = []
  try {
    if (typeof getCurrentPages === 'function') pages = getCurrentPages() || []
  } catch (e) { pages = [] }

  const current = pages.length ? pages[pages.length - 1] : null
  if (current && typeof current.setData === 'function') {
    apply(current)
    return
  }

  let setting = 'auto'
  try { setting = ops.getSettings().theme } catch (e) { /* 默认跟随系统 */ }
  syncNative(resolve(setting).isDark)
}

// 把设置里的 theme（'auto'|'light'|'dark'）解析成实际生效的明暗
function resolve(theme) {
  const t = theme || 'auto'
  if (t === 'dark') return { isDark: true }
  if (t === 'light') return { isDark: false }
  return { isDark: systemTheme === 'dark' }
}

// 每个页面的 onShow 里调：theme.apply(this)
// 它做两件事：写好 wxml 要用的 themeClass，以及把**原生外观**（导航栏、下拉底色）
// 跟着一起改 —— 那三样是 CSS 变量够不着的地方。
function apply(pageInstance) {
  if (!pageInstance || typeof pageInstance.setData !== 'function') return { isDark: false }
  let setting = 'auto'
  try {
    setting = ops.getSettings().theme
  } catch (e) {
    setting = 'auto'
  }
  const r = resolve(setting)
  pageInstance.setData({
    themeClass: r.isDark ? 'theme-dark' : '',
    isDark: r.isDark
  })
  syncNative(r.isDark)
  return r
}

// 原生外观：导航栏、下拉露出的底色、tabBar
//
// app.json 的 darkmode + theme.json 用于启用系统主题事件，并提供原生界面的首屏默认色。
// 用户可以在应用内手动选浅色/深色，所以每次 apply 仍会按已保存的应用设置调用 API，
// 覆盖原生栏颜色；系统主题变化时也会重新应用当前设置。
function syncNative(isDark) {
  try {
    wx.setNavigationBarColor({
      frontColor: isDark ? '#ffffff' : '#000000',
      backgroundColor: isDark ? '#000000' : '#FFFFFF'
    })
  } catch (e) { /* 开发者工具里偶尔会拒绝，不值得弹窗 */ }
  try {
    wx.setBackgroundColor({
      backgroundColor: isDark ? '#000000' : '#F5F7FB',
      backgroundColorTop: isDark ? '#000000' : '#F5F7FB',
      backgroundColorBottom: isDark ? '#000000' : '#F5F7FB'
    })
  } catch (e) { /* 同上 */ }
  try {
    // 只在 tabBar 页面上调用有效；在非 tabBar 页面上会失败，属正常
    wx.setTabBarStyle({
      color: isDark ? '#8A8A94' : '#646A73',
      selectedColor: isDark ? '#A8C2FF' : '#2A55C4',
      backgroundColor: isDark ? '#0E0E12' : '#FFFFFF',
      borderStyle: isDark ? 'black' : 'white'
    })
  } catch (e) { /* 同上 */ }
}

// 设置页切换主题时调。写回设置并立刻生效。
function setTheme(value, pageInstance) {
  const next = ops.saveSettings({ theme: value })
  if (pageInstance) apply(pageInstance)
  return next.theme
}

module.exports = {
  THEME_OPTIONS: THEME_OPTIONS,
  initSystemTheme: initSystemTheme,
  resolve: resolve,
  apply: apply,
  setTheme: setTheme
}
