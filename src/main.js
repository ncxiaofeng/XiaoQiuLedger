/**
 * src/main.js —— Web / iOS / Android 的浏览器入口。
 *
 * 顺序纪律（三条，缺一条就会出难查的问题）：
 *   ① 先装 wx 桥：`./platform/bridge-singleton.js` 是**第一个** import。
 *      ESM 保证依赖先求值，所以写在这里就等于"任何业务模块求值之前 wx 已就位"。
 *   ② 再执行 bootstrap()：它要调 store/ops/theme，而那些都依赖 wx。
 *   ③ 最后才 mount：让首屏直接是"已经体检过"的状态，不要再闪一次空壳。
 *
 * 【为什么 bootstrap 失败也要 mount】
 * 启动阶段任何一步失败都已经被 bootstrap 内部 try/catch 收进 bootProblems 了，
 * 它自己**不会抛**。但万一真抛了（比如打包产物里缺了某个模块），
 * 我们仍然要 mount —— 让用户看到一句人话，而不是一片白屏。
 * 这与 app.js 里"onLaunch 每步都 catch，绝不白屏"是同一条纪律。
 */

import './styles/app.css'

import { wallet } from './platform/bridge-singleton.js'
import { createApp } from 'vue'
import App from './App.vue'
import { bootstrap } from './core/bootstrap.js'

const container = document.getElementById('app')

// 平台标识：给页面做微调用（iOS 上底部安全区更高、Android 上要去掉点击高亮等）
let platform = 'web'
try {
  platform = wallet.platform()
} catch (e) {
  platform = 'web'
}

let bootResult = null
try {
  bootResult = bootstrap({ bridge: wallet, platform: platform })
} catch (e) {
  // bootstrap 本身设计成不抛；走到这里说明是真出了大问题（缺模块之类）。
  console.error('[main] 启动引导抛出未预期异常：', e)
  bootResult = {
    app: wallet.getApp(),
    bootProblems: ['启动引导异常：' + (e && e.message ? e.message : String(e))],
    firstRun: false,
    integrity: null,
    bootMs: 0
  }
}

const app = createApp(App)

// 全局错误兜底：Vue 组件里的异常不该让整页白掉。
// 这一条与"绝不白屏"的启动纪律配套 —— 白屏是记账应用最糟的故障形态，
// 用户会以为账全没了。
app.config.errorHandler = function (err, instance, info) {
  console.error('[main] 组件异常（' + info + '）：', err)
  try {
    wallet.wx.showToast({ title: '界面出了点问题：' + (err && err.message ? err.message : '未知错误'), icon: 'none', duration: 2600 })
  } catch (e) { /* 连 toast 都失败就不再挣扎 */ }
}

// 把启动结果挂到 window 上，方便在真机 WebView 里直接用 Safari/Chrome 远程调试查看
try {
  globalThis.__XQ_BOOT__ = bootResult
} catch (e) { /* 忽略 */ }

// 文档根上的主题类：让 :root 之外的 .theme-dark 覆盖链条也能生效
try {
  const dark = wallet.wx.getAppBaseInfo().theme === 'dark'
  document.documentElement.classList.toggle('theme-dark', dark)
  document.documentElement.setAttribute('data-platform', platform)
} catch (e) { /* 主题读不到就用默认浅色 */ }

app.mount(container || '#app')

if (bootResult && bootResult.bootProblems && bootResult.bootProblems.length) {
  console.warn('[main] 启动阶段有未完成的事：', bootResult.bootProblems)
}
