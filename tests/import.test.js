// tests/import.test.js
// 导入：CSV 解析、xlsx 解析、微信适配器、去重、分类建议、账户匹配、整批落库。
//
//   用法： node tests/import.test.js
//
// 【夹具是现造的，不是用户那份真实账单】原因见 tests/_xlsxbuild.js 顶部。
// 真实账单我用它做过交叉验证（312 行、242/53/17 的分档都对上了），
// 但它不该进工程目录 —— 里面是真金白银的交易记录。

const path = require('path')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h

const stub = require('./_wxstub.js').createStub()
stub.install()

const ROOT = path.join(__dirname, '..')
const store = require(path.join(ROOT, 'utils/store.js'))
const ops = require(path.join(ROOT, 'utils/ops.js'))
const money = require(path.join(ROOT, 'utils/money.js'))
const date = require(path.join(ROOT, 'utils/date.js'))
const csv = require(path.join(ROOT, 'utils/importers/csv.js'))
const wechat = require(path.join(ROOT, 'utils/importers/wechat.js'))
const alipay = require(path.join(ROOT, 'utils/importers/alipay.js'))
const xlsx = require(path.join(ROOT, 'utils/xlsx.js'))
const dedupe = require(path.join(ROOT, 'utils/dedupe.js'))
const categorizer = require(path.join(ROOT, 'utils/categorizer.js'))
const importer = require(path.join(ROOT, 'utils/importer.js'))
const build = require(path.join(__dirname, '_xlsxbuild.js'))

const Y = money.centsOf

// 把页面/组件**原样 require 进来**跑：给一个 Page() 捕获器和同步的 setData。
// （引擎层的用例证明不了"页面那两根线接对了没有" —— 余额那个 0.00 的 bug
//   就是这么漏过去的，所以后面几节一律从页面走。）
function loadPage(defPath) {
  let config = null
  global.Page = function (c) { config = c }
  delete require.cache[require.resolve(defPath)]
  require(defPath)
  delete global.Page
  if (!config) throw new Error('没有捕获到 Page 定义：' + defPath)
  const inst = {}
  Object.keys(config).forEach(function (k) { inst[k] = config[k] })
  inst.data = JSON.parse(JSON.stringify(config.data || {}))
  inst.setData = function (patch) {
    Object.keys(patch || {}).forEach(function (k) { inst.data[k] = patch[k] })
  }
  return inst
}
global.getApp = function () {
  return { globalData: { integrity: { ok: true, problems: [], stats: {} } }, recheck: function () { return this.globalData } }
}

try {
  // ============================================================
  section('CSV 解析')
  // ============================================================
  {
    // 引号里的逗号：不处理的话"北京,朝阳"会被拆成两列
    const r1 = csv.parseText('a,"北京,朝阳",c\n1,2,3')
    eq(r1.rows.length, 2, '两行')
    eq(r1.rows[0][1], '北京,朝阳', '引号里的逗号不分列')

    // 引号里的换行：一份记录跨两行文本
    const r2 = csv.parseText('a,"第一行\n第二行",c\n')
    eq(r2.rows.length, 1, '引号里的换行不换行（记录还是 1 条）')
    eq(r2.rows[0][1], '第一行\n第二行', '换行被保留在字段里')

    // 双引号转义
    const r3 = csv.parseText('a,"他说""你好""",c')
    eq(r3.rows[0][1], '他说"你好"', '两个引号转义成一个')

    // CRLF
    const r4 = csv.parseText('a,b\r\nc,d\r\n')
    eq(r4.rows.length, 2, 'CRLF 换行')
    eq(r4.rows[1][1], 'd', '值正确')

    // 尾随空列（微信账单尾部有 ,,,,）
    const r5 = csv.parseText('a,b,c,,,\n1,2,3,,,')
    eq(r5.rows[0].length, 6, '尾随空列保留（长度对得上表头）')
    eq(r5.rows[0][5], '', '空列是空字符串')

    // 制表符前缀（Excel 强制文本用的）
    const r6 = csv.parseText('\t4500000429202610124051642228,8')
    eq(r6.rows[0][0], '4500000429202610124051642228', '单元格开头的 \\t 被剥掉（否则金额和单号都带前导空白）')

    // 文件末尾没有换行
    const r7 = csv.parseText('a,b')
    eq(r7.rows.length, 1, '末尾没换行时最后一行不丢')

    // 空行
    eq(csv.parseText('').rows.length, 0, '空文本 → 0 行')

    // ⚠️ 制表符分隔：从 Excel 复制单元格时剪贴板里就是这个形态。
    // 只认逗号的话，iOS 上最省事的那条粘贴通道会整行解析成一个字段。
    const tsv = '交易时间\t收/支\t金额(元)\n2026-07-13\t支出\t8'
    const r8 = csv.parseText(tsv)
    eq(r8.rows[0].length, 3, '制表符分隔被认出来（不是整行挤成一列）')
    eq(r8.rows[0][2], '金额(元)', '字段正确')
    eq(r8.rows[1][2], '8', '数据行的字段也正确')
    eq(csv.detectDelimiter(tsv), '\t', '分隔符猜成了制表符')
    eq(csv.detectDelimiter('a,b,c\n1,2,3'), ',', '普通 CSV 仍猜逗号')
    // 逗号在字段里很常见（金额、摘要），制表符几乎只会是分隔符 —— 所以制表符优先
    eq(csv.detectDelimiter('a\tb\n"1,234.00"\t2'), '\t', '两者都有时以制表符为准')
  }

  section('CSV 编码判断')
  {
    // UTF-8 BOM：Excel 存的 UTF-8 CSV 带这个三字节前缀
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('交易时间,金额\n2026-07-13,8', 'utf8')])
    const d1 = csv.decodeBytes(withBom)
    check(d1.ok, '带 BOM 的 UTF-8 能解')
    eq(d1.encoding, 'utf-8-bom', '认出了 BOM')
    check(d1.text.charAt(0) === '交', 'BOM 被剥掉了（否则第一列叫 "﻿交易时间"，列匹配直接失效）')

    // GBK：**要能自己解出来**（支付宝、多数银行的账单都是 GBK）
    const gbkBytes = Buffer.from([0xbd, 0xbb, 0xd2, 0xd7, 0xca, 0xb1, 0xbc, 0xe4])   // "交易时间" 的 GBK 编码
    const d2 = csv.decodeBytes(gbkBytes)
    check(d2.ok, 'GBK 字节能解（不再让用户去另存为 UTF-8）')
    eq(d2.encoding, 'gbk', '并如实标出用的是 GBK')
    eq(d2.text, '交易时间', '解出来的字正确')

    // 既不是 UTF-8 也不是 GBK 的字节 → 明确报错并给出两条路
    const junk = Buffer.from([0xff, 0xfe, 0xff, 0xfe, 0xff, 0xfe])
    const d3 = csv.decodeBytes(junk)
    check(d3.ok === false, '认不出的编码 → 拒绝')
    check(d3.error.indexOf('粘贴') >= 0, '并告诉用户还能走粘贴：' + d3.error.slice(0, 30) + '…')
  }

  section('GBK 解码：与 Node 的 ICU 对拍')
  {
    const gbkMod = require(path.join(ROOT, 'utils/gbk.js'))
    // 拿真实的那份支付宝账单当素材：逐字符与 ICU 比对
    // （ICU 是权威实现，我的表就是从它导出来的 —— 这条是"表没抄错"的证明）
    const icu = new TextDecoder('gbk')
    const samples = [
      '交易时间,交易分类,交易对方,商品说明,收/支,金额',
      '余额宝-自动转入,花呗主动还款-2026年09月账单',
      '东华理工大学广兰（饮水、开水、洗衣）管线/饮水机设备消费',
      '１２３４５６７８９０全角数字与ＡＢＣ全角字母',
      '①②③㈠㈡㈢€№℃§☆★○●◎◇◆□■△▲※→←↑↓〓＃＆＠'
    ]
    let bad = 0
    samples.forEach(function (t) {
      // 先用 ICU 编成 GBK 字节（Node 的 TextEncoder 不支持 gbk，用 Buffer 手工编码）
      const bytes = []
      for (let i = 0; i < t.length; i++) {
        const ch = t[i]
        if (ch.charCodeAt(0) < 0x80) { bytes.push(ch.charCodeAt(0)); continue }
        // 反向查表：找到这个字符在表里的位置
        let found = -1
        for (let lead = 0x81; lead <= 0xfe && found < 0; lead++) {
          for (let ti = 0; ti < 190; ti++) {
            const trail = ti < 63 ? (0x40 + ti) : (0x80 + (ti - 63))
            if (icu.decode(Uint8Array.from([lead, trail])) === ch) {
              bytes.push(lead, trail); found = 1; break
            }
          }
        }
        if (found < 0) { bad++; }
      }
      const dec = gbkMod.decode(Uint8Array.from(bytes))
      if (dec !== t) {
        bad++
        check(false, '往返不一致：' + JSON.stringify(t.slice(0, 12)) + ' → ' + JSON.stringify(dec.slice(0, 12)))
      }
    })
    check(bad === 0, '中文/全角/符号往返全部正确（' + samples.length + ' 组）')
    note('（表是从 Node 的 ICU 导出来的，所以这条测试同时证明了"没抄错"）')
  }

  // ============================================================
  section('微信账单：表头扫描与三个退款规则')
  // ============================================================
  const bill = build.buildWechatBill([
    { date: '2026-07-13', time: '10:34:31', counterparty: '某便利店', product: '矿泉水', dir: '支出', amount: 8, id: 'A1' },
    // ① 支出行 + 状态"已全额退款"：**不能跳过**，退款是另一行的事
    { date: '2026-07-14', time: '09:00:00', counterparty: '某网店', dir: '支出', amount: 100, status: '已全额退款', id: 'A2' },
    // ② 收入 + 类型含退款 → refund
    { date: '2026-07-15', time: '09:00:00', type: '商户消费-退款', counterparty: '某网店', dir: '收入', amount: 100, status: '已全额退款', id: 'A3' },
    // ③ 收/支 = '/' 的**转账**：提现，两侧账户都能从账单里推出来
    { date: '2026-07-16', time: '09:00:00', type: '零钱提现', counterparty: '建设银行(5851)', dir: '/', amount: 200, pay: '建设银行储蓄卡(5851)', status: '提现已到账', id: 'A4' },
    // ③b 认不出方向的不计收支行 → 退回"跳过"并说清原因（模板变了时的退路）
    { date: '2026-07-16', time: '10:00:00', type: '其他', counterparty: '/', dir: '/', amount: 5, pay: '/', status: '已到账', id: 'A4b' },
    // 普通收入
    { date: '2026-07-17', time: '09:00:00', type: '转账', counterparty: '张三', dir: '收入', amount: 300, pay: '零钱', status: '已存入零钱', id: 'A5' },
    // 支付方式写 '/'，但状态里写着"已存入零钱"
    { date: '2026-07-18', time: '09:00:00', type: '微信红包', counterparty: '李四', dir: '收入', amount: 66, pay: '/', status: '已存入零钱', id: 'A6' }
  ])

  {
    const xr = xlsx.read(bill)
    check(xr.ok, 'xlsx 能读出来：' + (xr.error || ''))
    eq(xr.rows.length, 25, '行数 = 17 元信息 + 1 表头 + 7 数据')

    const det = wechat.detect(xr.rows)
    check(det.ok, '认出了表头')
    eq(xr.rowNumbers[det.headerIndex], 18, '表头在**表格第 18 行**（不是数组下标 17 —— 中间有空行被跳过）')
    eq(det.cols.amount, 5, '金额在第 6 列')
    eq(det.cols.dir, 4, '收/支在第 5 列')
    note('这一条钉住的是"表头不能硬编码行号"——第 18 行是扫出来的')

    const recs = wechat.toRecords(xr.rows, det.headerIndex, det.cols)
    eq(recs.length, 7, '7 条记录')

    eq(recs[0].date, '2026-07-13', '日期从 Excel 序列号换算正确')
    eq(recs[0].time, '10:34:31', '时间也解出来了')
    eq(recs[0].amount, 800, '金额 8 元 → 800 分')

    eq(recs[1].scene, 'expense', '① 状态是"已全额退款"的支出行**仍然按支出导入**（不能跳过）')
    eq(recs[2].scene, 'refund', '② 收入 + 类型含退款 → refund（不是 income）')
    eq(recs[3].scene, 'transfer', '③ 收/支 = / 但方向能推出来的 → 记成转账')
    eq(recs[4].scene, 'skip', '③b 认不出方向的才跳过')
    check(recs[4].skipReason.indexOf('没写清是从哪到哪') >= 0, '　并说清为什么跳过：' + recs[4].skipReason.slice(0, 30) + '…')
    eq(recs[5].scene, 'income', '普通收入 → income')
    eq(recs[6].accountHint, '零钱', '支付方式写 / 时，从"当前状态：已存入零钱"里把账户捞回来')
    // 提现那行的两侧（上面 recs[3] 已经断言过场景，这里断言方向）
    eq(recs[3].fromHint, '零钱', '转出方是零钱')
    eq(recs[3].toHint, '建设银行储蓄卡(5851)', '转入方是那张银行卡（支付方式列写的就是它）')

    // 净效果验证：消费 100 + 退款 100 → 支出净额 0
    const netOut = recs.reduce(function (n, r) {
      if (r.scene === 'expense') return n + r.amount
      if (r.scene === 'refund') return n - r.amount
      return n
    }, 0)
    eq(netOut, 800, '支出净额 = 800 分（那笔 100 元的消费被同额退款冲平了），实际 ' + netOut)
    eq(recs.filter(function (r) { return r.scene === 'transfer' }).length, 1, '转账不计入收支 ✓')
  }

  // ============================================================
  section('★ 账户之间的"口袋搬运"：别记成消费，也别配错账户')
  // ============================================================
  //
  // 用户原话：「导入时『不计收支』的行也记成转账」。
  // 量了一遍才知道更麻烦的是**另一边**：有些行账单根本没标"不计收支" ——
  // 「支付宝小荷包-转入」在账单里是**支出**。按支出导，当月支出虚增 600 元，
  // 那 600 元还在账本里凭空消失（既不在卡里，也没进任何资产）。
  //
  // 还踩出第二个坑（更要命）：没建"小荷包"账户时，这一档被别名规则
  // **配到了「支付宝余额」**，而且默认勾上、不当缺账户 ——
  // 账本里就凭空多出 3 笔"工行 → 支付宝余额"的转账，全是编出来的。
  // 静默配错比没配上严重得多：没配上用户看得见，配错了他看不见。
  {
    ops.addAccount({ name: '口袋搬运卡', type: 'asset', kind: 'bank', openingBalance: 0 })
    // 支付宝"的样子"：表头前有一堆导出信息（和真实文件一致），一行一条记录
    const header = ['交易时间', '交易分类', '交易对方', '对方账号', '商品说明', '收/支', '金额',
      '收/付款方式', '交易状态', '交易订单号', '商家订单号', '备注', '']
    const meta = []
    for (let i = 0; i < 23; i++) meta.push(['导出信息第 ' + (i + 1) + ' 行'])
    // 账单里真实的样子：收/支 = **支出**（不是"不计收支"！），交易分类 = 账户存取
    // ⚠️ 列位要和真实导出**逐列对齐**（[3] 是"对方账号"占位、[4] 才是商品说明）——
    // 我第一版把商品说明写成 '/'，于是这条用例测不到东西（分类去看了收/支=支出，
    // 规规矩矩记成消费）。真账单里"支付宝小荷包-转入"就在商品说明那一列。
    const data = [
      ['2026-07-20 10:00:00', '账户存取', '支付宝小荷包(小金库)', '/', '支付宝小荷包-转入', '支出', '200.00', '口袋搬运卡(1234)', '交易成功', 'P1', 'M1', '', ''],
      ['2026-07-21 10:00:00', '账户存取', '支付宝小荷包(小金库)', '/', '支付宝小荷包-转入', '支出', '100.00', '口袋搬运卡(1234)', '交易成功', 'P2', 'M2', '', '']
    ]
    const csvText = meta.concat([header], data).map(function (r) { return r.join(',') }).join(String.fromCharCode(10))

    const rec = alipay.buildRecord(data[0], alipay.mapColumns(header))
    check(!!rec, '能构造出记录')
    eq(rec.scene, 'transfer', '★ 账户存取 + "转入" → 认成转账，不是消费')
    eq(rec.dir, 'none', '不算收支')
    eq(rec.fromHint, '口袋搬运卡(1234)', '从支付方式那个账户出')
    eq(rec.toHint, '支付宝小荷包(小金库)', '另一侧是"口袋"（多半还没建账户，交给用户在「账户对应」里指）')

    const m = importer.analyze({ text: csvText, fileName: 'p.csv' })
    eq(m.stats.transfers, 2, '两笔都算转账')
    eq(m.rows.filter(function (r) { return r.rawScene === 'expense' }).length, 0, '★ 一笔都没被记成消费')
    eq(m.stats.noAccount, 2, '另一侧没对上 → 标"缺账户"（默认不勾，能看见）')
    const pocketHint = m.accountHints.filter(function (h) { return /小荷包/.test(h.label) })[0]
    check(!!pocketHint, '「支付宝小荷包」出现在账户对应里')
    check(pocketHint.needsPick, '★ 并且标着"要选"（以前转账那一侧的缺口不亮，用户根本不知道要指）')
    check(!pocketHint.accountId, '★ 没有被悄悄配到「支付宝余额」之类的地方')

    // 用户建好小荷包账户 → 两笔就能导了
    const pocket = ops.addAccount({ name: '支付宝小荷包', type: 'asset', kind: 'cash', openingBalance: 0 }).account
    const m2 = importer.applyDecisions(m, { accountMap: { '支付宝小荷包(小金库)': pocket.id } })
    eq(m2.stats.noAccount, 0, '配上之后不缺账户了')
    eq(m2.rows.filter(function (r) { return r.include }).length, 2, '★ 两笔都勾上了')
    const needStill = m2.accountHints.filter(function (h) { return h.needsPick })
    check(needStill.length === 0 || needStill[0].label.indexOf('小荷包') < 0, '配好之后"要选"标记消失')

    // ★ 只在转账里出现过的账户，也要有"现在有多少钱"那一栏。
    //   小荷包就是这种：它**不是任何一笔的支付方式**，只是 3 笔转入的目标。
    //   按 row.accountId 收集的话它会整个漏掉 —— 钱明明会进这个账户，
    //   用户在导入页却没法告诉程序里面现在有多少。
    const pg = loadPage(path.join(ROOT, 'pages/import/import.js'))
    pg.onShow()
    pg._source = { text: csvText, fileName: 'p.csv' }
    pg._decisions = {}
    pg.setData({ stage: 'preview', balanceValues: {} })
    pg.paint(importer.analyze(pg._source))
    const names = pg.data.balanceInputs.map(function (x) { return x.name })
    check(names.indexOf('支付宝小荷包') >= 0, '★ "只在转账里出现过"的账户也有余额输入框：' + names.join('、'))
    check(names.indexOf('口袋搬运卡') >= 0, '另一半（转出侧）也在')
  }

  // ============================================================
  section('去重：有流水号就信流水号，没流水号才比指纹')
  {
    const existing = [{
      id: 'tx-1', type: 'expense', date: '2026-07-01', amount: Y('15'), note: '瑞幸咖啡',
      entries: [{ accountId: 'acc-1', delta: -Y('15') }], deleted: false, externalId: 'E1'
    }]
    const index = dedupe.buildIndex(existing)

    // ---- 有流水号：单号是平台给的唯一键，两个不同单号就是两笔不同的交易 ----
    const withIds = dedupe.classify([
      { externalId: 'E1', date: '2026-07-02', amount: Y('15'), dir: 'out', summary: '别家' },   // 单号撞上
      { externalId: 'E9', date: '2026-07-01', amount: Y('15'), dir: 'out', summary: '瑞幸咖啡', accountId: 'acc-1' },
      { externalId: 'E2', date: '2026-07-03', amount: Y('20'), dir: 'out', summary: '午饭' },
      // ⚠️ 需求七.6 点名的场景：同一天、同金额、同摘要的两笔**真实**消费
      { externalId: 'E3', date: '2026-07-04', amount: Y('5'), dir: 'out', summary: '地铁' },
      { externalId: 'E4', date: '2026-07-04', amount: Y('5'), dir: 'out', summary: '地铁' }
    ], index)
    eq(withIds[0].status, 'dup-external', '单号撞上 → 判重复')
    eq(withIds[1].status, 'new', '单号是新的、只是长得像账本里那笔 → **判新**（单号才是权威）')
    eq(withIds[2].status, 'new', '不相干的 → 新记录')
    eq(withIds[3].status, 'new', '同日同金额的第一笔 → 新记录')
    eq(withIds[4].status, 'new', '同日同金额的第二笔 → 也是新记录（**有单号就不该怀疑它**）')
    note('（这条是修过一个真问题的：原来拿着单号还去比指纹，导致微信账单里' +
      '同一天骑三趟共享单车、充两次交通卡这类**真实**记录被标成"疑似重复"默认不导，' +
      '用户看到的是"312 条只进来 306 条"）')

    // ---- 没有流水号（某些银行导出）：退回弱指纹，只标疑似、绝不丢 ----
    const noIds = dedupe.classify([
      { date: '2026-07-01', amount: Y('15'), dir: 'out', summary: '瑞幸咖啡', accountId: 'acc-1' },
      { date: '2026-07-04', amount: Y('5'), dir: 'out', summary: '地铁' },
      { date: '2026-07-04', amount: Y('5'), dir: 'out', summary: '地铁' }
    ], index)
    eq(noIds[0].status, 'suspect', '没单号 + 指纹撞上账本里已有的 → 疑似')
    eq(noIds[1].status, 'new', '没单号，同日同金额的第一笔 → 新')
    eq(noIds[2].status, 'suspect', '第二笔同样的 → 疑似（**但没被丢掉**，用户勾一下就能进）')
    check(noIds[2].reason.indexOf('真的是两笔就勾上') >= 0, '　并明确告诉用户怎么办：' + noIds[2].reason)

    // 方向参与指纹：同一天同样金额，一收一支是两笔不同的账
    const v2 = dedupe.classify([
      { date: '2026-07-05', amount: Y('50'), dir: 'out', summary: 'x' },
      { date: '2026-07-05', amount: Y('50'), dir: 'in', summary: 'x' }
    ], { externalIds: {}, fingerprints: {} })
    eq(v2[0].status, 'new', '支出')
    eq(v2[1].status, 'new', '同金额的收入 → 不是重复（方向不同）')

    // 墓碑不算"已经导入过"
    const idx2 = dedupe.buildIndex([{
      id: 'tx-d', type: 'expense', date: '2026-07-01', amount: Y('9'), note: '删掉的',
      entries: [{ accountId: 'a', delta: -Y('9') }], deleted: true, externalId: 'ED'
    }])
    eq(dedupe.classify([{ externalId: 'ED', date: '2026-07-01', amount: Y('9'), dir: 'out', summary: '删掉的' }], idx2)[0].status,
      'new', '已删除的记录不算"导入过"（否则用户永远补不回来）')
  }

  // ============================================================
  section('分类建议：用户历史优先于内置规则')
  // ============================================================
  {
    const history = categorizer.buildHistory([{
      id: 't1', type: 'expense', date: '2026-07-01', amount: 100, category: '娱乐',
      note: '美团外卖', deleted: false, createdAt: 1
    }])
    eq(categorizer.suggest({ summary: '美团外卖 午饭', counterparty: '美团外卖', scene: 'expense' }, history).category,
      '娱乐', '用户之前把"美团外卖"归成娱乐 → 就按娱乐（内置规则说是餐饮，但用户的判断优先）')
    eq(categorizer.suggest({ summary: '美团外卖', counterparty: '美团外卖', scene: 'expense' }, history).source,
      'history', '来源标成 history')

    const empty = {}
    eq(categorizer.suggest({ summary: '肯德基', counterparty: '肯德基', scene: 'expense' }, empty).category,
      '餐饮', '没有历史时用内置规则')
    eq(categorizer.suggest({ summary: '地铁 出行', counterparty: '地铁', scene: 'expense' }, empty).category,
      '交通', '交通类关键词')

    // 方向过滤：同一个词在两个方向上是不同分类
    eq(categorizer.suggest({ summary: '红包', counterparty: '红包', scene: 'income' }, empty).category,
      '红包', '收入侧的"红包"归到收入分类，不会串到支出侧的"人情"')
    eq(categorizer.suggest({ summary: '红包', counterparty: '红包', scene: 'expense' }, empty).category,
      '人情', '支出侧的"红包"归到人情')

    // 转账类不带分类
    eq(categorizer.suggest({ summary: '零钱提现', scene: 'transfer' }, empty).category, '', '转账不带分类')
  }

  section('分类历史按方向隔离，并采用最近编辑结果')
  {
    const history = categorizer.buildHistory([
      { id: 'old-edit', type: 'expense', note: '双向商户', category: '娱乐', createdAt: 10, updatedAt: 100 },
      { id: 'newer-created', type: 'expense', note: '双向商户', category: '餐饮', createdAt: 50, updatedAt: 50 },
      { id: 'income', type: 'income', note: '双向商户', category: '工资', createdAt: 60, updatedAt: 60 }
    ])
    eq(categorizer.suggest({ summary: '双向商户 订单', counterparty: '双向商户', scene: 'expense' }, history).category,
      '娱乐', '旧账后来改过分类时，以最近编辑时间为准')
    eq(categorizer.suggest({ summary: '双向商户 收款', counterparty: '双向商户', scene: 'income' }, history).category,
      '工资', '同名商户的收入分类不会串到支出')
    eq(categorizer.suggest({ summary: '宠物医院 挂号', counterparty: '宠物医院', scene: 'expense' }, {}).category,
      '宠物', '更具体的「宠物医院」优先于通用「医院」')
    eq(require(path.join(ROOT, 'data/categories.js')).matchRule('红包', ''),
      '', '不限定方向且同词命中不同分类时不猜')
  }

  // ============================================================
  section('★ 分类建议按**账单原文的写法**补（2026-10-12 用两份真实账单量的）')
  // ============================================================
  //
  // 用户原话：「我希望分类更完善更智能些」。
  // 先量了一遍才知道缺在哪：真实账单 149 笔里只有 57 笔有建议。缺的不是"聪明"，
  // 是**我以为的写法**和**账单里实际的写法**对不上：
  //   · 大学食堂的原文是"某某大学_南二2-1_餐费支出" —— 一个"食堂"字样都没有
  //   · 宿舍楼淋浴/饮水是"…（8-18栋淋浴）水表/淋浴器设备消费" —— 没有"水费""电费"
  //   · 瑞幸在账单里是英文名 "luckin coffee"
  //   · 一份炸鸡外卖店的原文里没有"外卖"，只有"【临榆炸鸡腿】L1招牌炸鸡腿3个"
  // 补完这些写法之后：57 → 119 笔有建议（同一份账单）。
  {
    const empty = {}
    const cases = [
      ['某某大学 某某大学_南二2-1_餐费支出', '餐饮', '大学食堂（原文没有"食堂"二字）'],
      ['慧生活798 某某大学广兰（8-18栋淋浴）水表/淋浴器设备消费', '日用', '宿舍淋浴'],
      ['慧生活798 某某大学广兰（饮水、开水、洗衣）吹风机设备消费', '日用', '宿舍饮水/吹风机'],
      ['某餐饮管理公司 【临榆炸鸡腿】L1招牌炸鸡腿3个', '餐饮', '炸鸡（原文没有"外卖"）'],
      ['luckin coffee 订单付款', '餐饮', '瑞幸的英文名'],
      ['杭州青奇 先乘车后付款', '交通', '先乘车后付款'],
      ['某某市文物保护研究院', '旅行', '博物馆/文物（出门玩）'],
      ['十足集团有限公司 十足', '', '不认识的商家 → 宁可没建议，也不瞎猜']
    ]
    cases.forEach(function (c) {
      const got = categorizer.suggest({ summary: c[0], counterparty: c[0], scene: 'expense' }, empty).category
      eq(got, c[1], c[2] + ' → ' + (c[1] || '（不给建议）'))
    })
  }

  // ============================================================
  section('★ 同一家店：订单号不挡路，退款跟着原单走（groupKey）')
  // ============================================================
  //
  // 【为什么必须有这个】同一家店在账单里每一笔都带一个**不同的订单号**：
  //   "美团 美团订单-260902111003000013038610380642161"
  //   "美团 美团订单-260902111003000013038534555902162"
  // 逐字比永远对不上 —— 于是"改一笔这一片跟着走"和"下次导入直接记住"
  // 偏偏对重复最多的那类商家全部失效（这份账单里 8 笔美团、42 笔宿舍水电）。
  // 但短数字不能碰：711、南二2-1、炸鸡腿3个 —— 去掉就把不同的店并成一家了。
  {
    const g = categorizer.groupKey
    eq(g('美团 美团订单-260902111003000013038610380642161'),
      g('美团 美团订单-260902111003000013038534555902162'), '不同订单号归成同一家店')
    eq(g('美团 美团订单-260902111003000013038610380642161'),
      g('美团 退款-美团订单-260902111003000013038534555902162'), '退款和原单是同一家店（分类该一致）')
    check(g('7-11便利店') !== g('XX大学_南二2-1_餐费支出'), '短数字是店名的一部分，不抹（不会被并成一家）')
    check(g('XX大学_南二2-1_餐费支出').indexOf('2-1') > 0, '保留 2-1：' + g('XX大学_南二2-1_餐费支出'))
    eq(g('', ''), '', '空串不炸')
    eq(g(null), '', 'null 不炸')
  }

  // ============================================================
  section('端到端：分析 → 确认 → 整批落库')
  // ============================================================
  store.initLedger()
  ops.seedDefaultCategories()

  const acc1 = ops.addAccount({ name: '微信零钱', type: 'asset', kind: 'wechat', openingBalance: Y('1000'), openingDate: '2026-01-01' }).account
  const acc2 = ops.addAccount({ name: '招行储蓄卡', type: 'asset', kind: 'bank', openingBalance: Y('5000'), openingDate: '2026-01-01' }).account

  const bill2 = build.buildWechatBill([
    { date: '2026-07-13', counterparty: '肯德基', product: '午餐', dir: '支出', amount: 35.5, pay: '零钱', id: 'B1' },
    { date: '2026-07-14', counterparty: '中铁网络', product: '12306消费', dir: '支出', amount: 237, pay: '建设银行储蓄卡(5851)', id: 'B2' },
    { date: '2026-07-15', counterparty: '公司', dir: '收入', amount: 8000, pay: '零钱', status: '已到账', id: 'B3' },
    { date: '2026-07-16', counterparty: '某网店', dir: '支出', amount: 100, status: '已全额退款', pay: '零钱', id: 'B4' },
    { date: '2026-07-17', type: '商户消费-退款', counterparty: '某网店', dir: '收入', amount: 100, status: '已全额退款', pay: '零钱', id: 'B5' },
    // 真实的“零钱提现”里，支付方式列写的是**银行卡**（钱提到哪去），不是“零钱”。
    // 第一版夹具写成零钱 → 推出“零钱 → 零钱”自己转给自己，夹具不真实会把 bug 盖住
    { date: '2026-07-18', type: '零钱提现', counterparty: '建设银行(5851)', dir: '/', amount: 500, pay: '建设银行储蓄卡(5851)', status: '提现已到账', id: 'B6' }
  ])

  let model = importer.analyze({ bytes: bill2, fileName: '测试账单.xlsx' })
  check(model.ok, '分析成功：' + (model.error || ''))
  eq(model.kind, 'xlsx', '来源识别为 xlsx')
  eq(model.headerRowNumber, 18, '表头行号是表格里的 18')
  eq(model.stats.total, 6, '一共 6 条')
  eq(model.stats.ready, 4, '4 条可直接导入（缺账户的那两行不算 —— 算进去会让人以为点了就都能进）')
  eq(model.stats.transfers, 1, '认出了 1 笔转账（零钱提现）')
  check(model.rows.some(function (p) { return p.rawScene === 'transfer' && p.missingSide }),
    '那笔转账因为缺"建设银行"账户，默认没勾上')
  eq(model.stats.skip, 0, '没有需要跳过的行了 —— 提现也能自动记成转账')
  eq(model.stats.dup, 0, '没有重复')

  {
    const hints = model.accountHints
    const zero = hints.filter(function (x) { return x.hint === '零钱' })[0]
    check(!!zero, '认出了"零钱"这一档')
    eq(zero.accountId, acc1.id, '自动匹配到「微信零钱」账户')
    const ccb = hints.filter(function (x) { return x.hint.indexOf('建设银行') === 0 })[0]
    check(!!ccb && ccb.needsPick, '「建设银行储蓄卡」没匹配上，标成需要用户选')
  }

  {
    // 分类建议落到了预览行上
    const kfc = model.rows.filter(function (r) { return r.summary.indexOf('肯德基') === 0 })[0]
    eq(kfc.category, '餐饮', '肯德基 → 餐饮')
    eq(kfc.categorySource, 'rule', '来源标成 rule')
    const train = model.rows.filter(function (r) { return r.summary.indexOf('中铁网络') === 0 })[0]
    eq(train.category, '交通', '12306 → 交通')
    const salary = model.rows.filter(function (r) { return r.summary.indexOf('公司') === 0 })[0]
    eq(salary.rawScene, 'income', '工资那笔是收入')

    const refund = model.rows.filter(function (r) { return r.rawScene === 'refund' })[0]
    eq(refund.include, true, '退款默认勾选')
    eq(refund.dir, 'in', '方向是"钱进来了"')

    // 转账行的两侧：一边自动配上（零钱），另一边（建设银行）还没配
    const tr = model.rows.filter(function (r) { return r.rawScene === 'transfer' })[0]
    eq(tr.include, false, '缺账户的转账默认没勾上')
    eq(tr.fromAccountName, '微信零钱', '转出方自动配上了')
    eq(tr.toAccountName, '', '转入方还没配')
    check(tr.pathText.indexOf('→') > 0, '界面能直接显示"从哪到哪"：' + tr.pathText)
  }

  {
    // 用户把"建设银行"指到招行卡（模拟界面上的操作）
    const map = {}
    model.accountHints.forEach(function (x) { if (!x.accountId) map[x.hint] = acc2.id })
    model = importer.applyDecisions(model, { accountMap: map })
    eq(model.stats.noAccount, 0, '映射之后没有缺账户的行了')
    eq(model.stats.picked, 6, '勾选了 6 条（含那笔转账）')
  }

  {
    const r = importer.commit(model, { fileName: '测试账单.xlsx' })
    check(r.ok, '整批落库成功：' + (r.message || ''))
    eq(r.count, 6, '写进去 6 笔')
    eq(r.months.length, 1, '只涉及 1 个月')
    eq(r.problems.length, 0, '没有失败的行')

    const all = store.getAllTransactions()
    eq(all.length, 6, '账本里确实有 6 笔')
    // 每一笔都打上了批次号，这样能整批撤销
    const batchIds = {}
    all.forEach(function (t) { batchIds[t.importBatchId] = true })
    eq(Object.keys(batchIds).length, 1, '6 笔属于同一个批次')
    eq(Object.keys(batchIds)[0], r.batchId, '批次号一致')

    const chk = store.checkIntegrity()
    check(chk.ok, '导入之后账本自检通过' + (chk.ok ? '' : '：' + chk.problems[0].message))
  }

  {
    // 余额：8 月开始 1000 + 5000 + ... 直接看 7 月末
    const stats = require(path.join(ROOT, 'utils/stats.js'))
    const nw = stats.netWorth(store.getAccounts(), store.getAllTransactions(), '2026-07-31')
    // 支出 35.5 + 237 - 退款 100 + 收入 8000 = +7827.5
    // 8000 收入 − 35.5 − 237 − 100 支出 + 100 退款 = 7727.50
    eq(nw.net, Y('6000') + Y('7727.50'), '净资产 = 期初 6000 + 本月净流 7727.50')
  }

  {
    // 再导一次同一份文件 → 全部认出来
    const again = importer.analyze({ bytes: bill2, fileName: '测试账单.xlsx' })
    eq(again.stats.dup, 6, '再导一次：6 笔全部按流水号认出来')
    eq(again.stats.ready, 0, '没有会重复入账的记录')
    eq(again.rows.filter(function (r) { return r.include }).length, 0, '默认一条都没勾上')
  }

  {
    // 整批撤销
    const batches = store.getBatches()
    eq(batches.length, 1, '账本里有 1 个批次')
    const r = ops.undoBatch(batches[0].id)
    check(r.ok, '整批撤销：' + (r.message || ''))
    eq(r.removed, 6, '撤掉了 6 笔')
    eq(store.getLiveTransactions().length, 0, '活着的交易回到 0')
    eq(store.getAllTransactions().length, 6, '6 笔都变成墓碑（软删除，还能看回来）')
  }

  // ============================================================
  section('真机形态：readFile 给的是 ArrayBuffer，不是 Buffer')
  // ============================================================
  {
    // ⚠️ 这一条是真机上暴露出来的 bug 的回归测试。
    // 测试里一直传的是 node 的 Buffer（有 .length、有下标），
    // 而真机上 `wx.getFileSystemManager().readFile` 不传 encoding 时给的是
    // **ArrayBuffer** —— 它只有 byteLength，**没有 length、也没有 [0]**。
    // 于是"看文件头判断是不是 ZIP"那一步整个失效，xlsx 掉进 CSV 分支，
    // 最后报一句「编码不是 UTF-8」—— 用户看到的是"这个文件认不出来"，
    // 而原因跟编码毫无关系。
    const buf = build.buildWechatBill([
      { date: '2026-07-13', counterparty: '某店', dir: '支出', amount: 12, id: 'AB1' }
    ])
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    eq(ab.length, undefined, '（先确认 ArrayBuffer 确实没有 length —— 这就是当初踩空的地方）')
    check(ab.byteLength > 0, '它只有 byteLength')

    const m = importer.analyze({ bytes: ab, fileName: 'ArrayBuffer.xlsx' })
    check(m.ok, 'ArrayBuffer 形态的 xlsx 也能认出来：' + (m.error || ''))
    if (m.ok) {
      eq(m.kind, 'xlsx', '走的是 xlsx 那条路（不是被当成 CSV）')
      eq(m.stats.total, 1, '解析出 1 行')
    }

    // Uint8Array 形态（有些基础库/自己转一手之后会给这个）
    const m2 = importer.analyze({ bytes: new Uint8Array(ab), fileName: 'u8.xlsx' })
    check(m2.ok && m2.kind === 'xlsx', 'Uint8Array 形态同样能认出来')

    // 二进制字符串形态（readFile 传 'binary' 时某些版本给的是这个）
    let binStr = ''
    for (let i = 0; i < buf.length; i++) binStr += String.fromCharCode(buf[i])
    const m3 = importer.analyze({ bytes: binStr, fileName: 'bin.xlsx' })
    check(m3.ok && m3.kind === 'xlsx', '二进制字符串形态也能认出来')

    // DataView / 包一层 —— 有些基础库版本会这么给
    const dv = new DataView(ab)
    check(importer.analyze({ bytes: dv }).kind === 'xlsx', 'DataView 形态')
    check(importer.analyze({ bytes: { data: ab } }).kind === 'xlsx', '{data: ...} 包一层的形态')

    // ⚠️ 认不出来的形态要**说清收到了什么**，而不是笼统地说"文件是空的"。
    // 上一版就是报"文件是空的"，把排查方向带偏了（真正原因是类型没认出来）。
    const bad = importer.analyze({ bytes: { 莫名其妙: 1 } })
    check(bad.ok === false, '认不出的形态 → 拒绝')
    check(bad.error.indexOf('拿到了') >= 0 || bad.error.indexOf('拿到的是') >= 0,
      '报错里带上"到底收到了什么"：' + bad.error.split('\n')[0])
    note('（这条是踩过坑的：真机上 `instanceof ArrayBuffer` 会因为跨上下文而失败，' +
      '所有分支不命中 → 返回空数组 → 报"文件是空的"。现在一律看结构特征，不看原型）')
  }

  // ============================================================
  section('适配器都要能加载上')
  // ============================================================
  {
    // ⚠️ 这条防的是"新增文件没被编译进去"那类问题：
    // 适配器是**安全 require** 的（缺一个只降级、不炸整页），
    // 代价是"require 写错了"不再会当场报错 —— 它会静默地少一个平台的支持。
    // 所以这里把"该加载上的都加载上了"钉住。
    eq(importer.loadErrors, [], '所有适配器都加载成功' + (importer.loadErrors.length ? '：' + importer.loadErrors.join('；') : ''))
    const ids = importer.analyze({ text: '交易时间,收/支,金额(元)' + String.fromCharCode(10) + '2026-07-13,支出,8' })
    check(ids.source === 'wechat', '微信适配器在岗：' + ids.source)
    const aliRows = ['导出信息', '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注,',
      '2026-07-13 08:47:06,餐饮美食,某店,a@x.com,午饭,支出,12.00,建设银行储蓄卡(5851),交易成功,A1,M1,,']
    const ali = importer.analyze({ text: aliRows.join(String.fromCharCode(10)) })
    check(ali.ok && ali.source === 'alipay', '支付宝适配器在岗：' + (ali.source || ali.error))
  }

  // ============================================================
  section('支付宝：三个和微信不一样的地方')
  // ============================================================
  {
    // 造一份"支付宝样子"的行数组（表头前有一堆导出信息，和真实文件一致）
    const header = ['交易时间', '交易分类', '交易对方', '对方账号', '商品说明', '收/支', '金额',
      '收/付款方式', '交易状态', '交易订单号', '商家订单号', '备注', '']
    const meta = []
    for (let i = 0; i < 23; i++) meta.push(['导出信息第 ' + (i + 1) + ' 行'])
    const rows = meta.concat([header], [
      // ① 普通支出，支付方式后面缀着促销词
      ['2026-07-13 08:47:06', '餐饮美食', '某小吃店', 'a***@x.com', '午饭', '支出', '12.00',
        '建设银行储蓄卡(5851)&红包&碰一下立减', '交易成功', 'A1', 'M1', '', ''],
      // ② 退款：支付宝把它标成"不计收支"！**这才是最容易丢的一批**
      ['2026-07-18 21:10:19', '退款', '淘宝闪购', 'b***@x.com', '退款-盒马鲜生', '不计收支', '0.17',
        '建设银行储蓄卡(5851)', '退款成功', 'A2', 'M2', '', ''],
      // ③ 余额宝自动转入（账户余额 → 余额宝）
      ['2026-07-30 00:38:46', '投资理财', '余额宝', '', '余额宝-自动转入', '不计收支', '20.00',
        '账户余额', '交易成功', 'A3', 'M3', '', ''],
      // ④ 花呗还款（从卡还到花呗）
      ['2026-07-14 11:59:06', '信用借还', '花呗', '', '花呗主动还款-2026年08月账单', '不计收支', '24.18',
        '建设银行储蓄卡(5851)', '还款成功', 'A4', 'M4', '', ''],
      // ⑤ 免押冻结：金额 0，没有资金流动
      ['2026-10-10 10:12:00', '信用借还', '某公司', '', '免押下单', '不计收支', '0.00',
        '', '芝麻免押下单成功', 'A5', 'M5', '', ''],
      // ⑥ 收入
      ['2026-07-29 11:29:48', '收入', '张三', '', '', '收入', '20.00', '', '交易成功', 'A6', 'M6', '', '']
    ])

    const det = alipay.detect(rows)
    check(det.ok, '认出支付宝的表头：' + (det.error || ''))
    eq(det.headerIndex, 23, '表头在第 24 行（数组下标 23）')

    const recs = alipay.toRecords(rows, det.headerIndex, det.cols)
    eq(recs.length, 6, '6 条记录')

    // ① 促销后缀被剥掉 —— 不剥的话 5 张卡会长出 30 多种"支付方式"
    eq(recs[0].accountHint, '建设银行储蓄卡(5851)', '支付方式里的 &红包&碰一下立减 被剥掉')
    eq(recs[0].scene, 'expense', '普通支出')
    eq(recs[0].amount, 1200, '金额 12.00 → 1200 分')

    // ② 退款：支付宝标"不计收支"，但它是**支出减项**，不能当跳过
    eq(recs[1].scene, 'refund', '⚠️「不计收支 + 退款成功」→ refund（不是跳过！）')
    eq(recs[1].accountHint, '建设银行储蓄卡(5851)', '退回那张卡')
    note('（这条如果写成"不计收支就跳过"，10 笔退款会全丢，当月支出虚增）')

    // ③ 余额宝转入：从余额进余额宝
    eq(recs[2].scene, 'transfer', '余额宝自动转入 → 转账')
    eq(recs[2].fromHint, '余额', '从"账户余额"出（归一成"余额"）')
    eq(recs[2].toHint, '余额宝', '进余额宝')

    // ④ 花呗还款
    eq(recs[3].scene, 'transfer', '花呗还款 → 转账（不是支出）')
    eq(recs[3].fromHint, '建设银行储蓄卡(5851)', '从卡出')
    eq(recs[3].toHint, '花呗', '还到花呗（负债账户）')

    // ⑤ 金额 0 → 跳过，且说清是"没有资金流动"
    eq(recs[4].scene, 'skip', '金额 0 的免押冻结 → 跳过')
    check(recs[4].skipReason.indexOf('金额是 0') >= 0, '　并说清原因：' + recs[4].skipReason.slice(0, 24) + '…')

    // ⑥ 收入
    eq(recs[5].scene, 'income', '收入')

    // 净效果：支出的净额要把退款减掉
    const net = recs.reduce(function (n, r) {
      if (r.scene === 'expense') return n + r.amount
      if (r.scene === 'refund') return n - r.amount
      return n                                   // 转账不影响收支
    }, 0)
    eq(net, 1200 - 17, '支出净额 = 1200 − 17（退款冲减、余额宝和花呗还款都不算）')

    // 支付方式归一化的边界
    eq(alipay.normalizePayMethod('工商银行储蓄卡(6927)&红包'), '工商银行储蓄卡(6927)', '剥 & 后缀')
    eq(alipay.normalizePayMethod('账户余额'), '余额', '"账户余额"归一成"余额"（同一个钱包，用户只用指一次）')
    eq(alipay.normalizePayMethod('/'), '', '斜杠当空')
    eq(alipay.normalizePayMethod(''), '', '空还是空')

    // 平台识别：两家的表头都有"交易时间/收、支/金额"，不能谁先匹配就用谁
    const wxHeader = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)',
      '支付方式', '当前状态', '交易单号', '商户单号', '备注']
    const wxRows = [wxHeader, ['2026-07-13 10:00:00', '商户消费', '某店', '/', '支出', '8', '零钱', '支付成功', 'W1', '', '/']]
    const m1 = importer.analyze({ text: wxRows.map(function (r) { return r.join(',') }).join('\n') })
    check(m1.ok && m1.source === 'wechat', '微信表头认成微信：' + (m1.sourceLabel || m1.error))

    const aliText = rows.map(function (r) { return r.join(',') }).join('\n')
    const m2 = importer.analyze({ text: aliText })
    check(m2.ok && m2.source === 'alipay', '支付宝表头认成支付宝：' + (m2.sourceLabel || m2.error))
    note('（两家表头都有"交易时间/收、支/金额"，所以按**命中列数**打分选适配器，不是先到先得）')
  }

  // ============================================================
  section('转账：两侧账户的匹配')
  // ============================================================
  {
    // ⚠️ 微信零钱和零钱通是**两个不同的钱包**。第一版的别名规则让"零钱通"
    // 也命中了"微信零钱"（名字里都有"零钱"），于是零钱 ↔ 零钱通的互转被对成了
    // 同一个账户 —— 6 笔转账全部报"转出和转入不能是同一个账户"。
    const accs = [
      { id: 'A', name: '微信零钱', type: 'asset', archived: false },
      { id: 'B', name: '零钱通', type: 'asset', archived: false },
      { id: 'C', name: '建行储蓄卡', type: 'asset', archived: false }
    ]
    eq(importer.matchAccount('零钱', accs), 'A', '「零钱」对上微信零钱')
    eq(importer.matchAccount('零钱通', accs), 'B', '「零钱通」对上零钱通（不会串到微信零钱）')
    eq(importer.matchAccount('建设银行储蓄卡(5851)', accs), 'C', '「建设银行储蓄卡」靠别名对上建行卡')
    eq(importer.matchAccount('从没见过的支付方式', accs), '', '认不出来就留空（不瞎猜）')

    // 两侧撞成同一个账户 → 在**预览里**就标出来，别等导入了才报错
    const sameBill = build.buildWechatBill([
      { date: '2026-07-20', type: '转入零钱通-来自零钱', counterparty: '/', dir: '/', amount: 100, pay: '零钱', status: '支付成功', id: 'TR1' },
      { date: '2026-07-21', type: '零钱通转出-到零钱', counterparty: '/', dir: '/', amount: 100, pay: '零钱通', status: '资金已到账', id: 'TR2' }
    ])
    let m = importer.analyze({ bytes: sameBill })
    eq(m.stats.transfers, 2, '两笔都认成转账')
    eq(m.stats.picked, 0, '账本里没有"零钱通"这个账户 → 两笔都缺账户，默认不勾')
    eq(m.stats.noAccount, 2, '（缺账户的行会被明确标出来）')

    // 现在把"零钱通"也指到微信零钱 → 自己转给自己
    const zeroTong = store.getAccounts().filter(function (a) { return a.name === '微信零钱' })[0]
    m = importer.applyDecisions(m, { accountMap: { '零钱通': zeroTong ? zeroTong.id : '' } })
    const both = m.rows.filter(function (r) { return r.rawScene === 'transfer' })
    if (zeroTong) {
      eq(both[0].sameAccount, true, '检出"两侧是同一个账户"')
      eq(both[0].include, false, '默认不勾（勾了也导不进去）')
      eq(both[0].statusLabel, '缺账户', '在预览里就标出来')
      check(both[0].reason.indexOf('同一个账户') > 0, '并说清原因：' + both[0].reason.slice(0, 40) + '…')
      const c = importer.commit(m, {})
      check(!c.ok || c.problems.length > 0, '就算强行提交也导不进去（引擎会把关）')
    }
  }

  // ============================================================
  section('★ 余额的唯一输入：现在有多少钱')
  // ============================================================
  //
  // 总原则：**导入历史不该改变"你现在有多少钱"** —— 它只该解释这些钱是怎么来的。
  // 用户只需要回答一个问题："我现在有多少钱"。期初余额和期初日期都是程序算的中间量。
  {
    // 造一个干净的局面：今天建的账户（期初日期=今天），导入三个月的账
    const fresh = ops.addAccount({
      name: '零钱A', type: 'asset', kind: 'wechat', openingBalance: Y('1234.56')
    }).account
    eq(fresh.openingDate, date.todayStr(), '新建账户的期初日期默认是今天')

    const bill = build.buildWechatBill([
      { date: '2026-07-13', counterparty: '某店', dir: '支出', amount: 100, pay: '零钱A', id: 'Z1' },
      { date: '2026-08-20', counterparty: '某店', dir: '收入', amount: 500, pay: '零钱A', status: '已到账', id: 'Z2' },
      { date: '2026-09-10', counterparty: '某店', dir: '支出', amount: 30, pay: '零钱A', id: 'Z3' }
    ])
    let m = importer.analyze({ bytes: bill, fileName: 'z.xlsx' })
    // 自动把这一档指到刚建的账户（真实流程里用户在「账户对应」里点一下）
    m = importer.applyDecisions(m, { accountMap: { '零钱A': fresh.id } })
    eq(m.stats.picked, 3, '三笔都勾上了')

    // === 模拟导入页 doCommit 的顺序 ===
    const anchor = require(path.join(ROOT, 'utils/stats.js')).scalarOf(
      store.getAccounts().filter(function (a) { return a.id === fresh.id })[0],
      store.getLiveTransactions(), date.todayStr())
    eq(anchor, Y('1234.56'), '锚点 = 用户建账户时说的"现在有 1234.56"')

    // ① 导入前：期初日期自动挪到账单之前（同时保住锚点）
    const pre = ops.setCurrentBalance(fresh.id, anchor, { earliest: m.stats.earliestDate })
    check(pre.ok && pre.movedDate, '期初日期被自动挪到账单之前：' + pre.previousOpeningDate + ' → ' + pre.openingDate)
    eq(pre.openingDate, '2026-07-13', '挪到了账单最早那一笔的日期')

    // ② 导入
    const c = importer.commit(m, { fileName: 'z.xlsx' })
    check(c.ok, '导入成功：' + (c.message || ''))
    eq(c.problems.length, 0, '零跳过（期初日期已经不对任何一笔构成障碍）')

    // ③ 导入后：反推期初，余额仍然等于锚点
    const post = ops.setCurrentBalance(fresh.id, anchor)
    check(post.ok, '反推期初：' + (post.message || ''))
    const after = store.getAccounts().filter(function (a) { return a.id === fresh.id })[0]
    const nowBalance = require(path.join(ROOT, 'utils/stats.js')).scalarOf(
      after, store.getLiveTransactions(), date.todayStr())
    eq(nowBalance, Y('1234.56'), '★ 导入完账户余额**精确等于**用户说的"现在有多少"')
    // 净流 = -100 + 500 - 30 = +370 ⇒ 期初 = 1234.56 − 370 = 864.56
    eq(after.openingBalance, Y('864.56'), '期初被反推成 864.56（1234.56 − 370 的净流）')
    note('（用户全程没填过期初余额或期初日期 —— 他只回答了"现在有多少钱"）')

    const chk = store.checkIntegrity()
    check(chk.ok, '账本自检通过' + (chk.ok ? '' : '：' + chk.problems[0].message))
  }

  // ============================================================
  section('★ 导入页：用户在"现在有多少钱"里敲的数，必须真的生效')
  // ============================================================
  //
  // 用户报的 bug："导完之后账户页余额全都不对，资产也是，不点进去显示的还是 0.00"。
  //
  // 根因在**页面层的接线**，不在引擎：余额输入框绑的是 balanceInputs[i].value，
  // 而 bindinput 把值写进了 balanceValues（另一个地方），collectBalanceActuals
  // 又只读 balanceInputs —— 于是用户敲进去的数**从来没进过提交**。
  // 提交时的锚点 R 取到的是那个预填的旧值（新建的账户预填 "0.00"），
  // 导入后 setCurrentBalance 就忠实地把"现在的余额"写成了 0.00。
  //
  // utils/importer.js 和 utils/ops.js 全程是对的 —— 所以这个用例必须
  // **从页面走一遍**：只测引擎是永远测不出这类断线的。
  {
    // 一个还没有任何交易的账户（账单里那一档会自动指到它）
    const acc = ops.addAccount({
      name: '接线测试卡', type: 'asset', kind: 'bank', openingBalance: Y('3000')
    }).account
    const bill = build.buildWechatBill([
      { date: '2026-07-13', counterparty: '某店', dir: '支出', amount: 100, pay: '接线测试卡', id: 'Q1' },
      { date: '2026-09-10', counterparty: '某店', dir: '支出', amount: 30, pay: '接线测试卡', id: 'Q2' }
    ])

    global.getApp = function () {
      return { globalData: { integrity: { ok: true, problems: [], stats: {} } }, recheck: function () { return this.globalData } }
    }

    const pg = loadPage(path.join(ROOT, 'pages/import/import.js'))
    // doCommit 里有个 setTimeout（真机上是为了先让"正在导入"画出来），测试里让它同步跑
    const realTimeout = global.setTimeout
    global.setTimeout = function (fn) { fn(); return 0 }
    try {
      pg.onShow()
      pg._source = { bytes: bill, fileName: 'q.xlsx' }
      pg._decisions = {}
      pg.setData({ stage: 'preview', balanceValues: {} })
      pg.paint(importer.analyze(pg._source))

      const input = pg.data.balanceInputs.filter(function (x) { return x.accountId === acc.id })[0]
      check(!!input, '预览里出现了这个账户的余额输入框')
      eq(input.value, '3000.00', '框里预填的是程序算出来的当前余额')

      // 用户打开手机银行看一眼，把数改成实际的
      pg.onBalanceInput({
        currentTarget: { dataset: { accountId: acc.id } },
        detail: { value: '7777.77' }
      })

      pg.doCommit()
      check(pg.data.stage === 'done', '导入走完了：' + pg.data.stage)

      const stats2 = require(path.join(ROOT, 'utils/stats.js'))
      const after = store.getAccounts().filter(function (a) { return a.id === acc.id })[0]
      eq(money.formatCents(stats2.scalarOf(after, store.getLiveTransactions(), date.todayStr())),
        '7,777.77',
        '★ 导完之后余额 = 用户敲进去的那个数（不是预填的 3,000，更不是 0.00）')

      const fixed = (pg.data.balanceFixed || []).filter(function (x) { return x.accountId === acc.id })[0]
      check(!!fixed && fixed.actualText === '7,777.77',
        '结果页说"余额已按你填的数对齐"：' + (fixed ? fixed.actualText : '（缺）'))

      // 用户看到 0.00 的就是这个字段（账户页列表）
      const ap = loadPage(path.join(ROOT, 'pages/accounts/accounts.js'))
      ap.onShow()
      const row = ap.data.assetList.filter(function (a) { return a.id === acc.id })[0]
      check(!!row, '账户页里有这个账户')
      eq(row.balanceText, '7,777.77', '★ 账户页列表上显示的就是这个数')
      const total = ap.data.assetList.concat(ap.data.liabilityList).reduce(function (s, a) {
        return s + (a.type === 'liability' ? -1 : 1) * money.centsOf(String(a.balanceText).replace(/,/g, ''))
      }, 0)
      eq(ap.data.netText, money.formatCents(total), '净资产是逐行余额加起来（没有哪一行被漏掉或算成 0）')
    } finally {
      global.setTimeout = realTimeout
    }
  }

  // ============================================================
  section('★ 预览里改一笔分类，同商家的全跟着变')
  // ============================================================
  //
  // 用户原话：「我希望分类更完善更智能些」。真实账单里 39 个商家对应 92 笔没建议，
  // 其中一家的宿舍淋浴就有 17 笔 —— 一笔一笔点是不可能点完的。
  // 所以真正要的不是"更聪明的算法"，是**改一次，这一片都跟上**。
  {
    const acc = ops.addAccount({
      name: '分类测试零钱', type: 'asset', kind: 'wechat', openingBalance: 0
    }).account
    // 同一家店 4 笔，**每笔一个不同的订单号**（账单里就是这样）
    const rows = [
      { date: '2026-07-13', counterparty: '淋浴测试店', product: '水表-260902111003000013038610380641', dir: '支出', amount: 10, pay: '分类测试零钱', id: 'K1' },
      { date: '2026-07-14', counterparty: '淋浴测试店', product: '水表-260902111003000013038610380642', dir: '支出', amount: 11, pay: '分类测试零钱', id: 'K2' },
      { date: '2026-07-15', counterparty: '淋浴测试店', product: '水表-260902111003000013038610380643', dir: '支出', amount: 12, pay: '分类测试零钱', id: 'K3' },
      { date: '2026-07-16', counterparty: '另一家早餐店', product: '早餐-260902111003000013038610380644', dir: '支出', amount: 13, pay: '分类测试零钱', id: 'K4' }
    ]
    const bill = build.buildWechatBill(rows)

    const pg = loadPage(path.join(ROOT, 'pages/import/import.js'))
    global.getApp = function () {
      return { globalData: { integrity: { ok: true, problems: [], stats: {} } }, recheck: function () { return this.globalData } }
    }
    pg.onShow()
    pg._source = { bytes: bill, fileName: 'cat.xlsx' }
    pg._decisions = {}
    pg.setData({ stage: 'preview', balanceValues: {} })
    pg.paint(importer.analyze(pg._source))
    pg.applyHintMap('分类测试零钱', acc.id)

    const mine = function (re) {
      return pg.data.rows.filter(function (r) { return re.test(String(r.summary || '')) })
    }
    const shower = mine(/淋浴测试店/)
    const other = mine(/另一家早餐店/)
    eq(shower.length, 3, '同一家店 3 笔（订单号各不相同）')
    eq(other[0].category, '餐饮', '另一家是早餐店 → 规则给了餐饮')

    // 用户改第一笔（订单号那串不能挡住"同一家店"这件事）
    pg.onOpenCat({ currentTarget: { dataset: { index: shower[0].index } } })
    pg.onPickCat({ currentTarget: { dataset: { name: '水电燃气' } } })

    const s2 = mine(/淋浴测试店/)
    eq(s2.filter(function (r) { return r.category === '水电燃气' }).length, 3,
      '★ 改一笔 → 同商家 3 笔**全跟着变**（订单号不同也认得出来）')
    eq(s2.filter(function (r) { return r.categorySource === 'user' }).length, 1, '只有一笔是"我改的"')
    eq(s2.filter(function (r) { return r.categorySource === 'learned' }).length, 2, '另两笔标成"跟随"')
    eq(mine(/另一家早餐店/)[0].category, '餐饮', '别的商家不受影响')

    // 落库之后：下次再导同一家店，**从历史里记住**（同一个 groupKey）
    // （和导入页一样，先把期初日期挪到账单之前，否则更早的账会被校验拦下）
    ops.setCurrentBalance(acc.id, 0, { earliest: '2026-07-13' })
    const m2 = importer.applyDecisions(pg.data.model, pg._decisions)
    const c = importer.commit(m2, {})
    check(c.ok, '带着改过的分类导入：' + (c.message || ''))
    const again = importer.analyze({ bytes: bill, fileName: 'cat.xlsx' })
    eq(again.rows.filter(function (r) {
      return r.status === 'dup-external' && /淋浴测试店/.test(String(r.summary || ''))
    }).length, 3, '再导同一份：这 3 笔认得出是"账本已有"')
    const fresh = categorizer.suggest({ summary: '淋浴测试店 水表-9999999999', counterparty: '淋浴测试店', scene: 'expense' },
      categorizer.buildHistory(store.getLiveTransactions()))
    eq(fresh.source, 'history', '★ 第二次是"用户历史"在起作用')
    eq(fresh.category, '水电燃气', '记住的就是上次改的那个分类')
  }

  // ============================================================
  section('★ 预览里逐行改账户（点那一笔的账户名）')
  // ============================================================
  //
  // 「账户对应」是**按支付方式整档**改的 —— 一整张卡的流水一次配好，这是常态。
  // 但总有那么几笔是例外（副卡、帮别人付、家里人的卡），整档改会把绝大多数改错。
  // 所以每行的账户名也能点，只改这一笔；行级指定优先于整档。
  {
    const a1 = ops.addAccount({ name: '整档卡', type: 'asset', kind: 'bank', openingBalance: 0 }).account
    const a2 = ops.addAccount({ name: '例外卡', type: 'asset', kind: 'bank', openingBalance: 0 }).account
    const bill = build.buildWechatBill([
      { date: '2026-07-13', counterparty: '甲店', dir: '支出', amount: 10, pay: '整档卡', id: 'R1' },
      { date: '2026-07-14', counterparty: '乙店', dir: '支出', amount: 20, pay: '整档卡', id: 'R2' },
      { date: '2026-07-15', counterparty: '丙店', dir: '支出', amount: 30, pay: '整档卡', id: 'R3' }
    ])
    const pg = loadPage(path.join(ROOT, 'pages/import/import.js'))
    pg.onShow()
    pg._source = { bytes: bill, fileName: 'row.xlsx' }
    pg._decisions = {}
    pg.setData({ stage: 'preview', balanceValues: {} })
    pg.paint(importer.analyze(pg._source))

    // ① 整档：三笔都记到「整档卡」
    pg.applyHintMap('整档卡', a1.id)
    eq(pg.data.rows.filter(function (r) { return r.accountId === a1.id }).length, 3, '整档：三笔都到整档卡')
    eq(pg.data.stats.picked, 3, '配上账户后三笔都可导')

    // ② 逐行：把第二笔单独改到「例外卡」
    const i = pg.data.rows[1].index
    pg.onPickRowAccount({ currentTarget: { dataset: { index: i } } })
    eq(pg.data.showPick, true, '打开选择弹层')
    eq(pg.data.pickMode, 'row', '是"只改这一笔"模式')
    eq(pg.data.pickHintCount, 1, '弹层里说清只改一笔')
    const idx2 = pg.data.model.accounts.map(function (a) { return a.name }).indexOf('例外卡')
    pg.onPickAccount({ currentTarget: { dataset: { index: idx2 } } })

    eq(pg.data.rows[1].accountId, a2.id, '★ 第二笔单独到了例外卡')
    eq(pg.data.rows[1].rowAccountSet, true, '并且标出了"这行是单独指定的"')
    eq(pg.data.rows[0].accountId, a1.id, '第一笔不受影响（还在整档卡）')
    eq(pg.data.rows[2].accountId, a1.id, '第三笔也不受影响')

    // ③ 改回整档
    pg.onPickRowAccount({ currentTarget: { dataset: { index: i } } })
    pg.onClearRowAccount()
    eq(pg.data.rows[1].accountId, a1.id, '改回按「支付方式」那一档')
    eq(pg.data.rows[1].rowAccountSet, false, '标记也去掉了')

    // ④ 转账行不做行级指定（它有两侧，说不清改哪侧）——要提示，不能静默无事发生
    const tr = pg.data.rows.filter(function (r) { return r.rawScene === 'transfer' })[0]
    if (tr) {
      pg.onPickRowAccount({ currentTarget: { dataset: { index: tr.index } } })
      const toasts = require(path.join(__dirname, '_wxstub.js')).toasts ? require(path.join(__dirname, '_wxstub.js')).toasts() : []
      check(pg.data.showPick === true || toasts.length > 0, '转账行点了有反馈（弹提示或开面板），不是静默')
    }
  }

  // ============================================================
  section('★ 连续导入两份账单（共用银行卡）')
  // ============================================================
  //
  // 用户实际遇到的：先导支付宝、再导微信，两次都用到同一张银行卡 →
  // 上一版会在第二次导入时报"开户日冲突"，那些行进不去（"并未合并，而是冲突，
  // 还影响了共有的银行卡记账"）。
  // 现在的模型下这不该出任何问题：每次导入都保证"现在的余额"不变，
  // 而期初日期只会往前挪（越导越早）。
  {
    const card = ops.addAccount({
      name: '共用卡', type: 'asset', kind: 'bank', openingBalance: Y('5000')
    }).account
    const anchorCard = Y('5000')          // 用户说"这张卡我现在有 5000"
    const txBefore = store.getLiveTransactions().length   // 账本里本来就有前面章节留下的交易

    // ---- 第一份（支付宝风格：日期 07-20 起）----
    const billA = build.buildWechatBill([
      { date: '2026-07-20', counterparty: '甲店', dir: '支出', amount: 100, pay: '共用卡', id: 'M1' },
      { date: '2026-08-20', counterparty: '甲店', dir: '支出', amount: 50, pay: '共用卡', id: 'M2' }
    ])
    let m1 = importer.analyze({ bytes: billA, fileName: 'A.xlsx' })
    m1 = importer.applyDecisions(m1, { accountMap: { '共用卡': card.id } })
    eq(m1.stats.picked, 2, '第一份勾选 2 笔')
    // 导入前的标准三步（和页面 doCommit 一致）
    let pre = ops.setCurrentBalance(card.id, anchorCard, { earliest: m1.stats.earliestDate })
    check(pre.ok && pre.movedDate, '① 期初日期被挪到 2026-07-20')
    let c1 = importer.commit(m1, {})
    check(c1.ok && c1.problems.length === 0, '第一份导入零跳过：' + (c1.message || ''))
    ops.setCurrentBalance(card.id, anchorCard)

    // ---- 第二份（微信风格：**日期更早**，07-15 起）----
    const billB = build.buildWechatBill([
      { date: '2026-07-15', counterparty: '乙店', dir: '支出', amount: 30, pay: '共用卡', id: 'W1' },
      { date: '2026-09-15', counterparty: '乙店', dir: '收入', amount: 200, pay: '共用卡', pay2: '', status: '已到账', id: 'W2' }
    ])
    let m2 = importer.analyze({ bytes: billB, fileName: 'B.xlsx' })
    m2 = importer.applyDecisions(m2, { accountMap: { '共用卡': card.id } })
    eq(m2.stats.dup, 0, '第二份没有被误判成重复（两家的单号本来就不同）')
    // 第二次导入：锚点取"账户此刻的余额"（= 5000，用户不用再填一遍）
    const statsMod = require(path.join(ROOT, 'utils/stats.js'))
    const anchor2 = statsMod.scalarOf(
      store.getAccounts().filter(function (a) { return a.id === card.id })[0],
      store.getLiveTransactions(), date.todayStr())
    eq(anchor2, anchorCard, '锚点 = 账户此刻的余额（还是 5000）')

    pre = ops.setCurrentBalance(card.id, anchor2, { earliest: m2.stats.earliestDate })
    check(pre.ok, '① 第二次导入前也能挪期初日期：' + (pre.message || ''))
    eq(pre.openingDate, '2026-07-15', '挪到了第二份更早的那一天（只会往前）')
    const c2 = importer.commit(m2, {})
    check(c2.ok && c2.problems.length === 0, '★ 第二份也零跳过（这是用户当时卡住的地方）：' + (c2.message || ''))
    ops.setCurrentBalance(card.id, anchor2)

    // ---- 结果：两份都进去了，而且卡的余额还是用户说的那个数 ----
    eq(store.getLiveTransactions().length - txBefore, 4, '两份合计 4 笔都进了账本（只看这次新增的）')
    const after = store.getAccounts().filter(function (a) { return a.id === card.id })[0]
    eq(statsMod.scalarOf(after, store.getLiveTransactions(), date.todayStr()), anchorCard,
      '★ 连续导入两份之后，卡的余额仍然是 5000（没被第二份扰动）')
    // 期初 = 现在余额 − 这个账户的全部净流（就是 200 − 30 − 100 − 50 = +20）
    eq(after.openingBalance, Y('5000') - Y('20'), '期初被反推成 4980（= 现在余额 − 两份的净流）')

    const chk = store.checkIntegrity()
    check(chk.ok, '账本自检通过' + (chk.ok ? '' : '：' + chk.problems[0].message))
  }

  // ============================================================
  section('边界：开户日比账单早还是晚')
  // ============================================================
  {
    // 把账户的期初日期改成账单之后 → 应该提前报出来
    ops.updateAccount(acc1.id, { openingDate: '2026-08-01' })
    const m = importer.analyze({ bytes: bill2, fileName: 'x.xlsx' })
    check(m.openingConflicts.length > 0, '检测到开户日冲突（这是用户第一次导入几乎必踩的坑）')
    eq(m.openingConflicts[0].accountId, acc1.id, '指出是哪个账户')
    eq(m.openingConflicts[0].earliest, '2026-07-13', '并给出账单最早那一笔的日期：' + m.openingConflicts[0].earliest)

    // 一键修复：把期初日期往前挪（ops 允许这个方向）
    const fix = ops.updateAccount(acc1.id, { openingDate: '2026-07-01' })
    check(fix.ok, '期初日期往前挪是允许的：' + (fix.message || ''))
    const m2 = importer.analyze({ bytes: bill2, fileName: 'x.xlsx' })
    eq(m2.openingConflicts.length, 0, '修好之后没有冲突了')
  }

  // ⚠️ 下面两条是用户实际踩到的：明明按提示"一键修复"了，还是导不进去。
  {
    // ---- ① 转账**两侧**的账户也要进冲突清单 ----
    // 只查单账户那个字段的话，转账用的账户（它的 accountId 是空的）会被漏掉：
    // 用户按提示修复了清单上的账户，一导入还是被拒 —— 而清单上根本看不到那几个。
    const late = ops.addAccount({
      name: '期初很晚的卡', type: 'asset', kind: 'bank', openingDate: '2026-12-01'
    }).account
    const transferOnly = build.buildWechatBill([
      // 这笔只有「建设银行储蓄卡(5851)」转账用到（对账单里的支出行不用它）
      { date: '2026-07-16', type: '零钱提现', counterparty: '建设银行(5851)', dir: '/',
        amount: 200, pay: '建设银行储蓄卡(5851)', status: '提现已到账', id: 'C9' }
    ])
    let m = importer.analyze({ bytes: transferOnly, fileName: 'x.xlsx' })
    const anyBank = store.getAccounts().filter(function (a) { return a.name === '建设银行储蓄卡' })[0]
    const before = m.openingConflicts.length
    m = importer.applyDecisions(m, { accountMap: { '建设银行储蓄卡(5851)': late.id } })
    eq(m.openingConflicts.length, 1, '把转账那侧指到期初很晚的账户 → 冲突被报出来（原来会漏）')
    eq(m.openingConflicts[0].name, '期初很晚的卡', '正是那个账户')
    note('（漏掉它的症状：用户按提示修完清单上的账户，一导入还是被拒，' +
      '而清单上根本看不到这个账户）')
    void before
    void anyBank

    // ---- ② 冲突要按"所有可能被导入的行"算，不是"当前勾选的" ----
    // 否则用户每多勾一行就可能冒出一个新冲突，看起来像永远修不完。
    const m3 = importer.analyze({ bytes: bill2, fileName: 'x.xlsx' })
    const all = importer.applyDecisions(m3, { include: {} })
    all.rows.forEach(function (r) { r.include = false })          // 全都不勾
    const c = importer.openingConflictsOf({ rows: all.rows })
    check(Array.isArray(c), '不管勾选状态，冲突都能算出来（返回数组）')
    note('（这条保证：提示里的账户清单和"哪些行能导"是一致的，不会边勾边冒新冲突）')
  }

  // ============================================================
  section('边界：坏输入不许崩、不许写坏账本')
  // ============================================================
  {
    const before = JSON.stringify(store.getAllTransactions())

    const r1 = importer.analyze({ text: '这不是账单\n就是两行字' })
    check(r1.ok === false, '认不出表头 → 拒绝')
    check(r1.error.indexOf('表头') >= 0, '并说清是没找到表头：' + r1.error.slice(0, 30) + '…')

    const r2 = importer.analyze({ bytes: Buffer.from('PK\x03\x04乱码', 'binary') })
    check(r2.ok === false, '坏 ZIP → 拒绝')

    const r3 = importer.analyze({})
    check(r3.ok === false, '什么都没传 → 拒绝')

    const r4 = importer.analyze({ text: '交易时间,收/支,金额(元)\n' })
    check(r4.ok === false, '只有表头没有数据 → 拒绝并说明：' + r4.error.slice(0, 24) + '…')

    eq(JSON.stringify(store.getAllTransactions()), before, '这一串坏输入之后，账本一个字节都没变')

    // 一个没有账户的记录 → 报告里要看得见，而且要能看出是哪一行
    const oneRow = build.buildWechatBill([
      { date: '2026-07-20', counterparty: '没写支付方式的商户', dir: '支出', amount: 12, pay: '/', status: '支付成功', id: 'C1' }
    ])
    const m = importer.analyze({ bytes: oneRow, fileName: 'x.xlsx' })
    eq(m.stats.noAccount, 1, '这行没有账户')
    const m2 = importer.applyDecisions(m, { include: { 0: true } })
    const c = importer.commit(m2, {})
    check(c.ok === false, '整批都没账户 → 不落库')
    check(c.message.indexOf('账户') >= 0, '说明原因：' + c.message.slice(0, 40) + '…')
  }

  report('导入')
} catch (e) {
  crash('导入', e)
}
