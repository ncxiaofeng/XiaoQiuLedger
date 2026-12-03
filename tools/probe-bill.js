// tools/probe-bill.js
// 账单样本体检。**在写任何解析器之前先跑这个。**
//
// 用法： node tools/probe-bill.js <账单文件路径>
//
// 【为什么必须有这个工具】
// 需求第四.7 条写着"至少支持一种通过真实样本验证的 CSV 格式"，第七条又写着
// "不得声称未经测试就支持所有平台格式"。而"真实样本"这四个字是有坑的：
// 用户给的第一个样本扩展名是 .xlsx，实际是伪装成 xlsx 的 HTML，
// 而里面**一条交易记录都没有**（是个靠联网拉数据的查看器空壳）。
// 照它写解析器的话，结果只会安静地报"导入 0 笔、成功"，永远查不出原因。
//
// 所以每个样本先过一遍这个探针，回答四个问题：
//   ① 容器是什么（CSV 文本 / ZIP(xlsx) / HTML 壳）
//   ② 编码是什么（GBK 还是 UTF-8）
//   ③ 结构是什么（表头在第几行、什么分隔符）
//   ④ **里面到底有没有交易数据**
//
// ⚠️ 输出**刻意不打印交易内容**：金额、商户名、单号一概不显示。
// 账单是隐私数据，探针只需要知道"长什么样"，不需要知道"买了什么"。
// ZIP 也只在内存里解，不往磁盘写第二份。

const fs = require('fs')
const zlib = require('zlib')

// ---------- 最小 ZIP 读取器 ----------
//
// ⚠️ 这里用的是 node 自带的 zlib。**小程序里没有 zlib** ——
// 所以这个探针只能回答"xlsx 里有什么"，不能回答"小程序能不能解"。
// 小程序侧走 wx.getFileSystemManager().unzip()，属于真机验收项。
function readZip(buf) {
  let eocd = -1
  const lowest = Math.max(0, buf.length - 22 - 65536)
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 的 EOCD，文件可能损坏')

  const total = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const entries = []

  for (let n = 0; n < total; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('中央目录项签名不对（第 ' + n + ' 项）')
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8')

    const method = buf.readUInt16LE(localOff + 8)
    const compSize = buf.readUInt32LE(p + 20)
    const rawSize = buf.readUInt32LE(p + 24)
    const fnLen = buf.readUInt16LE(localOff + 26)
    const exLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + fnLen + exLen
    const data = buf.slice(dataStart, dataStart + compSize)

    entries.push({ name: name, method: method, rawSize: rawSize, compSize: compSize, data: data })
    p += 46 + nameLen + extraLen + commentLen
  }

  return {
    entries: entries,
    read: function (name) {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]
        if (e.name !== name) continue
        if (e.method === 0) return e.data
        if (e.method === 8) return zlib.inflateRawSync(e.data)
        throw new Error('不支持的压缩方法 ' + e.method + '：' + name)
      }
      return null
    }
  }
}

const path = process.argv[2]
if (!path) {
  console.error('用法： node tools/probe-bill.js <账单文件路径>')
  process.exit(1)
}

const buf = fs.readFileSync(path)
let ok = false

console.log('════════════════════════════════════════')
console.log('文件：' + path.split(/[\\/]/).pop())
console.log('大小：' + buf.length + ' 字节 (' + (buf.length / 1024).toFixed(1) + ' KB)')
console.log('════════════════════════════════════════')

// ---------- ① 容器格式 ----------
console.log('')
console.log('① 容器格式')
console.log('  前 8 字节: ' + [...buf.slice(0, 8)].map(function (b) { return b.toString(16).padStart(2, '0') }).join(' '))

const head = buf.slice(0, 32).toString('latin1').toLowerCase()
const isZip = buf[0] === 0x50 && buf[1] === 0x4b
const isHtml = head.indexOf('<!doctype html') >= 0 || head.indexOf('<html') >= 0
const isOle = buf[0] === 0xD0 && buf[1] === 0xCF

if (isZip) console.log('  → ZIP 容器')
else if (isOle) console.log('  → 老的 OLE 复合文档（.xls 真身，不是 xlsx）')
else if (isHtml) console.log('  → **HTML 文档**（别被扩展名骗了）')
else console.log('  → 纯文本（可能是 CSV）')

if (isOle) {
  console.log('')
  console.log('结论：❌ 这是老的二进制 .xls，不是 xlsx。解析它需要实现 OLE 复合文档 + BIFF 格式，')
  console.log('      工作量远大于 xlsx。请确认导出选项里有没有 CSV 或 xlsx。')
  process.exit(1)
}

// ---------- ZIP 分支 ----------
if (isZip) {
  let zip
  try {
    zip = readZip(buf)
  } catch (e) {
    console.log('')
    console.log('结论：⚠️ 是 ZIP 容器但打不开：' + e.message)
    console.log('      可能是加密压缩包（账单常见），需要先解压再跑一次探针。')
    process.exit(1)
  }

  console.log('')
  console.log('② ZIP 内容（共 ' + zip.entries.length + ' 项）')
  let hasWorkbook = false
  zip.entries.forEach(function (e) {
    const m = e.method === 0 ? '无压缩' : (e.method === 8 ? 'DEFLATE' : ('方法' + e.method))
    console.log('  ' + m.padEnd(9) + ' ' + String(e.rawSize).padStart(8) + ' 字节  ' + e.name)
    if (e.name === 'xl/workbook.xml') hasWorkbook = true
  })

  if (!hasWorkbook) {
    console.log('')
    console.log('结论：⚠️ 是 ZIP 但不是 xlsx（没有 xl/workbook.xml）')
    console.log('      如果它是加密的账单压缩包，解压后应得到 CSV 或 xlsx，再跑一次探针。')
    process.exit(1)
  }

  console.log('')
  console.log('③ 判定：这是一个**真正的 xlsx**（含 xl/workbook.xml）')

  // 列一下 sheet，并看第一个 sheet 的规模
  console.log('')
  console.log('④ 工作表')
  let sheetName = null
  for (let i = 0; i < zip.entries.length; i++) {
    const n = zip.entries[i].name
    if (/^xl\/worksheets\/sheet\d+\.xml$/.test(n)) {
      if (!sheetName) sheetName = n
      const xml = zip.read(n).toString('utf8')
      const rowCount = (xml.match(/<row[\s>]/g) || []).length
      const cellCount = (xml.match(/<c[\s>]/g) || []).length
      const dim = /<dimension ref="([^"]+)"/.exec(xml)
      console.log('  ' + n + '：' + rowCount + ' 行、' + cellCount + ' 个单元格' +
        (dim ? ('，范围 ' + dim[1]) : ''))
    }
  }

  // 共享字符串表：中文很可能全在这里
  const shared = zip.read('xl/sharedStrings.xml')
  if (shared) {
    const s = shared.toString('utf8')
    const n = (s.match(/<si>/g) || []).length
    console.log('  xl/sharedStrings.xml：' + n + ' 条共享字符串（' + s.length + ' 字符）')
    const fields = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)',
      '支付方式', '当前状态', '交易单号', '商户单号', '备注']
    const hit = fields.filter(function (f) { return s.indexOf(f) >= 0 })
    console.log('  其中的账单字段名：' + (hit.length ? hit.join('、') : '**一个都没有**'))
    if (!hit.length) {
      console.log('')
      console.log('结论：❌ xlsx 里没有账单字段名，可能不是账单数据')
      process.exit(1)
    }
  }

  console.log('')
  console.log('结论：✅ 是真正的 xlsx，且含账单字段 —— 可以据此写解析器')
  console.log('')
  console.log('⚠️ 但要注意两件事：')
  console.log('   1. 小程序**没有 zlib**，解 xlsx 要么用 wx.getFileSystemManager().unzip()，')
  console.log('      要么自己实现 DEFLATE。这条必须真机验证（见 01-规划.md 的 G 节）')
  console.log('   2. xlsx 的日期是「序列号 + 样式」，金额可能是数字格式而非字符串，')
  console.log('      解析规则和 CSV 完全不同 —— 不能复用 CSV 解析器')
  process.exit(0)
}

// ---------- 文本分支 ----------
const hasBom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF
const text = buf.toString('utf8')
const badCount = (text.match(/�/g) || []).length

console.log('')
console.log('② 编码')
console.log('  UTF-8 BOM: ' + hasBom)
console.log('  按 UTF-8 解码的替换字符数: ' + badCount)
console.log('  → ' + ((hasBom || badCount === 0)
  ? '内容可作 UTF-8 读取'
  : '**不是合法 UTF-8**，大概率 GBK，需要内置解码表'))

console.log('')
console.log('③ 结构标记')
const marks = ['<table', '<tr', '<td', '交易时间', '交易类型', '交易对方', '商品',
  '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注',
  '交易分类', '商品说明', '收/付款方式', '交易订单号', '<script']
marks.forEach(function (m) {
  let n = 0, i = -1
  while ((i = text.indexOf(m, i + 1)) >= 0) n++
  if (n > 0) console.log('  ' + m + '  ×' + n)
})
if ((text.match(/<script/g) || []).length >= 3 && text.indexOf('<table') < 0) {
  console.log('  → 典型"JS 渲染壳"特征：脚本多、表格零')
}

// ---------- ④ 到底有没有交易数据 ----------
//
// ⚠️ 这一段我重写过。第一版的判据是"有 ≥3 个 15 位以上纯数字就算有数据"，
// 结果对一个**确认没有数据**的样本给出了绿灯 —— 命中它的是 minified JS 里的
// `9007199254740991`（Number.MAX_SAFE_INTEGER）和页面的 data-id。
//
// **一个给错绿灯的探针比没有探针更危险**：它会让人去为一份空文件写解析器。
// 所以判据换成真正有区分度的指纹：**同一行里既有日期又有金额**。
const lines = text.split(/\r?\n/)
const DATE_RE = /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/
const MONEY_RE = /[¥￥]?\s?\d{1,3}(?:,\d{3})*\.\d{2}(?![0-9])/
const HEADER_FIELDS = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额',
  '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注',
  '交易分类', '商品说明', '收/付款方式', '交易订单号', '日期', '时间', '摘要', '收支']

let txLines = 0
const sample = []
let headerLine = -1
let headerHits = 0
lines.forEach(function (line, i) {
  if (DATE_RE.test(line) && MONEY_RE.test(line)) {
    txLines++
    if (sample.length < 3) sample.push(line)
  }
  const hits = HEADER_FIELDS.filter(function (f) { return line.indexOf(f) >= 0 }).length
  if (hits >= 3 && hits > headerHits) { headerHits = hits; headerLine = i }
})

console.log('')
console.log('④ 交易数据（决定性的一步）')
console.log('  总行数: ' + lines.length)
console.log('  **同时含日期与金额的行**: ' + txLines + '   ← 判定依据')
console.log('  像表头的行: ' + (headerLine >= 0
  ? ('第 ' + (headerLine + 1) + ' 行，命中 ' + headerHits + ' 个字段名')
  : '没找到'))

if (txLines >= 3) {
  const delims = [{ n: '逗号 ,', re: /,/g }, { n: '制表符 \\t', re: /\t/g }, { n: '分号 ;', re: /;/g }]
  const report = delims.map(function (d) {
    const counts = sample.map(function (s) { return (s.match(d.re) || []).length })
    return { n: d.n, avg: counts.reduce(function (a, b) { return a + b }, 0) / (counts.length || 1) }
  }).filter(function (x) { return x.avg >= 1 })
  console.log('  分隔符猜测: ' + (report.length
    ? report.map(function (x) { return x.n + '(均 ' + x.avg.toFixed(1) + ' 个/行)'; }).join('、')
    : '没看出明显分隔符'))
}

const b64 = (text.match(/[A-Za-z0-9+/]{500,}={0,2}/g) || [])
const hex = (text.match(/[0-9a-fA-F]{256,}/g) || [])
console.log('  长 base64 串(≥500): ' + b64.length)
console.log('  长 hex 串(≥256): ' + hex.length)

if (txLines < 3) {
  const decoy = (text.match(/\d{15,}/g) || [])
  if (decoy.length) {
    console.log('  （提示：有 ' + decoy.length + ' 个 15 位以上数字，但**没有一行同时含日期与金额**，')
    console.log('    说明它们来自压缩代码里的常量，不是交易单号）')
  }
}

console.log('')
console.log('════════════════════════════════════════')
if (txLines >= 3) {
  console.log('结论：✅ 文件里**有交易数据**，可以用它验证解析器')
  console.log('      约 ' + txLines + ' 条记录')
  if (headerLine >= 0) {
    console.log('      表头在第 ' + (headerLine + 1) + ' 行 —— 直接喂给解析器')
  } else {
    // ⚠️ 不能打 headerLine + 1（-1 会变成"第 0 行"这种不存在的行号，
    // 照着它去写解析器会取错行）。GBK 文件就是这种情况。
    console.log('      表头行**认不出来**（文件不是合法 UTF-8，中文表头是乱码）')
    console.log('      → 解码成 UTF-8 之后重跑这个探针，才能定位表头')
  }
} else if (b64.length || hex.length) {
  console.log('结论：⚠️ 没有明文交易数据，但发现了长 base64/hex —— 可能是加密载荷')
} else {
  console.log('结论：❌ 文件里**没有交易数据**，不能用来验证解析器')
  console.log('')
  console.log('  这类文件通常是"查看器壳页面"：打开后由 JS 联网向服务器拉取并渲染，')
  console.log('  文件本身只是空壳。照它写解析器的话，结果是"导入 0 笔、提示成功"，')
  console.log('  而且永远查不出原因。')
}
console.log('════════════════════════════════════════')
process.exit(txLines >= 3 ? 0 : 1)
