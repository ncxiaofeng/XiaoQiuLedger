// tools/probe-xlsx.js
// xlsx 账单的**结构**分析。目的是拿到写解析器需要的全部格式事实：
// 表头在第几行、每列是什么类型、日期是「序列号」还是「字符串」、金额带不带 ¥。
//
// 用法： node tools/probe-xlsx.js <xlsx 文件路径>
//
// ⚠️ 输出**不含任何交易内容**：不打印商户名、金额、订单号、备注。
// 只打印"类型 / 形态 / 区间 / 位数"这类格式事实。写解析器需要的是格式，不是内容。
//
// 【为什么日期类型是决定性的】
// xlsx 的日期可能是两种完全不同的东西：
//   ① 数字序列号（如 46025）+ 一个日期格式的样式 → 需要按 Excel 纪元换算，
//      而且有 1900 闰年 bug（Excel 认为 1900-02-29 存在）
//   ② 字符串 "2026-07-12 12:30:00" → 直接解析
// 这两种的解析代码毫无共同点，猜错会得到 1970 年或 1900 年的日期，
// 而且不会报错 —— 只会把所有账目归到一个荒唐的月份里。

const fs = require('fs')
const zlib = require('zlib')

// ---------- ZIP ----------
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
    const dataStart = localOff + 30 + fnLen + exLen
    const data = buf.slice(dataStart, dataStart + compSize)
    map[name] = function () {
      if (method === 0) return data
      if (method === 8) return zlib.inflateRawSync(data)
      throw new Error('压缩方法 ' + method + ' 不支持：' + name)
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return map
}

// ---------- XML 小工具 ----------
function unescapeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(Number(d)) })
    .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)) })
    .replace(/&amp;/g, '&')
}

// 列号字母 → 0 基下标：A→0, Z→25, AA→26
function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref)
  if (!m) return -1
  let n = 0
  for (let i = 0; i < m[1].length; i++) n = n * 26 + (m[1].charCodeAt(i) - 64)
  return n - 1
}

// ---------- 主流程 ----------
const path = process.argv[2]
if (!path) { console.error('用法： node tools/probe-xlsx.js <xlsx 文件路径>'); process.exit(1) }

const buf = fs.readFileSync(path)
const zip = readZip(buf)

const readXml = function (name) {
  const f = zip[name]
  return f ? f().toString('utf8') : null
}

// 共享字符串表
const sharedXml = readXml('xl/sharedStrings.xml')
const shared = []
if (sharedXml) {
  const re = /<si>([\s\S]*?)<\/si>/g
  let m
  while ((m = re.exec(sharedXml)) !== null) {
    // <si> 里可能有多个 <r><t> 富文本段，全部拼起来
    const parts = []
    const tr = /<t[^>]*>([\s\S]*?)<\/t>/g
    let tm
    while ((tm = tr.exec(m[1])) !== null) parts.push(unescapeXml(tm[1]))
    shared.push(parts.join(''))
  }
}
console.log('共享字符串：' + shared.length + ' 条')

// 样式：cellXfs 里每一项的 numFmtId，用来判断"数字型单元格是不是日期"
const stylesXml = readXml('xl/styles.xml')
const numFmtOfStyle = []
if (stylesXml) {
  const xfsBlock = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)
  if (xfsBlock) {
    const re = /<xf\b[^>]*\/?>/g
    let m
    while ((m = re.exec(xfsBlock[1])) !== null) {
      const nf = /numFmtId="(\d+)"/.exec(m[0])
      numFmtOfStyle.push(nf ? Number(nf[1]) : 0)
    }
  }
}
// Excel 内置的日期格式号
const BUILTIN_DATE_FMT = [14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]
const customDateFmt = {}
if (stylesXml) {
  const re = /<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g
  let m
  while ((m = re.exec(stylesXml)) !== null) {
    // 含 y/m/d/h 的格式码视为日期
    if (/[ymdhs]/i.test(m[2].replace(/\[[^\]]*\]/g, ''))) customDateFmt[m[1]] = m[2]
  }
}
function isDateStyle(s) {
  if (s === undefined || s === null) return false
  const id = numFmtOfStyle[s]
  if (id === undefined) return false
  if (BUILTIN_DATE_FMT.indexOf(id) >= 0) return true
  return customDateFmt[String(id)] !== undefined
}
console.log('样式：' + numFmtOfStyle.length + ' 个 cellXf；其中日期样式 ' +
  numFmtOfStyle.map(function (_, i) { return i }).filter(isDateStyle).length + ' 个')

// 第一个工作表
let sheetName = null
Object.keys(zip).forEach(function (n) {
  if (!sheetName && /^xl\/worksheets\/sheet\d+\.xml$/.test(n)) sheetName = n
})
if (!sheetName) { console.error('没有工作表'); process.exit(1) }
const sheetXml = readXml(sheetName)
console.log('工作表：' + sheetName)

// 逐行解析成稀疏矩阵。每格记 {t: 类型, v: 值, s: 样式}
const rows = []
const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g
let rm
while ((rm = rowRe.exec(sheetXml)) !== null) {
  const rAttr = /r="(\d+)"/.exec(rm[1])
  const rNum = rAttr ? Number(rAttr[1]) : rows.length + 1
  const cells = []
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
  let cm
  while ((cm = cellRe.exec(rm[2])) !== null) {
    const attrs = cm[1]
    const inner = cm[2] || ''
    const refM = /r="([A-Z]+\d+)"/.exec(attrs)
    const tM = /\bt="([^"]+)"/.exec(attrs)
    const sM = /\bs="(\d+)"/.exec(attrs)
    const vt = /<v>([\s\S]*?)<\/v>/.exec(inner)
    const isT = /<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>/.exec(inner)
    cells.push({
      col: refM ? colIndex(refM[1]) : cells.length,
      t: tM ? tM[1] : 'n',
      raw: vt ? unescapeXml(vt[1]) : (isT ? unescapeXml(isT[1]) : ''),
      s: sM ? Number(sM[1]) : undefined
    })
  }
  rows.push({ r: rNum, cells: cells })
}
console.log('行数：' + rows.length)

// 取值：共享字符串解引用
function valueOf(cell) {
  if (!cell) return ''
  if (cell.t === 's') return shared[Number(cell.raw)] !== undefined ? shared[Number(cell.raw)] : ''
  if (cell.t === 'inlineStr') return cell.raw
  return cell.raw
}

// ---------- 找表头行 ----------
const FIELDS = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)',
  '支付方式', '当前状态', '交易单号', '商户单号', '备注', '交易分类', '商品说明', '交易订单号']
let headerRow = null, headerScore = 0
rows.forEach(function (row) {
  const texts = row.cells.map(valueOf)
  const hits = FIELDS.filter(function (f) { return texts.indexOf(f) >= 0 }).length
  if (hits > headerScore) { headerScore = hits; headerRow = row }
})
if (!headerRow) { console.error('找不到表头行'); process.exit(1) }

console.log('')
console.log('════════ 表头 ════════')
console.log('位置：第 ' + headerRow.r + ' 行（文件里的行号），命中 ' + headerScore + ' 个字段名')
const headerCells = headerRow.cells.slice().sort(function (a, b) { return a.col - b.col })
console.log('列数：' + headerCells.length)
headerCells.forEach(function (c) {
  console.log('  [' + c.col + '] ' + JSON.stringify(valueOf(c)))
})

// 表头之前有几行元信息（导出时间、昵称等），解析器要跳过
console.log('')
console.log('表头之前的行数：' + (headerRow.r - 1) + '（解析器要跳过）')

// ---------- 逐列分析数据行 ----------
const dataRows = rows.filter(function (r) { return r.r > headerRow.r })
console.log('数据行数：' + dataRows.length)

console.log('')
console.log('════════ 各列形态（不含具体内容）════════')
headerCells.forEach(function (hc) {
  const name = valueOf(hc)
  if (!name) return
  const stats = {
    n: 0, empty: 0, shared: 0, num: 0, inline: 0,
    dateStyled: 0, hasDecimal: 0, maxDecimals: 0,
    min: null, max: null, lenMin: 999, lenMax: 0,
    looksDate: 0, looksMoney: 0, hasYen: 0
  }
  dataRows.forEach(function (row) {
    let cell = null
    for (let i = 0; i < row.cells.length; i++) if (row.cells[i].col === hc.col) { cell = row.cells[i]; break }
    if (!cell) { stats.empty++; return }
    const v = valueOf(cell)
    if (v === '') { stats.empty++; return }
    stats.n++
    if (cell.t === 's') stats.shared++
    else if (cell.t === 'inlineStr') stats.inline++
    else stats.num++
    if (isDateStyle(cell.s)) stats.dateStyled++
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(v)) stats.looksDate++
    if (/[¥￥]/.test(v)) stats.hasYen++
    if (/^-?\d+(\.\d+)?$/.test(v)) {
      stats.looksMoney++
      const dot = v.indexOf('.')
      const dec = dot < 0 ? 0 : v.length - dot - 1
      if (dec > 0) stats.hasDecimal++
      if (dec > stats.maxDecimals) stats.maxDecimals = dec
      const num = Number(v)
      if (stats.min === null || num < stats.min) stats.min = num
      if (stats.max === null || num > stats.max) stats.max = num
    }
    if (v.length < stats.lenMin) stats.lenMin = v.length
    if (v.length > stats.lenMax) stats.lenMax = v.length
  })

  const bits = []
  bits.push('非空 ' + stats.n + '/' + dataRows.length)
  if (stats.empty) bits.push('空 ' + stats.empty)
  if (stats.shared) bits.push('共享字符串 ' + stats.shared)
  if (stats.inline) bits.push('内联字符串 ' + stats.inline)
  if (stats.num) bits.push('数字 ' + stats.num)
  if (stats.dateStyled) bits.push('★日期样式 ' + stats.dateStyled)
  if (stats.looksDate) bits.push('★文本日期 ' + stats.looksDate)
  if (stats.hasYen) bits.push('★带¥ ' + stats.hasYen)
  if (stats.looksMoney) bits.push('形似数字 ' + stats.looksMoney + '（最多 ' + stats.maxDecimals + ' 位小数）')
  if (stats.min !== null) bits.push('数值区间 ' + stats.min + '~' + stats.max)
  bits.push('文本长度 ' + (stats.lenMin === 999 ? 0 : stats.lenMin) + '~' + stats.lenMax)

  console.log('')
  console.log('  [' + hc.col + '] ' + name)
  console.log('      ' + bits.join('；'))

  // 给出这一列该怎么解析的判定
  if (stats.dateStyled > stats.n * 0.8) {
    console.log('      → 判定：**Excel 日期序列号**（需按纪元换算，注意 1900 闰年 bug）')
  } else if (stats.looksDate > stats.n * 0.8) {
    console.log('      → 判定：**文本日期**（直接按字符串解析）')
  } else if (stats.num > stats.n * 0.8 && stats.maxDecimals > 0) {
    console.log('      → 判定：**数字（小数）**' + (stats.hasYen ? '，且带 ¥ 前缀' : '，无货币符号'))
  } else if (stats.num > stats.n * 0.8) {
    console.log('      → 判定：**数字（整数）**')
  } else {
    console.log('      → 判定：混合类型，解析器需要逐个单元格判断')
  }
})

// ---------- 低基数列的取值表（数字打码）----------
//
// 这是写适配器**最需要**的一块：`收/支` 到底有哪几种值、`当前状态` 里
// 那些带 ¥ 的退款态长什么样、`支付方式` 有哪几种（决定账户匹配怎么做）。
//
// ⚠️ 这些是**枚举取值**，不是个人数据；但带 ¥ 的状态里夹着金额，
// 所以把所有数字串打码成 # 再打印 —— 保留了"形态"，去掉了"内容"。
// 高基数列（交易对方、商品）是商户名，直接不打印取值，只报基数。
function maskDigits(s) {
  return String(s).replace(/\d+/g, function (d) { return '#'.repeat(Math.min(d.length, 6)) })
}

console.log('')
console.log('════════ 低基数列的取值表（数字已打码）════════')
headerCells.forEach(function (hc) {
  const name = valueOf(hc)
  if (!name) return
  const seen = {}
  let count = 0
  dataRows.forEach(function (row) {
    let cell = null
    for (let i = 0; i < row.cells.length; i++) if (row.cells[i].col === hc.col) { cell = row.cells[i]; break }
    if (!cell) return
    const v = valueOf(cell)
    if (v === '') return
    count++
    seen[maskDigits(v)] = (seen[maskDigits(v)] || 0) + 1
  })
  const keys = Object.keys(seen).sort(function (a, b) { return seen[b] - seen[a] })
  console.log('')
  if (keys.length > 60) {
    console.log('  [' + hc.col + '] ' + name + '：**基数 ' + keys.length + '**（高基数，是商户名/商品名，不打印取值）')
    return
  }
  console.log('  [' + hc.col + '] ' + name + '：基数 ' + keys.length + '（共 ' + count + ' 个非空）')
  keys.forEach(function (k) {
    console.log('        ' + String(seen[k]).padStart(4) + ' × ' + JSON.stringify(k))
  })
})

console.log('')
console.log('════════ 结论 ════════')
console.log('这份 xlsx 可以用来写解析器。写的时候必须处理：')
console.log('  · 跳过表头之前的 ' + (headerRow.r - 1) + ' 行元信息')
console.log('  · 共享字符串解引用（本文件有 ' + shared.length + ' 条）')
console.log('  · 上面逐列判定里标了 ★ 的那些特殊类型')
