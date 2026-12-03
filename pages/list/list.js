// pages/list —— 明细
// 按日分组、四维筛选、点行进编辑、长按出菜单、删除可撤销。
//
// 【为什么删除是软删除 + 可撤销】记账时误触删除太容易了（长按菜单就挨着编辑）。
// 真删的话用户只能靠备份找回。所以 ops.deleteTransaction 写的是**墓碑**：
// 交易还在存储里、只是不参与任何计算，撤销就是把它翻回来。
// 墓碑占的那点空间由设置页的「清理已删除记录」回收。

const money = require('../../utils/money.js')
const date = require('../../utils/date.js')
const txview = require('../../utils/txview.js')
const pagedata = require('../../utils/pagedata.js')
const theme = require('../../utils/theme.js')
const ops = require('../../utils/ops.js')

// 类型筛选。转账那一档把"还款/借入/借出/收回"都收进去 ——
// 它们本来就是同一种存储类型（transfer），分开列在界面上只会让人犹豫点哪个。
const TYPE_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'expense', label: '支出' },
  { id: 'income', label: '收入' },
  { id: 'transfer', label: '转账/还款' },
  { id: 'refund', label: '退款' },
  { id: 'adjust', label: '调整' }
]

// 月份筛选最多给几个。再多就该用搜索了，横着划一屏也没人找得到。
const MAX_MONTH_CHIPS = 12

Page({
  data: {
    themeClass: '',
    isDark: false,

    // ---- 筛选 ----
    // 当前生效的筛选条件（refresh 和 applyFilter 都读它们）
    filterType: 'all',
    filterMonth: '',
    filterAccountId: '',
    typeFilters: [],
    monthChips: [],
    accountChips: [],
    keyword: '',
    hasFilter: false,

    // ---- 列表 ----
    groups: [],
    count: 0,
    sumInText: '0.00',
    sumOutText: '0.00',

    // ---- 撤销条 ----
    undoLabel: '',

    // ---- 批量改账户（筛了某个账户之后才出现）----
    accountFilterName: '',
    moveSheet: false,
    moveTo: '',
    moveNewName: '',
    moveNewBalance: '',

    // ---- 表单 ----
    formShow: false,
    editId: '',
    editTx: null,
    formAccounts: [],
    balances: {},
    categories: [],
    settings: {},
    today: ''
  },

  onShow: function () {
    theme.apply(this)
    // 统计页可能刚把"要看哪个月"挂上来（见 monthly.js 的 onGoList）。
    // 消费掉就清空 —— 它是一次性意图，不清的话用户手动清空筛选后切回来又会被它按回去。
    const app = getApp()
    const jump = app && app.globalData ? app.globalData.listJumpMonth : ''
    if (jump) {
      app.globalData.listJumpMonth = ''
      this.setData({ filterMonth: jump, filterType: 'all', filterAccountId: '', keyword: '' })
    }
    this.refresh()
  },

  // 每次刷新都重新读一遍数据。明细页的账可能被别的页面改过
  // （在首页记了一笔、在统计页跳过来），不重读就会显示旧数据。
  refresh: function () {
    const d = pagedata.withBalances()
    this._accountById = d.accountById

    // 筛选后的原始交易（未装饰），点行进编辑时要拿它
    const filtered = this.applyFilter(d.txs)
    this._filtered = filtered

    const groups = txview.groupByDate(filtered, d.accountById, d.today)
    let sumIn = 0, sumOut = 0
    for (let i = 0; i < filtered.length; i++) {
      const t = filtered[i]
      if (t.type === 'income') sumIn += t.amount
      else if (t.type === 'expense') sumOut += t.amount
      else if (t.type === 'refund') sumOut -= t.amount
    }

    // 月份候选：从**全部**交易里取（不是从筛选结果里取），
    // 否则选了"支出"之后月份条会跟着变少，用户以为账没了
    const monthSet = {}
    const monthList = []
    for (let i = 0; i < d.txs.length; i++) {
      const ym = date.monthOf(d.txs[i].date)
      if (!ym || monthSet[ym]) continue
      monthSet[ym] = true
      monthList.push(ym)
    }
    monthList.sort(function (a, b) { return a < b ? 1 : -1 })
    const shown = monthList.slice(0, MAX_MONTH_CHIPS)

    // ⚠️ 把当前筛选条件先取成局部量。下面好几个回调是传给 Array.map 的，
    // 那些回调里的 this **不是页面实例**（默认 undefined），写 this.data.filterMonth
    // 会直接抛 "Cannot read properties of undefined"。这个坑是 tests/page.test.js
    // 跑页面逻辑时抓出来的 —— 不跑一遍，它只会在真机点开明细页那一刻炸。
    const curType = this.data.filterType
    const curMonth = this.data.filterMonth
    const curAcc = this.data.filterAccountId
    const curKeyword = this.data.keyword

    this.setData({
      typeFilters: TYPE_FILTERS.map(function (f) {
        return { id: f.id, label: f.label, active: f.id === curType }
      }),
      // ⚠️ 每个 chip 都带一个 key 字段给 wx:key 用，而不是直接拿 ym/id ——
      // "全部"那一项的 ym/id 是空字符串，wx:key 拿到空值会告警。
      monthChips: [{ key: 'all', ym: '', label: '全部月份', active: !curMonth }].concat(
        shown.map(function (ym) {
          return { key: ym, ym: ym, label: date.shortMonth(ym), active: ym === curMonth }
        })
      ),
      accountChips: [{ key: 'all', id: '', name: '全部账户', active: !curAcc }].concat(
        d.accounts.map(function (a) {
          return { key: a.id, id: a.id, name: a.name, active: a.id === curAcc }
        })
      ),
      groups: groups,
      count: filtered.length,
      sumInText: money.formatCents(sumIn),
      sumOutText: money.formatCents(sumOut),
      hasFilter: !!(curType && curType !== 'all') || !!curMonth || !!curAcc || !!curKeyword,
      accountFilterName: (function () {
        if (!curAcc) return ''
        for (let i = 0; i < d.accounts.length; i++) if (d.accounts[i].id === curAcc) return d.accounts[i].name
        return ''
      })(),
      formAccounts: d.accounts,
      balances: this.balancesMap(d.balances),
      categories: d.categories,
      settings: d.settings,
      today: d.today
    })
  },

  balancesMap: function (bal) {
    const out = {}
    Object.keys(bal || {}).forEach(function (id) { out[id] = bal[id].scalar })
    return out
  },

  applyFilter: function (txs) {
    const d = this.data
    const kw = String(d.keyword || '').trim().toLowerCase()
    const accId = d.filterAccountId
    return (txs || []).filter(function (t) {
      if (d.filterType && d.filterType !== 'all' && t.type !== d.filterType) return false
      if (d.filterMonth && date.monthOf(t.date) !== d.filterMonth) return false
      if (accId) {
        let hit = false
        for (let i = 0; i < t.entries.length; i++) {
          if (t.entries[i].accountId === accId) { hit = true; break }
        }
        if (!hit) return false
      }
      if (kw) {
        const name = txview.accountName(this._accountById, t.entries.length ? t.entries[0].accountId : '')
        const hay = ((t.note || '') + ' ' + (t.category || '') + ' ' + name).toLowerCase()
        if (hay.indexOf(kw) < 0) return false
      }
      return true
    }, this)
  },

  // ---------- 筛选交互 ----------

  onTypeFilter: function (e) {
    this.setData({ filterType: e.currentTarget.dataset.id || 'all' })
    this.refresh()
  },

  onMonthFilter: function (e) {
    this.setData({ filterMonth: e.currentTarget.dataset.ym || '' })
    this.refresh()
  },

  onAccountFilter: function (e) {
    this.setData({ filterAccountId: e.currentTarget.dataset.id || '' })
    this.refresh()
  },

  // ---------- 批量改账户 ----------
  //
  // 【为什么先筛账户】"这些记录该归到另一个账户"从来不是"全部记录"，
  // 而是"这张卡上的一批"。所以入口就挂在账户筛选上：筛出「旧卡」，
  // 下面出现一行「把筛出来的 N 笔改到别的账户」。
  //
  // 【改的是分录】一笔转账只搬**属于这个账户的那一侧**（见 ops.moveAccountEntries），
  // 所以"筛零钱、改到零钱通"之后，那笔转账的另一侧原样不动。

  onOpenMove: function () {
    if (!this.data.filterAccountId) return
    if (!this._filtered || !this._filtered.length) {
      return wx.showToast({ title: '筛出来是空的，没什么可改', icon: 'none' })
    }
    this.setData({ moveSheet: true, moveTo: '', moveNewName: '', moveNewBalance: '' })
  },

  onCloseMove: function () {
    this.setData({ moveSheet: false })
  },

  onNoop: function () {},

  onPickMoveTarget: function (e) {
    const acc = this.data.formAccounts[Number(e.currentTarget.dataset.index)]
    if (!acc) return
    this.doMove(acc.id, acc.name, '')
  },

  onMoveNewName: function (e) { this.setData({ moveNewName: e.detail.value }) },
  onMoveNewBalance: function (e) { this.setData({ moveNewBalance: e.detail.value }) },

  // 新建一个账户，并把这一批搬进去。
  // 余额那一栏**可以留空**：留空 = 按搬过去的流水算出来是多少就是多少
  //（期初余额 0），之后去账户页填"现在有多少钱"更准 —— 那也是余额唯一的入口。
  onCreateAndMove: function () {
    const name = String(this.data.moveNewName || '').trim()
    if (!name) return wx.showToast({ title: '先写个名字', icon: 'none' })
    const raw = String(this.data.moveNewBalance || '').trim()
    let cents = 0
    if (raw) {
      cents = money.balanceCentsOf(raw)
      if (cents === null) return wx.showToast({ title: '余额填得不对，可以留空', icon: 'none' })
    }
    const r = ops.addAccount({ name: name, type: 'asset', kind: 'cash', openingDate: this.data.today })
    if (!r.ok) return wx.showModal({ title: '没能新建', content: r.message || '', showCancel: false })
    this.setData({ moveSheet: false })
    this.doMove(r.account.id, r.account.name, raw ? cents : null)
  },

  doMove: function (toId, toName, balanceCents) {
    const that = this
    const fromId = this.data.filterAccountId
    const fromName = this.data.accountFilterName
    const ids = (this._filtered || []).map(function (t) { return t.id })
    if (!ids.length) return wx.showToast({ title: '筛出来是空的', icon: 'none' })

    wx.showModal({
      title: '把这 ' + ids.length + ' 笔改到「' + toName + '」？',
      content: '原来记在「' + fromName + '」上的那些会改到「' + toName + '」上。\n' +
        '两个账户的余额会跟着变（钱既然是从那边出的，那边就该多/少这些）。\n' +
        '转账只会搬「' + fromName + '」这一侧，另一侧不动。',
      confirmText: '改过去',
      success: function (res) {
        if (!res.confirm) return
        const r = ops.moveAccountEntries(ids, fromId, toId, {})
        if (!r.ok) {
          return wx.showModal({ title: '没能改', content: r.message || '', showCancel: false })
        }
        // 新建账户时用户说的"现在有多少钱"：搬完之后按它对齐（和导入同一条原则）
        if (balanceCents !== null && balanceCents !== undefined) {
          const s = ops.setCurrentBalance(toId, balanceCents)
          if (!s.ok) wx.showToast({ title: '余额没能设上：' + (s.message || ''), icon: 'none', duration: 2200 })
        }
        that.setData({
          moveSheet: false,
          undoLabel: '把 ' + r.moved + ' 笔从「' + fromName + '」改到了「' + toName + '」'
        })
        that.refresh()
        const more = (r.skipped && r.skipped.length) ? '，' + r.skipped.length + ' 笔没改（' +
          (r.skipped[0].where ? r.skipped[0].where + '：' : '') + r.skipped[0].reason + '）' : ''
        wx.showToast({ title: '改好了 ' + r.moved + ' 笔' + more, icon: 'none', duration: more ? 3000 : 1500 })
      }
    })
  },

  onKeyword: function (e) {
    this.setData({ keyword: e.detail.value })
    // 输入框每敲一个字都重算会卡（要遍历全部交易），这里防抖一下
    if (this._kwTimer) clearTimeout(this._kwTimer)
    const that = this
    this._kwTimer = setTimeout(function () { that.refresh() }, 200)
  },

  onClearFilter: function () {
    this.setData({ filterType: 'all', filterMonth: '', filterAccountId: '', keyword: '' })
    this.refresh()
  },

  // ---------- 行操作 ----------

  findTx: function (id) {
    const list = this._filtered || []
    for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i]
    return null
  },

  onRowTap: function (e) {
    const tx = this.findTx(e.detail && e.detail.id)
    if (!tx) return
    this.setData({ formShow: true, editTx: tx, editId: tx.id })
  },

  onRowMenu: function (e) {
    const tx = this.findTx(e.detail && e.detail.id)
    if (!tx) return
    const that = this
    wx.showActionSheet({
      itemList: ['编辑', '照着这笔再记一笔', '删除'],
      success: function (res) {
        if (res.tapIndex === 0) {
          that.setData({ formShow: true, editTx: tx, editId: tx.id })
        } else if (res.tapIndex === 1) {
          // 预填同一笔但 editId 留空 → 表单会存成新的一笔，日期用今天
          that.setData({ formShow: true, editTx: tx, editId: '' })
        } else if (res.tapIndex === 2) {
          that.remove(tx)
        }
      }
    })
  },

  remove: function (tx) {
    const r = ops.deleteTransaction(tx.id, { today: this.data.today })
    if (!r.ok) {
      wx.showModal({ title: '没能删除', content: r.message || '', showCancel: false })
      return
    }
    this.setData({ undoLabel: '已删除「' + txview.decorate(tx, this._accountById, this.data.today).title + '」' })
    this.refresh()
  },

  onUndo: function () {
    const r = ops.undo()
    if (!r.ok) {
      wx.showToast({ title: r.message || '没有可撤销的操作', icon: 'none' })
      return
    }
    this.setData({ undoLabel: '' })
    this.refresh()
    wx.showToast({ title: '已撤销', icon: 'none', duration: 1200 })
  },

  onDismissUndo: function () {
    this.setData({ undoLabel: '' })
  },

  // ---------- 表单 ----------

  onAdd: function () {
    if (!this.data.formAccounts.length) {
      wx.showToast({ title: '先去账户页建一个账户', icon: 'none', duration: 1600 })
      return
    }
    this.setData({ formShow: true, editTx: null, editId: '' })
  },

  onFormClose: function () {
    this.setData({ formShow: false, editTx: null, editId: '' })
  },

  onFormSubmit: function (e) {
    const detail = e.detail || {}
    const editId = detail.editId
    const r = editId
      ? ops.updateTransaction(editId, detail.input, { today: this.data.today })
      : ops.addTransaction(detail.input, { today: this.data.today })

    if (!r.ok) {
      wx.showModal({ title: '没能保存', content: r.message || '这笔账没通过校验', showCancel: false })
      return
    }
    ops.rememberUsage(r.tx)
    this.setData({ formShow: false, editTx: null, editId: '' })
    this.refresh()
    wx.showToast({ title: editId ? '已保存' : '记上了', icon: 'none', duration: 1200 })
  }
})
