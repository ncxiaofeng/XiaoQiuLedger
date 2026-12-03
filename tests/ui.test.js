// tests/ui.test.js
// 界面层静态自检：页面登记、组件解析、事件绑定、主题根节点、字号下限。
//
//   用法： node tests/ui.test.js
//
// 【这个脚本是什么，不是什么】
// 我**跑不了**微信开发者工具，也上不了真机。所以对"页面接线对不对"这件事，
// 我能给出的证明就只有静态检查：文件在不在、登记没登记、wxml 里绑的方法
// 在同目录的 .js 里是否真的存在、组件路径解析得到吗。
// 它抓不到的：布局好不好看、点击有没有反应、数据渲染出来对不对 —— 那些只能靠真机。
//
// 【为什么不用真的 HTML/WXML 解析器】没有 npm。下面用的是"剥掉注释和字符串 + 括号配平"
// 的近似做法：会**多收**一些名字（函数内部定义的函数也算），于是偏向宽松 ——
// 宁可漏报也不误报，因为一个总在喊狼来了的检查等于没有检查。

const fs = require('fs')
const path = require('path')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

const ROOT = path.join(__dirname, '..')

const PAGES_DIR = path.join(ROOT, 'pages')
const COMPONENTS_DIR = path.join(ROOT, 'components')

// wxml 里 kebab-case 的原生标签。不在这个名单里的 kebab 标签都当自定义组件，
// 必须在 usingComponents 里登记。
const NATIVE_KEBAB_TAGS = [
  'scroll-view', 'swiper-item', 'movable-view', 'movable-area', 'cover-view', 'cover-image',
  'web-view', 'picker-view', 'picker-view-column', 'rich-text', 'open-data',
  'official-account', 'functional-page-navigator', 'keyboard-accessory', 'match-media',
  'page-container', 'root-portal', 'share-element', 'voip-room', 'ad-custom',
  'navigation-bar', 'page-meta', 'channel-live', 'channel-video', 'inline-payment-panel'
]

// 字号下限。24rpx = 12pt，是 iOS 上能读的下限；再小就要眯眼。
const MIN_FONT_RPX = 24

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function exists(file) {
  try { return fs.statSync(file).isFile() } catch (e) { return false }
}

// 递归（两层够用）收集 .js 文件，返回相对 ROOT 的路径。
function jsFilesUnder(dirs, base) {
  const out = []
  const root = base === undefined ? ROOT : base
  dirs.forEach(function (d) {
    const abs = path.join(root, d)
    let names = []
    try { names = fs.readdirSync(abs) } catch (e) { return }
    names.forEach(function (f) {
      const rel = d + '/' + f
      let st = null
      try { st = fs.statSync(path.join(root, rel)) } catch (e) { return }
      if (st.isDirectory()) out.push.apply(out, jsFilesUnder([rel], root))
      else if (/\.js$/.test(f)) out.push(rel)
    })
  })
  return out
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir).filter(function (f) {
      try { return fs.statSync(path.join(dir, f)).isDirectory() } catch (e) { return false }
    })
  } catch (e) { return [] }
}

// 把注释和字符串字面量替换成等长空白，保留换行。
// 这样后面的正则不会把注释里的 `foo: function` 或字符串里的 `bindtap="x"` 当成代码。
function blankNonCode(src) {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i], d = src[i + 1]
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (c === '/' && d === '*') {
      out += '  '; i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++ }
      if (i < n) { out += '  '; i += 2 }
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c
      out += ' '; i++
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') { out += '  '; i += 2; continue }
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < n) { out += ' '; i++ }
      continue
    }
    out += c
    i++
  }
  return out
}

// 只抹掉注释、**保留字符串**的版本。
// （blankNonCode 会把字符串也抹成空格 —— 查 require 参数时那样会把
//   `require('./x.js')` 变成 `require(        )`，然后满屏假警报。
//   我第一次就踩了这个，所以两个函数并存，各管各的用途。）
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i], d = src[i + 1]
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (c === '/' && d === '*') {
      out += '  '; i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++ }
      if (i < n) { out += '  '; i += 2 }
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c
      out += c; i++
      while (i < n) {
        if (src[i] === '\\') { out += src[i] + (src[i + 1] || ''); i += 2; continue }
        out += src[i]
        if (src[i] === quote) { i++; break }
        i++
      }
      continue
    }
    out += c
    i++
  }
  return out
}

// 从一个 js 文件里收集"可能是方法名"的标识符。
// 收三类：`name: function`、`name(...) {`（方法简写）、`name: (…) =>`。
// 宽松是有意的 —— 见文件头说明。
function collectHandlers(jsFile) {
  const names = {}
  if (!exists(jsFile)) return names
  const src = blankNonCode(read(jsFile))
  const patterns = [
    /([A-Za-z_$][\w$]*)\s*:\s*function\b/g,
    /([A-Za-z_$][\w$]*)\s*\(\s*[^)]*\)\s*\{/g,
    /([A-Za-z_$][\w$]*)\s*:\s*\([^)]*\)\s*=>/g
  ]
  patterns.forEach(function (re) {
    let m
    while ((m = re.exec(src))) names[m[1]] = true
  })
  return names
}

// 从 wxml 里取所有事件绑定的处理函数名
function collectBindings(wxml) {
  const found = []
  const re = /\b(?:bind|catch|capture-bind|capture-catch|mut-bind)\s*:?\s*([a-zA-Z-]+)\s*=\s*"([^"]*)"/g
  let m
  while ((m = re.exec(wxml))) {
    const handler = m[2].trim()
    // 动态绑定的（{{...}}）静态看不出来，跳过
    if (!handler || handler.indexOf('{{') >= 0) continue
    found.push({ event: m[1], handler: handler })
  }
  return found
}

// 从 wxml 里取用到的 kebab-case 标签
function collectCustomTags(wxml) {
  const tags = {}
  const re = /<([a-z][a-z0-9]*-[a-z0-9-]+)[\s/>]/g
  let m
  while ((m = re.exec(wxml))) {
    if (NATIVE_KEBAB_TAGS.indexOf(m[1]) < 0) tags[m[1]] = true
  }
  return Object.keys(tags)
}

// usingComponents 里写的路径 → 实际目录
function resolveComponentPath(fromDir, p) {
  if (p.charAt(0) === '/') return path.join(ROOT, p)
  return path.join(fromDir, p)
}

try {
  // ============================================================
  section('app.json 与页面登记')
  // ============================================================
  const appJsonPath = path.join(ROOT, 'app.json')
  check(exists(appJsonPath), 'app.json 存在')
  const appJson = JSON.parse(read(appJsonPath))
  const pages = Array.isArray(appJson.pages) ? appJson.pages : []
  check(pages.length > 0, 'app.json 里登记了页面')
  note('登记了 ' + pages.length + ' 个页面')

  // 每个登记的页面，四件套文件是否齐全
  pages.forEach(function (p) {
    const base = path.join(ROOT, p)
    const missing = ['.js', '.json', '.wxml', '.wxss'].filter(function (ext) {
      return !exists(base + ext)
    })
    check(missing.length === 0, '页面 ' + p + ' 缺少文件：' + missing.join('、'))
  })

  // 反向：pages/ 下的目录都要登记，否则是"写了页面但没登记"
  section('没有写了却忘了登记的页面')
  const onDiskPages = listDirs(PAGES_DIR)
  onDiskPages.forEach(function (dir) {
    const want = 'pages/' + dir + '/' + dir
    check(pages.indexOf(want) >= 0, 'pages/' + dir + '/ 没有登记进 app.json 的 pages')
  })
  if (onDiskPages.length === 0) note('（pages/ 下还没有页面目录）')

  // tabBar 的 pagePath 必须在 pages 里
  section('tabBar')
  const tabList = (appJson.tabBar && appJson.tabBar.list) || []
  tabList.forEach(function (item) {
    check(pages.indexOf(item.pagePath) >= 0, 'tabBar 的 ' + item.pagePath + ' 不在 pages 里')
    // 没有 iconPath 是允许的（纯文字 tabBar），但两个必须同时给或同时不给
    const hasIcon = !!item.iconPath
    const hasSelected = !!item.selectedIconPath
    check(hasIcon === hasSelected, 'tabBar「' + item.text + '」的 iconPath 与 selectedIconPath 必须成对出现')
  })

  // ============================================================
  section('组件解析与事件绑定')
  // ============================================================

  // 页面和组件都要检查：json 里声明的组件路径能不能解析、wxml 绑的方法在不在 js 里
  function checkUnit(dirAbs, kind) {
    const name = path.basename(dirAbs)
    const jsonFile = path.join(dirAbs, name + '.json')
    const wxmlFile = path.join(dirAbs, name + '.wxml')
    const jsFile = path.join(dirAbs, name + '.js')
    const wxssFile = path.join(dirAbs, name + '.wxss')

    if (!exists(jsonFile) || !exists(wxmlFile) || !exists(jsFile)) return

    const json = JSON.parse(read(jsonFile))
    const wxml = read(wxmlFile)

    // --- usingComponents 路径解析 ---
    const using = json.usingComponents || {}
    Object.keys(using).forEach(function (tag) {
      const target = resolveComponentPath(dirAbs, using[tag])
      const miss = ['.js', '.json', '.wxml'].filter(function (ext) { return !exists(target + ext) })
      check(miss.length === 0, kind + ' ' + name + ' 引用的组件 ' + tag + '（' + using[tag] + '）缺少文件：' + miss.join('、'))
      // 被引用的组件，其 json 必须声明 component: true
      if (exists(target + '.json')) {
        let cj = null
        try { cj = JSON.parse(read(target + '.json')) } catch (e) { cj = null }
        check(!!cj && cj.component === true, '组件 ' + using[tag] + ' 的 json 必须写 "component": true')
      }
    })

    // --- wxml 里用的自定义标签必须登记 ---
    collectCustomTags(wxml).forEach(function (tag) {
      check(!!using[tag], kind + ' ' + name + ' 的 wxml 用了 <' + tag + '> 但 json 里没登记 usingComponents')
    })

    // --- 事件绑定必须在 js 里存在 ---
    const handlers = collectHandlers(jsFile)
    const bindings = collectBindings(wxml)
    const reported = {}
    bindings.forEach(function (b) {
      if (reported[b.handler]) return
      reported[b.handler] = true
      check(!!handlers[b.handler], kind + ' ' + name + ' 的 wxml 绑定了 ' + b.handler + '（' + b.event + '），但 ' + name + '.js 里没有这个方法')
    })

    // --- wx:for 必须配 wx:key ---
    const forRe = /<[a-zA-Z-]+[^>]*\bwx:for\s*=/g
    let fm
    while ((fm = forRe.exec(wxml))) {
      // 取这个标签的完整属性串（到 '>' 为止）
      const end = wxml.indexOf('>', fm.index)
      const tagText = end > 0 ? wxml.slice(fm.index, end) : wxml.slice(fm.index)
      check(/\bwx:key\s*=/.test(tagText), kind + ' ' + name + ' 有一处 wx:for 没写 wx:key')
    }

    // --- 页面根节点必须带主题类；组件不带（组件由调用方套 .page） ---
    if (kind === '页面') {
      check(/class\s*=\s*"[^"]*\bpage\b/.test(wxml), '页面 ' + name + ' 的根节点缺少 class="page"')
      check(wxml.indexOf('themeClass') >= 0, '页面 ' + name + ' 的根节点没有绑 {{themeClass}}，深色主题会失效')
    }

    // --- 字号下限 ---
    if (exists(wxssFile)) {
      const wxss = read(wxssFile)
      const fsRe = /font-size\s*:\s*(\d+)rpx/g
      let sm
      while ((sm = fsRe.exec(wxss))) {
        const px = Number(sm[1])
        check(px >= MIN_FONT_RPX, kind + ' ' + name + ' 的 wxss 里 font-size: ' + px + 'rpx 小于下限 ' + MIN_FONT_RPX + 'rpx')
      }
    }
  }

  pages.forEach(function (p) {
    checkUnit(path.join(ROOT, p), '页面')
  })
  listDirs(COMPONENTS_DIR).forEach(function (dir) {
    checkUnit(path.join(COMPONENTS_DIR, dir), '组件')
  })

  // ============================================================
  section('小程序特有的静态约束')
  // ============================================================
  //
  // ⚠️ 【require 的参数必须是字面量字符串】
  // 这条是真机踩出来的：我为了"缺一个适配器只降级不炸页"写了个包装
  //   function safeRequire(path) { return require(path) }
  // 小程序里**必挂** —— 编译器靠静态扫描字面量决定把哪些模块打进产物
  // （app.json 开了 lazyCodeLoading，只注入被静态引用到的模块），
  // 变量形式的 require 扫不到，模块根本没被注入，运行时抛
  // `module 'xxx' is not defined`，而且**两个适配器一起挂**。
  // 这种错 node 里跑得通、开发者工具里才炸，必须靠静态检查拦住。
  {
    const JS_DIRS = ['utils', 'pages', 'components', 'data', 'utils/importers']
    const files = ['app.js'].concat(jsFilesUnder(JS_DIRS))

    let checked = 0
    files.forEach(function (rel) {
      const abs = path.join(ROOT, rel)
      if (!exists(abs)) return
      const src = stripComments(read(abs))
      const re = /\brequire\s*\(\s*([^)]*?)\s*\)/g
      let m
      while ((m = re.exec(src))) {
        checked++
        const arg = m[1].trim()
        const isLiteral = /^['"][^'"]*['"]$/.test(arg)
        check(isLiteral, rel + ' 里的 require 参数必须是**字面量字符串**（实际是 ' + JSON.stringify(arg) +
          '）—— 小程序要靠静态扫描才知道把哪个模块打进产物，变量形式会在真机上抛 module is not defined')
      }
    })
    check(checked > 50, '扫到了足够多的 require 调用（' + checked + ' 处），说明这段检查真的在跑')
    note('检查了 ' + files.length + ' 个 js 文件里的 ' + checked + ' 处 require')
  }

  // ============================================================
  section('模块标识符必须先 require 进来')
  // ============================================================
  //
  // ⚠️ 这条是账户页踩出来的（2026-10-12 用户报"导完余额全都不对"）：
  //   const s = stats.scalarOf(acc, ...)          // stats 这个文件 require 过 ✓
  //   const txs = store.getLiveTransactions()     // store **这个文件从来没 require 过**
  // 而那句外面正好裹着 try/catch —— ReferenceError 被吞掉，函数默默走了 catch 里的
  // 兜底返回。表现不是崩溃、不是报错，是"数字不对"：账户编辑框里显示的是**期初余额**
  // 而不是现在的余额，用户看一眼点保存，余额就被写成了那个数。
  // 开发者工具里也不报错，只有打开那个弹层才看得出来。
  //
  // 【判据】一个标识符如果**每次出现都紧跟着 `.`**，那它一定没被声明过 ——
  // 声明的地方（const / let / 形参 / 解构）后面跟的是 `=`、`)`、`,` 或 `}`。
  // 反过来不成立（形参会被漏掉），也就是**只报不误报** —— 这正合上面那句
  // "一个老在喊狼来了的检查等于没有检查"。
  {
    const MODULES = ['store', 'money', 'date', 'stats', 'ops', 'accounting', 'validator',
      'theme', 'accview', 'txview', 'pagedata', 'importer', 'dedupe', 'categorizer',
      'sync', 'webdav', 'transfer', 'xlsx', 'zip', 'text', 'gbk', 'inflate']
    // ⚠️ 要**钻两层**：pages/ 和 components/ 下面是每个页面一个文件夹，
    // 只列一层的话它们一个都扫不到（第一版就这样漏掉了全部页面）。
    const files = ['app.js'].concat(jsFilesUnder(['utils', 'pages', 'components']))

    const bad = []
    files.forEach(function (rel) {
      const abs = path.join(ROOT, rel)
      if (!exists(abs)) return
      const src = blankNonCode(read(abs))   // 字符串也抹掉：引号里的 "store." 不是引用
      MODULES.forEach(function (name) {
        const re = new RegExp('(^|[^\\w$.])' + name + '\\s*(\\.)?', 'g')
        let m
        let total = 0
        let dots = 0
        while ((m = re.exec(src))) {
          total++
          if (m[2] === '.') dots++
        }
        if (total > 0 && total === dots) bad.push(rel + ' 缺 ' + name)
      })
    })
    check(bad.length === 0, '每个用到的模块标识符都 require 过' +
      (bad.length ? '；这几个没有：' + bad.join('、') : '（扫了 ' + files.length + ' 个文件）'))
  }

  // ============================================================
  section('主题约定的静态约束')
  // ============================================================
  // 【铁律】page 上不许写 color / background —— page 挂不上 .theme-dark，
  // 写在它上面的 var() 只能解析成浅色值，深色下就是"深字压深底"。
  function checkPageSelectorNotThemed(wxssFile, label) {
    if (!exists(wxssFile)) return
    const src = blankNonCode(read(wxssFile))
    const re = /(^|\})\s*page\s*\{([^}]*)\}/g
    let m
    while ((m = re.exec(src))) {
      const body = m[2]
      check(!/(^|[;\s])color\s*:/.test(body), label + ' 在 `page {}` 上写了 color —— 深色主题下会失效，请写到 .page 上')
      check(!/(^|[;\s])background\s*:/.test(body), label + ' 在 `page {}` 上写了 background —— 同上，请写到 .page 上')
    }
  }
  checkPageSelectorNotThemed(path.join(ROOT, 'app.wxss'), 'app.wxss')
  pages.forEach(function (p) {
    checkPageSelectorNotThemed(path.join(ROOT, p + '.wxss'), p + '.wxss')
  })

  // app.wxss 必须把两套主题的变量都定义了 —— 少一个就会在某个主题下解析成空值
  section('主题变量两套齐全')
  // ⚠️ 必须先剥掉注释再匹配：文件头那段说明里就有 "写在它上面的 var()" 之类的话，
  // 而且变量块前面常跟着一行注释，锚在行首/} 后面的正则会被注释挡住（这个误报踩过一次）。
  const appWxssCode = blankNonCode(read(path.join(ROOT, 'app.wxss')))
  function collectVars(blockRe) {
    const vars = {}
    let m
    while ((m = blockRe.exec(appWxssCode))) {
      const vr = /(--[a-z0-9-]+)\s*:/g
      let v
      while ((v = vr.exec(m[1]))) vars[v[1]] = true
    }
    return vars
  }
  // `page {` 但**不是** `.page {`：前面那个字符不能是 . 也不能是字母数字连字符
  const lightVars = collectVars(/(?:^|[^.\w-])page\s*\{([^}]*)\}/g)
  const darkVars = collectVars(/\.theme-dark\s*\{([^}]*)\}/g)
  check(Object.keys(lightVars).length > 0, 'app.wxss 里找不到浅色变量块（`page { ... }`）')
  check(Object.keys(darkVars).length > 0, 'app.wxss 里找不到深色变量块（`.theme-dark { ... }`）')
  Object.keys(lightVars).forEach(function (name) {
    // 只要求"会随主题变的"成对出现；--radius / --gap 这类不随主题变，
    // 它们定义在浅色块里但不该在深色块里重复
    const themeable = /^--(c-|card-|shadow)/.test(name)
    if (themeable) {
      check(!!darkVars[name], '主题变量 ' + name + ' 只在浅色里有定义，深色主题下会解析成空值')
    }
  })

  note('检查了 ' + pages.length + ' 个页面、' + listDirs(COMPONENTS_DIR).length + ' 个组件')

  report('界面层静态自检')
} catch (e) {
  crash('界面层静态自检', e)
}
