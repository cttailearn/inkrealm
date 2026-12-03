/**
 * 本地演绎引擎 · 文本分析
 * 不依赖任何模型，用统计 + 词形规则从小说里抽取人名、地名、器物、势力，
 * 并给出题材/基调判断。它是"离线可玩"的基石。
 */

export interface TermCount {
  name: string
  count: number
}

export interface Analysis {
  names: TermCount[]
  places: TermCount[]
  artifacts: TermCount[]
  orgs: TermCount[]
  genres: string[]
  tone: string
  themes: string[]
  keywords: string[]
}

const PERSON_STOP = new Set(
  `我们 他们 你们 自己 什么 怎么 这样 那样 一个 现在 已经 只是 就是 不是 可以 这个 那个 时候 声音 知道 看见 觉得 忽然 接着 然后 于是 因为 所以 如果 虽然 但是 而且 并且 一样 这样 那样 以为 似乎 仿佛 竟然 居然 毕竟 到底 终于 一直 从来 曾经 应该 能够 需要 开始 继续 没有 还有 所有 其中 之后 之前 当时 此刻 此时 两人 三人 众人 有人 没人 别人 大家 自己 对方 心中 心里 眼中 脸上 手里 身上 面前 身后 周围 远处 一片 一些 一切 这个 那个 哪个 多少 怎样 如何 为何 若是 除非 否则 于是 因而 然而 不过 只是 还是 或是 也是 都是 便是 却是 正是 又有 只见 忽然 突然 顿时 随即 旋即 缓缓 慢慢 轻轻 微微 静静 忽然`
    .split(/\s+/)
    .filter(Boolean),
)

const ORG_SUFFIX = '司|教|帮|会|盟|宗|门|派|府|军|阁|局|堂|庄|号|船帮|商会|书院|学堂|公署|衙门'
const PLACE_SUFFIX =
  '城|镇|村|山|谷|林|海|岛|宫|寺|观|楼|渡|关|府|院|殿|窟|塔|桥|街|巷|门|港|湾|洲|江|河|湖|原|坡|崖|洞|井|坊|市|驿|铺|台|亭|园|陵|庵|堂|峰|川|泽|泉|溪|渡|关|泊|浦|滩|坞|寨|堡'
const ITEM_SUFFIX =
  '剑|刀|灯|盘|录|册|令|符|珠|镜|琴|笛|书|卷|石|玉|印|牌|鼎|炉|盏|壶|针|铃|锁|匣|盒|幡|杖|鞭|弓|甲|冠|佩|簪|图|钟|瓶|囊|袋|钱|币|契|信|笺|纸|墨|砚|扇|云|箫|瑟|梭|尺|针|匕'

const CJK = '\\u3400-\\u4dbf\\u4e00-\\u9fff'

/** 不能做词首的字（代词、助词、连词、常用动词） */
const BAD_START = new Set(
  `我你他她它们这那哪谁其此该本每各有些没不很太更最也又才便却就都还再只仅已曾正当将要会能可应把被给让对从向往在到于是的得地着了过做拿说看想问走站坐听叫使和与或而但如因所被为把`.split(''),
)
/** 不能做词尾的字 */
const BAD_END = new Set(`的了着过们么样些个里上下中外内时后前然呢吧啊呀哦嗯着地得`.split(''))
const BAD_INNER = /[的了着过吗呢吧啊呀哦嗯，。、！？；：""''（）《》【】\-—…0-9a-zA-Z]/
/** 名字里几乎不可能出现的功能字（"婆没有""他不在"这类误抽的克星） */
const BAD_CHAR = new Set(
  `的了着过是没有不很就都也和与在把被让给对从向将或而但么呢吧啊之乎者也其此该又再还便却只才更最太仍已曾忽`.split(''),
)
/** 多字功能词，绝不可能是人名 */
const NAME_STOP = new Set(
  `忽然 突然 顿时 随即 旋即 缓缓 慢慢 轻轻 微微 静静 依然 仍旧 依旧 果然 竟然 居然 虽然 当然 必然 显然 悠然 安然 猛然 骤然 默然 坦然 惘然 欣然 悄声 低声 沉声 轻声 冷声 大声 轻声 开口 点头 摇头 皱眉 叹气 冷笑 苦笑 沉默 半晌 片刻 一时 此时 此刻 之后 之前 当时 两人 三人 众人 有人 没人 别人 大家 自己 对方 这时 那时 这样 那样 什么 怎么 为何 如何 多少 一切 一些 所有 其中 周围 附近 远处 近处 眼前 面前 身后 身后 身上 手里 脸上 眼中 心中 心里 一口气 一瞬间 一时间 不由得 忍不住 下意识 情不自.`.split(/\s+/).filter(Boolean),
)

function isCleanCjk(raw: string, min: number, max: number): boolean {
  if (raw.length < min || raw.length > max) return false
  if (BAD_INNER.test(raw)) return false
  if (BAD_START.has(raw[0]!)) return false
  if (BAD_END.has(raw[raw.length - 1]!)) return false
  for (const ch of raw) if (BAD_CHAR.has(ch)) return false
  return true
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  const k = key.trim()
  if (k.length < 2 || k.length > 6) return
  map.set(k, (map.get(k) ?? 0) + by)
}

function toSorted(map: Map<string, number>, min: number, limit: number): TermCount[] {
  return Array.from(map.entries())
    .filter(([, n]) => n >= min)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }))
}

/** 从「名字+说/道/问/答」这类句式里捞人名 */
function extractNames(text: string, min: number): TermCount[] {
  const map = new Map<string, number>()
  const patterns = [
    // 先说后引号：沈砚说：“……”，徐婆婆道：
    new RegExp(
      `([${CJK}]{2,3})(?=(?:说|道|问|答|笑|喊|叫|应|嘀咕|开口)[：:]?[，。！？：“”「」『』])`,
      'g',
    ),
    // 先引号后说：“……”他说
    new RegExp(`[”"]\\s*[，,]?\\s*([${CJK}]{2,3})(?=(?:说|道|问|答|笑|喊|叫|应|叹))`, 'g'),
    // 名字 + 的 + 身体/称呼
    new RegExp(`([${CJK}]{2,3})(?=的(?:手|眼|脸|声音|背影|名字|目光|影子|指节|侧脸|掌心|手腕))`, 'g'),
    // 名字 + 常见动作（"裴九郎看了他一眼"）
    new RegExp(
      `([${CJK}]{2,3})(?=(?:看了|看了一眼|抬头|低头|抬眼|抬眼看了|点头|摇头|皱眉|笑了|笑了笑|叹了口气|叹气|转身|起身|坐下|站起|退后|上前|伸手|沉默|开口|停下))`,
      'g',
    ),
    // 明示命名
    new RegExp(`(?:叫|叫做|名叫|唤作|人称)([${CJK}]{2,3})`, 'g'),
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const raw = m[1]!
      if (PERSON_STOP.has(raw) || NAME_STOP.has(raw)) continue
      if (!isCleanCjk(raw, 2, 3)) continue
      bump(map, raw)
    }
  }
  return toSorted(map, min, 12)
}

/** 按「上下文 + 后缀」抽地名：位置词在前，或后缀后紧跟方位/助词 */
function extractPlaces(text: string, min: number, limit: number): TermCount[] {
  const map = new Map<string, number>()
  const patterns = [
    new RegExp(`(?:在|到|往|从|去|回|进|出|离开|来到|抵达|路过|穿过|住在|守着|走近|返回|出了|过了)([${CJK}]{2,4}(?:${PLACE_SUFFIX}))`, 'g'),
    new RegExp(`([${CJK}]{2,4}(?:${PLACE_SUFFIX}))(?=[的了里中内上外前后]|门|口|边|下|旁|处|一带|之外|以外|那边|这边)`, 'g'),
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const raw = m[1]!
      if (PERSON_STOP.has(raw) || NAME_STOP.has(raw)) continue
      if (!isCleanCjk(raw, 2, 5)) continue
      bump(map, raw)
    }
  }
  return toSorted(map, min, limit)
}

/** 按后缀抽器物 / 势力 */
function extractBySuffix(text: string, suffix: string, min: number, limit: number, block?: Set<string>): TermCount[] {
  const map = new Map<string, number>()
  const re = new RegExp(`([${CJK}]{1,4}(?:${suffix}))`, 'g')
  const blocked = block ? [...block] : []
  for (const m of text.matchAll(re)) {
    const raw = m[1]!
    if (PERSON_STOP.has(raw) || NAME_STOP.has(raw)) continue
    if (!isCleanCjk(raw, 2, 5)) continue
    /* 人名地名里也有以「砚」「云」「盘」收尾的字，不当心就会把沈砚收成一件器物、
       把顾云桡截成「顾云」。凡是与已知人名地名互相包含的，一律不是器物。 */
    if (blocked.some((b) => b.includes(raw) || raw.includes(b))) continue
    bump(map, raw)
  }
  return toSorted(map, min, limit)
}

const GENRE_MAP: { name: string; words: string[] }[] = [
  { name: '悬疑志怪', words: ['钟', '雾', '尸', '鬼', '灯', '秘密', '失踪', '死人', '骨头', '夜里', '梦', '血', '符', '咒', '忌讳', '守夜', '救命', '冤'] },
  { name: '东方奇幻', words: ['剑', '丹', '灵气', '修真', '宗门', '妖', '神', '阵', '师门', '掌门', '道士', '观星', '烛龙', '鲛人', '符箓', '龙', '星盘', '术士', '香火', '庙'] },
  { name: '科幻', words: ['飞船', '引擎', '数据', '殖民地', '机器人', '轨道', '协议', '核心舱', '曲率', '终端', '算法'] },
  { name: '都市', words: ['公司', '地铁', '手机', '加班', '房租', '电梯', '会议', '外卖', '朋友圈', '写字楼'] },
  { name: '武侠', words: ['江湖', '客栈', '镖', '剑客', '内力', '轻功', '门派', '刀法', '掌门', '行镖'] },
  { name: '历史', words: ['王朝', '皇帝', '将军', '朝堂', '县令', '边关', '诏书', '兵马', '史官', '藩镇'] },
]

const THEME_MAP: { name: string; words: string[] }[] = [
  { name: '真相', words: ['真相', '秘密', '查', '疑', '瞒', '骗'] },
  { name: '背叛', words: ['背叛', '出卖', '师兄', '叛', '反目'] },
  { name: '代价', words: ['代价', '献祭', '牺牲', '换', '赔'] },
  { name: '归乡', words: ['故乡', '回', '故居', '童年'] },
  { name: '守护', words: ['守', '护', '封印', '留下', '答应'] },
  { name: '离别', words: ['离开', '死', '葬', '别', '走'] },
  { name: '赎罪', words: ['赎', '罪', '愧疚', '对不起'] },
]

export function analyzeNovel(text: string): Analysis {
  const clean = text.replace(/\s+/g, ' ')
  // 短文本（几百字的节选）里每个名字通常只出现一次，门槛要跟着降下来
  const min = clean.length < 1500 ? 1 : 2

  const names = extractNames(clean, min)
  const places = extractPlaces(clean, min, 10)
  /* 器物与势力要避开人名地名：这本书里「沈砚」是一个人的名字，不是一方砚台 */
  const known = new Set([...names.slice(0, 8).map((n) => n.name), ...places.slice(0, 10).map((p) => p.name)])
  const artifacts = extractBySuffix(clean, ITEM_SUFFIX, min, 8, known)
  const orgs = extractBySuffix(clean, ORG_SUFFIX, min, 6, known)

  const scores = GENRE_MAP.map((g) => ({
    name: g.name,
    score: g.words.reduce((acc, w) => acc + (clean.split(w).length - 1) * (w.length >= 2 ? 2 : 1), 0),
  }))
    .filter((g) => g.score > 0)
    .sort((a, b) => b.score - a.score)
  const topScore = scores[0]?.score ?? 0
  const genres = scores
    .filter((g) => g.score >= Math.max(2, topScore * 0.45))
    .slice(0, 2)
    .map((g) => g.name)
  if (genres.length === 0) genres.push('叙事')

  const themes = THEME_MAP.map((t) => ({
    name: t.name,
    score: t.words.reduce((acc, w) => acc + (clean.split(w).length - 1), 0),
  }))
    .filter((t) => t.score > 1)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((t) => t.name)
  if (themes.length === 0) themes.push('抉择', '记忆')

  const tone = genres.includes('悬疑志怪')
    ? '冷峻，潮湿，偶有荒凉的诗意'
    : genres.includes('科幻')
      ? '克制，冷光，安静里藏着机械的呼吸'
      : genres.includes('都市')
        ? '克制而疲惫，日常底下有暗流'
        : '沉静，古旧，带着一点不肯熄灭的执拗'

  const keywords = Array.from(
    new Set([...names.slice(0, 6).map((n) => n.name), ...places.slice(0, 5).map((p) => p.name), ...artifacts.slice(0, 4).map((a) => a.name)]),
  )

  return { names, places, artifacts, orgs, genres, tone, themes, keywords }
}

/** 从正文里挑出最像"开篇引子"的一段 */
export function pickExcerpt(text: string, maxLen = 220): string {
  const paras = text
    .split(/\n\s*\n|\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 40)
  const first = paras[0] ?? text.slice(0, maxLen)
  return first.length > maxLen ? `${first.slice(0, maxLen)}…` : first
}
