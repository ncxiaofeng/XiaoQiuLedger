/**
 * tests-app/run-all.mjs
 * ============================================================================
 * 多平台侧的全部自检入口。`npm run test:app` 就调它。
 *
 * 为什么要有这一层（而不是 package.json 里直接串两个 node 命令）：
 * 两个脚本的**前提条件**不一样：
 *   · bridge.test.js —— 只要 node 就能跑（纯逻辑 + 内存存储）
 *   · dist.test.js   —— 必须先 `npm run build` 出 dist/
 * 把它们串在一个脚本里，才能做到"没有产物就明确说没跑"，
 * 而不是让某一条静默地不执行、看起来全绿。
 *
 * 另外这里**顺序执行**而不是并行：两份测试都会往 globalThis 上装 wx 桥，
 * 并行跑会互相覆盖，得到的失败毫无意义。
 * ============================================================================
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

function runOne(file) {
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [path.join(here, file)], {
      cwd: repoRoot,
      // inherit：输出直接打到终端，也避免受限环境里的管道问题
      stdio: 'inherit'
    })
    child.on('error', function (e) {
      console.error('[' + file + '] 无法启动：', e)
      resolve(1)
    })
    child.on('close', function (code) {
      resolve(code == null ? 1 : code)
    })
  })
}

const SUITES = [
  { file: 'build-pipeline.test.js', label: '构建管线契约（utils/ 的 CJS 包裹）', needsDist: false },
  { file: 'bridge.test.js', label: '桥接层 + 启动引导 + 引擎闭环', needsDist: false },
  // ⚠️ 后缀是 .mjs（界面冒烟里用了顶层 await，必须显式走 ESM）。
  // 写成 .js 的话下面 runOne 会 spawn 一个不存在的文件 —— 而
  // spawn 失败在 stdio: 'inherit' 下只会打一行错，很容易被当成"通过"糊过去。
  { file: 'ui-smoke.test.mjs', label: '界面冒烟与硬不变量', needsDist: false },
  // iOS 原生工程与 CI 流水线的静态校验。
  // ⚠️ needsDist: false —— 它读的是 Info.plist / PNG 头 / workflow YAML，
  // 与打包产物无关。挂成 true 会让它在没 build 时被记成"未执行"，
  // 而那又是一条会让整轮退非 0 的假红。
  { file: 'ios-ci.test.mjs', label: 'iOS 工程与 CI 流水线静态校验', needsDist: false },
  { file: 'dist.test.js', label: '真实打包产物冒烟', needsDist: true }
]

const results = []

for (const suite of SUITES) {
  const hasDist = fs.existsSync(path.join(repoRoot, 'dist', 'assets', 'app.js'))
  if (suite.needsDist && !hasDist) {
    // ⚠️ 不能当成"通过"。没有产物就是没测，必须如实记下来并以非 0 退出 ——
    // 否则 CI 里一次忘了 build 就会变成"测试全过"的假象。
    console.log('')
    console.log('⏭️  ' + suite.file + ' 未执行：dist/assets/app.js 不存在（先跑 `npm run build`）')
    results.push({ file: suite.file, ok: false, skipped: true })
    continue
  }
  console.log('')
  console.log('───── ' + suite.file + '（' + suite.label + '）─────')
  const code = await runOne(suite.file)
  results.push({ file: suite.file, ok: code === 0, skipped: false })
}

const failed = results.filter(function (r) { return !r.ok })
console.log('')
if (failed.length) {
  console.log('❌ 多平台自检：' + failed.length + ' / ' + results.length + ' 项没通过')
  failed.forEach(function (r) {
    console.log('   · ' + r.file + (r.skipped ? '（未执行：缺构建产物）' : '（失败）'))
  })
  process.exit(1)
}
console.log('✅ 多平台自检：全部 ' + results.length + ' 项通过')
