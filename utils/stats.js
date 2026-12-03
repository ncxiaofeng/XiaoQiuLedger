// utils/stats.js
// 派生计算引擎：账户余额、净资产、月度统计。全部从 accounts + transactions 算出来。
//
// 【为什么一条派生数据都不存】
// 余额和月度结余是"可以从交易完全重建"的量。把它们存下来只有两个后果：
//   ① 写入路径要在多处保持同步，早晚有一处忘了更新 → 数据自己和自己矛盾
//   ② 出问题时要判断"是账错了还是缓存错了"，而正确答案永远是"不知道"
// 全量重算的代价是每次遍历一遍交易。2 万笔在 iPhone 上是毫秒级 ——
// 用这个代价换"不可能算错"，是这笔交易里最划算的一次。
//
// ============================================================================
// 【两条恒等式（本文件最重要的一条性质）】
//
// 先分清**两个不同的量**，它们是"净资产变化"这个词的两种含义，
// 混用会让所有验算永远对不上（我第一版就是这么错的）：
//
//   netWorthChange  = 月末净资产 − 月初净资产      ← 用户理解的"这个月净资产变多少"
//   txNetWorthDelta = Σ 当月交易的净资产影响        ← 只能由遍历交易得到
//
// 两者的差**恰好**是当月生效的期初余额：
//
//   A:  netWorthChange = txNetWorthDelta + openingImpact
//   B:  txNetWorthDelta = balance + adjustDelta
//
// 合起来就是：净资产变化 = 结余 + 当月调整 + 当月生效期初。
//
// 恒等式 B 按类型逐笔推导（每笔交易对净资产的影响 vs 它对结余的贡献）：
//   收入 income   → 净资产 +amount，结余 +amount          → 相等 ✓
//   支出 expense  → 净资产 −amount，结余 −amount          → 相等 ✓
//   退款 refund   → 净资产 +amount，结余 +amount（减项）   → 相等 ✓
//   转账 transfer → 净资产 0，结余 0                       → 相等 ✓
//   调整 adjust   → 净资产 Δ（任意），结余 0               → 差额就是 Δ
//
// 恒等式 A 里的 openingImpact 是我第一版漏掉的：期初余额不是交易，
// 不产生任何 tx，但它在 openingDate 当天会让净资产跳一下。
//
// ⚠️ 这一项最阴的地方在于：**它只在"新账户的期初日落在本月"时才非零**。
// 大部分月份账户都是老的，于是恒等式看起来成立，
// 直到某天你新建一个账户并把它往前设了几天，账目就对不上了。
// 这正是计划里列的"期初日在月中"那条边界 —— tests/stats.test.js 有三条用例钉着它。
//
// 这两条恒等式的用处：
//   ① 能被断言 —— tests/stats.test.js 拿 A 当交叉验算（月末−月初 与 遍历交易 是两条
//      完全独立的计算路径，结果必须吻合），拿 B 当按类型的推导验算
//   ② 解释了为什么"月末净资产 = 上月净资产 + 本月结余"是错的
//      （见 tests/accounting.test.js 里 9835 vs 9837，以及上面这个期初项）
//   ③ 给统计页一句能对用户说的话，例如
//      "本月净资产比结余少 5 元，因为你做了一次对账调整"
// ============================================================================

const date = require('./date.js')
const accounting = require('./accounting.js')

// ---------- 账户索引 ----------

function indexAccounts(accounts) {
  const byId = {}
  const list = Array.isArray(accounts) ? accounts : []
  for (let i = 0; i < list.length; i++) byId[list[i].id] = list[i]
  return byId
}

// ---------- 账户变动的窗口求和 ----------

// 把交易里所有 entries 按账户聚合成 Σdelta，只统计落在窗口内的。
//
// 窗口是**左开右闭**（from < date <= to），因为最常见的用法是
// "上月月末之后到本月月末" —— 左开正好避免把上月最后一天的变动算两次。
// from 传空表示从最早开始。
function entryTotals(txs, opts) {
  const o = opts || {}
  const totals = {}
  const list = Array.isArray(txs) ? txs : []
  for (let i = 0; i < list.length; i++) {
    const tx = list[i]
    // 软删除的墓碑：留着是为了撤销和未来的多设备合并，但绝不能参与计算
    if (!tx || tx.deleted) continue
    if (o.from && !(tx.date > o.from)) continue
    if (o.to && !(tx.date <= o.to)) continue
    const entries = tx.entries || []
    for (let j = 0; j < entries.length; j++) {
      const e = entries[j]
      totals[e.accountId] = (totals[e.accountId] || 0) + e.delta
    }
  }
  return totals
}

// 一个账户截至 asOf 的标量余额。
// 期初余额只在 asOf 达到 openingDate 之后才计入 ——
// 否则一个 2026-10-01 才开的账户会污染 2026-09 的净资产。
function scalarOf(account, txs, asOf) {
  if (!account) return 0
  let total = 0
  if (!account.openingDate || account.openingDate <= asOf) {
    total += num(account.openingBalance)
  }
  const totals = entryTotals(txs, { to: asOf })
  total += totals[account.id] || 0
  return total
}

// 所有账户的余额快照。一次遍历拿到全部，避免每账户各遍历一遍。
// 返回 { [accountId]: { account, scalar, impact } }
//   scalar = 账户自己的标量（资产是余额，负债是欠款）
//   impact = s × scalar，即这个账户对净资产的贡献
function balancesOf(accounts, txs, asOf) {
  const list = Array.isArray(accounts) ? accounts : []
  const totals = entryTotals(txs, { to: asOf })
  const out = {}
  for (let i = 0; i < list.length; i++) {
    const acc = list[i]
    let scalar = num(acc.openingBalance)
    // 期初还没生效的账户，期初余额记 0，但**交易仍照算** ——
    // 历史补录（把 8 月的账补到 9 月开的账户上）是用户的合理操作，
    // 拦住它比让它算进去更让人困惑。
    if (acc.openingDate && acc.openingDate > asOf) scalar = 0
    scalar += totals[acc.id] || 0
    let s = 0
    try { s = accounting.signOf(acc) } catch (e) { s = 0 }
    out[acc.id] = { account: acc, scalar: scalar, impact: s * scalar }
  }
  return out
}

// ---------- 净资产 ----------

// 截至 asOf 的资产总额 / 负债总额 / 净资产。
// 负债总额取**正数**（欠多少就是多少），净资产 = 资产 − 负债，
// 与用户要求的定义一致。
function netWorth(accounts, txs, asOf) {
  const bal = balancesOf(accounts, txs, asOf)
  let assets = 0, liabilities = 0
  Object.keys(bal).forEach(function (id) {
    const b = bal[id]
    if (!accounting.isAccountType(b.account.type)) return
    if (b.account.type === 'asset') assets += b.scalar
    else liabilities += b.scalar
  })
  return {
    assets: assets,
    liabilities: liabilities,
    net: assets - liabilities,
    asOf: asOf
  }
}

// ---------- 月度统计 ----------

// 某个月的收支与月末净资产。
//
// ⚠️ netWorthEnd 是**按该月最后一天重新算出来的**，绝不是
// "上月净资产 + 本月结余"。两者只在当月没有余额调整时偶然相等，
// 见文件头的恒等式。
function monthStats(accounts, txs, ym, opts) {
  const o = opts || {}
  const first = date.firstDayOfMonth(ym)
  const monthLast = date.lastDayOfMonth(ym)
  const asOf = date.isDateStr(o.asOf) && date.monthOf(o.asOf) === ym ? o.asOf : ''
  const last = asOf || monthLast
  const prevLast = date.addDays(first, -1)

  let income = 0, expense = 0, refund = 0, adjustDelta = 0
  let count = 0
  const list = Array.isArray(txs) ? txs : []
  const accountsById = indexAccounts(accounts)

  for (let i = 0; i < list.length; i++) {
    const tx = list[i]
    if (!tx || tx.deleted) continue
    if (date.monthOf(tx.date) !== ym) continue
    if (asOf && tx.date > asOf) continue
    count++
    const meta = accounting.typeMeta(tx.type)
    if (!meta) continue
    if (meta.counts === 'income') income += num(tx.amount)
    else if (meta.counts === 'expense') expense += num(tx.amount)
    else if (meta.counts === 'refund') refund += num(tx.amount)
    else if (tx.type === 'adjust') {
      adjustDelta += accounting.netWorthDelta(tx, accountsById)
    }
  }

  const expenseNet = expense - refund
  const end = netWorth(accounts, txs, last)
  const begin = netWorth(accounts, txs, prevLast)

  // 当月所有**交易**的净资产影响之和。
  //
  // ⚠️ 这个量**不等于**用户理解的"本月净资产变化"，因为它漏掉了
  // 当月生效的期初余额（期初余额不是交易，没有 tx 可遍历）。
  // 两个量必须分开命名，混用会让两条独立的验算路径永远对不上 ——
  // 我第一版就是混着写的，测试一次报了 6 处。
  let txNetWorthDelta = 0
  for (let i = 0; i < list.length; i++) {
    const tx = list[i]
    if (!tx || tx.deleted) continue
    if (date.monthOf(tx.date) !== ym) continue
    if (asOf && tx.date > asOf) continue
    txNetWorthDelta += accounting.netWorthDelta(tx, accountsById)
  }

  const openingImpact = openingImpactInMonth(accounts, ym, last)

  return {
    ym: ym,
    income: income,
    expense: expenseNet,
    expenseGross: expense,
    refund: refund,
    balance: income - expenseNet,

    // 净资产：月末 / 月初 / 变化
    netWorthEnd: end.net,
    assetsEnd: end.assets,
    liabilitiesEnd: end.liabilities,
    netWorthBegin: begin.net,
    // 用户理解的"本月净资产变化"= 月末 − 月初
    netWorthChange: end.net - begin.net,

    // 恒等式的两项，见文件头与 tests/stats.test.js：
    //   A: netWorthChange === txNetWorthDelta + openingImpact   （两条独立路径交叉验算）
    //   B: txNetWorthDelta === balance + adjustDelta            （按交易类型推导）
    txNetWorthDelta: txNetWorthDelta,
    openingImpact: openingImpact,
    adjustDelta: adjustDelta,

    // 与结余的差额。统计页用它给出一句能对用户说的话：
    // "本月净资产比结余多 200 元，来自新账户的期初余额 / 一次对账调整"
    gapFromBalance: (end.net - begin.net) - (income - expenseNet),

    count: count
  }
}

// ---------- 跨月聚合（季度 / 年度） ----------

// 把几个月的月度统计加起来。**季度和年度不是另算一套口径，就是月度相加** ——
// 这一点很要紧：如果给季度单独写一套统计逻辑，它和月度迟早会对不上，
// 而用户会以为其中一个在骗他。
//
// ⚠️ 只有两个量**不能相加**，必须取端点：
//   netWorthEnd   → 期间最后一个月月末的净资产
//   netWorthBegin → 期间第一个月月初的净资产
// 其余的量（收入/支出/结余/调整/期初影响/笔数）都是可加的。
//
// 净资产的"变化"用两端相减得到，不累加各月的 netWorthChange ——
// 虽然数学上等价（相邻月首尾相接会抵消），但两端相减直白得多，
// 而且万一某个月的 begin/end 不对称，累加会把这个错误藏起来。
function periodStats(accounts, txs, months, opts) {
  const o = opts || {}
  const asOf = date.isDateStr(o.asOf) ? o.asOf : ''
  const asOfYm = asOf ? date.monthOf(asOf) : ''
  const list = (Array.isArray(months) ? months : [])
    .filter(function (ym) { return date.isMonthStr(ym) })
    .filter(function (ym) { return !asOf || ym <= asOfYm })
    .sort()
  if (!list.length) return null

  const per = list.map(function (ym) {
    return monthStats(accounts, txs, ym, asOf && ym === asOfYm ? { asOf: asOf } : null)
  })
  const first = per[0]
  const last = per[per.length - 1]

  let income = 0, expense = 0, expenseGross = 0, refund = 0, count = 0
  let adjustDelta = 0, openingImpact = 0, txNetWorthDelta = 0
  for (let i = 0; i < per.length; i++) {
    income += per[i].income
    expense += per[i].expense
    expenseGross += per[i].expenseGross
    refund += per[i].refund
    count += per[i].count
    adjustDelta += per[i].adjustDelta
    openingImpact += per[i].openingImpact
    txNetWorthDelta += per[i].txNetWorthDelta
  }
  const balance = income - expense
  const netWorthChange = last.netWorthEnd - first.netWorthBegin

  return {
    ym: list[0],
    ymEnd: list[list.length - 1],
    months: list,
    monthCount: list.length,
    income: income,
    expense: expense,
    expenseGross: expenseGross,
    refund: refund,
    balance: balance,
    count: count,
    // 期间两端
    netWorthEnd: last.netWorthEnd,
    netWorthBegin: first.netWorthBegin,
    netWorthChange: netWorthChange,
    assetsEnd: last.assetsEnd,
    liabilitiesEnd: last.liabilitiesEnd,
    txNetWorthDelta: txNetWorthDelta,
    openingImpact: openingImpact,
    adjustDelta: adjustDelta,
    gapFromBalance: netWorthChange - balance
  }
}

// 一个月的第一天 / 最后一天那种边界的判断没必要在这里重复，
// 但"某个月属于哪个季度、这个季度有哪几个月"要有个唯一说法。
// 返回包含 ym 的那个季度的三个月（升序）。
function quarterMonths(ym) {
  const m = Number(String(ym || '').slice(5, 7))
  if (!(m >= 1 && m <= 12)) return []
  const year = String(ym).slice(0, 4)
  const startMonth = Math.floor((m - 1) / 3) * 3 + 1
  const out = []
  for (let i = 0; i < 3; i++) {
    const mm = startMonth + i
    out.push(year + '-' + (mm < 10 ? '0' + mm : String(mm)))
  }
  return out
}

// 包含 ym 的那一年的 12 个月
function yearMonths(ym) {
  const year = String(ym || '').slice(0, 4)
  if (!/^\d{4}$/.test(year)) return []
  const out = []
  for (let m = 1; m <= 12; m++) out.push(year + '-' + (m < 10 ? '0' + m : String(m)))
  return out
}

// 分类维度的支出构成。退款按它自己的分类冲减，跟月度支出口径一致。
// 返回 [{ category, amount, count }]，按金额降序。
function categoryBreakdown(accounts, txs, ym, opts) {
  const o = opts || {}
  const asOf = date.isDateStr(o.asOf) && date.monthOf(o.asOf) === ym ? o.asOf : ''
  const list = Array.isArray(txs) ? txs : []
  const map = {}
  for (let i = 0; i < list.length; i++) {
    const tx = list[i]
    if (!tx || tx.deleted) continue
    if (date.monthOf(tx.date) !== ym) continue
    if (asOf && tx.date > asOf) continue
    const meta = accounting.typeMeta(tx.type)
    if (!meta || !meta.counts) continue
    const key = tx.category || ''
    if (!map[key]) map[key] = { category: key, amount: 0, count: 0 }
    if (meta.counts === 'expense') { map[key].amount += num(tx.amount); map[key].count++ }
    else if (meta.counts === 'refund') { map[key].amount -= num(tx.amount); map[key].count++ }
  }
  const out = Object.keys(map).map(function (k) { return map[k] })
    .filter(function (x) { return x.amount !== 0 })
  out.sort(function (a, b) { return b.amount - a.amount })
  return out
}

// 跨月的分类构成：把区间内每个月的分类金额按名字加起来。
// （categoryBreakdown 只能吃一个月，季度/年度要自己合。）
function categoryBreakdownRange(accounts, txs, months, opts) {
  const o = opts || {}
  const asOf = date.isDateStr(o.asOf) ? o.asOf : ''
  const asOfYm = asOf ? date.monthOf(asOf) : ''
  const list = (Array.isArray(months) ? months : [])
    .filter(function (ym) { return date.isMonthStr(ym) })
    .filter(function (ym) { return !asOf || ym <= asOfYm })
  const map = {}
  for (let i = 0; i < list.length; i++) {
    const part = categoryBreakdown(accounts, txs, list[i], { asOf: asOf })
    for (let j = 0; j < part.length; j++) {
      const c = part[j]
      if (!map[c.category]) map[c.category] = { category: c.category, amount: 0, count: 0 }
      map[c.category].amount += c.amount
      map[c.category].count += c.count
    }
  }
  const out = Object.keys(map).map(function (k) { return map[k] })
    .filter(function (x) { return x.amount !== 0 })
  out.sort(function (a, b) { return b.amount - a.amount })
  return out
}

// 近 N 个月的收支趋势（含 endYm 当月），从旧到新。
// 统计页那根纯 WXSS 柱状图用它。
function monthlyTrend(accounts, txs, endYm, count) {
  const n = count || 12
  const out = []
  for (let i = n - 1; i >= 0; i--) {
    const ym = date.addMonths(endYm, -i)
    if (!ym) continue
    const st = monthStats(accounts, txs, ym)
    out.push({ ym: ym, income: st.income, expense: st.expense, balance: st.balance, netWorthEnd: st.netWorthEnd })
  }
  return out
}

// 当月"生效"的期初余额对净资产的合计影响。
//
// 期初余额不是交易，它不产生 tx，但会在 openingDate 当天让净资产跳一下。
// 恒等式里必须有这一项，否则"新建账户并把期初日前移到本月"这种操作
// 会让账目对不上而原因看不出来。
//
// 边界取**闭区间** [first, last]：期初日正好是本月 1 号或月末那天都算本月生效。
function openingImpactInMonth(accounts, ym, until) {
  const first = date.firstDayOfMonth(ym)
  const last = date.lastDayOfMonth(ym)
  const end = date.isDateStr(until) && until < last ? until : last
  const list = Array.isArray(accounts) ? accounts : []
  let total = 0
  for (let i = 0; i < list.length; i++) {
    const acc = list[i]
    const d = acc.openingDate
    if (!d || d < first || d > end) continue
    let s = 0
    try { s = accounting.signOf(acc) } catch (e) { s = 0 }
    total += s * num(acc.openingBalance)
  }
  return total
}

// 在给定月份列表里，找出**有交易**的那些月（按月倒序）。
// 明细页和统计页的月份切换器用它，好让用户不会在十几个空月份里翻页。
function monthsWithData(txs) {
  const set = {}
  const list = Array.isArray(txs) ? txs : []
  for (let i = 0; i < list.length; i++) {
    const tx = list[i]
    if (!tx || tx.deleted) continue
    const ym = date.monthOf(tx.date)
    if (date.isMonthStr(ym)) set[ym] = true
  }
  return Object.keys(set).sort().reverse()
}

function num(v) {
  return (typeof v === 'number' && isFinite(v)) ? v : 0
}

module.exports = {
  indexAccounts: indexAccounts,
  entryTotals: entryTotals,
  scalarOf: scalarOf,
  balancesOf: balancesOf,
  netWorth: netWorth,
  monthStats: monthStats,
  periodStats: periodStats,
  quarterMonths: quarterMonths,
  yearMonths: yearMonths,
  categoryBreakdownRange: categoryBreakdownRange,
  openingImpactInMonth: openingImpactInMonth,
  categoryBreakdown: categoryBreakdown,
  monthlyTrend: monthlyTrend,
  monthsWithData: monthsWithData
}
