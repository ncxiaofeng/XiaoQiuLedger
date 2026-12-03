// utils/transfer.js
// 文件中转：把账本导出成一个 JSON 文件发给微信里的某个聊天，或者从聊天里选一个
// JSON 文件读回来。
//
// 【为什么要有这条"离线通道"】
// 网盘那条路依赖四件事同时成立：域名进白名单、账号密码对、文件夹存在、网盘没限流。
// 任何一件不成立，用户就没有任何办法把账本弄出这台手机。
// 文件中转只依赖一件事：微信能发文件。它也是唯一一条**不经任何第三方服务器**的路
// （文件放在微信自己的聊天记录里）。
//
// ⚠️ 本文件碰的是 wx.getFileSystemManager / wx.shareFileMessage / wx.chooseMessageFile，
// 不是 wx.*Storage* —— 本地存储的唯一出口仍然是 store.js，这条纪律没有被绕开。
// 临时文件写在 USER_DATA_PATH 下，是这个小程序自己的沙箱目录。

const store = require('./store.js')
const sync = require('./sync.js')
const date = require('./date.js')

// 导出文件名带日期，好让聊天里堆了七八个备份时还能认出来哪个是哪个
function exportFileName(now) {
  const d = date.todayStr(now)
  const t = new Date(now || Date.now())
  const hh = t.getHours() < 10 ? '0' + t.getHours() : String(t.getHours())
  const mm = t.getMinutes() < 10 ? '0' + t.getMinutes() : String(t.getMinutes())
  return '小秋记账-备份-' + d + '-' + hh + mm + '.json'
}

// 把账本写成文件并发到聊天。
// 用户选哪个聊天由微信的分享面板决定 —— 建议发给"文件传输助手"或自己的小号。
function exportToChat(cb) {
  const built = sync.serializeLedger()
  if (!built.ok) return cb({ ok: false, message: built.error })

  const fs = wx.getFileSystemManager()
  const filePath = wx.env.USER_DATA_PATH + '/' + exportFileName()
  fs.writeFile({
    filePath: filePath,
    data: built.text,
    encoding: 'utf8',
    success: function () {
      wx.shareFileMessage({
        filePath: filePath,
        fileName: exportFileName(),
        success: function () {
          cb({ ok: true, bytes: built.bytes, txCount: built.txCount, filePath: filePath })
        },
        fail: function (err) {
          // 用户取消分享不算失败 —— 文件已经写好了，别吓唬人
          const msg = (err && err.errMsg) || ''
          if (msg.indexOf('cancel') >= 0) return cb({ ok: false, cancelled: true, message: '取消了分享（账本文件已经导出好了）' })
          cb({ ok: false, message: '分享失败：' + msg })
        }
      })
    },
    fail: function (err) {
      cb({ ok: false, message: '没能写出备份文件：' + ((err && err.errMsg) || '') })
    }
  })
}

// 从聊天里选一个文件读回来。
// ⚠️ 读进来的东西是**不可信数据**：它可能是被转发过的、被别的程序改过的、
// 或者干脆是另一个应用的 JSON。所以必须原样过 sync 的那套校验（认领标记、
// schema 版本、逐条交易校验），校验不过就一个字节都不写。
function importFromChat(cb) {
  wx.chooseMessageFile({
    count: 1,
    type: 'file',
    extension: ['json'],
    success: function (res) {
      const f = res && res.tempFiles && res.tempFiles[0]
      if (!f || !f.path) return cb({ ok: false, message: '没选到文件' })

      const fs = wx.getFileSystemManager()
      fs.readFile({
        filePath: f.path,
        encoding: 'utf8',
        success: function (r) {
          const text = typeof r.data === 'string' ? r.data : String(r.data || '')
          const parsed = sync.parseRemote(text)
          if (!parsed.ok) return cb({ ok: false, message: parsed.errors[0] })

          const v = sync.validateLedgerFile(parsed.file, {})
          if (!v.ok) {
            return cb({
              ok: false,
              kind: v.otherLedger ? 'other-ledger' : 'invalid',
              message: v.errors[0], errors: v.errors, stats: v.stats || null,
              // 校验没过时把统计也带出来：用户至少能看到"这份文件里有多少东西"
              fileName: f.name || ''
            })
          }

          const map = sync.fileToKeyMap(parsed.file)
          const w = store.replaceKeys(map)
          if (w.skipped && w.skipped.length) {
            return cb({
              ok: false, kind: 'write-failed',
              message: '写进本机时没写完（' + w.skipped.length + ' 个键失败，多半是存储满了）。' +
                '账本可能处于新旧混合状态，请清理存储后重新导入一次。'
            })
          }
          cb({ ok: true, stats: v.stats, fileName: f.name || '' })
        },
        fail: function (err) {
          cb({ ok: false, message: '读不了这个文件：' + ((err && err.errMsg) || '') })
        }
      })
    },
    fail: function (err) {
      const msg = (err && err.errMsg) || ''
      if (msg.indexOf('cancel') >= 0) return cb({ ok: false, cancelled: true, message: '取消了选择' })
      cb({ ok: false, message: '没能选文件：' + msg })
    }
  })
}

// 导出用的文件名（给界面显示"会存成什么名字"）
function previewFileName() {
  return exportFileName()
}

module.exports = {
  exportFileName: exportFileName,
  previewFileName: previewFileName,
  exportToChat: exportToChat,
  importFromChat: importFromChat
}
