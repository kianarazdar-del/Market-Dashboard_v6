/**
 * GET /api/market — Market Overview tab
 *
 * STATIC ROUTE — no dynamic request params.
 * This means Next.js Data Cache works here via fetch(..., { next: { revalidate } }).
 * The batch /quote response for all 9 symbols is cached at the CDN/edge level for
 * 10 minutes and shared across ALL concurrent Vercel function instances.
 *
 * Cold-start cost: 1 TD request (the /quote batch).
 * Warm cost (within 10-min window): 0 TD requests.
 *
 * Sparklines are intentionally NOT fetched here. They are decorative mini-charts
 * and not worth spending quota on. The UI renders without them (just no spark line
 * in the index cards, which the Spark component already handles gracefully).
 *
 * Rate-limit fallback: if TD returns quota-exhausted, every piece of stale
 * module-cache data is served. The amber banner appears but data is visible.
 */
import { NextResponse } from "next/server"
import { fetchQuotes, cacheGet, cacheSet, cacheGetStale, isRateLimited } from "@/lib/twelvedata"

const ALL_SYMBOLS = ["SPX", "IXIC", "DJI", "RUT", "VXX", "TLT", "BTC/USD", "ETH/USD", "USOIL"]

const NAMES: Record<string, string> = {
  SPX:       "S&P 500",
  IXIC:      "Nasdaq Composite",
  DJI:       "Dow Jones",
  RUT:       "Russell 2000",
  VXX:       "Volatility (VXX)",
  TLT:       "20-Yr Treasury (TLT)",
  "BTC/USD": "Bitcoin",
  "ETH/USD": "Ethereum",
  USOIL:     "Crude Oil (WTI)",
}

const CATEGORY: Record<string, string> = {
  SPX: "index", IXIC: "index", DJI: "index", RUT: "index",
  VXX: "macro", TLT: "macro",
  "BTC/USD": "crypto", "ETH/USD": "crypto",
  USOIL: "oil",
}

const KEY_QUOTES = "td:market:quotes"
const TTL_QUOTES = 600 // 10 min module-level cache (Data Cache also holds 10 min)

export async function GET() {
  if (!process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({
      error:  "TWELVE_DATA_API_KEY not configured",
      hint:   "Add it in Vercel → Settings → Environment Variables. Free key at twelvedata.com",
      quotes: [], sparks: {}, news: [], ts: Date.now(),
    }, { status: 503 })
  }

  // ── 1. Module-level cache hit — zero network calls ────────────────────────
  const moduleQ = cacheGet(KEY_QUOTES)
  if (moduleQ) {
    return NextResponse.json({
      quotes: moduleQ, sparks: {}, news: [],
      ts: Date.now(), cached: true,
    })
  }

  // ── 2. Process is in cooldown — serve stale immediately ───────────────────
  if (isRateLimited()) {
    const stale = cacheGetStale(KEY_QUOTES) ?? []
    return NextResponse.json({
      quotes: stale, sparks: {}, news: [],
      ts: Date.now(), rateLimited: true,
      warning: "Twelve Data quota exhausted — showing last cached data.",
    })
  }

  // ── 3. Fetch quotes — 1 TD call, useDataCache=true ───────────────────────
  // useDataCache=true means Next.js caches the underlying HTTP response for
  // 10 minutes across all Vercel instances (no signal, no dynamic params).
  const { quotes: rawQ, rateLimited } = await fetchQuotes(ALL_SYMBOLS, true)

  if (rateLimited) {
    const stale = cacheGetStale(KEY_QUOTES) ?? []
    return NextResponse.json({
      quotes: stale, sparks: {}, news: [],
      ts: Date.now(), rateLimited: true,
      warning: "Twelve Data quota exhausted — showing last cached data.",
    })
  }

  if (Object.keys(rawQ).length === 0) {
    const stale = cacheGetStale(KEY_QUOTES) ?? []
    return NextResponse.json({
      quotes: stale, sparks: {}, news: [],
      ts: Date.now(),
      warning: stale.length > 0 ? "Market data refresh failed — showing cached data." : undefined,
    })
  }

  // Shape quotes array for the frontend
  const quotes = ALL_SYMBOLS.filter(sym => rawQ[sym]).map(sym => ({
    symbol:    sym,
    name:      NAMES[sym] ?? rawQ[sym].name ?? sym,
    category:  CATEGORY[sym] ?? "index",
    price:     rawQ[sym].price,
    change:    rawQ[sym].change,
    changePct: rawQ[sym].changePct,
    high:      rawQ[sym].high,
    low:       rawQ[sym].low,
    volume:    rawQ[sym].volume,
  }))

  cacheSet(KEY_QUOTES, quotes, TTL_QUOTES)

  // sparks:{} — sparklines are not fetched to preserve quota.
  // The Spark component in page.tsx checks sparks[q.symbol]?.length > 2
  // before rendering, so empty sparks simply shows no mini-chart. No visible error.
  return NextResponse.json({ quotes, sparks: {}, news: [], ts: Date.now(), cached: false })
}
