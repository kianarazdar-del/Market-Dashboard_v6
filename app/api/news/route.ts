/**
 * GET /api/news?symbol=AAPL
 *
 * Lazy news endpoint — called by StockDetail when a row is expanded.
 * Moving news out of /api/stocks initial load eliminates N concurrent
 * requests (one per symbol) from the cold-start burst.
 *
 * fetchNews() handles its own 30-min cache internally.
 * This route adds no extra caching on top — it's just a pass-through.
 * Always returns { news: [] } as the safe fallback — never errors.
 */
import { NextRequest, NextResponse } from "next/server"
import { fetchNews } from "@/lib/twelvedata"

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim().toUpperCase() ?? ""

  // Return empty array gracefully if no symbol or no API key configured
  if (!symbol || !process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({ news: [] })
  }

  try {
    const news = await fetchNews(symbol, 5)
    return NextResponse.json({ news })
  } catch {
    return NextResponse.json({ news: [] })
  }
}
