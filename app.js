// app.js
// 启动流程：建账本（首次） → 写默认分类（首次） → 读系统主题 → 体检。
//
// 【为什么 onLaunch 里的每一步都要能失败而不崩】
// 启动阶段一旦抛异常，小程序是**白屏**，用户什么都看不到、也退不出去。
// 而这里恰好是最可能出问题的地方：存储里有半截数据、账本来自更高的数据版本、
// 上次导入没写完…… 所以每一段都单独 catch，把问题**记下来给界面展示**，
// 而不是让它变成一片白。这与 validator「永不抛异常」是同一条纪律。

const store = require('./utils/store.js')
const ops = require('./utils/ops.js')
const theme = require('./utils/theme.js')
const sync = require('./utils/sync.js')

// 自动同步的最小间隔。坚果云限流是 600 次/30 分钟，退到后台很频繁
// （切个微信再回来就算一次），不设间隔会把额度烧光。
const AUTO_SYNC_MIN_GAP_MS = 5 * 60 * 1000

App({
  globalData: {
    // 启动时的体检结果，首页和设置页直接读它（避免每页各查一遍）
    integrity: null,
    // 上次没走完的导入（store.pendingImportInfo()）：界面据此提示"要不要回滚"
    pendingImport: null,
    // 启动阶段没做成的事，按人类可读的句子记着
    bootProblems: [],
    // 跨页面的**一次性**跳转意图：统计页点"看这个月的明细"时把月份挂在这里，
    // 明细页 onShow 消费掉就清空。不是持久状态，所以不进 store。
    listJumpMonth: ''
  },

  onLaunch: function () {
    const g = this.globalData

    // ① 建账本。返回 true 表示是首次启动（账本这次才被创建）。
    let firstRun = false
    try {
      firstRun = store.initLedger()
    } catch (e) {
      g.bootProblems.push('账本初始化失败：' + (e && e.message ? e.message : String(e)))
    }

    // ② 首次启动才写默认分类。
    // ⚠️ 时机必须是"账本刚被创建"，不能写成"分类表是空的就补" ——
    // 用户把分类删光是自己的选择，下次启动又被塞回来会很烦。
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
    this.recheck()
  },

  // 回到前台时重读一次系统主题，照顾部分客户端在后台切换时不派发事件的情况。
  onShow: function () {
    try { theme.initSystemTheme() } catch (e) { /* 主题读取失败不阻断页面显示 */ }
  },

  // 退到后台时顺手传一次。
  //
  // 【为什么挂在 onHide 而不是定时器】记账应用没有"实时同步"的需求，
  // 而定时器会一直在后台烧请求额度和电量。用户退到后台 = 这一轮记账结束了，
  // 正是该把数据送出去的时刻。
  //
  // 四个前提全满足才发请求：开着自动同步、配了凭据、真的有未上传的改动、距上次尝试够久。
  // 失败**不弹窗**（用户已经离开了），原因会记进 lastError，下次打开设置页能看到。
  onHide: function () {
    let cfg = null
    let st = null
    try {
      cfg = store.getDavConfig()
      if (cfg.autoSync === false) return
      if (!cfg.user || !cfg.password) return
      const now = Date.now()
      if (now - (Number(cfg.lastAutoTryAt) || 0) < AUTO_SYNC_MIN_GAP_MS) return
      st = sync.status()
      if (st.state !== 'dirty') return
    } catch (e) {
      return    // 后台路径上出任何问题都安静退出，绝不在这里崩
    }

    store.saveDavConfig({ lastAutoTryAt: Date.now() })
    sync.push({}, function (r) {
      // 后台失败只记，不打扰。护栏拦截的原因 push() 内部已经写进 lastError 了。
      if (!r.ok && r.kind !== 'unchanged') {
        store.saveDavConfig({ lastAutoError: r.message || r.kind || '' })
      } else if (r.ok) {
        store.saveDavConfig({ lastAutoError: '' })
      }
    })
  },

  // 重新体检。导入完成、恢复备份、清理墓碑之后都要调一次。
  // 返回 globalData，方便页面 `this.setData(app.recheck())`。
  recheck: function () {
    const g = this.globalData
    try {
      g.integrity = store.checkIntegrity()
    } catch (e) {
      g.integrity = {
        ok: false,
        problems: [{ code: 'check-crash', message: '完整性检查没能跑完：' + (e && e.message ? e.message : String(e)) }],
        stats: { accounts: 0, months: 0, transactions: 0, tombstones: 0, live: 0, revision: 0 }
      }
    }
    try {
      g.pendingImport = store.pendingImportInfo()
    } catch (e) {
      g.pendingImport = null
    }
    return g
  }
})
