// tools/gen-gbk.js
// **构建脚本**：生成 utils/gbk-table.js（GBK → Unicode 的映射表）。
//
//   用法： node tools/gen-gbk.js
//
// 【为什么要有这个脚本】小程序的运行时不提供 GBK 解码，而国内的账单 CSV
// （支付宝、多数银行）十有八九是 GBK。自己实现就得有一张两万多码位的映射表 ——
// 手写是不可能的。所以拿 **Node 的 ICU**（`new TextDecoder('gbk')`）当权威来源
// 生成它：表不是我"写"出来的，是从标准实现里导出来的，这样就没有抄错的可能。
//
// 【为什么表要进仓库】这个脚本只在开发机上跑一次；表本身要跟着小程序走
// （运行时没有 Node、没有 ICU）。约 70KB，相对 2MB 的包体上限可以接受。
//
// 表的结构：GBK 双字节码 → 索引 `(前导字节-0x81)*190 + (尾字节-0x40)`，
// 值是一个字符。索引对不上/未映射的填 U+FFFD。

const fs = require('fs')
const path = require('path')

const LEAD_MIN = 0x81
const LEAD_MAX = 0xfe
const TRAIL_START = 0x40          // 0x40~0x7e 与 0x80~0xfe 两段
const TRAIL_COUNT = 190
const SIZE = (LEAD_MAX - LEAD_MIN + 1) * TRAIL_COUNT

function trailOf(i) {
  // 0..62 → 0x40..0x7E；63..189 → 0x80..0xFE（跳过 0x7F）
  return i < 63 ? (TRAIL_START + i) : (0x80 + (i - 63))
}

function main() {
  let dec
  try {
    dec = new TextDecoder('gbk')
  } catch (e) {
    console.error('这个 node 不带 ICU（TextDecoder 不支持 gbk），没法生成表。')
    process.exit(1)
  }

  const chars = new Array(SIZE)
  let mapped = 0
  for (let lead = LEAD_MIN; lead <= LEAD_MAX; lead++) {
    for (let ti = 0; ti < TRAIL_COUNT; ti++) {
      const idx = (lead - LEAD_MIN) * TRAIL_COUNT + ti
      const trail = trailOf(ti)
      const out = dec.decode(Uint8Array.from([lead, trail]))
      // 解不出来 ICU 会给 U+FFFD，正好当"未映射"的占位符
      chars[idx] = (out && out.length === 1) ? out : '�'
      if (chars[idx] !== '�') mapped++
    }
  }

  const table = chars.join('')
  const out = [
    '// utils/gbk-table.js',
    '// **自动生成，不要手改** —— 生成脚本是 tools/gen-gbk.js（跑 node tools/gen-gbk.js）。',
    '//',
    '// GBK 双字节码 → Unicode 的映射。索引用的是 (前导字节-0x81)*190 + 段内偏移，',
    '// 具体算法见 tools/gen-gbk.js 与 utils/gbk.js。U+FFFD 表示没映射。',
    '//',
    '// 这张表是从 Node 的 ICU 导出来的，不是手写的 —— 两万多个码位没法手写，',
    '// 也没必要冒抄错的风险。',
    '',
    'const TABLE = ' + JSON.stringify(table),
    '',
    'module.exports = { TABLE: TABLE }',
    ''
  ].join('\n')

  const target = path.join(__dirname, '..', 'utils', 'gbk-table.js')
  fs.writeFileSync(target, out, 'utf8')
  console.log('已写出 ' + target)
  console.log('  映射到字符：' + mapped + ' / ' + SIZE)
  console.log('  文件大小：' + Math.round(fs.statSync(target).size / 1024) + ' KB')
}

main()
