/**
 * src/platform/wx-bridge.js
 * ============================================================================
 * 跨平台 `wx` 运行时桥接层。
 *
 * 【为什么需要它】
 * 这个仓库的业务代码（`utils/**`）是**为微信小程序写的**：存储走
 * `wx.*Storage*`、网络走 `wx.request`、导出备份走
 * `wx.getFileSystemManager / shareFileMessage / chooseMessageFile`、
 * 深浅色靠 `wx.getAppBaseInfo().theme` + `wx.setNavigationBarColor`。
 * 要在 Web / iOS / Android 上跑同一份引擎，**不能改那些文件**
 * （它们是小程序仍然在用的线上代码，改一处就要双栈回归）。
 * 所以这里照原样把 `wx` 这一个全局对象在浏览器/Capacitor 里**重新实现一遍**，
 * 让那 5000 行业务代码一行不改地跑起来。
 *
 * 【设计要点一：所有能力都可注入】
 * `installWxBridge(options)` 接受 storage / http / fs / ui / router / theme /
 * clipboard / share 七组处理器。默认实现依赖浏览器与 Capacitor，
 * 注入实现让 Node 里的 `tests-app/bridge.test.js` 能确定性地驱动全部分支
 * （401、超时、取消选择文件、剪贴板不可用……这些真机上很难复现）。
 *
 * 【设计要点二：读取必须返回副本，绝不返回可变引用】
 * 这是本文件最重要的一条纪律，也是 `utils/store.js` 里那段长注释说的事：
 * 真机的 `getStorageSync` 会反序列化，天然给副本；如果桥接层把**引用**
 * 直接交出去，业务代码里 `const meta = stage.read(META); meta.revision++`
 * 就会绕过写入直接改掉存储 —— 提交失败之后账本却变了，回滚形同虚设。
 * 所以这里的每一次读取都是 `JSON.parse(存储里的字符串)`，返回的全新对象。
 *
 * 【设计要点三：网络失败要能喂给 utils/webdav.js 的 explain()】
 * `webdav.explain(err)` 读两个字段：`err.errMsg`（用**包含**匹配
 * timeout / ERR_CERT / url not in domain list）和 `err.statusCode`。
 * 所以：
 *   · 有 HTTP 响应（含 4xx/5xx）→ 走 success({ statusCode, data, header })，
 *     和 wx 的行为一致（wx 的 fail 只用于"没拿到响应"）；
 *   · 没拿到响应（DNS 失败、断网、超时、被 abort）→ 走 fail({ errMsg: 'request:fail ...' })。
 * ============================================================================
 */

// ---------- 常量 ----------
export const STORAGE_PREFIX = 'xq_'
export const USER_DATA_PATH = '/usr/data'
export const DEFAULT_TIMEOUT = 15000
// 与小程序一致：总容量 10MB。单键 1MB 的硬限制在 Web 上由 localStorage
// 自己的配额兜（写不下会抛，由 utils/store.js 的 writeKey 捕获并当作"没存进去"）。
export const STORAGE_LIMIT_KB = 10240

// 当前生效的桥（installWxBridge 会替换它，便于测试多次安装）
let current = null

// ---------- 小工具 ----------

function noop() {}

function safeCall(fn, arg) {
  if (typeof fn !== 'function') return
  try { fn(arg) } catch (e) { console.error('[wx-bridge] 回调抛异常：', e) }
}

function later(fn) {
  // 与小程序一致：异步 API 一律不在当前调用栈里回调，
  // 否则调用方的 "先拿 task 再回调" 顺序会错乱（webdav.js 依赖 requestTask）。
  setTimeout(fn, 0)
}

function isNativePlatform() {
  try {
    const cap = globalThis.Capacitor
    return !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform())
  } catch (e) {
    return false
  }
}

function hasDocument() {
  return typeof document !== 'undefined' && !!document
}

function utf8Bytes(str) {
  const s = String(str == null ? '' : str)
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(s)
  const out = []
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i)
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      c = 0x10000 + ((c - 0xd800) << 10) + (s.charCodeAt(++i) - 0xdc00)
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
  }
  return Uint8Array.from(out)
}

function utf8Decode(bytes) {
  if (typeof TextDecoder === 'function') return new TextDecoder('utf-8').decode(bytes)
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i])
  try { return decodeURIComponent(escape(out)) } catch (e) { return out }
}

/** 任意形态 → Uint8Array（ArrayBuffer / TypedArray / 数组 / 字符串） */
function toBytes(data, encoding) {
  if (data === undefined || data === null) return new Uint8Array(0)
  if (typeof data === 'string') {
    if (encoding === 'binary' || encoding === 'latin1') {
      const out = new Uint8Array(data.length)
      for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff
      return out
    }
    return utf8Bytes(data)
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0))
  if (ArrayBuffer.isView(data)) {
    // 注意用 slice 造副本：Buffer 常常是共享内存池的一个窗口，
    // 直接 new Uint8Array(buffer) 会把整池都包进来。
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
  }
  if (Array.isArray(data)) return Uint8Array.from(data)
  return utf8Bytes(String(data))
}

/** 逐字节字符串（encoding: 'binary'）。注意不是 UTF-8 解码。 */
function toBinaryString(bytes) {
  let out = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
  }
  return out
}

function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function bytesToBase64(bytes) {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    out += B64.charAt(b0 >> 2)
    out += B64.charAt(((b0 & 3) << 4) | ((b1 === undefined ? 0 : b1) >> 4))
    out += b1 === undefined ? '=' : B64.charAt(((b1 & 15) << 2) | ((b2 === undefined ? 0 : b2) >> 6))
    out += b2 === undefined ? '=' : B64.charAt(b2 & 63)
  }
  return out
}

// ---------- 默认存储：localStorage ----------
//
// 前缀由**桥接层**统一加（见下面 readRaw/writeRaw 的 pk()），而不是由适配器加。
// 这么分是有原因的：前缀是 wx 存储的**语义**（"这些键属于小秋记账"），
// 换一个存储后端（Node 自检用的内存 Map、将来的 IndexedDB）也必须遵守；
// 放进适配器里的话，注入一个自定义 storage 就会静默丢掉前缀，
// 于是 getStorageInfoSync 会把同 origin 下别人的键也数进来。
//
// 加 `xq_` 前缀的理由和 store.js 里 `ledger_` 前缀是同一件事：
// 同一个 origin 下可能还有别的程序（Vite 开发时尤其如此）。

function createLocalStorageAdapter() {
  const memory = new Map()      // 没有 localStorage 时的兜底（Node / 隐私模式）
  let warned = false

  function ls() {
    try {
      const s = globalThis.localStorage
      if (s && typeof s.getItem === 'function') return s
    } catch (e) { /* 隐私模式下访问会抛 */ }
    return null
  }

  function fallback() {
    if (!warned) {
      warned = true
      console.warn('[wx-bridge] 没有可用的 localStorage，已退回内存存储（关掉页面数据就没了）')
    }
    return memory
  }

  return {
    getItem: function (key) {
      const s = ls()
      if (s) { try { return s.getItem(key) } catch (e) { return null } }
      const m = fallback()
      return m.has(key) ? m.get(key) : null
    },
    setItem: function (key, value) {
      const s = ls()
      if (s) { s.setItem(key, value); return }   // 配额满会抛，交给调用方当作"没存进去"
      fallback().set(key, value)
    },
    removeItem: function (key) {
      const s = ls()
      if (s) { try { s.removeItem(key) } catch (e) { /* 忽略 */ } return }
      fallback().delete(key)
    },
    keys: function () {
      const out = []
      const s = ls()
      if (s) {
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i)
          if (typeof k === 'string') out.push(k)
        }
        return out
      }
      fallback().forEach(function (_v, k) { out.push(k) })
      return out
    }
  }
}

// ---------- 默认网络：fetch ----------
//
// Capacitor 原生环境**不能**直接用 fetch：
// iOS 的 WKWebView 把 Web 页面放在 capacitor://localhost 下，
// 对坚果云这种第三方 https 域名发请求会先撞 CORS（服务端不给我们发
// Access-Control-Allow-Origin）。所以原生下走 `CapacitorHttp.request` ——
// 它是**原生代码发起的**请求，完全绕开 WebView 的同源策略。
// 这也是 capacitor.config.json 里 plugins.CapacitorHttp.enabled 的意义。

function fetchTransport(opt) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const init = {
    method: opt.method,
    headers: opt.header || {}
  }
  if (opt.data !== undefined && opt.data !== null && opt.method !== 'GET' && opt.method !== 'HEAD') {
    init.body = typeof opt.data === 'string' ? opt.data : JSON.stringify(opt.data)
  }
  if (controller) init.signal = controller.signal

  const run = fetch(opt.url, init).then(function (resp) {
    return resp.text().then(function (text) {
      const header = {}
      try { resp.headers.forEach(function (v, k) { header[k] = v }) } catch (e) { /* 忽略 */ }
      return { statusCode: resp.status, data: text, header: header, url: opt.url, raw: text }
    })
  })

  return { promise: run, abort: function () { if (controller) controller.abort() } }
}

/**
 * 原生环境（Capacitor）的 HTTP 传输。
 *
 * ⚠️ 为什么原生下必须用它：iOS 的 WKWebView 把 Web 内容放在
 * `capacitor://localhost` 下，对坚果云这种第三方 https 域名发 fetch 会先撞
 * CORS（服务端不会给我们发 Access-Control-Allow-Origin）。
 * CapacitorHttp 是**原生代码发起的**请求，完全绕开 WebView 的同源策略 ——
 * 这也是 capacitor.config.json 里 plugins.CapacitorHttp.enabled 的意义。
 *
 * ⚠️ abort 的限制（如实说明，不假装支持）：
 * CapacitorHttp 没有取消接口。请求一旦发出就无法收回，我们能做的只是
 * **不再把结果交回给调用方** —— 于是调用方看到的是"abort 之后没有回调"，
 * 与浏览器 fetch 的行为一致（fetch 的 AbortError 我们也映射成 fail('abort')，
 * 而这里已经 finished 了就不再回调）。服务端那边仍会收到并处理这次请求，
 * 这对 WebDAV 的 GET/PUT 是幂等的，所以无害。
 */
function capacitorTransport(opt) {
  let abandoned = false
  const run = Promise.resolve()
    .then(function () { return import('@capacitor/core') })
    .then(function (core) {
      if (abandoned) throw new Error('abort')
      const CapacitorHttp = core.CapacitorHttp
      if (!CapacitorHttp || typeof CapacitorHttp.request !== 'function') {
        throw new Error('CapacitorHttp 不可用（检查 capacitor.config.json 的 plugins.CapacitorHttp.enabled）')
      }
      return CapacitorHttp.request({
        url: opt.url,
        method: opt.method,
        headers: opt.header || {},
        data: opt.data,
        responseType: 'text',
        connectTimeout: opt.timeout,
        readTimeout: opt.timeout
      })
    })
    .then(function (res) {
      if (abandoned) throw new Error('abort')
      const data = res && res.data
      return {
        statusCode: (res && typeof res.status === 'number') ? res.status : 0,
        data: typeof data === 'string' ? data : (data === undefined || data === null ? '' : JSON.stringify(data)),
        header: (res && res.headers) || {},
        url: opt.url
      }
    })

  return {
    promise: run,
    abort: function () { abandoned = true }
  }
}

// ---------- 主入口 ----------

/**
 * 把 wx 运行时装到 `target`（默认 globalThis）上。
 *
 * @param {object} [options]
 * @param {object} [options.target]        挂载目标，默认 globalThis
 * @param {object} [options.storage]       { getItem(key), setItem(key,str), removeItem(key), keys() }
 * @param {object} [options.http]          { request({url,method,header,data,timeout}) → Promise<{statusCode,data,header}> }
 * @param {object} [options.fs]            { pickFile({count,type,extension}) → Promise<{name,bytes}> }
 * @param {object} [options.share]         { share({fileName,filePath,bytes}) → Promise }
 * @param {object} [options.clipboard]     { read() → Promise<string>, write(text) }
 * @param {object} [options.ui]            { toast, modal, actionSheet }
 * @param {object} [options.router]        { switchTab, navigateTo, navigateBack, redirectTo, reLaunch }
 * @param {object} [options.theme]         { systemTheme(), onThemeChange(cb), applyNative({isDark}) }
 * @param {object} [options.app]           挂到 getApp() 上的应用实例
 * @returns {object} { wx, bridge } —— bridge 上带 attachApp / setDelegates 等
 */
export function installWxBridge(options) {
  const o = options || {}
  const target = o.target || globalThis
  const prefix = o.storagePrefix || STORAGE_PREFIX
  const storage = o.storage || createLocalStorageAdapter()

  // ---- 可热替换的委托 ----
  const delegates = {
    ui: o.ui || null,
    router: o.router || null,
    fs: o.fs || null,
    share: o.share || null,
    clipboard: o.clipboard || null,
    theme: o.theme || null,
    http: o.http || null
  }

  let appInstance = o.app || null
  const themeListeners = []
  const vfs = new Map()               // 虚拟文件系统：path → Uint8Array
  let systemThemeCache = null
  let mediaQuery = null

  // ==========================================================================
  // 存储
  // ==========================================================================

  // 前缀在这里统一加：前缀是 wx 存储的语义（"这些键属于小秋记账"），
  // 不管后端是 localStorage 还是注入进来的内存 Map 都必须遵守。
  function pk(key) { return prefix + String(key) }

  function readRaw(key) {
    try {
      return storage.getItem(pk(key))
    } catch (e) {
      return null
    }
  }

  function writeRaw(key, text) {
    storage.setItem(pk(key), text)      // 配额满由底层抛（QuotaExceededError）
  }

  function removeRaw(key) {
    storage.removeItem(pk(key))
  }

  /** 存储里属于本应用的键（**剥掉前缀**，与 wx 的语义一致） */
  function storedKeys() {
    const all = storage.keys()
    const out = []
    for (let i = 0; i < all.length; i++) {
      const k = all[i]
      if (typeof k === 'string' && k.indexOf(prefix) === 0) out.push(k.slice(prefix.length))
    }
    return out
  }

  const wxStorage = {
    /**
     * 读一个键。**返回的一定是副本**（JSON.parse 天然深拷贝）。
     * 键不存在时返回 '' —— 与小程序一致，utils/store.js 的
     * `readKey` 正是靠 `v || fallback` 来兜这个空字符串。
     */
    getStorageSync: function (key) {
      const raw = readRaw(key)
      if (raw === null || raw === undefined || raw === '') return ''
      try {
        return JSON.parse(raw)
      } catch (e) {
        // 存储里躺着一段不是 JSON 的字符串（被手工改过 / 上一版写的纯文本）。
        // 原样返回，让业务层自己决定怎么处理，比抛异常好 ——
        // store.js 的所有读取都期望"坏了也能打开应用"。
        return raw
      }
    },

    setStorageSync: function (key, value) {
      if (value === undefined) {           // 与 wx 一致：写 undefined 等于删除
        removeRaw(key)
        return
      }
      let text
      try {
        text = JSON.stringify(value)
      } catch (e) {
        // 循环引用 / BigInt：如实抛，让 store.writeKey 记日志并返回 false
        throw new Error('setStorageSync:fail 数据无法序列化（' + (e && e.message ? e.message : String(e)) + '）')
      }
      if (text === undefined) { removeRaw(key); return }
      writeRaw(key, text)
    },

    removeStorageSync: function (key) {
      removeRaw(key)
    },

    /**
     * 存储概览。`currentSize` 单位是 **KB**（store.usage() 直接把它当 sizeKB 用）。
     * `limitSize` 固定 10240（10MB），与小程序一致。
     */
    getStorageInfoSync: function () {
      const keys = storedKeys()
      let bytes = 0
      for (let i = 0; i < keys.length; i++) {
        bytes += utf8Bytes(keys[i]).length
        const raw = readRaw(keys[i])
        if (typeof raw === 'string') bytes += utf8Bytes(raw).length
      }
      return {
        keys: keys,
        currentSize: Math.round(bytes / 1024),
        limitSize: STORAGE_LIMIT_KB
      }
    },

    getStorage: function (opt) {
      const hp = opt || {}
      later(function () {
        const info = wxStorage.getStorageInfoSync()
        safeCall(hp.success, {
          keys: info.keys,
          currentSize: info.currentSize,
          limitSize: STORAGE_LIMIT_KB
        })
      })
    },

    clearStorageSync: function () {
      const keys = storedKeys()
      for (let i = 0; i < keys.length; i++) removeRaw(keys[i])
    }
  }

  // ==========================================================================
  // 网络
  // ==========================================================================

  /**
   * `wx.request` 的跨平台实现。
   *
   * 返回 `{ abort() }` —— 调用方（utils/webdav.js 的 request()）会把它当
   * requestTask 存着，需要时调 abort。
   *
   * dataType / responseType 的处理是本函数最容易出错的地方：
   * webdav.js 传的是 `dataType: 'text'`，它随后自己做 JSON.parse，
   * 因为"不是 JSON"要能给出精确提示。所以**只要声明了 text，就必须给字符串**，
   * 绝不能顺手把看起来像 JSON 的内容自动 parse 成对象。
   */
  function wxRequest(opt) {
    const opts = opt || {}
    const method = String(opts.method || 'GET').toUpperCase()
    const dataType = opts.dataType || 'json'
    const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : DEFAULT_TIMEOUT

    let finished = false
    let timer = null
    let handle = null
    let timedOut = false

    function cleanup() {
      if (timer) { clearTimeout(timer); timer = null }
    }

    function succeed(body) {
      if (finished) return
      finished = true
      cleanup()
      let data = body.data
      if (dataType === 'text') {
        // 契约：text 模式下 data 一定是字符串
        if (typeof data !== 'string') data = (data === undefined || data === null) ? '' : JSON.stringify(data)
      } else if (typeof data !== 'string') {
        data = data === undefined || data === null ? '' : JSON.stringify(data)
      }
      safeCall(opts.success, {
        data: data,
        statusCode: body.statusCode,
        header: body.header || {},
        errMsg: 'request:ok',
        url: opts.url
      })
    }

    function fail(message) {
      if (finished) return
      finished = true
      cleanup()
      safeCall(opts.fail, { errMsg: 'request:fail ' + message, errno: 0 })
    }

    if (delegates.http && typeof delegates.http.request === 'function') {
      // 注入的 transport（Node 自检走这条路）
      Promise.resolve()
        .then(function () {
          return delegates.http.request({
            url: opts.url, method: method, header: opts.header || {},
            data: opts.data, timeout: timeout, dataType: dataType
          })
        })
        .then(function (res) { succeed(res || {}) })
        .catch(function (e) { fail((e && e.message) ? e.message : String(e)) })
      return { abort: function () { finished = true; cleanup() } }
    }

    if (typeof opts.url !== 'string' || !opts.url) {
      later(function () { fail('invalid url') })
      return { abort: noop }
    }

    if (typeof fetch !== 'function') {
      later(function () { fail('当前环境没有 fetch，也没有可用的原生 HTTP 插件') })
      return { abort: noop }
    }

    const transport = isNativePlatform()
      ? capacitorTransport({ url: opts.url, method: method, header: opts.header, data: opts.data, timeout: timeout })
      : fetchTransport({ url: opts.url, method: method, header: opts.header, data: opts.data })

    handle = transport

    timer = setTimeout(function () {
      timedOut = true
      try { if (transport && transport.abort) transport.abort() } catch (e) { /* 忽略 */ }
      // webdav.explain 用 indexOf('timeout') 认这一类，文案里必须带这个词
      fail('timeout')
    }, timeout)

    Promise.resolve(transport.promise)
      .then(function (res) { succeed(res) })
      .catch(function (e) {
        if (timedOut) return                    // 超时分支已经 fail 过
        if (finished) return
        const msg = (e && e.message) ? String(e.message) : String(e)
        if (e && (e.name === 'AbortError' || /aborted/i.test(msg))) return fail('abort')
        fail(msg)
      })

    return {
      abort: function () {
        if (finished) return
        try { if (transport && transport.abort) transport.abort() } catch (e) { /* 忽略 */ }
        fail('abort')
      }
    }
  }

  // ==========================================================================
  // 文件系统（内存虚拟 FS）
  // ==========================================================================
  //
  // 真机上这些路径落在应用自己的沙箱目录；浏览器里没有与之对应的东西，
  // 而账本导出/导入只需要"写进去 → 再读出来"这一来一回，
  // 所以用内存 Map 完全够用。**注意它不持久化**：页面刷新就没了，
  // 这对于"导出备份立刻分享出去"这个用法是够的（备份真正的持久化在网盘/下载目录）。

  function normalizePath(p) {
    let s = String(p == null ? '' : p)
    if (!s) return ''
    // 虚拟 FS 不区分 Windows 盘符，统一成正斜杠
    s = s.replace(/\\/g, '/')
    if (s.charAt(0) !== '/') s = '/' + s
    s = s.replace(/\/{2,}/g, '/')
    return s
  }

  function vfsPathFor(name) {
    const base = String(name || 'file')
    const safe = base.replace(/[\\/:*?"<>|]/g, '_')
    let candidate = normalizePath(USER_DATA_PATH + '/' + safe)
    let n = 1
    while (vfs.has(candidate)) {
      const dot = safe.lastIndexOf('.')
      const stem = dot > 0 ? safe.slice(0, dot) : safe
      const ext = dot > 0 ? safe.slice(dot) : ''
      candidate = normalizePath(USER_DATA_PATH + '/' + stem + '(' + (++n) + ')' + ext)
    }
    return candidate
  }

  const wxFs = {
    writeFile: function (opt) {
      const p = opt || {}
      const target = normalizePath(p.filePath)
      if (!target) return later(function () { safeCall(p.fail, { errMsg: 'writeFile:fail invalid filePath' }) })
      let bytes
      try {
        bytes = toBytes(p.data, p.encoding)
      } catch (e) {
        return later(function () { safeCall(p.fail, { errMsg: 'writeFile:fail ' + (e && e.message ? e.message : String(e)) }) })
      }
      vfs.set(target, bytes)
      later(function () { safeCall(p.success, { errMsg: 'writeFile:ok', bytesWritten: bytes.length }) })
    },

    /**
     * 三种模式，对应小程序的行为（utils/importer.js 对它有明确依赖）：
     *   · 不传 encoding     → ArrayBuffer（**不是** Buffer、不是字符串）
     *   · encoding: 'binary' → 逐字节字符串（每个字符 = 一个字节）
     *   · encoding: 'utf8'   → UTF-8 解码后的字符串
     */
    readFile: function (opt) {
      const p = opt || {}
      const target = normalizePath(p.filePath)
      const bytes = vfs.get(target)
      if (!bytes) {
        return later(function () { safeCall(p.fail, { errMsg: 'readFile:fail no such file or directory: ' + target }) })
      }
      let data
      if (p.encoding === 'utf8' || p.encoding === 'utf-8') data = utf8Decode(bytes)
      else if (p.encoding === 'binary' || p.encoding === 'latin1') data = toBinaryString(bytes)
      else data = toArrayBuffer(bytes)
      later(function () { safeCall(p.success, { data: data, errMsg: 'readFile:ok' }) })
    },

    unlink: function (opt) {
      const p = opt || {}
      const target = normalizePath(p.filePath)
      vfs.delete(target)
      later(function () { safeCall(p.success, { errMsg: 'unlink:ok' }) })
    },

    access: function (opt) {
      const p = opt || {}
      const target = normalizePath(p.filePath)
      later(function () {
        if (vfs.has(target)) safeCall(p.success, { errMsg: 'access:ok' })
        else safeCall(p.fail, { errMsg: 'access:fail no such file or directory' })
      })
    },

    stat: function (opt) {
      const p = opt || {}
      const bytes = vfs.get(normalizePath(p.filePath))
      later(function () {
        if (!bytes) return safeCall(p.fail, { errMsg: 'stat:fail no such file or directory' })
        safeCall(p.success, {
          stats: { size: bytes.length, isFile: function () { return true }, isDirectory: function () { return false } }
        })
      })
    },

    getFileInfo: function (opt) {
      const p = opt || {}
      const bytes = vfs.get(normalizePath(p.filePath))
      later(function () {
        if (!bytes) return safeCall(p.fail, { errMsg: 'getFileInfo:fail no such file or directory' })
        safeCall(p.success, { size: bytes.length, digest: '' })
      })
    }
  }

  function getFileSystemManager() {
    return wxFs
  }

  // ---------- 选文件 ----------
  //
  // 微信里是"从聊天记录选文件"；Web / iOS WKWebView 里对应的是
  // `<input type="file">`（iOS 上会弹出「照片 / 文件」选择器）。
  // 选到的字节直接写进虚拟 FS，并回一个 tempFiles —— 形状与 wx 一致，
  // utils/transfer.js 拿到 `res.tempFiles[0].path` 后照常 readFile。

  function pickViaInput() {
    return new Promise(function (resolve, reject) {
      if (!hasDocument()) return reject(new Error('当前环境没有文件选择能力'))
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = '.json,application/json'
      input.style.position = 'fixed'
      input.style.left = '-9999px'
      let settled = false
      function done(fn, arg) {
        if (settled) return
        settled = true
        try { input.remove() } catch (e) { /* 忽略 */ }
        fn(arg)
      }
      input.addEventListener('change', function () {
        const f = input.files && input.files[0]
        if (!f) return done(reject, new Error('cancel'))
        const read = (f.arrayBuffer ? f.arrayBuffer() : Promise.reject(new Error('这个浏览器不支持读取文件内容')))
        read.then(function (buf) {
          done(resolve, { name: f.name || 'backup.json', bytes: new Uint8Array(buf), size: f.size, type: f.type })
        }).catch(function (e) { done(reject, e) })
      })
      input.addEventListener('cancel', function () { done(reject, new Error('cancel')) })
      document.body.appendChild(input)
      input.click()
    })
  }

  function wxChooseMessageFile(opt) {
    const p = opt || {}
    let task
    if (delegates.fs && typeof delegates.fs.pickFile === 'function') {
      task = Promise.resolve().then(function () { return delegates.fs.pickFile(p) })
    } else {
      task = pickViaInput(p)
    }
    task.then(function (picked) {
      if (!picked || !picked.bytes) throw new Error('cancel')
      const bytes = toBytes(picked.bytes)
      const path = vfsPathFor(picked.name)
      vfs.set(path, bytes)
      safeCall(p.success, {
        tempFiles: [{
          path: path,
          name: picked.name || 'backup.json',
          size: picked.size || bytes.length,
          type: picked.type || 'file',
          time: Date.now()
        }]
      })
    }).catch(function (e) {
      const msg = (e && e.message) ? String(e.message) : String(e)
      safeCall(p.fail, { errMsg: 'chooseMessageFile:fail ' + msg })
    })
    return { abort: noop }
  }

  // ---------- 分享文件 ----------
  //
  // 原生：写进 Filesystem 的缓存目录，再用系统分享面板发出去
  //       （用户直接存到「文件」/发到微信/发到邮箱）。
  // Web ：退化成浏览器下载 —— 这是 Web 上唯一"不经过任何账号"的落地方式。
  // 两条路都**不经过第三方服务器**，与 utils/transfer.js 的设计意图一致。

  async function shareNative(fileName, bytes) {
    const fsMod = await import('@capacitor/filesystem')
    const shareMod = await import('@capacitor/share')
    const Directory = fsMod.Directory
    const Filesystem = fsMod.Filesystem
    const Share = shareMod.Share

    await Filesystem.writeFile({
      path: fileName,
      data: bytesToBase64(bytes),
      directory: Directory.Cache,
      recursive: true
    })
    const uri = await Filesystem.getUri({ path: fileName, directory: Directory.Cache })
    await Share.share({
      title: fileName,
      text: '小秋记账 账本备份',
      url: uri && uri.uri ? uri.uri : fileName,
      dialogTitle: '分享账本备份'
    })
  }

  function shareViaDownload(fileName, bytes) {
    if (!hasDocument() || typeof Blob !== 'function' || typeof URL === 'undefined') {
      throw new Error('当前环境没有下载能力')
    }
    const blob = new Blob([bytes], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    try { a.remove() } catch (e) { /* 忽略 */ }
    setTimeout(function () { try { URL.revokeObjectURL(url) } catch (e) { /* 忽略 */ } }, 2000)
  }

  function wxShareFileMessage(opt) {
    const p = opt || {}
    const filePath = normalizePath(p.filePath)
    const fileName = p.fileName || (filePath.split('/').pop() || 'backup.json')
    const bytes = vfs.get(filePath)

    if (!bytes) {
      return later(function () { safeCall(p.fail, { errMsg: 'shareFileMessage:fail 找不到文件：' + filePath }) })
    }

    if (delegates.share && typeof delegates.share.share === 'function') {
      Promise.resolve()
        .then(function () { return delegates.share.share({ fileName: fileName, filePath: filePath, bytes: bytes }) })
        .then(function () { safeCall(p.success, { errMsg: 'shareFileMessage:ok' }) })
        .catch(function (e) { safeCall(p.fail, { errMsg: 'shareFileMessage:fail ' + ((e && e.message) || String(e)) }) })
      return { abort: noop }
    }

    const run = isNativePlatform()
      ? shareNative(fileName, bytes)
      : Promise.resolve().then(function () { shareViaDownload(fileName, bytes) })

    run.then(function () {
      safeCall(p.success, { errMsg: 'shareFileMessage:ok' })
    }).catch(function (e) {
      safeCall(p.fail, { errMsg: 'shareFileMessage:fail ' + ((e && e.message) || String(e)) })
    })
    return { abort: noop }
  }

  // ==========================================================================
  // 剪贴板
  // ==========================================================================

  function wxGetClipboardData(opt) {
    const p = opt || {}

    if (delegates.clipboard && typeof delegates.clipboard.read === 'function') {
      Promise.resolve()
        .then(function () { return delegates.clipboard.read() })
        .then(function (text) { safeCall(p.success, { data: String(text == null ? '' : text) }) })
        .catch(function (e) { safeCall(p.fail, { errMsg: 'getClipboardData:fail ' + ((e && e.message) || String(e)) }) })
      return
    }

    const nav = globalThis.navigator
    if (nav && nav.clipboard && typeof nav.clipboard.readText === 'function') {
      Promise.resolve(nav.clipboard.readText())
        .then(function (text) { safeCall(p.success, { data: String(text == null ? '' : text) }) })
        .catch(function (e) {
          // 最常见的原因是没给剪贴板权限 / 不是用户手势触发的
          safeCall(p.fail, { errMsg: 'getClipboardData:fail ' + ((e && e.message) || '没有剪贴板权限') })
        })
      return
    }

    later(function () { safeCall(p.fail, { errMsg: 'getClipboardData:fail 当前环境不支持读剪贴板' }) })
  }

  function wxSetClipboardData(opt) {
    const p = opt || {}
    const text = String(p.data == null ? '' : p.data)
    const nav = globalThis.navigator
    if (delegates.clipboard && typeof delegates.clipboard.write === 'function') {
      Promise.resolve()
        .then(function () { return delegates.clipboard.write(text) })
        .then(function () { safeCall(p.success, { errMsg: 'setClipboardData:ok' }) })
        .catch(function (e) { safeCall(p.fail, { errMsg: 'setClipboardData:fail ' + ((e && e.message) || String(e)) }) })
      return
    }
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      Promise.resolve(nav.clipboard.writeText(text))
        .then(function () { safeCall(p.success, { errMsg: 'setClipboardData:ok' }) })
        .catch(function (e) { safeCall(p.fail, { errMsg: 'setClipboardData:fail ' + ((e && e.message) || String(e)) }) })
      return
    }
    later(function () { safeCall(p.fail, { errMsg: 'setClipboardData:fail 当前环境不支持写剪贴板' }) })
  }

  // ==========================================================================
  // 主题与外观
  // ==========================================================================

  function systemTheme() {
    if (delegates.theme && typeof delegates.theme.systemTheme === 'function') {
      try {
        const t = delegates.theme.systemTheme()
        return t === 'dark' ? 'dark' : 'light'
      } catch (e) { /* 落到下面的检测 */ }
    }
    if (systemThemeCache) return systemThemeCache
    if (typeof globalThis.matchMedia === 'function') {
      try {
        return globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
      } catch (e) { /* 忽略 */ }
    }
    // 拿不到就**回落浅色**，不猜深色 —— 猜错的话用户在明亮环境里会突然看到一块黑屏
    // （utils/theme.js 里对系统主题的回落策略是同一句话）。
    return 'light'
  }

  function detectPlatform() {
    if (isNativePlatform()) {
      try {
        const cap = globalThis.Capacitor
        const p = (cap.getPlatform && cap.getPlatform()) || ''
        if (p === 'ios') return 'ios'
        if (p === 'android') return 'android'
      } catch (e) { /* 忽略 */ }
      return 'native'
    }
    if (typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent || '')) return 'ios'
    if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '')) return 'android'
    return hasDocument() ? 'web' : 'node'
  }

  function syncMediaQuery() {
    if (mediaQuery || typeof globalThis.matchMedia !== 'function') return
    try {
      mediaQuery = globalThis.matchMedia('(prefers-color-scheme: dark)')
      const onChange = function (e) {
        const next = e && e.matches ? 'dark' : 'light'
        systemThemeCache = next
        emitThemeChange(next)
      }
      if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', onChange)
      else if (typeof mediaQuery.addListener === 'function') mediaQuery.addListener(onChange)
    } catch (e) { /* 忽略 */ }
  }

  function emitThemeChange(theme) {
    const payload = { theme: theme === 'dark' ? 'dark' : 'light' }
    themeListeners.slice().forEach(function (fn) { safeCall(fn, payload) })
  }

  function setMetaThemeColor(color) {
    if (!hasDocument()) return
    try {
      let meta = document.querySelector('meta[name="theme-color"]')
      if (!meta) {
        meta = document.createElement('meta')
        meta.setAttribute('name', 'theme-color')
        document.head.appendChild(meta)
      }
      meta.setAttribute('content', color)
    } catch (e) { /* 忽略 */ }
  }

  function applyStatusBar(isDark, color) {
    if (!isNativePlatform()) return
    Promise.resolve()
      .then(function () { return import('@capacitor/status-bar') })
      .then(function (mod) {
        const StatusBar = mod.StatusBar
        if (!StatusBar) return
        if (color && typeof StatusBar.setBackgroundColor === 'function') {
          return Promise.resolve(StatusBar.setBackgroundColor({ color: color }))
        }
        if (typeof StatusBar.setStyle === 'function') {
          return Promise.resolve(StatusBar.setStyle({ style: isDark ? 'DARK' : 'LIGHT' }))
        }
      })
      .catch(function (e) { console.warn('[wx-bridge] status-bar 同步失败：', e) })
  }

  const wxTheme = {
    getAppBaseInfo: function () {
      return {
        theme: systemTheme(),
        platform: detectPlatform(),
        SDKVersion: '3.0.0',
        language: (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN',
        version: '2.0.0'
      }
    },

    getSystemInfoSync: function () {
      const info = {
        theme: systemTheme(),
        platform: detectPlatform(),
        language: (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN',
        version: '2.0.0',
        SDKVersion: '3.0.0',
        pixelRatio: 1,
        windowWidth: 375,
        windowHeight: 667,
        screenWidth: 375,
        screenHeight: 667,
        statusBarHeight: 0,
        safeArea: null
      }
      if (typeof window !== 'undefined' && window) {
        info.pixelRatio = window.devicePixelRatio || 1
        info.windowWidth = window.innerWidth || 375
        info.windowHeight = window.innerHeight || 667
        info.screenWidth = (window.screen && window.screen.width) || info.windowWidth
        info.screenHeight = (window.screen && window.screen.height) || info.windowHeight
        // 顶部安全区：刘海屏 / 灵动岛。app.wxss 里所有 padding-top 靠它。
        info.statusBarHeight = 0
        try {
          const probe = document.createElement('div')
          probe.style.cssText = 'position:fixed;top:env(safe-area-inset-top);height:0;width:0;visibility:hidden'
          document.body.appendChild(probe)
          info.statusBarHeight = probe.getBoundingClientRect().top || 0
          probe.remove()
        } catch (e) { /* 忽略 */ }
        info.safeArea = {
          top: info.statusBarHeight,
          bottom: info.windowHeight,
          left: 0,
          right: info.windowWidth,
          width: info.windowWidth,
          height: info.windowHeight - info.statusBarHeight
        }
      }
      return info
    },

    getSystemInfo: function (opt) {
      const p = opt || {}
      later(function () { safeCall(p.success, wxTheme.getSystemInfoSync(p)) })
    },

    /**
     * 订阅系统深浅色变化。`utils/theme.js` 在启动和每次回到前台时都会调，
     * **重复调用不能重复订阅** —— 那边自己有个 registered 标记，
     * 这里也再做一次去重，双保险。
     */
    onThemeChange: function (listener) {
      if (typeof listener === 'function' && themeListeners.indexOf(listener) < 0) {
        themeListeners.push(listener)
      }
      syncMediaQuery()
    },

    offThemeChange: function (listener) {
      const i = themeListeners.indexOf(listener)
      if (i >= 0) themeListeners.splice(i, 1)
    },

    setNavigationBarColor: function (opt) {
      const p = opt || {}
      const bg = p.backgroundColor || '#FFFFFF'
      setMetaThemeColor(bg)
      if (hasDocument()) {
        try {
          document.documentElement.style.setProperty('--xq-native-bar', bg)
          document.documentElement.style.setProperty('--xq-native-bar-fg', p.frontColor || '#000000')
        } catch (e) { /* 忽略 */ }
      }
      // frontColor 只有 '#ffffff' / '#000000' 两个合法值（wx 的约定）
      applyStatusBar(String(p.frontColor || '').toLowerCase() === '#ffffff', bg)
    },

    setBackgroundColor: function (opt) {
      const p = opt || {}
      const bg = p.backgroundColor || p.backgroundColorTop || '#F5F7FB'
      if (hasDocument()) {
        try {
          document.documentElement.style.setProperty('--xq-native-bg', bg)
          document.body.style.backgroundColor = bg
        } catch (e) { /* 忽略 */ }
      }
      setMetaThemeColor(bg)
    },

    setTabBarStyle: function (opt) {
      const p = opt || {}
      const bg = p.backgroundColor || '#FFFFFF'
      setMetaThemeColor(bg)
      if (hasDocument()) {
        try {
          const root = document.documentElement
          if (p.color) root.style.setProperty('--xq-tab-color', p.color)
          if (p.selectedColor) root.style.setProperty('--xq-tab-selected', p.selectedColor)
          root.style.setProperty('--xq-native-bar', bg)
        } catch (e) { /* 忽略 */ }
      }
      applyStatusBar(/^#0/i.test(bg) || bg === '#000000', bg)
    },

    setNavigationBarTitle: function (opt) {
      const p = opt || {}
      if (p.title && hasDocument()) {
        try { document.title = String(p.title) } catch (e) { /* 忽略 */ }
      }
      safeCall(p.success, { errMsg: 'setNavigationBarTitle:ok' })
    }
  }

  // ==========================================================================
  // 交互与路由（可注册 delegate，未注册时有安全默认）
  // ==========================================================================
  //
  // "安全默认"的含义是：**宁可不做，也不做危险的事**。
  // 比如 showModal 的默认实现回 `{ confirm: false, cancel: true }` ——
  // 设置页的"清空账本"看到 confirm=false 就不会动手。
  // 反过来默认 confirm=true 会在没有 UI 的环境里把用户数据删掉。

  function uiLayer() {
    if (!hasDocument()) return null
    let layer = document.getElementById('xq-ui-layer')
    if (!layer) {
      layer = document.createElement('div')
      layer.id = 'xq-ui-layer'
      layer.setAttribute('data-xq-ui', '1')
      document.body.appendChild(layer)
    }
    return layer
  }

  function defaultToast(p) {
    const title = String(p.title == null ? '' : p.title)
    if (!hasDocument()) {
      console.info('[wx.toast] ' + title)
      safeCall(p.success, { errMsg: 'showToast:ok' })
      return
    }
    const layer = uiLayer()
    const el = document.createElement('div')
    el.className = 'xq-toast'
    el.textContent = title
    layer.appendChild(el)
    const duration = Number(p.duration) >= 0 ? Number(p.duration) : 1500
    setTimeout(function () { try { el.remove() } catch (e) { /* 忽略 */ } }, duration)
    safeCall(p.success, { errMsg: 'showToast:ok' })
  }

  function defaultModal(p) {
    const title = String(p.title == null ? '' : p.title)
    const content = String(p.content == null ? '' : p.content)
    if (!hasDocument()) {
      console.info('[wx.modal] ' + title + ' / ' + content)
      safeCall(p.success, { confirm: false, cancel: true, errMsg: 'showModal:ok' })
      return
    }
    const layer = uiLayer()
    const mask = document.createElement('div')
    mask.className = 'xq-modal-mask'
    const showCancel = p.showCancel !== false
    mask.innerHTML =
      '<div class="xq-modal" role="dialog" aria-modal="true">' +
      '<div class="xq-modal-title"></div>' +
      '<div class="xq-modal-body"></div>' +
      '<div class="xq-modal-actions">' +
      (showCancel ? '<button type="button" class="xq-modal-btn" data-act="cancel"></button>' : '') +
      '<button type="button" class="xq-modal-btn xq-modal-primary" data-act="confirm"></button>' +
      '</div></div>'
    mask.querySelector('.xq-modal-title').textContent = title
    mask.querySelector('.xq-modal-body').textContent = content
    const btnCancel = mask.querySelector('[data-act="cancel"]')
    if (btnCancel) btnCancel.textContent = p.cancelText || '取消'
    mask.querySelector('[data-act="confirm"]').textContent = p.confirmText || '确定'
    layer.appendChild(mask)

    function close(confirm) {
      try { mask.remove() } catch (e) { /* 忽略 */ }
      safeCall(p.success, { confirm: confirm, cancel: !confirm, errMsg: 'showModal:ok' })
    }
    mask.addEventListener('click', function (e) {
      const act = e.target && e.target.getAttribute && e.target.getAttribute('data-act')
      if (act === 'confirm') close(true)
      else if (act === 'cancel') close(false)
      else if (e.target === mask && showCancel) close(false)
    })
  }

  function defaultActionSheet(p) {
    const items = Array.isArray(p.itemList) ? p.itemList : []
    if (!hasDocument()) {
      safeCall(p.fail, { errMsg: 'showActionSheet:fail cancel' })
      return
    }
    const layer = uiLayer()
    const mask = document.createElement('div')
    mask.className = 'xq-modal-mask xq-sheet-mask'
    const box = document.createElement('div')
    box.className = 'xq-action-sheet'
    items.forEach(function (label, index) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'xq-action-item'
      b.textContent = String(label)
      b.addEventListener('click', function () {
        try { mask.remove() } catch (e) { /* 忽略 */ }
        safeCall(p.success, { tapIndex: index })
      })
      box.appendChild(b)
    })
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'xq-action-item xq-action-cancel'
    cancel.textContent = '取消'
    cancel.addEventListener('click', function () {
      try { mask.remove() } catch (e) { /* 忽略 */ }
      safeCall(p.fail, { errMsg: 'showActionSheet:fail cancel' })
    })
    box.appendChild(cancel)
    mask.appendChild(box)
    mask.addEventListener('click', function (e) {
      if (e.target !== mask) return
      try { mask.remove() } catch (e2) { /* 忽略 */ }
      safeCall(p.fail, { errMsg: 'showActionSheet:fail cancel' })
    })
    layer.appendChild(mask)
  }

  const wxUi = {
    showToast: function (opt) {
      const p = opt || {}
      if (delegates.ui && typeof delegates.ui.toast === 'function') return delegates.ui.toast(p)
      defaultToast(p)
    },
    showModal: function (opt) {
      const p = opt || {}
      if (delegates.ui && typeof delegates.ui.modal === 'function') return delegates.ui.modal(p)
      defaultModal(p)
    },
    showActionSheet: function (opt) {
      const p = opt || {}
      if (delegates.ui && typeof delegates.ui.actionSheet === 'function') return delegates.ui.actionSheet(p)
      defaultActionSheet(p)
    },
    hideToast: function (opt) { safeCall((opt || {}).success, { errMsg: 'hideToast:ok' }) },
    hideLoading: function (opt) { safeCall((opt || {}).success, { errMsg: 'hideLoading:ok' }) },
    showLoading: function (opt) {
      const p = opt || {}
      if (delegates.ui && typeof delegates.ui.toast === 'function') return delegates.ui.toast(Object.assign({}, p, { title: p.title || '加载中' }))
      defaultToast(Object.assign({}, p, { title: p.title || '加载中', duration: 800 }))
    }
  }

  const wxRouter = {
    switchTab: function (opt) {
      const p = opt || {}
      if (delegates.router && typeof delegates.router.switchTab === 'function') return delegates.router.switchTab(p)
      // 未注册路由时的默认：只记录，不跳转，但**仍然回调 success**，
      // 否则页面里的 `wx.switchTab({...})` 后面紧跟的清理逻辑会永远不跑。
      console.info('[wx.switchTab] ' + (p.url || ''))
      safeCall(p.success, { errMsg: 'switchTab:ok' })
    },
    navigateTo: function (opt) {
      const p = opt || {}
      if (delegates.router && typeof delegates.router.navigateTo === 'function') return delegates.router.navigateTo(p)
      console.info('[wx.navigateTo] ' + (p.url || ''))
      safeCall(p.success, { errMsg: 'navigateTo:ok' })
    },
    navigateBack: function (opt) {
      const p = opt || {}
      if (delegates.router && typeof delegates.router.navigateBack === 'function') return delegates.router.navigateBack(p)
      safeCall(p.success, { errMsg: 'navigateBack:ok' })
    },
    redirectTo: function (opt) {
      const p = opt || {}
      if (delegates.router && typeof delegates.router.redirectTo === 'function') return delegates.router.redirectTo(p)
      console.info('[wx.redirectTo] ' + (p.url || ''))
      safeCall(p.success, { errMsg: 'redirectTo:ok' })
    },
    reLaunch: function (opt) {
      const p = opt || {}
      if (delegates.router && typeof delegates.router.reLaunch === 'function') return delegates.router.reLaunch(p)
      console.info('[wx.reLaunch] ' + (p.url || ''))
      safeCall(p.success, { errMsg: 'reLaunch:ok' })
    }
  }

  // ==========================================================================
  // 组装
  // ==========================================================================

  const wx = Object.assign(
    {},
    wxStorage,
    wxTheme,
    wxUi,
    wxRouter,
    {
      request: wxRequest,

      env: { USER_DATA_PATH: USER_DATA_PATH },

      getFileSystemManager: getFileSystemManager,
      chooseMessageFile: wxChooseMessageFile,
      shareFileMessage: wxShareFileMessage,

      getClipboardData: wxGetClipboardData,
      setClipboardData: wxSetClipboardData,

      // 一些页面里顺手用到的、无副作用的小 API
      canIUse: function (name) { return typeof wx[name] === 'function' },
      nextTick: function (fn) { later(fn) },

      // 主题相关的读取（utils/theme.js 会用）
      onThemeChange: wxTheme.onThemeChange,
      offThemeChange: wxTheme.offThemeChange
    }
  )

  // 不允许页面/工具改掉这些核心引用（真机上的 wx 也是只读的）。
  // 只冻结 env：它是个"配置常量"，被改掉会让 transfer.js 把文件写到意想不到的位置。
  Object.freeze(wx.env)

  // lazyApp 的声明放在 getApp 之前：虽然函数体要到调用时才执行、
  // let 的 TDZ 在这里也够用，但"先用后声明"读起来太容易误判成 bug。
  let lazyApp = null

  function getApp() {
    if (appInstance) return appInstance
    // 还没 attachApp（例如某个模块在 bootstrap 之前就读 getApp）：
    // 给一个**惰性**的壳，等真正的 app 挂上来之后所有读取都会指向它。
    if (!lazyApp) {
      lazyApp = {
        globalData: {
          integrity: null,
          pendingImport: null,
          bootProblems: [],
          listJumpMonth: ''
        },
        recheck: function () {
          if (appInstance && typeof appInstance.recheck === 'function') return appInstance.recheck()
          return lazyApp.globalData
        }
      }
    }
    return lazyApp
  }

  const bridge = {
    wx: wx,
    getApp: getApp,
    isNativePlatform: isNativePlatform,
    platform: detectPlatform,
    /** bootstrap 完成后把真正的应用实例挂上来 */
    attachApp: function (app) { appInstance = app },
    /** 主题/路由/UI 委托可以在运行时替换（UI 迁移时用） */
    setDelegates: function (patch) {
      Object.keys(patch || {}).forEach(function (k) {
        delegates[k] = patch[k]
      })
    },
    delegates: delegates,
    /** 诊断：虚拟 FS 里现在有哪些文件 */
    listVirtualFiles: function () { return Array.from(vfs.keys()) },
    /** 诊断/自检用：清空内存虚拟 FS */
    clearVirtualFiles: function () { vfs.clear() }
  }

  target.wx = wx
  target.getApp = getApp
  // `getCurrentPages` 在小程序里是运行时注入的全局；utils/theme.js 会探测它。
  // 浏览器里没有"页面栈"的概念，给一个永远空栈的实现，让那些探测走安全分支。
  if (typeof target.getCurrentPages !== 'function') target.getCurrentPages = function () { return [] }

  current = bridge
  return bridge
}

/** 当前生效的桥（没装过则返回 null） */
export function getWxBridge() {
  return current
}

/**
 * 浏览器入口调用：装好桥，并把 `wx` / `getApp` 挂到 globalThis 上。
 * 幂等 —— 重复调用会复用同一个桥（热更新时不会把委托丢掉）。
 */
export function ensureWxBridge(options) {
  if (current) return current
  return installWxBridge(options)
}

// 浏览器里 import 到本模块就自动挂载（小程序里不会走到这里：那边有真 wx）。
// Node 自检不会触发（没有 window/document），必须显式调 installWxBridge。
if (typeof window !== 'undefined' && typeof globalThis.wx === 'undefined') {
  try {
    ensureWxBridge()
  } catch (e) {
    console.error('[wx-bridge] 自动挂载失败，请显式调用 installWxBridge()', e)
  }
}

export default { installWxBridge, ensureWxBridge, getWxBridge }
