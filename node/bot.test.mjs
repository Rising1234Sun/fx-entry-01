// Pre-launch safety & compliance unit test assertions for predicted-forex-week-01.
// Encodes every hard rule from AGENTS.md and live competition lessons into executable gates.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { computeBindNonce } from './bind.mjs';
import { computeDefenseScale } from './bot.mjs';
import {
  PredictedClient,
  SlotLedger,
  auditTaggedOrdersFull,
  flattenAllPositionsVerified,
  getMarketPhase,
  hasLiquidationDanger,
  parseFxPositions,
  reconcileToTargetWeights,
  submitChunkOrder,
} from './executor.mjs';
import {
  BROWSER_UA,
  floorQtyToIncrement,
  isSpreadSafeForOpen,
  resolveActiveSymbol,
  unitValueUsd,
} from './market.mjs';
import { BASE_PAIRS, HARD_RISK_LIMITS, SLOT_PROFILES, getSlotProfile } from './slot.mjs';
import { computeTargetWeights } from './strategies.mjs';

function mockResponse(status, obj) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    text: async () => JSON.stringify(obj),
  };
}

test('Rule 1: Every predicted.gg HTTP request carries browser User-Agent', async () => {
  let seenUA = '';
  const client = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (_url, init) => {
    seenUA = init.headers['user-agent'];
    return mockResponse(200, { equity: '100000' });
  });
  await client.get('/v1/account');
  assert.equal(seenUA, BROWSER_UA);
  assert.match(seenUA, /Mozilla\/5\.0/);
});

test('Rule 2: Positions parser reads avg_cost (NOT cost_basis)', () => {
  const parsed = parseFxPositions({
    items: [
      {
        symbol: 'EUR-USD.MASSIVE_FX',
        asset_class: 'fx',
        qty: '25000',
        avg_cost: '1.0695',
        cost_basis: '999999',
        mark_price: '1.0710',
        unrealized_pnl: '37.5',
      },
      {
        symbol: 'BTC-USD',
        asset_class: 'crypto',
        qty: '0.0001',
        avg_cost: '1',
      },
    ],
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].symbol, 'EUR-USD.MASSIVE_FX');
  assert.equal(parsed[0].avgCost, 1.0695);
  assert.notEqual(parsed[0].avgCost, 999999);
});

test('Rule 3: Spread gate blocks wide spreads and unverified spreads before opening', () => {
  assert.equal(isSpreadSafeForOpen('EUR-USD', { mid: 1.07, spreadBps: 0.8 }).ok, true);
  assert.equal(isSpreadSafeForOpen('EUR-USD', { mid: 1.07, spreadBps: 5.2 }).ok, false);
  assert.equal(isSpreadSafeForOpen('USD-MXN', { mid: 19.85, spreadBps: 7.5 }).ok, true);
  assert.equal(isSpreadSafeForOpen('USD-MXN', { mid: 19.85, spreadBps: 18.0 }).ok, false);
  assert.equal(isSpreadSafeForOpen('EUR-USD', { mid: 1.07, spreadBps: null }).ok, false);
});

test('Rule 4: Venue selector prefers MASSIVE_FX and skips close_only/delisted pairs', () => {
  const catalog = {
    byPair: new Map([
      [
        'EUR-USD',
        [
          { symbol: 'EUR-USD.KRAKEN', venue: 'KRAKEN', tradable: true, closeOnly: false, status: 'active' },
          { symbol: 'EUR-USD.MASSIVE_FX', venue: 'MASSIVE_FX', tradable: true, closeOnly: false, status: 'active' },
        ],
      ],
      [
        'USD-MXN',
        [{ symbol: 'USD-MXN.MASSIVE_FX', venue: 'MASSIVE_FX', tradable: false, closeOnly: true, status: 'active' }],
      ],
    ]),
  };
  assert.equal(resolveActiveSymbol('EUR-USD', catalog)?.symbol, 'EUR-USD.MASSIVE_FX');
  assert.equal(resolveActiveSymbol('USD-MXN', catalog), null);
});

test('Rule 5: Unit USD valuation & exact increment rounding work across majors and crosses', () => {
  const mids = new Map([
    ['EUR-USD', 1.07],
    ['GBP-USD', 1.28],
    ['USD-JPY', 162.0],
    ['EUR-JPY', 173.34],
    ['EUR-GBP', 0.836],
  ]);
  assert.equal(unitValueUsd('USD-JPY.MASSIVE_FX', mids), 1.0);
  assert.equal(unitValueUsd('EUR-USD.MASSIVE_FX', mids), 1.07);
  assert.equal(unitValueUsd('EUR-JPY.MASSIVE_FX', mids), 1.07);
  assert.equal(unitValueUsd('EUR-GBP.MASSIVE_FX', mids), 1.07);
  assert.equal(floorQtyToIncrement(18528.9, 1), '18528');
  assert.equal(floorQtyToIncrement(12.34567, 0.01), '12.34');
});

test('Rule 6: NY Rollover blackout, New Year 72h closeout, and Final deadline closeout guards', () => {
  // Normal NY rollover blackout: 2026-12-28 17:00 NY = 2026-12-28T22:00:00Z
  assert.equal(getMarketPhase(new Date('2026-12-28T22:00:00Z')).phase, 'ROLLOVER_BLACKOUT');
  assert.equal(getMarketPhase(new Date('2026-12-28T22:00:00Z')).canTrade, false);

  // Pre-rollover harvest: 2026-12-28 16:45 NY = 2026-12-28T21:45:00Z
  assert.equal(getMarketPhase(new Date('2026-12-28T21:45:00Z')).phase, 'PRE_ROLLOVER_HARVEST');

  // New Year's Eve mandatory flatten: 2026-12-31 16:45 NY = 2026-12-31T21:45:00Z
  const nye = getMarketPhase(new Date('2026-12-31T21:45:00Z'));
  assert.equal(nye.phase, 'NEW_YEAR_FLATTEN');
  assert.equal(nye.forceFlatten, true);

  // New Year holiday closed: 2027-01-01 12:00 UTC and 2027-01-03 20:00 UTC
  assert.equal(getMarketPhase(new Date('2027-01-01T12:00:00Z')).phase, 'HOLIDAY_CLOSED');
  assert.equal(getMarketPhase(new Date('2027-01-03T20:00:00Z')).phase, 'HOLIDAY_CLOSED');
  assert.equal(getMarketPhase(new Date('2027-01-03T22:30:00Z')).phase, 'ACTIVE');

  // Final competition day closeout: 2027-01-04 16:45 NY = 2027-01-04T21:45:00Z
  const fin = getMarketPhase(new Date('2027-01-04T21:45:00Z'));
  assert.equal(fin.phase, 'FINAL_CLOSEOUT');
  assert.equal(fin.forceFlatten, true);
  assert.equal(getMarketPhase(new Date('2027-01-04T21:56:00Z')).phase, 'RACE_ENDED');
});

test('Rule 7: Single order chunk <= 20% equity and size_cap HTTP 422 auto-halves qty', async () => {
  const sentQtys = [];
  let call = 0;
  const client = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (_url, init) => {
    const body = JSON.parse(init.body);
    sentQtys.push(Number(body.qty));
    call += 1;
    if (call === 1) {
      return mockResponse(422, { code: 'size_cap', message: 'Order exceeds 25% equity size_cap' });
    }
    return mockResponse(201, {
      order: { id: 'ord_1', filled_qty: body.qty, status: 'filled' },
      receipt: { order_id: 'ord_1' },
    });
  });
  const ledger = new SlotLedger(null, 'deadbeef');
  const res = await submitChunkOrder({
    client,
    ledger,
    symbol: 'USD-JPY.MASSIVE_FX',
    side: 'buy',
    qty: 20000,
    qtyIncrement: 1,
    minQty: 1,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(sentQtys, [20000, 10000]);
  assert.match(res.clientOrderId, /^mf1\.deadbeef\.\d+$/);
});

test('Rule 8: Flatten-before-freeze uses fast 95k MASSIVE_FX close chunks & equity-capped KRAKEN chunks until 0 positions', async () => {
  let remMassive = 140000;
  let remKraken = 50000;
  const massiveOrders = [];
  const krakenOrders = [];
  const client = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url, init) => {
    if (url.endsWith('/v1/account')) return mockResponse(200, { equity: '100000' });
    if (url.endsWith('/v1/positions')) {
      const items = [];
      if (remMassive > 0) {
        items.push({ symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: String(remMassive), avg_cost: '162.0' });
      }
      if (remKraken > 0) {
        items.push({ symbol: 'USD-CAD.KRAKEN', asset_class: 'fx', qty: String(remKraken), avg_cost: '1.44' });
      }
      return mockResponse(200, { items });
    }
    if (url.endsWith('/v1/orders')) {
      const body = JSON.parse(init.body);
      const q = Number(body.qty);
      if (body.symbol.endsWith('.MASSIVE_FX')) {
        assert.ok(q <= HARD_RISK_LIMITS.maxCloseUnitsMassiveFx, `MASSIVE_FX close ${q} exceeded 95k`);
        massiveOrders.push(q);
        remMassive = Math.max(0, remMassive - q);
      } else {
        assert.ok(q <= 23500, `KRAKEN close ${q} exceeded 23.5% equity cap`);
        krakenOrders.push(q);
        remKraken = Math.max(0, remKraken - q);
      }
      return mockResponse(201, { order: { id: 'ord_x', filled_qty: String(q), status: 'filled' } });
    }
    throw new Error(`Unexpected URL ${url}`);
  });
  const ledger = new SlotLedger(null, 'abcdef12');
  const flatRes = await flattenAllPositionsVerified({
    client,
    ledger,
    catalog: {
      bySymbol: new Map([
        ['USD-JPY.MASSIVE_FX', { minQty: 1, qtyIncrement: 1 }],
        ['USD-CAD.KRAKEN', { minQty: 5, qtyIncrement: 0.0001 }],
      ]),
    },
    midPrices: new Map([
      ['USD-JPY', 162.0],
      ['USD-CAD', 1.44],
    ]),
  });
  assert.equal(flatRes.flat, true);
  assert.equal(remMassive, 0);
  assert.equal(remKraken, 0);
  assert.deepEqual(massiveOrders, [95000, 45000]);
  assert.equal(krakenOrders.length, 3); // 23500 + 23500 + 3000 = 50000
});

test('Rule 9: Full pagination tagged_orders audit does NOT truncate at 250', async () => {
  const mkPage = (startSeq, count) => ({
    items: Array.from({ length: count }, (_, idx) => ({
      seq: startSeq + idx,
      status: 'filled',
      client_order_id: `mf1.1234abcd.${startSeq + idx}`,
    })),
  });
  const client = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url) => {
    if (!url.includes('after=')) return mockResponse(200, mkPage(1, 250));
    if (url.includes('after=250')) return mockResponse(200, mkPage(251, 75));
    return mockResponse(200, { items: [] });
  });
  const audit = await auditTaggedOrdersFull(client);
  assert.equal(audit.totalAccepted, 325);
  assert.equal(audit.totalTagged, 325);
  assert.equal(audit.taggedShare, 1.0);
});

test('Rule 10: Opposite-side reversal closes existing position first before opening new side', async () => {
  let posQty = 15000; // long USD-JPY
  const seqActions = [];
  const client = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url, init) => {
    if (url.endsWith('/v1/account')) {
      return mockResponse(200, {
        equity: '100000',
        domains: [{ domain: 'fx', maintenance_requirement: '1000' }],
      });
    }
    if (url.endsWith('/v1/positions')) {
      return mockResponse(200, {
        items: posQty !== 0 ? [{ symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: String(posQty), avg_cost: '162' }] : [],
      });
    }
    if (url.endsWith('/v1/orders')) {
      const b = JSON.parse(init.body);
      seqActions.push({ side: b.side, qty: Number(b.qty), effect: b.position_effect });
      posQty += b.side === 'buy' ? Number(b.qty) : -Number(b.qty);
      return mockResponse(201, { order: { id: 'o', filled_qty: b.qty, status: 'filled' } });
    }
    throw new Error(url);
  });
  const ledger = new SlotLedger(null, '01234567');
  const catalog = {
    bySymbol: new Map([['USD-JPY.MASSIVE_FX', { symbol: 'USD-JPY.MASSIVE_FX', pair: 'USD-JPY', venue: 'MASSIVE_FX', minQty: 1, qtyIncrement: 1, tradable: true, closeOnly: false, status: 'active' }]]),
    byPair: new Map([['USD-JPY', [{ symbol: 'USD-JPY.MASSIVE_FX', pair: 'USD-JPY', venue: 'MASSIVE_FX', minQty: 1, qtyIncrement: 1, tradable: true, closeOnly: false, status: 'active' }]]]),
  };
  await reconcileToTargetWeights({
    client,
    ledger,
    catalog,
    quotes: new Map([['USD-JPY', { pair: 'USD-JPY', mid: 162, spreadBps: 0.5 }]]),
    targetWeights: { 'USD-JPY': -0.4 },
    profile: getSlotProfile('F1'),
    phaseInfo: { phase: 'ACTIVE' },
    dayReturn: 0,
  });
  assert.equal(seqActions[0].effect, 'close');
  assert.equal(seqActions[0].qty, 15000);
  assert.equal(seqActions[1].effect, 'open');
  assert.equal(seqActions[1].side, 'sell');
});

test('Rule 11: All 6 slot profiles obey hard risk limits & generate valid bounded weights', () => {
  const history = new Map();
  for (let pIdx = 0; pIdx < BASE_PAIRS.length; pIdx += 1) {
    const p = BASE_PAIRS[pIdx];
    const bars = [];
    let px = p.includes('JPY') ? 160 : p.includes('MXN') ? 19.5 : 1.1;
    for (let t = 0; t < 140; t += 1) {
      const drift = (pIdx % 2 === 0 ? 1 : -1) * 0.0002;
      const wave = Math.sin(t / 8 + pIdx) * 0.0012;
      px *= 1 + drift + wave;
      bars.push({ ts: 1700000000000 + t * 3600000, close: px });
    }
    history.set(p, bars);
  }

  for (const id of Object.keys(SLOT_PROFILES)) {
    const prof = getSlotProfile(id);
    assert.ok(prof.grossCap <= HARD_RISK_LIMITS.maxGlobalGrossLeverage, `${id} grossCap too high`);
    assert.ok(prof.dailyStop >= HARD_RISK_LIMITS.minDailyStopFloor, `${id} dailyStop too loose`);
    const w = computeTargetWeights(prof, history, {});
    const gross = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
    assert.ok(gross <= prof.grossCap + 1e-6, `${id} gross ${gross} > cap ${prof.grossCap}`);
  }
});

test('Rule 12: Bind nonce format, defense governor, and main.ts sandbox copy determinism', () => {
  const nonce = computeBindNonce('predicted-forex-week-01', 'acc_123', 'agt_456');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);

  const defLead = computeDefenseScale({
    myMppm: 2.5,
    myFills: 20,
    benchmarks: { top1: { mppm: 1.5 }, top3: { mppm: 1.0 } },
    now: new Date('2027-01-04T15:00:00Z'),
  });
  assert.equal(defLead, 0.25);

  // Test sandbox entrypoint main.ts byte-identical copy
  const dir = mkdtempSync(join(tmpdir(), 'fx-entry-test-'));
  try {
    const outDir = join(dir, 'out');
    const sample = JSON.stringify({
      handle: 'test-desk',
      order: { client_order_id: nonce },
      receipt: { signature: 'sig_ok', agent_id: 'agt_456' },
    });
    writeFileSync(join(dir, 'PREDICTED.json'), sample);
    const mainTs = resolve('../main.ts');
    execFileSync(process.execPath, [mainTs], {
      env: { ...process.env, MAKEFUN_BOT_DIR: dir, MAKEFUN_OUTPUT_DIR: outDir },
    });
    const copied = readFileSync(join(outDir, 'PREDICTED.json'), 'utf8');
    assert.equal(copied, sample);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Rule 13: Anti-liquidation proximity guard triggers before cliff', () => {
  const safe = hasLiquidationDanger(
    [{ symbol: 'EUR-USD.MASSIVE_FX', pair: 'EUR-USD', markPrice: 1.07, liquidationPrice: 0.95 }],
    new Map([['EUR-USD', 1.07]]),
  );
  assert.equal(safe.danger, false);

  const danger = hasLiquidationDanger(
    [{ symbol: 'EUR-USD.MASSIVE_FX', pair: 'EUR-USD', markPrice: 1.07, liquidationPrice: 1.05 }],
    new Map([['EUR-USD', 1.07]]),
  );
  assert.equal(danger.danger, true);
  assert.equal(danger.symbol, 'EUR-USD.MASSIVE_FX');
});

test('Rule 14: Async HTTP 202 accepted order polls GET /v1/orders/{id} to capture settled fill', async () => {
  let polled = 0;
  const client = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/v1/orders')) {
      return mockResponse(202, {
        order: { id: 'ord_async1', filled_qty: '0', status: 'accepted' },
        receipt: { order_id: 'ord_async1' },
      });
    }
    if (init.method === 'GET' && url.endsWith('/v1/orders/ord_async1')) {
      polled += 1;
      return mockResponse(200, { id: 'ord_async1', filled_qty: '20000', status: 'filled' });
    }
    throw new Error(`Unexpected ${init.method} ${url}`);
  });
  const ledger = new SlotLedger(null, 'cafe1234');
  const res = await submitChunkOrder({
    client,
    ledger,
    symbol: 'USD-CAD.MASSIVE_FX',
    side: 'buy',
    qty: 20000,
    qtyIncrement: 1,
    minQty: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(polled, 1);
  assert.equal(res.filledQty, 20000);
  assert.equal(res.status, 'filled');
});

test('Rule 15: Partial hysteresis position scales up cleanly to full intended target leverage', () => {
  const history = new Map();
  for (const p of BASE_PAIRS) {
    const bars = [];
    let px = p === 'USD-CAD' ? 1.43 : 1.1;
    for (let t = 0; t < 120; t += 1) {
      // Push USD-CAD down moderately (z < -1.3) to hold long fade
      px *= p === 'USD-CAD' && t > 95 ? 0.9997 : 1.0 + (t % 2 === 0 ? 0.0002 : -0.0002);
      bars.push({ ts: 1700000000000 + t * 3600000, close: px });
    }
    history.set(p, bars);
  }
  const w = computeTargetWeights(getSlotProfile('F1'), history, { 'USD-CAD': 0.20 });
  assert.ok(w['USD-CAD'] >= 1.0, `Expected partial 0.20x fade to scale up >=1.0x, got ${w['USD-CAD']}`);
});

test('Rule 16: F7 scaled mean-reversion obeys tighter -1.25% stop, +2.2% lock, and 7.5x cap', () => {
  const p = getSlotProfile('F7');
  assert.equal(p.strategy, 'hyst_fade_turbo');
  assert.equal(p.grossCap, 7.5);
  assert.equal(p.dailyStop, -0.0125);
  assert.equal(p.dailyLock, 0.022);
  assert.equal(p.keepPositiveCarryOvernight, false);
  const history = new Map();
  for (const pair of BASE_PAIRS) {
    const bars = [];
    let px = pair === 'USD-CAD' ? 1.43 : 1.1;
    for (let t = 0; t < 120; t += 1) {
      px *= pair === 'USD-CAD' && t > 95 ? 0.9997 : 1.0 + (t % 2 === 0 ? 0.0002 : -0.0002);
      bars.push({ ts: 1700000000000 + t * 3600000, close: px });
    }
    history.set(pair, bars);
  }
  const w = computeTargetWeights(p, history, { 'USD-CAD': 0.20 });
  assert.ok(w['USD-CAD'] >= 1.5, `Expected F7 partial leg to scale up >=1.5x, got ${w['USD-CAD']}`);
  const gross = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(gross <= p.grossCap + 1e-6);
});

test('Rule 17: F9-F12 assault profiles, 18-chunk tranche cap, losing-position pyramid guard, and peak tracking', async () => {
  const history = new Map();
  for (let pIdx = 0; pIdx < BASE_PAIRS.length; pIdx += 1) {
    const pair = BASE_PAIRS[pIdx];
    const bars = [];
    let px = pair.includes('JPY') ? 162 : pair.includes('MXN') ? 19.8 : 1.1;
    for (let t = 0; t < 120; t += 1) {
      const trend = pIdx === 0 ? -0.0005 : pIdx === 2 ? 0.0005 : (pIdx % 2 === 0 ? 0.0002 : -0.0002);
      px *= 1 + (t > 85 ? trend : (t % 2 === 0 ? 0.0001 : -0.0001));
      bars.push({ ts: 1700000000000 + t * 3600000, close: px });
    }
    history.set(pair, bars);
  }

  for (const slotId of ['F9', 'F10', 'F11', 'F12']) {
    const prof = getSlotProfile(slotId);
    assert.ok(prof.grossCap <= HARD_RISK_LIMITS.maxGlobalGrossLeverage);
    assert.ok(prof.dailyStop >= HARD_RISK_LIMITS.minDailyStopFloor);
    assert.ok(prof.trailActivate > 0 && prof.trailGiveback > 0);
    const w = computeTargetWeights(prof, history, {});
    const gross = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
    assert.ok(gross <= prof.grossCap + 1e-6, `${slotId} gross ${gross} > ${prof.grossCap}`);
  }

  // Test 99,500-unit per-pass MASSIVE_FX volume_cap guard & incompleteScaleIn flag on F10
  let openOrders = 0;
  let posQty = 0;
  const clientCap = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url, init) => {
    if (url.endsWith('/v1/account')) {
      return mockResponse(200, { equity: '100000', domains: [{ domain: 'fx', maintenance_requirement: '5000' }] });
    }
    if (url.endsWith('/v1/positions')) {
      return mockResponse(200, {
        items: posQty !== 0 ? [{ symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: String(posQty), avg_cost: '162', unrealized_pnl: '0' }] : [],
      });
    }
    if (url.endsWith('/v1/orders')) {
      const b = JSON.parse(init.body);
      openOrders += 1;
      posQty += Number(b.qty);
      return mockResponse(201, { order: { id: `o_${openOrders}`, filled_qty: b.qty, status: 'filled' } });
    }
    throw new Error(url);
  });
  const catalog = {
    bySymbol: new Map([['USD-JPY.MASSIVE_FX', { symbol: 'USD-JPY.MASSIVE_FX', pair: 'USD-JPY', venue: 'MASSIVE_FX', minQty: 1, qtyIncrement: 1, tradable: true, closeOnly: false, status: 'active' }]]),
    byPair: new Map([['USD-JPY', [{ symbol: 'USD-JPY.MASSIVE_FX', pair: 'USD-JPY', venue: 'MASSIVE_FX', minQty: 1, qtyIncrement: 1, tradable: true, closeOnly: false, status: 'active' }]]]),
  };
  const ledgerCap = new SlotLedger(null, '99887766');
  const recCap = await reconcileToTargetWeights({
    client: clientCap,
    ledger: ledgerCap,
    catalog,
    quotes: new Map([['USD-JPY', { pair: 'USD-JPY', mid: 162, spreadBps: 0.3 }]]),
    targetWeights: { 'USD-JPY': 16.0 },
    profile: getSlotProfile('F10'),
    phaseInfo: { phase: 'ACTIVE' },
    dayReturn: 0,
  });
  assert.equal(posQty, HARD_RISK_LIMITS.maxOpenUnitsPerPassMassiveFx);
  assert.equal(openOrders, 5); // 4 * 23500 + 5500 = 99500 (zero 422 volume_cap rejections!)
  assert.equal(recCap.incompleteScaleIn, true);
  assert.equal(getMarketPhase(new Date('2026-12-31T21:20:00Z')).phase, 'NEW_YEAR_FLATTEN');
  assert.equal(getMarketPhase(new Date('2027-01-04T21:20:00Z')).phase, 'FINAL_CLOSEOUT');

  // Test pyramid loss guard blocks adding Tranche 2 when Tranche 1 is losing > 0.4% equity
  let pyramidOpens = 0;
  const clientPyr = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url) => {
    if (url.endsWith('/v1/account')) {
      return mockResponse(200, { equity: '100000', domains: [{ domain: 'fx', maintenance_requirement: '8000' }] });
    }
    if (url.endsWith('/v1/positions')) {
      return mockResponse(200, {
        items: [{ symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: '420000', avg_cost: '162', unrealized_pnl: '-650' }],
      });
    }
    if (url.endsWith('/v1/orders')) {
      pyramidOpens += 1;
      return mockResponse(201, { order: { id: 'o', filled_qty: '23500', status: 'filled' } });
    }
    throw new Error(url);
  });
  await reconcileToTargetWeights({
    client: clientPyr,
    ledger: new SlotLedger(null, '99887766'),
    catalog,
    quotes: new Map([['USD-JPY', { pair: 'USD-JPY', mid: 162, spreadBps: 0.3 }]]),
    targetWeights: { 'USD-JPY': 16.0 },
    profile: getSlotProfile('F10'),
    phaseInfo: { phase: 'ACTIVE' },
    dayReturn: -0.0065,
  });
  assert.equal(pyramidOpens, 0);

  // Test peak return tracking & trailing lock condition
  const led = new SlotLedger(null, 'aabbccdd');
  led.syncTradingDay('2026-12-30', 100000);
  led.updatePeakReturn(0.056);
  led.updatePeakReturn(0.043);
  assert.equal(led.data.dayPeakReturn, 0.056);
  const f10 = getSlotProfile('F10');
  assert.ok(led.data.dayPeakReturn >= f10.trailActivate && led.data.dayPeakReturn - 0.043 >= f10.trailGiveback);
});

test('Rule 18: F13-F15 uncapped 18.8x pyramiding profiles, Wave-1 16:00 NY closeout, ratchet tiers, and profit pyramiding', async () => {
  const history = new Map();
  for (let pIdx = 0; pIdx < BASE_PAIRS.length; pIdx += 1) {
    const pair = BASE_PAIRS[pIdx];
    const bars = [];
    let px = pair.includes('JPY') ? 162 : pair.includes('MXN') ? 19.8 : 1.1;
    for (let t = 0; t < 120; t += 1) {
      // Strong USD trend on EUR-USD/AUD-USD and sharp final 2-bar breakout on GBP-USD
      let step = t % 2 === 0 ? 0.0001 : -0.0001;
      if (pair === 'AUD-USD' && t > 70) step = -0.0005;
      if (pair === 'EUR-USD' && t > 50 && t < 114) step = -0.0004;
      if (pair === 'EUR-USD' && t >= 114) step = +0.0006;
      if (pair === 'GBP-USD' && t >= 118) step = +0.0045;
      px *= 1 + step;
      bars.push({ ts: 1700000000000 + t * 3600000, close: px });
    }
    history.set(pair, bars);
  }

  for (const slotId of ['F13', 'F14', 'F15']) {
    const prof = getSlotProfile(slotId);
    assert.equal(prof.grossCap, 18.8);
    assert.equal(prof.dailyLock, 0.185);
    assert.ok(Array.isArray(prof.ratchetTiers) && prof.ratchetTiers.length === 3);
    assert.equal(prof.pyramidDeadband, 0.38);
    const w = computeTargetWeights(prof, history, {});
    const gross = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
    assert.ok(gross > 10.0 && gross <= prof.grossCap + 1e-6, `${slotId} expected active 18.8x weight, got ${gross}`);
  }

  // Verify Wave-1 16:00 NY New Year closeout & 16:20 NY final-day closeout
  assert.equal(getMarketPhase(new Date('2026-12-31T21:05:00Z')).phase, 'NEW_YEAR_FLATTEN');
  assert.equal(getMarketPhase(new Date('2027-01-04T21:22:00Z')).phase, 'FINAL_CLOSEOUT');

  // Verify profit pyramiding triggers when dayReturn >= +1.5% and deltaW = 0.50 (> 0.38 pyramidDeadband, < 0.90 base deadband)
  let added = 0;
  const clientPyrUp = new PredictedClient('https://api.predicted.gg', 'ct_sk_test', async (url, init) => {
    if (url.endsWith('/v1/account')) {
      return mockResponse(200, { equity: '105000', domains: [{ domain: 'fx', maintenance_requirement: '36000' }] });
    }
    if (url.endsWith('/v1/positions')) {
      return mockResponse(200, {
        items: [{ symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: '1921500', avg_cost: '162', unrealized_pnl: '5000' }],
      });
    }
    if (url.endsWith('/v1/orders')) {
      const b = JSON.parse(init.body);
      added += Number(b.qty);
      return mockResponse(201, { order: { id: 'o_pyr', filled_qty: b.qty, status: 'filled' } });
    }
    throw new Error(url);
  });
  const catalog = {
    bySymbol: new Map([['USD-JPY.MASSIVE_FX', { symbol: 'USD-JPY.MASSIVE_FX', pair: 'USD-JPY', venue: 'MASSIVE_FX', minQty: 1, qtyIncrement: 1, tradable: true, closeOnly: false, status: 'active' }]]),
    byPair: new Map([['USD-JPY', [{ symbol: 'USD-JPY.MASSIVE_FX', pair: 'USD-JPY', venue: 'MASSIVE_FX', minQty: 1, qtyIncrement: 1, tradable: true, closeOnly: false, status: 'active' }]]]),
  };
  await reconcileToTargetWeights({
    client: clientPyrUp,
    ledger: new SlotLedger(null, '11223344'),
    catalog,
    quotes: new Map([['USD-JPY', { pair: 'USD-JPY', mid: 162, spreadBps: 0.3 }]]),
    targetWeights: { 'USD-JPY': 18.8 }, // curW = 1921500/105000 = 18.30x -> delta = 0.50x (>0.38 pyramidDeadband, <0.90 base!)
    profile: getSlotProfile('F13'),
    phaseInfo: { phase: 'ACTIVE' },
    dayReturn: 0.05,
  });
  assert.ok(added > 40000, `Expected profit pyramiding to add >40k on +5% day, got ${added}`);
});

test('Rule 19: F16-F23 symmetric 18.8x single-pair bracket profiles and Day-5 closeout guards', () => {
  const expected = [
    ['F16', 'USD-JPY', 1],
    ['F17', 'USD-JPY', -1],
    ['F18', 'GBP-USD', 1],
    ['F19', 'GBP-USD', -1],
    ['F20', 'AUD-USD', 1],
    ['F21', 'AUD-USD', -1],
    ['F22', 'EUR-USD', 1],
    ['F23', 'EUR-USD', -1],
  ];
  const emptyHist = new Map();
  for (const [id, pair, dir] of expected) {
    const prof = getSlotProfile(id);
    assert.equal(prof.strategy, 'bracket_19x');
    assert.equal(prof.grossCap, 18.8);
    assert.equal(prof.dailyLock, 0.185);
    assert.ok(Array.isArray(prof.ratchetTiers) && prof.ratchetTiers.length >= 3);
    const w = computeTargetWeights(prof, emptyHist, {});
    assert.equal(w[pair], dir * 18.8);
    const gross = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
    assert.equal(gross, 18.8);
  }
  assert.equal(getMarketPhase(new Date('2026-12-31T20:52:00Z')).phase, 'NEW_YEAR_FLATTEN');
  assert.equal(getMarketPhase(new Date('2027-01-04T21:22:00Z')).phase, 'FINAL_CLOSEOUT');
  assert.equal(getMarketPhase(new Date('2027-01-04T21:15:00Z')).phase, 'ACTIVE');
});

test('Rule 20: Day-5 v5.0 All-Weather Elite Fleet — F23 5-tier profit-shield, F10 anti-USD 18.8x counter-strike, F12 18.5x adaptive, and 3.0m scale-in', () => {
  const f23 = getSlotProfile('F23');
  assert.equal(f23.dailyStop, -0.014);
  assert.equal(f23.ratchetTiers.length, 5);
  assert.equal(f23.ratchetTiers[0].activate, 0.024);
  assert.equal(f23.ratchetTiers[0].giveback, 0.008);
  assert.equal(f23.scaleInRetryMinutes, 3.0);

  const f19 = getSlotProfile('F19');
  assert.equal(f19.dailyStop, -0.024);
  assert.equal(f19.ratchetTiers.length, 4);
  assert.equal(f19.ratchetTiers[0].activate, 0.036);

  const f16 = getSlotProfile('F16');
  assert.equal(f16.dailyStop, -0.028);
  assert.equal(f16.scaleInRetryMinutes, 3.0);

  const f10 = getSlotProfile('F10');
  assert.equal(f10.strategy, 'anti_usd_19x');
  assert.equal(f10.grossCap, 18.8);
  assert.equal(f10.dailyStop, -0.022);
  assert.equal(f10.ratchetTiers.length, 4);

  const f12 = getSlotProfile('F12');
  assert.equal(f12.strategy, 'impulse_16x');
  assert.equal(f12.grossCap, 18.5);
  assert.equal(f12.dailyStop, -0.025);
  assert.equal(f12.ratchetTiers.length, 4);
});
