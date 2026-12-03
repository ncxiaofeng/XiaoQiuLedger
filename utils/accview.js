// utils/accview.js
// 一个账户 + 它的标量余额 → 界面要显示的那几个字段。
// 和 txview.js 一样，是"展示规则只此一份"的那一层。
//
// 【欠款为什么要单独说】负债账户的标量 = **欠了多少钱**（正数表示欠钱）。
// 直接把 +1234.56 显示在信用卡下面，用户得自己记住"这个数是欠款"，
// 而同一个界面里资产账户的 +1234.56 是"我有多少钱" —— 同一个符号两种含义。
// 所以这里给它配上「待还 / 已还清 / 溢缴」的文案，让数字自己说清楚。

const money = require('./money.js')
const accounting = require('./accounting.js')

// account: 账户对象；scalar: 该账户截至某日的标量余额（分），来自 stats.balancesOf
function decorate(account, scalar) {
  const a = account || {}
  const s = money.isCents(scalar) ? scalar : (Number(scalar) || 0)
  const isLiability = a.type === 'liability'

  let balanceText = money.formatCents(Math.abs(s))
  let balanceCls = ''
  let statusText = ''
  let statusCls = ''

  if (isLiability) {
    if (s > 0) {
      // 欠钱：红色，并写明"待还"—— 这个数不是资产，不能让人误会
      balanceCls = 'amt-out'
      statusText = '待还'
      statusCls = 'tag-warn'
    } else if (s === 0) {
      balanceCls = 'amt-none'
      statusText = '已还清'
      statusCls = ''
    } else {
      // 溢缴款：还多了，银行欠你钱。这种情况在对账里很常见
      balanceCls = 'amt-in'
      statusText = '溢缴'
      statusCls = 'tag-success'
    }
  } else {
    balanceCls = s < 0 ? 'amt-out' : ''
    if (s < 0) statusText = '余额为负'
  }

  if (a.archived) {
    statusText = statusText ? (statusText + ' · 已停用') : '已停用'
    statusCls = ''
  }

  return {
    id: a.id || '',
    name: a.name || '（未命名账户）',
    kindLabel: accounting.kindLabel(a.kind) || (isLiability ? '负债' : '资产'),
    typeLabel: isLiability ? '负债' : '资产',
    isLiability: isLiability,
    // 数字本身不带正负号：符号的含义已经由「待还 / 溢缴」和颜色说清楚了。
    // 信用卡下面写「-1234.56」是错的 —— 那是"欠款增加"，不是"余额减少"。
    balanceText: balanceText,
    balanceCls: balanceCls,
    statusText: statusText,
    statusCls: statusCls,
    archived: !!a.archived,
    credit: isLiability,     // 信用卡/借款类显示成"欠款"语义
    // 对净资产的贡献 = s × scalar。资产是正贡献，负债是负贡献。
    impact: isLiability ? -s : s
  }
}

// 账户列表 → 分成"资产 / 负债"两组，各自按余额从大到小。
// 停用的排在组内最后 —— 它们仍然计入求和（这是必须的，见 ops.archiveAccount），
// 只是不该占据列表最显眼的位置。
function groupAccounts(list, balMap) {
  const asset = []
  const liability = []
  const src = Array.isArray(list) ? list : []
  for (let i = 0; i < src.length; i++) {
    const acc = src[i]
    const b = balMap && balMap[acc.id]
    const v = decorate(acc, b ? b.scalar : 0)
    if (v.isLiability) liability.push(v)
    else asset.push(v)
  }
  function sortGroup(g) {
    return g.sort(function (x, y) {
      if (x.archived !== y.archived) return x.archived ? 1 : -1
      return Math.abs(y.impact) - Math.abs(x.impact)
    })
  }
  return { asset: sortGroup(asset), liability: sortGroup(liability) }
}

module.exports = {
  decorate: decorate,
  groupAccounts: groupAccounts
}
