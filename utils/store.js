// utils/store.js
// 本地存储的唯一出口。所有 wx.*Storage* 都收口在这里，
// 页面和其它 utils 一律不直接碰 wx.*Storage*。
//
// ============================================================================
// 【为什么交易要按月分片】
// wx.setStorageSync 单个键上限 1MB，总量 10MB。单键存全部交易的话，
// 按每天 5 笔、每笔约 150 字节算 ——
//   · 一年 ≈ 1800 笔 ≈ 270KB    还行
//   · 三年 ≈ 5400 笔 ≈ 810KB    逼近上限
//   · 三年半就**越过 1MB**，而 writeKey 捕获异常后只打日志，
//     表现是"记账看起来成功了、其实没存进去"。
// 这是最隐蔽也最致命的一类故障：用户不会收到任何提示，
// 等到发现时已经丢了几个月的账。
//
// 按月分片后，单月的量级是 20KB 上下，离上限有两个数量级。
//
// 【分片带来的代价：跨月操作不再是单键写入】
// 单笔交易天然安全 —— 它的**所有 entries 都在同一个分片里**，一次 setStorageSync 就是原子的。
// 但账单导入会跨月，要写多个分片。所以：
//   · commit() 提供"全部成功或全部回滚"
//   · 跨月导入额外写一个 pendingImport 标记，启动时能发现并回滚半途而废的导入
// ============================================================================

const util = require('./util.js')
const date = require('./date.js')
const money = require('./money.js')
const accounting = require('./accounting.js')
const validator = require('./validator.js')

// ---------- 存储键 ----------
// 统一 ledger_ 前缀，避免和同一个小程序里其它模块的键撞车。
//
// ⚠️ 和"凭据单独一个键"这条纪律相关：DAVCFG 绝不能被 dumpKeys 导出，
// 也绝不能进账本文件或云端备份 —— 备份会被传到网盘、还可能被转发进微信聊天。
const KEYS = {
  META: 'ledger_meta',            // schema / ledgerId / revision / months[] / pendingImport
  ACCOUNTS: 'ledger_accounts',
  CATEGORIES: 'ledger_categories',
  SETTINGS: 'ledger_settings',
  BATCHES: 'ledger_batches',      // 导入批次，供整批撤销
  UNDO: 'ledger_undo',            // 最近 N 条可撤销操作
  DAVCFG: 'ledger_davcfg'         // ⚠️ 凭据，绝不进账本/备份/导出
}

const TX_PREFIX = 'ledger_tx_'    // + 'YYYY-MM'

const DATA_VERSION = 1            // 本地存储结构版本，供迁移用
const SCHEMA_VERSION = 1          // 账本文件格式版本，随备份/同步走
const MAX_UNDO = 20               // 撤销栈深度
const MAX_RESTORE_KEYS = 512      // 恢复时单次最多写多少个键，挡住畸形备份

// ---------- 底层读写 ----------
// 所有读取都吞掉异常并返回默认值：存储被清空、被损坏、被手工改坏时，
// 应用应该能正常打开，而不是白屏。

function readKey(key, fallback) {
  try {
    const v = wx.getStorageSync(key)
    return v || fallback      // 读不到时返回 ''，用 || 兜底
  } catch (e) {
    console.error('[store] 读取失败：' + key, e)
    return fallback
  }
}

// 原始读取：**不套 fallback**。备份导出和回滚必须拿原样，
// 否则 readKey 的 `v || fallback` 会把合法的空值（{} / 0 / ''）换成默认值，
// 导出的备份就不是原样了，回滚也会把数据换成错的。
function rawRead(key) {
  try {
    const v = wx.getStorageSync(key)
    return (v === '' || v === undefined || v === null) ? undefined : v
  } catch (e) {
    return undefined
  }
}

function writeKey(key, value) {
  try {
    wx.setStorageSync(key, value)
    return true
  } catch (e) {
    // 最常见的原因是超出 1MB 单键上限或 10MB 总量上限。
    // 这里**没有别的办法**：调用方必须把 false 当作"数据没存进去"来处理。
    console.error('[store] 写入失败：' + key, e)
    return false
  }
}

function removeKey(key) {
  try { wx.removeStorageSync(key) } catch (e) { console.error('[store] 删除失败：' + key, e) }
}

// 账本里的值全是纯数据（数字、字符串、数组、对象），没有函数、
// 没有循环引用、没有 undefined 值的键，所以 JSON 往返就是精确的深拷贝。
// （用它而不用手写递归，是因为手写递归在遇到新字段类型时容易漏。）
function deepClone(v) {
  if (v === undefined || v === null) return v
  if (typeof v !== 'object') return v
  return JSON.parse(JSON.stringify(v))
}

// ---------- 键清单 ----------

function txKey(ym) { return TX_PREFIX + ym }

// 全部数据键（**不含凭据键**）。
//
// ⚠️ 必须是**派生**的，不能手写清单。手写的话以后加第 N 组数据键时
// 会静默漏掉那一组，症状是"备份成功、恢复之后少一部分数据" —— 最难查的一类。
// 月分片从 meta.months 派生，所以新增月份自动被覆盖。
function dataKeys() {
  const meta = readKey(KEYS.META, {})
  const out = [KEYS.META, KEYS.ACCOUNTS, KEYS.CATEGORIES, KEYS.SETTINGS, KEYS.BATCHES, KEYS.UNDO]
  const months = Array.isArray(meta.months) ? meta.months : []
  for (let i = 0; i < months.length; i++) out.push(txKey(months[i]))
  return out
}

// 导出全部数据键的原始值。键不存在（读到 ''）的直接跳过，备份体小一圈。
function dumpKeys() {
  const out = {}
  const keys = dataKeys()
  for (let i = 0; i < keys.length; i++) {
    const v = rawRead(keys[i])
    if (v !== undefined) out[keys[i]] = v
  }
  return out
}

// 恢复时的覆盖式写入。返回真实写入/清空/跳过的键。
//
// ⚠️ 两个不能想当然的地方：
// 1. **必须接受清单之外的键**（按前缀放行）—— 当前 meta.months 里没有的月份分片
//    可能存在于备份里；只认 dataKeys() 会把它们丢掉。
// 2. **备份里没有的当前键要先写空** —— 否则本机多出来的那部分旧数据会留下来，
//    变成"恢复完还混着旧数据"。
function replaceKeys(map, opts) {
  const options = opts || {}
  const src = map || {}
  const written = []
  const reset = []
  const skipped = []

  function accept(k) {
    if (typeof k !== 'string') return false
    if (k === KEYS.DAVCFG) return false                 // ⚠️ 凭据永不落地
    if (k.indexOf(TX_PREFIX) === 0) return true
    return [KEYS.META, KEYS.ACCOUNTS, KEYS.CATEGORIES, KEYS.SETTINGS, KEYS.BATCHES, KEYS.UNDO].indexOf(k) >= 0
  }

  const incoming = Object.keys(src).filter(accept)

  // 1. 备份里没有的当前键 → 写空
  const current = dataKeys()
  for (let i = 0; i < current.length; i++) {
    const k = current[i]
    if (incoming.indexOf(k) >= 0) continue
    const empty = (k === KEYS.META) ? {} : (k === KEYS.SETTINGS ? {} : [])
    if (writeKey(k, empty)) reset.push(k)
  }

  // 2. 备份里的键逐个写
  for (let i = 0; i < incoming.length; i++) {
    if (i >= MAX_RESTORE_KEYS) { skipped.push(incoming[i]); continue }
    if (writeKey(incoming[i], src[incoming[i]])) written.push(incoming[i])
    else skipped.push(incoming[i])
  }

  return { written: written, reset: reset, skipped: skipped }
}

// ---------- 读取账本 ----------

function getMeta() {
  const m = readKey(KEYS.META, null)
  if (!m || typeof m !== 'object' || !m.ledgerId) {
    return {
      schema: SCHEMA_VERSION, ledgerId: '', revision: 0, updatedAt: '',
      deviceId: '', months: [], pendingImport: null
    }
  }
  if (!Array.isArray(m.months)) m.months = []
  return m
}

function getAccounts() {
  const a = readKey(KEYS.ACCOUNTS, [])
  return Array.isArray(a) ? a : []
}

function getCategories() {
  const c = readKey(KEYS.CATEGORIES, [])
  return Array.isArray(c) ? c : []
}

function getBatches() {
  const b = readKey(KEYS.BATCHES, [])
  return Array.isArray(b) ? b : []
}

// 某个月分片的交易（含墓碑）
function getMonth(ym) {
  const t = readKey(txKey(ym), [])
  return Array.isArray(t) ? t : []
}

// 全部交易（含墓碑）。派生计算要全量，所以这是热路径 ——
// 但"按月分片"的读取成本是 N 次 getStorageSync，N 是月份数（几十），
// 比把所有交易塞一个键里再整体反序列化要快。
function getAllTransactions() {
  const meta = getMeta()
  const out = []
  for (let i = 0; i < meta.months.length; i++) {
    const list = getMonth(meta.months[i])
    for (let j = 0; j < list.length; j++) out.push(list[j])
  }
  return out
}

// 活着的交易（过滤掉墓碑）。统计口径一律走这个。
function getLiveTransactions() {
  return getAllTransactions().filter(function (t) { return t && !t.deleted })
}

function getAll() {
  return {
    meta: getMeta(),
    accounts: getAccounts(),
    categories: getCategories(),
    settings: readKey(KEYS.SETTINGS, {}),
    batches: getBatches(),
    transactions: getAllTransactions()
  }
}

function accountIndex() {
  const accs = getAccounts()
  const m = {}
  for (let i = 0; i < accs.length; i++) m[accs[i].id] = accs[i]
  return m
}

// ---------- 提交（原子性 + 回滚）----------
//
// apply 拿到一个 stage 对象，用 stage.read / stage.write 操作键。
// apply 返回 { ok:false, error, message } 表示放弃（此时一个字节都不会写）。
// 全部成功后按顺序落盘；**meta 最后写**，它是提交点。
// 任一写入失败（通常是存储满），把已经写进去的键按原值还原。
//
// ⚠️ 为什么 meta 必须最后写：revision 是"这份账本内容是什么"的唯一标识。
// 先写 meta 再写分片的话，中途失败会留下"revision 涨了但内容没跟上"，
// 而同步逻辑会据此以为新内容已经落盘，把一个不完整的状态推上云端。
// 最后写 meta 则中途失败只留一个"内容更新了但 revision 没变"，无害且可被 checkIntegrity 发现。
function commit(apply) {
  const staged = {}      // key → 新值
  const originals = {}   // key → 原始值（undefined 表示原本不存在）
  const order = []       // 写入顺序

  const stage = {
    // ⚠️ **必须返回深拷贝**，这是一个真实踩过的坑。
    //
    // wx.getStorageSync 在真机上会反序列化，天然给出一个副本；但在内存存储
    // （自检的 wx 桩、以及任何把自己对象直接放进去的存储替身）里返回的是**引用**。
    // 于是 `const meta = stage.read(META); meta.revision++` 会**绕过写入直接改掉存储** ——
    // 提交失败之后账本却变了，回滚形同虚设。
    //
    // 这个不一致比"测试挂了"更糟：它意味着**测试通过不代表真机正确**，
    // 因为两边对"读到的是不是副本"的假设不同。强制克隆把这个假设变成显式契约。
    // 顺带 originals 里的快照也才真正是快照，不会被后续写入连带改掉。
    //
    // 代价是一次 JSON 往返。单个月分片几百笔，量级是亚毫秒 —— 换确定性很划算。
    read: function (key, fallback) {
      if (Object.prototype.hasOwnProperty.call(staged, key)) return deepClone(staged[key])
      const v = rawRead(key)
      return v === undefined ? fallback : deepClone(v)
    },
    write: function (key, value) {
      if (!Object.prototype.hasOwnProperty.call(originals, key)) {
        originals[key] = rawRead(key)
      }
      if (!Object.prototype.hasOwnProperty.call(staged, key)) order.push(key)
      staged[key] = value
    },
    remove: function (key) {
      if (!Object.prototype.hasOwnProperty.call(originals, key)) {
        originals[key] = rawRead(key)
      }
      if (order.indexOf(key) < 0) order.push(key)
      staged[key] = undefined
    }
  }

  let result
  try {
    result = apply(stage)
  } catch (e) {
    // apply 里抛异常：什么都不写。账本的写入路径不该有异常逃出去。
    console.error('[store] 提交失败（apply 抛异常）：', e)
    return { ok: false, error: 'exception', message: String(e && e.message || e) }
  }
  if (result && result.ok === false) return result

  // meta 最后写。其余键保持调用顺序。
  const sorted = order.slice().sort(function (a, b) {
    if (a === KEYS.META) return 1
    if (b === KEYS.META) return -1
    return 0
  })

  const written = []
  for (let i = 0; i < sorted.length; i++) {
    const key = sorted[i]
    const value = staged[key]
    const ok = (value === undefined) ? (removeKey(key), true) : writeKey(key, value)
    if (!ok) {
      // 回滚：把已经写进去的按原值还原。
      // 还原通常能成功（旧值本来就存得下），所以这里失败只记日志 ——
      // 真要连还原都失败，说明存储已经彻底满了，没有更好的办法。
      for (let j = written.length - 1; j >= 0; j--) {
        const k = written[j]
        const orig = originals[k]
        if (orig === undefined) removeKey(k)
        else if (!writeKey(k, orig)) console.error('[store] 回滚失败：' + k)
      }
      return {
        ok: false, error: 'storage-full',
        message: '存储空间不足，本次改动已全部撤销（没有存进去一半的账）'
      }
    }
    written.push(key)
  }

  return { ok: true, written: written }
}

// ---------- 初始化与迁移 ----------

// 返回 true 表示是首次启动（账本被创建了）
function initLedger(now) {
  const meta = getMeta()
  if (!meta.ledgerId) {
    const fresh = {
      schema: SCHEMA_VERSION,
      ledgerId: util.newId('ledger'),
      revision: 0,
      updatedAt: '',
      deviceId: util.newId('dev'),
      months: [],
      pendingImport: null,
      dataVersion: DATA_VERSION
    }
    writeKey(KEYS.META, fresh)
    writeKey(KEYS.ACCOUNTS, [])
    writeKey(KEYS.CATEGORIES, [])
    writeKey(KEYS.SETTINGS, {})
    writeKey(KEYS.BATCHES, [])
    writeKey(KEYS.UNDO, [])
    return true
  }

  // 数据版本迁移钩子。每一步只处理"上一版到这一版"的差异。
  if (!meta.dataVersion || meta.dataVersion < DATA_VERSION) {
    meta.dataVersion = DATA_VERSION
    writeKey(KEYS.META, meta)
  }
  return false
}

// 半途而废的导入回滚。
// 导入的写入顺序是：先写 pendingImport 标记 → 再写各月分片 → 最后清标记。
// 所以启动时看到遗留标记，就说明上次导入没走完。
// 这里**不做自动修复**，只把它报出来 —— 让用户决定是"删掉这批"还是"就这样"，
// 因为自动删可能删掉用户其实想要的数据，自动留则可能留半批账。
function pendingImportInfo() {
  const meta = getMeta()
  return meta.pendingImport || null
}

function clearPendingImport() {
  const meta = getMeta()
  if (!meta.pendingImport) return true
  meta.pendingImport = null
  meta.updatedAt = new Date().toISOString()
  return writeKey(KEYS.META, meta)
}

// ---------- 完整性检查 ----------
//
// 启动时和导入后跑。它回答一个问题："这份账本自己和自己一致吗？"
// 能查出来的：
//   · 月份索引与实际分片不符（少了/多了）
//   · 同一分片里出现重复 id
//   · 交易引用了不存在的账户
//   · 交易字段不满足不变式（走 validator.validateTransaction）
//   · 累计退款超过原消费（走 validator.refundOverspend）
// 查不出来的：数据被"改得自洽但改错了"（比如余额被整体改写）。那种只能靠同步的历史版本兜。
//
// 返回 { ok, problems: [{ code, message }], stats: {...} }
function checkIntegrity() {
  const problems = []
  function bad(code, message) { problems.push({ code: code, message: message }) }

  const meta = getMeta()
  const accounts = getAccounts()
  const accById = {}
  for (let i = 0; i < accounts.length; i++) {
    const a = accounts[i]
    if (!a || !a.id) { bad('account-shape', '有账户缺少 id'); continue }
    if (accById[a.id]) bad('account-dup', '账户 id 重复：' + a.id)
    if (!accounting.isAccountType(a.type)) bad('account-type', '账户「' + (a.name || a.id) + '」的类型非法：' + JSON.stringify(a.type))
    if (!money.isCents(a.openingBalance) && a.openingBalance !== undefined) {
      bad('account-opening', '账户「' + (a.name || a.id) + '」的期初余额不是合法整数分：' + JSON.stringify(a.openingBalance))
    }
    if (a.openingDate && !date.isDateStr(a.openingDate)) {
      bad('account-date', '账户「' + (a.name || a.id) + '」的期初日期非法：' + JSON.stringify(a.openingDate))
    }
    accById[a.id] = a
  }

  // 月份索引 vs 实际分片
  const months = Array.isArray(meta.months) ? meta.months : []
  const seenMonths = {}
  let txCount = 0, tombCount = 0, badTx = 0

  for (let i = 0; i < months.length; i++) {
    const ym = months[i]
    if (!date.isMonthStr(ym)) { bad('month-key', '月份索引里有非法月份：' + JSON.stringify(ym)); continue }
    if (seenMonths[ym]) bad('month-dup', '月份索引重复：' + ym)
    seenMonths[ym] = true

    const list = getMonth(ym)
    const idsInShard = {}
    for (let j = 0; j < list.length; j++) {
      const tx = list[j]
      txCount++
      if (tx && tx.deleted) tombCount++
      if (!tx || !tx.id) { bad('tx-shape', ym + ' 分片里有交易缺少 id'); badTx++; continue }
      if (idsInShard[tx.id]) bad('tx-dup', ym + ' 分片里 id 重复：' + tx.id)
      idsInShard[tx.id] = true

      // 交易必须落在它自己的分片里，否则按月的读取会漏掉它
      if (date.monthOf(tx.date) !== ym) {
        bad('tx-shard', '交易 ' + tx.id + ' 的日期 ' + tx.date + ' 不在分片 ' + ym + ' 里')
      }

      const v = validator.validateTransaction(tx, accById, { today: '9999-12-31' })
      if (!v.ok) {
        badTx++
        bad('tx-invalid', '交易 ' + tx.id + '（' + tx.date + '）不合规：' + v.errors[0].message)
      }
    }
  }

  // 累计退款超额
  const all = getAllTransactions()
  const over = validator.refundOverspend(all, accById)
  for (let i = 0; i < over.length; i++) bad('refund-overspend', over[i].message)

  return {
    ok: problems.length === 0,
    problems: problems,
    stats: {
      accounts: accounts.length,
      months: months.length,
      transactions: txCount,
      tombstones: tombCount,
      live: txCount - tombCount,
      revision: meta.revision || 0
    }
  }
}

// ---------- 撤销栈 ----------

function getUndoStack() {
  const s = readKey(KEYS.UNDO, [])
  return Array.isArray(s) ? s : []
}

// 压入一条不可撤销以外的记录。超过上限就丢最旧的。
function pushUndo(entry) {
  const stack = getUndoStack()
  stack.unshift(entry)
  while (stack.length > MAX_UNDO) stack.pop()
  return writeKey(KEYS.UNDO, stack)
}

function popUndo() {
  const stack = getUndoStack()
  const top = stack.shift()
  if (!top) return null
  writeKey(KEYS.UNDO, stack)
  return top
}

function clearUndo() {
  return writeKey(KEYS.UNDO, [])
}

// ---------- 存储占用 ----------

function usage() {
  try {
    const info = wx.getStorageInfoSync()
    return {
      sizeKB: info.currentSize || 0,
      limitKB: info.limitSize || 0,
      keyCount: (info.keys || []).length
    }
  } catch (e) {
    return { sizeKB: 0, limitKB: 0, keyCount: 0 }
  }
}

// ---------- 凭据（独立成键，绝不进账本/备份/导出）----------

const DEFAULT_DAV_CFG = {
  server: 'https://dav.jianguoyun.com/dav/',
  user: '',                                  // 坚果云账号（邮箱）
  password: '',                              // ⚠️ 应用密码，**不是**登录密码
  // ⚠️ 必须带一层文件夹。坚果云 WebDAV 根目录 /dav/ 只允许建文件夹、
  // 不允许直接放文件，根目录文件 PUT 一律 404（而只读 GET 看不出来）。
  // 这个文件夹要用户自己在坚果云里建好 —— wx.request 没有 MKCOL，我们建不了。
  path: 'bookkeeping/ledger.json',
  lastSyncAt: 0,
  lastSyncedRevision: 0,     // 上次成功写出的 revision，用于判断远端有没有被改动
  lastSyncedTxCount: 0,      // 上次成功同步时的交易数，护栏③要用
  lastAutoTryAt: 0,
  lastAutoError: '',
  autoSync: true
}

function getDavConfig() {
  const saved = readKey(KEYS.DAVCFG, {})
  return Object.assign({}, DEFAULT_DAV_CFG, saved)
}

// 白名单式归一化：存储里的值可能被手工改坏，别让坏值在运行期满地跑
function saveDavConfig(patch) {
  const next = Object.assign(getDavConfig(), patch || {})
  next.server = typeof next.server === 'string' && next.server.trim()
    ? next.server.trim() : DEFAULT_DAV_CFG.server
  next.user = String(next.user == null ? '' : next.user).trim()
  next.password = String(next.password == null ? '' : next.password)
  next.path = normalizeDavPath(next.path)
  const stamps = ['lastSyncAt', 'lastSyncedRevision', 'lastSyncedTxCount', 'lastAutoTryAt']
  for (let i = 0; i < stamps.length; i++) {
    const v = Number(next[stamps[i]])
    next[stamps[i]] = isFinite(v) && v > 0 ? v : 0
  }
  next.lastAutoError = String(next.lastAutoError == null ? '' : next.lastAutoError)
  next.autoSync = next.autoSync !== false    // 只有显式 false 才关
  writeKey(KEYS.DAVCFG, next)
  return next
}

// 路径规范化。规则：
//   · 剥掉开头的 '/'、反斜杠归一成正斜杠、压掉重复斜杠
//   · 带 '..' 的一律拒掉（回落默认路径）
//   · 结尾是 '/' 当文件夹 → 补上默认文件名
//   · **没有 '/' 也没有扩展名** → 也当文件夹 → 补 'ledger.json'
//   · 有扩展名（.json 或别的）→ 当文件，只补 .json 后缀
//
// ⚠️ 倒数第二条是我改过的地方。原来的实现把 'bookkeeping' 变成 'bookkeeping.json' ——
// 那是个**根目录下的文件**，而坚果云 WebDAV 的根目录 /dav/ 只允许建文件夹、
// PUT 文件一律 404。也就是说用户输入一个很自然的文件夹名，得到的是一个
// 必然失败的路径，而报错还会说"不能在根目录直接放文件"，
// 跟他输的东西完全对不上。改成"没扩展名就当文件夹"，把一个保证失败的输入
// 变成能用的输入。想存成别的文件名仍然可以：'bookkeeping/我的账.json'。
function normalizeDavPath(input) {
  let p = String(input == null ? '' : input).trim().replace(/\\/g, '/')
  p = p.replace(/^\/+/, '').replace(/\/{2,}/g, '/')
  if (!p || p.indexOf('..') >= 0) return DEFAULT_DAV_CFG.path

  // 结尾是 '/'，或整串里既没有 '/' 也没有扩展名 → 用户想表达的是文件夹
  if (/\/$/.test(p) || (p.indexOf('/') < 0 && !/\.[a-z0-9]+$/i.test(p))) {
    if (!/\/$/.test(p)) p += '/'
    return p + 'ledger.json'
  }
  if (!/\.json$/i.test(p)) p += '.json'
  return p
}

// 清空凭据（怀疑泄露时用）。只清 user/password，保留服务器和路径，
// 免得用户重新填写时还要再想一遍路径。
function clearDavCredentials() {
  return saveDavConfig({ user: '', password: '' })
}

// ---------- 重置 ----------

// 清空全部账本数据。**凭据不清** —— 那是连接配置，不是账本内容。
// 调用方必须先确认，这个函数不做二次确认（UI 负责）。
function resetLedger() {
  const meta = getMeta()
  const months = Array.isArray(meta.months) ? meta.months : []
  for (let i = 0; i < months.length; i++) removeKey(txKey(months[i]))
  removeKey(KEYS.ACCOUNTS)
  removeKey(KEYS.CATEGORIES)
  removeKey(KEYS.SETTINGS)
  removeKey(KEYS.BATCHES)
  removeKey(KEYS.UNDO)
  removeKey(KEYS.META)
  return true
}

module.exports = {
  KEYS: KEYS,
  TX_PREFIX: TX_PREFIX,
  DATA_VERSION: DATA_VERSION,
  SCHEMA_VERSION: SCHEMA_VERSION,
  MAX_UNDO: MAX_UNDO,
  DEFAULT_DAV_CFG: DEFAULT_DAV_CFG,

  readKey: readKey,
  rawRead: rawRead,
  writeKey: writeKey,
  removeKey: removeKey,
  deepClone: deepClone,

  txKey: txKey,
  dataKeys: dataKeys,
  dumpKeys: dumpKeys,
  replaceKeys: replaceKeys,

  getMeta: getMeta,
  getAccounts: getAccounts,
  getCategories: getCategories,
  getBatches: getBatches,
  getMonth: getMonth,
  getAllTransactions: getAllTransactions,
  getLiveTransactions: getLiveTransactions,
  getAll: getAll,
  accountIndex: accountIndex,

  commit: commit,
  initLedger: initLedger,
  pendingImportInfo: pendingImportInfo,
  clearPendingImport: clearPendingImport,
  checkIntegrity: checkIntegrity,

  getUndoStack: getUndoStack,
  pushUndo: pushUndo,
  popUndo: popUndo,
  clearUndo: clearUndo,

  usage: usage,

  getDavConfig: getDavConfig,
  saveDavConfig: saveDavConfig,
  normalizeDavPath: normalizeDavPath,
  clearDavCredentials: clearDavCredentials,

  resetLedger: resetLedger
}
