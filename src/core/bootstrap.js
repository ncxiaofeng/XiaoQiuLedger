/**
 * src/core/bootstrap.js
 * ============================================================================
 * 多平台启动引导 —— 与 `app.js` 的 onLaunch **逐条对齐**的启动纪律。
 *
 * 【为什么每一步都要单独 try/catch】
 * 这是从 app.js 原样继承下来的纪律，理由必须一起搬过来：
 * 启动阶段一旦抛异常，小程序是**白屏**，Web/App 里则是"一片空白 + 控制台一个错"，
 * 用户什么都看不到。而这里恰好是最可能出问题的地方：存储里有半截数据、
 * 账本来自更高的数据版本、上次导入没写完……
 * 所以每一步都单独 catch，把问题**记进 bootProblems 给界面展示**，
 * 而不是让它变成一片白。这和 validator「永不抛异常」是同一条纪律。
 *
 * 启动顺序（与 app.js 一致，不可随意调换）：
 *   ① store.initLedger()      建账本，返回 true 表示首次启动
 *   ② ops.seedDefaultCategories()   仅在**首次启动**时写默认分类
 *   ③ theme.initSystemTheme()       读系统主题（失败回落浅色）
 *   ④ recheck()                     跑完整性体检 + 读 pendingImport
 *
 * 【② 的时机不能改成"分类表是空的就补"】
 * 理由见 app.js 的原注释：用户把分类删光是自己的选择，下次启动又被塞回来会很烦。
 * 这里照抄那个纪律，不"优化"它。
 *
 * 【退后台自动同步】
 * 小程序挂 `App.onHide`；Web/App 里对应的是 `visibilitychange`（WebView 里
 * 退到后台、切标签页、锁屏都会触发）+ Capacitor 的 `appStateChange`（原生更可靠）。
 * 两条都挂上、内部共享同一个 5 分钟节流阀，是因为：
 *   · 坚果云限流 600 次 / 30 分钟，退后台很频繁（切个应用再回来就算一次），
 *     不设间隔会把额度烧光；
 *   · 两个事件可能先后各触发一次，节流阀保证它们合并成一次尝试。
 * ============================================================================
 */

import engine from './engine.js'

const { store, ops, theme, sync } = engine

// 自动同步的最小间隔。与 app.js 的 AUTO_SYNC_MIN_GAP_MS 完全一致（5 分钟）。
export const AUTO_SYNC_MIN_GAP_MS = 5 * 60 * 1000

/**
 * 应用实例的形状与小程序 `App()` 拿到的那个一致：
 * `getApp().globalData.integrity / .bootProblems / .pendingImport / .listJumpMonth`
 * 外加 `recheck()`。页面的写法（`const app = getApp(); app.recheck()`）因此可以整段搬过来。
 */
export function createApp() {
  return {
    globalData: {
      // 启动时的体检结果，首页和设置页直接读它（避免每页各查一遍）
      integrity: null,
      // 上次没走完的导入（store.pendingImportInfo()）：界面据此提示"要不要回滚"
      pendingImport: null,
      // 启动阶段没做成的事，按人类可读的句子记着
      bootProblems: [],
      // 跨页面的一次性跳转意图：统计页点"看这个月的明细"时把月份挂在这里，
      // 明细页 onShow 消费掉就清空。不是持久状态，所以不进 store。
      listJumpMonth: '',
      // 多平台侧新增：当前平台（web / ios / android），给页面做微调用
      platform: '',
      // 启动耗时（毫秒），调试和"启动是不是变慢了"的回归检查用
      bootMs: 0
    },

    /** 重新体检。导入完成、恢复备份、清理墓碑之后都要调一次。 */
    recheck: function () {
      const g = this.globalData
      try {
        g.integrity = store.checkIntegrity()
      } catch (e) {
        g.integrity = {
          ok: false,
          problems: [{
            code: 'check-crash',
            message: '完整性检查没能跑完：' + (e && e.message ? e.message : String(e))
          }],
          stats: { accounts: 0, months: 0, transactions: 0, tombstones: 0, live: 0, revision: 0 }
        }
      }
      try {
        g.pendingImport = store.pendingImportInfo()
      } catch (e) {
        g.pendingImport = null
      }
      return g
    },

    /** 与 app.js 的 onShow 对齐：回到前台重读一次系统主题 */
    onShow: function () {
      try { theme.initSystemTheme() } catch (e) { /* 主题读取失败不阻断页面显示 */ }
      return this.globalData
    }
  }
}

/**
 * 启动。
 *
 * @param {object} [options]
 * @param {object} [options.bridge]  wx-bridge 的返回值；有它就把 app 挂到 `getApp()` 上
 * @param {boolean} [options.autoSyncOnHide] 是否挂退后台自动同步（默认 true；
 *        自检里关掉，避免整点往外发请求）
 * @param {object} [options.platform]  Capacitor 平台信息
 * @returns {{ app, bootProblems, firstRun, integrity, bootMs }}
 */
export function bootstrap(options) {
  const o = options || {}
  const startedAt = (typeof Date.now === 'function') ? Date.now() : 0
  const app = createApp()
  const g = app.globalData
  g.platform = o.platform ? String(o.platform) : ''

  // ① 建账本。返回 true 表示是首次启动（账本这次才被创建）。
  let firstRun = false
  try {
    firstRun = store.initLedger()
  } catch (e) {
    g.bootProblems.push('账本初始化失败：' + (e && e.message ? e.message : String(e)))
  }

  // ② 首次启动才写默认分类（时机理由见文件头）。
  if (firstRun) {
    try {
      const r = ops.seedDefaultCategories()
      if (r && !r.ok) g.bootProblems.push(r.message || '默认分类没写入')
    } catch (e) {
      g.bootProblems.push('默认分类写入失败：' + (e && e.message ? e.message : String(e)))
    }
  }

  // ③ 系统主题（'auto' 时要读它）。失败会回落到浅色，不影响使用。
  try {
    theme.initSystemTheme()
  } catch (e) { /* theme.js 内部已回落，不打扰用户 */ }

  // ④ 体检。这是启动时唯一"重"的动作 —— 它要遍历全部交易。
  app.recheck()

  // 把 app 挂到桥接层的 getApp() 上（页面的 `getApp()` 从此拿到真实例）
  if (o.bridge && typeof o.bridge.attachApp === 'function') {
    o.bridge.attachApp(app)
  }

  if (o.autoSyncOnHide !== false) {
    try {
      attachAutoSync()
    } catch (e) {
      g.bootProblems.push('自动同步没能挂上：' + (e && e.message ? e.message : String(e)))
    }
  }

  g.bootMs = startedAt ? (Date.now() - startedAt) : 0

  return {
    app: app,
    bootProblems: g.bootProblems,
    firstRun: firstRun,
    integrity: g.integrity,
    pendingImport: g.pendingImport,
    bootMs: g.bootMs
  }
}

// ============================================================================
// 退后台自动同步
// ============================================================================

let autoSyncAttached = false
let lastDetachedAt = 0

/**
 * 与 app.js 的 onHide 同一套判断：四个前提全满足才发请求。
 *   ① 开着自动同步  ② 配了凭据  ③ 真的有未上传的改动  ④ 距上次尝试够久
 *
 * 失败**不弹窗**（用户已经离开了），原因记进 lastAutoError，下次打开设置页能看到。
 * 后台路径上出任何问题都安静退出，绝不在这里崩。
 */
export function tryAutoSync(now) {
  const at = Number(now) || Date.now()
  let cfg = null
  try {
    cfg = store.getDavConfig()
    if (cfg.autoSync === false) return { skipped: 'auto-off' }
    if (!cfg.user || !cfg.password) return { skipped: 'no-credentials' }
    if (at - (Number(cfg.lastAutoTryAt) || 0) < AUTO_SYNC_MIN_GAP_MS) return { skipped: 'too-soon' }
    const st = sync.status()
    if (st.state !== 'dirty') return { skipped: 'clean' }
  } catch (e) {
    return { skipped: 'error' }
  }

  lastDetachedAt = at
  try {
    store.saveDavConfig({ lastAutoTryAt: at })
    sync.push({}, function (r) {
      try {
        if (!r.ok && r.kind !== 'unchanged') {
          store.saveDavConfig({ lastAutoError: r.message || r.kind || '' })
        } else if (r.ok) {
          store.saveDavConfig({ lastAutoError: '' })
        }
      } catch (e) { /* 后台路径不抛出 */ }
    })
    return { started: true }
  } catch (e) {
    return { skipped: 'error' }
  }
}

/**
 * 挂上退后台触发。可重复调用（只挂一次）。
 * 返回一个 dispose 函数，自检和热更新时用来摘掉监听。
 */
export function attachAutoSync() {
  if (autoSyncAttached) return function () {}
  autoSyncAttached = true

  const disposers = []

  // ---- Web / WebView：切标签页、锁屏、退到后台都会触发 ----
  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    const onVisibility = function () {
      // hidden = 离开；这里只在**离开**时同步一次。
      // 回来时不补同步 —— 用户已经回来了，让他自己看到最新状态更重要。
      if (document.visibilityState === 'hidden') tryAutoSync()
    }
    document.addEventListener('visibilitychange', onVisibility)
    disposers.push(function () { document.removeEventListener('visibilitychange', onVisibility) })
  }

  // ---- 原生：Capacitor App 的 appStateChange 更可靠（iOS 上偶发不派发 visibilitychange）----
  // 动态 import：Web 端不加载原生插件；失败只影响自动同步，不影响别的一切。
  Promise.resolve()
    .then(function () { return import('@capacitor/app') })
    .then(function (mod) {
      const App = mod.App
      if (!App || typeof App.addListener !== 'function') return
      const handle = App.addListener('appStateChange', function (state) {
        if (state && state.isActive === false) tryAutoSync()
      })
      disposers.push(function () {
        try { Promise.resolve(handle).then(function (h) { if (h && h.remove) h.remove() }) } catch (e) { /* 忽略 */ }
      })
    })
    .catch(function () {
      // Web 上 @capacitor/app 会退化成 no-op；这里静默即可
    })

  return function dispose() {
    autoSyncAttached = false
    disposers.forEach(function (fn) { try { fn() } catch (e) { /* 忽略 */ } })
  }
}

export default { bootstrap, createApp, attachAutoSync, tryAutoSync, AUTO_SYNC_MIN_GAP_MS }
