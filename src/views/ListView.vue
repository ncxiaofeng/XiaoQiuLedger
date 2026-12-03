<script setup>
/**
 * src/views/ListView.vue —— 明细（对应 pages/list）
 * 按日分组、四维筛选、点行进编辑、长按出菜单、删除可撤销、批量改账户。
 *
 * 【为什么删除是软删除 + 可撤销】记账时误触删除太容易了（长按菜单就挨着编辑）。
 * 真删的话用户只能靠备份找回。所以 ops.deleteTransaction 写的是**墓碑**：
 * 交易还在存储里、只是不参与任何计算，撤销就是把它翻回来。
 * 墓碑占的那点空间由设置页的「清理已删除记录」回收。
 *
 * 【批量改账户的入口为什么挂在账户筛选上】
 * "这些记录该归到另一个账户"从来不是"全部记录"，而是"这张卡上的一批"。
 * 所以筛出「旧卡」，下面才出现一行「把筛出来的 N 笔改到别的账户」。
 * 改的是**分录**（ops.moveAccountEntries），转账只搬属于这个账户的那一侧。
 */
import { ref, computed, onMounted } from 'vue'
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'
import TransactionItem from '../components/TransactionItem.vue'
import TransactionForm from '../components/TransactionForm.vue'
import { applyTheme } from '../ui/theme-store.js'
import { showModal, showToast } from '../ui/dialogs.js'

const { money, date, txview, pagedata, ops } = engine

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

// ---- 筛选 ----
const filterType = ref('all')
const filterMonth = ref('')
const filterAccountId = ref('')
const keyword = ref('')

// ---- 列表 ----
const groups = ref([])
const count = ref(0)
const sumInText = ref('0.00')
const sumOutText = ref('0.00')

// ---- 撤销条 ----
const undoLabel = ref('')

// ---- 批量改账户（筛了某个账户之后才出现）----
const accountFilterName = ref('')
const moveSheet = ref(false)
const moveNewName = ref('')
const moveNewBalance = ref('')

// ---- 表单 ----
const formShow = ref(false)
const editId = ref('')
const editTx = ref(null)
const formAccounts = ref([])
const balances = ref({})
const categories = ref([])
const settings = ref({})
const today = ref('')

let accountById = {}
let filtered = []
let kwTimer = null

const hasFilter = computed(function () {
  return (filterType.value && filterType.value !== 'all') ||
    !!filterMonth.value || !!filterAccountId.value || !!String(keyword.value || '').trim()
})

const typeFilters = computed(function () {
  return TYPE_FILTERS.map(function (f) {
    return { id: f.id, label: f.label, active: f.id === filterType.value }
  })
})

const monthChips = ref([])
const accountChips = ref([])

function balancesMap(bal) {
  const out = {}
  Object.keys(bal || {}).forEach(function (id) { out[id] = bal[id].scalar })
  return out
}

function applyFilter(txs) {
  const kw = String(keyword.value || '').trim().toLowerCase()
  const accId = filterAccountId.value
  const type = filterType.value
  const month = filterMonth.value
  const index = accountById
  return (txs || []).filter(function (t) {
    if (type && type !== 'all' && t.type !== type) return false
    if (month && date.monthOf(t.date) !== month) return false
    if (accId) {
      let hit = false
      for (let i = 0; i < t.entries.length; i++) {
        if (t.entries[i].accountId === accId) { hit = true; break }
      }
      if (!hit) return false
    }
    if (kw) {
      const name = txview.accountName(index, t.entries.length ? t.entries[0].accountId : '')
      const hay = ((t.note || '') + ' ' + (t.category || '') + ' ' + name).toLowerCase()
      if (hay.indexOf(kw) < 0) return false
    }
    return true
  })
}

/**
 * 每次刷新都重新读一遍数据。明细页的账可能被别的页面改过
 * （在首页记了一笔、在统计页跳过来），不重读就会显示旧数据。
 */
function refresh() {
  applyTheme()
  const d = pagedata.withBalances()
  accountById = d.accountById

  const list = applyFilter(d.txs)
  filtered = list

  groups.value = txview.groupByDate(list, d.accountById, d.today)
  let sumIn = 0, sumOut = 0
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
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

  count.value = list.length
  sumInText.value = money.formatCents(sumIn)
  sumOutText.value = money.formatCents(sumOut)

  const curAcc = filterAccountId.value
  const curMonth = filterMonth.value
  monthChips.value = [{ key: 'all', ym: '', label: '全部月份', active: !curMonth }].concat(
    monthList.slice(0, MAX_MONTH_CHIPS).map(function (ym) {
      return { key: ym, ym: ym, label: date.shortMonth(ym), active: ym === curMonth }
    })
  )
  accountChips.value = [{ key: 'all', id: '', name: '全部账户', active: !curAcc }].concat(
    d.accounts.map(function (a) {
      return { key: a.id, id: a.id, name: a.name, active: a.id === curAcc }
    })
  )

  let accName = ''
  if (curAcc) {
    for (let i = 0; i < d.accounts.length; i++) {
      if (d.accounts[i].id === curAcc) { accName = d.accounts[i].name; break }
    }
  }
  accountFilterName.value = accName
  formAccounts.value = d.accounts
  balances.value = balancesMap(d.balances)
  categories.value = d.categories
  settings.value = d.settings
  today.value = d.today
}

// ---------- 筛选交互 ----------

function onTypeFilter(id) {
  filterType.value = id || 'all'
  refresh()
}

function onMonthFilter(ym) {
  filterMonth.value = ym || ''
  refresh()
}

function onAccountFilter(id) {
  filterAccountId.value = id || ''
  refresh()
}

function onKeyword(evt) {
  keyword.value = evt && evt.target ? evt.target.value : ''
  // 输入框每敲一个字都重算会卡（要遍历全部交易），这里防抖一下
  if (kwTimer) clearTimeout(kwTimer)
  kwTimer = setTimeout(function () { refresh() }, 200)
}

function onClearFilter() {
  filterType.value = 'all'
  filterMonth.value = ''
  filterAccountId.value = ''
  keyword.value = ''
  refresh()
}

// ---------- 批量改账户 ----------

function onOpenMove() {
  if (!filterAccountId.value) return
  if (!filtered.length) {
    showToast({ title: '筛出来是空的，没什么可改' })
    return
  }
  moveSheet.value = true
  moveNewName.value = ''
  moveNewBalance.value = ''
}

function onCloseMove() {
  moveSheet.value = false
}

function onPickMoveTarget(acc) {
  if (!acc) return
  doMove(acc.id, acc.name, '')
}

function onCreateAndMove() {
  const name = String(moveNewName.value || '').trim()
  if (!name) { showToast({ title: '先写个名字' }); return }
  const raw = String(moveNewBalance.value || '').trim()
  let cents = 0
  if (raw) {
    cents = money.balanceCentsOf(raw)
    if (cents === null) { showToast({ title: '余额填得不对，可以留空' }); return }
  }
  const r = ops.addAccount({ name: name, type: 'asset', kind: 'cash', openingDate: today.value })
  if (!r.ok) { showModal({ title: '没能新建', content: r.message || '', showCancel: false }); return }
  moveSheet.value = false
  // 余额那一栏**可以留空**：留空 = 按搬过去的流水算出来是多少就是多少（期初余额 0），
  // 之后去账户页填"现在有多少钱"更准 —— 那也是余额唯一的入口。
  doMove(r.account.id, r.account.name, raw ? cents : null)
}

function doMove(toId, toName, balanceCents) {
  const fromId = filterAccountId.value
  const fromName = accountFilterName.value
  const ids = filtered.map(function (t) { return t.id })
  if (!ids.length) { showToast({ title: '筛出来是空的' }); return }

  showModal({
    title: '把这 ' + ids.length + ' 笔改到「' + toName + '」？',
    content: '原来记在「' + fromName + '」上的那些会改到「' + toName + '」上。\n' +
      '两个账户的余额会跟着变（钱既然是从那边出的，那边就该多/少这些）。\n' +
      '转账只会搬「' + fromName + '」这一侧，另一侧不动。',
    confirmText: '改过去',
    success: function (res) {
      if (!res.confirm) return
      const r = ops.moveAccountEntries(ids, fromId, toId, {})
      if (!r.ok) {
        showModal({ title: '没能改', content: r.message || '', showCancel: false })
        return
      }
      // 新建账户时用户说的"现在有多少钱"：搬完之后按它对齐（和导入同一条原则）
      if (balanceCents !== null && balanceCents !== undefined) {
        const s = ops.setCurrentBalance(toId, balanceCents)
        if (!s.ok) showToast({ title: '余额没能设上：' + (s.message || ''), duration: 2200 })
      }
      moveSheet.value = false
      undoLabel.value = '把 ' + r.moved + ' 笔从「' + fromName + '」改到了「' + toName + '」'
      refresh()
      const more = (r.skipped && r.skipped.length)
        ? '，' + r.skipped.length + ' 笔没改（' +
          (r.skipped[0].where ? r.skipped[0].where + '：' : '') + r.skipped[0].reason + '）'
        : ''
      showToast({ title: '改好了 ' + r.moved + ' 笔' + more, duration: more ? 3000 : 1500 })
    }
  })
}

// ---------- 行操作 ----------

function findTx(id) {
  for (let i = 0; i < filtered.length; i++) if (filtered[i].id === id) return filtered[i]
  return null
}

function onRowTap(detail) {
  const tx = findTx(detail && detail.id)
  if (!tx) return
  formShow.value = true
  editTx.value = tx
  editId.value = tx.id
}

function onRowMenu(detail) {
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
        remove(tx)
      }
    }
  })
}

function remove(tx) {
  const r = ops.deleteTransaction(tx.id, { today: today.value })
  if (!r.ok) {
    showModal({ title: '没能删除', content: r.message || '', showCancel: false })
    return
  }
  undoLabel.value = '已删除「' + txview.decorate(tx, accountById, today.value).title + '」'
  refresh()
}

function onUndo() {
  const r = ops.undo()
  if (!r.ok) {
    showToast({ title: r.message || '没有可撤销的操作' })
    return
  }
  undoLabel.value = ''
  refresh()
  showToast({ title: '已撤销', duration: 1200 })
}

function onDismissUndo() {
  undoLabel.value = ''
}

// ---------- 表单 ----------

function onAdd() {
  if (!formAccounts.value.length) {
    showToast({ title: '先去账户页建一个账户', duration: 1600 })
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
  const id = d.editId
  const r = id
    ? ops.updateTransaction(id, d.input, { today: today.value })
    : ops.addTransaction(d.input, { today: today.value })

  if (!r.ok) {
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

onMounted(function () {
  // 统计页可能刚把"要看哪个月"挂上来（见 MonthlyView 的 onGoList）。
  // 消费掉就清空 —— 它是一次性意图，不清的话用户手动清空筛选后切回来又会被它按回去。
  const app = wallet.getApp()
  const jump = app && app.globalData ? app.globalData.listJumpMonth : ''
  if (jump) {
    app.globalData.listJumpMonth = ''
    filterMonth.value = jump
    filterType.value = 'all'
    filterAccountId.value = ''
    keyword.value = ''
  }
  refresh()
})

defineExpose({ refresh })
</script>

<template>
  <div class="page has-actionbar has-actionbar-tab">

    <!-- ========== 撤销条：删除之后贴在顶部，直到用户无视它 ========== -->
    <div v-if="undoLabel" class="undo-bar">
      <span class="small">{{ undoLabel }}</span>
      <div class="undo-actions">
        <button type="button" class="undo-btn" @click="onUndo">撤销</button>
        <button type="button" class="undo-close" @click="onDismissUndo">✕</button>
      </div>
    </div>

    <!-- ========== 筛选 ========== -->
    <div class="filter">
      <div class="field">
        <input
          class="field-input keyword"
          type="search"
          :value="keyword"
          placeholder="搜索备注 / 分类 / 账户"
          @input="onKeyword"
        />
      </div>

      <div class="chip-bar">
        <button
          v-for="f in typeFilters"
          :key="f.id"
          type="button"
          class="chip option"
          :class="{ 'option-active': f.active }"
          @click="onTypeFilter(f.id)"
        >{{ f.label }}</button>
      </div>

      <div class="chip-bar">
        <button
          v-for="m in monthChips"
          :key="m.key"
          type="button"
          class="chip option"
          :class="{ 'option-active': m.active }"
          @click="onMonthFilter(m.ym)"
        >{{ m.label }}</button>
      </div>

      <div class="chip-bar">
        <button
          v-for="a in accountChips"
          :key="a.key"
          type="button"
          class="chip option"
          :class="{ 'option-active': a.active }"
          @click="onAccountFilter(a.id)"
        >{{ a.name }}</button>
      </div>

      <div class="filter-sum">
        <span class="tiny">共 {{ count }} 笔</span>
        <span class="tiny">收 {{ sumInText }} · 支 {{ sumOutText }}</span>
        <button v-if="hasFilter" type="button" class="tiny clear" @click="onClearFilter">清空筛选</button>
      </div>

      <!-- 批量改账户：筛了某个账户之后才出现 -->
      <div v-if="accountFilterName && count" class="move-bar tappable" @click="onOpenMove">
        <span class="small">把「{{ accountFilterName }}」这 {{ count }} 笔改到别的账户</span>
        <span class="tiny">›</span>
      </div>
    </div>

    <!-- ========== 列表：按日分组 ========== -->
    <template v-if="groups.length">
      <div v-for="g in groups" :key="g.date" class="card day-card">
        <div class="day-head">
          <span class="small">{{ g.dateLabel }}</span>
          <span v-if="g.showTotal" class="small amount" :class="g.totalCls">{{ g.totalText }}</span>
        </div>
        <TransactionItem
          v-for="tx in g.items"
          :key="tx.id"
          :view="tx"
          @rowtap="onRowTap"
          @rowmenu="onRowMenu"
        />
      </div>
    </template>

    <div v-else class="empty">
      <div class="empty-title">{{ hasFilter ? '没有符合条件的记录' : '还没有记录' }}</div>
      <div>{{ hasFilter ? '换个筛选条件试试' : '点下面的「记一笔」开始' }}</div>
    </div>

    <!-- ========== 批量改账户弹层 ========== -->
    <div v-if="moveSheet" class="sheet-mask" @click.self="onCloseMove">
      <div class="sheet">
        <div class="sheet-title">「{{ accountFilterName }}」这 {{ count }} 笔改到哪个账户</div>
        <div class="tiny">转账只会搬「{{ accountFilterName }}」这一侧，另一侧不动。改完两个账户的余额会跟着变。</div>

        <template v-if="formAccounts.length">
          <div class="options mt">
            <button
              v-for="acc in formAccounts"
              :key="acc.id"
              type="button"
              class="option"
              @click="onPickMoveTarget(acc)"
            >{{ acc.name }}</button>
          </div>
        </template>
        <div v-else class="tiny mt">还没有别的账户，下面直接建一个。</div>

        <div class="divider"></div>
        <div class="tiny">新建一个账户，把这些账搬进去（种类默认"现金"，之后能在账户页改）：</div>
        <div class="field">
          <input v-model="moveNewName" class="field-input move-input" type="text" placeholder="账户名，如：零钱通" />
        </div>
        <div class="field">
          <span class="field-label">现在有多少钱（可留空）</span>
          <input v-model="moveNewBalance" class="field-input" type="text" inputmode="decimal" placeholder="留空 = 按搬过去的流水算" />
        </div>
        <button type="button" class="btn btn-primary btn-block mt" @click="onCreateAndMove">
          新建「{{ moveNewName }}」并搬过去
        </button>

        <div class="sheet-actions">
          <button type="button" class="btn btn-ghost" @click="onCloseMove">取消</button>
        </div>
      </div>
    </div>

    <!-- ========== 记一笔 ========== -->
    <div class="actionbar actionbar-tab">
      <button type="button" class="btn btn-primary btn-block" @click="onAdd">记一笔</button>
    </div>

    <TransactionForm
      :show="formShow"
      :accounts="formAccounts"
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
/* 只写明细页独有的排版 */

/* 撤销条固定在顶部：删除是在列表任意位置发生的，条子如果跟着内容走，
   用户在下面删完还得滚回顶部才点得到撤销，那这个撤销等于没有。 */
.undo-bar {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  padding-top: calc(10px + env(safe-area-inset-top, 0px));
  background: var(--c-warn-soft);
  color: var(--c-warn-deep);
  box-shadow: var(--shadow);
}

.undo-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.undo-btn {
  border: none;
  background: transparent;
  color: var(--c-primary-deep);
  font-weight: 600;
  font-size: 14px;
  padding: 4px 6px;
  cursor: pointer;
}

.undo-close {
  border: none;
  background: transparent;
  color: var(--c-text-3);
  font-size: 14px;
  padding: 4px 6px;
  cursor: pointer;
}

.filter {
  margin-bottom: var(--gap);
}

.keyword {
  text-align: left;
}

.chip-bar {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  white-space: nowrap;
  margin-top: 8px;
  scrollbar-width: none;
}
.chip-bar::-webkit-scrollbar { display: none; }

.chip {
  flex-shrink: 0;
  font-size: 13px;
  min-height: 32px;
  padding: 5px 11px;
}

.filter-sum {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
}

.clear {
  border: none;
  background: transparent;
  color: var(--c-primary-deep);
  cursor: pointer;
  padding: 2px 4px;
}

/* 批量改账户：只在筛了某个账户时出现 */
.move-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--c-fill);
  color: var(--c-primary-deep);
  cursor: pointer;
}

.day-card {
  padding: 10px 14px;
}

.day-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 4px;
}

.move-input { text-align: left; }
</style>
