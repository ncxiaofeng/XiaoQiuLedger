// tests/inflate.test.js
// zip.js 的 DEFLATE 解压 + ZIP 读取。
//
//   用法： node tests/inflate.test.js
//
// 【这个测试为什么可信】它拿 **node 的 zlib 当预言机**：
// 随机数据 → zlib 压缩 → 我的 inflate 解 → 逐字节比对。
// 这是"我能证明它正确"的具体形态 —— 不是"跑了个例子看起来对"，
// 而是对每一种块类型、每一个压缩策略、各种长度的数据都做一遍。
//
// ⚠️ 位级实现的坑在于：**大部分输入能解对，少数几个字节悄悄错**。
// 所以这里一律 `逐字节比对 + 长度比对 + CRC 比对`，不看"像不像"。

const zlib = require('zlib')
const h = require('./_harness.js')
const { check, eq, section, note, report, crash } = h
const path = require('path')

const zip = require(path.join(__dirname, '..', 'utils', 'zip.js'))

// ---------- 造数据 ----------

// 确定性伪随机（不引 Math.random：测试失败要能原样复现）
function prng(seed) {
  let s = seed >>> 0
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

function randomBytes(n, seed) {
  const r = prng(seed || 1)
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) out[i] = Math.floor(r() * 256)
  return out
}

// 高度重复的数据：逼出长距离回溯和"距离小于长度"的重叠复制
function repetitiveBytes(n) {
  const out = new Uint8Array(n)
  const unit = '账单导入测试abcdefg'.split('').map(function (c) { return c.charCodeAt(0) })
  for (let i = 0; i < n; i++) out[i] = unit[i % unit.length]
  return out
}

// 像 xlsx 内部 XML 那样：大量重复标签 + 少量数字
function xmlLikeBytes(rows) {
  let s = '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>'
  for (let i = 0; i < rows; i++) {
    s += '<row r="' + (i + 1) + '"><c r="A' + (i + 1) + '" t="s"><v>' + (i % 97) + '</v></c>' +
      '<c r="B' + (i + 1) + '"><v>' + (i * 13 % 1000) + '.5</v></c></row>'
  }
  s += '</sheetData></worksheet>'
  return Buffer.from(s, 'utf8')
}

function same(buf) {
  return Buffer.from(buf).toString('hex')
}

// ---------- ZIP 构造（用来测 readZip） ----------

function buildZip(files, opts) {
  const o = opts || {}
  const locals = []
  const centrals = []
  let offset = 0

  files.forEach(function (f) {
    const nameBytes = Buffer.from(f.name, 'utf8')
    const data = Buffer.from(f.data)
    let stored = data
    let method = 0
    if (f.method !== 0) {
      method = 8
      stored = zlib.deflateRawSync(data, { level: f.level === undefined ? 6 : f.level })
    }
    const crc = zip.crc32(data)

    // o.zeroLocalSizes: 模拟"用了数据描述符"的 ZIP —— 本地头里的长度全是 0，
    // 真实的长度只写在中央目录里。真机上的 xlsx 是不是这样我不能保证，
    // 所以两种都要能读。
    const localSizes = o.zeroLocalSizes ? { comp: 0, size: 0, crc: 0 } : { comp: stored.length, size: data.length, crc: crc }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(o.zeroLocalSizes ? 0x0008 : 0x0000, 6)   // 有描述符就置 flag bit 3
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(localSizes.crc, 14)
    local.writeUInt32LE(localSizes.comp, 18)
    local.writeUInt32LE(localSizes.size, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)

    const parts = [local, nameBytes, stored]
    if (o.zeroLocalSizes) {
      const dd = Buffer.alloc(16)
      dd.writeUInt32LE(0x08074b50, 0)
      dd.writeUInt32LE(crc, 4)
      dd.writeUInt32LE(stored.length, 8)
      dd.writeUInt32LE(data.length, 12)
      parts.push(dd)
    }
    const localBytes = Buffer.concat(parts)
    locals.push(localBytes)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(o.zeroLocalSizes ? 0x0008 : 0x0000, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([central, nameBytes]))

    offset += localBytes.length
  })

  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat(locals.concat([centralDir, eocd]))
}

// ---------- 测试主体 ----------

try {
  // ============================================================
  section('inflate：拿 node 的 zlib 当预言机')
  // ============================================================
  {
    const cases = [
      { name: '空数据', data: Buffer.alloc(0) },
      { name: '1 字节', data: Buffer.from([0x41]) },
      { name: '短文本', data: Buffer.from('hello, 小秋', 'utf8') },
      { name: '随机 1KB', data: randomBytes(1024, 7) },
      { name: '随机 64KB', data: randomBytes(65536, 11) },
      { name: '随机 200KB', data: randomBytes(200000, 13) },
      { name: '高度重复 100KB', data: repetitiveBytes(100000) },
      { name: '全同一个字节 50KB（距离=1 的重叠复制）', data: Buffer.alloc(50000, 0x41) },
      { name: '像 xlsx 的 XML（5000 行）', data: xmlLikeBytes(5000) },
      { name: '中文账单文本', data: Buffer.from('交易时间\t交易类型\t金额\n2026-07-13\t商户消费\t35.50\n'.repeat(500), 'utf8') }
    ]

    const levels = [0, 1, 6, 9]
    const strategies = [
      { name: '默认', v: zlib.constants.Z_DEFAULT_STRATEGY },
      { name: '强制固定 Huffman', v: zlib.constants.Z_FIXED },
      { name: '只做 Huffman', v: zlib.constants.Z_HUFFMAN_ONLY },
      { name: 'RLE', v: zlib.constants.Z_RLE }
    ]

    let combos = 0
    let mismatches = 0
    cases.forEach(function (c) {
      levels.forEach(function (lv) {
        strategies.forEach(function (st) {
          // Z_RLE / Z_HUFFMAN_ONLY 不支持 level 0，跳过组合而不是让它抛
          if (lv === 0 && st.v !== zlib.constants.Z_DEFAULT_STRATEGY && st.v !== zlib.constants.Z_FIXED) return
          const compressed = zlib.deflateRawSync(c.data, { level: lv, strategy: st.v })
          combos++
          let got = null
          try {
            got = zip.inflateRaw(compressed)
          } catch (e) {
            mismatches++
            check(false, c.name + ' / level ' + lv + ' / ' + st.name + ' → 解压抛异常：' + e.message)
            return
          }
          if (same(got) !== same(c.data)) {
            mismatches++
            check(false, c.name + ' / level ' + lv + ' / ' + st.name + ' → 解出来的字节不一致' +
              '（原 ' + c.data.length + ' 字节，得到 ' + got.length + '）')
          }
        })
      })
    })
    check(mismatches === 0, '全部 ' + combos + ' 种组合逐字节一致（不一致 ' + mismatches + ' 个）')
    note('覆盖：4 种压缩级别 × 4 种策略 × 10 组数据 = ' + combos + ' 次比对')

    // 分块压缩（多个 deflate 块串在一个流里）：一次压一点，逼出多块结构
    {
      const s = zlib.createDeflateRaw({ level: 9 })
      const chunks = []
      s.on('data', function (d) { chunks.push(d) })
      const done = new Promise(function (resolve) { s.on('end', resolve) })
      const parts = [Buffer.from('第一块数据'.repeat(100), 'utf8'), randomBytes(5000, 3), repetitiveBytes(8000)]
      parts.forEach(function (p) { s.write(p) })
      s.end()
      return done.then(function () {
        const compressed = Buffer.concat(chunks)
        const want = Buffer.concat(parts)
        const got = zip.inflateRaw(compressed)
        check(same(got) === same(want), '流式压缩出来的多块数据也能解对')
      }).then(runZipTests).catch(function (e) { crash('inflate', e) })
    }
  }
} catch (e) {
  crash('inflate', e)
}

// ---------- CRC 与 ZIP ----------

function runZipTests() {
  // ============================================================
  section('CRC-32')
  // ============================================================
  {
    // 标准测试向量（RFC 1952 / zlib 文档）
    eq(zip.crc32(Buffer.from('')), 0, '空数据的 CRC 是 0')
    eq(zip.crc32(Buffer.from('123456789')), 0xcbf43926, '"123456789" 的 CRC 是标准值 0xCBF43926')
    eq(zip.crc32(Buffer.from([0])), 0xd202ef8d, '单字节 0x00 的 CRC')

    if (typeof zlib.crc32 === 'function') {
      let bad = 0
      for (let i = 0; i < 200; i++) {
        const d = randomBytes(Math.floor(Math.random() * 500) + 1, i + 100)
        if (zip.crc32(d) !== zlib.crc32(d)) bad++
      }
      check(bad === 0, '200 组随机数据与 node 的 zlib.crc32 完全一致' + (bad ? '（' + bad + ' 个不一致）' : ''))
    } else {
      note('（这个 node 版本没有 zlib.crc32，跳过随机对拍）')
    }
  }

  // ============================================================
  section('ZIP 读取')
  // ============================================================
  {
    const files = [
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook>测试</workbook>', 'utf8'), method: 8 },
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8'), method: 0 },
      { name: 'xl/worksheets/sheet1.xml', data: xmlLikeBytes(300), method: 8, level: 9 }
    ]
    const zipped = buildZip(files)
    const z = zip.unzip(zipped)

    check(z.ok, 'ZIP 读取成功：' + (z.error || ''))
    eq(z.entries.length, 3, '认出 3 个条目')
    eq(z.entries.map(function (e) { return e.name }).join(','),
      'xl/workbook.xml,[Content_Types].xml,xl/worksheets/sheet1.xml', '条目名逐个正确')

    const wb = z.text('xl/workbook.xml')
    check(wb.ok, '取出 workbook.xml')
    eq(wb.text, '<workbook>测试</workbook>', '中文内容 UTF-8 解码正确（这个错了就是满屏乱码）')

    const ct = z.text('[Content_Types].xml')
    eq(ct.text, '<Types/>', '不压缩的条目（method 0）也能取出来')

    const sheet = z.text('xl/worksheets/sheet1.xml')
    check(sheet.ok && sheet.text.indexOf('<sheetData>') > 0, '压缩的 XML 条目取出来且内容完整')
    eq(sheet.text.length, xmlLikeBytes(300).toString('utf8').length, '长度与原始字符串一致')

    check(z.get('不存在的.xml').ok === false, '取不存在的条目 → 如实失败')
  }

  // 本地头里长度全为 0（用了数据描述符）的 ZIP —— 长度只能从中央目录拿
  {
    const files = [{ name: 'a.txt', data: Buffer.from('用数据描述符的条目', 'utf8'), method: 8 }]
    const z = zip.unzip(buildZip(files, { zeroLocalSizes: true }))
    check(z.ok, '能读"本地头长度为 0"的 ZIP（必须从中央目录拿长度）')
    const r = z.text('a.txt')
    check(r.ok && r.text === '用数据描述符的条目', '内容正确：' + (r.error || r.text))
  }

  // 坏数据
  {
    check(zip.unzip(Buffer.from('这不是 ZIP')).ok === false, '不是 ZIP → 拒绝')
    check(zip.unzip(Buffer.from('PK\x03\x04')).ok === false, '只有半个头 → 拒绝')

    // CRC 校验：**精确地**把压缩数据中间改一个字节，必须被抓住。
    // （不能随便挑"文件正中间"—— 那里多半落在中央目录里，改的是版本号之类的
    //   无关字段，测出来会假通过。第一版就是这么写的。）
    const files = [{ name: 'a.txt', data: Buffer.from('内容会被改坏'.repeat(200), 'utf8'), method: 8, level: 9 }]
    const good = buildZip(files)
    const info = zip.readZip(good)
    check(info.ok, '（先定位到压缩数据的起点）')
    const entry = info.entries[0]
    const broken = Buffer.from(good)
    const target = entry.dataStart + Math.floor(entry.compSize / 2)
    broken[target] = broken[target] ^ 0xff
    const z = zip.unzip(broken)
    const r = z.ok ? z.get('a.txt') : { ok: false, error: z.error }
    check(r.ok === false, '压缩数据被改坏 → 报错而不是解出乱码：' + (r.error || '（竟然解出来了）'))
    note('（能报出来是因为逐条比对 CRC —— 这是唯一能发现"inflate 悄悄解错"的手段）')
  }

  // 大文件（超过 64KB 的输出缓冲扩容路径）
  {
    const big = xmlLikeBytes(20000)
    const z = zip.unzip(buildZip([{ name: 'big.xml', data: big, method: 8, level: 9 }]))
    const r = z.ok ? z.text('big.xml') : { ok: false, error: z.error }
    check(r.ok, '大条目能解出来：' + (r.error || ''))
    if (r.ok) {
      eq(r.text.length, big.toString('utf8').length, '大条目长度正确（输出缓冲扩容没问题）')
      check(r.text === big.toString('utf8'), '大条目内容逐字符一致')
    }
  }

  // ============================================================
  section('UTF-8 解码的边界')
  // ============================================================
  {
    eq(zip.utf8Decode(Buffer.from('中文abc', 'utf8')), '中文abc', '中英混排')
    eq(zip.utf8Decode(Buffer.from('💰🔒', 'utf8')), '💰🔒', '四字节 emoji（代理对路径）')
    eq(zip.utf8Decode(Buffer.from([0xff, 0xfe])), '��', '非法字节 → 替换字符，不抛异常')
    eq(zip.utf8Decode(new Uint8Array(0)), '', '空输入')
  }

  report('压缩与 ZIP')
}
