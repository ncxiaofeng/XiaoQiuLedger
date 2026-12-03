/**
 * src/core/engine.js
 * ============================================================================
 * 核心引擎的统一出口。
 *
 * 【为什么要有这个文件】
 * 业务代码（`utils/**`、`data/**`）是零依赖的纯 CommonJS，页面里则是一堆
 * `require('../../utils/xxx.js')`。搬到 Vite/Vue 之后，页面层不该再关心
 * "哪些模块是 CJS、哪些是 ESM" —— 一律从这里拿。
 *
 * 这里的 import 顺序**不是随便排的**，它承担两件事：
 *   1. 让 Vite 的 CJS 包裹插件把每一个模块都注册进运行时
 *      （没被 import 到的模块在产物里根本不存在）；
 *   2. 保证 ESM 的求值顺序与 Node 的 require 顺序一致 ——
 *      依赖在前、使用者在后。
 *
 * 【为什么显式 import 每个模块，而不是 `import store from 'utils/store.js'` 就完事】
 * 顶层 import 的求值顺序按**出现顺序**保证。engine.js 里逐个写出来，
 * 等于把 Node 那边"require 到谁就先加载谁"的顺序显式化、可审阅。
 * 少写一个的后果是它在产物里缺失，运行时才报"模块没有被注册"
 * （cjs-runtime 的报错文案就是为此写的）。
 *
 * 【⚠️ 不要在这里 import src/platform/wx-bridge.js】
 * 桥接层要在**任何**业务模块求值之前装好（业务模块的顶层代码虽然不直接碰 wx，
 * 但一旦有人在模块顶层读 wx.*，顺序错了就会炸）。这个顺序由 src/main.js
 * 保证：先 installWxBridge()，再 import engine。engine 里再引桥就会破坏那个
 * "先装桥、再加载引擎"的纪律，还会让 tests-app/ 里的 Node 自检被迫拖进 DOM 相关代码。
 * ============================================================================
 */

// ---------- 基础层（零业务依赖，最先求值）----------
import util from '../../utils/util.js'
import money from '../../utils/money.js'
import date from '../../utils/date.js'
import text from '../../utils/text.js'

// ---------- 模型层 ----------
import accounting from '../../utils/accounting.js'
import validator from '../../utils/validator.js'
import stats from '../../utils/stats.js'

// ---------- 存储与派生视图 ----------
import store from '../../utils/store.js'
import ops from '../../utils/ops.js'
import pagedata from '../../utils/pagedata.js'
import txview from '../../utils/txview.js'
import accview from '../../utils/accview.js'

// ---------- 主题 / 同步 / 传输 ----------
import theme from '../../utils/theme.js'
import sync from '../../utils/sync.js'
import webdav from '../../utils/webdav.js'
import transfer from '../../utils/transfer.js'

// ---------- 导入流水线 ----------
// importer 会连带把 importers/wechat、importers/alipay、xlsx、zip、gbk、dedupe
// 全部静态 require 进去；categorizer 再引 data/categories.js。
import importer from '../../utils/importer.js'
import categorizer from '../../utils/categorizer.js'

const engine = {
  util: util,
  money: money,
  date: date,
  text: text,
  accounting: accounting,
  validator: validator,
  stats: stats,
  store: store,
  ops: ops,
  pagedata: pagedata,
  txview: txview,
  accview: accview,
  theme: theme,
  sync: sync,
  webdav: webdav,
  transfer: transfer,
  importer: importer,
  categorizer: categorizer
}

export {
  util,
  money,
  date,
  text,
  accounting,
  validator,
  stats,
  store,
  ops,
  pagedata,
  txview,
  accview,
  theme,
  sync,
  webdav,
  transfer,
  importer,
  categorizer
}

export default engine
