import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

/**
 * 书架专项：1920 × 948 下看卡片的底栏会不会溢出、状态文字会不会被挤成竖排。
 * 书架里已经有用户自己的书，这里只读不删。
 */
const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const exe = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`
const out = '_screens'
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({ executablePath: exe })

for (const [tag, width, height] of [
  ['wide', 1912, 948],
  ['mid', 1366, 900],
  ['phone', 430, 860],
]) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
  await page.goto(base, { waitUntil: 'networkidle' })
  await page.locator('.project-card').first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(500)

  const report = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.project-card'))
    return cards.map((card) => {
      const r = card.getBoundingClientRect()
      const foot = card.querySelector('.card-foot')
      const status = card.querySelector('.foot-status-text')
      const actions = card.querySelector('.foot-actions')
      const cta = card.querySelector('.foot-cta')
      const ctaRect = cta?.getBoundingClientRect()
      const cardRect = card.getBoundingClientRect()
      return {
        title: card.querySelector('h3')?.textContent ?? '',
        cardW: Math.round(r.width),
        cardH: Math.round(r.height),
        statusW: status ? Math.round(status.getBoundingClientRect().width) : 0,
        statusH: status ? Math.round(status.getBoundingClientRect().height) : 0,
        actionsH: actions ? Math.round(actions.getBoundingClientRect().height) : 0,
        footBottom: foot ? Math.round(foot.getBoundingClientRect().bottom) : 0,
        cardBottom: Math.round(cardRect.bottom),
        ctaRight: ctaRect ? Math.round(ctaRect.right) : 0,
        cardRight: Math.round(cardRect.right),
        ctaClipped: ctaRect ? ctaRect.right > cardRect.right - 1 : false,
      }
    })
  })

  console.log(`\n—— ${tag} ${width}×${height} ——`)
  for (const c of report) {
    const bad = []
    if (c.statusH > 20) bad.push('状态竖排')
    if (c.ctaClipped) bad.push('主按钮被裁')
    if (c.footBottom > c.cardBottom) bad.push('底栏溢出')
    console.log(
      `${bad.length ? '✗' : '✓'} ${c.title.slice(0, 12).padEnd(14)} 卡 ${c.cardW}×${c.cardH} · 状态 ${c.statusW}×${c.statusH} · 按钮区高 ${c.actionsH} · CTA 右 ${c.ctaRight}/${c.cardRight}${bad.length ? ' ← ' + bad.join('、') : ''}`,
    )
  }

  await page.screenshot({ path: `${out}/shelf-${tag}.png` })
  await page.close()
}

await browser.close()
console.log('\n✅ 书架截图与几何检查完成')
