<script setup>
/**
 * src/components/AccountCard.vue
 * ============================================================================
 * 账户列表里的一张卡（对应 components/account-card）。
 * 和 TransactionItem 一样是**纯展示**的：数据由 `utils/accview.js` 装饰好传进来，
 * 组件不 import 任何 utils。
 *
 * 【长按/右键/显式菜单三通道】
 * 账户页里短按是"编辑"（那是这一页唯一的高频动作），长按才是"编辑 / 停用"菜单。
 * 浏览器里长按不可发现，所以右边给一颗"⋯"；桌面端右键也能出菜单。
 * 三条通道都发同一个 `cardmenu` 事件 —— 页面那边只认一个事件名。
 * ============================================================================
 */
import { ref, computed, onBeforeUnmount } from 'vue'

const props = defineProps({
  // accview.decorate() 的返回值
  view: { type: Object, default: null },
  showMenuButton: { type: Boolean, default: true }
})

const emit = defineEmits(['cardtap', 'cardmenu'])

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
  if (fired) { fired = false; return }
  if (!view.value.id) return
  emit('cardtap', { id: view.value.id })
}

function onMenu() {
  if (!view.value.id) return
  emit('cardmenu', { id: view.value.id })
}

function onPointerDown(evt) {
  if (!view.value.id) return
  if (evt && evt.button !== undefined && evt.button !== 0 && evt.pointerType !== 'touch') return
  fired = false
  pressing.value = true
  startX = (evt && evt.clientX) || 0
  startY = (evt && evt.clientY) || 0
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
  const x = (evt && evt.clientX) || 0
  const y = (evt && evt.clientY) || 0
  if (Math.abs(x - startX) > MOVE_TOLERANCE_PX || Math.abs(y - startY) > MOVE_TOLERANCE_PX) clearTimer()
}

function onPointerUp() { clearTimer() }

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
    class="acc-row tappable"
    :class="{ 'acc-pressing': pressing }"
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
    <div class="acc-left">
      <div class="acc-name-line">
        <span class="acc-name">{{ view.name }}</span>
        <span v-if="view.statusText" class="tag" :class="view.statusCls">{{ view.statusText }}</span>
      </div>
      <span class="tiny">{{ view.kindLabel }}</span>
    </div>
    <div class="acc-right">
      <div class="acc-amount amount" :class="view.balanceCls">{{ view.balanceText }}</div>
      <button
        v-if="showMenuButton"
        type="button"
        class="acc-menu"
        aria-label="账户操作"
        title="账户操作"
        @click.stop="onMenu"
        @pointerdown.stop="onPointerDown"
        @pointerup.stop="onPointerUp"
      >⋯</button>
    </div>
  </div>
</template>

<style scoped>
/* 只写排版；颜色/字号/标签走 app.css 的公共类 */
.acc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 56px;
  padding: 9px 2px;
  border-bottom: 1px solid var(--c-line);
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
  cursor: pointer;
}
.acc-row:last-child { border-bottom: none; }
.acc-pressing { background: var(--c-hover); }

.acc-left {
  flex: 1;
  min-width: 0;
  margin-right: 10px;
}

.acc-name-line {
  display: flex;
  align-items: center;
  gap: 6px;
}

.acc-name {
  font-size: 15.5px;
  color: var(--c-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acc-right {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.acc-amount {
  font-size: 16.5px;
  font-weight: 600;
}

.acc-menu {
  border: none;
  background: transparent;
  color: var(--c-text-3);
  font-size: 16px;
  line-height: 1;
  padding: 6px 2px 6px 8px;
  cursor: pointer;
}
@media (hover: hover) {
  .acc-menu:hover { color: var(--c-primary-deep); }
}
</style>
