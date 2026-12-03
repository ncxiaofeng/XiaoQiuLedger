// tools/probe-wechat.js
// 微信支付账单的**语义**分析：回答"退款到底怎么记"这个决定性问题。
//
// 用法： node tools/probe-wechat.js <xlsx 文件路径>
//
// 【为什么这一步不能跳过】
// 微信账单里退款有两种可能的记法，它们的适配器写法完全相反：
//   ① 单行模型：原消费那一行的「当前状态」变成"已全额退款"/"已退款¥x.xx"
//   ② 双行模型：原消费一行（支出）+ 退款到账另起一行（收入，交易类型带"-退款"）
// 如果实际是双行而适配器按单行写，退款会被漏掉；
// 如果实际是单行而按双行写，会凭空多出一笔收入。
// **两种错误都不会报错**，只会让月度收支静静地偏掉。
//
// 样本里两种特征都出现了（33 行退款状态 + 17 行"-退款"类型），
// 所以必须用交叉统计把它们的关系算清楚，不能靠猜。
//
// ⚠️ 输出只有计数和已知的分类标签，**不含商户名、金额、单号**。

const fs = require('fs')
const zlib = require('zlib')

function readZip(buf) {
  let eocd = -1
  const lowest = Math.max(0, buf.length - 22 - 65536)
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('找不到 EOCD')
  const total = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const map = {}
  for (let n = 0; n < total; n++) {
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8')
    const method = buf.readUInt16LE(localOff + 8)
    const compSize = buf.readUInt32LE(p + 20)
    const fnLen = buf.readUInt16LE(localOff + 26)
    const exLen = buf.readUInt16LE(localOff + 28)
    const data = buf.slice(localOff + 30 + fnLen + exLen, localOff + 30 + fnLen + exLen + compSize)
    map[name] = function () { return method === 0 ? data : zlib.inflateRawSync(data) }
    p += 46 + nameLen + extraLen + commentLen
  }
  return map
}

function unescapeXml(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(Number(d)) })
    .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)) })
    .replace(/&amp;/g, '&')
}

function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref)
  let n = 0
  for (let i = 0; i < m[1].length; i++) n = n * 26 + (m[1].charCodeAt(i) - 64)
  return n - 1
}

const path = process.argv[2]
if (!path) { console.error('用法： node tools/probe-wechat.js <xlsx 文件路径>'); process.exit(1) }

const buf = fs.readFileSync(path)
const zip = readZip(buf)
const readXml = function (n) { return zip[n] ? zip[n]().toString('utf8') : null }

const shared = []
const sx = readXml('xl/sharedStrings.xml')
if (sx) {
  const re = /<si>([\s\S]*?)<\/si>/g
  let m
  while ((m = re.exec(sx)) !== null) {
    const parts = []
    const tr = /<t[^>]*>([\s\S]*?)<\/t>/g
    let tm
    while ((tm = tr.exec(m[1])) !== null) parts.push(unescapeXml(tm[1]))
    shared.push(parts.join(''))
  }
}

let sheetName = null
Object.keys(zip).forEach(function (n) { if (!sheetName && /^xl\/worksheets\/sheet\d+\.xml$/.test(n)) sheetName = n })
const sheetXml = readXml(sheetName)

// 解析成行 → 值数组
const rows = []
const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g
let rm
while ((rm = rowRe.exec(sheetXml)) !== null) {
  const rNum = Number(/r="(\d+)"/.exec(rm[1])[1])
  const cells = {}
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
  let cm
  while ((cm = cellRe.exec(rm[2])) !== null) {
    const refM = /r="([A-Z]+\d+)"/.exec(cm[1])
    const tM = /\bt="([^"]+)"/.exec(cm[1])
    const vt = /<v>([\s\S]*?)<\/v>/.exec(cm[2] || '')
    const raw = vt ? unescapeXml(vt[1]) : ''
    const t = tM ? tM[1] : 'n'
    cells[refM ? colIndex(refM[1]) : -1] = (t === 's') ? (shared[Number(raw)] || '') : raw
  }
  rows.push({ r: rNum, v: cells })
}

// 找表头（列名 → 列下标）
const FIELDS = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)',
  '支付方式', '当前状态', '交易单号', '商户单号', '备注']
let header = null
rows.forEach(function (row) {
  if (header) return
  const vals = Object.keys(row.v).map(function (k) { return row.v[k] })
  if (FIELDS.filter(function (f) { return vals.indexOf(f) >= 0 }).length >= 8) header = row
})
if (!header) { console.error('找不到表头'); process.exit(1) }

const C = {}
FIELDS.forEach(function (f) {
  Object.keys(header.v).forEach(function (k) { if (header.v[k] === f) C[f] = Number(k) })
})

const data = rows.filter(function (r) { return r.r > header.r })
const get = function (row, field) { return row.v[C[field]] === undefined ? '' : row.v[C[field]] }
const isRefundStatus = function (s) { return /退款|退还/.test(s) }
const isRefundType = function (s) { return /退款|退还/.test(s) }

console.log('数据行：' + data.length)
console.log('')

// ---------- 1. 「/」到底是什么 ----------
console.log('════ 问题一：收/支 = "/" 的行是什么动作 ════')
const slashTypes = {}
data.filter(function (r) { return get(r, '收/支') === '/' }).forEach(function (r) {
  const t = get(r, '交易类型')
  slashTypes[t] = (slashTypes[t] || 0) + 1
})
console.log('  共 ' + data.filter(function (r) { return get(r, '收/支') === '/' }).length + ' 行，交易类型分布：')
Object.keys(slashTypes).sort(function (a, b) { return slashTypes[b] - slashTypes[a] }).forEach(function (k) {
  console.log('    ' + String(slashTypes[k]).padStart(3) + ' × ' + k)
})
console.log('  → 判定：这些是**账户间搬运**（提现 / 零钱通转入转出），应归为 transfer，不计收支')

console.log('')
console.log('════ 问题二：退款是单行模型还是双行模型 ════')

const expenseRows = data.filter(function (r) { return get(r, '收/支') === '支出' })
const incomeRows = data.filter(function (r) { return get(r, '收/支') === '收入' })

const eStatusRefund = expenseRows.filter(function (r) { return isRefundStatus(get(r, '当前状态')) })
const eTypeRefund = expenseRows.filter(function (r) { return isRefundType(get(r, '交易类型')) })
const iTypeRefund = incomeRows.filter(function (r) { return isRefundType(get(r, '交易类型')) })
const iStatusRefund = incomeRows.filter(function (r) { return isRefundStatus(get(r, '当前状态')) })

console.log('  【支出行】共 ' + expenseRows.length)
console.log('      当前状态含"退款/退还"：' + eStatusRefund.length)
console.log('      交易类型含"退款/退还"：' + eTypeRefund.length)
console.log('  【收入行】共 ' + incomeRows.length)
console.log('      交易类型含"退款/退还"：' + iTypeRefund.length + '   ← 若是双行模型，这里应当 > 0')
console.log('      当前状态含"退款/退还"：' + iStatusRefund.length)

// 类型含退款的收入行，它们的当前状态是什么
if (iTypeRefund.length) {
  const st = {}
  iTypeRefund.forEach(function (r) { st[get(r, '当前状态')] = (st[get(r, '当前状态')] || 0) + 1 })
  console.log('')
  console.log('      「类型含退款的收入行」的当前状态分布：')
  Object.keys(st).forEach(function (k) { console.log('        ' + String(st[k]).padStart(3) + ' × ' + k) })
}

// 支出行的退款状态分布
if (eStatusRefund.length) {
  const st = {}
  eStatusRefund.forEach(function (r) {
    const s = get(r, '当前状态').replace(/\d/g, '#')
    st[s] = (st[s] || 0) + 1
  })
  console.log('')
  console.log('      「支出行」的退款状态分布（数字已打码）：')
  Object.keys(st).forEach(function (k) { console.log('        ' + String(st[k]).padStart(3) + ' × ' + k) })
}

// ---------- 结论 ----------
console.log('')
console.log('════ 判定 ════')
if (iTypeRefund.length > 0 && eStatusRefund.length > 0) {
  console.log('  **双行模型成立，而且两边都有**：')
  console.log('    · ' + eStatusRefund.length + ' 行支出被标记为已退款/已全额退款（这是**原消费**）')
  console.log('    · ' + iTypeRefund.length + ' 行是退款到账（这是**退回的钱**，收/支=收入）')
  console.log('')
  console.log('  → 适配器规则：')
  console.log('    1. 支出行一律按 expense 导入（**不要因为状态是"已全额退款"就跳过**）')
  console.log('       理由：按期间导入时，这一期确实发生了这笔消费；')
  console.log('       而且如果跳过它，而退款行照收，就会凭空多出一笔收入')
  console.log('    2. 收/支=收入 且 交易类型含"退款" → 归为 refund（支出减项），**不是 income**')
  console.log('       这条错了会让月度收入虚增、支出虚减，但总额看起来没问题')
  console.log('    3. 收/支="/" → transfer（零钱提现、零钱通转入转出）')
  console.log('')
  console.log('  两条合起来的净效果：消费 +100、退款 −100，支出净额 0，净资产不变 ✓')
} else if (eStatusRefund.length > 0 && iTypeRefund.length === 0) {
  console.log('  **单行模型**：退款只体现在原消费行的状态里，没有独立的收入行。')
  console.log('  → 适配器规则：状态为"已全额退款"的支出行应导入为 refund；')
  console.log('    状态为"已退款¥x.xx"的按该金额拆成 expense + refund 两条。')
} else {
  console.log('  两种特征都不明显，需要人工看几行原始数据才能定。（这个样本不符合预期）')
}

console.log('')
console.log('════ 问题三：支付方式能否用于账户匹配 ════')
const pay = {}
data.forEach(function (r) { pay[get(r, '支付方式')] = (pay[get(r, '支付方式')] || 0) + 1 })
Object.keys(pay).sort(function (a, b) { return pay[b] - pay[a] }).forEach(function (k) {
  console.log('  ' + String(pay[k]).padStart(4) + ' × ' + k.replace(/\d/g, '#'))
})
console.log('  → 判定：' + (Object.keys(pay).length <= 12
  ? '取值有限，**可以做固定映射**（零钱→微信余额、零钱通→单独账户、银行卡按尾号匹配）'
  : '取值较多，需要用户手工建立映射表'))

console.log('')
console.log('════ 问题四：交易单号能否做去重键 ════')
const ids = data.map(function (r) { return get(r, '交易单号') })
const uniq = {}
ids.forEach(function (x) { uniq[x] = (uniq[x] || 0) + 1 })
const dup = Object.keys(uniq).filter(function (k) { return uniq[k] > 1 })
const lens = ids.map(function (x) { return x.length })
console.log('  交易单号：' + ids.length + ' 个，去重后 ' + Object.keys(uniq).length + ' 个')
console.log('  长度范围：' + Math.min.apply(null, lens) + '~' + Math.max.apply(null, lens))
console.log('  非空：' + ids.filter(function (x) { return x !== '' }).length + '/' + ids.length)
if (dup.length === 0) {
  console.log('  → 判定：✅ **天然唯一**，是理想的去重键（务必按字符串存，28~45 位数字转 Number 会丢精度）')
} else {
  console.log('  → 判定：⚠️ 有 ' + dup.length + ' 个单号重复出现，去重时要注意')
}
