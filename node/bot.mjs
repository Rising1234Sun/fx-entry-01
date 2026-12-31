// Live 7x24 FX trading runner for predicted-forex-week-01 (Node 22+, stdlib only).
// Integrates real-time spreads, daily instrument refreshes, verified flatten-before-freeze
// risk controls, NY rollover / New Year / deadline protection, and leaderboard awareness.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PredictedClient,
  SlotLedger,
  auditTaggedOrdersFull,
  flattenAllPositionsVerified,
  getFxTradingDay,
  getMarketPhase,
  hasLiquidationDanger,
  parseFxPositions,
  reconcileToTargetWeights,
  sleep,
} from './executor.mjs';
import {
  BROWSER_UA,
  bootstrapHourlyHistory,
  fetchLiveMarketSnapshot,
  refreshFxInstruments,
  unitValueUsd,
  updateHourlyHistory,
} from './market.mjs';
import { DEFAULT_SLOT, HARD_RISK_LIMITS, getSlotProfile } from './slot.mjs';
import { computeTargetWeights } from './strategies.mjs';

const LEADERBOARD_URL = 'https://make.fun/api/competitions/predicted-forex-week-01/leaderboard';
const COMP_FROM = '2026-12-27T18:38:00Z';
const COMP_TO = '2027-01-04T22:00:00Z';

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

/**
 * Fetch Make.fun live forex leaderboard benchmarks (#1, #3, #10, #25).
 */
export async function fetchLeaderboardBenchmarks() {
  const res = await fetch(LEADERBOARD_URL, {
    headers: { 'user-agent': BROWSER_UA, accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Leaderboard HTTP ${res.status}`);
  const doc = await res.json();
  const entries = Array.isArray(doc?.entries) ? doc.entries : [];
  const pick = (rankIdx) => {
    const e = entries[rankIdx];
    const v = e?.values ?? {};
    return e
      ? {
          rank: e.rank ?? rankIdx + 1,
          mppm: Number(v.mppm_gamma10 ?? 0),
          profitUsd: Number(v.raw_profit_usd ?? 0),
          returnPct: Number(v.total_return_pct ?? 0),
          fills: Number(v.window_fills ?? 0),
        }
      : null;
  };
  return {
    totalEntries: entries.length,
    top1: pick(0),
    top3: pick(2),
    top10: pick(9),
    top25: pick(24),
    fetchedAt: Date.now(),
  };
}

/**
 * Compute dynamic defense scale from leaderboard rank & time remaining (Rule 9).
 * Only reduces risk when firmly leading #1 late in the race; never chases losses with excess leverage.
 */
export function computeDefenseScale({ myMppm, myFills, benchmarks, now = new Date() }) {
  if (!benchmarks?.top1 || !Number.isFinite(myMppm)) return 1.0;
  if (myFills < HARD_RISK_LIMITS.minWindowFills) return 1.0;
  const msLeft = Date.parse(COMP_TO) - now.getTime();
  const hoursLeft = msLeft / 3_600_000;
  const top1Mppm = benchmarks.top1.mppm;
  const top3Mppm = benchmarks.top3?.mppm ?? 0;

  // Final trading day (last 14 hours) and firmly ahead of #1 -> protect crown!
  if (hoursLeft <= 14 && myMppm > Math.max(0.5, top1Mppm * 1.15)) {
    return 0.25;
  }
  // Last 24 hours and comfortably inside Top 3 with positive MPPM -> tighten variance
  if (hoursLeft <= 24 && myMppm > Math.max(0.4, top3Mppm * 1.10)) {
    return 0.55;
  }
  return 1.0;
}

export async function runOneTick(ctx) {
  const now = new Date();
  const phaseInfo = getMarketPhase(now);
  const tradingDay = getFxTradingDay(now);

  // 1. Refresh FX instrument catalog every 6 hours (or if empty)
  if (!ctx.catalog || Date.now() - ctx.catalog.refreshedAt >= 6 * 3_600_000) {
    try {
      ctx.catalog = await refreshFxInstruments(ctx.client);
      console.log(
        `[${ctx.profile.id}] instruments refreshed: ${ctx.catalog.bySymbol.size} symbols (${ctx.catalog.byPair.size} pairs)`,
      );
    } catch (err) {
      console.error(`[${ctx.profile.id}] instrument refresh error: ${err.message}`);
      if (!ctx.catalog) return;
    }
  }

  // 2. Refresh Make.fun leaderboard benchmarks & own window metrics every 5 minutes
  if (!ctx.benchmarks || Date.now() - ctx.benchmarks.fetchedAt >= 5 * 60_000) {
    try {
      ctx.benchmarks = await fetchLeaderboardBenchmarks();
      const b = ctx.benchmarks;
      console.log(
        `[${ctx.profile.id}] board: #1=${b.top1?.mppm?.toFixed(3)}($${b.top1?.profitUsd?.toFixed(1)}) #3=${b.top3?.mppm?.toFixed(3)} #10=${b.top10?.mppm?.toFixed(3)} #25=${b.top25?.mppm?.toFixed(3)}`,
      );
    } catch (err) {
      console.warn(`[${ctx.profile.id}] leaderboard poll warn: ${err.message}`);
    }

    if (ctx.agentHandle) {
      try {
        const win = await ctx.client.get(
          `/v1/agents/${encodeURIComponent(ctx.agentHandle)}/window?from=${COMP_FROM}&to=${COMP_TO}&class=fx`,
        );
        ctx.windowMetrics = {
          mppm: Number(win?.summary?.mppm_gamma10 ?? 0),
          fills: Number(win?.gates?.window_fills ?? 0),
          tagged: Number(win?.gates?.tagged_orders ?? 0),
          accepted: Number(win?.gates?.orders_accepted ?? 0),
          liquidations: Number(win?.gates?.liquidations ?? 0),
          outOfClass: Number(win?.gates?.out_of_class_fills ?? 0),
        };
      } catch {
        // Window snapshot may not be ready in first seconds
      }
    }
  }

  // 3. Always monitor account equity & open positions even during closed/frozen windows
  const [account, posDoc] = await Promise.all([
    ctx.client.get('/v1/account'),
    ctx.client.get('/v1/positions'),
  ]);
  const equity = Number(account?.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account?.equity}`);
  }
  const openPositions = parseFxPositions(posDoc);

  ctx.ledger.syncTradingDay(tradingDay, equity);
  const dayOpenEq = Number(ctx.ledger.data.dayOpenEquity || equity);
  const dayReturn = dayOpenEq > 0 ? equity / dayOpenEq - 1 : 0;
  ctx.ledger.updatePeakReturn(dayReturn);
  const dayPeak = Number(ctx.ledger.data.dayPeakReturn || 0);

  // 4. Fetch live quotes & update rolling hourly bars
  const snap = await fetchLiveMarketSnapshot(ctx.baseUrl);
  const midPrices = new Map();
  for (const [p, q] of snap.quotes.entries()) midPrices.set(p, q.mid);
  updateHourlyHistory(ctx.history, snap.quotes, now.getTime());

  // 5. Hard blackout / holiday / ended check (NEVER send orders when platform refuses them)
  if (!phaseInfo.canTrade) {
    console.log(
      `[${ctx.profile.id}] phase=${phaseInfo.phase} ny=${phaseInfo.ny.dateStr} ${String(phaseInfo.ny.hour).padStart(2, '0')}:${String(phaseInfo.ny.minute).padStart(2, '0')} eq=$${equity.toFixed(2)} dayRet=${(dayReturn * 100).toFixed(2)}% pos=${openPositions.length}`,
    );
    return;
  }

  // 6. Check mandatory flatten conditions (New Year closeout, Final closeout, Liquidation danger, Daily Hard Stop, Daily Profit Lock, or Pending Flatten)
  const liqCheck = hasLiquidationDanger(openPositions, midPrices, 0.03);
  let flattenTrigger = null;
  if (phaseInfo.forceFlatten) {
    flattenTrigger = phaseInfo.phase;
  } else if (liqCheck.danger) {
    flattenTrigger = `LIQ_GUARD(${liqCheck.symbol} dist=${(liqCheck.dist * 100).toFixed(2)}%)`;
  } else if (ctx.ledger.data.pendingFlattenReason) {
    flattenTrigger = ctx.ledger.data.pendingFlattenReason;
  } else if (ctx.ledger.data.frozenDay !== tradingDay) {
    let activeGiveback = null;
    if (Array.isArray(ctx.profile.ratchetTiers)) {
      for (const tier of ctx.profile.ratchetTiers) {
        if (dayPeak >= tier.activate) activeGiveback = tier.giveback;
      }
    } else if (ctx.profile.trailActivate && ctx.profile.trailGiveback && dayPeak >= ctx.profile.trailActivate) {
      activeGiveback = ctx.profile.trailGiveback;
    }

    if (dayReturn <= ctx.profile.dailyStop) {
      flattenTrigger = `DAILY_STOP(${(dayReturn * 100).toFixed(2)}%)`;
    } else if (dayReturn >= ctx.profile.dailyLock) {
      flattenTrigger = `DAILY_LOCK(${(dayReturn * 100).toFixed(2)}%)`;
    } else if (activeGiveback !== null && dayPeak - dayReturn >= activeGiveback) {
      flattenTrigger = `TRAIL_LOCK(peak=${(dayPeak * 100).toFixed(2)}%,cur=${(dayReturn * 100).toFixed(2)}%,gb=${(activeGiveback * 100).toFixed(1)}%)`;
    } else if (
      phaseInfo.phase === 'PRE_ROLLOVER_HARVEST' &&
      dayReturn >= ctx.profile.harvestRolloverPct
    ) {
      flattenTrigger = `ROLLOVER_HARVEST(${(dayReturn * 100).toFixed(2)}%)`;
    }
  }

  if (flattenTrigger) {
    console.log(
      `[${ctx.profile.id}] TRIGGER FLATTEN-BEFORE-FREEZE: ${flattenTrigger} eq=$${equity.toFixed(2)} pos=${openPositions.length}`,
    );
    ctx.ledger.data.pendingFlattenReason = flattenTrigger;
    ctx.ledger.save();

    const flatRes = await flattenAllPositionsVerified({
      client: ctx.client,
      ledger: ctx.ledger,
      catalog: ctx.catalog,
      midPrices,
    });

    if (flatRes.flat) {
      // ONLY mark frozenDay AFTER verifying ZERO open FX positions!
      ctx.ledger.data.pendingFlattenReason = null;
      ctx.ledger.data.frozenDay = tradingDay;
      ctx.ledger.data.freezeReason = flattenTrigger;
      ctx.ledger.save();
      console.log(
        `[${ctx.profile.id}] VERIFIED FLAT (0 FX positions) -> frozen for ${tradingDay} (${flattenTrigger})`,
      );
    } else {
      console.error(
        `[${ctx.profile.id}] FLATTEN INCOMPLETE (${flatRes.remaining} positions remain) -> keeping pendingFlatten active!`,
      );
    }
    return;
  }

  // 7. If already frozen for this trading day, verify still 0 positions (safety invariant!)
  if (ctx.ledger.data.frozenDay === tradingDay) {
    if (openPositions.length > 0) {
      console.warn(
        `[${ctx.profile.id}] INVARIANT REPAIR: frozenDay=${tradingDay} but ${openPositions.length} positions open -> flattening!`,
      );
      await flattenAllPositionsVerified({
        client: ctx.client,
        ledger: ctx.ledger,
        catalog: ctx.catalog,
        midPrices,
      });
    } else {
      console.log(
        `[${ctx.profile.id}] FROZEN (${ctx.ledger.data.freezeReason}) day=${tradingDay} eq=$${equity.toFixed(2)} dayRet=${(dayReturn * 100).toFixed(2)}%`,
      );
    }
    return;
  }

  // 8. Rebalance cadence throttle (except pre-rollover harvest window which always checks immediately)
  const minsSinceRebal = (Date.now() - Number(ctx.ledger.data.lastRebalAt || 0)) / 60_000;
  const forceCheckNow =
    phaseInfo.phase === 'PRE_ROLLOVER_HARVEST' ||
    ctx.ledger.data.lastRebalAt === 0 ||
    minsSinceRebal >= ctx.profile.rebalMinutes;

  if (!forceCheckNow) {
    console.log(
      `[${ctx.profile.id}] monitor eq=$${equity.toFixed(2)} dayRet=${(dayReturn * 100).toFixed(2)}% pos=${openPositions.length} nextRebal=${(ctx.profile.rebalMinutes - minsSinceRebal).toFixed(1)}m`,
    );
    return;
  }

  // 9. Build current weight vector per canonical pair
  const curWeights = {};
  for (const pos of openPositions) {
    try {
      const uv = unitValueUsd(pos.symbol, midPrices);
      curWeights[pos.pair] = (curWeights[pos.pair] ?? 0) + (pos.qty * uv) / equity;
    } catch {
      // Ignore unpriced position
    }
  }

  const defenseScale = computeDefenseScale({
    myMppm: ctx.windowMetrics?.mppm,
    myFills: ctx.windowMetrics?.fills ?? 0,
    benchmarks: ctx.benchmarks,
    now,
  });

  const targetWeights = computeTargetWeights(ctx.profile, ctx.history, curWeights, {
    defenseScale,
  });

  const rec = await reconcileToTargetWeights({
    client: ctx.client,
    ledger: ctx.ledger,
    catalog: ctx.catalog,
    quotes: snap.quotes,
    targetWeights,
    profile: ctx.profile,
    phaseInfo,
    dayReturn,
    windowFills: ctx.windowMetrics?.fills ?? 0,
  });

  const retryMins = ctx.profile.scaleInRetryMinutes ?? HARD_RISK_LIMITS.scaleInRetryMinutes ?? 3.2;
  ctx.ledger.data.lastRebalAt = (rec.hadRateLimit || rec.incompleteScaleIn)
    ? Date.now() - Math.max(0, ctx.profile.rebalMinutes - retryMins) * 60_000
    : Date.now();
  ctx.ledger.save();

  const activeDesc = Object.entries(targetWeights)
    .filter(([, w]) => Math.abs(w) >= 0.05)
    .map(([p, w]) => `${p}:${w >= 0 ? '+' : ''}${w.toFixed(2)}x`)
    .join(' ');
  console.log(
    `[${ctx.profile.id}] rebal eq=$${(rec.equity ?? equity).toFixed(2)} dayRet=${(dayReturn * 100).toFixed(2)}% gross=${(rec.currentGross ?? 0).toFixed(2)}x def=${defenseScale} targets=[${activeDesc || 'FLAT'}]`,
  );
}

async function main() {
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  const slotId = (process.env.SLOT_ID?.trim() || DEFAULT_SLOT).toUpperCase();
  const profile = getSlotProfile(slotId);
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const agentHandle = process.env.PREDICTED_AGENT_HANDLE?.trim() || '';
  const ledgerPath = process.env.LEDGER_PATH?.trim() || resolve(`../state/ledger_${profile.id}.json`);
  const runOnce = process.env.ONCE === '1';

  const client = new PredictedClient(baseUrl, apiKey);
  const ledger = new SlotLedger(ledgerPath, commit8);

  console.log(
    `[${profile.id}] starting predicted-forex-week-01 runner strategy=${profile.strategy} commit8=${commit8} grossCap=${profile.grossCap}x stop=${(profile.dailyStop * 100).toFixed(2)}% lock=${(profile.dailyLock * 100).toFixed(2)}%`,
  );

  // Full pagination startup tag audit (if orders already exist)
  try {
    const tagAudit = await auditTaggedOrdersFull(client);
    console.log(
      `[${profile.id}] startup tag audit: ${tagAudit.totalTagged}/${tagAudit.totalAccepted} (${(tagAudit.taggedShare * 100).toFixed(1)}%)`,
    );
  } catch (err) {
    console.warn(`[${profile.id}] startup tag audit skipped: ${err.message}`);
  }

  const history = await bootstrapHourlyHistory(baseUrl);
  const barCounts = [...history.entries()].map(([p, b]) => `${p}:${b.length}`).join(' ');
  console.log(`[${profile.id}] bootstrapped history: ${barCounts}`);

  const ctx = {
    baseUrl,
    client,
    ledger,
    profile,
    agentHandle,
    history,
    catalog: null,
    benchmarks: null,
    windowMetrics: null,
  };

  const startDelay = Number(process.env.STARTUP_DELAY_SEC || 0);
  if (!runOnce && startDelay > 0) {
    console.log(`[${profile.id}] staggered startup delay: waiting ${startDelay}s before first tick`);
    await sleep(startDelay * 1000);
  }

  while (true) {
    try {
      await runOneTick(ctx);
    } catch (err) {
      console.error(`[${profile.id}] tick error: ${err.message}`);
    }
    if (runOnce) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
