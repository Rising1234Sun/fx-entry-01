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
 * F7: Scaled Hysteresis Majors Mean-Reversion (7.5x gross cap, tighter -1.25% daily stop / +2.2% lock).
 */
function stratHystFadeTurbo(closesMap, curWeights, profile) {
  const out = emptyWeights();
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 75) continue;
    const z24 = zscore(arr, 24);
    const z72 = zscore(arr, 72);
    const z = 0.65 * z24 + 0.35 * z72;
    const vol = dailyVol(arr, 24);
    const cur = curWeights[pair] ?? 0;

    const targetMag = Math.min(profile.maxPairWeight, 0.0085 / vol);

    if (cur > 0.05) {
      out[pair] = z >= 0.15 || z < -2.60 ? 0 : Math.max(cur, targetMag);
    } else if (cur < -0.05) {
      out[pair] = z <= -0.15 || z > 2.60 ? 0 : -Math.max(Math.abs(cur), targetMag);
    } else if (z >= 1.15 && z <= 2.05) {
      out[pair] = -targetMag;
    } else if (z <= -1.15 && z >= -2.05) {
      out[pair] = +targetMag;
    }
  }
  return out;
}

/**
 * F9: Concentrated Top-1 Dislocated LIQUID_8 Mean-Reversion Sniper (16x cap).
 */
function stratSniperFade16x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 75) continue;
    const z24 = zscore(arr, 24);
    const z72 = zscore(arr, 72);
    const z = 0.60 * z24 + 0.40 * z72;
    const vol = dailyVol(arr, 24);
    const cur = curWeights[pair] ?? 0;
    const mag = Math.min(profile.maxPairWeight, 0.045 / vol);

    if (cur > 0.1) {
      if (!(z >= 0.25 || z < -2.85)) {
        cands.push({ score: Math.abs(z) + 0.6, pair, w: Math.max(cur, mag) });
      }
    } else if (cur < -0.1) {
      if (!(z <= -0.25 || z > 2.85)) {
        cands.push({ score: Math.abs(z) + 0.6, pair, w: -Math.max(Math.abs(cur), mag) });
      }
    } else if (z >= 1.10 && z <= 2.35) {
      cands.push({ score: Math.abs(z), pair, w: -mag });
    } else if (z <= -1.10 && z >= -2.35) {
      cands.push({ score: Math.abs(z), pair, w: +mag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 1)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F10: Concentrated Top-1 USD Major Trend Continuation Sniper (16.5x cap, carry tie-breaker).
 */
function stratMacroUsd16x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of MAJORS_6) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 60) continue;
    const ef = ema(arr, 8);
    const es = ema(arr, 36);
    const vol = dailyVol(arr, 24);
    const r48 = pctRet(arr, 48);
    const r12 = pctRet(arr, 12);
    const sig = es > 0 ? (ef - es) / (es * vol) : 0;
    const ann = CARRY_ANNUAL[pair] ?? 0;
    const cur = curWeights[pair] ?? 0;
    const mag = Math.min(profile.maxPairWeight, 0.048 / vol);

    if (cur > 0.1) {
      if (sig > -0.20) {
        cands.push({ score: Math.abs(sig) + 0.8, pair, w: Math.max(cur, mag) });
      }
    } else if (cur < -0.1) {
      if (sig < 0.20) {
        cands.push({ score: Math.abs(sig) + 0.8, pair, w: -Math.max(Math.abs(cur), mag) });
      }
    } else if (sig > 0.40 && r48 > 0.15 * vol && r12 > -0.05 * vol) {
      cands.push({ score: sig + (ann > 0 ? 0.20 : 0), pair, w: +mag });
    } else if (sig < -0.40 && r48 < -0.15 * vol && r12 < 0.05 * vol) {
      cands.push({ score: -sig + (ann < 0 ? 0.20 : 0), pair, w: -mag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 1)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F11: USD-Neutral G7 Cross-Sectional Dispersion Sniper (+8x oversold vs -8x overbought).
 */
function stratCrossDiv16x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const res = computeCrossSectionalZ(closesMap, 12, 36);
  if (!res) return out;
  const { xs, vols } = res;

  const ranked = Object.keys(G7_CCY_MAP)
    .map((c) => ({ c, v: xs[c] }))
    .sort((a, b) => a.v - b.v);
  const lo = ranked[0];
  const hi = ranked[ranked.length - 1];
  const spreadZ = hi.v - lo.v;

  const loMeta = G7_CCY_MAP[lo.c];
  const hiMeta = G7_CCY_MAP[hi.c];
  const curLoSigned = (curWeights[loMeta.pair] ?? 0) * loMeta.sign;
  const curHiSigned = (curWeights[hiMeta.pair] ?? 0) * hiMeta.sign;
  const holdingPair =
    (curLoSigned > 0.1 || curHiSigned < -0.1) && curLoSigned >= -0.05 && curHiSigned <= 0.05;

  const magLo = Math.min(profile.maxPairWeight, 0.026 / vols[lo.c]);
  const magHi = Math.min(profile.maxPairWeight, 0.026 / vols[hi.c]);

  if (holdingPair && spreadZ >= 0.45 && Math.abs(lo.v) <= 2.85 && Math.abs(hi.v) <= 2.85) {
    out[loMeta.pair] = +loMeta.sign * Math.max(curLoSigned, magLo);
    out[hiMeta.pair] = -hiMeta.sign * Math.max(-curHiSigned, magHi);
  } else if (spreadZ >= 1.15 && Math.abs(lo.v) <= 2.60 && Math.abs(hi.v) <= 2.60) {
    out[loMeta.pair] = +loMeta.sign * magLo;
    out[hiMeta.pair] = -hiMeta.sign * magHi;
  }
  return out;
}

/**
 * F12: Concentrated Top-1 Fast 6h/18h Session Impulse Breakout Sniper (16.5x cap).
 */
function stratImpulse16x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 40) continue;
    const ef = ema(arr, 6);
    const es = ema(arr, 24);
    const vol = dailyVol(arr, 24);
    const r6 = pctRet(arr, 6);
    const r18 = pctRet(arr, 18);
    const sig = (0.6 * r6 + 0.4 * r18) / (0.6 * vol);
    const cur = curWeights[pair] ?? 0;
    const mag = Math.min(profile.maxPairWeight, 0.050 / vol);

    if (cur > 0.1) {
      if (ef >= es && r6 > -0.25 * vol) {
        cands.push({ score: Math.abs(sig) + 0.8, pair, w: Math.max(cur, mag) });
      }
    } else if (cur < -0.1) {
      if (ef <= es && r6 < 0.25 * vol) {
        cands.push({ score: Math.abs(sig) + 0.8, pair, w: -Math.max(Math.abs(cur), mag) });
      }
    } else if (ef > es && sig > 0.40) {
      cands.push({ score: sig, pair, w: +mag });
    } else if (ef < es && sig < -0.40) {
      cands.push({ score: -sig, pair, w: -mag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 1)) {
    out[item.pair] = item.w;
  }
  return out;
}

const USD_SIGN = {
  'EUR-USD': -1,
  'GBP-USD': -1,
  'AUD-USD': -1,
  'USD-CAD': +1,
  'USD-CHF': +1,
  'USD-JPY': +1,
};

const CORE_ANTI_4 = ['EUR-USD', 'GBP-USD', 'USD-CHF', 'USD-JPY'];

/**
 * F13: Uncapped 18.8x Pro-USD Trend Pyramid Runner across MAJORS_6.
 */
function stratProUsd19x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of MAJORS_6) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 60) continue;
    const sgn = USD_SIGN[pair];
    const vol = dailyVol(arr, 24);
    const ef = ema(arr, 6);
    const es = ema(arr, 30);
    const trend = es > 0 ? sgn * ((ef - es) / (es * vol)) : 0;
    const m24 = (sgn * pctRet(arr, 24)) / vol;
    const score = 0.6 * trend + 0.4 * m24;
    const cur = curWeights[pair] ?? 0;
    const mag = Math.min(profile.maxPairWeight, 0.058 / vol);

    if (cur * sgn > 0.1) {
      if (score > -0.10) {
        cands.push({ score: score + 0.6, pair, w: sgn * Math.max(Math.abs(cur), mag) });
      }
    } else if (score > 0.15) {
      cands.push({ score, pair, w: sgn * mag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 1)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F14: Uncapped 18.8x European/Yen Anti-USD Squeeze Runner (EUR/GBP/CHF/JPY, complements F9 AUD).
 */
function stratAntiUsd19x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of CORE_ANTI_4) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 75) continue;
    const sgn = -USD_SIGN[pair];
    const vol = dailyVol(arr, 24);
    const z72Usd = USD_SIGN[pair] * zscore(arr, 72);
    const rec4 = (sgn * pctRet(arr, 4)) / vol;
    const rec12 = (sgn * pctRet(arr, 12)) / vol;
    const score = 0.55 * z72Usd + 0.45 * (0.6 * rec4 + 0.4 * rec12);
    const cur = curWeights[pair] ?? 0;
    const mag = Math.min(profile.maxPairWeight, 0.058 / vol);

    if (cur * sgn > 0.1) {
      if (score > -0.15 && rec4 > -0.65) {
        cands.push({ score: score + 0.6, pair, w: sgn * Math.max(Math.abs(cur), mag) });
      }
    } else if ((z72Usd > 0.55 && rec4 > -0.25) || score > 0.40) {
      cands.push({ score, pair, w: sgn * mag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 1)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F15: Uncapped 18.8x 8-Hour Range Institutional Breakout Runner across LIQUID_8.
 */
function stratBoxBreakout19x(closesMap, curWeights, profile) {
  const out = emptyWeights();
  const cands = [];
  for (const pair of LIQUID_8) {
    const arr = closesMap.get(pair) ?? [];
    if (arr.length < 30) continue;
    const vol = dailyVol(arr, 24);
    const pxNow = arr[arr.length - 1];
    const box = arr.slice(-9, -1);
    const hi = Math.max(...box);
    const lo = Math.min(...box);
    const midBox = 0.5 * (hi + lo);
    const r2 = pctRet(arr, 2);
    const cur = curWeights[pair] ?? 0;
    const mag = Math.min(profile.maxPairWeight, 0.058 / vol);

    if (cur > 0.1) {
      if (pxNow >= midBox && r2 > -0.30 * vol) {
        cands.push({ score: (pxNow / lo - 1) / vol + 0.6, pair, w: Math.max(cur, mag) });
      }
    } else if (cur < -0.1) {
      if (pxNow <= midBox && r2 < 0.30 * vol) {
        cands.push({ score: (hi / pxNow - 1) / vol + 0.6, pair, w: -Math.max(Math.abs(cur), mag) });
      }
    } else if (pxNow > hi && (pxNow / hi - 1) + 0.5 * r2 > 0.08 * vol) {
      cands.push({ score: (pxNow / lo - 1) / vol, pair, w: +mag });
    } else if (pxNow < lo && (1 - pxNow / lo) - 0.5 * r2 > 0.08 * vol) {
      cands.push({ score: (hi / pxNow - 1) / vol, pair, w: -mag });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  for (const item of cands.slice(0, 1)) {
    out[item.pair] = item.w;
  }
  return out;
}

/**
 * F16-F23: Single-pair directional 18.8x runner with zero signal churn.
 */
function stratBracket19x(profile) {
  const out = emptyWeights();
  if (profile.bracketPair && (profile.bracketDir === 1 || profile.bracketDir === -1)) {
    out[profile.bracketPair] = profile.bracketDir * profile.maxPairWeight;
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
    case 'hyst_fade_turbo':
      raw = stratHystFadeTurbo(closesMap, curWeights, profile);
      break;
    case 'sniper_fade_16x':
      raw = stratSniperFade16x(closesMap, curWeights, profile);
      break;
    case 'macro_usd_16x':
      raw = stratMacroUsd16x(closesMap, curWeights, profile);
      break;
    case 'cross_div_16x':
      raw = stratCrossDiv16x(closesMap, curWeights, profile);
      break;
    case 'impulse_16x':
      raw = stratImpulse16x(closesMap, curWeights, profile);
      break;
    case 'pro_usd_19x':
      raw = stratProUsd19x(closesMap, curWeights, profile);
      break;
    case 'anti_usd_19x':
      raw = stratAntiUsd19x(closesMap, curWeights, profile);
      break;
    case 'box_breakout_19x':
      raw = stratBoxBreakout19x(closesMap, curWeights, profile);
      break;
    case 'bracket_19x':
      raw = stratBracket19x(profile);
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
