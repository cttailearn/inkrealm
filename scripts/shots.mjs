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

// 清掉截图脚本自己建的那几本（按标题判断），别把用户手里真实编译过的书删了
const list = await fetch(`${base}/api/projects`).then((r) => r.json())
const OUR_TITLES = new Set(['烛龙引', 'demo'])
for (const p of list.projects) {
  if (!OUR_TITLES.has(p.title)) continue
  await fetch(`${base}/api/projects/${p.id}`, { method: 'DELETE' })
}

// 截图要稳定又快：编译临时切回本地引擎，拍完再把原来的模型设置换回来
const post = (url, body) =>
  fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const before = (await fetch(`${base}/api/settings`).then((r) => r.json())).settings
const restore = async () => {
  await post('/api/settings', {
    provider: before.provider,
    model: before.model,
    baseUrl: before.baseUrl,
    temperature: before.temperature,
  })
}
await post('/api/settings', { provider: 'inkrealm-local', model: 'inkrealm-storyteller', baseUrl: '', temperature: 0.85 })

const browser = await chromium.launch({ executablePath: exe })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 }, deviceScaleFactor: 1 })
page.on('console', (msg) => {
  if (msg.type() === 'error') console.log('  [console.error]', msg.text().slice(0, 200))
})
page.on('pageerror', (err) => console.log('  [pageerror]', err.message.slice(0, 200)))

/**
 * 一场原文分几屏读，读完才给选项——所以每次选之前先把这一场翻完（左右翻屏）。
 * 注意：选项页虽然还在右边界之外，DOM 里已经存在了，所以不能用「有没有 .choice-row」判断，
 * 要看「下一屏」按钮是不是已经到头。
 */
const readAll = async () => {
  const next = page.locator('.reader-bar .pager[aria-label="下一屏"]')
  for (let i = 0; i < 120; i++) {
    if (await next.isDisabled().catch(() => true)) break
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(80)
  }
  await page.waitForTimeout(200)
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
const shelfEmpty = (await page.locator('.project-card').count()) === 0
await shot(shelfEmpty ? 'library-empty' : 'library')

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
await page.locator('.reader-flow').first().waitFor({ timeout: 20000 })
await shot('game-opening')

// 继续读：右滑（←/→ 或滚轮）翻到下一屏
await page.keyboard.press('ArrowRight')
await page.waitForTimeout(500)
await shot('game-reading')

await readAll()
await shot('game-choices')

// 第一回合：点第一条（通常是「循着原典」），正文整段换成小说原文
await page.locator('.choice-row').first().click()
await page.locator('.choice-col .choice-row').first().waitFor({ timeout: 20000 })
await page.waitForTimeout(400)
await shot('game-turn-done')

// 第二回合：换一条岔路，看选项标签与检定徽标
await readAll()
const rows = page.locator('.choice-row')
const side = rows.filter({ has: page.locator('.kind.side') }).first()
const target = (await side.count()) ? side : rows.first()
await target.click()
await page.locator('.choice-col .choice-row').first().waitFor({ timeout: 20000 })
await page.waitForTimeout(400)
await shot('game-second-turn')

// 右栏：原文出处与这一局
await page.locator('.table-col.right .side-scroll').evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }))
await shot('game-side-panel')

// 编辑器：编译完还能改选项、还能让「分支设计师」补几条
await page.getByRole('button', { name: /编辑这一本的选项/ }).first().click()
await page.locator('.editor-grid').first().waitFor({ timeout: 20000 })
await shot('editor')

await page.locator('.editor-scene').nth(3).click()
await page.getByPlaceholder(/想补什么路/).fill('想让主角先去问摆渡人，再决定要不要上船')
await page.getByRole('button', { name: /^补几条$/ }).click()
await page.locator('.flashline').first().waitFor({ timeout: 30000 })
await page.locator('.flashline').first().scrollIntoViewIfNeeded()
await shot('editor-suggest')

await browser.close()
await restore()
console.log('✅ 截图完成')
