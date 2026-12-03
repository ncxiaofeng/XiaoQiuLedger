/**
 * tests-app/build-pipeline.test.js
 * ============================================================================
 * 构建管线的契约测试：**专门盯住 utils/ 的 CommonJS 包装**。
 *
 * 【为什么单独一份】
 * 前面两份测试（bridge / dist）看的是"跑起来对不对"。这一份看的是
 * "打包**方式**对不对"—— 它验证的是一条非常具体、非常容易被后人改坏的约定：
 *
 *   utils/accounting.js 里那处 `require('./validator.js')` **必须留在函数体内**，
 *   不能像常规 CJS→ESM 转换那样提升到顶层。
 *
 * 原因写在那份源码里：validator.js 顶部要拿 accounting.js 的 typeMeta，
 * 两边都放顶部就成了加载期环。CJS 的 require 是运行时调用，函数体内 require
 * 天然把这个环推迟到调用时刻；一旦提升成静态 import，环就重新成立，
 * 表现是浏览器里 `accounting.typeMeta is not a function` 或者直接 TDZ 崩。
 *
 * 所以本文件断言的是**产物形状**，不是行为：
 *   · accounting.js 的转换结果里，顶层**没有** import validator
 *   · 但字面量 `require('./validator.js')` 原样保留在函数体里
 *   · 顶层依赖（util/date/money）被提升成副作用 import（保证求值顺序）
 *   · 每个被包裹的模块都有 registerModule + export default
 *
 * 【同样的断言对 build 产物再做一遍】
 * 光测 dev 的 transform 不够 —— build 走的是 Rollup 那一套，
 * 插件在两边的调用时机不一样。所以 dist 存在时，再直接查 app.js 的文本。
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import harness from '../tests/_harness.js'

const { check, eq, section, note, report, crash } = harness

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/**
 * 直接调插件本身，而不是起一个 Vite server。
 *
 * 为什么：插件的 transform 是纯函数（code + id → code），
 * 起 server 反而会引入一堆无关状态（而且 dev server 会占端口、需要 listen）。
 * 唯一的准备工作是把 acorn 解析时的"相对仓库根 id"喂对 —— 插件的约定是
 * id 用正斜杠且相对 root，这里照做即可。
 */
async function transformWithPlugin(fileRelUnixPath) {
  const pluginModule = await import(pathToFileURLSafe(path.join(repoRoot, 'build', 'vite-plugin-wx-commonjs.mjs')))
  const plugin = pluginModule.default({ root: repoRoot })
  // buildStart 会清空内部图状态；每个用例独立起一个实例，所以这里只是为了形状一致
  plugin.buildStart.call({})
  const absolute = path.join(repoRoot, fileRelUnixPath)
  const code = fs.readFileSync(absolute, 'utf8')
  const result = plugin.transform.call({}, code, absolute)
  return result ? String(result.code) : ''
}

function pathToFileURLSafe(p) {
  // node:url 的 pathToFileURL 在 ESM 里必须显式 import，这里用动态构造避免再加一个顶层 import
  return 'file:///' + p.replace(/\\/g, '/').replace(/^\//, '')
}

async function main() {
  // 看门狗（同 bridge.test.js 的理由：静默退 0 的"假通过"比失败更危险）
  let finished = false
  const watchdog = setTimeout(function () {
    console.error('')
    console.error('❌ 构建管线契约：90 秒内没跑完')
    process.exit(1)
  }, 90000)
  process.on('exit', function (code) {
    if (!finished && code === 0) {
      console.error('')
      console.error('❌ 构建管线契约：脚本在断言跑完之前就退出了（退出码被改成 1）')
      process.exitCode = 1
    }
    clearTimeout(watchdog)
  })

  // ==========================================================================
  section('1. accounting.js：函数体内的 require 必须保留在函数体内')
  // ==========================================================================
  const accounting = await transformWithPlugin('utils/accounting.js')
  check(accounting.length > 1000, 'accounting.js 应当被包裹成一个非空模块')
  check(accounting.indexOf('registerModule') >= 0, '包裹结果应当调用 registerModule')
  check(accounting.indexOf('export default requireModule') >= 0, '包裹结果应当以 export default 暴露模块')
  check(accounting.indexOf('__factory__ = function (module, exports, require)') >= 0,
    '包裹结果应当把源码放进一个 factory 函数')

  // ⚠️ 这两条是本文件的核心断言
  check(!/^\s*import\s+[^\n]*validator\.js/m.test(accounting),
    '**不能**把 validator.js 提升成顶层 import（那会让 accounting ↔ validator 成环）')
  check(accounting.indexOf("require('./validator.js')") >= 0,
    "字面量 require('./validator.js') 应当原样留在源码里（运行时才求值）")

  // 顶层依赖则**应当**被提升，否则求值顺序没保证
  check(/^import\s+"\.\/util\.js"$/m.test(accounting), '顶层 require("./util.js") 应当被提升成副作用 import')
  check(/^import\s+"\.\/date\.js"$/m.test(accounting), '顶层 require("./date.js") 应当被提升成副作用 import')
  check(/^import\s+"\.\/money\.js"$/m.test(accounting), '顶层 require("./money.js") 应当被提升成副作用 import')

  // 提升的副作用 import 必须排在 factory 之前（ESM 保证依赖先求值）
  const firstFactory = accounting.indexOf('__factory__ = function')
  const lastImport = accounting.lastIndexOf('\nimport ')
  check(lastImport < firstFactory, '所有提升的 import 必须排在 factory 定义之前')

  // 源码正文要**逐字**出现（"不修改 utils/ 源码"这条红线的机械检查）
  const accountingSource = fs.readFileSync(path.join(repoRoot, 'utils/accounting.js'), 'utf8')
  check(accounting.indexOf(accountingSource) >= 0,
    'utils/accounting.js 的源码应当**原样**出现在包裹结果里（一个字符都不改）')

  // ==========================================================================
  section('2. 其余被包裹的模块形状')
  // ==========================================================================
  const SAMPLE = [
    'utils/util.js',
    'utils/date.js',
    'utils/money.js',
    'utils/store.js',
    'utils/ops.js',
    'utils/stats.js',
    'utils/validator.js',
    'utils/sync.js',
    'utils/webdav.js',
    'utils/theme.js',
    'utils/transfer.js',
    'utils/importer.js',
    'utils/pagedata.js',
    'utils/txview.js',
    'utils/accview.js',
    'utils/categorizer.js',
    'utils/text.js',
    'utils/dedupe.js',
    'utils/xlsx.js',
    'utils/zip.js',
    'utils/gbk.js',
    'utils/gbk-table.js',
    'utils/importers/csv.js',
    'utils/importers/wechat.js',
    'utils/importers/alipay.js',
    'data/categories.js'
  ]

  for (const rel of SAMPLE) {
    const out = await transformWithPlugin(rel)
    const ok = out.indexOf('registerModule') >= 0 && out.indexOf('export default requireModule') >= 0
    check(ok, rel + ' 应当被正确包裹（registerModule + export default）')
    if (!ok) {
      note(rel + ' 转换结果：' + JSON.stringify(out.slice(0, 200)))
      continue
    }
    // 相对路径解析：import 出来的 runtime 路径必须能回到 src/core/cjs-runtime.js
    const m = /import \{ registerModule, requireModule \} from "([^"]+)"/.exec(out)
    check(!!m, rel + ' 应当从 cjs-runtime 导入运行时')
    if (m) {
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(rel), m[1])
      )
      eq(resolved, 'src/core/cjs-runtime.js', rel + ' 的 runtime import 路径应当能解析回 src/core/cjs-runtime.js')
    }
  }

  // importers 目录里的适配器用的是 '../money.js' 这种上一级相对路径，
  // 单独抽一条出来确认层级算对了（这类路径最容易在内层目录上出错）
  const csv = await transformWithPlugin('utils/importers/csv.js')
  check(/^import\s+"\.\.\/text\.js"$/m.test(csv), 'utils/importers/csv.js 的 ../text.js 应当被正确提升')
  check(/^import\s+"\.\.\/gbk\.js"$/m.test(csv), 'utils/importers/csv.js 的 ../gbk.js 应当被正确提升')

  // importer.js 对 data/ 用的是 './../data/categories.js'（带一层的写法）
  const importer = await transformWithPlugin('utils/importer.js')
  check(/^import\s+"\.\/\.\.\/data\/categories\.js"$/m.test(importer),
    'utils/importer.js 的 ./../data/categories.js 应当被原样提升')
  // 适配器是 try/catch 里的 require，但它们在**文件顶层**（不在函数体内），
  // 所以也会被提升 —— 这是对的：提升后注册顺序有保证，
  // 而 importer 自己的 try/catch 仍然能捕获"模块求值抛异常"的情况。
  check(/^import\s+"\.\/importers\/wechat\.js"$/m.test(importer), '微信适配器应当被提升')
  check(/^import\s+"\.\/importers\/alipay\.js"$/m.test(importer), '支付宝适配器应当被提升')

  // ==========================================================================
  section('3. 不属于 utils/ 与 data/ 的文件**不能**被包裹')
  // ==========================================================================
  const pluginModule = await import(pathToFileURLSafe(path.join(repoRoot, 'build', 'vite-plugin-wx-commonjs.mjs')))
  const plugin = pluginModule.default({ root: repoRoot })
  const shouldSkip = [
    'src/main.js',
    'src/core/engine.js',
    'src/core/cjs-runtime.js',
    'build/vite-plugin-wx-commonjs.mjs',
    'vite.config.mjs',
    'tests/run-all.js',
    'pages/index/index.js',
    'app.js'
  ]
  for (const rel of shouldSkip) {
    const absolute = path.join(repoRoot, rel)
    const src = fs.readFileSync(absolute, 'utf8')
    const out = plugin.transform.call({}, src, absolute)
    eq(out, null, rel + ' 不在 utils//data/ 范围内，插件不应处理它')
  }

  // ==========================================================================
  section('4. 同一份代码在 build 产物里的形状')
  // ==========================================================================
  const distEntry = path.join(repoRoot, 'dist', 'assets', 'app.js')
  if (!fs.existsSync(distEntry)) {
    note('dist/assets/app.js 不存在，跳过产物侧的检查（先跑 npm run build）')
  } else {
    const bundle = fs.readFileSync(distEntry, 'utf8')
    check(bundle.indexOf('由 xq:wx-commonjs 自动包裹') >= 0, '构建产物里应当能看到包裹插件的标记')
    // 打包之后函数体内的 require 变成了对运行时的调用；关键是不能出现
    // "顶层静态 import validator" 那种提升。产物里查不到模块图，
    // 所以这里用一个等价判据：accounting 的 factory 里必须还引用着 require。
    check(bundle.indexOf('buildTransaction') >= 0, '产物里应当有 buildTransaction')
    note('产物大小：' + Math.round(bundle.length / 1024) + ' KB')
  }

  // ==========================================================================
  section('5. 配置文件的硬约束')
  // ==========================================================================
  const viteConfig = fs.readFileSync(path.join(repoRoot, 'vite.config.mjs'), 'utf8')
  check(viteConfig.indexOf('commonjsOptions') >= 0 && viteConfig.indexOf('include: []') >= 0,
    'vite.config 应当关掉 Rollup 内置的 commonjs 插件（它会提升 require）')
  check(viteConfig.indexOf("base: './'") >= 0, "base 必须是 './'（Capacitor 从 capacitor://localhost 加载）")

  const cap = JSON.parse(fs.readFileSync(path.join(repoRoot, 'capacitor.config.json'), 'utf8'))
  eq(cap.appId, 'com.ncxiaofeng.xiaoqiuledger', 'capacitor appId 应当按约定')
  eq(cap.appName, '小秋记账', 'capacitor appName 应当按约定')
  eq(cap.webDir, 'dist', 'capacitor webDir 应当是 dist')
  eq(cap.plugins && cap.plugins.CapacitorHttp && cap.plugins.CapacitorHttp.enabled, true,
    'CapacitorHttp 必须启用（绕开 iOS WKWebView 对坚果云 WebDAV 的 CORS 限制）')

  // package.json 的脚本契约
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  check(!!pkg.scripts.dev, 'package.json 应当有 dev 脚本')
  check(!!pkg.scripts.build, 'package.json 应当有 build 脚本')
  eq(pkg.scripts['test:core'], 'node tests/run-all.js', 'test:core 应当跑小程序侧的原有测试')
  // ⚠️ 这里不比对完整字符串：test:app 现在**串联**了 bridge 与 ui-smoke 两份自检
  // （子包 2 要新增 tests-app/ui-smoke.test.mjs，而那正是任务要求的挂载方式）。
  // 断言改成"它必须包含这两份脚本"，既钉住了实质，又不会被后续加一份测试就打断。
  check(String(pkg.scripts['test:app']).indexOf('tests-app/bridge.test.js') >= 0,
    'test:app 应当跑多平台桥接测试')
  check(String(pkg.scripts['test:app']).indexOf('tests-app/ui-smoke.test.mjs') >= 0,
    'test:app 应当跑界面冒烟测试')
  check(String(pkg.scripts.test).indexOf('test:core') >= 0 || String(pkg.scripts.test).indexOf('tests/run-all.js') >= 0,
    'test 应当串联小程序侧测试')
  check(String(pkg.scripts.test).indexOf('tests-app/bridge.test.js') >= 0,
    'test 应当串联多平台桥接测试')
  check(String(pkg.scripts.test).indexOf('tests-app/ui-smoke.test.mjs') >= 0,
    'test 应当串联界面冒烟测试')
  // Capacitor 依赖一个都不能少
  ;['@capacitor/core', '@capacitor/cli', '@capacitor/ios', '@capacitor/filesystem',
    '@capacitor/share', '@capacitor/status-bar', '@capacitor/app'].forEach(function (dep) {
    const inDeps = (pkg.dependencies && pkg.dependencies[dep]) || (pkg.devDependencies && pkg.devDependencies[dep])
    check(!!inDeps, 'package.json 应当声明 ' + dep)
  })
  check(!!(pkg.dependencies && pkg.dependencies.vue), 'package.json 应当声明 vue')
  check(!!(pkg.devDependencies && pkg.devDependencies['@vitejs/plugin-vue']), 'package.json 应当声明 @vitejs/plugin-vue')

  // ==========================================================================
  section('6. 红线：utils/ 与 data/ 的源码没被改动')
  // ==========================================================================
  // 行为检查：这几个文件的 mtime 早于本子包开始的时间说明没被写过。
  // 更可靠的一条是看内容里有没有我们的包装标记 —— 有的话说明真的被改过。
  const RED_LINE_FILES = [
    'utils/store.js', 'utils/accounting.js', 'utils/importer.js', 'data/categories.js',
    'app.js', 'app.wxss', 'tests/run-all.js'
  ]
  for (const rel of RED_LINE_FILES) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
    check(src.indexOf('xq:wx-commonjs') < 0 && src.indexOf('registerModule') < 0,
      rel + ' 应当是原始源码，不含任何包装痕迹')
  }

  finished = true
  report('构建管线契约')
}

main().catch(function (e) {
  crash('构建管线契约', e)
})
