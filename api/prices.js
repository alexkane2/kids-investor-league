// Serverless function — runs on Vercel's servers, NOT in the browser.
// Your Alpaca keys stay private here (set as env vars in the Vercel dashboard).
//
// Returns three things the app needs to value each portfolio:
//
//   prices     — per ticker: { price, open, prevClose } from the snapshots
//                endpoint (latest trade, today's open, previous close)
//   base       — per ticker: the market open on the day that position was
//                bought. Most tickers use the league's start (ANCHOR_DATE);
//                anything in LATER_BUYS uses its own buy date.
//   dividends  — per ticker: every cash dividend actually paid since that
//                position was bought, each annotated with the closing price on
//                its pay date so the app can reinvest it into more shares.

const TICKERS = ["AMZN", "AVGE", "VOO", "QQQ", "SCHD", "SGOV", "GDX", "AVSC", "TSLA", "SPCX", "CMG", "MCD", "TGT", "SPMO", "ANET", "GLW", "CEG", "IBM", "IMB", "IMBBY", "IMBBF"];

// Fixed starting line: the trading day the league began. "Total" gains are
// measured from this day's market open and stay anchored here permanently.
const ANCHOR_DATE = "2026-06-17";

// Positions opened after the league started. A ticker listed here is priced
// from the market open on ITS buy date instead of the anchor date, so a
// mid-league switch isn't credited with moves from before the money went in.
// It also gates dividends: you only collect one if you held through the ex-date.
//
// NOTE: buy dates are per TICKER, not per person. When two people hold the
// same ticker bought on different dates, leave the earlier one here and give
// the later holding its own `buyDate` in PORTFOLIOS (Hudson's AMZN does this).
const LATER_BUYS = {
  TSLA: "2026-09-23",  // Al's switch out of IGV/CRCL/IBIT
  SPCX: "2026-09-23",
  CMG: "2026-10-29",   // Hudson's switch out of his ETFs (his AMZN is on the holding)
  MCD: "2026-10-29",
  TGT: "2026-10-29",
  SPMO: "2026-11-30",  // Cameron's switch out of AVGE (his SCHD is on the holding,
                       // since Violet has held SCHD since the league's start)
};

const buyDateFor = ticker => LATER_BUYS[ticker] || ANCHOR_DATE;

// OTC-listed securities (foreign ADRs, mostly) are not carried on the IEX
// feed — asking for them there returns nothing at all, silently. They have to
// be requested from Alpaca's `otc` feed instead, so every market-data call is
// split into an IEX group and an OTC group and the results merged.
const OTC_TICKERS = ["IMBBY"];
const feedGroups = () => [
  { feed: "iex", symbols: TICKERS.filter(t => !OTC_TICKERS.includes(t)) },
  { feed: "otc", symbols: TICKERS.filter(t => OTC_TICKERS.includes(t)) },
].filter(g => g.symbols.length > 0);

// Market dates are US/Eastern. Using the UTC date would roll over at 8pm ET
// and start asking for a session that hasn't happened yet.
const marketToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

// Alpaca treats a daily-bar range end as exclusive, so asking for
// [date, date+1) returns exactly that one day's bar per symbol.
function nextDay(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Walks paginated market-data responses, folding each page into one accumulator.
// Pages are requested at 1000 rows, the size Alpaca's own SDK uses — a larger
// limit risks a 400, and a rejected bars call would blank out every holding.
// The page cap is a safety stop against a bad next_page_token spinning forever;
// at ~3,800 daily bars a year across these tickers it allows several years.
async function fetchAllPages(url, headers, merge) {
  const acc = {};
  let pageToken = null;
  for (let page = 0; page < 20; page++) {
    const res = await fetch(pageToken ? `${url}&page_token=${encodeURIComponent(pageToken)}` : url, { headers });
    if (!res.ok) return { ok: false, status: res.status, detail: await res.text().catch(() => ""), data: acc };
    const json = await res.json();
    merge(acc, json);
    pageToken = json?.next_page_token;
    if (!pageToken) break;
  }
  return { ok: true, data: acc };
}

// Daily bars come back ascending by timestamp. Both lookups take the first
// session ON or AFTER the target date, so a buy or pay date that lands on a
// weekend or market holiday rolls forward to the next real trading day.
const barDate = bar => String(bar?.t || "").slice(0, 10);
const openOnOrAfter = (bars, date) => {
  for (const b of bars) if (barDate(b) >= date && b.o > 0) return b.o;
  return null;
};
const closeOnOrAfter = (bars, date) => {
  for (const b of bars) if (barDate(b) >= date && b.c > 0) return b.c;
  return null;
};

export default async function handler(req, res) {
  const key = process.env.ALPACA_KEY;
  const secret = process.env.ALPACA_SECRET;

  if (!key || !secret) {
    res.status(500).json({ error: "Server missing ALPACA_KEY / ALPACA_SECRET env vars" });
    return;
  }

  const headers = {
    "APCA-API-KEY-ID": key,
    "APCA-API-SECRET-KEY": secret,
    "Accept": "application/json",
  };
  const symbols = TICKERS.join(",");
  const asOf = marketToday();

  // One snapshot call gives us, per ticker, the latest trade (current price),
  // today's daily bar (whose open `o` is today's market open) and yesterday's close.
  const snapshotUrls = feedGroups().map(g =>
    `https://data.alpaca.markets/v2/stocks/snapshots?symbols=${g.symbols.join(",")}&feed=${g.feed}`);

  // Every daily bar from the league's start through today. This one range
  // serves both purchase prices (the open on a buy date) and dividend
  // reinvestment prices (the close on a pay date).
  //
  // adjustment=split is deliberate and load-bearing: it back-adjusts splits but
  // NOT dividends. Switching to adjustment=all would fold dividends into the
  // prices themselves, and we would then count them a second time below.
  const barsUrls = feedGroups().map(g =>
    `https://data.alpaca.markets/v2/stocks/bars?symbols=${g.symbols.join(",")}&timeframe=1Day&start=${ANCHOR_DATE}&end=${nextDay(asOf)}&feed=${g.feed}&adjustment=split&limit=1000`);

  // Cash dividends declared over the same window.
  const divUrl = `https://data.alpaca.markets/v1/corporate-actions?symbols=${symbols}&types=cash_dividend&start=${ANCHOR_DATE}&end=${asOf}&limit=1000`;

  try {
    const [snapResList, barsResults, divResult] = await Promise.all([
      Promise.all(snapshotUrls.map(u => fetch(u, { headers }))),
      Promise.all(barsUrls.map(u => fetchAllPages(u, headers, (acc, json) => {
        for (const [sym, bars] of Object.entries(json?.bars || {})) {
          if (!Array.isArray(bars)) continue;
          acc[sym] = (acc[sym] || []).concat(bars);
        }
      }))),
      // Some response shapes nest the action lists under `corporate_actions`,
      // others put them at the top level — accept either.
      fetchAllPages(divUrl, headers, (acc, json) => {
        const actions = json?.corporate_actions || json || {};
        for (const d of actions.cash_dividends || []) {
          if (!d?.symbol) continue;
          acc[d.symbol] = (acc[d.symbol] || []).concat(d);
        }
      }),
    ]);

    // The IEX group is the one that matters: if it fails there are no prices at
    // all. An OTC failure only costs the OTC holdings, so it degrades instead.
    const feedErrors = {};
    const snapshots = {};
    for (let i = 0; i < snapResList.length; i++) {
      const r = snapResList[i], feed = feedGroups()[i].feed;
      if (!r.ok) {
        feedErrors[feed] = `${r.status} ${(await r.text().catch(() => "")).slice(0, 120)}`;
        if (feed === "iex") {
          res.status(r.status).json({ error: `Alpaca ${r.status}`, detail: feedErrors.iex });
          return;
        }
        continue;
      }
      const json = await r.json();
      Object.assign(snapshots, json?.snapshots || json || {});
    }

    // The multi-symbol snapshots endpoint returns a map keyed by ticker
    // (some API versions nest it under a `snapshots` key — handle both).
    const prices = {};
    for (const [ticker, snap] of Object.entries(snapshots)) {
      if (!snap || !TICKERS.includes(ticker)) continue;
      const price = snap.latestTrade?.p;
      const open = snap.dailyBar?.o;
      const prevClose = snap.prevDailyBar?.c;
      if (typeof price === "number" && price > 0) {
        prices[ticker] = {
          price,
          open: typeof open === "number" && open > 0 ? open : null,
          prevClose: typeof prevClose === "number" && prevClose > 0 ? prevClose : null,
        };
      }
    }

    if (Object.keys(prices).length === 0) {
      res.status(502).json({ error: "No prices returned from Alpaca" });
      return;
    }

    const bars = {};
    for (const r of barsResults) Object.assign(bars, r.data);

    // Purchase price per ticker: the open on its buy date. Non-fatal if the bar
    // is missing — the app shows "—" for that holding until the data lands.
    const base = {};
    const buyDates = {};
    for (const ticker of TICKERS) {
      const buyDate = buyDateFor(ticker);
      buyDates[ticker] = buyDate;
      const open = openOnOrAfter(bars[ticker] || [], buyDate);
      if (open) base[ticker] = open;
    }

    // A position bought today may not have a settled daily bar on the IEX feed
    // yet. The snapshot already carries today's open, so fall back to that.
    for (const ticker of Object.keys(LATER_BUYS)) {
      if (base[ticker] == null && prices[ticker]?.open) {
        base[ticker] = prices[ticker].open;
      }
    }

    // Dividends actually PAID since each position was bought. Two gates:
    //   ex_date >= buy date — you only collect if you held through the ex-date
    //   payable_date <= today — the cash has to have actually landed
    // Between those two dates a real brokerage shows the price drop without the
    // cash, and so does this.
    const dividends = {};
    for (const ticker of TICKERS) {
      const buyDate = buyDateFor(ticker);
      const paid = (divResult.data[ticker] || [])
        .map(d => ({
          exDate: d.ex_date,
          payDate: d.payable_date || d.ex_date,
          rate: Number(d.rate),
        }))
        .filter(d => d.exDate && d.payDate && d.rate > 0 && d.exDate >= buyDate && d.payDate <= asOf)
        .sort((a, b) => a.payDate.localeCompare(b.payDate));

      if (paid.length === 0) continue;
      dividends[ticker] = paid.map(d => ({
        ...d,
        // Reinvest at the close on the pay date. If that session hasn't closed
        // yet (a dividend paying today), fall back to the live price so the
        // cash still buys shares instead of sitting idle.
        reinvestPrice: closeOnOrAfter(bars[ticker] || [], d.payDate) || prices[ticker]?.price || null,
      }));
    }

    // Cache for 30s at the edge to avoid hammering Alpaca on rapid refreshes
    res.setHeader("Cache-Control", "public, s-maxage=30");
    res.status(200).json({
      prices,
      base,
      dividends,
      buyDates,
      asOf,
      anchorDate: ANCHOR_DATE,
      // Surfaced so a missing-dividend problem is diagnosable from the payload
      // rather than looking like every stock simply stopped paying.
      dividendsOk: divResult.ok,
      // Names any feed that refused, so a missing OTC price is diagnosable
      // rather than looking like the ticker simply stopped trading.
      feedErrors,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Unknown server error" });
  }
}
