// utils/xlsx.js
// xlsx → 行数组。产出和 CSV 前端**完全同形**（都是 string[][]），
// 所以下游（列映射/去重/分类/预览/批次）一份代码两条来源共用。
//
// 【为什么不用现成的解析库】没有 npm，而且 xlsx 解析对账单来说只需要一小部分功能。
// 但"一小部分"里有三样必须做对，缺一样就静默出错：
//   ① **共享字符串表**（sharedStrings）—— 单元格里存的是下标，不是文本。
//      不查表的话所有文字列都会变成数字。
//   ② **日期是数字**（Excel 序列号）—— 2026-07-13 在文件里是 46216.44。
//      当成数字读出来就是"交易时间 46216"，看着像个 bug 但程序不会报错。
//      而且**只有先知道这一列的样式是日期**才能正确换算（见下面的 numFmt 判断）。
//   ③ 单元格可能**跳过**（空的格子整个不写），所以要按 A1 引用把位置补齐 ——
//      否则一条记录会整体左移，金额跑到备注那一列去。
//
// 【XML 用正则解析，而不是 DOM】小程序没有 DOMParser。xlsx 是机器生成的、
// 结构极规整（没有 CDATA、没有实体怪写法），正则够用且好调试。
// 但取值时必须处理转义：`&amp;` `&lt;` `&gt;` `&quot;` `&apos;`。

const zip = require('./zip.js')
const date = require('./date.js')

// ---------- XML 小工具 ----------

function unescapeXml(s) {
  if (!s) return ''
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(Number(d)) })
    .replace(/&#x([0-9a-fA-F]+);/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)) })
    // &amp; 必须**最后**替换 —— 放前面会把 "&amp;lt;" 变成 "<"
    .replace(/&amp;/g, '&')
}

// ---------- 共享字符串 ----------

// <si> 里可能是单个 <t>，也可能是若干 <r><t> 富文本片段。
// 两种都要拼起来，否则带格式的单元格会读成空字符串（而它只是"部分加粗"而已）。
function parseSharedStrings(xml) {
  const out = []
  if (!xml) return out
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let m
  while ((m = siRe.exec(xml))) {
    const body = m[1]
    let text = ''
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let t
    while ((t = tRe.exec(body))) text += unescapeXml(t[1])
    out.push(text)
  }
  return out
}

// ---------- 样式：哪些单元格是日期 ----------

// 内置的日期格式编号（ECMA-376 里定死的）。21/22 是带时间的，
// 45-47 是"分:秒"和"mm-dd-yy"，50-58 是亚洲的日期写法。
const BUILTIN_DATE_FMT = [14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]

// 判断一个格式串是不是日期格式。
// 做法：先把引号里的字面量、方括号里的颜色/条件、以及转义字符去掉，
// 剩下的字符里出现 y/m/d/h/s 就算日期。
// ⚠️ 不能简单地 indexOf('m') —— 格式串 `"¥"#,##0.00` 里的 m 出现在引号里，
// 而 `0.00m`（"米"的后缀）也很常见，那样判会把金额列当成日期。
function isDateFormatCode(code) {
  if (!code) return false
  let s = String(code)
  s = s.replace(/"[^"]*"/g, '')        // 引号里的字面量
  s = s.replace(/\[[^\]]*\]/g, '')     // [Red] / [$-409] 这类
  s = s.replace(/\\./g, '')            // 转义字符
  return /[ymdhs]/i.test(s)
}

// 解析 styles.xml → { dateStyles: { 样式下标: true } }
function parseStyles(xml) {
  const dateStyles = {}
  if (!xml) return { dateStyles: dateStyles }

  // 自定义格式编号
  const custom = {}
  const nfRe = /<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"[^>]*\/?>/g
  let m
  while ((m = nfRe.exec(xml))) custom[Number(m[1])] = unescapeXml(m[2])

  // cellXfs 里每一项是一个样式，顺序就是下标（s="3" 指的是第 4 项）
  const xfsBlock = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)
  if (xfsBlock) {
    const xfRe = /<xf\b([^>]*)\/?>/g
    let i = 0
    let xf
    while ((xf = xfRe.exec(xfsBlock[1]))) {
      const attrs = xf[1]
      const idMatch = /numFmtId="(\d+)"/.exec(attrs)
      const id = idMatch ? Number(idMatch[1]) : 0
      const isDate = BUILTIN_DATE_FMT.indexOf(id) >= 0 ||
        (custom[id] !== undefined && isDateFormatCode(custom[id]))
      if (isDate) dateStyles[i] = true
      i++
    }
  }
  return { dateStyles: dateStyles }
}

// ---------- Excel 日期序列号 ----------

// 序列号 → 'YYYY-MM-DD'（带时间就是 'YYYY-MM-DD HH:MM:SS'）。
//
// 【1900 闰年 bug】Excel 认为 1900 年有 2 月 29 日（它把 1900 当成闰年），
// 所以序列号 60 对应一个不存在的日子。这导致**纪元要分段**：
//   序列号 ≤ 59  → 从 1899-12-31 起算
//   序列号 ≥ 61  → 从 1899-12-30 起算
// 现在账单里的日期（2026 年）都远大于 60，但分段写在代码里比"反正用不到"可靠 ——
// 用户补录一张老银行卡的流水时它就可能用到。
//
// ⚠️ 用**本地时间**构造 Date（12:00 是为了离时区边界足够远），
// 不要走 Date.UTC 再取 getDate —— 那会按 UTC 解读，东八区的凌晨会差一天。
function serialToDate(serial) {
  const n = Number(serial)
  if (!isFinite(n)) return ''
  const whole = Math.floor(n)
  if (whole <= 0) return ''
  const base = whole <= 59 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30)
  // 用 UTC 做纯天数运算（这里只关心"第几天"，不涉及时刻），最后再拆成年月日
  const ms = base + whole * 86400000
  const d = new Date(ms)
  const ymd = date.toDateStr(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())

  let frac = n - whole
  if (frac <= 0) return ymd
  let secs = Math.round(frac * 86400)
  if (secs >= 86400) return ymd      // 四舍五入到 24:00 就算了，不跨天
  const hh = Math.floor(secs / 3600)
  const mm = Math.floor((secs % 3600) / 60)
  const ss = secs % 60
  function p2(v) { return v < 10 ? '0' + v : String(v) }
  return ymd + ' ' + p2(hh) + ':' + p2(mm) + ':' + p2(ss)
}

// ---------- 单元格引用 ----------

// 'A1' → 0，'B1' → 1，'AA10' → 26
function colIndexOf(ref) {
  const m = /^([A-Z]+)/.exec(String(ref || '').toUpperCase())
  if (!m) return -1
  let n = 0
  for (let i = 0; i < m[1].length; i++) n = n * 26 + (m[1].charCodeAt(i) - 64)
  return n - 1
}

// ---------- 工作表 ----------

// 解析一个 sheet 的 XML → 行数组。
// 返回 { rows: string[][], rowNumbers: number[], maxCol: number }
//
// ⚠️ **rowNumbers 是必须的**，不能只给数组下标。xlsx 里没内容的行**整个不出现**
// 在 XML 里（实测这份微信账单缺了第 6 和第 16 行），所以数组下标 ≠ 表格行号。
// 用户在 Excel 里看到的表头在第 18 行，而它在数组里是第 16 项。
// 逐行报错时说"第 18 行有问题"必须对应 Excel 里那一行，否则用户按提示去核对
// 会对到一个完全不同的地方 —— 比不报号更糟。
function parseSheet(xml, shared, dateStyles) {
  const rows = []
  const rowNumbers = []
  let maxCol = 0
  if (!xml) return { rows: rows, rowNumbers: rowNumbers, maxCol: maxCol }

  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g
  let r
  let lastRowNo = 0
  while ((r = rowRe.exec(xml))) {
    const rowAttrs = r[1]
    const rnM = /\br="(\d+)"/.exec(rowAttrs)
    const rowNo = rnM ? Number(rnM[1]) : (lastRowNo + 1)
    lastRowNo = rowNo
    const cells = []
    const rowBody = r[2]
    const cRe = /<c\b([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g
    let c
    let autoIdx = 0
    while ((c = cRe.exec(rowBody))) {
      const attrs = c[1]
      const body = c[3] || ''
      const refM = /r="([A-Za-z]+\d+)"/.exec(attrs)
      // 没有 r 属性的单元格按顺序排（规范允许省略，虽然少见）
      const idx = refM ? colIndexOf(refM[1]) : autoIdx
      autoIdx = idx + 1
      if (idx < 0) continue

      const tM = /t="([^"]+)"/.exec(attrs)
      const type = tM ? tM[1] : ''
      const sM = /s="(\d+)"/.exec(attrs)
      const styleIdx = sM ? Number(sM[1]) : -1

      let text = ''
      if (type === 'inlineStr') {
        // 富文本内联串：把里面的 <t> 都拼起来
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
        let t
        while ((t = tRe.exec(body))) text += unescapeXml(t[1])
      } else {
        const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)
        const raw = vM ? unescapeXml(vM[1]) : ''
        if (type === 's') {
          // 共享字符串：raw 是个下标
          const i = Number(raw)
          text = (shared && shared[i] !== undefined) ? shared[i] : ''
        } else if (styleIdx >= 0 && dateStyles[styleIdx] && raw !== '') {
          // ⚠️ 日期单元格：值是个数字，但**必须按样式判断**之后才敢换算。
          // 不判断的话，金额列（样式 165 = ¥#,##0.00）也会被当成数字原样输出，
          // 那倒还好；反过来，把日期列当普通数字输出就会得到 "46216.44"。
          text = serialToDate(raw)
        } else {
          text = raw
        }
      }

      cells[idx] = text
      if (idx + 1 > maxCol) maxCol = idx + 1
    }
    // 补空洞：中间跳过的格子是空字符串，不能让它把后面的列往前挤
    const filled = []
    for (let i = 0; i < maxCol; i++) {
      filled.push(cells[i] === undefined ? '' : cells[i])
    }
    rows.push(filled)
    rowNumbers.push(rowNo)
  }
  return { rows: rows, rowNumbers: rowNumbers, maxCol: maxCol }
}

// ---------- 工作簿 ----------

// 从 workbook.xml + rels 里找出第一张工作表的名字与路径。
// 账单文件都只有一张表，但按规范找一遍比硬编码 'xl/worksheets/sheet1.xml' 稳
// —— 有些导出器把表放在 sheet2.xml 或者自定义名字下。
function firstSheetPath(z) {
  const wb = z.text('xl/workbook.xml')
  const rels = z.text('xl/_rels/workbook.xml.rels')
  let rid = 'rId1'
  let name = 'Sheet1'
  if (wb.ok) {
    const m = /<sheet\b[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/.exec(wb.text) ||
      /<sheet\b[^>]*r:id="([^"]*)"[^>]*name="([^"]*)"/.exec(wb.text)
    if (m) {
      if (m[1] && m[1].indexOf('rId') === 0) { rid = m[1]; name = unescapeXml(m[2]) }
      else { name = unescapeXml(m[1]); rid = m[2] }
    }
  }
  let path = 'xl/worksheets/sheet1.xml'
  if (rels.ok) {
    const re = new RegExp('<Relationship\\b[^>]*Id="' + rid + '"[^>]*Target="([^"]*)"', 'i')
    const m2 = re.exec(rels.text)
    if (m2) {
      let t = unescapeXml(m2[1])
      path = t.charAt(0) === '/' ? t.slice(1) : ('xl/' + t.replace(/^\.\//, ''))
    }
  }
  return { name: name, path: path }
}

// 读一个 xlsx（字节或 ArrayBuffer）。
// 返回 { ok, name, rows, error }
//
// ⚠️ rows 是**原始行数组**，包括前面对账单没用的元信息行。
// "表头在第几行"由 importer 扫描定位，不在这里硬编码 ——
// 微信不同版本的导出前面那些行数不一样（这份样本是 17 行）。
function read(input) {
  const z = zip.unzip(input)
  if (!z.ok) return { ok: false, error: z.error, rows: [] }

  const hasSheet = z.entries.some(function (e) { return /worksheets\/.*\.xml$/.test(e.name) })
  if (!hasSheet) {
    return {
      ok: false,
      rows: [],
      error: '这个文件里没有工作表。它可能是**伪装成 xlsx 的别的文件**' +
        '（比如网页导出的 HTML 改了后缀），或者导出时没写完。'
    }
  }

  const shared = z.text('xl/sharedStrings.xml')
  const styles = z.text('xl/styles.xml')
  const target = firstSheetPath(z)
  const sheet = z.text(target.path)
  if (!sheet.ok) {
    // 兜底：按第一个找到的 worksheet 文件读
    let fallback = null
    for (let i = 0; i < z.entries.length; i++) {
      if (/^xl\/worksheets\/[^/]+\.xml$/.test(z.entries[i].name)) { fallback = z.entries[i].name; break }
    }
    if (!fallback) return { ok: false, rows: [], rowNumbers: [], error: '找不到工作表内容（' + target.path + '）' }
    const alt = z.text(fallback)
    const parsed = parseSheet(alt.ok ? alt.text : '', shared.ok ? parseSharedStrings(shared.text) : [],
      styles.ok ? parseStyles(styles.text).dateStyles : {})
    return { ok: true, name: target.name, rows: parsed.rows, rowNumbers: parsed.rowNumbers, error: '' }
  }

  const parsed = parseSheet(
    sheet.text,
    shared.ok ? parseSharedStrings(shared.text) : [],
    styles.ok ? parseStyles(styles.text).dateStyles : {}
  )
  return { ok: true, name: target.name, rows: parsed.rows, rowNumbers: parsed.rowNumbers, error: '' }
}

module.exports = {
  read: read,
  parseSharedStrings: parseSharedStrings,
  parseStyles: parseStyles,
  parseSheet: parseSheet,
  serialToDate: serialToDate,
  colIndexOf: colIndexOf,
  isDateFormatCode: isDateFormatCode,
  unescapeXml: unescapeXml
}
