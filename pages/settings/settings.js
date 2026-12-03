// pages/settings —— 设置
// 主题、分类管理、数据状态、撤销、清理墓碑、云同步（坚果云 WebDAV）、文件中转。
//
// 【这一页的纪律】所有会丢数据的操作都要**先问再做**，而且要把"会丢什么"
// 说清楚（不是笼统的"确定吗"）。冲突、拉取覆盖本机、清理墓碑都属于这一类。

const date = require('../../utils/date.js')
const store = require('../../utils/store.js')
const pagedata = require('../../utils/pagedata.js')
const theme = require('../../utils/theme.js')
const ops = require('../../utils/ops.js')
const sync = require('../../utils/sync.js')
const transfer = require('../../utils/transfer.js')
const webdav = require('../../utils/webdav.js')

// 同步状态 → 界面文案
const STATE_TEXT = {
  clean: '已同步',
  dirty: '有改动未上传',
  'no-credentials': '还没配网盘',
  syncing: '正在同步'
}

Page({
  data: {
    themeClass: '',
    isDark: false,

    themeOptions: [],

    // 分类
    expenseCats: [],
    incomeCats: [],
    newCatName: '',
    newCatKind: 'expense',

    // 数据
    accountCount: 0,
    txCount: 0,
    monthCount: 0,
    revision: 0,
    storageText: '',
    storagePercent: 0,
    tombstoneCount: 0,

    // 完整性
    integrityOk: true,
    integrityProblems: [],

    // 撤销
    undoLabel: '',

    updatedAtText: '',

    // ---- 云同步 ----
    syncState: '',
    syncStateText: '',
    syncDetail: '',
    syncError: '',
    neverSynced: true,
    autoSync: true,
    // 凭据编辑区是否展开（默认折叠 —— 配好之后就不该天天看到密码框）
    editingDav: false,
    davServer: '',
    davUser: '',
    davPassword: '',
    davPath: '',
    showPassword: false,
    // 网络请求进行中：按钮要禁用，否则连点会发一串请求（坚果云限流 600 次/30 分钟）
    busy: false,
    davEnabled: webdav.WEBDAV_ENABLED,

    // 文件中转
    transferName: ''
  },

  onShow: function () {
    theme.apply(this)
    this.refresh()
  },

  refresh: function () {
    const d = pagedata.load({})
    const meta = store.getMeta()
    const usage = store.usage()
    const app = getApp()
    const integrity = (app && app.globalData.integrity) || { ok: true, problems: [], stats: {} }
    const stack = store.getUndoStack()

    const cats = d.categories || []
    const tomb = store.getAllTransactions().filter(function (t) { return t && t.deleted })
    const st = sync.status()
    const dav = store.getDavConfig()

    this.setData({
      // ---- 云同步 ----
      syncState: st.state,
      syncStateText: STATE_TEXT[st.state] || st.state,
      syncDetail: this.buildSyncDetail(st),
      syncError: st.lastError || '',
      neverSynced: st.neverSynced,
      autoSync: st.autoSync,
      // 编辑框里填的是"当前值"，但**密码不回填**：
      // 它的明文没必要每次都渲染到界面上，而且用户看到一屏圆点也没法确认填对没有。
      // 留空 = 不改密码（保存时跳过这个字段）。
      davServer: dav.server,
      davUser: dav.user,
      davPassword: '',
      davPath: dav.path,
      transferName: transfer.previewFileName(),

      themeOptions: theme.THEME_OPTIONS.map(function (o) {
        return { value: o.value, label: o.label, active: o.value === d.settings.theme }
      }),
      expenseCats: cats.filter(function (c) { return c.kind === 'expense' }),
      incomeCats: cats.filter(function (c) { return c.kind === 'income' }),
      accountCount: d.accounts.length,
      txCount: d.txs.length,
      monthCount: (meta.months || []).length,
      revision: meta.revision || 0,
      storageText: usage.sizeKB + ' KB / ' + usage.limitKB + ' KB',
      // 占用百分比给进度条用。取整到 1 位，超了就截到 100
      storagePercent: usage.limitKB ? Math.min(100, Math.round(usage.sizeKB * 1000 / usage.limitKB) / 10) : 0,
      tombstoneCount: tomb.length,
      integrityOk: integrity.ok,
      integrityProblems: (integrity.problems || []).slice(0, 10),
      undoLabel: stack.length ? stack[0].label : '',
      updatedAtText: this.formatTime(meta.updatedAt)
    })
  },

  formatTime: function (iso) {
    if (!iso) return '还没记过账'
    const t = new Date(iso)
    if (!t || isNaN(t.getTime())) return '未知'
    return date.toDateStr(t.getFullYear(), t.getMonth() + 1, t.getDate()) + ' ' +
      (t.getHours() < 10 ? '0' : '') + t.getHours() + ':' +
      (t.getMinutes() < 10 ? '0' : '') + t.getMinutes()
  },

  // ---------- 主题 ----------

  onTheme: function (e) {
    const value = e.currentTarget.dataset.value
    theme.setTheme(value, this)
    this.refresh()
  },

  // ---------- 分类 ----------

  onNewCatName: function (e) {
    this.setData({ newCatName: e.detail.value })
  },

  onNewCatKind: function (e) {
    this.setData({ newCatKind: e.currentTarget.dataset.kind })
  },

  onAddCat: function () {
    const r = ops.addCategory(this.data.newCatName, this.data.newCatKind)
    if (!r.ok) {
      wx.showToast({ title: r.message || '没加上', icon: 'none', duration: 1600 })
      return
    }
    this.setData({ newCatName: '' })
    this.refresh()
    wx.showToast({ title: '加好了', icon: 'none', duration: 1200 })
  },

  onRemoveCat: function (e) {
    const id = e.currentTarget.dataset.id
    const name = e.currentTarget.dataset.name
    const that = this
    wx.showModal({
      title: '删除分类',
      content: '删掉「' + name + '」？已经记过的账不受影响，只是以后选不到了。',
      success: function (res) {
        if (!res.confirm) return
        ops.removeCategory(id)
        that.refresh()
      }
    })
  },

  // ---------- 撤销与清理 ----------

  onUndo: function () {
    const r = ops.undo()
    if (!r.ok) {
      wx.showToast({ title: r.message || '没有可撤销的操作', icon: 'none' })
      return
    }
    getApp().recheck()
    this.refresh()
    wx.showToast({ title: '已撤销', icon: 'none', duration: 1200 })
  },

  onPurgeTombstones: function () {
    const n = this.data.tombstoneCount
    if (!n) return
    const that = this
    wx.showModal({
      title: '清理已删除的记录',
      content: '把 ' + n + ' 笔已删除的账彻底抹掉，腾出存储空间。这一步不可撤销。',
      confirmText: '彻底删除',
      success: function (res) {
        if (!res.confirm) return
        const r = ops.purgeTombstones()
        getApp().recheck()
        that.refresh()
        wx.showModal({
          title: r.ok ? '清理完成' : '没能清理',
          content: r.ok ? ('抹掉了 ' + r.removed + ' 笔') : (r.message || ''),
          showCancel: false
        })
      }
    })
  },

  onRecheck: function () {
    const g = getApp().recheck()
    this.refresh()
    wx.showToast({
      title: g.integrity && g.integrity.ok ? '账本自检通过' : '发现了问题，见下方',
      icon: 'none',
      duration: 1600
    })
  },

  // ---------- 跳转 ----------

  onGoAccounts: function () {
    wx.navigateTo({ url: '/pages/accounts/accounts' })
  },

  onGoImport: function () {
    wx.navigateTo({ url: '/pages/import/import' })
  },

  // ============================================================
  // 云同步
  // ============================================================

  buildSyncDetail: function (st) {
    if (st.state === 'no-credentials') return '填上坚果云账号和应用密码就能备份到云端'
    const parts = []
    if (st.lastSyncAt) parts.push('上次同步 ' + this.formatTime(new Date(st.lastSyncAt).toISOString()))
    else parts.push('还没同步过')
    parts.push('本机第 ' + st.localRevision + ' 版 / 已传第 ' + st.lastSyncedRevision + ' 版')
    return parts.join(' · ')
  },

  onToggleDavEdit: function () {
    this.setData({ editingDav: !this.data.editingDav, showPassword: false })
  },

  onDavField: function (e) {
    const f = e.currentTarget.dataset.field
    if (!f) return
    const patch = {}
    patch[f] = e.detail.value
    this.setData(patch)
  },

  onTogglePassword: function () {
    this.setData({ showPassword: !this.data.showPassword })
  },

  onToggleAutoSync: function () {
    const next = !this.data.autoSync
    store.saveDavConfig({ autoSync: next })
    this.setData({ autoSync: next })
  },

  onSaveDav: function () {
    const d = this.data
    const patch = {
      server: d.davServer,
      user: d.davUser,
      path: d.davPath
    }
    // 密码留空 = 不改（见 refresh 里的说明）
    if (d.davPassword) patch.password = d.davPassword
    const next = store.saveDavConfig(patch)
    this.setData({ davPassword: '', davPath: next.path, editingDav: false })
    this.refresh()
    wx.showToast({
      title: next.user && next.password ? '配置已保存，可以测试连接了' : '已保存（还缺账号或密码）',
      icon: 'none', duration: 1800
    })
  },

  onTestConn: function () {
    if (this.data.busy) return
    const that = this
    this.setData({ busy: true })
    sync.testConnection(store.getDavConfig(), function (r) {
      that.setData({ busy: false })
      that.refresh()
      wx.showModal({
        title: r.ok ? '连接正常' : (r.title || '连不上'),
        content: r.message || '',
        showCancel: false
      })
    })
  },

  onPush: function () {
    if (this.data.busy) return
    const that = this
    this.setData({ busy: true })
    sync.push({ manual: true }, function (r) {
      that.setData({ busy: false })
      that.refresh()
      if (r.ok) {
        const extra = r.conflictPath ? '\n（云端被别处改过的内容已另存为 ' + r.conflictPath + '）' : ''
        wx.showModal({
          title: '已上传',
          content: '第 ' + r.revision + ' 版，' + r.txCount + ' 笔账，' + Math.round(r.bytes / 1024) + ' KB。' + extra,
          showCancel: false
        })
        return
      }
      if (r.kind === 'conflict') return that.askConflict(r)
      wx.showModal({ title: r.title || '没能上传', content: r.message || '', showCancel: false })
    })
  },

  // 冲突：**绝不自动选一个**。把两边的情况摆清楚让用户决定。
  askConflict: function (info) {
    const that = this
    wx.showModal({
      title: '云端和本机都有改动',
      content: '云端是第 ' + info.remoteRevision + ' 版，本机是第 ' + info.localRevision +
        ' 版 —— 说明云端被别处（另一台设备或网页端）改过。\n\n' +
        '用本机覆盖：本机这份传上去，云端那份会**先另存一份副本**，不会丢。\n' +
        '从云端恢复：把云端那份取下来覆盖本机，本机未上传的改动会先另存副本。',
      confirmText: '用本机覆盖',
      cancelText: '从云端恢复',
      success: function (res) {
        if (res.confirm) that.forcePush()
        else if (res.cancel) that.doPull()
      }
    })
  },

  forcePush: function () {
    const that = this
    this.setData({ busy: true })
    sync.push({ manual: true, force: true }, function (r) {
      that.setData({ busy: false })
      that.refresh()
      wx.showModal({
        title: r.ok ? '已用本机覆盖' : '没能上传',
        content: r.ok
          ? ('云端那份已经另存为：' + r.conflictPath + '\n真需要旧版本时去坚果云把这个文件下载回来即可。')
          : (r.message || ''),
        showCancel: false
      })
    })
  },

  onPull: function () {
    if (this.data.busy) return
    const that = this
    const st = sync.status()
    // 说"改过几次"而不是"几笔账"：revision 的差值是一次次提交的次数，
    // 一次导入可能只是一次提交、却包含几百笔。措辞要跟得上事实。
    const warn = st.state === 'dirty'
      ? '\n\n⚠️ 本机从第 ' + st.lastSyncedRevision + ' 版之后又改过（现在是第 ' + st.localRevision +
        ' 版），这些改动还没上传。覆盖前会先把本机这份另存成云端副本，' +
        '但本机上那份会被云端的内容替换掉。'
      : ''
    wx.showModal({
      title: '从云端恢复',
      content: '会用云端的账本整体替换本机现在的数据。' + warn,
      confirmText: '开始恢复',
      success: function (res) {
        if (res.confirm) that.doPull()
      }
    })
  },

  doPull: function () {
    const that = this
    this.setData({ busy: true })
    sync.pull({}, function (r) {
      that.setData({ busy: false })
      getApp().recheck()
      that.refresh()
      if (!r.ok) {
        return wx.showModal({ title: r.title || '没能恢复', content: r.message || '', showCancel: false })
      }
      const s = r.stats || {}
      wx.showModal({
        title: '已从云端恢复',
        content: '第 ' + r.revision + ' 版：' + s.accounts + ' 个账户、' + s.live + ' 笔账。' +
          (r.conflictPath ? '\n本机原来未上传的改动已另存为：' + r.conflictPath : ''),
        showCancel: false
      })
    })
  },

  onClearCredentials: function () {
    const that = this
    wx.showModal({
      title: '清除网盘账号和密码',
      content: '只是把本机存的账号密码删掉（怀疑泄露时用）。云端那份备份不会被删。',
      success: function (res) {
        if (!res.confirm) return
        store.clearDavCredentials()
        that.refresh()
        wx.showToast({ title: '已清除', icon: 'none' })
      }
    })
  },

  // ⚠️ showModal 的 content 是纯文本，不渲染 markdown —— 别在里面写星号加粗。
  onShowCredentialRisk: function () {
    wx.showModal({
      title: '关于密码，得说实话',
      content: '应用密码是明文存在这台手机的本地存储里的（小程序不提供加密存储）。' +
        '传输走 HTTPS，Base64 只是编码，不是加密。\n\n' +
        '所以：\n' +
        '① 专门为这个用途生成一个应用密码，别用登录密码；\n' +
        '② 怀疑泄露就去坚果云「安全设置 → 第三方应用管理」把它删掉，立即失效；\n' +
        '③ 想真正对客户端隐藏凭证，只能自建中转服务 —— 那要自己维护服务器。',
      showCancel: false
    })
  },

  // ============================================================
  // 文件中转
  // ============================================================

  onExport: function () {
    const that = this
    this.setData({ busy: true })
    transfer.exportToChat(function (r) {
      that.setData({ busy: false, transferName: transfer.previewFileName() })
      if (r.cancelled) return
      wx.showModal({
        title: r.ok ? '已导出' : '没能导出',
        content: r.ok
          ? ('发了 ' + Math.round(r.bytes / 1024) + ' KB、' + r.txCount + ' 笔账。\n' +
            '建议发给「文件传输助手」，以后换手机时从这里选文件恢复。')
          : (r.message || ''),
        showCancel: false
      })
    })
  },

  onImport: function () {
    const that = this
    wx.showModal({
      title: '从文件恢复',
      content: '选一个之前导出的备份文件，整体替换本机数据。选错文件不会写任何东西 —— 校验不过就停下。',
      confirmText: '选文件',
      success: function (res) {
        if (!res.confirm) return
        that.setData({ busy: true })
        transfer.importFromChat(function (r) {
          that.setData({ busy: false })
          if (r.cancelled) return
          getApp().recheck()
          that.refresh()
          if (!r.ok) {
            return wx.showModal({
              title: r.kind === 'other-ledger' ? '这是另一个账本' : '没能恢复',
              content: r.message || '', showCancel: false
            })
          }
          const s = r.stats || {}
          wx.showModal({
            title: '恢复完成',
            content: (r.fileName ? r.fileName + '\n' : '') +
              s.accounts + ' 个账户、' + s.live + ' 笔账（第 ' + s.revision + ' 版）。',
            showCancel: false
          })
        })
      }
    })
  }
})
