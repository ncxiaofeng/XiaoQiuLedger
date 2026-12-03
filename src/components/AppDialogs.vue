<script setup>
/**
 * src/components/AppDialogs.vue
 * ============================================================================
 * 系统弹层的界面层（toast / modal / action sheet / 粘贴弹层）。
 *
 * 【为什么这些必须挂在 App 根节点上】
 * 页面里调用 `wx.showModal(...)` 时，回调会**在页面切换之后**才发生
 * （比如"删除 → 弹确认 → 用户确认 → 明细页刷新"）。如果弹层挂在页面组件里，
 * 页面一卸载，弹层和它的 Promise 就一起没了 —— 那是"点了删除，什么也没发生"。
 * 挂在根节点上，弹层活得比任何一页都长，与小程序的原生弹层语义一致。
 *
 * 【内容一律按纯文本渲染】
 * 弹层里的文案有相当一部分来自用户输入/云端文件（错误原因、账户名、行号…）。
 * 所以用插值 + white-space: pre-wrap，**不用 v-html** —— 那是注入面。
 * ============================================================================
 */
import { computed, nextTick, ref, watch } from 'vue'
import {
  dialogState,
  setPasteValue,
  acceptModal,
  cancelModal,
  pickSheetItem,
  cancelSheet,
  acceptPaste,
  cancelPaste
} from '../ui/dialogs.js'

const pasteBox = ref(null)

// 模态之一开着时，背后的内容不该能滚（iOS 上会滚出白边）
const anyOpen = computed(function () {
  return dialogState.modal.show || dialogState.sheet.show || dialogState.paste.show
})

// 粘贴弹层：打开就把光标放进框里，并把它已有的内容准备好
watch(function () { return dialogState.paste.show }, function (open) {
  if (!open) return
  nextTick(function () {
    const el = pasteBox.value
    if (el && typeof el.focus === 'function') {
      try { el.focus() } catch (e) { /* 忽略 */ }
    }
  })
})

function onPasteInput(evt) {
  setPasteValue(evt && evt.target ? evt.target.value : '')
}

// 快捷键里数字键选择条目（1..n），与弹层上显示的数字一致
function sheetIndexLabel(i) { return String(i + 1) }
</script>

<template>
  <div class="dialog-layer" :class="{ 'dialog-layer-blocking': anyOpen }">

    <!-- ========== Toast ========== -->
    <div class="toast-stack" aria-live="polite">
      <div
        v-for="t in dialogState.toasts"
        :key="t.id"
        class="xq-toast"
        :class="'xq-toast-' + t.tone"
      >{{ t.title }}</div>
    </div>

    <!-- ========== Modal ========== -->
    <div
      v-if="dialogState.modal.show"
      class="xq-modal-mask"
      @click.self="dialogState.modal.showCancel ? cancelModal() : null"
    >
      <div class="xq-modal" role="dialog" aria-modal="true">
        <div v-if="dialogState.modal.title" class="xq-modal-title">{{ dialogState.modal.title }}</div>
        <div class="xq-modal-body">{{ dialogState.modal.content }}</div>
        <div class="xq-modal-actions">
          <button
            v-if="dialogState.modal.showCancel"
            type="button"
            class="xq-modal-btn"
            @click="cancelModal"
          >{{ dialogState.modal.cancelText }}</button>
          <button
            type="button"
            class="xq-modal-btn xq-modal-primary"
            :class="{ 'xq-modal-danger': dialogState.modal.danger }"
            @click="acceptModal"
          >{{ dialogState.modal.confirmText }}</button>
        </div>
      </div>
    </div>

    <!-- ========== ActionSheet ========== -->
    <div v-if="dialogState.sheet.show" class="xq-modal-mask xq-sheet-mask" @click.self="cancelSheet">
      <div class="xq-action-sheet" role="menu">
        <div v-if="dialogState.sheet.title" class="xq-action-title">{{ dialogState.sheet.title }}</div>
        <div v-if="dialogState.sheet.alertText" class="xq-action-alert">{{ dialogState.sheet.alertText }}</div>
        <button
          v-for="(label, i) in dialogState.sheet.itemList"
          :key="i"
          type="button"
          class="xq-action-item"
          role="menuitem"
          @click="pickSheetItem(i)"
        >
          <span class="xq-action-label">{{ label }}</span>
          <span class="xq-action-key">{{ sheetIndexLabel(i) }}</span>
        </button>
        <button type="button" class="xq-action-item xq-action-cancel" @click="cancelSheet">
          {{ dialogState.sheet.cancelText }}
        </button>
      </div>
    </div>

    <!-- ========== 粘贴弹层（剪贴板读不到时的唯一退路） ========== -->
    <div v-if="dialogState.paste.show" class="xq-modal-mask" @click.self="cancelPaste">
      <div class="xq-modal xq-paste" role="dialog" aria-modal="true">
        <div class="xq-modal-title">{{ dialogState.paste.title }}</div>
        <div v-if="dialogState.paste.message" class="xq-modal-body xq-paste-msg">{{ dialogState.paste.message }}</div>
        <textarea
          ref="pasteBox"
          class="xq-paste-box"
          :placeholder="dialogState.paste.placeholder"
          :value="dialogState.paste.value"
          rows="6"
          @input="onPasteInput"
        ></textarea>
        <div v-if="dialogState.paste.hint" class="tiny xq-paste-hint">{{ dialogState.paste.hint }}</div>
        <div class="xq-modal-actions">
          <button type="button" class="xq-modal-btn" @click="cancelPaste">{{ dialogState.paste.cancelText }}</button>
          <button type="button" class="xq-modal-btn xq-modal-primary" @click="acceptPaste">{{ dialogState.paste.confirmText }}</button>
        </div>
      </div>
    </div>

  </div>
</template>

<style scoped>
/* 容器本身不吃事件：它只是弹层的宿主。
   弹层一出现就自己盖满屏幕（position: fixed），所以不需要容器拦截点击。 */
.dialog-layer {
  position: relative;
  z-index: 900;
}

.dialog-layer-blocking {
  /* 有模态层时给根节点一个可滚动锁（iOS 上避免背景跟着滚） */
  position: relative;
}

/* ========== Toast ========== */
.toast-stack {
  position: fixed;
  left: 50%;
  bottom: calc(24% + env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  z-index: 1000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  pointer-events: none;
  width: 100%;
  padding: 0 10px;
}

.xq-toast {
  max-width: 76vw;
  padding: 10px 16px;
  border-radius: 10px;
  /* ⚠️ 颜色全部走设计令牌（--c-*），不许写死色值：
     主题是"整套变量换掉"实现的，这里写死一个 #FFF 在深色主题下就是事故。 */
  background: var(--c-toast-bg);
  color: var(--c-toast-fg);
  font-size: 14px;
  line-height: 1.4;
  text-align: center;
  white-space: pre-wrap;
  word-break: break-word;
  animation: xq-toast-in .16s ease;
}
.theme-dark .xq-toast { background: var(--c-toast-bg-dark); color: var(--c-toast-fg-dark); }
.xq-toast-ok { background: var(--c-success-deep); color: var(--c-on-accent); }
.xq-toast-bad { background: var(--c-danger-deep); color: var(--c-on-accent); }

@keyframes xq-toast-in {
  from { opacity: 0; transform: translateY(6px); }
  to   { opacity: 1; transform: translateY(0); }
}

/* ========== Modal ========== */
.xq-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: var(--c-mask);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--gap);
  animation: xq-fade-in .14s ease;
}

@keyframes xq-fade-in { from { opacity: 0 } to { opacity: 1 } }

.xq-modal {
  width: 100%;
  max-width: 320px;
  background: var(--c-card);
  border-radius: 14px;
  padding: 20px 18px 12px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, .22);
  animation: xq-modal-in .18s ease;
}
@keyframes xq-modal-in {
  from { opacity: 0; transform: scale(.96); }
  to   { opacity: 1; transform: scale(1); }
}

.xq-modal-title {
  font-size: 17px;
  font-weight: 600;
  color: var(--c-text);
  text-align: center;
  margin-bottom: 8px;
}
.xq-modal-body {
  font-size: 14px;
  line-height: 1.55;
  color: var(--c-text-2);
  text-align: center;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 50vh;
  overflow-y: auto;
}
.xq-modal-actions {
  display: flex;
  margin-top: 16px;
  border-top: 1px solid var(--c-line);
}
.xq-modal-btn {
  flex: 1;
  min-height: 44px;
  border: none;
  background: transparent;
  font-size: 16px;
  color: var(--c-text-2);
  cursor: pointer;
}
.xq-modal-btn + .xq-modal-btn { border-left: 1px solid var(--c-line); }
.xq-modal-primary { color: var(--c-primary-deep); font-weight: 600; }
/* 破坏性操作的确认键用红色：清空/彻底删除/覆盖这类动作，颜色本身就该说话 */
.xq-modal-danger { color: var(--c-danger-deep); }

/* ========== ActionSheet ========== */
.xq-sheet-mask { align-items: flex-end; padding: 0; }
.xq-action-sheet {
  width: 100%;
  background: var(--c-card);
  border-radius: 14px 14px 0 0;
  padding-bottom: calc(4px + env(safe-area-inset-bottom, 0px));
  overflow: hidden;
  animation: xq-sheet-in .2s ease;
}
@keyframes xq-sheet-in {
  from { transform: translateY(100%); }
  to   { transform: translateY(0); }
}
.xq-action-title {
  padding: 12px 16px 6px;
  font-size: 13px;
  color: var(--c-text-3);
  text-align: center;
}
.xq-action-alert {
  padding: 0 16px 8px;
  font-size: 13px;
  color: var(--c-danger-deep);
  text-align: center;
}
.xq-action-item {
  display: flex;
  width: 100%;
  min-height: 52px;
  align-items: center;
  justify-content: center;
  gap: 10px;
  border: none;
  border-top: 1px solid var(--c-line);
  background: transparent;
  color: var(--c-text);
  font-size: 16px;
  cursor: pointer;
}
.xq-action-item:first-of-type { border-top: none; }
.xq-action-label { flex: 0 1 auto; }
/* 键盘快捷键提示：桌面端能用数字键选，触屏上它不碍事 */
.xq-action-key {
  font-size: 11px;
  color: var(--c-text-3);
  border: 1px solid var(--c-line);
  border-radius: 4px;
  padding: 0 4px;
  line-height: 1.5;
}
@media (hover: none) {
  .xq-action-key { display: none; }
}
.xq-action-cancel { color: var(--c-text-2); font-size: 15px; border-top: 1px solid var(--c-line); }

/* ========== 粘贴弹层 ========== */
.xq-paste {
  max-width: 420px;
  padding-bottom: 12px;
}
.xq-paste-msg {
  text-align: left;
  margin-bottom: 10px;
}
.xq-paste-box {
  width: 100%;
  box-sizing: border-box;
  min-height: 120px;
  padding: 10px;
  border: 1px solid var(--c-line);
  border-radius: var(--radius-sm);
  background: var(--c-fill);
  color: var(--c-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
  outline: none;
}
.xq-paste-box:focus { border-color: var(--c-primary); }
.xq-paste-hint { margin-top: 8px; }
</style>
