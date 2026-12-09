/**
 * 一把过：类型检查 → 单元测试 → 真实工程通关 → 随机乱按 → 全部验收脚本。
 *
 * 用法：
 *   node scripts/verify-all.mjs                  # 全套
 *   node scripts/verify-all.mjs --skip-tests     # 只跑需要服务的部分
 *   node scripts/verify-all.mjs --project <id>   # 换一本用来通关验收
 *
 * 前提：服务已经在 5188 上跑着（node --experimental-strip-types server/src/index.ts）。
 */
import { spawn } from 'node:child_process'

const argv = process.argv.slice(2)
const skipTests = argv.includes('--skip-tests')
const pid = getFlag('--project') ?? 'proj_mxd0qkq11t8su4'
const base = getFlag('--base') ?? 'http://127.0.0.1:5188'

function getFlag(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

const results = []

function run(label, command, args, { allowFail = false } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    /* Windows 上 pnpm 是 .cmd，得走 shell 才找得到；node 不必——直接调，
       免得 Node 因为「shell:true 拼参数」报 DEP0190。 */
    const useShell = process.platform === 'win32' && command !== 'node'
    const child = spawn(command, args, {
      cwd: process.cwd(),
      shell: useShell,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d.toString()))
    child.stderr.on('data', (d) => (out += d.toString()))
    child.on('close', (code) => {
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      const ok = code === 0
      results.push({ label, ok, secs, out })
      const mark = ok ? '✓' : allowFail ? '·' : '✗'
      console.log(`${mark} ${label}  ${secs}s`)
      if (!ok && !allowFail) {
        const tail = out.trim().split('\n').slice(-12).join('\n')
        console.log(
          tail
            .split('\n')
            .map((l) => '    ' + l)
            .join('\n'),
        )
      }
      resolve(ok)
    })
  })
}

async function main() {
  console.log(`工程 ${pid} · 服务 ${base}\n`)

  /* 服务得先活着，不然下面全是假的失败 */
  try {
    const res = await fetch(`${base}/api/health`)
    if (!res.ok) throw new Error(String(res.status))
  } catch {
    console.error(`✗ ${base} 上没有服务在跑——先起服务再跑这一套`)
    process.exit(1)
  }

  if (!skipTests) {
    await run('类型检查', 'pnpm', ['typecheck'])
    await run('单元测试', 'pnpm', ['test'])
  }

  await run('真实工程通关', 'node', ['scripts/playthrough.mjs', pid, '600'])
  await run('随机乱按 20 局', 'node', ['scripts/fuzz-check.mjs', pid, '20'])

  const checks = [
    'smoke',
    'read-check',
    'wheel-check',
    'wheel-gesture-check',
    'storage-check',
    'extend-check',
    'avatar-check',
    'editor-check',
    'shelf-check',
    'import-check',
    'compile-status',
    'avatar-e2e',
  ]
  for (const s of checks) await run(`验收 ${s}`, 'node', [`scripts/${s}.mjs`])

  const failed = results.filter((r) => !r.ok)
  console.log('\n── 结果 ──')
  console.log(`通过 ${results.length - failed.length}/${results.length}`)
  if (failed.length) {
    console.log('没过：')
    for (const f of failed) console.log(`  · ${f.label}`)
    process.exit(1)
  }
  console.log('✅ 全套通过')
}

main()
