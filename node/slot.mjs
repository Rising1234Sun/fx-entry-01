// Orthogonal slot configurations and FX instrument metadata for predicted-forex-week-01.

export const DEFAULT_SLOT = 'F8';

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

// Maximum acceptable live bid-ask spread (in bps) before refusing new opens.
export const MAX_OPEN_SPREAD_BPS = {
  'EUR-USD': 3.5,
  'GBP-USD': 3.5,
  'AUD-USD': 4.0,
  'USD-CAD': 4.0,
  'USD-CHF': 5.0,
  'USD-JPY': 4.0,
  'EUR-JPY': 5.0,
  'EUR-GBP': 5.0,
  'USD-MXN': 12.0,
};

// Hard global risk ceilings shared across the entire fleet.
export const HARD_RISK_LIMITS = {
  maxOrderEquityFrac: 0.20,      // Strictly below venue 25% size_cap
  maxGlobalGrossLeverage: 9.0,   // Far below 20x/10x liquidation cliff
  maxMaintMarginRatio: 0.35,     // Abort opens if maintenance_requirement / equity > 35%
  maxOvernightGross: 3.5,        // Cap overnight carry/trend leverage across 17:00 NY rollover
  maxSpreadBpsHardCap: 15.0,     // Never open any pair with spread > 15 bps
  minDailyStopFloor: -0.018,     // Never allow daily stop looser than -1.8%
  minTaggedShare: 0.80,          // Competition hard gate
  minWindowFills: 10,            // Competition hard gate
};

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
  F8: {
    id: 'F8',
    strategy: 'carry_aligned_fade',
    grossCap: 5.5,
    maxPairWeight: 1.8,
    dailyStop: -0.010,
    dailyLock: 0.014,
    harvestRolloverPct: 0.0065,
    rebalMinutes: 30,
    deadband: 0.30,
    keepPositiveCarryOvernight: true,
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
