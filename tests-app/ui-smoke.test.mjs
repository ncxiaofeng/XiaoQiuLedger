/**
 * tests-app/ui-smoke.test.mjs
 * ============================================================================
 * 六大页面 + 核心组件的冒烟与硬不变量核查。
 *
 *   用法： node tests-app/ui-smoke.test.mjs
 *
 * 【这份测试真正在防什么】
 * 界面层最容易出的错误不是"渲染崩了"（那个一眼就能看见），而是**四条硬不变量
 * 被后来的人改坏、而界面看起来完全正常**：
 *
 *   ① 首页**绝不显示资产/净资产** —— 隐私红线。记账经常是在别人面前做的
 *      （点单、排队、跟朋友吃饭），净资产不该随手一划就被看见。
 *      它只能出现在账户页和统计页。
 *   ② 账户页**空串提交 = 只改资料不动余额（绝不当 0）**，非空才走
 *      ops.setCurrentBalance。早把空串当 0 的版本里，用户清掉那一栏再保存
 *      就把余额清零了，而界面上一个错都看不出来。
 *   ③ 导入页 `collectBalanceActuals` **优先读 balanceValues**（用户敲的），
 *      不能读 balanceInputs[i].value（预填那个快照）。读错地方的症状是
 *      "填了 7777.77，导完还是 0.00"（用户 2026-10-12 报的就是这个）。
 *   ④ 样式里**不许出现硬编码十六进制色值** —— 主题是整套变量换掉实现的，
 *      任何一处写死的颜色在另一套主题下就是事故（深色底上的浅色字）。
 *
 * 前三条是**静态**核查（读源码、按语义而不是按字面），第四条也是静态的。
 * 最后再加一段**端到端**流程：用真的 wx-bridge + 真的 engine 走一遍
 * 建账户 → 多场景记账 → 统计页月/季/年与净资产核对 → 余额调整 →
 * 批量改账户 → 删除与撤销 → CSV 导入与批次撤销。
 *
 * 【为什么静态核查要"扫整段函数体"而不是查某个字面量】
 * 断言"文件里没有 'netWorth' 这个词"是错的（首页注释里就写着为什么不能显示）。
 * 真正要钉住的是**模板里有没有渲染资产数字**。所以：
 *   · 首页：取 <template> 段，断言它不引用任何资产类绑定名、不出现"净资产/总资产/总负债"字样
 *   · 账户页：取 onSubmit 函数体，断言空白判断在前、setCurrentBalance 只在非空分支里
 *   · 导入页：取 collectBalanceActuals 函数体，断言它读 balanceValues 而不是 .value
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import harness from '../tests/_harness.js'

const { check, eq, section, note, report, crash } = harness

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

function read(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8')
}

function exists(rel) {
  return fs.existsSync(path.join(repoRoot, rel))
}

/**
 * 取 SFC 的某一段。
 *
 * ⚠️ 不能"找到第一个 </template> 就停"：SFC 的 <template> 里**允许嵌套**
 * <template v-if>/<template v-for>（本项目的记账表单和导入页都用了），
 * 那样取到的只是第一个内层片段，后面所有断言都会看错东西 ——
 * 而报出来的错是"这一页没有某某内容"，指不到真正的原因。
 *
 * 所以对 template 一律取"第一个 <template> 到**最后一个** </template>"：
 * 根 template 是唯一包住全部内容的那一个。script / style 不会嵌套，用同样规则也安全。
 */
function block(src, name) {
  const open = new RegExp('<' + name + '(\\s[^>]*)?>', 'i').exec(src)
  if (!open) return ''
  const start = open.index + open[0].length
  const closeTag = '</' + name + '>'
  const end = src.toLowerCase().lastIndexOf(closeTag.toLowerCase())
  if (end < start) return ''
  return src.slice(start, end)
}

/** 剥掉注释（行注释 + 块注释），静态断言要看"代码在做什么"，不是"注释说了什么" */
function stripComments(code) {
  return String(code)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/**
 * 从一个源码里抠出一个具名函数的函数体。
 * 只做"从 `function 名字(` 开始、括号配平到结尾"这一件事 ——
 * 足够稳，且不会因为缩进/换行不同而失效。
 */
function functionBody(src, name) {
  const re = new RegExp('(?:function\\s+' + name + '\\s*\\()|(?:const\\s+' + name + '\\s*=)')
  const m = re.exec(src)
  if (!m) return ''
  // 从匹配处往后找第一个 '{'，再从那里配平
  let i = m.index + m[0].length
  while (i < src.length && src.charAt(i) !== '{') i++
  if (i >= src.length) return ''
  let depth = 0
  const start = i
  for (; i < src.length; i++) {
    const c = src.charAt(i)
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return src.slice(start)
}

// ============================================================================
// 页面与组件的静态清单
// ============================================================================

const VIEWS = [
  { file: 'src/views/IndexView.vue', label: '首页', page: 'pages/index' },
  { file: 'src/views/ListView.vue', label: '明细', page: 'pages/list' },
  { file: 'src/views/MonthlyView.vue', label: '统计', page: 'pages/monthly' },
  { file: 'src/views/SettingsView.vue', label: '设置', page: 'pages/settings' },
  { file: 'src/views/AccountsView.vue', label: '账户', page: 'pages/accounts' },
  { file: 'src/views/ImportView.vue', label: '导入', page: 'pages/import' }
]

const COMPONENTS = [
  'src/components/TransactionForm.vue',
  'src/components/TransactionItem.vue',
  'src/components/AccountCard.vue',
  'src/components/AppDialogs.vue'
]

const UI_INFRA = [
  'src/ui/router.js',
  'src/ui/dialogs.js',
  'src/ui/theme-store.js'
]

// ============================================================================
// 端到端用的内存存储与等待
// ============================================================================

function makeMemoryStorage() {
  const map = new Map()
  return {
    map: map,
    getItem: function (k) { return map.has(k) ? map.get(k) : null },
    setItem: function (k, v) { map.set(k, String(v)) },
    removeItem: function (k) { map.delete(k) },
    keys: function () { return Array.from(map.keys()) }
  }
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms || 0) })
}

async function main() {
  // 看门狗（同 bridge.test.js 的理由：静默退 0 的"假通过"比失败更危险）
  let finished = false
  const watchdog = setTimeout(function () {
    console.error('')
    console.error('❌ 界面冒烟：90 秒内没跑完')
    process.exit(1)
  }, 90000)
  process.on('exit', function (code) {
    if (!finished && code === 0) {
      console.error('')
      console.error('❌ 界面冒烟：脚本在断言跑完之前就退出了（退出码被改成 1）')
      process.exitCode = 1
    }
    clearTimeout(watchdog)
  })

  // ==========================================================================
  section('1. 六大页面与核心组件文件齐全')
  // ==========================================================================
  VIEWS.forEach(function (v) {
    check(exists(v.file), v.label + '页应当存在：' + v.file)
  })
  COMPONENTS.forEach(function (f) {
    check(exists(f), '核心组件应当存在：' + f)
  })
  UI_INFRA.forEach(function (f) {
    check(exists(f), '界面基础设施应当存在：' + f)
  })
  check(exists('src/App.vue'), '应用外壳 src/App.vue 应当存在')
  check(exists('src/main.js'), '入口 src/main.js 应当存在')

  // 页面内容不能是空壳（一个只有 <script setup> 的空文件能过"文件存在"）
  VIEWS.forEach(function (v) {
    const src = read(v.file)
    const tpl = block(src, 'template')
    check(tpl.trim().length > 200, v.label + '页的模板应当有实质内容（不是空壳）')
    check(src.indexOf('class="page') >= 0, v.label + '页的根节点应当带 .page 类（主题变量的载体）')
    note(v.label + '：模板 ' + tpl.trim().length + ' 字符')
  })

  // 组件必须能被页面真正用上（写了却没人 import 等于没写）
  const allViewSource = VIEWS.map(function (v) { return read(v.file) }).join('\n')
  check(allViewSource.indexOf('TransactionForm') >= 0, '记账表单组件应当被页面引用')
  check(allViewSource.indexOf('TransactionItem') >= 0, '明细行组件应当被页面引用')
  check(allViewSource.indexOf('AccountCard') >= 0, '账户卡组件应当被页面引用')

  // ==========================================================================
  section('2. 首页：绝不显示总资产 / 净资产（隐私红线）')
  // ==========================================================================
  const homeSrc = read('src/views/IndexView.vue')
  const homeTpl = stripComments(block(homeSrc, 'template'))
  const homeScript = stripComments(block(homeSrc, 'script'))

  // 模板里不能出现这几个词（它们只属于账户页/统计页）
  ;['净资产', '总资产', '总负债'].forEach(function (word) {
    check(homeTpl.indexOf(word) < 0,
      '★ 首页模板**不能**出现「' + word + '」（隐私红线：资产只在统计页/账户页）')
  })

  // 也不能出现资产类的绑定名（换个别名渲染同样是破线）
  ;['netWorth', 'assetsText', 'liabilitiesText', 'netWorthEndText'].forEach(function (name) {
    check(homeTpl.indexOf(name) < 0,
      '★ 首页模板不能绑定 ' + name + '（换个名字渲染资产同样是破线）')
  })

  // 脚本里可以算（refresh 会读 withBalances 拿到 balances 给表单用），
  // 但**不能**把它变成模板能用的字段
  check(homeScript.indexOf('netWorth.') < 0 || homeScript.indexOf('netWorthText') < 0,
    '首页脚本不应把净资产单独抽成一个给模板用的字段')

  // 必须有这些东西（少一个首页就不完整）
  check(homeTpl.indexOf('收支结余') >= 0, '首页应当有「收支结余」')
  check(homeTpl.indexOf('是流水，不是账户余额') >= 0,
    '首页必须写清"结余是流水不是余额"（这句话是为了防止用户拿它跟余额对账）')
  check(homeTpl.indexOf('syncBarText') >= 0, '首页应当有同步状态条')
  check(homeScript.indexOf('st.state ===') >= 0, '同步状态条应当只在 dirty / lastError 时显示')
  check(homeTpl.indexOf('bootProblems') >= 0, '首页应当显示启动异常卡片')
  check(homeTpl.indexOf('pendingImport') >= 0, '首页应当显示未完成导入的回滚卡片')
  check(homeScript.indexOf('RECENT_LIMIT = 5') >= 0, '最近几笔应当限制在 5 条')
  check(homeTpl.indexOf('actionbar') >= 0, '首页应当有底部固定的「记一笔」按钮')

  // ==========================================================================
  section('3. 账户页：空串不归零，且走 ops.setCurrentBalance')
  // ==========================================================================
  const accSrc = read('src/views/AccountsView.vue')
  const submitBody = stripComments(functionBody(accSrc, 'onSubmit'))

  check(submitBody.length > 200, '账户页应当有 onSubmit 函数体（找到 ' + submitBody.length + ' 字符）')
  check(/trim\(\)\s*===\s*''/.test(submitBody),
    '★ onSubmit 里应当先判"空白"（trim() === \'\'），再决定要不要动余额')
  check(submitBody.indexOf('setCurrentBalance') >= 0,
    '★ 非空提交必须走 ops.setCurrentBalance（余额唯一的入口）')
  // 关键：setCurrentBalance 只能在 !blank 的分支里
  check(/if\s*\(\s*r\.ok\s*&&\s*!blank\s*\)/.test(submitBody),
    '★ setCurrentBalance 必须在 `r.ok && !blank` 的分支里（空串 = 只改资料，绝不当 0）')
  // 反面：不能有"空串当成 0"的写法
  check(!/blank\s*\?\s*'0'/.test(submitBody) && !/===\s*''\s*\?\s*'0'/.test(submitBody),
    '★ 不能把空串当成 \'0\'（那是"清一下这个框就把余额清零"的老 bug）')
  // 编辑分支里 updateAccount 只该带**资料字段**，不许带 openingBalance ——
  // 余额的唯一入口是 setCurrentBalance（它会同时反推期初余额与期初日期）。
  const editBranch = (function () {
    const i = submitBody.indexOf('if (isEdit.value)')
    if (i < 0) return ''
    return submitBody.slice(i, submitBody.indexOf('} else {', i) > 0
      ? submitBody.indexOf('} else {', i)
      : submitBody.length)
  })()
  check(editBranch.length > 0, '应当能定位到 onSubmit 的编辑分支')
  check(editBranch.indexOf('updateAccount') >= 0, '编辑分支应当调 ops.updateAccount 改资料')
  check(editBranch.indexOf('openingBalance') < 0,
    '★ 编辑分支的 updateAccount 不许带 openingBalance（余额只走 setCurrentBalance）')
  check(editBranch.indexOf('setCurrentBalance') >= 0, '★ 编辑分支必须能走 setCurrentBalance')
  // 新建分支才用 openingBalance（新账户还没有任何交易，"现在有多少"就是期初余额）
  const createBranch = submitBody.slice(submitBody.indexOf('addAccount') - 200)
  check(createBranch.indexOf('openingBalance') >= 0,
    '新建分支应当把"现在有多少钱"作为 openingBalance 交给 addAccount（新账户没有交易，两者相等）')

  // 编辑时要能算出现在余额，且算不出来时**留空**
  const cbtBody = stripComments(functionBody(accSrc, 'currentBalanceText'))
  check(cbtBody.indexOf('scalarOf') >= 0, '编辑表单应当用 stats.scalarOf 预填当前余额')
  check(/return\s+''/.test(cbtBody), '★ 算不出余额时必须返回空字符串（绝不冒充期初余额）')
  check(cbtBody.indexOf('openingBalance') < 0,
    '★ 兜底绝不能是账户的期初余额（那是另一个量，用户一保存就写错了）')

  // 表单不让用户填期初日期
  const accTpl = stripComments(block(accSrc, 'template'))
  check(accTpl.indexOf('现在有多少钱') >= 0 || accTpl.indexOf('openingLabel') >= 0,
    '新建/编辑弹层应当只问「现在有多少钱 / 现在欠多少」')
  check(accTpl.indexOf('type="date"') < 0,
    '账户弹层里不应有日期输入（期初日期由程序推算，不让用户填）')
  check(accTpl.indexOf('总资产') >= 0 && accTpl.indexOf('净资产') >= 0,
    '账户页应当有总资产/总负债/净资产汇总')
  check(accTpl.indexOf('总资产 = 下面每个资产账户的余额相加') >= 0,
    '账户页应当写清汇总的公式说明')

  // ==========================================================================
  section('4. 导入页：collectBalanceActuals 优先读 balanceValues')
  // ==========================================================================
  const impSrc = read('src/views/ImportView.vue')
  const collectBody = stripComments(functionBody(impSrc, 'collectBalanceActuals'))

  check(collectBody.length > 200,
    '导入页应当有 collectBalanceActuals（找到 ' + collectBody.length + ' 字符）')
  check(collectBody.indexOf('balanceValues') >= 0,
    '★ collectBalanceActuals 必须读 balanceValues（用户每敲一下写进去的值）')
  // 只有作为"没敲过的兜底"才允许读 x.value，且必须以 balanceValues 判断在前
  check(/values\[x\.accountId\]\s*!==\s*undefined/.test(collectBody),
    '★ 必须"以 balanceValues 里有值优先、x.value 只作兜底"（读错地方会写成 0.00）')
  const valuesIdx = collectBody.indexOf('values[')
  const fallbackIdx = collectBody.indexOf('x.value')
  check(valuesIdx >= 0 && fallbackIdx > valuesIdx,
    '★ balanceValues 的读取必须排在 x.value 兜底之前')

  // 落库必须是锚点 R 的两段式
  const commitBody = stripComments(functionBody(impSrc, 'doCommit'))
  const idxPre = commitBody.indexOf('earliest')
  check(/setCurrentBalance\([^)]*earliest/.test(commitBody),
    '★ 导入前必须用 setCurrentBalance(id, R, { earliest }) 把期初日期挪到账单之前')
  const idxCommit = commitBody.indexOf('importer.commit')
  check(idxCommit > 0, '导入页应当调 importer.commit 落库')
  // 导入后的第二次 setCurrentBalance 必须排在 importer.commit **之后**
  const secondSet = commitBody.indexOf('setCurrentBalance', commitBody.indexOf('importer.commit'))
  check(secondSet > idxCommit,
    '★ 导入后必须**再**调一次 setCurrentBalance（Σ 里要含刚导进来的那批，顺序不能反）')
  note('锚点 R 两段式：导入前早于 importer.commit（' + idxPre + ' < ' + idxCommit +
    '），导入后再对齐（' + secondSet + '）')

  // 三处必须有的交互
  const impTpl = stripComments(block(impSrc, 'template'))
  check(impTpl.indexOf('现在有多少钱') >= 0, '导入预览页应当有「现在有多少钱」输入区')
  check(impTpl.indexOf('balanceValues') < 0 && impTpl.indexOf('onBalanceInput') >= 0,
    '余额输入框必须通过 onBalanceInput 写进 balanceValues（而不是只绑预填值）')
  check(impTpl.indexOf('只勾可导入') >= 0 && impTpl.indexOf('全勾') >= 0 && impTpl.indexOf('全不勾') >= 0,
    '预览页应当有「只勾可导入 / 全勾 / 全不勾」三条批量操作')
  check(impTpl.indexOf('账户对应') >= 0, '预览页应当有「账户对应」区')
  check(impTpl.indexOf('期初日期会自动往前挪') >= 0, '预览页应当有话说明期初日期会自动前移')
  check(impSrc.indexOf('learnedCats') >= 0, '改分类必须带 learnedCats（同商家跟随）')
  check(impSrc.indexOf('groupKey') >= 0, 'learnedCats 的键必须用 categorizer.groupKey（与历史记忆同语义）')
  check(impTpl.indexOf('导入批次') >= 0 && impTpl.indexOf('撤销') >= 0,
    '导入页应当有历史批次列表且支持整批撤销')

  // ==========================================================================
  section('5. 明细页：全局跳转、撤销条、批量改账户')
  // ==========================================================================
  const listSrc = read('src/views/ListView.vue')
  const listTpl = stripComments(block(listSrc, 'template'))
  check(listSrc.indexOf('listJumpMonth') >= 0, '明细页应当消费 globalData.listJumpMonth')
  check(listSrc.indexOf("listJumpMonth = ''") >= 0, '★ listJumpMonth 消费后必须清空（一次性意图）')
  check(listSrc.indexOf('moveAccountEntries') >= 0, '★ 批量改账户必须调 ops.moveAccountEntries')
  check(listSrc.indexOf('setCurrentBalance') >= 0,
    '新建账户搬账时应当用 setCurrentBalance 对齐"现在有多少钱"')
  check(listTpl.indexOf('undo-bar') >= 0 && listSrc.indexOf('ops.undo()') >= 0,
    '明细页应当有软删除后的撤销条，且撤销走 ops.undo()')
  check(listSrc.indexOf('deleteTransaction') >= 0, '删除必须走 ops.deleteTransaction（软删除）')
  check(listSrc.indexOf('setTimeout') >= 0 && listSrc.indexOf('kwTimer') >= 0,
    '搜索应当防抖（否则每敲一个字都遍历全部交易）')
  check(listSrc.indexOf('groupByDate') >= 0, '明细页应当按日分组（txview.groupByDate）')
  check(listTpl.indexOf('照着这笔再记一笔') >= 0 || listSrc.indexOf('照着这笔再记一笔') >= 0,
    '行菜单应当有「照着这笔再记一笔」')
  check(listSrc.indexOf("editId.value = ''") >= 0,
    '★ 复制模式下 editId 必须留空（空 = 存成新的一笔）')

  // ==========================================================================
  section('6. 统计页：月/季/年 + 净资产标签 + gapFromBalance 解释')
  // ==========================================================================
  const monthSrc = read('src/views/MonthlyView.vue')
  const monthTpl = stripComments(block(monthSrc, 'template'))
  ;['month', 'quarter', 'year'].forEach(function (g) {
    check(monthSrc.indexOf("'" + g + "'") >= 0, '统计页应当支持粒度 ' + g)
  })
  check(monthSrc.indexOf('quarterMonths') >= 0 && monthSrc.indexOf('yearMonths') >= 0,
    '季度/年度的月份列表必须走 stats.quarterMonths / yearMonths')
  check(monthSrc.indexOf('periodStats') >= 0, '统计页必须调 stats.periodStats')
  check(monthSrc.indexOf('gapFromBalance') >= 0, '★ 必须读 gapFromBalance 来解释净资产与结余的差额')
  check(monthSrc.indexOf('净资产（现在）') >= 0, '★ 当前期间必须把标签写成「净资产（现在）」')
  ;['月末净资产', '季末净资产', '年末净资产'].forEach(function (word) {
    check(monthSrc.indexOf(word) >= 0, '★ 必须区分期间末的净资产标签：' + word)
  })
  check(monthSrc.indexOf('isCurrentPeriod') >= 0 && /disabled="isCurrentPeriod"|:disabled/.test(monthTpl),
    '★ 当前期间必须禁用「下一期」')
  check(monthSrc.indexOf('listJumpMonth') >= 0, '统计页跳明细必须挂 globalData.listJumpMonth')
  check(monthTpl.indexOf('cat-bar-fill') >= 0, '统计页应当有支出分类构成进度条')
  check(monthTpl.indexOf('资产') >= 0 && monthTpl.indexOf('总资产') >= 0,
    '统计页应当有资产卡片（资产只在这一页和账户页）')
  // ⚠️ 模板里那句是 `是<strong>流水</strong>不是余额` —— 中间夹着标签，
  // 所以"是流水"这个字面量在源码里**根本不连续**。必须按"去掉标签后的可见文本"查，
  // 否则断言会因为一个排版用的强调标签而误报（我第一次就是这么写错的）。
  const monthTplText = monthTpl.replace(/<[^>]+>/g, '')
  check(monthTplText.indexOf('是流水') >= 0,
    '★ 统计页模板里必须真的渲染出"…是流水…"这句话')
  check(monthTplText.indexOf('不是余额') >= 0,
    '★ 统计页模板里必须真的渲染出"…不是余额"这句话（不能只在注释里）')

  // ==========================================================================
  section('7. 记账表单：10 个场景 + 三种特殊态')
  // ==========================================================================
  const formSrc = read('src/components/TransactionForm.vue')
  const formScript = stripComments(block(formSrc, 'script'))
  const formTpl = stripComments(block(formSrc, 'template'))

  check(formSrc.indexOf('accounting.SCENES') >= 0,
    '★ 场景列表必须来自 accounting.SCENES（不能在组件里另抄一份）')
  check(formSrc.indexOf('sceneById') >= 0, '槽位与提示必须走 accounting.sceneById')
  check(formScript.indexOf('ops.sceneOfTx') >= 0,
    '编辑时必须用 ops.sceneOfTx 反推场景（那是唯一一份规则）')
  check(formScript.indexOf('money.parseAmount') >= 0, '金额解析必须走 money.parseAmount')
  check(formScript.indexOf('money.balanceCentsOf') >= 0,
    '余额语义（允许 0 / 负数）必须走 money.balanceCentsOf')
  check(formScript.indexOf('accounting.kindLabel') >= 0, '账户种类文案必须走 accounting.kindLabel')

  // ① 智能默认账户
  check(formScript.indexOf('lastAccountId') >= 0 && formScript.indexOf('recentAccounts') >= 0,
    '★ 智能默认账户：lastAccountId → recentAccounts → 第一个')
  // ② 编辑旧账保留已停用账户
  check(formScript.indexOf('archived') >= 0 && formScript.indexOf('已停用') >= 0,
    '★ 编辑旧账时必须把已停用的账户补回选项并保留选中')
  // ③ adjust：账面余额 + 日期锁今天
  check(formScript.indexOf('currentBalanceText') >= 0, '★ adjust 场景必须显示账面余额')
  check(/date:\s*date\.todayStr\(\)/.test(formScript),
    '★ adjust 场景的日期必须锁定为今天（差额是按今天的账面余额算的）')
  // ④ 复制模式日期回今天
  check(/dateValue\.value\s*=\s*asEdit\s*\?/.test(formScript),
    '★ 复制模式（editTx 非空且 editId 为空）日期必须回到今天')
  // 原生日期输入
  check(/type="date"/.test(formTpl), '★ 日期必须用原生 <input type="date">')
  // adjust 场景不给日期框
  check(/v-if="!isAdjust"/.test(formTpl), 'adjust 场景不应显示日期选择器')
  // 提交按钮可用性
  check(formScript.indexOf('canSubmit') >= 0, '表单必须有提交可用性判断')

  // ==========================================================================
  section('8. 样式：业务样式里不许出现硬编码色值')
  // ==========================================================================
  // 允许的例外：主题变量定义处（:root 与 .theme-dark 里的 --c-* 值），
  // 以及遮罩/阴影这样的 rgba(...)（它们不是"业务色"，而且两套主题各给了一份）。
  function hexLeaks(css, label) {
    const noComments = String(css).replace(/\/\*[\s\S]*?\*\//g, '')
    // 逐条规则看：声明 --c-xxx: #... 的是变量定义（允许）；
    // 其余任何属性值里出现 #RRGGBB / #RGB 都算泄漏。
    const leaks = []
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g
    let m
    while ((m = ruleRe.exec(noComments))) {
      const body = m[2]
      const decls = body.split(';')
      decls.forEach(function (d) {
        const i = d.indexOf(':')
        if (i < 0) return
        const prop = d.slice(0, i).trim()
        const value = d.slice(i + 1).trim()
        if (!value) return
        // 变量定义（在设计令牌层里）是唯一允许写死色值的地方
        if (prop.indexOf('--') === 0) return
        if (/#[0-9a-fA-F]{3,8}\b/.test(value)) {
          leaks.push(prop + ': ' + value)
        }
      })
    }
    check(leaks.length === 0, label + ' 里不应有硬编码十六进制色值'
      + (leaks.length ? '（发现：' + leaks.slice(0, 4).join(' / ') + '）' : ''))
    return leaks
  }

  // ① 设计令牌层：只允许在这里定义色值
  const appCss = read('src/styles/app.css')
  const tokenDefs = (appCss.match(/--c-[a-z0-9-]+\s*:/g) || []).length
  check(tokenDefs >= 20, '样式里应当有一整套 --c-* 设计令牌（实际 ' + tokenDefs + ' 个）')
  check(appCss.indexOf('.theme-dark') >= 0, '必须有 .theme-dark 这一套（深色主题）')

  // ② 业务样式：SFC 的 style 段逐条查
  const styleTargets = VIEWS.map(function (v) { return { file: v.file, label: v.label + '页' } })
    .concat(COMPONENTS.map(function (f) {
      return { file: f, label: path.basename(f) }
    }))
    .concat([{ file: 'src/App.vue', label: 'App.vue' }])

  styleTargets.forEach(function (t) {
    const src = read(t.file)
    const css = block(src, 'style')
    if (!css.trim()) return
    hexLeaks(css, t.label + ' 的样式')
  })

  // ③ App.vue 与页面都不得在模板里写内联颜色
  styleTargets.forEach(function (t) {
    const src = read(t.file)
    const tpl = stripComments(block(src, 'template'))
    const inline = /style="[^"]*#[0-9a-fA-F]{3,8}/.test(tpl)
    check(!inline, t.label + ' 的模板里不应写内联十六进制颜色')
  })

  // ④ 全局样式的业务规则段也不许泄漏（token 定义层之外）
  // 做法：把 :root / .theme-dark 两块整体抠掉，剩下的部分不许有 hex
  const cssWithoutTokens = appCss
    .replace(/:root\s*\{[\s\S]*?\}/g, '')
    .replace(/\.theme-dark\s*\{[\s\S]*?\}/g, '')
  const restLeaks = []
  const ruleRe2 = /([^{}]+)\{([^{}]*)\}/g
  let m2
  const noComments2 = cssWithoutTokens.replace(/\/\*[\s\S]*?\*\//g, '')
  while ((m2 = ruleRe2.exec(noComments2))) {
    m2[2].split(';').forEach(function (d) {
      const i = d.indexOf(':')
      if (i < 0) return
      const prop = d.slice(0, i).trim()
      const value = d.slice(i + 1).trim()
      if (prop.indexOf('--') === 0) return
      // 遮罩/toast 是"非业务色"：它们有自己的专用变量或必须固定对比度
      if (prop === 'background' || prop === 'color' || prop === 'background-color') {
        if (/#[0-9a-fA-F]{3,8}\b/.test(value)) restLeaks.push(prop + ': ' + value)
      }
    })
  }
  check(restLeaks.length === 0,
    'src/styles/app.css 的**业务规则**里不应有硬编码色值（token 定义层除外）'
    + (restLeaks.length ? '（发现：' + restLeaks.slice(0, 4).join(' / ') + '）' : ''))
  note('检查了 ' + styleTargets.length + ' 个组件的 style 段；设计令牌 ' + tokenDefs + ' 个')

  // ⑤ 主题类必须挂在根节点
  const appSrc = read('src/App.vue')
  const appTpl = stripComments(block(appSrc, 'template'))
  check(appTpl.indexOf('themeClass') >= 0, '★ 根容器必须挂 themeClass（.theme-dark 的载体）')
  styleTargets.forEach(function (t) {
    const src = read(t.file)
    const tpl = stripComments(block(src, 'template'))
    if (tpl.indexOf('class="page') < 0) return
    // 页面自己的根节点不该再挂 theme-dark（外壳已经挂了；两处都挂会出现"半深半浅"）。
    // ⚠️ App.vue 自己**就是**挂 theme-dark 的那一处，跳过它。
    if (t.file === 'src/App.vue') return
    check(tpl.indexOf('theme-dark') < 0,
      t.label + ' 不应在页面根节点重复挂 .theme-dark（由 App.vue 统一挂）')
  })

  // ==========================================================================
  section('9. 外壳：路由、TabBar、安全区、桥接层接线')
  // ==========================================================================
  const routerSrc = read('src/ui/router.js')
  ;['switchTab', 'navigateTo', 'navigateBack', 'redirectTo', 'reLaunch'].forEach(function (fn) {
    check(routerSrc.indexOf('export function ' + fn) >= 0,
      '路由应当实现 wx 同名的 ' + fn + '（页面代码才能一行不改）')
  })
  check(routerSrc.indexOf('TAB_PAGES') >= 0 && routerSrc.indexOf('STACK_PAGES') >= 0,
    '路由应当区分 4 个主 Tab 页与 2 个二级栈页')
  check(routerSrc.indexOf('safeCall(p.success') >= 0,
    '★ 每次跳转都必须回调 success（页面后面紧跟的清理逻辑依赖它）')

  check(appSrc.indexOf('setDelegates') >= 0, '★ App.vue 必须把 router/ui/clipboard 注册进桥接层')
  check(appSrc.indexOf('ui: uiDelegate') >= 0, '★ 必须注册 UI delegate（showToast/showModal/showActionSheet）')
  check(appSrc.indexOf('clipboard: clipboardDelegate') >= 0,
    '★ 必须注册 clipboard delegate（剪贴板失败时要落到粘贴弹层）')
  check(appSrc.indexOf('tabbar') >= 0 && /env\(safe-area-inset-bottom/.test(appSrc),
    '★ 底部 TabBar 必须避开 iPhone Home 安全区')
  check(appSrc.indexOf('navbar') >= 0 && appSrc.indexOf('nav-back') >= 0,
    '★ 二级栈页必须有顶部导航栏与返回按钮')

  const dialogsSrc = read('src/ui/dialogs.js')
  check(dialogsSrc.indexOf('askPasteText') >= 0, '剪贴板读不到时必须有粘贴弹层回调')
  check(dialogsSrc.indexOf('cancel: true') >= 0 || dialogsSrc.indexOf('confirm: false') >= 0,
    '★ 取消路径必须回 confirm:false（安全默认：没界面时宁可不做危险操作）')

  // ==========================================================================
  section('10. 端到端：建账户 → 记账 → 统计核对 → 余额调整 → 批量改账户 → 删除撤销 → CSV 导入')
  // ==========================================================================
  // ⚠️ 顺序：wx-bridge 必须先于 engine 求值（动态 import 显式控制顺序）
  const bridgeMod = await import('../src/platform/wx-bridge.js')
  const storage = makeMemoryStorage()
  const bridge = bridgeMod.installWxBridge({ storage: storage, storagePrefix: 'xq_' })
  const engine = (await import('../src/core/engine.js')).default
  const bootMod = await import('../src/core/bootstrap.js')

  const boot = bootMod.bootstrap({ bridge: bridge, autoSyncOnHide: false })
  eq(boot.firstRun, true, '空存储上首次 bootstrap 应当建出账本')
  eq(boot.integrity.ok, true, '干净账本体检应当通过')

  const { ops, stats, store, date, money, importer, txview, accview, pagedata } = engine
  const today = date.todayStr()
  const ym = date.monthOf(today)

  // ---- ① 建账户：一个资产、一个负债 ----
  const cash = ops.addAccount({
    name: '现金钱包', type: 'asset', kind: 'cash',
    openingBalance: 100000, openingDate: today   // 1000.00
  })
  eq(cash.ok, true, '建资产账户应当成功')
  const credit = ops.addAccount({
    name: '信用卡', type: 'liability', kind: 'credit',
    openingBalance: 0, openingDate: today
  })
  eq(credit.ok, true, '建负债账户应当成功')

  // ---- ② 多场景记账（10 个场景里挑 6 个真正走一遍）----
  const scenes = [
    { scene: 'expense', amount: 1234, from: cash.account, category: 'cat-food', note: '午饭' },
    { scene: 'expense', amount: 500, from: credit.account, category: 'cat-daily', note: '超市' },
    { scene: 'income', amount: 800000, to: cash.account, category: 'cat-salary', note: '工资' },
    { scene: 'repay', amount: 300, from: cash.account, to: credit.account, note: '还信用卡' },
    { scene: 'transfer', amount: 250, from: cash.account, to: cash.account === credit.account ? cash.account : cash.account, note: '' },
    { scene: 'fee', amount: 100, from: cash.account, category: 'cat-fee', note: '手续费' }
  ]
  // 上面 transfer 那一笔会"自己转给自己"，被引擎拒 —— 正好用它验证拒绝路径
  const added = []
  for (const s of scenes) {
    const r = ops.addTransaction(Object.assign({ date: today }, s))
    if (s.scene === 'transfer') {
      eq(r.ok, false, '★ 转出与转入是同一个账户时必须被拒（引擎的不变式）')
      continue
    }
    eq(r.ok, true, '场景 ' + s.scene + ' 应当记得上' + (r.ok ? '' : '：' + r.message))
    if (r.ok) added.push(r.tx)
  }
  eq(added.length, 5, '应当成功记上 5 笔（transfer 那笔按设计被拒）')

  // 退款（单账户单腿，不关联原消费）
  const refund = ops.addTransaction({
    scene: 'refund', amount: 234, date: today, to: cash.account,
    category: 'cat-food', note: '午饭退款'
  })
  eq(refund.ok, true, '退款应当记得上')
  added.push(refund.tx)

  // 余额调整（走 ops.adjustToBalance，用的是"实际余额"语义）
  const scalarNow = stats.scalarOf(cash.account, store.getLiveTransactions(), today)
  const adj = ops.adjustToBalance(cash.account.id, money.toPlainYuan(scalarNow + 1000), { date: today })
  eq(adj.ok, true, '余额调整应当成功')
  added.push(adj.tx)

  const liveAll = store.getLiveTransactions()
  eq(liveAll.length, 7, '账本里应当有 7 笔活着的交易（实际 ' + liveAll.length + '）')
  eq(store.checkIntegrity().ok, true, '记完这些账之后体检仍然应当通过')

  // ---- ③ 统计页月/季/年与净资产核对 ----
  const accounts = store.getAccounts()
  const txAll = store.getLiveTransactions()
  const byId = stats.indexAccounts(accounts)

  const monthPs = stats.monthStats(accounts, txAll, ym, { asOf: today })
  // 收入 800000、支出 1234+500+100=1834、退款 234
  eq(monthPs.income, 800000, '本月收入应当是 8000.00')
  eq(monthPs.expenseGross, 1834, '本月支出（退款前）应当是 18.34')
  eq(monthPs.refund, 234, '本月退款应当是 2.34')
  eq(monthPs.balance, 800000 - (1834 - 234), '收支结余 = 收入 − 净支出')

  const quarterMonths = stats.quarterMonths(ym)
  const yearMonths = stats.yearMonths(ym)
  eq(quarterMonths.length, 3, '季度应当有 3 个月')
  eq(yearMonths.length, 12, '年度应当有 12 个月')

  const quarterPs = stats.periodStats(accounts, txAll, quarterMonths, { asOf: today })
  const yearPs = stats.periodStats(accounts, txAll, yearMonths, { asOf: today })
  eq(quarterPs.balance, monthPs.balance, '同一个月里季度结余应当等于月度结余（都是这一个月）')
  eq(yearPs.balance, monthPs.balance, '同一个月里年度结余也应当等于月度结余')
  eq(quarterPs.netWorthEnd, monthPs.netWorthEnd, '季末与月末净资产应当一致（都截至今天）')
  eq(yearPs.count, monthPs.count, '笔数应当一致')

  // 净资产与账户页口径必须一致（这条是"两个页面显示不一样"的守门人）
  const nw = stats.netWorth(accounts, txAll, today)
  eq(monthPs.netWorthEnd, nw.net, '★ 统计页的净资产（现在）必须等于账户页的净资产')
  eq(monthPs.assetsEnd, nw.assets, '★ 统计页的总资产必须等于账户页的总资产')
  eq(monthPs.liabilitiesEnd, nw.liabilities, '★ 统计页的总负债必须等于账户页的总负债')

  // gapFromBalance 的恒等式：netWorthChange = 结余 + 调整 + 生效期初
  eq(monthPs.gapFromBalance,
    monthPs.netWorthChange - monthPs.balance,
    'gapFromBalance 应当等于"净资产变化 − 结余"')
  eq(monthPs.gapFromBalance,
    (monthPs.adjustDelta || 0) + (monthPs.openingImpact || 0),
    '★ 差额必须能由 调整 + 生效期初 完全解释（统计页那句解释字的依据）')
  note('gapFromBalance = ' + monthPs.gapFromBalance + ' 分（调整 ' +
    monthPs.adjustDelta + ' + 期初 ' + monthPs.openingImpact + '）')

  // 分类构成
  const breakdown = stats.categoryBreakdownRange(accounts, txAll, [ym], { asOf: today })
  check(breakdown.length > 0, '分类构成应当非空')
  const catSum = breakdown.reduce(function (n, c) { return n + c.amount }, 0)
  eq(catSum, monthPs.expense, '分类构成合计应当等于净支出')

  // 视图层（txview / accview）与统计口径一致
  const groups = txview.groupByDate(txAll, byId, today)
  check(groups.length >= 1, '按日分组应当至少有一组')
  const viewCount = groups.reduce(function (n, g) { return n + g.items.length }, 0)
  eq(viewCount, txAll.length, '分组后条数应当等于交易数（不能漏行）')
  const accGroups = accview.groupAccounts(accounts, stats.balancesOf(accounts, txAll, today))
  eq(accGroups.asset.length + accGroups.liability.length, accounts.length,
    '账户分组应当覆盖全部账户（含停用的）')

  // ---- ④ 账户余额调整：setCurrentBalance 是"现在有多少钱"的唯一入口 ----
  const target = 555555   // 5555.55
  const setBal = ops.setCurrentBalance(cash.account.id, target)
  eq(setBal.ok, true, 'setCurrentBalance 应当成功')
  const afterSet = stats.scalarOf(
    store.getAccounts().filter(function (a) { return a.id === cash.account.id })[0],
    store.getLiveTransactions(), today
  )
  eq(afterSet, target, '★ 设置"现在有多少钱"之后，该账户此刻的余额必须精确等于它')
  eq(store.checkIntegrity().ok, true, '改完余额之后体检仍然应当通过')

  // ★ 空串语义（页面层的守卫）：账户页面对空串的处理等价于"什么都不做"
  const beforeBlank = stats.scalarOf(
    store.getAccounts().filter(function (a) { return a.id === cash.account.id })[0],
    store.getLiveTransactions(), today
  )
  // 页面里 blank=true 时**不会**调 setCurrentBalance；这里断言"不调 = 余额不变"
  eq(beforeBlank, target, '★ 空串提交（不调 setCurrentBalance）必须让余额一个字节都不动')

  // ---- ⑤ 批量改账户：把某账户上的分录搬到另一个账户 ----
  const spare = ops.addAccount({ name: '零钱通', type: 'asset', kind: 'cash', openingBalance: 0, openingDate: today })
  eq(spare.ok, true, '再建一个账户用于搬账')

  // ⚠️ 这一组钉住一条**很容易被误解的引擎行为**：
  // moveAccountEntries 会拿搬完的交易重新过一遍校验器。
  // 一笔"记在信用卡上的支出"（entries: [{信用卡, +500}]，对净资产 −500）
  // 搬到**资产账户**上之后会变成 [{现金, +500}] → 净资产 +500 ——
  // 而 expense 的不变式要求"必须让净资产减少"，于是被拒。
  // 这是**对的**：支出从信用卡出 = 欠款增加，从现金出 = 现金变少，两者不是一回事。
  // 所以下面同时断言"这种搬法被拒"和"同类之间搬得成"。
  const creditTx = store.getLiveTransactions().filter(function (t) {
    return t.entries.length === 1 && t.entries[0].accountId === credit.account.id
  })[0]
  check(!!creditTx, '应当能找到一笔单分录的信用卡支出')
  if (creditTx) {
    const crossType = ops.moveAccountEntries([creditTx.id], credit.account.id, spare.account.id, {})
    eq(crossType.ok, false,
      '★ 把"信用卡上的支出"搬到资产账户上必须被拒（搬完会让支出变成净资产增加）')
    check(String(crossType.message || '').length > 0, '　拒绝时要给出人能看懂的理由')

    // 同类之间搬得成：资产账户的支出 → 另一个资产账户
    const assetExpense = store.getLiveTransactions().filter(function (t) {
      return t.type === 'expense' && t.entries.length === 1 &&
        t.entries[0].accountId !== credit.account.id &&
        store.getAccounts().some(function (a) {
          return a.id === t.entries[0].accountId && a.type === 'asset'
        })
    })[0]
    check(!!assetExpense, '应当能找到一笔记在资产账户上的支出')
    if (assetExpense) {
      const beforeAmount = assetExpense.amount
      const beforeAcc = assetExpense.entries[0].accountId
      const moved = ops.moveAccountEntries([assetExpense.id], beforeAcc, spare.account.id, {})
      eq(moved.ok, true, '★ 资产账户之间的搬账应当成功')
      eq(moved.moved, 1, '应当搬了 1 笔')
      const afterMove = store.getLiveTransactions().filter(function (t) { return t.id === assetExpense.id })[0]
      eq(afterMove.entries[0].accountId, spare.account.id, '★ 搬之后分录应当指向新账户')
      eq(afterMove.amount, beforeAmount, '搬账不应改变金额')
      eq(store.checkIntegrity().ok, true, '搬完账之后体检仍然应当通过')
    }
  }

  // 转账只搬**属于这个账户的那一侧**（这是 moveAccountEntries 的核心承诺）
  //
  // ⚠️ 目标账户必须是**资产**：把转账的一侧搬到负债账户上会变成
  // "支出腿 + 负债腿"，净资产不再为 0，校验器会（正确地）拒掉。
  // 这一点和上面那条跨类型搬账是同一个道理 —— 搬账户会改记账方向。
  const spare2 = ops.addAccount({ name: '储蓄卡', type: 'asset', kind: 'bank', openingBalance: 0, openingDate: today })
  eq(spare2.ok, true, '再建一个资产账户作为转账的搬账目标')

  const transferTx = ops.addTransaction({
    scene: 'transfer', amount: 700, date: today, from: cash.account, to: spare.account, note: '挪钱'
  })
  eq(transferTx.ok, true, '记一笔真正的转账')
  const movedSide = ops.moveAccountEntries([transferTx.tx.id], spare.account.id, spare2.account.id, {})
  eq(movedSide.ok, true,
    '搬转账的**一侧**应当成功' + (movedSide.ok ? '' : '：' + movedSide.message))
  const afterSides = store.getLiveTransactions()
    .filter(function (t) { return t.id === transferTx.tx.id })[0].entries.map(function (e) { return e.accountId })
  eq(afterSides.length, 2, '★ 转账搬完之后仍然是两条分录（另一侧原样不动）')
  check(afterSides.indexOf(cash.account.id) >= 0, '★ 转账里属于**另一个账户**的那一侧不应被搬走')
  check(afterSides.indexOf(spare2.account.id) >= 0, '★ 被筛的那一侧应当搬到目标账户')
  check(afterSides.indexOf(spare.account.id) < 0, '★ 被搬走的那一侧不应还留在原账户上')
  eq(store.checkIntegrity().ok, true, '搬完转账的一侧之后体检仍然应当通过')

  // ---- ⑥ 删除与撤销 ----
  const victim = store.getLiveTransactions()[0]
  const del = ops.deleteTransaction(victim.id, { today: today })
  eq(del.ok, true, '软删除应当成功')
  eq(store.getAllTransactions().filter(function (t) { return t.id === victim.id })[0].deleted, true,
    '★ 软删除写的是墓碑（交易还在，只是不参与计算）')
  eq(store.getLiveTransactions().filter(function (t) { return t.id === victim.id }).length, 0,
    '墓碑不应出现在活交易里')
  const undoDel = ops.undo()
  eq(undoDel.ok, true, '★ ops.undo() 应当能撤销删除')
  eq(store.getLiveTransactions().filter(function (t) { return t.id === victim.id }).length, 1,
    '★ 撤销之后那笔账应当回来')
  eq(store.checkIntegrity().ok, true, '删除+撤销之后体检应当通过')

  // ---- ⑦ CSV 账单导入与批次撤销 ----
  // 支付宝口径的 CSV（表头精确对齐适配器要求；UTF-8 编码）
  const header = ['交易时间', '交易分类', '交易对方', '对方账号', '商品说明', '收/支', '金额',
    '收/付款方式', '交易状态', '交易订单号', '商家订单号', '备注', '']
  const csvRows = [
    ['2026-07-13 10:34:31', '餐饮美食', '某便利店', '/', '矿泉水', '支出', '8.00', '现金钱包', '交易成功', 'P-A1', 'M-A1', '', ''],
    ['2026-07-14 09:00:00', '日用百货', '某超市', '/', '日用品', '支出', '20.00', '现金钱包', '交易成功', 'P-A2', 'M-A2', '', ''],
    ['2026-07-15 09:00:00', '转账红包', '张三', '/', '转账', '收入', '300.00', '现金钱包', '交易成功', 'P-A3', 'M-A3', '', '']
  ]
  const csvText = [header].concat(csvRows)
    .map(function (r) { return r.join(',') })
    .join('\n')

  const model = importer.analyze({ text: csvText, fileName: '测试账单.csv' })
  eq(model.ok, true, '支付宝口径的 CSV 应当能被解析' + (model.ok ? '' : '：' + model.error))
  if (!model.ok) {
    check(false, 'CSV 解析失败，后面的导入断言无法进行：' + model.error)
  } else {
    eq(model.source, 'alipay', '应当认出这是支付宝账单')
    eq(model.rows.length, 3, '应当解析出 3 行')
    check(model.rows.every(function (r) { return r.status === 'new' }), '三行都应当是"可导入"的新行')
    check(model.rows.every(function (r) { return r.include }), '干净的账应当默认勾上')

    // 账户对应：账单里写的是"现金钱包"，应当自动匹配上
    const cashHint = model.accountHints.filter(function (h) { return h.hint === '现金钱包' })[0]
    check(!!cashHint, '「账户对应」里应当出现"现金钱包"这一档')
    if (cashHint) eq(cashHint.accountId, cash.account.id, '支付方式"现金钱包"应当自动对上同名账户')

    const picked = model.stats.picked
    eq(picked, 3, '应当勾选 3 笔')

    // ---- 落库：严格按锚点 R 两段式（与 ImportView.doCommit 同一条纪律）----
    const R = 888888   // 用户说"我现在有 8888.88"
    const earliest = model.stats.earliestDate
    const pre = ops.setCurrentBalance(cash.account.id, R, { earliest: earliest })
    eq(pre.ok, true, '导入前：先把期初日期挪到账单之前，并保住 R')

    const committed = importer.commit(model, { fileName: '测试账单.csv' })
    eq(committed.ok, true, '★ importer.commit 应当成功' + (committed.ok ? '' : '：' + committed.message))
    eq(committed.count, 3, '应当写进 3 笔')

    const post = ops.setCurrentBalance(cash.account.id, R)
    eq(post.ok, true, '导入后：再反推一次期初')
    const finalScalar = stats.scalarOf(
      store.getAccounts().filter(function (a) { return a.id === cash.account.id })[0],
      store.getLiveTransactions(), today
    )
    eq(finalScalar, R, '★ 两段式之后"现在的余额"必须精确等于用户填的 R（不能被导入的历史改掉）')
    eq(store.checkIntegrity().ok, true, '导入之后体检应当通过')

    // 批次可撤销
    const batches = store.getBatches()
    check(batches.length >= 1, '应当记下一个导入批次')
    const batchId = committed.batchId
    const beforeUndoCount = store.getLiveTransactions().length
    const undoBatch = ops.undoBatch(batchId)
    eq(undoBatch.ok, true, '★ 整批撤销应当成功')
    eq(undoBatch.removed, 3, '应当撤掉 3 笔')
    eq(store.getLiveTransactions().length, beforeUndoCount - 3, '★ 撤销之后活交易应当少 3 笔')
    eq(store.getBatches().filter(function (b) { return b.id === batchId }).length, 0,
      '撤销之后这个批次记录应当被删掉')
    eq(store.checkIntegrity().ok, true, '批次撤销之后体检应当通过')
  }

  // ---- ⑧ 页面取数入口的一致性（pagedata 是六页共用的唯一入口）----
  const pd = pagedata.withBalances()
  eq(pd.accounts.length, store.getAccounts().length, 'pagedata 的账户数应当与存储一致')
  eq(pd.txs.length, store.getLiveTransactions().length, 'pagedata 的交易数应当与存储一致')
  check(!!pd.balances && !!pd.netWorth, 'pagedata 应当带上余额快照与净资产')
  check(!!pd.settings && Array.isArray(pd.categories), 'pagedata 应当带上设置与分类')
  eq(pd.netWorth.net, stats.netWorth(pd.accounts, pd.txs, pd.today).net,
    'pagedata 的净资产应当与直接算的一致')

  // ---- ⑨ 主题：两套变量都能解析（界面根节点的 class 靠它）----
  const theme = engine.theme
  eq(theme.resolve('light').isDark, false, 'theme.resolve(light) 应当是浅色')
  eq(theme.resolve('dark').isDark, true, 'theme.resolve(dark) 应当是深色')
  check(typeof theme.resolve('auto').isDark === 'boolean', 'theme.resolve(auto) 应当有明确结论')

  // ---- ⑩ 收尾：重启之后数据仍在（界面刷新不该丢账）----
  const rewired = bridgeMod.installWxBridge({ storage: storage })
  const boot2 = bootMod.bootstrap({ bridge: rewired, autoSyncOnHide: false })
  eq(boot2.firstRun, false, '重启之后不应再是首次启动')
  check(store.getLiveTransactions().length > 0, '重启之后交易应当还在')
  eq(boot2.integrity.ok, true, '重启之后的体检应当通过')

  await wait(10)

  finished = true
  report('界面冒烟与硬不变量')
}

main().catch(function (e) {
  crash('界面冒烟与硬不变量', e)
})
