// utils/pagedata.js
// 页面取数的**唯一入口**。
//
// 【为什么要有这一层】每个页面开头都要"读账户、读交易、建索引、拿设置、取今天"，
// 六份页面各写一遍的话，某天有人只改了其中五个（比如把 getLiveTransactions
// 换成 getAllTransactions 却漏了一个），那个页面就会莫名其妙地多显示已删除的账。
// 收口在这里，改一处就是改全部。
//
// 本文件不碰 wx API（存储那步在 store.js），也不做任何计算 —— 只是把
// 页面开场的固定动作打成一个包。

const store = require('./store.js')
const stats = require('./stats.js')
const date = require('./date.js')
const ops = require('./ops.js')

// opts.includeDeleted: 明细页在"显示已删除"时要看到墓碑，其它页面一般不要
// opts.accountsOnly: 只要账户（账户管理页用，省一次全量交易的读取）
function load(opts) {
  const o = opts || {}
  const today = date.todayStr()
  const accounts = store.getAccounts()
  const out = {
    today: today,
    accounts: accounts,
    accountById: stats.indexAccounts(accounts)
  }
  if (o.accountsOnly) return out
  const txs = o.includeDeleted ? store.getAllTransactions() : store.getLiveTransactions()
  out.txs = txs
  // ⚠️ 走 ops.getSettings() 而不是裸读键：它会把默认值补齐
  // （theme / lastAccountId / recentCategories……）。裸读拿到 {} 的话，
  // 页面上"记住上次用的账户"这类补全会静默失效。
  out.settings = ops.getSettings()
  out.categories = store.getCategories()
  return out
}

// 常用的一步到位：拿到"截至今天的余额快照 + 净资产"
function withBalances() {
  const d = load({})
  d.balances = stats.balancesOf(d.accounts, d.txs, d.today)
  d.netWorth = stats.netWorth(d.accounts, d.txs, d.today)
  return d
}

module.exports = {
  load: load,
  withBalances: withBalances
}
