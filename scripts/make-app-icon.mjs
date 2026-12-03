/**
 * scripts/make-app-icon.mjs
 * ============================================================================
 * 生成 iOS 的 1024×1024 应用图标（`ios/App/App/Assets.xcassets/AppIcon.appiconset/`）。
 *
 * 【为什么用脚本画，而不是塞一张二进制图进来】
 *   1. 图标是**构建期的硬依赖**：asset catalog 里只要有一张不合规的 AppIcon，
 *      `xcodebuild` 就会在 `CompileAssetCatalog` 阶段直接失败（
 *      "The app icon set 'AppIcon' has an unassigned child" / 尺寸不匹配之类），
 *      而 CI 上编译一次要等好几分钟才看得到这一行 —— 本仓库的静态校验
 *      `tests-app/ios-ci.test.mjs` 就是为了把这件事提前到几毫秒。
 *   2. 脚本可复现：改配色只要改下面的常量再跑一次，不用把 PSD/Sketch 源文件
 *      一起搬进仓库。
 *   3. 零依赖：只用 node 自带的 zlib 编 PNG（deflate），不装 sharp/canvas
 *      这类带原生二进制的包 —— 与整个工程的"构建链路不依赖原生二进制"保持一致。
 *
 * 【画法：SDF + 一像素抗锯齿】
 * 每个像素按**有向距离场**求覆盖率（`clamp(0.5 - d, 0, 1)`），相当于解析地做
 * 1px 抗锯齿，不用超采样，1024² 也只要几十毫秒。
 *
 * 【合规要点】
 *   · 尺寸必须正好 1024×1024（App Store 的 1024 图标要求）
 *   · **不能有 alpha 通道**（Apple 明确不允许透明图标）→ 输出 color type 2（RGB）
 *   · 不能自己画圆角：iOS 会用系统蒙版裁圆角，自己再画一圈会在四角露出底色
 *   · 不写 sRGB/gAMA 以外的元数据，减少 Xcode 解析时的意外
 *
 * 用法：
 *   node scripts/make-app-icon.mjs            # 写到默认位置
 *   node scripts/make-app-icon.mjs --check    # 只校验现有 PNG，不重写
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const OUT = path.join(
  repoRoot, 'ios', 'App', 'App', 'Assets.xcassets', 'AppIcon.appiconset', 'AppIcon-512@2x.png'
)

const SIZE = 1024

// ---------------------------------------------------------------------------
// 配色：蓝（信任/记账）+ 暖橙（钱的暖意），白卡片当作账本
// ---------------------------------------------------------------------------
const BG_TOP = hex('#3E7BFA')     // 蓝
const BG_BOTTOM = hex('#1B3D91')  // 深蓝
const CARD = hex('#FFFFFF')
const CARD_TINT = hex('#F2F6FF')  // 卡片底部一点点冷调，避免纯白死板
const ACCENT = hex('#FFB020')     // 暖橙（金额条）
const LINE = hex('#C3D2E8')       // 账目灰线
const LINE_SOFT = hex('#DCE5F3')  // 更淡的一行
const COIN_TOP = hex('#FFD060')
const COIN_BOTTOM = hex('#F59E0B')
const COIN_INK = hex('#FFFFFF')

function hex(s) {
  const n = parseInt(s.slice(1), 16)
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

// ---------------------------------------------------------------------------
// SDF 基元（返回"到形状边界的距离"，内部为负）
// ---------------------------------------------------------------------------
function sdRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2
  const cy = (y0 + y1) / 2
  const hx = (x1 - x0) / 2 - r
  const hy = (y1 - y0) / 2 - r
  const qx = Math.abs(px - cx) - hx
  const qy = Math.abs(py - cy) - hy
  const ox = Math.max(qx, 0)
  const oy = Math.max(qy, 0)
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r
}

function sdSegment(px, py, ax, ay, bx, by, halfWidth) {
  const vx = bx - ax
  const vy = by - ay
  const wx = px - ax
  const wy = py - ay
  const len2 = vx * vx + vy * vy || 1
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2))
  return Math.hypot(wx - vx * t, wy - vy * t) - halfWidth
}

// 1px 解析抗锯齿：距离 ≤ -0.5 全满，≥ +0.5 全空
function coverage(d) {
  return Math.max(0, Math.min(1, 0.5 - d))
}

function mixColor(dst, src, a) {
  if (a <= 0) return
  if (a > 1) a = 1
  const inv = 1 - a
  dst[0] = dst[0] * inv + src[0] * a
  dst[1] = dst[1] * inv + src[1] * a
  dst[2] = dst[2] * inv + src[2] * a
}

function lerpColor(a, b, t) {
  const k = Math.max(0, Math.min(1, t))
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k
  ]
}

// ---------------------------------------------------------------------------
// 一帧的绘制。返回 RGB 缓冲区（SIZE * SIZE * 3）
// ---------------------------------------------------------------------------
function render() {
  const rgb = Buffer.alloc(SIZE * SIZE * 3)

  // 卡片与胶囊的几何（都按 1024 基准写死，方便对着设计稿数字微调）
  const CARD_X0 = 212, CARD_X1 = 764, CARD_Y0 = 202, CARD_Y1 = 822, CARD_R = 76
  const INK_X0 = 288, INK_X1 = 688   // 卡片内可写区域的左右边界

  // 金额条（暖橙）
  const AMOUNT = { x0: INK_X0, y0: 300, x1: 566, y1: 366, r: 33 }

  // 四行账目（灰）
  const ROWS = [
    { x0: INK_X0, y0: 434, x1: 640, y1: 486, soft: false },
    { x0: INK_X0, y0: 528, x1: 556, y1: 580, soft: false },
    { x0: INK_X0, y0: 622, x1: 664, y1: 674, soft: true },
    { x0: INK_X0, y0: 716, x1: 498, y1: 768, soft: true }
  ]

  // 金币（压在卡片右下角上，形成前后层次）
  const COIN = { cx: 760, cy: 770, r: 152 }
  const RING_OUT = 124
  const RING_IN = 108
  const STROKE = 26   // ¥ 的笔画半宽

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const px = x + 0.5
      const py = y + 0.5

      // ① 背景：对角渐变（左上亮、右下深），比纯竖条更有体积感
      const t = Math.max(0, Math.min(1, ((px + py) / (SIZE * 2)) * 1.15 - 0.02))
      const dst = lerpColor(BG_TOP, BG_BOTTOM, t)

      // ② 卡片（下沿稍冷一点的渐变，避免大面积纯白）
      const cardD = sdRoundRect(px, py, CARD_X0, CARD_Y0, CARD_X1, CARD_Y1, CARD_R)
      const cardCv = coverage(cardD)
      if (cardCv > 0) {
        const ct = Math.max(0, Math.min(1, (py - CARD_Y0) / (CARD_Y1 - CARD_Y0)))
        mixColor(dst, lerpColor(CARD, CARD_TINT, ct * 0.85), cardCv)
      }

      // ③ 卡片内的内容（裁剪在卡片里：卡片没盖住的地方不画）
      if (cardCv > 0.999) {
        mixColor(dst, ACCENT, coverage(sdRoundRect(px, py, AMOUNT.x0, AMOUNT.y0, AMOUNT.x1, AMOUNT.y1, AMOUNT.r)))
        for (const row of ROWS) {
          const cv = coverage(sdRoundRect(px, py, row.x0, row.y0, row.x1, row.y1, (row.y1 - row.y0) / 2))
          mixColor(dst, row.soft ? LINE_SOFT : LINE, cv)
        }
      }

      // ④ 金币本体
      const coinCv = coverage(sdCircle(px, py, COIN.cx, COIN.cy, COIN.r))
      if (coinCv > 0) {
        const ct = Math.max(0, Math.min(1, (py - (COIN.cy - COIN.r)) / (COIN.r * 2)))
        mixColor(dst, lerpColor(COIN_TOP, COIN_BOTTOM, ct), coinCv)

        // 金币外圈：白色细环（白色带宽 = RING_OUT - RING_IN）
        const ringD = Math.max(
          sdCircle(px, py, COIN.cx, COIN.cy, RING_OUT),
          -sdCircle(px, py, COIN.cx, COIN.cy, RING_IN)
        )
        mixColor(dst, COIN_INK, coverage(ringD) * coinCv)

        // ¥：两笔斜画 + 一竖 + 两横（用胶囊距离场画，笔画粗细统一）
        const gx = COIN.cx
        const gy = COIN.cy
        const yen = [
          // V 的两笔
          sdSegment(px, py, gx - 46, gy - 52, gx, gy + 8, STROKE / 2),
          sdSegment(px, py, gx + 46, gy - 52, gx, gy + 8, STROKE / 2),
          // 竖笔
          sdSegment(px, py, gx, gy + 6, gx, gy + 62, STROKE / 2),
          // 两条横
          sdSegment(px, py, gx - 44, gy + 18, gx + 44, gy + 18, STROKE / 2),
          sdSegment(px, py, gx - 44, gy + 48, gx + 44, gy + 48, STROKE / 2)
        ]
        let yenD = Infinity
        for (const d of yen) yenD = Math.min(yenD, d)
        mixColor(dst, COIN_INK, coverage(yenD) * coinCv)
      }

      const o = (y * SIZE + x) * 3
      rgb[o] = Math.round(Math.max(0, Math.min(255, dst[0])))
      rgb[o + 1] = Math.round(Math.max(0, Math.min(255, dst[1])))
      rgb[o + 2] = Math.round(Math.max(0, Math.min(255, dst[2])))
    }
  }

  return rgb
}

// ---------------------------------------------------------------------------
// 最小 PNG 编码器（RGB / 8bit / filter 0）
// ---------------------------------------------------------------------------
const CRC_TABLE = (function () {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

function encodePng(rgb) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)      // width
  ihdr.writeUInt32BE(SIZE, 4)      // height
  ihdr[8] = 8                      // bit depth
  ihdr[9] = 2                      // color type: truecolor（无 alpha，Apple 要求）
  ihdr[10] = 0                     // compression
  ihdr[11] = 0                     // filter
  ihdr[12] = 0                     // interlace

  // 每行前面加一个 filter 字节（0 = None）。行过滤能显著提高压缩率，但
  // 让产物依赖 zlib 的实现细节；这里优先"任何环境都能解出来"的稳妥路线。
  const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1))
  for (let y = 0; y < SIZE; y++) {
    const dstOff = y * (SIZE * 3 + 1)
    raw[dstOff] = 0
    rgb.copy(raw, dstOff + 1, y * SIZE * 3, (y + 1) * SIZE * 3)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// ---------------------------------------------------------------------------
// 校验现有文件（--check 用；tests-app/ios-ci.test.mjs 里有一份等价的断言，
// 但那一条必须在**没有**本脚本的环境里也能跑，所以两边各自独立）
// ---------------------------------------------------------------------------
function checkPng(file) {
  if (!fs.existsSync(file)) return { ok: false, reason: '文件不存在：' + file }
  const buf = fs.readFileSync(file)
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < magic.length; i++) {
    if (buf[i] !== magic[i]) return { ok: false, reason: 'PNG 魔数不对' }
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return { ok: false, reason: '缺少 IHDR' }
  const w = buf.readUInt32BE(16)
  const h = buf.readUInt32BE(20)
  if (w !== 1024 || h !== 1024) return { ok: false, reason: '尺寸是 ' + w + '×' + h + '，要求 1024×1024' }
  const colorType = buf[25]
  if (colorType === 6 || colorType === 4) return { ok: false, reason: '带 alpha 通道（colorType=' + colorType + '），Apple 不允许透明图标' }
  return { ok: true, bytes: buf.length, width: w, height: h }
}

// ---------------------------------------------------------------------------
const checkOnly = process.argv.slice(2).indexOf('--check') >= 0

if (checkOnly) {
  const r = checkPng(OUT)
  if (!r.ok) {
    console.error('❌ App 图标不合规：' + r.reason)
    process.exit(1)
  }
  console.log('✅ App 图标合规：' + r.width + '×' + r.height + '，' + Math.round(r.bytes / 1024) + ' KB')
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  const png = encodePng(render())
  fs.writeFileSync(OUT, png)
  const r = checkPng(OUT)
  if (!r.ok) {
    console.error('❌ 生成的图标没通过自检：' + r.reason)
    process.exit(1)
  }
  console.log('✅ 已生成 App 图标：' + path.relative(repoRoot, OUT))
  console.log('   ' + r.width + '×' + r.height + '，' + Math.round(r.bytes / 1024) + ' KB')
}
