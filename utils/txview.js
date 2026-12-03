// utils/txview.js
// 一笔交易 → 界面要显示的那几个字段。
//
// 【为什么要有这一层】wxml 里写不了表达式逻辑（只能写 {{a.b}} 这种取值），
// 而"这一行该显示什么"在首页、明细页、统计页、以及 transaction-item 组件里
// **必须是同一个答案** —— 否则同一个金额在三个地方三种写法，早晚对不上。
// 所以统一在这里算好，页面和组件都只负责摆放。
//
// 本文件不碰存储、不碰 wx API，纯函数。

const money = require('./money.js')
const date = require('./date.js')
const accounting = require('./accounting.js')

// 金额的显示：符号 + 颜色语义
//   income / refund / 净资产增加  → '+'，绿色（amt-in）
//   expense / 净资产减少          → '−'，红色（amt-out）
//   transfer                      → 不带符号、灰（amt-none）—— 它不是收支，
//                                    带上正负号会让人误以为当月收入/支出多了一笔
//
// ⚠️ 符号按**净资产影响**判定，不是按 delta 的正负：
// 还信用卡时两条腿的 delta 都是负的，但净资产没变（这是转账）。
function amountView(tx, accountById) {
  const t = tx || {}
  if (t.type === 'transfer') {
    return { text: money.formatCents(t.amount), cls: 'amt-none' }
  }
  if (t.type === 'refund') {
    return { text: '+' + money.formatCents(t.amount), cls: 'amt-in' }
  }
  if (t.type === 'income') {
    return { text: '+' + money.formatCents(t.amount), cls: 'amt-in' }
  }
  if (t.type === 'expense') {
    return { text: '-' + money.formatCents(t.amount), cls: 'amt-out' }
  }
  // adjust：看它到底让净资产变多还是变少
  const nw = accounting.netWorthDelta(t, accountById)
  if (nw > 0) return { text: '+' + money.formatCents(nw), cls: 'amt-in' }
  if (nw < 0) return { text: '-' + money.formatCents(-nw), cls: 'amt-out' }
  return { text: money.formatCents(t.amount), cls: 'amt-none' }
}

// 账户名。找不到账户（被删了/账本片段不完整）时说清楚，别显示空白。
function accountName(accountById, id) {
  const a = accountById ? accountById[id] : null
  return a && a.name ? a.name : '（已删除账户）'
}

// 副标题：只有账户
//   单腿（支出/收入/退款）→「银行卡」
//   两腿（转账/还款/借入/借出/收回）→「银行卡 → 支付宝」
// 两腿用箭头而不是顿号：它能表达"钱往哪走"，而顿号只是并列两个名字。
//
// ⚠️ 这里**不放分类**。分类归标签位（见 tagView）—— 两边都放的话，
// 一行里会同时出现「银行卡 · 餐饮」和 [餐饮]，一看就是拼凑出来的。
function metaText(tx, accountById) {
  const t = tx || {}
  const entries = Array.isArray(t.entries) ? t.entries : []
  const names = entries.map(function (e) { return accountName(accountById, e.accountId) })
  if (names.length === 1) return names[0]
  return names.join(' → ')
}

// 行尾的小标签。
//   收支退款类 → 显示**分类**（用户最想按它认账），没分类时回落到场景名
//   其它       → 显示场景名（转账/还款/借入/余额调整……）
// 余额调整的标题和场景名是同一个词，decorate 里会因此把标签藏掉（见 showTag）。
function tagView(tx) {
  const t = tx || {}
  const label = accounting.presetLabel(t.preset, t.type)
  if (t.type === 'income' || t.type === 'expense') {
    return { text: t.category || label, cls: '' }
  }
  if (t.type === 'refund') {
    return { text: t.category || label, cls: 'tag-success' }
  }
  return { text: label, cls: 'tag-primary' }
}

// 把一笔交易装饰成界面要的样子
function decorate(tx, accountById, today) {
  const t = tx || {}
  const amt = amountView(t, accountById)
  const tag = tagView(t)
  const title = accounting.describeTitle(t, accountById)
  return {
    id: t.id || '',
    type: t.type || '',
    title: title,
    dateLabel: date.displayDate(t.date, today),
    amountText: amt.text,
    amountCls: amt.cls,
    metaText: metaText(t, accountById),
    tagText: tag.text,
    tagCls: tag.cls,
    // 标题和标签是同一个词时（余额调整、没备注的退款）藏掉标签 ——
    // 一行里同一个词出现两遍，看着像渲染出了 bug
    showTag: !!tag.text && tag.text !== title,
    note: t.note || '',
    isDeleted: !!t.deleted,
    refundOf: t.refundOf || ''
  }
}

// 一批交易 → 按日分组的视图数据，日期倒序、组内按 (创建时间, id) 倒序。
//
// ⚠️ 排序键用 ops.compareTxDesc 那一套（date, createdAt, id 三层），
// 不能只按 date —— 同一天的多笔交易顺序不确定，会让"复制上一笔"复制到别的账。
function groupByDate(list, accountById, today) {
  const sorted = (Array.isArray(list) ? list : []).slice().sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1
    const ac = Number(a.createdAt) || 0
    const bc = Number(b.createdAt) || 0
    if (ac !== bc) return bc - ac
    return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)
  })
  const groups = []
  let cur = null
  for (let i = 0; i < sorted.length; i++) {
    const tx = sorted[i]
    if (!cur || cur.date !== tx.date) {
      cur = { date: tx.date, dateLabel: date.displayDate(tx.date, today), items: [], dayTotal: 0 }
      groups.push(cur)
    }
    const view = decorate(tx, accountById, today)
    cur.items.push(view)
    // 当日合计：只算真正计入收支的那几种，转账/调整不进（进去了会虚增）
    if (tx.type === 'income') cur.dayTotal += tx.amount
    else if (tx.type === 'expense') cur.dayTotal -= tx.amount
    else if (tx.type === 'refund') cur.dayTotal += tx.amount
  }
  // 合计的显示文本放在分组上（wxml 里拼不了）
  groups.forEach(function (g) {
    g.totalText = (g.dayTotal > 0 ? '+' : '') + money.formatCents(g.dayTotal)
    g.totalCls = g.dayTotal > 0 ? 'amt-in' : (g.dayTotal < 0 ? 'amt-out' : 'amt-none')
    g.showTotal = g.dayTotal !== 0
  })
  return groups
}

module.exports = {
  amountView: amountView,
  accountName: accountName,
  metaText: metaText,
  tagView: tagView,
  decorate: decorate,
  groupByDate: groupByDate
}
