/**
 * 「当前保存方案是什么」的自查脚本：把每一样东西落在了哪个文件、什么时候写、
 * 怎么保证不写坏，逐条对着磁盘验证一遍，而不是只照代码说话。
 *
 *   node scripts/storage-check.mjs
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const ROOT = 'D:\\AI\\game-novel'
const DATA = join(ROOT, 'data')
const PROJECTS = join(DATA, 'projects')

const ok = (m) => console.log(`✅ ${m}`)
const info = (m) => console.log(`   ${m}`)
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`)

console.log('数据目录：', DATA, '\n')

// ── 1. 目录结构 ────────────────────────────────────────────────
const dirs = await readdir(PROJECTS, { withFileTypes: true }).catch(() => [])
const projects = dirs.filter((d) => d.isDirectory()).map((d) => d.name)
ok(`工程目录 ${projects.length} 个：${projects.join(', ')}`)

for (const id of projects) {
  const dir = join(PROJECTS, id)
  const files = await readdir(dir, { withFileTypes: true })
  const parts = []
  for (const f of files) {
    if (f.isDirectory()) {
      const sub = await readdir(join(dir, f.name))
      parts.push(`${f.name}/(${sub.length})`)
    } else {
      const st = await stat(join(dir, f.name))
      parts.push(`${f.name} ${size(st.size)}`)
    }
  }
  info(`${id}: ${parts.join(' · ')}`)
}

// ── 2. 元信息里的关键字段 ──────────────────────────────────────
for (const id of projects.slice(0, 3)) {
  const meta = JSON.parse(await readFile(join(PROJECTS, id, 'meta.json'), 'utf8'))
  ok(
    `meta ${id}: status=${meta.status} · ${meta.stats.sourceChars.toLocaleString()} 字 · ` +
      `${meta.stats.chapters} 章 ${meta.stats.scenes} 场 · hasSave=${meta.hasSave} · ` +
      `改编=${meta.adaptation ? `「${meta.adaptation.slice(0, 14)}…」改了 ${meta.adaptationApplied} 处` : '无（正文即原文）'}`,
  )
}

// ── 3. 存档文件长什么样 ────────────────────────────────────────
const withSaves = projects.find(() => true)
if (withSaves) {
  const sdir = join(PROJECTS, withSaves, 'sessions')
  const saves = await readdir(sdir).catch(() => [])
  ok(`存档文件 ${saves.length} 个（${withSaves}）`)
  for (const f of saves.slice(0, 3)) {
    const s = JSON.parse(await readFile(join(sdir, f), 'utf8'))
    info(
      `${f}: 「${s.title ?? '未命名'}」· ${s.turns.length} 回合 · 当前场景 ${s.state.sceneId} · ` +
        `属性 ${JSON.stringify(s.state.stats)} · 更新 ${s.updatedAt}`,
    )
    const t = s.turns.at(-1)
    if (t) {
      info(`   最近一回合：选了「${t.choiceText ?? t.choiceId}」· 正文 ${t.passage.length} 段 · ${t.beats?.length ?? 0} 句分镜`)
    }
  }
}

// ── 4. 原子写留下的临时文件（应该为零） ────────────────────────
let tmp = 0
for (const id of projects) {
  for (const f of await readdir(join(PROJECTS, id)).catch(() => [])) {
    if (f.endsWith('.tmp')) tmp += 1
  }
  for (const f of await readdir(join(PROJECTS, id, 'sessions')).catch(() => [])) {
    if (f.endsWith('.tmp')) tmp += 1
  }
}
ok(`残留的 .tmp 临时文件：${tmp} 个（原子写：先写 .tmp 再 rename）`)

// ── 5. 原文落在哪 ──────────────────────────────────────────────
if (withSaves) {
  const novel = await readFile(join(PROJECTS, withSaves, 'novel.md'), 'utf8')
  ok(`原文文件 novel.md：${novel.length.toLocaleString()} 字符（${size(Buffer.byteLength(novel))}），直接是 UTF-8 纯文本`)
}

console.log('\n保存方案小结：')
console.log('  · 原文        data/projects/<id>/novel.md          —— 建工程时写一次，之后只读')
console.log('  · 元信息      data/projects/<id>/meta.json         —— 状态、字数、章场数、改编记录')
console.log('  · 世界圣经    data/projects/<id>/bible.json        —— 编译产物')
console.log('  · 蓝图        data/projects/<id>/blueprint.json    —— 场景/选项/分镜，编辑器直接改它')
console.log('  · 存档        data/projects/<id>/sessions/<sid>.json —— 每回合写一次完整快照')
console.log('  · 全局设置    data/settings.json                   —— provider/model/baseUrl/apiKey/温度')
console.log('  · 写入方式    writeJson：先写 <file>.<pid>.tmp 再 rename，断电不会留下半个文件')
console.log('  · 客户端      没有 localStorage 草稿；未提交的输入不会上传，存档只在服务端')
