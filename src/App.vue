<script setup>
/**
 * src/App.vue —— 应用外壳：路由、TabBar、顶部导航栏、系统弹层、主题根节点。
 *
 * 【这一层存在的理由】
 * 六个页面不再自己管"我是哪一页、有没有返回按钮、底部有没有 tab"。
 * 那些是**外壳**的事，页面只管内容。这样页面组件能保持"读数据 → 摆界面 → 交回选择"
 * 这三件事，与小程序里 Page({...}) 的心智模型一致。
 *
 * 【三条启动纪律（继承自 main.js 与 app.js）】
 *   ① 主题类挂在**根节点**（.theme-dark）。业务样式一律 var(--c-*)，禁止硬编码色值 ——
 *      任何一处写死的颜色都会在另一套主题下变成事故（深色底上的浅色字，直接看不见）。
 *   ② 绝不白屏：用 onErrorCaptured 兜住页面组件里的异常，
 *      给用户一个"回首页"的出口，而不是留一片空白。
 *   ③ 弹层挂在根节点，活得比任何一页都长（页面里 wx.showModal 的回调
 *      可能在页面切换之后才发生）。
 *
 * 【渲染方式：动态组件 + path 映射】
 * 页面栈是**路径数组**（见 ui/router.js），这里把 path 映射成组件。
 * 出栈时 path 变回去 → key 变了 → 那个页面重新 mount 并 refresh 一次，
 * 效果等价于小程序的 onShow。
 * ============================================================================
 * ⚠️ 一个必须知道的顺序问题：`wallet.setDelegates(...)` 写在这个模块的
 * setup 体里（也就是 App 组件建立时执行一次）。它**必须**早于任何页面的
 * onMounted —— setup 的执行先于子组件的挂载，所以这个顺序天然成立。
 * 而 main.js 里的 bootstrap() 只做存储与体检，不碰路由，两者不冲突。
 */
import { computed, ref, onMounted, onBeforeUnmount, onErrorCaptured, watch, markRaw } from 'vue'
// ⚠️ 顺序要紧：bridge-singleton 必须排在 engine 之前（见 src/platform/bridge-singleton.js）。
import { wallet } from './platform/bridge-singleton.js'
import engine from './core/engine.js'

import IndexView from './views/IndexView.vue'
import ListView from './views/ListView.vue'
import MonthlyView from './views/MonthlyView.vue'
import SettingsView from './views/SettingsView.vue'
import AccountsView from './views/AccountsView.vue'
import ImportView from './views/ImportView.vue'
import AppDialogs from './components/AppDialogs.vue'

import {
  routeState,
  TAB_PAGES,
  HOME_PATH,
  isTabPath,
  canGoBack,
  currentTitle,
  goTab,
  switchTab,
  navigateTo,
  navigateBack,
  redirectTo,
  reLaunch
} from './ui/router.js'
import { applyTheme, initTheme, themeClass } from './ui/theme-store.js'
import { uiDelegate, clipboardDelegate, handleGlobalKey, anyDialogOpen } from './ui/dialogs.js'

const { store } = engine

// ---------------------------------------------------------------------------
// 页面组件表
// ---------------------------------------------------------------------------
// markRaw：这些是组件定义，不该被 Vue 的响应式系统代理（代理只会带来开销）。
const VIEWS = {
  '/pages/index/index': markRaw(IndexView),
  '/pages/list/list': markRaw(ListView),
  '/pages/monthly/monthly': markRaw(MonthlyView),
  '/pages/settings/settings': markRaw(SettingsView),
  '/pages/accounts/accounts': markRaw(AccountsView),
  '/pages/import/import': markRaw(ImportView)
}

const activeView = computed(function () {
  return VIEWS[routeState.path] || VIEWS[HOME_PATH]
})

const showTabBar = computed(function () { return isTabPath(routeState.path) })
const showNavBar = computed(function () { return !showTabBar.value })
const title = computed(function () { return currentTitle() })
const backable = computed(function () { return canGoBack() })

// 每页的 key 用 path + 栈深：切页时强制重建，等价于小程序的 onShow 重新跑一遍。
// ⚠️ 不能只用组件类型做 key —— "账户页 → 明细页 → 账户页"这种来回会复用实例，
// 数据就不刷新了（余额改完回去看到的还是旧数）。
const viewKey = computed(function () {
  return routeState.path + '#' + routeState.stack.length
})

// 启动时的问题（账本读不出来之类），如实显示，不吞掉
const bootProblems = ref([])
// 页面组件抛异常时的兜底
const pageError = ref('')

// ---------------------------------------------------------------------------
// 桥接层接线：路由 + UI + 剪贴板
// ---------------------------------------------------------------------------
wallet.setDelegates({
  router: {
    switchTab: switchTab,
    navigateTo: navigateTo,
    navigateBack: navigateBack,
    redirectTo: redirectTo,
    reLaunch: reLaunch
  },
  ui: uiDelegate,
  clipboard: clipboardDelegate
})

/** 安全区：从桥接层读一次刘海高度，挂成 CSS 变量（底部交给 tabbar 自己吃） */
function applySafeArea() {
  try {
    const info = wallet.wx.getSystemInfoSync()
    const root = document.documentElement
    if (!root || !root.style) return
    const top = Number(info.statusBarHeight) || 0
    root.style.setProperty('--safe-top', Math.max(0, top) + 'px')
  } catch (e) {
    // 读不到就用 CSS 里的 env() 兜（app.css 已经写了 env(safe-area-inset-*)）
  }
}

function onNavBack() {
  navigateBack({})
}

/**
 * 键盘：
 *   ① 弹层开着 → 交给 dialogs.handleGlobalKey（Enter 确认 / Esc 取消 / 数字选条目）
 *   ② 没有弹层、在二级页 → Esc 等于返回（与系统返回手势一致，桌面端也顺手）
 * 顺序不能反：反了的话"弹层里按 Esc"会先把页面退掉，弹层留在原地。
 */
function onKeydown(evt) {
  if (!evt || !evt.key) return
  handleGlobalKey(evt)
  if (evt.defaultPrevented) return
  // ⚠️ 有模态层时**绝不**把 Esc 当返回：否则弹层被留在原地、页面先退了，
  // 那个画面看起来就像应用坏了。
  if (anyDialogOpen()) return
  if (evt.key === 'Escape' && backable.value) {
    evt.preventDefault()
    navigateBack({})
  }
}

/** popstate：浏览器的物理返回键/侧滑手势 → 出栈 */
function onPopState() {
  if (canGoBack()) {
    navigateBack({})
    return
  }
  // 已经在最底层：把历史压回去，别让用户一按返回就离开应用（记账应用误退出很烦）
  try { history.pushState({ xq: 1 }, '') } catch (e) { /* 忽略 */ }
}

/** 回到前台：重读系统主题与安全区（iOS 上从控制中心改外观常只派发 visibilitychange） */
function onVisible() {
  if (document.visibilityState !== 'visible') return
  applyTheme()
  applySafeArea()
}

/**
 * 挂全局监听。
 *
 * ⚠️ 每一处都先查"有没有这个 API"再挂 —— 这不是洁癖：
 * 打包产物会被放进**只有最小 DOM 垫片**的环境里跑冒烟测试（tests-app/dist.test.js），
 * 那里 `window === globalThis` 而 Node 没有 addEventListener。
 * 裸调一次就是整棵组件树被 errorHandler 接住、界面什么都不显示 ——
 * 而真机上永远复现不到，只有产物冒烟会红。
 */
function attachListeners() {
  try {
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('popstate', onPopState)
      globalThis.addEventListener('keydown', onKeydown)
    }
  } catch (e) { console.warn('[App] 全局键盘/历史监听没挂上（不影响记账）', e) }

  try {
    if (typeof document !== 'undefined' && document &&
        typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisible)
    }
  } catch (e) { /* 没有 document 事件系统时忽略 */ }

  // 补一条历史记录：这样浏览器返回键先出栈、再退出应用
  try {
    if (typeof history !== 'undefined' && history && typeof history.pushState === 'function') {
      history.pushState({ xq: 1 }, '')
    }
  } catch (e) { /* 沙箱化 iframe / 垫片里会抛，忽略 */ }
}

function detachListeners() {
  try {
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('popstate', onPopState)
      globalThis.removeEventListener('keydown', onKeydown)
    }
  } catch (e) { /* 忽略 */ }
  try {
    if (typeof document !== 'undefined' && document &&
        typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisible)
    }
  } catch (e) { /* 忽略 */ }
}

onMounted(function () {
  initTheme()
  applySafeArea()

  const app = wallet.getApp()
  bootProblems.value = (app && app.globalData.bootProblems) || []

  attachListeners()
})

onBeforeUnmount(detachListeners)

/**
 * 兜底：某个页面组件抛异常时，别把整棵树带下去。
 * 返回 false 会继续上抛给 main.js 的 app.config.errorHandler（那里会弹一条提示），
 * 所以这里只负责**记下原因**，让外壳能显示出"回首页"的出口。
 */
onErrorCaptured(function (err) {
  console.error('[App] 页面组件抛异常：', err)
  pageError.value = (err && err.message) ? err.message : String(err || '未知错误')
  return false
})

function goHome() {
  pageError.value = ''
  switchTab({ url: HOME_PATH })
}

// 标题跟着路由走（浏览器标签页 / 原生状态栏都读它）
watch(function () { return routeState.path }, function () {
  try { document.title = '小秋记账 · ' + title.value } catch (e) { /* 忽略 */ }
})

// 切页时清掉上一页的异常提示（用户已经离开了那一页）
watch(function () { return routeState.path }, function () { pageError.value = '' })

const platform = (function () {
  try { return wallet.platform() } catch (e) { return 'web' }
})()
</script>

<template>
  <!-- 根容器挂 .theme-dark：业务样式全部用 var(--c-*)，换主题就是换这一套变量 -->
  <div class="app-root" :class="themeClass" :data-platform="platform">

    <!-- ========== 二级页的顶部导航栏 ========== -->
    <header v-if="showNavBar" class="navbar">
      <button type="button" class="nav-back" aria-label="返回" @click="onNavBack">‹ 返回</button>
      <span class="nav-title">{{ title }}</span>
      <span class="nav-spacer"></span>
    </header>

    <!-- ========== 启动问题：外壳级别的一条（各页自己还会再显示一份详情） ========== -->
    <div v-if="bootProblems.length" class="boot-strip">
      <span class="tiny">启动时有问题 {{ bootProblems.length }} 处</span>
      <button type="button" class="tiny boot-strip-btn" @click="goHome">回首页看详情</button>
    </div>

    <!-- ========== 页面 ========== -->
    <main class="app-main" :class="{ 'with-navbar': showNavBar, 'with-tabbar': showTabBar }">
      <component :is="activeView" :key="viewKey" />

      <div v-if="pageError" class="page-error">
        <div class="card">
          <div class="card-title">这个页面没能显示出来</div>
          <div class="small">{{ pageError }}</div>
          <button type="button" class="btn btn-primary btn-block mt" @click="goHome">回首页</button>
        </div>
      </div>
    </main>

    <!-- ========== 底部 TabBar（避开 iPhone Home 安全区） ========== -->
    <nav v-if="showTabBar" class="tabbar" role="tablist">
      <button
        v-for="tab in TAB_PAGES"
        :key="tab.path"
        type="button"
        class="tab-item"
        :class="{ 'tab-active': routeState.path === tab.path }"
        role="tab"
        :aria-selected="routeState.path === tab.path"
        @click="goTab(tab.path)"
      >{{ tab.label }}</button>
    </nav>

    <!-- ========== 系统弹层（活得比任何一页都长） ========== -->
    <AppDialogs />
  </div>
</template>

<style scoped>
/* ============================================================================
 * 外壳自己的排版。颜色一律 var(--c-*)，禁止硬编码色值。
 * ========================================================================== */

.app-root {
  min-height: 100vh;
  background: var(--c-bg);
  color: var(--c-text);
}

/* 页面内容区：给 navbar / tabbar 让出空间。
   ⚠️ 底部安全区交给 tabbar 自己吃（见下），这里只留 tabbar 的高度。 */
.app-main {
  min-height: 100vh;
  box-sizing: border-box;
}
.app-main.with-navbar {
  padding-top: calc(44px + var(--safe-top, 0px));
}
.app-main.with-tabbar {
  padding-bottom: 56px;
}

/* ========== 顶部导航栏（二级栈页） ========== */
.navbar {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  height: 44px;
  padding-top: var(--safe-top, 0px);
  padding-left: var(--gap);
  padding-right: var(--gap);
  box-sizing: content-box;
  background: var(--c-card);
  border-bottom: 1px solid var(--c-line);
}

.nav-back {
  flex-shrink: 0;
  min-width: 64px;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--c-primary-deep);
  font-size: 15px;
  padding: 6px 4px 6px 0;
  cursor: pointer;
}

.nav-title {
  flex: 1;
  text-align: center;
  font-size: 16px;
  font-weight: 600;
  color: var(--c-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 右侧占位：和左边的"返回"等宽，标题才真的居中 */
.nav-spacer {
  flex-shrink: 0;
  min-width: 64px;
}

/* ========== 底部 TabBar ========== */
.tabbar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 40;
  display: flex;
  height: 56px;
  /* ⚠️ 安全区由 tabbar 自己吃掉：它坐在 Home 指示条上方，
     页面视口的下边界就是它的上边界。让页面再加一层 env()，
     底部的「记一笔」按钮会凭空浮起一条缝。 */
  padding-bottom: env(safe-area-inset-bottom, 0px);
  box-sizing: content-box;
  background: var(--c-card);
  border-top: 1px solid var(--c-line);
}

.tab-item {
  flex: 1;
  border: none;
  background: transparent;
  color: var(--c-text-3);
  font-size: 13px;
  cursor: pointer;
  transition: color .12s;
}
.tab-item:active { opacity: .7; }
.tab-active {
  color: var(--c-primary-deep);
  font-weight: 600;
}

/* ========== 启动问题条 ========== */
.boot-strip {
  position: fixed;
  left: 0;
  right: 0;
  top: var(--safe-top, 0px);
  z-index: 45;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px var(--gap);
  background: var(--c-danger-soft);
  color: var(--c-danger-deep);
}

.boot-strip-btn {
  border: none;
  background: transparent;
  color: var(--c-danger-deep);
  text-decoration: underline;
  cursor: pointer;
  font-size: 13px;
}

/* ========== 兜底错误卡 ========== */
.page-error {
  padding: var(--gap);
}
</style>
