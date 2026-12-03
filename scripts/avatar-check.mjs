/**
 * 主角与专属支线的离线自检
 *
 *   node scripts/avatar-check.mjs
 *
 * 只跑本地引擎，不发网络请求。验证三件事：
 * 1. 主角铸形师真的给出了 2-4 个人，每人 2-3 项能力，characterId 都在人物表里；
 * 2. 每项能力都至少有一种可判定的作用（grant / bonus / unlocks）；
 * 3. 人物支线编织师织出来的路，全部带 requires.avatar，且 to 指向真实场景。
 */

import { generateLocal } from '../server/src/llm/local/engine.ts'
import { analyzeNovel } from '../server/src/llm/local/analyze.ts'
import { readFile } from 'node:fs/promises'
import { splitNovel } from '../server/src/pipeline/chapters.ts'
import { coerceAvatars, coerceThreads, coerceCast, coerceLevel } from '../server/src/pipeline/coerce.ts'

const raw = await readFile(new URL('../server/assets/demo-novel.md', import.meta.url), 'utf8')
const chapters = splitNovel(raw)
const scope = chapters.map((c) => c.text).join('\n\n')
const analysis = analyzeNovel(scope)

const base = { title: '烛龙引', author: '佚名', analysis }
const chaptersPayload = chapters.map((c) => ({ index: c.index, title: c.title, text: c.text.slice(0, 2000) }))

/* 1. 人物 */
const castRaw = JSON.parse(
  generateLocal(JSON.stringify({ task: 'cast', ...base, chapters: chaptersPayload, tone: { genre: ['悬疑志怪'], tone: '克制的阴冷' } })),
)
const characters = coerceCast(castRaw, analysis.names.slice(0, 6).map((x) => x.name))
if (!characters) throw new Error('人物铸形没有产出')
console.log(`人物：${characters.map((c) => `${c.name}(${c.role})`).join('、')}`)

/* 2. 关卡（只为拿到场景 id 与属性键） */
const levelRaw = JSON.parse(
  generateLocal(
    JSON.stringify({
      task: 'level',
      ...base,
      chapters: chaptersPayload,
      genre: ['悬疑志怪'],
      tone: '克制的阴冷',
      world: { name: '临渊城之境', factions: [] },
      characters,
      locations: [{ id: 'loc_1', name: '观星台' }, { id: 'loc_2', name: '沉钟渡' }],
    }),
  ),
)
const level = coerceLevel(levelRaw, {})
if (!level) throw new Error('关卡设计没有产出')
console.log(`关卡：${level.scenes.length} 场 / ${level.scenes.reduce((n, s) => n + s.branches.length, 0)} 条分支`)
console.log(`属性键：${level.systems.stats.map((s) => s.key).join('、')}`)

/* 3. 主角 */
const ctx = {
  characters,
  items: [],
  statKeys: level.systems.stats.map((s) => s.key),
  clockKeys: level.systems.clocks.map((s) => s.key),
  sceneIds: level.scenes.map((s) => s.id),
  branchIds: level.scenes.flatMap((s) => s.branches.map((b) => b.id)),
}
const avatarRaw = JSON.parse(
  generateLocal(JSON.stringify({ task: 'avatar', ...base, characters, stats: level.systems.stats, clocks: level.systems.clocks, items: [] })),
)
const avatars = coerceAvatars(avatarRaw, ctx)
if (!avatars) throw new Error('主角铸形没有产出至少 2 个人')
const charById = new Map(characters.map((c) => [c.id, c]))
for (const a of avatars) {
  const person = charById.get(a.characterId)
  if (!person) throw new Error(`主角 ${a.id} 指向不存在的人物 ${a.characterId}`)
  if (a.talents.length < 1) throw new Error(`主角 ${a.id} 一项能力都没有`)
  for (const t of a.talents) {
    const usable = Boolean(t.grant) || Boolean(t.bonus) || Boolean(t.unlocks?.length)
    if (!usable) throw new Error(`能力 ${t.id} 没有任何可判定的作用`)
    console.log(
      `  ${a.id} ${person.name}（${person.title}）· 能力「${t.name}」` +
        `${
          t.bonus
            ? ` · ${t.bonus.stat} +${t.bonus.value}`
            : t.grant
              ? ` · ${JSON.stringify(t.grant)}`
              : ` · 解锁 ${t.unlocks.length} 条`
        }`,
    )
  }
  console.log(`    处境：${a.situation}`)
  console.log(`    非要走不可：${a.drive}`)
}

/* 4. 专属支线 */
const threadsRaw = JSON.parse(
  generateLocal(
    JSON.stringify({
      task: 'threads',
      ...base,
      avatars,
      scenes: level.scenes.map((s) => ({ id: s.id, title: s.title, branches: s.branches })),
      characters,
      stats: level.systems.stats,
      clocks: level.systems.clocks,
    }),
  ),
)
const threads = coerceThreads(threadsRaw, {
  ...ctx,
  avatarIds: avatars.map((a) => a.id),
  existingText: new Set(level.scenes.flatMap((s) => s.branches.map((b) => b.text.replace(/\s+/g, '')))),
})
if (!threads) throw new Error('人物支线没有织出任何专属分支')

const sceneIds = new Set(level.scenes.map((s) => s.id))
const avatarIds = new Set(avatars.map((a) => a.id))
let count = 0
for (const t of threads.threads) {
  if (!sceneIds.has(t.sceneId)) throw new Error(`支线指向不存在的场景 ${t.sceneId}`)
  for (const b of t.branches) {
    count++
    if (!b.requires?.avatar) throw new Error(`支线 ${b.id} 没有限定主角`)
    if (!avatarIds.has(b.requires.avatar)) throw new Error(`支线 ${b.id} 指向不存在的主角 ${b.requires.avatar}`)
    if (!sceneIds.has(b.to)) throw new Error(`支线 ${b.id} 指向不存在的场景 ${b.to}`)
  }
}
console.log(`\n专属支线：${count} 条，分布在 ${threads.threads.length} 场`)
for (const t of threads.threads) console.log(`  [${t.sceneId}] ${t.branches.map((b) => `${b.text}（${b.requires.avatar}）`).join(' / ')}`)
console.log(`\n${threads.note}`)
console.log('\n✅ 主角与专属支线自检通过')
