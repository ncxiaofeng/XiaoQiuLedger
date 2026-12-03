// utils/importers/alipay.js
// 支付宝交易明细适配器。**格式已用真实样本确证**（2026-10 你给的 CSV）。
//
// 【和微信的三处关键差异，都是踩出来的】
//  ① 文件是 **GBK 编码**（微信是 xlsx）。解码在 csv.js 里，这里只管解析。
//  ② **退款在支付宝里是"不计收支"**，不是"收入"。
//     微信的做法是退款另起一行、收/支=收入、类型带"-退款"；
//     支付宝的做法是**收/支=不计收支 + 交易状态=退款成功 + 商品说明以"退款-"开头**。
//     如果按"不计收支就跳过"处理，那 10 笔退款会全被丢掉 ——
//     而它们恰恰是**支出的减项**，丢了会让这个月的支出虚增。
//  ③ 收/付款方式后面会缀 **`&红包` `&碰一下立减`** 这类促销词。
//     不剥掉的话，"工商银行储蓄卡(6927)&红包&优惠"会变成 30 多种不同的"支付方式"，
//     每一档都要用户手工指账户 —— 实际上它们就是同一张卡。

const money = require('../money.js')
const date = require('../date.js')
const text = require('../text.js')

const COLUMNS = {
  time: ['交易时间'],
  category: ['交易分类'],
  counterparty: ['交易对方'],
  account: ['对方账号'],
  product: ['商品说明'],
  dir: ['收/支', '收支'],
  amount: ['金额', '金额(元)'],
  payMethod: ['收/付款方式', '付款方式'],
  status: ['交易状态', '当前状态'],
  externalId: ['交易订单号', '订单号'],
  merchantId: ['商家订单号'],
  note: ['备注']
}

const REQUIRED = ['time', 'dir', 'amount']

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

function detect(rows) {
  const list = Array.isArray(rows) ? rows : []
  let best = -1
  let bestCols = null
  let bestScore = 0
  for (let i = 0; i < list.length && i < 200; i++) {
    const cols = mapColumns(list[i])
    const hit = Object.keys(cols).length
    const hasRequired = REQUIRED.every(function (k) { return cols[k] !== undefined })
    const score = hasRequired ? hit : 0
    if (score > bestScore) { bestScore = score; best = i; bestCols = cols }
  }
  if (best < 0) {
    return {
      ok: false, headerIndex: -1, cols: null,
      error: '没找到支付宝交易明细的表头行（应该有一行写着「交易时间 / 收/支 / 金额」）。'
    }
  }
  return { ok: true, headerIndex: best, cols: bestCols, error: '' }
}

function cellAt(row, idx) {
  if (idx === undefined || idx < 0) return ''
  const v = row[idx]
  return v === undefined || v === null ? '' : String(v).trim()
}

// 金额：去掉货币符号和千分位（支付宝导出的是纯数字，但别的版本可能带）
//
// ⚠️ 返回 null 表示"不能用" —— 注意 **0 也是 null**：
// money.parseAmount 要求金额 > 0（交易金额不能是 0，那是校验器明令拒绝的）。
// 但 0 元的行在支付宝账单里是**真实存在**的（免押冻结/解冻押金），
// 它们要判成"跳过"而不是"金额读不出来"。所以另给一个 isZeroAmount 去认它们 ——
// 第一版没分开，于是 0 元的行报的是"账单里没写清从哪到哪"，驴唇不对马嘴。
function parseAmountCell(s) {
  const clean = String(s == null ? '' : s).replace(/[¥￥\s,]/g, '')
  const r = money.parseAmount(clean)
  return r.ok ? r.cents : null
}

// 这一格的金额是不是 0（允许 ¥/逗号/小数点后任意个 0）
function isZeroAmount(s) {
  const clean = String(s == null ? '' : s).replace(/[¥￥,\s]/g, '')
  if (!clean) return false
  return /^-?0*(\.0*)?$/.test(clean)
}

function splitDateTime(s) {
  const v = String(s == null ? '' : s).trim().replace(/\//g, '-')
  const m = /^(\d{4}-\d{1,2}-\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?/.exec(v)
  if (!m) return { date: '', time: '' }
  const p = m[1].split('-')
  const d = date.toDateStr(Number(p[0]), Number(p[1]), Number(p[2]))
  return { date: date.isDateStr(d) ? d : '', time: m[2] || '' }
}

// 支付方式归一：剥掉 `&红包` `&碰一下立减` 这类促销后缀，并统一别名。
//
// ⚠️ 促销词有多少种取决于你那个月领了多少券 —— 样本里 5 张卡/钱包长出了
// 30 多种"支付方式"。不归一的话，用户在「账户对应」里要点 30 多次，
// 而实际上只有 5 个账户。
function normalizePayMethod(raw) {
  let s = String(raw == null ? '' : raw).trim()
  if (!s || s === '/') return ''
  const amp = s.indexOf('&')
  if (amp >= 0) s = s.slice(0, amp).trim()
  // "账户余额"和"余额"是同一个东西（支付宝余额），统一成一个名字，
  // 用户就只用指一次账户
  if (s === '账户余额') s = '余额'
  return s
}

// 不计收支的行：判断它到底属于哪一类。
// 返回 { scene, fromHint, toHint, skipReason }
function classifyNoFlow(typeCategory, product, status, payRaw) {
  const prod = String(product || '')
  const st = String(status || '')
  const pay = normalizePayMethod(payRaw)

  // ① 退款：**这才是支付宝里的退款**，是支出的减项，不是"不计收支"
  if (st.indexOf('退款') >= 0 || prod.indexOf('退款') >= 0) {
    return { scene: 'refund', accountHint: pay, skipReason: '' }
  }

  // ② 余额宝的转入/转出：两侧账户写在商品说明里
  if (prod.indexOf('余额宝') >= 0) {
    if (prod.indexOf('转入') >= 0) return { scene: 'transfer', fromHint: pay || '余额', toHint: '余额宝', skipReason: '' }
    if (prod.indexOf('转出') >= 0) return { scene: 'transfer', fromHint: '余额宝', toHint: pay || '余额', skipReason: '' }
  }

  // ③ 花呗还款：从卡还到花呗（负债）
  if (prod.indexOf('还款') >= 0 && (prod.indexOf('花呗') >= 0 || typeCategory === '信用借还')) {
    return { scene: 'transfer', fromHint: pay, toHint: '花呗', skipReason: '' }
  }

  // ④ 提现：从余额提到银行卡，但**账单里没写提到哪张卡** ——
  // 一侧未知就只能让用户补，不猜（猜错会让两个账户的余额都错）
  if (prod.indexOf('提现') >= 0 || typeCategory === '账户存取') {
    return {
      scene: 'transfer', fromHint: pay || '余额', toHint: '',
      skipReason: '这是提现，账单里只写了从哪出（' + (pay || '余额') + '），没写提到哪张卡。' +
        '请在「账户对应」里补上目标账户；补不上就先不导。'
    }
  }

  // ⑤ 剩下的（信用借还的免押冻结/解冻）金额都是 0，本来也没有资金流动
  return { scene: '', accountHint: '', skipReason: '' }
}

// 「口袋搬运」：钱只是换了个口袋，但支付宝把它标成了 支出/收入。
//
// 【为什么必须单独认这一类】最典型的是「支付宝小荷包-转入」：
// 账单里 收/支 写的是**支出**（不是"不计收支"），于是原来的口径把它记成一笔消费 ——
// 可是你的钱一分没少，只是从银行卡挪进了小荷包。后果有两个，都不显眼：
//   ① 当月支出虚增（样本里 3 笔 × 200 元 = 600 元）
//   ② 那 600 元在账本里凭空消失（既不在银行卡里，也没进任何资产）
//
// 【判据（三样同时满足，宁可漏不可错）】
//   ① 交易分类是「账户存取」——账单自己就说这是账户之间的搬运
//   ② 商品说明/交易对方里写着"转入/转出/存入/取出"——给出方向
//   ③ 有支付方式——另一侧就写在里面
// 判成转账之后，**另一侧要在「账户对应」里配**（多半是个你还没建的口袋账户）。
// 配不上就默认不勾、标出"缺账户"，绝不会静默算错。
function classifyPocketMove(category, product, counterparty, payRaw) {
  if (String(category || '').indexOf('账户存取') < 0) return null
  const pay = normalizePayMethod(payRaw)
  if (!pay) return null
  const text = String(product || '') + ' ' + String(counterparty || '')
  if (text.indexOf('转入') >= 0 || text.indexOf('存入') >= 0) {
    // 钱从"支付方式"那个账户，挪进"交易对方"那个口袋
    return { fromHint: pay, toHint: String(counterparty || '').trim() }
  }
  if (text.indexOf('转出') >= 0 || text.indexOf('取出') >= 0) {
    return { fromHint: String(counterparty || '').trim(), toHint: pay }
  }
  return null
}

// 一行 → 中性记录
function buildRecord(row, cols) {
  const timeRaw = cellAt(row, cols.time)
  if (!timeRaw) return null
  const dt = splitDateTime(timeRaw)
  if (!dt.date) return null

  const dirText = cellAt(row, cols.dir)
  const amount = parseAmountCell(cellAt(row, cols.amount))
  const category = cellAt(row, cols.category)
  const counterparty = cellAt(row, cols.counterparty)
  const product = cellAt(row, cols.product)
  const status = cellAt(row, cols.status)
  const payRaw = cellAt(row, cols.payMethod)
  const externalId = cellAt(row, cols.externalId)
  const merchantId = cellAt(row, cols.merchantId)
  const noteRaw = cellAt(row, cols.note)

  // 摘要：交易对方 + 商品说明（和微信那边同一套口径，去重指纹才对得上）
  let summary = counterparty
  if (product && product !== '/') summary = summary ? (summary + ' ' + product) : product

  const rec = {
    date: dt.date,
    time: dt.time,
    amount: amount,
    dir: '',
    scene: '',
    summary: summary,
    counterparty: counterparty,
    product: product,
    accountHint: '',
    accountHintInferred: false,
    fromHint: '',
    toHint: '',
    externalId: externalId,
    note: (noteRaw && noteRaw !== '/') ? noteRaw : '',
    rawStatus: status,
    rawType: category,
    merchantId: merchantId,
    skipReason: ''
  }

  // 先看它是不是"口袋搬运"（账单标成支出/收入的账户间转存）——
  // 这个判断要**在**普通的支出/收入之前，否则小荷包转入会被记成消费
  const pocket = classifyPocketMove(category, product, counterparty, payRaw)

  if (pocket) {
    rec.dir = 'none'
    rec.scene = 'transfer'
    rec.fromHint = pocket.fromHint
    rec.toHint = pocket.toHint
    rec.skipReason = '这是账户之间的搬运（' + (product || counterparty) + '），不是消费。' +
      '在「账户对应」里把两侧账户配好就能导；配不上就先不导。'
  } else if (dirText === '支出') {
    rec.dir = 'out'
    rec.scene = 'expense'
    rec.accountHint = normalizePayMethod(payRaw)
  } else if (dirText === '收入') {
    rec.dir = 'in'
    rec.scene = 'income'
    rec.accountHint = normalizePayMethod(payRaw)
    // 收入行没写付款方式 → 钱进的是**支付宝余额**（红包、转账收款都落这儿）。
    // 和微信那边同一个道理：不推的话这几行会因为"缺账户"默认不勾，
    // 用户看到的就是"又有几行没导进来"。推了要标出来（accountHintInferred）。
    if (!rec.accountHint) {
      rec.accountHint = '余额'
      rec.accountHintInferred = true
    }
  } else {
    // 不计收支：退款 / 余额宝互转 / 花呗还款 / 提现 / 零金额的押金冻结
    rec.dir = 'none'
    const c = classifyNoFlow(category, product, status, payRaw)
    if (c.scene === 'refund') {
      rec.scene = 'refund'                    // 退款是支出的减项
      rec.accountHint = c.accountHint
    } else if (c.scene === 'transfer') {
      rec.scene = 'transfer'
      rec.fromHint = c.fromHint || ''
      rec.toHint = c.toHint || ''
      rec.skipReason = c.skipReason || ''
    } else {
      // 金额为 0 的行（免押下单/解冻）根本没有资金流动，跳过是对的
      rec.scene = 'skip'
      rec.skipReason = isZeroAmount(cellAt(row, cols.amount))
        ? ('这一行金额是 0（' + (product || status || '信用借还') + '），' +
           '押金冻结/解冻这类没有真正的资金流动，跳过。')
        : ('这一行是「' + (product || category || '未知') + '」，账单里没写清从哪到哪，' +
           '没有自动导入。在明细页手动记一笔转账即可。')
    }
  }
  return rec
}

function toRecords(rows, headerIndex, cols) {
  const out = []
  const list = Array.isArray(rows) ? rows : []
  for (let i = headerIndex + 1; i < list.length; i++) {
    const rec = buildRecord(list[i], cols)
    if (rec) {
      rec.rowIndex = i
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
  splitDateTime: splitDateTime,
  normalizePayMethod: normalizePayMethod,
  isZeroAmount: isZeroAmount,
  classifyNoFlow: classifyNoFlow
}
