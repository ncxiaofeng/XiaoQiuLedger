// tests/store.test.js
// 存储层与操作层的自检。全程离线（tests/_wxstub.js 注入内存存储）。
//
//   用法： node tests/store.test.js
//
// 重点守六件事：
//   1. **存不下时一个字都不能落地**（账户余额写了一半是最坏的结果）
//   2. 分片正确：交易落在它自己的月份分片里，月份索引跟着更新
//   3. 软删除是墓碑，且墓碑不参与任何计算
//   4. 撤销能退回上一步（add / delete / update 三种）
//   5. 凭据键**永远**不出现在备份里（备份会传到网盘、还会被转发进微信聊天）
//   6. 键清单是**派生**的（漏一个的后果是"备份成功、恢复后少一部分数据"）

const path = require('path')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

// ---------- 装桩 ----------
const stub = require('./_wxstub.js').createStub()
const S = stub.install()

const money = require('../utils/money.js')
const util = require('../utils/util.js')
const accounting = require('../utils/accounting.js')
const store = require('../utils/store.js')
const ops = require('../utils/ops.js')
const stats = require('../utils/stats.js')

function Y(s) {
  const t = String(s)
  if (Number(t) === 0) return 0
  const neg = t.charAt(0) === '-'
  const p = money.parseAmount(neg ? t.slice(1) : t)
  if (!p.ok) throw new Error('测试金额字面量非法：' + s)
  return neg ? -p.cents : p.cents
}

const TODAY = '2026-10-12'

// 每个 section 前重置存储，让用例之间互不干扰
function fresh() {
  stub.reset()
  store.initLedger()
  return { cash: null, bank: null, credit: null }
}

function mkAccounts() {
  const a = ops.addAccount({ name: '现金', type: 'asset', kind: 'cash', openingBalance: Y(1000), openingDate: '2026-01-01' })
  const b = ops.addAccount({ name: '银行卡', type: 'asset', kind: 'bank', openingBalance: Y(5000), openingDate: '2026-01-01' })
  const c = ops.addAccount({ name: '信用卡', type: 'liability', kind: 'credit', openingBalance: 0, openingDate: '2026-01-01' })
  if (!a.ok) throw new Error('建现金账户失败：' + a.message)
  if (!b.ok) throw new Error('建银行卡失败：' + b.message)
  if (!c.ok) throw new Error('建信用卡失败：' + c.message)
  return { cash: a.account, bank: b.account, credit: c.account }
}

function accs() { return store.getAccounts() }
function liveTxs() { return store.getLiveTransactions() }
function nw(asOf) { return stats.netWorth(accs(), liveTxs(), asOf || TODAY).net }

try {
  // ============================================================
  section('初始化与账户')
  // ============================================================

  fresh()
  const meta0 = store.getMeta()
  check(!!meta0.ledgerId, 'initLedger 生成了 ledgerId')
  eq(meta0.revision, 0, '新账本 revision 从 0 开始')
  eq(meta0.months, [], '新账本没有月份')
  eq(store.getAccounts(), [], '新账本没有账户')

  const A = mkAccounts()
  eq(store.getAccounts().length, 3, '建了三个账户')
  eq(nw('2026-01-01'), Y(6000), '期初净资产 = 1000 + 5000（信用卡欠 0）')

  // 期初余额在生效日之前不计入
  eq(nw('2025-12-31'), 0, '开户日之前净资产为 0')

  // 重名
  const dup = ops.addAccount({ name: '现金', type: 'asset', kind: 'cash' })
  eq(dup.ok, false, '重名账户被拒')
  eq(dup.error, 'dup-name', '拒绝原因是 dup-name')

  // 非法类型
  eq(ops.addAccount({ name: 'X', type: 'Asset' }).ok, false, '大写的账户类型被拒')
  eq(ops.addAccount({ name: '', type: 'asset' }).ok, false, '空名称被拒')

  // 账户类型不可改
  const imm = ops.updateAccount(A.cash.id, { type: 'liability' })
  eq(imm.ok, false, '改账户类型被拒')
  eq(imm.error, 'immutable', '拒绝原因是 immutable')
  check(imm.message.indexOf('停用') >= 0, '错误文案给出了正确做法（停用+新建）')

  // 可改的字段正常改
  const ren = ops.updateAccount(A.cash.id, { name: '零钱' })
  check(ren.ok, '改账户名可以')

  // ============================================================
  section('记一笔：分片与月份索引')
  // ============================================================

  fresh()
  const B = mkAccounts()

  // revision 用相对量断言：建账户也会涨 revision（账户列表是账本内容的一部分），
  // 写死绝对数字会让测试在"前面多加一个账户"时莫名其妙地红。
  const revBeforeR1 = store.getMeta().revision

  const r1 = ops.addTransaction({
    scene: 'income', amount: Y(8000), date: '2026-09-05',
    to: B.bank, accounts: accs(), today: TODAY
  })
  check(r1.ok, '记一笔 9 月收入：' + (r1.ok ? '' : r1.message))
  eq(r1.tx.date, '2026-09-05', '日期保持原样')
  eq(store.getMeta().revision, revBeforeR1 + 1, 'revision 递增 1')
  eq(store.getMeta().months, ['2026-09'], '月份索引里出现 2026-09')

  // 交易必须落在它自己的月份分片里
  eq(store.getMonth('2026-09').length, 1, '交易在 2026-09 分片里')
  eq(store.getMonth('2026-10').length, 0, '2026-10 分片是空的')

  const r2 = ops.addTransaction({
    scene: 'expense', amount: Y(100), date: '2026-10-03',
    from: B.cash, accounts: accs(), today: TODAY
  })
  check(r2.ok, '记一笔 10 月支出')
  eq(store.getMeta().months, ['2026-09', '2026-10'], '月份索引变成两个月，且有序')
  eq(store.getMeta().revision, revBeforeR1 + 2, 'revision 又递增 1')
  eq(store.getAllTransactions().length, 2, '全量读取拿到两笔')

  eq(nw(), Y(6000 + 8000 - 100), '两笔之后净资产 = 6000 + 8000 − 100')

  // ============================================================
  section('跨月改日期：两个分片一起动')
  // ============================================================

  const moved = ops.updateTransaction(r1.tx.id, {
    scene: 'income', amount: Y(8000), date: '2026-10-05',
    to: B.bank, accounts: accs(), today: TODAY
  })
  check(moved.ok, '把 9 月那笔改到 10 月')
  eq(store.getMonth('2026-09').length, 0, '旧分片里没有了')
  eq(store.getMonth('2026-10').length, 2, '新分片里有两笔')
  eq(store.getMeta().months, ['2026-10'], '清空的 9 月从月份索引里消失（否则明细页会出现空白月份）')
  eq(store.getAllTransactions().length, 2, '总数不变')
  eq(moved.tx.rev, 2, '改过之后 rev 递增')

  // ============================================================
  section('软删除、恢复、清理墓碑')
  // ============================================================

  const del = ops.deleteTransaction(r2.tx.id)
  check(del.ok, '删除一笔')
  eq(store.getMonth('2026-10').length, 2, '墓碑仍留在分片里（撤销和多设备合并都依赖它）')
  eq(liveTxs().length, 1, '活着的只剩一笔')
  eq(nw(), Y(14000), '删掉 100 的支出后净资产回到 14000')

  const res = ops.restoreTransaction(r2.tx.id)
  check(res.ok, '恢复被删的那笔')
  eq(liveTxs().length, 2, '恢复后又是两笔')
  eq(nw(), Y(13900), '净资产回到 13900')

  ops.deleteTransaction(r2.tx.id)
  const purged = ops.purgeTombstones()
  check(purged.ok, '清理墓碑')
  eq(purged.removed, 1, '清掉了 1 笔')
  eq(store.getMonth('2026-10').length, 1, '墓碑从分片里真的没了')
  eq(ops.purgeTombstones().error, 'nothing', '再清一次会说没有可清的')

  // ============================================================
  section('撤销：add / delete / update')
  // ============================================================

  fresh()
  const C = mkAccounts()

  // 撤销"新增"
  const t1 = ops.addTransaction({ scene: 'expense', amount: Y(50), date: TODAY, from: C.cash, accounts: accs(), today: TODAY })
  check(t1.ok, '记一笔 50 支出')
  eq(nw(), Y(5950), '净资产 5950')
  const u1 = ops.undo()
  check(u1.ok, '撤销成功')
  eq(u1.undone.kind, 'add', '撤销的是"新增"')
  eq(nw(), Y(6000), '撤销后净资产回到 6000')
  eq(liveTxs().length, 0, '撤销后没有活着的交易')

  // 撤销"删除"
  const t2 = ops.addTransaction({ scene: 'expense', amount: Y(70), date: TODAY, from: C.cash, accounts: accs(), today: TODAY })
  ops.deleteTransaction(t2.tx.id)
  eq(liveTxs().length, 0, '删掉之后没有活着的交易')
  const u2 = ops.undo()
  eq(u2.undone.kind, 'delete', '撤销的是"删除"')
  eq(liveTxs().length, 1, '撤销删除后那笔回来了')
  eq(nw(), Y(5930), '净资产回到 5930')

  // 撤销"修改"
  const u3a = ops.updateTransaction(t2.tx.id, { scene: 'expense', amount: Y(999), date: TODAY, from: C.cash, accounts: accs(), today: TODAY })
  check(u3a.ok, '把 70 改成 999')
  eq(nw(), Y(5001), '净资产变成 5001')
  const u3 = ops.undo()
  eq(u3.undone.kind, 'update', '撤销的是"修改"')
  eq(nw(), Y(5930), '撤销修改后回到 5930（金额退回 70）')
  eq(liveTxs().length, 1, '还是一笔')

  // 撤销栈空了
  store.clearUndo()
  eq(ops.undo().error, 'empty', '撤销栈空了会说没有可撤销的操作')

  // ============================================================
  section('★ 存不下时一个字都不能落地')
  // ============================================================
  // 这是本文件最要紧的一段。真机上 1MB 单键 / 10MB 总量的表现是
  // setStorageSync 抛异常，而 writeKey 捕获后只打日志 ——
  // 如果没人测过这条路径，"存储满了会不会写进去一半"就永远是未验证的。

  fresh()
  const D = mkAccounts()

  // 先成功写一笔 10 月的账，后面验证它有没有被误伤
  const good = ops.addTransaction({ scene: 'expense', amount: Y(10), date: '2026-10-01', from: D.cash, accounts: accs(), today: TODAY })
  check(good.ok, '先写一笔正常的账')
  const revBefore = store.getMeta().revision
  const shardBefore = JSON.stringify(store.getMonth('2026-10'))

  // 让下一次写 meta 失败（meta 是提交点，写在最后）
  S.failWrites = 1
  S.failKeys = ['ledger_meta']

  const failed = ops.addTransaction({ scene: 'expense', amount: Y(20), date: '2026-10-02', from: D.cash, accounts: accs(), today: TODAY })
  eq(failed.ok, false, 'meta 写失败 → 整笔提交失败')
  eq(failed.error, 'storage-full', '失败原因是 storage-full')
  check(failed.message.indexOf('撤销') >= 0, '错误文案说明改动已全部撤销')

  S.failWrites = 0
  S.failKeys = null

  // ⚠️ 核心断言：分片必须**回到写之前的样子**。
  // 分片是先写的、写成功了；meta 写失败之后回滚必须把它也退回去，
  // 否则会留下"账目多了 20 元，但 revision 没变"的幽灵数据。
  eq(JSON.stringify(store.getMonth('2026-10')), shardBefore, '★ 分片内容完全回到提交前（没有写进去一半）')
  eq(store.getMeta().revision, revBefore, '★ revision 没有变')
  eq(liveTxs().length, 1, '★ 活着的交易仍然只有那一笔')
  eq(nw(), Y(5990), '★ 净资产没被改动（6000 − 10）')

  // 新建月份分片时失败，那个键必须被彻底删掉（不是留个空数组）
  S.failWrites = 1
  S.failKeys = ['ledger_meta']
  const failed2 = ops.addTransaction({ scene: 'expense', amount: Y(30), date: '2026-11-05', from: D.cash, accounts: accs(), today: TODAY })
  eq(failed2.ok, false, '写新月份分片后 meta 失败 → 提交失败')
  S.failWrites = 0
  S.failKeys = null
  eq(store.getMeta().months, ['2026-10'], '★ 回滚后月份索引里没有 2026-11')
  check(!('ledger_tx_2026-11' in S.store), '★ 新建的分片键被彻底删掉，不留空壳')

  // 单键超过 1MB 上限：把上限调小来模拟
  const limitBefore = S.keyLimit
  S.keyLimit = 120
  const tooBig = ops.addTransaction({
    scene: 'expense', amount: Y(40), date: '2026-12-01',
    from: D.cash, accounts: accs(), today: TODAY, note: '这个备注很长'.repeat(30)
  })
  eq(tooBig.ok, false, '超过单键上限 → 提交失败')
  S.keyLimit = limitBefore
  eq(store.getMeta().months, ['2026-10'], '★ 超限之后月份索引没变')
  eq(store.getMeta().revision, revBefore, '★ 超限之后 revision 没变')

  note('真机上这里是 setStorageSync 抛 errno 100002，store.writeKey 捕获后返回 false')

  // ============================================================
  section('导入批次：原子性 + 整批撤销')
  // ============================================================

  fresh()
  const E = mkAccounts()

  function mkTx(date, amount, cat) {
    const b = accounting.buildTransaction({
      scene: 'expense', amount: amount, date: date, from: E.cash,
      accounts: accs(), category: cat, note: '导入的', today: TODAY, now: 1000
    })
    if (!b.ok) throw new Error('构造失败：' + b.message)
    return b.tx
  }

  const batch = [mkTx('2026-07-10', Y(11), 'c1'), mkTx('2026-07-11', Y(22), 'c1'),
    mkTx('2026-08-05', Y(33), 'c2')]
  const imp = ops.importBatch(batch, { source: 'wechat', label: '微信账单' })
  check(imp.ok, '导入三笔（跨两个月）：' + (imp.ok ? '' : imp.message))
  eq(imp.count, 3, '导入了 3 笔')
  eq(imp.months, ['2026-07', '2026-08'], '横跨两个月')
  eq(store.getMonth('2026-07').length, 2, '7 月分片有两笔')
  eq(store.getMonth('2026-08').length, 1, '8 月分片有一笔')
  eq(store.getBatches().length, 1, '记了一个批次')
  eq(store.getMeta().pendingImport, null, '导入成功后 pendingImport 标记被清掉')

  // 批次里的交易都带 batchId
  const inBatch = store.getAllTransactions().filter(function (t) { return t.importBatchId === imp.batchId })
  eq(inBatch.length, 3, '三笔都带上了批次 id')

  // 整批撤销
  const ub = ops.undoBatch(imp.batchId)
  check(ub.ok, '整批撤销')
  eq(ub.removed, 3, '撤掉了 3 笔')
  eq(liveTxs().length, 0, '撤销后没有活着的交易')
  eq(store.getBatches().length, 0, '批次记录也被清掉')
  eq(nw(), Y(6000), '净资产回到导入前')

  // 半途而废的导入：手工造一个残留标记
  const m = store.getMeta()
  m.pendingImport = { batchId: 'batch-ghost', months: ['2026-07'], at: 1, count: 5 }
  store.writeKey(store.KEYS.META, m)
  const pi = store.pendingImportInfo()
  check(!!pi, '残留的 pendingImport 能被读出来（启动时据此提示用户）')
  eq(pi.batchId, 'batch-ghost', '标记里带批次 id')

  const rb = ops.rollbackPendingImport()
  check(rb.ok, '回滚未完成的导入')
  check(rb.uncertain === true, '批次记录不存在时如实回报"无法精确定位"')
  eq(store.pendingImportInfo(), null, '回滚后标记被清掉')

  // ============================================================
  section('对账调整：允许清零和负数')
  // ============================================================

  fresh()
  const F = mkAccounts()

  // 先花掉 300，让现金变成 700
  ops.addTransaction({ scene: 'expense', amount: Y(300), date: '2026-10-01', from: F.cash, accounts: accs(), today: TODAY })
  eq(stats.scalarOf(F.cash, liveTxs(), TODAY), Y(700), '现金变成 700')

  // 对账：实际是 693
  const adj = ops.adjustToBalance(F.cash.id, '693', { today: TODAY, date: '2026-10-02', asOf: '2026-10-02' })
  check(adj.ok, '对账到 693：' + (adj.ok ? '' : adj.message))
  eq(stats.scalarOf(F.cash, liveTxs(), TODAY), Y(693), '对账后现金是 693')

  // 对账到 0（这是 parseAmount 走不通、必须用 parseBalance 的路径）
  const zero = ops.adjustToBalance(F.cash.id, '0', { today: TODAY, date: '2026-10-03', asOf: '2026-10-03' })
  check(zero.ok, '对账到 0：' + (zero.ok ? '' : zero.message))
  eq(stats.scalarOf(F.cash, liveTxs(), TODAY), 0, '现金清零')

  // 对账到负数（透支）
  const neg = ops.adjustToBalance(F.cash.id, '-150', { today: TODAY, date: '2026-10-04', asOf: '2026-10-04' })
  check(neg.ok, '对账到 −150（透支）：' + (neg.ok ? '' : neg.message))
  eq(stats.scalarOf(F.cash, liveTxs(), TODAY), Y(-150), '现金变成 −150')

  // 余额一致时不产生空交易
  const noop = ops.adjustToBalance(F.cash.id, '-150', { today: TODAY, date: '2026-10-05', asOf: '2026-10-05' })
  eq(noop.ok, false, '账面与实际一致时拒绝生成零调整')
  eq(noop.error, 'noop', '拒绝原因是 noop')

  // 对账调整不计收支
  const st = stats.monthStats(accs(), liveTxs(), '2026-10')
  eq(st.income, 0, '对账不产生收入')
  eq(st.expense, Y(300), '对账不影响支出（只有那笔 300 的消费）')
  check(st.adjustDelta !== 0, '但调整净额非零 —— 统计页要靠它解释净资产与结余的差')
  eq(st.netWorthChange, st.balance + st.adjustDelta + st.openingImpact, '对账后恒等式依然成立')

  // ============================================================
  section('完整性检查')
  // ============================================================

  fresh()
  const G = mkAccounts()
  ops.addTransaction({ scene: 'expense', amount: Y(10), date: '2026-10-01', from: G.cash, accounts: accs(), today: TODAY })

  let ci = store.checkIntegrity()
  check(ci.ok, '干净账本通过完整性检查：' + JSON.stringify(ci.problems))
  eq(ci.stats.transactions, 1, '统计里有 1 笔交易')
  eq(ci.stats.accounts, 3, '统计里有 3 个账户')

  // 手工往分片里塞一个引用不存在账户的交易
  const shard = store.getMonth('2026-10')
  shard.push({
    id: 'tx-ghost', type: 'expense', date: '2026-10-02', amount: Y(5),
    entries: [{ accountId: 'acc-nonexistent', delta: -Y(5) }], rev: 1, createdAt: 1, updatedAt: 1
  })
  store.writeKey(store.txKey('2026-10'), shard)
  ci = store.checkIntegrity()
  eq(ci.ok, false, '引用了不存在账户的交易被查出来')
  check(ci.problems.some(function (p) { return p.code === 'tx-invalid' }), '报的是 tx-invalid')

  // 交易落在错误的月份分片里
  fresh()
  const H = mkAccounts()
  ops.addTransaction({ scene: 'expense', amount: Y(10), date: '2026-10-01', from: H.cash, accounts: accs(), today: TODAY })
  const s2 = store.getMonth('2026-10')
  store.writeKey(store.txKey('2026-11'), s2)      // 把 10 月的分片复制到 11 月
  const m2 = store.getMeta()
  m2.months = ['2026-10', '2026-11']
  store.writeKey(store.KEYS.META, m2)
  ci = store.checkIntegrity()
  eq(ci.ok, false, '分片与日期不符被查出来')
  check(ci.problems.some(function (p) { return p.code === 'tx-shard' }), '报的是 tx-shard')

  // 分片内 id 重复
  fresh()
  const I = mkAccounts()
  ops.addTransaction({ scene: 'expense', amount: Y(10), date: '2026-10-01', from: I.cash, accounts: accs(), today: TODAY })
  const s3 = store.getMonth('2026-10')
  s3.push(JSON.parse(JSON.stringify(s3[0])))
  store.writeKey(store.txKey('2026-10'), s3)
  ci = store.checkIntegrity()
  check(ci.problems.some(function (p) { return p.code === 'tx-dup' }), '分片内重复 id 被查出来')

  // 累计退款超额
  fresh()
  const J = mkAccounts()
  const orig = ops.addTransaction({ scene: 'expense', amount: Y(50), date: '2026-10-01', from: J.credit, accounts: accs(), today: TODAY })
  const byId = store.accountIndex()
  const mkRefund = function (amt, id) {
    const b = accounting.buildTransaction({
      scene: 'refund', amount: amt, date: '2026-10-05', to: J.credit,
      accounts: accs(), refundOf: orig.tx.id, id: id, today: TODAY, now: 1,
      txById: (function () { const m = {}; m[orig.tx.id] = orig.tx; return m })()
    })
    if (!b.ok) throw new Error('构造退款失败：' + b.message)
    return b.tx
  }
  const refs = [mkRefund(Y(30), 'r1'), mkRefund(Y(30), 'r2')]
  const impRef = ops.importBatch(refs, { label: '退款' })
  check(impRef.ok, '导入两笔各 30 的退款（原消费只有 50）')
  ci = store.checkIntegrity()
  check(ci.problems.some(function (p) { return p.code === 'refund-overspend' }),
    '累计退款 60 > 原消费 50 被查出来')

  // ============================================================
  section('备份：键清单是派生的，凭据永不外泄')
  // ============================================================

  fresh()
  const K = mkAccounts()
  ops.addTransaction({ scene: 'expense', amount: Y(10), date: '2026-09-01', from: K.cash, accounts: accs(), today: TODAY })
  ops.addTransaction({ scene: 'expense', amount: Y(20), date: '2026-10-01', from: K.cash, accounts: accs(), today: TODAY })

  const keys = store.dataKeys()
  check(keys.indexOf('ledger_tx_2026-09') >= 0, '键清单里自动包含了 9 月的分片（派生而非手写）')
  check(keys.indexOf('ledger_tx_2026-10') >= 0, '键清单里自动包含了 10 月的分片')
  check(keys.indexOf(store.KEYS.DAVCFG) < 0, '⚠️ 键清单里**没有**凭据键')

  // 塞一份凭据进去，然后导出
  store.saveDavConfig({ user: 'me@example.com', password: 'very-secret-app-password' })
  const dump = store.dumpKeys()
  eq(JSON.stringify(dump).indexOf('very-secret-app-password'), -1, '★ 导出的备份里搜不到应用密码')
  eq(JSON.stringify(dump).indexOf('me@example.com'), -1, '★ 导出的备份里搜不到账号')
  check(dump['ledger_tx_2026-09'] !== undefined, '但备份里确实有 9 月的数据')

  // 恢复时凭据键被无条件剔除
  const evil = { 'ledger_accounts': [], 'ledger_davcfg': { user: 'attacker', password: 'stolen' } }
  store.replaceKeys(evil)
  const cfgAfter = store.getDavConfig()
  eq(cfgAfter.user, 'me@example.com', '★ 恢复一份带凭据的备份，本机凭据**没有被覆盖**')
  eq(cfgAfter.password, 'very-secret-app-password', '★ 密码也没被覆盖')
  eq(store.getAccounts(), [], '但账户被换成了备份里的（空）')

  // 恢复会把备份里没有的键写空
  fresh()
  const L = mkAccounts()
  ops.addTransaction({ scene: 'expense', amount: Y(10), date: '2026-10-01', from: L.cash, accounts: accs(), today: TODAY })
  store.replaceKeys({ 'ledger_accounts': [{ id: 'x', name: 'X', type: 'asset', kind: 'cash' }] })
  eq(store.getMonth('2026-10').length, 0, '★ 备份里没有的月份分片被写空（否则恢复完还混着旧数据）')

  // ============================================================
  section('同步路径规范化')
  // ============================================================

  eq(store.normalizeDavPath('bookkeeping/ledger.json'), 'bookkeeping/ledger.json', '正常路径原样')
  eq(store.normalizeDavPath('/bookkeeping/ledger.json'), 'bookkeeping/ledger.json', '剥掉开头的斜杠')
  eq(store.normalizeDavPath('bookkeeping/'), 'bookkeeping/ledger.json',
    '★ 结尾是斜杠当文件夹，补上文件名（不能剥成根目录文件）')
  eq(store.normalizeDavPath('bookkeeping'), 'bookkeeping/ledger.json', '没写后缀补 .json')
  eq(store.normalizeDavPath(''), 'bookkeeping/ledger.json', '空值回落到默认路径')
  eq(store.normalizeDavPath('../../etc/passwd'), 'bookkeeping/ledger.json', '带 .. 的路径被拒')
  eq(store.normalizeDavPath('我的账本\\账.json'), '我的账本/账.json', '反斜杠归一成正斜杠')

  // 凭据归一化
  const cfg = store.saveDavConfig({ server: '  https://dav.jianguoyun.com/dav/  ', user: '  a@b.com ', autoSync: 'yes' })
  eq(cfg.server, 'https://dav.jianguoyun.com/dav/', '服务器地址去空白')
  eq(cfg.user, 'a@b.com', '账号去空白')
  eq(cfg.autoSync, true, 'autoSync 只有显式 false 才关')
  eq(store.saveDavConfig({ autoSync: false }).autoSync, false, '显式 false 能关掉')

  store.clearDavCredentials()
  const cleared = store.getDavConfig()
  eq(cleared.user, '', '清除凭据后账号为空')
  eq(cleared.password, '', '清除凭据后密码为空')
  eq(cleared.path, 'bookkeeping/ledger.json', '清除凭据不动路径')

  // ============================================================
  section('排序键的确定性')
  // ============================================================

  const txs = [
    { id: 'a', date: '2026-10-01', createdAt: 100 },
    { id: 'b', date: '2026-10-01', createdAt: 200 },
    { id: 'c', date: '2026-10-02', createdAt: 50 },
    { id: 'd', date: '2026-10-01', createdAt: 200 }     // 和 b 同日期同时间戳
  ]
  const sorted1 = txs.slice().sort(ops.compareTxDesc).map(function (t) { return t.id })
  eq(sorted1[0], 'c', '日期最新的排最前')
  eq(sorted1[1], 'd', '同日期同时间戳时按 id 兜底（d > b）')
  eq(sorted1[2], 'b', '然后是 b')
  eq(sorted1[3], 'a', '最后是 a')

  // 打乱输入顺序，结果必须一样（否则"复制上一笔"会复制到别的账）
  const shuffled = txs.slice().reverse().sort(ops.compareTxDesc).map(function (t) { return t.id })
  eq(shuffled, sorted1, '★ 输入顺序不影响结果（排序是确定的）')

  // ============================================================
  section('记住常用账户与分类')
  // ============================================================

  fresh()
  const M = mkAccounts()
  ops.rememberUsage({ category: 'c-food', entries: [{ accountId: M.cash.id }] })
  ops.rememberUsage({ category: 'c-traffic', entries: [{ accountId: M.bank.id }] })
  ops.rememberUsage({ category: 'c-food', entries: [{ accountId: M.cash.id }] })

  const st2 = ops.getSettings()
  eq(st2.recentCategories[0], 'c-food', '最近用过的分类排最前')
  eq(st2.recentCategories[1], 'c-traffic', '之前的分类还在')
  eq(st2.recentCategories.length, 2, '重复使用不产生重复项')
  eq(st2.recentAccounts[0], M.cash.id, '最近用过的账户排最前')
  eq(st2.lastAccountId, M.cash.id, '记住上次用的账户')

  // 上限
  for (let i = 0; i < 15; i++) ops.rememberUsage({ category: 'c-' + i, entries: [{ accountId: M.cash.id }] })
  check(ops.getSettings().recentCategories.length <= 8, '最近分类有上限（不会无限增长）')

  report('存储与操作')
} catch (e) {
  crash('存储与操作', e)
}
