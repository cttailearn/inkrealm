/**
 * 给「新建作品」弹窗拍三张：空弹窗、导入中的进度胶囊、大文件暂存卡。
 *   node scripts/shots-import.mjs
 */
import { readFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const BASE = 'http://127.0.0.1:5188'
const OUT = 'D:\\AI\\game-novel\\_screens'
const NOVEL = 'C:\\Users\\cttai\\Documents\\测试-1.txt'
const CHROME = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`

mkdirSync(OUT, { recursive: true })

const raw = await readFile(NOVEL, 'utf8')
const head = /^\s*第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节]/
const lines = raw.replace(/\r\n/g, '\n').split('\n')
const cut = []
let n = 0
for (const line of lines) {
  if (head.test(line)) {
    n += 1
    if (n > 300) break
  }
  if (n > 0) cut.push(line)
}
const slice = cut.join('\n').trim()
console.log(`切片 ${(Buffer.byteLength(slice) / 1048576).toFixed(2)} MB`)

const browser = await chromium.launch({ executablePath: CHROME })
const page = await browser.newPage({ viewport: { width: 1480, height: 940 } })
await page.goto(BASE, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /新建|添加一本/ }).first().click()
await page.waitForSelector('textarea')

let i = 0
const shot = async (name) => {
  await page.waitForTimeout(700)
  i += 1
  const file = `${OUT}/import-${String(i).padStart(2, '0')}-${name}.png`
  await page.screenshot({ path: file })
  console.log(`📷 ${file.split('\\').pop()}`)
}

await shot('dialog')

// 造一个大文件丢进去，截「暂存卡」
await page.evaluate(async (payload) => {
  const dt = new TextEncoder().encode(payload)
  const file = new File([dt], '测试-1（前120章）.txt', { type: 'text/plain' })
  const input = document.querySelector('input[type="file"]')
  const data = new DataTransfer()
  data.items.add(file)
  input.files = data.files
  input.dispatchEvent(new Event('change', { bubbles: true }))
}, slice)

await page.waitForSelector('.staged-file', { timeout: 60_000 })
await shot('staged')

// 换成粘贴模式，截普通输入框
await page.getByRole('button', { name: '改用粘贴' }).click()
await page.waitForSelector('textarea')
await shot('paste')

await browser.close()
console.log('完成')
