/**
 * vite.config.mjs
 * ============================================================================
 * 多平台（Web / iOS / Android）构建配置。
 *
 * 【为什么是 .mjs 而不是 .js】
 * 仓库根是 CommonJS 语境（tests/*.js 用 `require` 写，不能动），所以根
 * package.json 里不能放 `"type": "module"`。Vite 配置文件用 .mjs 后缀，
 * 自己单独走 ESM，两条栈互不干扰。
 *
 * 【为什么 base 是 './'】
 * Capacitor 里页面是从 `capacitor://localhost`（iOS）或 `https://localhost`
 * （Android）加载的，Web 侧也可能被放进子目录。绝对路径 `/assets/...`
 * 在这些场景下会 404 —— 只能用相对路径。
 *
 * 【utils/ 与 data/ 怎么进来】
 * 它们是纯 CommonJS，靠 build/vite-plugin-wx-commonjs.mjs 包进一个极小的
 * CJS 运行时。**为什么不用 vite-plugin-commonjs**：那个插件会把所有 require
 * （含函数体内的）提升成顶层 import，而 utils/accounting.js 刻意在函数体内
 * require validator 来躲开加载期环；提升之后环就被 ESM 静态化了，必然炸。
 * 详见那个插件的文件头。
 * ============================================================================
 */

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'
import wxCommonJsPlugin from './build/vite-plugin-wx-commonjs.mjs'

const repoRoot = fileURLToPath(new URL('.', import.meta.url))

// 用函数式配置：dev 与 build 两套 vue 产物要靠 env.command 区分
export default defineConfig(function (env) {
  // 只有 dev 下才需要保留 vue 的开发期告警；build 走 prod 构建（见下面的 alias）
  const isDev = env.command === 'serve'

  return {
    root: repoRoot,
    base: './',

    plugins: [
      // ⚠️ 必须排在 vue() 之前：utils/ 的包裹要在别的插件看代码之前完成
      wxCommonJsPlugin({ root: repoRoot }),
      vue()
    ],

    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
        // ⚠️ 把 vue 指到 **browser 构建**，不用默认的 esm-bundler 构建。
        //
        // 原因与 utils/ 无关，是构建链路上的一条硬约束：
        // vue 的 esm-bundler 产物里写着 `process.env.NODE_ENV !== "production"`，
        // 而 Vite 的 define 插件一看代码里有 `process.env` 就走 **esbuild**
        // （原生二进制 + 管道）去做文本替换。在不能创建子进程的环境里
        // （受限 CI、MDM 管制的机器、部分嵌入式宿主），这一步直接
        // `[vite:define] spawn EPERM`，整个构建在"已转换 5 个模块"之后停住。
        //
        // browser 构建（vue.runtime.esm-browser*.js）是给 CDN 直接用的：
        // 里面**没有任何 process.env 引用**，开发/生产开关在发布时已经内联好了。
        // 代价只有一条：它不含模板编译器（runtime 版），而我们用 SFC，
        // 模板在构建期就由 @vitejs/plugin-vue 编译过了 —— 完全够用。
        //   · dev  → vue.runtime.esm-browser.js      （保留开发期告警）
        //   · build→ vue.runtime.esm-browser.prod.js （去掉告警，体积最小）
        vue: fileURLToPath(new URL(
          isDev
            ? './node_modules/vue/dist/vue.runtime.esm-browser.js'
            : './node_modules/vue/dist/vue.runtime.esm-browser.prod.js',
          import.meta.url
        ))
      }
    },
  root: repoRoot,
  base: './',

  plugins: [
    // ⚠️ 必须排在 vue() 之前：utils/ 的包裹要在别的插件看代码之前完成
    wxCommonJsPlugin({ root: repoRoot }),
    vue()
  ],

  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // ⚠️ 把 vue 指到 **browser 构建**，不用默认的 esm-bundler 构建。
      //
      // 原因与 utils/ 无关，是构建链路上的一条硬约束：
      // vue 的 esm-bundler 产物里写着 `process.env.NODE_ENV !== "production"`，
      // 而 Vite 的 define 插件一看代码里有 `process.env` 就走 **esbuild**
      // （原生二进制 + 管道）去做文本替换。在不能创建子进程的环境里
      // （受限 CI、MDM 管制的机器、部分嵌入式宿主），这一步直接
      // `[vite:define] spawn EPERM`，整个构建在"已转换 5 个模块"之后停住。
      //
      // browser 构建（vue.runtime.esm-browser*.js）是给 CDN 直接用的：
      // 里面**没有任何 process.env 引用**，`__DEV__` 等开关在发布时已经内联好了。
      // 代价只有一条：它不含模板编译器（runtime 版），而我们用 SFC，
      // 模板在构建期就由 @vitejs/plugin-vue 编译过了 —— 完全够用。
      //   · dev  → vue.runtime.esm-browser.js      （保留开发期告警）
      //   · build→ vue.runtime.esm-browser.prod.js （去掉告警，体积最小）
      vue: fileURLToPath(new URL(
        isDev
          ? './node_modules/vue/dist/vue.runtime.esm-browser.js'
          : './node_modules/vue/dist/vue.runtime.esm-browser.prod.js',
        import.meta.url
      ))
    }
  },

  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Capacitor 的内置 WebView 都是较新的内核（iOS 15+ / Android 7+，
    // 分别是 Safari 15 / Chrome 51+ 的 JS 引擎，且都已支持 ES2020 的全部语法）。
    // 所以 target 定在 **esnext**：不让 Vite 再拿 esbuild 把产物往下转译一遍。
    //
    // ⚠️ 这条不能随手改回 'es2020'。Vite 的 vite:esbuild-transpile 插件
    // 只要看到 target 不是 esnext（或开了 minify）就会去 spawn esbuild
    // 的原生二进制做二次转译；在不能创建子进程的环境里那就是
    // `[vite:esbuild-transpile] spawn EPERM`，而且是在**所有模块都转换完之后**
    // 才炸，前面的输出看起来完全正常，很容易误判成"最后一步的偶发问题"。
    target: 'esnext',
    // minify / cssMinify 同理：两者都会走 esbuild。
    // 产物体积的代价可以接受（引擎本身约 300KB 未压缩），
    // 换来的是构建链路上**不依赖任何原生二进制**。
    minify: false,
    cssMinify: false,
    // Rollup 内置的 commonjs 插件（Vite 默认开启）关掉。
    // 两个理由：
    //   ① 它会把 require 提升成静态 import，正好破坏 utils/accounting.js
    //      刻意维持的"函数体内 require"（见 build/vite-plugin-wx-commonjs.mjs）；
    //   ② 它的 resolveId 会触发 Vite 的 safeRealpathSync（Windows 上会 exec net use）。
    // 我们自己那份包裹插件已经完整覆盖了 utils/ 与 data/ 的 CJS 需求。
    commonjsOptions: { include: [] },
    assetsInlineLimit: 4096,
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        // 固定文件名：Capacitor sync 时不会把旧哈希文件越堆越多
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]'
      }
    }
  },

    server: {
      port: 5173,
      strictPort: false
    },

    // ======================================================================
    // dev 侧的依赖预打包
    // ======================================================================
    // Vite 启动时会"扫描 entry 里用到的裸依赖，再用 esbuild 预打包"。
    // 这一步需要 spawn esbuild 的原生二进制 —— 在不能建子进程的环境里
    // 会报 `Failed to scan for dependencies ... spawn EPERM`（服务其实起来了，
    // 但每个裸依赖请求都会 500，很难一眼看出原因）。
    //
    // 本项目不需要它，有两个理由：
    //   ① 唯一的裸依赖是 `vue`，而它已经被上面的 alias 指到**具体的文件路径**了，
    //      不经过裸模块解析；
    //   ② `utils/` 与 `data/` 是本地 CJS，靠我们自己的包裹插件在 dev 的
    //      transform 阶段处理，本来就不进预打包。
    // 所以直接关掉扫描：dev 启动更快，也不依赖任何原生二进制。
    //
    // ⚠️ 将来若引入新的裸依赖（比如某个 npm 工具库），要么把它加进
    // include 并确认环境能跑 esbuild，要么也用 alias 指到具体文件。
    optimizeDeps: {
      noDiscovery: true,
      include: []
    }
  }
})
