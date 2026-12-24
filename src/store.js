// Spice rack data layer: every read and write the web UI, the kitchen screen and Claude (MCP) make goes through here.
import { EventEmitter } from 'node:events'
import pg from 'pg'

export const LEVELS = ['full', 'half', 'low', 'out']
const NEEDS_BUYING = new Set(['low', 'out'])

// Example kitchen: an upper cabinet with 3 rows, a lower cabinet with 2 rows, and one drawer.
export const DEFAULT_LOCATIONS = [
  { name: 'Upper cabinet · Row 1', area: 'Upper cabinet', sort: 10 },
  { name: 'Upper cabinet · Row 2', area: 'Upper cabinet', sort: 20 },
  { name: 'Upper cabinet · Row 3', area: 'Upper cabinet', sort: 30 },
  { name: 'Lower cabinet · Row 1', area: 'Lower cabinet', sort: 40 },
  { name: 'Lower cabinet · Row 2', area: 'Lower cabinet', sort: 50 },
  { name: 'Drawer', area: 'Drawer', sort: 60 },
]

const SCHEMA = `
create table if not exists locations (
  id serial primary key,
  name text not null unique,
  area text not null default '',
  sort int not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists spices (
  id serial primary key,
  name text not null,
  brand text,
  barcode text,
  size text,
  location_id int references locations(id) on delete set null,
  level text not null default 'full' check (level in ('full','half','low','out')),
  notes text,
  -- reserved for the scale (step 4): grams on the scale, empty-jar weight, and weight when full
  weight_g numeric,
  tare_g numeric,
  full_weight_g numeric,
  weighed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists spices_barcode_idx on spices (barcode);
create index if not exists spices_location_idx on spices (location_id);
create table if not exists grocery_items (
  id serial primary key,
  name text not null,
  spice_id int references spices(id) on delete set null,
  quantity text,
  note text,
  source text not null default 'manual',
  done boolean not null default false,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create table if not exists barcode_cache (
  barcode text primary key,
  found boolean not null,
  name text,
  brand text,
  size text,
  fetched_at timestamptz not null default now()
);
create table if not exists history (
  id bigserial primary key,
  spice_id int,
  action text not null,
  detail jsonb,
  at timestamptz not null default now()
);
`

const SPICE_COLS = `s.id, s.name, s.brand, s.barcode, s.size, s.location_id, l.name as location, s.level, s.notes,
  s.weight_g, s.tare_g, s.full_weight_g, s.weighed_at, s.created_at, s.updated_at`
const SPICE_FROM = 'spices s left join locations l on l.id = s.location_id'

const clean = (v, max = 200) => {
  if (v === undefined) return undefined
  if (v === null) return null
  const s = String(v).trim().slice(0, max)
  return s === '' ? null : s
}
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
export const isBarcode = (s) => /^\d{6,14}$/.test(String(s || '').trim())

export class UserError extends Error {}

export class Store extends EventEmitter {
  constructor({ connectionString, pool, lookup } = {}) {
    super()
    this.setMaxListeners(100)
    this.pool = pool || new pg.Pool({ connectionString, max: 5 })
    this.lookup = lookup || null // async (barcode) => {name, brand, size} | null
    this.rev = 0
  }

  async init() {
    await this.pool.query(SCHEMA)
    const { rows } = await this.pool.query('select count(*)::int as n from locations')
    if (rows[0].n === 0) {
      for (const l of DEFAULT_LOCATIONS) {
        await this.pool.query('insert into locations (name, area, sort) values ($1,$2,$3) on conflict do nothing', [l.name, l.area, l.sort])
      }
    }
    return this
  }

  close() { return this.pool.end() }

  changed(what) {
    this.rev += 1
    this.emit('change', { rev: this.rev, what })
  }

  async q(sql, params) { return (await this.pool.query(sql, params)).rows }

  async log(spiceId, action, detail) {
    await this.pool.query('insert into history (spice_id, action, detail) values ($1,$2,$3)', [spiceId, action, detail ? JSON.stringify(detail) : null])
  }

  // ---------- locations ----------
  async listLocations() {
    return this.q(`select l.id, l.name, l.area, l.sort, count(s.id)::int as spice_count,
      count(s.id) filter (where s.level in ('low','out'))::int as low_count
      from locations l left join spices s on s.location_id = l.id group by l.id order by l.sort, l.id`)
  }

  async addLocation({ name, area }) {
    name = clean(name, 80)
    if (!name) throw new UserError('location name is required')
    const [{ max }] = await this.q('select coalesce(max(sort),0)::int as max from locations')
    try {
      const [row] = await this.q('insert into locations (name, area, sort) values ($1,$2,$3) returning *', [name, clean(area, 80) || '', max + 10])
      this.changed('locations')
      return row
    } catch (e) {
      if (e.code === '23505') throw new UserError(`a location named "${name}" already exists`)
      throw e
    }
  }

  async updateLocation(id, { name, area, sort }) {
    const cur = await this.getLocation(id)
    const next = { name: clean(name, 80) ?? cur.name, area: area === undefined ? cur.area : (clean(area, 80) || ''), sort: Number.isFinite(sort) ? sort : cur.sort }
    try {
      const [row] = await this.q('update locations set name=$2, area=$3, sort=$4 where id=$1 returning *', [id, next.name, next.area, next.sort])
      this.changed('locations')
      return row
    } catch (e) {
      if (e.code === '23505') throw new UserError(`a location named "${next.name}" already exists`)
      throw e
    }
  }

  async deleteLocation(id) {
    await this.getLocation(id)
    await this.q('update spices set location_id = null, updated_at = now() where location_id = $1', [id])
    await this.q('delete from locations where id = $1', [id])
    this.changed('locations')
    return { deleted: id }
  }

  async getLocation(id) {
    const [row] = await this.q('select * from locations where id = $1', [Number(id)])
    if (!row) throw new UserError(`no location with id ${id}`)
    return row
  }

  // Accepts an id, an exact name, or loose text like "upper 2", "top row 1", "drawer".
  async resolveLocation(ref) {
    if (ref === undefined) return undefined
    if (ref === null || ref === '' || norm(ref) === 'unsorted') return null
    if (Number.isInteger(ref) || /^\d+$/.test(String(ref))) return (await this.getLocation(Number(ref))).id
    const locs = await this.q('select id, name, area from locations order by sort, id')
    const want = norm(ref).replace(/\btop\b/g, 'upper').replace(/\bbottom\b/g, 'lower').replace(/\bcabinet\b/g, '').replace(/\brow\b/g, '').replace(/\s+/g, ' ').trim()
    const key = (l) => norm(l.name).replace(/\bcabinet\b/g, '').replace(/\brow\b/g, '').replace(/\s+/g, ' ').trim()
    const exact = locs.find((l) => norm(l.name) === norm(ref) || key(l) === want)
    if (exact) return exact.id
    const words = want.split(' ').filter(Boolean)
    const hits = locs.filter((l) => words.every((w) => key(l).split(' ').includes(w)))
    if (hits.length === 1) return hits[0].id
    throw new UserError(`couldn't tell which location "${ref}" means. Locations: ${locs.map((l) => l.name).join('; ')}`)
  }

  // ---------- spices ----------
  async listSpices({ q, location_id, level, barcode } = {}) {
    const where = []
    const p = []
    if (q) { p.push(`%${q}%`); where.push(`(s.name ilike $${p.length} or s.brand ilike $${p.length} or s.notes ilike $${p.length})`) }
    if (location_id !== undefined) {
      if (location_id === null) where.push('s.location_id is null')
      else { p.push(Number(location_id)); where.push(`s.location_id = $${p.length}`) }
    }
    if (level) {
      const levels = (Array.isArray(level) ? level : String(level).split(',')).filter((l) => LEVELS.includes(l))
      p.push(levels); where.push(`s.level = any($${p.length})`)
    }
    if (barcode) { p.push(String(barcode)); where.push(`s.barcode = $${p.length}`) }
    return this.q(`select ${SPICE_COLS} from ${SPICE_FROM} ${where.length ? 'where ' + where.join(' and ') : ''}
      order by l.sort nulls first, lower(s.name), s.id`, p)
  }

  async getSpice(id) {
    const [row] = await this.q(`select ${SPICE_COLS} from ${SPICE_FROM} where s.id = $1`, [Number(id)])
    if (!row) throw new UserError(`no spice with id ${id}`)
    return row
  }

  async addSpice(input, { quiet = false } = {}) {
    const name = clean(input.name, 120)
    if (!name) throw new UserError('spice name is required')
    const level = input.level ? String(input.level).toLowerCase() : 'full'
    if (!LEVELS.includes(level)) throw new UserError(`level must be one of ${LEVELS.join(', ')}`)
    const location_id = (await this.resolveLocation(input.location_id ?? input.location)) ?? null
    const [row] = await this.q(`insert into spices (name, brand, barcode, size, location_id, level, notes)
      values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [name, clean(input.brand, 120), clean(input.barcode, 32), clean(input.size, 40), location_id, level, clean(input.notes, 1000)])
    await this.log(row.id, 'added', { name, level, location_id })
    await this.syncGrocery(row.id, name, level)
    if (!quiet) this.changed('spices')
    return this.getSpice(row.id)
  }

  async addSpices(list) {
    const added = []
    const errors = []
    for (const [i, item] of list.entries()) {
      try { added.push(await this.addSpice(item, { quiet: true })) } catch (e) {
        if (!(e instanceof UserError)) throw e
        errors.push({ row: i + 1, name: item?.name ?? null, error: e.message })
      }
    }
    if (added.length) this.changed('spices')
    return { added, errors }
  }

  async updateSpice(id, patch) {
    const cur = await this.getSpice(id)
    const next = {
      name: patch.name === undefined ? cur.name : clean(patch.name, 120),
      brand: patch.brand === undefined ? cur.brand : clean(patch.brand, 120),
      barcode: patch.barcode === undefined ? cur.barcode : clean(patch.barcode, 32),
      size: patch.size === undefined ? cur.size : clean(patch.size, 40),
      notes: patch.notes === undefined ? cur.notes : clean(patch.notes, 1000),
      level: patch.level === undefined ? cur.level : String(patch.level).toLowerCase(),
      location_id: cur.location_id,
    }
    if (!next.name) throw new UserError('spice name cannot be empty')
    if (!LEVELS.includes(next.level)) throw new UserError(`level must be one of ${LEVELS.join(', ')}`)
    const loc = await this.resolveLocation(patch.location_id !== undefined ? patch.location_id : patch.location)
    if (loc !== undefined) next.location_id = loc
    await this.q(`update spices set name=$2, brand=$3, barcode=$4, size=$5, notes=$6, level=$7, location_id=$8, updated_at=now() where id=$1`,
      [cur.id, next.name, next.brand, next.barcode, next.size, next.notes, next.level, next.location_id])
    const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => String(v ?? '') !== String(cur[k] ?? '')))
    if (Object.keys(changes).length) await this.log(cur.id, 'updated', changes)
    if (next.level !== cur.level || next.name !== cur.name) await this.syncGrocery(cur.id, next.name, next.level)
    this.changed('spices')
    return this.getSpice(cur.id)
  }

  async deleteSpice(id) {
    const cur = await this.getSpice(id)
    await this.q("delete from grocery_items where spice_id = $1 and source = 'auto' and not done", [cur.id])
    await this.q('delete from spices where id = $1', [cur.id])
    await this.log(cur.id, 'deleted', { name: cur.name })
    this.changed('spices')
    return { deleted: cur.id, name: cur.name }
  }

  // Low / out puts the spice on the grocery list; going back to full / half takes the automatic entry off.
  async syncGrocery(spiceId, name, level) {
    const open = await this.q('select id, source from grocery_items where spice_id = $1 and not done', [spiceId])
    if (NEEDS_BUYING.has(level)) {
      if (!open.length) await this.q("insert into grocery_items (name, spice_id, source) values ($1,$2,'auto')", [name, spiceId])
      else await this.q('update grocery_items set name = $2 where spice_id = $1 and not done', [spiceId, name])
    } else {
      await this.q("delete from grocery_items where spice_id = $1 and not done and source = 'auto'", [spiceId])
    }
  }

  // ---------- barcode scanning ----------
  async lookupBarcode(barcode) {
    barcode = String(barcode).trim()
    const [cached] = await this.q('select * from barcode_cache where barcode = $1', [barcode])
    const fresh = cached && (cached.found || Date.now() - new Date(cached.fetched_at).getTime() < 7 * 864e5)
    if (fresh) return cached.found ? { name: cached.name, brand: cached.brand, size: cached.size } : null
    // A spice already saved under this barcode is the best guess for a second jar.
    const [known] = await this.q('select name, brand, size from spices where barcode = $1 order by id desc limit 1', [barcode])
    if (known) return known
    if (!this.lookup) return null
    let product = null
    try { product = await this.lookup(barcode) } catch { return null } // offline lookup should never break scanning; don't cache
    await this.q(`insert into barcode_cache (barcode, found, name, brand, size) values ($1,$2,$3,$4,$5)
      on conflict (barcode) do update set found = excluded.found, name = excluded.name, brand = excluded.brand, size = excluded.size, fetched_at = now()`,
    [barcode, !!product, product?.name ?? null, product?.brand ?? null, product?.size ?? null])
    return product
  }

  async scan(barcode) {
    barcode = String(barcode || '').trim()
    if (!isBarcode(barcode)) throw new UserError('that does not look like a barcode (6 to 14 digits)')
    const matches = await this.listSpices({ barcode })
    const product = matches.length ? null : await this.lookupBarcode(barcode)
    return { barcode, matches, product }
  }

  // ---------- recipes: do I have these? ----------
  async checkIngredients(names) {
    const all = await this.listSpices()
    const indexed = all.map((s) => ({ s, n: norm(s.name) }))
    return names.map((raw) => {
      const want = norm(raw)
      let hits = indexed.filter(({ n }) => n === want)
      if (!hits.length) hits = indexed.filter(({ n }) => n.includes(want) || (n.length >= 3 && ` ${want} `.includes(` ${n} `)))
      const spices = hits.map(({ s }) => ({ id: s.id, name: s.name, location: s.location || 'Unsorted', level: s.level }))
      const usable = spices.filter((s) => s.level !== 'out')
      const status = !usable.length ? 'missing' : usable.some((s) => s.level === 'full' || s.level === 'half') ? 'have' : 'low'
      return { ingredient: raw, status, spices }
    })
  }

  // ---------- grocery list ----------
  async listGrocery({ include_done = false } = {}) {
    return this.q(`select g.*, s.level as spice_level, l.name as spice_location from grocery_items g
      left join spices s on s.id = g.spice_id left join locations l on l.id = s.location_id
      ${include_done ? '' : 'where not g.done'} order by g.done, g.created_at, g.id`)
  }

  async addGrocery({ name, spice_id, quantity, note, source = 'manual' }) {
    let spiceId = spice_id ? Number(spice_id) : null
    if (spiceId) name = name || (await this.getSpice(spiceId)).name
    name = clean(name, 120)
    if (!name) throw new UserError('item name is required')
    source = ['manual', 'auto', 'chef'].includes(source) ? source : 'manual'
    const [dupe] = await this.q('select * from grocery_items where not done and (lower(name) = lower($1) or (spice_id is not null and spice_id = $2))', [name, spiceId])
    if (dupe) {
      const [row] = await this.q('update grocery_items set quantity = coalesce($2, quantity), note = coalesce($3, note) where id = $1 returning *',
        [dupe.id, clean(quantity, 40), clean(note, 300)])
      this.changed('grocery')
      return { ...row, already_listed: true }
    }
    if (!spiceId) {
      const [match] = await this.q('select id from spices where lower(name) = lower($1) order by id limit 1', [name])
      spiceId = match?.id ?? null
    }
    const [row] = await this.q('insert into grocery_items (name, spice_id, quantity, note, source) values ($1,$2,$3,$4,$5) returning *',
      [name, spiceId, clean(quantity, 40), clean(note, 300), source])
    this.changed('grocery')
    return row
  }

  async getGrocery(id) {
    const [row] = await this.q('select * from grocery_items where id = $1', [Number(id)])
    if (!row) throw new UserError(`no grocery item with id ${id}`)
    return row
  }

  // Bought: tick it off and, if it is a spice we track, that jar is full again.
  async markBought(id, { bought = true } = {}) {
    const item = await this.getGrocery(id)
    await this.q('update grocery_items set done = $2, done_at = case when $2 then now() else null end where id = $1', [item.id, bought])
    if (bought && item.spice_id) {
      const [sp] = await this.q('select id, level from spices where id = $1', [item.spice_id])
      if (sp && sp.level !== 'full') {
        await this.q("update spices set level = 'full', updated_at = now() where id = $1", [sp.id])
        await this.log(sp.id, 'restocked', { grocery_item: item.id })
      }
    }
    this.changed('grocery')
    return this.getGrocery(item.id)
  }

  async updateGrocery(id, { name, quantity, note }) {
    const item = await this.getGrocery(id)
    const [row] = await this.q('update grocery_items set name=$2, quantity=$3, note=$4 where id=$1 returning *', [
      item.id, name === undefined ? item.name : (clean(name, 120) || item.name),
      quantity === undefined ? item.quantity : clean(quantity, 40), note === undefined ? item.note : clean(note, 300)])
    this.changed('grocery')
    return row
  }

  async removeGrocery(id) {
    const item = await this.getGrocery(id)
    await this.q('delete from grocery_items where id = $1', [item.id])
    this.changed('grocery')
    return { deleted: item.id, name: item.name }
  }

  async clearBought() {
    const rows = await this.q('delete from grocery_items where done returning id')
    this.changed('grocery')
    return { cleared: rows.length }
  }

  async summary() {
    const [counts] = await this.q(`select count(*)::int as spices,
      count(*) filter (where level = 'low')::int as low, count(*) filter (where level = 'out')::int as out,
      count(*) filter (where location_id is null)::int as unsorted from spices`)
    const [{ n }] = await this.q('select count(*)::int as n from grocery_items where not done')
    return { ...counts, grocery_open: n }
  }
}
