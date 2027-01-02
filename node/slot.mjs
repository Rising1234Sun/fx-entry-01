// Orthogonal slot configurations and FX instrument metadata for predicted-forex-week-01.

export const DEFAULT_SLOT = 'F23';

export const BASE_PAIRS = [
  'EUR-USD',
  'GBP-USD',
  'AUD-USD',
  'USD-CAD',
  'USD-CHF',
  'USD-JPY',
  'EUR-JPY',
  'EUR-GBP',
  'USD-MXN',
];

export const MAJORS_6 = [
  'EUR-USD',
  'GBP-USD',
  'AUD-USD',
  'USD-CAD',
  'USD-CHF',
  'USD-JPY',
];

export const LIQUID_8 = [
  'EUR-USD',
  'GBP-USD',
  'AUD-USD',
  'USD-CAD',
  'USD-CHF',
  'USD-JPY',
  'EUR-JPY',
  'EUR-GBP',
];

// Annualized base-minus-quote policy rate differential as of December 2026:
// Fed 4.125%, ECB 2.75%, BoE 4.00%, BoJ 1.50%, BoC 2.75%, RBA 4.85%, Banxico 6.25%, SNB 0.00%.
export const CARRY_ANNUAL = {
  'EUR-USD': 0.0275 - 0.04125, // -1.375% (SHORT earns)
  'GBP-USD': 0.0400 - 0.04125, // -0.125% (near zero)
  'AUD-USD': 0.0485 - 0.04125, // +0.725% (LONG earns)
  'USD-CAD': 0.04125 - 0.0275, // +1.375% (LONG earns; 3x Thu)
  'USD-CHF': 0.04125 - 0.0000, // +4.125% (LONG earns)
  'USD-JPY': 0.04125 - 0.0150, // +2.625% (LONG earns)
  'EUR-JPY': 0.0275 - 0.0150,  // +1.250% (LONG earns)
  'EUR-GBP': 0.0275 - 0.0400,  // -1.250% (SHORT earns)
  'USD-MXN': 0.04125 - 0.0625, // -2.125% (SHORT earns)
};

// Tighter live bid-ask spread gate (in bps) so 18.8x runners never open into thin rollover ticks.
export const MAX_OPEN_SPREAD_BPS = {
  'EUR-USD': 1.5,
  'GBP-USD': 1.6,
  'AUD-USD': 1.8,
  'USD-CAD': 1.6,
  'USD-CHF': 1.6,
  'USD-JPY': 1.6,
  'EUR-JPY': 1.8,
  'EUR-GBP': 1.6,
  'USD-MXN': 8.0,
};

// Hard global risk ceilings shared across the entire fleet.
export const HARD_RISK_LIMITS = {
  maxOrderEquityFrac: 0.235,      // Strictly below venue 25% open size_cap
  maxCloseUnitsMassiveFx: 95000,  // MASSIVE_FX 100k top-of-book depth for fast close/reduce
  maxOpenUnitsPerPassMassiveFx: 99500, // Strictly below 100k/min MASSIVE_FX volume_cap (zero wasted 422s)
  maxOpenChunksPerTick: 18,       // <=18 open orders/11m reserves >=12/30 bot_order_rate for instant flatten
  scaleInRetryMinutes: 3.2,       // Smooth ~55 orders/10m IP-safe multi-pass scale-in cadence
  maxGlobalGrossLeverage: 19.0,   // 38% maint margin on 5%-margin LIQUID_8 (~330 pips from liq cliff)
  maxMaintMarginRatio: 0.40,      // Abort opens if maintenance_requirement / equity > 40%
  maxOvernightGross: 8.0,         // Cap unharvested positive-carry overnight exposure
  maxSpreadBpsHardCap: 15.0,      // Never open any pair with spread > 15 bps
  minDailyStopFloor: -0.056,      // ~29-pip wide intraday stop survives NY noise far above liq cliff
  minTaggedShare: 0.80,           // Competition hard gate
  minWindowFills: 10,             // Competition hard gate
};

export const RATCHET_TIERS_19X = [
  { activate: 0.052, giveback: 0.014 },
  { activate: 0.088, giveback: 0.012 },
  { activate: 0.125, giveback: 0.010 },
];

export const RATCHET_TIERS_BRACKET_19X = [
  { activate: 0.075, giveback: 0.018 },
  { activate: 0.110, giveback: 0.016 },
  { activate: 0.145, giveback: 0.014 },
];

export const RATCHET_TIERS_DAY5_SHIELD = [
  { activate: 0.024, giveback: 0.008 },
  { activate: 0.045, giveback: 0.011 },
  { activate: 0.070, giveback: 0.013 },
  { activate: 0.100, giveback: 0.015 },
  { activate: 0.135, giveback: 0.015 },
];

export const RATCHET_TIERS_DAY5_SPEAR = [
  { activate: 0.036, giveback: 0.011 },
  { activate: 0.068, giveback: 0.013 },
  { activate: 0.102, giveback: 0.015 },
  { activate: 0.140, giveback: 0.014 },
];

export const SLOT_PROFILES = {
  F1: {
    id: 'F1',
    strategy: 'hyst_fade',
    grossCap: 5.0,
    maxPairWeight: 1.9,
    dailyStop: -0.015,
    dailyLock: 0.025,
    harvestRolloverPct: 0.0045,
    rebalMinutes: 30,
    deadband: 0.30,
    keepPositiveCarryOvernight: false,
  },
  F2: {
    id: 'F2',
    strategy: 'slow_trend',
    grossCap: 5.0,
    maxPairWeight: 2.0,
    dailyStop: -0.015,
    dailyLock: 0.030,
    harvestRolloverPct: 0.0080,
    rebalMinutes: 60,
    deadband: 0.35,
    keepPositiveCarryOvernight: true,
  },
  F3: {
    id: 'F3',
    strategy: 'steady_carry',
    grossCap: 5.0,
    maxPairWeight: 1.5,
    dailyStop: -0.015,
    dailyLock: 0.025,
    harvestRolloverPct: 0.0150,
    rebalMinutes: 120,
    deadband: 0.35,
    keepPositiveCarryOvernight: true,
  },
  F4: {
    id: 'F4',
    strategy: 'xs_hyst',
    grossCap: 5.5,
    maxPairWeight: 2.0,
    dailyStop: -0.015,
    dailyLock: 0.028,
    harvestRolloverPct: 0.0050,
    rebalMinutes: 30,
    deadband: 0.30,
    keepPositiveCarryOvernight: false,
  },
  F5: {
    id: 'F5',
    strategy: 'turbo_xs',
    grossCap: 8.0,
    maxPairWeight: 3.2,
    dailyStop: -0.0145,
    dailyLock: 0.042,
    harvestRolloverPct: 0.0100,
    rebalMinutes: 30,
    deadband: 0.35,
    keepPositiveCarryOvernight: false,
  },
  F6: {
    id: 'F6',
    strategy: 'turbo_trend',
    grossCap: 8.0,
    maxPairWeight: 4.0,
    dailyStop: -0.0145,
    dailyLock: 0.042,
    harvestRolloverPct: 0.0120,
    rebalMinutes: 45,
    deadband: 0.40,
    keepPositiveCarryOvernight: true,
  },
  F7: {
    id: 'F7',
    strategy: 'hyst_fade_turbo',
    grossCap: 7.5,
    maxPairWeight: 2.8,
    dailyStop: -0.0125,
    dailyLock: 0.022,
    harvestRolloverPct: 0.0040,
    rebalMinutes: 30,
    deadband: 0.35,
    keepPositiveCarryOvernight: false,
  },
  F9: {
    id: 'F9',
    strategy: 'sniper_fade_16x',
    grossCap: 16.0,
    maxPairWeight: 15.5,
    dailyStop: -0.036,
    dailyLock: 0.065,
    trailActivate: 0.042,
    trailGiveback: 0.011,
    harvestRolloverPct: 0.020,
    rebalMinutes: 11,
    deadband: 1.0,
    keepPositiveCarryOvernight: true,
  },
  F10: {
    id: 'F10',
    strategy: 'anti_usd_19x',
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.022,
    dailyLock: 0.185,
    trailActivate: 0.045,
    trailGiveback: 0.012,
    ratchetTiers: RATCHET_TIERS_DAY5_SPEAR,
    harvestRolloverPct: 0.030,
    rebalMinutes: 10,
    scaleInRetryMinutes: 3.0,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
  F11: {
    id: 'F11',
    strategy: 'cross_div_16x',
    grossCap: 16.0,
    maxPairWeight: 8.2,
    dailyStop: -0.035,
    dailyLock: 0.062,
    trailActivate: 0.040,
    trailGiveback: 0.010,
    harvestRolloverPct: 0.018,
    rebalMinutes: 11,
    deadband: 0.8,
    keepPositiveCarryOvernight: true,
  },
  F12: {
    id: 'F12',
    strategy: 'impulse_16x',
    grossCap: 18.5,
    maxPairWeight: 18.5,
    dailyStop: -0.025,
    dailyLock: 0.185,
    trailActivate: 0.048,
    trailGiveback: 0.013,
    ratchetTiers: RATCHET_TIERS_DAY5_SPEAR,
    harvestRolloverPct: 0.030,
    rebalMinutes: 10,
    scaleInRetryMinutes: 3.0,
    deadband: 0.9,
    pyramidDeadband: 0.40,
    keepPositiveCarryOvernight: false,
  },
  F13: {
    id: 'F13',
    strategy: 'pro_usd_19x',
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.039,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_19X,
    harvestRolloverPct: 0.040,
    rebalMinutes: 11,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: true,
  },
  F14: {
    id: 'F14',
    strategy: 'anti_usd_19x',
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.039,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_19X,
    harvestRolloverPct: 0.040,
    rebalMinutes: 11,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
  F15: {
    id: 'F15',
    strategy: 'box_breakout_19x',
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.039,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_19X,
    harvestRolloverPct: 0.040,
    rebalMinutes: 11,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
  F16: {
    id: 'F16',
    strategy: 'bracket_19x',
    bracketPair: 'USD-JPY',
    bracketDir: 1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.028,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_DAY5_SPEAR,
    harvestRolloverPct: 0.035,
    rebalMinutes: 12,
    scaleInRetryMinutes: 3.0,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
  F17: {
    id: 'F17',
    strategy: 'bracket_19x',
    bracketPair: 'USD-JPY',
    bracketDir: -1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.055,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_BRACKET_19X,
    harvestRolloverPct: 0.050,
    rebalMinutes: 15,
    scaleInRetryMinutes: 8.5,
    deadband: 0.9,
    pyramidDeadband: 0.45,
    keepPositiveCarryOvernight: false,
  },
  F18: {
    id: 'F18',
    strategy: 'bracket_19x',
    bracketPair: 'GBP-USD',
    bracketDir: 1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.055,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_BRACKET_19X,
    harvestRolloverPct: 0.050,
    rebalMinutes: 15,
    scaleInRetryMinutes: 8.5,
    deadband: 0.9,
    pyramidDeadband: 0.45,
    keepPositiveCarryOvernight: false,
  },
  F19: {
    id: 'F19',
    strategy: 'bracket_19x',
    bracketPair: 'GBP-USD',
    bracketDir: -1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.024,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_DAY5_SPEAR,
    harvestRolloverPct: 0.035,
    rebalMinutes: 12,
    scaleInRetryMinutes: 3.0,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
  F20: {
    id: 'F20',
    strategy: 'bracket_19x',
    bracketPair: 'AUD-USD',
    bracketDir: 1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.055,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_BRACKET_19X,
    harvestRolloverPct: 0.050,
    rebalMinutes: 15,
    scaleInRetryMinutes: 8.5,
    deadband: 0.9,
    pyramidDeadband: 0.45,
    keepPositiveCarryOvernight: false,
  },
  F21: {
    id: 'F21',
    strategy: 'bracket_19x',
    bracketPair: 'AUD-USD',
    bracketDir: -1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.035,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_DAY5_SPEAR,
    harvestRolloverPct: 0.035,
    rebalMinutes: 12,
    scaleInRetryMinutes: 3.0,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
  F22: {
    id: 'F22',
    strategy: 'bracket_19x',
    bracketPair: 'EUR-USD',
    bracketDir: 1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.055,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_BRACKET_19X,
    harvestRolloverPct: 0.050,
    rebalMinutes: 15,
    scaleInRetryMinutes: 8.5,
    deadband: 0.9,
    pyramidDeadband: 0.45,
    keepPositiveCarryOvernight: false,
  },
  F23: {
    id: 'F23',
    strategy: 'bracket_19x',
    bracketPair: 'EUR-USD',
    bracketDir: -1,
    grossCap: 18.8,
    maxPairWeight: 18.8,
    dailyStop: -0.014,
    dailyLock: 0.185,
    ratchetTiers: RATCHET_TIERS_DAY5_SHIELD,
    harvestRolloverPct: 0.025,
    rebalMinutes: 12,
    scaleInRetryMinutes: 3.0,
    deadband: 0.9,
    pyramidDeadband: 0.38,
    keepPositiveCarryOvernight: false,
  },
};

export function getSlotProfile(slotId) {
  const id = (slotId || DEFAULT_SLOT).toUpperCase();
  const profile = SLOT_PROFILES[id];
  if (!profile) {
    throw new Error(`Unknown slot profile: ${id}`);
  }
  return profile;
}
