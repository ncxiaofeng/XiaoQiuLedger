// tests/_xlsxbuild.js
// 造一个**结构上和微信导出一样**的 xlsx，用来测导入层。
//
// 【为什么不用用户那份真实账单当夹具】
// 那是真实的交易记录（金额、商户、对方姓名都在里面）。把它拷进工程目录，
// 以后这个工程被分享、被备份、被发出去的时候会连带泄露。
// 所以测试用**现造的**文件：结构（元信息行 / 表头在第 18 行 / 共享字符串 /
// 日期用序列号 + 自定义格式）一模一样，内容是假的。
//
// 真实账单仍然会被用到 —— 但不是当夹具，而是我写完拿它跑一遍做交叉验证
// （见规划里 M3 的说明）。

const zlib = require('zlib')

// ---------- ZIP ----------

function crc32(buf) {
  let c, table = []
  for (let n = 0; n < 256; n++) {
    c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function buildZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  files.forEach(function (f) {
    const nameBytes = Buffer.from(f.name, 'utf8')
    const data = Buffer.from(f.data, 'utf8')
    const stored = zlib.deflateRawSync(data, { level: 6 })
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)          // UTF-8 名字
    local.writeUInt16LE(8, 8)               // deflate
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    const localBytes = Buffer.concat([local, nameBytes, stored])
    locals.push(localBytes)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([central, nameBytes]))
    offset += localBytes.length
  })

  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat(locals.concat([centralDir, eocd]))
}

// ---------- xlsx ----------

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function colName(i) {
  let s = ''
  let n = i + 1
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

// 日期 → Excel 序列号（含时分秒）。
// 用 UTC 算天数避免时区干扰；epoch 1899-12-30（1900 闰年 bug 之后的分段）。
function dateToSerial(ymd, hms) {
  const p = String(ymd).split('-')
  const days = Math.round((Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) -
    Date.UTC(1899, 11, 30)) / 86400000)
  let frac = 0
  if (hms) {
    const t = String(hms).split(':')
    frac = (Number(t[0]) * 3600 + Number(t[1]) * 60 + Number(t[2] || 0)) / 86400
  }
  return days + frac
}

// rows: 二维数组。单元格可以是：
//   string  → 共享字符串（带样式 2 = wrapText，和真文件一致）
//   number  → 普通数字
//   { d: '2026-07-13', t: '10:34:31' } → 日期（样式 1 = yyyy-mm-dd hh:mm:ss）
//   { n: 8, money: true } → 金额（样式 3 = ¥#,##0.00）
//   null / undefined → 空单元格（**整个 <c> 都不写**，这就是真文件里"跳格"的形态）
function buildXlsx(rows, opts) {
  const o = opts || {}
  const shared = []
  const sharedIndex = {}
  function sid(s) {
    const k = String(s)
    if (sharedIndex[k] === undefined) {
      sharedIndex[k] = shared.length
      shared.push(k)
    }
    return sharedIndex[k]
  }

  const sheetRows = rows.map(function (row, ri) {
    const rowNo = (o.startRow || 1) + ri
    const cells = []
    row.forEach(function (cell, ci) {
      if (cell === null || cell === undefined || cell === '') return
      const ref = colName(ci) + rowNo
      if (typeof cell === 'object' && cell.d) {
        cells.push('<c r="' + ref + '" s="1"><v>' + dateToSerial(cell.d, cell.t) + '</v></c>')
      } else if (typeof cell === 'object' && cell.n !== undefined) {
        cells.push('<c r="' + ref + '" s="' + (cell.money ? 3 : 0) + '"><v>' + cell.n + '</v></c>')
      } else if (typeof cell === 'number') {
        cells.push('<c r="' + ref + '"><v>' + cell + '</v></c>')
      } else {
        cells.push('<c r="' + ref + '" s="2" t="s"><v>' + sid(cell) + '</v></c>')
      }
    })
    return '<row r="' + rowNo + '" spans="1:' + row.length + '">' + cells.join('') + '</row>'
  }).join('')

  const files = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '</Types>'
    },
    {
      name: 'xl/workbook.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="' + esc(o.sheetName || 'Sheet1') + '" sheetId="1" r:id="rId1"/></sheets></workbook>'
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '</Relationships>'
    },
    {
      name: 'xl/styles.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<numFmts count="2">' +
        '<numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/>' +
        '<numFmt numFmtId="165" formatCode="¥#,##0.00"/>' +
        '</numFmts><cellXfs count="4">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1"/></xf>' +
        '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
        '</cellXfs></styleSheet>'
    },
    {
      name: 'xl/sharedStrings.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="' + shared.length +
        '" uniqueCount="' + shared.length + '">' +
        shared.map(function (s) { return '<si><t>' + esc(s) + '</t></si>' }).join('') + '</sst>'
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData>' + sheetRows + '</sheetData></worksheet>'
    }
  ]
  return buildZip(files)
}

// 微信账单的列（真实文件里就是这 11 列）
const WECHAT_HEADER = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)',
  '支付方式', '当前状态', '交易单号', '商户单号', '备注']

// 造一份"微信样子"的账单。
// metaRows：表头之前那些元信息行（真文件是 17 行，稀疏编号）
// records：[{ time, date, type, counterparty, product, dir, amount, pay, status, id, merchant, note }]
function buildWechatBill(records, opts) {
  const o = opts || {}
  const metaCount = o.metaCount === undefined ? 17 : o.metaCount
  const meta = []
  meta.push(['微信支付账单明细'])
  meta.push(['微信昵称：[测试]'])
  meta.push(['起始时间：[2026-07-12 00:00:00] 终止时间：[2026-10-12 12:31:32]'])
  for (let i = meta.length; i < metaCount; i++) meta.push(['说明行 ' + (i + 1)])

  const rows = meta.concat([WECHAT_HEADER])
  records.forEach(function (r) {
    rows.push([
      { d: r.date, t: r.time || '12:00:00' },
      r.type || '商户消费',
      r.counterparty || '某商户',
      r.product || '/',
      r.dir || '支出',
      { n: r.amount, money: true },
      r.pay === undefined ? '零钱' : r.pay,
      r.status || '支付成功',
      r.id || '',
      r.merchant || '',
      r.note || '/'
    ])
  })
  // 真文件的表头在第 18 行 = metaCount + 1；如果 metaCount 是 17，这里正好对上。
  return buildXlsx(rows, { startRow: 1, skipRows: o.skipRows })
}

module.exports = {
  buildZip: buildZip,
  buildXlsx: buildXlsx,
  buildWechatBill: buildWechatBill,
  WECHAT_HEADER: WECHAT_HEADER,
  dateToSerial: dateToSerial,
  crc32: crc32
}
