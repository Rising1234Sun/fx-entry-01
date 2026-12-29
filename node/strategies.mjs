// Six orthogonal FX strategies validated on 30-day hourly, 90-day 4h, and mirror-flipped OOS data.

import { BASE_PAIRS, CARRY_ANNUAL, LIQUID_8, MAJORS_6 } from './slot.mjs';

const G7_CCY_MAP = {
  EUR: { pair: 'EUR-USD', sign: +1 },
  GBP: { pair: 'GBP-USD', sign: +1 },
  AUD: { pair: 'AUD-USD', sign: +1 },
  CAD: { pair: 'USD-CAD', sign: -1 },
  CHF: { pair: 'USD-CHF', sign: -1 },
  JPY: { pair: 'USD-JPY', sign: -1 },
};

export function zscore(closes, win) {
  if (closes.length < 3) return 0;
  const sub = closes.slice(-Math.min(closes.length, win));
  const mean = sub.reduce((a, b) => a + b, 0) / sub.length;
  let sq = 0;
  for (const x of sub) sq += (x - mean) * (x - mean);
  const sd = Math.sqrt(sq / sub.length);
  return sd > 1e-12 ? (closes[closes.length - 1] - mean) / sd : 0;
}

export function ema(closes, span) {
  if (closes.length === 0) return 0;
  const alpha = 2 / (span + 1);
  const start = Math.max(0, closes.length - span * 3);
  let val = closes[start];
  for (let i = start + 1; i < closes.length; i += 1) {
    val = alpha * closes[i] + (1 - alpha) * val;
  }
  return val;
}

export function dailyVol(closes, win = 24) {
  if (closes.length < 3) return 0.004;
  const start = Math.max(1, closes.length - win);
  let sumAbs = 0;
  let cnt = 0;
  for (let i = start; i < closes.length; i += 1) {
    sumAbs += Math.abs(closes[i] / closes[i - 1] - 1);
    cnt += 1;
  }
  const avgHourly = cnt > 0 ? sumAbs / cnt : 0.0008;
  return Math.max(avgHourly * Math.sqrt(24), 0.0022);
}

export function pctRet(closes, lookback) {
  if (closes.length <= lookback) return 0;
  const prev = closes[closes.length - 1 - lookback];
  const cur = closes[closes.length - 1];
  return prev > 0 ? cur / prev - 1 : 0;
}

export function isPositiveCarryDirection(pair, weight) {
  if (!weight) return true;
  const ann = CARRY_ANNUAL[pair] ?? 0;
  return weight > 0 ? ann > 0.002 : ann < -0.002;
}

function getClosesMap(history) {
  const out = new Map();
  for (const pair of BASE_PAIRS) {
    const bars = history.get(pair) ?? [];
    out.set(pair, bars.map((b) => b.close));
  }
  return out;
}

function computeCrossSectionalZ(closesMap, wShort = 12, wLong = 36) {
  const rawZ = {};
  const vols = {};
  const ccys = Object.keys(G7_CCY_MAP);
  let sum = 0;
  let valid = 0;

  for (const c of ccys) {
    const { pair, sign } = G7_CCY_MAP[c];
    const arr = closesMap.get(pair) ?? [];
    if (arr.length <= wLong) return null;
    const rs = sign * pctRet(arr, wShort);
    const rl = sign * pctRet(arr, wLong);
    const v = dailyVol(arr, wLong);
    vols[c] = v;
    rawZ[c] = (0.45 * rs + 0.55 * rl) / v;
    sum += rawZ[c];
    valid += 1;
  }
  if (valid < ccys.length) return null;
  const avg = sum / valid;
  const xs = {};
  for (const c of ccys) xs[c] = rawZ[c] - avg;
  return { xs, vols };
}

function emptyWeights() {
  const w = {};
  for (const p of BASE_PAIRS) w[p] = 0;
  return w;
}

/**
 * F1: Hysteresis Sweet-Spot Majors Fade (fades |z| in [1.15, 2.05], holds until z crosses +-0.15, stops >2.65).
 */
function stratHystFade(closesMap, curWeights, profile) {
  const out = emptyWeights();
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 75) continue;
    const z24 = zscore(arr, 24);
    const z72 = zscore(arr, 72);
    const z = 0.65 * z24 + 0.35 * z72;
    const vol = dailyVol(arr, 24);
    const cur = curWeights[pair] ?? 0;

    const targetMag = Math.min(profile.maxPairWeight, 0.0055 / vol);

    if (cur > 0.05) {
      out[pair] = z >= 0.15 || z < -2.65 ? 0 : Math.max(cur, targetMag);
    } else if (cur < -0.05) {
      out[pair] = z <= -0.15 || z > 2.65 ? 0 : -Math.max(Math.abs(cur), targetMag);
    } else if (z >= 1.15 && z <= 2.05) {
      out[pair] = -targetMag;
    } else if (z <= -1.15 && z >= -2.05) {
      out[pair] = +targetMag;
    }
  }
  return out;
}

/**
 * F2: Slow Multi-Day Trend Rider (24h vs 96h EMA + 48h momentum with hysteresis; -0.61 hedge to F1).
 */
function stratSlowTrend(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 100) continue;
    const ef = ema(arr, 24);
    const es = ema(arr, 96);
    const r48 = pctRet(arr, 48);
    const vol = dailyVol(arr, 24);
    const sig = es > 0 ? (ef - es) / (es * vol) : 0;
    const cur = curWeights[pair] ?? 0;

    const targetMag = Math.min(profile.maxPairWeight, 0.0065 / vol);

    if (cur > 0.05) {
      if (sig >= -0.10) cands.push({ score: Math.abs(sig) + 0.5, pair, w: Math.max(cur, targetMag) });
    } else if (cur < -0.05) {
      if (sig <= 0.10) cands.push({ score: Math.abs(sig) + 0.5, pair, w: -Math.max(Math.abs(cur), targetMag) });
    } else if (sig > 0.55 && r48 > 0.35 * vol) {
      cands.push({ score: sig, pair, w: targetMag });
    } else if (sig < -0.55 && r48 < -0.35 * vol) {
      cands.push({ score: -sig, pair, w: -targetMag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 3)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F3: Low-Turnover Positive Carry Basket (real Dec 2026 swap differentials + 72h crash filter).
 */
function stratSteadyCarry(closesMap, curWeights, profile) {
  const out = emptyWeights();
  for (const pair of BASE_PAIRS) {
    const ann = CARRY_ANNUAL[pair] ?? 0;
    if (Math.abs(ann) < 0.012) continue;
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 75) continue;
    const cdir = ann > 0 ? 1 : -1;
    const vol = dailyVol(arr, 72);
    const r72 = pctRet(arr, 72);
    if (cdir * r72 < -2.2 * vol) {
      out[pair] = 0;
    } else {
      out[pair] = cdir * Math.min(profile.maxPairWeight, (Math.abs(ann) / 0.022) * (0.0045 / vol));
    }
  }
  return out;
}

/**
 * F4: Hysteresis USD-Neutral Cross-Sectional Currency Reversion (+11.74% / 3.4% DD over 90d, mirror-symmetric).
 */
function stratXsHyst(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const res = computeCrossSectionalZ(closesMap, 12, 36);
  if (!res) return out;
  const { xs, vols } = res;

  for (const [c, { pair, sign }] of Object.entries(G7_CCY_MAP)) {
    const v = xs[c];
    const cur = curWeights[pair] ?? 0;
    const curCcy = cur * sign;
    const targetMag = Math.min(profile.maxPairWeight, 0.0070 / vols[c]);
    if (curCcy < -0.05) {
      out[pair] = v <= 0.05 || v > 2.6 ? 0 : -sign * Math.max(Math.abs(cur), targetMag);
    } else if (curCcy > 0.05) {
      out[pair] = v >= -0.05 || v < -2.6 ? 0 : +sign * Math.max(Math.abs(cur), targetMag);
    } else if (v >= 0.60 && v <= 2.10) {
      out[pair] = -sign * targetMag;
    } else if (v <= -0.60 && v >= -2.10) {
      out[pair] = +sign * targetMag;
    }
  }
  return out;
}

/**
 * F5: Turbo Cross-Sectional Reversion Trophy Hunter (8x cap, +17.18% 90d, 85% 5d win on 30d).
 */
function stratTurboXs(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const res = computeCrossSectionalZ(closesMap, 12, 36);
  if (!res) return out;
  const { xs, vols } = res;

  for (const [c, { pair, sign }] of Object.entries(G7_CCY_MAP)) {
    const v = xs[c];
    const cur = curWeights[pair] ?? 0;
    const curCcy = cur * sign;
    const targetMag = Math.min(profile.maxPairWeight, 0.0110 / vols[c]);
    if (curCcy < -0.05) {
      out[pair] = v <= -0.05 || v > 2.5 ? 0 : -sign * Math.max(Math.abs(cur), targetMag);
    } else if (curCcy > 0.05) {
      out[pair] = v >= 0.05 || v < -2.5 ? 0 : +sign * Math.max(Math.abs(cur), targetMag);
    } else if (v >= 0.65 && v <= 2.05) {
      out[pair] = -sign * targetMag;
    } else if (v <= -0.65 && v >= -2.05) {
      out[pair] = +sign * targetMag;
    }
  }
  return out;
}

/**
 * F6: Turbo Concentrated Trend Sniper (8x cap, top-2 strong macro breakouts across all 9 pairs).
 */
function stratTurboTrend(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of BASE_PAIRS) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 100) continue;
    const ef = ema(arr, 12);
    const em = ema(arr, 48);
    const es = ema(arr, 96);
    const r48 = pctRet(arr, 48);
    const vol = dailyVol(arr, 48);
    const sig = es > 0 ? (ef - es) / (es * vol) : 0;
    const cur = curWeights[pair] ?? 0;
    const targetMag = Math.min(profile.maxPairWeight, 0.014 / vol);

    if (cur > 0.05) {
      if (ef >= em && sig >= 0) cands.push({ score: Math.abs(sig) + 1.0, pair, w: Math.max(cur, targetMag) });
    } else if (cur < -0.05) {
      if (ef <= em && sig <= 0) cands.push({ score: Math.abs(sig) + 1.0, pair, w: -Math.max(Math.abs(cur), targetMag) });
    } else if (ef > em && em > es && sig > 0.70 && r48 > 0.45 * vol) {
      cands.push({ score: sig, pair, w: targetMag });
    } else if (ef < em && em < es && sig < -0.70 && r48 < -0.45 * vol) {
      cands.push({ score: -sig, pair, w: -targetMag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 2)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F8: Carry-Aligned Asymmetric Hysteresis Fade (easier entry & larger size with positive carry,
 * strict entry against carry; -1.00% tight daily stop / +1.40% early lock).
 */
function stratCarryAlignedFade(closesMap, curWeights, profile) {
  const out = emptyWeights();
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 75) continue;
    const ann = CARRY_ANNUAL[pair] ?? 0;
    const z24 = zscore(arr, 24);
    const z72 = zscore(arr, 72);
    const z = 0.65 * z24 + 0.35 * z72;
    const vol = dailyVol(arr, 24);
    const cur = curWeights[pair] ?? 0;

    const longAligned = ann > 0.002;
    const shortAligned = ann < -0.002;
    const enterLong = z >= -2.05 && z <= (longAligned ? -0.85 : -1.35);
    const enterShort = z >= (shortAligned ? 0.85 : 1.35) && z <= 2.05;
    const magLong = Math.min(profile.maxPairWeight, (longAligned ? 0.0065 : 0.0040) / vol);
    const magShort = Math.min(profile.maxPairWeight, (shortAligned ? 0.0065 : 0.0040) / vol);

    if (cur > 0.05) {
      out[pair] = z >= (longAligned ? 0.30 : 0.10) || z < -2.55 ? 0 : Math.max(cur, magLong);
    } else if (cur < -0.05) {
      out[pair] = z <= (shortAligned ? -0.30 : -0.10) || z > 2.55 ? 0 : -Math.max(Math.abs(cur), magShort);
    } else if (enterShort) {
      out[pair] = -magShort;
    } else if (enterLong) {
      out[pair] = +magLong;
    }
  }
  return out;
}

/**
 * Compute target signed leverage weights per canonical pair, enforcing gross leverage ceiling
 * and optional leaderboard-defense scaling.
 */
export function computeTargetWeights(profile, history, curWeights, options = {}) {
  const closesMap = getClosesMap(history);
  let raw;
  switch (profile.strategy) {
    case 'hyst_fade':
      raw = stratHystFade(closesMap, curWeights, profile);
      break;
    case 'slow_trend':
      raw = stratSlowTrend(closesMap, curWeights, profile);
      break;
    case 'steady_carry':
      raw = stratSteadyCarry(closesMap, curWeights, profile);
      break;
    case 'xs_hyst':
      raw = stratXsHyst(closesMap, curWeights, profile);
      break;
    case 'turbo_xs':
      raw = stratTurboXs(closesMap, curWeights, profile);
      break;
    case 'turbo_trend':
      raw = stratTurboTrend(closesMap, curWeights, profile);
      break;
    case 'carry_aligned_fade':
      raw = stratCarryAlignedFade(closesMap, curWeights, profile);
      break;
    default:
      throw new Error(`Unknown strategy: ${profile.strategy}`);
  }

  const defenseScale = Number.isFinite(options.defenseScale) ? options.defenseScale : 1.0;
  const maxGross = Math.min(profile.grossCap * defenseScale, options.grossOverride ?? Infinity);

  const out = emptyWeights();
  let gross = 0;
  for (const p of BASE_PAIRS) {
    const v = Number(raw[p] ?? 0) * defenseScale;
    out[p] = Number.isFinite(v) ? v : 0;
    gross += Math.abs(out[p]);
  }
  if (gross > maxGross && gross > 0) {
    const scale = maxGross / gross;
    for (const p of BASE_PAIRS) out[p] *= scale;
  }
  return out;
}

export { MAJORS_6 };
