/**
 * scripts/build.mjs
 * ============================================================================
 * `npm run build` 与 `npm run dev` 的启动器。
 *
 * 【为什么不能直接 `vite build`】
 * Vite 6 在 **Windows** 上会在第一次解析路径时调用 `optimizeSafeRealPathSync()`，
 * 里面有一段（vite/dist/node/chunks/dep-*.js）：
 *
 *     try { fs.realpathSync.native(path.resolve('./')) }
 *     catch (error) {
 *       if (error.message.includes('EISDIR: illegal operation on a directory')) {
 *         safeRealpathSync = fs.realpathSync     // ← 安全回落，不碰子进程
 *         return
 *       }
 *     }
 *     exec('net use', (error, stdout) => { ... })   // ← 探测网络驱动器
 *
 * 注意它的设计意图：**用"对目录做 realpath 会不会报 EISDIR"来判定平台差异**。
 * 在 Linux/macOS 上对目录调用原生 realpath 会抛 EISDIR，于是走安全回落分支；
 * 在 Windows 上不抛，于是它去 spawn `net use`。
 *
 * 问题在于：不允许创建子进程的环境里（受限 CI 沙箱、MDM 管制的机器、
 * 部分嵌入式宿主），那句 exec 会抛 `EPERM: spawn EPERM`，冒泡成
 * `[vite:resolve] spawn EPERM` —— 报错完全指不到真正原因，看起来像配置写错了。
 *
 * 【本文件的解法：顺着它自己的判据走，而不是去 patch 子进程】
 * 把 `fs.realpathSync.native` 包一层：**当入参是工作目录、且只在那一次探测里**，
 * 如实抛一个 EISDIR 错误。Vite 于是走进它本来就有的安全回落分支
 * （`safeRealpathSync = fs.realpathSync`，普通的同步 realpath，不 spawn 任何东西），
 * 之后的一切路径解析照常。
 *
 * 为什么不是"把 exec 换掉"：vite 的打包产物里 `exec` 是**具名 import**
 * （`import { exec } from 'node:child_process'`），具名导出在模块求值时就被快照了，
 * 事后改 `child_process.exec` 对它无效。而 `fs` 是**默认 import**
 * （`import fs from 'node:fs'` 后 `fs.realpathSync.native(...)`），
 * 属性是每次调用时查表的 —— 所以这一层能被真正拦到。
 *
 * 影响面：只有"对工作目录的那一次探测"。真实文件路径的 realpath 一律照常走原生实现。
 *
 * 【为什么还要走编程 API】
 * CLI 加载配置文件时默认 `configLoader: 'bundle'`，会用 esbuild 打包
 * vite.config.mjs —— esbuild 是原生二进制，需要走管道。这条与本项目的
 * 需求（配置文件是纯 ESM、无 TS/JSX）无关，所以直接 import 配置对象，
 * 交给 `build()` / `createServer()` 的编程 API。
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
process.chdir(repoRoot)

// ============================================================================
// ① 顺着 Vite 自己的判据走：只对"工作目录的那一次探测"抛 EISDIR
// ============================================================================
const nativeRealpath = fs.realpathSync.native
let probeHandled = false

function samePath(a) {
  try {
    return path.resolve(String(a)).toLowerCase() === repoRoot.replace(/[\\/]+$/, '').toLowerCase()
  } catch (e) {
    return false
  }
}

fs.realpathSync.native = function patchedNativeRealpath(p, options) {
  if (!probeHandled && samePath(p)) {
    probeHandled = true
    const err = new Error("EISDIR: illegal operation on a directory, realpath '" + p + "'")
    err.code = 'EISDIR'
    err.errno = -4068
    err.syscall = 'realpath'
    throw err
  }
  return nativeRealpath.call(fs.realpathSync, p, options)
}

// ============================================================================
// ② 编程 API：既支持 build，也支持 dev
// ============================================================================

const args = process.argv.slice(2)
// dev / build / preview 三种模式共用同一套配置与同一套"绕开子进程"的处理。
// preview 用来在**没有 Capacitor** 的情况下验证打包产物（点开 dist 里那一份）。
const mode = (args[0] === 'dev' || args[0] === 'preview') ? args[0] : 'build'

const vite = await import('vite')
const configModule = await import('../vite.config.mjs')

// ⚠️ 配置是**函数式**的（dev 与 build 要用不同的 vue 产物，见 vite.config.mjs），
// 所以这里必须先按 Vite 的约定把它调出来。直接 Object.assign({}, configFn) 会
// 得到一个空对象 —— 那样连 plugins 都会丢，报错却表现为一堆莫名其妙的东西。
const configEnv = {
  command: mode === 'build' ? 'build' : 'serve',
  mode: mode === 'build' ? 'production' : 'development',
  isSsrBuild: false,
  isPreview: mode === 'preview'
}
const rawConfig = typeof configModule.default === 'function'
  ? configModule.default(configEnv)
  : configModule.default

// ⚠️ `configFile: false` 必须给。不传的话 Vite 内部还会再走一次
// resolveConfig → loadConfigFromFile → esbuild 打包配置文件，
// 把我们刚绕开的那一步又做一遍。
const baseConfig = Object.assign({}, rawConfig, {
  configFile: false,
  root: repoRoot,
  mode: configEnv.mode
})

if (mode === 'dev') {
  const server = await vite.createServer(baseConfig)
  await server.listen()
  server.printUrls()
  console.log('')
  console.log('[dev] 小秋记账 · 多平台开发版已启动。')
  console.log('[dev] 首次打开会建账本并写入默认分类，页面上的数字全部来自真实引擎。')
} else if (mode === 'preview') {
  // preview 要求 dist 已经存在；没构建过就直接说清楚，不要给一个空白页
  if (!fs.existsSync(path.join(repoRoot, 'dist', 'index.html'))) {
    console.error('❌ dist/ 里没有产物。先跑 `npm run build`。')
    process.exit(1)
  }
  const server = await vite.preview(baseConfig)
  server.printUrls()
} else {
  console.log('[build] 开始构建（编程 API，不经 CLI）…')
  try {
    await vite.build(baseConfig)
  } catch (e) {
    console.error('')
    console.error('❌ 构建失败：')
    console.error(e && e.stack ? e.stack : String(e))
    process.exit(1)
  }

  // ==========================================================================
  // ③ 核对产物 —— "构建成功"要有证据，不能只靠退出码（空目录也是 0）
  // ==========================================================================
  const distDir = path.join(repoRoot, 'dist')
  const problems = []

  if (!fs.existsSync(path.join(distDir, 'index.html'))) problems.push('缺少 dist/index.html')

  const assetsDir = path.join(distDir, 'assets')
  if (!fs.existsSync(assetsDir)) {
    problems.push('缺少 dist/assets/')
  } else {
    const files = fs.readdirSync(assetsDir)
    if (!files.some(function (f) { return /\.js$/.test(f) })) problems.push('dist/assets/ 里没有 JS 产物')
    if (!files.some(function (f) { return /\.css$/.test(f) })) problems.push('dist/assets/ 里没有 CSS 产物')
  }

  if (problems.length) {
    console.error('')
    console.error('❌ 构建产物核对失败：')
    problems.forEach(function (p) { console.error('   · ' + p) })
    process.exit(1)
  }

  const outFiles = fs.readdirSync(distDir, { recursive: true }).filter(function (f) {
    return !/[/\\]$/.test(String(f))
  })
  const totalBytes = fs.readdirSync(distDir, { recursive: true }).reduce(function (sum, f) {
    const full = path.join(distDir, String(f))
    try {
      const st = fs.statSync(full)
      return sum + (st.isFile() ? st.size : 0)
    } catch (e) {
      return sum
    }
  }, 0)

  console.log('')
  console.log('✅ 构建完成：dist/ 共 ' + outFiles.length + ' 个文件，' + Math.round(totalBytes / 1024) + ' KB')
}
