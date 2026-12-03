/**
 * src/ui/dialogs.js
 * ============================================================================
 * 系统弹层的跨平台实现：`showToast` / `showModal` / `showActionSheet`，
 * 外加一条**剪贴板读不到时的粘贴弹层**。
 *
 * 【为什么要自己实现，而不是让 wx-bridge 用它自带的默认实现】
 * wx-bridge 里那三个默认实现（defaultToast / defaultModal / defaultActionSheet）
 * 是**纯 DOM 字符串拼装**的，刻意写得很朴素 —— 它们存在的意义只是"别让
 * wx.showModal 无声无息地消失"。而这里的六个页面里到处是：
 *     wx.showModal({ title: '删除这笔？', success: res => { if (res.confirm) ... } })
 * 文案、按钮顺序、深色主题、回车确认、遮罩点击取消……这些都得和别的界面一致。
 * 所以把三件事注册成**桥接层的 UI delegate**，页面代码一行不改，
 * 拿到的却是真正属于这套设计的弹层。
 *
 * 【安全默认必须保留】
 * wx-bridge 的默认 modal 回 `{ confirm: false }`，理由是"清空账本"这类操作
 * 看到 confirm=false 就不会动手 —— 没有界面时**宁可不做，也不做危险的事**。
 * 这里接管之后，"取消"路径（关遮罩、按 Esc、点取消按钮）**一律**回
 * `{ confirm: false, cancel: true }`，绝不出现"关掉弹窗等于确认"那种事。
 *
 * 【为什么回调而不是 Promise】
 * 页面里全是 `success: function (res) { ... }` 的写法。给 Promise 就得再包一层，
 * 而"包一层"恰恰是最容易漏掉 fail 分支的地方。这里两者都给：既回调，也返回
 * 一个 Promise（新写的组件可以用 await）。
 * ============================================================================
 */

import { reactive } from 'vue'

// ---------------------------------------------------------------------------
// 状态（AppDialogs.vue 直接渲染它）
// ---------------------------------------------------------------------------

export const dialogState = reactive({
  // toast：允许同时挂几条（连续两次提示不该互相吞掉）
  toasts: [],
  // modal：同一时刻只有一个（和 wx 一致，后来的挤掉前一个）
  modal: {
    show: false,
    title: '',
    content: '',
    confirmText: '确定',
    cancelText: '取消',
    showCancel: true,
    danger: false
  },
  // actionSheet
  sheet: {
    show: false,
    title: '',
    itemList: [],
    alertText: '',
    cancelText: '取消'
  },
  // 粘贴弹层（剪贴板读不到时的唯一退路）
  paste: {
    show: false,
    title: '粘贴账单',
    message: '',
    placeholder: '把表格（含表头那一行）粘贴到这里',
    value: '',
    confirmText: '使用这段内容',
    cancelText: '取消',
    hint: ''
  }
})

let toastSeq = 0
let modalResolver = null
let sheetResolver = null
let pasteResolver = null

function safeCall(fn, arg) {
  if (typeof fn !== 'function') return
  try { fn(arg) } catch (e) { console.error('[dialogs] 回调抛异常：', e) }
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

export function showToast(opt) {
  const p = opt || {}
  const id = ++toastSeq
  const duration = Number(p.duration) > 0 ? Number(p.duration) : 1500
  const tone = p.tone || (p.icon === 'success' ? 'ok' : (p.icon === 'error' ? 'bad' : 'plain'))
  dialogState.toasts.push({
    id: id,
    title: String(p.title == null ? '' : p.title),
    tone: tone
  })
  // 只保留最近 3 条：连续点按出错时不该堆成一堵墙
  if (dialogState.toasts.length > 3) dialogState.toasts.splice(0, dialogState.toasts.length - 3)
  setTimeout(function () { dismissToast(id) }, duration)
  safeCall(p.success, { errMsg: 'showToast:ok' })
  return id
}

export function dismissToast(id) {
  const i = dialogState.toasts.findIndex(function (t) { return t.id === id })
  if (i >= 0) dialogState.toasts.splice(i, 1)
}

export function hideToast(opt) {
  dialogState.toasts.splice(0, dialogState.toasts.length)
  safeCall((opt || {}).success, { errMsg: 'hideToast:ok' })
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<{confirm:boolean, cancel:boolean}>}
 *
 * ⚠️ `content` 是**纯文本**（与 wx 一致）：页面里会用 `\n\n` 分段。
 * 所以渲染时用 white-space: pre-wrap，而**不是** v-html —— 那里的字符串
 * 有一部分来自用户/云端，按 HTML 渲染就是一个注入面。
 */
export function showModal(opt) {
  const p = opt || {}
  // 已有弹层时先把它按"取消"收掉：否则两个弹层叠在一起，
  // 用户点到的那个"确定"到底属于谁全看 z-index，那是最糟的交互。
  if (dialogState.modal.show) settleModal(false)

  dialogState.modal.show = true
  dialogState.modal.title = String(p.title == null ? '' : p.title)
  dialogState.modal.content = String(p.content == null ? '' : p.content)
  dialogState.modal.confirmText = String(p.confirmText || '确定')
  dialogState.modal.cancelText = String(p.cancelText || '取消')
  dialogState.modal.showCancel = p.showCancel !== false
  dialogState.modal.danger = !!p.danger || /删除|清空|清除|覆盖|彻底|回滚/.test(
    String(p.confirmText || '') + String(p.title || '')
  )

  return new Promise(function (resolve) {
    modalResolver = function (confirm) {
      const res = { confirm: confirm, cancel: !confirm, errMsg: 'showModal:ok' }
      safeCall(p.success, res)
      if (!confirm) safeCall(p.cancel, { errMsg: 'showModal:fail cancel' })
      resolve(res)
    }
  })
}

function settleModal(confirm) {
  dialogState.modal.show = false
  const r = modalResolver
  modalResolver = null
  if (r) r(!!confirm)
}

/** 给 AppDialogs.vue 用 */
export function acceptModal() { settleModal(true) }
export function cancelModal() { settleModal(false) }

// ---------------------------------------------------------------------------
// ActionSheet
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<{tapIndex:number}|null>} null 表示取消
 *
 * 取消时**走 fail**（与 wx 一致）—— 明细页的"编辑/照着再记/删除"菜单
 * 正是靠 success 只处理 tapIndex 来保证"点空白处什么都不做"的。
 */
export function showActionSheet(opt) {
  const p = opt || {}
  if (dialogState.sheet.show) settleSheet(null)

  const items = Array.isArray(p.itemList) ? p.itemList.map(function (x) {
    return String(x == null ? '' : x)
  }) : []
  dialogState.sheet.show = true
  dialogState.sheet.title = String(p.title || '')
  dialogState.sheet.alertText = String(p.alertText || '')
  dialogState.sheet.cancelText = String(p.cancelText || '取消')
  dialogState.sheet.itemList = items

  return new Promise(function (resolve) {
    sheetResolver = function (index) {
      // ⚠️ 取消**只走 fail、不碰 success**。页面里那些
      // `success: res => { if (res.tapIndex === 2) ... }` 的回调
      // 一旦被取消也调到，`undefined === 2` 虽然安全，但
      // `res.tapIndex` 参与的下标运算（如 `itemList[res.tapIndex]`）就会拿到 undefined 而下标越界。
      // 与 wx 一致：取消只有 fail。
      if (index === null || index === undefined) {
        safeCall(p.fail, { errMsg: 'showActionSheet:fail cancel' })
      } else {
        safeCall(p.success, { tapIndex: index })
      }
      resolve(index === null || index === undefined ? null : { tapIndex: index })
    }
  })
}

function settleSheet(index) {
  dialogState.sheet.show = false
  const r = sheetResolver
  sheetResolver = null
  if (r) r(index)
}

/** 给 AppDialogs.vue 用 */
export function pickSheetItem(index) { settleSheet(index) }
export function cancelSheet() { settleSheet(null) }

// ---------------------------------------------------------------------------
// 粘贴弹层
// ---------------------------------------------------------------------------

/**
 * 读剪贴板。**读不到时不许失败**。
 *
 * 【为什么这条路径这么重要】导入页的"从剪贴板粘贴"是 iOS 上最省事的一条路
 * （不用选文件、不用管 xlsx 解压、不用管 GBK）。但浏览器的
 * `navigator.clipboard.readText()` 需要**用户手势 + 权限**，Safari 里
 * 非用户手势触发时必定 reject，WebView 里甚至可能根本没有这个 API。
 * 如果那时候只弹一句"读不到剪贴板"，这条路就废了 ——
 * 而它恰恰是"文件打不开"时唯一的备用通道。
 *
 * 所以读不到就**换成手动粘贴**：一个 textarea + 确定，用户把内容贴进来，
 * 后面的解析流程一模一样（importer.analyze 吃 { text }）。
 */
export function askPasteText(opt) {
  const p = opt || {}
  if (dialogState.paste.show) settlePaste(null)
  dialogState.paste.show = true
  dialogState.paste.title = String(p.title || '粘贴账单')
  dialogState.paste.message = String(p.message || '')
  dialogState.paste.placeholder = String(p.placeholder || '把表格（含表头那一行）粘贴到这里')
  dialogState.paste.value = String(p.value || '')
  dialogState.paste.confirmText = String(p.confirmText || '使用这段内容')
  dialogState.paste.cancelText = String(p.cancelText || '取消')
  dialogState.paste.hint = String(p.hint || '')
  return new Promise(function (resolve) {
    pasteResolver = function (text) { resolve(text) }
  })
}

export function setPasteValue(v) {
  dialogState.paste.value = String(v == null ? '' : v)
}

function settlePaste(text) {
  dialogState.paste.show = false
  const r = pasteResolver
  pasteResolver = null
  if (r) r(text)
}

export function acceptPaste() {
  const text = String(dialogState.paste.value || '')
  settlePaste(text.trim() ? text : null)
}

export function cancelPaste() { settlePaste(null) }

// ---------------------------------------------------------------------------
// 桥接层 delegate
// ---------------------------------------------------------------------------

/**
 * UI delegate：wx.showToast / showModal / showActionSheet 全落到上面三个函数上。
 * 形状见 wx-bridge.js 的 `delegates.ui`：{ toast, modal, actionSheet }。
 */
export const uiDelegate = {
  toast: function (p) { return showToast(p) },
  modal: function (p) { return showModal(p) },
  actionSheet: function (p) { return showActionSheet(p) }
}

/**
 * 剪贴板 delegate：形状 { read() → Promise<string> }。
 *
 * 顺序是"先试系统剪贴板，不行就请用户手动粘贴"。**不静默返回空串** ——
 * 导入页把空串当作"剪贴板是空的"来提示，而这里根本没有"剪贴板空"这回事，
 * 有的只是"读不到"。给空串会让用户以为自己的剪贴板真的空了。
 */
export const clipboardDelegate = {
  read: async function () {
    let text = ''
    let why = ''
    try {
      const nav = globalThis.navigator
      if (nav && nav.clipboard && typeof nav.clipboard.readText === 'function') {
        text = String((await nav.clipboard.readText()) || '')
      } else {
        why = '当前环境不支持读剪贴板'
      }
    } catch (e) {
      why = (e && e.message) ? e.message : '没有剪贴板权限'
    }

    if (text.trim()) return text

    const pasted = await askPasteText({
      title: '从剪贴板粘贴',
      message: (why ? '没能直接读取剪贴板（' + why + '）。' : '剪贴板里没有文字。') +
        '把账单表格（含表头那一行）复制好，粘贴到下面这个框里，效果是一样的。',
      hint: '粘贴进来的内容和从文件导入走的是同一条解析流程。'
    })
    if (pasted === null) throw new Error('cancel')
    return pasted
  },

  write: async function (text) {
    const nav = globalThis.navigator
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      await nav.clipboard.writeText(String(text == null ? '' : text))
      return
    }
    throw new Error('当前环境不支持写剪贴板')
  }
}

/** 键盘：Enter 确认 / Esc 取消。App.vue 挂上（没有键盘的环境自然什么都不做） */
export function handleGlobalKey(evt) {
  if (!evt || !evt.key) return
  if (dialogState.paste.show) {
    // 粘贴弹层里 Enter 是**换行**（那是个大文本框），只有 Esc 取消
    if (evt.key === 'Escape') { evt.preventDefault(); cancelPaste() }
    return
  }
  if (dialogState.sheet.show) {
    if (evt.key === 'Escape') { evt.preventDefault(); cancelSheet(); return }
    const n = Number(evt.key)
    if (n >= 1 && n <= dialogState.sheet.itemList.length) {
      evt.preventDefault()
      pickSheetItem(n - 1)
    }
    return
  }
  if (dialogState.modal.show) {
    if (evt.key === 'Enter') { evt.preventDefault(); acceptModal() }
    else if (evt.key === 'Escape') { evt.preventDefault(); cancelModal() }
  }
}

/**
 * 有没有模态层开着。
 * App.vue 的 Esc=返回 要靠它判断 —— 否则"弹层里按 Esc"会先把页面退掉，
 * 弹层留在原地（那个画面看起来就像应用坏了）。
 */
export function anyDialogOpen() {
  return !!(dialogState.modal.show || dialogState.sheet.show || dialogState.paste.show)
}

export default {
  dialogState,
  showToast,
  hideToast,
  dismissToast,
  showModal,
  showActionSheet,
  askPasteText,
  setPasteValue,
  acceptModal,
  cancelModal,
  pickSheetItem,
  cancelSheet,
  acceptPaste,
  cancelPaste,
  handleGlobalKey,
  anyDialogOpen,
  uiDelegate,
  clipboardDelegate
}
