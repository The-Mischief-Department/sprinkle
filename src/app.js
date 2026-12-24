// HTTP API + static pages + MCP. The same app is served twice by server.js: once behind Cloudflare Access (desktop,
// phone, Claude) and once on the LAN for the kitchen screen; only the guard in front differs.
import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { buildMcpServer } from './mcp.js'
import { UserError } from './store.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const PUBLIC_DIR = path.join(here, '..', 'public')

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req, res))
  } catch (e) {
    if (e instanceof UserError) return res.status(400).json({ error: e.message })
    console.error(e)
    res.status(500).json({ error: 'server error' })
  }
}
const id = (req) => {
  const n = Number(req.params.id)
  if (!Number.isInteger(n) || n <= 0) throw new UserError('bad id')
  return n
}

export function createApp({ store, guard, home = '/index.html', mcp = true }) {
  const app = express()
  app.disable('x-powered-by')
  app.get('/healthz', async (_req, res) => {
    try { await store.q('select 1'); res.json({ ok: true }) } catch { res.status(503).json({ ok: false }) }
  })
  if (guard) app.use(guard)
  app.use(express.json({ limit: '1mb' }))
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })

  // ---- read ----
  app.get('/api/state', wrap(async () => ({
    rev: store.rev,
    locations: await store.listLocations(),
    spices: await store.listSpices(),
    grocery: await store.listGrocery({ include_done: true }),
    summary: await store.summary(),
  })))
  app.get('/api/spices', wrap((req) => store.listSpices({
    q: req.query.q, level: req.query.level, barcode: req.query.barcode,
    location_id: req.query.location_id === undefined ? undefined : (req.query.location_id === 'null' ? null : req.query.location_id),
  })))
  app.get('/api/scan/:barcode', wrap((req) => store.scan(req.params.barcode)))
  app.post('/api/check', wrap((req) => store.checkIngredients([].concat(req.body?.names || []).map(String).slice(0, 100))))

  // ---- spices ----
  app.post('/api/spices', wrap((req) => store.addSpice(req.body || {})))
  app.post('/api/spices/bulk', wrap((req) => {
    const list = req.body?.spices
    if (!Array.isArray(list) || !list.length) throw new UserError('send { spices: [...] }')
    if (list.length > 500) throw new UserError('at most 500 spices per import')
    return store.addSpices(list)
  }))
  app.patch('/api/spices/:id', wrap((req) => store.updateSpice(id(req), req.body || {})))
  app.delete('/api/spices/:id', wrap((req) => store.deleteSpice(id(req))))

  // ---- locations ----
  app.post('/api/locations', wrap((req) => store.addLocation(req.body || {})))
  app.patch('/api/locations/:id', wrap((req) => store.updateLocation(id(req), req.body || {})))
  app.delete('/api/locations/:id', wrap((req) => store.deleteLocation(id(req))))

  // ---- grocery ----
  app.post('/api/grocery', wrap((req) => store.addGrocery({ ...(req.body || {}), source: 'manual' })))
  app.post('/api/grocery/clear-bought', wrap(() => store.clearBought()))
  app.post('/api/grocery/:id/bought', wrap((req) => store.markBought(id(req), { bought: req.body?.bought !== false })))
  app.patch('/api/grocery/:id', wrap((req) => store.updateGrocery(id(req), req.body || {})))
  app.delete('/api/grocery/:id', wrap((req) => store.removeGrocery(id(req))))

  // ---- live updates (server-sent events) ----
  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    const send = ({ rev, what }) => res.write(`data: ${JSON.stringify({ rev, what })}\n\n`)
    send({ rev: store.rev, what: 'hello' })
    store.on('change', send)
    const ka = setInterval(() => res.write(': keepalive\n\n'), 25000)
    req.on('close', () => { clearInterval(ka); store.off('change', send) })
  })

  // ---- MCP (stateless streamable HTTP) ----
  if (mcp) {
    app.post('/mcp', async (req, res) => {
      const server = buildMcpServer(store)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => { transport.close(); server.close() })
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res, req.body)
      } catch (e) {
        console.error(e)
        if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'server error' }, id: null })
      }
    })
    const noGet = (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null })
    app.get('/mcp', noGet)
    app.delete('/mcp', noGet)
  }

  app.get('/', (_req, res) => res.redirect(home))
  app.use(express.static(PUBLIC_DIR, { index: false }))
  return app
}
