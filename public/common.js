// Shared by the desktop page and the kitchen screen.
export const LEVELS = ['full', 'half', 'low', 'out']
export const LEVEL_LABEL = { full: 'Full', half: 'Half', low: 'Low', out: 'Out' }

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  if (!res.ok) throw new Error(json?.error || `${res.status} ${res.statusText}`)
  return json
}

// Calls onChange whenever anything changes on the server (another screen, or Claude). Reconnects on its own.
export function live(onChange) {
  let es
  let timer
  const connect = () => {
    es = new EventSource('/api/events')
    es.onmessage = () => { clearTimeout(timer); timer = setTimeout(onChange, 120) }
    es.onerror = () => { es.close(); setTimeout(connect, 3000) }
  }
  connect()
  // Belt and braces: a slow poll in case a proxy drops the stream silently.
  setInterval(onChange, 60000)
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

export function el(html) {
  const t = document.createElement('template')
  t.innerHTML = html.trim()
  return t.content.firstElementChild
}

export function toast(msg, kind = '') {
  let box = document.querySelector('.toasts')
  if (!box) { box = el('<div class="toasts"></div>'); document.body.append(box) }
  const t = el(`<div class="toast ${kind}">${esc(msg)}</div>`)
  box.append(t)
  setTimeout(() => t.classList.add('gone'), 2600)
  setTimeout(() => t.remove(), 3200)
}
