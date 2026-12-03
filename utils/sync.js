// utils/sync.js
// 同步层：什么时候传、传什么、传之前检查什么。
//
// 分工（需求五.1–3）：webdav.js 只管"把一段文本 PUT/GET 出去"，
// store.js 只管本地存储，本文件把两边接起来并**守住四道护栏**。
// 本文件不直接碰 wx.request，也不直接碰 wx.*Storage*。
//
// ============================================================================
// 【为什么同步的是"整本文件"而不是"操作日志"】
// 整本 PUT 天然幂等：重传的结果是**同一个文件**，不存在重复入账的可能。
// 需求五.5 要求"网络超时不代表服务器没收到请求，重试必须防止重复入账" ——
// 整本上传用构造性的方式满足了它，不需要给每个操作设计幂等键。
// 这也正好匹配"只在一台 iPhone 上用"这个前提（需求五.7 允许单设备优先策略）。
// ============================================================================
//
// 【一个刻意的简化：dirty 不靠"标记"，靠 revision 比对】
// 规划 F.3 设计了一个 ledger_pending 标记来记录"有未上传的变更"。实现时发现：
// `meta.revision !== cfg.lastSyncedRevision` 本身就是这件事的**充要条件**
// —— revision 每次本地提交都 +1，而 lastSyncedRevision 是最后一次成功上传时的值。
// 两个真相来源（标记 + revision）早晚会不一致，而且"某处写了数据却忘了调 markDirty"
// 这种漏法是静默的（和 store.js 里 dataKeys() 那条注释警告的是同一类 bug）。
// 所以这里只保留 revision 一个判据；ledger_pending 只用来存**诊断信息**
// （上次尝试时间、上次错误），丢了也不影响正确性。

const store = require('./store.js')
const webdav = require('./webdav.js')
const accounting = require('./accounting.js')
const validator = require('./validator.js')
const date = require('./date.js')

// 账本文件的认领标记与格式版本。schema 比本机高 → 拒绝写入（不降级覆盖）。
const APP_TAG = 'ledger'

// ---------- 待同步的诊断信息 ----------

function getPending() {
  const p = store.readKey('ledger_pending', null)
  return {
    lastTryAt: (p && Number(p.lastTryAt)) || 0,
    lastError: (p && String(p.lastError || '')) || '',
    lastOkAt: (p && Number(p.lastOkAt)) || 0
  }
}

function notePending(patch) {
  const next = Object.assign(getPending(), patch || {})
  store.writeKey('ledger_pending', next)
  return next
}

// ---------- 状态 ----------

// 返回给设置页显示的一整块状态。
//   state: clean | dirty | syncing | error | conflict | no-credentials
function status() {
  const cfg = store.getDavConfig()
  const meta = store.getMeta()
  const pending = getPending()
  const localRevision = Number(meta.revision) || 0
  const txCount = store.getLiveTransactions().length

  let state = 'clean'
  if (!cfg.user || !cfg.password) state = 'no-credentials'
  else if (localRevision !== cfg.lastSyncedRevision) state = 'dirty'

  return {
    state: state,
    localRevision: localRevision,
    txCount: txCount,
    lastSyncedRevision: cfg.lastSyncedRevision,
    lastSyncedTxCount: cfg.lastSyncedTxCount,
    lastSyncAt: cfg.lastSyncAt,
    lastTryAt: pending.lastTryAt,
    lastError: pending.lastError,
    autoSync: cfg.autoSync !== false,
    // 从来没同步过（本地新建的账本）——设置页据此换个说法，别说"没有变化"
    neverSynced: !cfg.lastSyncAt
  }
}

// ---------- 序列化：本地账本 → 云端文件 ----------

// 账本文件（需求 D.2）。
// ⚠️ 交易取 **getAllTransactions**（含墓碑）：墓碑是软删除的记录，
// 不带它们的话，恢复出来的账本会把"已删除"的账**复活**。
function buildLedgerFile() {
  const meta = store.getMeta()
  return {
    schema: store.SCHEMA_VERSION,
    app: APP_TAG,
    ledgerId: meta.ledgerId || '',
    revision: Number(meta.revision) || 0,
    updatedAt: new Date().toISOString(),
    deviceId: meta.deviceId || '',
    accounts: store.getAccounts(),
    categories: store.getCategories(),
    transactions: store.getAllTransactions(),
    importBatches: store.getBatches(),
    // ⚠️ settings 里绝不能有凭据。凭据在独立的 ledger_davcfg 键里，
    // 而那里根本不在 dataKeys()/本函数的取材范围内 —— 这条靠结构保证，不靠自觉。
    settings: store.readKey(store.KEYS.SETTINGS, {})
  }
}

function serializeLedger() {
  const file = buildLedgerFile()
  let text = ''
  try {
    text = JSON.stringify(file)
  } catch (e) {
    return { ok: false, error: '账本序列化失败：' + (e && e.message ? e.message : String(e)) }
  }
  const bytes = text.length
  if (bytes > webdav.MAX_BODY_BYTES) {
    return {
      ok: false,
      error: '账本太大（' + Math.round(bytes / 1024) + ' KB），超过 ' +
        Math.round(webdav.MAX_BODY_BYTES / 1024) + ' KB 的上限'
    }
  }
  return { ok: true, text: text, bytes: bytes, file: file, txCount: file.transactions.length }
}

// ---------- 校验：云端文件 → 能不能用 ----------

// 把 parseRemote 的问题翻译成人话。opts.confirmOtherLedger 为真表示
// 用户已经明确知道"这是另一个账本"并坚持要用（恢复别人的备份场景）。
function validateLedgerFile(file, opts) {
  const o = opts || {}
  const errors = []
  function bad(msg) { errors.push(msg) }

  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    return { ok: false, errors: ['文件不是一个对象'] }
  }
  if (file.app !== APP_TAG) {
    // 认领标记：防止把别的 JSON（比如别的应用的备份）当成账本读进来
    return { ok: false, errors: ['这不是小秋记账的账本文件（缺少认领标记）'] }
  }
  const schema = Number(file.schema) || 0
  if (schema > store.SCHEMA_VERSION) {
    return {
      ok: false,
      errors: ['这份账本来自更新的版本（格式 v' + schema + '，本机只认到 v' + store.SCHEMA_VERSION + '）。' +
        '请先升级小程序，不要用它覆盖本机数据。']
    }
  }

  // ledgerId 不符 = "云端这份不是本机账本的延续" → 默认拒绝，要用户显式确认。
  //
  // ⚠️ 但**本机账本为空时自动采纳**云端的身份。这一条是必须的：
  // 重装小程序（或换手机）之后本地存储是空的，initLedger 会生成一个**全新的 ledgerId**，
  // 于是"从云端恢复自己的备份"会被判成"另一个账本"而拒绝 ——
  // 那恰恰是最需要恢复的时刻，把人挡在门外毫无道理。
  // 空账本采纳远端的身份不会丢任何东西（没东西可丢），所以它比"拒绝"更安全。
  const meta = store.getMeta()
  const localEmpty = store.getAccounts().length === 0 && store.getAllTransactions().length === 0
  const adoptsRemote = localEmpty
  if (file.ledgerId && meta.ledgerId && file.ledgerId !== meta.ledgerId &&
      !o.confirmOtherLedger && !adoptsRemote) {
    return {
      ok: false,
      otherLedger: true,
      errors: ['云端这份账本属于另一个账本身份（' + file.ledgerId + '），不是你正在用的这个。' +
        '如果确实要换成它，请在设置页明确选择。']
    }
  }

  if (!Array.isArray(file.accounts)) bad('账户列表不是数组')
  if (!Array.isArray(file.transactions)) bad('交易列表不是数组')
  if (!Array.isArray(file.categories)) bad('分类列表不是数组')

  // 账户：必须有 id 和合法 type。**不在这里判重名** —— 重名是体验问题，不是数据问题，
  // 拿它挡住恢复会让用户在最需要恢复的时候被卡住。
  const accById = {}
  if (Array.isArray(file.accounts)) {
    for (let i = 0; i < file.accounts.length; i++) {
      const a = file.accounts[i]
      if (!a || !a.id) { bad('第 ' + (i + 1) + ' 个账户缺少 id'); continue }
      if (accById[a.id]) bad('账户 id 重复：' + a.id)
      if (!accounting.isAccountType(a.type)) bad('账户「' + (a.name || a.id) + '」的类型不认识：' + JSON.stringify(a.type))
      accById[a.id] = a
    }
  }

  // 交易：逐条过校验器。**用 9999-12-31 当"今天"** ——
  // 恢复一份几年前的备份时，"未来日期"这条检查不该把正常的旧数据判成非法。
  let badTx = 0
  const seenTx = {}
  if (Array.isArray(file.transactions)) {
    for (let i = 0; i < file.transactions.length; i++) {
      const tx = file.transactions[i]
      if (!tx || !tx.id) { bad('第 ' + (i + 1) + ' 笔交易缺少 id'); badTx++; continue }
      if (seenTx[tx.id]) { bad('交易 id 重复：' + tx.id); badTx++; continue }
      seenTx[tx.id] = true
      if (tx.deleted) continue      // 墓碑不用过校验（它的字段可能来自旧版本）
      const v = validator.validateTransaction(tx, accById, { today: '9999-12-31' })
      if (!v.ok) {
        badTx++
        if (badTx <= 3) bad('交易 ' + tx.id + '（' + tx.date + '）不合规：' + v.errors[0].message)
      }
    }
  }
  if (badTx > 3) bad('还有 ' + (badTx - 3) + ' 笔交易也有问题，不再逐条列出')

  if (errors.length) return { ok: false, errors: errors }

  const txs = file.transactions || []
  const live = txs.filter(function (t) { return t && !t.deleted }).length
  return {
    ok: true,
    errors: [],
    adoptsRemote: adoptsRemote,
    stats: {
      accounts: (file.accounts || []).length,
      transactions: txs.length,
      live: live,
      tombstones: txs.length - live,
      categories: (file.categories || []).length,
      revision: Number(file.revision) || 0,
      updatedAt: file.updatedAt || ''
    }
  }
}

// 解析云端文本。**不是合法 JSON 就直接拒绝**，绝不当作空账本 ——
// 那会把"文件被截断"变成"把云端唯一的好备份覆盖成空"（需求五.8 明令禁止）。
function parseRemote(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, errors: ['云端文件是空的'] }
  }
  let file = null
  try {
    file = JSON.parse(text)
  } catch (e) {
    return { ok: false, errors: ['云端的文件不是合法 JSON（可能被截断或传坏了）。本机数据没有被改动。'] }
  }
  return { ok: true, file: file }
}

// ---------- 云端文件 → 本地存储键 ----------

// 把账本文件摊回本地那套键值（月分片要重新切出来）。
// 与 store.dumpKeys() 产出的结构**必须完全同形** —— 它最终喂给 store.replaceKeys。
function fileToKeyMap(file) {
  const byMonth = {}
  const txs = Array.isArray(file.transactions) ? file.transactions : []
  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i]
    if (!tx || !tx.date) continue
    const ym = date.monthOf(tx.date)
    if (!ym) continue
    if (!byMonth[ym]) byMonth[ym] = []
    byMonth[ym].push(tx)
  }
  const months = Object.keys(byMonth).sort()

  const meta = {
    schema: store.SCHEMA_VERSION,
    ledgerId: file.ledgerId || '',
    revision: Number(file.revision) || 0,
    updatedAt: file.updatedAt || '',
    deviceId: file.deviceId || '',
    months: months,
    // 恢复/拉取之后不存在"半途而废的导入"了
    pendingImport: null,
    dataVersion: store.DATA_VERSION
  }

  const map = {}
  map[store.KEYS.META] = meta
  map[store.KEYS.ACCOUNTS] = file.accounts || []
  map[store.KEYS.CATEGORIES] = file.categories || []
  map[store.KEYS.SETTINGS] = file.settings || {}
  map[store.KEYS.BATCHES] = file.importBatches || []
  map[store.KEYS.UNDO] = []      // 撤销栈是本机操作历史，不跟着账本走
  for (let i = 0; i < months.length; i++) {
    map[store.txKey(months[i])] = byMonth[months[i]]
  }
  return map
}

// ---------- 四道护栏 ----------

// 返回 { ok: true } 表示可以传；否则给出理由（界面据此显示，不弹窗）。
//
// ⚠️ 护栏不是"冲突判定"，是**防误覆盖**。比如"交易数骤减"这条：
// 微信清掉本地存储之后账本会变成空壳，如果就这么自动传上去，
// 云端唯一的好备份就没了。它回答的是"这次上传看起来像不像事故"，
// 不是"两边谁改了什么"（那个只看 revision，见 F.4）。
//
// opts.manual 为真时跳过护栏 1 和 3：
//   1（内容没变）—— 用户主动点"同步"，传一次同样的内容无害
//   3（骤减）—— 用户自己删了一大批账，是他的权利，不该被拦住
// 护栏 2（空账本）和 4（远端更新）**手动也不跳过** —— 那两条是真会丢数据的。
function guardPush(opts) {
  const o = opts || {}
  const cfg = store.getDavConfig()
  const meta = store.getMeta()
  const localRevision = Number(meta.revision) || 0
  const txCount = store.getLiveTransactions().length

  if (!o.manual && localRevision === cfg.lastSyncedRevision) {
    return { ok: false, kind: 'unchanged', message: '本地没有新的改动' }
  }
  if (txCount === 0) {
    return {
      ok: false, kind: 'empty',
      message: '当前一笔账都没有。为空账本不会上传 —— 那会把云端已有的备份覆盖掉。'
    }
  }
  if (!o.manual && cfg.lastSyncedTxCount >= 20 && txCount < cfg.lastSyncedTxCount * 0.5) {
    return {
      ok: false, kind: 'shrink',
      message: '本机只剩 ' + txCount + ' 笔，上次同步时有 ' + cfg.lastSyncedTxCount + ' 笔，' +
        '少了一半以上。为防止误覆盖，这次没有自动上传。确实删了这么多的话，请手动点「立即上传」。'
    }
  }
  return { ok: true }
}

// ---------- 冲突副本 ----------

// 冲突副本的路径：和账本同一个文件夹，名字带时间戳。
// 放进同一个文件夹而不是根目录 —— 坚果云根目录不让放文件（见 webdav.js）。
function conflictPath(cfg, stamp) {
  const p = webdav.folderOfPath(cfg.path)
  const ts = stamp || new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const base = 'ledger.conflict-' + ts + '.json'
  return (p.folder ? p.folder + '/' : '') + base
}

// 把一段文本另存为冲突副本。**先存副本、再覆盖**是这里的纪律：
// 顺序反过来的话，PUT 成功而副本失败就成了静默覆盖。
function saveConflictCopy(text, cb) {
  const cfg = store.getDavConfig()
  const path = conflictPath(cfg)
  webdav.put(webdav.buildUrl(cfg.server, path), authHeader(cfg, true), text, function (err, res) {
    if (err || !res || res.statusCode >= 300) {
      const status = (res && res.statusCode) || (err && err.statusCode) || 0
      return cb({ ok: false, path: path, statusCode: status, error: webdav.explain(err || { statusCode: status }, { method: 'PUT', path: path }) })
    }
    cb({ ok: true, path: path })
  })
}

function authHeader(cfg, withJson) {
  const h = { Authorization: webdav.basicAuth(cfg.user, cfg.password) }
  if (withJson) h['Content-Type'] = 'application/json'
  return h
}

// ---------- 上传 ----------

function liveCount(txs) {
  let n = 0
  for (let i = 0; i < (txs || []).length; i++) {
    if (txs[i] && !txs[i].deleted) n++
  }
  return n
}

// 把传输错误翻译成界面能显示的句子，并记进诊断信息。
function failWith(err, res, method, cb) {
  const status = (res && res.statusCode) || (err && err.statusCode) || 0
  const info = webdav.explain(err || { statusCode: status }, { method: method, path: store.getDavConfig().path })
  notePending({ lastTryAt: Date.now(), lastError: info.title + '：' + info.hint })
  return cb({
    ok: false, kind: info.kind, retryable: !!info.retryable,
    statusCode: status, title: info.title, hint: info.hint,
    message: info.title + '。' + info.hint
  })
}

// 上传。
// opts.manual —— 用户手动点的（跳过护栏 1、3）
// opts.force  —— 用户已经看到"云端被别处改过"并选择"用本机覆盖"（先存冲突副本再覆盖）
function push(opts, cb) {
  const o = opts || {}
  const cfg = store.getDavConfig()
  if (!cfg.user || !cfg.password) {
    return cb({ ok: false, kind: 'no-credentials', message: '还没填坚果云账号和应用密码' })
  }

  const g = guardPush(o)
  if (!g.ok) {
    // 后台自动同步被护栏拦下时**不弹窗**（用户没在操作，弹窗很烦），
    // 但原因要留下 —— 设置页的"上次错误"会显示它，否则用户只会觉得"同步没反应"。
    if (!o.manual) notePending({ lastTryAt: Date.now(), lastError: g.message })
    return cb({ ok: false, kind: g.kind, message: g.message })
  }

  const built = serializeLedger()
  if (!built.ok) return cb({ ok: false, kind: 'serialize', message: built.error })

  const url = webdav.buildUrl(cfg.server, cfg.path)
  const header = authHeader(cfg, true)
  const meta = store.getMeta()
  notePending({ lastTryAt: Date.now() })

  function doPut(conflictSavedPath) {
    webdav.put(url, header, built.text, function (err, res) {
      if (err || !res || res.statusCode >= 300) return failWith(err, res, 'PUT', cb)
      store.saveDavConfig({
        lastSyncAt: Date.now(),
        lastSyncedRevision: built.file.revision,
        lastSyncedTxCount: liveCount(built.file.transactions)
      })
      notePending({ lastOkAt: Date.now(), lastError: '' })
      cb({
        ok: true, revision: built.file.revision, bytes: built.bytes,
        txCount: liveCount(built.file.transactions),
        conflictPath: conflictSavedPath || ''
      })
    })
  }

  // 先读一次远端。**这次 GET 不是浪费** —— 它回答"我会不会盖掉别处的改动"。
  // 只在 PUT 前 GET 一次，是因为坚果云限流 600 次/30 分钟（见 webdav.js）。
  webdav.get(url, authHeader(cfg), function (err, res) {
    if (err) return failWith(err, null, 'GET', cb)
    const status = res && res.statusCode

    // 云端还没有文件 → 首次上传，没有"覆盖别人"的可能
    if (status === 404) return doPut('')
    if (status !== 200) return failWith(null, res, 'GET', cb)

    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data == null ? '' : res.data)
    const parsed = parseRemote(raw)
    if (!parsed.ok) {
      return cb({
        ok: false, kind: 'remote-broken',
        message: '云端那份文件读不出账本（' + parsed.errors[0] + '）本机数据没有被改动。'
      })
    }
    const file = parsed.file
    if (file.app !== APP_TAG) {
      return cb({ ok: false, kind: 'not-ledger', message: '云端这个文件不是小秋记账的账本。换一个文件名或路径再试。' })
    }
    if (file.ledgerId && meta.ledgerId && file.ledgerId !== meta.ledgerId) {
      return cb({
        ok: false, kind: 'other-ledger',
        message: '云端的账本属于另一个账本身份，本机这份不是它的延续。要换成云端那份，请用「从云端恢复」。'
      })
    }

    // 护栏 4：远端比"我上次同步到的那一版"更新 → 别处改过 → 绝不自动覆盖。
    // 注意比的是 **lastSyncedRevision**（我上次写出去的版本），不是本机当前 revision。
    const remoteRev = Number(file.revision) || 0
    if (remoteRev > cfg.lastSyncedRevision) {
      if (!o.force) {
        return cb({
          ok: false, kind: 'conflict',
          remoteRevision: remoteRev,
          localRevision: built.file.revision,
          message: '云端（第 ' + remoteRev + ' 版）比你上次同步的（第 ' + cfg.lastSyncedRevision +
            ' 版）更新，说明别处改过它。直接上传会把这些改动盖掉。'
        })
      }
      // 用户选了"用本机覆盖"：**先把云端那份存成冲突副本**，再覆盖。
      // 顺序不能反 —— 反过来的话 PUT 成功而副本失败就成了静默覆盖。
      return saveConflictCopy(raw, function (c) {
        if (!c.ok) {
          return cb({
            ok: false, kind: 'copy-failed',
            message: '没能先把云端那份存成副本（' + (c.error && c.error.title ? c.error.title : '未知原因') +
              '），所以这次没有上传，本机和云端都保持原样。'
          })
        }
        doPut(c.path)
      })
    }

    doPut('')
  })
}

// ---------- 下载（从云端恢复） ----------

// opts.confirmOtherLedger —— 用户已确认"云端是另一个账本，我就是要用它"
//
// 【本地有未上传改动时，先把它存成云端冲突副本再覆盖】
// 拉取会整体替换本机数据。如果本机正好有几笔还没上传的账，直接覆盖就是静默丢失。
// 所以这里复用同一套冲突副本机制：**两边都留一份**，用户事后能从云端把副本下回来。
function pull(opts, cb) {
  const o = opts || {}
  const cfg = store.getDavConfig()
  if (!cfg.user || !cfg.password) {
    return cb({ ok: false, kind: 'no-credentials', message: '还没填坚果云账号和应用密码' })
  }
  const url = webdav.buildUrl(cfg.server, cfg.path)
  notePending({ lastTryAt: Date.now() })

  webdav.get(url, authHeader(cfg), function (err, res) {
    if (err) return failWith(err, null, 'GET', cb)
    const status = res && res.statusCode
    if (status === 404) {
      return cb({ ok: false, kind: 'no-remote', message: '云端还没有备份。先点「立即上传」。' })
    }
    if (status !== 200) return failWith(null, res, 'GET', cb)

    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data == null ? '' : res.data)
    const parsed = parseRemote(raw)
    if (!parsed.ok) {
      return cb({ ok: false, kind: 'remote-broken', message: parsed.errors[0] })
    }
    const v = validateLedgerFile(parsed.file, { confirmOtherLedger: o.confirmOtherLedger })
    if (!v.ok) {
      return cb({
        ok: false,
        kind: v.otherLedger ? 'other-ledger' : 'invalid',
        message: v.errors[0], errors: v.errors, stats: v.stats || null
      })
    }

    function applyIt(copyPath) {
      const map = fileToKeyMap(parsed.file)
      const r = store.replaceKeys(map)
      if (r.skipped && r.skipped.length) {
        // 写不进去（多半是存储满了）。已经写了一半 —— 如实报告，让用户重试。
        return cb({
          ok: false, kind: 'write-failed',
          message: '本机写入没完成（' + r.skipped.length + ' 个键没写进去，多半是存储满了）。' +
            '账本可能处于"新旧混合"状态，请清理存储后重新拉取一次。',
          written: r.written
        })
      }
      store.saveDavConfig({
        lastSyncAt: Date.now(),
        lastSyncedRevision: Number(parsed.file.revision) || 0,
        lastSyncedTxCount: v.stats.live
      })
      notePending({ lastOkAt: Date.now(), lastError: '' })
      cb({ ok: true, revision: Number(parsed.file.revision) || 0, stats: v.stats, conflictPath: copyPath || '' })
    }

    // 本机有没有还没上传的改动？有的话拉取会覆盖掉它们 → 先存副本
    const localDirty = (Number(store.getMeta().revision) || 0) !== cfg.lastSyncedRevision
    if (!localDirty) return applyIt('')

    // 本机有没上传的改动 → 先存副本
    const built = serializeLedger()
    if (!built.ok) return cb({ ok: false, kind: 'serialize', message: built.error })
    saveConflictCopy(built.text, function (c) {
      if (!c.ok) {
        return cb({
          ok: false, kind: 'copy-failed',
          message: '本机有还没上传的改动，但没能先把它存成云端副本，所以没有覆盖本机数据。' +
            '（' + (c.error && c.error.title ? c.error.title : '未知原因') + '）'
        })
      }
      applyIt(c.path)
    })
  })
}

// ---------- 连接测试 ----------

// 真写一个 2 字节探针再删掉（原因见 webdav.js 的 connectionTest 注释：
// 只发 GET 分不出"文件夹不存在"和"还没备份过"，会出现"测试连接成功、一备份就 404"）。
function testConnection(cfg, cb) {
  const c = cfg || store.getDavConfig()
  if (!c.user || !c.password) {
    return cb({ ok: false, kind: 'no-credentials', message: '先填账号和应用密码' })
  }
  notePending({ lastTryAt: Date.now() })
  webdav.connectionTest(c.server, c.path, authHeader(c), function (err, result) {
    if (err) {
      const info = webdav.explain(err, { method: 'PUT', path: c.path })
      notePending({ lastError: info.title + '：' + info.hint })
      return cb({ ok: false, kind: info.kind, title: info.title, hint: info.hint, message: info.title + '。' + info.hint })
    }
    notePending({ lastError: '' })
    cb({
      ok: true, hasFile: !!result.hasFile, writable: !!result.writable,
      message: result.hasFile
        ? '连上了，云端已经有一份账本，而且这个位置可以写入。'
        : '连上了，这个位置可以写入。云端还没有账本，第一次上传会新建一个。'
    })
  })
}

module.exports = {
  APP_TAG: APP_TAG,
  getPending: getPending,
  notePending: notePending,
  status: status,
  buildLedgerFile: buildLedgerFile,
  serializeLedger: serializeLedger,
  validateLedgerFile: validateLedgerFile,
  parseRemote: parseRemote,
  fileToKeyMap: fileToKeyMap,
  guardPush: guardPush,
  conflictPath: conflictPath,
  saveConflictCopy: saveConflictCopy,
  authHeader: authHeader,
  push: push,
  pull: pull,
  testConnection: testConnection
}
