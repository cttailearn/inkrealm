/**
 * 本地演绎引擎 · 意象与措辞
 * 这里放的是"笔法"：按题材分区句库，靠种子随机组合，保证同一份档
 * 案在多次游玩中既稳定又有变化。真实模型接入后，这些只作为离线兜底。
 */

import { pick, seeded, splitSentences } from '../../util/misc.ts'

export interface Lexicon {
  light: string[]
  sound: string[]
  air: string[]
  motion: string[]
  omen: string[]
  stillness: string[]
  verbs: string[]
}

const COMMON: Lexicon = {
  light: ['斜斜的一线光', '被雾揉碎的天光', '昏黄的灯影', '不知从哪里漏下来的暗光', '被水汽泡得发白的光'],
  sound: ['远处有东西在响', '风从缝隙里挤进来，拖着尾音', '水声一下一下地挨着岸', '某个方向传来一声闷响'],
  air: ['空气里有股说不清的凉', '潮气贴着皮肤', '呼吸在寒气里显得很轻', '此处有一股旧物件的味道'],
  motion: ['影子在墙上晃了一下', '有什么在东边动', '衣角被风掀起', '脚下的碎石轻轻挪了位'],
  omen: ['像在等什么', '安静得不合常理', '少了本来该有的那样东西', '这种安静总是有代价的'],
  stillness: ['四下里静得能听见自己的心跳', '时间在这里走得慢', '连尘埃都不肯落下'],
  verbs: ['走近', '停住', '低头', '回头看', '伸手探了探'],
}

const GENRE_LEXICON: Record<string, Partial<Lexicon>> = {
  悬疑志怪: {
    light: ['雾里透出的一点灰白', '灯芯短了一截，光矮下去', '海面泛着病态的青', '月光照不透的角落'],
    sound: ['钟声又响了，震得牙齿发麻', '有谁在很远的地方敲着什么', '木板在脚下响了一声，没人踩它', '耳边的嗡鸣像被谁轻轻拧了一下'],
    air: ['咸腥味里混着一点铁锈气', '灯油的味道黏在鼻腔里', '雾贴着皮肤，湿而且凉', '空气里有股被水泡久了的霉味'],
    omen: ['像有什么正贴着水面看你', '安静里藏着一次吸气', '这声音不该出现在这个时辰', '这点光只够照见一半的东西'],
    stillness: ['连潮水都退得比平常慢', '四下里静得只剩水声', '好像整座城都在屏息'],
  },
  东方奇幻: {
    light: ['星子碎在天幕上', '剑气划开的一瞬白', '灯焰被气息压得一矮', '月光洗过石阶'],
    sound: ['檐角的铃响了一下', '有风穿过空洞的廊柱', '远处传来木鱼似的叩击', '剑在鞘里轻轻震了一下'],
    air: ['空气里有淡淡的檀香气', '灵气像细针停在皮肤上', '夜色沉得能压弯肩头', '檐下结着一层薄霜'],
    omen: ['像有谁在暗处数着什么', '这方天地的气机乱了', '那点异样一闪而过，没留痕'],
    stillness: ['四下里静得能听见香灰落地', '山风停下，万物噤声'],
  },
  科幻: {
    light: ['冷白的光顺墙流下来', '舱内的灯忽明忽暗', '面板上跳着一行陌生的编号', '窗外是压得很低的星轨'],
    sound: ['管道里有液体在跑', '低频的嗡鸣从地板传上来', '通讯器响了三声，断了'],
    air: ['循环风里有滤芯的味道', '空气被调得过分干净', '温度比设定值低了一点'],
    omen: ['日志里少了一段', '这个读数不该出现'],
    stillness: ['走廊里静得只听得到自己的呼吸', '系统静默，连风扇声都没了'],
  },
  都市: {
    light: ['路灯把影子拉得很长', '屏幕的蓝光打在脸上', '对面楼的窗还亮着最后一盏'],
    sound: ['楼下的车声一阵一阵', '电梯在某一层停住，又开走', '手机在口袋里震了一下'],
    air: ['空气里是外卖和雨的味道', '夜风从巷口灌进来', '屋里有一股没散尽的烟味'],
    omen: ['有什么不对，但说不上来', '他今天来晚了'],
    stillness: ['整条街只剩自己的脚步声', '屋子里静得能听见冰箱的响'],
  },
}

export function lexiconFor(genres: string[]): Lexicon {
  const merged: Lexicon = { ...COMMON }
  for (const g of genres) {
    const part = GENRE_LEXICON[g]
    if (!part) continue
    for (const key of Object.keys(part) as (keyof Lexicon)[]) {
      const extra = part[key]
      if (!extra) continue
      merged[key] = [...(merged[key] ?? []), ...extra]
    }
  }
  return merged
}

export function phrase(list: string[], rng: () => number): string {
  return pick(list, rng)
}

/* ─────────────── 场景氛围段 ─────────────── */

export function sceneParagraph(input: {
  locationName: string
  atmosphere: string
  genres: string[]
  turn: number
  seed: string
  playerInput?: string
}): string {
  const rng = seeded(`${input.seed}:env:${input.turn}`)
  const lex = lexiconFor(input.genres)
  const b = phrase(lex.air, rng)
  const c = phrase(lex.sound, rng)
  const d = phrase(lex.omen, rng)
  const s = phrase(lex.stillness, rng)
  const m = phrase(lex.motion, rng)
  const openers = [
    `${input.locationName}。${c}，${b}。`,
    `${input.locationName}还是老样子。${b}。${s}。`,
    `回到${input.locationName}时，${b}。`,
  ]
  const middles = [
    `${c}，${d}。`,
    `${d}。${m}。`,
    `你听见${c.replace(/^远处有/, '')}，${d}。`,
  ]
  const atmosphere = input.atmosphere ? `${input.atmosphere}。` : ''
  const opener = openers[Math.floor(rng() * openers.length)]!
  // 开场句里已经用过的意象不再复用，免得同一段话里重复同一句
  const pool = opener.includes(c) ? middles.filter((x) => !x.includes(c)) : middles
  const middle = pool[Math.floor(rng() * pool.length)]!
  return `${opener}${atmosphere}${middle}`
}

/* ─────────────── 同场景停留时的短句 ─────────────── */

export function ambientLine(input: {
  locationName: string
  atmosphere: string
  genres: string[]
  turn: number
  seed: string
}): string {
  const rng = seeded(`${input.seed}:amb:${input.turn}`)
  const lex = lexiconFor(input.genres)
  const a = phrase(lex.air, rng)
  const c = phrase(lex.sound, rng)
  const d = phrase(lex.omen, rng)
  const pool = [
    `${input.locationName}里静着，${a}。`,
    `${a}。${c}。`,
    `${d}。`,
    `${input.locationName}没有变，${a}。`,
  ]
  return phrase(pool, rng)
}

/* ─────────────── 玩家动作回声 ─────────────── */

export function echoIntent(playerInput: string, seed: string, turn: number): string {
  const rng = seeded(`${seed}:echo:${turn}`)
  const text = playerInput.trim().replace(/[。！？!?]+$/, '')
  if (!text) return ''
  // 玩家常用第一人称写动作；叙述里统一换成"你"，避免出现"你我……"这种别扭句子
  const second = text.replace(/^我(?!们)/, '你')
  // "我问他：那道钟声是谁敲的" 这种写法只保留引号里的话
  const quoted = text.match(/^我?(?:问|说|喊|叫|告诉|答)[^：:]{0,3}[：:]\s*(.+)$/)
  let speech = ''
  if (quoted) {
    speech = quoted[1]!
  } else if (/^["“「]/.test(second) || /^(?:你)?(?:问|说|喊|叫|道|念|告诉|答)/.test(second)) {
    speech = second.replace(/^你/, '').replace(/^["“「]|["”」]$/g, '')
  }
  if (speech) {
    // 话本身已经在正文里显示过一次，这里只写"说"这个动作造成的回声
    const asking = /[？?]$/.test(speech) || /^(?:谁|什么|为何|怎么|哪|几|是否|难道)/.test(speech)
    return phrase(
      asking
        ? [
            '那句话问出口，尾音在石壁上来回碰了两趟才散。',
            '问题落地，没有人马上接。',
            '你把问题递过去，自己先听见了它有多沉。',
            '问句在空气里停了一下，像在等谁点头。',
          ]
        : [
            '话说完，你听见自己的声音比预想的低。',
            '那几个字出口，四周先静了半拍。',
            '你把话摊开，然后等一个回应。',
          ],
      rng,
    )
  }
  // 动作用"短句 + 余波"写，避免把玩家原句整段复述一遍
  const clause = splitSentences(second)[0] ?? second
  const short = clause.split(/[，,]/)[0] ?? clause
  const beat = short.length > 18 ? short.slice(0, 18) : short
  return phrase(
    [
      `${beat}——动作落下去，四下安静了一拍。`,
      `${beat}。没有人拦你，也没有人应你。`,
      `${beat}。做完了，你才觉出指尖有点凉。`,
      `${beat}。你听见自己的呼吸，比想象中更重。`,
    ],
    rng,
  )
}

/* ─────────────── 检定结果 ─────────────── */

export function checkParagraph(input: {
  success: boolean
  statLabel: string
  roll: number
  dc: number
  seed: string
  turn: number
  note?: string
}): string {
  const rng = seeded(`${input.seed}:check:${input.turn}:${input.success}`)
  // 骰点结果已经由界面上的检定卡展示，这里只写"这件事带来的后果"，不再重复数字
  if (input.success) {
    return phrase(
      [
        `${input.statLabel}这一次站在你这边。事情顺着你希望的方向，让开了一条缝。`,
        `你压住呼吸，等那一瞬过去——判断是对的，手没有抖。`,
        `差一点就滑过去了，可你抓住了。身后有些始终没动的东西，动了一下。`,
      ],
      rng,
    )
  }
  return phrase(
    [
      `${input.statLabel}没能撑住。有些东西从指缝里滑走了，等你察觉时已经晚了。`,
      `你慢了半步。就这半步，够改变很多东西。`,
      `失手了。${input.statLabel}没有背叛你，只是它也不够。`,
    ],
    rng,
  )
}

/* ─────────────── 收束钩子 ─────────────── */

export function closingLine(seed: string, turn: number, genres: string[]): string {
  const rng = seeded(`${seed}:close:${turn}`)
  const generic = [
    '你还站在原地，但有些东西已经不一样了。',
    '该走了。你却没有立刻动。',
    '这个问题暂时没有答案，只有更深的夜。',
    '风停了一下，又起来。',
    '你把这件事记在心里，往后压了压。',
  ]
  const suspense = [
    '身后有什么轻轻响了一下——你没有回头。',
    '你数着自己的脚步，数到第七下时，声音不见了。',
    '你握着的东西，比刚才沉了一点。',
    '远处有谁轻轻合上了一扇门。',
  ]
  const pool = genres.includes('悬疑志怪') ? [...generic, ...suspense, ...suspense] : generic
  return phrase(pool, rng)
}

/* ─────────────── 通用短句池 ─────────────── */

export function toolVerb(rng: () => number): string {
  return pick(['掂了掂', '收进袖里', '翻过来看了看', '按在掌心', '系在腰间'], rng)
}

export function moodWord(rng: () => number): string {
  return pick(['警惕', '疲惫', '冷淡', '压抑', '勉强平静', '若有所思', '隐忍'], rng)
}
