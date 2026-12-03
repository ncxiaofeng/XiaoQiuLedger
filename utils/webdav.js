// utils/webdav.js
// WebDAV 传输层：把一份 JSON 文本 PUT 到用户的网盘，或者从网盘读回来。
//
// 【为什么是 WebDAV】用户自己带网盘的最省事形态 —— 坚果云/Nextcloud/群晖都支持，
// 不用申请任何开放平台、不用回调域名、不用 OAuth 审核。代价是要用户去生成一个"应用密码"。
//
// ⚠️ 四条硬约束（都实测/查文档确认过，别想当然）：
//   1. wx.request 支持 GET/PUT/DELETE/HEAD/OPTIONS，**不支持 PROPFIND/MKCOL** ——
//      所以不能列目录、不能建目录。备份固定写一个文件路径，文件夹要用户自己先建。
//   2. 域名必须在 mp 后台配进 request 合法域名（HTTPS + ICP 备案 + 证书有效），
//      否则真机/体验版/正式版一律 `request:fail url not in domain list`。
//      配不上就把下面的 WEBDAV_ENABLED 改成 false（设置页会隐藏整个「云同步」区域，只留「文件中转」）。
//   3. **不做自动重试**。坚果云免费版限流是 600 次 / 30 分钟，退避重试只会把额度烧光；
//      要不要重试交给用户点。
//   4. **坚果云的 WebDAV 根目录 /dav/ 只允许建文件夹，不允许直接放文件**（只读 GET 看不出来：
//      文件不存在和"父目录不存在"都是 404）。把「文件名」填成根目录下的 `backup.json` 时
//      PUT 必 404 ObjectNotFound。所以默认路径带一层文件夹，并且「测试连接」**必须真写一次**
//      （见 connectionTest）—— v1.3.2 之前只发 GET，于是出现"测试连接成功、一备份就 404"。
//
// 本文件不读存储、不 require storage：凭据一律由调用方传进来，方便单测。

// 域名配不上时的总开关：false = 备份页隐藏整个 WebDAV 段落，只留「文件中转」
const WEBDAV_ENABLED = true

const DEFAULT_TIMEOUT = 15000   // 2.10.0+ 支持；老基础库忽略未知字段，安全
const MAX_BODY_BYTES = 5 * 1024 * 1024   // 软护栏，见 backup.js 的 serialize

// ---------- base64 ----------
// 小程序运行时不提供 btoa / Buffer，Basic 认证头只能自己编。
// 先用 UTF-8 把字符串编成字节，再按 3 字节一组查表 —— 账号邮箱是 ASCII，
// 但密码里可能有中文/emoji，不能只按 charCodeAt 直接编。
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function utf8Bytes(str) {
  const out = []
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      out.push(c)
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      // 代理对（emoji）：合成一个码点再按 4 字节编码
      const cp = 0x10000 + ((c - 0xd800) << 10) + (str.charCodeAt(i + 1) - 0xdc00)
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
               0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
      i++
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    }
  }
  return out
}

function base64Utf8(str) {
  const bytes = utf8Bytes(String(str == null ? '' : str))
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    out += B64_CHARS.charAt(b0 >> 2)
    out += B64_CHARS.charAt(((b0 & 3) << 4) | ((b1 === undefined ? 0 : b1) >> 4))
    out += b1 === undefined ? '='
      : B64_CHARS.charAt(((b1 & 15) << 2) | ((b2 === undefined ? 0 : b2) >> 6))
    out += b2 === undefined ? '=' : B64_CHARS.charAt(b2 & 63)
  }
  return out
}

function basicAuth(user, password) {
  return 'Basic ' + base64Utf8(user + ':' + password)
}

// ---------- URL 拼接 ----------
// server 末尾补 '/'、path 逐段 encodeURIComponent。
// ⚠️ 必须自己按段编码：直接拼字符串的话，文件名里的 '#' '?' 会被服务器当成
// 片段/查询串截掉（'#' 后面的内容根本不会发出去），症状是"有些文件名存不上"。
function buildUrl(server, path) {
  let base = typeof server === 'string' ? server.trim() : ''
  if (base && base.charAt(base.length - 1) !== '/') base += '/'
  const clean = String(path == null ? '' : path).replace(/^\/+/, '')
  if (!clean) return base
  const parts = clean.split('/')
  const encoded = []
  for (let i = 0; i < parts.length; i++) encoded.push(encodeURIComponent(parts[i]))
  return base + encoded.join('/')
}

// 「测试连接」写入探针用的文件名和内容（2 字节）。
// 探针放进**目标文件的同一个文件夹**，这样它复现的是和真备份完全一样的写入条件：
// 那个文件夹存不存在、是不是坚果云的根目录、应用密码有没有写权限、网盘是不是满了。
// 名字故意取得很特定：见 connectionTest 里的撞名保护。
const PROBE_NAME = 'xiaoqiu-write-test.json'
const PROBE_BODY = '{}'

// 探针 URL = 目标路径的父目录 + 探针名。path 里没有 '/' 时父目录就是 WebDAV 根目录 ——
// 那正是坚果云上必然失败的那种填法，探针要如实复现它。
// ⚠️ 必须走 buildUrl：中文文件夹名/空格/`#` 的逐段编码都靠它，直接拼字符串会漏编。
function probeUrl(server, path) {
  const p = String(path == null ? '' : path).trim().replace(/^\/+/, '')
  const i = p.lastIndexOf('/')
  return buildUrl(server, (i >= 0 ? p.slice(0, i + 1) : '') + PROBE_NAME)
}

// ---------- 请求 ----------
// 唯一碰 wx.request 的函数。返回 requestTask，调用方想中止就 abort()
function request(opts, cb) {
  let done = false
  function finish(err, res) {
    if (done) return          // 理论上 success/fail 只会来一个，防重复回调
    done = true
    cb(err, res)
  }
  return wx.request({
    url: opts.url,
    method: opts.method,
    header: opts.header,
    data: opts.data,
    // 备份体是文本，两个都设上：dataType 管 success 里 data 的类型，
    // responseType 管底层按什么收。设成 text 才能自己 JSON.parse，
    // 这样"不是 JSON"能给出精确提示，而不是被框架吞成一句模糊的 fail
    dataType: 'text',
    responseType: 'text',
    timeout: opts.timeout || DEFAULT_TIMEOUT,
    success: function (res) { finish(null, res) },
    fail: function (err) { finish(err || { errMsg: 'request:fail' }) }
  })
}

function put(url, header, text, cb) {
  return request({ url: url, method: 'PUT', header: header, data: text }, cb)
}

function get(url, header, cb) {
  return request({ url: url, method: 'GET', header: header }, cb)
}

function del(url, header, cb) {
  return request({ url: url, method: 'DELETE', header: header }, cb)
}

// 连接测试：**GET 目标文件**（看账号密码对不对、云端有没有旧备份）→ **PUT 一个探针文件**
// → DELETE 掉。GET 不用 HEAD —— 坚果云对 HEAD 的支持没有保证，而 GET 的三种结果信息量都足：
// 200 = 通且已经有备份；404 = 通、还没备份过；401 = 密码错。
//
// ⚠️ **为什么必须真写一次**（v1.3.2 的修复核心）：只 GET 的话，「路径里的文件夹不存在」和
// 「还没备份过」**都是 404**，根本分不出来 —— 于是会出现"测试连接成功、一备份就 404"。
// 坚果云还有更阴的一条：根目录 /dav/ 只让建文件夹不让建文件，所以「文件名」填成根目录下的
// 文件时 PUT 必失败，而 GET 照样是那句"还没备份过"。用户报的就是这个。
// 探针只多花 2 个请求，且只在用户主动点「测试连接」时发生（自动备份不碰它）。
function connectionTest(server, path, header, cb) {
  const url = buildUrl(server, path)
  const probe = probeUrl(server, path)
  return get(url, header, function (err, res) {
    if (err) return cb(err, null)
    const status = res.statusCode
    if (status === 401) return cb({ statusCode: 401 }, null)
    if (status !== 200 && status !== 404) {
      return cb({ statusCode: status, errMsg: 'HTTP ' + status }, null)
    }
    const result = { reachable: true, hasFile: status === 200, writable: null }
    // ⚠️ 撞名保护：用户要是把「文件名」正好填成探针名，下面的 PUT + DELETE 会**把他的真备份
    // 覆盖掉再删掉**，而小程序没有列目录的能力、事后根本发现不了。撞上就只做只读检查。
    if (probe === url) return cb(null, result)
    const probeHeader = Object.assign({}, header, { 'Content-Type': 'application/json' })
    put(probe, probeHeader, PROBE_BODY, function (e2, r2) {
      if (e2 || !r2 || r2.statusCode >= 300) {
        return cb(e2 || { statusCode: r2.statusCode, errMsg: 'HTTP ' + r2.statusCode }, null)
      }
      result.writable = true
      // 先发起删除再回调，不等它回来：探针是 2 字节的垃圾文件，删失败最多留个残渣
      // （小程序被杀时也一样）。但"回调返回时 DELETE 已经发出"是硬要求 ——
      // 自检靠这个确定地断言请求序列。
      del(probe, probeHeader, function () {})
      cb(null, result)
    })
  })
}

// ---------- 路径诊断 ----------
// 目标路径的最后一段是不是文件名（有没有父目录）。PUT 404/409 的解释要用。
function folderOfPath(path) {
  const p = String(path == null ? '' : path).trim().replace(/^\/+/, '')
  const i = p.lastIndexOf('/')
  return { folder: i >= 0 ? p.slice(0, i) : '', rootLevel: i < 0, full: p }
}

// PUT 写不进去的两种解释。返回 null 表示"没传 path，说不清"，由调用方回退到通用文案。
// ⚠️ 为什么要点名：这两种情况的修法完全不同（一个要改路径、一个要去网盘建文件夹），
// 而它们以前共用一句"检查服务器地址有没有漏掉 /dav/"—— 地址明明是对的，用户查了半天。
function folderProblem(path) {
  const f = folderOfPath(path)
  if (!f.full) return null
  if (f.rootLevel) {
    return {
      kind: 'root-file', retryable: false, title: '网盘不能在根目录直接放文件',
      hint: '坚果云这类网盘只允许把文件放进文件夹。先在网盘里（坚果云是网页端或 App）新建一个' +
            '文件夹，比如「小秋记账」，再把上面的「文件名」改成 bookkeeping/ledger.json 再试。'
    }
  }
  return {
    kind: 'no-folder', retryable: false, title: '路径里的文件夹不存在',
    hint: '先在网盘里（坚果云是网页端或 App）新建一个叫「' + f.folder + '」的文件夹，' +
          '名字要和上面「文件名」里的这一节完全一致。' +
          '（另外确认服务器地址以 /dav/ 结尾 —— 地址写错也会长得一样。）'
  }
}

// ---------- 错误映射 ----------
// 把 statusCode / errMsg 翻译成"人话 + 能不能重试"。
// ⚠️ errMsg 的判定一律用**包含**而不是全等：iOS 和安卓的文案不一样，
// 而且微信会把英文原文拼在里面（如 "request:fail -102:net::ERR_CONNECTION_REFUSED"）。
function explain(err, ctx) {
  const context = ctx || {}
  const errMsg = (err && err.errMsg) ? String(err.errMsg) : ''
  const status = (err && typeof err.statusCode === 'number') ? err.statusCode : 0

  // 1) 没有状态码 = 请求根本没到服务器
  if (!status) {
    if (errMsg.indexOf('url not in domain list') >= 0) {
      return {
        kind: 'domain', retryable: false, title: '云备份暂时不可用',
        hint: '可以先用「文件中转」把备份发到微信里保存。',
        devHint: '在 mp.weixin.qq.com → 开发 → 开发设置 → 服务器域名里把 ' +
                 'https://dav.jianguoyun.com 加进 request 合法域名（需 ICP 备案）。'
      }
    }
    if (errMsg.indexOf('timeout') >= 0) {
      return { kind: 'timeout', retryable: true, title: '连接超时', hint: '检查网络后重试。' }
    }
    if (errMsg.indexOf('ERR_CERT') >= 0 || errMsg.indexOf('ssl hand shake') >= 0 ||
        errMsg.indexOf('ERR_SSL') >= 0) {
      return {
        kind: 'tls', retryable: false, title: '服务器证书校验失败',
        hint: '可能连了不安全的网络或代理，换个网络再试。'
      }
    }
    return {
      kind: 'network', retryable: true, title: '连不上服务器',
      hint: '检查网络后重试。' + (errMsg ? '（' + errMsg + '）' : '')
    }
  }

  // 2) 有状态码
  if (status === 401) {
    return {
      kind: 'auth', retryable: false, title: '账号或应用密码不对',
      hint: '最常见的原因是填了登录密码 —— 这里要填坚果云「应用密码」。'
    }
  }
  if (status === 403) {
    return {
      kind: 'forbidden', retryable: true, title: '服务器拒绝了这次请求',
      hint: '可能是：① 请求太频繁（免费版限 600 次/30 分钟），等几分钟再试；' +
            '② 路径里的文件夹不存在；③ 账号被临时限制。'
    }
  }
  if (status === 404) {
    if (context.method === 'PUT') {
      // 有 path 时能说清是哪一种（根目录文件 / 文件夹不存在）；没有就回退到通用文案
      return folderProblem(context.path) ||
        { kind: 'not-found', retryable: false, title: '路径不存在',
          hint: '检查服务器地址有没有漏掉 /dav/。' }
    }
    return { kind: 'no-remote', retryable: false, title: '云端还没有备份',
             hint: '先点「立即备份到云端」。' }
  }
  if (status === 405) {
    return { kind: 'method', retryable: false, title: '服务器不支持这个操作',
             hint: '服务器地址可能不是 WebDAV 端点。' }
  }
  if (status === 409) {
    // ⚠️ 409 和 404 说的是同一件事：RFC 4918 规定"父集合不存在时 PUT 必须回 409"，
    // 而坚果云回的是 404。两个码共用同一套 path 判定 —— 否则同一个毛病在两台网盘上
    // 会有两套说法，用户以为遇到的是两种问题。
    const p = folderProblem(context.path)
    return {
      kind: 'conflict', retryable: false,
      title: p ? p.title : '路径里的文件夹不存在',
      hint: p ? p.hint : '先在坚果云网页或 App 里把文件夹建好，或者把文件名改成不含文件夹的形式。'
    }
  }
  if (status === 413) {
    return { kind: 'too-large', retryable: false, title: '备份太大，服务器拒绝了',
             hint: '联系开发者。' }
  }
  if (status === 429 || status === 503) {
    return { kind: 'rate-limit', retryable: true, title: '网盘限流了',
             hint: '等 5~10 分钟再试。' }
  }
  if (status === 507) {
    return { kind: 'quota', retryable: false, title: '网盘空间不足',
             hint: '去坚果云清理一下再用。' }
  }
  if (status >= 500 && status < 600) {
    return { kind: 'server', retryable: true, title: '网盘服务端出错',
             hint: '稍后重试（HTTP ' + status + '）。' }
  }
  return { kind: 'http', retryable: true, title: '服务器返回 HTTP ' + status,
           hint: '稍后重试，或检查网盘配置。' }
}

module.exports = {
  WEBDAV_ENABLED: WEBDAV_ENABLED,
  DEFAULT_TIMEOUT: DEFAULT_TIMEOUT,
  MAX_BODY_BYTES: MAX_BODY_BYTES,
  PROBE_NAME: PROBE_NAME,
  base64Utf8: base64Utf8,
  basicAuth: basicAuth,
  buildUrl: buildUrl,
  probeUrl: probeUrl,
  request: request,
  put: put,
  get: get,
  del: del,
  connectionTest: connectionTest,
  // conflictPath（sync.js 里算冲突副本路径）要用它 —— 副本必须和账本落在
  // 同一个文件夹里，而"文件的父目录是什么"只有这里算得对（要按段处理）
  folderOfPath: folderOfPath,
  folderProblem: folderProblem,
  explain: explain
}
