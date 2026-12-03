<script setup>
/**
 * src/views/SettingsView.vue —— 设置（对应 pages/settings）
 * 主题、分类管理、数据状态、撤销、清理墓碑、云同步（坚果云 WebDAV）、文件中转。
 *
 * 【这一页的纪律】所有会丢数据的操作都要**先问再做**，
 * 而且要把"会丢什么"说清楚（不是笼统的"确定吗"）。
 * 冲突、拉取覆盖本机、清理墓碑都属于这一类。
 *
 * 【文件中转的文案要适配多平台】
 * 小程序里是"导出备份到微信"（shareFileMessage → 聊天）。
 * Web/iOS/Android 上那条路变成了**系统分享面板**（iOS 的「拷贝到 / 存储到文件 / 发到微信」），
 * Web 上退化成浏览器下载。所以这一块的文案写成"系统文件 / 分享面板"，
 * 不再说"发进微信聊天" —— 否则 iOS 用户会去找一个不存在的入口。
 */
import { ref, computed, onMounted } from 'vue'
import { wallet } from '../platform/bridge-singleton.js'
import engine from '../core/engine.js'
import { applyTheme, setTheme, themeState, themeOptions } from '../ui/theme-store.js'
import { showModal, showToast } from '../ui/dialogs.js'

const { date, store, pagedata, ops, sync, transfer, webdav } = engine

// 同步状态 → 界面文案
const STATE_TEXT = {
  clean: '已同步',
  dirty: '有改动未上传',
  syncing: '正在同步',
  'no-credentials': '还没配网盘'
}

const expenseCats = ref([])
const incomeCats = ref([])
const newCatName = ref('')
const newCatKind = ref('expense')

const accountCount = ref(0)
const txCount = ref(0)
const monthCount = ref(0)
const revision = ref(0)
const storageText = ref('')
const storagePercent = ref(0)
const tombstoneCount = ref(0)

const integrityOk = ref(true)
const integrityProblems = ref([])

const undoLabel = ref('')
const updatedAtText = ref('')

// ---- 云同步 ----
const syncState = ref('')
const syncStateText = ref('')
const syncDetail = ref('')
const syncError = ref('')
const neverSynced = ref(true)
const autoSync = ref(true)
// 凭据编辑区是否展开（默认折叠 —— 配好之后就不该天天看到密码框）
const editingDav = ref(false)
const davServer = ref('')
const davUser = ref('')
const davPassword = ref('')
const davPath = ref('')
const showPassword = ref(false)
// 网络请求进行中：按钮要禁用，否则连点会发一串请求（坚果云限流 600 次/30 分钟）
const busy = ref(false)
const davEnabled = ref(webdav.WEBDAV_ENABLED)

// 文件中转
const transferName = ref('')

// 密码能不能用"浏览器密码框"来渲染：原生 WebView 里 type=password 会触发
// 系统的自动填充提示，对"应用密码"这种一次性凭据反而添乱，所以给一个显隐开关。
const passwordType = computed(function () {
  return showPassword.value ? 'text' : 'password'
})

function formatTime(iso) {
  if (!iso) return '还没记过账'
  const t = new Date(iso)
  if (!t || isNaN(t.getTime())) return '未知'
  return date.toDateStr(t.getFullYear(), t.getMonth() + 1, t.getDate()) + ' ' +
    (t.getHours() < 10 ? '0' : '') + t.getHours() + ':' +
    (t.getMinutes() < 10 ? '0' : '') + t.getMinutes()
}

function buildSyncDetail(st) {
  if (st.state === 'no-credentials') return '填上坚果云账号和应用密码就能备份到云端'
  const parts = []
  if (st.lastSyncAt) parts.push('上次同步 ' + formatTime(new Date(st.lastSyncAt).toISOString()))
  else parts.push('还没同步过')
  parts.push('本机第 ' + st.localRevision + ' 版 / 已传第 ' + st.lastSyncedRevision + ' 版')
  return parts.join(' · ')
}

function refresh() {
  applyTheme()
  const d = pagedata.load({})
  const meta = store.getMeta()
  const usage = store.usage()
  const app = wallet.getApp()
  const integrity = (app && app.globalData.integrity) || { ok: true, problems: [], stats: {} }
  const stack = store.getUndoStack()

  const cats = d.categories || []
  const tomb = store.getAllTransactions().filter(function (t) { return t && t.deleted })
  const st = sync.status()
  const dav = store.getDavConfig()

  syncState.value = st.state
  syncStateText.value = STATE_TEXT[st.state] || st.state
  syncDetail.value = buildSyncDetail(st)
  syncError.value = st.lastError || ''
  neverSynced.value = st.neverSynced
  autoSync.value = st.autoSync
  // 编辑框里填的是"当前值"，但**密码不回填**：
  // 它的明文没必要每次都渲染到界面上，而且用户看到一屏圆点也没法确认填对没有。
  // 留空 = 不改密码（保存时跳过这个字段）。
  davServer.value = dav.server
  davUser.value = dav.user
  davPassword.value = ''
  davPath.value = dav.path
  transferName.value = transfer.previewFileName()

  expenseCats.value = cats.filter(function (c) { return c.kind === 'expense' })
  incomeCats.value = cats.filter(function (c) { return c.kind === 'income' })
  accountCount.value = d.accounts.length
  txCount.value = d.txs.length
  monthCount.value = (meta.months || []).length
  revision.value = meta.revision || 0
  storageText.value = usage.sizeKB + ' KB / ' + usage.limitKB + ' KB'
  // 占用百分比给进度条用。取整到 1 位，超了就截到 100
  storagePercent.value = usage.limitKB
    ? Math.min(100, Math.round(usage.sizeKB * 1000 / usage.limitKB) / 10)
    : 0
  tombstoneCount.value = tomb.length
  integrityOk.value = integrity.ok
  integrityProblems.value = (integrity.problems || []).slice(0, 10)
  undoLabel.value = stack.length ? stack[0].label : ''
  updatedAtText.value = formatTime(meta.updatedAt)
}

// ---------- 主题 ----------

function onTheme(value) {
  setTheme(value)
  refresh()
}

// ---------- 分类 ----------

function onAddCat() {
  const r = ops.addCategory(newCatName.value, newCatKind.value)
  if (!r.ok) {
    showToast({ title: r.message || '没加上', duration: 1600 })
    return
  }
  newCatName.value = ''
  refresh()
  showToast({ title: '加好了', duration: 1200 })
}

function onRemoveCat(cat) {
  showModal({
    title: '删除分类',
    content: '删掉「' + cat.name + '」？已经记过的账不受影响，只是以后选不到了。',
    success: function (res) {
      if (!res.confirm) return
      ops.removeCategory(cat.id)
      refresh()
    }
  })
}

// ---------- 撤销与清理 ----------

function onUndo() {
  const r = ops.undo()
  if (!r.ok) {
    showToast({ title: r.message || '没有可撤销的操作' })
    return
  }
  wallet.getApp().recheck()
  refresh()
  showToast({ title: '已撤销', duration: 1200 })
}

function onPurgeTombstones() {
  const n = tombstoneCount.value
  if (!n) return
  showModal({
    title: '清理已删除的记录',
    content: '把 ' + n + ' 笔已删除的账彻底抹掉，腾出存储空间。这一步不可撤销。',
    confirmText: '彻底删除',
    success: function (res) {
      if (!res.confirm) return
      const r = ops.purgeTombstones()
      wallet.getApp().recheck()
      refresh()
      showModal({
        title: r.ok ? '清理完成' : '没能清理',
        content: r.ok ? ('抹掉了 ' + r.removed + ' 笔') : (r.message || ''),
        showCancel: false
      })
    }
  })
}

function onRecheck() {
  const g = wallet.getApp().recheck()
  refresh()
  showToast({
    title: g.integrity && g.integrity.ok ? '账本自检通过' : '发现了问题，见下方',
    duration: 1600
  })
}

// ---------- 跳转 ----------

function onGoAccounts() {
  wallet.wx.navigateTo({ url: '/pages/accounts/accounts' })
}

function onGoImport() {
  wallet.wx.navigateTo({ url: '/pages/import/import' })
}

// ============================================================
// 云同步
// ============================================================

function onToggleDavEdit() {
  editingDav.value = !editingDav.value
  showPassword.value = false
}

function onTogglePassword() {
  showPassword.value = !showPassword.value
}

function onToggleAutoSync() {
  const next = !autoSync.value
  store.saveDavConfig({ autoSync: next })
  autoSync.value = next
  refresh()
}

function onSaveDav() {
  const patch = {
    server: davServer.value,
    user: davUser.value,
    path: davPath.value
  }
  // 密码留空 = 不改（见 refresh 里的说明）
  if (davPassword.value) patch.password = davPassword.value
  const next = store.saveDavConfig(patch)
  davPassword.value = ''
  davPath.value = next.path
  editingDav.value = false
  refresh()
  showToast({
    title: next.user && next.password ? '配置已保存，可以测试连接了' : '已保存（还缺账号或密码）',
    duration: 1800
  })
}

function onTestConn() {
  if (busy.value) return
  busy.value = true
  sync.testConnection(store.getDavConfig(), function (r) {
    busy.value = false
    refresh()
    showModal({
      title: r.ok ? '连接正常' : (r.title || '连不上'),
      content: r.message || '',
      showCancel: false
    })
  })
}

function onPush() {
  if (busy.value) return
  busy.value = true
  sync.push({ manual: true }, function (r) {
    busy.value = false
    refresh()
    if (r.ok) {
      const extra = r.conflictPath
        ? '\n（云端被别处改过的内容已另存为 ' + r.conflictPath + '）'
        : ''
      showModal({
        title: '已上传',
        content: '第 ' + r.revision + ' 版，' + r.txCount + ' 笔账，' +
          Math.round(r.bytes / 1024) + ' KB。' + extra,
        showCancel: false
      })
      return
    }
    if (r.kind === 'conflict') { askConflict(r); return }
    showModal({ title: r.title || '没能上传', content: r.message || '', showCancel: false })
  })
}

/**
 * 冲突：**绝不自动选一个**。把两边的情况摆清楚让用户决定。
 * 提交范围见任务要求："冲突双选先存副本再覆盖" ——
 * "用本机覆盖"走 sync.push({ force: true })，它内部**先**把云端那份存成副本
 * （saveConflictCopy）再 PUT；反过来就是静默覆盖。
 */
function askConflict(info) {
  showModal({
    title: '云端和本机都有改动',
    content: '云端是第 ' + info.remoteRevision + ' 版，本机是第 ' + info.localRevision +
      ' 版 —— 说明云端被别处（另一台设备或网页端）改过。\n\n' +
      '用本机覆盖：本机这份传上去，云端那份会**先另存一份副本**，不会丢。\n' +
      '从云端恢复：把云端那份取下来覆盖本机，本机未上传的改动会先另存副本。',
    confirmText: '用本机覆盖',
    cancelText: '从云端恢复',
    success: function (res) {
      if (res.confirm) forcePush()
      else if (res.cancel) doPull()
    }
  })
}

function forcePush() {
  busy.value = true
  sync.push({ manual: true, force: true }, function (r) {
    busy.value = false
    refresh()
    showModal({
      title: r.ok ? '已用本机覆盖' : '没能上传',
      content: r.ok
        ? ('云端那份已经另存为：' + r.conflictPath + '\n真需要旧版本时去坚果云把这个文件下载回来即可。')
        : (r.message || ''),
      showCancel: false
    })
  })
}

function onPull() {
  if (busy.value) return
  const st = sync.status()
  // 说"改过几次"而不是"几笔账"：revision 的差值是一次次提交的次数，
  // 一次导入可能只是一次提交、却包含几百笔。措辞要跟得上事实。
  const warn = st.state === 'dirty'
    ? '\n\n⚠️ 本机从第 ' + st.lastSyncedRevision + ' 版之后又改过（现在是第 ' +
      st.localRevision + ' 版），这些改动还没上传。覆盖前会先把本机这份另存成云端副本，' +
      '但本机上那份会被云端的内容替换掉。'
    : ''
  showModal({
    title: '从云端恢复',
    content: '会用云端的账本整体替换本机现在的数据。' + warn,
    confirmText: '开始恢复',
    success: function (res) {
      if (res.confirm) doPull()
    }
  })
}

function doPull() {
  busy.value = true
  sync.pull({}, function (r) {
    busy.value = false
    wallet.getApp().recheck()
    refresh()
    if (!r.ok) {
      showModal({ title: r.title || '没能恢复', content: r.message || '', showCancel: false })
      return
    }
    const s = r.stats || {}
    showModal({
      title: '已从云端恢复',
      content: '第 ' + r.revision + ' 版：' + s.accounts + ' 个账户、' + s.live + ' 笔账。' +
        (r.conflictPath ? '\n本机原来未上传的改动已另存为：' + r.conflictPath : ''),
      showCancel: false
    })
  })
}

function onClearCredentials() {
  showModal({
    title: '清除网盘账号和密码',
    content: '只是把本机存的账号密码删掉（怀疑泄露时用）。云端那份备份不会被删。',
    success: function (res) {
      if (!res.confirm) return
      store.clearDavCredentials()
      refresh()
      showToast({ title: '已清除' })
    }
  })
}

// ⚠️ 弹层里是**纯文本**，不渲染 markdown —— 别在里面写星号加粗。
function onShowCredentialRisk() {
  showModal({
    title: '关于密码，得说实话',
    content: '应用密码是明文存在这台设备的本地存储里的（Web 技术与原生 WebView 都没有现成的加密存储）。' +
      '传输走 HTTPS，Base64 只是编码，不是加密。\n\n' +
      '所以：\n' +
      '① 专门为这个用途生成一个应用密码，别用登录密码；\n' +
      '② 怀疑泄露就去坚果云「安全设置 → 第三方应用管理」把它删掉，立即失效；\n' +
      '③ 想真正对客户端隐藏凭证，只能自建中转服务 —— 那要自己维护服务器。',
    showCancel: false
  })
}

// ============================================================
// 文件中转
// ============================================================

function onExport() {
  busy.value = true
  transfer.exportToChat(function (r) {
    busy.value = false
    transferName.value = transfer.previewFileName()
    if (r.cancelled) return
    showModal({
      title: r.ok ? '已导出' : '没能导出',
      content: r.ok
        ? ('导出了 ' + Math.round(r.bytes / 1024) + ' KB、' + r.txCount + ' 笔账。\n' +
          '文件已经交给系统的分享面板 —— 存到「文件」、发给自己、或者放进网盘都行，' +
          '以后换设备时用下面的「从备份文件恢复」选它。')
        : (r.message || ''),
      showCancel: false
    })
  })
}

function onImport() {
  showModal({
    title: '从文件恢复',
    content: '选一个之前导出的备份文件，整体替换本机数据。选错文件不会写任何东西 —— 校验不过就停下。',
    confirmText: '选文件',
    success: function (res) {
      if (!res.confirm) return
      busy.value = true
      transfer.importFromChat(function (r) {
        busy.value = false
        if (r.cancelled) return
        wallet.getApp().recheck()
        refresh()
        if (!r.ok) {
          showModal({
            title: r.kind === 'other-ledger' ? '这是另一个账本' : '没能恢复',
            content: r.message || '',
            showCancel: false
          })
          return
        }
        const s = r.stats || {}
        showModal({
          title: '恢复完成',
          content: (r.fileName ? r.fileName + '\n' : '') +
            s.accounts + ' 个账户、' + s.live + ' 笔账（第 ' + s.revision + ' 版）。',
          showCancel: false
        })
      })
    }
  })
}

onMounted(function () {
  refresh()
  try { wallet.wx.onThemeChange(function () { applyTheme() }) } catch (e) { /* 拿不到主题不影响使用 */ }
})

defineExpose({ refresh })
</script>

<template>
  <div class="page">

    <!-- ========== 外观 ========== -->
    <div class="card">
      <div class="card-title">外观</div>
      <div class="options">
        <button
          v-for="o in themeOptions"
          :key="o.value"
          type="button"
          class="option"
          :class="{ 'option-active': o.active }"
          @click="onTheme(o.value)"
        >{{ o.label }}</button>
      </div>
      <div class="tiny mt">
        现在生效的是{{ themeState.isDark ? '深色' : '浅色' }}
        （系统当前{{ themeState.systemTheme === 'dark' ? '深色' : '浅色' }}）。
        「跟随系统」时改变系统外观会即时跟着变。
      </div>
    </div>

    <!-- ========== 分类 ========== -->
    <div class="card">
      <div class="card-title">分类</div>

      <div class="slot-label tiny">支出</div>
      <div class="options">
        <div v-for="c in expenseCats" :key="c.id" class="tag tag-has-close">
          <span>{{ c.name }}</span>
          <button type="button" class="cat-del" aria-label="删除分类" @click="onRemoveCat(c)">✕</button>
        </div>
        <div v-if="!expenseCats.length" class="tiny">还没有支出分类</div>
      </div>

      <div class="slot-label tiny mt">收入</div>
      <div class="options">
        <div v-for="c in incomeCats" :key="c.id" class="tag tag-has-close">
          <span>{{ c.name }}</span>
          <button type="button" class="cat-del" aria-label="删除分类" @click="onRemoveCat(c)">✕</button>
        </div>
        <div v-if="!incomeCats.length" class="tiny">还没有收入分类</div>
      </div>

      <div class="divider"></div>

      <div class="add-cat">
        <input
          v-model="newCatName"
          class="field-input add-cat-input"
          type="text"
          placeholder="新分类名，最多 12 个字"
          @keydown.enter.prevent="onAddCat"
        />
        <div class="options add-cat-kind">
          <button
            type="button"
            class="option"
            :class="{ 'option-active': newCatKind === 'expense' }"
            @click="newCatKind = 'expense'"
          >支出</button>
          <button
            type="button"
            class="option"
            :class="{ 'option-active': newCatKind === 'income' }"
            @click="newCatKind = 'income'"
          >收入</button>
        </div>
        <button type="button" class="btn btn-ghost btn-block add-cat-btn" @click="onAddCat">加这个分类</button>
      </div>
    </div>

    <!-- ========== 账本状态 ========== -->
    <div class="card">
      <div class="card-title">账本</div>
      <div class="row"><span class="row-label">账户</span><span class="row-value">{{ accountCount }} 个</span></div>
      <div class="divider"></div>
      <div class="row"><span class="row-label">交易</span><span class="row-value">{{ txCount }} 笔</span></div>
      <div class="divider"></div>
      <div class="row"><span class="row-label">有记录的月份</span><span class="row-value">{{ monthCount }} 个</span></div>
      <div class="divider"></div>
      <div class="row"><span class="row-label">版本号</span><span class="row-value">{{ revision }}</span></div>
      <div class="divider"></div>
      <div class="row"><span class="row-label">最后改动</span><span class="row-value small">{{ updatedAtText }}</span></div>
      <div class="divider"></div>
      <div class="row">
        <span class="row-label">存储占用</span>
        <span class="row-value small">{{ storageText }}</span>
      </div>
      <div class="track"><div class="track-fill" :style="{ width: storagePercent + '%' }"></div></div>
    </div>

    <!-- ========== 完整性 ========== -->
    <div class="card">
      <div class="card-title">账本自检</div>
      <div v-if="integrityOk" class="tiny">通过。月分片、账户引用、金额一致性都没发现问题。</div>
      <template v-else>
        <div class="problem-title">发现 {{ integrityProblems.length }} 个问题（最多显示前 10 条）：</div>
        <div v-for="(p, i) in integrityProblems" :key="i" class="problem-item tiny">{{ p.message }}</div>
      </template>
      <button type="button" class="btn btn-ghost btn-block mt" @click="onRecheck">重新检查</button>
    </div>

    <!-- ========== 撤销与清理 ========== -->
    <div class="card">
      <div class="card-title">操作</div>
      <div class="row">
        <span class="row-label">上一步</span>
        <span class="row-value small">{{ undoLabel || '没有可撤销的操作' }}</span>
      </div>
      <button type="button" class="btn btn-ghost btn-block mt" @click="onUndo">撤销上一步</button>
      <button type="button" class="btn btn-danger btn-block mt" @click="onPurgeTombstones">
        清理已删除的记录{{ tombstoneCount ? '（' + tombstoneCount + ' 笔）' : '' }}
      </button>
      <div class="tiny mt">清理会把已删除的账彻底抹掉、腾出空间，这一步不可撤销。</div>
    </div>

    <!-- ========== 其他 ========== -->
    <div class="card">
      <div class="card-title">其他</div>
      <div class="row tappable" @click="onGoAccounts">
        <span class="row-label">账户管理</span>
        <span class="row-value small">›</span>
      </div>
      <div class="divider"></div>
      <div class="row tappable" @click="onGoImport">
        <span class="row-label">账单导入</span>
        <span class="row-value small">›</span>
      </div>
    </div>

    <!-- ========== 云同步 ========== -->
    <div v-if="davEnabled" class="card">
      <div class="card-title">云同步</div>

      <div class="row">
        <span class="row-label">状态</span>
        <span
          class="row-value"
          :class="syncState === 'dirty' ? 'amt-out' : (syncState === 'clean' ? 'amt-in' : '')"
        >{{ syncStateText }}</span>
      </div>
      <div class="tiny">{{ syncDetail }}</div>
      <div v-if="syncError" class="sync-error">{{ syncError }}</div>

      <div class="sync-actions">
        <button
          type="button"
          class="btn"
          :class="busy ? 'btn-disabled' : 'btn-ghost'"
          :disabled="busy"
          @click="onPush"
        >立即上传</button>
        <button
          type="button"
          class="btn"
          :class="busy ? 'btn-disabled' : 'btn-ghost'"
          :disabled="busy"
          @click="onPull"
        >从云端恢复</button>
      </div>
      <div class="sync-actions">
        <button
          type="button"
          class="btn"
          :class="busy ? 'btn-disabled' : 'btn-ghost'"
          :disabled="busy"
          @click="onTestConn"
        >测试连接</button>
        <button type="button" class="btn btn-ghost" @click="onToggleDavEdit">
          {{ editingDav ? '收起设置' : '网盘设置' }}
        </button>
      </div>

      <div class="row tappable" @click="onToggleAutoSync">
        <span class="row-label">自动同步</span>
        <span class="row-value small">{{ autoSync ? '开（退到后台时传一次）' : '关' }}</span>
      </div>

      <!-- ---- 凭据编辑（默认折叠） ---- -->
      <template v-if="editingDav">
        <div class="divider"></div>

        <div class="field">
          <span class="field-label">服务器</span>
          <input v-model="davServer" class="field-input dav-input" type="url" />
        </div>
        <div class="field">
          <span class="field-label">账号</span>
          <input v-model="davUser" class="field-input dav-input" type="text" placeholder="坚果云登录邮箱" />
        </div>
        <div class="field">
          <span class="field-label">应用密码</span>
          <input
            v-model="davPassword"
            class="field-input dav-input"
            :type="passwordType"
            placeholder="留空 = 不修改"
            autocomplete="off"
          />
          <button type="button" class="dav-eye" @click="onTogglePassword">
            {{ showPassword ? '隐藏' : '显示' }}
          </button>
        </div>
        <div class="field">
          <span class="field-label">文件位置</span>
          <input v-model="davPath" class="field-input dav-input" type="text" placeholder="bookkeeping/ledger.json" />
        </div>

        <div class="tiny mt">
          应用密码在坚果云「安全设置 → 第三方应用管理」里生成，不是登录密码。
          文件位置里的那个文件夹要先在坚果云里建好 —— WebDAV 建不了文件夹。
        </div>

        <button type="button" class="btn btn-primary btn-block mt" @click="onSaveDav">保存</button>
        <div class="sync-actions">
          <button type="button" class="btn btn-plain" @click="onShowCredentialRisk">密码安全说明</button>
          <button type="button" class="btn btn-danger" @click="onClearCredentials">清除凭证</button>
        </div>
      </template>
    </div>

    <!-- ========== 文件中转（不依赖网盘的那条路） ========== -->
    <div class="card">
      <div class="card-title">文件中转</div>
      <div class="tiny">
        不走网盘的一条路：把账本导成一个文件交给系统的文件 / 分享面板存着。
        网盘没配好、或者网盘临时挂了的时候，这条还能用。
      </div>
      <button type="button" class="btn btn-ghost btn-block mt" :disabled="busy" @click="onExport">
        导出备份文件
      </button>
      <button type="button" class="btn btn-ghost btn-block mt" :disabled="busy" @click="onImport">
        从备份文件恢复
      </button>
      <div class="tiny mt">会存成：{{ transferName }}</div>
    </div>

    <!-- ========== 说明与风险 ========== -->
    <div class="card">
      <div class="card-title">说明</div>
      <div class="tiny about-item">· 账目首先存在这台设备的本地存储里（应用自己的沙箱，不是云端）。</div>
      <div class="tiny about-item">· 只有在你填了网盘账号之后，账本才会传到你自己填的那个坚果云里 —— 不会经过任何第三方服务器。</div>
      <div class="tiny about-item">· 网盘账号和应用密码以明文存在本机（没有可用的加密存储），详见「密码安全说明」。</div>
      <div class="tiny about-item">· 金额一律按"分"的整数记账，不会出现 0.1 + 0.2 那种误差。</div>
      <div class="tiny about-item">· 本应用不是财务软件，不构成任何税务或投资建议。</div>
    </div>

  </div>
</template>

<style scoped>
/* 只写设置页独有的排版 */

/* 分类标签：名字 + 删除叉 */
.tag-has-close {
  gap: 5px;
  padding: 5px 8px;
  font-size: 13px;
}

.cat-del {
  border: none;
  background: transparent;
  color: var(--c-text-3);
  padding: 2px 3px;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
}

.add-cat {
  margin-top: 4px;
}

.add-cat-input {
  text-align: left;
  min-height: 40px;
  border-bottom: 1px solid var(--c-line);
}

.add-cat-kind {
  margin-top: 10px;
}

.add-cat-btn {
  margin-top: 10px;
}

/* 存储占用条 */
.track {
  height: 6px;
  margin-top: 8px;
  border-radius: 3px;
  background: var(--c-track);
  overflow: hidden;
}

.track-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--c-primary);
  transition: width .2s ease;
}

.problem-title {
  font-size: 14px;
  color: var(--c-danger-deep);
  margin-bottom: 6px;
}

.problem-item {
  padding: 4px 0;
  line-height: 1.5;
}

.about-item {
  line-height: 1.7;
}

/* 同步区的按钮成对摆：左边一个右边一个，拇指两边都够得到 */
.sync-actions {
  display: flex;
  gap: 10px;
  margin-top: 10px;
}
.sync-actions .btn {
  flex: 1;
  min-height: 40px;
  font-size: 14px;
}

.sync-error {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--c-danger-soft);
  color: var(--c-danger-deep);
  line-height: 1.5;
}

.dav-input { text-align: left; }

/* 密码显隐：贴在输入框右边，不挤占标签的位置 */
.dav-eye {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--c-primary-deep);
  font-size: 13px;
  padding: 4px 2px 4px 8px;
  cursor: pointer;
}
</style>
