// utils/date.js
// 日期：解析、换算、显示。不碰任何 wx API，也不知道账本的存在。
// （由 util.js 拆出 —— newId / clamp / tidy 不属于日期，留在 util.js）
//
// 【为什么日期全用 'YYYY-MM-DD' 字符串而不用 Date 对象】
// 定长零填充的日期串，字典序比较**等价于**时间先后（'2026-09-30' < '2026-10-01'），
// 所以排序、区间筛选、按月分组全都能用字符串比较完成，不需要构造 Date。
// 这不只是省事 —— 它绕开了一整类时区 bug（见下面 parseDate 的说明）。

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTH_RE = /^(\d{4})-(\d{2})$/

function isDateStr(s) {
  const m = DATE_RE.exec(String(s == null ? '' : s))
  if (!m) return false
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  if (mo < 1 || mo > 12) return false
  if (d < 1 || d > daysInMonth(y, mo)) return false
  return true
}

function daysInMonth(y, m) {
  if (m === 2) {
    // 闰年：能被 4 整除且（不能被 100 整除 或 能被 400 整除）
    return (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : 28
  }
  return [4, 6, 9, 11].indexOf(m) >= 0 ? 30 : 31
}

// ⚠️ 解析日期必须自己切分，**绝不能写 new Date('2026-10-12')**。
// 那个写法按 UTC 午夜解析，于是在 UTC-5 的时区里 getDate() 会返回 11 号 ——
// 用户选了 10 月 12 日，存进去变成 10 月 11 日。而且这个 bug 只在
// 东八区以外的时区复现（或跨闰年时），开发者本机永远看不到。
// 这里显式用本地时间构造，月是从 0 开始的（所以 -1）。
function parseDate(s) {
  const m = DATE_RE.exec(String(s == null ? '' : s))
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null
  return { y: y, m: mo, d: d, date: new Date(y, mo - 1, d, 12, 0, 0) }
}

function pad2(n) { return n < 10 ? '0' + n : String(n) }

function toDateStr(y, m, d) {
  return String(y) + '-' + pad2(m) + '-' + pad2(d)
}

// 今天（本地时区）。注意不能用 toISOString().slice(0,10) ——
// 那是 UTC 日期，东八区下午 8 点之后就会变成"明天"。
function todayStr(now) {
  const t = now ? new Date(now) : new Date()
  return toDateStr(t.getFullYear(), t.getMonth() + 1, t.getDate())
}

// 'YYYY-MM-DD' → 'YYYY-MM'
function monthOf(dateStr) {
  return String(dateStr == null ? '' : dateStr).slice(0, 7)
}

function isMonthStr(s) {
  const m = MONTH_RE.exec(String(s == null ? '' : s))
  if (!m) return false
  const mo = Number(m[2])
  return mo >= 1 && mo <= 12
}

// 某月的最后一天，返回 'YYYY-MM-DD'。月末净资产就是拿它去算的。
function lastDayOfMonth(ym) {
  const m = MONTH_RE.exec(String(ym == null ? '' : ym))
  if (!m) return ''
  const y = Number(m[1]), mo = Number(m[2])
  return toDateStr(y, mo, daysInMonth(y, mo))
}

// 某月的第一天
function firstDayOfMonth(ym) {
  const m = MONTH_RE.exec(String(ym == null ? '' : ym))
  if (!m) return ''
  return toDateStr(Number(m[1]), Number(m[2]), 1)
}

// 月份偏移。n 可正可负。跨年由 Date 处理，再取回年月 ——
// 这里用 Date 是安全的：只涉及年月的加减，不涉及"某一天"的时区归属。
function addMonths(ym, n) {
  const m = MONTH_RE.exec(String(ym == null ? '' : ym))
  if (!m) return ''
  const d = new Date(Number(m[1]), Number(m[2]) - 1 + Number(n), 1, 12, 0, 0)
  return toDateStr(d.getFullYear(), d.getMonth() + 1, 1).slice(0, 7)
}

// 日期偏移。边界上要借位（月末 +1 天）和闰年，所以走 Date，
// 但**用本地时间构造**（12:00 是为了离时区边界足够远，避免夏令时把日期推走）。
function addDays(dateStr, n) {
  const p = parseDate(dateStr)
  if (!p) return ''
  const d = new Date(p.y, p.m - 1, p.d + Number(n), 12, 0, 0)
  return toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate())
}

// 两个日期差多少天（b - a）。用于"最近 30 天"这类筛选。
function daysBetween(a, b) {
  const pa = parseDate(a), pb = parseDate(b)
  if (!pa || !pb) return 0
  return Math.round((pb.date - pa.date) / 86400000)
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

function weekdayOf(dateStr) {
  const p = parseDate(dateStr)
  return p ? p.date.getDay() : -1
}

function weekdayLabel(dateStr) {
  const w = weekdayOf(dateStr)
  return w < 0 ? '' : '周' + WEEKDAYS[w]
}

// 明细和列表里显示用的短日期：
//   今天 / 昨天 / 3月5日（同年）/ 2025年3月5日（跨年）
// today 参数是为了让自检能固定"今天"是哪天，而不是跟着系统时钟漂。
function displayDate(dateStr, today) {
  const base = today || todayStr()
  if (dateStr === base) return '今天'
  if (dateStr === addDays(base, -1)) return '昨天'
  const p = parseDate(dateStr)
  if (!p) return String(dateStr == null ? '' : dateStr)
  const bp = parseDate(base)
  const md = p.m + '月' + p.d + '日'
  return (bp && p.y === bp.y) ? md : (p.y + '年' + md)
}

// 'YYYY-MM' → '2026年10月'
function displayMonth(ym) {
  const m = MONTH_RE.exec(String(ym == null ? '' : ym))
  if (!m) return String(ym == null ? '' : ym)
  return Number(m[1]) + '年' + Number(m[2]) + '月'
}

// 把 'YYYY-MM' 归一化成"中文简写"给月份切换器用：'2026-10' → '10月'
function shortMonth(ym) {
  const m = MONTH_RE.exec(String(ym == null ? '' : ym))
  return m ? (Number(m[2]) + '月') : ''
}

module.exports = {
  isDateStr: isDateStr,
  isMonthStr: isMonthStr,
  parseDate: parseDate,
  toDateStr: toDateStr,
  todayStr: todayStr,
  daysInMonth: daysInMonth,
  monthOf: monthOf,
  lastDayOfMonth: lastDayOfMonth,
  firstDayOfMonth: firstDayOfMonth,
  addMonths: addMonths,
  addDays: addDays,
  daysBetween: daysBetween,
  weekdayOf: weekdayOf,
  weekdayLabel: weekdayLabel,
  displayDate: displayDate,
  displayMonth: displayMonth,
  shortMonth: shortMonth
}
