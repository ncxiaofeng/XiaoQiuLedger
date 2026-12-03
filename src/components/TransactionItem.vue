<script setup>
/**
 * src/components/TransactionItem.vue
 * ============================================================================
 * 明细的一行。首页、明细页共用（对应小程序里的 components/transaction-item）。
 *
 * 【为什么这个组件只收"装饰好的 view"而不收原始 tx】
 * 行里显示的每个字都有取值规则（金额符号、账户名、分类回落、标题兜底），
 * 那些规则住在 `utils/txview.js`。如果组件自己算，规则就有了第二份实现，
 * 首页和明细页早晚会出现"同一笔账显示不一样"。所以组件是**纯展示**的：
 * 不 import 任何 utils，数据长什么样就渲染什么样。
 *
 * 【长按菜单必须兼容触屏与桌面端】
 * 小程序里 `bindlongpress` 是原生的。浏览器里：
 *   · 手机：`pointerdown` 后 550ms 未抬起 → 菜单（用 pointer 事件统一鼠标/触摸）
 *   · 桌面：右键（contextmenu）→ 菜单
 *   · 键盘：行是可聚焦的，Shift+F10 / ContextMenu 键 → 菜单（无障碍）
 * 三条都接到同一个 `rowmenu` 事件上，页面那边只认那一个事件名。
 * ============================================================================
 */
import { ref, computed, onBeforeUnmount } from 'vue'

const props = defineProps({
  // txview.decorate() 的返回值
  view: { type: Object, default: null },
  // 首页显示日期，明细页按日分组所以不重复显示
  showDate: { type: Boolean, default: false },
  // 行尾的"更多"按钮（桌面端的显式操作入口；触屏上不占地方）
  showMenuButton: { type: Boolean, default: true }
})

const emit = defineEmits(['rowtap', 'rowmenu'])

const LONG_PRESS_MS = 550
const MOVE_TOLERANCE_PX = 12

let timer = null
let startX = 0
let startY = 0
let fired = false

const pressing = ref(false)

const view = computed(function () { return props.view || {} })

function clearTimer() {
  if (timer) { clearTimeout(timer); timer = null }
  pressing.value = false
}

function onTap() {
  if (fired) { fired = false; return }   // 长按已经处理过，别再当短按
  if (!view.value.id) return
  emit('rowtap', { id: view.value.id })
}

function onMenu() {
  if (!view.value.id) return
  emit('rowmenu', { id: view.value.id })
}

function onPointerDown(evt) {
  if (!view.value.id) return
  // 只对"主键"或触摸起反应；右键交给 contextmenu
  if (evt && evt.button !== undefined && evt.button !== 0 && evt.pointerType !== 'touch') return
  fired = false
  pressing.value = true
  startX = evt && evt.clientX ? evt.clientX : 0
  startY = evt && evt.clientY ? evt.clientY : 0
  clearTimeout(timer)
  timer = setTimeout(function () {
    timer = null
    pressing.value = false
    fired = true
    onMenu()
  }, LONG_PRESS_MS)
}

function onPointerMove(evt) {
  if (!timer) return
  const x = evt && evt.clientX ? evt.clientX : 0
  const y = evt && evt.clientY ? evt.clientY : 0
  // 手指/鼠标划走了 → 这多半是在滚动列表，不是想长按
  if (Math.abs(x - startX) > MOVE_TOLERANCE_PX || Math.abs(y - startY) > MOVE_TOLERANCE_PX) clearTimer()
}

function onPointerUp() {
  clearTimer()
}

function onContextMenu(evt) {
  if (evt && evt.preventDefault) evt.preventDefault()
  clearTimer()
  fired = true
  onMenu()
}

function onKeydown(evt) {
  if (!evt || !evt.key) return
  if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) {
    evt.preventDefault()
    onMenu()
  }
}

onBeforeUnmount(clearTimer)
</script>

<template>
  <div
    class="tx-item tappable"
    :class="{ 'tx-pressing': pressing }"
    role="button"
    tabindex="0"
    @click="onTap"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @pointerleave="onPointerUp"
    @contextmenu="onContextMenu"
    @keydown="onKeydown"
    @keydown.enter.prevent="onTap"
    @keydown.space.prevent="onTap"
  >
    <div class="tx-left">
      <div class="tx-title-line">
        <span class="tx-title">{{ view.title }}</span>
        <span v-if="view.showTag" class="tag" :class="view.tagCls">{{ view.tagText }}</span>
        <span v-if="view.isDeleted" class="tag tag-danger">已删除</span>
      </div>
      <div class="tx-meta-line">
        <span class="tiny tx-meta">{{ view.metaText }}</span>
        <span v-if="showDate" class="tiny">· {{ view.dateLabel }}</span>
      </div>
    </div>
    <div class="tx-right">
      <div class="tx-amount amount" :class="view.amountCls">{{ view.amountText }}</div>
      <button
        v-if="showMenuButton"
        type="button"
        class="tx-menu"
        aria-label="更多操作"
        title="更多操作"
        @click.stop="onMenu"
        @pointerdown.stop="onPointerDown"
        @pointerup.stop="onPointerUp"
      >⋯</button>
    </div>
  </div>
</template>

<style scoped>
/* 颜色、字号、标签、圆角一律走 app.css 的公共类；这里只写这一行独有的排版 */
.tx-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 2px;
  border-bottom: 1px solid var(--c-line);
  /* 触屏上长按不要弹出系统的文字选择/上下文菜单 */
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
  cursor: pointer;
}
.tx-item:last-child { border-bottom: none; }
.tx-pressing { background: var(--c-hover); }

.tx-left {
  flex: 1;
  min-width: 0;           /* 没有它，长备注会把右边的金额挤出屏幕 */
  margin-right: 10px;
}

.tx-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tx-title {
  font-size: 15.5px;
  color: var(--c-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tx-meta-line {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
}

.tx-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tx-right {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.tx-amount {
  font-size: 16.5px;
  font-weight: 600;
}

/* 显式的操作入口：触屏上长按很难被发现，桌面上右键也不明显。
   这一颗小按钮在两边都点得到，且不抢金额的视觉重量。 */
.tx-menu {
  border: none;
  background: transparent;
  color: var(--c-text-3);
  font-size: 16px;
  line-height: 1;
  padding: 6px 2px 6px 8px;
  cursor: pointer;
}
@media (hover: hover) {
  .tx-menu:hover { color: var(--c-primary-deep); }
}
</style>
