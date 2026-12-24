// Kitchen screen: made for a 7 inch touch screen (800x480) with a USB barcode scanner.
// The scanner acts like a keyboard: it "types" the digits and presses Enter, so any fast run of digits + Enter is a scan.
import { api, el, esc, live, toast, LEVELS, LEVEL_LABEL } from '/common.js'

const body = document.getElementById('body')
let state = { locations: [], spices: [], grocery: [] }
let screen = { view: 'home' }

async function refresh() {
  try {
    state = await api('GET', '/api/state')
    document.getElementById('livedot').style.background = ''
  } catch {
    document.getElementById('livedot').style.background = 'var(--out)'
    return
  }
  document.getElementById('lowcount').textContent = state.grocery.filter((g) => !g.done).length
  // Re-draw unless the person is typing (that would wipe their text).
  if (!['new', 'search'].includes(screen.view)) render()
}
const go = (view, extra = {}) => { screen = { view, ...extra }; render(); body.scrollTop = 0 }
const spice = (id) => state.spices.find((s) => s.id === id)
const shortLoc = (l) => (l.area && l.name.startsWith(l.area) ? `${l.area}<br><span style="font-weight:400">${esc(l.name.slice(l.area.length).replace(/^\s*·\s*/, ''))}</span>` : esc(l.name))

function render() {
  body.innerHTML = ''
  ;({ home, location, spice: spiceCard, move, new: newSpice, search, low }[screen.view] || home)()
}

// ---------- screens ----------
function home() {
  const unsorted = state.spices.filter((s) => s.location_id === null)
  const grid = el('<div class="k-grid"></div>')
  for (const l of state.locations) {
    const b = el(`<button class="k-loc"><b>${shortLoc(l)}</b><small>${l.spice_count} spice${l.spice_count === 1 ? '' : 's'}${l.low_count ? ` · <span class="lowc">${l.low_count} low</span>` : ''}</small></button>`)
    b.onclick = () => go('location', { id: l.id })
    grid.append(b)
  }
  if (unsorted.length) {
    const b = el(`<button class="k-loc"><b>Unsorted</b><small>${unsorted.length} to put away</small></button>`)
    b.onclick = () => go('location', { id: null })
    grid.append(b)
  }
  body.append(grid)
  if (!state.spices.length) body.append(el('<p class="muted" style="text-align:center;margin-top:16px">Scan a jar to add your first spice.</p>'))
}

function location() {
  const loc = state.locations.find((l) => l.id === screen.id)
  const items = state.spices.filter((s) => s.location_id === screen.id)
  body.append(el(`<div class="k-section">${esc(loc ? loc.name : 'Unsorted')} · ${items.length}</div>`))
  const list = el('<div class="k-list"></div>')
  if (!items.length) list.append(el('<p class="muted">Nothing here yet.</p>'))
  for (const s of items) list.append(spiceRow(s))
  body.append(list)
}

function spiceRow(s) {
  const b = el(`<button class="k-item"><div class="n"><b>${esc(s.name)}</b><small>${esc(s.location || 'Unsorted')}${s.brand ? ` · ${esc(s.brand)}` : ''}</small></div><span class="pill ${s.level}">${LEVEL_LABEL[s.level]}</span></button>`)
  b.onclick = () => go('spice', { id: s.id })
  return b
}

function spiceCard() {
  const s = spice(screen.id)
  if (!s) return go('home')
  const card = el(`<div class="k-card">
    <h2>${esc(s.name)}</h2>
    <div class="sub">${esc([s.brand, s.size].filter(Boolean).join(' · ') || ' ')}</div>
    <div class="k-where"><small>It lives in</small>${esc(s.location || 'Unsorted: tap Move to put it away')}</div>
    <div class="levels"></div>
    <div class="k-actions"><button id="mv">Move</button><button id="another">+ Another jar</button><button class="primary" id="done">Done</button></div>
  </div>`)
  const lv = card.querySelector('.levels')
  for (const l of LEVELS) {
    const b = el(`<button class="${l} ${l === s.level ? 'on' : ''}">${LEVEL_LABEL[l]}</button>`)
    b.onclick = async () => {
      if (l === s.level) return
      try {
        await api('PATCH', `/api/spices/${s.id}`, { level: l })
        toast(l === 'low' || l === 'out' ? `${s.name} added to the grocery list` : `${s.name}: ${LEVEL_LABEL[l]}`)
        await refresh()
      } catch (e) { toast(e.message, 'err') }
    }
    lv.append(b)
  }
  card.querySelector('#mv').onclick = () => go('move', { id: s.id })
  card.querySelector('#another').onclick = () => go('new', { barcode: s.barcode, name_: s.name, brand: s.brand, size: s.size, locationId: s.location_id })
  card.querySelector('#done').onclick = () => go('home')
  if (screen.others?.length) {
    body.append(card, el(`<div class="k-section">Also scanned as this barcode</div>`))
    const list = el('<div class="k-list"></div>')
    for (const o of screen.others) if (spice(o)) list.append(spiceRow(spice(o)))
    body.append(list)
  } else body.append(card)
}

function locationGrid(selectedId, onPick) {
  const grid = el('<div class="k-grid"></div>')
  for (const l of state.locations) {
    const b = el(`<button class="k-loc ${l.id === selectedId ? 'primary' : ''}"><b>${shortLoc(l)}</b><small>${l.spice_count} here</small></button>`)
    b.onclick = () => onPick(l)
    grid.append(b)
  }
  return grid
}

function move() {
  const s = spice(screen.id)
  if (!s) return go('home')
  body.append(el(`<div class="k-section">Where does ${esc(s.name)} go?</div>`))
  body.append(locationGrid(s.location_id, async (l) => {
    try {
      await api('PATCH', `/api/spices/${s.id}`, { location_id: l.id })
      toast(`${s.name} → ${l.name}`)
      await refresh()
      go('spice', { id: s.id })
    } catch (e) { toast(e.message, 'err') }
  }))
}

// New jar: name (from the barcode lookup, editable), then tap a location to save.
function newSpice() {
  if (screen.name_ === undefined) screen.name_ = ''
  const wrap = el(`<div>
    <div class="k-section">${screen.barcode ? `New jar · ${esc(screen.barcode)}` : 'New spice'}${screen.looked && !screen.found ? ' · not found online, type the name' : ''}</div>
    <div class="k-field" id="f"></div>
    <div id="kb"></div>
    <div class="k-section">Tap where it goes to save</div>
  </div>`)
  const field = wrap.querySelector('#f')
  const kb = wrap.querySelector('#kb')
  // A name found online usually just needs a location, so the keyboard stays out of the way until the name is tapped.
  if (screen.kb === undefined) screen.kb = !screen.name_
  const draw = () => {
    field.innerHTML = screen.kb ? `${esc(screen.name_)}<span class="caret"></span>` : `${esc(screen.name_)}<span class="muted" style="margin-left:auto;font-size:.8em">tap to edit</span>`
  }
  const showKb = () => { kb.innerHTML = ''; if (screen.kb) kb.append(keyboard((v) => { screen.name_ = v; draw() }, () => screen.name_)) }
  field.onclick = () => { if (!screen.kb) { screen.kb = true; draw(); showKb() } }
  draw()
  showKb()
  wrap.append(locationGrid(screen.locationId, async (l) => {
    if (!screen.name_.trim()) return toast('Type a name first', 'err')
    try {
      const s = await api('POST', '/api/spices', { name: screen.name_.trim(), brand: screen.brand, size: screen.size, barcode: screen.barcode, location_id: l.id })
      toast(`Saved ${s.name} in ${l.name}`)
      await refresh()
      go('spice', { id: s.id })
    } catch (e) { toast(e.message, 'err') }
  }))
  body.append(wrap)
}

function search() {
  if (screen.q === undefined) screen.q = ''
  const wrap = el('<div><div class="k-field" id="f"></div><div id="kb"></div><div class="k-list k-results" id="res"></div></div>')
  const field = wrap.querySelector('#f')
  const res = wrap.querySelector('#res')
  const draw = () => {
    field.innerHTML = screen.q ? `${esc(screen.q)}<span class="caret"></span>` : '<span class="muted">Type a spice name…</span><span class="caret"></span>'
    res.innerHTML = ''
    const q = screen.q.trim().toLowerCase()
    if (!q) return
    const hits = state.spices.filter((s) => s.name.toLowerCase().includes(q) || (s.brand || '').toLowerCase().includes(q)).slice(0, 8)
    if (!hits.length) {
      const add = el(`<button class="k-item"><div class="n"><b>No “${esc(screen.q)}”</b><small>Tap to add it as a new spice</small></div></button>`)
      add.onclick = () => go('new', { name_: screen.q.trim() })
      res.append(add)
    }
    for (const s of hits) res.append(spiceRow(s))
  }
  wrap.querySelector('#kb').append(keyboard((v) => { screen.q = v; draw() }, () => screen.q))
  body.append(wrap)
  draw()
}

function low() {
  const items = state.grocery.filter((g) => !g.done)
  body.append(el(`<div class="k-section">Grocery list · ${items.length}</div>`))
  const list = el('<div class="k-list"></div>')
  if (!items.length) list.append(el('<p class="muted">Nothing to buy. Mark a jar Low or Out and it shows up here.</p>'))
  for (const g of items) {
    const sub = [g.quantity, g.spice_location, g.source === 'chef' ? 'from chef Claude' : ''].filter(Boolean).join(' · ')
    const row = el(`<label class="k-item"><input type="checkbox"><div class="n"><b>${esc(g.name)}</b><small>${esc(sub || ' ')}</small></div>${g.spice_level ? `<span class="pill ${g.spice_level}">${LEVEL_LABEL[g.spice_level]}</span>` : ''}</label>`)
    row.querySelector('input').onchange = async () => {
      try { await api('POST', `/api/grocery/${g.id}/bought`, {}); toast(g.spice_id ? `${g.name} is full again` : `Got ${g.name}`); await refresh() } catch (e) { toast(e.message, 'err') }
    }
    list.append(row)
  }
  body.append(list)
}

// ---------- on-screen keyboard (Chromium kiosk has none) ----------
function keyboard(onChange, get) {
  const rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']
  const kb = el('<div class="osk"></div>')
  const press = (v) => onChange(v)
  rows.forEach((r, i) => {
    const row = el('<div class="r"></div>')
    for (const ch of r) {
      const b = el(`<button>${ch}</button>`)
      b.onclick = () => { const cur = get(); press(cur + (cur === '' || cur.endsWith(' ') ? ch.toUpperCase() : ch)) }
      row.append(b)
    }
    if (i === 2) {
      const bs = el('<button class="wide">⌫</button>')
      bs.onclick = () => press(get().slice(0, -1))
      row.append(bs)
    }
    kb.append(row)
  })
  const last = el('<div class="r"></div>')
  const clear = el('<button class="wide">Clear</button>')
  clear.onclick = () => press('')
  const dash = el("<button>'</button>")
  dash.onclick = () => press(get() + "'")
  const space = el('<button class="space">space</button>')
  space.onclick = () => press(get() + ' ')
  const amp = el('<button>&amp;</button>')
  amp.onclick = () => press(get() + '&')
  last.append(clear, dash, space, amp)
  kb.append(last)
  return kb
}

// ---------- scanning ----------
async function scan(code) {
  document.getElementById('hint').textContent = `Looking up ${code}…`
  try {
    const r = await api('GET', `/api/scan/${encodeURIComponent(code)}`)
    if (r.matches.length) {
      const [first, ...others] = r.matches
      go('spice', { id: first.id, others: others.map((o) => o.id) })
    } else {
      const p = r.product || {}
      go('new', { barcode: code, name_: p.name || '', brand: p.brand, size: p.size, looked: true, found: !!r.product })
    }
  } catch (e) { toast(e.message, 'err') } finally { document.getElementById('hint').textContent = 'Scan a jar anytime' }
}
let buf = ''
let last = 0
document.addEventListener('keydown', (e) => {
  const now = performance.now()
  if (now - last > 150) buf = '' // a person typing is slow; a scanner sends the whole code in a burst
  last = now
  if (e.key === 'Enter') {
    const code = buf
    buf = ''
    if (/^\d{6,14}$/.test(code)) { e.preventDefault(); scan(code) }
  } else if (e.key.length === 1) buf += e.key
})

// ---------- chrome ----------
document.getElementById('home').onclick = () => go('home')
document.getElementById('find').onclick = () => go('search')
document.getElementById('low').onclick = () => go('low')
let idle
const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => { if (screen.view !== 'home') go('home') }, 90000) }
for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, resetIdle)
document.addEventListener('contextmenu', (e) => e.preventDefault())

await refresh()
render()
live(refresh)
