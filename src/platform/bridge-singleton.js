/**
 * src/platform/bridge-singleton.js
 * ============================================================================
 * 桥接层的**唯一安装点**。
 *
 * 【为什么单独一个文件，而不是在 main.js 里装】
 * 顺序纪律：`wx` 必须在我们 import 任何业务模块之前就挂到 globalThis 上。
 * 但 `import './core/engine.js'` 的求值发生在**所有** module 的顶层语句之前，
 * 靠 main.js 里"先写一句 install、再写一句 import"是排不出这个顺序的 ——
 * ESM 会把所有 import 提到最前面先求值。
 *
 * 所以这里利用 ESM 的一条硬保证：**依赖模块先于本模块求值**。
 * 任何需要引擎的模块（main.js / bootstrap.js / 页面）都 import 本文件，
 * 本文件保证"只 import wx-bridge 与自己"，于是它自己的顶层语句
 * 一定跑在别人前面，wx 也就一定先挂上。
 * ============================================================================
 */

import { installWxBridge, getWxBridge, STORAGE_PREFIX } from './wx-bridge.js'

// 已经装过就复用（HMR / 热重载时不会把委托和虚拟 FS 丢掉）
const existing = getWxBridge()

export const wallet = existing || installWxBridge({ storagePrefix: STORAGE_PREFIX })

export default wallet
