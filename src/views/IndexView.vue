<script setup>
/**
 * src/views/IndexView.vue —— 首页（对应 pages/index）
 *
 * 【这一页要回答的问题】"这个月花超了没有"。
 * ⚠️ 首页**刻意不显示资产/净资产** —— 记账经常是在别人面前做的
 * （点单、排队、跟朋友吃饭），净资产不该随手一划就被看见。
 * 它现在在统计页（那一页是专门来看数字的）—— 这条纪律来自 pages/index/index.js
 * 的注释，界面迁移时必须原样保持。
 *
 * 【数从哪来】全部走 utils/pagedata.withBalances()（页面取数的唯一入口），
 * 再交给 stats.monthStats / txview.decorate。这一层不做任何计算。
 */
import { ref, onMounted } from 'vue'
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'
import TransactionItem from '../components/TransactionItem.vue'
import TransactionForm from '../components/TransactionForm.vue'
import { applyTheme } from '../ui/theme-store.js'
import { showModal, showToast } from '../ui/dialogs.js'

const { money, date, txview, stats, pagedata, ops, sync } = engine

// 最近几笔显示多少条。太多了首页会变成第二个明细页。
const RECENT_LIMIT = 5

const monthLabel = ref('')
const monthIncomeText = ref('0.00')
const monthExpenseText = ref('0.00')
const monthRefundText = ref('')
const monthBalanceText = ref('0.00')
const monthBalanceCls = ref('amt-none')

const recent = ref([])
const hasAccounts = ref(false)
// 全部账户数（含已停用）—— "0 个活跃但不为 0 总数"说明账户都被停用了，
// 首页要提示"去重新启用"，否则用户看到的是"还没有账户"、去建又提示重名。
const totalAccounts = ref(0)
const syncBarText = ref('')
const bootProblems = ref([])
const pendingImport = ref(null)

// 表单
const formShow = ref(false)
const editTx = ref(null)
const editId = ref('')
const accounts = ref([])
const balances = ref({})
const categories = ref([])
const settings = ref({})
const today = ref('')

// 原始交易：点最近一笔进编辑时要拿**整个对象**交给表单，
// 而装饰过的视图对象里只有显示用的字符串
let lastTxs = []

function balancesMap(bal) {
  const out = {}
  Object.keys(bal || {}).forEach(function (id) { out[id] = bal[id].scalar })
  return out
}

/** 同步状态条上的那句话。返回空字符串表示没什么要说的 */
function buildSyncBar() {
  try {
    const st = sync.status()
    // 没配网盘就不打扰
    if (st.state === 'no-credentials') return ''
    if (st.lastError) return '上次同步没成功：' + st.lastError.slice(0, 40)
    if (st.state === 'dirty') return '有改动还没备份到云端'
    return ''
  } catch (e) {
    return ''
  }
}

/**
 * 读齐这一页要的一切并**一次**写进响应式状态。
 * 分开写会让页面闪一下（先画出结余再画出明细），首页每次切回来都要重算，闪一下很显眼。
 */
function refresh() {
  applyTheme()
  const d = pagedata.withBalances()
  const ym = date.monthOf(d.today)
  const ms = stats.monthStats(d.accounts, d.txs, ym, { asOf: d.today })

  const sorted = d.txs.slice().sort(ops.compareTxDesc)
  const list = []
  for (let i = 0; i < sorted.length && list.length < RECENT_LIMIT; i++) {
    list.push(txview.decorate(sorted[i], d.accountById, d.today))
  }
  lastTxs = sorted

  const app = wallet.getApp()
  const active = d.accounts.filter(function (a) { return !a.archived })

  monthLabel.value = date.displayMonth(ym)
  monthIncomeText.value = money.formatCents(ms.income)
  monthExpenseText.value = money.formatCents(ms.expenseGross)
  monthRefundText.value = ms.refund ? money.formatCents(ms.refund) : ''
  monthBalanceText.value = money.formatCents(ms.balance)
  monthBalanceCls.value = ms.balance > 0 ? 'amt-in' : (ms.balance < 0 ? 'amt-out' : 'amt-none')
  syncBarText.value = buildSyncBar()
  recent.value = list
  hasAccounts.value = active.length > 0
  totalAccounts.value = d.accounts.length
  bootProblems.value = (app && app.globalData.bootProblems) || []
  pendingImport.value = (app && app.globalData.pendingImport) || null
  accounts.value = d.accounts
  balances.value = balancesMap(d.balances)
  categories.value = d.categories
  settings.value = d.settings
  today.value = d.today
}

function goSettings() {
  wallet.wx.switchTab({ url: '/pages/settings/settings' })
}

function goAccounts() {
  wallet.wx.navigateTo({ url: '/pages/accounts/accounts' })
}

function goList() {
  wallet.wx.switchTab({ url: '/pages/list/list' })
}

// ---------- 记账 ----------

function onAdd() {
  if (!hasAccounts.value) {
    showModal({
      title: '先建一个账户',
      content: '记账要先有钱包或银行卡。要现在去建一个吗？',
      confirmText: '去建账户',
      success: function (res) {
        if (res.confirm) wallet.wx.navigateTo({ url: '/pages/accounts/accounts' })
      }
    })
    return
  }
  formShow.value = true
  editTx.value = null
  editId.value = ''
}

function onFormClose() {
  formShow.value = false
  editTx.value = null
  editId.value = ''
}

function onFormSubmit(detail) {
  const d = detail || {}
  const input = d.input
  const id = d.editId
  const r = id
    ? ops.updateTransaction(id, input, { today: today.value })
    : ops.addTransaction(input, { today: today.value })

  if (!r.ok) {
    // 不关表单：关掉的话用户刚填的东西全没了，还得重填一遍
    showModal({ title: '没能保存', content: r.message || '这笔账没通过校验', showCancel: false })
    return
  }

  ops.rememberUsage(r.tx)
  formShow.value = false
  editTx.value = null
  editId.value = ''
  refresh()
  showToast({ title: id ? '已保存' : '记上了', duration: 1200 })
}

function findTx(id) {
  for (let i = 0; i < lastTxs.length; i++) {
    if (lastTxs[i].id === id) return lastTxs[i]
  }
  return null
}

function onRecentTap(detail) {
  const tx = findTx(detail && detail.id)
  if (!tx) return
  formShow.value = true
  editTx.value = tx
  editId.value = tx.id
}

// 首页的行也支持长按菜单：删除/复制不该只在明细页可用
function onRecentMenu(detail) {
  const tx = findTx(detail && detail.id)
  if (!tx) return
  wallet.wx.showActionSheet({
    itemList: ['编辑', '照着这笔再记一笔', '删除'],
    success: function (res) {
      if (res.tapIndex === 0) {
        formShow.value = true
        editTx.value = tx
        editId.value = tx.id
      } else if (res.tapIndex === 1) {
        // 预填同一笔但 editId 留空 → 表单会存成新的一笔，日期用今天
        formShow.value = true
        editTx.value = tx
        editId.value = ''
      } else if (res.tapIndex === 2) {
        removeTx(tx)
      }
    }
  })
}

function removeTx(tx) {
  showModal({
    title: '删除这笔？',
    content: txview.decorate(tx, {}, today.value).title + ' · 删除之后可以在明细页撤销。',
    confirmText: '删除',
    success: function (res) {
      if (!res.confirm) return
      const r = ops.deleteTransaction(tx.id, { today: today.value })
      if (!r.ok) {
        showModal({ title: '没能删除', content: r.message || '', showCancel: false })
        return
      }
      refresh()
      showToast({ title: '已删除，可在明细页撤销', duration: 1600 })
    }
  })
}

// ---------- 上次没走完的导入 ----------

function onRollbackImport() {
  showModal({
    title: '回滚上次导入',
    content: '会把上次没导入完的那一批全部删掉。你自己的账不受影响。',
    success: function (res) {
      if (!res.confirm) return
      const r = ops.rollbackPendingImport()
      wallet.getApp().recheck()
      refresh()
      showModal({
        title: r.ok ? '已处理' : '没能回滚',
        content: r.message || (r.removed ? '删掉了 ' + r.removed + ' 笔' : '已完成'),
        showCancel: false
      })
    }
  })
}

onMounted(function () {
  refresh()
  // 系统主题变化时跟着换（桥接层的 onThemeChange 已接到 prefers-color-scheme）
  try { wallet.wx.onThemeChange(function () { applyTheme() }) } catch (e) { /* 拿不到主题不影响使用 */ }
})

defineExpose({ refresh })
</script>

<template>
  <div class="page has-actionbar has-actionbar-tab">

    <!-- ========== 同步状态条：只在**有事要说**的时候出现 ==========
         配了网盘、但本地有改动没传上去，或者上次同步出了错 —— 这时才显示。
         没配网盘的用户不该天天看见一句"还没配网盘"（那是噪音，不是提醒）。 -->
    <div v-if="syncBarText" class="sync-bar" @click="goSettings">
      <span class="small">{{ syncBarText }}</span>
      <span class="sync-bar-go">去设置 ›</span>
    </div>

    <!-- ========== 启动时的问题：如实显示，不吞 ========== -->
    <div v-if="bootProblems.length" class="card alert">
      <div class="card-title">启动时出了点问题</div>
      <div v-for="(p, i) in bootProblems" :key="i" class="small">{{ p }}</div>
    </div>

    <!-- ========== 上次导入没走完 ========== -->
    <div v-if="pendingImport" class="card alert">
      <div class="card-title">上次导入没做完</div>
      <div class="small">有一批账导到一半就中断了。回滚会把那一批整批删掉，你自己的账不受影响。</div>
      <button type="button" class="btn btn-danger btn-block alert-btn" @click="onRollbackImport">回滚那一批</button>
    </div>

    <!-- ========== 本月（首页**只显示收支，不显示资产**） ========== -->
    <div class="card">
      <div class="card-head">
        <span class="card-title no-margin">{{ monthLabel }}</span>
        <span class="tiny head-link" @click="goAccounts">账户 ›</span>
      </div>
      <div class="row">
        <span class="row-label">收入</span>
        <span class="row-value amount amt-in">{{ monthIncomeText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row">
        <span class="row-label">支出</span>
        <span class="row-value amount amt-out">{{ monthExpenseText }}</span>
      </div>
      <div v-if="monthRefundText" class="row">
        <span class="row-label tiny">其中退款冲减</span>
        <span class="row-value tiny amount amt-in">-{{ monthRefundText }}</span>
      </div>
      <div class="divider"></div>
      <div class="row balance-row">
        <span class="row-label">收支结余</span>
        <span class="row-value amount" :class="monthBalanceCls">{{ monthBalanceText }}</span>
      </div>
      <!-- 支出显示退款前总额，退款另列为减项；结余是流水，不是账户余额。 -->
      <div class="tiny mt">收支结余 = 收入 − 支出 + 退款冲减，是流水，不是账户余额。</div>
    </div>

    <!-- ========== 最近 ========== -->
    <div class="card">
      <div class="card-title">最近</div>

      <template v-if="recent.length">
        <TransactionItem
          v-for="item in recent"
          :key="item.id"
          :view="item"
          :show-date="true"
          @rowtap="onRecentTap"
          @rowmenu="onRecentMenu"
        />
        <div class="more tiny" @click="goList">看全部明细 ›</div>
      </template>

      <div v-else-if="!hasAccounts" class="empty">
        <!-- ⚠️ 这里要分两种情况：真的一本账没建过（去建），
             还是账户都被停用了（去启用）。两者都显示"还没有账户"的话，
             用户会点"去建账户"，然后被"已经有一个叫…的账户了"挡住 —— 那是最费解的一种死路。 -->
        <template v-if="totalAccounts > 0">
          <div class="empty-title">账户都停用了</div>
          <div>去「账户」页把其中一个重新启用，就能继续记账</div>
          <div class="empty-btn-wrap">
            <button type="button" class="btn btn-primary" @click="goAccounts">去账户页</button>
          </div>
        </template>
        <template v-else>
          <div class="empty-title">还没有账户</div>
          <div>先建一个钱包或银行卡，就能开始记账了</div>
          <div class="empty-btn-wrap">
            <button type="button" class="btn btn-primary" @click="goAccounts">去建账户</button>
          </div>
        </template>
      </div>

      <div v-else class="empty">
        <div class="empty-title">这个月还没有账</div>
        <div>点下面的「记一笔」开始</div>
      </div>
    </div>

    <!-- ========== 记一笔（固定在底部，拇指够得到） ========== -->
    <div class="actionbar actionbar-tab">
      <button type="button" class="btn btn-primary btn-block" @click="onAdd">记一笔</button>
    </div>

    <TransactionForm
      :show="formShow"
      :accounts="accounts"
      :balances="balances"
      :categories="categories"
      :settings="settings"
      :today="today"
      :edit-tx="editTx"
      :edit-id="editId"
      @submit="onFormSubmit"
      @close="onFormClose"
    />
  </div>
</template>

<style scoped>
/* 只写首页独有的排版 */

/* 卡片标题行：左边标题、右边一个小链接 */
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.head-link {
  color: var(--c-primary-deep);
  padding: 4px 7px 4px 10px;
  border-radius: 999px;
  background: var(--c-primary-soft);
  cursor: pointer;
}

/* 同步状态条：一条细的提醒，不是卡片 —— 它不该抢走主内容的注意力 */
.sync-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  margin-bottom: var(--gap);
  border-radius: var(--radius-sm);
  background: var(--c-warn-soft);
  color: var(--c-warn-deep);
  cursor: pointer;
}

.sync-bar-go {
  font-size: 13px;
  color: var(--c-primary-deep);
  padding-left: 10px;
  flex-shrink: 0;
}

.alert {
  border-left: 3px solid var(--c-danger);
}

.alert-btn {
  margin-top: 10px;
}

.more {
  padding-top: 12px;
  text-align: center;
  color: var(--c-primary-deep);
  font-weight: 600;
  cursor: pointer;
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
  font-weight: 600;
}

.empty-btn-wrap {
  margin-top: 16px;
  display: flex;
  justify-content: center;
}

.empty-btn-wrap .btn {
  padding: 0 24px;
}
</style>
