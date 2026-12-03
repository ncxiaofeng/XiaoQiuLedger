# 小秋记账

一款**本地优先**的个人记账应用。一套业务核心，三个入口：

| 入口 | 技术栈 | 产物 | 状态 |
| --- | --- | --- | --- |
| 微信小程序 | 原生小程序框架（`pages/` + `utils/`） | 小程序代码包 | 保留，原入口 |
| Web / PWA | Vite 6 + Vue 3（`src/`） | `dist/` 静态站点 | 可用 |
| iOS | Capacitor 7 原生壳（`ios/`） | 无签名 `.ipa`（CI 自动构建） | 可用，需自签 |
| Android | Capacitor 7 原生壳（`android/`） | `.apk` / `.aab` | 按需接入 |

**核心承诺：`utils/` 一套业务逻辑，三个入口零重复。**

---

## 一、架构：为什么不是"两份代码"

```
                      ┌──────────────────────────────┐
                      │  utils/  +  data/            │
                      │  纯 CommonJS，零依赖          │
                      │  记账引擎 / 校验 / 存储 / 同步 │
                      │  导入 / 统计 / 主题           │
                      └───────────┬──────────────────┘
                                  │  同一份源码，两种装载方式
              ┌───────────────────┴───────────────────┐
              │                                       │
   ① 小程序原生 require                    ② Vite 的 CJS 包装插件
      （微信运行时直接跑）                  build/vite-plugin-wx-commonjs.mjs
              │                                       │
      ┌───────┴────────┐                  ┌───────────┴────────────┐
      │  微信小程序     │                  │  Vue 3 界面（src/）     │
      │  pages/…        │                  │  ↓                     │
      └────────────────┘                  │  dist/                 │
                                          └───────────┬────────────┘
                                                      │ Capacitor 拷贝
                                        ┌─────────────┴─────────────┐
                                        │                           │
                                  ┌─────┴─────┐               ┌─────┴─────┐
                                  │  iOS 壳    │               │ Android 壳 │
                                  │  ios/      │               │ android/   │
                                  └───────────┘               └───────────┘
```

### 关键设计

**1. `utils/` 是小程序时代的 CommonJS，不能改成 ESM。**
小程序的 `require` 是运行时调用，`utils/accounting.js` 刻意在**函数体内** `require('./validator.js')`，用来躲开 `accounting ↔ validator` 的加载期循环依赖。任何"标准 CJS→ESM 转换"都会把 `require` 提升成顶层静态 import，环立刻成立，浏览器里表现为 `typeMeta is not a function` 或直接 TDZ 崩。

所以 `build/vite-plugin-wx-commonjs.mjs` 自己实现了一个极小的 CJS 运行时（`src/core/cjs-runtime.js`）：把 `utils/` 与 `data/` 的源码**逐字**包进一个 factory 函数，顶层依赖提升成副作用 import 保证求值顺序，函数体内的 `require` 原样保留。`tests-app/build-pipeline.test.js` 就是钉这条约定的。

**2. `wx` 桥接层。**
`src/platform/wx-bridge.js` 在浏览器里实现了一个足够真的 `wx.*` 子集（`getStorage`/`setStorage`/`request`/`showToast`/`navigateTo`…），于是 `pages/` 背后的那套业务代码完全不知道自己在哪个平台上跑。

**3. Capacitor 的价值只有三件。**
原生存储持久化（WKWebView 的 localStorage 会被系统清理）、`Filesystem` 让账单能落到「文件」App、`CapacitorHttp` 绕开 WKWebView 对坚果云 WebDAV 的 CORS 限制。业务逻辑一行都不进原生层。

**4. 构建链路不依赖任何原生二进制。**
`vite.config.mjs` 里 `target: 'esnext'`、`minify: false`、`cssMinify: false`、`commonjsOptions: { include: [] }`、`optimizeDeps.noDiscovery` —— 全部是为了让 Vite 不去 `spawn` esbuild 的原生二进制。`scripts/build.mjs` 另外绕开了 Vite 在 Windows 上 `exec('net use')` 的那次探测。这些在受限 CI、MDM 管制的机器上不是优化，是**能不能跑起来**的区别。

---

## 二、本地开发

```bash
npm ci                 # 严格按 package-lock.json 安装
npm run dev            # Vite dev server（http://localhost:5173）
npm run build          # 产出 dist/，并核对产物完整性
npm run preview        # 用 dist/ 起一个静态预览（不需要 Capacitor）
```

### 自检命令

```bash
node tests/run-all.js      # 小程序侧原有 11 项（引擎/存储/同步/导入/主题/界面/页面）
npm test                   # 上面 11 项 + 多平台桥接 + 界面冒烟
npm run test:app:all       # 多平台全部（含真实打包产物冒烟 + iOS/CI 静态校验）
```

> ⚠️ **`npm run test:app:all` 要求 `dist/` 已存在。**
> 其中 `tests-app/dist.test.js` 是对真实打包产物的冒烟，`tests-app/run-all.mjs` 会把"缺产物"记成**失败**（而不是跳过），退出码非 0。
> 干净检出上请按 `npm run build` → `npm run test:app:all` 的顺序跑。CI 里也是这个顺序，原因见第五节。

`tests-app/` 侧的全部清单：

| 文件 | 覆盖 |
| --- | --- |
| `build-pipeline.test.js` | `utils/` 的 CJS 包裹形状、函数体内 `require` 未被提升 |
| `bridge.test.js` | `wx` 桥接层、启动引导、记账引擎闭环 |
| `ui-smoke.test.mjs` | 六大页面模板、四条界面硬不变量、端到端流程 |
| `dist.test.js` | 真实 `dist/assets/app.js` 在最小 DOM 垫片里的冒烟（需先 build） |
| `ios-ci.test.mjs` | `ios/` 工程、`Info.plist`、AppIcon、GitHub Actions 流水线的静态校验 |

---

## 三、iOS 原生工程

`ios/` 是 Capacitor 生成的**标准 Xcode 工程**，可以直接用 Xcode 打开：

```bash
npm run build            # 先出 dist/
npx cap sync ios         # 把 dist/ 拷进 ios/App/App/public 并同步原生插件
npm run cap:open:ios     # 在 Xcode 里打开
```

### Info.plist 里配置了什么

| 键 | 值 | 为什么 |
| --- | --- | --- |
| `CFBundleDisplayName` | `小秋记账` | 桌面显示名 |
| `CFBundleDevelopmentRegion` | `zh_CN` | 系统弹窗/数字日期格式用中文区域 |
| `UISupportedInterfaceOrientations` | 仅 `UIInterfaceOrientationPortrait` | 锁竖屏，与小程序 `app.json` 的 `pageOrientation: portrait` 一致 |
| `UIFileSharingEnabled` | `true` | Documents 目录出现在「文件」App 的"我的 iPhone"下 |
| `LSSupportsOpeningDocumentsInPlace` | `true` | 「文件」App 原地打开账本，不产生副本 |
| `ITSAppUsesNonExemptEncryption` | `false` | 只用系统 TLS，跳过出口合规问答 |

### 应用图标

`ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` 是脚本生成的 1024×1024 RGB PNG（无 alpha —— Apple 不允许透明图标，也不允许自己画圆角，系统会蒙版裁切）。

```bash
node scripts/make-app-icon.mjs           # 重新生成（改配色见文件顶部的常量）
node scripts/make-app-icon.mjs --check   # 只校验现有图标是否合规
```

> ⚠️ 如果图标缺失或尺寸不对，`xcodebuild` 会在 `CompileAssetCatalog` 阶段失败，报错不会告诉你是哪张图。

### 关于 `App.xcscheme`

Capacitor 的 iOS 模板**不生成共享 scheme** —— 只有你在 Xcode GUI 里打开工程时它才会自动建一份，且建在被 `.gitignore` 忽略的 `xcuserdata/` 里。CI 上没有 GUI，所以仓库里显式提交了：

```
ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme
```

少了这个文件，`xcodebuild -scheme App` 会报 `does not contain a scheme named App`。

---

## 四、GitHub Actions 自动构建无签名 `.ipa`

流水线：**`.github/workflows/build-ios-ipa.yml`**

### 触发方式

| 触发 | 说明 |
| --- | --- |
| `workflow_dispatch` | 手动跑，可选 `version` 输入（留空则取 `package.json` 的 `version`） |
| `push` 到 `main` | 每次合并都出一个可自签的包，上传为 artifact（保留 30 天） |
| `push` `v*` 标签 | 另外自动建 GitHub Release，把 `.ipa` 与 `SHA256SUMS.txt` 挂上去 |

### 产物

| 文件 | 说明 |
| --- | --- |
| `XiaoQiuLedger-unsigned.ipa` | 标准 `Payload/App.app` 结构的**未签名** `.ipa` |
| `SHA256SUMS.txt` | `shasum -a 256` 校验和 |

体积和校验和会写进当次运行的 **Summary** 页面，不用点开日志翻。

### 流水线在做什么

1. `actions/checkout@v4` + `actions/setup-node@v4`（Node 22 + npm 缓存）
2. `npm ci`
3. `npm test`
4. `npm run build`
5. `npm run test:app:all`
6. `npx cap sync ios`（macOS 上自动跑 `pod install` 或同步 SPM）
7. 探测 `ios/App/App.xcworkspace` → 有则 `-workspace`，无则回退 `-project`
8. `xcodebuild` 编无签名 Release 真机包
9. 校验 `App.app` → 压成 `Payload/App.app` → `XiaoQiuLedger-unsigned.ipa`
10. 生成 `SHA256SUMS.txt`、写 Summary、上传 artifact
11. tag 时发 Release

> ⚠️ **为什么 `build` 排在 `test:app:all` 之前**
> 直觉上"先测后构建"更顺，但 `dist.test.js` 需要 `dist/`，而 `dist/` 不进版本库。
> 干净检出上先跑 `test:app:all` 会把那一项记成"未执行（缺构建产物）"并让 `run-all.mjs` 退出非 0。
> 本地实测：无 `dist/` → `1 / 5 项没通过`、`EXIT=1`；先 build 再跑 → `全部 5 项通过`、`EXIT=0`。这不是隐患，是必然复现的。

### 无签名是怎么编过的

```bash
xcodebuild \
  -workspace ios/App/App.xcworkspace \   # 或 -project ios/App/App.xcodeproj
  -sdk iphoneos -configuration Release -scheme App \
  -derivedDataPath build/ios \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGNING_IDENTITY="" \
  DEVELOPMENT_TEAM="" \
  clean build
```

四个签名开关缺一不可：漏了 `CODE_SIGNING_IDENTITY` 会报 `No signing certificate "iOS Development" found`；漏了 `DEVELOPMENT_TEAM` 会报 `Signing requires a development team`。**都不需要配证书** —— 这正是这条流水线的意义。

---

## 五、iOS 自签安装（iPhone 上装未签名 `.ipa`）

无签名 `.ipa` **不能双击安装**，也上不了 App Store。必须用你自己的 Apple ID 在本地重签一次。

### 先核对文件

```bash
# macOS / Linux
shasum -a 256 -c SHA256SUMS.txt

# Windows
certutil -hashfile XiaoQiuLedger-unsigned.ipa SHA256
```

### 方案 A：SideStore / AltStore（长期挂在手机上，可自动续签）

适合长期自用。装一次 AltServer/SideServer 侧载器，之后 `.ipa` 直接在手机上装。

1. 电脑装 **AltServer**（或 SideStore 的配套工具），手机装 **AltStore / SideStore**
2. 手机和电脑在同一个 Wi-Fi 下，AltServer 用你的 Apple ID 给手机装 AltStore
3. 手机上「设置 → 通用 → VPN 与设备管理」里**信任**你的开发者证书
4. 把 `XiaoQiuLedger-unsigned.ipa` 放进「文件」App，在 AltStore 的「My Apps → +」里选中它
5. 免费 Apple ID 的签名**7 天过期**，AltStore 会在后台自动续签（手机要能连回 AltServer）

### 方案 B：Sideloadly（Windows / macOS 通用，一次性安装）

最省事的单次安装，Windows 用户首选。

1. 装 [Sideloadly](https://sideloadly.io/)，iPhone 用数据线连电脑
2. 把 `.ipa` 拖进 Sideloadly，填你的 Apple ID
3. 点 Start，输入 Apple ID 密码（仅用于本地换取签名，不经过第三方服务器）
4. 手机上「设置 → 通用 → VPN 与设备管理」→ 信任该开发者
5. 7 天后过期，重跑一次即可（本地数据不会被清）

### 方案 C：爱思助手（国内网络最顺，图形界面）

1. 电脑装**爱思助手**，iPhone 连线后在「我的设备」里确认已连接
2. 「应用游戏 → 导入安装 → 选择本地 `.ipa`」
3. 首次安装会提示用 Apple ID 签名，按引导登录
4. 手机上信任证书（同上）

> ⚠️ 爱思助手会申请较多权限，且部分版本会捆绑安装组件。只在可信电脑上用。

### 方案 D：TrollStore（巨魔，永久签名，仅限特定系统版本）

**唯一不需要 7 天一续的方案**，但只支持存在 CoreTrust 漏洞的 iOS 版本（大致 iOS 14.0 – 17.0 的特定小版本，具体以 TrollStore 官方兼容表为准）。

1. 设备已装 **TrollStore（巨魔）**
2. 把 `.ipa` 存到「文件」App 或直接 AirDrop 到手机
3. 在「文件」里长按 `.ipa` →「共享」→ TrollStore → Install
4. 或：TrollStore 内点「+」选择该 `.ipa`
5. 装完**永久有效**，不会过期

### 常见报错

| 报错 | 原因与处理 |
| --- | --- |
| `Unable to Install "小秋记账"` / `Please try again later` | 设备上已有同 Bundle ID 的**其他签名**的版本，先删旧的再装 |
| `The application could not be verified` | 证书没被信任。去「设置 → 通用 → VPN 与设备管理」信任开发者 |
| `Failed to install (error 0xE8008016)` | `.ipa` 本身没签名（本流水线产物的正常状态），说明跳过了重签步骤 —— 用 AltStore/Sideloadly 重签，或用 TrollStore 直接装 |
| 打开就闪退 | 多半是签名过期（免费 ID 7 天）。重新签一次，数据在 `localStorage`/Documents 里不会丢 |
| `This app is not available in your country` | Apple ID 区域与 App 无关，通常是网络问题；换个网络或走 SideStore 的 Wi-Fi 配对模式 |
| 免费账号提示「已达 App 数量上限」 | 免费 Apple ID 同时最多 3 个自签 App，删掉一个不用的 |

---

## 六、坚果云 WebDAV 注意事项

云同步走**用户自己的 WebDAV 网盘**，不经过任何服务器。坚果云是国内最常用的一个，但它有几条硬约束（见 `utils/webdav.js` 的文件头注释，都是实测确认的）：

**1. `/dav/` 根目录只允许建文件夹，不允许直接放文件。**
把「文件名」填成根目录下的 `backup.json` 时，`PUT` 必然 `404 ObjectNotFound`。而**只读 GET 看不出来**（"文件不存在"和"父目录不存在"都是 404）。

👉 **默认路径必须带一层文件夹**，比如：

```
https://dav.jianguoyun.com/dav/小秋记账/backup.json
```

其中 `小秋记账/` 这个文件夹要**先在坚果云网页版里手动建好**。

**2. 「测试连接」必须真写一次。**
v1.3.2 之前的版本只发 `GET`，于是出现"测试连接成功、一备份就 404"。现在的 `connectionTest` 会真实 `PUT` 一个探测文件。

**3. 不能列目录、不能建目录。**
`wx.request` 支持 `GET/PUT/DELETE/HEAD/OPTIONS`，但**不支持** `PROPFIND`/`MKCOL`。所以没有"选择文件夹"的 UI，只能填死一个文件路径。

**4. 不做自动重试。**
坚果云免费版限流是 **600 次 / 30 分钟**。退避重试只会把额度烧光，所以要不要重试交给用户点。

**5. 密码要用「应用密码」，不是登录密码。**
坚果云网页版 →「账户信息 → 安全选项 → 添加应用」→ 生成一个专用密码。登录密码走 Basic 认证会失败。

**6. 小程序端要把域名配进白名单。**
`https://dav.jianguoyun.com` 必须配进微信公众平台的「request 合法域名」（HTTPS + 备案 + 证书有效），否则真机/体验版一律 `request:fail url not in domain list`。配不上就把 `utils/webdav.js` 里的 `WEBDAV_ENABLED` 改成 `false`（设置页会隐藏整个「云同步」区域，只留「文件中转」）。

**7. iOS 上必须走 `CapacitorHttp`。**
WKWebView 对跨域 WebDAV 的 `PUT` 会做 CORS 预检而坚果云不返回 `Access-Control-Allow-Origin`。`capacitor.config.json` 里已经启用 `CapacitorHttp`，请求经原生层发出，绕开这条限制。

**8. 多端同时改同一份备份 = 后写覆盖先写。**
没有可靠的锁。建议"一个设备为主，其他设备只读"，或者每次同步前先看时间戳。

### 不用 WebDAV 的替代方案

iOS 上有 `UIFileSharingEnabled` + `LSSupportsOpeningDocumentsInPlace`，可以直接用「文件」App 拷 `backup.json` 进拷出；也可以在设置页用「文件中转」把账单导出成文件，再用微信/AirDrop 发给自己。

---

## 七、项目结构

```
├── app.js / app.json / app.wxss     # 小程序入口（原入口，保留）
├── pages/  components/              # 小程序页面与组件
├── utils/  data/                    # ★ 业务核心，三个入口共用，禁改
├── tests/                           # 小程序侧原有测试（11 项）
├── src/                             # Vue 3 界面
│   ├── core/                        #   引擎 / 引导 / CJS 运行时
│   ├── platform/wx-bridge.js        #   浏览器里的 wx.* 实现
│   ├── components/  views/          #   SFC
│   └── styles/app.css               #   设计令牌（主题变量）
├── build/vite-plugin-wx-commonjs.mjs  # utils/ 的 CJS 包装插件
├── scripts/
│   ├── build.mjs                    #   dev / build / preview 启动器
│   └── make-app-icon.mjs            #   生成 iOS AppIcon（1024×1024）
├── tests-app/                       # 多平台侧测试（含 ios-ci.test.mjs）
├── ios/                             # ★ Capacitor 生成的 Xcode 工程
│   └── App/App/{Info.plist,Assets.xcassets,…}
├── vite.config.mjs
├── capacitor.config.json
└── .github/workflows/build-ios-ipa.yml   # ★ 无签名 .ipa 流水线
```

### 红线

- `utils/`、`data/`、`pages/`、`components/`、`app.js`、`app.json`、`app.wxss`、`tests/`、`tools/` **不许改**。多平台版是通过包装层复用它们，不是在它们身上改。
- 仓库里不留构建垃圾和本地密钥：`.ipa`、`Pods/`、`build/`、证书、描述文件一律不进版本库。

---

## 八、常见问题

**Q：`npm run build` 报 `spawn EPERM`？**
说明构建链路走到了 esbuild 的原生二进制。检查 `vite.config.mjs` 里 `target` 是否被改回了 `es2020`、`minify` 是否被打开、`commonjsOptions.include` 是否被清空。

**Q：浏览器里报 `accounting.typeMeta is not a function`？**
`utils/accounting.js` 里函数体内的 `require('./validator.js')` 被提升了。跑 `npm run test:app` 看 `build-pipeline.test.js` 的具体失败项。

**Q：CI 上 `xcodebuild` 报 `does not contain a scheme named App`？**
两种可能：① 共享 scheme 丢了（见第三节）；② 容器探测选错 —— CocoaPods 模式必须用 `-workspace`。

**Q：`pod install` 失败？**
Windows 上本来就没有 CocoaPods（`npx cap add ios` 只会跳过并提示，这是正常的），macOS 上 `npx cap sync ios` 会补跑。iOS 工程结构与 Pods 无关，产物 `App.app` 的解包结构不受影响。

**Q：能不能上架 App Store？**
不能，也不打算。本项目不出证书、不上架。`ITSAppUsesNonExemptEncryption: false` 只是为了让将来真要上传时少一道合规问答。

---

## License

UNLICENSED · 个人自用项目
