// tests/_wxstub.js
// 微信 API 的离线桩。store.test.js / sync.test.js / import.test.js 共用。
//
// 【为什么必须有它】核心逻辑全部写成 wx-free 的 CommonJS，就是为了能在 node 里
// 直接 require 并驱动。但存储层和同步层终究要调 wx.*，所以这里注入一个可信的替身。
// 好处是：401 / 404 / 超时 / 限流 / **存储写满** 这些真机上很难复现的分支，
// 在这里都能被确定性地触发和断言。
//
// ⚠️ 最要紧的一条是**模拟 1MB 单键上限**。
// 真机上"存不下"的表现是 setStorageSync 抛异常，而 store.writeKey 捕获后只打日志 ——
// 如果没有人测过这条路径，"存储满了之后账目会不会写进去一半"这个问题
// 就永远是未验证的。这是本桩存在的主要理由。

// 单个键的上限。真机是 1MB，这里按字符数近似（ASCII 主导的 JSON 差不多等价）。
const KEY_LIMIT = 1024 * 1024

function createStub() {
  const state = {
    store: {},
    keyLimit: KEY_LIMIT,
    totalLimit: 10 * 1024 * 1024,
    // 让下 N 次写入失败。用来触发 store.commit 的回滚路径。
    failWrites: 0,
    failKeys: null,          // 只让匹配这些前缀的键失败
    writes: [],              // 写入日志 [{ key, bytes }]
    log: [],
    reqScript: [],           // [{ match(opt), reply(opt) }]，脚本化的 request
    reqLog: [],
    fileStore: {},
    shareLog: [],
    pickResult: null,
    clipboard: null,
    actionLog: [],
    actionReply: 0,
    systemTheme: 'light',
    themeListeners: [],
    nativeLog: [],
    toastLog: [],
    modalReply: { confirm: true },
    modalLog: [],
    navLog: []
  }

  function sizeOf(v) {
    try { return JSON.stringify(v).length } catch (e) { return 0 }
  }

  function totalBytes() {
    let t = 0
    Object.keys(state.store).forEach(function (k) { t += sizeOf(state.store[k]) })
    return t
  }

  const wx = {
    getStorageSync: function (k) {
      return Object.prototype.hasOwnProperty.call(state.store, k) ? state.store[k] : ''
    },
    setStorageSync: function (k, v) {
      const bytes = sizeOf(v)
      state.log.push('set:' + k)
      // 注入失败：先于真实规则判定，好精确指向某个键
      if (state.failWrites > 0 && (!state.failKeys || state.failKeys.some(function (p) { return k.indexOf(p) === 0 }))) {
        state.failWrites--
        const err = new Error('setStorageSync:fail data exceed max size')
        err.errno = 100002
        throw err
      }
      if (bytes > state.keyLimit) {
        const err = new Error('setStorageSync:fail data exceed max size')
        err.errno = 100002
        throw err
      }
      const prev = Object.prototype.hasOwnProperty.call(state.store, k) ? sizeOf(state.store[k]) : 0
      if (totalBytes() - prev + bytes > state.totalLimit) {
        const err = new Error('setStorageSync:fail exceed storage max size')
        err.errno = 100003
        throw err
      }
      state.store[k] = v
      state.writes.push({ key: k, bytes: bytes })
      return true
    },
    removeStorageSync: function (k) {
      state.log.push('remove:' + k)
      delete state.store[k]
    },
    getStorageInfoSync: function () {
      return {
        currentSize: Math.round(totalBytes() / 1024),
        limitSize: Math.round(state.totalLimit / 1024),
        keys: Object.keys(state.store)
      }
    },
    showToast: function (o) { state.toastLog.push(o && o.title) },
    showModal: function (o) {
      state.modalLog.push(o && o.title)
      if (o && o.success) setTimeout(function () { o.success(state.modalReply) }, 0)
    },
    setNavigationBarTitle: function () {},
    setNavigationBarColor: function (o) { state.nativeLog.push({ api: 'setNavigationBarColor', options: o }) },
    navigateTo: function (o) { state.navLog.push(o && o.url) },
    navigateBack: function () {},
    redirectTo: function () {},
    reLaunch: function () {},
    request: function (opt) {
      state.reqLog.push(opt)
      for (let i = 0; i < state.reqScript.length; i++) {
        const rule = state.reqScript[i]
        if (rule.match(opt)) {
          const reply = rule.reply(opt)
          setTimeout(function () {
            if (reply && reply.fail) opt.fail && opt.fail({ errMsg: reply.fail })
            else opt.success && opt.success(reply)
          }, 0)
          return { abort: function () {} }
        }
      }
      setTimeout(function () { opt.fail && opt.fail({ errMsg: 'request:fail no script' }) }, 0)
      return { abort: function () {} }
    },
    env: { USER_DATA_PATH: '/mock-user-data' },
    getFileSystemManager: function () {
      return {
        writeFile: function (o) {
          state.fileStore[o.filePath] = o.data
          setTimeout(function () { o.success && o.success({}) }, 0)
        },
        readFile: function (o) {
          setTimeout(function () {
            if (Object.prototype.hasOwnProperty.call(state.fileStore, o.filePath)) {
              o.success && o.success({ data: state.fileStore[o.filePath] })
            } else {
              o.fail && o.fail({ errMsg: 'readFile:fail no such file' })
            }
          }, 0)
        },
        unlink: function (o) {
          setTimeout(function () {
            delete state.fileStore[o.filePath]
            o.success && o.success({})
          }, 0)
        }
      }
    },
    shareFileMessage: function (o) {
      state.shareLog.push({ filePath: o.filePath, fileName: o.fileName })
      setTimeout(function () { o.success && o.success({}) }, 0)
    },
    chooseMessageFile: function (o) {
      setTimeout(function () {
        if (state.pickResult === null) o.fail && o.fail({ errMsg: 'chooseMessageFile:fail cancel' })
        else o.success && o.success({ tempFiles: [state.pickResult] })
      }, 0)
    },
    getClipboardData: function (o) {
      setTimeout(function () {
        if (state.clipboard === null) o.fail && o.fail({ errMsg: 'getClipboardData:fail' })
        else o.success && o.success({ data: state.clipboard })
      }, 0)
    },
    setClipboardData: function (o) { state.clipboard = o.data; o.success && o.success({}) },
    showActionSheet: function (o) {
      state.actionLog.push(o && o.itemList)
      if (state.actionReply === null) o.fail && o.fail({ errMsg: 'showActionSheet:fail cancel' })
      else setTimeout(function () { o.success && o.success({ tapIndex: state.actionReply }) }, 0)
    },
    switchTab: function (o) { state.navLog.push(o && o.url) },
    setBackgroundColor: function (o) { state.nativeLog.push({ api: 'setBackgroundColor', options: o }) },
    setTabBarStyle: function (o) { state.nativeLog.push({ api: 'setTabBarStyle', options: o }) },
    getAppBaseInfo: function () { return { theme: state.systemTheme, platform: 'devtools' } },
    getSystemInfoSync: function () { return { theme: state.systemTheme, platform: 'devtools' } },
    onThemeChange: function (listener) {
      if (typeof listener === 'function' && state.themeListeners.indexOf(listener) < 0) state.themeListeners.push(listener)
    },
    offThemeChange: function (listener) {
      state.themeListeners = state.themeListeners.filter(function (item) { return item !== listener })
    }
  }

  function emitThemeChange(theme) {
    state.systemTheme = theme
    state.themeListeners.slice().forEach(function (listener) { listener({ theme: theme }) })
  }

  // 装到 global 上。返回 state，让测试能直接改脚本、读日志。
  function install() { global.wx = wx; return state }
  function reset() {
    state.store = {}
    state.writes = []
    state.log = []
    state.reqLog = []
    state.fileStore = {}
    state.shareLog = []
    state.pickResult = null
    state.clipboard = null
    state.actionLog = []
    state.actionReply = 0
    state.toastLog = []
    state.modalLog = []
    state.navLog = []
    state.failWrites = 0
    state.failKeys = null
    return state
  }

  return { state: state, install: install, reset: reset, wx: wx, emitThemeChange: emitThemeChange }
}

module.exports = { createStub: createStub, KEY_LIMIT: KEY_LIMIT }
