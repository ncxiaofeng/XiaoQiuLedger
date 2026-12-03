// utils/zip.js
// ZIP 读取 + **纯 JS 的 DEFLATE 解压**。
//
// 【为什么自己写 inflate，而不用 wx.getFileSystemManager().unzip】
// unzip 那个 API 的行为我在这台机器上验证不了（要有真机/开发者工具），
// 而"解压写错了"的表现是**静默解出乱码**，不是报错 —— 它会让导入的每一笔金额
// 都可能是错的，而且看起来一切正常。所以这一块宁可自己写：
// 自己写的 inflate 可以拿 **node 的 zlib 当预言机**做穷尽验证
// （随机数据 → zlib 压缩 → 我解 → 逐字节比对，见 tests/inflate.test.js）。
// 能被我证明正确的实现，比一个"应该能用"的系统 API 值钱。
//
// 【为什么 inflate 要写得这么细】DEFLATE 是位级格式：位序错一个地方，
// 大部分数据仍然能解出来（只是偶尔错几个字节）。所以下面每个常量和位序
// 都是照着 RFC 1951 抄的，测试也是逐字节比对而不是"看起来像"。

const text = require('./text.js')

// ---------- 字节工具 ----------

// 字节与 UTF-8 的实现搬到了 text.js（本文件是它的上层，见那边的说明）。
const toBytes = text.toBytes
const utf8Decode = text.utf8Decode

// ---------- CRC-32 ----------
// ZIP 每个条目都带 CRC-32。解压之后必须比对 ——
// 这是"inflate 写错了"唯一能被立刻发现的地方（否则就是静默乱码）。

let CRC_TABLE = null
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c
  }
  CRC_TABLE = t
  return t
}

function crc32(bytes, start, end) {
  const b = toBytes(bytes)
  const s = start || 0
  const e = (end === undefined ? b.length : end)
  const t = crcTable()
  let c = 0xffffffff
  for (let i = s; i < e; i++) c = t[(c ^ b[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// ---------- 输出缓冲 ----------
// 逐字节 push 到普通数组会在大文件上很慢（账单解出来几百 KB），
// 所以按需翻倍扩容。
function growBuffer(size) {
  return { buf: new Uint8Array(size || 65536), len: 0 }
}
function pushByte(out, v) {
  if (out.len >= out.buf.length) {
    const next = new Uint8Array(out.buf.length * 2)
    next.set(out.buf)
    out.buf = next
  }
  out.buf[out.len++] = v & 0xff
}
function takeBuffer(out) {
  return out.buf.subarray(0, out.len)
}

// ---------- Huffman ----------
// 从"每个符号的码长"构造规范 Huffman 表（RFC 1951 3.2.2）。
// count[len] = 码长为 len 的符号个数；symbol[] = 按 (码长, 符号值) 排序后的符号序列。

function buildHuffman(lengths) {
  const count = new Int32Array(16)
  for (let i = 0; i < lengths.length; i++) count[lengths[i]]++
  count[0] = 0

  const offsets = new Int32Array(16)
  for (let len = 1; len < 16; len++) offsets[len] = offsets[len - 1] + count[len - 1]

  const symbol = new Int32Array(lengths.length)
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i]) symbol[offsets[lengths[i]]++] = i
  }
  return { count: count, symbol: symbol }
}

// 固定 Huffman 表（RFC 1951 3.2.6）。固定块用它们，不用现算。
function fixedLiteralTable() {
  const lengths = new Int32Array(288)
  for (let i = 0; i < 144; i++) lengths[i] = 8
  for (let i = 144; i < 256; i++) lengths[i] = 9
  for (let i = 256; i < 280; i++) lengths[i] = 7
  for (let i = 280; i < 288; i++) lengths[i] = 8
  return buildHuffman(lengths)
}
function fixedDistanceTable() {
  const lengths = new Int32Array(30)
  for (let i = 0; i < 30; i++) lengths[i] = 5
  return buildHuffman(lengths)
}

// 码长表的排列顺序（RFC 1951 3.2.7）。这个顺序是**故意打乱**的 ——
// 最常见的码长排在前面，为了省几个 bit。抄错的话动态块全解不出来。
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

// 长度与距离的基值/附加位（RFC 1951 3.2.5）
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
  67, 83, 99, 115, 131, 163, 195, 227, 258]
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3,
  4, 4, 4, 4, 5, 5, 5, 5, 0]
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8,
  9, 9, 10, 10, 11, 11, 12, 12, 13, 13]

// ---------- inflate（raw DEFLATE，不含 zlib 头） ----------

// ZIP 里存的是 raw deflate（没有 zlib 的 2 字节头），所以这里不做 zlib 剥离。
// 返回 Uint8Array；出错时抛异常（调用方 zip.js 会接住并报"这个文件解不开"）。
function inflateRaw(input, start, end) {
  const bytes = toBytes(input)
  const pos = start || 0
  const limit = (end === undefined ? bytes.length : end)

  let bitBuf = 0
  let bitCount = 0
  let p = pos

  // 读 n 个 bit。**LSB 优先**（RFC 1951 3.1.1）—— 位序弄反的话
  // 固定块还能勉强解对（因为码长规整），动态块会直接崩，很容易误判成"实现没问题"。
  function bits(n) {
    while (bitCount < n) {
      if (p >= limit) throw new Error('解压失败：数据提前结束')
      bitBuf |= bytes[p++] << bitCount
      bitCount += 8
    }
    const v = bitBuf & ((1 << n) - 1)
    bitBuf >>>= n
    bitCount -= n
    return v
  }

  // 解码一个 Huffman 符号。照 puff.c 的走法：逐位累积，
  // 检查"当前码落在哪个码长的区间里"。
  // ⚠️ 这里是 MSB 优先累积（和上面读 bit 的方向相反），因为 Huffman 码
  // 是从高位开始发出去的。这个不对称是 DEFLATE 最容易写错的地方。
  function decode(huff) {
    let code = 0, first = 0, index = 0
    for (let len = 1; len <= 15; len++) {
      code |= bits(1)
      const count = huff.count[len]
      if (code - first < count) return huff.symbol[index + (code - first)]
      index += count
      first = (first + count) << 1
      code <<= 1
    }
    throw new Error('解压失败：非法的 Huffman 编码')
  }

  const out = growBuffer(Math.max(1024, (limit - pos) * 4))
  const fixedLit = fixedLiteralTable()
  const fixedDist = fixedDistanceTable()

  let last = 0
  while (!last) {
    last = bits(1)
    const type = bits(2)

    if (type === 0) {
      // ---- 不压缩块：先对齐到字节边界，然后是 LEN / NLEN ----
      bitBuf = 0
      bitCount = 0
      if (p + 4 > limit) throw new Error('解压失败：存储块头不完整')
      const len = bytes[p] | (bytes[p + 1] << 8)
      const nlen = bytes[p + 2] | (bytes[p + 3] << 8)
      // NLEN 是 LEN 的反码。这条校验能挡住"位没对齐"——那是存储块最常见的错法。
      if ((len ^ 0xffff) !== nlen) throw new Error('解压失败：存储块长度校验不对')
      p += 4
      if (p + len > limit) throw new Error('解压失败：存储块数据不完整')
      for (let i = 0; i < len; i++) pushByte(out, bytes[p + i])
      p += len
      continue
    }

    let litTable = fixedLit
    let distTable = fixedDist

    if (type === 2) {
      // ---- 动态 Huffman：先读两张表的码长 ----
      const hlit = bits(5) + 257
      const hdist = bits(5) + 1
      const hclen = bits(4) + 4

      const clLengths = new Int32Array(19)
      for (let i = 0; i < hclen; i++) clLengths[CL_ORDER[i]] = bits(3)
      const clTable = buildHuffman(clLengths)

      const lengths = new Int32Array(hlit + hdist)
      let i = 0
      while (i < hlit + hdist) {
        const sym = decode(clTable)
        if (sym < 16) {
          lengths[i++] = sym
        } else if (sym === 16) {
          // 重复上一个码长 3~6 次
          if (i === 0) throw new Error('解压失败：码长重复但没有上一个')
          const prev = lengths[i - 1]
          const n = 3 + bits(2)
          for (let k = 0; k < n; k++) lengths[i++] = prev
        } else if (sym === 17) {
          const n = 3 + bits(3)
          for (let k = 0; k < n; k++) lengths[i++] = 0
        } else {
          const n = 11 + bits(7)
          for (let k = 0; k < n; k++) lengths[i++] = 0
        }
      }
      litTable = buildHuffman(lengths.subarray(0, hlit))
      distTable = buildHuffman(lengths.subarray(hlit))
    } else if (type !== 1) {
      throw new Error('解压失败：不认识的块类型 ' + type)
    }

    // ---- 解这一块 ----
    for (;;) {
      const sym = decode(litTable)
      if (sym < 256) {
        pushByte(out, sym)
        continue
      }
      if (sym === 256) break     // 块结束

      const li = sym - 257
      if (li >= LENGTH_BASE.length) throw new Error('解压失败：非法的长度码 ' + sym)
      const length = LENGTH_BASE[li] + bits(LENGTH_EXTRA[li])

      const dsym = decode(distTable)
      if (dsym >= DIST_BASE.length) throw new Error('解压失败：非法的距离码 ' + dsym)
      const dist = DIST_BASE[dsym] + bits(DIST_EXTRA[dsym])
      if (dist > out.len) throw new Error('解压失败：回溯距离超过了已有数据')

      // LZ77 回溯复制。**必须逐字节复制**，不能用 subarray/set 批量搬 ——
      // 距离小于长度时源和目标重叠（比如 dist=1, length=10 是"重复上一个字节 10 次"），
      // 批量搬会读到还没写好的位置，解出来的东西就错了。
      const from = out.len - dist
      for (let k = 0; k < length; k++) pushByte(out, out.buf[from + k])
    }
  }

  return takeBuffer(out)
}

// ---------- ZIP ----------

const SIG_EOCD = 0x06054b50
const SIG_CENTRAL = 0x02014b50

function readU32(b, p) {
  return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0
}
function readU16(b, p) {
  return b[p] | (b[p + 1] << 8)
}

// 从尾部往前找 EOCD（End of Central Directory）。
// 它后面可能跟着注释（最多 65535 字节），所以不能直接取最后 22 字节。
function findEocd(b) {
  const min = Math.max(0, b.length - 22 - 65535)
  for (let i = b.length - 22; i >= min; i--) {
    if (readU32(b, i) === SIG_EOCD) return i
  }
  return -1
}

// 读一个 ZIP。返回 { ok, entries: [{ name, size, crc, data }], error }
//
// 【为什么从中央目录读，而不是顺着本地头往前走】
// 本地头里的 compSize/uncompSize 可能是 0 —— 当真用了"数据描述符"（flag bit 3）时，
// 长度写在数据**后面**。中央目录里的长度永远是对的，所以拿它当准。
function readZip(input) {
  const b = toBytes(input)
  if (b.length < 22) return { ok: false, error: '文件太小，不是 ZIP' }

  const eocd = findEocd(b)
  if (eocd < 0) return { ok: false, error: '没找到 ZIP 的中央目录（不是 ZIP 文件，或者被截断了）' }

  const count = readU16(b, eocd + 10)
  let p = readU32(b, eocd + 16)      // 中央目录的偏移

  if (p + 46 * count > b.length + 46) {
    return { ok: false, error: 'ZIP 中央目录的位置越界（文件被截断了）' }
  }

  const entries = []
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || readU32(b, p) !== SIG_CENTRAL) {
      return { ok: false, error: 'ZIP 中央目录第 ' + (i + 1) + ' 项读不出来' }
    }
    const method = readU16(b, p + 10)
    const crc = readU32(b, p + 16)
    const compSize = readU32(b, p + 20)
    const size = readU32(b, p + 24)
    const nameLen = readU16(b, p + 28)
    const extraLen = readU16(b, p + 30)
    const commentLen = readU16(b, p + 32)
    const localOffset = readU32(b, p + 42)
    const nameBytes = b.subarray(p + 46, p + 46 + nameLen)
    const name = utf8Decode(nameBytes)

    // 本地头：名字和 extra 的长度可能与中央目录不同，必须**按本地头自己的值**跳过
    let dataStart = -1
    if (localOffset + 30 <= b.length && readU32(b, localOffset) === 0x04034b50) {
      const lNameLen = readU16(b, localOffset + 26)
      const lExtraLen = readU16(b, localOffset + 28)
      dataStart = localOffset + 30 + lNameLen + lExtraLen
    }

    entries.push({
      name: name,
      method: method,          // 0 = 不压缩，8 = deflate
      crc: crc,
      size: size,
      compSize: compSize,
      dataStart: dataStart
    })
    p += 46 + nameLen + extraLen + commentLen
  }

  return { ok: true, entries: entries, error: '' }
}

// 取出某个条目的原始字节（解压 + 校验 CRC）。
// ⚠️ CRC 必须查：它是唯一能发现"inflate 悄悄解错"的手段。
function readEntry(zip, entry) {
  if (!entry || entry.dataStart < 0) return { ok: false, error: '条目数据位置不对' }
  const b = zip.bytes
  const raw = b.subarray(entry.dataStart, entry.dataStart + entry.compSize)
  let data
  try {
    if (entry.method === 0) data = raw
    else if (entry.method === 8) data = inflateRaw(raw)
    else return { ok: false, error: '不支持的压缩方式 ' + entry.method + '（这个 ZIP 用了 deflate 以外的算法）' }
  } catch (e) {
    return { ok: false, error: (e && e.message) || '解压失败' }
  }
  if (data.length !== entry.size) {
    return { ok: false, error: '解压出来的长度不对（' + data.length + ' ≠ ' + entry.size + '）' }
  }
  const actual = crc32(data)
  if (entry.crc && actual !== entry.crc) {
    return { ok: false, error: '解压数据的校验和不符（文件可能在传输中被改坏了）' }
  }
  return { ok: true, data: data }
}

// 便捷入口：读 ZIP 并把指定的条目解出来。
function unzip(input) {
  const bytes = toBytes(input)
  const z = readZip(bytes)
  if (!z.ok) return z
  z.bytes = bytes
  z.get = function (name) {
    for (let i = 0; i < z.entries.length; i++) {
      if (z.entries[i].name === name) return readEntry(z, z.entries[i])
    }
    return { ok: false, error: 'ZIP 里没有 ' + name }
  }
  z.text = function (name) {
    const r = z.get(name)
    if (!r.ok) return r
    return { ok: true, text: utf8Decode(r.data) }
  }
  return z
}

module.exports = {
  toBytes: toBytes,
  utf8Decode: utf8Decode,
  crc32: crc32,
  inflateRaw: inflateRaw,
  readZip: readZip,
  readEntry: readEntry,
  unzip: unzip
}
