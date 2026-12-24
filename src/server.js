// Entrypoint. Main port (default 8080): Cloudflare-Access-protected app for desktop, phone and Claude (MCP).
// Kiosk port (default 8081, only when KIOSK_KEY is set): the kitchen screen on the home network, no MCP.
import { accessMiddleware, accessVerifier, kioskMiddleware } from './access.js'
import { createApp } from './app.js'
import { openFoodFacts } from './lookup.js'
import { Store } from './store.js'

const env = process.env
const prod = env.NODE_ENV === 'production'
const verify = accessVerifier({
  teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
  audiences: (env.CF_ACCESS_AUD || '').split(',').map((s) => s.trim()).filter(Boolean),
})
if (prod && !verify) {
  console.error('Refusing to start in production without CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD (Cloudflare Access verification).')
  process.exit(1)
}
if (!env.DATABASE_URL) {
  console.error('DATABASE_URL is required')
  process.exit(1)
}
if (env.KIOSK_KEY && env.KIOSK_KEY.length < 24) {
  console.error('KIOSK_KEY must be at least 24 characters')
  process.exit(1)
}

const store = await new Store({
  connectionString: env.DATABASE_URL,
  lookup: env.BARCODE_LOOKUP === 'off' ? null : (code) => openFoodFacts(code),
}).init()

const servers = []
const main = createApp({ store, guard: accessMiddleware(verify) })
const port = Number(env.PORT || 8080)
servers.push(main.listen(port, () => console.log(`spice-rack on :${port} (access verification ${verify ? 'ON' : 'OFF (dev)'})`)))

if (env.KIOSK_KEY) {
  const kiosk = createApp({ store, guard: kioskMiddleware(env.KIOSK_KEY), home: '/kitchen.html', mcp: false })
  const kport = Number(env.KIOSK_PORT || 8081)
  servers.push(kiosk.listen(kport, () => console.log(`kitchen screen on :${kport}`)))
}

const bye = () => {
  let open = servers.length
  for (const s of servers) {
    s.closeAllConnections?.()
    s.close(() => { if (--open === 0) store.close().finally(() => process.exit(0)) })
  }
  setTimeout(() => process.exit(0), 5000).unref()
}
process.on('SIGTERM', bye)
process.on('SIGINT', bye)
