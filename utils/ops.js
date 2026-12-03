// utils/ops.js
// 操作层：把 model（业务规则）和 store（持久化）组合成页面真正调用的 API。
//
// 分层是刻意的：
//   model.js   纯函数，只管"这笔交易合不合法、它让净资产变多少"
//   store.js   只管"键怎么摆、怎么原子地写进去"
//   ops.js     管"用户点了一下之后，该发生什么"—— 建交易、写分片、记撤销、维护月份索引
//
// 【每一次写操作都要做四件事，缺一不可】
//   ① 经过 model 构造 + 校验（不合法就别碰存储）
//   ② 在一个 commit 里完成（要么全成，要么全不成）
//   ③ 压一条撤销记录（用户误操作能退回去）
//   ④ 维护 meta.months 和 revision（跑偏了派生计算就会漏数据）
//
// 【撤销的语义】只撤销**最近一次**操作，不是给每笔账配一个撤销按钮。
// 撤销本身也可撤销（撤销栈是一条链）—— 靠的是每次操作记录"之前是什么样"。

const util = require('./util.js')
const date = require('./date.js')
const money = require('./money.js')
const accounting = require('./accounting.js')
const store = require('./store.js')
const stats = require('./stats.js')
const categories = require('../data/categories.js')

// ---------- 内部工具 ----------

// 按 id 合并：新的覆盖旧的，新的按顺序追加在后面。
// 分片的顺序就是明细页的默认顺序，所以追加而不是插入。
function mergeById(existing, incoming) {
  const list = Array.isArray(existing) ? existing.slice() : []
  const idx = {}
  for (let i = 0; i < list.length; i++) if (list[i] && list[i].id) idx[list[i].id] = i
  for (let j = 0; j < incoming.length; j++) {
    const t = incoming[j]
    if (t.id && idx[t.id] !== undefined) list[idx[t.id]] = t
    else list.push(t)
  }
  return list
}

// 把一批交易按月份铺进分片，并把 meta 一起更新好。
// 这是所有写路径的公共尾部 —— 只此一处维护 months 和 revision，
// 避免"某个入口忘了更新月份索引，导致那批账在明细页里看不见"。
function stageTransactions(stage, txs, opts) {
  const meta = stage.read(store.KEYS.META, null) || {}
  const months = Array.isArray(meta.months) ? meta.months.slice() : []
  const monthSet = {}
  for (let i = 0; i < months.length; i++) monthSet[months[i]] = true

  const byMonth = {}
  for (let i = 0; i < txs.length; i++) {
    const ym = date.monthOf(txs[i].date)
    if (!date.isMonthStr(ym)) {
      return { ok: false, error: 'bad-month', message: '交易日期算不出月份：' + txs[i].date }
    }
    if (!byMonth[ym]) byMonth[ym] = []
    byMonth[ym].push(txs[i])
  }

  const touchedMonths = Object.keys(byMonth).sort()
  for (let i = 0; i < touchedMonths.length; i++) {
    const ym = touchedMonths[i]
    const existing = stage.read(store.txKey(ym), [])
    stage.write(store.txKey(ym), mergeById(existing, byMonth[ym]))
    monthSet[ym] = true
  }

  if (opts && opts.dropMonths) {
    for (let i = 0; i < opts.dropMonths.length; i++) delete monthSet[opts.dropMonths[i]]
  }

  meta.months = Object.keys(monthSet).sort()
  meta.revision = (Number(meta.revision) || 0) + 1
  meta.updatedAt = new Date().toISOString()
  stage.write(store.KEYS.META, meta)

  return { ok: true, months: touchedMonths, revision: meta.revision }
}

// 找一个交易在哪个分片里。返回 { ym, list, tx, index } 或 null。
function locate(txId) {
  const meta = store.getMeta()
  const months = Array.isArray(meta.months) ? meta.months : []
  for (let i = 0; i < months.length; i++) {
    const list = store.getMonth(months[i])
    for (let j = 0; j < list.length; j++) {
      if (list[j] && list[j].id === txId) {
        return { ym: months[i], list: list, tx: list[j], index: j }
      }
    }
  }
  return null
}

function findTransaction(txId) {
  const hit = locate(txId)
  return hit ? hit.tx : null
}

// 撤销记录的形状。label 给界面显示（"已删除 午餐 · 撤销"）。
function undoEntry(kind, label, txIds, before) {
  return {
    opId: util.newId('op'),
    kind: kind,
    label: label,
    at: Date.now(),
    txIds: txIds || [],
    before: before || []      // [{ id, tx }]，tx 为 null 表示"当时不存在"
  }
}

// ---------- 交易 ----------

// 记一笔。input 直接透传给 accounting.buildTransaction，另外可以带 today / txById。
function addTransaction(input, opts) {
  const o = opts || {}
  const built = accounting.buildTransaction(Object.assign({}, input, {
    today: o.today,
    txById: o.txById
  }))
  if (!built.ok) return built

  const tx = built.tx
  const res = store.commit(function (stage) {
    return stageTransactions(stage, [tx])
  })
  if (!res.ok) return res

  if (o.skipUndo !== true) {
    store.pushUndo(undoEntry('add', accounting.describeTitle(tx, store.accountIndex()), [tx.id], []))
  }
  return { ok: true, tx: tx, revision: res.revision }
}

// 改一笔。oldId 必传；新的日期如果跨月，会同时改两个分片（仍在一个 commit 里）。
function updateTransaction(txId, input, opts) {
  const o = opts || {}
  const hit = locate(txId)
  if (!hit) return { ok: false, error: 'not-found', message: '找不到这笔交易' }

  const before = JSON.parse(JSON.stringify(hit.tx))
  const built = accounting.buildTransaction(Object.assign({}, input, {
    id: txId,
    createdAt: before.createdAt,
    rev: (Number(before.rev) || 1) + 1,
    today: o.today,
    txById: o.txById
  }))
  if (!built.ok) return built

  const next = built.tx
  const oldYm = hit.ym
  const newYm = date.monthOf(next.date)

  const res = store.commit(function (stage) {
    let dropMonths = []
    if (oldYm !== newYm) {
      // 跨月改日期：从旧分片里摘掉。旧分片空了就顺手从月份索引里删掉，
      // 否则 months 会积累一堆空月份，明细页的月份切换器会出现空白页。
      const oldList = (stage.read(store.txKey(oldYm), []) || []).filter(function (t) { return t.id !== txId })
      if (oldList.length === 0) {
        stage.remove(store.txKey(oldYm))
        dropMonths = [oldYm]
      } else {
        stage.write(store.txKey(oldYm), oldList)
      }
    }
    return stageTransactions(stage, [next], { dropMonths: dropMonths })
  })
  if (!res.ok) return res

  if (o.skipUndo !== true) {
    store.pushUndo(undoEntry('update', accounting.describeTitle(next, store.accountIndex()),
      [txId], [{ id: txId, tx: before }]))
  }
  return { ok: true, tx: next, revision: res.revision }
}

// 删一笔（软删除：写墓碑）。**不真删**，因为撤销和未来的多设备合并都依赖墓碑。
// 墓碑不参与任何计算（stats.entryTotals 里跳过），只是占一点空间。
function deleteTransaction(txId, opts) {
  const o = opts || {}
  const hit = locate(txId)
  if (!hit) return { ok: false, error: 'not-found', message: '找不到这笔交易' }

  const before = JSON.parse(JSON.stringify(hit.tx))
  const next = JSON.parse(JSON.stringify(hit.tx))
  next.deleted = true
  next.deletedAt = o.now || Date.now()
  next.rev = (Number(next.rev) || 1) + 1
  next.updatedAt = next.deletedAt

  const res = store.commit(function (stage) {
    return stageTransactions(stage, [next])
  })
  if (!res.ok) return res

  if (o.skipUndo !== true) {
    store.pushUndo(undoEntry('delete', accounting.describeTitle(before, store.accountIndex()),
      [txId], [{ id: txId, tx: before }]))
  }
  return { ok: true, tx: next, revision: res.revision }
}

// 恢复一笔被软删的（撤销删除 / 从"已删除"列表里找回）
function restoreTransaction(txId, opts) {
  const o = opts || {}
  const hit = locate(txId)
  if (!hit) return { ok: false, error: 'not-found', message: '找不到这笔交易' }

  const before = JSON.parse(JSON.stringify(hit.tx))
  const next = JSON.parse(JSON.stringify(hit.tx))
  delete next.deleted
  delete next.deletedAt
  next.rev = (Number(next.rev) || 1) + 1
  next.updatedAt = Date.now()

  const res = store.commit(function (stage) {
    return stageTransactions(stage, [next])
  })
  if (!res.ok) return res

  if (o.skipUndo !== true) {
    store.pushUndo(undoEntry('restore', accounting.describeTitle(next, store.accountIndex()),
      [txId], [{ id: txId, tx: before }]))
  }
  return { ok: true, tx: next, revision: res.revision }
}

// 彻底删除（连墓碑一起抹掉）。只给"清空墓碑"和"确认不要了"用 ——
// 这条路径**不可撤销**，所以调用方必须先让用户确认。
function purgeTransaction(txId) {
  const hit = locate(txId)
  if (!hit) return { ok: false, error: 'not-found', message: '找不到这笔交易' }
  const ym = hit.ym
  const res = store.commit(function (stage) {
    const rest = (stage.read(store.txKey(ym), []) || []).filter(function (t) { return t.id !== txId })
    if (rest.length === 0) {
      stage.remove(store.txKey(ym))
      return stageTransactions(stage, [], { dropMonths: [ym] })
    }
    stage.write(store.txKey(ym), rest)
    return stageTransactions(stage, [])
  })
  if (!res.ok) return res
  return { ok: true, revision: res.revision }
}

// 清掉所有墓碑。设置页的"清理已删除记录"用，能腾出空间。
// 返回清掉几笔。
function purgeTombstones() {
  const meta = store.getMeta()
  const months = Array.isArray(meta.months) ? meta.months.slice() : []
  let removed = 0
  const res = store.commit(function (stage) {
    const dropMonths = []
    for (let i = 0; i < months.length; i++) {
      const ym = months[i]
      const list = stage.read(store.txKey(ym), []) || []
      const live = list.filter(function (t) { return t && !t.deleted })
      if (live.length === list.length) continue
      removed += list.length - live.length
      if (live.length === 0) {
        stage.remove(store.txKey(ym))
        dropMonths.push(ym)
      } else {
        stage.write(store.txKey(ym), live)
      }
    }
    if (removed === 0) return { ok: false, error: 'nothing', message: '没有已删除的记录' }
    return stageTransactions(stage, [], { dropMonths: dropMonths })
  })
  if (!res.ok) return res
  store.clearUndo()   // 墓碑都没了，撤销栈里的"恢复"也没意义了
  return { ok: true, removed: removed, revision: res.revision }
}

// 复制上一笔：取最近一笔活着的交易，做成一条可以改的输入。
// 返回的是**输入**而不是交易，好让界面预填表单、用户改完金额再提交。
function lastTransactionAsInput(opts) {
  const o = opts || {}
  const list = store.getLiveTransactions()
  if (!list.length) return null
  // 按 (日期, createdAt, id) 倒序取最新 —— 明细页的排序键必须和这里一致，
  // 否则用户看到的第一条和"复制上一笔"复制的不是同一笔。
  const sorted = list.slice().sort(compareTxDesc)
  const tx = sorted[0]
  return {
    scene: sceneOfTx(tx),
    amount: tx.amount,
    from: null, to: null,     // 由界面用 entries 的账户去填
    category: tx.category,
    note: tx.note,
    date: tx.date,            // 界面可以改成今天
    sourceTx: tx
  }
}

// 从一笔交易反推它属于哪个场景。用于编辑时把表单切到正确的场景。
function sceneOfTx(tx) {
  const m = accounting.typeMeta(tx.type)
  if (!m) return 'expense'
  if (tx.type === 'adjust') return 'adjust'
  if (tx.type === 'income') return 'income'
  if (tx.type === 'refund') return 'refund'
  if (tx.type === 'expense') return tx.preset === 'fee' ? 'fee' : 'expense'
  if (tx.type === 'transfer') {
    // preset 是展示字段，但它是这里唯一能区分"转账/还款/借入/借出"的信息。
    // 认不出来就回落到通用的 transfer 场景（界面仍是合法的，只是文案泛一点）。
    switch (tx.preset) {
      case 'repay': return 'repay'
      case 'borrow': return 'borrow'
      case 'lend': return 'lend'
      case 'collect': return 'collect'
      default: return 'transfer'
    }
  }
  return 'expense'
}

// 明细页的排序键：(date, createdAt, id) 三层。
// 三层都要有，因为同一天可能有多笔、同一天同一秒也可能有多笔（导入时）。
// 加 id 是为了让排序**确定** —— 不确定的排序会让"复制上一笔"复制到别的账。
function compareTxDesc(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1
  const ca = Number(a.createdAt) || 0, cb = Number(b.createdAt) || 0
  if (ca !== cb) return cb - ca
  return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)
}

// ---------- 账户 ----------

// 账户的 type 创建之后**不可更改**。
//
// ⚠️ 这不是保守，是必须的：type 决定符号系数 s，而 s 反过来决定
// 全部历史 entries 的语义。把一个"借款"从负债改成资产，会让过去每一笔
// 借入的净资产影响从 0 变成 +2000 —— 历史报表会被静默改写，而且没有任何提示。
// 真要改，正确做法是停用旧账户、新建一个正确类型的、再做一笔转账。
const IMMUTABLE_ACCOUNT_FIELDS = ['type']

function addAccount(input) {
  const a = input || {}
  if (!accounting.isAccountType(a.type)) {
    return { ok: false, error: 'type', message: '请选择账户类型' }
  }
  const name = util.tidy(a.name)
  if (!name) return { ok: false, error: 'name', message: '请填写账户名称' }
  if (name.length > 20) return { ok: false, error: 'name', message: '账户名称最多 20 个字' }

  if (a.kind && accounting.kindMeta(a.kind) && accounting.kindMeta(a.kind).type !== a.type) {
    return { ok: false, error: 'kind', message: '账户种类与类型不匹配' }
  }

  const openingBalance = money.isCents(a.openingBalance) ? a.openingBalance : 0
  const openingDate = a.openingDate || date.todayStr()
  if (!date.isDateStr(openingDate)) {
    return { ok: false, error: 'openingDate', message: '期初日期格式不对' }
  }

  // 同名账户会给选择器造成歧义（两个"银行卡"分不清哪个是哪个）
  const accs = store.getAccounts()
  for (let i = 0; i < accs.length; i++) {
    if (accs[i].name === name && !accs[i].archived) {
      return { ok: false, error: 'dup-name', message: '已经有一个叫「' + name + '」的账户了' }
    }
  }

  const now = Date.now()
  const account = {
    id: util.newId('acc'),
    name: name,
    type: a.type,
    kind: a.kind || (a.type === 'asset' ? 'cash' : 'credit'),
    openingBalance: openingBalance,
    openingDate: openingDate,
    currency: 'CNY',            // v1 单币种，字段保留
    archived: false,
    note: util.tidy(a.note),
    createdAt: now,
    updatedAt: now
  }

  const res = store.commit(function (stage) {
    const list = stage.read(store.KEYS.ACCOUNTS, [])
    list.push(account)
    stage.write(store.KEYS.ACCOUNTS, list)
    const meta = stage.read(store.KEYS.META, {})
    meta.revision = (Number(meta.revision) || 0) + 1
    meta.updatedAt = new Date().toISOString()
    stage.write(store.KEYS.META, meta)
    return { ok: true }
  })
  if (!res.ok) return res
  return { ok: true, account: account }
}

function updateAccount(accountId, patch) {
  const p = patch || {}
  const accs = store.getAccounts()
  let target = null
  for (let i = 0; i < accs.length; i++) if (accs[i].id === accountId) target = accs[i]
  if (!target) return { ok: false, error: 'not-found', message: '找不到这个账户' }

  for (let i = 0; i < IMMUTABLE_ACCOUNT_FIELDS.length; i++) {
    const f = IMMUTABLE_ACCOUNT_FIELDS[i]
    if (p[f] !== undefined && p[f] !== target[f]) {
      return {
        ok: false, error: 'immutable',
        message: '账户类型不能修改 —— 它决定了过去每一笔账的记账方向。' +
          '需要换个类型的话，请停用这个账户、新建一个，再做一笔转账把余额搬过去。'
      }
    }
  }

  const next = JSON.parse(JSON.stringify(target))
  if (p.name !== undefined) {
    const name = util.tidy(p.name)
    if (!name) return { ok: false, error: 'name', message: '请填写账户名称' }
    for (let i = 0; i < accs.length; i++) {
      if (accs[i].id !== accountId && accs[i].name === name && !accs[i].archived) {
        return { ok: false, error: 'dup-name', message: '已经有一个叫「' + name + '」的账户了' }
      }
    }
    next.name = name
  }
  if (p.kind !== undefined) {
    const km = accounting.kindMeta(p.kind)
    if (km && km.type !== next.type) return { ok: false, error: 'kind', message: '账户种类与类型不匹配' }
    next.kind = p.kind
  }
  if (p.openingBalance !== undefined) {
    if (!money.isCents(p.openingBalance)) return { ok: false, error: 'openingBalance', message: '期初余额不是合法金额' }
    next.openingBalance = p.openingBalance
  }
  if (p.openingDate !== undefined) {
    if (!date.isDateStr(p.openingDate)) return { ok: false, error: 'openingDate', message: '期初日期格式不对' }
    // ⚠️ 把期初日期往后改会让早于它的既有交易变成"孤儿"（见 model 的 before-opening 检查）。
    // 这里拦下来，而不是改完之后让账目静默变错。
    const txs = store.getLiveTransactions()
    for (let i = 0; i < txs.length; i++) {
      if (txs[i].date >= p.openingDate) continue
      for (let j = 0; j < txs[i].entries.length; j++) {
        if (txs[i].entries[j].accountId === accountId) {
          return {
            ok: false, error: 'opening-date-conflict',
            message: '这个账户在 ' + txs[i].date + ' 已经有一笔账了，期初日期不能晚于它。' +
              '想改的话请先处理那笔交易。'
          }
        }
      }
    }
    next.openingDate = p.openingDate
  }
  if (p.note !== undefined) next.note = util.tidy(p.note)
  if (p.archived !== undefined) next.archived = !!p.archived
  next.updatedAt = Date.now()

  const res = store.commit(function (stage) {
    const list = stage.read(store.KEYS.ACCOUNTS, [])
    for (let i = 0; i < list.length; i++) if (list[i].id === accountId) list[i] = next
    stage.write(store.KEYS.ACCOUNTS, list)
    const meta = stage.read(store.KEYS.META, {})
    meta.revision = (Number(meta.revision) || 0) + 1
    meta.updatedAt = new Date().toISOString()
    stage.write(store.KEYS.META, meta)
    return { ok: true }
  })
  if (!res.ok) return res
  return { ok: true, account: next }
}

// 停用/启用。**停用不影响任何求和** —— 已停用账户的历史变动仍然计入净资产，
// 它只是从选择器里消失、在列表里折叠起来。这是必须的：
// 如果把停用账户排除出求和，净资产会凭空少一块。
function archiveAccount(accountId, archived) {
  return updateAccount(accountId, { archived: archived !== false })
}

// ---------- 对账 ----------

// 把账户余额调成实际值。界面传用户输入的实际余额（元字符串），这里解析成余额语义。
function adjustToBalance(accountId, actualInput, opts) {
  const parsed = money.parseBalance(actualInput)
  if (!parsed.ok) {
    const msg = parsed.error === 'empty' ? '请输入实际余额' : '实际余额不是合法数字'
    return { ok: false, error: parsed.error, message: msg }
  }
  const accs = store.getAccounts()
  let account = null
  for (let i = 0; i < accs.length; i++) if (accs[i].id === accountId) account = accs[i]
  if (!account) return { ok: false, error: 'not-found', message: '找不到这个账户' }

  const current = statsScalar(account, opts)
  return addTransaction(Object.assign({}, opts, {
    scene: 'adjust',
    accounts: accs,
    date: (opts && opts.date) || date.todayStr(),
    account: account,
    current: current,
    target: parsed.cents
  }), opts)
}

// 只为了拿当前余额。依赖方向是 ops → ledger → model，单向，没有环。
function statsScalar(account, opts) {
  const asOf = (opts && opts.asOf) || date.todayStr()
  return stats.scalarOf(account, store.getLiveTransactions(), asOf)
}

// ============================================================================
// 【账户余额的唯一入口：现在的余额】
//
// 用户**只知道"我现在有多少钱"**（打开手机银行就看见了），
// 不知道"三个月前那天有多少"。期初余额和期初日期都是**程序该算出来的中间量**。
// 让用户去填那两个，等于把计算推给人 —— 而且填错了会静默影响所有历史报表。
//
// 所以这里只有一个动作：告诉程序"这个账户现在有 X 元"，其余它自己推：
//   现在的余额 = 期初余额 + Σ(期初日之后的变动)
//   ⇒ 期初余额 = 现在的余额 − Σ(变动)
// 期初日期取"账户里最早那笔交易"和调用方给的 earliest 里更早的那个 ——
// 它必须 ≤ 最早的一笔，否则那笔会被校验器判成"早于开户日"而导不进去。
//
// ⚠️ 期初日期只往**前**挪，不往后：往后挪会让更早的账变成"孤儿"（updateAccount 也会拒）。
function setCurrentBalance(accountId, cents, opts) {
  const o = opts || {}
  if (!money.isCents(cents)) {
    return { ok: false, error: 'amount', message: '余额不是合法金额' }
  }
  const accs = store.getAccounts()
  let account = null
  for (let i = 0; i < accs.length; i++) if (accs[i].id === accountId) account = accs[i]
  if (!account) return { ok: false, error: 'not-found', message: '找不到这个账户' }

  const asOf = o.asOf || date.todayStr()
  const live = store.getLiveTransactions()

  let openingDate = date.isDateStr(account.openingDate) ? account.openingDate : asOf
  // ① 不能晚于这个账户最早的一笔（否则那笔会因为"早于开户日"被拒）
  let earliestTx = ''
  for (let i = 0; i < live.length; i++) {
    const t = live[i]
    for (let j = 0; j < (t.entries || []).length; j++) {
      if (t.entries[j].accountId !== accountId) continue
      if (!earliestTx || t.date < earliestTx) earliestTx = t.date
      break
    }
  }
  if (earliestTx && earliestTx < openingDate) openingDate = earliestTx
  // ② 调用方指定了更早的下界（导入时用账单最早那笔）
  if (o.earliest && date.isDateStr(o.earliest) && o.earliest < openingDate) openingDate = o.earliest

  // 期初余额 = 目标余额 − Σ(期初日之后的变动)。窗口是左开右闭，所以下界往前挪一天。
  const from = date.addDays(openingDate, -1)
  const totals = stats.entryTotals(live, { from: from, to: asOf })
  const opening = cents - (totals[accountId] || 0)

  const r = updateAccount(accountId, { openingBalance: opening, openingDate: openingDate })
  if (!r.ok) return r
  return {
    ok: true,
    account: r.account,
    openingBalance: opening,
    openingDate: openingDate,
    movedDate: openingDate !== account.openingDate,
    previousOpeningDate: account.openingDate
  }
}

// ---------- 批量改账户 ----------

// 把一批交易里**记在 A 账户上的那些分录**改记到 B 账户上。
//
// 【为什么改的是"分录"而不是整笔交易】转账是关键：一笔「零钱 → 建行」的转账里，
// 只有"零钱"那一侧属于零钱。筛"零钱"再改到"零钱通"，该改的只有转出那一侧 ——
// 整笔搬走会把"建行"那一侧也一起搬错，那笔转账就废了。
// 收支/退款/调整只有一个分录，蒸腾走整笔，效果一样。
//
// 【余额跟着走，不偷偷改期初】（这是刻意的选择）
// 搬完两个账户的余额会变：钱既然是从 B 出的，B 就该少这些。
// 另一种做法是"搬完把两个账户的期初都重算一遍、让'现在有多少钱'保持不变"，
// 但那样用户看到的现象是"我挪了 500 块过去，那个账户还是 0.00" —— 什么都没发生，
// 而他明明做了一件事。改成"如实搬家"之后，撤销也能干净地把两边都还原回去。
// 想改成"现在有多少钱"该去账户页改余额（那是余额唯一的入口，见 setCurrentBalance）。
//
// 【期初日期】目标账户的期初日期如果比要搬过去的账还晚，那些账会被校验拦下
// （"日期早于开户日"）。所以先把期初日期往前挪到最早那一笔之前 ——
// **期初余额一个字节都不动**：搬过去的账就是这张卡的流水，余额自然跟着它走。
// （注意这里和导入流程不同：导入是"历史要解释今天，但今天的钱不能变"，
//   这里是你主动在改历史归属，余额该跟着历史走。）
//
// 返回 { ok, moved, skipped: [{txId, reason}], openingDateMoved, revision }
function moveAccountEntries(txIds, fromAccountId, toAccountId, opts) {
  const o = opts || {}
  const ids = Array.isArray(txIds) ? txIds : []
  if (!fromAccountId || !toAccountId) {
    return { ok: false, error: 'bad-args', message: '得说清从哪个账户改到哪个账户' }
  }
  if (fromAccountId === toAccountId) {
    return { ok: false, error: 'same', message: '目标就是原来那个账户，不用改' }
  }
  const accs = store.getAccounts()
  let from = null
  let to = null
  for (let i = 0; i < accs.length; i++) {
    if (accs[i].id === fromAccountId) from = accs[i]
    if (accs[i].id === toAccountId) to = accs[i]
  }
  if (!from) return { ok: false, error: 'not-found', message: '找不到原来那个账户' }
  if (!to) return { ok: false, error: 'not-found', message: '找不到目标账户' }

  const today = o.today || date.todayStr()
  const live = store.getLiveTransactions()
  const byId = {}
  for (let i = 0; i < live.length; i++) byId[live[i].id] = live[i]

  const prepared = []
  const before = []
  const skipped = []
  let earliest = ''

  for (let i = 0; i < ids.length; i++) {
    const tx = byId[ids[i]]
    if (!tx) continue
    const entries = Array.isArray(tx.entries) ? tx.entries : []
    let touched = false
    // ⚠️ 分录的形状是 { accountId, delta } —— **没有 dir 字段**。
    // delta 只按"进/出"定符号（出为负），账户类型的那一半符号由 s 在算余额时乘。
    // 所以改账户时 delta **原样保留**：一笔"从 A 出去 500"改记到信用卡上，
    // 含义自然变成"信用卡欠款 +500"，这正是"钱换了个出处"该有的样子。
    // （我第一版按 {accountId, dir} 抄字段，把 delta 丢了 —— 校验当场报
    //   "第 1 条变动的金额不是合法整数分：undefined"，属于侥幸没写进存储。）
    const nextEntries = entries.map(function (en) {
      if (en.accountId !== fromAccountId) return Object.assign({}, en)
      touched = true
      return Object.assign({}, en, { accountId: toAccountId })
    })
    if (!touched) continue

    // 转账两侧撞成同一个账户 = 自己转给自己，引擎会拒。在**搬之前**就拦住，
    // 并且说清是哪一笔，而不是让整批失败。
    const seen = {}
    let clash = false
    for (let k = 0; k < nextEntries.length; k++) {
      if (seen[nextEntries[k].accountId]) clash = true
      seen[nextEntries[k].accountId] = true
    }
    if (clash) {
      skipped.push({ txId: tx.id, where: accounting.describeTitle(tx, store.accountIndex()), reason: '改完会变成"同一个账户转给自己"' })
      continue
    }

    const next = JSON.parse(JSON.stringify(tx))
    next.entries = nextEntries
    next.rev = (Number(tx.rev) || 1) + 1
    next.updatedAt = o.now || Date.now()
    prepared.push({ tx: next, before: JSON.parse(JSON.stringify(tx)) })
    if (!earliest || tx.date < earliest) earliest = tx.date
  }

  if (!prepared.length) {
    return {
      ok: false, error: 'nothing',
      message: skipped.length
        ? ('这些账改不了：' + skipped[0].reason)
        : ('这批里没有记在「' + from.name + '」上的账'),
      skipped: skipped
    }
  }

  // ① 校验。**必须在校验之前就把"期初日期要往前挪"这件事算进去** ——
  // 否则搬过去的账会被"日期早于开户日"整批拦下，而要是先真去挪了日期，
  // 一旦复核不过就留下一处谁也没要求的改动（我第一版就是这样：
  // 整批失败、账户的期初日期却已经被挪了）。
  // 所以校验用一张**假设的**账户表：目标账户的期初日期按将要变成的样子给。
  const needMoveDate = !!(earliest && date.isDateStr(to.openingDate) && to.openingDate > earliest)
  const accIndex = store.accountIndex()
  if (needMoveDate) {
    const ghost = JSON.parse(JSON.stringify(to))
    ghost.openingDate = earliest
    accIndex[toAccountId] = ghost
  }
  const validator = require('./validator.js')
  for (let i = 0; i < prepared.length; i++) {
    const t = prepared[i].tx
    const v = validator.validateTransaction(t, accIndex, { today: today })
    if (!v.ok) {
      skipped.push({ txId: t.id, where: accounting.describeTitle(t, accIndex), reason: v.errors[0].message })
      prepared[i].skip = true
    }
  }
  const write = prepared.filter(function (p) { return !p.skip })
  if (!write.length) {
    return {
      ok: false, error: 'invalid',
      message: '这些账改不过去：' + (skipped[0] ? skipped[0].reason : ''),
      skipped: skipped
    }
  }

  // ② 期初日期往前挪（**只挪日期**，期初余额一个字节都不动：搬过去的账
  //    就是这张卡的流水，余额该跟着它走 —— 见函数头那段）
  let openingDateMoved = false
  if (needMoveDate) {
    const r = updateAccount(toAccountId, { openingDate: earliest })
    if (!r.ok) return r
    openingDateMoved = true
  }

  // ③ 一次写入
  const res = store.commit(function (stage) {
    return stageTransactions(stage, write.map(function (p) { return p.tx }))
  })
  if (!res.ok) return res

  if (o.skipUndo !== true) {
    // 用 'update' 这一种：撤销就是"把这些账还原成搬之前的样子"，
    // 和"编辑一笔再撤销"是同一条路径（ops.undo 里那个分支）。期初日期**不用**还原：
    // 它只是被往前挪了，而往前挪不会让任何一笔账变成孤儿。
    store.pushUndo(undoEntry('update',
      '把 ' + write.length + ' 笔从「' + from.name + '」改到「' + to.name + '」',
      write.map(function (p) { return p.tx.id }),
      write.map(function (p) { return { id: p.tx.id, tx: p.before } })))
  }

  return {
    ok: true,
    moved: write.length,
    skipped: skipped,
    openingDateMoved: openingDateMoved,
    revision: res.revision
  }
}

// ---------- 撤销 ----------

// 撤销最近一次操作。返回 { ok, undone: {kind, label} }。
// 撤销本身不再压新的撤销记录（否则会无限循环）。
function undo() {
  const top = store.popUndo()
  if (!top) return { ok: false, error: 'empty', message: '没有可撤销的操作' }

  if (top.kind === 'add') {
    for (let i = 0; i < top.txIds.length; i++) deleteTransaction(top.txIds[i], { skipUndo: true })
    return { ok: true, undone: top }
  }
  if (top.kind === 'delete') {
    for (let i = 0; i < top.txIds.length; i++) restoreTransaction(top.txIds[i], { skipUndo: true })
    return { ok: true, undone: top }
  }
  if (top.kind === 'update' || top.kind === 'restore') {
    // 还原到"之前那一版"。直接写回旧对象而不是走 buildTransaction ——
    // 旧对象本来就是合法的（它曾经被校验过），再构造一遍反而可能因为
    // 账户在期间被停用之类的原因失败。
    const before = top.before || []
    const res = store.commit(function (stage) {
      const txs = []
      for (let i = 0; i < before.length; i++) {
        if (!before[i].tx) continue
        const t = JSON.parse(JSON.stringify(before[i].tx))
        t.rev = (Number(t.rev) || 1) + 1
        t.updatedAt = Date.now()
        txs.push(t)
      }
      return stageTransactions(stage, txs)
    })
    if (!res.ok) return res
    return { ok: true, undone: top }
  }
  if (top.kind === 'import') {
    // 整批撤销：把这一批的交易全部墓碑化
    for (let i = 0; i < top.txIds.length; i++) deleteTransaction(top.txIds[i], { skipUndo: true })
    return { ok: true, undone: top }
  }
  return { ok: false, error: 'unknown-kind', message: '不认识的操作类型：' + top.kind }
}

// ---------- 导入批次 ----------

// 批量导入。**整批原子写入**：要么全进，要么全不进。
//
// 跨月的批次会写多个分片，而多分片写入不是单键原子 ——
// 所以先写一个 pendingImport 标记，写完各月分片之后再清掉它。
// 启动时若发现残留标记，说明上次导入没走完（小程序被杀、存储写满），
// 界面据此提示用户"上次导入没完成"，并给出整批回滚的入口。
function importBatch(txs, meta) {
  if (!Array.isArray(txs) || txs.length === 0) {
    return { ok: false, error: 'empty', message: '没有要导入的记录' }
  }
  const batchId = util.newId('batch')
  const now = Date.now()

  const prepared = []
  for (let i = 0; i < txs.length; i++) {
    const t = txs[i]
    const c = JSON.parse(JSON.stringify(t))
    c.importBatchId = batchId
    c.source = c.source || 'import'
    prepared.push(c)
  }

  const months = {}
  for (let i = 0; i < prepared.length; i++) months[date.monthOf(prepared[i].date)] = true
  const monthList = Object.keys(months).sort()

  const batch = {
    id: batchId,
    at: now,
    source: (meta && meta.source) || '',
    fileName: (meta && meta.fileName) || '',
    label: (meta && meta.label) || '',
    txIds: prepared.map(function (t) { return t.id }),
    monthCount: monthList.length
  }

  const res = store.commit(function (stage) {
    // 1. 先立标记
    const m0 = stage.read(store.KEYS.META, {})
    m0.pendingImport = { batchId: batchId, months: monthList, at: now, count: prepared.length }
    stage.write(store.KEYS.META, m0)

    // 2. 写分片
    const r = stageTransactions(stage, prepared)
    if (!r.ok) return r

    // 3. 记批次
    const batches = stage.read(store.KEYS.BATCHES, [])
    batches.unshift(batch)
    stage.write(store.KEYS.BATCHES, batches)

    // 4. 清标记（stage 里 meta 已经是同一个对象，直接改）
    const m1 = stage.read(store.KEYS.META, {})
    m1.pendingImport = null
    stage.write(store.KEYS.META, m1)

    return { ok: true }
  })

  if (!res.ok) return res

  store.pushUndo(undoEntry('import',
    (batch.label || '导入') + ' ' + prepared.length + ' 笔', batch.txIds, []))
  return { ok: true, batchId: batchId, count: prepared.length, months: monthList, revision: res.revision }
}

// 整批撤销（从批次列表里点"撤销这一批"）
function undoBatch(batchId) {
  const batches = store.getBatches()
  let batch = null
  for (let i = 0; i < batches.length; i++) if (batches[i].id === batchId) batch = batches[i]
  if (!batch) return { ok: false, error: 'not-found', message: '找不到这个导入批次' }

  let done = 0
  for (let i = 0; i < batch.txIds.length; i++) {
    const r = deleteTransaction(batch.txIds[i], { skipUndo: true })
    if (r.ok) done++
  }

  const res = store.commit(function (stage) {
    const list = (stage.read(store.KEYS.BATCHES, []) || []).filter(function (b) { return b.id !== batchId })
    stage.write(store.KEYS.BATCHES, list)
    const meta = stage.read(store.KEYS.META, {})
    meta.revision = (Number(meta.revision) || 0) + 1
    meta.updatedAt = new Date().toISOString()
    stage.write(store.KEYS.META, meta)
    return { ok: true }
  })
  if (!res.ok) return res
  return { ok: true, removed: done, total: batch.txIds.length }
}

// 半途而废的导入回滚（启动时用户点了"回滚"）
function rollbackPendingImport() {
  const p = store.pendingImportInfo()
  if (!p) return { ok: false, error: 'nothing', message: '没有未完成的导入' }
  const batches = store.getBatches()
  for (let i = 0; i < batches.length; i++) {
    if (batches[i].id === p.batchId) {
      const r = undoBatch(p.batchId)
      store.clearPendingImport()
      return r
    }
  }
  // 批次没记上，只能按标记里的月份清 —— 但那样会误删用户自己的账。
  // 所以清标记 + 如实报告，让用户自己去明细页核对处理。
  store.clearPendingImport()
  return {
    ok: true, removed: 0, total: p.count, uncertain: true,
    message: '上次导入写到一半就中断了。批次记录没写成功，无法精确定位是哪几笔 —— ' +
      '请在明细页按日期核对 ' + (p.months || []).join('、') + ' 的记录。'
  }
}

// ---------- 设置 ----------

function getSettings() {
  const s = store.readKey(store.KEYS.SETTINGS, {})
  return Object.assign({
    theme: 'auto',
    lastAccountId: '',        // 记住上次用的账户，连续记账时省一次选择
    lastCategory: '',
    recentCategories: [],     // 最近用过的分类，最多 8 个
    recentAccounts: [],
    onboarded: false
  }, s)
}

function saveSettings(patch) {
  const next = Object.assign(getSettings(), patch || {})
  if (['auto', 'light', 'dark'].indexOf(next.theme) < 0) next.theme = 'auto'
  if (!Array.isArray(next.recentCategories)) next.recentCategories = []
  if (!Array.isArray(next.recentAccounts)) next.recentAccounts = []
  next.recentCategories = next.recentCategories.slice(0, 8)
  next.recentAccounts = next.recentAccounts.slice(0, 8)
  store.writeKey(store.KEYS.SETTINGS, next)
  return next
}

// 记完一笔之后调用：更新"最近用过的账户 / 分类"。
// 这是"智能补全"能省事的关键 —— 连续记账时第二笔基本不用选账户。
function rememberUsage(tx) {
  const s = getSettings()
  const cats = s.recentCategories.slice()
  const accs = s.recentAccounts.slice()

  if (tx.category) {
    const i = cats.indexOf(tx.category)
    if (i >= 0) cats.splice(i, 1)
    cats.unshift(tx.category)
  }
  for (let j = 0; j < tx.entries.length; j++) {
    const id = tx.entries[j].accountId
    const k = accs.indexOf(id)
    if (k >= 0) accs.splice(k, 1)
    accs.unshift(id)
  }

  return saveSettings({
    recentCategories: cats.slice(0, 8),
    recentAccounts: accs.slice(0, 8),
    lastCategory: tx.category || s.lastCategory,
    lastAccountId: tx.entries.length ? tx.entries[0].accountId : s.lastAccountId
  })
}

// ---------- 分类 ----------

function addCategory(name, kind) {
  const n = util.tidy(name)
  if (!n) return { ok: false, error: 'name', message: '请填写分类名称' }
  if (n.length > 12) return { ok: false, error: 'name', message: '分类名称最多 12 个字' }
  const list = store.getCategories()
  for (let i = 0; i < list.length; i++) {
    if (list[i].name === n) return { ok: false, error: 'dup', message: '已经有这个分类了' }
  }
  const cat = { id: util.newId('cat'), name: n, kind: kind || 'expense', order: list.length }
  list.push(cat)
  if (!store.writeKey(store.KEYS.CATEGORIES, list)) {
    return { ok: false, error: 'storage-full', message: '存储空间不足，分类没保存' }
  }
  return { ok: true, category: cat }
}

// 首次启动时把默认分类表写进去。
//
// 【调用时机由调用方负责】app.js 只在 store.initLedger() 返回 true（账本刚创建）
// 时调它。**不做"分类为空就自动补"** —— 用户把分类删光是用户自己的选择，
// 下次启动又被塞回来会很烦。
// 下面那个"已有分类就绝不覆盖"是防御性检查，防的是调用方写错时机，
// 不是用来实现"自动补全"的。
function seedDefaultCategories() {
  const list = store.getCategories()
  if (list.length) return { ok: true, seeded: 0 }
  const fresh = categories.defaultCategories()
  if (!store.writeKey(store.KEYS.CATEGORIES, fresh)) {
    return { ok: false, error: 'storage-full', message: '存储空间不足，默认分类没写入' }
  }
  return { ok: true, seeded: fresh.length }
}

function removeCategory(catId) {
  const list = store.getCategories().filter(function (c) { return c.id !== catId })
  if (!store.writeKey(store.KEYS.CATEGORIES, list)) {
    return { ok: false, error: 'storage-full', message: '存储空间不足' }
  }
  return { ok: true }
}

module.exports = {
  IMMUTABLE_ACCOUNT_FIELDS: IMMUTABLE_ACCOUNT_FIELDS,

  addTransaction: addTransaction,
  updateTransaction: updateTransaction,
  deleteTransaction: deleteTransaction,
  restoreTransaction: restoreTransaction,
  purgeTransaction: purgeTransaction,
  purgeTombstones: purgeTombstones,
  findTransaction: findTransaction,

  lastTransactionAsInput: lastTransactionAsInput,
  sceneOfTx: sceneOfTx,
  compareTxDesc: compareTxDesc,
  mergeById: mergeById,

  addAccount: addAccount,
  updateAccount: updateAccount,
  archiveAccount: archiveAccount,
  adjustToBalance: adjustToBalance,
  setCurrentBalance: setCurrentBalance,
  moveAccountEntries: moveAccountEntries,

  undo: undo,

  importBatch: importBatch,
  undoBatch: undoBatch,
  rollbackPendingImport: rollbackPendingImport,

  getSettings: getSettings,
  saveSettings: saveSettings,
  rememberUsage: rememberUsage,

  seedDefaultCategories: seedDefaultCategories,
  addCategory: addCategory,
  removeCategory: removeCategory
}
