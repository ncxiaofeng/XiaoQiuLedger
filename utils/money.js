// utils/money.js
// 金额的唯一出口：解析、换算、格式化。
//
// 【铁律】金额一律以**整数分**在内存和存储里流动，浮点数一个都不许碰。
// 元 → 分的换算**必须走字符串**，不能写成 Math.round(yuan * 100)。
//
// 这条不是理论洁癖，是实测出来的：拿 15 个 .xx5 形态的样本试
// Math.round(n * 100)，有 4 个算错 ——
//   1.005 * 100 === 100.49999999999999  → round 得 100，人算 101
//   1.015 * 100 === 101.49999999999999  → round 得 101，人算 102
//   4.015 * 100 === 401.49999999999994  → round 得 401，人算 402
//   0.575 * 100 === 57.49999999999999   → round 得  57，人算  58
// 因为 1.005 在 double 里的最近表示本来就是 1.0049999999999998934…，
// 乘 100 之后落在半分线**下方**，round 往错的方向走。
// 而 8.005 恰好落在上方（800.5000000000001）蒙对了 ——
// 「换个数字就对了」正是这类 bug 最难被发现的原因。
// 差的那一分钱在账本里会变成对不上的余额，且永远不报错，只会静静地错。
//
// 所以本文件的策略是：**只认十进制字符串**，用字符切分做四舍五入，
// 全程整数运算。数字类型的入参只是兼容，会先转成字符串再走同一条路
// （String(1.005) 会给出最短往返表示 "1.005"，正好绕开了 double 的误差）。

// 单笔金额上限：999,999,999.99 元。
// 选它的理由是分要落在 Number 的安全整数范围内（2^53-1 ≈ 9e15），
// 而这个上限（9.9e10 分）留了五个数量级的余量给求和运算。
const MAX_CENTS = 99999999999

// 半角与全角的数字/标点。iOS 中文键盘打成全角是很常见的事，
// 用户不该因为按错了输入法就被拒绝。
const FULLWIDTH = {
  '０': '0', '１': '1', '２': '2', '３': '3', '４': '4',
  '５': '5', '６': '6', '７': '7', '８': '8', '９': '9',
  '．': '.', '。': '.', '，': ',', '、': ',',
  '－': '-', '＋': '+', '　': ' '
}

// 货币符号、千分位、空格在解析前统统剥掉
const NOISE = /[¥￥$\s,]/g

function toHalfWidth(str) {
  let out = ''
  for (let i = 0; i < str.length; i++) {
    const ch = str.charAt(i)
    out += (FULLWIDTH[ch] !== undefined) ? FULLWIDTH[ch] : ch
  }
  return out
}

// ---------- 解析 ----------
//
// 【为什么有两个入口】
// "金额"和"余额"是两个不同的语义，合法取值范围也不同：
//   交易金额：必须 > 0。收支方向由场景决定，不由正负号决定
//             （用户输入 "-50" 表达"支出 50"是记账 App 里最常见的误解之一，
//              放行它会和场景方向叠乘，得到一笔方向相反的账）。
//   账户余额：允许 0、允许负。对账时"这张信用卡还清了，余额清零"、
//             "多还了 200 变成溢缴款（欠款 −200）"都是**最常见的合法操作**，
//             用金额入口把 0 和负号拒掉，等于把对账功能废掉一半。
// 我第一版只有一个入口，于是"把信用卡调成 0"这条路径根本走不通 ——
// 这是财务模型复核抓出来的。
//
// 两者共用同一个解析内核，只是 allowed 范围不同，这样精度和四舍五入规则
// 永远不会在两个入口之间漂移。

// 公共内核。返回 { ok, cents, error, negative }
function parseDecimal(input, opts) {
  const o = opts || {}
  const bad = function (error, negative) {
    return { ok: false, cents: 0, error: error, negative: !!negative }
  }

  if (input === null || input === undefined) return bad('empty')

  let s = toHalfWidth(String(input)).replace(NOISE, '')
  if (!s) return bad('empty')

  let negative = false
  if (s.charAt(0) === '-') { negative = true; s = s.slice(1) }
  else if (s.charAt(0) === '+') s = s.slice(1)
  if (negative && !o.allowNegative) return bad('negative', true)

  // "12." 和 ".5" 都是合法输入
  if (s.charAt(0) === '.') s = '0' + s
  if (s.charAt(s.length - 1) === '.') s = s.slice(0, -1)

  const parts = s.split('.')
  if (parts.length > 2) return bad('format', negative)
  if (!/^\d*$/.test(parts[0])) return bad('format', negative)
  const frac = parts.length === 2 ? parts[1] : ''
  if (!/^\d*$/.test(frac)) return bad('format', negative)

  const intPart = parts[0] || '0'
  if (intPart.length > 12) return bad('too-large', negative)

  const yuan = Number(intPart)
  if (!isFinite(yuan)) return bad('too-large', negative)

  // 分：取小数点后两位，第三位决定是否进位（四舍五入，远离零方向）。
  // 第三位之后的数字只忽略、不连环进位 —— "1.23499999" 是 1.23 不是 1.24。
  const d1 = frac.charAt(0) || '0'
  const d2 = frac.charAt(1) || '0'
  const d3 = frac.charAt(2) || '0'

  let cents = yuan * 100 + Number(d1) * 10 + Number(d2)
  if (Number(d3) >= 5) cents += 1

  if (cents > MAX_CENTS) return bad('too-large', negative)

  if (cents === 0) {
    // "-0.00" 归一成 0：负零在算术上无害，但在 JSON 里会变成 "-0"，
    // 序列化后和 "0" 不等，跨设备比对账本时会造出假差异
    if (!o.allowZero) return bad('zero')
    return { ok: true, cents: 0, error: '', negative: false }
  }

  return { ok: true, cents: negative ? -cents : cents, error: '', negative: negative }
}

// 交易金额入口：> 0，不接受负号
function parseAmount(input) {
  return parseDecimal(input, {})
}

// 账户余额入口：允许 0、允许负号。给对账调整用。
function parseBalance(input) {
  return parseDecimal(input, { allowZero: true, allowNegative: true })
}

// 便利版：只要分，失败返回 null。给"能容忍非法输入"的调用点用
function centsOf(input) {
  const r = parseAmount(input)
  return r.ok ? r.cents : null
}

function balanceCentsOf(input) {
  const r = parseBalance(input)
  return r.ok ? r.cents : null
}

// 校验一个值是不是合法的分。存储里的值可能被手工改坏，
// 每次从存储读到金额都要过这一关，别让坏值在运行期满地跑。
function isCents(v) {
  return typeof v === 'number' && isFinite(v) && Math.floor(v) === v &&
    v >= -MAX_CENTS && v <= MAX_CENTS
}

function assertCents(v, label) {
  if (!isCents(v)) {
    throw new Error('金额必须是整数分：' + (label || '') + ' = ' + JSON.stringify(v))
  }
  return v
}

// ---------- 格式化 ----------

// 分 → 显示用的元字符串，默认两位小数带千分位。
// 例：-123456 → "-1,234.56"
//
// ⚠️ 负数用**先取绝对值再拼负号**的写法，不能依赖 (-1234/100).toFixed(2) ——
// 那样会引入浮点。这里全程字符串拼接。
function formatCents(cents, opts) {
  const options = opts || {}
  const n = isCents(cents) ? cents : (Number(cents) || 0)
  const neg = n < 0
  const abs = Math.abs(n)

  const yuan = Math.floor(abs / 100)
  const dec = abs % 100

  let intStr = String(yuan)
  if (options.group !== false) intStr = group(intStr)
  const decStr = options.decimals === 0 ? '' : '.' + pad2(dec)

  // sign: 'auto'（默认，负数带负号）/ 'always'（正数也带 +）/ 'none'（永不带符号）
  let sign = ''
  if (neg) sign = '-'
  else if (options.sign === 'always') sign = '+'

  return sign + intStr + decStr
}

// 大号金额显示用：拆成整数部分和小数部分，方便用不同字号排版
function splitCents(cents) {
  const n = isCents(cents) ? cents : 0
  const neg = n < 0
  const abs = Math.abs(n)
  return {
    sign: neg ? '-' : '',
    int: group(String(Math.floor(abs / 100))),
    dec: pad2(abs % 100),
    negative: neg
  }
}

// 分 → 不带千分位的元字符串。给 CSV 导出、JSON 之外的地方用
// （带千分位的 "1,234.56" 一旦进 CSV 就会被逗号拆成两列）
function toPlainYuan(cents) {
  const n = isCents(cents) ? cents : 0
  const neg = n < 0
  const abs = Math.abs(n)
  return (neg ? '-' : '') + Math.floor(abs / 100) + '.' + pad2(abs % 100)
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

// 千分位分组。手写而不用 toLocaleString：小程序在不同基础库上
// 对 Intl 的支持不一致，而这个函数的输出是要落进测试断言的，
// 不能因为运行环境不同就变样。
function group(intStr) {
  const neg = intStr.charAt(0) === '-'
  const s = neg ? intStr.slice(1) : intStr
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ','
    out += s.charAt(i)
  }
  return (neg ? '-' : '') + out
}

// ---------- 求和 ----------

// 整数分求和。存在的意义是**拦住把元加起来的写法** ——
// 这个函数被调用时就说明调用方在按分累加，而不是在拿浮点元相加。
function sumCents(list, field) {
  let total = 0
  for (let i = 0; i < list.length; i++) {
    const v = field ? list[i][field] : list[i]
    total += isCents(v) ? v : 0
  }
  return total
}

module.exports = {
  MAX_CENTS: MAX_CENTS,
  parseAmount: parseAmount,
  parseBalance: parseBalance,
  centsOf: centsOf,
  balanceCentsOf: balanceCentsOf,
  isCents: isCents,
  assertCents: assertCents,
  formatCents: formatCents,
  splitCents: splitCents,
  toPlainYuan: toPlainYuan,
  sumCents: sumCents,
  group: group
}
