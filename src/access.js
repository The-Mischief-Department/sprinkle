// Who may talk to the app.
// - Main port (behind the Cloudflare tunnel): every request must carry a valid Cloudflare Access JWT. The pod is only
//   reachable through the tunnel, but any in-cluster client could spoof headers, so the signed assertion is checked.
// - Kiosk port (LAN NodePort, for the kitchen screen): a long random key, given once as ?key=... and then kept in a cookie.
import crypto from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'

export function accessVerifier({ teamDomain, audiences }) {
  if (!teamDomain || !audiences?.length) return null
  const jwks = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`))
  return async (token) => (await jwtVerify(token, jwks, { issuer: `https://${teamDomain}`, audience: audiences })).payload
}

export const accessMiddleware = (verify) => async (req, res, next) => {
  if (req.path === '/healthz') return next()
  if (!verify) return next() // local development only; server.js refuses to start without it in production
  const token = req.get('cf-access-jwt-assertion')
  if (!token) return res.status(401).json({ error: 'Cloudflare Access assertion missing' })
  try {
    req.access = await verify(token)
    next()
  } catch {
    res.status(403).json({ error: 'invalid Cloudflare Access token' })
  }
}

const same = (a, b) => {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
const cookie = (req, name) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1]

export const kioskMiddleware = (key) => (req, res, next) => {
  if (req.path === '/healthz') return next()
  if (req.query.key && same(req.query.key, key)) {
    res.setHeader('Set-Cookie', `kiosk=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`)
    return res.redirect('/kitchen.html')
  }
  if (same(decodeURIComponent(cookie(req, 'kiosk') || ''), key)) return next()
  res.status(401).type('text/plain').send('Kitchen screen key missing. Open this address once with ?key=<kiosk key>.')
}
