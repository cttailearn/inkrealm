/**
 * 给真实工程补上「关系账本」。
 *
 * 背景：这本书的结局条件写着「赵玉琪好感度 >= 60」，但八百条分支里一笔 relations 都没记过。
 * 条件写得再漂亮，也只是印在卡片上的字——玩家永远打不出那个结局。
 *
 * 这里不叫模型补，而是按**原文事实**确定性地记账：
 *   一条岔路若往某个在场人物跟前凑（陪、留下、护、答应……），就记一笔正数；
 *   若把人家推开（拒、甩、质问、揭穿……），就记一笔负数。
 * 记账必须理由明确，否则宁可不动——凭空加分比不加分更糟。
 *
 * 三条硬约束（第一版都踩了）：
 *   1. 绝不记玩家的账（char_1）：那是自己对自己的好感，没有意义；
 *   2. 只记**这一条分支自己提到的人**，不记「这一场正文里都在场的人」——
 *      否则一场里给每个人各加一笔，等于全都没加；
 *   3. 同一分支同一人物只记一次。
 *
 * 用法：node scripts/seed-relations.mjs <projectId>
 */

import fs from 'node:fs'
import path from 'node:path'

const projectId = process.argv[2]
if (!projectId) {
  console.error('用法：node scripts/seed-relations.mjs <projectId>')
  process.exit(1)
}

const dir = path.join('data', 'projects', projectId)
const bp = JSON.parse(fs.readFileSync(path.join(dir, 'blueprint.json'), 'utf8'))
const bible = JSON.parse(fs.readFileSync(path.join(dir, 'bible.json'), 'utf8'))

/** 关系是累积到 0-100 的量：一笔 6 分，十次亲近才够到 60。 */
const WARM = 6
const COLD = -5

const chars = bible.characters ?? []
const player = chars.find((c) => c.role === 'player') ?? chars[0]
const others = chars.filter((c) => c.id !== player?.id)

/** 这条分支提到了谁：只认「真名 / 别名出现在这一条分支的文字里」。 */
function whoIn(text) {
  const hit = []
  for (const c of others) {
    const names = [c.name, ...(c.aliases ?? [])].filter((n) => n && n.length >= 2)
    if (names.some((n) => text.includes(n))) hit.push(c)
  }
  return hit
}

const WARM_WORDS = ['陪', '留下', '退让', '帮', '护', '一起', '等', '告诉', '安慰', '接过', '答应', '坦白', '道歉', '认', '让', '替', '撑', '面子']
const COLD_WORDS = ['拒', '走开', '不理会', '冷', '甩', '揭穿', '质问', '撕', '抢', '骗', '瞒', '骂', '打', '羞辱', '驳']

let seeded = 0
const touched = new Set()

for (const scene of bp.scenes ?? []) {
  const groups = [
    ...(scene.branches ?? []),
    ...(scene.checkpoints ?? []).flatMap((cp) => cp.branches ?? []),
  ]
  /* 这一场正文里谁是「主要在场人物」：出场次数最多的那个非玩家角色。
     岔路文本常常不点名（「顺势坐下」「转身上楼」），但这一场就是她/他的戏——
     这类分支的亲近/推远，账当然记在这个人头上。 */
  const passageText = (scene.passage ?? []).join('')
  const counts = new Map()
  for (const c of others) {
    const names = [c.name, ...(c.aliases ?? [])].filter((n) => n && n.length >= 2)
    let n = 0
    for (const nm of names) n += passageText.split(nm).length - 1
    if (n > 0) counts.set(c.id, n)
  }
  const mainHere = [...counts.entries()].sort((a, b2) => b2[1] - a[1])[0]
  const mainChar = mainHere ? others.find((c) => c.id === mainHere[0]) : undefined

  for (const b of groups) {
    /* 只看岔路：canon 是必走的那条，它加的分人人都有，区分不出选择 */
    if (b.kind === 'canon') continue
    const text = `${b.text ?? ''} ${b.intent ?? ''}`
    const warm = WARM_WORDS.some((w) => text.includes(w))
    const cold = COLD_WORDS.some((w) => text.includes(w))
    if (!warm && !cold) continue

    /* 先看这条岔路自己点了谁的名；没点名就落到这一场的主要在场人物 */
    const present = whoIn(text)
    let target
    if (present.length) {
      present.sort((a, b2) => text.indexOf(a.name) - text.indexOf(b2.name))
      target = present[0]
    } else {
      target = mainChar
    }
    if (!target) continue

    b.effects = b.effects ?? {}
    b.effects.relations = b.effects.relations ?? {}
    if (b.effects.relations[target.id] !== undefined) continue
    b.effects.relations[target.id] = warm ? WARM : COLD
    seeded++
    touched.add(target.id)
  }
}

fs.writeFileSync(path.join(dir, 'blueprint.json'), JSON.stringify(bp, null, 2), 'utf8')
console.log(`给 ${seeded} 条岔路补了 relations，涉及 ${touched.size} 个人物：${[...touched].join('、')}`)
