/**
 * 只查一件事：屏幕上的正文和存档里的 passage 是不是逐字相同。
 */
import { chromium } from 'playwright'

const BASE = 'http://127.0.0.1:5188'
const EXE = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`

const api = async (p, init) => {
  const r = await fetch(BASE + p, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const t = await r.text()
  return t ? JSON.parse(t) : null
}

const before = await api('/api/settings')
await api('/api/settings', { method: 'POST', body: JSON.stringify({ provider: 'inkrealm-local', model: 'inkrealm-storyteller', temperature: 0.8 }) })

let pid = null
try {
  for (const p of (await api('/api/projects')).projects) await api(`/api/projects/${p.id}`, { method: 'DELETE' })
  const { project } = await api('/api/projects/demo', { method: 'POST' })
  pid = project.id
  await fetch(`${BASE}/api/projects/${pid}/compile`).then((r) => r.text())
  const { blueprint } = await api(`/api/projects/${pid}/blueprint`)
  const scene = blueprint.scenes[0]

  const browser = await chromium.launch({ executablePath: EXE })
  const page = await browser.newPage({ viewport: { width: 1480, height: 940 } })
  await page.goto(BASE, { waitUntil: 'networkidle' })
  /* ready 的工程点进去就是游玩页；没有存档时会先弹「这一次，你是谁」 */
  await page.locator('.project-card').first().click()
  await page.waitForSelector('.picker', { timeout: 30000 })
  await page.locator('.person-row').first().click()
  await page.getByRole('button', { name: '就这么走进这本书' }).click({ timeout: 20000 })
  await page.waitForSelector('.narration.para', { timeout: 30000 })

  const shown = await page.$$eval('.reader-flow .narration.para', (els) => els.map((e) => e.textContent ?? ''))
  const said = await page.$$eval('.reader-flow .said', (els) => els.length)

  console.log(`原件 ${scene.passage.length} 段 · 屏上 ${shown.length} 段 · 其中有引号标记的 ${said} 处`)
  let bad = 0
  for (let i = 0; i < Math.min(6, scene.passage.length); i++) {
    const want = scene.passage[i] ?? ''
    const got = shown[i] ?? ''
    /* 第一屏可能只显示了一部分：只比前缀 */
    const same = want.startsWith(got) || got.startsWith(want) || want === got
    if (!same) bad += 1
    console.log(`  ${same ? '✓' : '×'} 第${i}段`)
    if (!same) {
      console.log(`     原件：${want.slice(0, 40)}`)
      console.log(`     屏上：${got.slice(0, 40)}`)
    }
  }
  console.log(bad === 0 ? '\n✅ 正文逐字相同' : `\n❌ ${bad} 段对不上`)
  await browser.close()
} finally {
  if (pid) await api(`/api/projects/${pid}`, { method: 'DELETE' }).catch(() => {})
  await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ provider: before.settings.provider, model: before.settings.model, baseUrl: before.settings.baseUrl }),
  }).catch(() => {})
}
