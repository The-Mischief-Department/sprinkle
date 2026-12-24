import { api, el, esc, live, toast, LEVELS, LEVEL_LABEL } from '/common.js'

const $ = (s) => document.querySelector(s)
let state = { locations: [], spices: [], grocery: [], summary: {} }
let levelFilter = null
let query = ''

async function refresh() {
  try {
    state = await api('GET', '/api/state')
    render()
  } catch (e) { toast(`Could not load: ${e.message}`, 'err') }
}
const run = async (fn, okMsg) => {
  try { const r = await fn(); if (okMsg) toast(okMsg); await refresh(); return r } catch (e) { toast(e.message, 'err') }
}

// ---------------- render ----------------
function render() {
  renderSummary()
  renderBoard()
  renderGrocery()
}

function renderSummary() {
  const s = state.summary
  const box = $('#summary')
  box.innerHTML = ''
  const chip = (label, lv) => {
    const b = el(`<button class="filter ${levelFilter === lv ? 'on' : ''}">${esc(label)}</button>`)
    b.onclick = () => { levelFilter = levelFilter === lv ? null : lv; render() }
    return b
  }
  box.append(chip(`All ${s.spices ?? 0}`, null))
  for (const lv of LEVELS) {
    const n = state.spices.filter((x) => x.level === lv).length
    box.append(chip(`${LEVEL_LABEL[lv]} ${n}`, lv))
  }
  if (s.unsorted) box.append(el(`<span class="muted" style="margin-left:6px">${s.unsorted} unsorted</span>`))
}

function visible(sp) {
  if (levelFilter && sp.level !== levelFilter) return false
  if (!query) return true
  const q = query.toLowerCase()
  return [sp.name, sp.brand, sp.notes, sp.barcode].some((v) => (v || '').toLowerCase().includes(q))
}

function renderBoard() {
  const board = $('#board')
  board.innerHTML = ''
  const groups = []
  const unsorted = state.spices.filter((s) => s.location_id === null)
  if (unsorted.length) groups.push({ area: 'Not put away yet', locs: [{ id: null, name: 'Unsorted' }] })
  for (const l of state.locations) {
    const area = l.area || 'Other'
    let g = groups.find((x) => x.area === area)
    if (!g) groups.push(g = { area, locs: [] })
    g.locs.push(l)
  }
  for (const g of groups) {
    const sec = el(`<div class="area"><h2>${esc(g.area)}</h2><div class="shelves"></div></div>`)
    for (const loc of g.locs) sec.querySelector('.shelves').append(shelf(loc))
    board.append(sec)
  }
  if (!state.spices.length) {
    board.prepend(el(`<div class="box" style="margin-bottom:16px"><b>No spices yet.</b> <span class="muted">Scan jars on the kitchen screen, use “+ Add spice”, or paste your whole list with “Import list”.</span></div>`))
  }
}

function shelf(loc) {
  const items = state.spices.filter((s) => s.location_id === loc.id && visible(s))
  const total = state.spices.filter((s) => s.location_id === loc.id).length
  const short = loc.area && loc.name.startsWith(loc.area) ? loc.name.slice(loc.area.length).replace(/^\s*·\s*/, '') || loc.name : loc.name
  const node = el(`<div class="shelf"><header><strong>${esc(short)}</strong><span class="muted" style="font-size:.8em">${total}</span></header><div class="cards"></div></div>`)
  if (loc.id !== null) {
    const ren = el('<button class="ghost" title="Rename">✎</button>')
    ren.onclick = () => {
      const name = prompt('Rename location', loc.name)
      if (name && name.trim() !== loc.name) run(() => api('PATCH', `/api/locations/${loc.id}`, { name }), 'Renamed')
    }
    const del = el('<button class="ghost" title="Delete location">✕</button>')
    del.onclick = () => {
      if (confirm(`Delete “${loc.name}”? Its ${total} spice(s) move to Unsorted.`)) run(() => api('DELETE', `/api/locations/${loc.id}`), 'Location deleted')
    }
    node.querySelector('header').append(ren, del)
  }
  const cards = node.querySelector('.cards')
  if (!items.length) cards.append(el(`<div class="empty">${total ? 'No matches' : 'Empty — drag spices here'}</div>`))
  for (const sp of items) cards.append(card(sp))

  node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('drop') })
  node.addEventListener('dragleave', () => node.classList.remove('drop'))
  node.addEventListener('drop', (e) => {
    e.preventDefault()
    node.classList.remove('drop')
    const id = Number(e.dataTransfer.getData('text/spice'))
    const sp = state.spices.find((s) => s.id === id)
    if (sp && sp.location_id !== loc.id) run(() => api('PATCH', `/api/spices/${id}`, { location_id: loc.id }), `Moved ${sp.name} to ${loc.name}`)
  })
  return node
}

function card(sp) {
  const sub = [sp.brand, sp.size].filter(Boolean).join(' · ')
  const c = el(`<div class="card" draggable="true" title="Click to edit, drag to move">
    <div class="name"><b>${esc(sp.name)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>
    <span class="pill ${sp.level}" title="Click to change level">${LEVEL_LABEL[sp.level]}</span></div>`)
  c.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/spice', String(sp.id)); c.classList.add('dragging') })
  c.addEventListener('dragend', () => c.classList.remove('dragging'))
  c.querySelector('.pill').onclick = (e) => {
    e.stopPropagation()
    const next = LEVELS[(LEVELS.indexOf(sp.level) + 1) % LEVELS.length]
    run(() => api('PATCH', `/api/spices/${sp.id}`, { level: next }))
  }
  c.onclick = () => openSpice(sp)
  return c
}

function renderGrocery() {
  const open = state.grocery.filter((g) => !g.done)
  const done = state.grocery.filter((g) => g.done)
  $('#gcount').textContent = open.length ? `${open.length} to buy` : ''
  const ul = $('#glist')
  ul.innerHTML = ''
  if (!state.grocery.length) ul.append(el('<li class="muted">Nothing on the list. Spices you mark Low or Out show up here.</li>'))
  for (const g of [...open, ...done]) {
    const why = g.source === 'auto' ? `running ${g.spice_level === 'out' ? 'out' : 'low'}${g.spice_location ? ` · ${g.spice_location}` : ''}`
      : g.source === 'chef' ? 'added by chef Claude' : ''
    const sub = [g.quantity, g.note, why].filter(Boolean).join(' · ')
    const li = el(`<li class="${g.done ? 'done' : ''}"><input type="checkbox" ${g.done ? 'checked' : ''} title="Bought">
      <div class="gname">${esc(g.name)}${sub ? `<small>${esc(sub)}</small>` : ''}</div>
      ${g.source === 'chef' ? '<span class="tag">chef</span>' : ''}<button class="ghost x" title="Remove">✕</button></li>`)
    li.querySelector('input').onchange = (e) => run(() => api('POST', `/api/grocery/${g.id}/bought`, { bought: e.target.checked }),
      e.target.checked && g.spice_id ? `${g.name} is full again` : null)
    li.querySelector('.x').onclick = () => run(() => api('DELETE', `/api/grocery/${g.id}`))
    ul.append(li)
  }
}

// ---------------- spice dialog ----------------
let editing = null
let dlgLevel = 'full'
function levelButtons(container, current, onPick) {
  container.innerHTML = ''
  for (const lv of LEVELS) {
    const b = el(`<button type="button" class="${lv} ${lv === current ? 'on' : ''}">${LEVEL_LABEL[lv]}</button>`)
    b.onclick = () => { onPick(lv); levelButtons(container, lv, onPick) }
    container.append(b)
  }
}
function openSpice(sp = null) {
  editing = sp
  const f = $('#spice-form')
  f.reset()
  $('#spice-title').textContent = sp ? 'Edit spice' : 'Add spice'
  $('#spice-delete').hidden = !sp
  const sel = f.elements.location_id
  sel.innerHTML = '<option value="">Unsorted</option>' + state.locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')
  for (const k of ['name', 'brand', 'size', 'barcode', 'notes']) f.elements[k].value = sp?.[k] ?? ''
  sel.value = sp?.location_id ?? ''
  dlgLevel = sp?.level ?? 'full'
  levelButtons($('#spice-levels'), dlgLevel, (lv) => { dlgLevel = lv })
  $('#dlg-spice').showModal()
  f.elements.name.focus()
}
$('#spice-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const f = e.target
  const body = Object.fromEntries(['name', 'brand', 'size', 'barcode', 'notes'].map((k) => [k, f.elements[k].value]))
  body.location_id = f.elements.location_id.value ? Number(f.elements.location_id.value) : null
  body.level = dlgLevel
  const r = await run(() => editing ? api('PATCH', `/api/spices/${editing.id}`, body) : api('POST', '/api/spices', body), editing ? 'Saved' : `Added ${body.name}`)
  if (r) $('#dlg-spice').close()
})
$('#spice-cancel').onclick = () => $('#dlg-spice').close()
$('#spice-delete').onclick = async () => {
  if (!editing || !confirm(`Delete ${editing.name}?`)) return
  if (await run(() => api('DELETE', `/api/spices/${editing.id}`), 'Deleted')) $('#dlg-spice').close()
}

// ---------------- import ----------------
function parseCsvLine(line) {
  const out = []
  let cur = ''
  let q = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (ch === '"') q = false
      else cur += ch
    } else if (ch === '"') q = true
    else if (ch === ',' || ch === '\t') { out.push(cur.trim()); cur = '' } else cur += ch
  }
  out.push(cur.trim())
  return out
}
function parseImport(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return []
  let cols = ['name', 'location', 'level']
  const first = parseCsvLine(lines[0]).map((c) => c.toLowerCase())
  if (first.includes('name')) { cols = first; lines.shift() }
  return lines.map((line) => {
    const cells = parseCsvLine(line)
    const row = {}
    cols.forEach((c, i) => { if (cells[i]) row[c] = cells[i] })
    if (row.level) row.level = row.level.toLowerCase()
    return row
  }).filter((r) => r.name)
}
let importRows = []
function previewImport() {
  importRows = parseImport($('#import-text').value)
  const box = $('#import-preview')
  box.hidden = !importRows.length
  $('#import-go').disabled = !importRows.length
  $('#import-go').textContent = importRows.length ? `Import ${importRows.length}` : 'Import'
  box.innerHTML = `<table><tr><th>Name</th><th>Location</th><th>Level</th></tr>${importRows.slice(0, 200).map((r) =>
    `<tr><td>${esc(r.name)}</td><td>${esc(r.location || 'Unsorted')}</td><td>${esc(r.level || 'full')}</td></tr>`).join('')}</table>`
}
$('#btn-import').onclick = () => { $('#import-form').reset(); previewImport(); $('#dlg-import').showModal() }
$('#import-text').oninput = previewImport
$('#import-file').onchange = async (e) => {
  const file = e.target.files[0]
  if (file) { $('#import-text').value = await file.text(); previewImport() }
}
$('#import-cancel').onclick = () => $('#dlg-import').close()
$('#import-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const r = await run(() => api('POST', '/api/spices/bulk', { spices: importRows }))
  if (!r) return
  $('#dlg-import').close()
  toast(`Imported ${r.added.length}${r.errors.length ? `, ${r.errors.length} skipped` : ''}`)
  if (r.errors.length) alert('Skipped rows:\n' + r.errors.map((x) => `Row ${x.row} (${x.name || 'no name'}): ${x.error}`).join('\n'))
})

// ---------------- grocery + recipe check ----------------
$('#gadd').addEventListener('submit', async (e) => {
  e.preventDefault()
  const name = $('#gname').value.trim()
  if (!name) return
  if (await run(() => api('POST', '/api/grocery', { name, quantity: $('#gqty').value.trim() || undefined }))) { $('#gname').value = ''; $('#gqty').value = ''; $('#gname').focus() }
})
$('#gclear').onclick = () => run(() => api('POST', '/api/grocery/clear-bought'))
$('#gcopy').onclick = async () => {
  const open = state.grocery.filter((g) => !g.done)
  const text = open.map((g) => `- ${g.name}${g.quantity ? ` (${g.quantity})` : ''}`).join('\n')
  try { await navigator.clipboard.writeText(text || '(empty)'); toast('Copied') } catch { prompt('Copy the list', text) }
}
let lastCheck = []
$('#check').addEventListener('submit', async (e) => {
  e.preventDefault()
  const names = $('#checktext').value.split(/[\n,;]+/).map((s) => s.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean)
  if (!names.length) return
  try { lastCheck = await api('POST', '/api/check', { names }) } catch (err) { return toast(err.message, 'err') }
  const ul = $('#checkres')
  ul.innerHTML = ''
  const label = { have: ['full', 'Have'], low: ['low', 'Low'], missing: ['out', 'Missing'] }
  for (const r of lastCheck) {
    const [cls, txt] = label[r.status]
    const where = r.spices.length ? r.spices.map((s) => s.location).join(', ') : ''
    ul.append(el(`<li><span class="pill ${cls}">${txt}</span><span>${esc(r.ingredient)}</span><span class="where">${esc(where)}</span></li>`))
  }
  $('#checkadd').hidden = !lastCheck.some((r) => r.status !== 'have')
})
$('#checkadd').onclick = async () => {
  const need = lastCheck.filter((r) => r.status !== 'have')
  for (const r of need) {
    try { await api('POST', '/api/grocery', { name: r.spices[0]?.name || r.ingredient, spice_id: r.spices[0]?.id }) } catch (e) { toast(e.message, 'err') }
  }
  toast(`Added ${need.length} to the grocery list`)
  refresh()
}

// ---------------- misc ----------------
$('#btn-add').onclick = () => openSpice()
$('#btn-location').onclick = () => {
  const name = prompt('New location name (e.g. “Pantry shelf”)')
  if (name) run(() => api('POST', '/api/locations', { name, area: 'Other' }), 'Location added')
}
$('#search').oninput = (e) => { query = e.target.value.trim(); renderBoard() }
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement === document.body) { e.preventDefault(); $('#search').focus() }
})

refresh()
live(refresh)
