// 给「真实小说 · 真实模型」那个工程拍几张，验证长书在界面上的阅读节奏（横向翻页版）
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

const cta = card.getByRole('button', { name: /继续游玩|开始游玩|查看进度/ }).first()
if (await cta.count()) await cta.click()
await page.locator('.reader-page').first().waitFor({ timeout: 30000 })
await shot('opening-page1')

// 往右翻两屏：长书一场近百段原文，一屏约 600 字
const next = page.locator('.reader-bar .pager', { hasText: '›' }).first()
for (let i = 0; i < 2; i++) {
  if (await next.isDisabled()) break
  await next.click()
  await page.waitForTimeout(420)
}
await shot('reading-page3')

// 一路翻到选项页
for (let i = 0; i < 40; i++) {
  if (await next.isDisabled()) break
  await next.click()
  await page.waitForTimeout(220)
}
await page.locator('.choice-page .choice-row').first().waitFor({ timeout: 15000 })
await shot('choices')

const before = (await page.locator('.turn-head').first().textContent()) ?? ''
await page.locator('.choice-page .choice-row').first().click()
await page.waitForFunction(
  (was) => {
    const el = document.querySelector('.turn-head')
    return el && el.textContent && el.textContent !== was
  },
  before,
  { timeout: 25000 },
)
await shot('after-choice')

await page.locator('.table-col.right .side-scroll').evaluate((el) => el.scrollTo({ top: 260, behavior: 'instant' }))
await shot('side-panel')

await browser.close()
