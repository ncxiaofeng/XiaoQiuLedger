<script setup>
/**
 * src/views/MonthlyView.vue —— 统计（对应 pages/monthly）
 * 月 / 季 / 年三种粒度、收支结余、期末净资产、**资产与负债**、分类构成。
 *
 * 【资产为什么在这一页而不在首页】首页是记账时最常打开的一屏，
 * 而记账经常是在别人面前做的（点单、排队、跟朋友吃饭）。
 * "净资产 17,830" 这种东西不该随手一划就被人看见。
 * 统计页是**专门来看数字的**，谁点进来谁就是在看账 —— 那里才是它该待的地方。
 *
 * 【这一页最要紧的一句话】"净资产变化"**不等于**"结余"。
 * 差额来自两处：当期生效的**期初余额**（新账户的期初日落在期间内）和**对账调整**。
 * 两者都不是收支，所以结余里看不见，但净资产确实变了。所以下面专门有一行
 * 把这笔差额解释清楚 —— 依据是 stats.js 文件头那两条恒等式，不是估的。
 */
import { ref, computed, onMounted } from 'vue'
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'
import { applyTheme } from '../ui/theme-store.js'

const { money, date, stats, pagedata } = engine

const GRANULARITIES = [
  { id: 'month', label: '月' },
  { id: 'quarter', label: '季' },
  { id: 'year', label: '年' }
]

const granularity = ref('month')
// onLoad 里设成当前月（pages/monthly 是 onLoad + onShow 两步，这里合到 onMounted）
const ym = ref(date.monthOf(date.todayStr()))

const granOptions = ref([])
const periodLabel = ref('')
const monthsText = ref('')
const isCurrentPeriod = ref(false)

const incomeText = ref('0.00')
const expenseText = ref('0.00')
const refundText = ref('')
const balanceText = ref('0.00')
const balanceCls = ref('amt-none')

const assetsText = ref('0.00')
const liabilitiesText = ref('0.00')
const netWorthEndText = ref('0.00')
const netWorthEndLabel = ref('净资产')
const netWorthChangeText = ref('0.00')
const changeCls = ref('amt-none')
const gapNote = ref('')

const categories = ref([])
const count = ref(0)
const hasData = ref(false)

const periodUnit = computed(function () {
  if (granularity.value === 'year') return '年'
  if (granularity.value === 'quarter') return '季'
  return '月'
})

/** 加上正负号的金额文本（+1,234.56 / -12.00 / 0.00） */
function signedText(cents) {
  const s = cents > 0 ? '+' : (cents < 0 ? '-' : '')
  return s + money.formatCents(Math.abs(cents))
}

function monthsOf(g, anchorYm) {
  if (g === 'quarter') return stats.quarterMonths(anchorYm)
  if (g === 'year') return stats.yearMonths(anchorYm)
  return [anchorYm]
}

/** 区间标题：2026年10月 / 2026年第3季度 / 2026年 */
function labelOf(g, anchorYm) {
  if (!anchorYm) return ''
  if (g === 'year') return anchorYm.slice(0, 4) + '年'
  if (g === 'quarter') {
    const m = Number(anchorYm.slice(5, 7))
    return anchorYm.slice(0, 4) + '年第' + (Math.floor((m - 1) / 3) + 1) + '季度'
  }
  return date.displayMonth(anchorYm)
}

/** 区间里都有哪几个月（季度/年度才显示，让用户知道算的是哪几段） */
function monthsTextOf(g, months) {
  if (g === 'month' || !months.length) return ''
  // 一年 12 个月全列出来太长了，中间用 ~ 省掉
  if (months.length > 4) {
    return date.shortMonth(months[0]) + ' ~ ' + date.shortMonth(months[months.length - 1])
  }
  return months.map(function (m) { return date.shortMonth(m) }).join(' · ')
}

/**
 * 净资产变化 − 结余 = 期间内调整 + 期间内生效的期初余额。
 * 差额为 0 时不显示这一行 —— 平时它确实就是 0，天天挂着一句"没有差额"是噪音。
 */
function buildGapNote(ps) {
  const gap = ps.gapFromBalance || 0
  if (gap === 0) return ''
  const parts = []
  if (ps.adjustDelta) parts.push('对账调整 ' + signedText(ps.adjustDelta))
  if (ps.openingImpact) parts.push('新账户期初 ' + signedText(ps.openingImpact))
  if (!parts.length) return ''
  return '这段时间的净资产比结余' + (gap > 0 ? '多' : '少') + ' ' +
    money.formatCents(Math.abs(gap)) + ' 元（' + parts.join('、') + '）'
}

function refresh() {
  applyTheme()
  const d = pagedata.load({})
  const todayYm = date.monthOf(d.today)
  const anchorYm = ym.value || todayYm
  const g = granularity.value || 'month'

  const months = monthsOf(g, anchorYm)
  // 当前月/季度/年度都截到今天。整月的月底快照会把未来开户日的期初余额
  // 算进「现在」，也会让本期结余和资产范围不一致。
  const current = months.indexOf(todayYm) >= 0
  const rangeOpts = current ? { asOf: d.today } : null
  const ps = stats.periodStats(d.accounts, d.txs, months, rangeOpts) ||
    stats.monthStats(d.accounts, d.txs, anchorYm, rangeOpts)
  const shownMonths = ps.months || months
  const rangeText = monthsTextOf(g, shownMonths)
  const raw = stats.categoryBreakdownRange(d.accounts, d.txs, shownMonths, rangeOpts)

  let catTotal = 0
  for (let i = 0; i < raw.length; i++) catTotal += raw[i].amount

  granOptions.value = GRANULARITIES.map(function (x) {
    return { id: x.id, label: x.label, active: x.id === g }
  })
  periodLabel.value = labelOf(g, anchorYm)
  monthsText.value = current && g !== 'month'
    ? (rangeText ? rangeText + ' · 截至今天' : '截至今天')
    : rangeText
  isCurrentPeriod.value = !!current

  incomeText.value = money.formatCents(ps.income)
  // 支出行展示退款前的支出总额；退款单独显示为减项，避免同一笔退款既
  // 已冲减支出、又在界面上重复扣一次的错觉。结余仍按净支出计算。
  expenseText.value = money.formatCents(ps.expenseGross)
  refundText.value = ps.refund ? money.formatCents(ps.refund) : ''
  balanceText.value = money.formatCents(ps.balance)
  balanceCls.value = ps.balance > 0 ? 'amt-in' : (ps.balance < 0 ? 'amt-out' : 'amt-none')

  assetsText.value = money.formatCents(ps.assetsEnd)
  liabilitiesText.value = money.formatCents(ps.liabilitiesEnd)
  netWorthEndText.value = money.formatCents(ps.netWorthEnd)
  // 净资产是**所选期间最后一天**的数，不是一个恒定值 ——
  // 翻到 8 月就是 8/31 那天的，翻到当月才等于账户页现在那个数。
  // 标签必须把这件事说出来，否则用户一定拿它去跟今天的余额之和比，
  // 然后以为是程序算错了（2026-10-12 用户就这么问的）。
  netWorthEndLabel.value = current
    ? '净资产（现在）'
    : (g === 'year' ? '年末净资产' : (g === 'quarter' ? '季末净资产' : '月末净资产'))
  netWorthChangeText.value = signedText(ps.netWorthChange)
  changeCls.value = ps.netWorthChange > 0 ? 'amt-in' : (ps.netWorthChange < 0 ? 'amt-out' : 'amt-none')
  gapNote.value = buildGapNote(ps)

  categories.value = raw.map(function (c) {
    const pct = catTotal > 0 ? Math.round(c.amount * 100 / catTotal) : 0
    return {
      name: c.category || '未分类',
      amountText: money.formatCents(c.amount),
      count: c.count,
      pct: pct,
      pctText: pct + '%'
    }
  })
  count.value = ps.count
  hasData.value = ps.count > 0
}

// ---------- 粒度与翻页 ----------

function onGranularity(id) {
  if (!id || id === granularity.value) return
  granularity.value = id
  refresh()
}

function onPrev() {
  const step = granularity.value === 'quarter' ? -3 : (granularity.value === 'year' ? -12 : -1)
  const next = date.addMonths(ym.value, step)
  if (!next) return
  ym.value = next
  refresh()
}

function onNext() {
  // 未来的期间没有账，不给翻
  if (isCurrentPeriod.value) return
  const step = granularity.value === 'quarter' ? 3 : (granularity.value === 'year' ? 12 : 1)
  const next = date.addMonths(ym.value, step)
  if (!next) return
  ym.value = next
  refresh()
}

function onBackToCurrent() {
  ym.value = date.monthOf(date.todayStr())
  refresh()
}

/**
 * 看这段期间的明细：把"要筛哪个月"挂在 globalData 上再跳过去。
 * ⚠️ 不用存储 —— 存储的唯一出口是 store.js（见其文件头），页面直接碰存储
 * 会绕开键布局和完整性检查。这只是个一次性的跳转意图，本来也不该落盘。
 */
function onGoList() {
  const app = wallet.getApp()
  if (app && app.globalData) app.globalData.listJumpMonth = ym.value
  wallet.wx.switchTab({ url: '/pages/list/list' })
}

onMounted(refresh)

defineExpose({ refresh })
</script>

<template>
  <div class="page">

    <!-- ========== 粒度：月 / 季 / 年 ========== -->
    <div class="gran-bar">
      <button
        v-for="g in granOptions"
        :key="g.id"
        type="button"
        class="gran-item"
        :class="{ 'gran-on': g.active }"
        @click="onGranularity(g.id)"
      >{{ g.label }}</button>
    </div>

    <!-- ========== 期间切换 ========== -->
    <div class="month-bar">
      <button type="button" class="month-btn" @click="onPrev">‹ 上一{{ periodUnit }}</button>
      <button type="button" class="month-label" @click="onBackToCurrent">{{ periodLabel }}</button>
      <button
        type="button"
        class="month-btn"
        :class="{ 'month-btn-off': isCurrentPeriod }"
        :disabled="isCurrentPeriod"
        @click="onNext"
      >下一{{ periodUnit }}</button>
    </div>
    <div v-if="monthsText" class="months-text tiny">含 {{ monthsText }}</div>

    <!-- ========== 收支结余 ========== -->
    <div class="card">
      <div class="row">
        <span class="row-label">收入</span>
        <span class="row-value amount amt-in">{{ incomeText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row">
        <span class="row-label">支出</span>
        <span class="row-value amount amt-out">{{ expenseText }}</span>
      </div>
      <div v-if="refundText" class="row">
        <span class="row-label tiny">其中退款冲减</span>
        <span class="row-value tiny amount amt-in">-{{ refundText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row balance-row">
        <span class="row-label strong">收支结余</span>
        <span class="row-value amount strong" :class="balanceCls">{{ balanceText }}</span>
      </div>
      <!-- ⚠️ 「结余」这个词在中文里太容易被读成"我剩下的钱"了（= 余额）。
           它其实是**这一期的收支流水**：收入 − 支出总额 + 退款冲减。
           用户拿它跟自己填的账户余额之和去比，必然对不上，然后以为是程序算错了。
           所以这里把"它不是余额"直接写出来，并把余额该去哪儿看指出来。 -->
      <div class="tiny mt">
        收支结余 = 收入 − 支出总额 + 退款冲减，是<strong>流水</strong>不是余额。
        账户余额（你填的那个"现在有多少钱"）在账户页。
      </div>
    </div>

    <!-- ========== 资产（从首页挪过来的：记账时不该被别人看见） ========== -->
    <div class="card">
      <div class="card-title">资产</div>
      <div class="row">
        <span class="row-label">总资产</span>
        <span class="row-value amount">{{ assetsText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row">
        <span class="row-label">总负债</span>
        <span class="row-value amount">{{ liabilitiesText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row">
        <!-- 「净资产」这几个字配上翻页箭头，很容易被读成"现在"。
             它其实是**所选期间最后一天**的净资产（翻到 8 月就是 8/31 那天）。
             标签写清是哪一天，用户才不会拿它跟今天账户页的数去对。 -->
        <span class="row-label strong">{{ netWorthEndLabel }}</span>
        <span class="row-value amount strong">{{ netWorthEndText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row">
        <span class="row-label">这{{ periodUnit === '年' ? '一年' : (periodUnit === '季' ? '一季' : '个月') }}的变化</span>
        <span class="row-value amount" :class="changeCls">{{ netWorthChangeText }}</span>
      </div>
      <div v-if="gapNote" class="gap-note tiny">{{ gapNote }}</div>
    </div>

    <!-- ========== 分类构成 ========== -->
    <div class="card">
      <div class="card-title">支出构成</div>

      <template v-if="categories.length">
        <div v-for="c in categories" :key="c.name" class="cat-row">
          <div class="cat-head">
            <span class="body">{{ c.name }}</span>
            <span class="body amount">{{ c.amountText }}</span>
          </div>
          <div class="cat-bar">
            <div class="cat-bar-fill" :style="{ width: c.pct + '%' }"></div>
          </div>
          <div class="tiny">{{ c.count }} 笔 · {{ c.pctText }}</div>
        </div>
      </template>

      <div v-else-if="hasData" class="tiny">这段时间没有计入支出的账</div>
      <div v-else class="empty">
        <div class="empty-title">这段时间没有账</div>
        <div>换个粒度或翻到别的期间看看</div>
      </div>
    </div>

    <div class="card">
      <div class="row">
        <span class="row-label">笔数</span>
        <span class="row-value">{{ count }}</span>
      </div>
      <button type="button" class="btn btn-ghost btn-block go-list" @click="onGoList">看这个月的明细</button>
    </div>

  </div>
</template>

<style scoped>
/* 只写统计页独有的排版 */

/* 粒度切换：三段等宽的胶囊，选中的那段反白 */
.gran-bar {
  display: flex;
  padding: 4px;
  margin-bottom: var(--gap);
  border-radius: 9px;
  background: var(--c-fill);
}

.gran-item {
  flex: 1;
  text-align: center;
  padding: 7px 0;
  border: none;
  border-radius: 7px;
  font-size: 14px;
  color: var(--c-text-2);
  background: transparent;
  cursor: pointer;
}

.gran-on {
  background: var(--c-card);
  color: var(--c-primary-deep);
  font-weight: 600;
  box-shadow: var(--shadow);
}

.months-text {
  text-align: center;
  margin: -6px 0 var(--gap);
}

.month-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--gap);
}

.month-btn {
  padding: 8px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--c-fill);
  color: var(--c-text-2);
  font-size: 14px;
  cursor: pointer;
}

/* 已经是当前期间了，"下一期"就没有意义 —— 视觉上要看得出来，否则用户会一直点 */
.month-btn-off {
  opacity: .4;
  cursor: default;
}

.month-label {
  font-size: 17px;
  font-weight: 600;
  color: var(--c-text);
  border: none;
  background: transparent;
  cursor: pointer;
}

.gap-note {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--c-warn-soft);
  color: var(--c-warn-deep);
  line-height: 1.5;
}

.cat-row {
  margin-bottom: 14px;
}
.cat-row:last-child { margin-bottom: 0; }

.cat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 5px;
}

.cat-bar {
  height: 7px;
  border-radius: 999px;
  background: var(--c-track);
  overflow: hidden;
  margin-bottom: 4px;
}

.cat-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--c-primary);
  transition: width .2s ease;
}

.go-list {
  margin-top: 10px;
}

.balance-row {
  min-height: 38px;
  margin-top: 2px;
  padding: 6px 9px;
  border-radius: var(--radius-sm);
  background: var(--c-primary-soft);
}

.balance-row .row-label {
  color: var(--c-primary-deep);
}
</style>
