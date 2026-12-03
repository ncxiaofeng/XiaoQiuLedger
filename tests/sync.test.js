// tests/sync.test.js
// 同步层：序列化、校验、四道护栏、上传/下载、冲突副本、错误分类。
//
//   用法： node tests/sync.test.js
//
// 【怎么在没有网盘的机器上测同步】
// wx 桩里的 request 是**脚本化**的（tests/_wxstub.js 的 reqScript）。这里拿它搭一个
// 内存版 WebDAV 服务器：GET/PUT/DELETE 三个方法 + 401 + 404，够真到能复现
// "云端被别处改过""文件夹不存在""密码错"这些分支。
//
// ⚠️ 本文件里最要紧的三组断言：
//   ① **绝不静默覆盖** —— 护栏 4、push 的冲突分支、pull 前的冲突副本
//   ② **异常时本地一个字节都不改** —— 401/超时/坏 JSON/更高 schema
//   ③ **往返一致** —— 传出去再拉回来，账本必须逐字节相同（含墓碑）

const path = require('path')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

const stub = require('./_wxstub.js').createStub()
stub.install()

const ROOT = path.join(__dirname, '..')
const store = require(path.join(ROOT, 'utils/store.js'))
const ops = require(path.join(ROOT, 'utils/ops.js'))
const money = require(path.join(ROOT, 'utils/money.js'))
const date = require(path.join(ROOT, 'utils/date.js'))
const webdav = require(path.join(ROOT, 'utils/webdav.js'))
const sync = require(path.join(ROOT, 'utils/sync.js'))

const Y = money.centsOf

// 本机账本最初的身份。换账本那一段会把它改掉，所以在这里先记住它 ——
// 云端那份文件的 ledgerId 始终是它（换账本只改本机，不动云端）
let TRUE_LEDGER_ID = ''

// ---------- 内存版 WebDAV 服务器 ----------

const server = {
  files: {},
  auth: 'Basic ' + webdav.base64Utf8('me@example.com:app-pass-123'),
  // 置为 true 时所有请求都 401（测密码错）
  force401: false,
  // 置为 true 时 GET/PUT 都超时（测网络类错误）
  forceTimeout: false,
  requests: []
}

function installServer() {
  stub.state.reqScript = [{
    match: function () { return true },
    reply: function (opt) {
      server.requests.push({ method: opt.method, url: opt.url, hasAuth: !!(opt.header && opt.header.Authorization) })
      if (server.forceTimeout) return { fail: 'request:fail timeout' }
      if (server.force401 || !(opt.header && opt.header.Authorization === server.auth)) {
        return { statusCode: 401, data: 'unauthorized' }
      }
      const url = opt.url
      if (opt.method === 'GET') {
        if (!(url in server.files)) return { statusCode: 404, data: '' }
        return { statusCode: 200, data: server.files[url] }
      }
      if (opt.method === 'PUT') {
        server.files[url] = opt.data
        return { statusCode: 201, data: '' }
      }
      if (opt.method === 'DELETE') {
        delete server.files[url]
        return { statusCode: 204, data: '' }
      }
      return { statusCode: 405, data: '' }
    }
  }]
}

// 把一个回调式 API 包成 Promise，好让这个文件能顺着读下来
function p(fn) {
  return new Promise(function (resolve) { fn(resolve) })
}

function lastRequest(method) {
  const list = server.requests.filter(function (r) { return r.method === method })
  return list.length ? list[list.length - 1] : null
}

function requestsOf(method) {
  return server.requests.filter(function (r) { return r.method === method })
}

// ---------- 测试主体 ----------

;(async function () {
  try {
    installServer()
    store.initLedger()
    ops.seedDefaultCategories()

    const TODAY = date.todayStr()
    const r1 = ops.addAccount({ name: '现金', type: 'asset', kind: 'cash', openingBalance: Y('1000') })
    const cash = r1.account
    const r2 = ops.addAccount({ name: '信用卡', type: 'liability', kind: 'credit' })
    const credit = r2.account

    // ============================================================
    section('认证头与 URL 编码')
    // ============================================================
    {
      // 密码里可能有中文/emoji —— base64 必须按 UTF-8 编字节，不能直接按 charCode
      const b64 = webdav.base64Utf8('user:密码🔒')
      check(/^[A-Za-z0-9+/]+=*$/.test(b64), 'base64 输出合法：' + b64.slice(0, 16) + '…')
      const bytes = Buffer.from(b64, 'base64')
      eq(bytes.toString('utf8'), 'user:密码🔒', '中文与 emoji 往返正确')

      eq(webdav.basicAuth('u', 'p'), 'Basic ' + Buffer.from('u:p').toString('base64'), 'Basic 头格式正确')

      // 逐段编码：'#' 不编的话后面的内容根本不会发出去（服务器当片段截掉）
      eq(webdav.buildUrl('https://dav.example.com/dav', 'bookkeeping/ledger.json'),
        'https://dav.example.com/dav/bookkeeping/ledger.json', '普通路径拼接正确')
      eq(webdav.buildUrl('https://dav.example.com/dav/', '/a/#b c.json'),
        'https://dav.example.com/dav/a/%23b%20c.json', '井号与空格被逐段编码')
      eq(webdav.buildUrl('https://dav.example.com/dav/', '我的账/账本.json'),
        'https://dav.example.com/dav/' + encodeURIComponent('我的账') + '/' + encodeURIComponent('账本.json'),
        '中文文件夹名被编码')

      // 探针 URL 落在目标文件的同一个文件夹里
      eq(webdav.probeUrl('https://dav.example.com/dav/', 'bookkeeping/ledger.json'),
        'https://dav.example.com/dav/bookkeeping/' + webdav.PROBE_NAME, '探针放在同目录')
      eq(webdav.probeUrl('https://dav.example.com/dav/', 'ledger.json'),
        'https://dav.example.com/dav/' + webdav.PROBE_NAME, '根目录文件 → 探针也在根目录（会如实失败）')
    }

    // ============================================================
    section('序列化：账本文件的形状')
    // ============================================================
    {
      ops.addTransaction({ scene: 'expense', amount: Y('35.50'), date: TODAY, from: cash, category: '餐饮', note: '午饭' }, { today: TODAY })
      ops.addTransaction({ scene: 'income', amount: Y('8000'), date: TODAY, to: cash, category: '工资' }, { today: TODAY })
      const del = ops.addTransaction({ scene: 'expense', amount: Y('9'), date: TODAY, from: cash }, { today: TODAY })
      ops.deleteTransaction(del.tx.id, { today: TODAY })      // 留一个墓碑

      const s = sync.serializeLedger()
      check(s.ok, '序列化成功：' + (s.error || ''))
      eq(s.file.app, 'ledger', '带认领标记')
      eq(s.file.schema, 1, '带格式版本')
      check(!!s.file.ledgerId, '带账本身份')
      check(s.file.transactions.length === 3, '交易含墓碑一起带出去（3 笔）')
      eq(s.txCount, 3, 'txCount 是含墓碑的总数')

      const raw = JSON.stringify(s.file)
      check(raw.indexOf('app-pass') < 0 && raw.indexOf('davcfg') < 0, '账本文件里不含任何凭据')
    }

    // ============================================================
    section('校验：什么样的云端文件不能要')
    // ============================================================
    {
      const good = sync.buildLedgerFile()

      check(sync.parseRemote('').ok === false, '空文本被拒')
      check(sync.parseRemote('{不是 JSON').ok === false, '非法 JSON 被拒')
      check(sync.parseRemote(JSON.stringify({ hello: 'world' })).ok === true, '合法 JSON 能解析（内容由下一步判）')

      const noTag = Object.assign({}, good, { app: '' })
      check(sync.validateLedgerFile(noTag).ok === false, '缺认领标记 → 拒绝（防把别的应用的 JSON 当账本）')

      const future = Object.assign({}, good, { schema: 99 })
      const vf = sync.validateLedgerFile(future)
      check(vf.ok === false, 'schema 比本机高 → 拒绝')
      check(vf.errors[0].indexOf('升级') >= 0, '并提示去升级小程序：' + vf.errors[0])

      const other = Object.assign({}, good, { ledgerId: 'ledger-someone-else' })
      const vo = sync.validateLedgerFile(other)
      check(vo.ok === false && vo.otherLedger === true, '另一个账本 → 拒绝，并标记 otherLedger')
      check(sync.validateLedgerFile(other, { confirmOtherLedger: true }).ok === true, '用户明确确认后可以接受')

      // 坏交易：金额与 entries 不符
      const badTx = JSON.parse(JSON.stringify(good))
      badTx.transactions[0].entries[0].delta = -999999
      const vb = sync.validateLedgerFile(badTx)
      check(vb.ok === false, '有不合规的交易 → 拒绝：' + (vb.errors[0] || ''))

      // 墓碑不参与校验（它的字段可能来自旧版本）
      const onlyTomb = JSON.parse(JSON.stringify(good))
      onlyTomb.transactions = [{ id: 'tx-old', deleted: true, date: '2020-01-01', amount: -5, entries: [] }]
      check(sync.validateLedgerFile(onlyTomb).ok === true, '墓碑不参与字段校验')

      // 未来日期的旧备份能被接受（校验时"今天"按 9999-12-31 算）
      const oldBackup = JSON.parse(JSON.stringify(good))
      oldBackup.transactions = [{
        id: 'tx-x', type: 'expense', date: '2099-01-01', amount: 100,
        entries: [{ accountId: cash.id, delta: -100 }], preset: 'expense', category: '', note: ''
      }]
      check(sync.validateLedgerFile(oldBackup).ok === true, '日期在"现在"之后但在 9999 之前 → 能恢复')
    }

    // ============================================================
    section('护栏')
    // ============================================================
    {
      // ① 内容没变：本机 revision 与上次同步的一致
      store.saveDavConfig({ user: 'me@example.com', password: 'app-pass-123' })
      const meta = store.getMeta()
      store.saveDavConfig({ lastSyncedRevision: meta.revision })

      let g = sync.guardPush({})
      check(g.ok === false && g.kind === 'unchanged', '① 没有新改动 → 不传（自动同步）')
      check(sync.guardPush({ manual: true }).ok === true, '　手动同步不受护栏①限制')

      // ② 空账本：把交易分片全清掉（护栏看的是交易数）
      const meta0 = store.getMeta()
      const shards = {}
      meta0.months.forEach(function (ym) { shards[ym] = store.getMonth(ym) })
      meta0.months.forEach(function (ym) { store.writeKey(store.txKey(ym), []) })
      server.requests = []
      let r = await p(function (done) { sync.push({ manual: true }, done) })
      check(r.ok === false && r.kind === 'empty', '② 一笔账都没有 → 拒绝上传：' + r.message)
      eq(requestsOf('PUT').length, 0, '　而且连 PUT 都没发出去')
      meta0.months.forEach(function (ym) { store.writeKey(store.txKey(ym), shards[ym]) })

      // ③ 交易数骤减（先把"上次同步到的版本"设成与当前不同，免得护栏①先把它拦了）
      store.saveDavConfig({ lastSyncedTxCount: 100, lastSyncedRevision: 0 })
      g = sync.guardPush({})
      check(g.ok === false && g.kind === 'shrink', '③ 交易数只有上次的一小半 → 不自动传：' + g.message)
      check(sync.guardPush({ manual: true }).ok === true, '　手动同步不受护栏③限制')
      store.saveDavConfig({ lastSyncedTxCount: 0 })
    }

    // ============================================================
    section('首次上传（云端还没有账本）')
    // ============================================================
    {
      server.files = {}
      server.requests = []
      store.saveDavConfig({ user: 'me@example.com', password: 'app-pass-123', lastSyncedRevision: 0 })

      const r = await p(function (done) { sync.push({ manual: true }, done) })
      check(r.ok, '上传成功：' + (r.message || ''))
      check(r.revision > 0, '返回了传出去的 revision：' + r.revision)

      const cfg = store.getDavConfig()
      eq(cfg.lastSyncedRevision, r.revision, '记下了"同步到哪一版"')
      eq(cfg.lastSyncedTxCount, 2, '记下了同步时的**活着的**交易数（墓碑不算，护栏③拿它做基准）')
      TRUE_LEDGER_ID = store.getMeta().ledgerId
      check(cfg.lastSyncAt > 0, '记下了同步时间')

      const url = webdav.buildUrl(cfg.server, cfg.path)
      check(!!server.files[url], '云端真的有这个文件了')
      const sent = JSON.parse(server.files[url])
      eq(sent.ledgerId, store.getMeta().ledgerId, '上传的内容就是本机账本')
      check(lastRequest('PUT').hasAuth, 'PUT 带了认证头')

      const st = sync.status()
      eq(st.state, 'clean', '同步后状态是 clean')
    }

    // ============================================================
    section('换账本：本机有数据时要显式确认，本机为空时自动采纳')
    // ============================================================
    {
      const cfg = store.getDavConfig()
      const url = webdav.buildUrl(cfg.server, cfg.path)
      const original = server.files[url]
      const asOther = JSON.parse(original)
      asOther.ledgerId = 'ledger-别人的账本'
      server.files[url] = JSON.stringify(asOther)

      let r = await p(function (done) { sync.pull({}, done) })
      check(r.ok === false && r.kind === 'other-ledger',
        '本机有数据 + 云端是另一个账本 → 拒绝：' + r.message)

      r = await p(function (done) { sync.pull({ confirmOtherLedger: true }, done) })
      check(r.ok, '用户明确确认后可以换成它')
      eq(store.getMeta().ledgerId, 'ledger-别人的账本', '　确认之后本机的身份确实换成了它')
      // 云端文件换回来（上面那次拉取只动了本机）
      server.files[url] = original
      eq(JSON.parse(server.files[url]).ledgerId, TRUE_LEDGER_ID, '　云端那份的 ledgerId 一直没被动过')
    }

    // ============================================================
    section('往返一致：传出去再拉回来（模拟重装后恢复）')
    // ============================================================
    {
      const before = {
        accounts: JSON.stringify(store.getAccounts()),
        txs: JSON.stringify(store.getAllTransactions()),
        cats: JSON.stringify(store.getCategories()),
        meta: JSON.stringify(store.getMeta())
      }
      // 模拟"重装小程序"：本地存储清空，initLedger 会生成一个**全新的 ledgerId**
      store.resetLedger()
      store.initLedger()
      eq(store.getAllTransactions().length, 0, '　重装后本地是空的')
      check(store.getMeta().ledgerId !== TRUE_LEDGER_ID, '　而且本地是个新身份（这正是要处理的麻烦）')

      const r = await p(function (done) { sync.pull({}, done) })
      check(r.ok, '拉取成功：' + (r.message || ''))

      eq(JSON.stringify(store.getAccounts()), before.accounts, '账户逐字节一致')
      eq(JSON.stringify(store.getAllTransactions()), before.txs, '交易逐字节一致（含墓碑）')
      eq(JSON.stringify(store.getCategories()), before.cats, '分类一致')

      const metaNow = store.getMeta()
      const metaBefore = JSON.parse(before.meta)
      eq(metaNow.revision, metaBefore.revision, 'revision 一致')
      eq(metaNow.ledgerId, TRUE_LEDGER_ID, 'ledgerId 被采纳成云端那份（本机空账本 → 自动认领，不用用户确认）')
      eq(metaNow.months, metaBefore.months, '月份索引被重新算出来了，且与原来一致')
      eq(metaNow.pendingImport, null, '恢复后不存在"半途而废的导入"')

      // 墓碑没有复活
      const live = store.getLiveTransactions().length
      eq(live, 2, '活着的交易 2 笔（那笔删掉的不算）')
      eq(store.getAllTransactions().length, 3, '含墓碑共 3 笔')

      const chk = store.checkIntegrity()
      check(chk.ok, '拉回来的账本自检通过' + (chk.ok ? '' : '：' + chk.problems[0].message))
    }

    // ============================================================
    section('冲突：云端被别处改过')
    // ============================================================
    {
      const cfg = store.getDavConfig()
      const url = webdav.buildUrl(cfg.server, cfg.path)

      // 本机改一笔（revision 前进），同时把云端的 revision 顶高 = "别处改过"
      ops.addTransaction({ scene: 'expense', amount: Y('12'), date: TODAY, from: cash, note: '本机新账' }, { today: TODAY })
      const remote = JSON.parse(server.files[url])
      remote.revision = (Number(remote.revision) || 0) + 5
      remote.updatedAt = new Date().toISOString()
      server.files[url] = JSON.stringify(remote)

      server.requests = []
      const r = await p(function (done) { sync.push({ manual: true }, done) })
      check(r.ok === false && r.kind === 'conflict', '④ 检测到云端更新 → 拒绝覆盖：' + r.message)
      eq(requestsOf('PUT').length, 0, '　没有发出任何 PUT（先存副本才允许覆盖）')
      check(r.remoteRevision > r.localRevision, '　报告了双方的版本号：远端 ' + r.remoteRevision + ' / 本机 ' + r.localRevision)

      // 用户选择"用本机覆盖"：必须先存云端副本，再覆盖
      server.requests = []
      const r2 = await p(function (done) { sync.push({ manual: true, force: true }, done) })
      check(r2.ok, '确认覆盖后上传成功：' + (r2.message || ''))
      check(!!r2.conflictPath && r2.conflictPath.indexOf('conflict-') > 0, '　存了冲突副本：' + r2.conflictPath)

      const putUrls = requestsOf('PUT').map(function (x) { return x.url })
      check(putUrls.length === 2, '　恰好两次 PUT（副本 + 账本），实际 ' + putUrls.length)
      check(putUrls[0].indexOf('conflict-') > 0, '　**副本先写**（顺序反了就是静默覆盖）')
      eq(putUrls[1], url, '　然后才写账本')
      check(!!server.files[putUrls[0]], '　副本真的在云端')
      eq(JSON.parse(server.files[putUrls[0]]).revision, remote.revision, '　副本里是**云端那一版**（没被本机覆盖）')
    }

    // ============================================================
    section('拉取前的保护：本机有未上传的改动')
    // ============================================================
    {
      const cfg = store.getDavConfig()
      const url = webdav.buildUrl(cfg.server, cfg.path)

      // 制造"本机脏"：改一笔但不推
      ops.addTransaction({ scene: 'expense', amount: Y('3.30'), date: TODAY, from: cash, note: '未上传' }, { today: TODAY })
      check(sync.status().state === 'dirty', '本机处于 dirty 状态')

      // 拉取（云端比本机旧也没关系 —— 拉取是用户明确要的）
      server.requests = []
      const r = await p(function (done) { sync.pull({}, done) })
      check(r.ok, '拉取完成：' + (r.message || ''))
      check(!!r.conflictPath, '　先把本机未上传的改动存成了云端副本：' + r.conflictPath)

      const putUrls = requestsOf('PUT').map(function (x) { return x.url })
      check(putUrls.length === 1 && putUrls[0].indexOf('conflict-') > 0, '　那次 PUT 是存副本，不是覆盖云端账本')
      const copy = JSON.parse(server.files[putUrls[0]])
      const hasLocalOnly = copy.transactions.some(function (t) { return t.note === '未上传' })
      check(hasLocalOnly, '　副本里保住了本机那笔"未上传"的账')
      eq(sync.status().state, 'clean', '拉取后状态回到 clean')
    }

    // ============================================================
    section('异常：出错时本地一个字节都不改')
    // ============================================================
    {
      const before = JSON.stringify({
        accounts: store.getAccounts(),
        txs: store.getAllTransactions(),
        meta: store.getMeta()
      })

      // 401（密码错）
      server.force401 = true
      let r = await p(function (done) { sync.pull({}, done) })
      check(r.ok === false && r.kind === 'auth', '401 → 归类为账号/密码问题：' + r.title)
      check(r.message.indexOf('应用密码') >= 0, '　提示去填应用密码（不是登录密码）')
      check(r.retryable === false, '　不重试')

      // 超时
      server.force401 = false
      server.forceTimeout = true
      r = await p(function (done) { sync.pull({}, done) })
      check(r.ok === false && r.kind === 'timeout', '超时 → 归类为可重试：' + r.title)
      check(r.retryable === true, '　标成可重试')
      server.forceTimeout = false

      // 云端文件被截断成非法 JSON
      const cfg = store.getDavConfig()
      const url = webdav.buildUrl(cfg.server, cfg.path)
      const good = server.files[url]
      server.files[url] = good.slice(0, Math.floor(good.length / 2))
      r = await p(function (done) { sync.pull({}, done) })
      check(r.ok === false && r.kind === 'remote-broken', '截断的 JSON → 拒绝：' + r.message)
      check(r.message.indexOf('本机数据没有被改动') >= 0, '　明确告诉用户本机没被动过')
      server.files[url] = good

      // 出错之后本地数据必须原样
      eq(JSON.stringify({
        accounts: store.getAccounts(),
        txs: store.getAllTransactions(),
        meta: store.getMeta()
      }), before, '一串异常之后，本机账本一个字节都没变')

      // 诊断信息留下了痕迹
      const pending = sync.getPending()
      check(pending.lastError.length > 0, '设置页要显示的"上次错误"有内容：' + pending.lastError.slice(0, 30) + '…')
    }

    // ============================================================
    section('连接测试：必须真写一次')
    // ============================================================
    {
      server.requests = []
      server.files = {}
      const r = await p(function (done) { sync.testConnection(store.getDavConfig(), done) })
      check(r.ok, '连接测试通过：' + r.message)
      eq(r.hasFile, false, '云端还没有文件')
      eq(r.writable, true, '可写（探针写成功了）')

      const methods = server.requests.map(function (x) { return x.method })
      eq(methods.join(','), 'GET,PUT,DELETE', '请求序列是 GET → PUT 探针 → DELETE 探针')
      eq(Object.keys(server.files).length, 0, '探针被删干净了，没留垃圾文件')

      // 密码错
      server.force401 = true
      const r2 = await p(function (done) { sync.testConnection(store.getDavConfig(), done) })
      check(r2.ok === false && r2.kind === 'auth', '密码错时连接测试如实失败')
      server.force401 = false
    }

    // ============================================================
    section('文件中转：不依赖网盘的导出/恢复')
    // ============================================================
    {
      const transfer = require(path.join(ROOT, 'utils/transfer.js'))

      const before = {
        accounts: JSON.stringify(store.getAccounts()),
        txs: JSON.stringify(store.getAllTransactions()),
        ledgerId: store.getMeta().ledgerId
      }

      // 导出：写文件 + 调分享（桩会记录 shareLog）
      stub.state.shareLog = []
      const ex = await p(function (done) { transfer.exportToChat(done) })
      check(ex.ok, '导出成功：' + (ex.message || ''))
      eq(stub.state.shareLog.length, 1, '调用了微信的文件分享')
      const filePath = stub.state.shareLog[0].filePath
      check(!!filePath && filePath.indexOf('小秋记账-备份-') > 0, '文件名带应用名和日期：' + filePath)
      check(!!stub.state.fileStore[filePath], '文件真的写出来了')

      const written = JSON.parse(stub.state.fileStore[filePath])
      eq(written.app, 'ledger', '导出的文件带认领标记')
      eq(written.ledgerId, before.ledgerId, '导出的是本机账本')
      check(stub.state.fileStore[filePath].indexOf('app-pass') < 0, '导出文件里不含凭据')

      // 模拟换手机：本地清空
      store.resetLedger()
      store.initLedger()
      eq(store.getAllTransactions().length, 0, '　清空后本地是空的')

      // 用户取消选择
      stub.state.pickResult = null
      const cancel = await p(function (done) { transfer.importFromChat(done) })
      check(cancel.ok === false && cancel.cancelled === true, '取消选择 → 如实报告取消（不报错）')
      eq(store.getAllTransactions().length, 0, '　取消后本机没变')

      // 选到一个不是账本的文件
      stub.state.fileStore['/mock-user-data/别的.json'] = JSON.stringify({ hello: 'world' })
      stub.state.pickResult = { path: '/mock-user-data/别的.json', name: '别的.json' }
      const wrong = await p(function (done) { transfer.importFromChat(done) })
      check(wrong.ok === false && wrong.kind === 'invalid', '不是账本的文件被拒：' + wrong.message)
      eq(store.getAccounts().length, 0, '　被拒之后本机一个字节都没写')

      // 选到正确的那份
      stub.state.pickResult = { path: filePath, name: '小秋记账-备份.json' }
      const im = await p(function (done) { transfer.importFromChat(done) })
      check(im.ok, '从文件恢复成功：' + (im.message || ''))

      eq(JSON.stringify(store.getAccounts()), before.accounts, '账户逐字节一致')
      eq(JSON.stringify(store.getAllTransactions()), before.txs, '交易逐字节一致')
      eq(store.getMeta().ledgerId, before.ledgerId, 'ledgerId 采纳成文件里的那份')

      const chk = store.checkIntegrity()
      check(chk.ok, '从文件恢复的账本自检通过' + (chk.ok ? '' : '：' + chk.problems[0].message))
    }

    // ============================================================
    section('凭据')
    // ============================================================
    {
      // 凭据键不在 dataKeys 里，所以永远进不了备份/账本/导出
      const keys = store.dumpKeys()
      check(!(store.KEYS.DAVCFG in keys), '凭据不在 dumpKeys 里')
      const s = sync.serializeLedger()
      check(JSON.stringify(s.file).indexOf('app-pass-123') < 0, '凭据不在账本文件里')

      // 清除凭据：保留服务器与路径
      const c = store.clearDavCredentials()
      eq(c.user, '', '账号被清空')
      eq(c.password, '', '密码被清空')
      eq(c.path, 'bookkeeping/ledger.json', '路径保留（用户不用重新想一遍）')
      eq(sync.status().state, 'no-credentials', '清空后状态是"没配凭据"')

      const r = await p(function (done) { sync.push({ manual: true }, done) })
      check(r.ok === false && r.kind === 'no-credentials', '没有凭据时不上传')
    }

    // ============================================================
    section('设置页要显示的整块状态')
    // ============================================================
    {
      store.saveDavConfig({ user: 'me@example.com', password: 'app-pass-123' })
      const st = sync.status()
      check(['clean', 'dirty'].indexOf(st.state) >= 0, '状态是 clean 或 dirty：' + st.state)
      check(typeof st.localRevision === 'number', '带本机 revision')
      check(typeof st.txCount === 'number', '带交易数')
      check(st.lastSyncedRevision > 0, '带上次同步到的版本')
      note('状态：' + st.state + '，本机第 ' + st.localRevision + ' 版，上次同步第 ' + st.lastSyncedRevision + ' 版')

      // 冲突副本路径的形态
      const cp = sync.conflictPath(store.getDavConfig(), '2026-10-12T08-30-00')
      eq(cp, 'bookkeeping/ledger.conflict-2026-10-12T08-30-00.json', '冲突副本和账本在同一个文件夹（根目录不让放文件）')
    }

    report('同步层')
  } catch (e) {
    crash('同步层', e)
  }
})()
