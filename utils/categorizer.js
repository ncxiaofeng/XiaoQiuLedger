// utils/categorizer.js
// 分类建议。**只建议，不改金额和方向**（需求四.8 的原文要求）。
//
// 优先级（需求四.8）：**用户历史 > 内置关键词规则表**。
// 用户把「瑞幸」改成了「咖啡」，下次导瑞幸就该是「咖啡」——
// 内置规则说它是「餐饮」，但那不重要，用户的判断优先。
//
// 【为什么不做"智能"】不联网、不接 AI。这不是能力不够，是刻意的：
// 一个会自己拿主意的分类器，做错时用户很难发现（它给的建议看起来总是挺合理）。
// 所以这里的全部本事就是"记名字 + 查表"两件事，错了也一眼能看出来。

const categories = require('../data/categories.js')

// 归一化商家名：小写、去空白、去常见的平台后缀噪声。
// 不做同义词合并（"美团"和"美团外卖"当两个）—— 合并规则容易错，
// 而错了会把两个商家的分类互相污染，比不做更糟。
function normName(s) {
  return String(s == null ? '' : s).replace(/[\s　]+/g, '').toLowerCase()
}

// 「同一类生意」的键：在 normName 之上再**去掉 6 位以上的连续数字**。
//
// 【为什么需要它】账单里的同一家店，每一笔都带一个**不同的订单号**：
//   "美团 美团订单-26090211100300001303861038064216"
//   "美团 美团订单-26090211100300001303853455590216"
// 逐字比永远对不上 —— 于是"改一笔、这一片跟着走"（以及"下次导入直接记住"）
// 对带订单号的商家全部失效，而那恰恰是重复最多的那类。
//
// 【为什么是"6 位以上"】短数字是店名的一部分，不能碰：
// "711"、"幸运咖 3 号店"、"南二2-1"、"炸鸡腿3个" —— 去掉就把不同的店并成一个了。
// 订单号/流水号/手机号都是 8 位以上。宁可漏（少数带长数字的店不合并），
// 不可错（把两家店合并，分类会互相污染，而用户看不出来）。
//
// 另外把开头的"退款-/退货-"抹掉：退款是原单的**减项**，分类该跟原单一致
// （账单里它们成对出现："美团 美团订单-…" 和 "美团 退款-美团订单-…"）。
function groupKey(s) {
  // 注意"退款-"在摘要里**不在开头**："美团 退款-美团订单-…"，所以要全串匹配
  return normName(s).replace(/退款-|退货-/g, '').replace(/\d{6,}/g, '')
}

// 从已有交易里建"商家 → 分类"的记忆。
//
// 【为什么键是备注而不是别的】导入进来的交易，note 存的就是账单里的
// "交易对方 + 商品说明"。所以再导一份新账单时，同一个商家能原样对上。
// 手工记的账，note 是用户自己写的话 —— 也可能对上（比如他习惯写"瑞幸"）。
// 对不上就没建议，不会给错的。
function buildHistory(txs) {
  const map = {}
  const list = Array.isArray(txs) ? txs : []
  // 从旧到新扫：**新的覆盖旧的**（用户最近一次的选择更代表他现在的想法）
  const sorted = list.slice().sort(function (a, b) {
    const ac = Math.max(Number(a && a.createdAt) || 0, Number(a && a.updatedAt) || 0)
    const bc = Math.max(Number(b && b.createdAt) || 0, Number(b && b.updatedAt) || 0)
    if (ac !== bc) return ac - bc
    const act = Number(a && a.createdAt) || 0
    const bct = Number(b && b.createdAt) || 0
    return act - bct
  })
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i]
    if (!t || t.deleted) continue
    if (!t.category) continue
    if (t.type !== 'expense' && t.type !== 'income' && t.type !== 'refund') continue
    const kind = t.type === 'income' ? 'income' : 'expense'
    // 同一家商户可能既有收入也有支出；记忆按方向隔开，避免「工资」之类的
    // 收入分类串到同名支出上。用户后来编辑旧账时，以 updatedAt 作为最近选择。
    const name = groupKey(t.note)
    if (name) map[historyKey(kind, name)] = t.category
  }
  return map
}

function historyKey(kind, name) {
  return kind + '\u0000' + String(name || '')
}

// 给一条导入记录建议分类。
//   rec: { summary, counterparty, product, scene }
//   history: buildHistory() 的结果
// 返回 { category, source, matched }
//   source: 'history' | 'rule' | 'none'
function suggest(rec, history) {
  const r = rec || {}
  const scene = r.scene || ''
  // 转账/调整不带分类（它们是账户间搬运，不是消费）
  if (scene === 'transfer' || scene === 'repay' || scene === 'adjust' || scene === 'skip') {
    return { category: '', source: 'none', matched: '' }
  }
  const kind = (scene === 'income') ? 'income' : 'expense'

  // ① 用户历史：先拿"交易对方"去对，再拿整条摘要对
  //    （键必须是 groupKey，和 buildHistory 一致；用 normName 的话带订单号的商家永远对不上）
  const h = history || {}
  const counterpartyKey = groupKey(r.counterparty)
  const byCounterparty = counterpartyKey ? historyKey(kind, counterpartyKey) : ''
  if (byCounterparty && h[byCounterparty]) {
    return { category: h[byCounterparty], source: 'history', matched: r.counterparty }
  }
  const summaryKey = groupKey(r.summary)
  const bySummary = summaryKey ? historyKey(kind, summaryKey) : ''
  if (bySummary && h[bySummary]) {
    return { category: h[bySummary], source: 'history', matched: r.summary }
  }

  // ② 内置关键词规则
  const hay = (String(r.counterparty || '') + ' ' + String(r.product || '') + ' ' + String(r.summary || ''))
  const byRule = categories.matchRule(hay, kind)
  if (byRule) return { category: byRule, source: 'rule', matched: byRule }

  return { category: '', source: 'none', matched: '' }
}

// 这个分类名在当前账本里存不存在？（用户可能删过默认分类）
// 不存在就不要建议它 —— 预览里给出一个选不中的分类比不给更让人困惑。
function categoryExists(name, list) {
  if (!name) return false
  const cats = Array.isArray(list) ? list : []
  for (let i = 0; i < cats.length; i++) {
    if (cats[i] && cats[i].name === name) return true
  }
  return false
}

module.exports = {
  buildHistory: buildHistory,
  suggest: suggest,
  categoryExists: categoryExists,
  normName: normName,
  groupKey: groupKey
}
