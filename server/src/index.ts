/**
 * 服务入口
 *
 * 生产形态：同一个端口既提供 /api，也提供 web/dist 里的静态站点。
 * 开发形态：vite dev server 代理 /api 到此端口（见 web/vite.config.ts）。
 */

import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { logger } from 'hono/logger'
import { api } from './api/app.ts'
import { WEB_DIST, exists } from './util/fsx.ts'

const app = new Hono()

app.use('*', logger())
app.route('/api', api)

// 静态站点（构建后才有意义）
const hasWeb = exists(`${WEB_DIST}/index.html`)
if (hasWeb) {
  app.use('/assets/*', serveStatic({ root: WEB_DIST }))
  app.use('/*', serveStatic({ root: WEB_DIST }))
  app.get('*', serveStatic({ root: WEB_DIST, path: 'index.html' }))
}

app.notFound((c) => {
  if (c.req.path.startsWith('/api')) return c.json({ error: `未知接口 ${c.req.path}` }, 404)
  if (!hasWeb) {
    return c.text('前端尚未构建。请在 web/ 下执行 pnpm build，或使用 pnpm dev 启动开发模式。', 503)
  }
  return c.text('Not Found', 404)
})

const port = Number(process.env['PORT'] ?? 5188)
const hostname = process.env['HOST'] ?? '127.0.0.1'

serve({ fetch: app.fetch, port, hostname }, (info) => {
  const url = `http://${hostname}:${info.port}`
  console.log(`\n  墨境 InkRealm  ${url}`)
  console.log(`  API            ${url}/api/health`)
  console.log(`  前端资源        ${hasWeb ? '已就绪' : '未构建（仅 API 可用）'}\n`)
})
