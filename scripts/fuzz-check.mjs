/**
 * 随机乱按：只要出现「选项原样再来一遍 / 屏幕没字 / 死路 / 走不到结局」就记一笔。
 *
 * 用法：node scripts/fuzz-check.mjs [projectId] [局数] [--base=http://127.0.0.1:5188]
 */
const baseArg = process.argv.find((a) => a.startsWith('--base='))
const BASE = baseArg ? baseArg.slice('--base='.length) : 'http://127.0.0.1:5188'
const PID = process.argv[2] ?? 'proj_mxd0qkq11t8su4'
const ROUNDS = Number(process.argv[3] ?? 20)

const api = async (path, init) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${res.status} ${path}: ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : {}
}

const screenOf = (passage) => (passage ?? []).join('\n').trim()

const problems = []
let games = 0
let turns = 0
const endings = new Map()

for (let r = 0; r < ROUNDS; r++) {
  const { session, opening } = await api(`/api/projects/${PID}/sessions`, {
    method: 'POST',
    body: JSON.stringify({ playerName: `fuzz${r}` }),
  })
  const sid = session.id
  games++
  /* 开局那一屏也有字有选项，先记进来 */
  let prev = { screen: screenOf(opening.passage), choices: opening.choices }
  let sameCount = 0
  let blanks = 0
  let endingTitle = null

  for (let t = 0; t < 700; t++) {
    const open = (prev.choices ?? []).filter((c) => !c.locked)
    if (open.length === 0) {
      problems.push(`局${r} 回合${t}：没有可选项也没有结局（死路）`)
      break
    }
    const pick = open[Math.floor(Math.random() * open.length)]

    let res
    try {
      res = await api(`/api/projects/${PID}/sessions/${sid}/turn`, {
        method: 'POST',
        body: JSON.stringify({ choiceId: pick.id }),
      })
    } catch (err) {
      problems.push(`局${r} 回合${t}：turn 失败 ${err.message}`)
      break
    }
    turns++

    if (res.ending) {
      endingTitle = res.ending.title
      break
    }

    const screen = screenOf(res.record.passage)
    if (!screen) {
      blanks++
      if (blanks > 3) {
        problems.push(`局${r} 回合${t}：连续 ${blanks} 次挑不到新字（空屏）`)
        break
      }
    } else blanks = 0

    const choices = res.record.choices ?? []
    const sig = JSON.stringify([res.record.sceneAfter?.id ?? res.state.sceneId, screen, choices.map((c) => c.id)])
    if (sig === JSON.stringify([prev.sceneId, prev.screen, (prev.choices ?? []).map((c) => c.id)])) {
      sameCount++
      if (sameCount >= 4) {
        problems.push(`局${r} 回合${t}：同一屏连着出现 5 次（原地打转）`)
        break
      }
    } else sameCount = 0

    prev = { screen, choices, sceneId: res.record.sceneAfter?.id ?? res.state.sceneId }
  }

  endings.set(endingTitle ?? '（没走到结局）', (endings.get(endingTitle ?? '（没走到结局）') ?? 0) + 1)
}

console.log(`跑了 ${games} 局、${turns} 个回合`)
console.log('结局分布：')
for (const [k, v] of [...endings].sort((a, b) => b[1] - a[1])) console.log(`  ${v} 次  ${k}`)
if (problems.length === 0) console.log('✔ 没有死路、没有空屏、没有原地打转')
else {
  console.log(`✖ ${problems.length} 个问题：`)
  for (const p of problems.slice(0, 30)) console.log('  ' + p)
}
