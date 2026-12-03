// utils/importers/wechat.js
// 微信支付账单适配器。**格式已用真实样本确证**（2026-10 的导出，见规划 G.4/G.5）。
//
// 表头在第 18 行（前 17 行是"微信昵称/起始时间"之类的元信息），
// 但**不能硬编码 18** —— 不同版本的导出前面那些行数不一样。所以扫描定位。
//
// ============================================================================
// 【最要紧的一条：退款是双行模型】
// 样本里 17 笔退款，在文件里是**两行**：
//   支出行：交易类型=商户消费，当前状态=已全额退款 / 已退款¥x.xx
//   收入行：交易类型带"-退款"（如"转账-退款"），收/支=收入
// 适配器的三条规则：
//   ① 支出行**一律按支出导入**，不要因为状态是"已退款"就跳过 ——
//      按期间导入时这一期确实发生了这笔消费；而且跳过它、退款行照收，
//      会凭空多出一笔收入。
//   ② 「收/支=收入 且 交易类型含退款/退还」→ refund（支出的减项），**不是 income**。
//      这条写错会让**月度收入虚增、支出虚减，而收支总额看起来完全正常** ——
//      是最难被发现的一类错。
//   ③ 「收/支 = /」→ 不计收支（提现、零钱通转入转出）。本版**默认跳过**，
//      原因见下面 buildRecord 里的说明。
// ============================================================================

const money = require('../money.js')
const date = require('../date.js')
const text = require('../text.js')

// 认表头用的列名。少一个不算错（微信加过列），但核心几列必须在。
const COLUMNS = {
  time: ['交易时间'],
  type: ['交易类型'],
  counterparty: ['交易对方'],
  product: ['商品'],
  dir: ['收/支', '收支'],
  amount: ['金额(元)', '金额（元）', '金额'],
  payMethod: ['支付方式'],
  status: ['当前状态', '交易状态'],
  externalId: ['交易单号'],
  merchantId: ['商户单号'],
  note: ['备注']
}

const REQUIRED = ['time', 'dir', 'amount']   // 这三列缺一列就没法导入

// 在表头行里找每一列的下标。
function mapColumns(headerRow) {
  const cols = {}
  const cells = (headerRow || []).map(function (c) { return text.stripBom(String(c == null ? '' : c)).trim() })
  Object.keys(COLUMNS).forEach(function (key) {
    const names = COLUMNS[key]
    for (let i = 0; i < cells.length; i++) {
      if (names.indexOf(cells[i]) >= 0) { cols[key] = i; return }
    }
  })
  return cols
}

// 扫描定位表头行。返回 { ok, headerIndex, cols, error }
function detect(rows) {
  const list = Array.isArray(rows) ? rows : []
  let best = -1
  let bestCols = null
  let bestScore = 0

  for (let i = 0; i < list.length && i < 200; i++) {
    const cols = mapColumns(list[i])
    const hit = Object.keys(cols).length
    const hasRequired = REQUIRED.every(function (k) { return cols[k] !== undefined })
    // 计分：必需列齐了才考虑；命中列数多的赢
    const score = hasRequired ? hit : 0
    if (score > bestScore) { bestScore = score; best = i; bestCols = cols }
  }

  if (best < 0) {
    return {
      ok: false, headerIndex: -1, cols: null,
      error: '在文件里没找到微信账单的表头行（应该有一行写着「交易时间 / 收/支 / 金额(元)」）。' +
        '请确认导出的确实是「微信支付账单明细」，而不是别的表格。'
    }
  }
  return { ok: true, headerIndex: best, cols: bestCols, error: '' }
}

function cellAt(row, idx) {
  if (idx === undefined || idx < 0) return ''
  const v = row[idx]
  return v === undefined || v === null ? '' : String(v).trim()
}

// 金额：去掉可能的货币符号和千分位。
// xlsx 里这一列是纯数字（已确证），但 CSV 导出/粘贴时可能带 ¥ 或逗号。
function parseAmountCell(s) {
  const clean = String(s == null ? '' : s)
    .replace(/[¥￥\s,]/g, '')
  const r = money.parseAmount(clean)
  return r.ok ? r.cents : null
}

// 拆 'YYYY-MM-DD HH:MM:SS'（xlsx 的日期列已被 xlsx.js 转成这个形态）
function splitDateTime(s) {
  const v = String(s == null ? '' : s).trim().replace(/\//g, '-')
  const m = /^(\d{4}-\d{1,2}-\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?/.exec(v)
  if (!m) return { date: '', time: '' }
  const ymd = m[1].split('-')
  const d = date.toDateStr(Number(ymd[0]), Number(ymd[1]), Number(ymd[2]))
  return { date: date.isDateStr(d) ? d : '', time: m[2] || '' }
}

// 支付方式那一列是 '/' 时，从"当前状态"里再捞一次线索。
//
// 【为什么要多这一步】实测这份账单里有 36 行（全是收入）的支付方式列写着 '/'，
// 而它们的当前状态是「已存入零钱」—— 账户其实写得明明白白，只是不在你以为的那一列。
// 不捞这一把，这 36 行全要用户手工指账户（占收入的 2/3）。
//
// ⚠️ 认不出来就**留空**，不要猜。猜错账户的后果是余额对不上，而用户
// 根本不会想到"是导入时猜错了"。留空最多让他多点一下。
// 返回 { hint, inferred }。inferred=true 表示"这不是账单明写的，是推出来的"，
// 界面上会标出来让用户扫一眼 —— 推出来的东西不该和账单原文长得一样。
function inferAccountHint(payMethod, statusText, dirText) {
  const p = String(payMethod == null ? '' : payMethod).trim()
  if (p && p !== '/') return { hint: p, inferred: false }
  const s = String(statusText == null ? '' : statusText)
  // ⚠️ 「已存入零钱通」必须在「已存入零钱」之前判 —— 后者是前者的子串
  if (s.indexOf('已存入零钱通') >= 0) return { hint: '零钱通', inferred: true }
  if (s.indexOf('已存入零钱') >= 0) return { hint: '零钱', inferred: true }
  // 收款行（收入）且状态只说"已到账"：微信里的收款默认落进**零钱** ——
  // 红包、别人转账、从别处提现进来都是。
  // 这一条是**推断**，所以带 inferred 标记，界面上会显示成"零钱（推断）"。
  // 不推的话这两行会因为"缺账户"默认不勾，用户看到的就是"又没导进来"。
  if (dirText === '收入' && s.indexOf('到账') >= 0) return { hint: '零钱', inferred: true }
  return { hint: '', inferred: false }
}

// 「收/支 = /」的那些行其实**全都是转账**，而且两侧账户基本都写在账单里 ——
// 只要肯找。实测 17 行是这样分布的：
//   零钱提现         ×10  交易对方="工商银行(6927)"，支付方式="工商银行储蓄卡(6927)"
//                          → 零钱 → 那张卡
//   转入零钱通-来自零钱 ×4  支付方式="零钱"     → 零钱 → 零钱通
//   零钱通转出-到零钱   ×2  支付方式="零钱通"   → 零钱通 → 零钱
//   从3****73的QQ钱包转到零钱 ×1                → QQ钱包 → 零钱
//
// 原来的做法是整批跳过、让用户手记。但账单里明明写着方向，跳过等于把
// 本该程序干的活推给人 —— 而且用户很可能就此漏掉（微信余额和银行卡对不上，
// 却不知道是"提现没记"造成的）。
//
// ⚠️ 认不出来（模板变了）就返回空的 from/to，让它退回"跳过"那条路，
// 并说清为什么。猜错方向比不导更糟：余额会对不上，而用户不会怀疑是导入干的。
function inferTransfer(typeText, payMethodRaw, counterparty) {
  const type = String(typeText == null ? '' : typeText)
  const cp = String(counterparty == null ? '' : counterparty).trim()
  // ⚠️ 方向可能写在**两列里任意一列**：类型列写"零钱提现"、"转入零钱通-来自零钱"，
  // 而 QQ 钱包那笔把方向写在**交易对方**列（"从3*******73的QQ钱包转到零钱"），
  // 类型列只有一个"其他"。所以两边拼起来一起找。
  // ⚠️ 对方那一列经常是 '/'（表示"没有对方"，比如零钱通内部互转）。
  // 不剔掉的话正则会把那个斜杠当成账户名的一部分，推出 "零钱 /" 这种账户 ——
  // 它跟"零钱"匹配不上，于是这一行又会掉回"跳过"，白白浪费一条推断。
  const cpClean = (cp && cp !== '/') ? cp : ''
  const hay = type + ' ' + cpClean
  const pay = String(payMethodRaw == null ? '' : payMethodRaw).trim()
  const payOk = (pay && pay !== '/') ? pay : ''

  // 捕获组统一过一道：去掉首尾空白和结尾的 '/'
  function pick(s) {
    return String(s == null ? '' : s).replace(/\s*\/\s*$/, '').trim()
  }

  // 提现：从零钱到那张卡。对方列写的是"工商银行(6927)"（短），
  // 支付方式列写的是"工商银行储蓄卡(6927)"（全）—— 优先用全的那个。
  if (type.indexOf('提现') >= 0) {
    return { from: '零钱', to: payOk || cpClean }
  }

  // ⚠️ 这两条的转入/转出**不能拿支付方式列去补**：零钱通转出时，
  // 支付方式列写的是"零钱通"——那是**转出方**。拿它当转入方会推出
  // "零钱通 → 零钱通"，自己转给自己。方向只能从类型文字里读。
  let m = /转入零钱通(?:[-—]?来自?(.+))?/.exec(hay)
  if (m) return { from: pick(m[1]) || payOk || '零钱', to: '零钱通' }

  m = /零钱通转出(?:[-—]?[到至](.*))?/.exec(hay)
  if (m) return { from: '零钱通', to: pick(m[1]) || '零钱' }

  // "从X转到零钱"：X 里可能带打码的账号（"3*******73的QQ钱包"），
  // 取"的"字后面的部分才像账户名。
  m = /从(.+?)(?:转|存|提)?[入到](零钱通|零钱)/.exec(hay)
  if (m) {
    let src = pick(m[1])
    const di = src.lastIndexOf('的')
    if (di >= 0) src = src.slice(di + 1)
    return { from: src, to: m[2] }
  }

  return { from: '', to: '' }
}

// 一行 → 导入记录（**中性形态**，不含账户和分类 —— 那两个由 importer 决定）
//
// 返回 null 表示这一行不是数据行（空行、说明行）。
function buildRecord(row, cols) {
  const timeRaw = cellAt(row, cols.time)
  if (!timeRaw) return null
  const dt = splitDateTime(timeRaw)
  if (!dt.date) return null          // 时间列解析不出来 → 当成非数据行

  const dirText = cellAt(row, cols.dir)
  const amount = parseAmountCell(cellAt(row, cols.amount))
  const typeText = cellAt(row, cols.type)
  const statusText = cellAt(row, cols.status)
  const counterparty = cellAt(row, cols.counterparty)
  const product = cellAt(row, cols.product)
  const payMethod = cellAt(row, cols.payMethod)
  const externalId = cellAt(row, cols.externalId)
  const merchantId = cellAt(row, cols.merchantId)
  const noteRaw = cellAt(row, cols.note)

  // 摘要：交易对方 + 商品说明。两个都空就留空（明细页会回落到类型名）
  let summary = counterparty
  if (product && product !== '/') summary = summary ? (summary + ' ' + product) : product

  // 备注里藏着 服务费/已优惠，保留 —— 它们是真实发生的金额变化
  const note = (noteRaw && noteRaw !== '/') ? noteRaw : ''

  const rec = {
    date: dt.date,
    time: dt.time,
    amount: amount,
    dir: '',
    scene: '',
    summary: summary,
    // 交易对方单独留一份：分类的历史记忆按它来记（商品说明每次都不同，
    // 而"拼多多平台商户"这种对方名是稳定的）
    counterparty: counterparty,
    product: product,
    accountHint: '',
    accountHintInferred: false,
    fromHint: '',
    toHint: '',
    externalId: externalId,
    note: note,
    rawStatus: statusText,
    rawType: typeText,
    merchantId: merchantId,
    skipReason: ''
  }

  const hintInfo = inferAccountHint(payMethod, statusText, dirText)
  rec.accountHint = hintInfo.hint
  rec.accountHintInferred = hintInfo.inferred

  // ---- 收/支 三值 ----
  if (dirText === '支出') {
    rec.dir = 'out'
    // ① 支出行一律按支出导入。**"已全额退款"也不能跳过** ——
    // 退款是另一行（收入行）负责冲减的，跳过这一行会让退款凭空多出一笔。
    rec.scene = 'expense'
  } else if (dirText === '收入') {
    rec.dir = 'in'
    // ② 退款走 refund（支出减项），不走 income
    if (/退款|退还/.test(typeText)) rec.scene = 'refund'
    else rec.scene = 'income'
  } else {
    // ③ '/' = 不计收支：提现、零钱通转入转出 —— 这些**都是转账**。
    // 两侧账户从"交易类型"的文字里推（见 inferTransfer）。
    rec.dir = 'none'
    const tr = inferTransfer(typeText, payMethod, counterparty)
    if (tr.from && tr.to && tr.from !== tr.to) {
      rec.scene = 'transfer'
      rec.fromHint = tr.from
      rec.toHint = tr.to
    } else {
      rec.scene = 'skip'
      rec.skipReason = '这行是账户之间的搬运（「' + (typeText || '未知类型') +
        '」），但账单里没写清是从哪到哪，所以没有自动导入。' +
        '在明细页手动记一笔转账即可（记错方向会让余额对不上）。'
    }
  }

  return rec
}

// 整表 → 记录数组
function toRecords(rows, headerIndex, cols) {
  const out = []
  const list = Array.isArray(rows) ? rows : []
  for (let i = headerIndex + 1; i < list.length; i++) {
    const rec = buildRecord(list[i], cols)
    if (rec) {
      rec.rowIndex = i                    // 数组下标（importer 会换成表格行号）
      out.push(rec)
    }
  }
  return out
}

module.exports = {
  COLUMNS: COLUMNS,
  detect: detect,
  mapColumns: mapColumns,
  buildRecord: buildRecord,
  toRecords: toRecords,
  parseAmountCell: parseAmountCell,
  splitDateTime: splitDateTime
}
