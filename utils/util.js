// utils/util.js
// 杂项纯函数：id 生成、空白归一、数值夹取。不碰任何 wx API，也不知道账本的存在。
// 日期相关的全部在 utils/date.js（那个文件可以被单独测试）。

// ---------- id ----------

// 生成一个新 id。前缀让日志和存储里一眼能看出这是什么对象。
// 不用 uuid 库（没有 npm），也不需要密码学强度：
// 时间戳 + 随机数在"单设备、单用户"的场景下碰撞概率可以忽略，
// 真撞了也会被 checkIntegrity 的重复 id 检查抓出来。
function newId(prefix) {
  const ts = Date.now().toString(36)
  let rand = ''
  for (let i = 0; i < 8; i++) rand += Math.floor(Math.random() * 36).toString(36)
  return (prefix || 'x') + '-' + ts + '-' + rand
}

// ---------- 杂项 ----------

function clamp(n, lo, hi) {
  const v = Number(n)
  if (!isFinite(v)) return lo
  return v < lo ? lo : (v > hi ? hi : v)
}

// 把可能为 null/undefined 的值安全地当字符串用
function str(v) {
  return v === null || v === undefined ? '' : String(v)
}

// 去首尾空白并压缩中间连续空白。备注、账户名都要过一遍 ——
// 从账单导入的文本经常带不可见的尾随空格，不去掉会在去重指纹里造成假不同。
function tidy(s) {
  return str(s).replace(/[\s　]+/g, ' ').trim()
}

module.exports = {
  newId: newId,
  clamp: clamp,
  str: str,
  tidy: tidy
}
