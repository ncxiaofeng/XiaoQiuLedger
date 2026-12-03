// utils/importers/csv.js
// CSV 前端：字节 → 行数组。产出与 xlsx.js **完全同形**（string[][]），
// 所以下游（列映射/去重/分类/预览/批次）一份代码两条来源共用。
//
// 【为什么自己写解析器而不是 split(',')】
// CSV 里逗号可以在引号里（`"北京,朝阳"`），引号里还能有换行（一行记录跨两行文本），
// 引号本身还能转义（`""` 表示一个引号）。用 split 的话这几种情况会**静默**把
// 一条记录拆成两条或者把列错位 —— 金额跑到备注列去，看起来还挺像正常的账。

const text = require('../text.js')
const gbk = require('../gbk.js')

// ---------- 编码 ----------

// ⚠️ 小程序**没有 GBK 解码能力**（readFile 只支持 utf8/ascii/base64/hex/ucs2/latin1），
// 而国内银行和支付宝导出的 CSV 很可能是 GBK（Windows 上的 Excel 默认存成 GBK）。
// 硬解的话中文会变成乱码，然后"商户名"这种字段全废、去重指纹也全废。
//
// 所以这里**不猜**：不是合法 UTF-8 就明确报出来，并给出两条能走的路。
// （实现一套 GBK 映射表要几万个码位、100KB 量级，而且没有样本能验证它 ——
//   为一个拿不到样本的格式提前写这么多不可验证的代码不划算，见规划的 G.6。）
function decodeBytes(input) {
  const bytes = text.toBytes(input)
  if (!bytes.length) return { ok: false, error: '文件是空的' }

  // UTF-8 BOM：Excel 存 UTF-8 CSV 时会带。不剥掉的话第一列的名字
  // 会变成 "﻿交易时间"，列匹配直接失效（而且肉眼看不出来）。
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const body = hasBom ? bytes.subarray(3) : bytes

  if (text.utf8Valid(body)) {
    return { ok: true, text: text.utf8Decode(body), encoding: hasBom ? 'utf-8-bom' : 'utf-8' }
  }

  // ⚠️ 不是合法 UTF-8 时**先试 GBK**，而不是直接报错。
  // 国内账单 CSV（支付宝、多数银行）十有八九是 GBK —— 那是 Windows 上的 Excel
  // 默认的存储编码。原来这里直接拒绝并让用户"另存为 UTF-8"，等于把活推给了人；
  // 我们既然有表（utils/gbk.js，从 ICU 导出来的），就该自己解。
  if (gbk.looksLikeGbk(body)) {
    return { ok: true, text: gbk.decode(body), encoding: 'gbk' }
  }

  return {
    ok: false,
    error: '这个文件的编码既不是 UTF-8 也不是 GBK，认不出来。\n' +
      '可以试试用 Excel 打开后「另存为 → CSV UTF-8」，或者直接**复制表格内容粘贴**进来 —— ' +
      '粘贴那条路不受文件编码影响。'
  }
}

// ---------- 解析 ----------

// 逐字符状态机。手写而不是正则，因为"引号里的换行"用正则处理会很难读且容易漏。
//
// opts.stripTabPrefix（默认 true）：去掉每个单元格开头的一个制表符。
// 微信/支付宝的 CSV 会给每个格子前面加一个 \t，是为了让 Excel 把它当文本、
// 不把"4500000429202610124051642228"这种长单号变成科学计数法。
// 不剥掉的话，值会被当成"带前导空白"，列匹配和金额解析都会出问题。
// 猜分隔符。
//
// ⚠️ **这条不是可有可无的**：从 Excel / 微信表格里**复制**单元格时，
// 剪贴板里放的是**制表符**分隔的文本，不是逗号。只认逗号的话，
// iOS 上那条最省事的粘贴通道会整行解析成一个字段 —— 表头都认不出来。
// 先生成 CSV 再复制才用逗号，而"先生成文件"正是粘贴通道要绕开的那一步。
function detectDelimiter(input) {
  const s = String(input == null ? '' : input)
  const sample = s.split(/\r?\n/).slice(0, 5).join('\n')
  let tabs = 0, commas = 0
  for (let i = 0; i < sample.length; i++) {
    if (sample.charAt(i) === '\t') tabs++
    else if (sample.charAt(i) === ',') commas++
  }
  // 必须**严格多于**逗号才算制表符分隔。
  // ⚠️ 用 `>=` 会踩到一个真实的坑：微信/支付宝导出的 CSV 会给**每个单元格**
  // 前面加一个 \t（为了不让 Excel 把长单号变成科学计数法），那种文件里
  // 制表符和逗号一样多 —— 判成制表符的话整张表会多出一列空列、所有列右移。
  // 真正的剪贴板 TSV（从 Excel 复制）制表符总是远多于逗号，不会被误判。
  if (tabs > commas) return '\t'
  return ','
}

function parseText(input, opts) {
  const o = opts || {}
  const stripTab = o.stripTabPrefix !== false
  const s = text.stripBom(String(input == null ? '' : input))
  const delim = o.delimiter || detectDelimiter(s)

  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  let i = 0
  const n = s.length

  function endField() {
    // ⚠️ 只在**分隔符不是制表符**时才剥前缀。分隔符本身就是制表符时
    // （粘贴通道最常见的形态），剥掉首字符会把"分隔符"和"字段开头的制表符"
    // 搞混，整行会串成一列。
    const v = (stripTab && delim !== '\t' && field.charAt(0) === '\t') ? field.slice(1) : field
    row.push(v)
    field = ''
  }
  function endRow() {
    endField()
    rows.push(row)
    row = []
  }

  while (i < n) {
    const c = s.charAt(i)

    if (inQuotes) {
      if (c === '"') {
        if (s.charAt(i + 1) === '"') { field += '"'; i += 2; continue }   // "" → 一个引号
        inQuotes = false; i++; continue
      }
      field += c; i++; continue
    }

    if (c === '"' && field === '') { inQuotes = true; i++; continue }
    if (c === delim) { endField(); i++; continue }
    if (c === '\r') { if (s.charAt(i + 1) === '\n') i++; endRow(); i++; continue }
    if (c === '\n') { endRow(); i++; continue }
    field += c; i++
  }

  // 收尾：文件末尾没有换行时最后一行还在缓冲里。
  // 注意"最后一行是空行"的判定：field 和 row 都空就什么都不加，
  // 否则每份文件都会多出一行空行。
  if (field !== '' || row.length > 0) endRow()

  return { ok: true, rows: rows }
}

// 字节 → 行数组，一步到位
function parse(input, opts) {
  const decoded = decodeBytes(input)
  if (!decoded.ok) return { ok: false, error: decoded.error, rows: [] }
  const parsed = parseText(decoded.text, opts)
  parsed.encoding = decoded.encoding
  parsed.text = decoded.text
  return parsed
}

module.exports = {
  decodeBytes: decodeBytes,
  detectDelimiter: detectDelimiter,
  parseText: parseText,
  parse: parse
}
