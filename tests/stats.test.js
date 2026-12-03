// tests/stats.test.js
// 派生计算的自检：余额、净资产、月度统计。
//
//   用法： node tests/stats.test.js
//
// 重点守五件事：
//   1. 恒等式 净资产变化 = 结余 + 当月调整 + 当月生效期初
//      （三项都要有，尤其最后一项 —— 它只在"新账户的期初日落在本月"时出现）
//   2. 月末净资产单独重算，绝不等于"上月净资产 + 本月结余"
//   3. 期初余额在 openingDate 生效之前不得计入
//   4. 软删除的墓碑不参与任何计算
//   5. 历史补录、修改、删除之后，受影响的每一处统计自动跟着变

const money = require('../utils/money.js')
const accounting = require('../utils/accounting.js')
const stats = require('../utils/stats.js')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

function Y(s) {
  const t = String(s)
  if (Number(t) === 0) return 0
  const neg = t.charAt(0) === '-'
  const p = money.parseAmount(neg ? t.slice(1) : t)
  if (!p.ok) throw new Error('测试金额字面量非法：' + s)
  return neg ? -p.cents : p.cents
}

// ---------- 场景账户 ----------
// 三个 1 月 1 日开的老账户 + 一个 3 月 15 日才开的新账户。
// 新账户是刻意放在月中的：它让"当月生效的期初余额"那一项非零，
// 从而把恒等式第三项逼出来。
const ACCOUNTS = [
  { id: 'a-cash', name: '现金', type: 'asset', kind: 'cash', openingBalance: Y(1000), openingDate: '2026-01-01' },
  { id: 'a-bank', name: '银行卡', type: 'asset', kind: 'bank', openingBalance: Y(5000), openingDate: '2026-01-01' },
  { id: 'l-credit', name: '信用卡', type: 'liability', kind: 'credit', openingBalance: Y(0), openingDate: '2026-01-01' },
  { id: 'a-new', name: '新账户', type: 'asset', kind: 'bank', openingBalance: Y(200), openingDate: '2026-03-15' }
]

function byId() {
  const m = {}
  ACCOUNTS.forEach(function (a) { m[a.id] = a })
  return m
}

function acc(id) {
  for (let i = 0; i < ACCOUNTS.length; i++) if (ACCOUNTS[i].id === id) return ACCOUNTS[i]
  return null
}

function build(scene, date, opts) {
  const r = accounting.buildTransaction(Object.assign({
    scene: scene, accounts: ACCOUNTS, date: date, now: 1000
  }, opts || {}))
  if (!r.ok) throw new Error('构造失败 ' + scene + ' @' + date + '：' + r.message)
  return r.tx
}

let TXS = []

try {
  // ============================================================
  section('基础：余额与净资产')
  // ============================================================

  TXS.push(build('income', '2026-01-05', { amount: Y(8000), to: acc('a-bank') }))
  TXS.push(build('expense', '2026-01-20', { amount: Y(100), from: acc('a-cash') }))
  TXS.push(build('expense', '2026-02-10', { amount: Y(200), from: acc('l-credit') }))   // 信用卡消费
  TXS.push(build('transfer', '2026-02-20', { amount: Y(200), from: acc('a-bank'), to: acc('l-credit') })) // 还款
  TXS.push(build('adjust', '2026-02-25', { account: acc('a-cash'), current: Y(900), target: Y(895) }))
  TXS.push(build('expense', '2026-03-02', { amount: Y(50), from: acc('a-cash') }))

  // 单账户余额
  eq(stats.scalarOf(acc('a-cash'), TXS, '2026-01-31'), Y(900), '现金 1 月末：1000 − 100')
  eq(stats.scalarOf(acc('a-bank'), TXS, '2026-01-31'), Y(13000), '银行卡 1 月末：5000 + 8000')
  eq(stats.scalarOf(acc('a-cash'), TXS, '2026-02-28'), Y(895), '现金 2 月末：900 − 5（对账调整）')
  eq(stats.scalarOf(acc('l-credit'), TXS, '2026-02-28'), Y(0), '信用卡 2 月末：消费 200 − 还款 200')
  eq(stats.scalarOf(acc('a-new'), TXS, '2026-03-31'), Y(200), '新账户 3 月末：期初 200 已生效')

  // 期初余额的生效门控
  eq(stats.scalarOf(acc('a-new'), TXS, '2026-03-14'), Y(0), '新账户期初日**前一天**：期初不生效')
  eq(stats.scalarOf(acc('a-new'), TXS, '2026-03-15'), Y(200), '新账户期初日**当天**：期初生效（闭区间）')
  eq(stats.scalarOf(acc('a-new'), TXS, '2026-02-28'), Y(0), '新账户在它开户之前：0，不污染 2 月净资产')

  // 净资产
  const nwJan = stats.netWorth(ACCOUNTS, TXS, '2026-01-31')
  eq(nwJan.assets, Y(13900), '1 月末资产：现金 900 + 银行卡 13000')
  eq(nwJan.liabilities, Y(0), '1 月末负债：0')
  eq(nwJan.net, Y(13900), '1 月末净资产 13900')

  const nwFeb = stats.netWorth(ACCOUNTS, TXS, '2026-02-28')
  eq(nwFeb.assets, Y(13695), '2 月末资产：895 + 12800')
  eq(nwFeb.net, Y(13695), '2 月末净资产 13695')

  const nwMar = stats.netWorth(ACCOUNTS, TXS, '2026-03-31')
  eq(nwMar.assets, Y(13845), '3 月末资产：845 + 12800 + 200')
  eq(nwMar.net, Y(13845), '3 月末净资产 13845')

  eq(stats.netWorth(ACCOUNTS, TXS, '2025-12-31').net, Y(0), '有账户之前的时点：净资产 0')

  // ============================================================
  section('月度统计与恒等式')
  // ============================================================

  const jan = stats.monthStats(ACCOUNTS, TXS, '2026-01')
  eq(jan.income, Y(8000), '1 月收入 8000')
  eq(jan.expense, Y(100), '1 月支出 100')
  eq(jan.balance, Y(7900), '1 月结余 7900')
  eq(jan.netWorthEnd, Y(13900), '1 月末净资产 13900')
  eq(jan.netWorthChange, Y(13900), '1 月净资产变化 13900（从零开始 + 期初 6000）')

  const feb = stats.monthStats(ACCOUNTS, TXS, '2026-02')
  eq(feb.income, Y(0), '2 月收入 0')
  eq(feb.expense, Y(200), '2 月支出 200（信用卡消费计入支出）')
  eq(feb.balance, Y(-200), '2 月结余 −200')
  eq(feb.netWorthEnd, Y(13695), '2 月末净资产 13695')
  eq(feb.netWorthChange, Y(-205), '2 月净资产变化 −205')
  eq(feb.adjustDelta, Y(-5), '2 月调整合计 −5')

  const mar = stats.monthStats(ACCOUNTS, TXS, '2026-03')
  eq(mar.income, Y(0), '3 月收入 0')
  eq(mar.expense, Y(50), '3 月支出 50')
  eq(mar.balance, Y(-50), '3 月结余 −50')
  eq(mar.netWorthEnd, Y(13845), '3 月末净资产 13845')
  eq(mar.netWorthChange, Y(150), '3 月净资产变化 150')
  eq(mar.openingImpact, Y(200), '3 月生效的期初余额 +200（新账户 3-15 开户）')

  // ---- 恒等式 A：月末−月初 === 遍历交易 + 期初生效（两条独立路径交叉验算）----
  // 左边来自"在不同日期各算一次净资产"，右边来自"逐笔累加交易的净资产影响"。
  // 两者走的是完全不同的代码路径，吻合才说明两边都对。
  ;[jan, feb, mar].forEach(function (st) {
    eq(st.netWorthChange, st.txNetWorthDelta + st.openingImpact,
      st.ym + ' 恒等式A：月末−月初 = Σ交易净资产影响 + 当月生效期初')
  })

  // ---- 恒等式 B：遍历交易 === 结余 + 调整（按交易类型的推导验算）----
  ;[jan, feb, mar].forEach(function (st) {
    eq(st.txNetWorthDelta, st.balance + st.adjustDelta,
      st.ym + ' 恒等式B：Σ交易净资产影响 = 结余 + 当月调整')
  })

  // ---- 合并形式：净资产变化 = 结余 + 调整 + 期初生效 ----
  ;[jan, feb, mar].forEach(function (st) {
    eq(st.netWorthChange, st.balance + st.adjustDelta + st.openingImpact,
      st.ym + ' 净资产变化 = 结余 + 调整 + 期初生效')
  })

  // ---- 3 月这条是本文件存在的头号理由 ----
  check(mar.netWorthChange !== mar.balance,
    '3 月净资产变化(150) ≠ 结余(−50)：差额 200 全部来自当月生效的期初余额')
  check(mar.netWorthChange - mar.balance === mar.openingImpact,
    '差额恰好等于当月生效的期初余额 —— 恒等式第三项不是摆设')

  // ============================================================
  section('"月末净资产 = 上月净资产 + 本月结余" 是错的')
  // ============================================================
  // 这是记账 App 里最经典的一个错误算法。三条独立的反例：
  check(feb.netWorthEnd !== feb.netWorthBegin + feb.balance,
    '2 月：月末净资产 ≠ 上月净资产 + 结余（差在 −5 的对账调整）')
  check(mar.netWorthEnd !== mar.netWorthBegin + mar.balance,
    '3 月：月末净资产 ≠ 上月净资产 + 结余（差在 +200 的期初生效）')
  check(jan.netWorthEnd !== jan.netWorthBegin + jan.balance,
    '1 月：月末净资产 ≠ 上月净资产 + 结余（差在 +6000 的期初生效）')
  note('三个月全部不成立 —— 这个错误算法只在"当月既无调整又无新账户"时才偶然对')

  // ============================================================
  section('无流水月份')
  // ============================================================

  const apr = stats.monthStats(ACCOUNTS, TXS, '2026-04')
  eq(apr.income, Y(0), '4 月收入 0')
  eq(apr.expense, Y(0), '4 月支出 0')
  eq(apr.balance, Y(0), '4 月结余 0')
  eq(apr.count, 0, '4 月没有交易')
  eq(apr.netWorthEnd, Y(13845), '4 月末净资产延续 3 月（无流水不改变净资产）')
  eq(apr.netWorthChange, Y(0), '4 月净资产变化 0')
  eq(apr.netWorthBegin, Y(13845), '4 月月初净资产 = 3 月末净资产')

  // 一年前还没有任何账户
  const old = stats.monthStats(ACCOUNTS, TXS, '2025-06')
  eq(old.netWorthEnd, Y(0), '还没有账户的月份：净资产 0，不是崩溃')

  // ============================================================
  section('历史补录')
  // ============================================================
  // 往 1 月补一笔，1/2/3 月的每一处统计都必须跟着变。
  const before = {
    janExpense: jan.expense, janEnd: jan.netWorthEnd,
    febEnd: feb.netWorthEnd, marEnd: mar.netWorthEnd
  }
  TXS.push(build('expense', '2026-01-15', { amount: Y(30), from: acc('a-cash') }))

  const jan2 = stats.monthStats(ACCOUNTS, TXS, '2026-01')
  const feb2 = stats.monthStats(ACCOUNTS, TXS, '2026-02')
  const mar2 = stats.monthStats(ACCOUNTS, TXS, '2026-03')

  eq(jan2.expense, Y(130), '补录后 1 月支出：100 → 130')
  eq(jan2.expense, before.janExpense + Y(30), '补录金额精确进入原月份')
  eq(jan2.netWorthEnd, before.janEnd - Y(30), '1 月末净资产相应减少 30')
  eq(feb2.netWorthEnd, before.febEnd - Y(30), '2 月末净资产也跟着减少 30（跨月传导）')
  eq(mar2.netWorthEnd, before.marEnd - Y(30), '3 月末净资产也跟着减少 30')
  eq(feb2.balance, Y(-200), '补录**不影响** 2 月的结余（它属于 1 月）')
  // 补录对 2 月的影响是"整体下移"，不是"变化量改变"：
  // 2 月的月初和月末净资产**同步**减少 30，所以 2 月的净资产变化量不变。
  // （我一开始以为会变成 −235，那是把"月末净资产"和"净资产变化"混了。）
  eq(feb2.netWorthChange, Y(-205), '补录不改变 2 月的**变化量**（月初月末同步下移）')
  eq(feb2.netWorthBegin, Y(13870), '2 月月初净资产下移到 13870')
  eq(feb2.netWorthEnd, Y(13665), '2 月月末净资产下移到 13665')
  eq(feb2.netWorthChange, feb2.balance + feb2.adjustDelta + feb2.openingImpact,
    '补录后 2 月恒等式依然成立')

  // ============================================================
  section('软删除的墓碑不参与计算')
  // ============================================================

  const victim = TXS[TXS.length - 1]   // 刚补录的那笔 30
  victim.deleted = true
  victim.deletedAt = 2000

  const jan3 = stats.monthStats(ACCOUNTS, TXS, '2026-01')
  eq(jan3.expense, Y(100), '墓碑化之后 1 月支出回到 100')
  eq(jan3.netWorthEnd, Y(13900), '墓碑化之后 1 月末净资产回到 13900')
  eq(stats.scalarOf(acc('a-cash'), TXS, '2026-03-31'), Y(845), '墓碑不参与余额累加')

  victim.deleted = false
  const jan4 = stats.monthStats(ACCOUNTS, TXS, '2026-01')
  eq(jan4.expense, Y(130), '取消墓碑（撤销删除）之后恢复 130')
  TXS.pop()   // 把补录这笔彻底移除，回到干净场景

  const janClean = stats.monthStats(ACCOUNTS, TXS, '2026-01')
  eq(janClean.expense, Y(100), '移除补录后 1 月支出回到 100')

  // ============================================================
  section('分类构成')
  // ============================================================

  TXS.push(build('expense', '2026-03-05', { amount: Y(120), from: acc('a-bank'), category: 'c-food' }))
  TXS.push(build('expense', '2026-03-06', { amount: Y(80), from: acc('a-bank'), category: 'c-traffic' }))
  TXS.push(build('expense', '2026-03-07', { amount: Y(60), from: acc('a-bank'), category: 'c-food' }))
  TXS.push(build('refund', '2026-03-08', { amount: Y(20), to: acc('a-bank'), category: 'c-food' }))

  const br = stats.categoryBreakdown(ACCOUNTS, TXS, '2026-03')
  const food = br.filter(function (x) { return x.category === 'c-food' })[0]
  const traffic = br.filter(function (x) { return x.category === 'c-traffic' })[0]
  check(!!food, '有"餐饮"分类')
  check(!!traffic, '有"交通"分类')
  if (food) eq(food.amount, Y(160), '餐饮：120 + 60 − 20（退款按自己的分类冲减）')
  if (traffic) eq(traffic.amount, Y(80), '交通 80')
  eq(stats.categoryBreakdown(ACCOUNTS, TXS, '2026-03')[0].category, 'c-food',
    '按金额降序：餐饮在前')

  const mar3 = stats.monthStats(ACCOUNTS, TXS, '2026-03')
  let catSum = 0
  br.forEach(function (x) { catSum += x.amount })
  eq(catSum, mar3.expense, '分类构成之和 === 当月支出合计（两个口径必须一致）')

  // ============================================================
  section('趋势与月份列表')
  // ============================================================

  const trend = stats.monthlyTrend(ACCOUNTS, TXS, '2026-04', 4)
  eq(trend.length, 4, '趋势返回 4 个月')
  eq(trend[0].ym, '2026-01', '趋势从旧到新')
  eq(trend[3].ym, '2026-04', '最后一个月是 endYm')
  eq(trend[0].income, Y(8000), '趋势里的 1 月收入')
  eq(trend[1].balance, Y(-200), '趋势里的 2 月结余')
  // 3 月后来又补了分类支出（120+80+60 支出 / 20 退款 = 净 240），
  // 所以 4 月末净资产是 13845 − 240，而不是分类支出加进来之前的 13845
  eq(trend[3].netWorthEnd, Y(13605), '趋势里的 4 月末净资产（已含 3 月的分类支出）')

  const months = stats.monthsWithData(TXS)
  eq(months, ['2026-03', '2026-02', '2026-01'], '有数据的月份按月倒序：3、2、1（4 月没有流水）')

  // ============================================================
  section('负债账户：净资产 = 资产 − 负债')
  // ============================================================
  // 单独用一套**期初全为零**的账户，让数字自己把话说清楚，
  // 不被前面那批账户的期初余额干扰（我第一版就忘了这一点，
  // 期望值写成了 1000，实际是 1000 + 前面的期初 6200）。

  const CC = [
    { id: 'b-bank', name: '银行卡', type: 'asset', kind: 'bank', openingBalance: 0, openingDate: '2026-01-01' },
    { id: 'b-credit', name: '信用卡', type: 'liability', kind: 'credit', openingBalance: 0, openingDate: '2026-01-01' }
  ]
  function bacc(id) {
    for (let i = 0; i < CC.length; i++) if (CC[i].id === id) return CC[i]
    return null
  }
  function buildCC(scene, date, opts) {
    const r = accounting.buildTransaction(Object.assign({
      scene: scene, accounts: CC, date: date, now: 1000, today: '2026-12-31'
    }, opts || {}))
    if (!r.ok) throw new Error('构造失败 ' + scene + '：' + r.message)
    return r.tx
  }

  const txs2 = []
  txs2.push(buildCC('income', '2026-05-01', { amount: Y(1000), to: bacc('b-bank') }))
  txs2.push(buildCC('expense', '2026-05-02', { amount: Y(300), from: bacc('b-credit') }))

  const may = stats.monthStats(CC, txs2, '2026-05')
  eq(may.assetsEnd, Y(1000), '5 月末资产 1000')
  eq(may.liabilitiesEnd, Y(300), '5 月末负债 300（信用卡欠款）')
  eq(may.netWorthEnd, Y(700), '5 月末净资产 = 1000 − 300')
  eq(may.expense, Y(300), '信用卡消费计入支出 300')
  eq(may.balance, Y(700), '5 月结余 = 收入 1000 − 支出 300')

  // 多还信用卡 → 欠款为负 → 银行倒欠你钱
  txs2.push(buildCC('repay', '2026-05-03', { amount: Y(500), from: bacc('b-bank'), to: bacc('b-credit') }))
  const may2 = stats.monthStats(CC, txs2, '2026-05')
  eq(stats.scalarOf(bacc('b-credit'), txs2, '2026-05-31'), Y(-200), '多还 200 → 信用卡标量 −200（溢缴款）')
  eq(may2.liabilitiesEnd, Y(-200), '负债总额为负（银行倒欠）')
  eq(may2.assetsEnd, Y(500), '5 月末资产 1000 − 500')
  eq(may2.netWorthEnd, Y(700), '净资产仍是 700 —— 还款不改变净资产')

  // ⚠️ 溢缴款这条是"把欠款取 max(0)"那种写法的照妖镜：
  //   正确：NW = 500 + (−1)×(−200) = 700
  //   若写成 Σ资产 − Σ max(欠款,0)：NW = 500 − 0 = 500（少 200）
  //   若把 −200 当正数直接相减：NW = 500 − 200 = 300（**错 400**）
  eq(may2.netWorthEnd, Y(700), '溢缴款下净资产不受影响（取 max(0) 的写法会算成 500 或 300）')
  eq(may2.balance, Y(700), '5 月结余仍是 700（还款不重复计入支出）')
  eq(may2.netWorthChange, may2.balance + may2.adjustDelta + may2.openingImpact, '5 月恒等式成立')

  // ============================================================
  section('跨月聚合：季度 / 年度')
  // ============================================================
  {
    // 分组本身
    eq(stats.quarterMonths('2026-01').join(','), '2026-01,2026-02,2026-03', 'Q1')
    eq(stats.quarterMonths('2026-03').join(','), '2026-01,2026-02,2026-03', '3 月属于 Q1')
    eq(stats.quarterMonths('2026-04').join(','), '2026-04,2026-05,2026-06', 'Q2')
    eq(stats.quarterMonths('2026-12').join(','), '2026-10,2026-11,2026-12', '12 月属于 Q4')
    eq(stats.quarterMonths('乱写').length, 0, '非法输入 → 空数组（不抛异常）')
    eq(stats.yearMonths('2026-07').length, 12, '一年 12 个月')
    eq(stats.yearMonths('2026-07')[0], '2026-01', '从 1 月开始')
    eq(stats.yearMonths('2026-07')[11], '2026-12', '到 12 月结束')
    eq(stats.yearMonths('x').length, 0, '非法输入 → 空数组')

    // 聚合结果：必须**等于各月相加**（季度/年度不是另算一套口径）
    const accs = ACCOUNTS
    const txs = TXS    // 前面所有 section 累积起来的那些交易
    const months = stats.quarterMonths('2026-02')
    const per = months.map(function (ym) { return stats.monthStats(accs, txs, ym) })
    const q = stats.periodStats(accs, txs, months)

    let income = 0, expense = 0, count = 0
    per.forEach(function (m) { income += m.income; expense += m.expense; count += m.count })
    eq(q.income, income, '季度收入 = 三个月相加')
    eq(q.expense, expense, '季度支出 = 三个月相加')
    eq(q.count, count, '季度笔数 = 三个月相加')
    eq(q.balance, q.income - q.expense, '季度结余 = 收入 − 支出')
    eq(q.monthCount, 3, '记下了这个季度有几个月')

    // 两个端点必须取"端点"而不是相加
    eq(q.netWorthEnd, per[per.length - 1].netWorthEnd, '期末净资产取**区间最后一个月**的月末')
    eq(q.netWorthBegin, per[0].netWorthBegin, '期初净资产取**区间第一个月**的月初')
    eq(q.netWorthChange, q.netWorthEnd - q.netWorthBegin, '净资产变化 = 两端相减')

    // 恒等式在季度上同样成立（这是"聚合没有引入新口径"的硬证据）
    eq(q.gapFromBalance, q.adjustDelta + q.openingImpact,
      '季度恒等式成立：净资产变化 − 结余 = 调整 + 期初')

    // 单月是聚合的特例
    const one = stats.periodStats(accs, txs, ['2026-02'])
    const m2 = stats.monthStats(accs, txs, '2026-02')
    eq(one.income, m2.income, '一个月的聚合 == monthStats')
    eq(one.netWorthEnd, m2.netWorthEnd, '净资产也一样')
    eq(stats.periodStats(accs, txs, []), null, '空区间 → null（调用方要能拿到一个明确的"没有"）')
    eq(stats.periodStats(accs, txs, ['乱写']), null, '全是非法月份 → null')

    // 当前季度/年度以今天为截止点：未来开户余额和未来交易不能混进「现在」。
    const liveAccounts = [
      { id: 'live', name: '当前账户', type: 'asset', openingBalance: Y(100), openingDate: '2026-10-01' },
      { id: 'future', name: '未来账户', type: 'asset', openingBalance: Y(500), openingDate: '2026-10-20' }
    ]
    const futureTxs = [{
      id: 'future-expense', type: 'expense', date: '2026-10-25', amount: Y(20), category: '餐饮',
      entries: [{ accountId: 'live', delta: -Y(20) }]
    }]
    const liveQuarter = stats.periodStats(liveAccounts, futureTxs, stats.quarterMonths('2026-10'), { asOf: '2026-10-13' })
    eq(liveQuarter.netWorthEnd, Y(100), '当前季度净资产按今天算，不含未来开户余额或交易')
    eq(liveQuarter.assetsEnd, Y(100), '当前季度总资产与今天账户余额一致')
    eq(liveQuarter.expense, 0, '当前季度结余不计入今天之后的支出')
    eq(liveQuarter.months.join(','), '2026-10', '当前季度聚合范围只到当前月份')
    eq(stats.categoryBreakdownRange(liveAccounts, futureTxs, stats.quarterMonths('2026-10'), { asOf: '2026-10-13' }).length,
      0, '当前期间分类构成也排除未来交易')

    // 跨年的季度不会串
    const q1 = stats.quarterMonths('2026-02')
    eq(q1.every(function (ym) { return ym.indexOf('2026-') === 0 }), true, '季度的三个月都在同一年')

    // 分类构成的范围版
    const rangeCats = stats.categoryBreakdownRange(accs, txs, months)
    const singleCats = stats.categoryBreakdown(accs, txs, months[0])
    check(rangeCats.length >= singleCats.length, '区间分类数不少于单月')
    const sumRange = rangeCats.reduce(function (n, c) { return n + c.amount }, 0)
    const sumPer = per.reduce(function (n, m) { return n + m.expense }, 0)
    eq(sumRange, sumPer, '区间分类金额合计 = 各月支出合计（口径一致）')
  }

  report('派生计算')
} catch (e) {
  crash('派生计算', e)
}
