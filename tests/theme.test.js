// tests/theme.test.js
// 系统主题读取、切换事件、手动覆盖和小程序原生主题配置。
//
//   用法： node tests/theme.test.js

const fs = require('fs')
const path = require('path')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

const stub = require('./_wxstub.js').createStub()
const state = stub.install()
const ROOT = path.join(__dirname, '..')
const ops = require(path.join(ROOT, 'utils/ops.js'))
const theme = require(path.join(ROOT, 'utils/theme.js'))

function latestNative(api) {
  const matches = state.nativeLog.filter(function (entry) { return entry.api === api })
  return matches.length ? matches[matches.length - 1].options : null
}

try {
  section('小程序系统主题配置')
  const appConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'))
  const themeConfig = JSON.parse(fs.readFileSync(path.join(ROOT, appConfig.themeLocation), 'utf8'))
  check(appConfig.darkmode === true, 'app.json 开启 darkmode，系统主题事件才会触发')
  check(appConfig.themeLocation === 'theme.json', 'app.json 指向主题变量文件')
  check(!!themeConfig.light && !!themeConfig.dark, 'theme.json 同时包含浅色和深色变量')
  const available = Object.assign({}, themeConfig.light, themeConfig.dark)
  const referenced = JSON.stringify({ window: appConfig.window, tabBar: appConfig.tabBar }).match(/@[A-Za-z][A-Za-z0-9]*/g) || []
  referenced.forEach(function (name) {
    check(Object.prototype.hasOwnProperty.call(available, name.slice(1)), name + ' 在 theme.json 中有定义')
  })

  section('系统主题变化与手动覆盖')
  state.systemTheme = 'dark'
  ops.saveSettings({ theme: 'auto' })
  eq(theme.initSystemTheme(), 'dark', '先读到系统深色')
  theme.initSystemTheme()
  eq(state.themeListeners.length, 1, '重复初始化不会注册重复监听器')

  const page = {
    data: {},
    setData: function (patch) { Object.assign(this.data, patch) }
  }
  global.getCurrentPages = function () { return [page] }
  theme.apply(page)
  eq(page.data.themeClass, 'theme-dark', '跟随系统初次应用深色页面类')
  eq(latestNative('setTabBarStyle').backgroundColor, '#0E0E12', '深色时同步原生 tabBar')

  stub.emitThemeChange('light')
  eq(page.data.themeClass, '', '系统改浅色时当前页面即时切浅色')
  eq(page.data.isDark, false, '系统浅色同步 isDark')
  eq(latestNative('setNavigationBarColor').frontColor, '#000000', '系统改浅色时同步原生导航栏')

  theme.setTheme('light', page)
  stub.emitThemeChange('dark')
  eq(page.data.themeClass, '', '手动浅色不受系统深色切换影响')
  eq(latestNative('setTabBarStyle').backgroundColor, '#FFFFFF', '手动浅色覆盖原生 tabBar')

  theme.setTheme('auto', page)
  eq(page.data.themeClass, 'theme-dark', '重新选择跟随系统后立即采用当前系统深色')
  stub.emitThemeChange('light')
  eq(page.data.themeClass, '', '恢复跟随后继续响应系统浅色变化')

  theme.setTheme('dark', page)
  stub.emitThemeChange('light')
  eq(page.data.themeClass, 'theme-dark', '手动深色不受系统浅色切换影响')

  section('低版本系统主题读取回退')
  state.systemTheme = 'dark'
  const getAppBaseInfo = stub.wx.getAppBaseInfo
  stub.wx.getAppBaseInfo = function () { throw new Error('unsupported') }
  eq(theme.initSystemTheme(), 'dark', '新接口不可用时从 getSystemInfoSync 读取主题')
  stub.wx.getAppBaseInfo = getAppBaseInfo

  delete global.getCurrentPages
  note('覆盖配置、首屏应用、实时切换、手动锁定、自动模式恢复和旧接口回退')
  report('主题跟随测试')
} catch (e) {
  delete global.getCurrentPages
  crash('主题跟随测试', e)
}
