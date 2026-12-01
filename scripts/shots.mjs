import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const exe = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`
const out = '_screens'
mkdirSync(out, { recursive: true })

// 清空书架，保证从"空态"开始演示
const list = await fetch(`${base}/api/projects`).then((r) => r.json())
for (const p of list.projects) await fetch(`${base}/api/projects/${p.id}`, { method: 'DELETE' })

const browser = await chromium.launch({ executablePath: exe })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 }, deviceScaleFactor: 1 })
page.on('console', (msg) => {
  if (msg.type() === 'error') console.log('  [console.error]', msg.text().slice(0, 200))
})
page.on('pageerror', (err) => console.log('  [pageerror]', err.message.slice(0, 200)))

let n = 0
const shot = async (name) => {
  await page.waitForTimeout(600)
  n++
  const file = `${String(n).padStart(2, '0')}-${name}.png`
  await page.screenshot({ path: `${out}/${file}` })
  console.log(`📷 ${file}`)
}

await page.goto(base, { waitUntil: 'networkidle' })
await shot('library-empty')

await page.getByRole('button', { name: /模型设置/ }).first().click()
await shot('settings')
await page.keyboard.press('Escape')

// 用 API 建一本演示书，再刷新书架，拿到"有书"的状态
await page.evaluate(() => fetch('/api/projects/demo', { method: 'POST' }).then((r) => r.json()))
await page.reload({ waitUntil: 'networkidle' })
await page.locator('.project-card').first().waitFor({ timeout: 30000 })
await shot('library-project')

await page.locator('.project-card').first().click()
await page.waitForTimeout(150)
await page.screenshot({ path: `${out}/${String(++n).padStart(2, '0')}-compile-running.png` })
console.log(`📷 ${String(n).padStart(2, '0')}-compile-running.png`)

const playBtn = page.getByRole('button', { name: /开始游玩/ }).first()
await playBtn.waitFor({ timeout: 120000 })
await shot('compile-done')

await playBtn.click()
await page.locator('.choice-row').first().waitFor()
await shot('game-opening')

// 第一回合：点第一条分支（原典），看它怎么把书里的事件演出来
await page.locator('.choice-row').first().click()
await page.waitForTimeout(450)
await page.screenshot({ path: `${out}/${String(++n).padStart(2, '0')}-game-streaming.png` })
console.log(`📷 ${String(n).padStart(2, '0')}-game-streaming.png`)
await page.waitForTimeout(2600)
await shot('game-turn-done')

// 第二回合：挑一条原著没写过的岔路，现场长出一场戏
const freshRow = page.locator('.choice-row').filter({ has: page.locator('.kind.fresh') }).first()
const target = (await freshRow.count()) ? freshRow : page.locator('.choice-row').first()
await target.click()
await page.waitForTimeout(3200)
await shot('game-branch-fresh')

await page.mouse.wheel(0, 500)
await shot('game-scrolled')

await browser.close()
console.log('✅ 截图完成')
