/**
 * 选主角 / 选能力的界面截图。
 *
 *   node scripts/shots-avatar.mjs [baseUrl]
 *
 * 拍四张：选人页（默认第一人）、换一个人后（能力列表跟着换）、进游戏后的左栏（你带的那一手）、
 * 以及走完一回合之后的样子。
 */
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const BASE = process.argv[2] ?? 'http://127.0.0.1:5188'
const OUT = '_screens'
const CHROME = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`

mkdirSync(OUT, { recursive: true })

const api = async (path, init) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

/* 干净地准备一本本地编译的书：截图不依赖真实模型的耗时与花销 */
const before = (await api('/api/settings')).settings
await api('/api/settings', {
  method: 'POST',
  body: JSON.stringify({ provider: 'inkrealm-local', model: 'inkrealm-storyteller' }),
})

const browser = await chromium.launch({ executablePath: CHROME })
let n = 0
const shot = async (page, name) => {
  n += 1
  await page.waitForTimeout(650)
  const file = `${OUT}/${String(n).padStart(2, '0')}-${name}.png`
  await page.screenshot({ path: file })
  console.log('  ·', file)
}

/** 把正文翻到底，让选项露出来 */
const readToEnd = async (page) => {
  for (let i = 0; i < 60; i++) {
    const readOn = page.locator('.read-on')
    if (!(await readOn.count())) return
    await readOn.click().catch(() => {})
    await page.waitForTimeout(60)
  }
}

try {
  /* 清空书架再建一本，免得点到旧工程 */
  const existing = await api('/api/projects')
  for (const p of existing.projects ?? []) await api(`/api/projects/${p.id}`, { method: 'DELETE' })
  const { project } = await api('/api/projects/demo', { method: 'POST' })
  await (await fetch(`${BASE}/api/projects/${project.id}/compile`)).text()
  console.log('· 演示书编译完成', project.id)

  const page = await browser.newPage({ viewport: { width: 1480, height: 940 } })
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message.slice(0, 200)))
  page.on('response', (r) => {
    if (r.url().includes('/api/') && r.status() >= 400) console.log('  [http]', r.status(), r.url())
  })

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
  await page.waitForSelector('.project-card', { timeout: 20000 })
  await shot(page, 'library')

  /* 点进这本书；已编译好的书直接进游玩页，没有存档时选人页会自己弹出来 */
  await page.locator('.project-card').first().click()
  await page.waitForTimeout(1500)

  const waitPicker = async () => {
    for (let i = 0; i < 60; i++) {
      if (await page.locator('.picker').count()) return true
      const start = page.locator('button', { hasText: /^开始游玩$|^继续这一局$/ }).first()
      if ((await start.count()) && (await start.isVisible().catch(() => false))) {
        await start.click().catch(() => {})
        await page.waitForTimeout(800)
      }
      await page.waitForTimeout(500)
    }
    return false
  }
  if (!(await waitPicker())) throw new Error('等不到选人页：开新档时应该先问「你是谁」')
  console.log('· 选人页已出现')
  await shot(page, 'picker-first')

  /* 换一个人：能力列表应该整块换掉 */
  const people = page.locator('.person-row')
  const count = await people.count()
  console.log(`· 可选 ${count} 位`)
  if (count > 1) {
    const firstTalents = await page.locator('.talent-row .talent-name').allInnerTexts()
    await people.nth(1).click()
    await page.waitForTimeout(300)
    const secondTalents = await page.locator('.talent-row .talent-name').allInnerTexts()
    console.log('  第一个人：', firstTalents.join(' / '))
    console.log('  第二个人：', secondTalents.join(' / '))
    if (!secondTalents.length) throw new Error('换人之后能力列表是空的')
    await shot(page, 'picker-second')
    await people.nth(0).click()
    await page.waitForTimeout(300)
  }

  await page.getByRole('button', { name: /就这么走进这本书/ }).click()
  await page.waitForSelector('.reader', { timeout: 25000 })
  await readToEnd(page)
  await shot(page, 'game-avatar')

  const rows = page.locator('.choice-row')
  const texts = await rows.allInnerTexts()
  console.log(`· 当前 ${texts.length} 个选项：`)
  for (const t of texts) console.log('   ', t.replace(/\s+/g, ' ').slice(0, 70))

  await page.locator('.choice-row').first().click()
  await page.waitForTimeout(2600)
  await readToEnd(page)
  await shot(page, 'game-after-turn')

  /* 存档列表里要认得出「这一局我是谁」 */
  await page.getByRole('button', { name: /存档/ }).first().click().catch(() => {})
  await page.waitForTimeout(700)
  await shot(page, 'saves')

  await browser.close()
  console.log(`\n✅ ${n} 张`)
} finally {
  await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ provider: before.provider, model: before.model, baseUrl: before.baseUrl }),
  }).catch(() => {})
}
