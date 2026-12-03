// utils/accounting.js
// 账本模型：账户、交易、以及"场景 → 账户变动"的生成规则。
//
// 本文件不碰存储、不碰 wx API，是纯函数集合。所有业务规则的断言都在这里，
// tests/accounting.test.js 会逐条验证。
//
// ============================================================================
// 【核心约定：标量余额与符号系数】
//
// 每个账户有一个**标量余额** scalar：
//   资产账户：scalar = 你拥有的钱，正 = 有钱
//   负债账户：scalar = 你欠的钱，  正 = 欠钱
//
// 每个账户有一个**符号系数** s：资产 = +1，负债 = −1。
//
//   净资产 = Σ(所有账户) s × scalar
//
// 这个约定让"资产增加"和"欠款增加"在算术上是同一件事（scalar 变大），
// 只有 s 不同。下面的所有公式因此都不需要 if 判断账户类型。
// ============================================================================
//
// 【核心约定：腿（leg）与 entries】
//
// 一笔交易由若干条"腿"组成，每条腿说"钱从某个账户按某个方向走"：
//   { accountId, dir: 'in' | 'out', amount }
//
// 腿 → entries 的换算**只有一条公式**：
//   dir='in'  → delta = +amount × s
//   dir='out' → delta = −amount × s
//
// 代入验证（这是整个模型最重要的性质）：
//   收入到资产   s=+1, in  → delta = +amount      净资产 +amount ✓
//   消费从资产   s=+1, out → delta = −amount      净资产 −amount ✓
//   信用卡消费   s=−1, out → delta = +amount      净资产 −amount ✓（欠款增加）
//   还信用卡     out 资产 + in 负债：s(−a)+s(+a)... 见下
//   转账/还债/借贷  out 一条 + in 一条 → 净资产变化 = −amount + amount = 0 ✓
//
// 也就是说 **transfer 类型"净资产守恒"是构造性成立的**，不靠人工核对 ——
// 公式里两个 amount 一正一负必然抵消。这条性质覆盖了
// 转账 / 还信用卡 / 借入 / 还本金 / 借出 / 收回 / 负债互还 全部七种场景，
// 它们不需要各自记账逻辑，只需要各自不同的界面文案和账户过滤器。
// ============================================================================

const util = require('./util.js')
const date = require('./date.js')
const money = require('./money.js')

// ---------- 账户 ----------

const ACCOUNT_TYPES = ['asset', 'liability']

// 账户的种类。type 决定记账方向（算术），kind 只决定图标、文案和默认值（展示）。
// 两者分开是因为加一种账户种类不该动记账逻辑 —— 比如以后想加"公积金"，
// 它就是个 kind，不是新 type。
const ACCOUNT_KINDS = [
  { id: 'cash', type: 'asset', label: '现金' },
  { id: 'bank', type: 'asset', label: '银行卡' },
  { id: 'wechat', type: 'asset', label: '微信余额' },
  { id: 'alipay', type: 'asset', label: '支付宝余额' },
  { id: 'prepaid', type: 'asset', label: '储值卡' },
  { id: 'receivable', type: 'asset', label: '应收款' },
  { id: 'credit', type: 'liability', label: '信用卡' },
  { id: 'loan', type: 'liability', label: '借款' },
  { id: 'payable', type: 'liability', label: '应付款' }
]

function kindMeta(kindId) {
  for (let i = 0; i < ACCOUNT_KINDS.length; i++) {
    if (ACCOUNT_KINDS[i].id === kindId) return ACCOUNT_KINDS[i]
  }
  return null
}

function kindLabel(kindId) {
  const m = kindMeta(kindId)
  return m ? m.label : ''
}

// 某个 type 下的所有 kind，给界面分组用
function kindsOfType(type) {
  return ACCOUNT_KINDS.filter(function (k) { return k.type === type })
}

function isAccountType(t) {
  return ACCOUNT_TYPES.indexOf(t) >= 0
}

// 符号系数。无效账户类型按资产处理并返回 0 会让错误静默，
// 所以这里直接抛 —— 调用方应该先用 isAccountType 校验。
function signOf(account) {
  if (!account || !isAccountType(account.type)) {
    throw new Error('账户类型非法：' + JSON.stringify(account && account.type))
  }
  return account.type === 'asset' ? 1 : -1
}

// ---------- 交易类型 ----------

// 存储层只有 5 种类型。界面上那些"信用卡消费""还债""借入"是**场景**，不是类型。
// 类型少的好处是每种类型的不变式都能被硬断言；类型一多，组合数一炸，
// 必然有某两种组合的符号是错的而没人发现。
const TX_TYPES = {
  income: {
    id: 'income', label: '收入',
    counts: 'income',          // 计入月度收入
    invariant: 'positive'      // Σ(s×delta) > 0
  },
  expense: {
    id: 'expense', label: '支出',
    counts: 'expense',
    invariant: 'negative'
  },
  transfer: {
    id: 'transfer', label: '转账',
    counts: null,              // 不计收支
    invariant: 'zero'          // Σ(s×delta) === 0  ← 净资产守恒
  },
  refund: {
    id: 'refund', label: '退款',
    counts: 'refund',          // 计入支出的减项
    invariant: 'positive'
  },
  adjust: {
    id: 'adjust', label: '余额调整',
    counts: null,
    invariant: null            // 无约束
  }
}

const TX_TYPE_IDS = ['income', 'expense', 'transfer', 'refund', 'adjust']

function typeMeta(t) { return TX_TYPES[t] || null }

// ---------- 场景 ----------
//
// 场景 = 界面上用户选的"我要记什么" + 它需要几个账户槽位 + 槽位的筛选与文案。
// 每个场景映射到上面 5 种类型之一，并带一个 preset 只用于展示文案
// （preset **绝不参与统计**，统计只看 type）。

const SCENES = [
  {
    id: 'expense', type: 'expense', preset: 'expense', label: '支出',
    hint: '买东西、吃饭、付房租',
    slots: [
      // accept 是给界面的过滤器。选到负债账户（信用卡）时公式自动变成
      // "欠款增加"，也就是信用卡消费 —— 不需要单独一个场景。
      { key: 'from', label: '付款账户', accept: 'any' }
    ]
  },
  {
    id: 'income', type: 'income', preset: 'income', label: '收入',
    hint: '工资、报销、别人还钱',
    slots: [{ key: 'to', label: '收款账户', accept: 'any' }]
  },
  {
    id: 'transfer', type: 'transfer', preset: 'transfer', label: '转账',
    hint: '账户之间挪钱，不计收入支出',
    slots: [
      { key: 'from', label: '转出账户', accept: 'any' },
      { key: 'to', label: '转入账户', accept: 'any' }
    ]
  },
  {
    id: 'repay', type: 'transfer', preset: 'repay', label: '还款',
    hint: '还信用卡 / 还借款本金，不计支出',
    slots: [
      { key: 'from', label: '付款账户', accept: 'any' },
      { key: 'to', label: '要还的账户', accept: 'liability' }
    ]
  },
  {
    id: 'borrow', type: 'transfer', preset: 'borrow', label: '借入',
    hint: '借进来的本金，不是收入',
    slots: [
      // from 是借款账户：腿方向是 out，但负债账户的 s=−1，
      // 于是 delta = −amount × (−1) = +amount，即"欠款增加"。
      // 文案读作「借自 X，存入 Y」，用户不会觉得别扭。
      { key: 'from', label: '借自', accept: 'liability' },
      { key: 'to', label: '存入', accept: 'asset' }
    ]
  },
  {
    id: 'lend', type: 'transfer', preset: 'lend', label: '借出',
    hint: '借给别人的本金，不是支出',
    slots: [
      { key: 'from', label: '从哪出', accept: 'asset' },
      { key: 'to', label: '记入应收', accept: 'asset' }
    ]
  },
  {
    id: 'collect', type: 'transfer', preset: 'collect', label: '收回借款',
    hint: '别人还你本金，不是收入',
    slots: [
      { key: 'from', label: '应收账户', accept: 'asset' },
      { key: 'to', label: '收到哪', accept: 'asset' }
    ]
  },
  {
    id: 'refund', type: 'refund', preset: 'refund', label: '退款',
    hint: '退回来的钱，冲减当月支出',
    // linksTo 提示界面：这个场景**应该**让用户挑一笔原消费。
    // 勾稽上之后，退款方向、单笔上限、累计上限才有一整条防线；
    // 不勾稽也能记（导入的退款往往找不到原消费），但那样只能退到单账户。
    linksTo: 'expense',
    slots: [{ key: 'to', label: '退回账户', accept: 'any' }]
  },
  {
    id: 'fee', type: 'expense', preset: 'fee', label: '手续费',
    hint: '利息、手续费、年费，算支出',
    slots: [{ key: 'from', label: '扣款账户', accept: 'any' }]
  },
  {
    id: 'adjust', type: 'adjust', preset: 'adjust', label: '余额调整',
    hint: '对账用：输入实际余额，自动记差额，不计收支',
    slots: [{ key: 'account', label: '调整账户', accept: 'any' }]
  }
]

function sceneById(id) {
  for (let i = 0; i < SCENES.length; i++) if (SCENES[i].id === id) return SCENES[i]
  return null
}

// 只展示用的场景名。preset 是历史遗留的自由字段，
// 认不出来时回落到类型名，不要让明细页出现空白。
function presetLabel(preset, type) {
  for (let i = 0; i < SCENES.length; i++) if (SCENES[i].preset === preset) return SCENES[i].label
  const m = typeMeta(type)
  return m ? m.label : '记录'
}

// ---------- 腿 → entries ----------

// 唯一的那条换算公式。所有场景最终都走这里。
function legsToEntries(legs, accountById) {
  const out = []
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]
    const acc = accountById[leg.accountId]
    if (!acc) throw new Error('腿引用了不存在的账户：' + leg.accountId)
    const s = signOf(acc)
    out.push({
      accountId: leg.accountId,
      delta: leg.dir === 'in' ? leg.amount * s : -leg.amount * s
    })
  }
  return out
}

// 某笔交易对净资产的影响。Σ(s × delta)。
// 这是所有断言的核心量 —— 净资产变化对不对，看这一个数就够了。
//
// ⚠️ 这里**不能直接调 signOf**：它对非法账户类型是抛异常的，
// 于是"某个账户的 type 被改坏了"会让明细页在渲染时崩掉。
// 坏数据要能显示出来给人看见（checkIntegrity 会另外把它标红），
// 而不是让页面白屏 —— 所以认不出来的账户按 0 处理，跳过。
function netWorthDelta(tx, accountById) {
  if (!tx || !tx.entries || !accountById) return 0
  let total = 0
  for (let i = 0; i < tx.entries.length; i++) {
    const e = tx.entries[i]
    const acc = accountById[e.accountId]
    if (!acc || !isAccountType(acc.type)) continue
    total += signOf(acc) * e.delta
  }
  return total
}

// 单笔交易的资金进出：按"对净资产的影响"分正负两侧。
// 返回 { in, out }，两个都是**正数**，单位分。
//
// ⚠️⚠️ 这个量**只能用于展示单笔交易的进出**，绝不能跨交易求和当统计用。
// 反例（财务模型复核抓出来的命名陷阱）：借入 1000 的 out 是 1000、
// 还信用卡 50 的 out 是 50、转账 200 的 out 是 200 —— 因为它们确实
// "有一条腿让净资产减少了"。把它们加起来当"本月支出"，信用卡和借贷
// 全都会被算进支出，而余额、净资产看起来完全正常。
//
// 统计口径**只有一条路**：走 tx.type + tx.amount（见 stats.monthStats）。
// 这个函数存在的唯一理由是给明细页显示"从 A 出了多少、进 B 多少"。
function entryFlow(tx, accountById) {
  let inflow = 0, outflow = 0
  if (!tx || !tx.entries || !accountById) return { in: 0, out: 0 }
  for (let i = 0; i < tx.entries.length; i++) {
    const e = tx.entries[i]
    const acc = accountById[e.accountId]
    if (!acc || !isAccountType(acc.type)) continue
    const impact = signOf(acc) * e.delta
    if (impact > 0) inflow += impact
    else if (impact < 0) outflow += -impact
  }
  return { in: inflow, out: outflow }
}

// ---------- 构造交易 ----------

// 按场景构造一笔交易。
//
// opts: { scene, amount, date, from, to, account, target, current, category, note, extras }
//   from/to/account 是账户对象
//   target/current 只在 adjust 场景用（目标实际余额 / 当前账面余额，都是该账户的标量）
//
// 返回 { ok, tx, error, message }
function buildTransaction(opts) {
  const o = opts || {}
  const scene = sceneById(o.scene)
  if (!scene) return fail('scene', '不认识的记账场景：' + o.scene)

  const dateStr = o.date
  if (!date.isDateStr(dateStr)) return fail('date', '日期格式不对')

  const legs = []

  if (scene.id === 'adjust') {
    // 调整场景不由"金额"驱动，而由"目标余额"驱动 ——
    // 用户输入账户的**实际余额**，差额由我们算。
    // 这是对账的正确姿势：用户不该自己去算差了多少。
    const acc = o.account
    if (!acc) return fail('account', '请选择调整账户')
    if (!isAccountType(acc.type)) return fail('account', '账户类型非法')

    // ⚠️ 余额用 isCents（允许 0、允许负），**不能用"金额"那套 > 0 的规则**。
    // "这张信用卡还清了，余额清零" 和 "多还了 200 变成溢缴款（欠款 −200）"
    // 是对账最常见的两个操作，用金额规则会把它们全拒掉。
    const current = money.isCents(o.current) ? o.current : null
    const target = money.isCents(o.target) ? o.target : null
    if (current === null) return fail('current', '账户当前余额读不到或超出范围')
    if (target === null) return fail('target', '请输入实际余额（可以是 0 或负数）')

    const delta = target - current
    if (delta === 0) return fail('noop', '实际余额和账面一致，不需要调整')

    const entries = [{ accountId: acc.id, delta: delta }]
    return finish(scene, dateStr, Math.abs(delta), entries, o)
  }

  // 其余场景都由"金额"驱动
  if (!money.isCents(o.amount)) return fail('amount', '金额必须是合法整数分')
  const amount = o.amount
  if (amount <= 0) return fail('amount', '金额必须大于零')

  const slots = scene.slots
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]
    const acc = o[slot.key]
    if (!acc) return fail(slot.key, '请选择' + slot.label)
    if (!isAccountType(acc.type)) return fail(slot.key, slot.label + '的类型非法')
    if (slot.accept !== 'any' && slot.accept !== acc.type) {
      return fail(slot.key, slot.label + '必须是' + (slot.accept === 'asset' ? '资产' : '负债') + '账户')
    }
    legs.push({ accountId: acc.id, dir: slot.key === 'to' ? 'in' : 'out', amount: amount })
  }

  // 一个账户不能同时是转出和转入 —— 那会生成两条互相抵消的 entry，
  // 看起来像一笔账，实际什么都没发生，而用户以为自己记账了。
  if (legs.length === 2 && legs[0].accountId === legs[1].accountId) {
    return fail('same-account', '转出和转入不能是同一个账户')
  }

  let entries
  let accountById
  try {
    // 账户映射表必须把**槽位传进来的账户**也并进去 ——
    // 调用方经常只传涉及的那一两个账户对象（界面手里就这几个），
    // 而不是整个账户列表。只信 o.accounts 会漏掉它们，
    // 表现是"腿引用了不存在的账户"，而账户明明选得好好的。
    accountById = accountIndex(o, scene)
    entries = legsToEntries(legs, accountById)
  } catch (e) {
    return fail('entries', e.message)
  }

  const built = finish(scene, dateStr, amount, entries, o)

  // 构造即校验：任何场景生成出来的交易当场过一遍不变式。
  // 这道自检的价值在于"改坏了立刻知道"—— 以后给某个场景加分支时
  // 如果符号写反，是在这里当场失败，而不是等到用户记账时余额对不上。
  //
  // ⚠️ 必须把 today 和 txById 透传下去：不透传的话
  //   · 未来日期检查会拿真实系统时钟做判断，自检就变成"今天跑得过、明天跑不过"
  //   · 退款的镜像校验会被跳过，等于这条防线在构造路径上从来没生效过
  //
  // ⚠️ 这里的 require 必须**写在函数体内**，不能提到文件顶部 ——
  //   validator.js 需要本文件的类型表与派生量（typeMeta / netWorthDelta …），
  //   本文件又需要它的 validateTransaction，两边都放到顶部就是一个循环。
  //   而本文件最后是 `module.exports = {...}` **整体赋值**，
  //   在循环里被提前返回的那个引用会永远停在空对象上，
  //   表现是 accounting.typeMeta is not a function。
  //   放进函数体：调用发生时两个模块都已加载完毕，任何加载顺序都安全。
  const validator = require('./validator.js')
  const v = validator.validateTransaction(built.tx, accountById, { today: o.today, txById: o.txById })
  if (!v.ok) {
    return fail(v.errors[0].code || 'invariant', '生成的交易没通过校验：' + v.errors[0].message)
  }

  return built
}

// 把 o.accounts 和槽位里的账户合成一张 id → 账户 的映射表
function accountIndex(o, scene) {
  const map = {}
  if (o.accounts) for (let i = 0; i < o.accounts.length; i++) map[o.accounts[i].id] = o.accounts[i]
  for (let i = 0; i < scene.slots.length; i++) {
    const acc = o[scene.slots[i].key]
    if (acc && acc.id) map[acc.id] = acc
  }
  return map
}

function fail(code, message) {
  return { ok: false, tx: null, error: code, message: message }
}

function finish(scene, dateStr, amount, entries, o) {
  const now = o.now || Date.now()
  const tx = {
    id: o.id || util.newId('tx'),
    type: scene.type,
    preset: scene.preset,
    date: dateStr,
    amount: amount,
    category: o.category || '',
    note: util.tidy(o.note),
    entries: entries,
    source: o.source || 'manual',
    externalId: o.externalId || '',
    importBatchId: o.importBatchId || '',
    // 退款勾稽的原交易 id。空表示"没关联原消费"，
    // 那种情况下硬约束会收紧到"只能退到一个账户"（见 validateTransaction）
    refundOf: o.refundOf || '',
    createdAt: now,
    updatedAt: now,
    // ⚠️ 必须接受调用方传入的 rev，不能写死 1。
    // 编辑一笔交易时要递增 rev（ops.updateTransaction 会传 (旧rev+1)），
    // 写死的话每笔交易的 rev 永远是 1，"哪一版更新"这个信息就丢了 ——
    // 撤销栈和未来的多设备合并都要靠它。
    // 这个 bug 是 store.test.js 里"改过之后 rev 递增"那条断言抓出来的。
    rev: Number(o.rev) > 0 ? Number(o.rev) : 1
  }
  return { ok: true, tx: tx, error: '', message: '' }
}


// ---------- 展示文案 ----------

// 明细页一行的标题：优先用备注，没有备注就按类型给一句有意义的话。
function describeTitle(tx, accountById) {
  if (!tx) return ''
  if (tx.note) return tx.note
  const nameOf = function (id) {
    const a = accountById && accountById[id]
    return a ? a.name : '（已删除账户）'
  }
  switch (tx.type) {
    case 'income': return '收入'
    case 'expense': return '支出'
    case 'refund': return '退款'
    case 'adjust': return '余额调整'
    case 'transfer': {
      // 转账类交易的两条腿分别是什么账户决定了它到底是转账、还款还是借入，
      // 用 preset 能给出最准的说法，认不出来就回落到"从 A 到 B"。
      const label = presetLabel(tx.preset, tx.type)
      if (tx.entries.length >= 2) {
        const fromId = nameFor(tx, 'out', accountById)
        const toId = nameFor(tx, 'in', accountById)
        if (fromId && toId) return label + '：' + nameOf(fromId) + ' → ' + nameOf(toId)
      }
      return label
    }
    default: return '记录'
  }
}

// 在交易的 entries 里找出"出"和"入"那一侧的账户 id。
//
// ⚠️ 判断方向**必须用 s × delta**（对净资产的影响），不能直接看 delta 的正负。
// 反例：还信用卡时 银行卡 delta=−50、信用卡 delta=−50，两条腿的 delta 都是负的，
// 按 delta 符号根本分不出哪条是出哪条是入。
// 而 s×delta 分别是 −50 和 +50，一目了然。
// 这也是 netWorthDelta / entryFlow 用的同一个量，方向语义全项目只此一种定义。
function nameFor(tx, dir, accountById) {
  if (!tx || !tx.entries) return ''
  for (let i = 0; i < tx.entries.length; i++) {
    const e = tx.entries[i]
    const acc = accountById && accountById[e.accountId]
    if (!acc || !isAccountType(acc.type)) continue
    const impact = signOf(acc) * e.delta
    if (dir === 'out' && impact < 0) return e.accountId
    if (dir === 'in' && impact > 0) return e.accountId
  }
  return ''
}

module.exports = {
  ACCOUNT_TYPES: ACCOUNT_TYPES,
  ACCOUNT_KINDS: ACCOUNT_KINDS,
  TX_TYPE_IDS: TX_TYPE_IDS,
  SCENES: SCENES,
  kindMeta: kindMeta,
  kindLabel: kindLabel,
  kindsOfType: kindsOfType,
  isAccountType: isAccountType,
  signOf: signOf,
  typeMeta: typeMeta,
  sceneById: sceneById,
  presetLabel: presetLabel,
  legsToEntries: legsToEntries,
  netWorthDelta: netWorthDelta,
  entryFlow: entryFlow,
  buildTransaction: buildTransaction,
  describeTitle: describeTitle
}
