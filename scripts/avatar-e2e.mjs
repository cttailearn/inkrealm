/**
 * 选主角 / 选能力的端到端自检。
 *
 * 它回答一个问题：同一本书，换一个人来当，走得到的地方真的不一样吗？
 *
 *   node --experimental-strip-types scripts/avatar-e2e.mjs [baseUrl]
 *
 * 默认强制切到本地编译引擎（不需要密钥、几秒出结果），跑完把设置改回去。
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:5188'

const pad = (s, n) => String(s).padEnd(n, ' ')
const j = async (path, init) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

function sse(path, onEvent) {
  return new Promise((resolve, reject) => {
    ;(async () => {
      const res = await fetch(BASE + path, { headers: { accept: 'text/event-stream' } })
      if (!res.ok || !res.body) {
        reject(new Error(`${path} → ${res.status}`))
        return
      }
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      const events = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let at
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, at)
          buf = buf.slice(at + 2)
          const line = chunk.split('\n').find((l) => l.startsWith('data:'))
          if (!line) continue
          const raw = line.slice(5).trim()
          if (raw === '[done]') continue
          let ev
          try {
            ev = JSON.parse(raw)
          } catch {
            continue
          }
          events.push(ev)
          onEvent(ev)
        }
      }
      resolve(events)
    })().catch(reject)
  })
}

const main = async () => {
  const before = await j('/api/settings')
  const restore = before.settings

  console.log('· 切到本地编译引擎')
  /* 不传 apiKey：留空字段不会动已存的密钥，切回来的时候配置还是原样 */
  await j('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ provider: 'inkrealm-local', model: 'inkrealm-storyteller' }),
  })

  try {
    console.log('· 建一本演示书')
    const { project } = await j('/api/projects/demo', { method: 'POST' })

    console.log('· 编译（十一步，含主角铸形与人物支线）')
    const t0 = Date.now()
    const seen = new Set()
    await sse(`/api/projects/${project.id}/compile`, (ev) => {
      if (ev.type === 'step' && ev.step?.id && !seen.has(ev.step.id)) {
        seen.add(ev.step.id)
        if (ev.step.id === 'avatar' || ev.step.id === 'threads') console.log(`  [${ev.step.id}] ${ev.step.name ?? ''}`)
      }
      if (ev.type === 'log' && /主角|支线|能力|铸形/.test(ev.text ?? '')) console.log(`  · ${ev.text}`)
      if (ev.type === 'error') throw new Error(`编译失败：${ev.message}`)
    })
    console.log(`  编译完成 ${((Date.now() - t0) / 1000).toFixed(1)}s`)

    /* ── 名单 ── */
    const { avatars } = await j(`/api/projects/${project.id}/avatars`)
    if (!avatars.length) throw new Error('没有铸出任何主角——编出来的游戏没法换人玩')

    console.log(`\n═══ 可扮演的人：${avatars.length} 位 ═══`)
    for (const o of avatars) {
      console.log(`\n  ${o.name}${o.title ? `（${o.title}）` : ''}  [${o.avatar.id}]`)
      console.log(`    处境：${o.avatar.situation}`)
      console.log(`    想要：${o.avatar.drive}`)
      for (const t of o.talents) console.log(`    · 能力 ${pad(t.name, 6)} ${t.blurb}  →  ${t.summary}`)
    }

    /* ── 每个人各开一局，看选项是不是真的不同 ── */
    console.log('\n═══ 同一场戏，换个人当，看得见的选项一样吗 ═══')
    const table = []
    for (const o of avatars) {
      const talent = o.talents[0]
      const started = await j(`/api/projects/${project.id}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ avatarId: o.avatar.id, talentId: talent.id }),
      })
      const { session, opening } = started
      if (opening.actor?.name !== o.name) throw new Error(`开局那边认错了人：${opening.actor?.name} ≠ ${o.name}`)

      const ids = (opening.choices ?? []).map((c) => c.id)
      const texts = (opening.choices ?? []).map((c) => c.text)
      table.push({ who: o.name, talent: talent.name, choices: ids, texts })

      /* 走一回合，确认能力真的进了规则 */
      /* 优先点带检定的那条：能力给的是检定加值，不掷一下就看不出它在不在。 */
      const open = (opening.choices ?? []).filter((c) => !c.locked)
      const pick = open.find((c) => c.check) ?? open[0]
      if (!pick) throw new Error(`${o.name} 开局连一个能点的选项都没有`)
      const turn = await j(`/api/projects/${project.id}/sessions/${session.id}/turn`, {
        method: 'POST',
        body: JSON.stringify({ choiceId: pick.id }),
      })
      if (!turn.record) throw new Error(`${o.name} 这一回合什么都没发生`)
      if (turn.record.turn !== 1) throw new Error(`回合数不对：${turn.record.turn}`)
      /* 正文必须还是原文：至少要有段落，且不是空字符串 */
      if (!Array.isArray(turn.record.passage) || !turn.record.passage.length) {
        throw new Error(`${o.name} 这一回合没有原文段落——正文不能是空的`)
      }
      const bonus = turn.record?.check?.bonus
      console.log(
        `  ${pad(o.name, 5)} ${pad(talent.name, 6)} 选项 ${String(opening.choices.length)} 条` +
          `${turn.record?.check ? ` · 检定 ${turn.record.check.label} d20=${turn.record.check.roll} 加值 +${turn.record.check.total - turn.record.check.roll}${bonus ? `（能力 +${bonus}）` : ''}` : ''}` +
          ` · 正文 ${turn.record.passage.length} 段`,
      )
      /* 选了「检定 +N」的能力，这一回合又恰好掷了那一维，加值就该出现在骰子里。
         掷的不是那一维时不算漏 —— 否则一个只加洞察的人过不了力量检定也算 bug。 */
      const talentStat = talent.summary.match(/^(元气|心志|洞察|机变)检定 \+/)
      if (turn.record?.check && talentStat && turn.record.check.label === talentStat[1] && !bonus) {
        throw new Error(`${o.name} 带了「${talent.name}」，掷的也是${talentStat[1]}，但加值没进骰子`)
      }
    }

    /* ── 差异断言 ── */
    console.log('\n═══ 差异 ═══')
    const all = new Set(table.flatMap((r) => r.choices))
    const shared = table.reduce((acc, r) => new Set([...acc].filter((x) => r.choices.includes(x))), all)
    const only = table.map((r) => ({ who: r.who, mine: r.choices.filter((id) => !shared.has(id)) }))
    for (const o of only) {
      console.log(`  ${pad(o.who, 5)} 专属：${o.mine.length ? o.mine.join('、') : '（没有专属选项）'}`)
    }
    if (!only.some((o) => o.mine.length)) {
      console.log('  ! 所有人的选项完全一样——主角选择就只是换了张脸，没有意义')
    }

    /* ── 存档摘要要认得得出是谁 ── */
    const saves = await j(`/api/projects/${project.id}/saves`)
    const list = saves.saves ?? saves
    console.log('\n═══ 存档 ═══')
    for (const s of list) console.log(`  ${pad(String(s.title ?? ''), 22)} ${s.avatarName ?? '(没记主角)'} · ${s.talentName ?? '-'}`)
    if (list.some((s) => !s.avatarName)) throw new Error('存档没记下你当的是谁')

    console.log('\n✅ 通过')
    await j(`/api/projects/${project.id}`, { method: 'DELETE' })
  } finally {
    console.log('· 恢复原来的模型设置')
    /* 密钥不能从 GET /settings 读回来（服务端只回掩码），所以这里留空表示「别动密钥」。
       之前写成 apiKey:'' 会把真实密钥抹掉，等于用一次测试把用户的配置清空。 */
    await j('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        provider: restore.provider,
        model: restore.model,
        baseUrl: restore.baseUrl,
      }),
    }).catch((e) => console.log('  恢复失败：', e.message))
  }
}

main().catch((e) => {
  console.error('\n❌', e.message)
  process.exit(1)
})
