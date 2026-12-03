// pages/monthly —— 统计
// 月 / 季 / 年三种粒度、收支结余、期末净资产、**资产与负债**、分类构成。
//
// 【资产为什么在这一页而不在首页】首页是记账时最常打开的一屏，
// 而记账经常是在别人面前做的（点单、排队、跟朋友吃饭）。
// "净资产 17,830" 这种东西不该随手一划就被人看见。
// 统计页是**专门来看数字的**，谁点进来谁就是在看账 —— 那里才是它该待的地方。
//
// 【这一页最要紧的一句话】"净资产变化"**不等于**"结余"。
// 差额来自两处：当期生效的**期初余额**（新账户的期初日落在期间内）和**对账调整**。
// 两者都不是收支，所以结余里看不见，但净资产确实变了。
// 用户看到两个数对不上会以为账错了 —— 所以下面专门有一行把这笔差额解释清楚。
// 这行字的依据是 stats.js 文件头那两条恒等式，不是估的。

const money = require('../../utils/money.js')
const date = require('../../utils/date.js')
const stats = require('../../utils/stats.js')
const pagedata = require('../../utils/pagedata.js')
const theme = require('../../utils/theme.js')

const GRANULARITIES = [
  { id: 'month', label: '月' },
  { id: 'quarter', label: '季' },
  { id: 'year', label: '年' }
]

function signedText(cents) {
  const s = cents > 0 ? '+' : (cents < 0 ? '-' : '')
  return s + money.formatCents(Math.abs(cents))
}

// 某个粒度下、锚点月份所属区间的月份列表
function monthsOf(granularity, ym) {
  if (granularity === 'quarter') return stats.quarterMonths(ym)
  if (granularity === 'year') return stats.yearMonths(ym)
  return [ym]
}

// 区间标题：2026年10月 / 2026年第3季度 / 2026年
function periodLabel(granularity, ym) {
  if (!ym) return ''
  if (granularity === 'year') return ym.slice(0, 4) + '年'
  if (granularity === 'quarter') {
    const m = Number(ym.slice(5, 7))
    return ym.slice(0, 4) + '年第' + (Math.floor((m - 1) / 3) + 1) + '季度'
  }
  return date.displayMonth(ym)
}

// 区间里都有哪几个月（季度/年度才显示，让用户知道算的是哪几段）
function monthsText(granularity, months) {
  if (granularity === 'month' || !months.length) return ''
  // 一年 12 个月全列出来太长了，中间用 ~ 省掉
  if (months.length > 4) {
    return date.shortMonth(months[0]) + ' ~ ' + date.shortMonth(months[months.length - 1])
  }
  return months.map(function (ym) { return date.shortMonth(ym) }).join(' · ')
}

Page({
  data: {
    themeClass: '',
    isDark: false,

    // 粒度
    granularity: 'month',
    granOptions: [],

    ym: '',
    periodLabel: '',
    monthsText: '',
    isCurrentPeriod: false,

    // 收支
    incomeText: '0.00',
    expenseText: '0.00',
    refundText: '',
    balanceText: '0.00',
    balanceCls: 'amt-none',

    // 资产（从首页挪过来的）
    assetsText: '0.00',
    liabilitiesText: '0.00',
    netWorthEndText: '0.00',
    netWorthEndLabel: '净资产',
    netWorthChangeText: '0.00',
    changeCls: 'amt-none',

    // 净资产变化和结余对不上时的那句解释
    gapNote: '',

    categories: [],
    count: 0,
    hasData: false
  },

  onLoad: function () {
    this.setData({ ym: date.monthOf(date.todayStr()) })
  },

  onShow: function () {
    theme.apply(this)
    this.refresh()
  },

  refresh: function () {
    const d = pagedata.load({})
    const todayYm = date.monthOf(d.today)
    const ym = this.data.ym || todayYm
    const g = this.data.granularity || 'month'

    const months = monthsOf(g, ym)
    // 当前月/季度/年度都截到今天。整月的月底快照会把未来开户日的期初余额
    // 算进「现在」，也会让本期结余和资产范围不一致。
    const isCurrentPeriod = months.indexOf(todayYm) >= 0
    const rangeOpts = isCurrentPeriod ? { asOf: d.today } : null
    const ps = stats.periodStats(d.accounts, d.txs, months, rangeOpts) || stats.monthStats(d.accounts, d.txs, ym, rangeOpts)
    const shownMonths = ps.months || months
    const rangeText = monthsText(g, shownMonths)
    const raw = stats.categoryBreakdownRange(d.accounts, d.txs, shownMonths, rangeOpts)

    let catTotal = 0
    for (let i = 0; i < raw.length; i++) catTotal += raw[i].amount
    const categories = raw.map(function (c) {
      const pct = catTotal > 0 ? Math.round(c.amount * 100 / catTotal) : 0
      return {
        name: c.category || '未分类',
        amountText: money.formatCents(c.amount),
        count: c.count,
        pct: pct,
        pctText: pct + '%'
      }
    })

    // 能不能往后翻：**区间里含当月**就是当前期间。
    // 未来的账不存在，所以到了当前期间"下月/下季/下年"就该禁用。
    // 一句话就够 —— 别写成好几个条件或起来，那种写法迟早会有一条是错的。
    this.setData({
      granOptions: GRANULARITIES.map(function (x) {
        return { id: x.id, label: x.label, active: x.id === g }
      }),
      ym: ym,
      periodLabel: periodLabel(g, ym),
      monthsText: isCurrentPeriod && g !== 'month'
        ? (rangeText ? rangeText + ' · 截至今天' : '截至今天')
        : rangeText,
      isCurrentPeriod: !!isCurrentPeriod,

      incomeText: money.formatCents(ps.income),
      // 支出行展示退款前的支出总额；退款单独显示为减项，避免同一笔退款既
      // 已冲减支出、又在界面上重复扣一次的错觉。结余仍按净支出计算。
      expenseText: money.formatCents(ps.expenseGross),
      refundText: ps.refund ? money.formatCents(ps.refund) : '',
      balanceText: money.formatCents(ps.balance),
      balanceCls: ps.balance > 0 ? 'amt-in' : (ps.balance < 0 ? 'amt-out' : 'amt-none'),

      assetsText: money.formatCents(ps.assetsEnd),
      liabilitiesText: money.formatCents(ps.liabilitiesEnd),
      netWorthEndText: money.formatCents(ps.netWorthEnd),
      // 净资产是**所选期间最后一天**的数，不是一个恒定值 ——
      // 翻到 8 月就是 8/31 那天的，翻到当月才等于账户页现在那个数。
      // 标签必须把这件事说出来，否则用户一定拿它去跟今天的余额之和比，
      // 然后以为是程序算错了（2026-10-12 用户就这么问的）。
      netWorthEndLabel: isCurrentPeriod
        ? '净资产（现在）'
        : (g === 'year' ? '年末净资产' : (g === 'quarter' ? '季末净资产' : '月末净资产')),
      netWorthChangeText: signedText(ps.netWorthChange),
      changeCls: ps.netWorthChange > 0 ? 'amt-in' : (ps.netWorthChange < 0 ? 'amt-out' : 'amt-none'),

      gapNote: this.buildGapNote(ps),
      categories: categories,
      count: ps.count,
      hasData: ps.count > 0
    })
  },

  // 净资产变化 − 结余 = 期间内调整 + 期间内生效的期初余额。
  // 差额为 0 时不显示这一行 —— 平时它确实就是 0，天天挂着一句"没有差额"是噪音。
  buildGapNote: function (ps) {
    const gap = ps.gapFromBalance || 0
    if (gap === 0) return ''
    const parts = []
    if (ps.adjustDelta) parts.push('对账调整 ' + signedText(ps.adjustDelta))
    if (ps.openingImpact) parts.push('新账户期初 ' + signedText(ps.openingImpact))
    if (!parts.length) return ''
    return '这段时间的净资产比结余' + (gap > 0 ? '多' : '少') + ' ' +
      money.formatCents(Math.abs(gap)) + ' 元（' + parts.join('、') + '）'
  },

  // ---------- 粒度与翻页 ----------

  onGranularity: function (e) {
    const g = e.currentTarget.dataset.id
    if (!g || g === this.data.granularity) return
    this.setData({ granularity: g })
    this.refresh()
  },

  onPrev: function () {
    const step = this.data.granularity === 'quarter' ? -3 : (this.data.granularity === 'year' ? -12 : -1)
    const ym = date.addMonths(this.data.ym, step)
    if (!ym) return
    this.setData({ ym: ym })
    this.refresh()
  },

  onNext: function () {
    if (this.data.isCurrentPeriod) return       // 未来的期间没有账，不给翻
    const step = this.data.granularity === 'quarter' ? 3 : (this.data.granularity === 'year' ? 12 : 1)
    const ym = date.addMonths(this.data.ym, step)
    if (!ym) return
    this.setData({ ym: ym })
    this.refresh()
  },

  onBackToCurrent: function () {
    this.setData({ ym: date.monthOf(date.todayStr()) })
    this.refresh()
  },

  // 看这段期间的明细：把"要筛哪个月"挂在 globalData 上再跳过去。
  // ⚠️ 不用 wx.setStorageSync —— 存储的唯一出口是 store.js（见其文件头），
  // 页面直接碰存储会绕开键布局和完整性检查。这只是个一次性的跳转意图，
  // 本来也不该落盘（下次冷启动时它已经没意义了）。
  onGoList: function () {
    getApp().globalData.listJumpMonth = this.data.ym
    wx.switchTab({ url: '/pages/list/list' })
  }
})
