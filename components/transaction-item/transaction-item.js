// components/transaction-item
// 明细的一行。首页、明细页共用。
//
// 【为什么这个组件只收"装饰好的 view"而不收原始 tx】
// 行里显示的每个字都有取值规则（金额符号、账户名、分类回落、标题兜底），
// 那些规则住在 utils/txview.js。如果组件自己算，规则就有了第二份实现，
// 首页和明细页早晚会出现"同一笔账显示不一样"。
// 所以组件是**纯展示**的：不 require 任何 utils，数据长什么样就渲染什么样。
Component({
  options: {
    // app.wxss 里的 .card/.tag/.amount/.tiny 这些公共类要能作用到组件内部。
    // 默认是 isolated —— 那样组件里就得把公共样式再抄一遍，改一处漏一处。
    styleIsolation: 'apply-shared'
  },

  properties: {
    // txview.decorate() 的返回值
    view: { type: Object, value: null },
    // 首页显示日期，明细页按日分组所以不重复显示
    showDate: { type: Boolean, value: false }
  },

  methods: {
    onTap: function () {
      const v = this.data.view
      if (!v) return
      this.triggerEvent('rowtap', { id: v.id })
    },

    // 长按出操作菜单（改 / 删）。短按是进编辑 —— 这是记账应用里最顺手的组合：
    // 点错了想删，不需要先点进去再找删除。
    onLongPress: function () {
      const v = this.data.view
      if (!v) return
      this.triggerEvent('rowmenu', { id: v.id })
    }
  }
})
