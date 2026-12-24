// MCP tools so a Claude (the chef project, or any chat) can see the spice rack and build grocery lists.
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { LEVELS, UserError } from './store.js'

const ok = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }] })
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] })
const level = z.enum(LEVELS)
const locationRef = z.union([z.string(), z.number().int()])

// Tool annotations (Mischief MCP_STANDARDS W-1): always explicit, so clients such as chief-of-staff
// can tell reads from writes. A missing hint is treated as destructive and needs approval every time.
const ACCESS = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  idempotentWrite: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
}
const titleOf = (name) => name.charAt(0).toUpperCase() + name.slice(1).replaceAll('_', ' ')

const brief = (s) => ({ id: s.id, name: s.name, brand: s.brand || undefined, location: s.location || 'Unsorted', level: s.level, size: s.size || undefined, notes: s.notes || undefined })
const groceryBrief = (g) => ({ id: g.id, name: g.name, quantity: g.quantity || undefined, note: g.note || undefined, source: g.source, bought: g.done, spice_id: g.spice_id || undefined, already_listed: g.already_listed || undefined })

export function buildMcpServer(store) {
  const server = new McpServer({ name: 'spice-rack', version: '0.1.0' }, {
    instructions: 'Sam\'s spice inventory. Spices live in named kitchen locations (Upper cabinet rows 1-3, Lower cabinet rows 1-2, Drawer) and have a level: full, half, low or out. '
      + 'Low and out spices are put on the grocery list automatically. Before a recipe or meal plan, call check_spices with the recipe\'s spices and seasonings, then add what is missing or low with add_to_grocery_list. '
      + 'This is the source of truth for spices; it replaces the spices section of any pantry file.',
  })
  const tool = (name, access, description, inputSchema, fn) => server.registerTool(name, {
    title: titleOf(name), description, inputSchema, annotations: { title: titleOf(name), ...ACCESS[access] },
  }, async (args) => {
    try { return ok(await fn(args)) } catch (e) {
      if (e instanceof UserError) return fail(e.message)
      throw e
    }
  })

  tool('get_spice_rack', 'read', 'Overview: the storage locations with how many spices each holds, plus totals (low, out, unsorted, open grocery items). Call this first.', {},
    async () => ({ levels: LEVELS, locations: (await store.listLocations()).map((l) => ({ id: l.id, name: l.name, spices: l.spice_count, low_or_out: l.low_count })), totals: await store.summary() }))

  tool('list_spices', 'read', 'List spices, optionally filtered by location (name or id), level(s), or a text search on name/brand/notes.', {
    location: locationRef.optional().describe('location name like "Upper cabinet · Row 2", loose text like "upper 2" or "drawer", "unsorted", or an id'),
    level: z.array(level).optional().describe('only these levels, e.g. ["low","out"]'),
    query: z.string().max(80).optional(),
  }, async ({ location, level: lv, query }) => {
    const location_id = location === undefined ? undefined : await store.resolveLocation(location)
    return (await store.listSpices({ q: query, location_id, level: lv })).map(brief)
  })

  tool('check_spices', 'read', 'For each spice or seasoning a recipe needs, say whether Sam has it (have / low / missing), where it is, and its level. Matching is loose: "ground cumin" finds "Cumin".', {
    names: z.array(z.string().min(1).max(80)).min(1).max(60),
  }, async ({ names }) => {
    const results = await store.checkIngredients(names)
    return {
      results,
      missing: results.filter((r) => r.status === 'missing').map((r) => r.ingredient),
      low: results.filter((r) => r.status === 'low').map((r) => r.ingredient),
    }
  })

  tool('add_spices', 'write', 'Add one or more spices to the inventory. Location can be loose text ("upper 1", "drawer"); leave it out for Unsorted. Level defaults to full.', {
    spices: z.array(z.object({
      name: z.string().min(1).max(120),
      location: locationRef.optional(),
      level: level.optional(),
      brand: z.string().max(120).optional(),
      size: z.string().max(40).optional(),
      barcode: z.string().regex(/^\d{6,14}$/).optional(),
      notes: z.string().max(1000).optional(),
    })).min(1).max(100),
  }, async ({ spices }) => {
    const r = await store.addSpices(spices)
    return { added: r.added.map(brief), errors: r.errors }
  })

  tool('update_spice', 'idempotentWrite', 'Change a spice: its level, location (move it), name, brand, size or notes. Setting low/out adds it to the grocery list; full/half removes the automatic entry.', {
    id: z.number().int(),
    level: level.optional(),
    location: locationRef.optional(),
    name: z.string().min(1).max(120).optional(),
    brand: z.string().max(120).optional(),
    size: z.string().max(40).optional(),
    notes: z.string().max(1000).optional(),
  }, async ({ id, ...patch }) => brief(await store.updateSpice(id, patch)))

  tool('remove_spice', 'destructive', 'Delete a spice from the inventory (e.g. thrown out). Prefer update_spice level "out" if Sam will buy it again.', {
    id: z.number().int(),
  }, async ({ id }) => store.deleteSpice(id))

  tool('get_grocery_list', 'read', 'The current grocery list (spices that ran low are on it automatically, plus anything added by hand or by you).', {
    include_bought: z.boolean().optional(),
  }, async ({ include_bought }) => (await store.listGrocery({ include_done: !!include_bought })).map(groceryBrief))

  tool('add_to_grocery_list', 'idempotentWrite', 'Add items to the grocery list, e.g. what a recipe or meal plan needs that Sam does not have. Duplicates of open items are merged. Any grocery item is fine, not only spices.', {
    items: z.array(z.object({
      name: z.string().min(1).max(120),
      quantity: z.string().max(40).optional().describe('e.g. "2 lb", "1 jar"'),
      note: z.string().max(300).optional().describe('e.g. which recipe it is for'),
    })).min(1).max(100),
  }, async ({ items }) => {
    const out = []
    for (const it of items) out.push(groceryBrief(await store.addGrocery({ ...it, source: 'chef' })))
    return out
  })

  tool('mark_bought', 'idempotentWrite', 'Tick a grocery item off as bought. If it is a tracked spice, its level goes back to full.', {
    id: z.number().int(),
  }, async ({ id }) => groceryBrief(await store.markBought(id)))

  tool('remove_from_grocery_list', 'destructive', 'Remove an item from the grocery list without buying it.', {
    id: z.number().int(),
  }, async ({ id }) => store.removeGrocery(id))

  return server
}
