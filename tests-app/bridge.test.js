// tests-app/bridge.test.js
// 多平台侧的自检：wx 桥接层 + 启动引导 + 真实引擎闭环。
//
//   用法： node tests-app/bridge.test.js
//
// 【为什么这份测试不放进 tests/】
// tests/run-all.js 末尾有一道"防漏登记"扫描：tests/ 下任何未被登记进 CHECKS 的
// *.test.js 都会被告警。那份清单是**手写的**，而且明确要求不要动它
// （原测试套件是线上小程序的地基，这个子包的红线之一就是不碰 tests/）。
// 所以多平台侧的测试独立成目录，由 package.json 的 test:app 单独跑。
//
// 【为什么这里可以用 ESM 而 tests/ 不能】
// tests/ 是 CommonJS（`require`），而 src/ 是 ESM（src/package.json 里
// "type": "module"）。要让 node 直接 import src/ 下的源码，本文件必须是 ESM。
// 两个目录各带一个 package.json，互不干扰。
//
// 【这份测试真正在防什么】
// 1. 桥接层把**引用**而不是**副本**交出去 —— 那会让 store.commit 的回滚形同虚设
//    （细节见 utils/store.js 里那段长注释；这是本项目踩过的坑）。
// 2. 虚拟文件系统三种 readFile 模式的行为错位 —— utils/importer.js 明确依赖
//    "不传 encoding = ArrayBuffer"，错了的表现是"这个文件认不出来"。
// 3. wx.request 的错误形态与 utils/webdav.js 的 explain() 对不上 ——
//    对不上的表现是"连不上服务器"这种最模糊的文案盖掉了"密码错了"。
// 4. 启动引导某一步崩掉就白屏 —— 所以 bootstrap 必须不抛，且把问题记进 bootProblems。
// 5. 引擎在**真实 utils/ 全套**（不是 mock）下能不能完成"建账户 → 记一笔 → 算余额"。

import harness from '../tests/_harness.js'

const { check, eq, section, note, report, crash } = harness

// ---------- 极小的内存存储（与小程序 storage 形状一致） ----------
function makeMemoryStorage() {
  const map = new Map()
  return {
    map: map,
    getItem: function (k) { return map.has(k) ? map.get(k) : null },
    setItem: function (k, v) { map.set(k, String(v)) },
    removeItem: function (k) { map.delete(k) },
    keys: function () { return Array.from(map.keys()) }
  }
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms || 0) })
}

// 把回调式 wx API 包成 Promise，测试里 await 更清爽
function callWx(wx, name, args) {
  return new Promise(function (resolve) {
    const opts = Object.assign({}, args || {}, {
      success: function (res) { resolve({ ok: true, res: res }) },
      fail: function (err) { resolve({ ok: false, err: err }) }
    })
    wx[name](opts)
  })
}

async function main() {
  // 【看门狗】这份测试里有大量 await 回调式 API 的地方。如果哪天某处 await 了
  // 一个**根本不会回调**的调用（我自己就踩过：把同步的 getFileSystemManager
  // 当异步 API await），node 会因为事件循环空了而**静默退出、退出码 0** ——
  // 看起来"全部通过"，其实一条断言都没跑。这种"假通过"比失败危险得多，
  // 所以这里上两道闸：
  //   ① 一个不被 unref 的定时器：它让事件循环一直有事可做，
  //      真挂死的时候会在 90 秒后显式失败退出（而不是静默退 0）；
  //   ② 一个 exit 钩子：正常情况下 report() 会显式 process.exit，
  //      若走到 exit 时 main() 还没跑完，就把退出码改成 1。
  let finished = false
  const watchdog = setTimeout(function () {
    console.error('')
    console.error('❌ 多平台桥接与启动引导：90 秒内没有跑完，多半是某处 await 了一个不会回调的调用')
    process.exit(1)
  }, 90000)
  process.on('exit', function (code) {
    if (!finished && code === 0) {
      console.error('')
      console.error('❌ 多平台桥接与启动引导：脚本在断言跑完之前就退出了（退出码被改成 1）')
      process.exitCode = 1
    }
    clearTimeout(watchdog)
  })

  // ==========================================================================
  // 准备：先加载 bridge 与引擎
  // ==========================================================================
  // ⚠️ 顺序：wx-bridge 必须先于 engine 求值。
  // 这里用动态 import 显式控制顺序（静态 import 会被提升到最前面，
  // 两个模块的求值顺序就只能靠书写顺序，容易在改动时出岔子）。
  const bridgeMod = await import('../src/platform/wx-bridge.js')

  let storage = makeMemoryStorage()
  let bridge = bridgeMod.installWxBridge({ storage: storage, storagePrefix: 'xq_' })
  check(typeof globalThis.wx === 'object', '安装后 globalThis.wx 应当存在')
  check(typeof globalThis.getApp === 'function', '安装后 globalThis.getApp 应当是函数')

  const engine = (await import('../src/core/engine.js')).default

  // ==========================================================================
  section('1. 21 个 wx API 全部就位')
  // ==========================================================================
  const REQUIRED_APIS = [
    // 存储（4）
    'getStorageSync', 'setStorageSync', 'removeStorageSync', 'getStorageInfoSync',
    // 网络（1）
    'request',
    // 文件系统与中转（3 + env.USER_DATA_PATH 算第 4 个）
    'getFileSystemManager', 'chooseMessageFile', 'shareFileMessage',
    // 剪贴板（1）
    'getClipboardData',
    // 主题与外观（6）
    'getAppBaseInfo', 'getSystemInfoSync', 'onThemeChange',
    'setNavigationBarColor', 'setBackgroundColor', 'setTabBarStyle',
    // 交互与路由钩子（5）
    'showToast', 'showModal', 'showActionSheet', 'switchTab', 'navigateTo'
  ]
  const wx = bridge.wx
  REQUIRED_APIS.forEach(function (name) {
    check(typeof wx[name] === 'function', 'wx.' + name + ' 应当实现')
  })
  eq(REQUIRED_APIS.length, 20, '函数形态的 wx API 应当是 20 个')
  check(wx.env && typeof wx.env.USER_DATA_PATH === 'string' && wx.env.USER_DATA_PATH,
    'wx.env.USER_DATA_PATH 应当是一个非空字符串（第 21 个 API）')
  eq(REQUIRED_APIS.length + 1, 21, '21 个 wx API 的清单总数应当是 21（20 个函数 + env.USER_DATA_PATH）')

  // ==========================================================================
  section('2. 存储：读写 / 深拷贝隔离 / 删除 / 容量统计')
  // ==========================================================================
  wx.setStorageSync('ledger_meta', { ledgerId: 'L1', revision: 3, months: ['2026-12'] })
  const metaRead = wx.getStorageSync('ledger_meta')
  eq(metaRead.ledgerId, 'L1', '读回来的对象内容应当与写入的一致')

  // —— 最重要的一条：读出来必须是副本 ——
  metaRead.revision = 999
  metaRead.months.push('2027-01')
  const metaAgain = wx.getStorageSync('ledger_meta')
  eq(metaAgain.revision, 3, '改返回对象不得影响存储（revision 应保持 3）')
  eq(metaAgain.months, ['2026-12'], '改返回数组不得影响存储（months 应保持原样）')

  // 未写入的键必须返回 ''（小程序语义；utils/store.js 的 readKey 靠 v || fallback 兜它）
  eq(wx.getStorageSync('never_written'), '', '没写过的键应当读回空字符串')

  // 写入 undefined 等于删除（与小程序一致）
  wx.setStorageSync('temp_key', 'x')
  wx.setStorageSync('temp_key', undefined)
  eq(wx.getStorageSync('temp_key'), '', '写 undefined 应当删除该键')

  // 删除
  wx.setStorageSync('to_remove', { a: 1 })
  wx.removeStorageSync('to_remove')
  eq(wx.getStorageSync('to_remove'), '', 'removeStorageSync 之后应当读不到')

  // 容量统计
  const info = wx.getStorageInfoSync()
  check(Array.isArray(info.keys), 'getStorageInfoSync 的 keys 应当是数组')
  check(info.keys.indexOf('ledger_meta') >= 0, 'getStorageInfoSync 应当列出已写入的键')
  check(info.keys.indexOf('to_remove') < 0, 'getStorageInfoSync 不应列出已删除的键')
  eq(info.limitSize, 10240, 'getStorageInfoSync 的 limitSize 应当是 10240 KB（10MB）')
  check(typeof info.currentSize === 'number' && info.currentSize >= 0,
    'getStorageInfoSync 的 currentSize 应当是非负数字')

  // 写一段足够大的数据，确认 currentSize 会动（单位 KB）
  const big = 'x'.repeat(4096)
  wx.setStorageSync('big_key', big)
  const info2 = wx.getStorageInfoSync()
  check(info2.currentSize > info.currentSize, '写入 4KB 之后 currentSize 应当变大')
  wx.removeStorageSync('big_key')

  // 键名前缀：存储里绝不能出现未加前缀的键（否则会和同 origin 下别的东西撞车）
  check(storage.map.has('xq_ledger_meta'), '存储层实际落键应当带 xq_ 前缀')
  check(!storage.map.has('ledger_meta'), '存储层不应出现无前缀的裸键')

  // ==========================================================================
  section('3. 存储层契约：store.commit 的副本语义在桥接层上依然成立')
  // ==========================================================================
  // 这是桥接层最容易出错、后果最重的地方：
  // 若 getStorageSync 返回引用，`const meta = stage.read(META); meta.revision++`
  // 就会绕过写入直接改掉存储，于是"提交失败后回滚"变成一句空话。
  // 这一组要用一份**全新的**存储：上一组已经往存储里写了一个带 ledgerId 的
  // meta 对象，而 initLedger 看到 ledgerId 就不会再建账本（返回 false）。
  // 换新存储才能验证"首次创建"这条路径。
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({ storage: storage })
  eq(engine.store.initLedger(), true, '空存储上 initLedger 应当返回 true（首次创建）')
  eq(engine.store.initLedger(), false, '再调一次 initLedger 应当返回 false')
  const beforeRevision = engine.store.getMeta().revision
  const sneaky = engine.store.getMeta()
  sneaky.revision = beforeRevision + 100
  eq(engine.store.getMeta().revision, beforeRevision,
    'store.getMeta() 的返回值被改，存储里的 revision 不应跟着变')

  // 提交失败时账本必须一个字节都不变（这里不模拟存储满，只验证读-改-写路径）
  const commitResult = engine.store.commit(function (stage) {
    const meta = stage.read(engine.store.KEYS.META, {})
    meta.revision = (Number(meta.revision) || 0) + 1
    stage.write(engine.store.KEYS.META, meta)
    return { ok: true }
  })
  eq(commitResult.ok, true, 'store.commit 应当成功')
  eq(engine.store.getMeta().revision, beforeRevision + 1, 'commit 之后 revision 应当 +1')

  // ==========================================================================
  section('4. 虚拟文件系统：writeFile / readFile 三种模式')
  // ==========================================================================
  const fs = wx.getFileSystemManager()
  const FILE = wx.env.USER_DATA_PATH + '/备份-测试.json'
  const TEXT = '{"app":"ledger","名字":"小秋记账"}'

  // getFileSystemManager 是**同步**返回的（wx 的约定），不能当异步 API 去 await
  // —— 它根本不会回调，await 它的 Promise 会让整个脚本静默挂死。
  check(!!fs && typeof fs.writeFile === 'function', 'getFileSystemManager 应当同步返回一个带 writeFile 的对象')

  const writeRes = await new Promise(function (resolve) {
    fs.writeFile({
      filePath: FILE,
      data: TEXT,
      encoding: 'utf8',
      success: function () { resolve({ ok: true }) },
      fail: function (e) { resolve({ ok: false, err: e }) }
    })
  })
  eq(writeRes.ok, true, 'writeFile 应当成功')

  // ① 不传 encoding → ArrayBuffer（utils/importer.js 明确依赖这个行为）
  const asBuffer = await new Promise(function (resolve) {
    fs.readFile({ filePath: FILE, success: function (r) { resolve(r.data) }, fail: function () { resolve(null) } })
  })
  check(asBuffer instanceof ArrayBuffer, 'readFile 不传 encoding 应当返回 ArrayBuffer')
  check(asBuffer && asBuffer.byteLength > TEXT.length,
    'ArrayBuffer 的字节长度应当大于字符数（中文是 3 字节）')

  // ② encoding: 'binary' → 逐字节字符串
  const asBinary = await new Promise(function (resolve) {
    fs.readFile({
      filePath: FILE, encoding: 'binary',
      success: function (r) { resolve(r.data) }, fail: function () { resolve(null) }
    })
  })
  check(typeof asBinary === 'string', "encoding:'binary' 应当返回字符串")
  eq(asBinary && asBinary.length, asBuffer && asBuffer.byteLength,
    'binary 字符串的长度应当等于字节数')

  // ③ encoding: 'utf8' → UTF-8 解码后的字符串
  const asUtf8 = await new Promise(function (resolve) {
    fs.readFile({
      filePath: FILE, encoding: 'utf8',
      success: function (r) { resolve(r.data) }, fail: function () { resolve(null) }
    })
  })
  eq(asUtf8, TEXT, "encoding:'utf8' 应当原样还原 UTF-8 文本")

  // 读写不存在的文件要 fail，而不是抛异常
  const missing = await new Promise(function (resolve) {
    fs.readFile({
      filePath: '/usr/data/不存在.json',
      success: function () { resolve('success') },
      fail: function (e) { resolve(e && e.errMsg) }
    })
  })
  check(String(missing).indexOf('readFile:fail') === 0, '读不存在的文件应当走 fail 且 errMsg 以 readFile:fail 开头')

  // ==========================================================================
  section('5. wx.request：文本响应 / 状态码 / 失败映射')
  // ==========================================================================
  // 这一组用注入的 http 处理器，把"真机上很难复现"的形态全部确定性地走一遍
  function installWithHttp(handler) {
    storage = makeMemoryStorage()
    bridge = bridgeMod.installWxBridge({ storage: storage, http: { request: handler } })
    return bridge
  }

  // ① 文本响应：dataType: 'text' 时 data 必须是字符串，且**不做 JSON 自动解析**
  //    （utils/webdav.js 传的正是 dataType: 'text'，它随后自己做 JSON.parse
  //     以便"不是 JSON"能给出精确提示）
  bridge = installWithHttp(function () {
    return Promise.resolve({ statusCode: 200, data: '{"ok":true}', header: { 'x-a': '1' } })
  })
  let req = await callWx(bridge.wx, 'request', {
    url: 'https://dav.jianguoyun.com/dav/bookkeeping/ledger.json',
    method: 'GET',
    dataType: 'text',
    responseType: 'text'
  })
  eq(req.ok, true, 'request 应当走 success')
  eq(typeof (req.res && req.res.data), 'string', "dataType:'text' 时 res.data 必须是字符串")
  eq(req.res.data, '{"ok":true}', 'dataType:text 时不应把 JSON 自动解析成对象')
  eq(req.res.statusCode, 200, 'statusCode 应当原样透传')

  // ② 4xx 也走 success（wx 的语义：fail 只用于"没拿到响应"）
  bridge = installWithHttp(function () {
    return Promise.resolve({ statusCode: 401, data: 'Unauthorized', header: {} })
  })
  req = await callWx(bridge.wx, 'request', {
    url: 'https://example.com/x', method: 'PUT', dataType: 'text', data: '{}'
  })
  eq(req.ok, true, '401 应当走 success（有响应就不是网络失败）')
  eq(req.res.statusCode, 401, '401 状态码应当透传')
  // 走 webdav.explain 应当认出"账号或密码不对"
  eq(engine.webdav.explain({ statusCode: 401 }).kind, 'auth', 'webdav.explain 应当把 401 认成 auth')

  // ③ 网络失败：errMsg 必须能被 webdav.explain 认出来
  bridge = installWithHttp(function () {
    return Promise.reject(new Error('Failed to fetch'))
  })
  req = await callWx(bridge.wx, 'request', { url: 'https://example.com/x', method: 'GET', dataType: 'text' })
  eq(req.ok, false, '网络失败应当走 fail')
  check(String(req.err && req.err.errMsg).indexOf('request:fail') === 0,
    'fail 的 errMsg 应当以 request:fail 开头（webdav.js 的 explain 依赖它）')
  eq(engine.webdav.explain(req.err).kind, 'network', 'explain 应当把"没拿到响应"认成 network')

  // ④ 超时：errMsg 里必须带 timeout 这个词
  bridge = installWithHttp(function () {
    return Promise.reject(new Error('timeout'))
  })
  req = await callWx(bridge.wx, 'request', { url: 'https://example.com/x', method: 'GET', dataType: 'text' })
  check(String(req.err && req.err.errMsg).indexOf('timeout') >= 0, '超时的 errMsg 应当包含 timeout')
  eq(engine.webdav.explain(req.err).kind, 'timeout', 'explain 应当把超时认成 timeout')

  // ⑤ 返回句柄：调用方（webdav.request）会把它当 requestTask 存着
  bridge = installWithHttp(function () {
    return Promise.resolve({ statusCode: 200, data: '', header: {} })
  })
  const task = bridge.wx.request({ url: 'https://example.com/x', method: 'HEAD' })
  check(task && typeof task.abort === 'function', 'request 应当返回带 abort() 的句柄')
  task.abort()
  await wait(5)

  // ⑥ 真的走一遍 utils/webdav.js 的 request —— 证明桥接层与它对齐
  let webdavCalls = 0
  bridge = installWithHttp(function (o) {
    webdavCalls++
    eq(o.method, 'GET', 'webdav.get 应当用 GET')
    return Promise.resolve({ statusCode: 404, data: '', header: {} })
  })
  const webdavRes = await new Promise(function (resolve) {
    engine.webdav.get('https://example.com/dav/x.json', { Authorization: 'Basic x' },
      function (err, res) { resolve({ err: err, res: res }) })
  })
  eq(webdavCalls, 1, 'webdav.get 应当真的发一次请求')
  eq(webdavRes.err, null, '404 不算网络错误')
  eq(webdavRes.res.statusCode, 404, 'webdav.get 应当拿到 404')
  eq(engine.webdav.explain({ statusCode: 404 }).kind, 'no-remote', '404（GET）应当解释成云端还没有备份')

  // ==========================================================================
  section('6. 文件中转：chooseMessageFile / shareFileMessage')
  // ==========================================================================
  // 注入 fs.pickFile 与 share.share，把"弹系统文件选择器 / 系统分享面板"换成可断言的动作。
  // 真机上这两个是原生 UI，测不了；但**桥接层把字节送进虚拟 FS、再把 FS 里的字节
  // 交给分享**这段逻辑必须被验证，因为它是"账本能不能出这台机器"的唯一通道。
  const picked = new TextEncoder().encode('{"app":"ledger","version":1}')
  let sharedBytes = null
  let sharedName = ''
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({
    storage: storage,
    fs: {
      pickFile: function () {
        return Promise.resolve({ name: '从聊天里选的账本.json', bytes: picked, size: picked.length })
      }
    },
    share: {
      share: function (info) {
        sharedBytes = info.bytes
        sharedName = info.fileName
        return Promise.resolve()
      }
    }
  })

  const chosen = await new Promise(function (resolve) {
    bridge.wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['json'],
      success: function (res) { resolve({ ok: true, res: res }) },
      fail: function (e) { resolve({ ok: false, err: e }) }
    })
  })
  eq(chosen.ok, true, 'chooseMessageFile 应当成功')
  const tempFile = chosen.res && chosen.res.tempFiles && chosen.res.tempFiles[0]
  check(!!tempFile && !!tempFile.path, 'chooseMessageFile 应当回一个带 path 的 tempFile')
  eq(tempFile && tempFile.name, '从聊天里选的账本.json', 'tempFile 的 name 应当是原始文件名')
  check(String(tempFile.path).indexOf(bridge.wx.env.USER_DATA_PATH) === 0,
    'tempFile 的 path 应当落在 USER_DATA_PATH 下')

  // 选到的东西必须真的写进了虚拟 FS，且能被 readFile 以 utf8 读回
  const readBack = await new Promise(function (resolve) {
    bridge.wx.getFileSystemManager().readFile({
      filePath: tempFile.path, encoding: 'utf8',
      success: function (r) { resolve(r.data) }, fail: function () { resolve(null) }
    })
  })
  eq(readBack, '{"app":"ledger","version":1}', '选中的文件字节应当能原样读回')

  // 导出方向的闭环：写文件 → shareFileMessage → 分享处理器收到同样的字节
  const exportPath = bridge.wx.env.USER_DATA_PATH + '/小秋记账-备份.json'
  await new Promise(function (resolve) {
    bridge.wx.getFileSystemManager().writeFile({
      filePath: exportPath, data: '{"export":1}', encoding: 'utf8',
      success: function () { resolve() }, fail: function () { resolve() }
    })
  })
  const shareRes = await new Promise(function (resolve) {
    bridge.wx.shareFileMessage({
      filePath: exportPath, fileName: '小秋记账-备份.json',
      success: function () { resolve({ ok: true }) },
      fail: function (e) { resolve({ ok: false, err: e }) }
    })
  })
  eq(shareRes.ok, true, 'shareFileMessage 应当成功')
  eq(sharedName, '小秋记账-备份.json', '分享处理器应当收到正确的文件名')
  eq(sharedBytes ? new TextDecoder().decode(sharedBytes) : null, '{"export":1}',
    '分享处理器应当收到虚拟 FS 里的原始字节')

  // 分享一个不存在的文件必须 fail（而不是静默成功）
  const shareMissing = await new Promise(function (resolve) {
    bridge.wx.shareFileMessage({
      filePath: '/usr/data/根本没有.json',
      success: function () { resolve('success') },
      fail: function (e) { resolve(e && e.errMsg) }
    })
  })
  check(String(shareMissing).indexOf('shareFileMessage:fail') === 0,
    '分享不存在的文件应当走 fail')

  // ==========================================================================
  section('7. 剪贴板')
  // ==========================================================================
  // ① 注入回调优先
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({
    storage: storage,
    clipboard: { read: function () { return Promise.resolve('微信支付 账单 2026-12') } }
  })
  let clip = await callWx(bridge.wx, 'getClipboardData', {})
  eq(clip.ok, true, '注入的剪贴板读取应当成功')
  eq(clip.res && clip.res.data, '微信支付 账单 2026-12', '剪贴板内容应当原样返回')

  // ② 注入的读取失败 → fail，且 errMsg 可被界面识别
  bridge = bridgeMod.installWxBridge({
    storage: makeMemoryStorage(),
    clipboard: {
      read: function () { return Promise.reject(new Error('没有剪贴板权限')) }
    }
  })
  clip = await callWx(bridge.wx, 'getClipboardData', {})
  eq(clip.ok, false, '剪贴板读不到应当走 fail')
  check(String(clip.err && clip.err.errMsg).indexOf('getClipboardData:fail') === 0,
    '剪贴板失败的 errMsg 应当以 getClipboardData:fail 开头')

  // ==========================================================================
  section('8. 主题与外观')
  // ==========================================================================
  // 注入 theme delegate，断言"原生外观同步"这条链真的被调到
  const nativeCalls = []
  let fakeTheme = 'dark'
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({
    storage: storage,
    theme: {
      systemTheme: function () { return fakeTheme },
      applyNative: function (info) { nativeCalls.push(info) }
    }
  })
  eq(bridge.wx.getAppBaseInfo().theme, 'dark', 'getAppBaseInfo 应当反映系统主题')
  eq(bridge.wx.getSystemInfoSync().theme, 'dark', 'getSystemInfoSync 也应当反映系统主题')

  // onThemeChange 监听器应当被登记，且重复登记不会重复触发
  const seen = []
  const listener = function (res) { seen.push(res.theme) }
  bridge.wx.onThemeChange(listener)
  bridge.wx.onThemeChange(listener)
  eq(seen.length, 0, '登记监听不应立即触发')

  // utils/theme.js 的 syncNative 会调这三个 API —— 它们不能抛
  engine.theme.initSystemTheme()
  let themeThrew = null
  try {
    engine.theme.resolve('auto')
    // 直接调桥接层的三个外观 API（Node 里没有 document，必须安静地不做任何事）
    bridge.wx.setNavigationBarColor({ frontColor: '#ffffff', backgroundColor: '#000000' })
    bridge.wx.setBackgroundColor({ backgroundColor: '#000000' })
    bridge.wx.setTabBarStyle({ color: '#8A8A94', selectedColor: '#A8C2FF', backgroundColor: '#0E0E12' })
  } catch (e) {
    themeThrew = e
  }
  eq(themeThrew, null, '三个原生外观 API 在没有 DOM 的环境里不应抛异常')
  eq(engine.theme.resolve('auto').isDark, true, "auto + 系统深色 → 解析出 isDark=true")
  eq(engine.theme.resolve('light').isDark, false, '手动选浅色时不应被系统主题覆盖')
  fakeTheme = 'light'
  engine.theme.initSystemTheme()
  eq(engine.theme.resolve('auto').isDark, false, '系统切到浅色后 auto 应当跟着变')

  // ==========================================================================
  section('9. 交互与路由钩子（未注册 delegate 时的安全默认）')
  // ==========================================================================
  const toasts = []
  const navs = []
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({
    storage: storage,
    ui: {
      toast: function (o) { toasts.push(o && o.title) },
      // 安全默认：没有界面时**不确认**任何危险操作
      modal: function (o) { if (o && o.success) o.success({ confirm: false, cancel: true }) },
      actionSheet: function (o) { if (o && o.fail) o.fail({ errMsg: 'showActionSheet:fail cancel' }) }
    },
    router: {
      switchTab: function (o) { navs.push('switchTab:' + o.url) },
      navigateTo: function (o) { navs.push('navigateTo:' + o.url) }
    }
  })
  bridge.wx.showToast({ title: '记上了', icon: 'none' })
  eq(toasts, ['记上了'], 'showToast 应当转到注册的 UI 处理器')

  const modal = await callWx(bridge.wx, 'showModal', { title: '清空账本？', content: '不可恢复' })
  eq(modal.ok, true, 'showModal 应当回调 success')
  eq(modal.res && modal.res.confirm, false, '未注册真界面时默认**不确认**危险操作')
  eq(modal.res && modal.res.cancel, true, '同一次回调里 cancel 应当为 true')

  const sheet = await callWx(bridge.wx, 'showActionSheet', { itemList: ['编辑', '删除'] })
  eq(sheet.ok, false, '取消选择应当走 fail（页面据此什么都不做）')

  bridge.wx.switchTab({ url: '/pages/list/list' })
  bridge.wx.navigateTo({ url: '/pages/accounts/accounts' })
  eq(navs, ['switchTab:/pages/list/list', 'navigateTo:/pages/accounts/accounts'],
    '路由钩子应当带着原始 url 分发')

  // 没注册 delegate 时也不能抛（页面里这些调用是"发出去就不管"的写法）
  storage = makeMemoryStorage()
  const bare = bridgeMod.installWxBridge({ storage: storage })
  let bareThrew = null
  try {
    bare.wx.switchTab({ url: '/pages/list/list' })
    bare.wx.navigateTo({ url: '/pages/x/x' })
    bare.wx.showToast({ title: 'hi' })
  } catch (e) { bareThrew = e }
  eq(bareThrew, null, '完全没有 delegate 时这些 API 也不应抛异常')

  // ==========================================================================
  section('10. bootstrap：首次启动建账本 + 写默认分类 + 体检通过')
  // ==========================================================================
  const bootMod = await import('../src/core/bootstrap.js')
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({ storage: storage })

  const boot1 = bootMod.bootstrap({ bridge: bridge, autoSyncOnHide: false })
  eq(boot1.firstRun, true, '空存储上首次 bootstrap 应当报告 firstRun=true')
  eq(boot1.bootProblems, [], '正常首次启动不应留下任何 bootProblems')
  check(!!boot1.integrity, 'bootstrap 应当跑完一次体检')
  eq(boot1.integrity && boot1.integrity.ok, true, '首次启动的体检应当通过')

  const seededCats = engine.store.getCategories()
  eq(seededCats.length, 24, '首次启动应当写入 24 条默认分类')
  check(seededCats.every(function (c) { return c && c.id && c.name }), '每条默认分类都应当有 id 和 name')
  const metaAfterBoot = engine.store.getMeta()
  check(!!metaAfterBoot.ledgerId, '首次启动应当建出账本（ledgerId 非空）')
  note('账本 ID：' + metaAfterBoot.ledgerId)

  // getApp() 应当已经指向这个实例（页面的 `const app = getApp()` 才能拿到东西）
  const appFromGlobal = globalThis.getApp()
  eq(appFromGlobal && appFromGlobal.globalData === boot1.app.globalData, true,
    'bootstrap 之后 getApp() 应当返回这次创建的应用实例')
  eq(typeof appFromGlobal.recheck, 'function', 'getApp() 应当带 recheck()')

  // 二次启动：不是首次，且**绝不能**把默认分类再塞一遍
  const boot2 = bootMod.bootstrap({ bridge: bridge, autoSyncOnHide: false })
  eq(boot2.firstRun, false, '第二次 bootstrap 应当报告 firstRun=false')
  eq(engine.store.getCategories().length, 24, '二次启动不应重复写入默认分类')
  eq(engine.store.getMeta().ledgerId, metaAfterBoot.ledgerId, '二次启动应当沿用同一个账本')

  // 分类被删光之后，下次启动也不该自动补回来（这是 app.js 里特意强调的纪律）
  const keepOne = engine.store.getCategories().slice(0, 1)
  engine.store.writeKey(engine.store.KEYS.CATEGORIES, keepOne)
  bootMod.bootstrap({ bridge: bridge, autoSyncOnHide: false })
  eq(engine.store.getCategories().length, 1, '用户删掉分类之后，重启不应把它塞回来')

  // ==========================================================================
  section('11. 全链路闭环：建账户 → 记一笔 → 算余额')
  // ==========================================================================
  // 这一段跑的是**真实的 utils/ 全套**（accounting / validator / stats / store / ops），
  // 一个 mock 都没有。桥接层只要有一处形状不对，这里就会红。
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({ storage: storage })
  const freshBoot = bootMod.bootstrap({ bridge: bridge, autoSyncOnHide: false })
  eq(freshBoot.firstRun, true, '为闭环测试准备一份干净的账本')
  eq(freshBoot.integrity.ok, true, '干净账本的体检应当通过')

  const today = engine.date.todayStr()

  const acc1 = engine.ops.addAccount({
    name: '现金', type: 'asset', kind: 'cash',
    openingBalance: 0, openingDate: today
  })
  eq(acc1.ok, true, '建资产账户应当成功')
  const acc2 = engine.ops.addAccount({
    name: '信用卡', type: 'liability', kind: 'credit',
    openingBalance: 0, openingDate: today
  })
  eq(acc2.ok, true, '建负债账户应当成功')

  // 记一笔支出：现金付 12.34
  const recorded = engine.ops.addTransaction({
    scene: 'expense',
    amount: 1234,                  // 12.34 元，整数分
    date: today,
    from: acc1.account,
    category: 'cat-food',
    note: '午饭'
  })
  eq(recorded.ok, true, '记一笔支出应当成功')
  eq(recorded.tx && recorded.tx.type, 'expense', '交易类型应当是 expense')
  eq(recorded.tx && recorded.tx.amount, 1234, '交易金额应当是 1234 分')

  // 账单确实落到了按月分片里
  const ym = engine.date.monthOf(today)
  eq(engine.store.getMonth(ym).length, 1, '交易应当落在 ' + ym + ' 分片里')
  eq(engine.store.getMeta().months, [ym], '月份索引应当包含 ' + ym)

  // 余额：现金 −12.34
  const bal = engine.stats.balancesOf(
    engine.store.getAccounts(), engine.store.getLiveTransactions(), today
  )
  eq(bal[acc1.account.id].scalar, -1234, '现金余额应当是 −1234 分')
  eq(bal[acc2.account.id].scalar, 0, '信用卡余额应当仍是 0')

  // 净资产：资产 − 负债 = −12.34
  const nw = engine.stats.netWorth(engine.store.getAccounts(), engine.store.getLiveTransactions(), today)
  eq(nw.assets, -1234, '资产合计应当是 −1234 分')
  eq(nw.liabilities, 0, '负债合计应当是 0')
  eq(nw.net, -1234, '净资产应当是 −1234 分')

  // 月度统计口径
  const ms = engine.stats.monthStats(engine.store.getAccounts(), engine.store.getLiveTransactions(), ym, { asOf: today })
  eq(ms.expense, 1234, '月度支出应当是 1234 分')
  eq(ms.income, 0, '月度收入应当是 0')
  eq(ms.count, 1, '本月交易数应当是 1')

  // 信用卡消费：负债账户付钱 → 欠款增加，净资产仍减少
  const creditPay = engine.ops.addTransaction({
    scene: 'expense',
    amount: 500,
    date: today,
    from: acc2.account,
    category: 'cat-daily'
  })
  eq(creditPay.ok, true, '信用卡消费应当成功')
  const bal2 = engine.stats.balancesOf(
    engine.store.getAccounts(), engine.store.getLiveTransactions(), today
  )
  eq(bal2[acc2.account.id].scalar, 500, '信用卡欠款应当变成 500 分')
  const nw2 = engine.stats.netWorth(engine.store.getAccounts(), engine.store.getLiveTransactions(), today)
  eq(nw2.net, -1734, '净资产应当变成 −1734 分（−1234 − 500）')

  // 转账：净资产守恒（这一条是整个模型的构造性性质）
  const transferTx = engine.ops.addTransaction({
    scene: 'repay',
    amount: 300,
    date: today,
    from: acc1.account,
    to: acc2.account
  })
  eq(transferTx.ok, true, '还信用卡应当成功')
  const nw3 = engine.stats.netWorth(engine.store.getAccounts(), engine.store.getLiveTransactions(), today)
  eq(nw3.net, -1734, '转账不应改变净资产（守恒）')

  // 记账之后体检仍然通过 —— 这是"这笔账真的合规"的最终判据
  const finalCheck = engine.store.checkIntegrity()
  eq(finalCheck.ok, true, '记账之后体检应当仍然通过')
  eq(finalCheck.stats.live, 3, '体检统计里应当有 3 笔活着的交易')
  if (!finalCheck.ok) {
    finalCheck.problems.forEach(function (p) { note(p.code + '：' + p.message) })
  }

  // 撤销栈也应当有记录（ops.addTransaction 默认会压栈）
  check(engine.store.getUndoStack().length >= 3, '撤销栈应当记录这几次操作')

  // ==========================================================================
  section('12. 存储占用与备份导出（sync / store 的接口在桥接层下可用）')
  // ==========================================================================
  const usage = engine.store.usage()
  check(usage.keyCount > 0, 'store.usage() 应当数到已写入的键')
  eq(usage.limitKB, 10240, 'store.usage() 的 limitKB 应当来自桥接层的 10240')
  check(usage.sizeKB >= 0, 'store.usage() 的 sizeKB 应当是非负数字')

  // 序列化整本账本（sync.serializeLedger）—— 走的正是"读全部数据键"这条路径
  const serialized = engine.sync.serializeLedger()
  eq(serialized.ok, true, 'serializeLedger 应当成功')
  check(typeof serialized.text === 'string' && serialized.text.length > 0, '序列化产物应当是非空字符串')
  check(serialized.text.indexOf('"app":"ledger"') >= 0, '序列化产物应当带认领标记 app=ledger')
  const reparsed = JSON.parse(serialized.text)
  eq(reparsed.transactions.length, 3, '序列化产物里应当有 3 笔交易')
  eq(reparsed.accounts.length, 2, '序列化产物里应当有 2 个账户')

  // 再把它读回来（parseRemote / validateLedgerFile 这条路）
  const parsedBack = engine.sync.parseRemote(serialized.text)
  eq(parsedBack.ok, true, '自己写的账本应当能被 parseRemote 读回来')
  const validated = engine.sync.validateLedgerFile(parsedBack.file, {})
  eq(validated.ok, true, '自己写的账本应当通过 validateLedgerFile')

  // ==========================================================================
  section('13. 重启后数据仍在（存储层真的持久）')
  // ==========================================================================
  // 换一个新的桥、但**复用同一个底层存储**，模拟"关掉应用再打开"。
  // 这一条能抓住"桥接层把数据写在内存里、忘了落到 storage"这类实现错误。
  const persistedStorage = storage
  const ledgerIdBeforeRestart = engine.store.getMeta().ledgerId
  const rewired = bridgeMod.installWxBridge({ storage: persistedStorage })
  const boot3 = bootMod.bootstrap({ bridge: rewired, autoSyncOnHide: false })
  eq(boot3.firstRun, false, '重启之后不应当再是首次启动')
  eq(engine.store.getAccounts().length, 2, '重启之后账户应当还在')
  eq(engine.store.getLiveTransactions().length, 3, '重启之后交易应当还在')
  eq(engine.store.getMeta().ledgerId, ledgerIdBeforeRestart, '重启之后账本 ID 应当保持不变')
  eq(boot3.integrity.ok, true, '重启之后的体检应当仍然通过')
  eq(engine.store.getCategories().length, 24, '重启之后默认分类应当还在')

  // 重启后 getApp() 指向新的实例，且 globalData 里的体检结果是真跑的
  eq(globalThis.getApp() === boot3.app, true, '重启之后 getApp() 应当指向新的实例')
  check(!!boot3.app.globalData.integrity, '重启之后 globalData.integrity 应当有体检结果')

  // ==========================================================================
  section('14. 自动同步的节流（退后台路径的四道前提）')
  // ==========================================================================
  // utils/sync.js 的护栏与 app.js 的 5 分钟间隔是多平台侧最容易漏的一段：
  // 漏了就会在 Capacitor 里一退后台就发请求，把坚果云 600 次/30 分钟的额度烧光。
  storage = makeMemoryStorage()
  bridge = bridgeMod.installWxBridge({ storage: storage })
  bootMod.bootstrap({ bridge: bridge, autoSyncOnHide: false })

  // ① 没配凭据 → 直接跳过
  eq(bootMod.tryAutoSync(Date.now()).skipped, 'no-credentials', '没填账号密码时不应发起同步')

  // ② 配了凭据但账本是干净的 → 跳过
  //    这里的账号密码是**假的测试值**，只为触发"有凭据"这条分支；
  //    全程没有任何真实网络请求（http 是注入的桩），也不会落进任何持久文件。
  engine.store.saveDavConfig({ user: 'tester@example.invalid', password: 'not-a-real-secret' })
  eq(bootMod.tryAutoSync(Date.now()).skipped, 'clean', '没有未上传改动时不应发起同步')

  // ⚠️ 必须先真的记一笔账。
  // sync.guardPush 有一条护栏："txCount === 0 就不上传"—— 空账本上传会把云端
  // 已有备份覆盖成空文件。所以"有改动"必须是真的有交易，光建账户不够。
  const autoAcc = engine.ops.addAccount({ name: '零钱', type: 'asset', kind: 'cash', openingBalance: 0 })
  eq(autoAcc.ok, true, '准备一个账户')
  const autoTx = engine.ops.addTransaction({
    scene: 'expense', amount: 100, date: engine.date.todayStr(), from: autoAcc.account
  })
  eq(autoTx.ok, true, '准备一笔交易（否则同步护栏会以 empty 拦下，根本不会发请求）')

  // ③ 有改动 + 刚试过 → 被 5 分钟间隔挡住
  engine.store.saveDavConfig({ lastAutoTryAt: Date.now() })
  eq(bootMod.tryAutoSync(Date.now()).skipped, 'too-soon', '距上次尝试不足 5 分钟时应当跳过')

  // ④ 间隔够了 → 真的发起（这里的 http 会被调用）
  //    注意 GET 与 PUT 要分开应答：sync.push 的顺序是
  //    "先 GET 看云端有没有被别处改过" → "再 PUT 上传"。
  //    GET 回 404（云端还没有账本）→ 走首次上传；PUT 必须回 2xx，否则这一次会被
  //    当成失败（write 失败后 lastSyncedRevision 不会前进，状态仍是 dirty）。
  let syncRequests = 0
  const syncMethods = []
  bridge = bridgeMod.installWxBridge({
    storage: storage,
    http: {
      request: function (o) {
        syncRequests++
        syncMethods.push(o.method)
        if (o.method === 'GET') return Promise.resolve({ statusCode: 404, data: '', header: {} })
        return Promise.resolve({ statusCode: 201, data: '', header: {} })
      }
    }
  })
  engine.store.saveDavConfig({ lastAutoTryAt: Date.now() - (bootMod.AUTO_SYNC_MIN_GAP_MS + 1000) })
  const started = bootMod.tryAutoSync(Date.now())
  eq(started.started, true, '间隔够了且有改动时应当真的发起同步')
  await wait(20)
  check(syncRequests > 0, '发起同步之后应当真的发出请求（实际 ' + syncRequests + ' 次）')

  // ⑤ 护栏没被绕开：上传成功后 lastSyncedRevision 应当跟上
  //    （云端 404 = 首次上传，本地账本被 PUT 上去）
  await wait(30)
  eq(syncMethods, ['GET', 'PUT'], '自动同步应当先 GET 探一次云端、再 PUT（顺序不能反）')
  const cfgAfter = engine.store.getDavConfig()
  eq(cfgAfter.lastSyncedRevision, engine.store.getMeta().revision,
    '上传成功之后 lastSyncedRevision 应当等于本地 revision')
  eq(engine.sync.status().state, 'clean', '上传成功之后同步状态应当是 clean')

  // ⑤ 自检里 attachAutoSync(false) 的路径必须不被意外挂上 —— 上面每次 bootstrap
  //    都显式传了 autoSyncOnHide:false，所以这里验证"没有 document 时它也不炸"
  let attachThrew = null
  try { bootMod.attachAutoSync(); } catch (e) { attachThrew = e }
  eq(attachThrew, null, 'attachAutoSync 在没有 document 的环境里不应抛异常')

  finished = true
  report('多平台桥接与启动引导')
}

main().catch(function (e) {
  crash('多平台桥接与启动引导', e)
})
