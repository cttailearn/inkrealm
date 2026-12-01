// 给「真实小说 · 真实模型」那个工程拍几张，验证长书在界面上的阅读节奏
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.argv[2] ?? 'http://127.0.0.1:5188'
const exe = join(process.env.LOCALAPPDATA, 'ms-playwright', 'chromium-1234', 'chrome-win64', 'chrome.exe')
const out = join(process.cwd(), '_screens')
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({ executablePath: exe })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 } })
let n = 0
const shot = async (name) => {
  n += 1
  const file = join(out, `${String(n).padStart(2, '0')}-live-${name}.png`)
  await page.waitForTimeout(500)
  await page.screenshot({ path: file })
  console.log('shot', file)
}

await page.goto(BASE, { waitUntil: 'networkidle' })
const card = page.locator('.project-card', { hasText: '舔狗金' }).first()
await card.waitFor({ timeout: 30000 })
await shot('library')

await card.click()
// 书架卡片与卡片里的按钮走同一个 onOpen，但卡片会先进编译页；直接点 CTA 更贴近玩家路径
const cta = card.getByRole('button', { name: /继续游玩|开始游玩|查看进度/ }).first()
if (await cta.count()) await cta.click()
await page.waitForTimeout(300)

await page.locator('.read-on, .choice-row').first().waitFor({ timeout: 30000 })
await shot('opening-page1')

// 翻两屏，看一次读多少字
for (let i = 0; i < 2; i++) {
  const more = page.locator('.read-on').first()
  if (await more.count()) await more.click()
  await page.waitForTimeout(120)
}
await shot('reading-page3')

// 一路读完，读到底出现选项
for (let i = 0; i < 20; i++) {
  const more = page.locator('.read-on').first()
  if (!(await more.count())) break
  await more.click()
  await page.waitForTimeout(60)
}
await page.locator('.choice-row').first().waitFor({ timeout: 15000 })
await shot('choices')

await page.locator('.choice-row').first().click()
await page.locator('.turn-block').nth(1).waitFor({ timeout: 20000 })
await shot('after-choice')

await page.locator('.story').evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
await shot('scrolled-top')

await browser.close()
