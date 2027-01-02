// Hardened predicted.gg execution engine:
// - Browser User-Agent on every request
// - Accurate avg_cost position parsing (never cost_basis)
// - Chunked <=20% equity orders + partial-fill loop + size_cap halving backoff
// - Opposite-side close-first safety (never simultaneously long & short)
// - Verified flatten-before-freeze for daily stop / profit lock / New Year / deadline
// - Exact NY 17:00 rollover blackout, New Year 72h closeout, and final deadline closeout
// - Full-pagination tagged_orders checker + atomic persistent order sequence ledger

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BROWSER_UA,
  basePairOfSymbol,
  floorQtyToIncrement,
  isSpreadSafeForOpen,
  resolveActiveSymbol,
  unitValueUsd,
} from './market.mjs';
import { HARD_RISK_LIMITS } from './slot.mjs';
import { isPositiveCarryDirection } from './strategies.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

export class PredictedClient {
  constructor(baseUrl, apiKey, fetchImpl = fetch) {
    this.baseUrl = (baseUrl || 'https://api.predicted.gg').replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async request(method, path, bodyObj = null, retries = 3) {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const headers = {
        'user-agent': BROWSER_UA,
        accept: 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      };
      let body;
      if (bodyObj !== null) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(bodyObj);
      }
      let res;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(25_000),
        });
      } catch (err) {
        if (attempt < retries) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw err;
      }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) {
          let parsedRetry = 0;
          try {
            const j = JSON.parse(text);
            parsedRetry = Number(j?.details?.retry_after_seconds ?? j?.retry_after_seconds ?? 0);
          } catch {
            parsedRetry = 0;
          }
          const hdrRetry = Number(res.headers?.get?.('retry-after') ?? 0);
          const retrySec = Math.max(hdrRetry, parsedRetry);
          const jitterMs = 150 + Math.floor(Math.random() * 550);
          const waitMs = retrySec > 0 ? Math.min(retrySec * 1000 + jitterMs, 25_000) : 700 * (attempt + 1);
          await sleep(waitMs);
          continue;
        }
      }
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { raw: text.slice(0, 400) };
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 400)}`);
        err.status = res.status;
        err.body = parsed;
        err.code = parsed?.code || '';
        throw err;
      }
      return parsed;
    }
    throw new Error(`Unreachable retry exit for ${method} ${path}`);
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, bodyObj) {
    return this.request('POST', path, bodyObj, 6);
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Parse GET /v1/positions using avg_cost (NEVER cost_basis!).
 */
export function parseFxPositions(posResponse) {
  const items = Array.isArray(posResponse?.items) ? posResponse.items : [];
  const fxList = [];
  for (const raw of items) {
    if (String(raw.asset_class || '').toLowerCase() !== 'fx') continue;
    const qty = Number(raw.qty ?? 0);
    if (!Number.isFinite(qty) || Math.abs(qty) < 1e-9) continue;
    const avgCost = Number(raw.avg_cost);
    const markPrice = raw.mark_price !== undefined ? Number(raw.mark_price) : null;
    const marketValue = raw.market_value !== undefined ? Number(raw.market_value) : null;
    const unrealizedPnl = raw.unrealized_pnl !== undefined ? Number(raw.unrealized_pnl) : 0;
    fxList.push({
      symbol: String(raw.symbol),
      pair: basePairOfSymbol(raw.symbol),
      qty,
      qtyText: String(raw.qty),
      avgCost: Number.isFinite(avgCost) ? avgCost : null,
      markPrice: Number.isFinite(markPrice) ? markPrice : null,
      marketValue: Number.isFinite(marketValue) ? marketValue : null,
      unrealizedPnl: Number.isFinite(unrealizedPnl) ? unrealizedPnl : 0,
      liquidationPrice: raw.liquidation_price !== undefined ? Number(raw.liquidation_price) : null,
    });
  }
  return fxList;
}

/**
 * Parse NY wall-clock components safely via Intl (America/New_York).
 */
export function getNyClock(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(now)) parts[p.type] = p.value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const minsOfDay = hour * 60 + minute;
  return { year, month, day, weekday: parts.weekday, hour, minute, dateStr, minsOfDay };
}

/**
 * Trading day label matching predicted.gg's 17:00 NY cut (day shifts at 17:00 NY = 22:00 UTC in EST).
 */
export function getFxTradingDay(now = new Date()) {
  // Shift by +7 hours from NY (or simply +2h from UTC during EST) so >=17:00 NY maps to next date
  const shifted = new Date(now.getTime() + 2 * 3_600_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Determine exact FX market & competition lifecycle phase:
 * - FINAL_CLOSEOUT: 2027-01-04 >= 16:40 NY (flatten everything before 16:55 NY final cutoff)
 * - RACE_ENDED:     2027-01-04 >= 16:54 NY or >= 2027-01-05
 * - NEW_YEAR_FLATTEN: 2026-12-31 16:35..16:53 NY (flatten 100% before 72h holiday closure)
 * - HOLIDAY_CLOSED: 2026-12-31 >= 16:54 NY through 2027-01-03 17:16 NY
 * - ROLLOVER_BLACKOUT: any trading day 16:53..17:16 NY (platform refuses all FX orders 16:55-17:15 NY)
 * - PRE_ROLLOVER_HARVEST: trading day 16:42..16:52 NY
 * - ACTIVE: normal FX trading
 */
export function getMarketPhase(now = new Date()) {
  const ny = getNyClock(now);
  const m = ny.minsOfDay;

  // Final competition day: Monday 2027-01-04 (16:20 NY closeout on lean 7-bot fleet -> 35m before 16:55 NY blackout)
  if (ny.dateStr > '2027-01-04' || (ny.dateStr === '2027-01-04' && m >= 16 * 60 + 54)) {
    return { phase: 'RACE_ENDED', canTrade: false, forceFlatten: false, ny };
  }
  if (ny.dateStr === '2027-01-04' && m >= 16 * 60 + 20) {
    return { phase: 'FINAL_CLOSEOUT', canTrade: true, forceFlatten: true, ny };
  }

  // New Year's Eve closeout + 72h holiday/weekend closure: Thu 2026-12-31 15:50 NY .. Sun 2027-01-03 17:16 NY
  if (ny.dateStr === '2026-12-31' && m >= 15 * 60 + 50 && m <= 16 * 60 + 53) {
    return { phase: 'NEW_YEAR_FLATTEN', canTrade: true, forceFlatten: true, ny };
  }
  if (
    (ny.dateStr === '2026-12-31' && m >= 16 * 60 + 54) ||
    ny.dateStr === '2027-01-01' ||
    ny.dateStr === '2027-01-02' ||
    (ny.dateStr === '2027-01-03' && m <= 17 * 60 + 16)
  ) {
    return { phase: 'HOLIDAY_CLOSED', canTrade: false, forceFlatten: false, ny };
  }

  // Regular weekend guard (Sat all day, Fri >= 16:54 NY, Sun <= 17:16 NY)
  if (
    ny.weekday === 'Sat' ||
    (ny.weekday === 'Fri' && m >= 16 * 60 + 54) ||
    (ny.weekday === 'Sun' && m <= 17 * 60 + 16)
  ) {
    return { phase: 'WEEKEND_CLOSED', canTrade: false, forceFlatten: false, ny };
  }

  // Daily rollover blackout: 16:53 .. 17:16 NY (margin around 16:55..17:15 NY)
  if (m >= 16 * 60 + 53 && m <= 17 * 60 + 16) {
    return { phase: 'ROLLOVER_BLACKOUT', canTrade: false, forceFlatten: false, ny };
  }

  // Pre-rollover harvest window: 16:42 .. 16:52 NY
  if (m >= 16 * 60 + 42 && m < 16 * 60 + 53) {
    return { phase: 'PRE_ROLLOVER_HARVEST', canTrade: true, forceFlatten: false, ny };
  }

  return { phase: 'ACTIVE', canTrade: true, forceFlatten: false, ny };
}

/**
 * Persistent monotonic order sequence & daily risk ledger (atomic write).
 */
export class SlotLedger {
  constructor(filePath, commit8) {
    if (!COMMIT8_RE.test(commit8)) {
      throw new Error(`Invalid commit8: ${commit8}`);
    }
    this.filePath = filePath;
    this.commit8 = commit8.toLowerCase();
    this.data = this.#load();
  }

  #load() {
    if (this.filePath && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // Fall through to clean init
      }
    }
    return {
      seq: Math.floor(Date.now() / 1000),
      tradingDay: null,
      dayOpenEquity: null,
      dayPeakReturn: 0,
      frozenDay: null,
      freezeReason: null,
      pendingFlattenReason: null,
      lastRebalAt: 0,
      ordersSent: 0,
      ordersTagged: 0,
    };
  }

  save() {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.filePath);
  }

  nextClientOrderId() {
    this.data.seq = Math.max(Number(this.data.seq || 0) + 1, Math.floor(Date.now() / 1000));
    this.save();
    return `mf1.${this.commit8}.${this.data.seq}`;
  }

  syncTradingDay(dayKey, equity) {
    if (this.data.tradingDay !== dayKey) {
      this.data.tradingDay = dayKey;
      this.data.dayOpenEquity = equity;
      this.data.dayPeakReturn = 0;
      if (this.data.frozenDay !== dayKey) {
        this.data.frozenDay = null;
        this.data.freezeReason = null;
      }
      this.save();
    } else if (!Number.isFinite(this.data.dayOpenEquity) || this.data.dayOpenEquity <= 0) {
      this.data.dayOpenEquity = equity;
      this.save();
    }
  }

  updatePeakReturn(dayReturn) {
    if (Number.isFinite(dayReturn) && dayReturn > Number(this.data.dayPeakReturn || 0)) {
      this.data.dayPeakReturn = dayReturn;
      this.save();
    }
  }
}

/**
 * Full-pagination order tagging audit (NEVER relies on limit=250 truncation!).
 */
export async function auditTaggedOrdersFull(client) {
  let after = 0;
  let totalAccepted = 0;
  let totalTagged = 0;
  const tagRe = /^mf1\.[0-9a-f]{8}\.\d+$/i;

  for (let page = 0; page < 100; page += 1) {
    const q = after > 0 ? `/v1/orders?limit=250&after=${after}` : '/v1/orders?limit=250';
    const doc = await client.get(q);
    const items = Array.isArray(doc?.items) ? doc.items : [];
    if (items.length === 0) break;
    for (const ord of items) {
      const cid = String(ord.client_order_id || '');
      if (cid.startsWith('mf1:')) continue; // bind order excluded by venue
      if (String(ord.status || '') === 'rejected') continue;
      totalAccepted += 1;
      if (tagRe.test(cid)) totalTagged += 1;
    }
    const maxSeq = Math.max(...items.map((o) => Number(o.seq || 0)));
    if (items.length < 250 || maxSeq <= after) break;
    after = maxSeq;
  }

  return {
    totalAccepted,
    totalTagged,
    taggedShare: totalAccepted > 0 ? totalTagged / totalAccepted : 1.0,
  };
}

/**
 * Place a single chunked FX market order with size_cap halving retry & exact increment rounding.
 */
export async function submitChunkOrder({
  client,
  ledger,
  symbol,
  side,
  qty,
  qtyIncrement,
  minQty,
  positionEffect = null,
}) {
  let attemptQty = qty;
  for (let tries = 0; tries < 4; tries += 1) {
    const qtyStr = floorQtyToIncrement(attemptQty, qtyIncrement);
    if (!(Number(qtyStr) >= minQty)) {
      return { ok: false, skipped: true, reason: 'below_min_qty' };
    }
    const clientOrderId = ledger.nextClientOrderId();
    const req = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'fx',
      side,
      type: 'market',
      qty: qtyStr,
      time_in_force: 'gtc',
    };
    if (positionEffect) req.position_effect = positionEffect;

    try {
      const res = await client.post('/v1/orders', req);
      ledger.data.ordersSent += 1;
      ledger.data.ordersTagged += 1;
      ledger.save();
      const ord = res?.order ?? {};
      const orderId = ord.id || res?.receipt?.order_id || '';
      let filledQty = Number(ord.filled_qty ?? 0);
      let status = String(ord.status || 'accepted');

      // predicted.gg settles FX market orders asynchronously (~250ms delay_ms).
      // Poll GET /v1/orders/{id} briefly to capture real settled filled_qty.
      if (orderId && (status === 'accepted' || status === 'new' || status === 'pending')) {
        for (let poll = 0; poll < 3; poll += 1) {
          await sleep(poll === 0 ? 450 : 350);
          try {
            const latest = await client.get(`/v1/orders/${encodeURIComponent(orderId)}`);
            const o2 = latest?.order ?? latest ?? {};
            if (o2.status) status = String(o2.status);
            if (o2.filled_qty !== undefined) filledQty = Number(o2.filled_qty);
            if (status !== 'accepted' && status !== 'new' && status !== 'pending') break;
          } catch {
            break;
          }
        }
      }

      return {
        ok: true,
        orderId,
        clientOrderId,
        requestedQty: Number(qtyStr),
        filledQty: Number.isFinite(filledQty) ? filledQty : 0,
        status,
      };
    } catch (err) {
      const msg = `${err.code || ''} ${err.message || ''}`.toLowerCase();
      const isSizeCap =
        err.status === 422 &&
        (msg.includes('size_cap') || msg.includes('25%') || msg.includes('buying_power') || msg.includes('margin'));
      if (isSizeCap && tries < 3) {
        attemptQty *= 0.5;
        await sleep(300);
        continue;
      }
      return { ok: false, skipped: false, reason: err.message, status: err.status };
    }
  }
  return { ok: false, skipped: false, reason: 'size_cap_exhausted' };
}

/**
 * Check if any open position is dangerously close to liquidation_price (< 3% distance).
 */
export function hasLiquidationDanger(positions, midPrices, minDistanceFrac = 0.03) {
  for (const pos of positions) {
    if (!Number.isFinite(pos.liquidationPrice) || pos.liquidationPrice <= 0) continue;
    const curPx = pos.markPrice ?? midPrices.get(pos.pair) ?? pos.avgCost;
    if (!Number.isFinite(curPx) || curPx <= 0) continue;
    const dist = Math.abs(curPx - pos.liquidationPrice) / curPx;
    if (dist < minDistanceFrac) {
      return { danger: true, symbol: pos.symbol, dist };
    }
  }
  return { danger: false, symbol: null, dist: Infinity };
}

/**
 * Execute a verified flatten of ALL open FX positions back to 100% USD cash.
 * Loops until GET /v1/positions reports ZERO open FX positions (Hard Rule 3: NEVER freeze while holding!).
 */
export async function flattenAllPositionsVerified({
  client,
  ledger,
  catalog,
  midPrices,
  maxPasses = 25,
}) {
  let totalFills = 0;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const [account, posDoc] = await Promise.all([
      client.get('/v1/account'),
      client.get('/v1/positions'),
    ]);
    const equity = Number(account?.equity ?? 0);
    const positions = parseFxPositions(posDoc);
    if (positions.length === 0) {
      return { flat: true, remaining: 0, totalFills, equity };
    }

    const maxChunkUsd = Math.max(500, equity * HARD_RISK_LIMITS.maxOrderEquityFrac);
    for (const pos of positions) {
      const info = catalog?.bySymbol?.get(pos.symbol) ?? {
        minQty: 1,
        qtyIncrement: pos.symbol.endsWith('.MASSIVE_FX') ? 1 : 0.0001,
      };
      let uVal = 1.0;
      try {
        uVal = unitValueUsd(pos.symbol, midPrices);
      } catch {
        uVal = pos.markPrice && pos.pair.endsWith('-USD') ? pos.markPrice : 1.0;
      }
      const absQty = Math.abs(pos.qty);
      const maxChunkQty = pos.symbol.endsWith('.MASSIVE_FX')
        ? (HARD_RISK_LIMITS.maxCloseUnitsMassiveFx ?? 95000)
        : maxChunkUsd / Math.max(uVal, 0.01);
      // If entire remaining position fits inside chunk cap, send exact qty to close cleanly to zero
      const chunkQty = absQty <= maxChunkQty ? absQty : maxChunkQty;
      const side = pos.qty > 0 ? 'sell' : 'buy';

      const res = await submitChunkOrder({
        client,
        ledger,
        symbol: pos.symbol,
        side,
        qty: chunkQty,
        qtyIncrement: info.qtyIncrement,
        minQty: info.minQty,
        positionEffect: 'close',
      });
      if (res.ok) {
        totalFills += res.filledQty > 0 ? 1 : 0;
        console.log(
          `[flatten] ${side} ${res.requestedQty} ${pos.symbol} filled=${res.filledQty} status=${res.status}`,
        );
      } else {
        console.warn(`[flatten] ${pos.symbol} close issue: ${res.reason}`);
      }
      await sleep(250);
    }
    await sleep(400);
  }

  const finalPos = parseFxPositions(await client.get('/v1/positions'));
  return { flat: finalPos.length === 0, remaining: finalPos.length, totalFills };
}

/**
 * Reconcile current FX positions toward target signed leverage weights with:
 * - Close-only delisted handling
 * - Spread gate before opens
 * - Opposite-side close-before-open
 * - Chunked <=20% equity loop + partial-fill completion
 * - Margin maintenance ceiling guard
 */
export async function reconcileToTargetWeights({
  client,
  ledger,
  catalog,
  quotes,
  targetWeights,
  profile,
  phaseInfo,
  dayReturn,
  windowFills = 20,
}) {
  const [account, posDoc] = await Promise.all([
    client.get('/v1/account'),
    client.get('/v1/positions'),
  ]);
  const equity = Number(account?.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Non-positive equity');
  }

  const fxDomain = (account?.domains ?? []).find((d) => d.domain === 'fx');
  const maintRatio = fxDomain ? Number(fxDomain.maintenance_requirement ?? 0) / equity : 0;

  const midPrices = new Map();
  for (const [p, q] of quotes.entries()) {
    if (Number.isFinite(q.mid) && q.mid > 0) midPrices.set(p, q.mid);
  }

  const openPositions = parseFxPositions(posDoc);
  const posByPair = new Map();
  for (const pos of openPositions) {
    // Handle edge case of multiple venue symbols for same pair by summing or closing stale venue
    if (!posByPair.has(pos.pair)) posByPair.set(pos.pair, []);
    posByPair.get(pos.pair).push(pos);
  }

  // Pre-rollover adjustment (16:42..16:52 NY on Mon/Tue/Wed):
  // - If green day >= harvestRolloverPct -> flatten all to lock positive split
  // - Otherwise close negative-carry legs and cap total overnight gross <= 3.5x
  const adjustedTargets = { ...targetWeights };
  if (phaseInfo.phase === 'PRE_ROLLOVER_HARVEST') {
    if (!profile.keepPositiveCarryOvernight && dayReturn >= profile.harvestRolloverPct) {
      for (const p of Object.keys(adjustedTargets)) adjustedTargets[p] = 0;
    } else {
      let ovGross = 0;
      for (const [p, w] of Object.entries(adjustedTargets)) {
        if (w !== 0 && !isPositiveCarryDirection(p, w)) {
          adjustedTargets[p] = 0; // Never pay overnight / triple negative swap
        } else {
          ovGross += Math.abs(w);
        }
      }
      if (ovGross > HARD_RISK_LIMITS.maxOvernightGross) {
        const sc = HARD_RISK_LIMITS.maxOvernightGross / ovGross;
        for (const p of Object.keys(adjustedTargets)) adjustedTargets[p] *= sc;
      }
    }
  }

  const maxChunkUsd = Math.max(500, equity * HARD_RISK_LIMITS.maxOrderEquityFrac);
  // Gently lower deadband if nearing Day 4/5 with <10 fills, or when pyramiding into winning days >= +1.5%
  let deadband = windowFills < HARD_RISK_LIMITS.minWindowFills ? Math.min(profile.deadband, 0.20) : profile.deadband;
  if (dayReturn >= 0.015 && Number.isFinite(profile.pyramidDeadband)) {
    deadband = Math.min(deadband, profile.pyramidDeadband);
  }

  // Phase 1: Close or reduce positions first (frees margin & avoids opposite-side overlap)
  const actions = [];
  for (const pos of openPositions) {
    const info = catalog?.bySymbol?.get(pos.symbol);
    const pair = pos.pair;
    const uVal = unitValueUsd(pos.symbol, midPrices);
    const curWeight = (pos.qty * uVal) / equity;
    const desiredWeight = info && (info.closeOnly || !info.tradable) ? 0 : (adjustedTargets[pair] ?? 0);

    // Must close if: delisted/close_only, target is 0, or opposite sign
    const oppositeSign = curWeight * desiredWeight < 0;
    const isReducing = Math.abs(desiredWeight) < Math.abs(curWeight) - deadband;

    if (desiredWeight === 0 || oppositeSign) {
      actions.push({
        type: 'close',
        symbol: pos.symbol,
        pair,
        side: pos.qty > 0 ? 'sell' : 'buy',
        deltaQty: Math.abs(pos.qty),
        uVal,
        info: info ?? { minQty: 1, qtyIncrement: pos.symbol.endsWith('.MASSIVE_FX') ? 1 : 0.0001 },
      });
    } else if (isReducing) {
      const targetQty = Math.abs((desiredWeight * equity) / uVal);
      actions.push({
        type: 'reduce',
        symbol: pos.symbol,
        pair,
        side: pos.qty > 0 ? 'sell' : 'buy',
        deltaQty: Math.max(0, Math.abs(pos.qty) - targetQty),
        uVal,
        info: info ?? { minQty: 1, qtyIncrement: pos.symbol.endsWith('.MASSIVE_FX') ? 1 : 0.0001 },
      });
    }
  }

  // Execute all close/reduce actions first
  let hadRateLimit = false;
  for (const act of actions) {
    let remQty = act.deltaQty;
    for (let step = 0; step < 30 && remQty >= act.info.minQty; step += 1) {
      const maxChunkQty = act.symbol.endsWith('.MASSIVE_FX')
        ? (HARD_RISK_LIMITS.maxCloseUnitsMassiveFx ?? 95000)
        : maxChunkUsd / Math.max(act.uVal, 0.01);
      const q = remQty <= maxChunkQty ? remQty : maxChunkQty;
      const res = await submitChunkOrder({
        client,
        ledger,
        symbol: act.symbol,
        side: act.side,
        qty: q,
        qtyIncrement: act.info.qtyIncrement,
        minQty: act.info.minQty,
        positionEffect: 'close',
      });
      if (!res.ok) {
        if (res.status === 429) hadRateLimit = true;
        console.warn(`[exec] ${act.type} ${act.symbol} stopped: ${res.reason}`);
        break;
      }
      console.log(
        `[exec] ${act.type} ${act.side} ${res.requestedQty} ${act.symbol} filled=${res.filledQty} id=${res.clientOrderId}`,
      );
      if (res.filledQty <= 0) break;
      remQty -= res.filledQty;
      await sleep(800);
    }
  }

  // Refresh positions & account before Phase 2 (opens / adds)
  if (maintRatio > HARD_RISK_LIMITS.maxMaintMarginRatio) {
    console.warn(`[risk] Skip opens: maintRatio=${(maintRatio * 100).toFixed(1)}% > 35%`);
    return { equity, maintRatio };
  }

  const [acc2, posDoc2] = await Promise.all([client.get('/v1/account'), client.get('/v1/positions')]);
  const eq2 = Number(acc2?.equity ?? equity);
  const pos2 = parseFxPositions(posDoc2);
  let currentGross = 0;
  const curByPair = new Map();
  const upnlByPair = new Map();
  for (const p of pos2) {
    const uv = unitValueUsd(p.symbol, midPrices);
    const w = (p.qty * uv) / eq2;
    currentGross += Math.abs(w);
    curByPair.set(p.pair, (curByPair.get(p.pair) ?? 0) + w);
    upnlByPair.set(p.pair, (upnlByPair.get(p.pair) ?? 0) + (Number(p.unrealizedPnl) || 0));
  }

  const maxAllowedGross = Math.min(profile.grossCap, HARD_RISK_LIMITS.maxGlobalGrossLeverage);
  const maxOpenChunks = HARD_RISK_LIMITS.maxOpenChunksPerTick ?? 18;
  let openChunksSent = 0;
  let trancheCapped = false;
  let incompleteScaleIn = false;

  // Phase 2: Open or add to target positions (spread-gated, margin-gated, volume_cap-safe & tranche-capped)
  for (const [pair, targetW] of Object.entries(adjustedTargets)) {
    if (openChunksSent >= maxOpenChunks) {
      trancheCapped = true;
      incompleteScaleIn = true;
      break;
    }
    if (!Number.isFinite(targetW) || Math.abs(targetW) < 0.05) continue;
    const curW = curByPair.get(pair) ?? 0;
    // Never add if opposite-side still exists
    if (curW * targetW < -0.01) continue;
    const deltaW = targetW - curW;
    if (Math.abs(deltaW) < deadband) continue;
    if (deltaW * targetW <= 0) continue; // Only opens/adds here

    // Pyramiding Loss Guard: do not scale Tranche 2/3 into an already losing Tranche 1 position
    if (Math.abs(curW) >= 3.5 && curW * targetW > 0) {
      const pairUpnl = upnlByPair.get(pair) ?? 0;
      if (pairUpnl < -0.004 * eq2) {
        console.log(
          `[pyramid-guard] skip adding to losing ${pair} (upnl=$${pairUpnl.toFixed(0)})`,
        );
        continue;
      }
    }

    const quote = quotes.get(pair);
    const spCheck = isSpreadSafeForOpen(pair, quote);
    if (!spCheck.ok) {
      console.log(`[spread-gate] skip open ${pair}: ${spCheck.reason}`);
      continue;
    }

    const inst = resolveActiveSymbol(pair, catalog);
    if (!inst) {
      console.warn(`[instruments] no tradable symbol for ${pair}, skipping open`);
      continue;
    }

    const headroom = Math.max(0, maxAllowedGross - currentGross);
    const addW = Math.min(Math.abs(deltaW), headroom);
    if (addW < 0.15) continue;

    const uVal = unitValueUsd(inst.symbol, midPrices);
    let remQty = (addW * eq2) / uVal;
    if (inst.symbol.endsWith('.MASSIVE_FX')) {
      const passCap = HARD_RISK_LIMITS.maxOpenUnitsPerPassMassiveFx ?? 99500;
      if (remQty > passCap) {
        remQty = passCap;
        incompleteScaleIn = true;
      }
    }
    const side = targetW > 0 ? 'buy' : 'sell';
    let thinFills = 0;

    for (let step = 0; step < 22 && remQty >= inst.minQty; step += 1) {
      if (openChunksSent >= maxOpenChunks) {
        trancheCapped = true;
        incompleteScaleIn = true;
        break;
      }
      const maxChunkQty = (eq2 * HARD_RISK_LIMITS.maxOrderEquityFrac) / Math.max(uVal, 0.01);
      const q = remQty <= maxChunkQty ? remQty : maxChunkQty;
      openChunksSent += 1;
      const res = await submitChunkOrder({
        client,
        ledger,
        symbol: inst.symbol,
        side,
        qty: q,
        qtyIncrement: inst.qtyIncrement,
        minQty: inst.minQty,
        positionEffect: 'open',
      });
      if (!res.ok) {
        if (res.status === 429) hadRateLimit = true;
        if (String(res.reason || '').includes('volume_cap')) incompleteScaleIn = true;
        console.warn(`[exec] open ${inst.symbol} stopped: ${res.reason}`);
        break;
      }
      console.log(
        `[exec] open ${side} ${res.requestedQty} ${inst.symbol} filled=${res.filledQty} sp=${quote.spreadBps?.toFixed(2)}bps id=${res.clientOrderId}`,
      );
      if (res.filledQty <= 0) break;
      if (res.filledQty < res.requestedQty * 0.05) {
        thinFills += 1;
        if (thinFills >= 2) {
          console.warn(`[exec] dry-book guard stopped adding to ${inst.symbol}`);
          break;
        }
      }
      remQty -= res.filledQty;
      currentGross += (res.filledQty * uVal) / eq2;
      if (currentGross >= maxAllowedGross) break;
      await sleep(800);
    }
  }

  if (trancheCapped || hadRateLimit) incompleteScaleIn = true;
  return { equity: eq2, currentGross, maintRatio, hadRateLimit, trancheCapped, incompleteScaleIn, openChunksSent };
}
