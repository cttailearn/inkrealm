#!/usr/bin/env node
/**
 * 一键开发环境：后端（Node 原生跑 TS，带 --watch）+ 前端（Vite HMR）。
 * 前端跑在 5175，通过 /api 代理到后端 5188。
 */
import { spawn } from 'node:child_process'

const isWin = process.platform === 'win32'
const children = []

function run(name, command, args, color) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    shell: isWin,
    env: { ...process.env, FORCE_COLOR: '1' },
  })
  children.push(child)
  child.on('exit', (code) => {
    if (code && code !== 0) {
      console.error(`\n[${name}] 退出，代码 ${code}`)
      shutdown(code)
    }
  })
  console.log(`[${name}] 已启动${color ? '' : ''}`)
  return child
}

let closing = false
function shutdown(code = 0) {
  if (closing) return
  closing = true
  for (const child of children) {
    try {
      if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
      else child.kill('SIGTERM')
    } catch {
      /* 尽力而为 */
    }
  }
  setTimeout(() => process.exit(code), 300)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

console.log('\n  墨境 InkRealm · 开发模式\n')

run('server', process.execPath, ['--watch', '--experimental-strip-types', 'server/src/index.ts'])
run('web', 'pnpm', ['--filter', '@inkrealm/web', 'dev'])

console.log('\n  前端  http://127.0.0.1:5175')
console.log('  接口  http://127.0.0.1:5188/api/health\n')
