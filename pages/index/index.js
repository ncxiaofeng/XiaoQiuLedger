// pages/index —— 首页
// 净资产 / 本月收支 / 最近几笔 / 记一笔。
//
// 【这一页要回答的问题】"我现在有多少钱，这个月花超了没有"。
// 所以净资产是最大的那个数，本月收支在它下面，再下面是最近发生了什么。
// 记账的入口固定在屏幕底部 —— 拇指够得到的地方，见 .actionbar。

const money = require('../../utils/money.js')
const date = require('../../utils/date.js')
const txview = require('../../utils/txview.js')
const stats = require('../../utils/stats.js')
const pagedata = require('../../utils/pagedata.js')
const theme = require('../../utils/theme.js')
const ops = require('../../utils/ops.js')
const sync = require('../../utils/sync.js')

// 最近几笔显示多少条。太多了首页会变成第二个明细页。
const RECENT_LIMIT = 5

Page({
  data: {
    themeClass: '',
    isDark: false,

    // 本月收支。
    // ⚠️ 首页**刻意不显示资产/净资产** —— 记账经常是在别人面前做的
    // （点单、排队、跟朋友吃饭），净资产不该随手一划就被看见。
    // 它现在在统计页（那一页是专门来看数字的）。
    monthLabel: '',
    monthIncomeText: '0.00',
    monthExpenseText: '0.00',
    monthRefundText: '',
    monthBalanceText: '0.00',
    monthBalanceCls: 'amt-none',

    // 最近几笔（txview 装饰过的视图对象）
    recent: [],

    // 还没有任何账户时，首页引导用户先建账户 ——
    // 没有账户的话记账表单是空的，直接让他点"记一笔"会卡住
    hasAccounts: false,
    accountCount: 0,

    // 同步状态条：只在**有事要说**的时候有字（见 wxml 里的说明）
    syncBarText: '',

    // 启动时的问题（账本读不出来之类），如实显示，不吞掉
    bootProblems: [],
    // 上次没走完的导入
    pendingImport: null,

    // 表单
    formShow: false,
    editTx: null,
    // 要覆盖的交易 id（空 = 新增）
    editId: '',
    accounts: [],
    balances: {},
    categories: [],
    settings: {},
    today: ''
  },

  onShow: function () {
    theme.apply(this)
    this.refresh()
  },

  // 读齐这一页要的一切并一次性 setData。
  // 分多次 setData 会让页面闪一下（先画出净资产再画出明细），
  // 首页每次切回来都要重算，闪一下很显眼。
  refresh: function () {
    const d = pagedata.withBalances()
    const ym = date.monthOf(d.today)
    const ms = stats.monthStats(d.accounts, d.txs, ym, { asOf: d.today })

    const sorted = d.txs.slice().sort(ops.compareTxDesc)
    const recent = []
    for (let i = 0; i < sorted.length && recent.length < RECENT_LIMIT; i++) {
      recent.push(txview.decorate(sorted[i], d.accountById, d.today))
    }
    // 存一份原始交易：点最近一笔进编辑时要拿**整个对象**交给表单，
    // 而装饰过的视图对象里只有显示用的字符串
    this._lastTxs = sorted

    const app = getApp()
    const active = d.accounts.filter(function (a) { return !a.archived })
    const syncBarText = this.buildSyncBar()

    this.setData({
      monthLabel: date.displayMonth(ym),
      monthIncomeText: money.formatCents(ms.income),
      monthExpenseText: money.formatCents(ms.expenseGross),
      monthRefundText: ms.refund ? money.formatCents(ms.refund) : '',
      monthBalanceText: money.formatCents(ms.balance),
      monthBalanceCls: ms.balance > 0 ? 'amt-in' : (ms.balance < 0 ? 'amt-out' : 'amt-none'),
      syncBarText: syncBarText,
      recent: recent,
      hasAccounts: active.length > 0,
      accountCount: active.length,
      bootProblems: (app && app.globalData.bootProblems) || [],
      pendingImport: (app && app.globalData.pendingImport) || null,
      accounts: d.accounts,
      balances: this.balancesMap(d.balances),
      categories: d.categories,
      settings: d.settings,
      today: d.today
    })
  },

  // stats.balancesOf 返回的是 {id:{account,scalar,impact}}，
  // 表单只要 {id: scalar}。转换放在这里，别让表单去认识 stats 的返回结构。
  balancesMap: function (bal) {
    const out = {}
    Object.keys(bal || {}).forEach(function (id) {
      out[id] = bal[id].scalar
    })
    return out
  },

  // 同步状态条上的那句话。返回空字符串表示没什么要说的。
  buildSyncBar: function () {
    try {
      const st = sync.status()
      if (st.state === 'no-credentials') return ''      // 没配网盘就不打扰
      if (st.lastError) return '上次同步没成功：' + st.lastError.slice(0, 40)
      if (st.state === 'dirty') return '有改动还没备份到云端'
      return ''
    } catch (e) {
      return ''
    }
  },

  onGoSettings: function () {
    wx.switchTab({ url: '/pages/settings/settings' })
  },

  // ---------- 记账 ----------

  onAdd: function () {
    if (!this.data.hasAccounts) {
      wx.showModal({
        title: '先建一个账户',
        content: '记账要先有钱包或银行卡。要现在去建一个吗？',
        confirmText: '去建账户',
        success: function (res) {
          if (res.confirm) wx.navigateTo({ url: '/pages/accounts/accounts' })
        }
      })
      return
    }
    this.setData({ formShow: true, editTx: null, editId: '' })
  },

  onFormClose: function () {
    this.setData({ formShow: false, editTx: null, editId: '' })
  },

  onFormSubmit: function (e) {
    const detail = e.detail || {}
    const input = detail.input
    const editId = detail.editId
    const today = this.data.today

    const r = editId
      ? ops.updateTransaction(editId, input, { today: today })
      : ops.addTransaction(input, { today: today })

    if (!r.ok) {
      // 不关表单：关掉的话用户刚填的东西全没了，还得重填一遍
      wx.showModal({
        title: '没能保存',
        content: r.message || '这笔账没通过校验',
        showCancel: false
      })
      return
    }

    ops.rememberUsage(r.tx)
    this.setData({ formShow: false, editTx: null, editId: '' })
    this.refresh()
    wx.showToast({ title: editId ? '已保存' : '记上了', icon: 'none', duration: 1200 })
  },

  onRecentTap: function (e) {
    const id = e.detail && e.detail.id
    const tx = this.findTx(id)
    if (!tx) return
    this.setData({ formShow: true, editTx: tx, editId: tx.id })
  },

  findTx: function (id) {
    const txs = this._lastTxs || []
    for (let i = 0; i < txs.length; i++) {
      if (txs[i].id === id) return txs[i]
    }
    return null
  },

  // ---------- 跳转 ----------

  onGoAccounts: function () {
    wx.navigateTo({ url: '/pages/accounts/accounts' })
  },

  onGoList: function () {
    wx.switchTab({ url: '/pages/list/list' })
  },

  // ---------- 上次没走完的导入 ----------

  onRollbackImport: function () {
    const that = this
    wx.showModal({
      title: '回滚上次导入',
      content: '会把上次没导入完的那一批全部删掉。你自己的账不受影响。',
      success: function (res) {
        if (!res.confirm) return
        const r = ops.rollbackPendingImport()
        getApp().recheck()
        that.refresh()
        wx.showModal({
          title: r.ok ? '已处理' : '没能回滚',
          content: r.message || (r.removed ? '删掉了 ' + r.removed + ' 笔' : '已完成'),
          showCancel: false
        })
      }
    })
  }
})
