// components/transaction-form
// 记账表单（底部弹层）。首页和明细页共用一个实例的写法，不各写一份。
//
// 【为什么是弹层而不是新页面】
// 单手拿 iPhone 时，屏幕下半部才是拇指够得到的区域。记账是高频动作，
// 每笔记一次就要从屏幕顶部（导航栏返回）操作一遍，用起来会很烦。
// 弹层还顺带解决了另一件事：记完一笔能马上看到它出现在下面的列表里。
//
// 【这个组件的职责边界】
//   它负责：收集输入、按场景过滤可选账户、拼出 buildTransaction 要的输入对象、本地校验
//   它不负责：写存储、弹提示、刷新列表 —— 那些由**页面**做（submit 事件带出输入）
// 这样"表单"和"落库"不互相耦合，同一份表单能被首页、明细页、甚至以后的手势入口复用。

const money = require('../../utils/money.js')
const date = require('../../utils/date.js')
const accounting = require('../../utils/accounting.js')
const ops = require('../../utils/ops.js')

// 场景列表只取一次（它是常量表，不会变）
function sceneList() {
  return accounting.SCENES.map(function (s) {
    return { id: s.id, label: s.label, hint: s.hint }
  })
}

function findAccount(list, id) {
  for (let i = 0; i < (list || []).length; i++) {
    if (list[i] && list[i].id === id) return list[i]
  }
  return null
}

Component({
  options: {
    styleIsolation: 'apply-shared'
  },

  properties: {
    show: { type: Boolean, value: false },
    // 账户对象数组（原始对象，不是装饰过的视图）
    accounts: { type: Array, value: [] },
    // { 账户id: 标量余额(分) }。只有 adjust 场景用得到（要算差额）
    balances: { type: Object, value: {} },
    categories: { type: Array, value: [] },
    // ops.getSettings() 的结果：默认账户、记住的最近账户/分类
    settings: { type: Object, value: {} },
    today: { type: String, value: '' },
    // 用来预填表单的那笔交易（新增时也可以传：以它为模板填好，但存成新的一笔）
    editTx: { type: Object, value: null },
    // 要覆盖的那笔交易的 id。**空 = 存成新的一笔**，非空 = 改这一笔。
    // 和 editTx 分开是有意的："照着一笔再记一笔"（复制）和"改这一笔"用的是
    // 同一份预填数据，区别只在这个 id —— 用一个字段表达两件事会分不清。
    editId: { type: String, value: '' }
  },

  data: {
    sceneId: 'expense',
    // [{id,label,hint,active}] 场景选择条
    scenes: [],
    // 每个账户槽位：{key,label,accountId,options:[{id,name,sub,active}],empty}
    slots: [],
    // 编辑模式带出来的"原交易每个槽位用的是哪个账户"，由 refresh 消费后不再需要
    picked: null,
    // 金额输入框里的原始字符串（元）。**不在这里转分** —— 用户打到一半的
    // "12." 也要能显示，转分的动作留到提交那一刻
    amount: '',
    // adjust 场景：用户输入的实际余额（元）
    targetBalance: '',
    // adjust 场景：账面当前余额，显示给用户看，他才知道差多少
    currentBalanceText: '',
    date: '',
    note: '',
    category: '',
    // [{name,active}] 当前方向的分类选项，最近用过的排前面
    categoryList: [],
    isAdjust: false,
    isEdit: false,
    // 当前场景的一句话说明（"买东西、吃饭、付房租"），帮用户确认选对了没有
    sceneHint: '',
    // 提交按钮可用性
    canSubmit: false,
    // 提交被拦下时的原因，显示在按钮上方
    hintText: ''
  },

  observers: {
    // 弹层打开、或预填对象/目标 id 变了 → 重置表单
    'show, editTx, editId': function (show, editTx, editId) {
      if (!show) return
      this.resetForm(editTx, editId)
    }
  },

  methods: {
    // 打开表单时把状态摆好：要么带出一笔做预填，要么给一套智能默认值
    resetForm: function (editTx, editId) {
      const today = this.data.today || date.todayStr()
      const settings = this.data.settings || {}

      if (editTx) {
        // editId 为空 → 这是"照着一笔再记一笔"，日期回到今天（那才是用户要的）
        this.setData(this.formFromTx(editTx, today, !!editId))
        this.refresh()
        return
      }

      this.setData({
        sceneId: 'expense',
        picked: null,
        amount: '',
        targetBalance: '',
        date: today,
        note: '',
        category: settings.lastCategory || '',
        isAdjust: false,
        isEdit: false,
        hintText: ''
      })
      this.refresh()
    },

    // 从一笔已有交易还原出表单状态。isEdit=false 时是"以它为模板记新的一笔"。
    formFromTx: function (tx, today, isEdit) {
      const t = tx || {}
      const entries = Array.isArray(t.entries) ? t.entries : []
      const sceneId = ops.sceneOfTx(t)
      // ⚠️ entries 的顺序就是构造时槽位的顺序（legsToEntries 按 legs 顺序生成），
      // 所以按顺序回填槽位是安全的。导入产生的交易也用这个顺序（适配器生成 entries）。
      const picked = {}
      const scene = accounting.sceneById(sceneId)
      if (scene) {
        for (let i = 0; i < scene.slots.length && i < entries.length; i++) {
          picked[scene.slots[i].key] = entries[i].accountId
        }
      }
      return {
        sceneId: sceneId,
        picked: picked,
        amount: money.toPlainYuan(t.amount),
        targetBalance: '',
        // 改旧账 → 保留原日期；照着再记一笔 → 用今天
        date: isEdit ? (t.date || today) : today,
        note: t.note || '',
        category: t.category || '',
        isAdjust: sceneId === 'adjust',
        isEdit: !!isEdit,
        hintText: ''
      }
    },

    // 智能补全的优先级：上次用过的账户 → 最近用过的 → 可选项里的第一个。
    // 这条链是"连续记账时第二笔基本不用选账户"的全部实现。
    preferredAccountOrder: function () {
      const settings = this.data.settings || {}
      const order = []
      if (settings.lastAccountId) order.push(settings.lastAccountId)
      const recent = Array.isArray(settings.recentAccounts) ? settings.recentAccounts : []
      for (let i = 0; i < recent.length; i++) order.push(recent[i])
      return order
    },

    // 重算所有派生数据：场景高亮、槽位可选账户、分类选项、能否提交
    refresh: function () {
      const d = this.data
      const scene = accounting.sceneById(d.sceneId)
      const accounts = d.accounts || []
      const preferOrder = this.preferredAccountOrder()
      const wanted = d.picked || {}

      const slots = []
      if (scene) {
        for (let i = 0; i < scene.slots.length; i++) {
          const slot = scene.slots[i]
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
          let picked = wanted[slot.key] || ''
          if (picked && !findAccount(options, picked)) {
            // 编辑的那笔用了一个**已停用**的账户：把它补回选项并保留选中。
            // 不这么做的话，用户改一笔旧账、只改备注，保存时账户会悄悄换成别的 ——
            // 那是最难发现的一类错账。
            const arch = findAccount(accounts, picked)
            if (arch) {
              options.unshift({ id: arch.id, name: arch.name, sub: accounting.kindLabel(arch.kind) + ' · 已停用' })
            } else {
              picked = ''   // 账户真的不在了（账本片段不完整），只能重新选
            }
          }
          if (!picked) {
            for (let j = 0; j < preferOrder.length && !picked; j++) {
              if (findAccount(options, preferOrder[j])) picked = preferOrder[j]
            }
          }
          if (!picked && options.length) picked = options[0].id

          options.forEach(function (o) { o.active = o.id === picked })
          slots.push({
            key: slot.key,
            label: slot.label,
            accountId: picked,
            options: options,
            empty: options.length === 0
          })
        }
      }

      const kind = (d.sceneId === 'income') ? 'income' : 'expense'
      // 退款也用支出分类（它是支出的减项），所以不做单独的 'refund' 分类类型
      const catKind = (d.sceneId === 'transfer' || d.sceneId === 'repay' ||
        d.sceneId === 'borrow' || d.sceneId === 'lend' ||
        d.sceneId === 'collect' || d.sceneId === 'adjust') ? '' : kind
      const recent = Array.isArray(this.data.settings.recentCategories) ? this.data.settings.recentCategories : []
      const categoryList = []
      if (catKind) {
        const cats = (this.data.categories || []).filter(function (c) { return c && c.kind === catKind })
        cats.sort(function (a, b) {
          const ar = recent.indexOf(a.name), br = recent.indexOf(b.name)
          if (ar >= 0 && br >= 0) return ar - br
          if (ar >= 0) return -1
          if (br >= 0) return 1
          return (Number(a.order) || 0) - (Number(b.order) || 0)
        })
        for (let i = 0; i < cats.length; i++) {
          categoryList.push({ name: cats[i].name, active: cats[i].name === d.category })
        }
      }

      // 当前余额（adjust 场景要显示给用户看，他才知道差多少）
      let currentBalanceText = ''
      if (d.sceneId === 'adjust' && slots.length) {
        const acc = findAccount(accounts, slots[0].accountId)
        if (acc) {
          const cur = Number((this.data.balances || {})[acc.id]) || 0
          currentBalanceText = money.toPlainYuan(cur) + ' 元'
        }
      }

      const scenes = sceneList().map(function (s) {
        return Object.assign({}, s, { active: s.id === d.sceneId })
      })

      this.setData({
        scenes: scenes,
        slots: slots,
        categoryList: categoryList,
        currentBalanceText: currentBalanceText,
        sceneHint: scene ? scene.hint : '',
        isAdjust: d.sceneId === 'adjust'
      })
      this.recheck()
    },

    // 提交按钮的可用性。这里只做"能不能点"的判断，具体错在哪由 onSubmit 给出。
    recheck: function () {
      const d = this.data
      let ok = true
      if (d.isAdjust) {
        ok = d.targetBalance !== '' && money.balanceCentsOf(d.targetBalance) !== null
      } else {
        const r = money.parseAmount(d.amount)
        ok = r.ok
      }
      const slots = d.slots || []
      for (let i = 0; i < slots.length; i++) {
        if (!slots[i].accountId) ok = false
      }
      this.setData({ canSubmit: ok })
      return ok
    },

    // ---------- 交互 ----------

    onScene: function (e) {
      const id = e.currentTarget.dataset.id
      if (!id || id === this.data.sceneId) return
      this.setData({ sceneId: id, picked: null })
      this.refresh()
    },

    onAmount: function (e) {
      this.setData({ amount: e.detail.value })
      this.recheck()
    },

    onTarget: function (e) {
      this.setData({ targetBalance: e.detail.value })
      this.recheck()
    },

    onDate: function (e) {
      this.setData({ date: e.detail.value })
    },

    onNote: function (e) {
      this.setData({ note: e.detail.value })
    },

    onCategory: function (e) {
      const name = e.currentTarget.dataset.name || ''
      // 再点一次已选中的 → 取消选择，方便"这笔就是不想分类"
      const next = this.data.category === name ? '' : name
      const list = (this.data.categoryList || []).map(function (c) {
        return { name: c.name, active: c.name === next }
      })
      this.setData({ category: next, categoryList: list })
    },

    onSlotPick: function (e) {
      const key = e.currentTarget.dataset.key
      const id = e.currentTarget.dataset.id
      const slots = (this.data.slots || []).map(function (s) {
        if (s.key !== key) return s
        const options = s.options.map(function (o) {
          return { id: o.id, name: o.name, sub: o.sub, active: o.id === id }
        })
        return { key: s.key, label: s.label, accountId: id, options: options, empty: s.empty }
      })
      this.setData({ slots: slots })
      this.recheck()
    },

    onClose: function () {
      this.triggerEvent('close')
    },

    onNoop: function () {},

    // ---------- 提交 ----------

    buildInput: function () {
      const d = this.data
      const accounts = d.accounts || []
      const scene = accounting.sceneById(d.sceneId)
      if (!scene) return { ok: false, error: '不认识的记账场景' }

      const base = {
        scene: d.sceneId,
        date: d.date,
        note: d.note,
        category: '',
        source: 'manual'
      }

      if (d.sceneId === 'adjust') {
        const target = money.balanceCentsOf(d.targetBalance)
        if (target === null) return { ok: false, error: '实际余额填得不对，可以填 0 或负数' }
        const slots = d.slots || []
        const acc = slots.length ? findAccount(accounts, slots[0].accountId) : null
        if (!acc) return { ok: false, error: '请选择要调整的账户' }
        const current = Number((d.balances || {})[acc.id]) || 0
        // ⚠️ 对账调整的日期**锁定为今天**，不用表单里选的日期。
        // 因为差额 = 实际余额 − 账面余额，而"账面余额"是页面按**今天**算出来的
        // （balances 是 asOf=今天 的快照）。允许改日期就会出现"用今天的账面余额
        // 去补一笔上个月的调整"，差额凭空多算一次当期变动 —— 静默错账。
        // 要补历史对账，正确做法是先在明细页把日期改对、再单独调一次。
        return {
          ok: true,
          input: Object.assign(base, { account: acc, target: target, current: current, date: date.todayStr() })
        }
      }

      const amt = money.parseAmount(d.amount)
      if (!amt.ok) return { ok: false, error: '金额没填对' }

      const input = Object.assign(base, { amount: amt.cents })
      const slots = d.slots || []
      for (let i = 0; i < slots.length; i++) {
        const slot = scene.slots[i]
        const acc = findAccount(accounts, slots[i].accountId)
        if (!acc) return { ok: false, error: '请选择' + (slot ? slot.label : '账户') }
        input[slot.key] = acc
      }
      // 分类只对收支退款有意义；转账/还款/借入这些是账户间搬运，不是消费
      if (d.sceneId === 'income' || d.sceneId === 'expense' || d.sceneId === 'refund' || d.sceneId === 'fee') {
        input.category = d.category
      }
      return { ok: true, input: input }
    },

    onSubmit: function () {
      const r = this.buildInput()
      if (!r.ok) {
        this.setData({ hintText: r.error })
        return
      }
      this.setData({ hintText: '' })
      this.triggerEvent('submit', { input: r.input, editId: this.data.editId || '' })
    }
  }
})
