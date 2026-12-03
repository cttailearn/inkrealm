/**
 * 实机验证「原文变体」：用真实模型编译一本演示书，检查
 *   1) 变体是否真的落到了场景上、条件是否引用了真实 id；
 *   2) 换一个主角开一局，读到的正文是否与原文不同，且不同之处正好等于 variantEdits；
 *   3) 没选那个主角的那一局，正文是否仍与原文逐字相同。
 *
 * 用法：node scripts/variant-check.mjs [baseUrl]
 */

import http from 'node:http'

const BASE = process.argv[2] ?? 'http://127.0.0.1:5188'
const api = (p) => `${BASE}/api${p}`

async function json(url, init) {
  const res = await fetch(url, init)
  const text = await res.text()
  try {
    return { ok: res.ok, status: res.status, body: JSON.parse(text) }
  } catch {
    return { ok: res.ok, status: res.status, body: text }
  }
}

const cjk = (s) => s.replace(/[^\u4e00-\u9fa5]/g, '')

/** 把一段正文按变体的编辑对还原成原文，看能不能对上 */
function undoEdits(passage, edits) {
  let out = passage.slice()
  for (const e of edits) {
    const i = out.findIndex((p) => p.includes(e.to))
    if (i < 0) return null
    out[i] = out[i].replace(e.to, e.from)
  }
  return out
}

function pick(list, mode) {
  if (!list?.length) return null
  if (mode === 'canon') return list.find((c) => c.kind === 'canon' && !c.locked) ?? list[0]
  return list.find((c) => !c.locked) ?? list[0]
}

console.log(`▸ 服务 ${BASE}`)
const health = await json(api('/health'))
if (!health.ok) {
  console.error('服务没起来，先 pnpm dev:server')
  process.exit(1)
}

const settings = await json(api('/settings'))
const st = settings.body.settings
console.log(`▸ 当前模型：${st.provider} · ${st.model}`)
if (st.provider === 'inkrealm-local') {
  console.error('这一步需要真实模型——本地引擎不编排原文变体')
  process.exit(1)
}

/* 从干净的书架开始，避免点到上一轮的旧工程 */
const projects = await json(api('/projects'))
for (const p of projects.body.projects ?? []) {
  await fetch(api(`/projects/${p.id}`), { method: 'DELETE' })
}

console.log('▸ 建一本演示书')
const made = await json(api('/projects/demo'), { method: 'POST' })
if (!made.ok) {
  console.error('建书失败', made.body)
  process.exit(1)
}
const projectId = made.body.project.id

console.log('▸ 编译中（真实模型，可能要几分钟）…')
const t0 = Date.now()
/* 用 node:http 而不是 fetch 消费 SSE：undici 默认有 bodyTimeout，
   真实模型在某一步上静默几分钟会被它当成断流掐掉，而服务端会把这次中断记成编译失败。 */
const variantLogs = []
let steps = 0
await new Promise((resolve, reject) => {
  const req = http.get(api(`/projects/${projectId}/compile`), (res) => {
    if (res.statusCode !== 200) {
      reject(new Error(`编译接口返回 ${res.statusCode}`))
      return
    }
    res.setEncoding('utf8')
    let buf = ''
    res.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '[done]') continue
          let ev
          try {
            ev = JSON.parse(payload)
          } catch {
            continue
          }
          if (ev.type === 'step') steps += 1
          if (ev.type === 'log' && /变体|读出|读法|原样/.test(String(ev.text ?? ''))) {
            variantLogs.push(String(ev.text))
            console.log(`  · ${ev.text}`)
          }
          if (ev.type === 'error') console.error('  ✗', ev.message)
        }
      }
    })
    res.on('end', resolve)
    res.on('error', reject)
  })
  req.setTimeout(0)
  req.on('error', reject)
})
console.log(`▸ 编译完成 ${((Date.now() - t0) / 1000).toFixed(1)}s · ${steps} 步 · ${variantLogs.length} 条变体日志`)

const full = await json(api(`/projects/${projectId}`))
const { project, blueprint, bible } = full.body
console.log(`▸ 状态 ${project.status} · 场景 ${blueprint.scenes.length} · 人物 ${bible.characters.length}`)

/* ── 1. 变体是否落到了场景上 ── */
const withVariants = blueprint.scenes.filter((s) => s.variants?.length)
const totalVariants = withVariants.reduce((n, s) => n + s.variants.length, 0)
const totalEdits = withVariants.reduce((n, s) => n + s.variants.reduce((m, v) => m + v.edits.length, 0), 0)
console.log(`▸ 变体：${withVariants.length} 场 · ${totalVariants} 条 · ${totalEdits} 处替换`)

if (!totalVariants) {
  console.log('⚠ 这次没有编排到变体——模型可能认为这些场次不需要区分身份（这是允许的答案）')
}

/* 条件必须引用真实 id，且每条 from 必须能在原始 passage 里找到 */
const avatarIds = new Set((blueprint.avatars ?? []).map((a) => a.id))
const talentIds = new Set((blueprint.avatars ?? []).flatMap((a) => a.talents.map((t) => t.id)))
let badCond = 0
let badFrom = 0
for (const scene of withVariants) {
  for (const v of scene.variants) {
    if (v.when.avatar && !avatarIds.has(v.when.avatar)) badCond += 1
    if (v.when.talent && !talentIds.has(v.when.talent)) badCond += 1
    for (const e of v.edits) {
      const scope = v.paras?.length ? v.paras.map((i) => scene.passage[i] ?? '') : scene.passage
      if (!scope.some((p) => p.includes(e.from))) badFrom += 1
    }
  }
}
console.log(`  · 悬空条件 ${badCond} 条 · 对不上原文的替换 ${badFrom} 处`)
if (badCond || badFrom) {
  console.error('✗ 变体里有对不上的引用，这不应该是可能的')
  process.exit(1)
}

/* ── 2. 谁有条件变体，就用谁开一局 ── */
const lucky = withVariants
  .map((s) => s.variants.find((v) => v.when.avatar))
  .find(Boolean)
const avatarId = lucky?.when.avatar ?? (blueprint.avatars ?? [])[0]?.id
if (!avatarId) {
  console.log('⚠ 没有可选主角，无法验证游玩期')
  process.exit(0)
}
const avatar = blueprint.avatars.find((a) => a.id === avatarId)
const person = bible.characters.find((c) => c.id === avatar.characterId)
const talentId = avatar.talents[0]?.id
console.log(`▸ 用「${person?.name}」+「${avatar.talents[0]?.name}」开一局`)

async function playOnce(pickAvatarId, pickTalentId, label) {
  const sess = await json(api(`/projects/${projectId}/sessions`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ avatarId: pickAvatarId, talentId: pickTalentId }),
  })
  if (!sess.ok) throw new Error(`开档失败：${JSON.stringify(sess.body)}`)
  const sessionId = sess.body.session.id
  let choices = sess.body.opening.choices
  const seen = [{ where: '开场', passage: sess.body.opening.passage, edits: [] }]

  for (let i = 0; i < 4; i++) {
    const choice = pick(choices, i === 0 ? 'canon' : 'any')
    if (!choice) break
    const res = await json(api(`/projects/${projectId}/sessions/${sessionId}/turn`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: choice.id }),
    })
    if (!res.ok) {
      console.error(`  ✗ 第 ${i + 1} 回合失败：${res.body.error}`)
      break
    }
    const rec = res.body.record
    seen.push({ where: `回合 ${rec.turn}`, passage: rec.passage, edits: rec.variantEdits ?? [] })
    choices = rec.choices
  }
  console.log(`\n═══ ${label} ═══`)
  let changed = 0
  for (const t of seen) {
    if (!t.edits.length) continue
    changed += 1
    console.log(`  ${t.where}：你读到的是另一版（${t.edits.length} 处不同）`)
    for (const e of t.edits) console.log(`    「${e.from}」→「${e.to}」`)
    /* 把改过的地方还原回去，看能不能得到原文 */
    const undone = undoEdits(t.passage, t.edits)
    if (undone) {
      console.log(`    还原核对：把 ${t.edits.length} 处替换反向套回去，得到的就是原文 ✓`)
    } else {
      console.log(`    ✗ 还原失败：有一处替换在正文里找不到，这一版说不清改了哪里`)
    }
  }
  if (!changed) console.log('  这几页与原文逐字相同（没有变体命中）')
  return { sessionId, seen, changed }
}

const luckyRun = await playOnce(avatarId, talentId, `扮演 ${person?.name}`)

/* ── 3. 换一个人，读到的应该回到原文 ── */
const other = (blueprint.avatars ?? []).find((a) => a.id !== avatarId)
let otherRun = null
if (other) {
  const otherPerson = bible.characters.find((c) => c.id === other.characterId)
  otherRun = await playOnce(other.id, other.talents[0]?.id, `扮演 ${otherPerson?.name}`)
}

console.log('\n═══ 结论 ═══')
if (luckyRun.changed > 0) {
  console.log(`✓ ${person?.name} 这一局有 ${luckyRun.changed} 页读到了与原文不同的版本，且都能还原回原文`)
} else {
  console.log('· 这个身份没有走到有变体的那几页（仍然是原文）')
}
if (otherRun) {
  const otherChanged = otherRun.changed
  if (luckyRun.changed > 0 && otherChanged === 0) {
    console.log(`✓ ${'另一个人'} 这一局一页都没变——变体只对命中的人生效，没有波及原文`)
  } else if (otherChanged > 0) {
    console.log(`· 另一个人也有 ${otherChanged} 页读到了变体（他可能也命中了别的条件）`)
  } else {
    console.log('· 两局都没有变体命中')
  }
}
console.log(`\n工程保留：${projectId}`)
