/**
 * lib/twelvedata.ts — Twelve Data API layer
 *
 * WHY THE PREVIOUS VERSION STILL HIT RATE LIMITS
 * ─────────────────────────────────────────────────
 * Vercel serverless functions are stateless. Each invocation can be a brand-new
 * process. The module-level Map cache is empty on every cold start, so previous
 * "caching" only worked within a single warm instance — not across the deployment.
 *
 * The previous attempt used `fetch(..., { next: { revalidate: N } })` to engage
 * Next.js's Data Cache. That approach has two problems:
 *   1. Using AbortController `signal` alongside `next.revalidate` disables the
 *      Next.js fetch cache (they are incompatible — signal bypasses instrumentation).
 *   2. Route handlers that read dynamic request params (searchParams) are treated
 *      as fully dynamic by Next.js, which opts ALL fetch() calls inside them out
 *      of the Data Cache entirely, regardless of the `next.revalidate` hint.
 *
 * THE ACTUAL FIX
 * ─────────────────────────────────────────────────
 * The only reliable cross-instance cache on Vercel for route handlers is the
 * Next.js Data Cache via fetch() with `next: { revalidate: N }` — but ONLY when:
 *   a) No AbortController signal is passed
 *   b) The route handler itself does not read dynamic request values
 *
 * For dynamic routes (stocks, which reads ?symbols=), we can't use the Data Cache
 * on the outer fetch. Instead we eliminate the expensive calls entirely:
 *   - /api/stocks returns QUOTES ONLY on initial load (1 TD request)
 *   - History/sparklines are fetched lazily via /api/history?symbol=X
 *     only when the user expands a row (like news already works)
 *   - /api/market returns QUOTES ONLY on initial load (1 TD request)
 *     using a static route that CAN use next.revalidate
 *
 * RESULT: entire initial page load = 1 TD request (market quotes batch)
 * Stocks tab: 1 TD request (stock quotes batch) on first open
 * History: 1 TD request per symbol, only on row expand, cached 24h per symbol
 *
 * RATE-LIMIT HANDLING
 * ─────────────────────────────────────────────────
 * Twelve Data returns quota errors inside a 200 response body:
 *   { "code": 429, "message": "You have run out of API credits..." }
 * We detect this, trigger a 15-minute process-level cooldown (no more requests
 * from this instance for 15 min), and return the last stale cached value.
 */

const TD_BASE = "https://api.twelvedata.com"

// ─── In-memory cache ──────────────────────────────────────────────────────────
// Survives across requests within the same warm Vercel instance.
// Not relied on across cold starts — that's handled by next.revalidate in tdFetch.

interface CacheEntry { data: any; expiresAt: number }
const cache = new Map<string, CacheEntry>()

export function cacheGet(key: string): any | null {
  const e = cache.get(key)
  if (!e) return null
  if (Date.now() > e.expiresAt) { cache.delete(key); return null }
  return e.data
}

/** Returns expired data — last-resort fallback when API is unavailable */
export function cacheGetStale(key: string): any | null {
  return cache.get(key)?.data ?? null
}

export function cacheSet(key: string, data: any, ttlSeconds: number) {
  cache.set(key, { data, expiresAt: Date.now() + ttlSeconds * 1000 })
}

// ─── Process-level rate-limit cooldown ────────────────────────────────────────
// Once quota is exhausted, block ALL outgoing TD requests for 15 min.
// Prevents a retry storm where every incoming HTTP request fires a new TD call
// that instantly returns "quota exhausted".

let cooldownUntil = 0
const COOLDOWN_MS = 15 * 60 * 1000

export function isRateLimited(): boolean {
  return Date.now() < cooldownUntil
}

function triggerCooldown(reason: string) {
  cooldownUntil = Date.now() + COOLDOWN_MS
  console.warn(`[td] quota exhausted (${reason}) — cooldown until ${new Date(cooldownUntil).toISOString()}`)
}

// ─── In-flight deduplication ──────────────────────────────────────────────────
// If two requests hit the same route simultaneously, only one HTTP call to TD fires.
const inFlight = new Map<string, Promise<any>>()

function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = inFlight.get(key)
  if (hit) return hit as Promise<T>
  const p = fn().finally(() => inFlight.delete(key))
  inFlight.set(key, p)
  return p
}

// ─── Core fetch ───────────────────────────────────────────────────────────────
// Two modes controlled by `useDataCache`:
//
// useDataCache=true  (static routes — /api/market):
//   Uses `next: { revalidate: N }` — Next.js persists this response in the
//   Data Cache across Vercel function instances. NO signal (incompatible).
//   This is the primary cross-instance cache mechanism.
//
// useDataCache=false (dynamic routes — /api/stocks, /api/history):
//   Uses `cache: "no-store"` with AbortController timeout.
//   Relies on module-level Map for within-instance caching only.
//
// URL is built manually (not URLSearchParams) to preserve "/" in BTC/USD.

export interface TDResult { data: any | null; rateLimited: boolean; error: string | null }

export async function tdFetch(
  path: string,
  params: Record<string, string>,
  options: { ttlSeconds?: number; useDataCache?: boolean } = {}
): Promise<TDResult> {
  const apiKey = process.env.TWELVE_DATA_API_KEY
  if (!apiKey) return { data: null, rateLimited: false, error: "TWELVE_DATA_API_KEY not set" }

  if (isRateLimited()) {
    return { data: null, rateLimited: true, error: "Quota exhausted — in cooldown" }
  }

  const qs = Object.entries({ ...params, apikey: apiKey })
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
  const url = `${TD_BASE}${path}?${qs}`

  const { ttlSeconds = 300, useDataCache = false } = options

  try {
    let res: Response

    if (useDataCache) {
      // Static route mode: no signal, use Next.js Data Cache
      // This response is shared across ALL Vercel instances for ttlSeconds
      res = await fetch(url, { next: { revalidate: ttlSeconds } })
    } else {
      // Dynamic route mode: AbortController timeout, no cross-instance cache
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12_000)
      try {
        res = await fetch(url, { cache: "no-store", signal: ctrl.signal })
      } finally {
        clearTimeout(timer)
      }
    }

    if (res.status === 429) {
      triggerCooldown("HTTP 429")
      return { data: null, rateLimited: true, error: "Rate limited (HTTP 429)" }
    }
    if (!res.ok) return { data: null, rateLimited: false, error: `HTTP ${res.status}` }

    const json = await res.json()

    // Twelve Data quota errors arrive as HTTP 200 with an error body
    const bodyMsg = String(json?.message ?? "").toLowerCase()
    if (
      json?.code === 429 ||
      (json?.status === "error" && (
        bodyMsg.includes("api credits") ||
        bodyMsg.includes("rate limit") ||
        bodyMsg.includes("run out") ||
        bodyMsg.includes("quota")
      ))
    ) {
      triggerCooldown(`body: ${String(json.message).slice(0, 60)}`)
      return { data: null, rateLimited: true, error: json.message }
    }

    if (json?.code >= 400 && json?.message) {
      return { data: null, rateLimited: false, error: json.message }
    }

    return { data: json, rateLimited: false, error: null }

  } catch (err: any) {
    const msg = err?.name === "AbortError" ? "Request timed out" : (err?.message ?? "Unknown error")
    return { data: null, rateLimited: false, error: msg }
  }
}

// ─── Quotes ───────────────────────────────────────────────────────────────────
// All symbols in ONE comma-separated request — 1 TD call regardless of count.
// For static routes (market): useDataCache=true, TTL 10 min cross-instance
// For dynamic routes (stocks): useDataCache=false, TTL 10 min module-cache only

export interface TDQuote {
  symbol: string; name: string; price: number; change: number; changePct: number
  open: number; high: number; low: number; prevClose: number; volume: number
  week52High: number; week52Low: number
}

export async function fetchQuotes(
  symbols: string[],
  useDataCache = false
): Promise<{ quotes: Record<string, TDQuote>; rateLimited: boolean }> {
  const cacheKey = `td:quotes:${symbols.slice().sort().join(",")}`
  const cached = cacheGet(cacheKey)
  if (cached) return { quotes: cached, rateLimited: false }

  return dedupe(`quotes:${cacheKey}`, async () => {
    const { data, rateLimited, error } = await tdFetch("/quote", {
      symbol: symbols.join(","),
      interval: "1day",
    }, { ttlSeconds: 600, useDataCache })

    if (rateLimited) return { quotes: cacheGetStale(cacheKey) ?? {}, rateLimited: true }
    if (error || !data) return { quotes: cacheGetStale(cacheKey) ?? {}, rateLimited: false }

    const raw: Record<string, any> = symbols.length === 1 ? { [symbols[0]]: data } : data
    const quotes: Record<string, TDQuote> = {}

    for (const [sym, q] of Object.entries(raw)) {
      if (!q || typeof q !== "object") continue
      const qd = q as any
      if (qd.code >= 400 || qd.status === "error") continue

      const p    = parseFloat(qd.close ?? "0")
      const prev = parseFloat(qd.previous_close ?? "0")
      const change    = parseFloat(qd.change ?? String(p - prev))
      const changePct = parseFloat(String(qd.percent_change ?? "0").replace("%", ""))
      const w52 = qd.fifty_two_week ?? {}

      quotes[sym] = {
        symbol: sym, name: qd.name ?? sym,
        price:      isNaN(p)         ? 0 : p,
        change:     isNaN(change)    ? 0 : change,
        changePct:  isNaN(changePct) ? 0 : changePct,
        open:       parseFloat(qd.open ?? "0") || 0,
        high:       parseFloat(qd.high ?? "0") || 0,
        low:        parseFloat(qd.low  ?? "0") || 0,
        prevClose:  isNaN(prev) ? 0 : prev,
        volume:     parseInt(qd.volume ?? "0", 10) || 0,
        week52High: parseFloat(w52.high ?? "0") || 0,
        week52Low:  parseFloat(w52.low  ?? "0") || 0,
      }
    }

    if (Object.keys(quotes).length > 0) cacheSet(cacheKey, quotes, 600)
    return { quotes, rateLimited: false }
  })
}

// ─── Time series ──────────────────────────────────────────────────────────────
// One symbol per call. Always dynamic (no cross-instance cache).
// Callers MUST call sequentially — never in parallel — to stay under rate limits.
// Cache TTL: 24h module-level (daily bars change once at market close).

export interface Bar { date: string; close: number }

export async function fetchTimeSeries(symbol: string): Promise<{
  bars: Bar[]; rateLimited: boolean
}> {
  const cacheKey = `td:ts:${symbol}`
  const cached = cacheGet(cacheKey)
  if (cached) return { bars: cached, rateLimited: false }

  return dedupe(`ts:${symbol}`, async () => {
    const { data, rateLimited, error } = await tdFetch("/time_series", {
      symbol,
      interval:   "1day",
      outputsize: "5000",
      order:      "ASC",
    }, { ttlSeconds: 86400, useDataCache: false })

    if (rateLimited) return { bars: cacheGetStale(cacheKey) ?? [], rateLimited: true }
    if (error || !data) return { bars: cacheGetStale(cacheKey) ?? [], rateLimited: false }

    const bars: Bar[] = (data?.values ?? [])
      .map((v: any) => ({
        date:  String(v.datetime ?? "").split(" ")[0],
        close: parseFloat(v.close ?? "0"),
      }))
      .filter((b: Bar) => b.date.length === 10 && b.close > 0)
      .sort((a: Bar, b: Bar) => a.date.localeCompare(b.date))

    if (bars.length) cacheSet(cacheKey, bars, 86400)
    return { bars, rateLimited: false }
  })
}

// ─── News ─────────────────────────────────────────────────────────────────────
// One symbol per call. TD /news does not accept comma-separated lists.
// Cache TTL: 30 min.

export interface NewsItem {
  title: string; url: string; source: string; time: string; desc: string
}

export async function fetchNews(symbol: string, limit = 5): Promise<NewsItem[]> {
  const sym = symbol.split(",")[0].trim()
  const cacheKey = `td:news:${sym}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached

  return dedupe(`news:${sym}`, async () => {
    const { data, rateLimited } = await tdFetch("/news", {
      symbol: sym,
      outputsize: String(limit),
    }, { ttlSeconds: 1800, useDataCache: false })

    if (rateLimited || !data) return cacheGetStale(cacheKey) ?? []

    const items: NewsItem[] = (Array.isArray(data) ? data : [])
      .slice(0, limit)
      .map((n: any) => {
        let time = ""
        const pub = n.published_datetime ?? n.datetime ?? n.published_at ?? ""
        if (pub) { try { time = new Date(pub).toISOString() } catch { time = "" } }
        return {
          title:  String(n.title ?? "").trim(),
          url:    String(n.url ?? n.link ?? "#"),
          source: String(n.source ?? "Twelve Data"),
          time,
          desc:   String(n.summary ?? n.description ?? "").slice(0, 160),
        }
      })
      .filter((n: NewsItem) => n.title.length > 0)

    if (items.length) cacheSet(cacheKey, items, 1800)
    return items
  })
}

// ─── Return calculations ──────────────────────────────────────────────────────

function findBase(bars: Bar[], targetDate: string): number | null {
  let base: number | null = null
  for (const b of bars) {
    if (b.date <= targetDate) base = b.close
    else break
  }
  return base
}

function retPct(bars: Bar[], price: number, targetDate: string): number | null {
  const base = findBase(bars, targetDate)
  if (!base || base <= 0) return null
  return ((price - base) / base) * 100
}

export function computeReturns(bars: Bar[], price: number) {
  if (!bars.length) return { w1: null, m1: null, ytd: null, y1: null, y5: null }
  const latest = bars[bars.length - 1].date
  const off = (n: number, u: "d" | "m" | "y") => {
    const dt = new Date(latest)
    if (u === "d") dt.setDate(dt.getDate() - n)
    if (u === "m") dt.setMonth(dt.getMonth() - n)
    if (u === "y") dt.setFullYear(dt.getFullYear() - n)
    return dt.toISOString().split("T")[0]
  }
  return {
    w1:  retPct(bars, price, off(7, "d")),
    m1:  retPct(bars, price, off(1, "m")),
    ytd: retPct(bars, price, latest.slice(0, 4) + "-01-01"),
    y1:  retPct(bars, price, off(1, "y")),
    y5:  retPct(bars, price, off(5, "y")),
  }
}
