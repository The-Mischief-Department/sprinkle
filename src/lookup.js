// Barcode -> product name, using Open Food Facts (free, no key). Returns null when the product is unknown.
// Throws on network errors so the caller does not cache a temporary failure as "unknown".
const UA = 'spice-rack/0.1 (home pantry tracker)'

export async function openFoodFacts(barcode, { timeoutMs = 4000, fetchImpl = fetch } = {}) {
  const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json?fields=product_name,product_name_en,generic_name,brands,quantity`
  const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Open Food Facts answered ${res.status}`)
  const body = await res.json()
  if (body.status !== 1 || !body.product) return null
  const p = body.product
  const name = (p.product_name_en || p.product_name || p.generic_name || '').trim()
  if (!name) return null
  const brand = (p.brands || '').split(',')[0].trim() || null
  return { name, brand, size: (p.quantity || '').trim() || null }
}
