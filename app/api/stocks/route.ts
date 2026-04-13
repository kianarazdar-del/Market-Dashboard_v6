/**
 * GET /api/stocks?symbols=AMZN,TSLA,...
 * Powers My Stocks, Watch List, and Tech & AI tabs.
 *
 * DYNAMIC ROUTE — reads searchParams, so Next.js Data Cache is NOT available
 * for inner fetch() calls. Module-level cache is the only cross-request help here,
 * but only within the same warm Vercel instance.
 *
 * COLD-START COST: 1 TD request (batch /quote for all symbols).
 * History and sparklines are NOT fetched here. They load lazily via
 * /api/history?symbol=X only when a user expands a row in the table.
 *
 * This means:
 *   - First tab open: 1 TD call (quotes)
 *   - Expanding a row: 1 TD call (history for that symbol, cached 24h)
 *   - Previously: 1 + N TD calls on every cold start, where N = number of symbols
 *
 * The UI already handles null returns gracefully:
 *   ReturnBadge({ v: null }) → renders "N/A" badge (no error)
 *   Spark({ data: [] }) → renders empty placeholder (no error)
 * So returning empty spark/returns on initial load is invisible to the user
 * until they expand a row, at which point history loads and the chart appears.
 *
 * Rate-limit fallback: stale full-result cache served if quota exhausted.
 */
import { NextRequest, NextResponse } from "next/server"
import { fetchQuotes, cacheGet, cacheSet, cacheGetStale, isRateLimited } from "@/lib/twelvedata"

const NAMES: Record<string, string> = {
  AMZN:"Amazon", TEM:"Tempus AI", INTC:"Intel", VOO:"Vanguard S&P 500 ETF",
  QQQM:"Invesco Nasdaq-100 ETF", VST:"Vistra Corp", TSLA:"Tesla",
  SMCI:"Super Micro Computer", PLTR:"Palantir", NVDA:"NVIDIA",
  MSFT:"Microsoft", GOOGL:"Alphabet (Google)", META:"Meta Platforms",
  AMD:"Advanced Micro Devices", ADBE:"Adobe", CRM:"Salesforce",
  ORCL:"Oracle", AVGO:"Broadcom",
}

const DESCRIPTIONS: Record<string, string> = {
  AMZN: "World's largest e-commerce company and cloud provider (AWS). Advertising is a major and fast-growing profit driver.",
  TEM:  "Applies AI to healthcare — particularly oncology and genomics — helping doctors make better treatment decisions.",
  INTC: "Largest U.S. chip company by revenue. Undergoing a major transformation to rebuild its manufacturing competitiveness.",
  VOO:  "Tracks the S&P 500 — 500 large U.S. companies. One of the world's lowest-cost index funds.",
  QQQM: "Tracks the Nasdaq-100 — 100 largest non-financial Nasdaq companies. Heavy tech exposure.",
  VST:  "Major U.S. power generator with nuclear and natural gas assets. Increasingly viewed as an AI data center power play.",
  TSLA: "World's leading EV maker, plus energy storage and solar. CEO Elon Musk's actions significantly move the stock.",
  SMCI: "Makes high-performance servers for AI and data center workloads. Tightly tied to the GPU/AI build-out.",
  PLTR: "AI-powered data analytics platforms for government and enterprise. AIP is its key commercial growth product.",
  NVDA: "Designs GPUs that power AI training. The H100 and Blackwell chips made NVIDIA the defining AI infrastructure company.",
  MSFT: "Cloud (Azure), Office 365, and deep OpenAI partnership. Copilot AI is being embedded across all products.",
  GOOGL:"Google parent — search dominates revenue, but Google Cloud is growing fast. Racing to integrate AI everywhere.",
  META: "Facebook, Instagram, WhatsApp. Investing heavily in AI ad targeting and the metaverse via Reality Labs.",
  AMD:  "CPUs and GPUs competing with Intel and NVIDIA. MI300X AI accelerators are gaining enterprise traction.",
  ADBE: "Creative software (Photoshop, Premiere, Acrobat). Firefly AI is being integrated across Creative Cloud.",
  CRM:  "World's leading CRM platform. Einstein AI and Agentforce are central to automating enterprise workflows.",
  ORCL: "Enterprise databases, cloud infra, and business apps. OCI growing fast, partly driven by AI workload demand.",
  AVGO: "Diversified semiconductor company — networking, storage, wireless chips. Added major software business via VMware.",
}

const TTL_RESULT = 600 // 10 min module-level cache for assembled quote result

export async function GET(req: NextRequest) {
  if (!process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({
      error: "TWELVE_DATA_API_KEY not configured — add it in Vercel Environment Variables. Free key at twelvedata.com",
      data: [], ts: Date.now(),
    }, { status: 503 })
  }

  const raw = req.nextUrl.searchParams.get("symbols") ?? ""
  const symbols = raw.split(",").map(s => s.trim().toUpperCase()).filter(Boolean)
  if (!symbols.length) return NextResponse.json({ error: "no symbols", data: [] }, { status: 400 })

  const resultKey = `td:stocks:${symbols.slice().sort().join(",")}`

  // ── 1. Module-level cache hit ─────────────────────────────────────────────
  const fullHit = cacheGet(resultKey)
  if (fullHit) return NextResponse.json({ data: fullHit, ts: Date.now(), cached: true })

  // ── 2. In cooldown — serve stale ─────────────────────────────────────────
  if (isRateLimited()) {
    const stale = cacheGetStale(resultKey)
    return NextResponse.json({
      data:        stale ?? [],
      ts:          Date.now(),
      rateLimited: true,
      warning:     "Twelve Data quota exhausted — showing last cached data.",
    })
  }

  // ── 3. Batch quotes — 1 TD call for all symbols ───────────────────────────
  // useDataCache=false because this is a dynamic route (searchParams).
  // Next.js would ignore revalidate here anyway.
  const { quotes: quoteMap, rateLimited } = await fetchQuotes(symbols, false)

  if (rateLimited) {
    const stale = cacheGetStale(resultKey)
    return NextResponse.json({
      data:        stale ?? [],
      ts:          Date.now(),
      rateLimited: true,
      warning:     "Twelve Data quota exhausted — showing last cached data.",
    })
  }

  // ── 4. Assemble results — NO history fetch ────────────────────────────────
  // spark:[]  → Spark component renders empty placeholder (no crash, no visual error)
  // returns:{w1:null,...} → ReturnBadge renders "N/A" (no crash, no visual error)
  // week52High/Low from quote data directly — no history needed for these
  // History is loaded lazily via /api/history?symbol=X when a row is expanded
  const results = symbols.map(sym => {
    const q = quoteMap[sym]
    return {
      symbol:     sym,
      name:       NAMES[sym]        ?? q?.name ?? sym,
      desc:       DESCRIPTIONS[sym] ?? "",
      price:      q?.price     ?? 0,
      change:     q?.change    ?? 0,
      changePct:  q?.changePct ?? 0,
      high:       q?.high      ?? 0,
      low:        q?.low       ?? 0,
      week52High: q?.week52High ?? 0,
      week52Low:  q?.week52Low  ?? 0,
      marketCap:  null,
      pe:         null,
      volume:     q?.volume ?? null,
      sector:     null,
      returns:    { w1: null, m1: null, ytd: null, y1: null, y5: null },
      spark:      [],   // populated lazily via /api/history on row expand
      news:       [],   // populated lazily via /api/news on row expand
    }
  })

  cacheSet(resultKey, results, TTL_RESULT)
  return NextResponse.json({ data: results, ts: Date.now(), cached: false })
}
