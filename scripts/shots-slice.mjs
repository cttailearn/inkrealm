import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

/**
 * 截图：长书「先编一段」这条路径。
 *
 * 演示小说只有 5 章，走不到选章面板；这里拿真实长篇的前 60 章建一本，
 * 拍「这次编到第几章」、编完之后的「续编后续章节」，以及续编面板里的范围。
 */
const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const exe = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`
const out = '_screens'
mkdirSync(out, { recursive: true })

const post = (url, body) =>
  fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/* 编译要快：临时切本地引擎，拍完还原 */
const before = (await fetch(`${base}/api/settings`).then((r) => r.json())).settings
await post('/api/settings', { provider: 'inkrealm-local', model: 'inkrealm-storyteller', baseUrl: '', temperature: 0.85 })
const restore = async () => {
  await post('/api/settings', {
    provider: before.provider,
    model: before.model,
    baseUrl: before.baseUrl,
    temperature: before.temperature,
  })
}

/* 清掉本脚本自己建的工程 */
const TITLE = '长书·先编一段'
for (const p of (await fetch(`${base}/api/projects`).then((r) => r.json())).projects) {
  if (p.title === TITLE) await fetch(`${base}/api/projects/${p.id}`, { method: 'DELETE' })
}

const novelPath = process.argv[3] ?? process.env.NOVEL ?? ''
const raw = novelPath
  ? await readFile(novelPath, 'utf8')
  : /* 没有长篇素材时，用演示小说拼出够多章，保证选章页有东西可列 */
    await (async () => {
      const demo = await readFile(new URL('../server/assets/demo-novel.md', import.meta.url), 'utf8')
      const body = demo.replace(/^\s*#.*$/gm, '').trim()
      const parts = []
      let n = 0
      while (parts.join('\n').length < 260_000) {
        n += 1
        parts.push(`第${n}章 第${n}回\n\n${body}`)
      }
      return parts.join('\n\n')
    })()
const heads = [...raw.matchAll(/^[ \t　]*(第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节]\S*.*)$/gm)]
const cut = heads[Math.min(heads.length, 60) - 1]
const text = cut ? raw.slice(0, cut.index) : raw.slice(0, 300_000)

const { project } = await fetch(`${base}/api/projects/raw?title=${encodeURIComponent(TITLE)}&author=${encodeURIComponent('截图')}`, {
  method: 'POST',
  headers: { 'content-type': 'text/plain; charset=utf-8' },
  body: text,
}).then((r) => r.json())
console.log(`工程：${project.id} · ${project.stats.sourceChars} 字`)

const browser = await chromium.launch({ executablePath: exe })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 }, deviceScaleFactor: 1 })
page.on('console', (m) => {
  if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 160))
})

let n = 0
const shot = async (name) => {
  await page.waitForTimeout(650)
  n += 1
  const file = `slice-${String(n).padStart(2, '0')}-${name}.png`
  await page.screenshot({ path: `${out}/${file}` })
  console.log(`📷 ${file}`)
}

try {
  await page.goto(base, { waitUntil: 'networkidle' })
  await page.locator('.project-card').first().waitFor({ timeout: 30000 })

  /* 点这一本的 CTA 进编译页：长书会先问「这次编到第几章」 */
  const card = page.locator('.project-card', { hasText: '长书·先编一段' }).first()
  await card.getByRole('button', { name: /编译这本书|重新编译|继续编译/ }).first().click()
  await page.locator('.slice-card').waitFor({ timeout: 20000 })
  await shot('picker')

  /* 选「前 12 章」，看按钮文案跟着变 */
  await page.locator('.slice-preset', { hasText: '前 12 章' }).first().click()
  await shot('picker-chosen')

  await page.getByRole('button', { name: /^编译第 1–12 章$/ }).click()
  await page.locator('.progress-track').waitFor({ timeout: 20000 })
  await shot('compiling')

  await page.getByRole('button', { name: /开始游玩|续编后续章节/ }).first().waitFor({ timeout: 600000 })
  await shot('done-partial')

  /* 回书架看一眼：这本书的卡片上应该写着「还有 N 章未编」并带着「续编」按钮 */
  await page.getByRole('button', { name: /返回书架/ }).first().click()
  await page.locator('.project-card').first().waitFor({ timeout: 20000 })
  await page.locator('.project-card', { hasText: '长书·先编一段' }).first().waitFor({ timeout: 20000 })
  await shot('library-partial')

  /* 点「续编后续章节」：回到选章面板，范围从第 13 章起 */
  await page
    .locator('.project-card', { hasText: '长书·先编一段' })
    .first()
    .getByRole('button', { name: /续编/ })
    .first()
    .click()
  await page.locator('.slice-card').waitFor({ timeout: 20000 })
  await shot('extend-picker')
} finally {
  await browser.close()
  await fetch(`${base}/api/projects/${project.id}`, { method: 'DELETE' }).catch(() => {})
  await restore()
}
