// utils/gbk.js
// GBK → Unicode。映射表在 gbk-table.js（自动生成，见 tools/gen-gbk.js）。
//
// 【为什么必须自己做】小程序运行时的 readFile 只支持 utf8/ascii/base64/hex/ucs2/latin1，
// **没有 GBK**。而国内的账单 CSV（支付宝、多数银行）十有八九是 GBK ——
// Windows 上的 Excel 默认就存成 GBK。硬按 UTF-8 解的话中文全是乱码，
// 商户名、商品说明、备注全废，去重指纹也跟着废。
//
// 【覆盖范围】GBK（含 GB2312），也就是双字节部分。GB18030 的四字节扩展
// （生僻字、少数民族文字）不在表里，遇到会吐 U+FFFD —— 账单里不会有那些字，
// 真遇到了也只是一两个字符变成方块，不会让整份文件读不出来。

const text = require('./text.js')
const { TABLE } = require('./gbk-table.js')

const LEAD_MIN = 0x81
const LEAD_MAX = 0xfe
const TRAIL_COUNT = 190

// 尾字节 → 段内偏移（0x40~0x7E 是第一段，0x80~0xFE 是第二段，中间跳过 0x7F）
function trailIndex(trail) {
  if (trail >= 0x40 && trail <= 0x7e) return trail - 0x40
  if (trail >= 0x80 && trail <= 0xfe) return 63 + (trail - 0x80)
  return -1
}

// 这段字节"像不像" GBK？
// 判据：存在双字节序列，且能查出真实字符（不是 U+FFFD）。
// 用来在"不是合法 UTF-8"之后决定要不要按 GBK 解 —— 总比直接报错好。
function looksLikeGbk(bytes) {
  const b = text.toBytes(bytes)
  let pairs = 0
  let hits = 0
  for (let i = 0; i + 1 < b.length && pairs < 200; i++) {
    const lead = b[i]
    if (lead < LEAD_MIN || lead > LEAD_MAX) continue
    const ti = trailIndex(b[i + 1])
    if (ti < 0) continue
    pairs++
    const ch = TABLE.charAt((lead - LEAD_MIN) * TRAIL_COUNT + ti)
    if (ch && ch !== '�') hits++
    i++                       // 双字节占两个位置
  }
  return pairs >= 4 && hits / pairs > 0.8
}

function decode(input) {
  const b = text.toBytes(input)
  const parts = []
  let i = 0
  while (i < b.length) {
    const c = b[i]
    if (c < 0x80) {                       // ASCII 原样
      parts.push(String.fromCharCode(c))
      i++
      continue
    }
    if (c < LEAD_MIN || c > LEAD_MAX || i + 1 >= b.length) {
      parts.push('�')
      i++
      continue
    }
    const ti = trailIndex(b[i + 1])
    if (ti < 0) {
      // 尾字节非法（比如 0x7F，或者干脆是下一个 ASCII 字符）→ 当前字节认不出来，
      // **只前进一个字节**，别把后面那个可能合法的字符一起吃掉
      parts.push('�')
      i++
      continue
    }
    const ch = TABLE.charAt((c - LEAD_MIN) * TRAIL_COUNT + ti)
    parts.push(ch || '�')
    i += 2
  }
  return parts.join('')
}

module.exports = {
  decode: decode,
  looksLikeGbk: looksLikeGbk
}
