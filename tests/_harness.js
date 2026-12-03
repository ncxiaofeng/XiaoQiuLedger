// tests/_harness.js
// 所有自检脚本共用的最小断言夹具。
//
// 【为什么不引测试框架】这个工程没有 npm —— 小程序原生栈，node_modules 既不能进代码包，
// 也不该为了跑几个断言就引入依赖（跟 utils/ 全部零依赖的分层保持一致）。
//
// 【为什么不用 node 自带的 assert】assert 一 fail 就抛异常中断，
// 于是"这一处错了"会掩盖"后面还有七处也错了"。记账引擎的错误往往是成片出现的
// （一个符号写反，五个断言一起红），能一次看完所有问题比第一个就停下有用得多。
// 所以这里只记问题、不抛异常，跑完统一汇报并按退出码表态。

let fail = 0
const problems = []
let currentSection = ''

// 断言一个条件成立
function check(ok, msg) {
  if (!ok) {
    fail++
    problems.push((currentSection ? '[' + currentSection + '] ' : '') + msg)
  }
  return !!ok
}

// 断言两个值相等。deep 比较用 JSON 序列化：被测的都是纯数据
// （数字、字符串、数组、对象），没有函数/循环引用/undefined 键，
// 序列化比较足够且报错信息最直观 —— 会直接打出两边的原样。
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  return check(a === b, msg + '  期望 ' + b + '，实际 ' + a)
}

// 分节：让长脚本的输出能定位到是哪一组断言在报错
function section(name) {
  currentSection = name
}

// 打印一条不参与断言的说明（用于展示覆盖到的边界，便于人工复核）
function note(msg) {
  console.log('   · ' + msg)
}

// 汇报并按退出码表态。title 一般传脚本负责的模块名。
function report(title) {
  console.log('')
  if (fail) {
    console.log('❌ ' + title + '：' + fail + ' 处不通过')
    console.log('')
    problems.forEach(function (p, i) { console.log('  ' + (i + 1) + '. ' + p) })
    console.log('')
    process.exit(1)
  }
  console.log('✅ ' + title + '：全部通过')
  process.exit(0)
}

// 直接把错误对象打出来（脚本自己 catch 到意外异常时用）
function crash(title, err) {
  console.log('')
  console.log('❌ ' + title + '：抛出未预期的异常')
  console.log(err && err.stack ? err.stack : String(err))
  console.log('')
  process.exit(1)
}

module.exports = { check: check, eq: eq, section: section, note: note, report: report, crash: crash }
