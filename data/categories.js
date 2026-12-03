// data/categories.js
// 默认分类表。**纯数据 + 纯函数**，不碰存储、不碰 wx API。
//
// 【id 为什么是手写的固定串，而不是 util.newId() 生成的】
// 关键词规则表（M3 的 categorizer）要能**指名**"这句话归到哪个分类"。
// 如果 id 是运行时生成的，规则就只能在导入时按名字现找，多一层查表、
// 也就多一处"名字被用户改了规则就失效"的隐患。写死 id，规则直接引用。
//
// 【kind 只有两种】
//   'expense' —— 支出侧可用（退款也用它，退款是支出的减项）
//   'income'  —— 收入侧可用
// 余额调整 / 转账 / 还款这些场景**不带分类**（它们是账户间搬运，不是消费）。

// 首次启动时写进 store.KEYS.CATEGORIES 的初始表。
const DEFAULT_CATEGORIES = [
  // ---- 支出 ----
  { id: 'cat-food', name: '餐饮', kind: 'expense', order: 0 },
  { id: 'cat-grocery', name: '买菜', kind: 'expense', order: 1 },
  { id: 'cat-transport', name: '交通', kind: 'expense', order: 2 },
  { id: 'cat-shopping', name: '购物', kind: 'expense', order: 3 },
  { id: 'cat-daily', name: '日用', kind: 'expense', order: 4 },
  { id: 'cat-house', name: '居住', kind: 'expense', order: 5 },
  { id: 'cat-utility', name: '水电燃气', kind: 'expense', order: 6 },
  { id: 'cat-phone', name: '通讯', kind: 'expense', order: 7 },
  { id: 'cat-fun', name: '娱乐', kind: 'expense', order: 8 },
  { id: 'cat-medical', name: '医疗', kind: 'expense', order: 9 },
  { id: 'cat-study', name: '教育', kind: 'expense', order: 10 },
  { id: 'cat-social', name: '人情', kind: 'expense', order: 11 },
  { id: 'cat-travel', name: '旅行', kind: 'expense', order: 12 },
  { id: 'cat-pet', name: '宠物', kind: 'expense', order: 13 },
  { id: 'cat-sport', name: '运动', kind: 'expense', order: 14 },
  { id: 'cat-digital', name: '数码', kind: 'expense', order: 15 },
  { id: 'cat-fee', name: '手续费', kind: 'expense', order: 16 },
  { id: 'cat-other-out', name: '其他支出', kind: 'expense', order: 17 },

  // ---- 收入 ----
  { id: 'cat-salary', name: '工资', kind: 'income', order: 0 },
  { id: 'cat-bonus', name: '奖金', kind: 'income', order: 1 },
  { id: 'cat-reimburse', name: '报销', kind: 'income', order: 2 },
  { id: 'cat-invest', name: '理财收益', kind: 'income', order: 3 },
  { id: 'cat-gift', name: '红包', kind: 'income', order: 4 },
  { id: 'cat-other-in', name: '其他收入', kind: 'income', order: 5 }
]

// 返回一个**全新的**数组（深拷贝到条目一层）。
// 调用方拿到就直接往存储里写，绝不能让它和上面这个常量共享对象引用 ——
// 那会导致"用户改了一个分类名，模块里的常量也跟着变了"。
function defaultCategories() {
  return DEFAULT_CATEGORIES.map(function (c) {
    return { id: c.id, name: c.name, kind: c.kind, order: c.order }
  })
}

// 某种方向的分类列表，按 order 排好。界面直接用。
function categoriesOfKind(list, kind) {
  const arr = (Array.isArray(list) ? list : []).filter(function (c) {
    return c && c.kind === kind
  })
  return arr.sort(function (a, b) {
    const ao = Number(a.order), bo = Number(b.order)
    if (ao !== bo) return (isFinite(ao) ? ao : 999) - (isFinite(bo) ? bo : 999)
    return String(a.name) < String(b.name) ? -1 : 1
  })
}

// 某个分类名对应的默认 id。用户手工建的分类在表里找不到，返回 ''。
function findByName(name) {
  for (let i = 0; i < DEFAULT_CATEGORIES.length; i++) {
    if (DEFAULT_CATEGORIES[i].name === name) return DEFAULT_CATEGORIES[i].id
  }
  return ''
}

// ---------- 关键词规则表 ----------
//
// 【规则只是"建议"，不参与记账】命中了就把那个分类**预选**上，用户可以在预览里改。
// 金额、方向、日期**永远来自账单原文**，这里没有权力动它们（需求四.8 的原文要求）。
//
// 【为什么按商家名而不是按金额/时间】商家名是唯一稳定的信号。
// 金额和时间的组合能"猜"出场景，但猜错的时候用户根本不会发现（它看起来是个合理的分类）。
//
// 【顺序有意义】从前到后匹配，**先命中的赢**。所以把更具体的放前面：
// "美团外卖"要在"美团"之前，"盒马鲜生"要在"生鲜"之前。
const KEYWORD_RULES = [
  // ---- 餐饮 ----
  // ⚠️ 这一行是**按真实账单补的**（2026-10-12）：大学食堂的流水写的不是"食堂"，
  // 而是"某某大学_南二2-1_餐费支出"；瑞幸在账单里是英文名 "luckin coffee"；
  // 一份外卖炸鸡店的原文里根本没有"外卖"两个字。
  // 规则表的价值就在这里 —— 补的是**账单原文里的写法**，不是我以为的写法。
  { keywords: ['美团外卖', '饿了么', '肯德基', '麦当劳', '星巴克', '瑞幸', 'luckin', '喜茶',
    '蜜雪冰城', '蜜雪', '古茗', '茶百道', '沪上阿姨', '库迪', '塔斯汀', '华莱士', '老乡鸡',
    '海底捞', '真功夫', '沙县', '兰州拉面', '黄焖鸡', '米线', '米粉', '螺蛳粉', '麻辣烫', '冒菜',
    '串串', '烧烤', '炸鸡', '鸡腿', '汉堡', '披萨', '饺子', '包子', '烤肉',
    '火锅', '快餐', '面馆', '盒饭', '餐费', '食堂', '早餐', '午餐', '晚餐',
    '小吃', '餐厅', '饭店', '咖啡馆', '奶茶', '茶饮', '烘焙', '面包', '蛋糕'], category: '餐饮' },
  // ---- 买菜 ----
  { keywords: ['盒马', '叮咚买菜', '每日优鲜', '美团买菜', '菜市场', '生鲜', '果蔬', '超市', '永辉', '大润发', '沃尔玛', '华润万家', '便利店', '全家', '罗森', '711'], category: '买菜' },
  // ---- 交通 ----
  { keywords: ['滴滴', '高德打车', '曹操出行', 'T3出行', '花小猪', '顺风车', '地铁', '公交',
    '轨道交通', '出租车', '加油站', '中国石化', '中国石油', '停车', '高速', 'ETC', '单车',
    '哈啰', '青桔', '摩拜', '12306', '铁路', '航空', '机票', '携程', '去哪儿',
    '骑行', '乘车', '共享单车'], category: '交通' },
  // ---- 购物 ----
  { keywords: ['淘宝', '天猫', '京东', '拼多多', '唯品会', '苏宁', '小米有品', '得物', '抖音电商',
    '小红书', '商场', '百货', '优衣库', '耐克', '阿迪达斯', '服饰', '鞋', '淘宝网'], category: '购物' },
  // ---- 日用 ----
  // ⚠️ "淋浴/饮水/水控/吹风机/洗衣"这一组是**校园生活**的写法（真实账单里
  // 一个宿舍楼的淋浴和饮水能占掉几十笔，原文里一个"水电"字样都没有）。
  { keywords: ['日用', '洗护', '纸巾', '清洁', '家居', '名创优品', '宜家', '五金', '文具',
    '淋浴', '澡堂', '浴室', '饮水', '开水', '直饮', '水控', '水表', '吹风机', '洗衣机', '洗衣',
    '校园卡', '一卡通', '宿舍'], category: '日用' },
  // ---- 居住 ----
  { keywords: ['房租', '物业', '中介', '链家', '贝壳', '自如', '蛋壳', '押金', '房贷', '住房'], category: '居住' },
  // ---- 水电燃气 ----
  { keywords: ['电费', '水费', '燃气', '天然气', '国网', '电力', '水务', '供热', '暖气'], category: '水电燃气' },
  // ---- 通讯 ----
  { keywords: ['话费', '流量', '中国移动', '中国联通', '中国电信', '宽带', '充值'], category: '通讯' },
  // ---- 娱乐 ----
  { keywords: ['电影', '影院', '万达', 'KTV', '游戏', 'steam', '腾讯视频', '爱奇艺', '优酷',
    '哔哩哔哩', 'bilibili', '网易云', 'QQ音乐', '会员', '剧本杀', '密室', 'livehouse', '演唱会'], category: '娱乐' },
  // ---- 医疗 ----
  { keywords: ['医院', '药店', '药房', '诊所', '大药房', '卫生院', '体检', '挂号', '口腔', '牙科', '眼科'], category: '医疗' },
  // ---- 教育 ----
  { keywords: ['学费', '培训', '教育', '考试', '报名费', '书店', '当当', '网课', '驾校'], category: '教育' },
  // ---- 人情 ----
  // ⚠️ 这里**不要**放 "微信转账" 这类词：它太泛，任何一笔转账都命中，
  // 于是 17 条"转账-退款"全被建议成"人情"。分类建议错了用户很难发现
  // （看起来总是挺合理），所以宁可少给建议也别给错的。
  { keywords: ['红包', '随礼', '份子', '礼金', '请客'], category: '人情' },
  // ---- 旅行 ----
  { keywords: ['酒店', '民宿', 'airbnb', '爱彼迎', '华住', '如家', '汉庭', '锦江', '景区', '门票', '旅游', '度假',
    '博物馆', '美术馆', '纪念馆', '文物'], category: '旅行' },
  // ---- 宠物 ----
  { keywords: ['宠物', '猫', '狗', '宠物医院', '猫粮', '狗粮'], category: '宠物' },
  // ---- 运动 ----
  { keywords: ['健身', '游泳', '球馆', '瑜伽', 'keep', '运动'], category: '运动' },
  // ---- 数码 ----
  { keywords: ['苹果', 'apple store', '华为', '小米之家', '数码', '电脑', '手机', '耳机', '充电器'], category: '数码' },
  // ---- 手续费 ----
  { keywords: ['手续费', '服务费', '利息', '年费', '违约金'], category: '手续费' },
  // ---- 收入 ----
  { keywords: ['工资', '薪资', '代发'], category: '工资' },
  { keywords: ['奖金', '绩效', '年终'], category: '奖金' },
  { keywords: ['报销', '退款给'], category: '报销' },
  // 红包在收入侧是"收到的红包"，和支出侧的"发出去的红包"（人情）是两回事，
  // 靠 matchRule 的 kind 过滤分开 —— 这里不写的话收入侧会一条建议都没有
  { keywords: ['红包'], category: '红包' },
  { keywords: ['利息收入', '理财', '基金', '余额宝', '零钱通收益'], category: '理财收益' }
]

// 分类名 → 方向（expense / income）。用来把规则约束在正确的方向上。
const KIND_OF_NAME = {}
DEFAULT_CATEGORIES.forEach(function (c) { KIND_OF_NAME[c.name] = c.kind })

// 在规则表里找一个分类名。
//   haystack 传小写化的"交易对方 + 商品"文本
//   kind 传 'expense' / 'income'；传空表示不限
//
// ⚠️ **必须按方向过滤**：同一个词在两个方向上都可能出现 —— "红包"既是支出分类
// （人情）也是收入分类。不过滤的话，一笔收入会被建议成"人情"（一个支出分类），
// 而预览里那个分类属于另一侧，用户选不了、也看不出为什么。
function matchRule(haystack, kind) {
  const h = String(haystack == null ? '' : haystack).toLowerCase()
  if (!h) return ''
  let best = ''
  let bestLength = 0
  let tied = false
  for (let i = 0; i < KEYWORD_RULES.length; i++) {
    const rule = KEYWORD_RULES[i]
    if (kind && KIND_OF_NAME[rule.category] && KIND_OF_NAME[rule.category] !== kind) continue
    for (let k = 0; k < rule.keywords.length; k++) {
      const keyword = String(rule.keywords[k]).toLowerCase()
      if (!keyword || h.indexOf(keyword) < 0) continue
      // 长关键词通常比通用词更具体：「宠物医院」应优先于「医院」，
      // 「利息收入」也应优先于支出侧的通用「利息」。
      if (keyword.length > bestLength) {
        best = rule.category
        bestLength = keyword.length
        tied = false
      } else if (keyword.length === bestLength && best !== rule.category) {
        tied = true
      }
    }
  }
  // 同长度命中不同分类时没有可靠依据，留空让用户选，避免按规则表顺序瞎猜。
  return tied ? '' : best
}

module.exports = {
  DEFAULT_CATEGORIES: DEFAULT_CATEGORIES,
  KEYWORD_RULES: KEYWORD_RULES,
  defaultCategories: defaultCategories,
  categoriesOfKind: categoriesOfKind,
  findByName: findByName,
  matchRule: matchRule
}
