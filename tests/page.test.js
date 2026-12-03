// tests/page.test.js
// 页面与组件的**逻辑层**集成测试。
//
//   用法： node tests/page.test.js
//
// 【这个文件在证明什么】
// 我跑不了微信开发者工具，也没法在真机上点。但我能做一件很接近的事：
// 把页面代码**原样 require 进来**，给它一个 Page()/Component() 捕获器、
// 一个能同步生效的 setData、以及那个 wx 桩，然后直接调它的 onShow/refresh/交互方法。
//
// 它证明的：页面从存储读数据 → 算出显示值 → 交互方法改写数据 → 落库，这条链是通的。
// 它证明不了的：wxml 渲染成什么样、手指点上去有没有反应 —— 那些只能靠真机。
// （前半部分由 tests/ui.test.js 静态兜着：绑定的事件函数必须真的存在。）
//
// 最有价值的一条在最下面：**十个记账场景，逐个用表单组件拼出输入，
// 再喂给 ops.addTransaction**。这条链走过一遍，就说明"表单能拼出引擎接受的输入"
// 对所有场景都成立，而不是只对手工试的那一个成立。

const path = require('path')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

const stub = require('./_wxstub.js').createStub()
stub.install()

const ROOT = path.join(__dirname, '..')

// 页面里会调 getApp()。给一个最小替身，字段和 app.js 的 globalData 对齐。
const appMock = {
  globalData: {
    integrity: { ok: true, problems: [], stats: {} },
    pendingImport: null,
    bootProblems: [],
    listJumpMonth: ''
  },
  recheck: function () { return this.globalData }
}
global.getApp = function () { return appMock }

// 加载一个 Page/Component 定义并把它实例化。
// setData 在这里是**同步**的（真机上 this.data 也是同步更新的，只有视图是异步的），
// 所以断言可以紧跟在方法调用后面。
function load(defPath, kind) {
  let config = null
  const key = kind === 'component' ? 'Component' : 'Page'
  global[key] = function (c) { config = c }
  delete require.cache[require.resolve(defPath)]
  require(defPath)
  delete global[key]
  if (!config) throw new Error('没有捕获到 ' + key + ' 定义：' + defPath)

  const inst = {}
  Object.keys(config).forEach(function (k) { inst[k] = config[k] })
  inst.data = JSON.parse(JSON.stringify(config.data || {}))

  // 组件的方法在 config.methods 里，页面的是顶层 —— 两种都要能调到
  if (kind === 'component') {
    Object.keys(config.methods || {}).forEach(function (k) { inst[k] = config.methods[k] })
    // properties 的默认值也塞进 data（真机上框架会做这件事）
    Object.keys(config.properties || {}).forEach(function (k) {
      if (inst.data[k] === undefined) {
        const p = config.properties[k]
        inst.data[k] = (p && p.value !== undefined) ? p.value : null
      }
    })
    inst.observers = config.observers || {}
  }

  inst.setData = function (patch) {
    const p = patch || {}
    Object.keys(p).forEach(function (k) { inst.data[k] = p[k] })
  }
  inst.triggerEvent = function (name, detail) {
    (inst._events = inst._events || []).push({ name: name, detail: detail })
  }
  return inst
}

const store = require(path.join(ROOT, 'utils/store.js'))
const ops = require(path.join(ROOT, 'utils/ops.js'))
const money = require(path.join(ROOT, 'utils/money.js'))
const date = require(path.join(ROOT, 'utils/date.js'))

try {
  store.initLedger()
  ops.seedDefaultCategories()

  const TODAY = date.todayStr()
  const Y = money.centsOf

  // ============================================================
  section('准备：建账户')
  // ============================================================

  const r1 = ops.addAccount({ name: '现金', type: 'asset', kind: 'cash', openingBalance: Y('1000') })
  check(r1.ok, '建资产账户：' + (r1.message || ''))
  const cash = r1.account

  const r2 = ops.addAccount({ name: '招行卡', type: 'asset', kind: 'bank', openingBalance: Y('5000') })
  check(r2.ok, '建第二个资产账户')
  const bank = r2.account

  const r3 = ops.addAccount({ name: '信用卡', type: 'liability', kind: 'credit', openingBalance: Y('0') })
  check(r3.ok, '建负债账户')
  const credit = r3.account

  const r4 = ops.addAccount({ name: '已停用的卡', type: 'asset', kind: 'bank', openingBalance: Y('0') })
  ops.archiveAccount(r4.account.id, true)

  const categories = store.getCategories()
  check(categories.length === 24, '默认分类写进了存储（24 条），实际 ' + categories.length)

  // ============================================================
  section('记账表单：十个场景逐个拼输入并落库')
  // ============================================================
  // 这一节是最要紧的：它把"表单能拼出什么"和"引擎接受什么"对起来验。
  // 手工试一个场景通过，不代表另外九个也通过 —— 每个场景的槽位、方向、
  // 分类规则都不一样。

  function freshForm() {
    const form = load(path.join(ROOT, 'components/transaction-form/transaction-form.js'), 'component')
    // 属性先就位，再**按框架的方式**触发 observer（真机上 show 变 true 时框架会调它）。
    // 直接调 resetForm 也行，但那样就绕过了 observer 的接线 —— 而接线错了
    // （比如 watch 的字段名写错）正是最该被这条测到的。
    form.data.today = TODAY
    form.data.accounts = store.getAccounts()
    form.data.categories = store.getCategories()
    form.data.settings = ops.getSettings()
    form.data.balances = {
      [cash.id]: Y('1000'),
      [bank.id]: Y('5000'),
      [credit.id]: Y('0'),
      [r4.account.id]: 0
    }
    const obs = form.observers['show, editTx, editId']
    if (!obs) throw new Error('表单组件没有定义 show/editTx/editId 的 observer')
    obs.call(form, true, form.data.editTx, form.data.editId)
    return form
  }

  // 按槽位标签选账户：比按下标稳，指示的是"我要这笔钱从哪个账户走"
  function pickSlot(form, slotKey, account) {
    form.onSlotPick({ currentTarget: { dataset: { key: slotKey, id: account.id } } })
  }

  function submitThrough(form, expectedOk, label) {
    const r = form.buildInput()
    if (!r.ok) {
      check(!expectedOk, label + '：表单拒绝了这个输入 → ' + r.error)
      return null
    }
    const saved = ops.addTransaction(r.input, { today: TODAY })
    check(saved.ok, label + '：落库失败 → ' + (saved.message || ''))
    if (saved.ok) ops.rememberUsage(saved.tx)
    return saved.ok ? saved.tx : null
  }

  // ---- 支出 ----
  let f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'expense' } } })
  pickSlot(f, 'from', bank)
  f.onAmount({ detail: { value: '35.50' } })
  f.onCategory({ currentTarget: { dataset: { name: '餐饮' } } })
  f.onNote({ detail: { value: '午饭' } })
  const txExpense = submitThrough(f, true, '支出')
  if (txExpense) {
    eq(txExpense.type, 'expense', '支出存成了 expense 类型')
    eq(txExpense.amount, 3550, '35.50 存成 3550 分')
    eq(txExpense.entries.length, 1, '支出只有一条账户变动')
    eq(txExpense.entries[0].delta, -3550, '从资产账户出账 → delta 是负的')
  }

  // ---- 收入 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'income' } } })
  pickSlot(f, 'to', bank)
  f.onAmount({ detail: { value: '12000' } })
  f.onCategory({ currentTarget: { dataset: { name: '工资' } } })
  const txIncome = submitThrough(f, true, '收入')
  if (txIncome) eq(txIncome.type, 'income', '收入存成了 income 类型')

  // ---- 信用卡消费（支出场景 + 负债账户）----
  // 这是"场景不是类型"的直接体现：同一个支出场景，选到信用卡，
  // 引擎自动算出"欠款增加"，不需要另一个场景
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'expense' } } })
  pickSlot(f, 'from', credit)
  f.onAmount({ detail: { value: '88' } })
  const txCredit = submitThrough(f, true, '信用卡消费')
  if (txCredit) {
    eq(txCredit.type, 'expense', '信用卡消费在存储里也是 expense')
    eq(txCredit.entries[0].delta, 8800, '负债账户 out → delta 是正的（欠款增加）')
  }

  // ---- 还款 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'repay' } } })
  pickSlot(f, 'from', bank)
  pickSlot(f, 'to', credit)
  f.onAmount({ detail: { value: '88' } })
  const txRepay = submitThrough(f, true, '还款')
  if (txRepay) {
    eq(txRepay.type, 'transfer', '还款是 transfer（不重复计入支出）')
    eq(txRepay.entries.length, 2, '还款有两条腿')
  }

  // ---- 转账 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'transfer' } } })
  pickSlot(f, 'from', bank)
  pickSlot(f, 'to', cash)
  f.onAmount({ detail: { value: '200' } })
  submitThrough(f, true, '转账')

  // ---- 借入 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'borrow' } } })
  pickSlot(f, 'from', credit)
  pickSlot(f, 'to', bank)
  f.onAmount({ detail: { value: '500' } })
  submitThrough(f, true, '借入')

  // ---- 借出 / 收回 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'lend' } } })
  pickSlot(f, 'from', bank)
  pickSlot(f, 'to', cash)
  f.onAmount({ detail: { value: '300' } })
  submitThrough(f, true, '借出')

  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'collect' } } })
  pickSlot(f, 'from', cash)
  pickSlot(f, 'to', bank)
  f.onAmount({ detail: { value: '300' } })
  submitThrough(f, true, '收回借款')

  // ---- 退款（未勾稽原消费 → 只能单账户，表单天然满足）----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'refund' } } })
  pickSlot(f, 'to', bank)
  f.onAmount({ detail: { value: '20' } })
  f.onCategory({ currentTarget: { dataset: { name: '购物' } } })
  const txRefund = submitThrough(f, true, '退款')
  if (txRefund) {
    eq(txRefund.type, 'refund', '退款存成了 refund 类型（不是 income）')
    eq(txRefund.entries.length, 1, '未勾稽的退款只有一条腿')
  }

  // ---- 手续费 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'fee' } } })
  pickSlot(f, 'from', bank)
  f.onAmount({ detail: { value: '3' } })
  const txFee = submitThrough(f, true, '手续费')
  if (txFee) eq(txFee.type, 'expense', '手续费是 expense（算支出）')

  // ---- 余额调整 ----
  f = freshForm()
  f.onScene({ currentTarget: { dataset: { id: 'adjust' } } })
  pickSlot(f, 'account', bank)
  f.onTarget({ detail: { value: '6000' } })     // 账面是 5000 附近，改成 6000
  const txAdjust = submitThrough(f, true, '余额调整')
  if (txAdjust) {
    eq(txAdjust.type, 'adjust', '余额调整存成了 adjust 类型')
    eq(txAdjust.date, TODAY, '调整的日期被锁成今天（不能补历史，见表单里的说明）')
  }

  note('十个场景全部走通：表单拼出的输入，引擎一个都没拒')

  // ============================================================
  section('首页')
  // ============================================================

  const index = load(path.join(ROOT, 'pages/index/index.js'), 'page')
  index.onShow()

  check(index.data.hasAccounts, '首页认出了有账户')
  check(index.data.recent.length > 0, '首页列出了最近几笔，实际 ' + index.data.recent.length + ' 条')
  check(index.data.recent.length <= 5, '最近几笔不超过 5 条')
  check(index.data.monthIncomeText !== '0.00', '本月收入不是 0：' + index.data.monthIncomeText)
  check(index.data.accounts.length === 4, '首页拿到了全部 4 个账户（含停用的）')

  // ⚠️ 首页**刻意不显示资产**（记账经常在别人面前做，净资产不该随手被看见）。
  // 这几条断言是钉住那个决定的 —— 哪天有人"顺手"把净资产加回首页，测试会红。
  eq(index.data.netWorthText, undefined, '首页没有净资产这个字段')
  eq(index.data.assetsText, undefined, '首页没有总资产')
  eq(index.data.liabilitiesText, undefined, '首页没有总负债')
  check(/^[\d,]+\.\d\d$/.test(index.data.monthBalanceText), '首页显示的是本月结余：' + index.data.monthBalanceText)

  // 本月结余要和独立算出来的一致
  {
    const accs = store.getAccounts()
    const txs = store.getLiveTransactions()
    const stats = require(path.join(ROOT, 'utils/stats.js'))
    const ms = stats.monthStats(accs, txs, date.monthOf(TODAY))
    eq(index.data.monthBalanceText, money.formatCents(ms.balance), '本月结余与 stats.monthStats 一致')
    eq(index.data.monthExpenseText, money.formatCents(ms.expenseGross), '首页支出显示退款前总额')
    eq(index.data.monthRefundText, ms.refund ? money.formatCents(ms.refund) : '', '首页退款单独显示为冲减项')
    eq(ms.balance, ms.income - ms.expenseGross + ms.refund, '展示拆分能还原收支结余')
  }

  // 记一笔 → 首页能看到
  {
    const before = index.data.recent.length
    const input = { scene: 'expense', amount: Y('9.90'), date: TODAY, from: cash, category: '餐饮', note: '测试用' }
    index.data.accounts = store.getAccounts()
    index.onFormSubmit({ detail: { input: input, editId: '' } })
    check(index.data.formShow === false, '提交后表单自动关闭')
    check(index.data.recent.length >= before, '提交后首页刷新了')
    eq(index.data.recent[0].title, '测试用', '新记的那笔排在最前面')
  }

  // ============================================================
  section('明细页：筛选')
  // ============================================================

  const listPage = load(path.join(ROOT, 'pages/list/list.js'), 'page')
  listPage.onShow()
  const totalRows = listPage.data.groups.reduce(function (n, g) { return n + g.items.length }, 0)
  check(totalRows > 0, '明细页列出了记录，共 ' + totalRows + ' 条')

  listPage.onTypeFilter({ currentTarget: { dataset: { id: 'expense' } } })
  const expRows = listPage.data.groups.reduce(function (n, g) { return n + g.items.length }, 0)
  check(expRows > 0 && expRows < totalRows, '按"支出"筛选后条数变少：' + expRows + ' < ' + totalRows)

  listPage.onMonthFilter({ currentTarget: { dataset: { ym: '1999-01' } } })
  eq(listPage.data.groups.length, 0, '筛一个没有账的月份 → 空列表')
  check(listPage.data.hasFilter, '空列表时知道自己是被筛过的')

  listPage.onClearFilter()
  const backRows = listPage.data.groups.reduce(function (n, g) { return n + g.items.length }, 0)
  eq(backRows, totalRows, '清空筛选后条数回到全部')

  listPage.onAccountFilter({ currentTarget: { dataset: { id: cash.id } } })
  const cashRows = listPage.data.groups.reduce(function (n, g) { return n + g.items.length }, 0)
  check(cashRows > 0 && cashRows < totalRows, '按账户筛选生效：' + cashRows + ' < ' + totalRows)

  // ============================================================
  section('★ 明细页：把筛出来的一批改到别的账户')
  // ============================================================
  //
  // 用户原话：「我发现还有许多需要归类到新账户的交易记录，难道这些没办法归类吗」。
  // 「账户对应」只管导入那一次；已经导进来的账要换账户，以前只能一笔一笔点开改。
  // 入口挂在**账户筛选**上 —— "这些该归到别的账户"从来不是"全部记录"，
  // 而是"这张卡上的一批"。
  {
    eq(listPage.data.accountFilterName, '现金', '筛了「现金」之后，界面知道筛的是哪个账户')
    const statsMod = require(path.join(ROOT, 'utils/stats.js'))
    const balOf = function (id) {
      const acc = store.getAccounts().filter(function (a) { return a.id === id })[0]
      return statsMod.scalarOf(acc, store.getLiveTransactions(), date.todayStr())
    }
    const cashBefore = balOf(cash.id)
    const bankBefore = balOf(bank.id)
    const n = listPage._filtered.length
    check(n > 0, '筛出来 ' + n + ' 笔')

    listPage.onOpenMove()
    eq(listPage.data.moveSheet, true, '打开"改到哪个账户"弹层')

    // doMove 里有 wx.showModal（真机上要用户确认）。测试里让它同步回调。
    const realTimeout = global.setTimeout
    global.setTimeout = function (fn) { fn(); return 0 }
    try {
      const idx = listPage.data.formAccounts.map(function (a) { return a.id }).indexOf(bank.id)
      listPage.onPickMoveTarget({ currentTarget: { dataset: { index: idx } } })
    } finally {
      global.setTimeout = realTimeout
    }
    eq(listPage.data.moveSheet, false, '改完自动收起')
    check(listPage.data.undoLabel.indexOf('现金') >= 0, '撤销条说清做了什么：' + listPage.data.undoLabel)

    // 搬完之后：钱既然是从银行出的，银行就该多这些（现金少了多少，银行就多了多少）
    const cashAfter = balOf(cash.id)
    const bankAfter = balOf(bank.id)
    check(cashAfter !== cashBefore, '「现金」的余额跟着变了：' +
      money.formatCents(cashBefore) + ' → ' + money.formatCents(cashAfter))
    eq(bankAfter - bankBefore, cashBefore - cashAfter, '★ 银行多出来的正好等于现金少掉的（净额守恒）')
    check(store.checkIntegrity().ok, '改完账本自检通过')

    // 撤销要能干净还原
    const un = ops.undo()
    check(un.ok, '撤销：' + (un.message || ''))
    eq(balOf(cash.id), cashBefore, '★ 撤销之后「现金」余额精确还原')
    eq(balOf(bank.id), bankBefore, '★ 撤销之后「银行」余额也精确还原')

    // （"归类到**新**账户"那一段在这份文件的最后 —— 它会新建账户，
    //   而账户数是中间几段要断言的量，放这里会把那些断言一起带偏）
  }

  listPage.onClearFilter()

  // 关键字
  listPage.onKeyword({ detail: { value: '测试用' } })
  // onKeyword 有防抖，直接刷新一次拿结果
  listPage.refresh()
  const kwRows = listPage.data.groups.reduce(function (n, g) { return n + g.items.length }, 0)
  check(kwRows >= 1, '关键字搜得到刚记的那笔，实际 ' + kwRows + ' 条')
  listPage.data.keyword = ''
  listPage.refresh()

  // ============================================================
  section('明细页：删除与撤销')
  // ============================================================

  {
    const target = listPage._filtered[0]
    const before = listPage._filtered.length
    listPage.remove(target)
    check(listPage.data.undoLabel.indexOf('已删除') === 0, '删除后出现撤销条：' + listPage.data.undoLabel)
    check(listPage._filtered.length === before - 1, '删掉之后列表少了一条')

    listPage.onUndo()
    check(listPage._filtered.length === before, '撤销之后又回来了')
    eq(listPage.data.undoLabel, '', '撤销后提示条消失')
  }

  // 编辑一笔：改金额
  {
    const target = listPage._filtered[0]
    const oldAmount = target.amount
    const input = {
      scene: 'expense', amount: Y('77.77'), date: target.date,
      from: store.getAccountByIdSafe ? null : null, category: target.category, note: target.note
    }
    // 编辑走的是"照着原交易的账户来"这条路：用 ops.sceneOfTx 定的场景 + 原账户
    const accs = store.getAccounts()
    const byId = {}
    accs.forEach(function (a) { byId[a.id] = a })
    const firstAccount = byId[target.entries[0].accountId]
    const editInput = { scene: 'expense', amount: Y('77.77'), date: target.date, from: firstAccount, category: target.category, note: target.note }
    const r = ops.updateTransaction(target.id, editInput, { today: TODAY })
    check(r.ok, '改一笔：' + (r.message || ''))
    if (r.ok) eq(r.tx.amount, Y('77.77'), '金额被改成了 77.77')
    check(oldAmount !== Y('77.77'), '（原金额确实不同，这条改动是有意义的）')
  }

  // ============================================================
  section('统计页')
  // ============================================================

  const monthly = load(path.join(ROOT, 'pages/monthly/monthly.js'), 'page')
  monthly.onLoad()
  monthly.onShow()

  eq(monthly.data.ym, date.monthOf(TODAY), '统计页默认看当月')
  eq(monthly.data.granularity, 'month', '默认按"月"看')
  check(monthly.data.periodLabel.length > 0, '期间有中文标签：' + monthly.data.periodLabel)
  check(/^[\d,]+\.\d\d$/.test(monthly.data.incomeText), '收入是格式化金额')
  check(monthly.data.categories.length > 0, '有分类构成，共 ' + monthly.data.categories.length + ' 项')
  check(monthly.data.count > 0, '有笔数')
  // 资产从首页挪到了这里
  check(/^[\d,]+\.\d\d$/.test(monthly.data.assetsText), '统计页显示总资产：' + monthly.data.assetsText)
  check(/^[\d,]+\.\d\d$/.test(monthly.data.netWorthEndText), '显示净资产：' + monthly.data.netWorthEndText)
  check(monthly.data.granOptions.length === 3, '三种粒度都在：月 / 季 / 年')

  {
    // 分类构成的百分比合计不超过 100（四舍五入会有零头）
    let sum = 0
    monthly.data.categories.forEach(function (c) { sum += c.pct })
    check(sum >= 95 && sum <= 105, '分类占比合计接近 100%：' + sum)
  }

  // 翻月份
  {
    // ⚠️ 这一节钉的是**语义**，不是数字：用户填完"现在的余额"之后会拿计算器核对，
    // 而统计页上那两个数（结余、净资产）都不是"余额之和"，他一定会觉得算错了。
    // （2026-10-12 用户就是这么问的："显示的结余和资产并非当前余额取和，而是通过某种计算"。）
    const statsMod = require(path.join(ROOT, 'utils/stats.js'))
    const nowNet = statsMod.netWorth(store.getAccounts(), store.getLiveTransactions(), TODAY).net
    eq(monthly.data.netWorthEndLabel, '净资产（现在）', '★ 看当月时标签写明是"现在"')
    eq(monthly.data.netWorthEndText, money.formatCents(nowNet),
      '★ 当月时统计页的净资产 = 账户页那个数（各账户余额之和）')
    eq(monthly.data.assetsText,
      money.formatCents(statsMod.netWorth(store.getAccounts(), store.getLiveTransactions(), TODAY).assets),
      '总资产 = 资产账户余额之和（不含负债）')
    const thisMonthBalance = monthly.data.balanceText

    monthly.onPrev()
    check(monthly.data.ym < date.monthOf(TODAY), '能翻到上个月：' + monthly.data.ym)
    eq(monthly.data.netWorthEndLabel, '月末净资产',
      '★ 翻到过去某个月：标签改说"月末"，明确它不是"现在"')
    // 结余是**那一期**的流水：翻月之后它跟着变，而且正好等于那个月的收支差
    const prevYm = monthly.data.ym
    const ps = statsMod.monthStats(store.getAccounts(), store.getLiveTransactions(), prevYm)
    eq(monthly.data.balanceText, money.formatCents(ps.balance),
      '★ 收支结余 = 收入 − 支出总额 + 退款冲减（不是余额）')
    eq(monthly.data.expenseText, money.formatCents(ps.expenseGross), '统计页支出显示退款前总额')
    eq(monthly.data.refundText, ps.refund ? money.formatCents(ps.refund) : '', '统计页把退款显示为独立减项')
    eq(ps.balance, ps.income - ps.expenseGross + ps.refund, '统计页收入、支出和退款能准确还原结余')
    check(monthly.data.balanceText !== thisMonthBalance, '换个期间，结余就变了 —— 它跟着期间走')
    // 净资产是**那月最后一天**的，和"现在"不一定相等 —— 这正是标签要说清的事
    eq(monthly.data.netWorthEndText, money.formatCents(ps.netWorthEnd), '按那月最后一天算出来的净资产')
    monthly.onBackToCurrent()
  }
  monthly.onPrev()
  check(monthly.data.ym < date.monthOf(TODAY), '能翻到上个月：' + monthly.data.ym)
  monthly.onBackToCurrent()
  eq(monthly.data.ym, date.monthOf(TODAY), '能回到当月')
  check(monthly.data.isCurrentPeriod, '当月时"下一月"是禁用的')
  monthly.onNext()
  eq(monthly.data.ym, date.monthOf(TODAY), '当月不能翻到未来')

  // 季度 / 年度
  {
    const monthIncome = monthly.data.incomeText
    const monthCount = monthly.data.count

    monthly.onGranularity({ currentTarget: { dataset: { id: 'quarter' } } })
    eq(monthly.data.granularity, 'quarter', '切到"季"')
    check(/年第\d季度$/.test(monthly.data.periodLabel), '标题是季度：' + monthly.data.periodLabel)
    check(monthly.data.monthsText.indexOf('月') >= 0, '列出这个季度有哪几个月：' + monthly.data.monthsText)
    check(monthly.data.count >= monthCount, '季度的笔数不少于单月（区间更大）')

    monthly.onGranularity({ currentTarget: { dataset: { id: 'year' } } })
    eq(monthly.data.granularity, 'year', '切到"年"')
    check(/^\d{4}年$/.test(monthly.data.periodLabel), '标题是年份：' + monthly.data.periodLabel)
    check(monthly.data.count >= monthCount, '年度笔数不少于单月')
    check(/^[\d,]+\.\d\d$/.test(monthly.data.incomeText), '年度收入是格式化金额：' + monthly.data.incomeText)
    check(monthly.data.assetsText.length > 0, '年度也显示资产')

    // 年度包含当月 → "下一年"应当禁用
    check(monthly.data.isCurrentPeriod, '当年时"下一年"是禁用的')
    monthly.onNext()
    eq(monthly.data.periodLabel.slice(0, 4), TODAY.slice(0, 4), '当年不能翻到未来')

    // 翻到上一年要能翻
    monthly.onPrev()
    check(monthly.data.periodLabel.slice(0, 4) < TODAY.slice(0, 4), '能翻到上一年：' + monthly.data.periodLabel)
    check(monthly.data.isCurrentPeriod === false, '上一年不是当前期间')
    check(monthly.data.count === 0, '上一年没有账 → 笔数 0')

    // 切回月度
    monthly.onGranularity({ currentTarget: { dataset: { id: 'month' } } })
    monthly.onBackToCurrent()
    eq(monthly.data.granularity, 'month', '切回"月"')
    eq(monthly.data.incomeText, monthIncome, '单月收入与最初一致')
  }

  // ============================================================
  section('账户页')
  // ============================================================

  const accounts = load(path.join(ROOT, 'pages/accounts/accounts.js'), 'page')
  accounts.onShow()
  check(accounts.data.assetList.length === 2, '资产列表 2 个（不含停用的），实际 ' + accounts.data.assetList.length)
  check(accounts.data.liabilityList.length === 1, '负债列表 1 个')
  eq(accounts.data.archivedCount, 1, '认出了 1 个停用账户')

  // 负债显示成"待还"语义
  {
    let liab = accounts.data.liabilityList[0]
    if (liab.impact !== 0) {
      check(liab.statusText === '待还' || liab.statusText === '已还清' || liab.statusText === '溢缴',
        '负债有语义化的状态：' + liab.statusText)
    }
  }

  accounts.onToggleShowArchived()
  check(accounts.data.assetList.length === 3, '展开后能看到停用的账户')
  accounts.onToggleShowArchived()

  // 新建账户走一遍表单
  accounts.onAdd()
  accounts.onName({ detail: { value: '新钱包' } })
  accounts.onOpening({ detail: { value: '66.60' } })
  accounts.onSubmit()
  check(accounts.data.showForm === false, '保存后表单关闭')
  check(accounts.data.assetList.length === 3, '新账户出现在列表里')
  {
    const acc = store.getAccounts().filter(function (a) { return a.name === '新钱包' })[0]
    check(!!acc, '账户真的落库了')
    if (acc) eq(acc.openingBalance, Y('66.60'), '期初 66.60 存成 6660 分（没走浮点）')
  }

  // 编辑账户 = 改"现在有多少钱"（余额的唯一入口，也是用户修账本要走的那条路）
  // 招行卡这里已经有交易了，所以这不是"改期初"，而是"告诉程序我现在有多少"。
  {
    const before = store.getAccounts().filter(function (a) { return a.id === bank.id })[0]
    const statsMod = require(path.join(ROOT, 'utils/stats.js'))
    const nowBefore = statsMod.scalarOf(before, store.getLiveTransactions(), date.todayStr())

    accounts.onEdit({ detail: { id: bank.id } })
    check(accounts.data.showForm === true && accounts.data.isEdit === true, '打开了编辑表单')
    eq(accounts.data.fOpening, money.toPlainYuan(nowBefore),
      '这一栏预填的是**现在的余额**，不是期初余额（用户只知道现在有多少）')
    eq(accounts.data.openingLabel, '现在有多少钱', '标签也是"现在有多少钱"')

    accounts.onOpening({ detail: { value: '12345.67' } })
    accounts.onSubmit()
    check(accounts.data.showForm === false, '保存后表单关闭：' + (accounts.data.hintText || ''))
    const after = store.getAccounts().filter(function (a) { return a.id === bank.id })[0]
    eq(money.formatCents(statsMod.scalarOf(after, store.getLiveTransactions(), date.todayStr())),
      '12,345.67', '★ 改完余额精确等于用户填的数（期初余额被程序反推，用户没碰过它）')
    check(after.id === before.id && after.type === before.type, '账户还是那个账户（编辑没变成新建）')
    const row = accounts.data.assetList.filter(function (a) { return a.id === bank.id })[0]
    eq(row.balanceText, '12,345.67', '列表上显示的新余额')

    // 把这一栏**清空**再保存 = "别动余额"，不是"余额归零"
    // （早先空串被当成 0，清一下保存就等于把余额清零了）
    accounts.onEdit({ detail: { id: bank.id } })
    accounts.onOpening({ detail: { value: '' } })
    accounts.onSubmit()
    check(accounts.data.showForm === false, '清空后也能保存：' + (accounts.data.hintText || ''))
    const still = store.getAccounts().filter(function (a) { return a.id === bank.id })[0]
    eq(money.formatCents(statsMod.scalarOf(still, store.getLiveTransactions(), date.todayStr())),
      '12,345.67', '★ 余额纹丝不动')
  }

  // 重名拦截
  accounts.onAdd()
  accounts.onName({ detail: { value: '现金' } })
  accounts.onSubmit()
  check(accounts.data.showForm === true, '重名时表单不关，等用户改')
  check(accounts.data.hintText.indexOf('已经有一个') >= 0, '并给出原因：' + accounts.data.hintText)
  accounts.onCloseForm()

  // 停用 / 启用
  {
    const before = accounts.data.liabilityList.length
    accounts.toggleArchive(store.getAccounts().filter(function (a) { return a.id === credit.id })[0])
    check(accounts.data.liabilityList.length === before - 1, '停用后从负债列表消失')
    accounts.onToggleShowArchived()
    accounts.toggleArchive(store.getAccounts().filter(function (a) { return a.id === credit.id })[0])
    accounts.onToggleShowArchived()
    check(accounts.data.liabilityList.length === before, '重新启用后又回来了')
  }

  // ============================================================
  section('设置页')
  // ============================================================

  const settings = load(path.join(ROOT, 'pages/settings/settings.js'), 'page')
  settings.onShow()

  check(settings.data.expenseCats.length === 18, '支出分类 18 个，实际 ' + settings.data.expenseCats.length)
  check(settings.data.incomeCats.length === 6, '收入分类 6 个')
  check(settings.data.storageText.indexOf('KB') > 0, '显示了存储占用：' + settings.data.storageText)
  check(settings.data.integrityOk, '自检通过（这一串操作下来账本没有自相矛盾）')
  eq(settings.data.txCount > 0, true, '统计到了交易数')

  // 主题切换
  settings.onTheme({ currentTarget: { dataset: { value: 'dark' } } })
  eq(settings.data.isDark, true, '切到深色后 isDark 生效')
  eq(settings.data.themeClass, 'theme-dark', '主题类名跟着变')
  settings.onTheme({ currentTarget: { dataset: { value: 'light' } } })
  eq(settings.data.isDark, false, '切回浅色')

  // 加分类 / 删分类
  {
    const before = settings.data.expenseCats.length
    settings.onNewCatName({ detail: { value: '咖啡' } })
    settings.onNewCatKind({ currentTarget: { dataset: { kind: 'expense' } } })
    settings.onAddCat()
    eq(settings.data.expenseCats.length, before + 1, '加了一个分类')
    const cat = settings.data.expenseCats.filter(function (c) { return c.name === '咖啡' })[0]
    check(!!cat, '新分类在列表里')
    if (cat) {
      ops.removeCategory(cat.id)
      settings.refresh()
      eq(settings.data.expenseCats.length, before, '删掉后又回到原来的数量')
    }
  }

  // 清理墓碑
  {
    const before = settings.data.tombstoneCount
    const target = store.getLiveTransactions()[0]
    ops.deleteTransaction(target.id, { today: TODAY })
    settings.refresh()
    check(settings.data.tombstoneCount === before + 1, '删一笔后墓碑数 +1')
    const r = ops.purgeTombstones()
    check(r.ok, '清理墓碑：' + (r.message || ''))
    settings.refresh()
    eq(settings.data.tombstoneCount, 0, '清理后墓碑归零')
  }

  // ============================================================
  section('设置页：云同步区')
  // ============================================================

  {

    eq(settings.data.syncState, 'no-credentials', '还没填账号密码时状态是"没配网盘"')
    eq(settings.data.syncStateText, '还没配网盘', '有对应的中文文案')
    check(settings.data.syncDetail.indexOf('应用密码') >= 0, '说明文字告诉用户缺什么：' + settings.data.syncDetail)
    eq(settings.data.davEnabled, true, '域名能进白名单，所以网盘区是启用的')

    // 填凭据
    settings.onToggleDavEdit()
    eq(settings.data.editingDav, true, '展开设置区')
    settings.onDavField({ currentTarget: { dataset: { field: 'davUser' } }, detail: { value: 'me@example.com' } })
    settings.onDavField({ currentTarget: { dataset: { field: 'davPassword' } }, detail: { value: 'app-pass-123' } })
    eq(settings.data.davUser, 'me@example.com', '账号写进了表单状态')
    settings.onSaveDav()
    eq(settings.data.editingDav, false, '保存后自动收起')

    const cfg1 = store.getDavConfig()
    eq(cfg1.user, 'me@example.com', '账号落库')
    eq(cfg1.password, 'app-pass-123', '密码落库')
    eq(settings.data.davPassword, '', '**密码不回填到界面**（refresh 里清空）')
    // ⚠️ 这里**不是** clean：凭据配好了但一次都还没上传过，
    // 状态仍然是 dirty —— 正是要提醒用户"云端还没有你这份数据"。
    eq(settings.data.syncState, 'dirty', '配好凭据但还没传过 → 仍然是有改动未上传')
    check(settings.data.syncDetail.indexOf('还没同步过') >= 0, '说明文字说清"还没同步过"：' + settings.data.syncDetail)

    // 密码留空再保存一次 → 不能把已存的密码冲掉
    settings.onToggleDavEdit()
    settings.onSaveDav()
    eq(store.getDavConfig().password, 'app-pass-123', '密码留空 = 不改（不会把已存的密码冲掉）')

    // 自动同步开关
    eq(settings.data.autoSync, true, '默认开着自动同步')
    settings.onToggleAutoSync()
    eq(settings.data.autoSync, false, '能关掉')
    eq(store.getDavConfig().autoSync, false, '关掉的状态落库了')
    settings.onToggleAutoSync()

    // 本地改动之后状态要变成 dirty
    ops.addTransaction({
      scene: 'expense', amount: Y('1.10'), date: TODAY,
      from: store.getAccounts()[0], note: '让账本变脏'
    }, { today: TODAY })
    settings.refresh()
    eq(settings.data.syncState, 'dirty', '本地有新改动 → 状态变 dirty')
    eq(settings.data.syncStateText, '有改动未上传', '文案跟着变')

    // 清凭据：只清账号密码，路径留着
    const pathBefore = store.getDavConfig().path
    store.clearDavCredentials()
    settings.refresh()
    eq(settings.data.syncState, 'no-credentials', '清掉凭据后回到"没配"')
    eq(store.getDavConfig().path, pathBefore, '路径保留（用户不用重新想一遍）')
    eq(store.getDavConfig().server, 'https://dav.jianguoyun.com/dav/', '服务器地址保留')
  }

  // ============================================================
  section('导入页')
  // ============================================================

  const importPage = load(path.join(ROOT, 'pages/import/import.js'), 'page')
  importPage.onShow()
  eq(importPage.data.hasBatches, false, '还没导入过 → 批次列表为空')
  check(importPage.data.pendingImport === null, '没有残留的导入标记')

  // ============================================================
  section('导入页：勾选、分类、提交前的拦截')
  // ============================================================
  {
    const importer = require(path.join(ROOT, 'utils/importer.js'))

    // 先给账户页建的账户补上期初日期，免得账单日期早于开户日
    store.getAccounts().forEach(function (a) {
      ops.updateAccount(a.id, { openingDate: '2026-01-01' })
    })

    const importPage = load(path.join(ROOT, 'pages/import/import.js'), 'page')
    importPage.onShow()
    eq(importPage.data.stage, 'pick', '进来是"选文件"这一步')
    check(importPage.data.hasBatches === false, '还没导入过 → 批次列表为空')

    // 走粘贴通道：CSV 文本（比造 xlsx 简单，而且粘贴本来就是一条正式通道）
    const csvText = [
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-07-13 10:00:00,商户消费,肯德基,午餐,支出,35.5,零钱,支付成功,C1,,/',
      '2026-07-14 09:00:00,商户消费,中铁网络,12306消费,支出,237,零钱,支付成功,C2,,/',
      '2026-07-15 09:00:00,转账,公司,/ ,收入,8000,零钱,已到账,C3,,/'
    ].join('\n')

    const model = importer.analyze({ text: csvText })
    check(model.ok, '分析 CSV：' + (model.error || ''))
    eq(model.stats.total, 3, '3 条记录')
    importPage.setData({
      stage: 'preview', model: model, rows: model.rows,
      hints: model.accountHints, stats: model.stats, openingConflicts: []
    })

    // ⚠️ 账单里写的支付方式是「零钱」，而这个测试账本里没有叫"零钱/微信"的账户，
    // 所以三行**默认都勾不上**（缺账户）。这是刻意的：勾了也导不进去，
    // 不如摆明"缺账户"让人先配上。这里走一遍真实的配对流程。
    eq(importPage.data.stats.picked, 0, '没配账户之前一笔都勾不上')
    eq(importPage.data.stats.noAccount, 3, '三行都缺账户')

    importPage.onPickHintAccount({ currentTarget: { dataset: { hint: '零钱' } } })
    eq(importPage.data.showPick, true, '点「账户对应」打开选择弹层')
    eq(importPage.data.pickHintCount, 3, '弹层里说清这一档有几笔：' + importPage.data.pickHintCount)
    check(importPage.data.pickNewName.length > 0, '新建账户的名字预填好了：' + importPage.data.pickNewName)

    const cashIdx = importPage.data.model.accounts.map(function (a) { return a.name }).indexOf('现金')
    importPage.onPickAccount({ currentTarget: { dataset: { index: cashIdx } } })
    eq(importPage.data.showPick, false, '选完自动收起')
    eq(importPage.data.stats.picked, 3, '配上账户之后三行都勾上了')
    eq(importPage.data.stats.noAccount, 0, '不再缺账户')

    // 点一行切换勾选
    const wasIncluded = importPage.data.rows[0].include
    eq(wasIncluded, true, '（前提：这一行现在是勾上的）')
    importPage.onToggleRow({ currentTarget: { dataset: { index: 0 } } })
    eq(importPage.data.rows[0].include, false, '点一下取消了勾选')
    eq(importPage.data.stats.picked, 2, '已勾选的计数跟着变')
    importPage.onToggleRow({ currentTarget: { dataset: { index: 0 } } })
    eq(importPage.data.rows[0].include, true, '再点一下又勾回来')

    // 分类弹层 → 改分类
    importPage.onOpenCat({ currentTarget: { dataset: { index: 0 } } })
    eq(importPage.data.showCatSheet, true, '打开分类弹层')
    check(importPage.data.catOptions.length > 0, '列出了支出侧的分类')
    eq(importPage.data.catOptions.filter(function (c) { return c.active })[0].name, '餐饮', '当前分类被标成选中')
    importPage.onPickCat({ currentTarget: { dataset: { name: '交通' } } })
    eq(importPage.data.rows[0].category, '交通', '改成了交通')
    eq(importPage.data.rows[0].categorySource, 'user', '来源标成 user（用户改过的优先于内置规则）')
    eq(importPage.data.rows[0].accountId, cash.id, '改分类后之前选好的账户映射仍保留')
    eq(importPage.data.rows[0].include, true, '改分类后之前的勾选状态仍保留')
    eq(importPage.data.showCatSheet, false, '选完自动收起')

    // 提交前的拦截：有行没选账户
    const hasNoAccount = importPage.data.stats.noAccount > 0
    stub.state.modalLog = []
    importPage.onCommit()
    const titles = stub.state.modalLog
    if (hasNoAccount) {
      check(titles.some(function (t) { return t && t.indexOf('没选账户') >= 0 }),
        '有行没账户时拦下来并说清：' + JSON.stringify(titles))
    } else {
      check(titles.some(function (t) { return t && t.indexOf('导入') >= 0 }), '没有账户问题时进入确认：' + JSON.stringify(titles))
    }

    // 全部取消勾选 → 拦住
    importPage.onSelectClear()
    eq(importPage.data.stats.picked, 0, '全不勾之后是 0')
    stub.state.modalLog = []
    importPage.onCommit()
    check(stub.state.modalLog.some(function (t) { return t && t.indexOf('一笔都没勾') >= 0 }),
      '一笔都没勾时拦下来：' + JSON.stringify(stub.state.modalLog))

    // 只勾可导入的
    importPage.onSelectReady()
    eq(importPage.data.stats.picked, 3, '只勾可导入 → 3 条')

    // ---- 开户日冲突：点"导入"时要**就地拦一次并修好**，而不是导完再报一堆错 ----
    // （用户截图给我看的就是"导入完成，但有 148 行没进去"，148 行是同一句话）
    {
      // 新建一个"期初日期在账单之后"的账户 —— 这正是一个新用户第一次导入的样子。
      // （不能拿已有的账户去改：它身上已经有交易了，ops.updateAccount 会拒绝把
      //   期初日期往后挪，那样是造不出冲突的）
      const acc = ops.addAccount({
        name: '新建的卡', type: 'asset', kind: 'bank', openingDate: '2099-01-01'
      }).account
      let m = importer.analyze({ text: csvText })
      let page2 = load(path.join(ROOT, 'pages/import/import.js'), 'page')
      page2.onShow()
      page2.setData({ stage: 'preview', balanceValues: {}, _decisions: {} })
      page2.paint(m)
      eq(page2.data.openingConflicts.length, 0, '（还没配账户时谈不上冲突 —— 没有账户就没有开户日）')

      // 把这一档支付方式指到那个"期初在账单之后"的账户上
      const map = {}
      page2.data.hints.forEach(function (h) { map[h.hint] = acc.id })
      page2.paint(importer.applyDecisions(page2.data.model, { accountMap: map }))
      eq(page2.data.stats.noAccount, 0, '账户都配上了')
      check(page2.data.openingConflicts.length > 0, '配上账户之后认出了开户日冲突')
      check(importer.openingConflictRowCount(page2.data.model) > 0, '算得出会因此导不进去的行数')

      stub.state.modalLog = []
      page2.onCommit()
      const titles = stub.state.modalLog.join(' | ')
      // ⚠️ 现在**不再拦人**：用户只知道"我现在有多少钱"，期初日期是程序该算的中间量。
      // doCommit 里会自动把期初日期挪到账单之前、并保持余额不变。
      check(titles.indexOf('导入') >= 0, '点导入时不再被"期初日期冲突"挡住：' + titles)
      check(titles.indexOf('期初日期') < 0, '（也不再问"要不要改期初日期" —— 不用用户操心）')

      void m
    }
  }

  // ============================================================
  section('★ 明细页：把一批账归类到**新**账户')
  // ============================================================
  //
  // 用户原话：「许多需要归类到新账户的交易记录，难道这些没办法归类吗」。
  // 【为什么这一段放在最后】它会新建一个账户，而账户数是中间几段要断言的量。
  {
    const statsMod = require(path.join(ROOT, 'utils/stats.js'))
    const balOf = function (id) {
      const acc = store.getAccounts().filter(function (a) { return a.id === id })[0]
      return statsMod.scalarOf(acc, store.getLiveTransactions(), date.todayStr())
    }
    const bankBefore = balOf(bank.id)

    listPage.onAccountFilter({ currentTarget: { dataset: { id: cash.id } } })
    eq(listPage.data.accountFilterName, '现金', '筛出「现金」')
    const n = listPage._filtered.length
    check(n > 0, '筛出来 ' + n + ' 笔')

    listPage.onOpenMove()
    listPage.onMoveNewName({ detail: { value: '搬过来的新卡' } })
    const realTimeout = global.setTimeout
    global.setTimeout = function (fn) { fn(); return 0 }
    try {
      listPage.onCreateAndMove()
    } finally {
      global.setTimeout = realTimeout
    }
    const fresh = store.getAccounts().filter(function (a) { return a.name === '搬过来的新卡' })[0]
    check(!!fresh, '新账户建好了')
    check(balOf(fresh.id) !== 0, '★ 那些账真的搬进去了（新账户的余额不再是 0）：' +
      money.formatCents(balOf(fresh.id)))
    eq(balOf(bank.id), bankBefore, '别的账户不受影响')
    check(store.checkIntegrity().ok, '账本自检通过')

    // 点"改回按支付方式"这类误操作要有路可退：撤销一次就还原
    const un = ops.undo()
    check(un.ok, '撤销：' + (un.message || ''))
    eq(balOf(fresh.id), 0, '撤销之后新账户回到 0（账都搬回来了）')
    check(balOf(cash.id) !== 0, '「现金」的余额也回来了')
  }

  // ============================================================
  section('账本自检')
  // ============================================================

  {
    const res = store.checkIntegrity()
    check(res.ok, '跑完所有页面操作之后，账本仍然自洽' +
      (res.ok ? '' : '：' + res.problems.slice(0, 3).map(function (p) { return p.message }).join('；')))
    note('账户 ' + res.stats.accounts + ' 个、交易 ' + res.stats.transactions + ' 笔、revision ' + res.stats.revision)
  }

  report('页面逻辑集成')
} catch (e) {
  crash('页面逻辑集成', e)
}
