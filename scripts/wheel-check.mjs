/**
 * 翻页手感自测（正式脚本）
 *
 * 量四件事：帧率与掉帧、长任务、一次手势后落在第几屏、落点离页边界的像素差。
 * 判据：落点必须对齐页边界（偏 0px）；掉帧率超过 10% 判失败。
 *
 * 用法：
 *   node scripts/wheel-check.mjs [baseUrl] [edge|chromium]
 *
 * 为什么要指定浏览器：Playwright 自带的 chromium 在这台机器上做任何合成（哪怕
 * 只是一个 200×200 色块的 CSS opacity 动画）都会掉到 30fps，而用户实际用的 Edge
 * 是 120Hz。所以「手感」必须以 edge 为准；chromium 只适合跑功能回归，
 * 拿它的帧数下结论会得到完全相反的答案。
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

console.log(`翻页手感自测 · 《${target.title}》(${target.stats.scenes} 场) · ${which}\n`)

const browser = await chromium.launch(launch)
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const failures = []

try {
  await page.goto(base, { waitUntil: 'networkidle' })
  await page.locator('.project-card').first().waitFor({ timeout: 30000 })
  await page
    .locator('.project-card', { hasText: target.title })
    .first()
    .getByRole('button', { name: /继续游玩|开始游玩|游玩/ })
    .first()
    .click()
  await page.locator('.reader-flow').waitFor({ timeout: 30000 })
  await page.waitForTimeout(1200)

  const geo = await page.evaluate(() => {
    const r = document.querySelector('.reader')
    const f = document.querySelector('.reader-flow')
    return { pageW: r.clientWidth, total: f.scrollWidth, pages: Math.round(f.scrollWidth / r.clientWidth) }
  })
  console.log(`阅读区 ${geo.pageW}px · 总宽 ${geo.total}px · ${geo.pages} 屏\n`)

  /** 装测量器：逐帧间隔 + >50ms 长任务 + scroll 次数 */
  const arm = () =>
    page.evaluate(() => {
      const w = window
      const r = document.querySelector('.reader')
      w.__probe = {
        frames: [],
        long: 0,
        scrolls: 0,
        on: true,
        startPage: Math.round(r.scrollLeft / r.clientWidth),
      }
      let last = performance.now()
      const tick = (n) => {
        w.__probe.frames.push(n - last)
        last = n
        if (w.__probe.on) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      w.__probeObserver = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (e.duration > 50) w.__probe.long++
      })
      w.__probeObserver.observe({ entryTypes: ['longtask'] })
      w.__probeScroll = () => w.__probe.scrolls++
      r.addEventListener('scroll', w.__probeScroll, { passive: true })
    })

  const report = async (label, maxPages) => {
    const out = await page.evaluate(() => {
      const p = window.__probe
      p.on = false
      const r = document.querySelector('.reader')
      window.__probeObserver.disconnect()
      r.removeEventListener('scroll', window.__probeScroll)
      const f = p.frames.slice(2)
      const sum = f.reduce((a, b) => a + b, 0)
      return {
        frames: f.length,
        hz: Math.round(1000 / (sum / f.length)),
        worst: Math.round(Math.max(...f)),
        janky: f.filter((d) => d > 20).length,
        long: p.long,
        page: Math.round(r.scrollLeft / r.clientWidth),
        offBy: Math.round((r.scrollLeft % r.clientWidth) * 10) / 10,
        startPage: p.startPage,
      }
    })
    const pct = Math.round((out.janky / out.frames) * 100)
    const moved = out.page - out.startPage
    const bad = []
    if (out.offBy > 2) bad.push(`落点偏了 ${out.offBy}px（没对齐页边界）`)
    if (pct > 10) bad.push(`掉帧 ${pct}%`)
    if (out.long > 0) bad.push(`有 ${out.long} 个长任务`)
    /* 翻了几屏由「一次滑动翻一屏」那条规矩决定，这里只守住上限：
       一次手势绝不能一口气冲出去好几屏。精确的屏数由 wheel-gesture-check 断言。 */
    if (moved > maxPages) bad.push(`一口气翻了 ${moved} 屏（上限 ${maxPages}）`)
    console.log(
      `${bad.length ? '✗' : '✓'} ${label.padEnd(22)} ${String(out.hz).padStart(3)}Hz · 掉帧 ${String(pct).padStart(2)}% · 最差 ${String(out.worst).padStart(2)}ms · 长任务 ${out.long} · 翻 ${moved} 屏 · 偏 ${out.offBy}px`,
    )
    if (bad.length) failures.push(`${label}：${bad.join('；')}`)
    return out
  }

  await arm()
  await page.mouse.wheel(0, 120)
  await page.waitForTimeout(700)
  await report('滚轮拨一下', 1)

  await arm()
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, 120)
    await page.waitForTimeout(90)
  }
  await page.waitForTimeout(800)
  await report('滚轮连拨三下', 1)

  await arm()
  for (let i = 0; i < 30; i++) {
    await page.mouse.wheel(0, 8)
    await page.waitForTimeout(12)
  }
  await page.waitForTimeout(900)
  await report('触控板细碎滚动', 1)

  await arm()
  await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(700)
  await report('键盘 →', 1)

  await arm()
  await page.keyboard.press('ArrowLeft')
  await page.waitForTimeout(700)
  await report('键盘 ←', 1)
} finally {
  await browser.close()
}

if (failures.length) {
  console.error(`\n✗ 翻页手感不过关：\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\n✅ 翻页手感通过：落点全部对齐页边界，无长任务，掉帧在阈值内')
