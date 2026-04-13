/**
 * GET /api/fred
 * Real Estate tab — FRED housing data + news.
 *
 * FRED is not a rate-limit source (generous free tier).
 * Env var: FRED_API_KEY (matches Vercel environment variable exactly).
 *
 * Cache TTLs:
 *   FRED series: 6 h  — data is published monthly; no need to re-fetch hourly
 *   News:        30 min
 *
 * Response shape (always valid JSON):
 *   { caseShiller: [...] | null, mortgage: [...] | null, news: [...], ts, error?, cached? }
 * The UI handles null caseShiller/mortgage gracefully (shows no chart).
 */
import { NextResponse } from "next/server"
import { cacheGet, cacheSet, cacheGetStale } from "@/lib/twelvedata"

const TTL_FRED = 6 * 3600 // 6 h — FRED data is monthly
const TTL_NEWS = 1800     // 30 min

async function fredFetch(seriesId: string, apiKey: string, limit = 120) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${apiKey}&file_type=json&sort_order=desc&limit=${limit}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12_000)
  try {
    const res = await fetch(url, { cache: "no-store", signal: ctrl.signal })
    if (!res.ok) throw new Error(`FRED ${res.status}`)
    const json = await res.json()
    return (json?.observations ?? [])
      .filter((o: any) => o.value !== ".")
      .map((o: any) => ({ date: o.date, value: parseFloat(o.value) }))
      .reverse() // ascending for charts
  } finally {
    clearTimeout(timer)
  }
}

async function fetchRealEstateNews(): Promise<any[]> {
  const key = "re:news"
  const hit = cacheGet(key)
  if (hit) return hit

  // Try HousingWire RSS
  try {
    const res = await fetch("https://www.housingwire.com/feed/", {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/rss+xml" },
      cache: "no-store",
    })
    const text = await res.text()
    const blocks = text.match(/<item[\s\S]*?<\/item>/gi) ?? []
    const items = blocks.slice(0, 8).map(b => {
      const title = b.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)?.[1]?.trim() ?? ""
      const link  = b.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim() ?? "#"
      const pub   = b.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1]?.trim() ?? ""
      const desc  = b.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/)?.[1]
        ?.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#\d+;/g, "").trim().slice(0, 180) ?? ""
      return {
        title: title.replace(/&amp;/g, "&").replace(/&#8217;/g, "'"),
        url: link, source: "HousingWire",
        time: pub ? new Date(pub).toISOString() : "",
        desc,
      }
    }).filter(i => i.title)
    if (items.length) { cacheSet(key, items, TTL_NEWS); return items }
  } catch {}

  // Fallback: Yahoo Finance real estate search (no API key required)
  try {
    const res = await fetch(
      "https://query1.finance.yahoo.com/v1/finance/search?q=real+estate+housing+market&newsCount=8&quotesCount=0",
      { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://finance.yahoo.com/" }, cache: "no-store" }
    )
    const json = await res.json()
    const items = (json?.news ?? []).slice(0, 8).map((n: any) => ({
      title:  n.title ?? "",
      url:    n.link  ?? "#",
      source: n.publisher ?? "Yahoo Finance",
      time:   n.providerPublishTime ? new Date(n.providerPublishTime * 1000).toISOString() : "",
      desc:   "",
    })).filter((n: any) => n.title)
    if (items.length) cacheSet(key, items, TTL_NEWS)
    return items
  } catch { return [] }
}

export async function GET() {
  // Reads FRED_API_KEY — must match exactly what is set in Vercel env vars
  const fredKey = process.env.FRED_API_KEY

  // Always fetch news regardless of fredKey — news works without FRED
  const news = await fetchRealEstateNews()

  if (!fredKey) {
    return NextResponse.json({
      error: "FRED_API_KEY not set — add it in Vercel Environment Variables for housing charts. Free key at fred.stlouisfed.org",
      caseShiller: null,
      mortgage:    null,
      news,
      ts: Date.now(),
    })
  }

  const csCached = cacheGet("fred:cs")
  const mgCached = cacheGet("fred:mg")
  if (csCached && mgCached) {
    return NextResponse.json({ caseShiller: csCached, mortgage: mgCached, news, ts: Date.now(), cached: true })
  }

  try {
    const [caseShiller, mortgage] = await Promise.all([
      csCached ?? fredFetch("CSUSHPINSA",   fredKey, 120),
      mgCached ?? fredFetch("MORTGAGE30US", fredKey, 104),
    ])
    if (caseShiller.length) cacheSet("fred:cs", caseShiller, TTL_FRED)
    if (mortgage.length)    cacheSet("fred:mg", mortgage,    TTL_FRED)
    return NextResponse.json({ caseShiller, mortgage, news, ts: Date.now() })
  } catch (err: any) {
    // Always return stale data rather than null — UI shows charts from last-good fetch
    return NextResponse.json({
      caseShiller: cacheGetStale("fred:cs") ?? null,
      mortgage:    cacheGetStale("fred:mg") ?? null,
      news,
      error: `FRED fetch failed: ${err.message}`,
      ts: Date.now(),
    })
  }
}
