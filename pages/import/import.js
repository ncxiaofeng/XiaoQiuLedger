// pages/import —— 账单导入
//
// 三步：**选文件/粘贴 → 逐行看一遍 → 确认写入**。
// 中间那步不能省：导入是唯一一个"一次能改几百笔账"的操作，
// 而且账单格式千奇百怪，一列认错就是几百笔错账。所以先看清再动手。
//
// 【页面只做三件事】取输入、把 importer 算好的东西摆出来、把用户的选择交回去。
// 所有判断（哪行能导、算不算重复、建议什么分类）都在 utils/importer.js 里，
// 这一层不写业务规则 —— 否则规则会分叉成两份。

const money = require('../../utils/money.js')
const date = require('../../utils/date.js')
const store = require('../../utils/store.js')
const importer = require('../../utils/importer.js')
const categorizer = require('../../utils/categorizer.js')
const stats = require('../../utils/stats.js')
const text = require('../../utils/text.js')
const ops = require('../../utils/ops.js')
const pagedata = require('../../utils/pagedata.js')
const theme = require('../../utils/theme.js')

// 每种状态在界面上的说法
const STATUS_TEXT = {
  new: '',
  'dup-external': '账本里已有',
  suspect: '疑似重复',
  invalid: '无法解析',
  skip: '不计收支'
}

Page({
  data: {
    themeClass: '',
    isDark: false,

    // pick（还没选文件） / preview（看一遍） / done（导完了）
    stage: 'pick',
    busy: false,
    // 适配器没加载上时的提示（见 utils/importer.js 的 safeRequire）。
    // 最常见的成因：开发者工具开着自动热重载，而**新增的文件**不会被重编进去 ——
    // 于是 require 抛异常。那种情况下不该整个导入页白屏，只该少一个平台的支持。
    adapterErrors: [],

    // 分析结果
    model: null,
    rows: [],
    hints: [],
    stats: {},
    openingConflicts: [],
    fileName: '',

    // 上次导入的结果（给 done 那一步看）
    lastResult: null,

    // 分类编辑弹层
    showCatSheet: false,
    catSheetIndex: -1,
    catSheetSummary: '',
    catOptions: [],

    // 对账：要填的账户列表 + 用户敲进去的值（账户 id → 元字符串）
    balanceInputs: [],
    balanceValues: {},
    // 导完之后期初实际被调整了哪些账户
    balanceFixed: [],
    balanceFailed: [],

    // 账户选择弹层：在给哪个提示选账户 + 新建账户时默认的名字
    showPick: false,
    pickHint: '',
    pickHintLabel: '',
    pickHintCount: 0,
    pickHintAmount: '',
    pickNewName: '',
    // 'hint' = 改一整档支付方式；'row' = 只改这一笔（见 onPickRowAccount）
    pickMode: 'hint',
    pickRowIndex: -1,
    today: '',

    // 批次（已经能用的那部分，M2 就有了）
    batches: [],
    hasBatches: false,
    pendingImport: null
  },

  onShow: function () {
    theme.apply(this)
    this.setData({ adapterErrors: importer.loadErrors || [] })
    this.refreshBatches()
  },

  refreshBatches: function () {
    const d = pagedata.load({ accountsOnly: true })
    const raw = store.getBatches() || []
    const batches = raw.map(function (b) {
      return {
        id: b.id,
        label: b.label || '导入批次',
        count: (b.txIds || []).length,
        fileName: b.fileName || ''
      }
    })
    const app = getApp()
    this.setData({
      batches: batches,
      hasBatches: batches.length > 0,
      pendingImport: (app && app.globalData.pendingImport) || null,
      today: d.today
    })
  },

  // ============================================================
  // 第一步：拿输入
  // ============================================================

  onPickFile: function () {
    if (this.data.busy) return
    const that = this
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['xlsx', 'xls', 'csv', 'txt'],
      success: function (res) {
        const f = res && res.tempFiles && res.tempFiles[0]
        if (!f || !f.path) return
        that.setData({ busy: true, fileName: f.name || '' })
        that.readPickedFile(f.path, f.name || '')
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || ''
        if (msg.indexOf('cancel') < 0) wx.showToast({ title: '没能选文件', icon: 'none' })
      }
    })
  },

  // 读选中的文件。**读两次是有意的**：
  //   第一次不传 encoding（文档说这样拿到 ArrayBuffer，字节齐全）
  //   第一次拿回来的东西如果归一之后是空的，就换 `encoding: 'binary'` 再读一次
  //     —— 那是"每个字符一个字节"的字符串，我们同样能解。
  // 各基础库/开发者工具对"不传 encoding"的返回形态并不统一，
  // 与其猜哪一个是权威，不如两条路都走一遍：能拿到字节就行。
  readPickedFile: function (path, name) {
    const that = this
    const fs = wx.getFileSystemManager()

    function usable(data) {
      try { return text.toBytes(data).length > 0 } catch (e) { return false }
    }
    function done(data, how) {
      that._readHow = how
      that.analyze({ bytes: data, fileName: name })
    }
    function giveUp(first, second) {
      that.setData({ busy: false })
      wx.showModal({
        title: '读不了这个文件',
        content: '两次读取都没拿到内容。\n第一次（二进制）：' + text.describe(first) +
          '\n第二次（binary）：' + text.describe(second) +
          '\n\n如果是从微信聊天里选的，先确认文件已经下载完（点开过一次、能正常查看）。',
        showCancel: false
      })
    }

    fs.readFile({
      filePath: path,
      success: function (r) {
        if (usable(r && r.data)) return done(r.data, 'arraybuffer')
        fs.readFile({
          filePath: path,
          encoding: 'binary',     // 拿"每字符一字节"的字符串，一样能解
          success: function (r2) {
            if (usable(r2 && r2.data)) return done(r2.data, 'binary')
            giveUp(r && r.data, r2 && r2.data)
          },
          fail: function () { giveUp(r && r.data, '(binary 读取失败)') }
        })
      },
      fail: function (err) {
        that.setData({ busy: false })
        wx.showModal({
          title: '读不了这个文件',
          content: ((err && err.errMsg) || '') +
            '\n\n如果是从微信聊天里选的，先确认文件已经下载完（点开过一次、能正常查看）。',
          showCancel: false
        })
      }
    })
  },

  // 粘贴通道：iOS 上不用解压、不用管编码，是最省事的一条路
  onPaste: function () {
    const that = this
    wx.showModal({
      title: '从剪贴板粘贴',
      content: '先在其他地方把账单表格（含表头那一行）复制好，再点确定。',
      confirmText: '粘贴',
      success: function (res) {
        if (!res.confirm) return
        wx.getClipboardData({
          success: function (r) {
            const text = (r && r.data) || ''
            if (!text.trim()) {
              return wx.showModal({ title: '剪贴板是空的', content: '先复制账单内容再试。', showCancel: false })
            }
            that.setData({ busy: true, fileName: '（粘贴）' })
            that.analyze({ text: text })
          },
          fail: function () {
            wx.showToast({ title: '读不到剪贴板', icon: 'none' })
          }
        })
      }
    })
  },

  analyze: function (source) {
    const that = this
    // 存住来源：修完开户日要拿同一份内容重新分析一遍（见 onFixOpening）
    this._source = source
    // analyze 是同步的，但大文件解压要几百毫秒 —— 先让"正在解析"画出来
    setTimeout(function () {
      let model = null
      try {
        model = importer.analyze(source)
      } catch (e) {
        model = { ok: false, error: '解析时出错了：' + ((e && e.message) || '') }
      }
      that.setData({ busy: false })
      if (!model.ok) {
        return wx.showModal({ title: '读不了这份账单', content: model.error || '', showCancel: false })
      }
      that._decisions = {}
      that.setData({ stage: 'preview', balanceValues: {} })
      that.paint(model)
    }, 30)
  },

  // ============================================================
  // 第二步：看一遍、改一改
  // ============================================================

  // 把一份模型画到界面上。**只此一处** ——
  // 散着写 setData 的话，早晚有一处忘了带 openingConflicts（那栏就是冲突提示），
  // 表现是"按提示修好了、提示还挂着"。
  paint: function (model) {
    this.setData({
      model: model,
      rows: model.rows,
      hints: model.accountHints,
      stats: model.stats,
      openingConflicts: model.openingConflicts || []
    })
    this.buildBalanceInputs()
    return model
  },

  // 重新算一遍预览（把用户的选择传回去）
  recompute: function (decisions) {
    this._decisions = Object.assign({}, this._decisions, decisions)
    // ⚠️ learnedCats 每次都要重算并带上：**它是"同商家跟着变"的全部实现**。
    // 用户改一笔，下一行同商家的自动跟着走 —— 一份账单里同一个商家重复几十次
    // 是常态（一个宿舍楼的淋浴 17 笔），一笔一笔点是不可能点完的。
    // 每次都把完整选择集传回去。只传本次动作会丢掉之前的账户映射、逐行账户或
    // 勾选决定；例如改完账户再改分类时，重算会把账户恢复成最初的自动猜测。
    const d = Object.assign({}, this._decisions, { learnedCats: this.learnedCategories() })
    const model = importer.applyDecisions(this.data.model, d)
    this._decisions = this._decisions || {}
    return this.paint(model)
  },

  // 「这批里你已经定过分类的商家」：{ 归一化商家名: 分类名 }
  //
  // 从用户的每次改动**现推**，不存额外状态 —— 存了就要同步，同步就会不同步。
  // 键用 categorizer.normName(note)：和 utils/categorizer.js 的 buildHistory
  // 用的是同一个键，于是"这次跟着变"和"下次导入直接记住"是同一套语义。
  learnedCategories: function () {
    const map = {}
    const catOf = (this._decisions && this._decisions.categoryOf) || {}
    const rows = this.data.rows || []
    Object.keys(catOf).forEach(function (k) {
      const name = catOf[k]
      if (!name) return                      // 用户清空了分类 → 不参与跟随
      const idx = Number(k)
      let row = null
      for (let i = 0; i < rows.length; i++) if (rows[i].index === idx) { row = rows[i]; break }
      if (!row) return
      // ⚠️ 用 summary 不是 note：账单行的 note 是"备注"那一列（通常是空的），
      // 商家的名字在 summary 里，而**落库时 note 存的就是 summary**（见 importer.commit）。
      // 两边同源，所以"这次跟着变"和"下次导入直接记住"用的是同一个键。
      const key = categorizer.groupKey(row.summary || row.note)
      if (key) map[key] = name
    })
    return map
  },

  onToggleRow: function (e) {
    const i = Number(e.currentTarget.dataset.index)
    const row = this.data.rows[i]
    if (!row) return
    // 不计收支的行不能勾 —— 它需要两个账户，账单里只有一个（原因见适配器）
    if (row.status === 'skip') {
      return wx.showToast({ title: '这行是不计收支的，请手动记', icon: 'none', duration: 1800 })
    }
    if (row.status === 'invalid') {
      return wx.showToast({ title: '这行读不出日期或金额', icon: 'none', duration: 1800 })
    }
    const include = Object.assign({}, this._decisions && this._decisions.include)
    include[i] = !row.include
    this.recompute({ include: include })
  },

  // 点「账户对应」里的某一档 → 打开选择弹层。
  // 弹层里**既能选已有账户，也能直接新建** —— 这是关键：
  // 账单里的"建设银行储蓄卡(5851)"往往是一个你还没建的账户，
  // 而原来的做法只让你从已有账户里挑，于是只能退出去建好了再回来（还得重新分析一遍）。
  onPickHintAccount: function (e) {
    const hint = e.currentTarget.dataset.hint
    const hints = this.data.hints || []
    let info = null
    for (let i = 0; i < hints.length; i++) if (hints[i].hint === hint) info = hints[i]
    this.setData({
      showPick: true,
      pickMode: 'hint',
      pickRowIndex: -1,
      pickHint: hint,
      pickHintLabel: info ? info.label : hint,
      pickHintCount: info ? info.count : 0,
      pickHintAmount: info ? info.amountText : '',
      // 新建时的默认名字：去掉 "（尾号5851）" 这种括号内容，留着它当账户名太长了
      pickNewName: String(hint || '').replace(/[（(][^）)]*[）)]/g, '').trim() || '新账户'
    })
  },

  // 点**某一行**上的账户名 → 只改这一笔的账户。
  //
  // 【为什么行级也要有】按"支付方式"整档改是常态，但总有那么几笔例外：
  // 同一张卡里混着几笔其实是另一个账户的（副卡、帮别人付、家里人的卡）。
  // 整档改会把绝大多数改错，逐笔改才是对的粒度。
  // 行级指定**优先于**整档（见 utils/importer.js 的 applyAccountMap）。
  onPickRowAccount: function (e) {
    const i = Number(e.currentTarget.dataset.index)
    const row = (this.data.rows || []).filter(function (r) { return r.index === i })[0]
    if (!row) return
    if (row.rawScene === 'transfer') {
      return wx.showToast({ title: '转账有两个账户，在上面的「账户对应」里按档配', icon: 'none', duration: 2200 })
    }
    const hint = row.accountHint || ''
    this.setData({
      showPick: true,
      pickMode: 'row',
      pickRowIndex: i,
      pickHint: hint,
      pickHintLabel: row.summary || '这一笔',
      pickHintCount: 1,
      pickHintAmount: row.amountText,
      pickNewName: String(hint || '').replace(/[（(][^）)]*[）)]/g, '').trim() || '新账户'
    })
  },

  // 弹层里的账户被点了。按模式分流：整档 / 单笔。
  onPickAccount: function (e) {
    const acc = this.data.model.accounts[Number(e.currentTarget.dataset.index)]
    if (!acc) return
    if (this.data.pickMode === 'row') {
      this.applyRowAccount(this.data.pickRowIndex, acc.id)
      this.setData({ showPick: false })
      return
    }
    this.applyHintMap(this.data.pickHint, acc.id)
    this.setData({ showPick: false })
  },

  // 把"这一笔"改回**按支付方式那一档**（去掉单独指定）。
  onClearRowAccount: function () {
    this.applyRowAccount(this.data.pickRowIndex, '')
    this.setData({ showPick: false })
    wx.showToast({ title: '改回按「支付方式」那一档', icon: 'none', duration: 1600 })
  },

  applyRowAccount: function (index, accountId) {
    const rowAcc = Object.assign({}, this._decisions && this._decisions.rowAccount)
    rowAcc[index] = accountId
    this.recompute({ rowAccount: rowAcc })
  },

  onPickNewName: function (e) {
    this.setData({ pickNewName: e.detail.value })
  },

  // 从"支付方式"的名字猜账户种类。只是**默认值**，用户随时能在账户页改。
  // ⚠️ 信用卡/花呗这类是**负债**，建错了会让净资产正好差两倍 —— 所以这里必须区分。
  guessKind: function (hint) {
    const h = String(hint || '')
    if (/信用卡|花呗|白条|京东白条/.test(h)) return { type: 'liability', kind: 'credit' }
    if (/微信|零钱/.test(h)) return { type: 'asset', kind: 'wechat' }
    if (/支付宝/.test(h)) return { type: 'asset', kind: 'alipay' }
    if (/银行|卡/.test(h)) return { type: 'asset', kind: 'bank' }
    return { type: 'asset', kind: 'cash' }
  },

  onCreateAndPick: function () {
    const name = String(this.data.pickNewName || '').trim()
    if (!name) return wx.showToast({ title: '先写个名字', icon: 'none' })
    const g = this.guessKind(this.data.pickHint)
    const r = ops.addAccount({ name: name, type: g.type, kind: g.kind, openingDate: this.data.today })
    if (!r.ok) return wx.showModal({ title: '没能新建', content: r.message || '', showCancel: false })

    // 账户列表是开始分析时抓的快照，新建之后要刷新它（否则选不到新账户、名字也显示不出来）
    const accounts = store.getAccounts().filter(function (a) { return !a.archived })
    this.setData({
      showPick: false,
      model: Object.assign({}, this.data.model, { accounts: accounts })
    })
    if (this.data.pickMode === 'row') this.applyRowAccount(this.data.pickRowIndex, r.account.id)
    else this.applyHintMap(this.data.pickHint, r.account.id)
    wx.showToast({ title: '建好了：' + name, icon: 'none', duration: 1400 })
  },

  // 把"某一档支付方式 → 某个账户"记下来并重算预览
  applyHintMap: function (hint, accountId) {
    const map = Object.assign({}, this._decisions && this._decisions.accountMap)
    map[hint] = accountId
    this.recompute({ accountMap: map })
  },

  onClosePickHint: function () {
    this.setData({ showPick: false })
  },

  // ---- 分类编辑 ----
  onOpenCat: function (e) {
    const i = Number(e.currentTarget.dataset.index)
    const row = this.data.rows[i]
    if (!row || row.status === 'skip') return
    const kind = (row.rawScene === 'income') ? 'income' : 'expense'
    const cats = (this.data.model.categories || []).filter(function (c) { return c && c.kind === kind })
    const recent = (this.data.model.settings && this.data.model.settings.recentCategories) || []
    cats.sort(function (a, b) {
      const ar = recent.indexOf(a.name), br = recent.indexOf(b.name)
      if (ar >= 0 && br >= 0) return ar - br
      if (ar >= 0) return -1
      if (br >= 0) return 1
      return (Number(a.order) || 0) - (Number(b.order) || 0)
    })
    this.setData({
      showCatSheet: true,
      catSheetIndex: i,
      catSheetSummary: row.summary || '这笔记',
      catOptions: cats.map(function (c) {
        return { name: c.name, active: c.name === row.category }
      })
    })
  },

  onPickCat: function (e) {
    const name = e.currentTarget.dataset.name || ''
    const i = this.data.catSheetIndex
    if (i < 0) return
    const cat = Object.assign({}, this._decisions && this._decisions.categoryOf)
    cat[i] = name
    this.setData({ showCatSheet: false, catSheetIndex: -1 })
    this.recompute({ categoryOf: cat })
  },

  onCloseCatSheet: function () {
    this.setData({ showCatSheet: false, catSheetIndex: -1 })
  },

  onNoop: function () {},

  // 点状态标签看完整原因。列表里只放得下一句短标签，
  // 而"疑似重复"这类判断用户需要看到依据才敢决定勾不勾。
  onShowReason: function (e) {
    const i = Number(e.currentTarget.dataset.index)
    const row = (this.data.rows || []).filter(function (r) { return r.index === i })[0]
    if (!row) return
    wx.showModal({
      title: '第 ' + row.rowNumber + ' 行 · ' + (row.statusLabel || ''),
      content: (row.reason || '没有更多说明') + '\n\n' +
        row.dateLabel + ' · ' + row.summary + ' · ' + row.amountText,
      showCancel: false
    })
  },

  // ---- 批量操作 ----
  onSelectAll: function () {
    const include = Object.assign({}, this._decisions && this._decisions.include)
    this.data.rows.forEach(function (r) {
      if (r.status !== 'skip' && r.status !== 'invalid') include[r.index] = true
    })
    this.recompute({ include: include })
    wx.showToast({ title: '全勾上了（包括疑似重复，看清再导）', icon: 'none', duration: 1800 })
  },

  onSelectClear: function () {
    const include = {}
    this.data.rows.forEach(function (r) { include[r.index] = false })
    this.recompute({ include: include })
  },

  onSelectReady: function () {
    const include = {}
    this.data.rows.forEach(function (r) { include[r.index] = (r.status === 'new') })
    this.recompute({ include: include })
  },

  // ---- 对账：填"现在有多少"，反推期初 ----
  //
  // 【为什么放在导入这一步】导入的是过去几个月的账，用户知道自己**现在**有多少钱
  // （打开手机银行就看见了），不知道三个月前那天有多少。
  // 让他自己算「期初 = 现在 − 流水」正是这个应用该替他做的事。
  // 反推的算法在 utils/importer.js 的 balancePatches 里，是余额定义的直接解。

  // 要填的账户 = 这批勾选的行里用到的账户。
  // 每次重算都重建这个列表，但**保留用户已经敲进去的值** ——
  // 否则改一下勾选，填好的数字就被清空了。
  buildBalanceInputs: function () {
    const rows = this.data.rows || []
    const values = this.data.balanceValues || {}
    const seen = {}
    const out = []
    const byId = {}
    store.getAccounts().forEach(function (a) { byId[a.id] = a })
    const that = this
    // ⚠️ 转账行**没有 accountId**，它的两侧在 fromAccountId / toAccountId ——
    // 只认 accountId 的话，"只在转账里出现过"的账户就永远不出现余额输入框。
    // 踩到的例子就是"支付宝小荷包"：它是 3 笔转入的目标，钱真的会进去，
    // 但用户在导入页**没法告诉程序那里面现在有多少**（余额只能靠流水推）。
    const accountIdsOf = function (r) {
      if (r.rawScene === 'transfer') return [r.fromAccountId, r.toAccountId]
      return [r.accountId]
    }
    rows.forEach(function (r) {
      if (!r.include || r.status === 'skip') return
      accountIdsOf(r).forEach(function (accountId) {
        if (!accountId || seen[accountId]) return
        seen[accountId] = true
        // ⚠️ **预填成程序当前算出来的余额**，而不是留空。
        // 留空的话用户不知道"留空会发生什么"，而且第二次导入时还得重新敲一遍。
        // 预填之后语义一目了然：这就是程序认为你现在有多少 —— 不对就改掉它。
        // （预填值和"留空"的默认值本来就是同一个数：账户此刻的余额）
        let v = values[accountId]
        if (v === undefined || v === '') {
          const a = byId[accountId]
          if (a) {
            try {
              const asOf = that.data.today || date.todayStr()
              v = money.toPlainYuan(stats.scalarOf(a, store.getLiveTransactions(), asOf))
            } catch (e) { v = '' }
          }
        }
        const acc = byId[accountId]
        out.push({
          accountId: accountId,
          name: (acc && acc.name) || '账户',
          value: v === undefined ? '' : v
        })
      })
    })
    this.setData({ balanceInputs: out })
  },

  onBalanceInput: function (e) {
    const id = e.currentTarget.dataset.accountId
    const values = Object.assign({}, this.data.balanceValues)
    values[id] = e.detail.value
    this.setData({ balanceValues: values })
  },

  // 只做解析（**不改任何东西**）：把用户填的金额变成 { 账户id: 分 }。
  // 反推期初要等导入落库之后再做 —— Σ 里必须包含刚导进来的那些账。
  //
  // ⚠️ 读的是 balanceValues（bindinput 每敲一下写进去的），**不是** balanceInputs[i].value：
  // 后者是 paint 那一刻的预填值，用户敲字不会改它。早先这里读错了地方，
  // 症状是"填了 7777.77，导完还是预填的那个数"——而新建账户的预填正是 0.00，
  // 于是导完账户页余额全成了 0.00，资产也一样（用户 2026-10-12 报的就是这个）。
  // （反过来让 bindinput 去改 balanceInputs[i].value 也行，但那是在打字时 setData
  // 回写输入框自己的值，容易把光标顶到末尾；读 balanceValues 更稳。）
  collectBalanceActuals: function () {
    const values = this.data.balanceValues || {}
    const actuals = {}
    let bad = 0
    ;(this.data.balanceInputs || []).forEach(function (x) {
      // 没敲过的框用预填值 —— 它本来就等于"账户此刻的余额"，两者同义
      const raw = (values[x.accountId] !== undefined) ? values[x.accountId] : x.value
      const s = String(raw == null ? '' : raw).trim()
      if (!s) return
      const cents = money.balanceCentsOf(s)
      if (cents === null) { bad++; return }
      actuals[x.accountId] = cents
    })
    if (bad) return { ok: false, message: '有 ' + bad + ' 个账户的余额填得不对（可以填 0 或负数）' }
    return { ok: true, actuals: actuals }
  },

  // 开户日冲突：一键把期初日期往前挪
  onFixOpening: function () {
    const list = this.data.openingConflicts || []
    if (!list.length) return
    const that = this
    const names = list.map(function (x) { return '「' + x.name + '」(' + x.openingDate + ' → ' + x.earliest + ')' }).join('\n')
    wx.showModal({
      title: '把期初日期往前挪？',
      content: '这些账户的期初日期比账单里的最早一笔还晚，那之前的账会被拒绝导入：\n' + names +
        '\n\n挪到账单最早那天之前就能导了。这会改变这些账户的历史余额。',
      confirmText: '挪过去',
      success: function (res) {
        if (!res.confirm) return
        let failed = 0
        list.forEach(function (x) {
          // 期初日期要往前挪到"最早那笔的前一天"，这样当天就能生效
          const r = ops.updateAccount(x.accountId, { openingDate: x.earliest })
          if (!r.ok) failed++
        })
        if (failed) wx.showModal({ title: '有 ' + failed + ' 个账户没改成', content: '去账户页手动改期初日期。', showCancel: false })
        // 重新分析一遍（账户变了），但**保留用户已经配好的账户映射** ——
        // 清掉的话等于让他把刚才那些「账户对应」重配一遍，纯属白干。
        const fresh = importer.analyze(that._source || {})
        if (fresh.ok) that.paint(importer.applyDecisions(fresh, that._decisions || {}))
      }
    })
  },

  onCancelPreview: function () {
    this.setData({
      stage: 'pick', model: null, rows: [], hints: [], stats: {},
      openingConflicts: [], lastResult: null
    })
    this._decisions = {}
  },

  // ============================================================
  // 第三步：落库
  // ============================================================

  onCommit: function () {
    if (this.data.busy) return
    const stats = this.data.stats
    const picked = stats.picked || 0
    if (!picked) {
      return wx.showModal({ title: '一笔都没勾', content: '至少勾一笔再导。', showCancel: false })
    }
    if (stats.noAccount) {
      return wx.showModal({
        title: '还有 ' + stats.noAccount + ' 行没选账户',
        content: '在上面「账户对应」里把这些支付方式对上账户，或者把那些行取消勾选。',
        showCancel: false
      })
    }
    // ⚠️ 开户日冲突**不再需要用户做任何事** —— doCommit 里会自动把期初日期挪到账单之前，
    // 并保持"现在的余额"不变。用户只知道"我现在有多少钱"，
    // 期初日期和期初余额都是程序该算出来的中间量。
    const that = this
    wx.showModal({
      title: '导入 ' + picked + ' 笔？',
      content: '会作为一个批次写入，之后可以整批撤销。' +
        (stats.suspect ? '\n\n其中不含 ' + stats.suspect + ' 笔疑似重复（默认没勾）。' : ''),
      confirmText: '导入',
      success: function (res) {
        if (!res.confirm) return
        that.doCommit()
      }
    })
  },

  doCommit: function () {
    const that = this
    // 先把用户填的余额解析一遍 —— 填错了要在导入**之前**拦下来，
    // 不能导完 289 笔才发现余额那栏写错了
    const bal = this.collectBalanceActuals()
    if (!bal.ok) return wx.showModal({ title: '余额那栏有问题', content: bal.message, showCancel: false })

    this.setData({ busy: true })
    setTimeout(function () {
      // ============================================================
      // 【账户余额的唯一真相：现在的余额】
      //
      // 总原则：**导入历史不该改变"你现在有多少钱"** —— 它只该解释这些钱是怎么来的。
      // 所以每个账户都有一个"锚点"R：
      //   R = 用户这次填的实际余额（如果他填了） ／ 否则 = 账户此刻的余额
      // 然后：
      //   导入前 · 把期初日期挪到账单最早那笔之前，同时**保住 R**（否则更早的账会被拒）
      //   导入后 · 反推期初，让余额仍然等于 R
      // 用户不需要知道期初余额和期初日期 —— 那是程序该算的中间量。
      // ============================================================
      const accountById = {}
      store.getAccounts().forEach(function (a) { accountById[a.id] = a })
      const used = importer.usedAccountIds(that.data.model)
      const earliest = (that.data.stats && that.data.stats.earliestDate) || ''
      const anchors = {}
      const movedDates = []
      const anchorFailed = []

      used.forEach(function (id) {
        const acc = accountById[id]
        if (!acc) return
        // 用户填了就用用户的，没填就用"此刻的余额"（两者都是"我现在有多少钱"）
        const R = (bal.actuals[id] !== undefined)
          ? bal.actuals[id]
          : (function () { const s = stats.scalarOf(acc, store.getLiveTransactions(), that.data.today); return s })()
        anchors[id] = R
        // ① 导入前：把期初日期挪到账单之前（这一步同时会把余额保持为 R）
        const pre = ops.setCurrentBalance(id, R, { earliest: earliest })
        if (!pre.ok) anchorFailed.push(acc.name + '（' + (pre.message || '未知原因') + '）')
        else if (pre.movedDate) movedDates.push({ name: acc.name, from: pre.previousOpeningDate, to: pre.openingDate })
      })

      const r = importer.commit(that.data.model, { fileName: that.data.fileName })
      if (!r.ok) {
        that.setData({ busy: false })
        return wx.showModal({ title: '没能导入', content: r.message || '', showCancel: false })
      }

      // ② 导入后：反推期初，让"现在的余额"仍然精确等于 R。
      //    必须在导入**之后**做 —— Σ 里要包含刚导进来的这一批。
      const fixed = []
      const fixFailed = anchorFailed.slice()
      Object.keys(anchors).forEach(function (id) {
        const res = ops.setCurrentBalance(id, anchors[id])
        const acc = store.getAccounts().filter(function (a) { return a.id === id })[0]
        if (res.ok) {
          fixed.push({
            accountId: id,
            name: acc ? acc.name : id,
            actualText: money.formatCents(anchors[id]),
            openingText: money.formatCents(res.openingBalance),
            beforeText: money.formatCents(acc ? acc.openingBalance : 0)
          })
        } else {
          fixFailed.push((acc ? acc.name : id) + '（' + (res.message || '未知原因') + '）')
        }
      })

      that.setData({ busy: false })
      getApp().recheck()
      that.refreshBatches()
      that.setData({ stage: 'done', lastResult: r, balanceFixed: fixed, balanceFailed: fixFailed })

      if (r.problems && r.problems.length) {
        // 被跳过的行要能看见（需求九.6：不能把部分成功说成全部成功），
        // 但**按原因归并**：148 行报同一句话是没法看的 —— 同一类问题说一次就够，
        // 带上行数反而更有信息量（"132 行：日期早于账户「工商银行储蓄卡」的开户日"）。
        const groups = importer.summarizeProblems(r.problems)
        const lines = groups.slice(0, 4).map(function (g) {
          return (g.count > 1 ? g.count + ' 行：' : '') + g.key
        })
        if (groups.length > 4) lines.push('…还有 ' + (groups.length - 4) + ' 类问题')
        wx.showModal({
          title: '导入完成，但有 ' + r.problems.length + ' 行没进去',
          content: lines.join('\n\n') +
            '\n\n（例如第 ' + r.problems[0].rowNumber + ' 行。每一行的具体原因可以在导入页逐行看）',
          showCancel: false
        })
      } else if (fixed.length) {
        // 说清楚程序**替你算了什么** —— 用户没填期初，但他有权知道期初被推成了多少
        const lines = fixed.map(function (p) {
          return p.name + '：现在的余额 ' + p.actualText + '（期初按它反推为 ' + p.openingText + '）'
        })
        if (movedDates.length) {
          lines.push('')
          lines.push('期初日期已自动挪到账单之前：' + movedDates.map(function (m) {
            return m.name + ' ' + m.from + ' → ' + m.to
          }).join('、'))
        }
        wx.showModal({
          title: '导入完成，余额已对上',
          content: lines.join('\n'),
          showCancel: false
        })
      }
    }, 30)
  },

  onUndoBatch: function (e) {
    const id = e.currentTarget.dataset.id
    const that = this
    wx.showModal({
      title: '撤销这一批',
      content: '会把这一批导入的账全部删掉（你自己手记的账不受影响）。删掉之后还能用设置页的「撤销上一步」找回来。',
      success: function (res) {
        if (!res.confirm) return
        const r = ops.undoBatch(id)
        getApp().recheck()
        that.refreshBatches()
        wx.showModal({
          title: r.ok ? '已撤销' : '没能撤销',
          content: r.ok ? ('删掉了 ' + r.removed + ' / ' + r.total + ' 笔') : (r.message || ''),
          showCancel: false
        })
      }
    })
  },

  onRollbackPending: function () {
    const that = this
    wx.showModal({
      title: '回滚上次导入',
      content: '上次导入写到一半就中断了。回滚会尽力删掉那一批，然后重新体检账本。',
      success: function (res) {
        if (!res.confirm) return
        const r = ops.rollbackPendingImport()
        getApp().recheck()
        that.refreshBatches()
        wx.showModal({
          title: r.uncertain ? '需要你核对' : (r.ok ? '已处理' : '没能回滚'),
          content: r.message || ('删掉了 ' + (r.removed || 0) + ' / ' + (r.total || 0) + ' 笔'),
          showCancel: false
        })
      }
    })
  },

  onGoList: function () {
    wx.switchTab({ url: '/pages/list/list' })
  },

  onGoAccounts: function () {
    wx.navigateTo({ url: '/pages/accounts/accounts' })
  }
})
