// utils/validator.js
// 交易校验器：单笔交易的结构完整性与不变式（由 accounting.js 拆出）。
//
// 【为什么校验独立成一个文件】
// 它是"数据完整性"的最后一道关：手录、账单导入、恢复备份、未来的多设备合并
// 产生的交易全都要过这里。而它面对的恰恰是**最不可信**的输入 ——
// 一份被手工改坏、或者来自更高版本、或者传输中截断的 JSON。
//
// 依赖方向是**单向**的：validator → accounting。
// accounting.js 里那处"构造即校验"用的是函数内延迟 require（原因写在那里），
// 所以两个文件之间不存在加载期的循环。
//
// 单笔结构完整性归这里；跨交易的勾稽（累计退款超没超原消费）也在这里，
// 由 store.checkIntegrity() 在启动和导入后调用。

const money = require('./money.js')
const date = require('./date.js')
const accounting = require('./accounting.js')

// 从 accounting 取来的模型查询（都是只读的纯函数）
const typeMeta = accounting.typeMeta
const isAccountType = accounting.isAccountType
const netWorthDelta = accounting.netWorthDelta
const entryFlow = accounting.entryFlow

// ---------- 校验 ----------
//
// 【这个函数有一条硬性纪律：永不抛异常】
// 它是"数据完整性"的最后一道关：手录、账单导入、恢复备份、未来的多设备合并
// 产生的交易全都要过这里。而它面对的恰恰是**最不可信**的输入 ——
// 一份被手工改坏、或者来自更高版本、或者传输中截断的 JSON。
// 如果它在坏数据上抛异常，那么"恢复备份"这个功能会在最需要它的时刻崩掉。
//
// ⚠️ 我第一版就违反了这条：它直接调 signOf()，而 signOf 对非法账户类型是抛异常的。
// 于是一份把 type 写成 'Asset'（大写）的备份会让校验器自己崩，
// 而不是给出"这个账户类型不认识"。所有可能抛的地方都换成了 safeSign。
//
// opts: { today, txById }
//   today  —— 用于"未来日期"判断。可注入，好让自检固定时间而不是跟着系统时钟漂。
//   txById —— id → 交易 的映射，用于退款勾稽原交易。不传则跳过该项检查。
function validateTransaction(tx, accountById, opts) {
  const o = opts || {}
  const today = o.today || date.todayStr()
  const errors = []
  function bad(code, message) { errors.push({ code: code, message: message }) }

  // 安全的符号系数：认不出来返回 null，绝不抛
  function safeSign(acc) {
    if (!acc || !isAccountType(acc.type)) return null
    return acc.type === 'asset' ? 1 : -1
  }

  if (!tx || typeof tx !== 'object') {
    bad('shape', '交易不是对象')
    return { ok: false, errors: errors }
  }

  const meta = typeMeta(tx.type)
  if (!meta) bad('type', '不认识交易类型：' + JSON.stringify(tx.type))

  // ---- 日期 ----
  if (!date.isDateStr(tx.date)) {
    bad('date', '日期非法：' + JSON.stringify(tx.date))
  } else if (tx.date > today) {
    // 未来的流水几乎总是年份打错（2027 vs 2026）。放它进去的后果是
    // 它静静地污染一个还没到来的月份，而用户在当月怎么对都对不上。
    bad('future-date', '日期在未来：' + tx.date + '（今天是 ' + today + '），是不是年份打错了？')
  }

  // ---- 金额：用 money.isCents 而不是本地宽松判定 ----
  // 复核发现的问题是：这里原来只查"整数且有限"，**没有上限**，
  // 于是 delta = 1e16 能通过校验，而 money.isCents(1e16) 是拒绝的 ——
  // 同一个工程里"合法分"有两套定义，这是必然会出事的分叉。
  if (!money.isCents(tx.amount) || tx.amount <= 0) {
    bad('amount', '金额必须是不小于 1 的整数分（上限 ' + money.MAX_CENTS + '），实际 ' + JSON.stringify(tx.amount))
  }

  // ---- 每一条账户变动 ----
  if (!Array.isArray(tx.entries) || tx.entries.length === 0) {
    bad('entries', '交易没有任何账户变动')
    return { ok: false, errors: errors }
  }

  const seen = {}
  for (let i = 0; i < tx.entries.length; i++) {
    const e = tx.entries[i]
    const tag = '第 ' + (i + 1) + ' 条变动'
    if (!e || typeof e !== 'object') { bad('entry-shape', tag + '不是对象'); continue }
    if (!money.isCents(e.delta)) {
      bad('entry-delta', tag + '的金额不是合法整数分：' + JSON.stringify(e.delta))
    } else if (e.delta === 0) {
      bad('entry-zero', tag + '的金额为零，不该产生记录')
    }
    const acc = accountById ? accountById[e.accountId] : null
    if (!acc) {
      bad('entry-account', tag + '指向不存在的账户：' + JSON.stringify(e.accountId))
    } else if (!isAccountType(acc.type)) {
      bad('entry-account-type', tag + '指向的账户类型非法：' + JSON.stringify(acc.type))
    }
    // 同一账户在一笔交易里出现两次：要么是笔误（转出转入同账户），
    // 要么本该合并成一条。两种都该拦下来让人看一眼。
    if (seen[e.accountId]) bad('entry-dup', '账户 ' + e.accountId + ' 在同一笔交易里出现了两次')
    seen[e.accountId] = true
  }

  if (errors.length) return { ok: false, errors: errors }

  // ---- 日期不得早于账户开户日 ----
  // 交易早于 openingDate 会造出一个"只有交易、没有期初"的窗口：
  // 开户日 3/01、期初 1000，误录一笔 2/20 的 −30，则 2/28 的余额算出 −30，
  // 而 3/01 是 970 —— 2/28 到 3/01 之间什么都没发生却凭空多了 1000，
  // 任何"月初 + 本月发生 = 月末"的核对都会崩。
  // 用户要补更早的历史，正确做法是把 openingDate 往前改（并接受历史报表会变）。
  if (accountById) {
    for (let i = 0; i < tx.entries.length; i++) {
      const acc = accountById[tx.entries[i].accountId]
      if (acc && acc.openingDate && date.isDateStr(acc.openingDate) && tx.date < acc.openingDate) {
        bad('before-opening', '日期 ' + tx.date + ' 早于账户「' + acc.name + '」的开户日 ' +
          acc.openingDate + '。要补更早的账，请先把该账户的期初日期改到更早。')
      }
    }
  }

  // ---- 不变式 ----
  const nw = netWorthDelta(tx, accountById)
  if (meta) {
    if (meta.invariant === 'zero' && nw !== 0) {
      bad('invariant-zero', '转账类交易的净资产变化必须是 0，实际 ' + nw + ' 分')
    }
    if (meta.invariant === 'positive' && nw <= 0) {
      bad('invariant-positive', meta.label + '必须让净资产增加，实际变化 ' + nw + ' 分')
    }
    if (meta.invariant === 'negative' && nw >= 0) {
      bad('invariant-negative', meta.label + '必须让净资产减少，实际变化 ' + nw + ' 分')
    }
  }

  // ---- amount 与 entries 必须一致 ----
  //
  // ⚠️ 这是"两个真相来源"的堵漏。模型的原则是
  //   entries 是**余额**的唯一来源，type + amount 是**统计**的唯一来源，
  // 但这句话本身就埋着一个雷：一条
  //   { type:'expense', amount:500, entries:[{银行卡,-5}] }
  // 会让余额扣 5 分、统计记 5 元 —— 两个数各自都"对"，合起来是错的，
  // 而且没有任何地方会报错。所以必须强制 amount 是 entries 的派生量。
  //
  // 各类型的派生规则（transfer 因为 Σ(s×delta)=0，只能走"出账腿"）：
  //   income / expense / refund / adjust → amount === |Σ(s×delta)|
  //   transfer                          → amount === 出账腿合计
  if (meta && money.isCents(tx.amount)) {
    if (tx.type === 'transfer') {
      const flow = entryFlow(tx, accountById)
      if (flow.out !== tx.amount) {
        bad('amount-mismatch', '转账金额 ' + tx.amount + ' 与账户变动不符（出账腿合计 ' + flow.out + '）')
      }
    } else if (Math.abs(nw) !== tx.amount) {
      bad('amount-mismatch', '金额 ' + tx.amount + ' 与账户变动不符（|Σ(s×delta)| = ' + Math.abs(nw) + '）')
    }
  }

  // ---- 退款专项 ----
  //
  // ⚠️ 光有 X > 0 是不够的（复核给出的反例）：
  //   原交易：信用卡消费 50 → entries [{信用卡,+5000}]，X = −5000
  //   错误退款：entries [{银行卡,+2000},{信用卡,−2000}] → X = +4000 > 0 → **通过断言**
  //   而实际只退回 20 元，净资产却 +40 元 —— 凭空造出了 20 元。
  // （这个特殊反例能同时被上面的 amount 一致性拦住，但只拦得住"金额填错"的版本；
  //   把 amount 一起改成 40 就绕过去了。所以退款必须有独立的结构性约束。）
  //
  // 约束分两档：
  //   勾稽到原交易 → 镜像子集：账户要在原消费里出现、方向相反、量级不超过
  //   没勾稽原交易 → 只能单账户单腿（这样退款最多把自己那一条腿退回去，
  //                  在结构上不可能造钱）
  if (tx.type === 'refund') {
    const orig = (o.txById && tx.refundOf) ? o.txById[tx.refundOf] : null

    if (tx.refundOf && orig) {
      if (orig.type !== 'expense') {
        bad('refund-target', '退款只能指向一笔支出，而 ' + tx.refundOf + ' 是「' +
          (typeMeta(orig.type) ? typeMeta(orig.type).label : orig.type) + '」')
      } else {
        for (let i = 0; i < tx.entries.length; i++) {
          const e = tx.entries[i]
          let oe = null
          for (let j = 0; j < orig.entries.length; j++) {
            if (orig.entries[j].accountId === e.accountId) { oe = orig.entries[j]; break }
          }
          if (!oe) {
            bad('refund-mirror', '退款涉及了原消费没有用到的账户 ' + e.accountId)
          } else if (Math.sign(e.delta) === Math.sign(oe.delta)) {
            bad('refund-direction', '退款的方向必须与原消费相反：原 ' + oe.delta + '，退款 ' + e.delta)
          } else if (Math.abs(e.delta) > Math.abs(oe.delta)) {
            bad('refund-exceed', '单笔退款超过原消费金额：原 ' + Math.abs(oe.delta) + '，退 ' + Math.abs(e.delta))
          }
        }
      }
    } else if (!tx.refundOf || !o.txById) {
      // 没有原交易可比对：收紧到单账户单腿
      if (tx.entries.length !== 1) {
        bad('refund-unlinked', '未关联原消费的退款只能退到一个账户（当前有 ' +
          tx.entries.length + ' 条账户变动）。请改为关联原消费的那笔支出。')
      }
    }
  }

  return { ok: errors.length === 0, errors: errors }
}

// 累计退款不得超过原消费额。
//
// 【为什么单独一个函数】它需要看到**全部**交易才能算"这笔消费一共被退了多少"，
// 而 validateTransaction 的签名只收 accountById —— 单笔交易的校验拿不到全局视图。
// 硬塞进去会让那个函数没法用在"只校验一条待写入交易"的路径上。
// 所以按层拆开：单笔结构完整性归 validateTransaction，
// 跨交易的勾稽归这里，由 store.checkIntegrity() 在启动和导入后调用。
//
// 返回问题列表 [{ originalId, originalAmount, refunded, message }]，空数组表示没问题。
function refundOverspend(txs, accountById) {
  const list = Array.isArray(txs) ? txs : []
  const byId = {}
  for (let i = 0; i < list.length; i++) byId[list[i].id] = list[i]

  const refunded = {}
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (!t || t.deleted || t.type !== 'refund' || !t.refundOf) continue
    refunded[t.refundOf] = (refunded[t.refundOf] || 0) + (money.isCents(t.amount) ? t.amount : 0)
  }

  const problems = []
  Object.keys(refunded).forEach(function (id) {
    const orig = byId[id]
    // 原交易找不到（被物理删除、或来自别人的账本片段）：不算错误。
    // 孤儿退款在统计上是自洽的（它就是一笔支出减项），UI 标注即可。
    if (!orig) return
    if (refunded[id] > orig.amount) {
      problems.push({
        originalId: id,
        originalAmount: orig.amount,
        refunded: refunded[id],
        message: '原消费 ' + money.formatCents(orig.amount) + ' 元，累计已退 ' +
          money.formatCents(refunded[id]) + ' 元，多退了 ' +
          money.formatCents(refunded[id] - orig.amount) + ' 元'
      })
    }
  })
  return problems
}

module.exports = {
  validateTransaction: validateTransaction,
  refundOverspend: refundOverspend
}
