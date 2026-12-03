// utils/dedupe.js
// 导入去重：强键（流水号）+ 弱指纹（日期|金额|方向|摘要|账户）。
//
// 【两条纪律，都不能松】
// ① **强键命中就默认不导入**：交易单号是账单平台给的唯一号，撞上就是同一笔。
// ② **弱指纹命中只标"疑似"，绝不自动丢弃**。需求七.6 点名要求
//    "同一天同一金额的两笔真实消费"不能被误伤 —— 而这两笔的弱指纹**完全一样**。
//    所以弱指纹只能把人叫过来看一眼，由勾选框决定，程序没有权力替用户删账。
//
// 【为什么指纹用"拼出来的原串"而不是 hash】
// 哈希会碰撞。碰撞的后果是"把一笔新账标成疑似重复"，用户如果没细看就漏记了。
// 原串当键没有任何碰撞可能，代价只是索引里多占点内存（一份账单几百条，
// 几万条交易也就几 MB，而且它是**临时的**，导入完就丢）。

const money = require('./money.js')
const date = require('./date.js')

// 方向：账单里的"收/支"是平台口径，这里归成三档
//   out = 钱出去了（支出、退款被冲减的原消费侧）
//   in  = 钱进来了（收入、退款到账）
//   none = 不计收支（转账、提现这类账户间搬运）
// ⚠️ 方向必须参与指纹：同一天同样的金额，一收一支是两笔不同的账。
function normalizeDir(dir) {
  const d = String(dir == null ? '' : dir).trim()
  if (d === 'out' || d === 'in' || d === 'none') return d
  return d || ''
}

// 摘要归一：空白压缩、全角空格、大小写。账单里同一笔的"交易对方"和
// "商品说明"在不同批次导出时可能有尾随空格 —— 那会让指纹假性不同，去重就失效了。
function normalizeSummary(s) {
  return String(s == null ? '' : s).replace(/[\s　]+/g, ' ').trim().toLowerCase()
}

// 弱指纹。字段顺序固定，用 '\u0001' 分隔（不可能出现在这些字段里）。
function fingerprint(rec) {
  const parts = [
    String(rec.date || ''),
    String(money.isCents(rec.amount) ? rec.amount : ''),
    normalizeDir(rec.dir),
    normalizeSummary(rec.summary),
    String(rec.accountId || '')
  ]
  return parts.join('\u0001')
}

// 扫一遍已有账本，建索引。
// externalIds: { 流水号: 交易 id }  —— 强键
// fingerprints: { 指纹: 条数 }      —— 弱键（记条数是为了"同日同金额两笔"的判定）
function buildIndex(txs) {
  const externalIds = {}
  const fingerprints = {}
  const list = Array.isArray(txs) ? txs : []
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (!t || t.deleted) continue          // 墓碑不算"已经导入过"
    if (t.externalId) {
      const k = String(t.externalId)
      // 只记第一条：同一个流水号出现两次本身就说明账本里有重复
      if (!externalIds[k]) externalIds[k] = t.id
    }
    // 用已有交易反推它的指纹。注意这里要用与导入记录**同样的口径**：
    // 日期取 tx.date，金额取 tx.amount，方向由 type 反推，摘要是备注，
    // 账户取第一条腿。
    const fp = fingerprint({
      date: t.date,
      amount: t.amount,
      dir: dirOfType(t.type),
      summary: t.note || '',
      accountId: (t.entries && t.entries[0]) ? t.entries[0].accountId : ''
    })
    fingerprints[fp] = (fingerprints[fp] || 0) + 1
  }
  return { externalIds: externalIds, fingerprints: fingerprints }
}

// 交易类型 → 方向（与账单的"收/支"同口径）
function dirOfType(type) {
  if (type === 'income' || type === 'refund') return 'in'
  if (type === 'expense') return 'out'
  return 'none'                          // transfer / adjust
}

// 给一批待导入的记录分级。
// records: [{ externalId, date, amount, dir, summary, accountId }]
// 返回与输入**等长**的数组，每项 { status, reason, dupOf }
//   'new'          —— 干净，默认勾选
//   'dup-external' —— 流水号已存在，默认不勾选（但仍显示，用户可以强行勾上）
//   'suspect'      —— 弱指纹命中，默认不勾选，提示"疑似重复"
//   'invalid'      —— 记录本身不完整（没有日期/金额），不能导入
//
// ⚠️ 批内也要去重：同一份账单里出现两次同样的流水号（平台有时会重复导出一行），
// 以及"批内两笔一模一样的消费"（这种是**真实存在**的，所以只标疑似不丢弃）。
function classify(records, index) {
  const idx = index || { externalIds: {}, fingerprints: {} }
  const seenExternal = {}
  const seenFp = {}
  const list = Array.isArray(records) ? records : []

  return list.map(function (rec) {
    const r = rec || {}
    if (!date.isDateStr(r.date) || !money.isCents(r.amount) || r.amount <= 0) {
      return { status: 'invalid', reason: '缺少合法的日期或金额', dupOf: '' }
    }

    const ext = r.externalId ? String(r.externalId) : ''
    if (ext) {
      if (idx.externalIds[ext]) {
        return { status: 'dup-external', reason: '这笔在账本里已经有了', dupOf: idx.externalIds[ext] }
      }
      if (seenExternal[ext]) {
        return { status: 'dup-external', reason: '这份账单里有两条一样的流水号', dupOf: '' }
      }
      seenExternal[ext] = true
      // ⚠️ **有流水号就直接判新，不再做弱指纹检查。**
      // 交易单号是平台给的唯一号：**两个不同的单号就是两笔不同的交易**，
      // 哪怕它们日期、金额、商家完全一样（比如同一天买两杯一样的咖啡、
      // 骑三趟共享单车、给同一个人转两次同样金额）。
      // 拿着强键还去比弱指纹，只会制造假警报 —— 用户那边看到的是
      // "明明有 312 条，怎么只导进来 306 条"，而剩下那几条还要他一条条去看。
      // 弱指纹是给**没有流水号**的账单（某些银行导出）兜底用的。
      return { status: 'new', reason: '', dupOf: '' }
    }

    const fp = fingerprint(r)
    if (idx.fingerprints[fp]) {
      return {
        status: 'suspect',
        reason: '账本里有一笔日期、金额、摘要都一样的账 —— 可能重复导入过，也可能是巧合',
        dupOf: ''
      }
    }
    // 批内重复：**只标疑似，不丢**。同一天同金额的两笔真实消费是常见的
    // （两杯咖啡、两次地铁），程序分不出来，只有用户知道。
    if (seenFp[fp]) {
      return {
        status: 'suspect',
        reason: '这份账单里已经有一笔一模一样的了（同一天、同金额、同摘要）。真的是两笔就勾上它',
        dupOf: ''
      }
    }
    seenFp[fp] = true
    return { status: 'new', reason: '', dupOf: '' }
  })
}

module.exports = {
  buildIndex: buildIndex,
  fingerprint: fingerprint,
  classify: classify,
  dirOfType: dirOfType,
  normalizeSummary: normalizeSummary
}
