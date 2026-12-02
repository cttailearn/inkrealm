/**
 * 大文件导入压测：用真实的长篇 txt 走一遍「读文件 → 数字数 → 上传 → 落盘」，
 * 看每一步花多少毫秒、页面会不会卡住。
 *
 *   NOVEL=<小说路径> node scripts/import-check.mjs [小说路径] [切多少章]
 *
 * 不传路径时用 server/assets/demo-novel.md 反复拼出百万字级的长文，
 * 这样任何机器上都能直接跑，不依赖某个人硬盘里的私藏 txt。
 */
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'

const CHAPTERS = Number(process.argv[3] ?? 400)
const BASE = process.env.BASE ?? 'http://127.0.0.1:5188'
const CHROME =
  process.env.CHROME ??
  `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`

const ok = (msg) => console.log(`✅ ${msg}`)
const info = (msg) => console.log(`   ${msg}`)
const ms = (n) => `${Math.round(n)}ms`
const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`

/** 找不到用户给的长篇时，用演示小说拼出一份同量级的长文，让脚本在哪都能跑。 */
async function synthNovel() {
  const demo = await readFile(new URL('../server/assets/demo-novel.md', import.meta.url), 'utf8')
  const body = demo.replace(/^\s*#.*$/gm, '').trim()
  const parts = []
  let n = 0
  while (parts.join('\n').length < 2_000_000) {
    n += 1
    parts.push(`第${n}章 第${n}回\n\n${body}`)
  }
  return parts.join('\n\n')
}

/** 按「第 N 章」切出前 N 章 */
function cutChapters(raw, want) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const head = /^\s*第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节]/
  const out = []
  let count = 0
  for (const line of lines) {
    if (head.test(line)) {
      count += 1
      if (count > want) break
    }
    if (count === 0) continue
    out.push(line)
  }
  return out.join('\n').trim()
}

const asked = process.argv[2] ?? process.env.NOVEL ?? ''
const whole = asked ? (existsSync(asked) ? await readFile(asked, 'utf8') : null) : await synthNovel()
if (!whole) {
  console.error(`找不到小说：${asked}\n可以传一个 txt 路径，或者不传参数让我用演示小说拼一份长文。`)
  process.exit(2)
}
const text = cutChapters(whole, CHAPTERS)
const bytes = Buffer.byteLength(text, 'utf8')
const cjkOnly = (text.match(/[\u4e00-\u9fa5]/g) ?? []).length
info(`原文：${asked || '（演示小说拼接）'}`)
info(`切片：前 ${CHAPTERS} 章 · ${mb(bytes)} · ${text.length.toLocaleString()} 字符 · ${cjkOnly.toLocaleString()} 汉字`)

// ── 1. 后端直收原文（原始 body，不转义） ──────────────────────────────
const t0 = Date.now()
const rawRes = await fetch(
  `${BASE}/api/projects/raw?title=${encodeURIComponent('压测·原文直传')}&author=${encodeURIComponent('测试')}`,
  { method: 'POST', headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text },
)
const rawBody = await rawRes.json()
const rawMs = Date.now() - t0
if (!rawRes.ok) {
  console.error(`原始直传失败 ${rawRes.status}`, rawBody)
  process.exit(1)
}
ok(`原文直传 ${ms(rawMs)} · 状态 ${rawBody.project.status} · 记 ${rawBody.project.stats.sourceChars.toLocaleString()} 字`)
const createdId = rawBody.project.id
await fetch(`${BASE}/api/projects/${createdId}`, { method: 'DELETE' })

// ── 2. 浏览器里导入同一个文件，看主线程卡多久 ──────────────────────────
const browser = await chromium.launch({ executablePath: CHROME })
const page = await browser.newPage({ viewport: { width: 1512, height: 950 } })
await page.goto(BASE, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /新建|添加一本/ }).first().click()
await page.waitForSelector('textarea')

// 数「主线程最长一次阻塞」：用 PerformanceObserver 记 longtask
await page.evaluate(() => {
  window.__long = []
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__long.push(Math.round(e.duration))
    }).observe({ entryTypes: ['longtask'] })
  } catch {
    /* 老浏览器没有 longtask */
  }
})

// 造一个 File 丢给 input，走真实的 readFileWithProgress 路径
const b0 = Date.now()
const stats = await page.evaluate(async (payload) => {
  const dt = new TextEncoder().encode(payload)
  const file = new File([dt], '压测-切片.txt', { type: 'text/plain' })
  const input = document.querySelector('input[type="file"]')
  const t = performance.now()
  const data = new DataTransfer()
  data.items.add(file)
  input.files = data.files
  input.dispatchEvent(new Event('change', { bubbles: true }))

  // 大文件不会再铺进 textarea，而是换成一张「已暂存」的卡片
  const area = document.querySelector('textarea')
  const deadline = performance.now() + 60_000
  while (performance.now() < deadline) {
    if (document.querySelector('.staged-file')) break
    await new Promise((r) => setTimeout(r, 30))
  }
  const readMs = performance.now() - t

  // 等字数标出来
  let label = ''
  const labelDeadline = performance.now() + 30_000
  while (performance.now() < labelDeadline) {
    const node = [...document.querySelectorAll('.dialog, .modal, form')]
      .map((n) => n.textContent ?? '')
      .find((s) => s.includes('已识别'))
    label = node ?? ''
    if (/已识别\s*[\d,]{4,}/.test(label)) break
    await new Promise((r) => setTimeout(r, 60))
  }
  return {
    readMs,
    staged: document.querySelector('.staged-file')?.textContent?.slice(0, 40) ?? '',
    areaChars: area?.value.length ?? 0,
    label: label.match(/已识别\s*([\d,]+)\s*字/)?.[1] ?? '',
  }
}, text)
const bMs = Date.now() - b0
const longest = await page.evaluate(() => Math.max(0, ...(window.__long ?? [])))
ok(`浏览器导入 ${ms(stats.readMs)} · 正文进输入框 ${stats.areaChars.toLocaleString()} 字符 · 界面显示「已识别 ${stats.label} 字」`)
info(`暂存卡：${stats.staged.replace(/\s+/g, ' ').trim()}`)
info(`主线程最长一次阻塞 ${ms(longest)}（>50ms 就会感觉卡顿）`)

// ── 3. 点「创建并编译」，确认大文件走 raw 直传 ─────────────────────────
const posts = []
page.on('request', (req) => {
  if (req.method() === 'POST' && /\/api\/projects/.test(req.url())) posts.push(req.url())
})
const c0 = Date.now()
await page.getByRole('button', { name: /创建并编译/ }).click()
await page.waitForFunction(
  () => /编译|compil/.test(document.body.innerText) || !!document.querySelector('.compile-head, .steps'),
  { timeout: 120_000 },
)
ok(`点「创建并编译」${ms(Date.now() - c0)} 后进入编译页 · 上传走 ${posts.some((u) => u.includes('/raw')) ? '原文直传' : 'JSON'}（${posts.length} 次请求）`)

// 清掉压测工程
const list = await (await fetch(`${BASE}/api/projects`)).json()
for (const p of list.projects ?? []) {
  if (p.id !== undefined && /压测/.test(p.title)) await fetch(`${BASE}/api/projects/${p.id}`, { method: 'DELETE' })
}

await browser.close()
console.log('\n压测完成。')
