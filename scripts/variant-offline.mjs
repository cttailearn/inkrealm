/**
 * 离线自检：不碰网络，只用本地引擎 + 手写的变体，
 * 验证「同一个场景，换个身份读到的确实不一样，且都能还原回原文」。
 *
 * 用法：node --experimental-strip-types scripts/variant-offline.mjs
 */

const { generateLocal } = await import('../server/src/llm/local/engine.ts')
const { coerceLevel } = await import('../server/src/pipeline/coerce.ts')
const { coerceVariants } = await import('../server/src/pipeline/variant-design.ts')
const { viewScene, applyVariant, conditionOk } = await import('../server/src/pipeline/variants.ts')

const chapters = [
  { index: 1, title: '雾里钟声', text: '钟响了十七下。雾从台阶底下漫上来，把灯罩啃掉一圈。徐婆婆没有说话，只把手往袖子里收了收。' },
  { index: 2, title: '夜渡', text: '船已经离岸。缆绳还在水里晃，晃出一个很轻的圈。' },
]

const level = generateLocal(JSON.stringify({ task: 'level', title: '测试', chapters, analysis: { names: [], places: [], orgs: [], artifacts: [], genres: ['悬疑'], tone: '冷', themes: [], keywords: [] } }))
const blueprint = coerceLevel(JSON.parse(level), { characters: [], items: [] })
if (!blueprint) throw new Error('关卡产出解析失败')

/* 手工装订两段原文到第一场，模拟 passage 步骤 */
const s1 = blueprint.scenes[0]
s1.passage = chapters[0].text.split(/(?<=。)/).filter(Boolean)

const state = { avatarId: 'av_1', talentId: 'tal_a', stats: {}, clocks: {}, inventory: [], flags: {}, relations: {}, agenda: [], foreshadow: [], visitedScenes: [], turn: 0 }

/* 没有变体：必须逐字等于原文 */
const clean = viewScene(s1, state)
if (JSON.stringify(clean.passage) !== JSON.stringify(s1.passage)) throw new Error('没有变体时正文被改动了')
if (clean.ids.length) throw new Error('没有变体时不该有命中')
console.log('✓ 没有变体时：正文与原文逐字相同')

/* 编一条只对 av_1 生效的变体 */
const ctx = { avatarIds: new Set(['av_1']), talentIds: new Set(['tal_a']), branchIds: new Set() }
const made = coerceVariants(
  [{ when: { avatar: 'av_1' }, edits: [{ from: '把手往袖子里收了收', to: '把手往袖子里收了收，指节在抖' }], why: '守门人看得出她在怕' }],
  s1,
  ctx,
)
if (made.variants.length !== 1) throw new Error(`变体没编出来：${JSON.stringify(made)}`)
s1.variants = made.variants
console.log('✓ 变体编出来了：1 条')

/* av_1 命中 */
const mine = viewScene(s1, state)
if (mine.passage.join('') === s1.passage.join('')) throw new Error('命中变体但正文没变')
if (!mine.passage.join('').includes('指节在抖')) throw new Error('替换没生效')
console.log('✓ 扮演 av_1：读到另一版')

/* 还原：把替换反向套回去，必须得到原文 */
const undone = mine.passage.map((p) => p.replace('把手往袖子里收了收，指节在抖', '把手往袖子里收了收'))
if (JSON.stringify(undone) !== JSON.stringify(s1.passage)) throw new Error('还原不回原文，这一版说不清改了哪里')
console.log('✓ 还原核对：反向替换后与原文逐字相同')

/* av_2 不命中，必须还是原文 */
const other = viewScene(s1, { ...state, avatarId: 'av_2' })
if (JSON.stringify(other.passage) !== JSON.stringify(s1.passage)) throw new Error('别人也读到了变体')
console.log('✓ 扮演 av_2：正文仍是原文，一个字都没动')

/* 条件不存在的 id：编不出来 */
const ghost = coerceVariants([{ when: { avatar: 'av_ghost' }, edits: [{ from: '雾从台阶底下', to: '雾从石阶底下' }] }], s1, ctx)
if (ghost.variants.length) throw new Error('引用了不存在的主角却编成了')
console.log('✓ 引用不存在的主角：整条驳回')

/* from 对不上原文：驳回 */
const bad = coerceVariants([{ when: { avatar: 'av_1' }, edits: [{ from: '钟响了十九下', to: '钟响了二十下' }] }], s1, ctx)
if (bad.variants.length) throw new Error('对不上原文的替换却编成了')
console.log('✓ 对不上原文的替换：驳回')

/* 空条件：驳回 */
const noCond = coerceVariants([{ when: {}, edits: [{ from: '钟响了十七下', to: '钟响了十八下' }] }], s1, ctx)
if (noCond.variants.length) throw new Error('空条件却编成了')
console.log('✓ 空条件：驳回')

console.log('\n✅ 原文变体的离线自检通过')
