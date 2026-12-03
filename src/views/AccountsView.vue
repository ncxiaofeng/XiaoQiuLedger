<script setup>
/**
 * src/views/AccountsView.vue —— 账户管理（对应 pages/accounts，二级栈页）
 * 资产/负债分组、余额、余额调整、停用/启用。
 *
 * 【停用 ≠ 删除】停用只让账户从记账的选择器里消失、在列表里折叠起来。
 * 它的历史变动**仍然计入**净资产 —— 这是必须的：把停用账户排除出求和，
 * 净资产会凭空少一块，那是账目出错，不是"清理"。
 *
 * 【这个页面最要紧的一条不变量：空串 = 只改资料，不动余额】
 * 表单里那一栏叫「现在有多少钱 / 现在欠多少」，它**不是期初余额**。
 * 编辑时通过 stats.scalarOf 预填当前余额；算不出来就留空 ——
 * 留空提交意味着"余额别动"，**绝不当 0**。早先把空串当 0 的写法，
 * 等于"用户清掉这一栏再保存就把余额清零"，而预填万一失败、用户随手一存也会清零。
 * 非空才走 ops.setCurrentBalance（余额唯一的入口，期初由它自己反推）。
 *
 * 【为什么不让用户填期初日期】用户只知道"我现在有多少钱"，不知道
 * "三个月前那天有多少"。期初余额和期初日期都是程序该算出来的中间量。
 * ============================================================================
 */
import { ref, onMounted } from 'vue'
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'
import AccountCard from '../components/AccountCard.vue'
import { applyTheme } from '../ui/theme-store.js'
import { showModal, showToast } from '../ui/dialogs.js'

const { money, date, store, accounting, accview, stats, pagedata, ops } = engine

const assetList = ref([])
const liabilityList = ref([])
const assetsText = ref('0.00')
const liabilitiesText = ref('0.00')
const netText = ref('0.00')
const archivedCount = ref(0)
const showArchived = ref(false)
const today = ref('')

// ---- 新增 / 编辑表单（底部弹层）----
const showForm = ref(false)
const isEdit = ref(false)
const editId = ref('')
const fName = ref('')
const fType = ref('asset')
const fKind = ref('cash')
// 「现在有多少钱 / 现在欠多少」的输入串（元）。空串 = 不改余额
const fOpening = ref('')
const fNote = ref('')
const fArchived = ref(false)
const hintText = ref('')

const typeOptions = ref([])
const kindOptions = ref([])
const openingLabel = ref('现在有多少钱')

let allAccounts = []

function kindOptionsFor(type, current) {
  return accounting.kindsOfType(type).map(function (k) {
    return { id: k.id, label: k.label, active: k.id === current }
  })
}

function typeOptionsFor(type) {
  return [
    { id: 'asset', label: '资产', active: type === 'asset' },
    { id: 'liability', label: '负债', active: type === 'liability' }
  ]
}

function refresh() {
  applyTheme()
  const d = pagedata.withBalances()
  const all = d.accounts
  const visible = showArchived.value ? all : all.filter(function (a) { return !a.archived })
  const groups = accview.groupAccounts(visible, d.balances)

  assetList.value = groups.asset
  liabilityList.value = groups.liability
  // 三个数都直接取 stats.netWorth 的结果：assets / liabilities / net。
  // ⚠️ 不要在页面里自己拼公式（比如 net + liabilities 反推资产）——
  // 负债账户的 scalar 可以是负数（溢缴款），一反推就和资产对不上，
  // 而那种差异在界面上看起来完全像是"程序算错了"。
  assetsText.value = money.formatCents(d.netWorth.assets)
  liabilitiesText.value = money.formatCents(d.netWorth.liabilities)
  netText.value = money.formatCents(d.netWorth.net)
  archivedCount.value = all.filter(function (a) { return a.archived }).length
  today.value = d.today
  allAccounts = all
}

function onToggleShowArchived() {
  showArchived.value = !showArchived.value
  refresh()
}

// ---------- 表单 ----------

function onAdd() {
  showForm.value = true
  isEdit.value = false
  editId.value = ''
  fName.value = ''
  fType.value = 'asset'
  fKind.value = 'cash'
  fOpening.value = ''
  fNote.value = ''
  fArchived.value = false
  hintText.value = ''
  typeOptions.value = typeOptionsFor('asset')
  kindOptions.value = kindOptionsFor('asset', 'cash')
  // 新建的账户还没有任何交易，期初余额恰好等于现在的余额 ——
  // 但用户不需要知道"期初"这个词。
  openingLabel.value = '现在有多少钱'
}

/**
 * 账户此刻的余额（元字符串），给编辑表单预填用。
 *
 * ⚠️ 出错时返回**空字符串**，绝不返回期初余额：空 = "不改余额"，
 * 而期初余额是另一个量 —— 拿它冒充"现在的余额"显示，
 * 用户点一下保存就把余额真写成期初余额了。
 */
function currentBalanceText(acc) {
  try {
    const txs = store.getLiveTransactions()
    const scalar = stats.scalarOf(acc, txs, today.value || date.todayStr())
    return money.toPlainYuan(scalar)
  } catch (e) {
    console.error('[accounts] 算不出"现在的余额"，这一栏留空（不影响其它字段）', e)
    return ''
  }
}

function findAccount(id) {
  for (let i = 0; i < allAccounts.length; i++) if (allAccounts[i].id === id) return allAccounts[i]
  return null
}

function onEdit(id) {
  const acc = findAccount(id)
  if (!acc) return
  showForm.value = true
  isEdit.value = true
  editId.value = acc.id
  fName.value = acc.name
  fType.value = acc.type
  fKind.value = acc.kind || (acc.type === 'asset' ? 'cash' : 'credit')
  // ⚠️ 编辑时这一栏显示的是**现在的余额**，不是期初余额。
  // 用户只知道"我现在有多少钱"；期初余额是程序反推出来的中间量（见 ops.setCurrentBalance）。
  fOpening.value = currentBalanceText(acc)
  fNote.value = acc.note || ''
  fArchived.value = !!acc.archived
  hintText.value = ''
  typeOptions.value = typeOptionsFor(acc.type)
  kindOptions.value = kindOptionsFor(acc.type, acc.kind)
  openingLabel.value = acc.type === 'liability' ? '现在欠多少' : '现在有多少钱'
}

function onCloseForm() {
  showForm.value = false
  hintText.value = ''
}

/** 类型只在新建时能选。改类型的后果见 ops.IMMUTABLE_ACCOUNT_FIELDS 的说明 */
function onType(id) {
  if (isEdit.value) return
  fType.value = id
  typeOptions.value = typeOptionsFor(id)
  const kinds = accounting.kindsOfType(id)
  fKind.value = kinds.length ? kinds[0].id : ''
  kindOptions.value = kindOptionsFor(id, fKind.value)
  openingLabel.value = id === 'liability' ? '现在欠多少' : '现在有多少钱'
}

function onKind(id) {
  fKind.value = id
  kindOptions.value = kindOptionsFor(fType.value, id)
}

function onToggleArchived() {
  fArchived.value = !fArchived.value
}

function onSubmit() {
  // ⚠️ 空串的含义是"这只改资料，别动余额"，**不是 0**。
  // 新建时空串才是 0：新账户本来一分钱没有。
  const blank = String(fOpening.value == null ? '' : fOpening.value).trim() === ''
  const opening = blank ? 0 : money.balanceCentsOf(fOpening.value)
  if (opening === null) {
    hintText.value = '这一栏（' + (openingLabel.value || '余额') + '）填得不对，可以填 0'
    return
  }

  let r
  if (isEdit.value) {
    // 资料先改（名字/种类/备注/停用）。
    // ⚠️ 这里**不带 openingBalance**：余额唯一的入口是 setCurrentBalance，
    // 它会把期初余额和期初日期一起反推好。分开写会出现"资料改了、余额没跟着调"的中间态。
    r = ops.updateAccount(editId.value, {
      name: fName.value,
      kind: fKind.value,
      note: fNote.value,
      archived: fArchived.value
    })
    if (r.ok && !blank) {
      r = ops.setCurrentBalance(editId.value, opening)
    }
  } else {
    // 新建的账户还没有任何交易，"现在有多少"就是期初余额 ✓
    r = ops.addAccount({
      name: fName.value,
      type: fType.value,
      kind: fKind.value,
      openingBalance: opening,
      openingDate: today.value || date.todayStr(),
      note: fNote.value,
      archived: fArchived.value
    })
  }

  if (!r.ok) {
    hintText.value = r.message || '没能保存'
    return
  }
  showForm.value = false
  hintText.value = ''
  refresh()
  showToast({ title: isEdit.value ? '已保存' : '账户建好了', duration: 1200 })
}

// ---------- 菜单 ----------

function onCardMenu(id) {
  const acc = findAccount(id)
  if (!acc) return
  wallet.wx.showActionSheet({
    itemList: ['编辑', acc.archived ? '重新启用' : '停用'],
    success: function (res) {
      if (res.tapIndex === 0) onEdit(id)
      else if (res.tapIndex === 1) toggleArchive(acc)
    }
  })
}

function toggleArchive(acc) {
  const next = !acc.archived
  const r = ops.archiveAccount(acc.id, next)
  if (!r.ok) {
    showModal({ title: '没能改', content: r.message || '', showCancel: false })
    return
  }
  refresh()
  showToast({ title: next ? '已停用（历史账不受影响）' : '已启用', duration: 1600 })
}

onMounted(refresh)

defineExpose({ refresh })
</script>

<template>
  <div class="page has-actionbar">

    <!-- ========== 汇总 ========== -->
    <div class="card">
      <div class="sum">
        <div class="sum-item">
          <div class="tiny">总资产</div>
          <div class="sum-num amount">{{ assetsText }}</div>
        </div>
        <div class="sum-item">
          <div class="tiny">总负债</div>
          <div class="sum-num amount">{{ liabilitiesText }}</div>
        </div>
        <div class="sum-item sum-net">
          <div class="tiny">净资产</div>
          <div class="sum-num amount">{{ netText }}</div>
        </div>
      </div>
      <!-- 这三个数是怎么来的，直接写出来。
           用户按"现在的余额"逐个填完之后，一定会拿计算器核对一遍总和 ——
           那时候他要知道的就是"总资产不含负债、负债按欠多少算"这两件事。 -->
      <div class="tiny mt">
        总资产 = 下面每个资产账户的余额相加；净资产 = 总资产 − 总负债
        （负债账户算的是"现在还欠多少"）。
      </div>
      <div class="tiny">改某个账户的余额：点它 → 填「现在有多少钱」→ 保存，这里立刻跟着变。</div>
    </div>

    <!-- ========== 资产 ========== -->
    <div class="card">
      <div class="card-title">资产</div>
      <template v-if="assetList.length">
        <AccountCard
          v-for="acc in assetList"
          :key="acc.id"
          :view="acc"
          @cardtap="onEdit"
          @cardmenu="onCardMenu"
        />
      </template>
      <div v-else class="tiny">还没有资产账户</div>
    </div>

    <!-- ========== 负债 ========== -->
    <div class="card">
      <div class="card-title">负债</div>
      <template v-if="liabilityList.length">
        <AccountCard
          v-for="acc in liabilityList"
          :key="acc.id"
          :view="acc"
          @cardtap="onEdit"
          @cardmenu="onCardMenu"
        />
      </template>
      <div v-else class="tiny">还没有负债账户（信用卡、借款都算）</div>
    </div>

    <!-- ========== 已停用 ========== -->
    <div v-if="archivedCount" class="archived-bar">
      <button type="button" class="archived-btn tiny" @click="onToggleShowArchived">
        {{ showArchived ? '收起' : '显示' }}已停用的账户（{{ archivedCount }} 个）
      </button>
    </div>

    <div class="tip tiny">
      停用账户只是把它从记账选择器里收起来，历史账目仍然计入净资产 —— 否则净资产会凭空少一块。
    </div>

    <!-- ========== 底部操作条 ========== -->
    <div class="actionbar">
      <button type="button" class="btn btn-primary btn-block" @click="onAdd">新建账户</button>
    </div>

    <!-- ========== 新增 / 编辑表单 ========== -->
    <div v-if="showForm" class="sheet-mask" @click.self="onCloseForm">
      <div class="sheet">
        <div class="sheet-title">{{ isEdit ? '编辑账户' : '新建账户' }}</div>

        <div class="field">
          <span class="field-label">名称</span>
          <input v-model="fName" class="field-input acc-input" type="text" placeholder="如：招行储蓄卡" />
        </div>

        <div class="slot">
          <span class="slot-label tiny">类型{{ isEdit ? '（建好后不能改）' : '' }}</span>
          <div class="options">
            <button
              v-for="o in typeOptions"
              :key="o.id"
              type="button"
              class="option"
              :class="{ 'option-active': o.active, 'option-locked': isEdit }"
              @click="onType(o.id)"
            >{{ o.label }}</button>
          </div>
        </div>

        <div class="slot">
          <span class="slot-label tiny">种类</span>
          <div class="options">
            <button
              v-for="o in kindOptions"
              :key="o.id"
              type="button"
              class="option"
              :class="{ 'option-active': o.active }"
              @click="onKind(o.id)"
            >{{ o.label }}</button>
          </div>
        </div>

        <!-- 「现在有多少钱 / 现在欠多少」——这一栏是余额**唯一**的入口。
             留空 = 只改资料、余额一个字都不动（详见 onSubmit 的说明）。 -->
        <div class="field">
          <span class="field-label">{{ openingLabel }}</span>
          <input
            v-model="fOpening"
            class="field-input"
            type="text"
            inputmode="decimal"
            placeholder="0.00"
          />
        </div>

        <!-- 期初日期**不再让用户填**：它由程序推算（导入时会自动挪到账单开始之前）。 -->
        <div class="tiny mt">
          期初日期不用填 —— 导入账单时会自动挪到账单开始之前，并保证"现在的余额"不变。
        </div>
        <div v-if="isEdit" class="tiny">
          这一栏留空 = 只改资料，余额不动。
        </div>

        <div class="field">
          <span class="field-label">备注</span>
          <input v-model="fNote" class="field-input acc-input" type="text" placeholder="可选" />
        </div>

        <div v-if="isEdit" class="slot">
          <div class="options">
            <button
              type="button"
              class="option"
              :class="{ 'option-active': fArchived }"
              @click="onToggleArchived"
            >{{ fArchived ? '已停用' : '停用这个账户' }}</button>
          </div>
          <div class="tiny">停用后不出现在记账的选择器里，历史账目不受影响</div>
        </div>

        <div v-if="hintText" class="form-hint">{{ hintText }}</div>

        <div class="sheet-actions">
          <button type="button" class="btn btn-ghost" @click="onCloseForm">取消</button>
          <button type="button" class="btn btn-primary" @click="onSubmit">保存</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 只写账户页独有的排版 */

.sum {
  display: flex;
  justify-content: space-between;
  text-align: center;
}

.sum-item {
  flex: 1;
  min-width: 0;
  padding: 0 4px;
  box-sizing: border-box;
}

.sum-item + .sum-item {
  border-left: 1px solid var(--c-line);
}

.sum-num {
  font-size: 16px;
  font-weight: 600;
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sum-net .tiny,
.sum-net .sum-num {
  color: var(--c-primary-deep);
}

.archived-bar {
  text-align: center;
  padding: 4px 0 8px;
}

.archived-btn {
  border: none;
  background: transparent;
  color: var(--c-primary-deep);
  cursor: pointer;
  padding: 4px 8px;
}

.tip {
  padding: 0 4px 8px;
  line-height: 1.5;
}

/* 编辑时类型不可改：视觉上也要看得出来，否则用户会一直点它 */
.option-locked {
  opacity: .55;
}

.acc-input { text-align: left; }
</style>
