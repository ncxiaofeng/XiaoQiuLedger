<script setup>
/**
 * src/views/ImportView.vue —— 账单导入（对应 pages/import，二级栈页）
 *
 * 三步：**选文件/粘贴 → 逐行看一遍 → 确认写入**。
 * 中间那步不能省：导入是唯一一个"一次能改几百笔账"的操作，
 * 而且账单格式千奇百怪，一列认错就是几百笔错账。所以先看清再动手。
 *
 * 【页面只做三件事】取输入、把 importer 算好的东西摆出来、把用户的选择交回去。
 * 所有判断（哪行能导、算不算重复、建议什么分类、期初怎么反推）都在
 * utils/importer.js 里，这一层**不写业务规则** —— 否则规则会分叉成两份。
 *
 * ============================================================================
 * 【三条必须守住的不变量（这一页最容易悄悄写错的地方）】
 *
 * ① `collectBalanceActuals()` 必须读 `balanceValues`（用户每敲一下写进去的），
 *    **绝不能读 `balanceInputs[i].value`** —— 后者是预填那一刻的快照，
 *    用户敲字不会改它。读错地方的症状是"填了 7777.77，导完还是预填的那个数"，
 *    而新建账户的预填正是 0.00，于是导完账户页余额全成了 0.00（用户 2026-10-12 报的就是这个）。
 *
 * ② 落库严格执行**锚点 R 的两段式**：
 *    导入前用 ops.setCurrentBalance(账户, R, { earliest }) 把期初日期挪到账单之前、
 *    同时保住 R；导入后**再**用 ops.setCurrentBalance(账户, R) 反推期初 ——
 *    Σ 里必须包含刚导进来的那批账。顺序反了余额就对不上。
 *
 * ③ `learnedCats`（同商家跟随）每次重算都要**带上完整的选择集**。
 *    只传本次动作会丢掉之前的账户映射、逐行账户或勾选决定 ——
 *    例如改完账户再改分类时，重算会把账户恢复成最初的自动猜测。
 * ============================================================================
 */
import { ref, computed, onMounted } from 'vue'
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'
import { applyTheme } from '../ui/theme-store.js'
import { showModal, showToast, askPasteText } from '../ui/dialogs.js'

const { money, date, store, importer, categorizer, stats, text, ops, pagedata } = engine

// pick（还没选文件） / preview（看一遍） / done（导完了）
const stage = ref('pick')
const busy = ref(false)
// 适配器没加载上时的提示（见 utils/importer.js 的 safeRequire）
const adapterErrors = ref([])

// 分析结果
const model = ref(null)
const rows = ref([])
const hints = ref([])
const statsRef = ref({})
const openingConflicts = ref([])
const fileName = ref('')
const lastResult = ref(null)

// 分类编辑弹层
const showCatSheet = ref(false)
const catSheetIndex = ref(-1)
const catSheetSummary = ref('')
const catOptions = ref([])

// 对账：要填的账户列表 + 用户敲进去的值（账户 id → 元字符串）
const balanceInputs = ref([])
const balanceValues = ref({})
const balanceFixed = ref([])
const balanceFailed = ref([])

// 账户选择弹层
const showPick = ref(false)
const pickHint = ref('')
const pickHintLabel = ref('')
const pickHintCount = ref(0)
const pickHintAmount = ref('')
const pickNewName = ref('')
// 'hint' = 改一整档支付方式；'row' = 只改这一笔
const pickMode = ref('hint')
const pickRowIndex = ref(-1)
const today = ref('')

// 批次
const batches = ref([])
const pendingImport = ref(null)

// 非响应式的簿记：用户的选择集、来源、文件读取方式
let decisions = {}
let source = null

const hasBatches = computed(function () { return batches.value.length > 0 })

const pickedCount = computed(function () {
  return Number((statsRef.value && statsRef.value.picked) || 0)
})

const canCommit = computed(function () {
  return !busy.value && pickedCount.value > 0
})

function refreshBatches() {
  const d = pagedata.load({ accountsOnly: true })
  const raw = store.getBatches() || []
  batches.value = raw.map(function (b) {
    return {
      id: b.id,
      label: b.label || '导入批次',
      count: (b.txIds || []).length,
      fileName: b.fileName || ''
    }
  })
  const app = wallet.getApp()
  pendingImport.value = (app && app.globalData.pendingImport) || null
  today.value = d.today
}

// ============================================================
// 第一步：拿输入
// ============================================================

/**
 * 从文件选。走 wx.chooseMessageFile（桥接层把它实现成 `<input type="file">`；
 * 原生下是系统文件选择器 —— iOS 会弹「照片 / 文件」）。
 */
function onPickFile() {
  if (busy.value) return
  wallet.wx.chooseMessageFile({
    count: 1,
    type: 'file',
    extension: ['xlsx', 'xls', 'csv', 'txt'],
    success: function (res) {
      const f = res && res.tempFiles && res.tempFiles[0]
      if (!f || !f.path) return
      busy.value = true
      fileName.value = f.name || ''
      readPickedFile(f.path, f.name || '')
    },
    fail: function (err) {
      const msg = (err && err.errMsg) || ''
      if (msg.indexOf('cancel') < 0) showToast({ title: '没能选文件' })
    }
  })
}

/**
 * 读选中的文件。**读两次是有意的**：
 *   第一次不传 encoding（文档说这样拿到 ArrayBuffer，字节齐全）
 *   归一之后如果是空的，就换 `encoding: 'binary'` 再读一次
 *     —— 那是"每个字符一个字节"的字符串，我们同样能解。
 * 各基础库/开发者工具对"不传 encoding"的返回形态并不统一，
 * 与其猜哪一个是权威，不如两条路都走一遍：能拿到字节就行。
 */
function readPickedFile(path, name) {
  const fs = wallet.wx.getFileSystemManager()

  function usable(data) {
    try { return text.toBytes(data).length > 0 } catch (e) { return false }
  }
  function done(data) { analyze({ bytes: data, fileName: name }) }
  function giveUp(first, second) {
    busy.value = false
    showModal({
      title: '读不了这个文件',
      content: '两次读取都没拿到内容。\n第一次（二进制）：' + text.describe(first) +
        '\n第二次（binary）：' + text.describe(second) +
        '\n\n如果这个文件是刚刚才拿到的，先确认它已经下载完（点开过一次、能正常查看）。',
      showCancel: false
    })
  }

  fs.readFile({
    filePath: path,
    success: function (r) {
      if (usable(r && r.data)) return done(r.data)
      fs.readFile({
        filePath: path,
        encoding: 'binary',
        success: function (r2) {
          if (usable(r2 && r2.data)) return done(r2.data)
          giveUp(r && r.data, r2 && r2.data)
        },
        fail: function () { giveUp(r && r.data, '(binary 读取失败)') }
      })
    },
    fail: function (err) {
      busy.value = false
      showModal({
        title: '读不了这个文件',
        content: ((err && err.errMsg) || '') +
          '\n\n先确认这个文件已经下载完（点开过一次、能正常查看）。',
        showCancel: false
      })
    }
  })
}

/**
 * 粘贴通道：不用解压、不用管编码，是最省事的一条路。
 *
 * ⚠️ 这里**不用** wx.getClipboardData：浏览器里它需要用户手势 + 权限，
 * 非手势触发时必定失败。桥接层的 clipboard delegate 已经把
 * "读不到就换成手动粘贴"这件事做好了（见 src/ui/dialogs.js 的 clipboardDelegate），
 * 所以这里直接调 wx.getClipboardData 就能拿到最终文本。
 * 取消时抛出的 errMsg 含 'cancel'，与 wx 的语义一致。
 */
function onPaste() {
  showModal({
    title: '从剪贴板粘贴',
    content: '先在其他地方把账单表格（含表头那一行）复制好，再点确定。',
    confirmText: '粘贴',
    success: function (res) {
      if (!res.confirm) return
      wallet.wx.getClipboardData({
        success: function (r) {
          const t = (r && r.data) || ''
          if (!String(t).trim()) {
            showModal({ title: '剪贴板是空的', content: '先复制账单内容再试。', showCancel: false })
            return
          }
          busy.value = true
          fileName.value = '（粘贴）'
          analyze({ text: t })
        },
        fail: function (err) {
          const msg = (err && err.errMsg) || ''
          if (msg.indexOf('cancel') >= 0) return       // 用户在粘贴弹层里取消了
          showToast({ title: '读不到剪贴板' })
        }
      })
    }
  })
}

/** 手动打开粘贴框（按钮上的次要入口：不经过系统剪贴板） */
async function onPasteManual() {
  const pasted = await askPasteText({
    title: '粘贴账单',
    message: '把账单表格（含表头那一行）复制好，粘贴到下面这个框里。',
    hint: '粘贴进来的内容和从文件导入走的是同一条解析流程。'
  })
  if (!pasted) return
  busy.value = true
  fileName.value = '（粘贴）'
  analyze({ text: pasted })
}

function analyze(src) {
  // 存住来源：修完开户日要拿同一份内容重新分析一遍（见 onFixOpening）
  source = src
  // analyze 是同步的，但大文件解压要几百毫秒 —— 先让"正在解析"画出来
  setTimeout(function () {
    let m = null
    try {
      m = importer.analyze(src)
    } catch (e) {
      m = { ok: false, error: '解析时出错了：' + ((e && e.message) || '') }
    }
    busy.value = false
    if (!m.ok) {
      showModal({ title: '读不了这份账单', content: m.error || '', showCancel: false })
      return
    }
    decisions = {}
    balanceValues.value = {}
    stage.value = 'preview'
    paint(m)
  }, 30)
}

// ============================================================
// 第二步：看一遍、改一改
// ============================================================

/**
 * 把一份模型画到界面上。**只此一处** ——
 * 散着写 setData 的话，早晚有一处忘了带 openingConflicts（那栏就是冲突提示），
 * 表现是"按提示修好了、提示还挂着"。
 */
function paint(m) {
  model.value = m
  rows.value = m.rows || []
  hints.value = m.accountHints || []
  statsRef.value = m.stats || {}
  openingConflicts.value = m.openingConflicts || []
  buildBalanceInputs()
  return m
}

/**
 * 重新算一遍预览（把用户的选择传回去）。
 *
 * ⚠️ learnedCats 每次都要重算并带上：**它是"同商家跟着变"的全部实现**。
 * 用户改一笔，下一行同商家的自动跟着走 —— 一份账单里同一个商家重复几十次
 * 是常态（一个宿舍楼的淋浴 17 笔），一笔一笔点是不可能点完的。
 */
function recompute(patch) {
  decisions = Object.assign({}, decisions, patch)
  const d = Object.assign({}, decisions, { learnedCats: learnedCategories() })
  const m = importer.applyDecisions(model.value, d)
  return paint(m)
}

/**
 * 「这批里你已经定过分类的商家」：{ 归一化商家名: 分类名 }
 *
 * 从用户的每次改动**现推**，不存额外状态 —— 存了就要同步，同步就会不同步。
 * 键用 categorizer.groupKey(...)：和 utils/categorizer.js 的 buildHistory
 * 用的是同一个键，于是"这次跟着变"和"下次导入直接记住"是同一套语义。
 */
function learnedCategories() {
  const map = {}
  const catOf = (decisions && decisions.categoryOf) || {}
  const list = rows.value || []
  Object.keys(catOf).forEach(function (k) {
    const name = catOf[k]
    if (!name) return                      // 用户清空了分类 → 不参与跟随
    const idx = Number(k)
    let row = null
    for (let i = 0; i < list.length; i++) if (list[i].index === idx) { row = list[i]; break }
    if (!row) return
    // ⚠️ 用 summary 不是 note：账单行的 note 是"备注"那一列（通常是空的），
    // 商家的名字在 summary 里，而**落库时 note 存的就是 summary**（见 importer.commit）。
    const key = categorizer.groupKey(row.summary || row.note)
    if (key) map[key] = name
  })
  return map
}

function onToggleRow(index) {
  const row = (rows.value || []).filter(function (r) { return r.index === index })[0]
  if (!row) return
  // 不计收支的行不能勾 —— 它需要两个账户，账单里只有一个（原因见适配器）
  if (row.status === 'skip') {
    showToast({ title: '这行是不计收支的，请手动记', duration: 1800 })
    return
  }
  if (row.status === 'invalid') {
    showToast({ title: '这行读不出日期或金额', duration: 1800 })
    return
  }
  const include = Object.assign({}, (decisions && decisions.include) || {})
  include[index] = !row.include
  recompute({ include: include })
}

// ---------- 账户对应 ----------

/**
 * 点「账户对应」里的某一档 → 打开选择弹层。
 * 弹层里**既能选已有账户，也能直接新建** —— 这是关键：
 * 账单里的"建设银行储蓄卡(5851)"往往是一个你还没建的账户，
 * 而只让你从已有账户里挑的话，只能退出去建好再回来（还得重新分析一遍）。
 */
function onPickHintAccount(hint) {
  let info = null
  const list = hints.value || []
  for (let i = 0; i < list.length; i++) if (list[i].hint === hint) info = list[i]
  showPick.value = true
  pickMode.value = 'hint'
  pickRowIndex.value = -1
  pickHint.value = hint
  pickHintLabel.value = info ? info.label : hint
  pickHintCount.value = info ? info.count : 0
  pickHintAmount.value = info ? info.amountText : ''
  // 新建时的默认名字：去掉 "（尾号5851）" 这种括号内容，留着它当账户名太长了
  pickNewName.value = String(hint || '').replace(/[（(][^）)]*[）)]/g, '').trim() || '新账户'
}

/**
 * 点**某一行**上的账户名 → 只改这一笔的账户。
 *
 * 【为什么行级也要有】按"支付方式"整档改是常态，但总有那么几笔例外：
 * 同一张卡里混着几笔其实是另一个账户的（副卡、帮别人付、家里人的卡）。
 * 整档改会把绝大多数改错，逐笔改才是对的粒度。行级指定**优先于**整档。
 */
function onPickRowAccount(index) {
  const row = (rows.value || []).filter(function (r) { return r.index === index })[0]
  if (!row) return
  if (row.rawScene === 'transfer') {
    showToast({ title: '转账有两个账户，在上面的「账户对应」里按档配', duration: 2200 })
    return
  }
  const hint = row.accountHint || ''
  showPick.value = true
  pickMode.value = 'row'
  pickRowIndex.value = index
  pickHint.value = hint
  pickHintLabel.value = row.summary || '这一笔'
  pickHintCount.value = 1
  pickHintAmount.value = row.amountText
  pickNewName.value = String(hint || '').replace(/[（(][^）)]*[）)]/g, '').trim() || '新账户'
}

function onPickAccount(acc) {
  if (!acc) return
  if (pickMode.value === 'row') {
    applyRowAccount(pickRowIndex.value, acc.id)
    showPick.value = false
    return
  }
  applyHintMap(pickHint.value, acc.id)
  showPick.value = false
}

/** 把"这一笔"改回**按支付方式那一档**（去掉单独指定） */
function onClearRowAccount() {
  applyRowAccount(pickRowIndex.value, '')
  showPick.value = false
  showToast({ title: '改回按「支付方式」那一档', duration: 1600 })
}

function applyRowAccount(index, accountId) {
  const rowAcc = Object.assign({}, (decisions && decisions.rowAccount) || {})
  rowAcc[index] = accountId
  recompute({ rowAccount: rowAcc })
}

/**
 * 从"支付方式"的名字猜账户种类。只是**默认值**，用户随时能在账户页改。
 * ⚠️ 信用卡/花呗这类是**负债**，建错了会让净资产正好差两倍 —— 所以必须区分。
 */
function guessKind(hint) {
  const h = String(hint || '')
  if (/信用卡|花呗|白条|京东白条/.test(h)) return { type: 'liability', kind: 'credit' }
  if (/微信|零钱/.test(h)) return { type: 'asset', kind: 'wechat' }
  if (/支付宝/.test(h)) return { type: 'asset', kind: 'alipay' }
  if (/银行|卡/.test(h)) return { type: 'asset', kind: 'bank' }
  return { type: 'asset', kind: 'cash' }
}

function onCreateAndPick() {
  const name = String(pickNewName.value || '').trim()
  if (!name) { showToast({ title: '先写个名字' }); return }
  const g = guessKind(pickHint.value)
  const r = ops.addAccount({ name: name, type: g.type, kind: g.kind, openingDate: today.value })
  if (!r.ok) { showModal({ title: '没能新建', content: r.message || '', showCancel: false }); return }

  // 账户列表是开始分析时抓的快照，新建之后要刷新它（否则选不到新账户、名字也显示不出来）
  const accounts = store.getAccounts().filter(function (a) { return !a.archived })
  model.value = Object.assign({}, model.value, { accounts: accounts })
  showPick.value = false
  if (pickMode.value === 'row') applyRowAccount(pickRowIndex.value, r.account.id)
  else applyHintMap(pickHint.value, r.account.id)
  showToast({ title: '建好了：' + name, duration: 1400 })
}

/** 把"某一档支付方式 → 某个账户"记下来并重算预览 */
function applyHintMap(hint, accountId) {
  const map = Object.assign({}, (decisions && decisions.accountMap) || {})
  map[hint] = accountId
  recompute({ accountMap: map })
}

function onClosePickHint() {
  showPick.value = false
}

// ---------- 分类编辑 ----------

function onOpenCat(index) {
  const row = (rows.value || []).filter(function (r) { return r.index === index })[0]
  if (!row || row.status === 'skip') return
  const kind = (row.rawScene === 'income') ? 'income' : 'expense'
  const cats = ((model.value && model.value.categories) || []).filter(function (c) {
    return c && c.kind === kind
  })
  const recent = (model.value && model.value.settings && model.value.settings.recentCategories) || []
  cats.sort(function (a, b) {
    const ar = recent.indexOf(a.name)
    const br = recent.indexOf(b.name)
    if (ar >= 0 && br >= 0) return ar - br
    if (ar >= 0) return -1
    if (br >= 0) return 1
    return (Number(a.order) || 0) - (Number(b.order) || 0)
  })
  showCatSheet.value = true
  catSheetIndex.value = index
  catSheetSummary.value = row.summary || '这笔记'
  catOptions.value = cats.map(function (c) {
    return { name: c.name, active: c.name === row.category }
  })
}

function onPickCat(name) {
  const i = catSheetIndex.value
  if (i < 0) return
  const cat = Object.assign({}, (decisions && decisions.categoryOf) || {})
  cat[i] = name || ''
  showCatSheet.value = false
  catSheetIndex.value = -1
  recompute({ categoryOf: cat })
}

function onCloseCatSheet() {
  showCatSheet.value = false
  catSheetIndex.value = -1
}

/**
 * 点状态标签看完整原因。列表里只放得下一句短标签，
 * 而"疑似重复"这类判断用户需要看到依据才敢决定勾不勾。
 */
function onShowReason(index) {
  const row = (rows.value || []).filter(function (r) { return r.index === index })[0]
  if (!row) return
  showModal({
    title: '第 ' + row.rowNumber + ' 行 · ' + (row.statusLabel || ''),
    content: (row.reason || '没有更多说明') + '\n\n' +
      row.dateLabel + ' · ' + row.summary + ' · ' + row.amountText,
    showCancel: false
  })
}

// ---------- 批量勾选 ----------

function onSelectAll() {
  const include = Object.assign({}, (decisions && decisions.include) || {})
  ;(rows.value || []).forEach(function (r) {
    if (r.status !== 'skip' && r.status !== 'invalid') include[r.index] = true
  })
  recompute({ include: include })
  showToast({ title: '全勾上了（包括疑似重复，看清再导）', duration: 1800 })
}

function onSelectClear() {
  const include = {}
  ;(rows.value || []).forEach(function (r) { include[r.index] = false })
  recompute({ include: include })
}

function onSelectReady() {
  const include = {}
  ;(rows.value || []).forEach(function (r) { include[r.index] = (r.status === 'new') })
  recompute({ include: include })
}

// ---------- 对账：填"现在有多少"，反推期初 ----------
//
// 【为什么放在导入这一步】导入的是过去几个月的账，用户知道自己**现在**有多少钱
// （打开手机银行就看见了），不知道三个月前那天有多少。
// 让他自己算「期初 = 现在 − 流水」正是这个应用该替他做的事。

/**
 * 要填的账户 = 这批勾选的行里用到的账户。
 * 每次重算都重建这个列表，但**保留用户已经敲进去的值** ——
 * 否则改一下勾选，填好的数字就被清空了。
 */
function buildBalanceInputs() {
  const list = rows.value || []
  const values = balanceValues.value || {}
  const seen = {}
  const out = []
  const byId = {}
  store.getAccounts().forEach(function (a) { byId[a.id] = a })

  // ⚠️ 转账行**没有 accountId**，它的两侧在 fromAccountId / toAccountId ——
  // 只认 accountId 的话，"只在转账里出现过"的账户就永远不出现余额输入框。
  // 踩到的例子就是"支付宝小荷包"：它是 3 笔转入的目标，钱真的会进去，
  // 但用户在导入页**没法告诉程序那里面现在有多少**（余额只能靠流水推）。
  function accountIdsOf(r) {
    if (r.rawScene === 'transfer') return [r.fromAccountId, r.toAccountId]
    return [r.accountId]
  }

  list.forEach(function (r) {
    if (!r.include || r.status === 'skip') return
    accountIdsOf(r).forEach(function (accountId) {
      if (!accountId || seen[accountId]) return
      seen[accountId] = true
      // ⚠️ **预填成程序当前算出来的余额**，而不是留空。
      // 留空的话用户不知道"留空会发生什么"，而且第二次导入时还得重新敲一遍。
      // 预填之后语义一目了然：这就是程序认为你现在有多少 —— 不对就改掉它。
      let v = values[accountId]
      if (v === undefined || v === '') {
        const a = byId[accountId]
        if (a) {
          try {
            const asOf = today.value || date.todayStr()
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
  balanceInputs.value = out
}

function onBalanceInput(accountId, evt) {
  const v = evt && evt.target ? evt.target.value : ''
  balanceValues.value = Object.assign({}, balanceValues.value, { [accountId]: v })
}

/**
 * 只做解析（**不改任何东西**）：把用户填的金额变成 { 账户id: 分 }。
 * 反推期初要等导入落库之后再做 —— Σ 里必须包含刚导进来的那些账。
 *
 * ⚠️⚠️ 读的是 `balanceValues`（bindinput 每敲一下写进去的），
 * **不是** `balanceInputs[i].value`：后者是 paint 那一刻的预填值，用户敲字不会改它。
 * 早先这里读错了地方，症状是"填了 7777.77，导完还是预填的那个数"——
 * 而新建账户的预填正是 0.00，于是导完账户页余额全成了 0.00，资产也一样。
 * （反过来让输入事件去改 balanceInputs[i].value 也行，但那是在打字时把输入框
 * 自己的值再写回去，容易把光标顶到末尾；读 balanceValues 更稳。）
 */
function collectBalanceActuals() {
  const values = balanceValues.value || {}
  const actuals = {}
  let bad = 0
  ;(balanceInputs.value || []).forEach(function (x) {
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
}

/** 开户日冲突：一键把期初日期往前挪 */
function onFixOpening() {
  const list = openingConflicts.value || []
  if (!list.length) return
  const names = list.map(function (x) {
    return '「' + x.name + '」(' + x.openingDate + ' → ' + x.earliest + ')'
  }).join('\n')
  showModal({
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
      if (failed) {
        showModal({ title: '有 ' + failed + ' 个账户没改成', content: '去账户页手动改期初日期。', showCancel: false })
      }
      // 重新分析一遍（账户变了），但**保留用户已经配好的账户映射** ——
      // 清掉的话等于让他把刚才那些「账户对应」重配一遍，纯属白干。
      const fresh = importer.analyze(source || {})
      if (fresh.ok) paint(importer.applyDecisions(fresh, decisions || {}))
    }
  })
}

function onCancelPreview() {
  stage.value = 'pick'
  model.value = null
  rows.value = []
  hints.value = []
  statsRef.value = {}
  openingConflicts.value = []
  lastResult.value = null
  balanceInputs.value = []
  balanceValues.value = {}
  balanceFixed.value = []
  balanceFailed.value = []
  decisions = {}
}

// ============================================================
// 第三步：落库
// ============================================================

function onCommit() {
  if (busy.value) return
  const s = statsRef.value || {}
  const picked = s.picked || 0
  if (!picked) {
    showModal({ title: '一笔都没勾', content: '至少勾一笔再导。', showCancel: false })
    return
  }
  if (s.noAccount) {
    showModal({
      title: '还有 ' + s.noAccount + ' 行没选账户',
      content: '在上面「账户对应」里把这些支付方式对上账户，或者把那些行取消勾选。',
      showCancel: false
    })
    return
  }
  // ⚠️ 开户日冲突**不再需要用户做任何事** —— doCommit 里会自动把期初日期挪到账单之前，
  // 并保持"现在的余额"不变。用户只知道"我现在有多少钱"，
  // 期初日期和期初余额都是程序该算出来的中间量。
  showModal({
    title: '导入 ' + picked + ' 笔？',
    content: '会作为一个批次写入，之后可以整批撤销。' +
      (s.suspect ? '\n\n其中不含 ' + s.suspect + ' 笔疑似重复（默认没勾）。' : ''),
    confirmText: '导入',
    success: function (res) {
      if (!res.confirm) return
      doCommit()
    }
  })
}

function doCommit() {
  // 先把用户填的余额解析一遍 —— 填错了要在导入**之前**拦下来，
  // 不能导完几百笔才发现余额那栏写错了
  const bal = collectBalanceActuals()
  if (!bal.ok) {
    showModal({ title: '余额那栏有问题', content: bal.message, showCancel: false })
    return
  }

  busy.value = true
  setTimeout(function () {
    // ============================================================
    // 【账户余额的唯一真相：现在的余额】
    //
    // 总原则：**导入历史不该改变"你现在有多少钱"** —— 它只该解释这些钱是怎么来的。
    // 所以每个账户都有一个"锚点"R：
    //   R = 用户这次填的实际余额（如果他填了）／ 否则 = 账户此刻的余额
    // 然后：
    //   导入前 · 把期初日期挪到账单最早那笔之前，同时**保住 R**（否则更早的账会被拒）
    //   导入后 · 反推期初，让余额仍然等于 R
    // ============================================================
    const accountById = {}
    store.getAccounts().forEach(function (a) { accountById[a.id] = a })
    const used = importer.usedAccountIds(model.value)
    const earliest = (statsRef.value && statsRef.value.earliestDate) || ''
    const anchors = {}
    const movedDates = []
    const anchorFailed = []

    used.forEach(function (id) {
      const acc = accountById[id]
      if (!acc) return
      // 用户填了就用用户的，没填就用"此刻的余额"（两者都是"我现在有多少钱"）
      const R = (bal.actuals[id] !== undefined)
        ? bal.actuals[id]
        : stats.scalarOf(acc, store.getLiveTransactions(), today.value)
      anchors[id] = R
      // ① 导入前：把期初日期挪到账单之前（这一步同时会把余额保持为 R）
      const pre = ops.setCurrentBalance(id, R, { earliest: earliest })
      if (!pre.ok) {
        anchorFailed.push(acc.name + '（' + (pre.message || '未知原因') + '）')
      } else if (pre.movedDate) {
        movedDates.push({ name: acc.name, from: pre.previousOpeningDate, to: pre.openingDate })
      }
    })

    const r = importer.commit(model.value, { fileName: fileName.value })
    if (!r.ok) {
      busy.value = false
      showModal({ title: '没能导入', content: r.message || '', showCancel: false })
      return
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

    busy.value = false
    wallet.getApp().recheck()
    refreshBatches()
    stage.value = 'done'
    lastResult.value = r
    balanceFixed.value = fixed
    balanceFailed.value = fixFailed

    if (r.problems && r.problems.length) {
      // 被跳过的行要能看见（不能把部分成功说成全部成功），
      // 但**按原因归并**：148 行报同一句话是没法看的 ——
      // 同一类问题说一次就够，带上行数反而更有信息量。
      const groups = importer.summarizeProblems(r.problems)
      const lines = groups.slice(0, 4).map(function (g) {
        return (g.count > 1 ? g.count + ' 行：' : '') + g.key
      })
      if (groups.length > 4) lines.push('…还有 ' + (groups.length - 4) + ' 类问题')
      showModal({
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
      showModal({
        title: '导入完成，余额已对上',
        content: lines.join('\n'),
        showCancel: false
      })
    }
  }, 30)
}

// ---------- 批次 ----------

function onUndoBatch(id) {
  showModal({
    title: '撤销这一批',
    content: '会把这一批导入的账全部删掉（你自己手记的账不受影响）。删掉之后还能用设置页的「撤销上一步」找回来。',
    success: function (res) {
      if (!res.confirm) return
      const r = ops.undoBatch(id)
      wallet.getApp().recheck()
      refreshBatches()
      showModal({
        title: r.ok ? '已撤销' : '没能撤销',
        content: r.ok ? ('删掉了 ' + r.removed + ' / ' + r.total + ' 笔') : (r.message || ''),
        showCancel: false
      })
    }
  })
}

function onRollbackPending() {
  showModal({
    title: '回滚上次导入',
    content: '上次导入写到一半就中断了。回滚会尽力删掉那一批，然后重新体检账本。',
    success: function (res) {
      if (!res.confirm) return
      const r = ops.rollbackPendingImport()
      wallet.getApp().recheck()
      refreshBatches()
      showModal({
        title: r.uncertain ? '需要你核对' : (r.ok ? '已处理' : '没能回滚'),
        content: r.message || ('删掉了 ' + (r.removed || 0) + ' / ' + (r.total || 0) + ' 笔'),
        showCancel: false
      })
    }
  })
}

function onGoList() {
  wallet.wx.switchTab({ url: '/pages/list/list' })
}

function onGoAccounts() {
  wallet.wx.navigateTo({ url: '/pages/accounts/accounts' })
}

onMounted(function () {
  applyTheme()
  adapterErrors.value = importer.loadErrors || []
  refreshBatches()
})

defineExpose({ refresh: refreshBatches, collectBalanceActuals })
</script>

<template>
  <div class="page" :class="{ 'has-actionbar': stage === 'preview' || stage === 'done' }">

    <!-- ========== 适配器没加载上：说清是什么、以及怎么修 ========== -->
    <div v-if="adapterErrors.length" class="card alert">
      <div class="card-title">有账单适配器没加载上</div>
      <div v-for="(e, i) in adapterErrors" :key="i" class="small">{{ e }}</div>
      <div class="tiny mt">
        这种情况通常意味着打包时漏了某个模块。把上面那句话原样发给开发者，
        或者换用「从剪贴板粘贴」那条通道 —— 它不依赖适配器的文件解析部分。
      </div>
    </div>

    <!-- ========== 上次导入没走完 ========== -->
    <div v-if="pendingImport" class="card alert">
      <div class="card-title">上次导入没做完</div>
      <div class="small">有一批账导到一半就中断了（可能应用被杀掉，或存储写满）。</div>
      <button type="button" class="btn btn-danger btn-block mt" @click="onRollbackPending">回滚那一批</button>
    </div>

    <!-- ============================================================ -->
    <!-- 第一步：拿输入 -->
    <!-- ============================================================ -->
    <template v-if="stage === 'pick'">
      <div class="card">
        <div class="card-title">导入账单</div>
        <div class="tiny">
          支持微信支付导出的账单（xlsx）、支付宝导出的账单（CSV），
          以及任何能复制成表格的内容。选文件或者直接粘贴都行。
        </div>
        <button type="button" class="btn btn-primary btn-block mt" :disabled="busy" @click="onPickFile">
          {{ busy ? '正在读取…' : '选择账单文件' }}
        </button>
        <button type="button" class="btn btn-ghost btn-block mt" @click="onPaste">从剪贴板粘贴</button>
        <button type="button" class="btn btn-plain btn-block mt" @click="onPasteManual">手动粘贴一段内容</button>
        <div class="tiny mt">
          粘贴这条不挑格式、不挑编码，也不怕 iOS 解压麻烦 —— 把表格连表头一起复制过来就行。
        </div>
      </div>
    </template>

    <!-- ============================================================ -->
    <!-- 第二步：逐行看一眼 -->
    <!-- ============================================================ -->
    <template v-else-if="stage === 'preview'">

      <!-- 开户日会自动处理，**不用你做什么** —— 这里只是说一声免得你被后面的
           "期初日期被改了" 吓一跳 -->
      <div v-if="openingConflicts.length" class="card note-card">
        <div class="card-title">期初日期会自动往前挪</div>
        <div class="tiny">
          这些账户的期初日期比账单还晚，导入时会自动把它们挪到账单开始之前
          （{{ openingConflicts[0].earliest }}），并且保证"现在的余额"不变。
          你不用做任何事。
        </div>
        <div v-for="c in openingConflicts" :key="c.accountId" class="tiny note-item">
          · {{ c.name }}：{{ c.openingDate }} → {{ openingConflicts[0].earliest }}
        </div>
        <button type="button" class="btn btn-ghost btn-block mt" @click="onFixOpening">现在就手动挪一次</button>
      </div>

      <!-- 概况 -->
      <div class="card">
        <div class="card-title">{{ fileName }}</div>
        <div class="tiny">
          共 {{ statsRef.total }} 行 · 可导入 {{ statsRef.ready }} · 疑似重复 {{ statsRef.suspect }} ·
          账本已有 {{ statsRef.dup }} · 不计收支 {{ statsRef.skip }}
        </div>
        <div class="tiny mt">
          已勾选 <span class="strong">{{ statsRef.picked }}</span> 笔{{ statsRef.noAccount ? '，还有 ' + statsRef.noAccount + ' 笔没选账户' : '' }}
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-ghost" @click="onSelectReady">只勾可导入</button>
          <button type="button" class="btn btn-ghost" @click="onSelectAll">全勾</button>
          <button type="button" class="btn btn-ghost" @click="onSelectClear">全不勾</button>
        </div>
      </div>

      <!-- 账户对应：一句话问一次，不用每行问 -->
      <div class="card">
        <div class="card-title">账户对应</div>
        <div class="tiny">
          账单里的「支付方式」和「从哪到哪」对上你的哪个账户。点一行就能改，也可以直接新建。
        </div>
        <div
          v-for="h in hints"
          :key="h.hint"
          class="hint-row tappable"
          @click="onPickHintAccount(h.hint)"
        >
          <div class="hint-left">
            <span class="body">{{ h.label }}</span>
            <span class="tiny">{{ h.count }} 笔 · 合计 {{ h.amountText }}</span>
          </div>
          <div class="hint-right" :class="{ 'need-pick': h.needsPick }">
            {{ h.accountName || '选账户 / 新建' }} ›
          </div>
        </div>
      </div>

      <!-- 现在有多少钱：**这是账户余额唯一的输入**
           （期初余额、期初日期都由它推出来，用户不需要知道那两个） -->
      <div v-if="balanceInputs.length" class="card">
        <div class="card-title">现在有多少钱</div>
        <div class="tiny">
          打开微信/手机银行看一眼，把每个账户现在实际有多少填上。
          导入完余额就等于你填的数 —— 不用自己去算"三个月前有多少"。
        </div>
        <div v-for="b in balanceInputs" :key="b.accountId" class="field">
          <span class="field-label">{{ b.name }}</span>
          <input
            class="field-input"
            type="text"
            inputmode="decimal"
            :value="b.value"
            placeholder="现在实际有"
            @input="onBalanceInput(b.accountId, $event)"
          />
        </div>
        <div class="tiny mt">
          框里已经填好的是程序当前算出来的余额。和实际不一样就改掉它 ——
          导入完余额就会等于你填的这个数。（不改也行：那就保持现在的余额不变，
          导入的历史只解释钱是怎么来的。）
        </div>
        <!-- ⚠️ 这张列表**只含这份账单用到的账户**（导支付宝时不会列出微信零钱，
             导微信时不会列出余额宝、花呗）。不说清的话，用户会以为"我把余额都填了"，
             可另一份账单的那几个账户还停在程序算出来的数上。 -->
        <div class="tiny mt">
          这里只列这份账单用到的账户。其余账户（这次没出现的那些）的余额在这里改不了，
          要去账户页逐个改。
        </div>
      </div>

      <!-- 逐行 -->
      <div class="card">
        <div class="card-title">逐行确认</div>
        <div class="tiny">
          点一行切换勾选；点分类可以改 —— 改一个商家的，同商家的其它笔会跟着变；
          点账户名只改这一笔（整档改在上面「账户对应」里）。疑似重复默认没勾 —— 真的是两笔就勾上它。
        </div>

        <div
          v-for="r in rows"
          :key="r.index"
          class="prow"
          :class="r.include ? 'prow-on' : 'prow-off'"
          @click="onToggleRow(r.index)"
        >
          <div class="prow-check">{{ r.include ? '✓' : '' }}</div>
          <div class="prow-main">
            <div class="prow-line1">
              <span class="prow-summary">{{ r.summary }}</span>
              <span
                class="prow-amount amount"
                :class="r.rawScene === 'income' || r.rawScene === 'refund' ? 'amt-in' : 'amt-out'"
              >{{ r.amountText }}</span>
            </div>
            <div class="prow-line2">
              <span class="tiny">{{ r.dateLabel }}</span>
              <!-- 转账显示"从哪到哪"：这一行是转账时最该看清的东西 -->
              <span v-if="r.rawScene === 'transfer'" class="tiny ppath">{{ r.pathText }}</span>
              <!-- 点账户名可以只改这一笔（整档改在上面「账户对应」里） -->
              <button
                v-if="r.status === 'new' && r.rawScene !== 'transfer'"
                type="button"
                class="pacc"
                :class="{ 'pacc-set': r.rowAccountSet }"
                @click.stop="onPickRowAccount(r.index)"
              >{{ r.accountName || '选账户' }} ›</button>
              <button
                v-if="r.status === 'new' && r.rawScene !== 'transfer'"
                type="button"
                class="pcate"
                @click.stop="onOpenCat(r.index)"
              >{{ r.category || '选分类' }}</button>
              <span v-if="r.status === 'new' && r.categorySource === 'history'" class="cat-source">记忆</span>
              <span v-if="r.status === 'new' && r.categorySource === 'rule'" class="cat-source">规则</span>
              <span v-if="r.status === 'new' && r.categorySource === 'learned'" class="cat-source">跟随</span>
              <span v-if="r.status === 'new' && r.categorySource === 'user'" class="cat-source">已选</span>
              <button
                v-if="r.status !== 'new'"
                type="button"
                class="ptag"
                :class="{ 'ptag-warn': r.status === 'suspect' }"
                @click.stop="onShowReason(r.index)"
              >{{ r.statusLabel }}</button>
            </div>
          </div>
        </div>
      </div>

      <button type="button" class="btn btn-plain btn-block" @click="onCancelPreview">不导了，重选一个文件</button>
    </template>

    <!-- ============================================================ -->
    <!-- 第三步：导完了 -->
    <!-- ============================================================ -->
    <template v-else>
      <div class="card">
        <div class="card-title">导入完成</div>
        <div class="small">写进去 {{ lastResult.count }} 笔，涉及 {{ (lastResult.months || []).length }} 个月。</div>
        <div v-if="lastResult.problems && lastResult.problems.length" class="tiny mt">
          有 {{ lastResult.problems.length }} 行没进去（原因在上一步的逐行确认里能看到）。
        </div>
        <div v-if="balanceFixed.length" class="tiny mt">
          余额已对上：<template v-for="(b, i) in balanceFixed" :key="b.accountId">{{ b.name }} {{ b.actualText }}<template v-if="i < balanceFixed.length - 1">、</template></template>
        </div>
        <div v-if="balanceFailed.length" class="tiny mt">
          有账户的期初没改成：{{ balanceFailed.join('、') }}
        </div>
        <!-- 导完之后最容易发生的下一步就是"去账户页看看数对不对"。
             所以这里直接把"哪些没动"和"去哪儿改"说清楚。 -->
        <div class="tiny mt">
          只动了这份账单用到的账户。别的账户余额一个字没改 ——
          要核对/修改，去账户页：点账户 → 填「现在有多少钱」→ 保存，
          那里的净资产就是各账户余额加起来的数。
        </div>
        <button type="button" class="btn btn-primary btn-block mt" @click="onGoList">去明细页看看</button>
        <button type="button" class="btn btn-ghost btn-block mt" @click="onGoAccounts">去账户页核对余额</button>
        <button type="button" class="btn btn-ghost btn-block mt" @click="onCancelPreview">再导一份</button>
        <button
          v-if="lastResult.batchId"
          type="button"
          class="btn btn-danger btn-block mt"
          @click="onUndoBatch(lastResult.batchId)"
        >撤销这一批</button>
      </div>
    </template>

    <!-- ========== 导入批次（一直显示） ========== -->
    <div class="card">
      <div class="card-title">导入批次</div>
      <template v-if="hasBatches">
        <div v-for="b in batches" :key="b.id" class="batch-row">
          <div class="batch-left">
            <div class="body">{{ b.label }}</div>
            <div class="tiny">{{ b.count }} 笔{{ b.fileName ? ' · ' + b.fileName : '' }}</div>
          </div>
          <button type="button" class="btn btn-danger batch-btn" @click="onUndoBatch(b.id)">撤销</button>
        </div>
      </template>
      <div v-else class="tiny">还没有导入过。</div>
    </div>

    <!-- ========== 底部操作条 ========== -->
    <div v-if="stage === 'preview'" class="actionbar">
      <button
        type="button"
        class="btn btn-block"
        :class="canCommit ? 'btn-primary' : 'btn-disabled'"
        :disabled="!canCommit"
        @click="onCommit"
      >
        {{ busy ? '正在写入…' : ('导入勾选的 ' + pickedCount + ' 笔') }}
      </button>
    </div>

    <!-- ========== 分类选择弹层 ========== -->
    <div v-if="showCatSheet" class="sheet-mask" @click.self="onCloseCatSheet">
      <div class="sheet">
        <div class="sheet-title">{{ catSheetSummary }}</div>
        <div class="options">
          <button
            v-for="c in catOptions"
            :key="c.name"
            type="button"
            class="option"
            :class="{ 'option-active': c.active }"
            @click="onPickCat(c.name)"
          >{{ c.name }}</button>
        </div>
        <div class="sheet-actions">
          <button type="button" class="btn btn-ghost" @click="onCloseCatSheet">取消</button>
        </div>
      </div>
    </div>

    <!-- ========== 账户选择 / 新建弹层 ========== -->
    <div v-if="showPick" class="sheet-mask" @click.self="onClosePickHint">
      <div class="sheet">
        <div class="sheet-title">「{{ pickHintLabel }}」记到哪个账户</div>
        <div v-if="pickMode === 'row'" class="tiny">就改这一笔 · {{ pickHintAmount }}</div>
        <div v-else class="tiny">这一档 {{ pickHintCount }} 笔 · 合计 {{ pickHintAmount }}</div>

        <template v-if="model && model.accounts && model.accounts.length">
          <div class="options mt">
            <button
              v-for="acc in model.accounts"
              :key="acc.id"
              type="button"
              class="option"
              @click="onPickAccount(acc)"
            >{{ acc.name }}</button>
          </div>
        </template>
        <div v-else class="tiny mt">还没有账户，下面直接建一个。</div>

        <!-- 单独指定过的行，要能改回"跟大家一样" -->
        <button
          v-if="pickMode === 'row'"
          type="button"
          class="btn btn-ghost btn-block mt"
          @click="onClearRowAccount"
        >改回按「支付方式」那一档</button>

        <div class="divider"></div>
        <div class="tiny">没有合适的？建一个新的（之后能在账户页改名字和种类）：</div>
        <div class="field">
          <input v-model="pickNewName" class="field-input pick-input" type="text" placeholder="账户名" />
        </div>
        <div class="tiny">会按支付方式猜种类（信用卡/花呗 → 负债，微信/支付宝/银行 → 资产）</div>
        <button type="button" class="btn btn-primary btn-block mt" @click="onCreateAndPick">
          新建「{{ pickNewName }}」并选用
        </button>

        <div class="sheet-actions">
          <button type="button" class="btn btn-ghost" @click="onClosePickHint">取消</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 只写导入页独有的排版 */

.alert {
  border-left: 3px solid var(--c-danger);
}

/* 一排按钮平分宽度 */
.btn-row {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.btn-row .btn {
  flex: 1;
  min-height: 38px;
  font-size: 14px;
}

/* 说明性的卡片：不是警告，用中性色，别让人以为出错了 */
.note-card {
  border-left: 3px solid var(--c-primary);
}

.note-item {
  margin-top: 3px;
  padding-left: 4px;
}

/* ---- 账户对应 ---- */
.hint-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  padding: 6px 0;
  border-bottom: 1px solid var(--c-line);
  cursor: pointer;
}
.hint-row:last-child { border-bottom: none; }

.hint-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.hint-right {
  flex-shrink: 0;
  margin-left: 10px;
  font-size: 14px;
  color: var(--c-text-2);
}

/* 没匹配上的要用醒目色 —— 它是"点不动就导不进去"的那一项 */
.need-pick {
  color: var(--c-primary-deep);
  font-weight: 600;
}

/* ---- 逐行确认 ---- */
.prow {
  display: flex;
  align-items: flex-start;
  padding: 9px 0;
  border-bottom: 1px solid var(--c-line);
  cursor: pointer;
}
.prow:last-child { border-bottom: none; }

/* 没勾上的整行压暗：几百行里一眼能看出哪些会被写进去 */
.prow-off { opacity: .6; }

.prow-check {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin: 1px 6px 0 0;
  border-radius: 6px;
  background: var(--c-fill);
  flex-shrink: 0;
  font-size: 16px;
  color: var(--c-on-accent);
  line-height: 1;
}

.prow-on .prow-check { background: var(--c-primary); }

.prow-main {
  flex: 1;
  min-width: 0;
}

.prow-line1 {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.prow-summary {
  font-size: 14px;
  color: var(--c-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}

.prow-amount {
  font-size: 14px;
  font-weight: 600;
  flex-shrink: 0;
}

.prow-line2 {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 3px;
}

/* 分类：可点，所以要有"可以点"的样子 */
.pcate {
  font-size: 12px;
  padding: 2px 7px;
  border: none;
  border-radius: 4px;
  background: var(--c-fill);
  color: var(--c-primary-deep);
  cursor: pointer;
}

/* 账户：可点（改这一笔记到哪个账户）—— 做成和分类一样"可以点"的样子 */
.pacc {
  font-size: 12px;
  padding: 2px 7px;
  border: none;
  border-radius: 4px;
  background: var(--c-fill);
  color: var(--c-text-2);
  cursor: pointer;
}

/* 单独指定过账户的行标记一下 —— 用户得能看出来"这一笔和上面那一档不一样" */
.pacc-set {
  color: var(--c-primary-deep);
  font-weight: 600;
}

.cat-source {
  font-size: 10px;
  color: var(--c-text-3);
}

.ptag {
  font-size: 12px;
  padding: 2px 7px;
  border: none;
  border-radius: 4px;
  background: var(--c-fill);
  color: var(--c-text-3);
  cursor: pointer;
}

.ppath {
  color: var(--c-text-2);
}

.ptag-warn {
  background: var(--c-warn-soft);
  color: var(--c-warn-deep);
}

/* ---- 批次 ---- */
.batch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 0;
  border-bottom: 1px solid var(--c-line);
}
.batch-row:last-child { border-bottom: none; }

.batch-left {
  flex: 1;
  min-width: 0;
}

.batch-btn {
  flex-shrink: 0;
  min-height: 32px;
  font-size: 14px;
  padding: 0 12px;
}

.pick-input { text-align: left; }
</style>
