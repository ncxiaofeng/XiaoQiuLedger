// components/account-card
// 账户列表里的一张卡。和 transaction-item 一样是**纯展示**的：
// 数据由 utils/accview.js 装饰好传进来，组件不 require 任何 utils。
Component({
  options: {
    styleIsolation: 'apply-shared'
  },

  properties: {
    // accview.decorate() 的返回值
    view: { type: Object, value: null }
  },

  methods: {
    onTap: function () {
      const v = this.data.view
      if (!v) return
      this.triggerEvent('cardtap', { id: v.id })
    },

    // 长按 → 改账户 / 停用。短按进账单筛选会让"看某个账户的流水"很方便，
    // 但账户管理页里短按应该是编辑 —— 所以两个事件都发出去，由页面决定接哪个。
    onLongPress: function () {
      const v = this.data.view
      if (!v) return
      this.triggerEvent('cardmenu', { id: v.id })
    }
  }
})
