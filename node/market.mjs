// Live FX market data, venue instrument selector, spread guard, and hourly history manager.

import { BASE_PAIRS, MAX_OPEN_SPREAD_BPS } from './slot.mjs';

export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TV_TICKER_TO_PAIR = {
  'FX:EURUSD': 'EUR-USD',
  'FX:GBPUSD': 'GBP-USD',
  'FX:AUDUSD': 'AUD-USD',
  'FX:USDCAD': 'USD-CAD',
  'FX:USDCHF': 'USD-CHF',
  'FX:USDJPY': 'USD-JPY',
  'FX:EURJPY': 'EUR-JPY',
  'FX:EURGBP': 'EUR-GBP',
  'FX:USDMXN': 'USD-MXN',
};

const KRAKEN_PAIR_MAP = {
  'EUR/USD': 'EUR-USD',
  'GBP/USD': 'GBP-USD',
  'AUD/USD': 'AUD-USD',
  'USD/CAD': 'USD-CAD',
  'USD/CHF': 'USD-CHF',
};

export function basePairOfSymbol(symbol) {
  return String(symbol || '').split('.')[0].toUpperCase();
}

export function venueOfSymbol(symbol) {
  const parts = String(symbol || '').split('.');
  return parts.length > 1 ? parts[1].toUpperCase() : '';
}

/**
 * Refresh live tradable FX instrument catalog from predicted.gg.
 * Never hardcodes availability; respects dynamic daily listings/delistings and close_only flags.
 */
export async function refreshFxInstruments(client) {
  const doc = await client.get('/v1/instruments?asset_class=fx');
  const items = Array.isArray(doc?.items) ? doc.items : Array.isArray(doc) ? doc : [];
  const bySymbol = new Map();
  const byPair = new Map();

  for (const raw of items) {
    if (!raw?.symbol) continue;
    const symbol = String(raw.symbol);
    const pair = basePairOfSymbol(symbol);
    const venue = String(raw.venue || venueOfSymbol(symbol)).toUpperCase();
    const info = {
      symbol,
      pair,
      venue,
      quoteCurrency: String(raw.quote_currency || pair.split('-')[1] || 'USD'),
      minQty: Number(raw.min_qty ?? 1),
      qtyIncrement: Number(raw.qty_increment ?? 1),
      priceIncrement: Number(raw.price_increment ?? 0.00001),
      tradable: Boolean(raw.tradable),
      closeOnly: Boolean(raw.close_only),
      status: String(raw.status || 'active'),
    };
    bySymbol.set(symbol, info);
    if (!byPair.has(pair)) byPair.set(pair, []);
    byPair.get(pair).push(info);
  }

  return { bySymbol, byPair, refreshedAt: Date.now() };
}

/**
 * Choose best execution symbol for a canonical currency pair.
 * Prefers MASSIVE_FX (100,000 top-of-book depth, zero depth-walk slippage),
 * falling back to KRAKEN only if MASSIVE_FX is unlisted or non-tradable.
 */
export function resolveActiveSymbol(pair, catalog) {
  const candidates = catalog?.byPair?.get(pair) ?? [];
  const openable = candidates.filter(
    (c) => c.tradable && !c.closeOnly && c.status === 'active',
  );
  const massive = openable.find((c) => c.venue === 'MASSIVE_FX');
  if (massive) return massive;
  const kraken = openable.find((c) => c.venue === 'KRAKEN');
  if (kraken) return kraken;
  return openable[0] ?? null;
}

/**
 * Compute USD notional value of 1 unit of base currency for any FX pair.
 */
export function unitValueUsd(symbolOrPair, midPrices) {
  const pair = basePairOfSymbol(symbolOrPair);
  const [base, quote] = pair.split('-');
  if (base === 'USD') return 1.0;
  if (quote === 'USD') {
    const px = midPrices.get(pair);
    if (!Number.isFinite(px) || px <= 0) {
      throw new Error(`Missing USD quote price for ${pair}`);
    }
    return px;
  }
  const baseUsd = midPrices.get(`${base}-USD`);
  if (!Number.isFinite(baseUsd) || baseUsd <= 0) {
    throw new Error(`Missing ${base}-USD conversion price for cross ${pair}`);
  }
  return baseUsd;
}

/**
 * Round quantity down to instrument's exact qty_increment and format cleanly.
 */
export function floorQtyToIncrement(qty, qtyIncrement) {
  if (!Number.isFinite(qty) || qty <= 0) return '0';
  const inc = Number.isFinite(qtyIncrement) && qtyIncrement > 0 ? qtyIncrement : 1;
  const steps = Math.floor(qty / inc + 1e-9);
  if (steps <= 0) return '0';
  const val = steps * inc;
  if (inc >= 1) return String(Math.round(val));
  const decimals = Math.min(8, Math.max(0, Math.round(-Math.log10(inc))));
  return val.toFixed(decimals).replace(/\.?0+$/, '');
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 12_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'user-agent': BROWSER_UA,
      accept: 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  }
  return res.json();
}

/**
 * Fetch real-time quotes, bid/ask spreads, and multi-timeframe indicators from TradingView FX scanner,
 * with automatic fallback to Kraken public ticker and predicted.gg recent mark prices.
 */
export async function fetchLiveMarketSnapshot(baseUrl = 'https://api.predicted.gg') {
  const quotes = new Map();
  let dxy = null;

  // 1. Primary: TradingView global FX scanner (all 9 pairs + DXY in a single fast call)
  try {
    const tickers = ['TVC:DXY', ...Object.keys(TV_TICKER_TO_PAIR)];
    const body = {
      symbols: { tickers },
      columns: ['close', 'bid', 'ask', 'change|15', 'change|60', 'RSI|15', 'RSI|60', 'ADX|60', 'ATR|60'],
    };
    const doc = await fetchJsonWithTimeout('https://scanner.tradingview.com/global/scan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    for (const row of doc?.data ?? []) {
      const sym = row?.s;
      const d = row?.d ?? [];
      const close = Number(d[0]);
      const bid = Number(d[1]);
      const ask = Number(d[2]);
      if (sym === 'TVC:DXY' && Number.isFinite(close) && close > 0) {
        dxy = {
          price: close,
          change15: Number(d[3] ?? 0),
          change60: Number(d[4] ?? 0),
          rsi60: Number(d[6] ?? 50),
          adx60: Number(d[7] ?? 20),
        };
        continue;
      }
      const pair = TV_TICKER_TO_PAIR[sym];
      if (!pair) continue;
      const hasBook = Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid;
      const mid = hasBook ? (bid + ask) / 2 : close;
      if (!Number.isFinite(mid) || mid <= 0) continue;
      const spreadBps = hasBook ? ((ask - bid) / mid) * 10_000 : null;
      quotes.set(pair, {
        pair,
        mid,
        bid: hasBook ? bid : mid,
        ask: hasBook ? ask : mid,
        spreadBps,
        change15: Number(d[3] ?? 0),
        change60: Number(d[4] ?? 0),
        rsi15: Number(d[5] ?? 50),
        rsi60: Number(d[6] ?? 50),
        adx60: Number(d[7] ?? 20),
        atr60: Number(d[8] ?? 0),
        source: 'tradingview',
        at: Date.now(),
      });
    }
  } catch (err) {
    console.warn(`[market] TradingView scanner failed, using fallbacks: ${err.message}`);
  }

  // 2. Fallback A: Kraken public ticker for missing majors
  const missingMajors = Object.values(KRAKEN_PAIR_MAP).filter((p) => !quotes.has(p));
  if (missingMajors.length > 0) {
    try {
      const q = missingMajors.map((p) => p.replace('-', '')).join(',');
      const kr = await fetchJsonWithTimeout(
        `https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${q}`,
      );
      for (const [kPair, pair] of Object.entries(KRAKEN_PAIR_MAP)) {
        if (quotes.has(pair)) continue;
        const tk = kr?.result?.[kPair];
        const bid = Number(tk?.b?.[0]);
        const ask = Number(tk?.a?.[0]);
        if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid) {
          const mid = (bid + ask) / 2;
          quotes.set(pair, {
            pair,
            mid,
            bid,
            ask,
            spreadBps: ((ask - bid) / mid) * 10_000,
            source: 'kraken',
            at: Date.now(),
          });
        }
      }
    } catch (err) {
      console.warn(`[market] Kraken fallback failed: ${err.message}`);
    }
  }

  // 3. Fallback B: predicted.gg 1d chart mark prices (only for marking/closing; spreadBps stays null so opens are blocked)
  const stillMissing = BASE_PAIRS.filter((p) => !quotes.has(p));
  if (stillMissing.length > 0) {
    await Promise.all(
      stillMissing.map(async (pair) => {
        try {
          const doc = await fetchJsonWithTimeout(
            `${baseUrl.replace(/\/+$/, '')}/v1/assets/fx/${pair}.MASSIVE_FX/prices?window=1d`,
          );
          const pts = doc?.points ?? [];
          const last = pts[pts.length - 1];
          const mid = Number(last?.price);
          if (Number.isFinite(mid) && mid > 0) {
            quotes.set(pair, {
              pair,
              mid,
              bid: mid,
              ask: mid,
              spreadBps: null, // Unknown live spread -> blocks blind opening!
              source: 'predicted_mark',
              at: Date.now(),
            });
          }
        } catch {
          // Ignore single fallback failure
        }
      }),
    );
  }

  return { quotes, dxy, fetchedAt: Date.now() };
}

/**
 * Spread Gate (Hard Rule 2): reject opening new/increased positions when spread is wide or unverified.
 */
export function isSpreadSafeForOpen(pair, quote) {
  if (!quote || !Number.isFinite(quote.mid) || quote.mid <= 0) {
    return { ok: false, reason: 'missing_quote' };
  }
  if (quote.spreadBps === null || !Number.isFinite(quote.spreadBps) || quote.spreadBps < 0) {
    return { ok: false, reason: 'unverified_spread' };
  }
  const limit = MAX_OPEN_SPREAD_BPS[pair] ?? 5.0;
  if (quote.spreadBps > limit) {
    return { ok: false, reason: `wide_spread(${quote.spreadBps.toFixed(2)}>${limit}bps)` };
  }
  return { ok: true, reason: 'ok' };
}

/**
 * Check if a UTC Date falls in FX weekend closure (Fri 22:00 UTC .. Sun 22:00 UTC).
 */
export function isFxWeekendUtc(date) {
  const wd = date.getUTCDay(); // 0=Sun .. 5=Fri, 6=Sat
  const hr = date.getUTCHours();
  return (wd === 5 && hr >= 22) || wd === 6 || (wd === 0 && hr < 22);
}

/**
 * Bootstrap ~30 days of active hourly FX close bars from predicted.gg so strategies have full history on tick 0.
 */
export async function bootstrapHourlyHistory(baseUrl = 'https://api.predicted.gg') {
  const history = new Map();
  await Promise.all(
    BASE_PAIRS.map(async (pair) => {
      try {
        const doc = await fetchJsonWithTimeout(
          `${baseUrl.replace(/\/+$/, '')}/v1/assets/fx/${pair}.MASSIVE_FX/prices?window=30d`,
          {},
          15_000,
        );
        const pts = doc?.points ?? [];
        const byHour = new Map();
        for (const pt of pts) {
          const dt = new Date(pt.at);
          const px = Number(pt.price);
          if (Number.isNaN(dt.getTime()) || !Number.isFinite(px) || px <= 0) continue;
          if (isFxWeekendUtc(dt)) continue;
          const hourKey = Math.floor(dt.getTime() / 3_600_000) * 3_600_000;
          byHour.set(hourKey, px);
        }
        const sorted = [...byHour.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([ts, close]) => ({ ts, close }));
        history.set(pair, sorted);
      } catch (err) {
        console.warn(`[market] history bootstrap failed for ${pair}: ${err.message}`);
        history.set(pair, []);
      }
    }),
  );
  return history;
}

/**
 * Append or update the latest active hourly bar using live quotes.
 */
export function updateHourlyHistory(history, quotes, nowMs = Date.now()) {
  const hourBucket = Math.floor(nowMs / 3_600_000) * 3_600_000;
  for (const pair of BASE_PAIRS) {
    const q = quotes.get(pair);
    if (!q || !Number.isFinite(q.mid) || q.mid <= 0) continue;
    let bars = history.get(pair);
    if (!bars) {
      bars = [];
      history.set(pair, bars);
    }
    const last = bars[bars.length - 1];
    if (last && last.ts === hourBucket) {
      last.close = q.mid;
    } else {
      bars.push({ ts: hourBucket, close: q.mid });
      if (bars.length > 600) bars.shift();
    }
  }
}
