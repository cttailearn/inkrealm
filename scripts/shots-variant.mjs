/**
 * 截「这一页你读到的是另一个版本」面板。
 *
 * 前提：书架里已经有一本编好的书，且其中某场挂了变体。
 * 用法：node scripts/shots-variant.mjs [工程id] [主角序号]
 */

import { chromium } from 'playwright'
import { mkdir } from 'node:fs/promises'

const BASE = 'http://127.0.0.1:5188'
const OUT = '_screens'
const EXE = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`

const api = async (p, init) => {
  const r = await fetch(`${BASE}/api${p}`, init)
  const t = await r.text()
  return t ? JSON.parse(t) : null
}

await mkdir(OUT, { recursive: true })

const wanted = process.argv[2]
const projectId =
  wanted ??
  (await api('/projects')).projects.find((p) => p.status === 'ready' && p.hasSave === false)?.id ??
  (await api('/projects')).projects.find((p) => p.status === 'ready')?.id
if (!projectId) {
  console.error('书架里没有编好的书，先跑 pnpm seed')
  process.exit(1)
}

const full = await api(`/projects/${projectId}`)
const avatars = full.blueprint?.avatars ?? []
if (!avatars.length) {
  console.error('这本书没有可选主角')
  process.exit(1)
}

/* 找出「哪一场挂了变体、且条件里点名了某个主角」——就从那个人开一局 */
const hit = full.blueprint.scenes.find((s) => (s.variants ?? []).some((v) => v.when.avatar))
const avatarId = hit ? hit.variants.find((v) => v.when.avatar).when.avatar : avatars[0].id
const avatar = avatars.find((a) => a.id === avatarId) ?? avatars[0]
const person = full.bible.characters.find((c) => c.id === avatar.characterId)

console.log(`▸ 工程 ${projectId}；用「${person?.name}」+「${avatar.talents[0]?.name}」`)
console.log(`▸ 挂变体的场次：${(hit?.variants ?? []).length} 条（${hit?.title ?? '—'}）`)

/* 开一局：先清掉这个工程已有的存档，避免点进去直接读旧档 */
const saves = await api(`/projects/${projectId}/saves`)
for (const s of saves?.saves ?? []) {
  await fetch(`${BASE}/api/projects/${projectId}/saves/${s.id}`, { method: 'DELETE' })
}

const browser = await chromium.launch({ executablePath: EXE, headless: true })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 }, deviceScaleFactor: 1 })
let n = 0
const shot = async (name) => {
  await page.waitForTimeout(600)
  n += 1
  const file = `${OUT}/v-${String(n).padStart(2, '0')}-${name}.png`
  await page.screenshot({ path: file })
  console.log(`  ▸ ${file}`)
}

await page.goto(BASE, { waitUntil: 'networkidle' })
await page.locator('.project-card').first().click()

/* 选人页 */
try {
  await page.locator('.picker').waitFor({ timeout: 8000 })
  await page.locator('.talent-row').first().click()
  await page.getByRole('button', { name: /就这么走进这本书/ }).click()
} catch {
  console.log('  · 没有弹选人页，直接用已有存档')
}

/* 读到能选选项为止 */
const readToEnd = async () => {
  for (let i = 0; i < 40; i++) {
    if (await page.locator('.choice-row').first().isVisible().catch(() => false)) return true
    const more = page.locator('.read-on')
    if (await more.isVisible().catch(() => false)) {
      await more.click()
      await page.waitForTimeout(180)
      continue
    }
    return false
  }
  return false
}
await page.locator('.reader-flow, .reader').first().waitFor({ timeout: 20000 })
await readToEnd()
await shot('opening')

/* 一路点原典，直到某一页出现变体面板 */
const hasNote = async () => page.locator('.variant-note').first().isVisible().catch(() => false)
for (let turn = 1; turn <= 5; turn++) {
  const rows = page.locator('.choice-row')
  const count = await rows.count()
  if (!count) break
  let idx = 0
  for (let i = 0; i < count; i++) {
    const kind = await rows.nth(i).locator('.kind').first().textContent().catch(() => '')
    if ((kind ?? '').includes('原典')) {
      idx = i
      break
    }
  }
  await rows.nth(idx).click()
  await page.waitForTimeout(1200)
  await readToEnd()
  if (await hasNote()) {
    console.log(`  · 第 ${turn} 回合出现了变体面板`)
    await shot('variant-note')
    /* 把面板滚进视野再拍一张特写 */
    await page.locator('.variant-note').first().scrollIntoViewIfNeeded().catch(() => {})
    await shot('variant-detail')
    break
  }
}

await browser.close()
console.log(`\n✅ 截图完成（${n} 张）`)
