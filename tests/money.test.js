// tests/money.test.js
// 金额模块的自检。
//
//   用法： node tests/money.test.js
//
// 重点守四件事：
//   1. 元 → 分的换算**不许经过浮点** —— 8.005 元必须是 801 分，不是 800 分
//   2. 用户输入的各种形态（全角、货币符号、千分位、结尾小数点）都能吃下
//   3. 非法输入要给得出确切原因，而不是静默变成 0
//   4. 分 → 元的格式化在负数和边界上不出错

const money = require('../utils/money.js')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

try {
  // ---------- 基本换算 ----------
  section('基本换算')

  eq(money.parseAmount('12').cents, 1200, '整数元')
  eq(money.parseAmount('12.3').cents, 1230, '一位小数')
  eq(money.parseAmount('12.34').cents, 1234, '两位小数')
  eq(money.parseAmount('0.01').cents, 1, '最小单位：一分')
  eq(money.parseAmount('12.').cents, 1200, '结尾带小数点')
  eq(money.parseAmount('.5').cents, 50, '省略整数部分')
  eq(money.parseAmount('.05').cents, 5, '省略整数部分的两位小数')

  // ---------- 浮点陷阱（本文件存在的头号理由）----------
  section('浮点陷阱')

  // 下面这组是"为什么不能拿浮点算钱"的可执行证据。
  // 三组"前置事实"断言把浮点写法**确实会算错**这件事钉在测试里：
  // 如果哪天有人把 parseAmount 改成 Math.round(n*100)，上面的 eq 会红，
  // 而这三条会告诉他红的原因。
  //
  // ⚠️ 这几个数字是实测挑出来的，不是推导的：我最初凭印象写的是 8.005，
  // 结果 8.005 * 100 恰好是 800.5000000000001，浮点写法反而蒙对。
  // 真正翻车的是下面这三个（15 个 .xx5 样本里错 4 个）。
  eq(money.parseAmount('1.005').cents, 101, '1.005 元 → 101 分')
  eq(money.parseAmount('4.015').cents, 402, '4.015 元 → 402 分')
  eq(money.parseAmount('0.575').cents, 58, '0.575 元 → 58 分')
  check(Math.round(1.005 * 100) === 100, '前置事实：Math.round(1.005*100) 是 100（错），字符串路径给出 101')
  check(Math.round(4.015 * 100) === 401, '前置事实：Math.round(4.015*100) 是 401（错），字符串路径给出 402')
  check(Math.round(0.575 * 100) === 57, '前置事实：Math.round(0.575*100) 是 57（错），字符串路径给出 58')
  check(Math.round(8.005 * 100) === 801, '前置事实：8.005 恰好蒙对（换个数字就错，所以只测这一个会漏掉 bug）')

  // 0.1 + 0.2 在 double 里是 0.30000000000000004
  eq(money.parseAmount(0.1 + 0.2).cents, 30, '0.1+0.2 的结果按 0.30 元处理')

  // 两位小数以内的大额值，double 的最近表示与真值误差远小于半分，
  // Math.round 也能蒙对 —— 但下面这几条是为了钉住"我们没在依赖它蒙对"
  eq(money.parseAmount(999999.99).cents, 99999999, '大额两位小数')
  eq(money.parseAmount(0.29).cents, 29, '0.29 元（double 表示不精确但字符串路径无关）')

  // ---------- 四舍五入 ----------
  section('四舍五入')

  eq(money.parseAmount('0.005').cents, 1, '0.005 进位')
  eq(money.parseAmount('0.004').cents, 0, '0.004 舍去 → 归零')
  eq(money.parseAmount('1.005').cents, 101, '1.005 进位')
  eq(money.parseAmount('1.004').cents, 100, '1.004 舍去')
  eq(money.parseAmount('1.0051').cents, 101, '第三位之后还有数字，仍按第三位判')
  eq(money.parseAmount('1.23499999').cents, 123, '只按第三位判，后面的 9 不连环进位')

  // ---------- 输入形态 ----------
  section('输入形态')

  eq(money.parseAmount('¥12.34').cents, 1234, '半角 ¥ 前缀')
  eq(money.parseAmount('￥12.34').cents, 1234, '全角 ￥ 前缀')
  eq(money.parseAmount('$12.34').cents, 1234, '美元符号也剥掉')
  eq(money.parseAmount('1,234.56').cents, 123456, '千分位')
  eq(money.parseAmount(' 12.34 ').cents, 1234, '首尾空格')
  eq(money.parseAmount('１２．３４').cents, 1234, '全角数字与全角小数点')
  eq(money.parseAmount('1，234．56').cents, 123456, '全角逗号 + 全角小数点')
  eq(money.parseAmount('　12.34　').cents, 1234, '全角空格')
  eq(money.parseAmount('+12.34').cents, 1234, '显式正号')
  eq(money.parseAmount('￥ 1,234.56').cents, 123456, '符号 + 空格 + 千分位混合')

  // ---------- 非法输入 ----------
  section('非法输入')

  eq(money.parseAmount('').error, 'empty', '空字符串')
  eq(money.parseAmount('   ').error, 'empty', '只有空格')
  eq(money.parseAmount(null).error, 'empty', 'null')
  eq(money.parseAmount(undefined).error, 'empty', 'undefined')
  eq(money.parseAmount('abc').error, 'format', '非数字')
  eq(money.parseAmount('12.3.4').error, 'format', '两个小数点')
  eq(money.parseAmount('1.2a').error, 'format', '小数点后混字母')
  eq(money.parseAmount('12元').error, 'format', '带单位"元"')
  eq(money.parseAmount('-50').error, 'negative', '负数：方向该由场景决定，不由正负号')
  eq(money.parseAmount('-0.01').error, 'negative', '负的小额')
  eq(money.parseAmount('0').error, 'zero', '零元')
  eq(money.parseAmount('0.00').error, 'zero', '零元（两位小数）')
  eq(money.parseAmount('0.004').error, 'zero', '进位后归零的金额')
  eq(money.parseAmount('9999999999').error, 'too-large', '超出单笔上限')
  eq(money.parseAmount('1000000000').error, 'too-large', '刚好越过上限')

  // 上限边界：999,999,999.99 元是允许的，多一分都不行
  eq(money.parseAmount('999999999.99').cents, 99999999999, '上限值本身允许')
  check(money.parseAmount('999999999.99').ok, '上限值 ok 标记为 true')

  // ---------- centsOf 便利版 ----------
  section('centsOf')

  eq(money.centsOf('12.34'), 1234, '合法输入返回分')
  eq(money.centsOf('abc'), null, '非法输入返回 null（不是 0）')
  eq(money.centsOf('0'), null, '零返回 null')

  // ---------- isCents / assertCents ----------
  section('整数分校验')

  check(money.isCents(1234), '正整数是合法分')
  check(money.isCents(-1234), '负整数是合法分（负债账户标量可为负）')
  check(money.isCents(0), '零是合法分')
  check(!money.isCents(12.5), '小数不是合法分')
  check(!money.isCents('1234'), '字符串不是合法分（存储被手工改坏的情形）')
  check(!money.isCents(NaN), 'NaN 不是合法分')
  check(!money.isCents(Infinity), 'Infinity 不是合法分')
  check(!money.isCents(null), 'null 不是合法分')
  check(!money.isCents(undefined), 'undefined 不是合法分')

  let threw = false
  try { money.assertCents(12.5, '测试') } catch (e) { threw = true }
  check(threw, 'assertCents 对小数抛异常')
  threw = false
  try { money.assertCents(125, '测试') } catch (e) { threw = true }
  check(!threw, 'assertCents 对整数不抛异常')

  // ---------- 格式化 ----------
  section('格式化')

  eq(money.formatCents(1234), '12.34', '基本格式化')
  eq(money.formatCents(5), '0.05', '不足一元要补零')
  eq(money.formatCents(50), '0.50', '五角')
  eq(money.formatCents(0), '0.00', '零')
  eq(money.formatCents(100), '1.00', '整元')
  eq(money.formatCents(123456), '1,234.56', '千分位')
  eq(money.formatCents(100000000), '1,000,000.00', '百万')
  eq(money.formatCents(99999999999), '999,999,999.99', '上限值')
  eq(money.formatCents(-123456), '-1,234.56', '负数')
  eq(money.formatCents(-5), '-0.05', '负的小额')
  eq(money.formatCents(1234, { group: false }), '12.34', '关掉千分位')
  eq(money.formatCents(123456, { sign: 'always' }), '+1,234.56', '强制带符号')
  eq(money.formatCents(-123456, { sign: 'always' }), '-1,234.56', '强制带符号的负数')
  eq(money.formatCents(123456, { decimals: 0 }), '1,234', '不带小数')

  // 坏输入不该炸，也不该显示成天文数字
  eq(money.formatCents(NaN), '0.00', 'NaN 降级为 0.00')
  eq(money.formatCents(undefined), '0.00', 'undefined 降级为 0.00')

  eq(money.group('1234567'), '1,234,567', '分组：七位数')
  eq(money.group('123'), '123', '分组：三位数不加分隔')
  eq(money.group('1234'), '1,234', '分组：四位数')

  const sp = money.splitCents(-123456)
  eq(sp.int, '1,234', 'splitCents 整数部分')
  eq(sp.dec, '56', 'splitCents 小数部分')
  eq(sp.sign, '-', 'splitCents 符号')
  check(sp.negative, 'splitCents 负数标记')

  // ---------- toPlainYuan ----------
  section('toPlainYuan')

  eq(money.toPlainYuan(123456), '1234.56', '不带千分位（CSV 里带逗号会被拆列）')
  eq(money.toPlainYuan(-123456), '-1234.56', '负数')
  eq(money.toPlainYuan(5), '0.05', '小额')
  check(money.toPlainYuan(123456).indexOf(',') < 0, 'toPlainYuan 输出里绝不能有逗号')

  // ---------- 往返一致性 ----------
  section('往返一致性')
  // 对一批有代表性的分值：分 → 元串 → 分，必须回到原值。
  // 这是格式化与解析之间的契约，破掉的话"导出再导入"会改数字。
  const samples = [1, 5, 9, 10, 99, 100, 101, 999, 1000, 1234, 99999,
    100000, 123456, 999999, 1000000, 12345678, 99999999, 99999999999]
  let roundTripBad = 0
  samples.forEach(function (c) {
    const back = money.parseAmount(money.toPlainYuan(c))
    if (!back.ok || back.cents !== c) {
      roundTripBad++
      h.check(false, '往返失败：' + c + ' → "' + money.toPlainYuan(c) + '" → ' + JSON.stringify(back))
    }
  })
  check(roundTripBad === 0, samples.length + ' 个样本的 分→元→分 往返全部回到原值')

  // 负值方向：toPlainYuan 能打出负串（负债标量、调整类交易要用），
  // 但 parseAmount 按设计**拒绝**负输入 —— 金额恒为正，方向由场景决定。
  // 两者不对称是刻意的，这里把这条约定钉死。
  let negAccepted = 0
  const negSamples = [-1, -5, -100, -1234, -99999999]
  negSamples.forEach(function (c) {
    const s = money.toPlainYuan(c)
    check(s.charAt(0) === '-', 'toPlainYuan 对 ' + c + ' 打出负号')
    if (money.parseAmount(s).ok) negAccepted++
  })
  eq(negAccepted, 0, '负值的元串被 parseAmount 拒绝（金额恒为正的约定）')

  // ---------- 求和 ----------
  section('求和')

  eq(money.sumCents([100, 200, 300]), 600, '数组求和')
  eq(money.sumCents([{ a: 100 }, { a: 250 }], 'a'), 350, '按字段求和')
  eq(money.sumCents([100, 12.5, 'x', null, 200]), 300, '坏值被跳过而不是污染总和')
  eq(money.sumCents([]), 0, '空数组')

  note('覆盖了 ' + samples.length + ' 组往返样本、' + 15 + ' 种非法输入形态')
  report('金额模块')
} catch (e) {
  crash('金额模块', e)
}
