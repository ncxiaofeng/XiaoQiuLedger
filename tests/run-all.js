// tests/run-all.js
// 跑一遍全部测试。改完代码后跑这个，一条命令看全貌。
//
//   用法： node tests/run-all.js
//   退出码非 0 表示有不通过的项目
//
// 每一项都是独立可单独运行的（node tests/xxx.test.js），
// 这里只是串起来并汇总，方便一眼看出有没有东西坏了。
//
// ⚠️ 新增测试必须登记进下面的 CHECKS —— 这份清单是**手写**的，
// 底层实现里的 dataKeys() 那种"派生清单"在这里不适用（没有可靠的发现机制）。
// 漏登记的后果是那个脚本**静默地永远不被跑**。
// 提交前用 `ls tests/*.test.js` 对一遍。

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const CHECKS = [
  ['money.test.js', '金额：元分换算 / 浮点陷阱 / 非法输入 / 格式化往返'],
  ['accounting.test.js', '模型：10 个记账场景 × 5 条不变式 + 端到端余额'],
  ['stats.test.js', '派生：余额 / 净资产 / 月度统计 / 两条恒等式'],
  ['validator.test.js', '校验：双真相来源 / 退款造钱 / 永不抛异常 / 日期门控'],
  ['store.test.js', '存储：写满回滚 / 分片 / 撤销 / 凭据不外泄'],
  ['sync.test.js', '同步：四道护栏 / 冲突副本 / 往返一致 / 异常时本地零改动'],
  ['inflate.test.js', '压缩：DEFLATE（对拍 zlib 140 组）/ ZIP / CRC / UTF-8 边界'],
  ['import.test.js', '导入：CSV/xlsx 解析 / 微信适配器 / 去重 / 分类 / 整批落库'],
  ['theme.test.js', '主题：系统读取 / 动态切换 / 手动覆盖 / 原生栏同步'],
  ['ui.test.js', '界面静态：页面登记 / 组件解析 / 事件绑定 / 主题根节点 / 字号下限'],
  ['page.test.js', '页面逻辑：十场景表单→落库 / 六页面的读数与交互']
]

// 防漏登记：把 tests 下所有 *.test.js 和 CHECKS 对照，报出没登记的
const registered = CHECKS.map(function (c) { return c[0] })
const onDisk = fs.readdirSync(__dirname).filter(function (f) {
  return /\.test\.js$/.test(f)
})
const missing = onDisk.filter(function (f) { return registered.indexOf(f) < 0 })
if (missing.length) {
  console.log('⚠️  tests/ 下有测试没有登记进 run-all.js：' + missing.join('、'))
  console.log('')
}

const results = []
let failed = 0

CHECKS.forEach(function (item) {
  const file = item[0]
  const desc = item[1]
  const t0 = Date.now()
  let ok = true
  let out = ''
  try {
    out = execFileSync(process.execPath, [path.join(__dirname, file)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (e) {
    ok = false
    out = String(e.stdout || '') + String(e.stderr || '')
  }
  const ms = Date.now() - t0
  if (!ok) failed++
  results.push({ file: file, desc: desc, ok: ok, ms: ms, out: out })
  console.log((ok ? '✅' : '❌') + ' ' + file.padEnd(22) + desc + '  (' + ms + 'ms)')
})

// 失败时把完整输出打出来，成功时只打最后一行摘要
results.filter(function (r) { return !r.ok }).forEach(function (r) {
  console.log('')
  console.log('───── ' + r.file + ' 输出 ─────')
  console.log(r.out.trim())
})

console.log('')
if (failed) {
  console.log(failed + ' / ' + CHECKS.length + ' 项不通过')
  process.exit(1)
}
console.log('全部 ' + CHECKS.length + ' 项通过')
