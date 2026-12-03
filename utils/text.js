// utils/text.js
// 字节 ↔ 文本。小程序运行时不提供 TextDecoder，自己实现一份。
// （xlsx 内部是 UTF-8；CSV 可能是 UTF-8 也可能是 GBK —— 见 csv.js 的说明。）
//
// ⚠️ 本文件是**叶子模块，不 require 任何东西**。
// 一开始我把 toBytes 留在 zip.js 里、让本文件去 require 它，
// 而 zip.js 又要 require 本文件的 utf8Decode —— 那就成了环。
// 环在 CommonJS 里有时能跑，但"有时能跑"正是最坏的形态（M0.5 已经栽过一次）。
// 所以字节工具放最底层：text.js ← zip.js ← xlsx.js，单向。

// 把各种输入统一成 Uint8Array。
//
// ⚠️⚠️ 【这里**不能**用 instanceof 判断类型】
// 小程序里文件系统 API 返回的对象要跨上下文传过来，原型链对不上本地的
// `ArrayBuffer` / `Uint8Array` 构造函数，于是 `x instanceof ArrayBuffer` 是 **false**，
// 所有分支都不命中，函数最后返回一个**空数组** —— 上层看到的现象是
// 「读不了这份账单，文件是空的」，而真正的原因跟"空"毫无关系。
// （这个坑在微信开发者工具里复现了：选文件之后报"文件是空的"。）
//
// 所以一律**看结构特征**（byteLength / buffer / byteOffset），不看原型。
//
// 形态清单（真机 + 工具 + 各基础库版本加起来见过这些）：
//   ArrayBuffer                    —— readFile 不传 encoding（文档说的）
//   各种 TypedArray / DataView     —— 有些版本包的
//   二进制字符串                    —— readFile 传 'binary' 时
//   普通数组                        —— 测试里手写的
//   { data: <上面之一> }            —— 有些实现会包一层
function toBytes(input) {
  if (input === null || input === undefined) return new Uint8Array(0)

  if (typeof input === 'string') {
    const out = new Uint8Array(input.length)
    for (let i = 0; i < input.length; i++) out[i] = input.charCodeAt(i) & 0xff
    return out
  }

  if (Array.isArray(input)) return Uint8Array.from(input)

  if (typeof input === 'object') {
    // 已经是个 Uint8Array：直接用它（下游只读，不必再拷一份）
    if (input.constructor && input.constructor.name === 'Uint8Array' && typeof input.byteLength === 'number') {
      return input
    }
    if (typeof input.byteLength === 'number') {
      // TypedArray / DataView：有 buffer 和 byteOffset
      if (input.buffer && typeof input.byteOffset === 'number') {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      }
      // ArrayBuffer：只有 byteLength
      try { return new Uint8Array(input) } catch (e) { return new Uint8Array(0) }
    }
    // 包了一层的形态
    if (input.data !== undefined) return toBytes(input.data)
  }

  return new Uint8Array(0)
}

// 给报错信息用的类型描述。出问题时要能一眼看出"到底拿到了什么"，
// 否则只能反复猜（这个函数就是被那次"文件是空的"逼出来的）。
function describe(input) {
  if (input === null) return 'null'
  if (input === undefined) return 'undefined'
  const t = typeof input
  if (t !== 'object') return t + (t === 'string' ? '（' + input.length + ' 字符）' : '')
  const ctor = (input.constructor && input.constructor.name) || '未知'
  const parts = [ctor]
  if (typeof input.byteLength === 'number') parts.push('byteLength=' + input.byteLength)
  if (typeof input.length === 'number') parts.push('length=' + input.length)
  if (input.buffer) parts.push('带 buffer')
  if (input.data !== undefined) parts.push('带 data 字段')
  return parts.join(' ')
}

// UTF-8 解码。见 zip.js 里同名函数的历史注释：
// 四字节前导只能是 0xF0~0xF4（写成 >=0xF0 会把 0xFF 也当四字节前导，
// 拼出孤立代理对），认不出来一律吐 U+FFFD。
function utf8Decode(bytes) {
  const b = toBytes(bytes)
  let out = ''
  let i = 0
  while (i < b.length) {
    const c = b[i]
    if (c < 0x80) {
      out += String.fromCharCode(c)
      i++
    } else if (c >= 0xc2 && c < 0xe0 && i + 1 < b.length && (b[i + 1] & 0xc0) === 0x80) {
      out += String.fromCharCode(((c & 0x1f) << 6) | (b[i + 1] & 0x3f))
      i += 2
    } else if (c >= 0xe0 && c < 0xf0 && i + 2 < b.length &&
               (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80) {
      out += String.fromCharCode(((c & 0x0f) << 12) | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f))
      i += 3
    } else if (c >= 0xf0 && c < 0xf5 && i + 3 < b.length &&
               (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80 && (b[i + 3] & 0xc0) === 0x80) {
      const cp = ((c & 0x07) << 18) | ((b[i + 1] & 0x3f) << 12) | ((b[i + 2] & 0x3f) << 6) | (b[i + 3] & 0x3f)
      const v = cp - 0x10000
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff))
      i += 4
    } else {
      out += '�'
      i++
    }
  }
  return out
}

// 这段字节是不是合法的 UTF-8？
// 用来判"这个 CSV 是不是 GBK"——非法 UTF-8 基本只有两种可能：
// GBK/ANSI 编码的中文，或者文件本身坏了。两种都不该硬解。
function utf8Valid(bytes) {
  const b = toBytes(bytes)
  let i = 0
  while (i < b.length) {
    const c = b[i]
    if (c < 0x80) { i++; continue }
    let need = 0
    if (c >= 0xc2 && c < 0xe0) need = 1
    else if (c >= 0xe0 && c < 0xf0) need = 2
    else if (c >= 0xf0 && c < 0xf5) need = 3
    else return false                     // 0x80~0xC1、0xF5+ 都不是合法前导
    if (i + need >= b.length) return false
    for (let k = 1; k <= need; k++) {
      if ((b[i + k] & 0xc0) !== 0x80) return false
    }
    i += need + 1
  }
  return true
}

// 去掉 BOM。Excel 存的 CSV 常常带这个三字节前缀，
// 不剥掉的话第一列的名字会变成 "﻿交易时间"，列匹配直接失效。
function stripBom(text) {
  const s = String(text == null ? '' : text)
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

module.exports = {
  toBytes: toBytes,
  utf8Decode: utf8Decode,
  utf8Valid: utf8Valid,
  stripBom: stripBom,
  describe: describe
}
