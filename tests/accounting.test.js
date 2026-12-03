// tests/accounting.test.js
// 账本模型的自检：10 个记账场景 × 5 条不变式。
//
//   用法： node tests/accounting.test.js
//
// 这是整个工程最该被测死的一块。余额和统计都从这里派生，
// 这里错一分，用户看到的就是"账对不上"，而它永远不会抛出异常。
//
// 重点守四件事：
//   1. 借入本金**不是收入**、还信用卡**不是支出**、退款**不是收入**
//   2. 转账类交易的净资产变化恒为 0（构造性成立，这里把它钉成断言）
//   3. 账户类型不匹配、转出转入同账户这类非法组合必须被**拒绝**，而不是生成一笔怪账
//   4. 校验器对任何来源的交易都有效（导入、恢复备份、未来的多设备合并）

const money = require('../utils/money.js')
const accounting = require('../utils/accounting.js')
const validator = require('../utils/validator.js')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

// 元 → 分，走工程自己的解析路径（不用 Math.round，理由见 money.js）。
//
// ⚠️ 负值要单独处理：parseAmount 按设计**拒绝负输入**（金额恒为正，
// 方向由场景决定）。这里只在测试里需要表达"期望的余额是 −332"这种负数，
// 属于断言值的书写便利，不是用户输入路径 —— 所以拆出符号再解析绝对值。
function Y(s) {
  const t = String(s)
  // 0 也要能写：零元作为**交易金额**是非法的，但作为**期望的账户余额**
  // （比如"信用卡欠款已还清 = 0"）是完全合法的断言值。
  if (Number(t) === 0) return 0
  const neg = t.charAt(0) === '-'
  const p = money.parseAmount(neg ? t.slice(1) : t)
  if (!p.ok) throw new Error('测试里的金额字面量不合法：' + s + '（' + p.error + '）')
  return neg ? -p.cents : p.cents
}

const DATE = '2026-10-12'

// ---------- 测试用账户 ----------
function mkAccounts() {
  return [
    { id: 'a-cash', name: '现金', type: 'asset', kind: 'cash' },
    { id: 'a-bank', name: '银行卡', type: 'asset', kind: 'bank' },
    { id: 'a-wechat', name: '微信', type: 'asset', kind: 'wechat' },
    { id: 'a-recv', name: '应收款', type: 'asset', kind: 'receivable' },
    { id: 'l-credit', name: '信用卡', type: 'liability', kind: 'credit' },
    { id: 'l-loan', name: '借款', type: 'liability', kind: 'loan' }
  ]
}

let ACCOUNTS = mkAccounts()

function byId() {
  const m = {}
  ACCOUNTS.forEach(function (a) { m[a.id] = a })
  return m
}

// 一个账户的标量余额 = Σ 所有交易的 entries.delta
function scalarOf(accountId, txs) {
  let total = 0
  txs.forEach(function (tx) {
    if (tx.deleted) return
    tx.entries.forEach(function (e) { if (e.accountId === accountId) total += e.delta })
  })
  return total
}

// 净资产 = Σ s × scalar
function netWorth(txs) {
  let total = 0
  ACCOUNTS.forEach(function (a) {
    total += accounting.signOf(a) * scalarOf(a.id, txs)
  })
  return total
}

// 跑一个场景，返回 { ok, tx, message }
function run(scene, opts) {
  return accounting.buildTransaction(Object.assign({
    scene: scene,
    accounts: ACCOUNTS,
    date: DATE,
    now: 1000
  }, opts || {}))
}

function acc(id) {
  for (let i = 0; i < ACCOUNTS.length; i++) if (ACCOUNTS[i].id === id) return ACCOUNTS[i]
  return null
}

try {
  // ============================================================
  section('场景 1-3：收入 / 支出 / 信用卡消费')
  // ============================================================

  // 收入 100 到银行卡
  let r = run('income', { amount: Y(100), to: acc('a-bank') })
  check(r.ok, '收入应能构造：' + (r.ok ? '' : r.message))
  if (r.ok) {
    eq(r.tx.type, 'income', '收入 → type=income')
    eq(accounting.netWorthDelta(r.tx, byId()), Y(100), '收入 100 让净资产 +100')
    eq(r.tx.entries.length, 1, '收入只有一条腿')
    eq(r.tx.entries[0].delta, Y(100), '银行卡资产 +100')
    eq(accounting.entryFlow(r.tx, byId()).out, 0, '收入不计"流出"')
    eq(accounting.entryFlow(r.tx, byId()).in, Y(100), '收入的流入是 100')
  }

  // 现金消费 30
  let e = run('expense', { amount: Y(30), from: acc('a-cash') })
  check(e.ok, '支出应能构造：' + (e.ok ? '' : e.message))
  if (e.ok) {
    eq(e.tx.type, 'expense', '支出 → type=expense')
    eq(accounting.netWorthDelta(e.tx, byId()), -Y(30), '支出 30 让净资产 −30')
    eq(e.tx.entries[0].delta, -Y(30), '现金资产 −30')
  }

  // 信用卡消费 50：**同一个 expense 场景**，只是账户是负债类。
  // 这条是"场景不需要为信用卡单独记账逻辑"的证据。
  let c = run('expense', { amount: Y(50), from: acc('l-credit') })
  check(c.ok, '信用卡消费应能构造：' + (c.ok ? '' : c.message))
  if (c.ok) {
    eq(c.tx.type, 'expense', '信用卡消费也是 expense（不是新类型）')
    eq(accounting.netWorthDelta(c.tx, byId()), -Y(50), '信用卡消费 50 让净资产 −50（计入支出）')
    eq(c.tx.entries[0].delta, Y(50), '信用卡标量 +50（欠款增加）')
    // 对比：同样金额、同样场景，换成资产账户时 delta 是负的。
    // 这一正一负正是 signOf 系数在起作用。
    check(c.tx.entries[0].delta > 0 && e.tx.entries[0].delta < 0,
      '同为支出：负债账户 delta 为正、资产账户 delta 为负')
  }

  // ============================================================
  section('场景 4-9：转账家族的净资产守恒')
  // ============================================================

  // 这里把"七种转账场景"排成一张表逐条断言净资产变化为 0。
  // 它们共用同一个公式，任何一条不守恒都会被立刻抓出来。
  const transferCases = [
    { name: '银行卡→现金 转账 200', scene: 'transfer', amount: Y(200), from: 'a-bank', to: 'a-cash' },
    { name: '还信用卡 50（银行卡出）', scene: 'repay', amount: Y(50), from: 'a-bank', to: 'l-credit' },
    { name: '借入本金 1000 进银行卡', scene: 'borrow', amount: Y(1000), from: 'l-loan', to: 'a-bank' },
    { name: '还借款本金 1000', scene: 'repay', amount: Y(1000), from: 'a-bank', to: 'l-loan' },
    { name: '借出 500 给朋友', scene: 'lend', amount: Y(500), from: 'a-cash', to: 'a-recv' },
    { name: '收回借款 500', scene: 'collect', amount: Y(500), from: 'a-recv', to: 'a-cash' },
    { name: '信用卡 A 还信用卡 B（负债互还）', scene: 'transfer', amount: Y(300), from: 'l-credit', to: 'l-loan' },
    { name: '微信→银行卡 转账 1 分（最小金额）', scene: 'transfer', amount: 1, from: 'a-wechat', to: 'a-bank' }
  ]

  transferCases.forEach(function (tc) {
    const res = run(tc.scene, { amount: tc.amount, from: acc(tc.from), to: acc(tc.to) })
    if (!check(res.ok, tc.name + ' 应能构造' + (res.ok ? '' : '：' + res.message))) return
    eq(res.tx.type, 'transfer', tc.name + ' → type=transfer')
    eq(accounting.netWorthDelta(res.tx, byId()), 0, tc.name + ' 的净资产变化必须是 0')
    eq(res.tx.entries.length, 2, tc.name + ' 有两条腿')
  })

  // 逐条验证"借入不是收入"：它连 countsAs 都没有
  const borrow = run('borrow', { amount: Y(1000), from: acc('l-loan'), to: acc('a-bank') })
  if (borrow.ok) {
    eq(accounting.typeMeta(borrow.tx.type).counts, null, '借入不计收入（counts 为 null）')
    eq(borrow.tx.type, 'transfer', '借入的类型是 transfer，不是 income')
    const bankLeg = borrow.tx.entries.filter(function (x) { return x.accountId === 'a-bank' })[0]
    const loanLeg = borrow.tx.entries.filter(function (x) { return x.accountId === 'l-loan' })[0]
    eq(bankLeg.delta, Y(1000), '借入让银行卡 +1000')
    eq(loanLeg.delta, Y(1000), '借入让借款账户标量 +1000（欠款增加）')
  }

  // 还款不能重复计入支出
  const repay = run('repay', { amount: Y(50), from: acc('a-bank'), to: acc('l-credit') })
  if (repay.ok) {
    eq(accounting.typeMeta(repay.tx.type).counts, null, '还信用卡不计支出（counts 为 null）')
    const creditLeg = repay.tx.entries.filter(function (x) { return x.accountId === 'l-credit' })[0]
    const bankLeg2 = repay.tx.entries.filter(function (x) { return x.accountId === 'a-bank' })[0]
    eq(creditLeg.delta, -Y(50), '还款让信用卡标量 −50（欠款减少）')
    eq(bankLeg2.delta, -Y(50), '还款让银行卡资产 −50')
  }

  // 债券账户互还的两条腿 delta 符号：这条专门盯"用 delta 正负判方向会失效"
  const ll = run('transfer', { amount: Y(300), from: acc('l-credit'), to: acc('l-loan') })
  if (ll.ok) {
    const dl = ll.tx.entries.map(function (x) { return x.delta })
    eq(dl[0], Y(300), '负债互还：信用卡（转出方）标量 +300')
    eq(dl[1], -Y(300), '负债互还：借款（转入方）标量 −300')
    note('两腿 delta 一正一负，但 还信用卡时两腿 delta 都是负的 —— 所以方向判定必须用 s×delta')
  }

  // ============================================================
  section('场景 10-11：退款与手续费')
  // ============================================================

  const rf = run('refund', { amount: Y(20), to: acc('a-bank') })
  check(rf.ok, '退款应能构造')
  if (rf.ok) {
    eq(rf.tx.type, 'refund', '退款 → type=refund')
    eq(accounting.netWorthDelta(rf.tx, byId()), Y(20), '退款 20 让净资产 +20')
    eq(accounting.typeMeta('refund').counts, 'refund', '退款计入"支出的减项"，不是收入')
    check(accounting.typeMeta('refund').counts !== 'income',
      '退款绝不能被当成收入 —— 否则月度收入会虚增')
  }

  const fee = run('fee', { amount: Y(3), from: acc('a-bank') })
  check(fee.ok, '手续费应能构造')
  if (fee.ok) {
    eq(fee.tx.type, 'expense', '手续费 → type=expense')
    eq(accounting.netWorthDelta(fee.tx, byId()), -Y(3), '手续费 3 让净资产 −3（独立计入支出）')
  }

  // ============================================================
  section('场景 12：余额调整（由目标余额驱动）')
  // ============================================================

  // 账面 100，实际 93 → 差额 −7
  const adj = run('adjust', { account: acc('a-cash'), current: Y(100), target: Y(93) })
  check(adj.ok, '调整应能构造：' + (adj.ok ? '' : adj.message))
  if (adj.ok) {
    eq(adj.tx.type, 'adjust', '调整 → type=adjust')
    eq(adj.tx.amount, Y(7), 'adjust 的 amount 是差额绝对值')
    eq(adj.tx.entries[0].delta, -Y(7), '账面比实际多 7 → 现金 −7')
    eq(accounting.netWorthDelta(adj.tx, byId()), -Y(7), '调整让净资产 −7')
    eq(accounting.typeMeta('adjust').counts, null, '调整不计收支')
  }

  // 实际比账面多
  const adj2 = run('adjust', { account: acc('a-cash'), current: Y(93), target: Y(100) })
  if (adj2.ok) eq(adj2.tx.entries[0].delta, Y(7), '实际比账面多 7 → 现金 +7')

  // 余额一致时不该产生交易
  const adjNoop = run('adjust', { account: acc('a-cash'), current: Y(100), target: Y(100) })
  eq(adjNoop.ok, false, '实际余额与账面一致时拒绝生成零调整')
  eq(adjNoop.error, 'noop', '拒绝原因是 noop（界面据此提示"无需调整"而非报错）')

  // 负债账户对账：欠款实际比账面少
  const adjLiab = run('adjust', { account: acc('l-credit'), current: Y(500), target: Y(450) })
  if (adjLiab.ok) {
    eq(adjLiab.tx.entries[0].delta, -Y(50), '信用卡欠款账面 500 实际 450 → 标量 −50')
    eq(accounting.netWorthDelta(adjLiab.tx, byId()), Y(50), '少欠 50 → 净资产 +50')
  }

  // ============================================================
  section('非法组合必须被拒绝')
  // ============================================================

  // 转出转入同一个账户
  const same = run('transfer', { amount: Y(100), from: acc('a-bank'), to: acc('a-bank') })
  eq(same.ok, false, '转出转入同账户被拒绝')
  eq(same.error, 'same-account', '拒绝原因是 same-account')

  // 还款的目标必须是负债账户
  const repayBad = run('repay', { amount: Y(100), from: acc('a-bank'), to: acc('a-cash') })
  eq(repayBad.ok, false, '还款的目标是资产账户被拒绝')

  // 借入的来源必须是负债账户
  const borrowBad = run('borrow', { amount: Y(100), from: acc('a-bank'), to: acc('a-cash') })
  eq(borrowBad.ok, false, '借入的来源是资产账户被拒绝')

  // 借出的来源必须是资产账户
  const lendBad = run('lend', { amount: Y(100), from: acc('l-credit'), to: acc('a-recv') })
  eq(lendBad.ok, false, '借出的来源是负债账户被拒绝')

  // 金额非法
  eq(run('expense', { amount: 0, from: acc('a-cash') }).ok, false, '零元交易被拒绝')
  eq(run('expense', { amount: -100, from: acc('a-cash') }).ok, false, '负金额被拒绝')
  eq(run('expense', { amount: 12.5, from: acc('a-cash') }).ok, false, '非整数分被拒绝')
  eq(run('expense', { amount: Y(10) }).ok, false, '缺账户被拒绝')

  // 日期非法
  eq(run('expense', { amount: Y(10), from: acc('a-cash'), date: '2026-13-01' }).ok, false, '非法月份被拒绝')
  eq(run('expense', { amount: Y(10), from: acc('a-cash'), date: '2026-02-30' }).ok, false, '2月30日被拒绝')

  // 不认识的场景
  eq(run('nonexistent', { amount: Y(10) }).ok, false, '未知场景被拒绝')

  // ============================================================
  section('校验器：对任何来源的交易都有效')
  // ============================================================
  // 校验器是数据完整性的最后一道关 —— 导入、恢复备份、未来的多设备合并
  // 产生的交易都要过它。这里用手工构造的**坏交易**验证它真的能拦住。

  const idmap = byId()

  // 一条自称 transfer 但让净资产变了的交易（凭空造钱）
  const fake = {
    type: 'transfer', date: DATE, amount: Y(100),
    entries: [{ accountId: 'a-bank', delta: Y(100) }, { accountId: 'a-cash', delta: Y(100) }]
  }
  const v1 = validator.validateTransaction(fake, idmap)
  eq(v1.ok, false, '凭空造钱的假转账被拦下')
  check(v1.errors.some(function (x) { return x.code === 'invariant-zero' }),
    '拦下它的正是"净资产守恒"不变式')

  // 一条自称 expense 但让净资产增加的交易
  const fake2 = {
    type: 'expense', date: DATE, amount: Y(100),
    entries: [{ accountId: 'a-bank', delta: Y(100) }]
  }
  eq(validator.validateTransaction(fake2, idmap).ok, false, '方向反了的支出被拦下')

  // 引用不存在的账户
  const fake3 = {
    type: 'expense', date: DATE, amount: Y(100),
    entries: [{ accountId: 'a-ghost', delta: -Y(100) }]
  }
  const v3 = validator.validateTransaction(fake3, idmap)
  eq(v3.ok, false, '指向不存在账户的交易被拦下')
  check(v3.errors.some(function (x) { return x.code === 'entry-account' }), '原因是账户不存在')

  // 同账户出现两次
  const fake4 = {
    type: 'transfer', date: DATE, amount: Y(100),
    entries: [{ accountId: 'a-bank', delta: -Y(100) }, { accountId: 'a-bank', delta: Y(100) }]
  }
  const v4 = validator.validateTransaction(fake4, idmap)
  eq(v4.ok, false, '同一账户出现两条腿的交易被拦下')
  check(v4.errors.some(function (x) { return x.code === 'entry-dup' }), '原因是重复账户')

  // 零金额的 entry
  const fake5 = {
    type: 'expense', date: DATE, amount: Y(100),
    entries: [{ accountId: 'a-bank', delta: 0 }]
  }
  eq(validator.validateTransaction(fake5, idmap).ok, false, '零金额变动被拦下')

  // 空 entries
  eq(validator.validateTransaction({ type: 'expense', date: DATE, amount: Y(1), entries: [] }, idmap).ok,
    false, '没有任何账户变动的交易被拦下')

  // 合法交易必须通过
  const good = run('income', { amount: Y(100), to: acc('a-bank') })
  if (good.ok) {
    const vg = validator.validateTransaction(good.tx, idmap)
    check(vg.ok, '正常构造出来的交易通过校验：' + JSON.stringify(vg.errors))
  }

  // ============================================================
  section('端到端：12 笔交易后的余额与净资产')
  // ============================================================
  // 把上面所有场景串起来跑一遍，断言**每一个账户的标量余额**和**净资产总额**。
  // 这是最接近"用户真的用了一个月"的一条断言。

  ACCOUNTS = mkAccounts()
  const txs = []

  function push(scene, opts) {
    const res = run(scene, opts)
    if (!check(res.ok, '端到端：' + scene + ' 构造失败 ' + res.message)) return null
    txs.push(res.tx)
    return res.tx
  }

  push('income', { amount: Y(10000), to: acc('a-bank') })          // 工资 10000 进银行卡
  push('income', { amount: Y(200), to: acc('a-wechat') })          // 红包 200 进微信
  push('expense', { amount: Y(30), from: acc('a-cash') })          // 现金消费 30
  push('expense', { amount: Y(50), from: acc('l-credit') })        // 信用卡消费 50
  push('expense', { amount: Y(300), from: acc('a-wechat') })       // 微信付 300
  push('transfer', { amount: Y(200), from: acc('a-bank'), to: acc('a-cash') })  // 取现 200
  push('repay', { amount: Y(50), from: acc('a-bank'), to: acc('l-credit') })    // 还信用卡 50
  push('borrow', { amount: Y(1000), from: acc('l-loan'), to: acc('a-bank') })   // 借入 1000
  push('lend', { amount: Y(500), from: acc('a-cash'), to: acc('a-recv') })      // 借出 500
  push('refund', { amount: Y(20), to: acc('a-bank') })                          // 退款 20
  push('fee', { amount: Y(3), from: acc('a-bank') })                            // 手续费 3
  push('adjust', { account: acc('a-cash'), current: Y(170), target: Y(168) })   // 现金对账少 2

  // 逐账户核对（单位：元）
  //   现金：    −30 +200 −500 −2                        = −332
  //   银行卡：  +10000 −200 −50 +1000 +20 −3           = +10767
  //   微信：    +200 −300                              = −100
  //   应收款：  +500                                   = +500
  //   信用卡：  +50 −50                                = 0
  //   借款：    +1000                                  = +1000
  eq(scalarOf('a-cash', txs), Y(-332), '端到端：现金标量余额 −332')
  eq(scalarOf('a-bank', txs), Y(10767), '端到端：银行卡标量余额 10767')
  eq(scalarOf('a-wechat', txs), Y(-100), '端到端：微信标量余额 −100（允许透支为负）')
  eq(scalarOf('a-recv', txs), Y(500), '端到端：应收款 500')
  eq(scalarOf('l-credit', txs), Y(0), '端到端：信用卡欠款 0')
  eq(scalarOf('l-loan', txs), Y(1000), '端到端：借款欠款 1000')

  // 净资产 = Σ s × scalar
  //   资产： −332 + 10767 + (−100) + 500 = 10835
  //   负债： 0 + 1000 = 1000  → 贡献 −1000
  //   合计： 9835
  // 另一条算法验算：每笔交易的净资产变化之和
  //   收入 10000 + 200 = 10200
  //   支出 −30 −50 −300 = −380
  //   退款 +20，手续费 −3，调整 −2
  //   转账家族 0
  //   合计 10200 − 380 + 20 − 3 − 2 = 9835 ✓ 两条算法必须一致
  eq(netWorth(txs), Y(9835), '端到端：净资产 9835')

  let sumDelta = 0
  txs.forEach(function (tx) { sumDelta += accounting.netWorthDelta(tx, byId()) })
  eq(sumDelta, netWorth(txs), '两条算法一致：Σ每笔净资产变化 === 按账户算出的净资产')

  // 每笔交易都必须通过校验（相当于把 12 笔全部重新体检一遍）
  let badTx = 0
  txs.forEach(function (tx) {
    const v = validator.validateTransaction(tx, byId())
    if (!v.ok) { badTx++; h.check(false, '端到端交易校验失败：' + JSON.stringify(v.errors)) }
  })
  eq(badTx, 0, '12 笔交易全部通过不变式校验')

  // 统计口径：收入 / 支出（退款作为减项）
  let income = 0, expense = 0
  txs.forEach(function (tx) {
    const counts = accounting.typeMeta(tx.type).counts
    if (counts === 'income') income += tx.amount
    else if (counts === 'expense') expense += tx.amount
    else if (counts === 'refund') expense -= tx.amount
  })
  eq(income, Y(10200), '统计：收入 10200（借入的 1000 没有混进来）')
  eq(expense, Y(363), '统计：支出 363（消费 380 − 退款 20 + 手续费 3）')
  eq(income - expense, Y(9837), '统计：结余 9837')
  check(netWorth(txs) !== income - expense,
    '结余(9837) 与净资产(9835) 本来就不相等 —— 差额 2 来自对账调整，' +
    '所以"月末净资产 = 上月净资产 + 本月结余"是错的算法')

  report('账本模型')
} catch (e) {
  crash('账本模型', e)
}
