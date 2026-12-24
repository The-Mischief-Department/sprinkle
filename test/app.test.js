// Needs a throwaway Postgres: TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/spice_test npm test
// (CI provides one as a service container). All tables in that database are dropped first.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp } from '../src/app.js'
import { kioskMiddleware } from '../src/access.js'
import { openFoodFacts } from '../src/lookup.js'
import { Store } from '../src/store.js'

const url = process.env.TEST_DATABASE_URL
if (!url) throw new Error('set TEST_DATABASE_URL to a throwaway Postgres database')

const products = { '0052100000000': { name: 'Ground Cumin', brand: 'McCormick', size: '1.5 oz' } }
let lookups = 0
let store, srv, kioskSrv, base, kioskBase
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })

before(async () => {
  store = new Store({ connectionString: url, lookup: async (code) => { lookups++; return products[code] || null } })
  await store.q('drop table if exists history, barcode_cache, grocery_items, spices, locations cascade')
  await store.init()
  srv = await listen(createApp({ store }))
  base = `http://127.0.0.1:${srv.address().port}`
  kioskSrv = await listen(createApp({ store, guard: kioskMiddleware('k'.repeat(32)), home: '/kitchen.html', mcp: false }))
  kioskBase = `http://127.0.0.1:${kioskSrv.address().port}`
})
after(async () => { srv.close(); kioskSrv.close(); await store.close() })

const api = async (method, path, body, b = base, headers = {}) => {
  const res = await fetch(b + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text, res }
}
async function mcp() {
  const c = new Client({ name: 'test', version: '0' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)))
  return c
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args })
  let json = null
  try { json = JSON.parse(r.content[0].text) } catch { /* text */ }
  return { err: !!r.isError, text: r.content[0].text, json }
}

test('seeds the kitchen locations', async () => {
  const { json } = await api('GET', '/api/state')
  assert.deepEqual(json.locations.map((l) => l.name), [
    'Upper cabinet · Row 1', 'Upper cabinet · Row 2', 'Upper cabinet · Row 3', 'Lower cabinet · Row 1', 'Lower cabinet · Row 2', 'Drawer'])
})

test('loose location names resolve', async () => {
  const locs = await store.listLocations()
  const byName = Object.fromEntries(locs.map((l) => [l.name, l.id]))
  assert.equal(await store.resolveLocation('upper 2'), byName['Upper cabinet · Row 2'])
  assert.equal(await store.resolveLocation('top row 3'), byName['Upper cabinet · Row 3'])
  assert.equal(await store.resolveLocation('Lower cabinet row 1'), byName['Lower cabinet · Row 1'])
  assert.equal(await store.resolveLocation('drawer'), byName.Drawer)
  assert.equal(await store.resolveLocation('unsorted'), null)
  await assert.rejects(store.resolveLocation('upper'), /couldn't tell/)
})

test('scan: unknown barcode looks the product up once, then saves to a location', async () => {
  const first = await api('GET', '/api/scan/0052100000000')
  assert.equal(first.status, 200)
  assert.deepEqual(first.json.matches, [])
  assert.equal(first.json.product.name, 'Ground Cumin')
  await api('GET', '/api/scan/0052100000000')
  assert.equal(lookups, 1, 'second lookup comes from the cache')

  const saved = await api('POST', '/api/spices', { ...first.json.product, barcode: '0052100000000', location: 'upper 1' })
  assert.equal(saved.status, 200, saved.text)
  assert.equal(saved.json.location, 'Upper cabinet · Row 1')
  assert.equal(saved.json.level, 'full')

  const again = await api('GET', '/api/scan/0052100000000')
  assert.equal(again.json.matches.length, 1)
  assert.equal(again.json.matches[0].name, 'Ground Cumin')

  assert.equal((await api('GET', '/api/scan/12ab')).status, 400)
})

test('low adds to the grocery list; buying it makes the jar full again', async () => {
  const sp = (await api('POST', '/api/spices', { name: 'Smoked Paprika', location: 'drawer', level: 'half' })).json
  let g = (await api('GET', '/api/state')).json.grocery
  assert.ok(!g.some((i) => i.spice_id === sp.id))

  await api('PATCH', `/api/spices/${sp.id}`, { level: 'low' })
  g = (await api('GET', '/api/state')).json.grocery
  const item = g.find((i) => i.spice_id === sp.id && !i.done)
  assert.ok(item)
  assert.equal(item.source, 'auto')

  await api('PATCH', `/api/spices/${sp.id}`, { level: 'out' })
  g = (await api('GET', '/api/state')).json.grocery.filter((i) => i.spice_id === sp.id && !i.done)
  assert.equal(g.length, 1, 'no duplicate entry')

  const bought = await api('POST', `/api/grocery/${item.id}/bought`, {})
  assert.equal(bought.json.done, true)
  const after = (await api('GET', `/api/spices?q=paprika`)).json[0]
  assert.equal(after.level, 'full')
})

test('back to half removes the automatic entry but keeps manual ones', async () => {
  const sp = (await api('POST', '/api/spices', { name: 'Oregano', location: 'upper 2', level: 'low' })).json
  assert.ok((await store.listGrocery()).some((i) => i.spice_id === sp.id))
  await api('PATCH', `/api/spices/${sp.id}`, { level: 'half' })
  assert.ok(!(await store.listGrocery()).some((i) => i.spice_id === sp.id))
  await api('POST', '/api/grocery', { name: 'Chicken thighs', quantity: '2 lb' })
  const dupe = await api('POST', '/api/grocery', { name: 'chicken thighs', note: 'for shawarma' })
  assert.equal(dupe.json.already_listed, true)
  assert.equal((await store.listGrocery()).filter((i) => i.name.toLowerCase() === 'chicken thighs').length, 1)
})

test('bulk import reports bad rows and keeps the good ones', async () => {
  const r = await api('POST', '/api/spices/bulk', { spices: [
    { name: 'Cinnamon', location: 'upper 3' },
    { name: 'Garlic Powder', location: 'lower 1', level: 'low' },
    { name: '', location: 'drawer' },
    { name: 'Sumac', location: 'the garage' },
  ] })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.added.map((s) => s.name), ['Cinnamon', 'Garlic Powder'])
  assert.equal(r.json.errors.length, 2)
})

test('moving a spice and deleting a location leaves its spices unsorted', async () => {
  const loc = (await api('POST', '/api/locations', { name: 'Fridge door' })).json
  const sp = (await api('POST', '/api/spices', { name: 'Chili crisp', location_id: loc.id })).json
  assert.equal(sp.location, 'Fridge door')
  await api('DELETE', `/api/locations/${loc.id}`)
  const after = (await api('GET', `/api/spices?location_id=null`)).json
  assert.ok(after.some((s) => s.id === sp.id))
  const moved = (await api('PATCH', `/api/spices/${sp.id}`, { location: 'drawer' })).json
  assert.equal(moved.location, 'Drawer')
})

test('MCP: chef Claude checks a recipe and builds the grocery list', async () => {
  const c = await mcp()
  const names = (await c.listTools()).tools.map((t) => t.name)
  for (const n of ['get_spice_rack', 'list_spices', 'check_spices', 'add_spices', 'update_spice', 'get_grocery_list', 'add_to_grocery_list', 'mark_bought']) assert.ok(names.includes(n), n)

  const rack = await call(c, 'get_spice_rack')
  assert.equal(rack.json.locations.length, 6)

  const check = await call(c, 'check_spices', { names: ['ground cumin', 'smoked paprika', 'garlic powder', 'za\'atar'] })
  const by = Object.fromEntries(check.json.results.map((r) => [r.ingredient, r]))
  assert.equal(by['ground cumin'].status, 'have')
  assert.equal(by['ground cumin'].spices[0].location, 'Upper cabinet · Row 1')
  assert.equal(by['garlic powder'].status, 'low')
  assert.deepEqual(check.json.missing, ['za\'atar'])

  const added = await call(c, 'add_to_grocery_list', { items: [{ name: 'Za\'atar', note: 'shish tawook' }, { name: 'Lemons', quantity: '3' }] })
  assert.ok(!added.err, added.text)
  const list = await call(c, 'get_grocery_list')
  assert.ok(list.json.some((i) => i.name === 'Za\'atar' && i.source === 'chef'))
  assert.ok(list.json.some((i) => i.name === 'Garlic Powder' && i.source === 'auto'))

  const sp = await call(c, 'add_spices', { spices: [{ name: 'Za\'atar', location: 'upper 2', level: 'full' }] })
  assert.equal(sp.json.added[0].location, 'Upper cabinet · Row 2')
  const moved = await call(c, 'update_spice', { id: sp.json.added[0].id, location: 'drawer', level: 'low' })
  assert.equal(moved.json.location, 'Drawer')

  const bad = await call(c, 'update_spice', { id: sp.json.added[0].id, location: 'nowhere' })
  assert.ok(bad.err)
  await c.close()
})

test('kitchen screen port needs the key, then remembers it', async () => {
  assert.equal((await api('GET', '/api/state', null, kioskBase)).status, 401)
  assert.equal((await api('GET', '/healthz', null, kioskBase)).status, 200)
  const r = await api('GET', `/?key=${'k'.repeat(32)}`, null, kioskBase)
  assert.equal(r.status, 302)
  const cookie = r.res.headers.get('set-cookie').split(';')[0]
  assert.equal((await api('GET', '/api/state', null, kioskBase, { cookie })).status, 200)
  assert.equal((await api('POST', '/mcp', {}, kioskBase, { cookie })).status, 404, 'no MCP on the kiosk port')
})

test('Open Food Facts parser', async () => {
  const fake = (status, body) => async () => ({ status, ok: status < 400, json: async () => body })
  assert.deepEqual(await openFoodFacts('1', { fetchImpl: fake(200, { status: 1, product: { product_name: 'Paprika', brands: 'Badia, Other', quantity: '2 oz' } }) }),
    { name: 'Paprika', brand: 'Badia', size: '2 oz' })
  assert.equal(await openFoodFacts('1', { fetchImpl: fake(200, { status: 0 }) }), null)
  assert.equal(await openFoodFacts('1', { fetchImpl: fake(404, {}) }), null)
  await assert.rejects(openFoodFacts('1', { fetchImpl: fake(503, {}) }))
})

test('MCP: every tool declares explicit read/write/destructive annotations (MCP_STANDARDS W-1)', async () => {
  const c = await mcp()
  const tools = Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t.annotations || {}]))
  for (const [name, a] of Object.entries(tools)) {
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof a[hint], 'boolean', `${name}.${hint}`)
    }
  }
  for (const n of ['get_spice_rack', 'list_spices', 'check_spices', 'get_grocery_list']) assert.equal(tools[n].readOnlyHint, true, n)
  for (const n of ['add_spices', 'update_spice', 'add_to_grocery_list', 'mark_bought']) {
    assert.equal(tools[n].readOnlyHint, false, n)
    assert.equal(tools[n].destructiveHint, false, n)
  }
  for (const n of ['remove_spice', 'remove_from_grocery_list']) assert.equal(tools[n].destructiveHint, true, n)
  await c.close()
})
