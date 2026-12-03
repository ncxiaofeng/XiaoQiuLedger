// pages/accounts —— 账户管理
// 资产/负债分组、余额、期初设置、停用/启用。
//
// 【停用 ≠ 删除】停用只让账户从记账的选择器里消失、在列表里折叠起来。
// 它的历史变动**仍然计入**净资产 —— 这是必须的：把停用账户排除出求和，
// 净资产会凭空少一块，那是账目出错，不是"清理"。

const money = require('../../utils/money.js')
const date = require('../../utils/date.js')
const store = require('../../utils/store.js')
const accounting = require('../../utils/accounting.js')
const accview = require('../../utils/accview.js')
const stats = require('../../utils/stats.js')
const pagedata = require('../../utils/pagedata.js')
const theme = require('../../utils/theme.js')
const ops = require('../../utils/ops.js')

function kindOptionsFor(type, current) {
  return accounting.kindsOfType(type).map(function (k) {
    return { id: k.id, label: k.label, active: k.id === current }
  })
}

Page({
  data: {
    themeClass: '',
    isDark: false,

    assetList: [],
    liabilityList: [],
    assetsText: '0.00',
    liabilitiesText: '0.00',
    netText: '0.00',
    archivedCount: 0,
    showArchived: false,
    // 今天（refresh 里填），新建账户时作为期初日期的默认值
    today: '',

    // ---- 新增 / 编辑表单（底部弹层）----
    showForm: false,
    isEdit: false,
    editId: '',
    fName: '',
    fType: 'asset',
    fKind: 'cash',
    // 期初余额的输入串（元）。负债账户这里是"期初欠了多少"
    fOpening: '',
    fOpeningDate: '',
    fNote: '',
    fArchived: false,
    typeOptions: [
      { id: 'asset', label: '资产', active: true },
      { id: 'liability', label: '负债', active: false }
    ],
    kindOptions: [],
    openingLabel: '期初余额',
    hintText: ''
  },

  onShow: function () {
    theme.apply(this)
    this.refresh()
  },

  refresh: function () {
    const d = pagedata.withBalances()
    const all = d.accounts
    const visible = this.data.showArchived ? all : all.filter(function (a) { return !a.archived })
    const groups = accview.groupAccounts(visible, d.balances)
    const archivedCount = all.filter(function (a) { return a.archived }).length

    this.setData({
      assetList: groups.asset,
      liabilityList: groups.liability,
      assetsText: money.formatCents(d.netWorth.assets),
      liabilitiesText: money.formatCents(d.netWorth.liabilities),
      netText: money.formatCents(d.netWorth.net),
      archivedCount: archivedCount,
      today: d.today
    })
    // 表单要用：账户原始对象和余额，交给 transaction-form 之外的入口时用得上
    this._accounts = all
  },

  onToggleShowArchived: function () {
    this.setData({ showArchived: !this.data.showArchived })
    this.refresh()
  },

  // ---------- 表单 ----------

  onAdd: function () {
    this.setData({
      showForm: true,
      isEdit: false,
      editId: '',
      fName: '',
      fType: 'asset',
      fKind: 'cash',
      fOpening: '',
      fOpeningDate: this.data.today || date.todayStr(),
      fNote: '',
      fArchived: false,
      hintText: '',
      typeOptions: [
        { id: 'asset', label: '资产', active: true },
        { id: 'liability', label: '负债', active: false }
      ],
      kindOptions: kindOptionsFor('asset', 'cash'),
      openingLabel: '现在有多少钱'
    })
  },

  onEdit: function (e) {
    const id = (e.detail && e.detail.id) || e.currentTarget.dataset.id
    const acc = this.findAccount(id)
    if (!acc) return
    this.setData({
      showForm: true,
      isEdit: true,
      editId: acc.id,
      fName: acc.name,
      fType: acc.type,
      fKind: acc.kind || (acc.type === 'asset' ? 'cash' : 'credit'),
      // ⚠️ 编辑时这一栏显示的是**现在的余额**，不是期初余额。
      // 用户只知道"我现在有多少钱"；期初余额是程序反推出来的中间量（见 ops.setCurrentBalance）。
      // 显示期初余额的话，用户会以为自己在改一个历史数字，而实际上他想改的是"现在有多少"。
      fOpening: this.currentBalanceText(acc),
      fOpeningDate: acc.openingDate || date.todayStr(),
      fNote: acc.note || '',
      fArchived: !!acc.archived,
      hintText: '',
      typeOptions: [
        { id: 'asset', label: '资产', active: acc.type === 'asset' },
        { id: 'liability', label: '负债', active: acc.type === 'liability' }
      ],
      kindOptions: kindOptionsFor(acc.type, acc.kind),
      openingLabel: acc.type === 'liability' ? '现在欠多少' : '现在有多少钱'
    })
  },

  // 账户此刻的余额（元字符串），给编辑表单预填用。
  //
  // ⚠️ 出错时返回**空字符串**，绝不返回期初余额：空 = "不改余额"（提交时用程序
  // 自己算出来的那个数兜底，见 onEdit/onSubmit），而期初余额是另一个量 ——
  // 拿它冒充"现在的余额"显示，用户点一下保存就把余额真写成期初余额了。
  // （这里被 try/catch 吞过一次 ReferenceError（store 没 require），
  //  表现是"数字悄悄不对"，控制台不报 —— 所以兜底值必须是安全的那个，而且得留痕。）
  currentBalanceText: function (acc) {
    try {
      const txs = store.getLiveTransactions()
      const scalar = stats.scalarOf(acc, txs, this.data.today || date.todayStr())
      return money.toPlainYuan(scalar)
    } catch (e) {
      console.error('[accounts] 算不出"现在的余额"，这一栏留空（不影响其它字段）', e)
      return ''
    }
  },

  findAccount: function (id) {
    const list = this._accounts || []
    for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i]
    return null
  },

  onCloseForm: function () {
    this.setData({ showForm: false, hintText: '' })
  },

  onNoop: function () {},

  onName: function (e) {
    this.setData({ fName: e.detail.value })
  },

  onOpening: function (e) {
    this.setData({ fOpening: e.detail.value })
  },

  onNote: function (e) {
    this.setData({ fNote: e.detail.value })
  },

  // 类型只在新建时能选。改类型的后果见 ops.IMMUTABLE_ACCOUNT_FIELDS 的说明：
  // 它会让过去每一笔账的记账方向反过来。
  onType: function (e) {
    if (this.data.isEdit) return
    const id = e.currentTarget.dataset.id
    const opts = this.data.typeOptions.map(function (o) {
      return { id: o.id, label: o.label, active: o.id === id }
    })
    const kinds = accounting.kindsOfType(id)
    this.setData({
      fType: id,
      typeOptions: opts,
      fKind: kinds.length ? kinds[0].id : '',
      kindOptions: kindOptionsFor(id, kinds.length ? kinds[0].id : ''),
      // 新建也统一叫"现在有多少/欠多少"：新建的账户还没有任何交易，
      // 期初余额恰好等于现在的余额 —— 但用户不需要知道"期初"这个词。
      openingLabel: id === 'liability' ? '现在欠多少' : '现在有多少钱'
    })
  },

  onKind: function (e) {
    const id = e.currentTarget.dataset.id
    this.setData({ fKind: id, kindOptions: kindOptionsFor(this.data.fType, id) })
  },

  onToggleArchived: function () {
    this.setData({ fArchived: !this.data.fArchived })
  },

  onSubmit: function () {
    const d = this.data
    // ⚠️ 空串的含义是"这只改资料，别动余额"，**不是 0** ——
    // 早先这里把空串当 0（`fOpening === '' ? '0'`），于是编辑时把这一栏清掉再保存
    // 就等于把余额清零；预填万一失败（比如算不出余额），用户随手一存也会清零。
    // 新建时空串才是 0：新账户本来一分钱没有。
    const blank = String(d.fOpening == null ? '' : d.fOpening).trim() === ''
    const opening = blank ? 0 : money.balanceCentsOf(d.fOpening)
    if (opening === null) {
      this.setData({ hintText: '这一栏（' + (d.openingLabel || '余额') + '）填得不对，可以填 0' })
      return
    }
    const patch = {
      name: d.fName,
      kind: d.fKind,
      openingBalance: opening,
      openingDate: d.fOpeningDate,
      note: d.fNote,
      archived: d.fArchived
    }

    let r
    if (d.isEdit) {
      // 资料先改（名字/种类/备注/停用）
      r = ops.updateAccount(d.editId, {
        name: patch.name, kind: patch.kind, note: patch.note, archived: patch.archived
      })
      if (r.ok && !blank) {
        // 再把"现在的余额"设成用户填的数 —— 期初余额和期初日期由 ops 自己反推。
        // 这是**唯一**能改余额的入口：用户只知道现在有多少，另外两个是中间量。
        r = ops.setCurrentBalance(d.editId, opening)
      }
    } else {
      // 新建的账户还没有任何交易，"现在有多少"就是期初余额 ✓
      patch.type = d.fType
      r = ops.addAccount(patch)
    }

    if (!r.ok) {
      this.setData({ hintText: r.message || '没能保存' })
      return
    }
    this.setData({ showForm: false, hintText: '' })
    this.refresh()
    wx.showToast({ title: d.isEdit ? '已保存' : '账户建好了', icon: 'none', duration: 1200 })
  },

  // ---------- 长按菜单 ----------

  onLongPress: function (e) {
    const id = (e.detail && e.detail.id) || e.currentTarget.dataset.id
    const acc = this.findAccount(id)
    if (!acc) return
    const that = this
    const items = ['编辑', acc.archived ? '重新启用' : '停用']
    wx.showActionSheet({
      itemList: items,
      success: function (res) {
        if (res.tapIndex === 0) {
          that.onEdit({ currentTarget: { dataset: { id: id } } })
        } else if (res.tapIndex === 1) {
          that.toggleArchive(acc)
        }
      }
    })
  },

  toggleArchive: function (acc) {
    const next = !acc.archived
    const r = ops.archiveAccount(acc.id, next)
    if (!r.ok) {
      wx.showModal({ title: '没能改', content: r.message || '', showCancel: false })
      return
    }
    this.refresh()
    wx.showToast({
      title: next ? '已停用（历史账不受影响）' : '已启用',
      icon: 'none',
      duration: 1600
    })
  }
})
