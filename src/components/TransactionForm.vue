<script setup>
/**
 * src/components/TransactionForm.vue
 * ============================================================================
 * 记账表单（底部弹层）。首页、明细页共用一个组件（对应 components/transaction-form）。
 *
 * 【为什么是弹层而不是新页面】
 * 单手拿手机时，屏幕下半部才是拇指够得到的区域。记账是高频动作，每笔记一次
 * 都要从屏幕顶部（导航栏返回）操作一遍会很烦。弹层还顺带解决了另一件事：
 * 记完一笔能马上看到它出现在下面的列表里。
 *
 * 【职责边界（照抄小程序那一版的纪律）】
 *   负责：收集输入、按场景过滤可选账户、拼出 buildTransaction 要的输入对象、本地校验
 *   不负责：写存储、弹提示、刷新列表 —— 那些由**页面**做（submit 事件带出输入）
 * 所以这个组件里**没有任何一条算账规则**：金额解析走 money.parseAmount，
 * 余额语义走 money.balanceCentsOf，场景与槽位走 accounting.SCENES，
 * 场景回推走 ops.sceneOfTx。它只是那些函数的**界面**。
 *
 * 【10 个场景、三种特殊态，逐条对齐】
 *   ① 普通场景：金额 + N 个账户槽位 + 分类 + 日期 + 备注
 *   ② adjust（余额调整）：输入"实际余额"而不是金额，显示账面余额，
 *      并且**日期锁定为今天** —— 理由见 buildInput() 里的长注释
 *   ③ 编辑旧账：保留**已停用**账户（否则改个备注就把账户悄悄换了）
 *   ④ 照着再记一笔（editTx 非空且 editId 为空）：日期回到今天
 * ============================================================================
 */
import { ref, computed, watch, nextTick } from 'vue'
// ⚠️ 顺序：bridge-singleton 必须先于 engine 求值（见 src/platform/bridge-singleton.js）
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'

const { money, date, accounting, ops } = engine

const props = defineProps({
  show: { type: Boolean, default: false },
  // 账户对象数组（原始对象，不是装饰过的视图）
  accounts: { type: Array, default: () => [] },
  // { 账户id: 标量余额(分) }。只有 adjust 场景用得到（要显示账面余额）
  balances: { type: Object, default: () => ({}) },
  categories: { type: Array, default: () => [] },
  // ops.getSettings() 的结果：默认账户、记住的最近账户/分类
  settings: { type: Object, default: () => ({}) },
  today: { type: String, default: '' },
  // 用来预填表单的那笔交易（新增时也可以传：以它为模板填好，但存成新的一笔）
  editTx: { type: Object, default: null },
  // 要覆盖的那笔交易的 id。**空 = 存成新的一笔**，非空 = 改这一笔。
  // 和 editTx 分开是有意的："照着一笔再记一笔"（复制）和"改这一笔"用的是
  // 同一份预填数据，区别只在这个 id —— 用一个字段表达两件事会分不清。
  editId: { type: String, default: '' }
})

const emit = defineEmits(['submit', 'close'])

// ---------------------------------------------------------------------------
// 本地状态
// ---------------------------------------------------------------------------

const sceneId = ref('expense')
// { 槽位key: 账户id } —— 编辑带出来的选择，refresh 消费之后不再需要区分来源
const picked = ref({})
const amount = ref('')
// adjust 场景：用户输入的实际余额（元）
const targetBalance = ref('')
const dateValue = ref('')
const note = ref('')
const category = ref('')
const hintText = ref('')
const isEdit = ref(false)

const amountInput = ref(null)

// 派生：场景、槽位、分类选项
const scene = computed(function () { return accounting.sceneById(sceneId.value) })

const isAdjust = computed(function () { return sceneId.value === 'adjust' })

const scenes = computed(function () {
  return accounting.SCENES.map(function (s) {
    return { id: s.id, label: s.label, hint: s.hint, active: s.id === sceneId.value }
  })
})

const sceneHint = computed(function () {
  const s = scene.value
  return s ? s.hint : ''
})

/**
 * 智能补全的优先级：上次用过的账户 → 最近用过的 → 可选项里的第一个。
 * 这条链是"连续记账时第二笔基本不用选账户"的全部实现。
 */
function preferredAccountOrder() {
  const settings = props.settings || {}
  const order = []
  if (settings.lastAccountId) order.push(settings.lastAccountId)
  const recent = Array.isArray(settings.recentAccounts) ? settings.recentAccounts : []
  for (let i = 0; i < recent.length; i++) order.push(recent[i])
  return order
}

function findAccount(list, id) {
  const arr = list || []
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] && arr[i].id === id) return arr[i]
  }
  return null
}

const slots = computed(function () {
  const s = scene.value
  if (!s) return []
  const accounts = props.accounts || []
  const preferOrder = preferredAccountOrder()
  const wanted = picked.value || {}
  const out = []

  for (let i = 0; i < s.slots.length; i++) {
    const slot = s.slots[i]
    const options = accounts.filter(function (a) {
      if (!a) return false
      if (slot.accept === 'asset' && a.type !== 'asset') return false
      if (slot.accept === 'liability' && a.type !== 'liability') return false
      // 停用账户不出现在新交易的选择里（已停用的仍然计入求和，见 ops.archiveAccount）
      if (a.archived) return false
      return true
    }).map(function (a) {
      return { id: a.id, name: a.name, sub: accounting.kindLabel(a.kind) }
    })

    // 选中哪个账户，优先级：编辑带出来的 → 上次用过的 → 第一个可选项
    let selected = wanted[slot.key] || ''
    if (selected && !findAccount(options, selected)) {
      // 编辑的那笔用了一个**已停用**的账户：把它补回选项并保留选中。
      // 不这么做的话，用户改一笔旧账、只改备注，保存时账户会悄悄换成别的 ——
      // 那是最难发现的一类错账。
      const arch = findAccount(accounts, selected)
      if (arch) {
        options.unshift({
          id: arch.id,
          name: arch.name,
          sub: accounting.kindLabel(arch.kind) + ' · 已停用'
        })
      } else {
        selected = ''   // 账户真的不在了（账本片段不完整），只能重新选
      }
    }
    if (!selected) {
      for (let j = 0; j < preferOrder.length && !selected; j++) {
        if (findAccount(options, preferOrder[j])) selected = preferOrder[j]
      }
    }
    if (!selected && options.length) selected = options[0].id

    out.push({
      key: slot.key,
      label: slot.label,
      accountId: selected,
      options: options.map(function (o) {
        return { id: o.id, name: o.name, sub: o.sub, active: o.id === selected }
      }),
      empty: options.length === 0
    })
  }
  return out
})

/**
 * 分类选项。
 * 退款也用支出分类（它是支出的减项），所以不做单独的 'refund' 分类类型；
 * 转账/还款/借入/借出/收回/余额调整是账户间搬运，**不带分类**。
 */
const categoryList = computed(function () {
  const catKind = (sceneId.value === 'transfer' || sceneId.value === 'repay' ||
    sceneId.value === 'borrow' || sceneId.value === 'lend' ||
    sceneId.value === 'collect' || sceneId.value === 'adjust')
    ? ''
    : (sceneId.value === 'income' ? 'income' : 'expense')
  if (!catKind) return []
  const recent = Array.isArray(props.settings && props.settings.recentCategories)
    ? props.settings.recentCategories : []
  const cats = (props.categories || []).filter(function (c) {
    return c && c.kind === catKind
  })
  cats.sort(function (a, b) {
    const ar = recent.indexOf(a.name)
    const br = recent.indexOf(b.name)
    if (ar >= 0 && br >= 0) return ar - br
    if (ar >= 0) return -1
    if (br >= 0) return 1
    return (Number(a.order) || 0) - (Number(b.order) || 0)
  })
  return cats.map(function (c) {
    return { name: c.name, active: c.name === category.value }
  })
})

/** adjust 场景要显示的账面余额 —— 用户看到它才知道自己差多少 */
const currentBalanceText = computed(function () {
  if (!isAdjust.value) return ''
  const list = slots.value
  if (!list.length) return ''
  const acc = findAccount(props.accounts || [], list[0].accountId)
  if (!acc) return ''
  const cur = Number((props.balances || {})[acc.id]) || 0
  return money.toPlainYuan(cur) + ' 元'
})

/** 提交按钮可用性。这里只判"能不能点"，具体错在哪由 onSubmit 给出 */
const canSubmit = computed(function () {
  let ok = true
  if (isAdjust.value) {
    ok = targetBalance.value !== '' && money.balanceCentsOf(targetBalance.value) !== null
  } else {
    ok = money.parseAmount(amount.value).ok
  }
  const list = slots.value
  for (let i = 0; i < list.length; i++) {
    if (!list[i].accountId) ok = false
  }
  return ok
})

// ---------------------------------------------------------------------------
// 重置与预填
// ---------------------------------------------------------------------------

/** 从一笔已有交易还原出表单状态。asEdit=false 时是"以它为模板记新的一笔"。 */
function formFromTx(tx, today, asEdit) {
  const t = tx || {}
  const entries = Array.isArray(t.entries) ? t.entries : []
  const sid = ops.sceneOfTx(t)
  // ⚠️ entries 的顺序就是构造时槽位的顺序（legsToEntries 按 legs 顺序生成），
  // 所以按顺序回填槽位是安全的。导入产生的交易也用这个顺序（适配器生成 entries）。
  const map = {}
  const s = accounting.sceneById(sid)
  if (s) {
    for (let i = 0; i < s.slots.length && i < entries.length; i++) {
      map[s.slots[i].key] = entries[i].accountId
    }
  }
  sceneId.value = sid
  picked.value = map
  amount.value = money.toPlainYuan(t.amount)
  targetBalance.value = ''
  // 改旧账 → 保留原日期；照着再记一笔 → 用今天
  dateValue.value = asEdit ? (t.date || today) : today
  note.value = t.note || ''
  category.value = t.category || ''
  isEdit.value = !!asEdit
  hintText.value = ''
}

/** 打开表单时把状态摆好：要么带出一笔做预填，要么给一套智能默认值 */
function resetForm() {
  const today = props.today || date.todayStr()
  const settings = props.settings || {}
  const tx = props.editTx

  if (tx) {
    formFromTx(tx, today, !!props.editId)
    return
  }

  sceneId.value = 'expense'
  picked.value = {}
  amount.value = ''
  targetBalance.value = ''
  dateValue.value = today
  note.value = ''
  category.value = settings.lastCategory || ''
  isEdit.value = false
  hintText.value = ''
}

// 弹层打开、或预填对象/目标 id 变了 → 重置表单（对应小程序里的 observers）
watch(
  function () { return [props.show, props.editTx, props.editId] },
  function (next) {
    if (!next[0]) return
    resetForm()
    // 弹层刚展开就把焦点给金额框：少一次点击，"记一笔"才够快。
    // 桌面端有物理键盘时才真正需要它；触屏上会直接弹数字键盘。
    nextTick(function () {
      const el = amountInput.value
      if (el && typeof el.focus === 'function') {
        try { el.focus() } catch (e) { /* 某些 WebView 会拒绝，不影响使用 */ }
      }
    })
  },
  { deep: false }
)

// ---------------------------------------------------------------------------
// 交互
// ---------------------------------------------------------------------------

function onScene(id) {
  if (!id || id === sceneId.value) return
  sceneId.value = id
  picked.value = {}
  hintText.value = ''
}

function onSlotPick(key, id) {
  picked.value = Object.assign({}, picked.value, { [key]: id })
  hintText.value = ''
}

function onCategory(name) {
  // 再点一次已选中的 → 取消选择，方便"这笔就是不想分类"
  category.value = category.value === name ? '' : name
}

function onClose() {
  emit('close')
}

// ---------------------------------------------------------------------------
// 提交
// ---------------------------------------------------------------------------

/**
 * 拼出 accounting.buildTransaction 要的输入对象。
 * 返回 { ok, input } 或 { ok:false, error }。
 */
function buildInput() {
  const s = scene.value
  if (!s) return { ok: false, error: '不认识的记账场景' }

  const accounts = props.accounts || []
  const base = {
    scene: sceneId.value,
    date: dateValue.value,
    note: note.value,
    category: '',
    source: 'manual'
  }

  if (sceneId.value === 'adjust') {
    const target = money.balanceCentsOf(targetBalance.value)
    if (target === null) return { ok: false, error: '实际余额填得不对，可以填 0 或负数' }
    const list = slots.value
    const acc = list.length ? findAccount(accounts, list[0].accountId) : null
    if (!acc) return { ok: false, error: '请选择要调整的账户' }
    const current = Number((props.balances || {})[acc.id]) || 0
    // ⚠️ 对账调整的日期**锁定为今天**，不用表单里选的日期。
    // 因为差额 = 实际余额 − 账面余额，而"账面余额"是页面按**今天**算出来的
    // （balances 是 asOf=今天 的快照）。允许改日期就会出现"用今天的账面余额
    // 去补一笔上个月的调整"，差额凭空多算一次当期变动 —— 静默错账。
    // 要补历史对账，正确做法是先在明细页把日期改对、再单独调一次。
    return {
      ok: true,
      input: Object.assign(base, {
        account: acc,
        target: target,
        current: current,
        date: date.todayStr()
      })
    }
  }

  const amt = money.parseAmount(amount.value)
  if (!amt.ok) return { ok: false, error: '金额没填对' }

  const input = Object.assign(base, { amount: amt.cents })
  const list = slots.value
  for (let i = 0; i < list.length; i++) {
    const slot = s.slots[i]
    const acc = findAccount(accounts, list[i].accountId)
    if (!acc) return { ok: false, error: '请选择' + (slot ? slot.label : '账户') }
    input[slot.key] = acc
  }
  // 分类只对收支退款有意义；转账/还款/借入这些是账户间搬运，不是消费
  if (sceneId.value === 'income' || sceneId.value === 'expense' ||
    sceneId.value === 'refund' || sceneId.value === 'fee') {
    input.category = category.value
  }
  return { ok: true, input: input }
}

function onSubmit() {
  if (!canSubmit.value) {
    const r = buildInput()
    hintText.value = r.ok ? '还有账户没选，或者金额不对' : r.error
    return
  }
  const r = buildInput()
  if (!r.ok) {
    hintText.value = r.error
    return
  }
  hintText.value = ''
  emit('submit', { input: r.input, editId: props.editId || '' })
}

// 弹层标题：编辑是"编辑这笔"，复制仍是"记一笔"（用户确实在记一笔新的）
const sheetTitle = computed(function () {
  return isEdit.value ? '编辑这笔' : '记一笔'
})
</script>

<template>
  <div v-if="show" class="sheet-mask" @click.self="onClose">
    <div class="sheet" role="dialog" aria-modal="true">
      <div class="sheet-title">{{ sheetTitle }}</div>

      <!-- ========== 场景 ========== -->
      <div class="scene-bar">
        <button
          v-for="s in scenes"
          :key="s.id"
          type="button"
          class="scene-chip option"
          :class="{ 'option-active': s.active }"
          @click="onScene(s.id)"
        >{{ s.label }}</button>
      </div>
      <div class="scene-hint tiny">{{ sceneHint }}</div>

      <!-- ========== 金额 / 实际余额 ========== -->
      <template v-if="isAdjust">
        <div class="field">
          <span class="field-label">实际余额</span>
          <input
            ref="amountInput"
            v-model="targetBalance"
            class="field-input field-input-amount"
            type="text"
            inputmode="decimal"
            placeholder="0.00"
          />
        </div>
        <div class="tiny">账面余额 {{ currentBalanceText }}，差额会记成一次调整（不计收支）</div>
      </template>
      <div v-else class="field">
        <span class="field-label">金额</span>
        <input
          ref="amountInput"
          v-model="amount"
          class="field-input field-input-amount"
          type="text"
          inputmode="decimal"
          placeholder="0.00"
        />
      </div>

      <!-- ========== 账户槽位 ========== -->
      <div v-for="slot in slots" :key="slot.key" class="slot">
        <span class="slot-label tiny">{{ slot.label }}</span>
        <div class="options">
          <button
            v-for="opt in slot.options"
            :key="opt.id"
            type="button"
            class="option"
            :class="{ 'option-active': opt.active }"
            @click="onSlotPick(slot.key, opt.id)"
          >{{ opt.name }}</button>
        </div>
        <div v-if="slot.empty" class="tiny">这个位置还没有可选的账户，先去「账户」页建一个</div>
      </div>

      <!-- ========== 分类 ========== -->
      <div v-if="categoryList.length" class="slot">
        <span class="slot-label tiny">分类</span>
        <div class="options">
          <button
            v-for="c in categoryList"
            :key="c.name"
            type="button"
            class="option"
            :class="{ 'option-active': c.active }"
            @click="onCategory(c.name)"
          >{{ c.name }}</button>
        </div>
      </div>

      <!-- ========== 日期 / 备注 ========== -->
      <!-- 对账调整不给改日期：差额是按"今天"的账面余额算的，见 buildInput() 里的说明。
           原生 <input type="date"> 在 Web / iOS / Android 上都会拉起系统日期选择器，
           比自绘的 picker 更接近平台习惯，也不需要再维护一套日历控件。 -->
      <div v-if="!isAdjust" class="field">
        <span class="field-label">日期</span>
        <input v-model="dateValue" class="field-input field-input-date" type="date" />
      </div>

      <div class="field">
        <span class="field-label">备注</span>
        <input v-model="note" class="field-input" type="text" placeholder="可选" />
      </div>

      <div v-if="hintText" class="form-hint">{{ hintText }}</div>

      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" @click="onClose">取消</button>
        <button
          type="button"
          class="btn"
          :class="canSubmit ? 'btn-primary' : 'btn-disabled'"
          :disabled="!canSubmit"
          @click="onSubmit"
        >保存</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 只写这个表单独有的排版；按钮/输入框/选项/弹层底色全部走 app.css */

.scene-bar {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  white-space: nowrap;
  margin-bottom: 4px;
  padding-bottom: 2px;
  /* 触屏上横向滑动不要触发整页滚动 */
  scrollbar-width: none;
}
.scene-bar::-webkit-scrollbar { display: none; }

.scene-chip {
  flex-shrink: 0;
  margin-right: 0;
  font-size: 14px;
  border-radius: 999px;
}

.scene-hint {
  margin: 1px 0 12px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--c-fill);
  line-height: 1.5;
}

/* 日期输入：iOS 上 type=date 会按系统语言给"年/月/日"，右对齐与其它字段一致 */
.field-input-date {
  font-size: 15px;
  font-variant-numeric: tabular-nums;
}
</style>
