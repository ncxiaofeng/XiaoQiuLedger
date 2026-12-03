/**
 * tests-app/ios-ci.test.mjs
 * ============================================================================
 * iOS 原生工程与 CI 流水线的**静态**校验。
 *
 *   用法： node tests-app/ios-ci.test.mjs
 *
 * 【为什么这份测试值得存在】
 * 它盯的每一个错误，都只有"到 macOS 上真跑一遍 CI"或者"在 Xcode 里点一次
 * Build"才会暴露，而那时已经烧掉了几分钟的 runner 时间和一轮往返：
 *
 *   · Info.plist 少了 UIFileSharingEnabled → 用户在「文件」App 里看不到账本，
 *     这个"功能不存在"不会报错，只会让人以为备份功能没做。
 *   · 方向键配错 → 手机上整页横过来，Capacitor 的 WebView 布局全乱。
 *   · 缺 ITSAppUsesNonExemptEncryption → 每次上传 TestFlight 都被拦在出口合规问答。
 *   · AppIcon 尺寸不是 1024² / 带 alpha / 名字对不上 Contents.json
 *     → xcodebuild 在 CompileAssetCatalog 阶段直接失败，报错还指不到具体图。
 *   · workflow 里把 -workspace/-project 写死 → 换 iOS 依赖模式那天就崩。
 *   · workflow 里漏掉某个 CODE_SIGNING_* 开关 → 报 "No signing certificate"
 *     或 "requires a development team"，看起来像"CI 没配证书"，其实是参数漏了。
 *
 * 这些都是**纯文本/纯字节**就能判定的，没必要交给 macOS runner。
 * 这里把它们钉死，让"改坏了"在 5 毫秒内失败，而不是 5 分钟后。
 *
 * 【能测什么、不能测什么】
 * 能测：文件在不在、键在不在、值对不对、PNG 头字节、workflow 里有没有那段命令。
 * 不能测：xcodebuild 到底能不能编过（那必须有 macOS + Xcode），
 *         也不能测 pod install 会不会成功。所以本文件**不吹牛**说"iOS 能构建了"，
 *         它只保证"交给 macOS 的那份输入是合规的"。
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import harness from '../tests/_harness.js'

const { check, eq, section, note, report, crash } = harness

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

const INFO_PLIST = 'ios/App/App/Info.plist'
const APPICON = 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'
const APPICON_CONTENTS = 'ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json'
const WORKFLOW = '.github/workflows/build-ios-ipa.yml'
const README = 'README.md'

function abs(rel) {
  return path.join(repoRoot, rel)
}

function exists(rel) {
  return fs.existsSync(abs(rel))
}

function readText(rel) {
  return fs.readFileSync(abs(rel), 'utf8')
}

/**
 * 从 plist 里取某个 <key> 的类型与原始值文本。
 *
 * 为什么自己解析而不是引一个 plist 库：本工程刻意不引无关依赖
 * （见 tests-app/package.json 的说明），而这里只需要"键存在 + 紧跟着的值是什么"
 * 这一种查询。plist 的 XML 形态对此足够规整：`<key>NAME</key>` 后面紧跟
 * 一个值节点（<true/>、<false/>、<string>…</string>、<array>…</array>）。
 *
 * ⚠️ 只处理**顶层**键值：这里要查的 6 个键都在 dict 顶层。
 * 用带缩进的匹配去近似"顶层"不可靠，所以改用"跳过注释、按 <key> 顺序取"。
 */
function plistEntry(xml, key) {
  // 去掉 XML 注释：注释里出现的 <key> 字样不该被当成真键（本仓库的 Info.plist
  // 每个自建键上方都有中文注释，注释里也写了键名 —— 不去掉就会误判）
  const clean = xml.replace(/<!--[\s\S]*?-->/g, '')
  const idx = clean.indexOf('<key>' + key + '</key>')
  if (idx < 0) return null
  const after = clean.slice(idx + ('<key>' + key + '</key>').length)
  const trimmed = after.replace(/^\s+/, '')

  if (trimmed.startsWith('<true/>')) return { type: 'bool', value: true, raw: '<true/>' }
  if (trimmed.startsWith('<false/>')) return { type: 'bool', value: false, raw: '<false/>' }
  if (trimmed.startsWith('<string>')) {
    const end = trimmed.indexOf('</string>')
    if (end < 0) return { type: 'string', value: null, raw: '' }
    return { type: 'string', value: trimmed.slice('<string>'.length, end), raw: trimmed.slice(0, end + 9) }
  }
  if (trimmed.startsWith('<array>')) {
    const end = trimmed.indexOf('</array>')
    const inner = end < 0 ? '' : trimmed.slice('<array>'.length, end)
    const items = []
    const re = /<string>([\s\S]*?)<\/string>/g
    let m
    while ((m = re.exec(inner)) !== null) items.push(m[1])
    return { type: 'array', value: items, raw: end < 0 ? inner : trimmed.slice(0, end + 8) }
  }
  return { type: 'unknown', value: null, raw: trimmed.slice(0, 40) }
}

/**
 * 读 PNG 的 IHDR。
 *
 * PNG 的 IHDR 布局是固定的：8 字节魔数 + 4 字节长度 + 4 字节 'IHDR' +
 * 4 字节宽 + 4 字节高 + 1 字节位深 + 1 字节颜色类型 …
 * 所以宽高分别在偏移 16 和 20。这是规范保证的，不能"靠猜文件顺序"。
 */
function readPngHeader(rel) {
  const buf = fs.readFileSync(abs(rel))
  const MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const magicOk = buf.length >= 8 && MAGIC.every(function (b, i) { return buf[i] === b })
  if (!magicOk) return { magicOk: false }
  const chunkType = buf.toString('ascii', 12, 16)
  return {
    magicOk: true,
    chunkType: chunkType,
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
    bytes: buf.length
  }
}

async function main() {
  // 看门狗：与 bridge/build-pipeline 同样的理由 —— 静默退 0 的"假通过"
  // 比失败更危险，尤其是这类"文件存在性"检查（readFileSync 抛错会被
  // 顶层 catch 抓住，但漏写 report() 就会在 0 退出码下悄悄结束）。
  let finished = false
  const watchdog = setTimeout(function () {
    console.error('')
    console.error('❌ iOS / CI 静态校验：60 秒内没跑完')
    process.exit(1)
  }, 60000)
  process.on('exit', function (code) {
    if (!finished && code === 0) {
      console.error('')
      console.error('❌ iOS / CI 静态校验：脚本在断言跑完之前就退出了（退出码被改成 1）')
      process.exitCode = 1
    }
    clearTimeout(watchdog)
  })

  // ==========================================================================
  section('1. ios/ 原生工程骨架存在')
  // ==========================================================================
  // 少任何一个，都说明 `npx cap add ios` 没跑成功、或者 ios/ 被误删/误忽略。
  // .gitignore 里刻意**不**忽略 ios/ 本身（只忽略 Pods/ 与 build/），见仓库根 .gitignore。
  const SKELETON = [
    'ios/App/App.xcodeproj/project.pbxproj',
    'ios/App/App/AppDelegate.swift',
    'ios/App/App/Info.plist',
    'ios/App/App/Assets.xcassets/Contents.json',
    'ios/App/App/Base.lproj/Main.storyboard',
    'ios/App/App/Base.lproj/LaunchScreen.storyboard',
    'ios/App/Podfile'
  ]
  for (const rel of SKELETON) {
    check(exists(rel), rel + ' 应当存在（Capacitor 生成的 iOS 工程骨架）')
  }

  // Podfile 必须列出全部 Capacitor 插件，否则 pod install 之后
  // 原生侧调用插件会 "plugin not implemented"
  if (exists('ios/App/Podfile')) {
    const podfile = readText('ios/App/Podfile')
    ;['Capacitor', 'CapacitorCordova', 'CapacitorApp', 'CapacitorFilesystem',
      'CapacitorShare', 'CapacitorStatusBar'].forEach(function (pod) {
      check(new RegExp("pod\\s+'" + pod + "'").test(podfile), 'Podfile 应当声明 pod ' + pod)
    })
  }

  // 共享 scheme：xcodebuild -scheme App 能用的前提。
  // Capacitor 模板**不生成** xcshareddata/xcschemes，只有打开 Xcode 时才会自动建
  // （建在 xcuserdata/ 里，而那个目录被 .gitignore 忽略）。CI 上没有 Xcode GUI，
  // 所以必须显式提交一份到 xcshareddata/，否则 xcodebuild 会报
  // "does not contain a scheme named App"。
  const SCHEME = 'ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme'
  check(exists(SCHEME), SCHEME + ' 应当存在（CI 上 xcodebuild -scheme App 的前提）')
  if (exists(SCHEME)) {
    const scheme = readText(SCHEME)
    check(scheme.indexOf('BlueprintName = "App"') >= 0, 'scheme 应当指向 App target')
    check(scheme.indexOf('BuildableName = "App.app"') >= 0, 'scheme 的产物应当是 App.app')
  }

  // ==========================================================================
  section('2. Info.plist：显示名 / 语言区域 / 竖屏 / 文件共享 / 加密声明')
  // ==========================================================================
  check(exists(INFO_PLIST), INFO_PLIST + ' 应当存在')
  if (exists(INFO_PLIST)) {
    const plist = readText(INFO_PLIST)

    // XML 结构自检：这四条任一不满足，plist 就是坏的，
    // 而 Xcode 对坏 plist 的报错（"The data couldn't be read"）完全指不到行。
    check(plist.indexOf('<?xml version="1.0" encoding="UTF-8"?>') === 0, 'Info.plist 应当以 XML 声明开头')
    check(plist.indexOf('<!DOCTYPE plist PUBLIC') >= 0, 'Info.plist 应当有 DOCTYPE')
    check(plist.indexOf('<plist version="1.0">') >= 0, 'Info.plist 应当有 <plist version="1.0">')
    check(plist.trimEnd().endsWith('</plist>'), 'Info.plist 应当以 </plist> 结尾')
    // 顶层 <dict> 的收尾：键值数量对不上时最容易漏的就是这个
    const openDict = (plist.match(/<dict>/g) || []).length
    const closeDict = (plist.match(/<\/dict>/g) || []).length
    eq(closeDict, openDict, '<dict> 与 </dict> 应当成对（漏一个 Xcode 会整份读不出来）')

    // ---- 显示名 ----
    const display = plistEntry(plist, 'CFBundleDisplayName')
    check(!!display, 'Info.plist 应当有 CFBundleDisplayName')
    if (display) {
      eq(display.type, 'string', 'CFBundleDisplayName 应当是字符串')
      eq(display.value, '小秋记账', 'CFBundleDisplayName 应当是「小秋记账」（桌面上显示的名字）')
    }

    // ---- 开发区域：中文 ----
    // 影响系统弹窗（权限、分享面板）的语言，以及数字/日期的默认格式。
    const region = plistEntry(plist, 'CFBundleDevelopmentRegion')
    check(!!region, 'Info.plist 应当有 CFBundleDevelopmentRegion')
    if (region) {
      eq(region.value, 'zh_CN', 'CFBundleDevelopmentRegion 应当是 zh_CN')
    }

    // ---- 竖屏锁定 ----
    // ⚠️ 只允许 Portrait。只要多一个 Landscape，手机横过来时 Capacitor 的
    // WebView 会跟着转，而小程序侧 app.json 里 pageOrientation 是 portrait，
    // 两边不一致就会出现"Web 布局竖、原生容器横"的错位。
    const orient = plistEntry(plist, 'UISupportedInterfaceOrientations')
    check(!!orient, 'Info.plist 应当有 UISupportedInterfaceOrientations')
    if (orient) {
      eq(orient.type, 'array', 'UISupportedInterfaceOrientations 应当是数组')
      eq(orient.value, ['UIInterfaceOrientationPortrait'],
        'UISupportedInterfaceOrientations 应当只含 UIInterfaceOrientationPortrait（锁竖屏）')
    }
    // iPad 允许竖屏 + 倒置竖屏（都还是竖屏方向，不含横屏）
    const orientIpad = plistEntry(plist, 'UISupportedInterfaceOrientations~ipad')
    if (orientIpad) {
      check(orientIpad.value.every(function (v) { return /^UIInterfaceOrientation(Portrait|PortraitUpsideDown)$/.test(v) }),
        'iPad 方向也应当只有竖向（不含 Landscape*）')
    }
    // 反向断言：整个文件里不许出现横屏常量。这条比上面的数组比较更"抗改写"——
    // 就算有人把方向键挪到别的键名下，这里也会红。
    check(plist.indexOf('UIInterfaceOrientationLandscape') < 0,
      'Info.plist 里不应出现任何 Landscape 方向（本 App 锁竖屏）')

    // ---- 文件共享（与「文件」App 互传账单/备份）----
    // UIFileSharingEnabled      让 Documents/ 出现在「文件」App 的"我的 iPhone"下
    // LSSupportsOpeningDocumentsInPlace  让「文件」App 能原地打开（而不是先拷一份）
    // 两个都要 true；只开前者的话，从「文件」拖进来的账本会被复制成副本。
    const fileSharing = plistEntry(plist, 'UIFileSharingEnabled')
    check(!!fileSharing, 'Info.plist 应当有 UIFileSharingEnabled')
    if (fileSharing) eq(fileSharing.value, true, 'UIFileSharingEnabled 应当是 true（「文件」App 里能看到账本）')

    const inPlace = plistEntry(plist, 'LSSupportsOpeningDocumentsInPlace')
    check(!!inPlace, 'Info.plist 应当有 LSSupportsOpeningDocumentsInPlace')
    if (inPlace) eq(inPlace.value, true, 'LSSupportsOpeningDocumentsInPlace 应当是 true（原地打开，不产生副本）')

    // ---- 出口合规 ----
    // 只用系统 TLS，不含专有加密算法 → false。
    // 缺这个键，每次上传 TestFlight / App Store 都会被强制走"出口合规信息"问答。
    const enc = plistEntry(plist, 'ITSAppUsesNonExemptEncryption')
    check(!!enc, 'Info.plist 应当有 ITSAppUsesNonExemptEncryption')
    if (enc) {
      eq(enc.type, 'bool', 'ITSAppUsesNonExemptEncryption 应当是布尔值')
      eq(enc.value, false, 'ITSAppUsesNonExemptEncryption 应当是 false（只用系统 TLS）')
    }

    // ---- 原有模板键不能被改坏 ----
    // 这几个是 Capacitor iOS 模板的必需品，漏了会白屏或启动即崩。
    ;['CFBundleExecutable', 'CFBundleIdentifier', 'CFBundlePackageType',
      'UILaunchStoryboardName', 'UIMainStoryboardFile'].forEach(function (key) {
      check(!!plistEntry(plist, key), 'Info.plist 应当保留模板键 ' + key)
    })
    const pkgType = plistEntry(plist, 'CFBundlePackageType')
    if (pkgType) eq(pkgType.value, 'APPL', 'CFBundlePackageType 应当是 APPL')
  }

  // ==========================================================================
  section('3. AppIcon：1024×1024、PNG 魔数合法、无 alpha、被 Contents.json 引用')
  // ==========================================================================
  check(exists(APPICON), APPICON + ' 应当存在')
  if (exists(APPICON)) {
    const png = readPngHeader(APPICON)

    // PNG 魔数：89 50 4E 47 0D 0A 1A 0A。字节不对说明文件损坏
    // （常见于被 git 当成文本做了 EOL 转换，或下载时被截断）。
    check(png.magicOk === true, 'AppIcon 应当是合法 PNG（魔数 89 50 4E 47 0D 0A 1A 0A）')
    if (png.magicOk) {
      eq(png.chunkType, 'IHDR', 'PNG 的第一个块应当是 IHDR')
      eq(png.width, 1024, 'AppIcon 的 IHDR 宽度应当是 1024')
      eq(png.height, 1024, 'AppIcon 的 IHDR 高度应当是 1024')
      // 8 位深 + 真彩色（colorType 2 = RGB）。Apple 明确要求 App 图标
      // **不能带透明通道**，colorType 6（RGBA）/ 4（灰度+alpha）都会被拒。
      eq(png.bitDepth, 8, 'AppIcon 应当是 8 位深')
      check(png.colorType === 2 || png.colorType === 0,
        'AppIcon 不应带 alpha 通道（colorType=' + png.colorType + '，Apple 不允许透明图标）')
      note('AppIcon：' + png.width + '×' + png.height + '，colorType=' + png.colorType +
        '，' + Math.round(png.bytes / 1024) + ' KB')
    }
  }

  // Contents.json 必须引用**同名**的那张图，且 size 标成 1024x1024。
  // 名字对不上时 Xcode 的报错是 "The app icon set 'AppIcon' has an unassigned child"，
  // 不会告诉你是哪个文件名写错了。
  check(exists(APPICON_CONTENTS), APPICON_CONTENTS + ' 应当存在')
  if (exists(APPICON_CONTENTS)) {
    let contents = null
    try {
      contents = JSON.parse(readText(APPICON_CONTENTS))
      check(true, 'Contents.json 应当是合法 JSON')
    } catch (e) {
      check(false, 'Contents.json 应当是合法 JSON：' + e.message)
    }
    if (contents) {
      const images = Array.isArray(contents.images) ? contents.images : []
      check(images.length > 0, 'Contents.json 应当至少登记一张图标')
      const entry = images.find(function (i) {
        return String(i.filename || '').indexOf('AppIcon') === 0
      }) || images[0] || {}
      eq(String(entry.filename || ''), 'AppIcon-512@2x.png',
        'Contents.json 里的图标文件名应当是 AppIcon-512@2x.png（与磁盘上的文件一致）')
      eq(String(entry.size || ''), '1024x1024', 'Contents.json 里的 size 应当是 1024x1024')
      // 磁盘上引用的那个文件真的存在（防"改文件名忘了改 Contents.json"）
      const files = images.map(function (i) { return String(i.filename || '') }).filter(Boolean)
      for (const f of files) {
        check(exists('ios/App/App/Assets.xcassets/AppIcon.appiconset/' + f),
          'Contents.json 引用的 ' + f + ' 应当真实存在')
      }
    }
  }

  // Splash 也要在：Capacitor 模板自带，缺了启动时是一屏纯色
  check(exists('ios/App/App/Assets.xcassets/Splash.imageset/Contents.json'),
    'Splash.imageset/Contents.json 应当存在')

  // ==========================================================================
  section('4. GitHub Actions：无签名 .ipa 流水线')
  // ==========================================================================
  check(exists(WORKFLOW), WORKFLOW + ' 应当存在')
  if (exists(WORKFLOW)) {
    const wf = readText(WORKFLOW)

    // ---- 触发方式 ----
    check(/^on:\s*$/m.test(wf) || wf.indexOf('on:') >= 0, 'workflow 应当有 on: 触发器')
    check(wf.indexOf('workflow_dispatch') >= 0, 'workflow 应当支持手动触发（workflow_dispatch）')
    check(/workflow_dispatch:[\s\S]*?version:/.test(wf), 'workflow_dispatch 应当有可选的 version 输入')
    check(/push:\s*[\s\S]*?branches:/.test(wf), 'workflow 应当在 push 到分支时触发')
    check(wf.indexOf("'v*'") >= 0, 'workflow 应当在 push v* 标签时触发')

    // ---- Runner ----
    check(wf.indexOf('macos-latest') >= 0, 'workflow 应当跑在 macos-latest 上（iOS 只能在这上面编）')

    // ---- Node 与依赖 ----
    check(wf.indexOf('actions/setup-node@v4') >= 0, 'workflow 应当用 actions/setup-node@v4')
    check(/node-version:\s*['"]?22['"]?/.test(wf), 'workflow 应当指定 Node 22')
    check(/cache:\s*['"]?npm['"]?/.test(wf), 'workflow 应当开启 npm 依赖缓存')
    check(wf.indexOf('actions/checkout@v4') >= 0, 'workflow 应当用 actions/checkout@v4')
    check(wf.indexOf('npm ci') >= 0, 'workflow 应当用 npm ci 安装依赖（锁死依赖树）')

    // ---- 三道自检 + 构建 ----
    check(wf.indexOf('npm test') >= 0, 'workflow 应当跑 npm test')
    check(wf.indexOf('npm run test:app:all') >= 0, 'workflow 应当跑 npm run test:app:all')
    check(wf.indexOf('npm run build') >= 0, 'workflow 应当跑 npm run build')

    // ⚠️ 顺序：build 必须在 test:app:all 之前。
    // dist.test.js 要求 dist/ 已存在，而 dist/ 不进版本库；先跑 test:app:all
    // 会把那一项记成"未执行（缺构建产物）"并让 run-all.mjs 退出非 0。
    // （本地实测：无 dist → `1 / 5 项没通过`、EXIT=1；先 build 再跑 → 全部 5 项通过。）
    const iBuild = wf.indexOf('npm run build')
    const iAppAll = wf.indexOf('npm run test:app:all')
    check(iBuild >= 0 && iAppAll >= 0 && iBuild < iAppAll,
      'npm run build 应当排在 npm run test:app:all **之前**（dist.test.js 需要 dist/ 产物）')

    // ---- Capacitor 同步 ----
    check(/npx cap sync ios/.test(wf), 'workflow 应当执行 npx cap sync ios')

    // ---- 容器探测（CocoaPods / SPM 兼容）----
    // 这条是防坑核心：写死 -workspace 或 -project 之一，
    // 换依赖模式那天就会 "does not contain a scheme named App"。
    check(wf.indexOf('ios/App/App.xcworkspace') >= 0, 'workflow 应当检测 ios/App/App.xcworkspace 是否存在')
    check(wf.indexOf('-workspace ios/App/App.xcworkspace') >= 0, 'workflow 应当支持 -workspace 编译（CocoaPods 模式）')
    check(wf.indexOf('-project ios/App/App.xcodeproj') >= 0, 'workflow 应当能回退到 -project 编译（SPM 模式）')

    // ---- xcodebuild 的无签名参数 ----
    check(wf.indexOf('xcodebuild') >= 0, 'workflow 应当调用 xcodebuild')
    check(wf.indexOf('CODE_SIGNING_ALLOWED=NO') >= 0, 'workflow 应当传 CODE_SIGNING_ALLOWED=NO')
    check(wf.indexOf('CODE_SIGNING_REQUIRED=NO') >= 0, 'workflow 应当传 CODE_SIGNING_REQUIRED=NO')
    check(wf.indexOf('CODE_SIGNING_IDENTITY=""') >= 0, 'workflow 应当把 CODE_SIGNING_IDENTITY 清空')
    check(wf.indexOf('DEVELOPMENT_TEAM=""') >= 0, 'workflow 应当把 DEVELOPMENT_TEAM 清空')
    check(wf.indexOf('-sdk iphoneos') >= 0, 'workflow 应当用 -sdk iphoneos 编真机架构')
    check(wf.indexOf('-configuration Release') >= 0, 'workflow 应当用 -configuration Release')
    check(wf.indexOf('-scheme App') >= 0, 'workflow 应当用 -scheme App')
    check(wf.indexOf('-derivedDataPath build/ios') >= 0, 'workflow 应当固定 -derivedDataPath build/ios')
    // clean build 两个 action 都要有：只 build 会继承 runner 上的残留中间产物
    check(/\bclean build\b/.test(wf), 'workflow 应当先 clean 再 build')

    // ---- 产物路径与 .ipa 打包 ----
    check(wf.indexOf('build/ios/Build/Products/Release-iphoneos/App.app') >= 0,
      'workflow 应当校验 build/ios/Build/Products/Release-iphoneos/App.app 存在')
    // .ipa 的结构必须是 Payload/App.app —— 复用同一段脚本里的 mkdir/cp 断言
    check(wf.indexOf('Payload') >= 0, 'workflow 应当按 Payload/ 结构打包 .ipa')
    check(/mkdir -p Payload/.test(wf), 'workflow 应当创建 Payload 目录')
    check(wf.indexOf('Payload/App.app') >= 0, 'workflow 应当把 App.app 放进 Payload/App.app')
    check(wf.indexOf('XiaoQiuLedger-unsigned.ipa') >= 0, 'workflow 应当产出 XiaoQiuLedger-unsigned.ipa')
    // zip -y 保留符号链接：.app 里的符号链接丢了，重签会报签名无效
    check(/zip\s+-qry/.test(wf), 'workflow 应当用 zip -qry 打包（-y 保留符号链接）')

    // ---- 校验和 ----
    check(wf.indexOf('SHA256SUMS.txt') >= 0, 'workflow 应当生成 SHA256SUMS.txt')
    check(/shasum -a 256/.test(wf), 'workflow 应当用 shasum -a 256 算校验和')

    // ---- 运行摘要 ----
    check(wf.indexOf('GITHUB_STEP_SUMMARY') >= 0, 'workflow 应当把体积与校验和写进 GITHUB_STEP_SUMMARY')

    // ---- 产物上传 ----
    check(wf.indexOf('actions/upload-artifact@v4') >= 0, 'workflow 应当用 actions/upload-artifact@v4 上传产物')
    check(/retention-days:\s*30/.test(wf), 'workflow 的 artifact 应当保留 30 天')

    // ---- tag 时发 Release ----
    check(wf.indexOf('softprops/action-gh-release@v2') >= 0, 'workflow 应当在 tag 时用 softprops/action-gh-release@v2 发 Release')
    check(wf.indexOf("startsWith(github.ref, 'refs/tags/v')") >= 0,
      'workflow 应当只对 refs/tags/v* 发 Release（分支构建只上传 artifact）')
    check(/permissions:\s*[\s\S]*?contents:\s*write/.test(wf),
      'workflow 应当有 permissions: contents: write（否则建 Release 会 403）')

    // ---- 不能把这些东西写进仓库 ----
    // 无签名流水线的价值就在于**不需要**证书；一旦有人往里塞 secrets，
    // 说明方向跑偏了（而且容易泄露）。
    check(wf.indexOf('secrets.APPLE_ID') < 0 && wf.indexOf('secrets.P12') < 0 &&
      wf.indexOf('secrets.CERTIFICATE') < 0 && wf.indexOf('secrets.PASSWORD') < 0,
      'workflow 里不应出现签名证书/密码类 secrets（这是无签名流水线）')
    check(wf.indexOf('mobileprovision') < 0 && wf.indexOf('.p12') < 0,
      'workflow 里不应引用 .p12 / .mobileprovision（无签名构建不需要）')
  }

  // ==========================================================================
  section('5. .gitignore：不忽略 ios/ 工程，但忽略编译中间物')
  // ==========================================================================
  if (exists('.gitignore')) {
    const gi = readText('.gitignore')
    // ⚠️ 反向断言：不能有"忽略整个 ios/"的规则。
    // 匹配 `ios/`、`ios` 或 `/ios/` 这种独立行（而不是 ios/App/Pods/）。
    const ignoresWholeIos = /^\s*\/?ios\/?\s*$/m.test(gi.replace(/^#.*$/gm, ''))
    check(!ignoresWholeIos, '.gitignore 不应忽略整个 ios/ 目录（原生工程必须进版本库）')
    // Pods/ 与 build/ 应当被忽略（否则一次 pod install 会带进几百 MB）
    check(gi.indexOf('ios/App/Pods/') >= 0, '.gitignore 应当忽略 ios/App/Pods/')
    check(gi.indexOf('ios/App/build/') >= 0, '.gitignore 应当忽略 ios/App/build/')
  }

  // ==========================================================================
  section('6. README.md：多平台架构 / 开发命令 / 自签安装文档')
  // ==========================================================================
  check(exists(README), README + ' 应当存在')
  if (exists(README)) {
    const md = readText(README)

    // ---- 多平台架构 ----
    check(md.indexOf('Capacitor') >= 0, 'README 应当说明 Capacitor')
    check(md.indexOf('Vite') >= 0 || md.indexOf('Vue') >= 0, 'README 应当说明 Vite / Vue 3')
    // 小程序入口必须还在：这是本项目的"原产地"，不能被多平台版取代
    check(md.indexOf('小程序') >= 0, 'README 应当说明微信小程序入口仍然保留')
    // utils/ 零重复复用 —— 这是整个多平台的架构核心
    check(md.indexOf('utils/') >= 0, 'README 应当说明 utils/ 的复用关系')

    // ---- 开发与自检命令 ----
    check(md.indexOf('npm run dev') >= 0, 'README 应当给出 npm run dev')
    check(md.indexOf('npm run build') >= 0, 'README 应当给出 npm run build')
    check(md.indexOf('npm test') >= 0, 'README 应当给出 npm test')
    check(md.indexOf('test:app:all') >= 0, 'README 应当给出 npm run test:app:all')
    check(md.indexOf('tests/run-all.js') >= 0 || md.indexOf('node tests/run-all.js') >= 0,
      'README 应当说明小程序侧的 node tests/run-all.js')

    // ---- CI 产出 .ipa ----
    check(md.indexOf('.github/workflows/build-ios-ipa.yml') >= 0,
      'README 应当指向 .github/workflows/build-ios-ipa.yml')
    check(md.indexOf('.ipa') >= 0, 'README 应当说明 .ipa 产物')
    check(md.indexOf('SHA256SUMS.txt') >= 0, 'README 应当说明 SHA256SUMS.txt 校验和')

    // ---- 自签安装工具：五个都要点到 ----
    ;['AltStore', 'SideStore', 'Sideloadly', '爱思助手', 'TrollStore'].forEach(function (tool) {
      check(md.indexOf(tool) >= 0, 'README 应当说明用 ' + tool + ' 自签安装')
    })
    // 巨魔 = TrollStore 的中文叫法，两种说法都要有，才不会被搜不到
    check(md.indexOf('巨魔') >= 0, 'README 应当提到「巨魔」（TrollStore 的常用叫法）')

    // ---- 坚果云 WebDAV 注意事项 ----
    check(md.indexOf('坚果云') >= 0, 'README 应当提到坚果云')
    check(/WebDAV/i.test(md), 'README 应当提到 WebDAV')
    // 坚果云根目录只允许建文件夹这条坑必须写下来（error 404 ObjectNotFound 的根因）
    check(md.indexOf('/dav/') >= 0, 'README 应当说明坚果云 WebDAV 的 /dav/ 路径约束')
  }

  // ==========================================================================
  section('7. 仓库里不该有本地密钥与构建垃圾')
  // ==========================================================================
  // 证书、描述文件、以及构建产物都不该被提交进来。
  // （build/ios 由 workflow 在 runner 上生成，本地也不该留。）
  const FORBIDDEN = [
    'ios/App/build',
    'ios/DerivedData',
    'XiaoQiuLedger-unsigned.ipa',
    'Payload'
  ]
  for (const rel of FORBIDDEN) {
    check(!exists(rel), rel + ' 不应出现在工作区里（构建中间物 / 打包临时目录）')
  }
  // .p12 / .mobileprovision / .provisionprofile 在 ios/ 下不该存在
  function walk(dir) {
    let out = []
    let entries
    try {
      entries = fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })
    } catch (e) {
      return out
    }
    for (const ent of entries) {
      const rel = dir ? dir + '/' + ent.name : ent.name
      if (ent.isDirectory()) {
        if (ent.name === 'Pods' || ent.name === 'node_modules' || ent.name === 'public') continue
        out = out.concat(walk(rel))
      } else {
        out.push(rel)
      }
    }
    return out
  }
  if (exists('ios')) {
    const files = walk('ios')
    const suspicious = files.filter(function (f) { return /\.(p12|mobileprovision|provisionprofile|cer|key)$/i.test(f) })
    eq(suspicious, [], 'ios/ 下不应存在证书/描述文件（' + suspicious.join('、') + '）')
    note('ios/ 下共 ' + files.length + ' 个文件（已排除 Pods/ 与 public/）')
  }

  finished = true
  report('iOS / CI 静态校验')
}

main().catch(function (e) {
  crash('iOS / CI 静态校验', e)
})
