// utils/importer.js
// 导入编排：来源 → 行数组 → 记录 → 预览 → 批次落库。
//
// 【为什么编排要单独一个文件，而不是塞进 importers/wechat.js】
// 这条流水线里**平台无关**的部分占九成：编码探测、表头扫描、列映射、金额解析、
// 分类建议、账户匹配、去重、预览、批次写入、失败报告。
// 真正跟微信有关的只有"哪一列叫什么"和"退款怎么归类"。
// 分开放，以后加支付宝适配器就只需要写后者。
//
// 【整批原子】所有行一次性过校验，一条不过就整批不落库（由 ops.importBatch 保证），
// 落库后再由用户决定要不要整批撤销。**绝不做"导一半"** ——
// 那样用户根本没法判断自己的账本现在是什么状态。

const store = require('./store.js')
const ops = require('./ops.js')
const money = require('./money.js')
const date = require('./date.js')
const accounting = require('./accounting.js')
const validator = require('./validator.js')
const stats = require('./stats.js')
const categories = require('./../data/categories.js')
const dedupe = require('./dedupe.js')
const categorizer = require('./categorizer.js')
const text = require('./text.js')
const csv = require('./importers/csv.js')
const xlsx = require('./xlsx.js')

// 【适配器用"安全 require"，加载失败只降级、不炸整页】
//
// 起因是一次真机反馈：开发者工具开着自动热重载，**新增的文件不会被重编进去**，
// 于是 `require('./importers/alipay.js')` 抛 "module is not defined" ——
// 而它是 import.js 顶部 require 的，一抛就把**整个导入页**带崩了
// （页面上表现为白屏 + "Component is not found in wx://not-found"）。
//
// 一个平台适配器加载不上，正确的结果是"少了那个平台的支持"，
// 而不是"导入这个功能整个用不了"。所以这里逐个 try：
// 失败的记进 loadErrors，由界面如实显示（并提示去点一下开发者工具的「编译」）。
const loadErrors = []

// ⚠️⚠️ 【这里的 require 必须是**字面量字符串**，而且要各自写在 try 里】
// 我第一版为了复用写成了 `function safeRequire(path){ return require(path) }` ——
// 那在小程序里**必挂**：编译器要靠**静态扫描字面量**来决定把哪些模块打进产物
// （尤其 app.json 开了 lazyCodeLoading，只注入被静态引用到的模块），
// 变量形式的 require 扫不到 → 模块根本没被注入 → 运行时报
// `module 'xxx' is not defined`，而且**两个适配器一起挂**。
// 所以只能一个一个写死、一个一个 try —— 啰嗦，但这是唯一能用的写法。
let wechatMod = null
let alipayMod = null

try {
  wechatMod = require('./importers/wechat.js')
} catch (e) {
  loadErrors.push('微信适配器没加载上：' + ((e && e.message) ? e.message : String(e)))
}
try {
  alipayMod = require('./importers/alipay.js')
} catch (e) {
  loadErrors.push('支付宝适配器没加载上：' + ((e && e.message) ? e.message : String(e)))
}

const ADAPTER_LIST = [
  { id: 'wechat', mod: wechatMod, label: '微信支付' },
  { id: 'alipay', mod: alipayMod, label: '支付宝' }
].filter(function (a) { return !!a.mod })

// 状态 → 界面上那个小标签的短文案。
// 短标签和长原因（reason）分开：标签要能一眼扫过去，原因是给想弄清楚的人看的。
const STATUS_LABEL = {
  'new': '',
  'dup-external': '账本里已有',
  'suspect': '疑似重复',
  'invalid': '读不出来',
  'skip': '不计收支'
}

// 单次导入的行数上限。定这个数是因为预览页要一次性渲染出来，
// 而且整批写入是"要么全成要么全不成" —— 一次几千行失败起来很挫败。
const MAX_ROWS = 3000

// ---------- 来源 → 行数组 ----------

// source: { bytes } | { text } | { bytes, fileName }
// 返回 { ok, rows, rowNumbers, kind, error, note }
// 行号：CSV 没有真实行号，按下标 +1；xlsx 用表格自己的行号（会跳过空行）。
function rowsFromSource(source) {
  const s = source || {}

  if (s.text !== undefined && s.text !== null && String(s.text).trim() !== '') {
    const parsed = csv.parseText(String(s.text))
    if (!parsed.ok) return { ok: false, rows: [], error: parsed.error }
    return { ok: true, rows: parsed.rows, rowNumbers: null, kind: 'paste', error: '', encoding: 'text' }
  }

  if (s.bytes !== undefined && s.bytes !== null) {
    // ⚠️ **必须先归一成 Uint8Array**，不能直接对传进来的东西取下标。
    // 真机上 wx.getFileSystemManager().readFile 不传 encoding 时给的是
    // **ArrayBuffer** —— 它有 byteLength 但**没有 length、也没有 [0]**。
    // 于是 `bytes.length >= 4` 是 false、`bytes[0]` 是 undefined，
    // 文件头判断整个失效，xlsx 会掉进 CSV 那条路，最后报的是一句
    // 「编码不是 UTF-8」 —— 用户看到的是"这个文件认不出来"，
    // 而真正的原因跟编码毫无关系。这是真机上才暴露的 bug（测试里传的是 Buffer）。
    const bytes = text.toBytes(s.bytes)
    // 拿到了内容但归一之后是空的 → 说明这个形态我们不认识。
    // 报错里要带上**到底收到了什么**，否则只能靠反复猜（"文件是空的"这句话
    // 当初就误导过一次：真正的问题是类型没认出来）。
    if (!bytes.length) {
      return {
        ok: false, rows: [],
        error: '没读到文件内容。拿到的是：' + text.describe(s.bytes) +
          '\n\n如果这是从聊天里选的文件，先确认它已经下载完（点开过一次、能正常查看）。'
      }
    }
    // 用**文件头**判类型，不看后缀名：微信导出的 .xlsx 是真的 ZIP（PK\x03\x04），
    // 而"伪装成 xlsx 的 HTML"就是这么被识破的（第一版样本踩过这个坑）。
    const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    if (isZip) {
      const r = xlsx.read(bytes)
      if (!r.ok) return { ok: false, rows: [], error: r.error }
      return {
        ok: true, rows: r.rows, rowNumbers: r.rowNumbers, kind: 'xlsx',
        sheetName: r.name, error: ''
      }
    }
    const r = csv.parse(bytes)
    if (!r.ok) return { ok: false, rows: [], error: r.error }
    return { ok: true, rows: r.rows, rowNumbers: null, kind: 'csv', encoding: r.encoding, error: '' }
  }

  return { ok: false, rows: [], error: '没有拿到文件内容' }
}

// ---------- 账户匹配 ----------

// 账单里的"支付方式"是有限几种（实测微信只有 6 种），所以做固定映射是对的。
// 这里给一个**最好的猜测**，用户可以改。
//
// 猜法：把双方的名字归一化（小写、去空格、去括号和尾号）之后互相包含就算命中。
// 猜错的代价很低（预览里一眼能看到），猜不到的代价也不高（让用户选一次）。
function matchAccount(hint, accounts) {
  const h = categorizer.normName(hint).replace(/\(尾号\d+\)/g, '').replace(/（尾号\d+）/g, '')
  if (!h) return ''
  const list = Array.isArray(accounts) ? accounts : []
  let best = ''
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (!a || a.archived) continue
    const name = categorizer.normName(a.name)
    if (!name) continue
    if (name === h) return a.id
    if (!best && (name.indexOf(h) >= 0 || h.indexOf(name) >= 0)) best = a.id
  }
  // 常见别名兜底。
  //
  // ⚠️ 每一条都要**同时**给出"什么样的提示用这条"和"什么样的账户名算命中"，
  // 外加一个 notName（排除）。第一版只写了 nameParts，于是"零钱通"也命中了
  // "微信零钱"（因为名字里有"零钱"）—— 结果零钱 ↔ 零钱通 的互转被对成了
  // 同一个账户，6 笔转账全部报"转出和转入不能是同一个账户"。
  // 微信零钱和零钱通是**两个不同的钱包**，这条别名必须分得清。
  const ALIASES = [
    { hint: /零钱通/, name: /零钱通/ },
    { hint: /微信|^零钱$/, name: /微信|零钱/, notName: /零钱通/ },
    { hint: /建设银行/, name: /建行|建设/ },
    { hint: /工商银行/, name: /工行|工商/ },
    { hint: /农业银行/, name: /农行|农业/ },
    { hint: /中国银行/, name: /中行/ },
    { hint: /招商银行/, name: /招行|招商/ },
    { hint: /交通银行/, name: /交行|交通/ },
    { hint: /亲属卡/, name: /亲属/ },
    // ---- 支付宝侧 ----
    // ⚠️ 顺序与排除都要紧："余额宝"必须在"余额"之前判，而且"余额"要排除
    // 含"余额宝"的名字 —— 否则余额宝会被对到支付宝余额上，
    // 余额宝的转入转出就变成"自己转给自己"（微信那边踩过一模一样的坑）
    { hint: /余额宝/, name: /余额宝/ },
    { hint: /花呗/, name: /花呗/ },
    // ⚠️ notHint 是 2026-10-12 补的，踩到的现象很典型：
    // 账单里「支付宝小荷包(小金库)」那一档（小荷包转入，3 笔 200 元）
    // 在没有"小荷包"账户时被这条规则**配到了「支付宝余额」**，而且是默认勾上、
    // 不报缺账户 —— 于是账本里凭空多出 3 笔"工行 → 支付宝余额 200 元"的转账，
    // 全是编出来的。凡是**这条规则认不出具体是哪个钱包**的提示，宁可不配：
    // 不配 → 标"缺账户"、默认不勾、用户在「账户对应」里指一次就好。
    // 这一类错误（静默配错）比"没配上"严重得多：没配上用户看得见，配错了他看不见。
    {
      hint: /^余额$|支付宝/,
      name: /支付宝|余额/,
      notName: /余额宝/,
      notHint: /小荷包|小金库|余利宝|备用金|网商|花呗|借呗/
    }
  ]
  if (!best) {
    for (let i = 0; i < ALIASES.length; i++) {
      const rule = ALIASES[i]
      if (!rule.hint.test(h)) continue
      if (rule.notHint && rule.notHint.test(h)) continue
      for (let j = 0; j < list.length; j++) {
        const a = list[j]
        if (!a || a.archived) continue
        const name = categorizer.normName(a.name)
        if (rule.notName && rule.notName.test(name)) continue
        if (rule.name.test(name)) return a.id
      }
    }
  }
  return best
}

// ---------- 分析（文件 → 预览） ----------

// 返回一整块预览模型，页面直接渲染。
//
// ⚠️ 本函数**不写任何存储**。用户确认之前账本一个字节都不动 ——
// 导入是唯一一个"一次能改几百笔账"的操作，必须先看清楚再动手。
// 一条记录会用到几个"账户提示"？
//   普通收支 → 一个（支付方式那一列）
//   转账     → 两个（从哪、到哪）
// 提示是**字符串**而不是账户 id：同一个提示（比如"零钱"）在全表里只映射一次，
// 用户在界面上也是"一句话回答一次"，不用每行都选。
function hintsOf(r) {
  if (r.scene === 'transfer') {
    const out = []
    if (r.fromHint) out.push(r.fromHint)
    if (r.toHint) out.push(r.toHint)
    return out
  }
  return [r.accountHint || '']
}

// 把一条预览行按当前的提示→账户映射重新算一遍"这行能不能导"。
// analyze 和 applyDecisions 共用（各写一遍早晚有一条忘了改）。
// 这一行用到了这一档提示吗？（收支行看 accountHint，转账行看两侧）
//
// ⚠️ 只认 accountHint 的话，转账那一侧的缺口就**不会**被标成"要选"：
// 用户看到「支付宝小荷包(小金库) 3 笔 | 没对上」，但那一行不亮、也没人提示他点，
// 于是这 3 笔就一直默认不勾、他也一直不知道为什么。（2026-10-12 修的）
function hintMatchesRow(p, hint) {
  if (!p) return false
  if (p.rawScene === 'transfer') return p.fromHint === hint || p.toHint === hint
  return p.accountHint === hint
}

function applyAccountMap(row, hintMap, rowAccounts) {
  const r = row
  if (r.rawScene === 'transfer') {
    r.fromAccountId = hintMap[r.fromHint] || ''
    r.toAccountId = hintMap[r.toHint] || ''
    r.accountId = ''
    // ⚠️ 两侧**撞成同一个账户**也算"没配齐"：那等于自己转给自己，
    // 引擎会拒（"转出和转入不能是同一个账户"）。在预览里就标出来，
    // 比让用户点了导入再看一行报错好。最常见的原因是"零钱"和"零钱通"
    // 被对到了同一个账户。
    r.sameAccount = !!(r.fromAccountId && r.fromAccountId === r.toAccountId)
    r.missingSide = (!r.fromAccountId || !r.toAccountId || r.sameAccount)
    r.rowAccountSet = false   // 转账不做"只改这一笔"（它有两侧，说不清改哪侧）
  } else {
    // ⚠️ 行级单独指定**优先于"支付方式那一档"**：
    // 同一张卡里总有那么几笔其实是另一个账户（"这几笔是帮别人刷的副卡"）。
    // 转账行不做行级指定 —— 它有两侧，"这一行改到某账户"说不清改的是哪一侧；
    // 转账的两侧走「账户对应」按档匹配（见 fromHint/toHint）。
    const override = rowAccounts ? rowAccounts[r.index] : ''
    r.accountId = override || hintMap[r.accountHint] || ''
    r.fromAccountId = ''
    r.toAccountId = ''
    r.sameAccount = false
    r.missingSide = !r.accountId
    // 单独指定过的行要在预览里看得出来（否则用户会以为整档都改了）
    r.rowAccountSet = !!override
  }

  // ⚠️ 派生文案必须**在这里**算，不能只在 analyze 里算一次。
  // 用户改完"账户对应"之后要重新走 applyAccountMap，如果文案不跟着重算，
  // 界面上会一直挂着最开始那句原因（比如账户都配好了还写着"缺账户"）。
  const rowOverride = !!(rowAccounts && rowAccounts[r.index])
  if (r.status === 'new') {
    if (!r.missingSide && r.accountHintInferred && !rowOverride) {
      // 推断出来的账户：不拦着用户，但要让他知道这是猜的
      r.reason = '这个账户是从账单的状态列推断出来的（账单的"支付方式"是空的），如果不对请在上面「账户对应」里改。'
    } else if (r.missingSide) {
      r.statusLabel = '缺账户'
      r.reason = r.sameAccount
        ? ('「' + (r.fromHint || '?') + '」和「' + (r.toHint || '?') + '」被对到了同一个账户' +
           (r.fromAccountName ? '（' + r.fromAccountName + '）' : '') +
           '。它们得是两个不同的账户 —— 去上面「账户对应」里给其中一个换一个。')
        : (r.rawScene === 'transfer'
            ? ('这笔转账需要两个账户：「' + (r.fromHint || '?') + '」和「' + (r.toHint || '?') +
               '」，先把上面「账户对应」里没配的配上。')
            : (r.accountHint
                ? ('账单里写的支付方式是「' + r.accountHint + '」，先在上面把它对到一个账户。')
                : '账单里没写支付方式，先给它选一个账户。'))
    } else {
      r.statusLabel = ''
      r.reason = ''
    }
  }
  return r
}

// 哪些账户的期初日期比要导入的账还晚？
//
// 【为什么要单独一个函数】两个地方都要用它：
//   · analyze 之后要显示提示
//   · 用户改了账户映射（applyDecisions）之后，**冲突会变**（换了账户就可能换出新的冲突）
// 写在 analyze 里的话，第二处就得复制一遍，而复制出来的那份早晚会和第一份不一致。
//
// 【两条容易写漏的】
// ① **转账要看两侧**（fromAccountId / toAccountId），不能只看单账户那个字段 ——
//    转账的 accountId 是空的。漏掉它们的话，用户按提示"一键修复"了清单上的账户，
//    一导入还是被拒（"日期早于账户的开户日"），而且清单上根本看不到那几个账户。
// ② 要按**所有"可能被导入"的行**算，而不是"当前勾选的"行 ——
//    否则用户每多勾一行就可能冒出一个新冲突，看起来像"永远修不完"。
//    勾选状态是随时会变的，账户的期初日期是"能不能导"的硬门槛。
function openingConflictsOf(model) {
  const rows = (model && model.rows) || []
  // ⚠️ 账户**以存储为准**，不用 model.accounts 那个快照。
  // 快照是分析那一刻抓的，而用户随时可能新建账户（比如刚从账户页回来、
  // 或者刚点过"新建并选用"）—— 拿旧快照查的话，新账户的期初日期根本查不到，
  // 于是"冲突清单"里没有它，用户按提示修完一切照旧还是导不进去。
  const byId = {}
  ;(store.getAccounts() || []).forEach(function (a) { byId[a.id] = a })

  // 一行会用到哪些账户（转账两侧都算）
  function sidesOf(r) {
    if (r.rawScene === 'transfer') return [r.fromAccountId, r.toAccountId]
    return [r.accountId]
  }

  let earliest = ''
  const usedIds = {}
  rows.forEach(function (r) {
    if (!r || r.status === 'skip' || r.status === 'invalid') return
    if (r.status === 'dup-external') return        // 已经确定不导的行不算
    sidesOf(r).forEach(function (id) {
      if (id) usedIds[id] = true
    })
    if (!earliest || r.date < earliest) earliest = r.date
  })
  if (!earliest) return []

  const out = []
  Object.keys(usedIds).forEach(function (id) {
    const acc = byId[id]
    if (acc && acc.openingDate && acc.openingDate > earliest) {
      out.push({
        accountId: acc.id,
        name: acc.name,
        openingDate: acc.openingDate,
        earliest: earliest
      })
    }
  })
  return out
}

// 有多少**勾选了的行**会因为开户日而导不进去。
// 用来在"要不要现在改期初日期"那个弹窗里说清代价 ——
// 只说"有 5 个账户冲突"用户没概念，说"这 148 行会导不进去"他立刻懂。
function openingConflictRowCount(model) {
  const bad = {}
  openingConflictsOf(model).forEach(function (c) { bad[c.accountId] = c.openingDate })
  if (!Object.keys(bad).length) return 0
  let n = 0
  const rows = (model && model.rows) || []
  rows.forEach(function (r) {
    if (!r || !r.include) return
    const ids = (r.rawScene === 'transfer') ? [r.fromAccountId, r.toAccountId] : [r.accountId]
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]
      if (id && bad[id] && r.date < bad[id]) { n++; return }
    }
  })
  return n
}

// 把逐行的问题**按原因归并**。
// 148 行报同一句话的弹窗是没法看的（用户截图给我的就是那个）——
// 同一类问题只需要说一次，带上行数。
function summarizeProblems(problems) {
  const groups = {}
  const order = []
  ;(problems || []).forEach(function (p) {
    // 把消息里的具体日期/账户名当键的一部分 —— 不同账户的同类问题要分开列
    const key = String(p.message || '').replace(/\d{4}-\d{2}-\d{2}/g, '某天').slice(0, 60)
    if (!groups[key]) { groups[key] = { key: key, count: 0, sample: p } ; order.push(key) }
    groups[key].count++
  })
  return order.map(function (k) { return groups[k] })
}

// 这批（勾选的）记录会用到的账户 id。
// 导入前要按它把期初日期挪好、导入后要按它反推余额 —— 两处必须用同一个口径。
function usedAccountIds(model) {
  const out = []
  const seen = {}
  const rows = (model && model.rows) || []
  rows.forEach(function (r) {
    if (!r || !r.include) return
    if (r.status === 'skip' || r.status === 'invalid') return
    const ids = (r.rawScene === 'transfer') ? [r.fromAccountId, r.toAccountId] : [r.accountId]
    ids.forEach(function (id) {
      if (id && !seen[id]) { seen[id] = true; out.push(id) }
    })
  })
  return out
}

// wxml 里做不了"按 id 查名字"，所以账户名要在这一层算好带上。
// 放在这里而不是页面里：两条路径（analyze / applyDecisions）都要用，
// 各写一遍早晚会有一条忘了。
function attachAccountNames(rows, hints, accounts) {
  const byId = {}
  ;(accounts || []).forEach(function (a) { byId[a.id] = a })
  function nameOf(id) {
    const a = byId[id]
    return a ? a.name : ''
  }
  ;(rows || []).forEach(function (r) {
    r.accountName = nameOf(r.accountId)
    r.fromAccountName = nameOf(r.fromAccountId)
    r.toAccountName = nameOf(r.toAccountId)
    // 转账那条"从哪到哪"的一句话，界面上直接显示它 ——
    // 用户扫一眼就知道这笔会记成什么，不用去猜两个账户选择器
    if (r.rawScene === 'transfer') {
      r.pathText = (r.fromAccountName || '（未选）') + ' → ' + (r.toAccountName || '（未选）')
    }
  })
  ;(hints || []).forEach(function (h) {
    h.accountName = nameOf(h.accountId)
  })
  return rows
}

// 支持的账单来源（只含成功加载上来的）。加新平台就在 ADAPTER_LIST 里加一行。
const ADAPTERS = ADAPTER_LIST

// 认出这是哪家的账单。
//
// ⚠️ **不能"谁先匹配上就用谁"**：两家的表头里都有「交易时间 / 收、支 / 金额」，
// 微信的规则先跑就会把支付宝的账单认领走，然后按微信的口径去解支付宝的列 ——
// 结果是一堆看起来"能导"但口径全错的记录。所以按**命中的列数**打分，谁更吻合用谁。
function pickAdapter(rows) {
  let best = null
  for (let i = 0; i < ADAPTERS.length; i++) {
    const a = ADAPTERS[i]
    const d = a.mod.detect(rows)
    if (!d.ok) continue
    const score = Object.keys(d.cols).length
    if (!best || score > best.score) {
      best = { ok: true, adapter: a, score: score, headerIndex: d.headerIndex, cols: d.cols, error: '' }
    }
  }
  if (best) return best
  return {
    ok: false, cols: null, headerIndex: -1, adapter: null,
    error: '认不出这是哪家平台的账单。目前支持：微信支付（xlsx 或粘贴）、支付宝（CSV 或粘贴）。\n' +
      '请确认导出的是「账单明细」，并且把表头那一行也带上（前面几行的导出信息带不带无所谓）。'
  }
}

function analyze(source) {
  const from = rowsFromSource(source)
  if (!from.ok) return { ok: false, error: from.error, rows: [], accountHints: [] }

  if (from.rows.length > MAX_ROWS) {
    return {
      ok: false,
      rows: [],
      accountHints: [],
      error: '这个文件有 ' + from.rows.length + ' 行，超过一次能导入的上限（' + MAX_ROWS + ' 行）。' +
        '请按时间段分批导出。'
    }
  }

  // ---- 认平台 + 认表头 ----
  const det = pickAdapter(from.rows)
  if (!det.ok) return { ok: false, error: det.error, rows: [], accountHints: [] }

  const recs = det.adapter.mod.toRecords(from.rows, det.headerIndex, det.cols)
  if (!recs.length) {
    return {
      ok: false, rows: [], accountHints: [],
      error: '找到了表头，但下面一条数据都没有。这个文件可能是空壳（有些导出流程会生成一个只有表头的文件）。'
    }
  }

  // ---- 上下文 ----
  const accounts = store.getAccounts()
  const catList = store.getCategories()
  const existing = store.getAllTransactions()
  const index = dedupe.buildIndex(existing)
  const history = categorizer.buildHistory(existing)
  const today = date.todayStr()

  // ---- 逐条补齐：行号、分类、去重、账户 ----
  const records = recs.map(function (rec) {
    const r = Object.assign({}, rec)
    r.rowNumber = from.rowNumbers ? from.rowNumbers[rec.rowIndex] : (rec.rowIndex + 1)
    return r
  })

  const accountById = {}
  accounts.forEach(function (a) { accountById[a.id] = a })

  // 提示 → 账户。转账有两侧（从哪、到哪），所以一条记录可能贡献两个提示。
  const hintMap = {}      // 提示原文 → 猜出来的账户 id
  const hintCount = {}
  const hintAmount = {}   // 提示原文 → 涉及金额合计（界面显示用）
  const hintInferred = {} // 提示原文 → 其中有多少行是"推断出来的"（账单没明写）
  records.forEach(function (r) {
    const hs = hintsOf(r)
    hs.forEach(function (hint) {
      hintCount[hint] = (hintCount[hint] || 0) + 1
      hintAmount[hint] = (hintAmount[hint] || 0) + (money.isCents(r.amount) ? r.amount : 0)
      if (r.accountHintInferred) hintInferred[hint] = (hintInferred[hint] || 0) + 1
      if (hintMap[hint] === undefined) hintMap[hint] = matchAccount(hint, accounts)
    })
  })

  // 去重用的记录形态（与已有交易的口径一致）
  const forDedupe = records.map(function (r) {
    return {
      externalId: r.externalId,
      date: r.date,
      amount: r.amount,
      dir: r.dir,
      summary: r.summary,
      // 转账用**转出方**做指纹的账户那一维（转入方是它的函数）
      accountId: (r.scene === 'transfer' ? hintMap[r.fromHint] : hintMap[r.accountHint]) || ''
    }
  })
  const verdicts = dedupe.classify(forDedupe, index)

  // ---- 组装预览行 ----
  const preview = records.map(function (r, i) {
    const v = verdicts[i]
    const sug = categorizer.suggest(r, history)
    // 建议的分类必须**真的存在**（用户可能删过默认分类）
    const cat = categorizer.categoryExists(sug.category, catList) ? sug.category : ''
    const isSkip = r.scene === 'skip'
    const status = isSkip ? 'skip' : v.status

    // 默认勾选：只有"干净的新记录"才默认勾上。
    // 疑似重复默认**不勾**但**可见可改**（需求七.6 的硬要求：
    // 同日同金额的两笔真实消费不能被默默丢掉）。
    const include = status === 'new'

    const row = {
      index: i,
      rowNumber: r.rowNumber,
      date: r.date,
      time: r.time,
      dateLabel: date.displayDate(r.date, today),
      scene: isSkip ? 'expense' : r.scene,     // skip 的行不给场景，落库时会过滤掉
      rawScene: r.scene,
      dir: r.dir,
      amount: r.amount,
      amountText: money.formatCents(r.amount || 0),
      summary: r.summary,
      note: r.note,
      externalId: r.externalId,
      accountHint: r.accountHint,
      accountHintInferred: !!r.accountHintInferred,
      fromHint: r.fromHint || '',
      toHint: r.toHint || '',
      accountId: '',
      category: cat,
      categorySource: sug.source,
      status: status,
      statusLabel: STATUS_LABEL[status] || '',
      reason: isSkip ? r.skipReason : v.reason,
      include: include,
      rawType: r.rawType,
      rawStatus: r.rawStatus
    }
    applyAccountMap(row, hintMap)
    // 转账的两侧没都配上账户时，默认**不勾**（勾了也导不进去，还会报一行错）。
    // 把它留在列表里、标出来，用户配好账户勾一下就进 —— 比默认勾上然后报错友好。
    if (row.missingSide && row.status === 'new') {
      row.include = false
      // ⚠️ 记住"这行是**程序**取消勾选的"。用户把缺的账户补上之后要把它恢复勾选；
      // 而如果用户是**自己**取消的勾选，那就不能替他改回来。
      // 没有这个标记的话，补完账户还得回头把这几行一个个手动勾上。
      row.autoExcluded = true
    }
    return row
  })

  // ---- 账户映射表（界面上一句话问一次，不用每行问）----
  const accountHints = Object.keys(hintCount).map(function (hint) {
    return {
      hint: hint,
      // 空 hint（账单里那一列是 '/' 或者压根没写）给一句人话，
      // 界面上不能显示一个空的方框让用户猜这是什么
      // 整档都是推断出来的，就在标签上说明白 —— 推出来的东西不该和账单原文长得一样，
      // 否则用户会以为"账单里就是这么写的"，出了错也想不到是程序猜的
      label: hint === ''
        ? '（账单里没写支付方式）'
        : ((hintInferred[hint] || 0) >= hintCount[hint] ? hint + '（推断）' : hint),
      inferredCount: hintInferred[hint] || 0,
      count: hintCount[hint],
      amount: hintAmount[hint] || 0,
      amountText: money.formatCents(hintAmount[hint] || 0),
      accountId: hintMap[hint] || '',
      // 没猜出来但这一批里有要导入的行，界面要提示用户选一个
      needsPick: !hintMap[hint] && preview.some(function (p) {
        return p.status === 'new' && hintMatchesRow(p, hint)
      })
    }
  }).sort(function (a, b) { return b.count - a.count })

  // ---- 开户日冲突 ----（算法在下面的 openingConflictsOf 里，applyDecisions 也要用）
  const openingConflicts = openingConflictsOf({ rows: preview, accounts: accounts })

  // 把账户名挂到每一行上（wxml 里做不了"按 id 查名字"）。
  // ⚠️ 这一句必须**在 openingConflictsOf 之后、stats 之前** ——
  // 它给转账行算 pathText（"从哪到哪"），界面上那一行全靠它。
  // 我改冲突计算那段时把它连着一起删了，症状是所有行的账户名和"从哪到哪"全空，
  // 而且不会报错，只是界面上少了几行字（测试里是靠 pathText 那条断言才炸出来的）。
  attachAccountNames(preview, accountHints, accounts)

  // 账单里最早的一笔（界面上显示"账单最早一笔是 X"要用它）
  let earliestDate = ''
  preview.forEach(function (r) {
    if (r.status === 'skip' || r.status === 'dup-external') return
    if (!earliestDate || r.date < earliestDate) earliestDate = r.date
  })

  const stats = {
    total: preview.length,
    earliestDate: earliestDate,
    // "可直接导入"必须**排除缺账户的行** —— 它们状态是 new 但勾不上，
    // 算进去会让用户看到"30 条可导入"却只导进去 25 条
    ready: preview.filter(function (p) { return p.status === 'new' && !p.missingSide }).length,
    suspect: preview.filter(function (p) { return p.status === 'suspect' }).length,
    dup: preview.filter(function (p) { return p.status === 'dup-external' }).length,
    invalid: preview.filter(function (p) { return p.status === 'invalid' }).length,
    skip: preview.filter(function (p) { return p.status === 'skip' }).length,
    noAccount: preview.filter(function (p) { return p.missingSide && p.status === 'new' }).length,
    transfers: preview.filter(function (p) { return p.rawScene === 'transfer' }).length,
    // 初始已勾选数。applyDecisions 会重算它，但界面在第一次分析之后就要显示
    // "已勾选 N 笔"，所以 analyze 也得给一个。
    picked: preview.filter(function (p) { return p.include && p.status !== 'skip' }).length,
    noCategory: preview.filter(function (p) { return !p.category && p.status === 'new' }).length
  }

  return {
    ok: true,
    error: '',
    kind: from.kind,
    source: det.adapter.id,
    sourceLabel: det.adapter.label,
    sheetName: from.sheetName || '',
    encoding: from.encoding || '',
    headerRowNumber: from.rowNumbers ? from.rowNumbers[det.headerIndex] : (det.headerIndex + 1),
    columns: det.cols,
    rows: preview,
    // 弱指纹包含账户。用户在预览里改账户后，必须用同一份账本索引重算重复状态，
    // 否则初始猜错账户会让「疑似重复」标签一直停在旧结果上。
    dedupeIndex: index,
    hintMap: hintMap,
    accountHints: accountHints,
    openingConflicts: openingConflicts,
    accounts: accounts.filter(function (a) { return !a.archived }),
    categories: catList,
    // 设置里带着"最近用过的分类"，预览里排分类时把常用的放前面
    settings: ops.getSettings(),
    stats: stats
  }
}

// ---------- 用户改过之后重算（账户映射/勾选/分类） ----------

// decisions:
//   accountMap: { 支付方式: 账户 id }
//   include:    { 行下标: true/false }
//   categoryOf: { 行下标: 分类名 }
// 返回一份新的预览模型（不改原对象）
function applyDecisions(model, decisions) {
  if (!model || !model.ok) return model
  const d = decisions || {}
  const accountMap = d.accountMap || {}
  const includeMap = d.include || {}
  const catMap = d.categoryOf || {}
  // 「同一批里你已经定过的商家」：{ 归一化商家名: 分类名 }
  // 界面把它从用户的每次改动里**现推**出来（见 pages/import/import.js 的 recompute），
  // 于是"把 17 笔淋浴改一笔，剩下 16 笔跟着变"这件事不需要任何额外状态。
  const learnedCats = d.learnedCats || {}

  const accounts = model.accounts || []
  const byId = {}
  accounts.forEach(function (a) { byId[a.id] = a })

  // 把提示 → 账户的映射合并进去（用户的改动覆盖原来的猜测），
  // 然后**重新算一遍**每行的账户归属 —— 转账有两侧，不能只改一个字段。
  const mergedMap = Object.assign({}, model.hintMap || {}, accountMap)
  const rows = model.rows.map(function (r) {
    const next = Object.assign({}, r)
    if (includeMap[r.index] !== undefined) next.include = !!includeMap[r.index]
    if (catMap[r.index] !== undefined) {
      next.category = catMap[r.index]
      next.categorySource = 'user'
    } else {
      // 没被单独改过 → 看看这一批里有没有同商家的已经定过分类。
      // ⚠️ 用 groupKey(summary)：summary 才是商家名（note 是账单的"备注"列，通常为空），
      // 而 groupKey 会把订单号那一串长数字抹掉 —— 否则"同一家店每笔一个订单号"
      // 就永远比不上，跟着变对最该生效的那类商家反而全部失效。
      // 这个键和 categorizer.buildHistory 用的是同一个函数，
      // 所以"这次跟着变"和"下次导直接记住"是同一套语义。
      const key = learnedCats ? learnedCats[categorizer.groupKey(next.summary || next.note)] : ''
      if (key) {
        next.category = key
        next.categorySource = 'learned'
      }
    }
    const before = next.missingSide
    // rowAccount：{ 行下标: 账户id } —— 预览里逐行单独指定的账户（见 pages/import/import.js）
    applyAccountMap(next, mergedMap, d.rowAccount || null)
    // 缺的账户补上了 → 把之前**被程序取消**的勾选恢复回来
    if (next.autoExcluded && before && !next.missingSide) {
      next.include = true
      next.autoExcluded = false
    }
    // 用户在这一轮里显式改过的勾选，最后覆盖（他的选择永远优先）
    if (includeMap[r.index] !== undefined) next.include = !!includeMap[r.index]
    return next
  })

  // 弱指纹包含账户，因此账户映射或逐行账户改变后要重新判重。
  // 强流水号仍然优先；真实的同日同额两笔只标疑似，用户仍可手动勾选。
  const dedupeRows = rows.map(function (r) {
    return {
      externalId: r.externalId,
      date: r.date,
      amount: r.amount,
      dir: r.dir,
      summary: r.summary,
      accountId: r.rawScene === 'transfer' ? r.fromAccountId : r.accountId
    }
  })
  const verdicts = dedupe.classify(dedupeRows, model.dedupeIndex)
  rows.forEach(function (r, i) {
    if (r.rawScene === 'skip') return
    const beforeStatus = r.status
    const verdict = verdicts[i]
    r.status = verdict.status
    if (verdict.status === 'new') {
      // new 行还要显示账户缺失/推断等派生提示，不能被空的去重原因清掉。
      applyAccountMap(r, mergedMap, d.rowAccount || null)
    } else {
      r.statusLabel = STATUS_LABEL[verdict.status] || ''
      r.reason = verdict.reason || ''
    }
    if (includeMap[r.index] !== undefined) {
      r.include = !!includeMap[r.index]
    } else if (beforeStatus !== verdict.status) {
      // 只更新程序默认勾选；显式勾选/取消始终由 includeMap 保留。
      if (verdict.status === 'new' && !r.missingSide) r.include = true
      else if (verdict.status !== 'new') r.include = false
    }
  })

  const accountHints = (model.accountHints || []).map(function (h) {
    const next = Object.assign({}, h)
    if (accountMap[h.hint] !== undefined) next.accountId = accountMap[h.hint]
    next.needsPick = !next.accountId && rows.some(function (p) {
      // ⚠️ 也要算上 autoExcluded 的行：缺账户的行**本来就被程序取消了勾选**，
      // 只看 include 的话，缺账户的档位反而不会被标"要选" —— 恰好在最需要提示的地方没提示。
      return p.status === 'new' && (p.include || p.autoExcluded) && hintMatchesRow(p, h.hint)
    })
    return next
  })

  attachAccountNames(rows, accountHints, accounts)

  // ⚠️ 冲突要**跟着映射重算**：用户把某一档指到另一个账户之后，
  // 冲突可能变多也可能变没。不重算的话，提示和实际情况会对不上。
  const conflicts = openingConflictsOf({ rows: rows, accounts: accounts })

  const stats = Object.assign({}, model.stats)
  stats.ready = rows.filter(function (p) { return p.status === 'new' && !p.missingSide }).length
  stats.dup = rows.filter(function (p) { return p.status === 'dup-external' }).length
  stats.suspect = rows.filter(function (p) { return p.status === 'suspect' }).length
  stats.picked = rows.filter(function (p) { return p.include && p.status !== 'skip' }).length
  stats.noAccount = rows.filter(function (p) {
    return p.include && p.status !== 'skip' && p.missingSide
  }).length
  stats.transfers = rows.filter(function (p) { return p.rawScene === 'transfer' }).length
  stats.noCategory = rows.filter(function (p) {
    return p.include && p.status !== 'skip' && !p.category
  }).length

  return Object.assign({}, model, {
    rows: rows, accountHints: accountHints, stats: stats,
    accounts: accounts, openingConflicts: conflicts
  })
}

// ---------- 对账：填"现在有多少"，反推期初 ----------

// 【为什么要有这条】导入的是**过去三个月**的账。人对"现在有多少钱"一清二楚
// （打开手机银行就看见了），但"三个月前那天有多少"根本不知道 ——
// 现在的做法是让用户自己算「期初 = 现在 − 这三个月流水」，而这正是记账应用该替他做的事。
//
// 算法就是余额的定义，没有近似：
//   现在的余额 = 期初余额 + Σ(该账户从期初日到今天的变动)
//   ⇒ 期初余额 = 现在的余额 − Σ(变动)
// 只要 Σ 算对，导入完余额就**精确**等于用户填的那个数。
//
// ⚠️ 必须在**导入落库之后**调用 —— Σ 里要包含刚导进来的那些账。
//
// actuals: { 账户 id: 现在的余额（分）}
// 返回可直接拿去调 ops.updateAccount 的清单（没变化的账户不会出现在里面）。
function balancePatches(actuals) {
  const out = []
  const accs = store.getAccounts()
  const txs = store.getLiveTransactions()
  const map = {}
  accs.forEach(function (a) { map[a.id] = a })

  Object.keys(actuals || {}).forEach(function (id) {
    const actual = actuals[id]
    if (!money.isCents(actual)) return
    const acc = map[id]
    if (!acc) return
    // 期初余额只在「期初日当天及之后」的变动里生效（见 stats.scalarOf），
    // 而 entryTotals 的窗口是**左开右闭**，所以下界要往前挪一天。
    const from = acc.openingDate ? date.addDays(acc.openingDate, -1) : ''
    const totals = stats.entryTotals(txs, { from: from, to: '9999-12-31' })
    const delta = totals[id] || 0
    const opening = actual - delta
    if (opening === acc.openingBalance) return      // 本来就对，别白写一次
    out.push({
      accountId: id,
      name: acc.name,
      openingBalance: opening,
      before: acc.openingBalance,
      delta: delta,
      actual: actual,
      // wxml 里做不了格式化，界面上要显示"现在 1,234.56"这种句子
      actualText: money.formatCents(actual),
      openingText: money.formatCents(opening)
    })
  })
  return out
}

// ---------- 落库 ----------

// 把勾选的记录变成真正能写的交易：逐条过 accounting.buildTransaction（内含校验）。
// 返回 { txs, problems }
function buildTransactions(model, opts) {
  const o = opts || {}
  const today = o.today || date.todayStr()
  const accountById = {}
  ;(store.getAccounts() || []).forEach(function (a) { accountById[a.id] = a })

  const txs = []
  const problems = []
  const rows = (model && model.rows) || []

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (!r.include) continue
    if (r.rawScene === 'skip') continue
    if (r.status === 'invalid') continue

    const input = {
      scene: r.rawScene,
      amount: r.amount,
      date: r.date,
      category: (r.rawScene === 'income' || r.rawScene === 'expense' || r.rawScene === 'refund') ? r.category : '',
      note: r.summary || '',
      source: 'import',
      externalId: r.externalId || '',
      today: today
    }

    if (r.rawScene === 'transfer') {
      // 转账要两个账户：从哪、到哪。缺一个都记不成 —— 而且**不能**用同一个
      // 账户凑（校验器会拦下同一账户在一笔交易里出现两次）。
      const from = accountById[r.fromAccountId]
      const to = accountById[r.toAccountId]
      if (!from || !to) {
        problems.push({
          rowNumber: r.rowNumber,
          message: '这笔转账的两个账户还没配齐（要「' + (r.fromHint || '?') + '」和「' +
            (r.toHint || '?') + '」两侧都有账户）。'
        })
        continue
      }
      input.from = from
      input.to = to
    } else {
      const acc = accountById[r.accountId]
      if (!acc) {
        problems.push({
          rowNumber: r.rowNumber,
          message: '这行没指定账户。' + (r.accountHint
            ? ('账单里写的支付方式是「' + r.accountHint + '」，请在上面把它对到一个账户。')
            : '账单里没写支付方式，请在预览里给它选一个账户。')
        })
        continue
      }
      if (r.rawScene === 'expense') input.from = acc
      else input.to = acc                        // income / refund
    }

    const built = accounting.buildTransaction(input)
    if (!built.ok) {
      problems.push({ rowNumber: r.rowNumber, message: built.message || built.error })
      continue
    }

    // 再单独过一遍校验器：buildTransaction 内部已经校验过，这里是为了拿到
    // **带 today 的完整错误列表**，而且顺便断言"导入路径没有绕过校验"。
    const v = validator.validateTransaction(built.tx, accountById, { today: today })
    if (!v.ok) {
      problems.push({ rowNumber: r.rowNumber, message: v.errors[0].message })
      continue
    }
    txs.push(built.tx)
  }
  return { txs: txs, problems: problems }
}

// 真正写进账本。**整批原子**（走 ops.importBatch）。
// 返回 { ok, batchId, count, months, revision, problems, error }
//
// ⚠️ 有问题的行**不阻止整批**，而是"跳过它们，导入其余的，并逐行报告"
// （需求九.6：导入失败不会导致部分记录被误报为全部成功）。
// 报告里必须能看出：一共选了多少、成功多少、哪些行没进去、为什么。
function commit(model, opts) {
  const built = buildTransactions(model, opts)
  if (!built.txs.length) {
    return {
      ok: false, error: 'empty',
      message: built.problems.length
        ? ('选中的记录一条都没能通过校验。第一条的原因是：' + built.problems[0].message)
        : '没有勾选任何记录',
      problems: built.problems
    }
  }

  const meta = {
    source: (model && model.kind) || '',
    label: opts && opts.label ? opts.label : ('导入 ' + built.txs.length + ' 笔'),
    fileName: (opts && opts.fileName) || ''
  }
  const r = ops.importBatch(built.txs, meta)
  if (!r.ok) {
    return { ok: false, error: r.error || 'write-failed', message: r.message || '写入失败', problems: built.problems }
  }
  return {
    ok: true,
    batchId: r.batchId,
    count: r.count,
    months: r.months,
    revision: r.revision,
    problems: built.problems
  }
}

module.exports = {
  MAX_ROWS: MAX_ROWS,
  loadErrors: loadErrors,
  rowsFromSource: rowsFromSource,
  matchAccount: matchAccount,
  analyze: analyze,
  applyDecisions: applyDecisions,
  buildTransactions: buildTransactions,
  balancePatches: balancePatches,
  openingConflictsOf: openingConflictsOf,
  usedAccountIds: usedAccountIds,
  openingConflictRowCount: openingConflictRowCount,
  summarizeProblems: summarizeProblems,
  commit: commit
}
