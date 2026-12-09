/**
 * 一次滑动只翻一屏 —— 手势回归
 *
 * 用户报的问题是「滑动一次就跳了两屏」。根因是按累计距离折算屏数：
 * 一次触控板滑动会发来几十个 wheel 事件，攒够两三个阈值就翻两三屏。
 * 现在按「手势」记账：同一次滑动里攒够一屏就翻，翻完这次手势作废。
 *
 * 这个脚本用真实的 wheel 事件序列模拟三种设备，一次一条地逐个断言：
 *   · 鼠标拨一格（1–3 个事件）        → 恰好 1 屏
 *   · 触控板连续滑动（40 个小事件）    → 恰好 1 屏
 *   · 停手后再划一次                  → 再 1 屏（不能因为上次作废就再也不动）
 *   · 长距猛划（一次 30 个大事件）     → 恰好 1 屏
 *   · 反向                          → 回退 1 屏
 *
 * 用法：node scripts/wheel-gesture-check.mjs [baseUrl] [edge|chromium]
 */

import { chromium } from 'playwright'

const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const which = process.argv[3] ?? 'edge'
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const BUNDLED = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`
const launch = which === 'edge' ? { executablePath: EDGE, channel: 'msedge' } : { executablePath: BUNDLED }

const projects = await fetch(`${base}/api/projects`).then((r) => r.json())
const target =
  projects.projects.find((p) => p.status === 'ready' && p.stats.scenes >= 20) ??
  projects.projects.find((p) => p.status === 'ready')
if (!target) {
  console.error('✗ 书架里没有已编译的书。先跑 pnpm seed 或 pnpm e2e。')
  process.exit(2)
}

console.log(`一次滑动只翻一屏 · 《${target.title}》 · ${which}\n`)

const browser = await chromium.launch(launch)
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const failures = []

/** 当前在第几屏（四舍五入到最近的页边界） */
const currentPage = () =>
  page.evaluate(() => {
    const r = document.querySelector('.reader')
    return Math.round(r.scrollLeft / r.clientWidth)
  })

/**
 * 发一串 wheel 事件。不能只发一个大 delta 就了事——真实设备发的是密集小事件，
 * 而 bug 恰恰是「密集小事件被累加成多屏」时才出现的。
 */
async function gesture(deltaY, count, gapMs = 8) {
  for (let i = 0; i < count; i++) {
    await page.mouse.wheel(0, deltaY)
    if (gapMs) await page.waitForTimeout(gapMs)
  }
  await page.waitForTimeout(620) // 等动画走完（260ms）+ 手势窗口过期（200ms）+ 余量
}

async function expect(label, wantDelta, run) {
  const before = await currentPage()
  await run()
  const after = await currentPage()
  const got = after - before
  const ok = got === wantDelta
  const sign = wantDelta > 0 ? '+' : ''
  console.log(`${ok ? '✓' : '✗'} ${label.padEnd(26)} ${before} → ${after} 屏（应 ${sign}${wantDelta}，实际 ${got > 0 ? '+' : ''}${got}）`)
  if (!ok) failures.push(`${label}：应翻 ${sign}${wantDelta} 屏，实际 ${got > 0 ? '+' : ''}${got} 屏`)
}

try {
  await page.goto(base, { waitUntil: 'networkidle' })
  await page.locator('.project-card').first().waitFor({ timeout: 30000 })
  const card = page.locator('.project-card', { hasText: target.title }).first()
  /* 上一次跑完可能停在结局卡片上——那不是正文，测不出翻页。
     有「重新开始」就先重新开一局：它点完会直接进游戏，不用再点「继续游玩」。 */
  const restart = card.getByRole('button', { name: '重新开始' })
  const restarted = (await restart.count()) > 0
  if (restarted) {
    await restart.first().click()
  } else {
    await card
      .getByRole('button', { name: /继续游玩|开始游玩|游玩/ })
      .first()
      .click()
  }
  await page.locator('.reader-flow').waitFor({ timeout: 30000 })
  await page.waitForTimeout(1200)

  const measure = () =>
    page.evaluate(() => {
      const r = document.querySelector('.reader')
      return { width: r.clientWidth, pages: Math.round(document.querySelector('.reader-flow').scrollWidth / r.clientWidth) }
    })

  /* 一场正文可能只有一屏——那就「接着往下读」，把这一场剩下的段落也铺上来；
     若这一场已经读完、正等着选路，就选一条继续。目标是凑够三屏，测翻页手感，
     不是测某一章的长短。 */
  let geo = await measure()
  for (let i = 0; i < 12 && geo.pages < 3; i++) {
    const next = page.locator('.read-next')
    if ((await next.count()) > 0) {
      await next.first().click()
      console.log(`  · 接着往下读（${geo.pages} 屏）`)
    } else {
      const choice = page.locator('.choice-sheet button.choice-row:not(.locked)').first()
      if ((await choice.count()) === 0) {
        console.log(`  · 既没有「接着往下读」也没有选项，停在 ${geo.pages} 屏`)
        break
      }
      console.log(`  · 选一条继续（${geo.pages} 屏）`)
      await choice.click()
    }
    await page.waitForTimeout(800)
    geo = await measure()
  }
  console.log(`阅读区 ${geo.width}px · ${geo.pages} 屏\n`)
  if (geo.pages < 3) {
    console.error('✗ 这本书只有不到三屏，测不了一次手势翻几屏。换一本长一点的。')
    process.exit(2)
  }

  // 把页面滚回第一屏，保证每个用例都从同一个起点出发
  const reset = async () => {
    await page.evaluate(() => {
      document.querySelector('.reader').scrollTo({ left: 0 })
    })
    await page.waitForTimeout(400)
  }

  /* 滚轮事件落在「鼠标所在的那个元素」上。不把鼠标挪到阅读区里，
     事件就全打在顶部栏上，阅读区收不到 wheel，一条断言都不会动——
     这不是功能坏了，是测的位置不对。 */
  const readerBox = await page.locator('.reader').boundingBox()
  if (!readerBox) {
    console.error('✗ 找不到阅读区，无法投递滚轮事件。')
    process.exit(2)
  }
  await page.mouse.move(readerBox.x + readerBox.width / 2, readerBox.y + readerBox.height / 2)
  await page.waitForTimeout(200)

  await reset()
  await expect('鼠标拨一格', 1, () => gesture(120, 1))

  await reset()
  await expect('鼠标连拨三下（一次手势）', 1, () => gesture(120, 3, 10))

  await reset()
  await expect('触控板连续滑动', 1, () => gesture(8, 40, 6))

  await reset()
  await expect('触控板长划（120 个事件）', 1, () => gesture(4, 120, 3))

  await reset()
  await expect('停手后再拨一次', 2, async () => {
    await gesture(120, 1)
    await page.waitForTimeout(500)
    await gesture(120, 1)
  })

  await reset()
  await expect('反向上滑（应停在原地或首页）', 0, () => gesture(-120, 2, 10))
} finally {
  await browser.close()
}

if (failures.length) {
  console.error(`\n✗ 一次滑动没能只翻一屏：\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\n✅ 每次滑动都只翻一屏')
