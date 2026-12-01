import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

/**
 * 截图：把「建书 → 编译 → 点选项读原文」这条主路径拍下来。
 *
 * 玩法层已经不需要模型了，所以这里也不等流式输出：
 * 点一个选项就是一次 JSON 请求，正文立刻整段换上。
 */
const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const exe = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`
const out = '_screens'
mkdirSync(out, { recursive: true })

// 清空书架，保证从「空态」开始演示
const list = await fetch(`${base}/api/projects`).then((r) => r.json())
for (const p of list.projects) await fetch(`${base}/api/projects/${p.id}`, { method: 'DELETE' })

const browser = await chromium.launch({ executablePath: exe })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 }, deviceScaleFactor: 1 })
page.on('console', (msg) => {
  if (msg.type() === 'error') console.log('  [console.error]', msg.text().slice(0, 200))
})
page.on('pageerror', (err) => console.log('  [pageerror]', err.message.slice(0, 200)))

/** 一场原文分几屏读，读完才给选项——所以每次选之前先把这一场翻完。 */
const readAll = async () => {
  for (let i = 0; i < 40; i++) {
    const more = page.locator('.read-on')
    if (!(await more.count())) break
    await more.click()
    await page.waitForTimeout(40)
  }
  await page.locator('.choice-row').first().waitFor({ timeout: 15000 })
}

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

// 用 API 建一本演示书，再刷新书架，拿到「有书」的状态
await page.evaluate(() => fetch('/api/projects/demo', { method: 'POST' }).then((r) => r.json()))
await page.reload({ waitUntil: 'networkidle' })
await page.locator('.project-card').first().waitFor({ timeout: 30000 })
await shot('library-project')

await page.locator('.project-card').first().click()
await page.waitForTimeout(140)
await page.screenshot({ path: `${out}/${String(++n).padStart(2, '0')}-compile-running.png` })
console.log(`📷 ${String(n).padStart(2, '0')}-compile-running.png`)

const playBtn = page.getByRole('button', { name: /开始游玩/ }).first()
await playBtn.waitFor({ timeout: 120000 })
await shot('compile-done')

await playBtn.click()
await page.locator('.read-on').first().waitFor({ timeout: 20000 })
await shot('game-opening')

// 继续读：一场原文分几屏，读完才给选项
await page.locator('.read-on').first().click()
await shot('game-reading')

await readAll()
await shot('game-choices')

// 第一回合：点第一条（通常是「循着原典」），正文整段换成小说原文
await page.locator('.choice-row').first().click()
await page.locator('.turn-block').nth(1).waitFor({ timeout: 20000 })
await shot('game-turn-done')

// 第二回合：换一条岔路，看选项标签与检定徽标
await readAll()
const rows = page.locator('.choice-row')
const side = rows.filter({ has: page.locator('.kind.side') }).first()
const target = (await side.count()) ? side : rows.first()
await target.click()
await page.locator('.turn-block').nth(2).waitFor({ timeout: 20000 })
await shot('game-second-turn')

// 右栏：原文出处与这一局
await page.locator('.story').evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }))
await shot('game-side-panel')

await browser.close()
console.log('✅ 截图完成')
