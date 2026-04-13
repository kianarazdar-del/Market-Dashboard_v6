/**
 * GET /api/history?symbol=AAPL
 *
 * Lazy history endpoint — called when the user expands a stock row.
 * Returns the spark (last 60 bars) and computed returns for one symbol.
 * Replaces the inline time_series fetching that was previously done in /api/stocks
 * on every page load, which was burning quota for data only needed on row expand.
 *
 * Cold cost: 1 TD request per symbol, cached 24h module-level.
 * Subsequent requests within 24h: 0 TD calls (served from module cache).
 *
 * Response shape:
 *   { spark: Bar[], returns: { w1, m1, ytd, y1, y5 }, week52High, week52Low, cached? }
 */
import { NextRequest, NextResponse } from "next/server"
import { fetchTimeSeries, computeReturns } from "@/lib/twelvedata"

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim().toUpperCase() ?? ""

  if (!symbol || !process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({
      spark: [], returns: { w1: null, m1: null, ytd: null, y1: null, y5: null },
      week52High: 0, week52Low: 0,
    })
  }

  try {
    const { bars, rateLimited } = await fetchTimeSeries(symbol)

    if (rateLimited || !bars.length) {
      return NextResponse.json({
        spark: [], returns: { w1: null, m1: null, ytd: null, y1: null, y5: null },
        week52High: 0, week52Low: 0, rateLimited,
      })
    }

    const lastPrice = bars[bars.length - 1]?.close ?? 0
    const spark     = bars.slice(-60)
    const returns   = computeReturns(bars, lastPrice)
    const last252   = bars.slice(-252)
    const week52High = last252.length ? Math.max(...last252.map(b => b.close)) : 0
    const week52Low  = last252.length ? Math.min(...last252.map(b => b.close)) : 0

    return NextResponse.json({ spark, returns, week52High, week52Low })
  } catch {
    return NextResponse.json({
      spark: [], returns: { w1: null, m1: null, ytd: null, y1: null, y5: null },
      week52High: 0, week52Low: 0,
    })
  }
}
