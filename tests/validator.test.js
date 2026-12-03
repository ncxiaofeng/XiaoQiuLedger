// tests/validator.test.js
// 校验器的自检。**这个文件是被一次外部复核逼出来的**：
// 复核逐行读了模型层，找出 8 处缺陷，其中大部分 accounting.test.js 完全没覆盖到。
// 教训是——测试和实现是同一颗脑子写出来的，它会系统性地漏掉同一类盲点。
//
//   用法： node tests/validator.test.js
//
// 重点守五件事：
//   1. amount 与 entries 必须一致（堵住"两个真相来源"：余额扣 5 分、统计记 5 元）
//   2. 退款单靠 X > 0 不够 —— 跨账户退款能凭空造钱还能通过
//   3. 校验器**永不抛异常**（它对着一份被改坏的备份跑，崩了就等于没有这道防线）
//   4. 日期不得早于开户日、不得在未来
//   5. 余额入口允许 0 和负数（否则"把信用卡调成 0"这条对账路径根本走不通）

const money = require('../utils/money.js')
const accounting = require('../utils/accounting.js')
const validator = require('../utils/validator.js')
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

const TODAY = '2026-10-12'
const DATE = '2026-10-12'

const ACCOUNTS = [
  { id: 'a-cash', name: '现金', type: 'asset', kind: 'cash' },
  { id: 'a-bank', name: '银行卡', type: 'asset', kind: 'bank' },
  { id: 'l-credit', name: '信用卡', type: 'liability', kind: 'credit' }
]
const BY = {}
ACCOUNTS.forEach(function (a) { BY[a.id] = a })

function acc(id) {
  for (let i = 0; i < ACCOUNTS.length; i++) if (ACCOUNTS[i].id === id) return ACCOUNTS[i]
  return null
}

function codes(v) { return v.errors.map(function (e) { return e.code }) }
function has(v, code) { return codes(v).indexOf(code) >= 0 }

function V(tx, opts) {
  return validator.validateTransaction(tx, BY, Object.assign({ today: TODAY }, opts || {}))
}

try {
  // ============================================================
  section('amount 与 entries 的一致性（堵"两个真相来源"）')
  // ============================================================
  // 模型的原则是"entries 是余额的唯一来源，type+amount 是统计的唯一来源"。
  // 这句话本身就是个雷：两个来源不一致时，余额和统计会各自算出一个"对"的数，
  // 而没有任何地方会报错。下面这些用例确保 amount 被强制成 entries 的派生量。

  const mismatch = {
    type: 'expense', date: DATE, amount: Y(500),
    entries: [{ accountId: 'a-bank', delta: -Y(5) }]
  }
  const vm = V(mismatch)
  eq(vm.ok, false, '金额 500 而余额只扣 5 分的交易被拒')
  check(has(vm, 'amount-mismatch'), '拒绝原因是 amount-mismatch')

  // 反方向：统计记 5 元、余额扣 500 分
  const mismatch2 = {
    type: 'expense', date: DATE, amount: Y(5),
    entries: [{ accountId: 'a-bank', delta: -Y(500) }]
  }
  eq(V(mismatch2).ok, false, '统计记 5 元而余额扣 500 分的交易被拒')

  // 金额一致时必须通过
  const ok1 = {
    type: 'expense', date: DATE, amount: Y(500),
    entries: [{ accountId: 'a-bank', delta: -Y(500) }]
  }
  check(V(ok1).ok, '金额与余额一致的交易通过校验')

  // transfer 的金额走"出账腿合计"（因为它 Σ(s×delta)=0，没法用 |Σ| 派生）
  const okTransfer = {
    type: 'transfer', date: DATE, amount: Y(200),
    entries: [{ accountId: 'a-bank', delta: -Y(200) }, { accountId: 'a-cash', delta: Y(200) }]
  }
  check(V(okTransfer).ok, '正常转账通过校验')

  const badTransfer = {
    type: 'transfer', date: DATE, amount: Y(200),
    entries: [{ accountId: 'a-bank', delta: -Y(300) }, { accountId: 'a-cash', delta: Y(300) }]
  }
  eq(V(badTransfer).ok, false, '转账金额与出账腿不符的交易被拒')

  // 负债账户参与的转账：两腿的 delta 都是负的，amount 仍应等于出账腿
  const repayTx = {
    type: 'transfer', date: DATE, amount: Y(50),
    entries: [{ accountId: 'a-bank', delta: -Y(50) }, { accountId: 'l-credit', delta: -Y(50) }]
  }
  check(V(repayTx).ok, '还款（两腿 delta 都是负）的金额一致性校验通过')

  // ============================================================
  section('退款：X > 0 是不够的（跨账户退款能凭空造钱）')
  // ============================================================
  // 复核给出的反例。原交易：信用卡消费 50 → entries [{信用卡,+5000}]，X = −5000。
  // 错误退款：entries [{银行卡,+2000},{信用卡,−2000}] → X = +4000 > 0，
  // 按"X > 0"的断言**完全通过**，而净资产凭空 +40 元，实际只退回 20 元。

  const origExpense = {
    id: 'tx-orig', type: 'expense', date: '2026-10-01', amount: Y(50),
    entries: [{ accountId: 'l-credit', delta: Y(50) }]
  }
  const txById = { 'tx-orig': origExpense }

  const evilRefund = {
    type: 'refund', date: DATE, amount: Y(20),
    entries: [{ accountId: 'a-bank', delta: Y(20) }, { accountId: 'l-credit', delta: -Y(20) }]
  }
  const nwEvil = accounting.netWorthDelta(evilRefund, BY)
  eq(nwEvil, Y(40), '前置事实：这条假退款的"净资产影响"是 +40 元（实际只退 20）')
  check(nwEvil > 0, '前置事实：它的 X > 0 —— 所以光有 X > 0 的断言拦不住它')

  // 路径一：勾稽了原交易 → 被镜像校验拦住
  const ve1 = V(Object.assign({}, evilRefund, { refundOf: 'tx-orig' }), { txById: txById })
  eq(ve1.ok, false, '勾稽原交易后，跨账户退款被拦下')
  check(has(ve1, 'refund-mirror'), '拒绝原因是 refund-mirror（退款碰了原消费没用到的账户）')

  // 路径二：没勾稽原交易 → 被"只能单账户"的硬约束拦住
  const ve2 = V(evilRefund)
  eq(ve2.ok, false, '未勾稽原交易时，多账户退款被拦下')
  check(has(ve2, 'refund-unlinked'), '拒绝原因是 refund-unlinked')

  // 合法的退款：同账户、方向相反
  const goodRefund = {
    type: 'refund', date: DATE, amount: Y(20), refundOf: 'tx-orig',
    entries: [{ accountId: 'l-credit', delta: -Y(20) }]
  }
  const vg = V(goodRefund, { txById: txById })
  check(vg.ok, '同账户反方向的退款通过校验：' + JSON.stringify(vg.errors))
  eq(accounting.netWorthDelta(goodRefund, BY), Y(20), '合法退款的净资产影响恰好等于退款额')

  // 方向错了（退到同一侧）要被拒
  const sameDir = {
    type: 'refund', date: DATE, amount: Y(20), refundOf: 'tx-orig',
    entries: [{ accountId: 'l-credit', delta: Y(20) }]
  }
  eq(V(sameDir, { txById: txById }).ok, false, '退款方向与原消费同向的被拒')

  // 单笔退款超过原消费
  const tooMuch = {
    type: 'refund', date: DATE, amount: Y(80), refundOf: 'tx-orig',
    entries: [{ accountId: 'l-credit', delta: -Y(80) }]
  }
  const vt = V(tooMuch, { txById: txById })
  eq(vt.ok, false, '单笔退款超过原消费的被拒')
  check(has(vt, 'refund-exceed'), '拒绝原因是 refund-exceed')

  // 退款指向非 expense
  const badTarget = {
    type: 'refund', date: DATE, amount: Y(20), refundOf: 'tx-inc',
    entries: [{ accountId: 'l-credit', delta: -Y(20) }]
  }
  const vbt = V(badTarget, { txById: { 'tx-inc': { id: 'tx-inc', type: 'income', date: '2026-10-01', amount: Y(100), entries: [{ accountId: 'l-credit', delta: -Y(100) }] } } })
  eq(vbt.ok, false, '退款指向一笔收入被拒')
  check(has(vbt, 'refund-target'), '拒绝原因是 refund-target')

  // ============================================================
  section('累计退款不得超过原消费（跨交易勾稽）')
  // ============================================================

  function refundOn(origId, amount) {
    return {
      id: 'r-' + origId + '-' + amount, type: 'refund', date: DATE, amount: amount,
      refundOf: origId, deleted: false,
      entries: [{ accountId: 'l-credit', delta: -amount }]
    }
  }

  let list = [origExpense, refundOn('tx-orig', Y(20)), refundOn('tx-orig', Y(20))]
  eq(validator.refundOverspend(list, BY), [], '累计退 40 / 原消费 50：没问题')

  list = [origExpense, refundOn('tx-orig', Y(30)), refundOn('tx-orig', Y(30))]
  const probs = validator.refundOverspend(list, BY)
  eq(probs.length, 1, '累计退 60 > 原消费 50：报出一个问题')
  if (probs.length) {
    eq(probs[0].originalAmount, Y(50), '问题里带原消费额')
    eq(probs[0].refunded, Y(60), '问题里带累计退款额')
    check(probs[0].message.indexOf('多退') >= 0, '问题文案说明了多退多少')
  }

  // 恰好退满不算超额
  eq(validator.refundOverspend([origExpense, refundOn('tx-orig', Y(50))], BY), [],
    '恰好退满 50 不算超额（边界是闭区间）')

  // 墓碑化的退款不参与累计
  const tomb = refundOn('tx-orig', Y(50))
  tomb.deleted = true
  eq(validator.refundOverspend([origExpense, tomb], BY), [], '墓碑化的退款不计入累计')

  // 孤儿退款（原交易不在账本里）不算错误
  eq(validator.refundOverspend([refundOn('tx-ghost', Y(999))], BY), [],
    '找不到原交易的孤儿退款不报错（它本身在统计上是自洽的）')

  // ============================================================
  section('校验器永不抛异常（它对着坏数据跑）')
  // ============================================================
  // 这是复核抓出的一个**真实崩溃路径**：原来直接调 signOf()，
  // 而 signOf 对非法账户类型是抛异常的。于是一份把 type 写成 'Asset'（大写）
  // 的备份会让"最后一道防线"自己崩掉 —— 而恢复备份恰恰是最需要它的时刻。

  const badTypeAccounts = {
    'a-bank': { id: 'a-bank', name: '银行卡', type: 'Asset', kind: 'bank' }   // 大写，非法
  }
  let threw = false
  let res = null
  try {
    res = validator.validateTransaction({
      type: 'expense', date: DATE, amount: Y(10),
      entries: [{ accountId: 'a-bank', delta: -Y(10) }]
    }, badTypeAccounts, { today: TODAY })
  } catch (e) { threw = true }
  check(!threw, '账户 type 写成大写不抛异常')
  if (res) {
    eq(res.ok, false, '账户 type 非法时返回 ok:false')
    check(has(res, 'entry-account-type'), '给出 entry-account-type 而不是崩掉')
  }

  // 各种畸形输入一律不抛
  const garbage = [
    null, undefined, 0, 'string', [], {},
    { type: 'expense' },
    { type: 'nope', date: DATE, amount: Y(1), entries: [{ accountId: 'a-bank', delta: -Y(1) }] },
    { type: 'expense', date: 'not-a-date', amount: Y(1), entries: [{ accountId: 'a-bank', delta: -Y(1) }] },
    { type: 'expense', date: DATE, amount: 'abc', entries: [{ accountId: 'a-bank', delta: -Y(1) }] },
    { type: 'expense', date: DATE, amount: Y(1), entries: [null, 0, 'x'] },
    { type: 'expense', date: DATE, amount: Y(1), entries: [{ accountId: 'a-bank', delta: NaN }] },
    { type: 'expense', date: DATE, amount: Y(1), entries: [{ accountId: 'a-bank', delta: 1e16 }] },
    { type: 'transfer', date: DATE, amount: Y(1), entries: [{ accountId: 'a-bank', delta: Infinity }] }
  ]
  let crashCount = 0
  garbage.forEach(function (g, i) {
    try {
      const r = validator.validateTransaction(g, BY, { today: TODAY })
      if (r && typeof r.ok !== 'boolean') { crashCount++; h.check(false, '第 ' + i + ' 个畸形输入没返回 ok 布尔值') }
    } catch (e) {
      crashCount++
      h.check(false, '第 ' + i + ' 个畸形输入抛了异常：' + (e && e.message))
    }
  })
  eq(crashCount, 0, garbage.length + ' 个畸形输入全部安然返回（不抛异常）')

  // 没有 accountById 时也不该崩（离线导入可能拿不到账户表）
  let threw2 = false
  try {
    validator.validateTransaction({ type: 'expense', date: DATE, amount: Y(1), entries: [{ accountId: 'x', delta: -Y(1) }] }, null, { today: TODAY })
  } catch (e) { threw2 = true }
  check(!threw2, 'accountById 为 null 时不抛异常')

  // ============================================================
  section('金额上限：同一个工程里"合法分"只能有一套定义')
  // ============================================================
  // 复核发现：校验原来用本地宽松判定（只要整数且有限），**没有上限**，
  // 于是 delta = 1e16 能过校验，而 money.isCents(1e16) 是拒绝的。

  check(!money.isCents(1e16), '前置事实：money.isCents 拒绝 1e16')
  const huge = {
    type: 'expense', date: DATE, amount: Y(1),
    entries: [{ accountId: 'a-bank', delta: -1e16 }]
  }
  eq(V(huge).ok, false, '超出上限的 delta 被校验器拒绝（与 money.isCents 口径一致）')

  const hugeAmount = {
    type: 'expense', date: DATE, amount: 1e16,
    entries: [{ accountId: 'a-bank', delta: -Y(1) }]
  }
  eq(V(hugeAmount).ok, false, '超出上限的 amount 被拒绝')

  // ============================================================
  section('日期：不得早于开户日、不得在未来')
  // ============================================================

  const withOpening = {
    'a-bank': { id: 'a-bank', name: '银行卡', type: 'asset', kind: 'bank', openingDate: '2026-03-01', openingBalance: Y(1000) }
  }
  const early = {
    type: 'expense', date: '2026-02-20', amount: Y(30),
    entries: [{ accountId: 'a-bank', delta: -Y(30) }]
  }
  const ve = validator.validateTransaction(early, withOpening, { today: TODAY })
  eq(ve.ok, false, '早于开户日的交易被拒')
  check(has(ve, 'before-opening'), '拒绝原因是 before-opening')
  check(ve.errors[0].message.indexOf('期初日期') >= 0, '错误文案给出了正确的修法（改期初日期）')

  // 开户日当天是允许的（闭区间）
  const sameDay = { type: 'expense', date: '2026-03-01', amount: Y(30), entries: [{ accountId: 'a-bank', delta: -Y(30) }] }
  check(validator.validateTransaction(sameDay, withOpening, { today: TODAY }).ok, '开户日当天的交易允许')

  // 未来日期
  const future = {
    type: 'expense', date: '2027-01-05', amount: Y(30),
    entries: [{ accountId: 'a-bank', delta: -Y(30) }]
  }
  const vf = validator.validateTransaction(future, BY, { today: TODAY })
  eq(vf.ok, false, '未来日期的交易被拒')
  check(has(vf, 'future-date'), '拒绝原因是 future-date')
  check(vf.errors[0].message.indexOf('年份') >= 0, '错误文案提示了"是不是年份打错了"')

  // ============================================================
  section('余额入口：允许 0 和负数（否则对账功能废掉一半）')
  // ============================================================
  // 复核抓出的功能性缺口：parseAmount 拒绝 '0' 和负号（这是**交易金额**的正确语义），
  // 但对账要的是**余额**语义 —— "这张信用卡还清了，清零"、
  // "多还了 200 变成溢缴款（欠款 −200）"全都走不通。

  eq(money.parseAmount('0').ok, false, '前置事实：金额入口拒绝零')
  eq(money.parseAmount('-200').ok, false, '前置事实：金额入口拒绝负数')

  const b0 = money.parseBalance('0')
  check(b0.ok, '余额入口接受零')
  eq(b0.cents, 0, '零余额解析为 0 分')

  const bneg = money.parseBalance('-200')
  check(bneg.ok, '余额入口接受负数')
  eq(bneg.cents, Y(-200), '−200 元余额解析为 −20000 分')

  eq(money.parseBalance('¥1,234.56').cents, Y(1234.56), '余额入口同样处理货币符号与千分位')
  eq(money.parseBalance('abc').ok, false, '余额入口仍然拒绝非数字')
  eq(money.parseBalance('999999999999').ok, false, '余额入口仍然有上限')

  // 负零归一：JSON 里 "-0" 和 "0" 不等，跨设备比对会造出假差异
  const bz = money.parseBalance('-0.00')
  check(bz.ok, '负零可以解析')
  eq(bz.cents, 0, '"-0.00" 归一成 0')
  check(!Object.is(bz.cents, -0), '结果不是负零（负零会在 JSON 里变成 "-0"）')

  // 端到端：把信用卡调成 0
  const creditWithBal = { 'l-credit': { id: 'l-credit', name: '信用卡', type: 'liability', kind: 'credit' } }
  const zeroOut = accounting.buildTransaction({
    scene: 'adjust', accounts: ACCOUNTS, date: DATE, today: TODAY, now: 1000,
    account: acc('l-credit'), current: Y(500), target: money.parseBalance('0').cents
  })
  check(zeroOut.ok, '把信用卡欠款调成 0 能构造出来：' + (zeroOut.ok ? '' : zeroOut.message))
  if (zeroOut.ok) {
    eq(zeroOut.tx.entries[0].delta, Y(-500), '清零：信用卡标量 500 → 0（delta −500）')
    eq(accounting.netWorthDelta(zeroOut.tx, BY), Y(500), '少欠 500 → 净资产 +500')
  }

  // 端到端：调成溢缴款（欠款为负）
  const overshoot = accounting.buildTransaction({
    scene: 'adjust', accounts: ACCOUNTS, date: DATE, today: TODAY, now: 1000,
    account: acc('l-credit'), current: Y(0), target: money.parseBalance('-200').cents
  })
  check(overshoot.ok, '把信用卡调成溢缴款（−200）能构造出来')
  if (overshoot.ok) {
    eq(overshoot.tx.entries[0].delta, Y(-200), '调成 −200：delta = −200 − 0 = −200')
    eq(accounting.netWorthDelta(overshoot.tx, BY), Y(200), '变成银行倒欠 200 → 净资产 +200')
  }

  // ============================================================
  section('entryFlow 的两侧语义')
  // ============================================================
  // 这个函数原来的名字是 moneyOut，对**任何**交易都算流出，
  // 跨交易求和会把转账和借贷算进支出。改名 + 文档把这条路堵上了。

  const borrow = accounting.buildTransaction({
    scene: 'borrow', accounts: ACCOUNTS, date: DATE, today: TODAY, now: 1000,
    amount: Y(1000), from: { id: 'l-loan-x', name: '借款', type: 'liability', kind: 'loan' },
    to: acc('a-bank')
  })
  check(borrow.ok, '借入能构造')
  if (borrow.ok) {
    const flow = accounting.entryFlow(borrow.tx, {
      'l-loan-x': { id: 'l-loan-x', type: 'liability' }, 'a-bank': acc('a-bank')
    })
    eq(flow.out, Y(1000), '借入的"流出"是 1000 —— 所以它绝不能跨交易求和当支出')
    eq(flow.in, Y(1000), '借入的"流入"也是 1000')
    note('借入/还款/转账的 out 都非零，这正是 moneyOut 那个名字的陷阱')
  }

  const incomeTx = accounting.buildTransaction({
    scene: 'income', accounts: ACCOUNTS, date: DATE, today: TODAY, now: 1000,
    amount: Y(100), to: acc('a-bank')
  })
  if (incomeTx.ok) {
    const f = accounting.entryFlow(incomeTx.tx, BY)
    eq(f.out, 0, '收入的流出是 0')
    eq(f.in, Y(100), '收入的流入是 100')
  }

  // ============================================================
  section('分期与手续费：正确记法 vs 错误记法')
  // ============================================================
  // 复核给的陷阱 5：信用卡账单 3000 分 12 期，每期 250 本金 + 18 手续费。
  // 错误记法把 268 全记成一笔 transfer → Σ(s×delta)=0、月支出 0，
  // **净资产虚增 18 元/期，12 期累计 216 元**，而余额看起来完全正常。
  // 这个错误模型拦不住（它确实是一笔合法的 268 元转账），
  // 所以只能靠"正确记法"的对照测试把差异摆出来。

  const CC2 = [
    { id: 'c-bank', name: '银行卡', type: 'asset', kind: 'bank' },
    { id: 'c-credit', name: '信用卡', type: 'liability', kind: 'credit' }
  ]
  function cacc(id) { for (let i = 0; i < CC2.length; i++) if (CC2[i].id === id) return CC2[i]; return null }

  // 错误记法：一笔 268 的 transfer
  const wrong = accounting.buildTransaction({
    scene: 'transfer', accounts: CC2, date: DATE, today: TODAY, now: 1000,
    amount: Y(268), from: cacc('c-bank'), to: cacc('c-credit')
  })
  check(wrong.ok, '错误记法（一笔 268 转账）在模型里是**合法**的 —— 所以拦不住，只能靠引导')
  if (wrong.ok) {
    eq(accounting.netWorthDelta(wrong.tx, CC2.reduce(function (m, a) { m[a.id] = a; return m }, {})), 0,
      '错误记法：净资产变化 0，那 18 元手续费被彻底吞掉了')
  }

  // 正确记法：本金走 transfer、手续费走 expense，两条
  const rightPrincipal = accounting.buildTransaction({
    scene: 'repay', accounts: CC2, date: DATE, today: TODAY, now: 1000,
    amount: Y(250), from: cacc('c-bank'), to: cacc('c-credit')
  })
  const rightFee = accounting.buildTransaction({
    scene: 'fee', accounts: CC2, date: DATE, today: TODAY, now: 1001,
    amount: Y(18), from: cacc('c-bank')
  })
  check(rightPrincipal.ok && rightFee.ok, '正确记法的两条都能构造')
  if (rightPrincipal.ok && rightFee.ok) {
    const byId2 = CC2.reduce(function (m, a) { m[a.id] = a; return m }, {})
    const netDelta = accounting.netWorthDelta(rightPrincipal.tx, byId2) + accounting.netWorthDelta(rightFee.tx, byId2)
    eq(netDelta, Y(-18), '正确记法：净资产 −18（手续费如实入账）')
    // 两条记法的银行卡余额一致（都扣了 268），净资产却差 18 —— 这就是"余额全对、统计全错"
    const bankWrong = wrong.ok ? wrong.tx.entries.filter(function (e) { return e.accountId === 'c-bank' })[0].delta : 0
    const bankRight = rightPrincipal.tx.entries.filter(function (e) { return e.accountId === 'c-bank' })[0].delta
      + rightFee.tx.entries.filter(function (e) { return e.accountId === 'c-bank' })[0].delta
    eq(bankWrong, bankRight, '两种记法的**银行卡余额完全一样**（都 −268）')
    note('余额一样、净资产差 18 —— 这正是"只核对余额"查不出这类错误的原因')
  }

  report('校验器')
} catch (e) {
  crash('校验器', e)
}
