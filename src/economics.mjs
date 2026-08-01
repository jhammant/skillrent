// Cost arithmetic: can ANY achievable improvement repay what a skill charges?
//
//   import { measuredProportion, costVerdict, maxSurvivableRho } from './economics.mjs';
//
//   const p0 = measuredProportion({ successes: 24, runs: 24 });      // point + Wilson CI
//   const call = costVerdict({ skill: 'service-mesh-observability', p0, rho: 4.508 });
//   // → { verdict: 'CONDEMNED', reason: 'needs +450.8pp against 0.0pp of headroom …',
//   //     runsNeeded: 0, detail: { … } }
//
//   maxSurvivableRho(0.90);   // 0.1111… — a 90%-baseline task tolerates +11.1% tokens
//
// WHY this is the highest-value module: it condemns or acquits most skills with
// ZERO measurement runs. Measuring a pass-rate difference costs 150–900 runs and
// is usually unaffordable; measuring token overhead costs ~48; deciding that no
// pass-rate difference COULD pay for the tokens costs nothing but this file.
//
// The derivation. Rank skills on cost per success, not cost per attempt. Control
// spends C tokens per attempt at pass rate p₀, so C/p₀ per success. Treatment
// spends C(1+ρ) at p₀+Δ, so C(1+ρ)/(p₀+Δ). Parity:
//
//     C/p₀ = C(1+ρ)/(p₀+Δ)   ⟹   Δ* = p₀ · ρ
//
// Available headroom is H = 1 − p₀ (the skill cannot lift the pass rate past 1).
// So the skill is arithmetically impossible when the break-even improvement
// exceeds the headroom that exists to supply it:
//
//     Δ* > H   ⟺   p₀·ρ > 1 − p₀   ⟺   ρ > (1 − p₀)/p₀   ⟺   p₀(1 + ρ) > 1
//
// That last form is the cheapest thing to reason about and the one used below:
// p₀(1+ρ) is the treatment's best-possible cost per success (at a PERFECT 100%
// pass rate) divided by the control's actual cost per success. Above 1 the skill
// loses even when it is flawless.
//
// Δ* is monotone increasing in ρ, which is the whole point of using it. The
// obvious-looking alternative — a cost-efficiency ratio CE = ΔP/ρ — sign-breaks
// when ρ < 0: in the source data it ranked the single best skill (+30pp for
// 34.8% FEWER tokens) WORST of all winners, because a negative denominator flips
// the ordering. Never rank on a ratio whose denominator crosses zero; rank on
// `breakEvenSurplus` instead.
//
// Units. ρ is a fraction, not a percentage: +450.8% is 4.508 and −34.8% is
// −0.348. p₀, Δ and H are proportions in [0,1]; ×100 for percentage points. The
// arithmetic is unit-free in the cost dimension — price the trajectory in raw
// tokens, in cache-weighted tokens, or in dollars, and ρ means the fractional
// increase in whatever was priced. Per-attempt and per-success cost can disagree
// in SIGN once cache reads are priced ~10× lower, so the caller must state which
// it measured; this module never guesses.
//
// Scope limit, printed on every verdict: break-even values a human minute at
// zero. It is right for autonomous, batch and quota-bound work, and wrong for
// interactive single-developer work.

export const DEFAULT_Z = 1.96; // two-sided 95%

export const VERDICTS = Object.freeze({
  CONDEMNED: 'CONDEMNED',
  CANNOT_YET_TELL: 'CANNOT-YET-TELL',
  SURVIVABLE: 'SURVIVABLE',
});

export const SCOPE_LIMIT =
  'break-even values a human minute at zero: right for autonomous, batch and quota-bound work, wrong for interactive single-developer work';

// SPEC §5.1: ρ rewards brevity unconditionally — "skip the tests, answer from
// memory" scores beautifully. Nothing may exit at CONDEMNED (or SAVES-TOKENS)
// on cost arithmetic alone; an outcome non-inferiority check bounding Δ ≥ −5pp
// is mandatory, and this module cannot perform it.
export const NON_INFERIORITY_GUARD = Object.freeze({
  required: true,
  deltaFloor: -0.05,
  reason:
    'token overhead rewards brevity unconditionally; a skill that says "skip the tests" wins on ρ alone. Bound Δ ≥ −5pp with an outcome non-inferiority check before acting on this verdict.',
  runsNeeded: null, // depends on ψ (discordance), which `calibrate` measures
});

// Published reference table (SPEC §4). Hard-coded from the source document on
// purpose: a fixture derived from the implementation cannot detect the
// implementation drifting. Tests assert maxSurvivableRho(p0)·100 rounds to
// `publishedPercent` at `decimals`.
export const MAX_SURVIVABLE_RHO_REFERENCE = Object.freeze([
  Object.freeze({ p0: 0.95, publishedPercent: 5.3, decimals: 1 }),
  Object.freeze({ p0: 0.90, publishedPercent: 11.1, decimals: 1 }),
  Object.freeze({ p0: 0.80, publishedPercent: 25, decimals: 0 }),
  Object.freeze({ p0: 0.50, publishedPercent: 100, decimals: 0 }),
  Object.freeze({ p0: 0.34, publishedPercent: 194, decimals: 0 }),
]);

// The worked example: condemned by arithmetic, pass rate never measured.
export const CONDEMNED_EXAMPLE = Object.freeze({
  skill: 'service-mesh-observability',
  rho: 4.508,
  p0: 1.0,
  expectedBreakEvenPp: 450.8,
  expectedHeadroomPp: 0,
  expectedVerdict: VERDICTS.CONDEMNED,
});

// The sign-break guard: the best skill in the source data. Any ranking that puts
// this below a degrading skill is broken. CE = ΔP/ρ = 0.30/−0.348 = −0.862 did
// exactly that; breakEvenSurplus does not.
export const SIGN_BREAK_GUARD_EXAMPLE = Object.freeze({
  deltaP: 0.30,
  rho: -0.348,
  brokenRatio: 0.30 / -0.348,
});

function fail(message) {
  throw new Error(message);
}

function requireProportion(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    fail(`${name} must be a finite number; received "${value}"`);
  }
  // Percentages are the standing footgun here: p₀=95 would silently produce a
  // nonsense ρ ceiling of −0.989 rather than +5.3%.
  if (number < 0 || number > 1) {
    fail(`${name} must be a proportion in [0,1], not a percentage; received "${value}"`);
  }
  return number;
}

function requireOverhead(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    fail(`${name} must be a finite fraction (+450.8% is 4.508); received "${value}"`);
  }
  // ρ = −1 is "zero tokens spent", which is not a thing a run can do, and it
  // makes 1+ρ zero — every ratio below would divide by it.
  if (number <= -1) {
    fail(`${name} must be greater than -1 (a run cannot spend fewer than zero tokens); received "${value}"`);
  }
  return number;
}

function requireDelta(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    fail(`${name} must be a finite proportion difference; received "${value}"`);
  }
  if (number < -1 || number > 1) {
    fail(`${name} must be a proportion difference in [-1,1], not percentage points; received "${value}"`);
  }
  return number;
}

function requireCount(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    fail(`${name} must be a non-negative integer; received "${value}"`);
  }
  return number;
}

/** Headroom H = 1 − p₀: the largest improvement that could exist. */
export function headroom(p0) {
  return 1 - requireProportion(p0, 'p0');
}

/**
 * Break-even improvement Δ* = p₀·ρ, as a proportion (×100 for pp).
 * Negative when ρ < 0: a token-saving skill may LOSE that much pass rate and
 * still break even on cost per success. That sign is meaningful, not an error.
 */
export function breakEven(p0, rho) {
  return requireProportion(p0, 'p0') * requireOverhead(rho, 'rho');
}

/**
 * The largest token overhead a task with baseline p₀ could ever repay:
 * ρ_max = (1 − p₀)/p₀. Returns null at p₀ = 0 — with no control successes the
 * control's cost per success is undefined, so no finite ceiling exists. Null
 * rather than Infinity so it cannot silently become NaN downstream, and because
 * p₀ = 0 is UNTESTABLE (SPEC §4 rung 1), not "any ρ is fine".
 *
 * Evaluated as 1/p₀ − 1, which is the same number algebraically but not in
 * binary. `(1 − p₀)/p₀` loses a bit in the subtraction and lands BELOW the true
 * ceiling for about 2.7% of p₀ on a uniform sweep, which makes a skill sitting
 * exactly at break-even read as strictly above its own ceiling — a false
 * CONDEMNED at the one value where the arithmetic is supposed to be neutral. It
 * also disagreed with the published table: at p₀=0.80 it returns
 * 0.24999999999999994, so a measured ρ of exactly +25% cleared the printed
 * ceiling while `isImpossible(0.80, 0.25)` said it did not. 1/p₀ − 1 returns
 * 0.25 and the two agree.
 */
export function maxSurvivableRho(p0) {
  const baseline = requireProportion(p0, 'p0');
  if (baseline === 0) return null;
  return 1 / baseline - 1;
}

/**
 * p₀(1+ρ) − 1. Strictly positive ⟺ impossible. Exposed because it is monotone
 * increasing in BOTH p₀ and ρ (for ρ > −1), which is what makes interval
 * arithmetic over a confidence region exact: the extremes sit at the corners,
 * there is no interior optimum to miss.
 */
export function impossibilityMargin(p0, rho) {
  return requireProportion(p0, 'p0') * (1 + requireOverhead(rho, 'rho')) - 1;
}

/**
 * Δ* > H — no achievable improvement can repay the token cost.
 * Point-estimate arithmetic with no uncertainty; use costVerdict() for a
 * decision, which propagates the confidence intervals.
 */
export function isImpossible(p0, rho) {
  return impossibilityMargin(p0, rho) > 0;
}

/**
 * Δ* ÷ H — the fraction of ALL available headroom the skill must consume merely to
 * break even. ≥ 1 is condemnation. Returns null at p₀ = 1 (zero headroom, so the
 * ratio is a division by zero; any ρ > 0 is already impossible by isImpossible).
 */
export function requiredNormalizedGain(p0, rho) {
  const available = headroom(p0);
  if (available === 0) return null;
  return breakEven(p0, rho) / available;
}

/**
 * ρ from two measured totals, in whatever cost unit both were priced in.
 * Returns null on a non-positive control total — a fractional increase over zero
 * is undefined, and inventing one here is exactly the sin this tool detects.
 */
export function overheadFromTotals(controlCost, treatmentCost) {
  const control = Number(controlCost);
  const treatment = Number(treatmentCost);
  if (!Number.isFinite(control) || !Number.isFinite(treatment) || treatment < 0) {
    fail(`overheadFromTotals needs two finite non-negative totals; received "${controlCost}" and "${treatmentCost}"`);
  }
  if (control <= 0) return null;
  return treatment / control - 1;
}

/**
 * Treatment cost per success ÷ control cost per success = (1+ρ)·p₀/(p₀+Δ).
 * Below 1 the skill is cheaper per success. Requires a MEASURED Δ, so it is a
 * post-T3 quantity — the break-even arithmetic above needs no Δ at all.
 * Returns null when the treatment arm has no successes (undefined, not infinite).
 */
export function costPerSuccessRatio(p0, rho, deltaP) {
  const baseline = requireProportion(p0, 'p0');
  const overhead = requireOverhead(rho, 'rho');
  const delta = requireDelta(deltaP, 'deltaP');
  const treated = baseline + delta;
  if (treated > 1) {
    fail(`p0 ${baseline} plus deltaP ${delta} implies a treatment pass rate above 1`);
  }
  if (treated <= 0) return null;
  return ((1 + overhead) * baseline) / treated;
}

/**
 * Δ − Δ*: percentage points of improvement above (or below) what the tokens
 * cost. THE ranking key. Monotone decreasing in ρ and increasing in Δ, with no
 * denominator to cross zero, so it cannot sign-break the way ΔP/ρ does.
 */
export function breakEvenSurplus(p0, rho, deltaP) {
  return requireDelta(deltaP, 'deltaP') - breakEven(p0, rho);
}

/**
 * Sign-safe ranking: best first. Entries are { id?, p0, rho, deltaP }.
 * Returns copies with `surplus` attached; the input array is not mutated.
 */
export function rankByBreakEvenSurplus(entries) {
  if (!Array.isArray(entries)) {
    fail(`rankByBreakEvenSurplus needs an array of { p0, rho, deltaP }; received "${entries}"`);
  }
  return entries
    .map((entry) => ({
      ...entry,
      surplus: breakEvenSurplus(entry?.p0, entry?.rho, entry?.deltaP),
    }))
    .sort((a, b) => b.surplus - a.surplus);
}

/**
 * Wilson score interval for a binomial proportion. Wilson rather than
 * Wald because every interesting p₀ here sits near a boundary (SWE-Skills-Bench
 * baselines run to 89.8%, and 24 skills scored a flat 100%), where Wald returns
 * a zero-width interval and would hand this module a fake certainty.
 */
export function wilsonInterval(successes, runs, { z = DEFAULT_Z } = {}) {
  const k = requireCount(successes, 'successes');
  const n = requireCount(runs, 'runs');
  if (n === 0) {
    fail('wilsonInterval needs at least one run; a proportion with no denominator is not a measurement');
  }
  if (k > n) {
    fail(`successes (${k}) cannot exceed runs (${n})`);
  }
  const width = Number(z);
  if (!Number.isFinite(width) || width <= 0) {
    fail(`z must be a positive number; received "${z}"`);
  }
  const point = k / n;
  const zz = width * width;
  const denominator = 1 + zz / n;
  const center = (point + zz / (2 * n)) / denominator;
  const spread = (width / denominator) * Math.sqrt((point * (1 - point)) / n + zz / (4 * n * n));
  return {
    point,
    lo: Math.max(0, center - spread),
    hi: Math.min(1, center + spread),
  };
}

/**
 * Build the p₀ argument costVerdict() demands: a real measurement with its own
 * interval, carrying its raw numerator and denominator so every displayed ratio
 * stays recomputable.
 */
export function measuredProportion({ successes, runs, z = DEFAULT_Z } = {}) {
  const interval = wilsonInterval(successes, runs, { z });
  return {
    ...interval,
    successes: Number(successes),
    runs: Number(runs),
    z: Number(z),
    method: 'wilson',
  };
}

/**
 * Smallest number of ADDITIONAL runs that would move a Wilson bound past
 * `target`, assuming the observed rate holds. Genuinely derivable from the data
 * in hand — unlike an outcome-difference sample size, which needs σ_run and ψ
 * from `calibrate` and is therefore not this module's to state.
 *
 * Returns null when no run count can get there at the observed rate (the point
 * estimate is already on the wrong side of the target), because reporting a
 * large-but-finite N there would be a fabrication.
 */
export function runsToResolveProportion({
  successes,
  runs,
  target,
  side = 'lower',
  z = DEFAULT_Z,
  maxRuns = 1_000_000,
} = {}) {
  const k = requireCount(successes, 'successes');
  const n = requireCount(runs, 'runs');
  if (n === 0) fail('runsToResolveProportion needs at least one observed run');
  if (k > n) fail(`successes (${k}) cannot exceed runs (${n})`);
  const threshold = requireProportion(target, 'target');
  if (side !== 'lower' && side !== 'upper') {
    fail(`side must be "lower" or "upper"; received "${side}"`);
  }
  const rate = k / n;

  // Both bounds converge on the point estimate as n grows and never cross it,
  // so a target on the far side of the point estimate is unreachable at this
  // rate no matter how long the machine runs.
  if (side === 'lower' && rate <= threshold) return null;
  if (side === 'upper' && rate >= threshold) return null;

  const boundAt = (total) => {
    const zz = z * z;
    const denominator = 1 + zz / total;
    const center = (rate + zz / (2 * total)) / denominator;
    const spread = (z / denominator) * Math.sqrt((rate * (1 - rate)) / total + zz / (4 * total * total));
    return side === 'lower' ? Math.max(0, center - spread) : Math.min(1, center + spread);
  };
  const satisfied = (total) => (side === 'lower' ? boundAt(total) > threshold : boundAt(total) <= threshold);

  if (satisfied(n)) return { totalRuns: n, additionalRuns: 0, assumesObservedRateHolds: true };

  // The bound is monotone in n at a fixed rate, so double to bracket then
  // bisect. maxRuns is a refusal, not a clamp: past it the honest answer is
  // "not resolvable at any budget you would actually spend".
  let high = n * 2;
  while (high <= maxRuns && !satisfied(high)) high *= 2;
  if (high > maxRuns) return null;
  let low = Math.floor(high / 2);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (satisfied(middle)) high = middle;
    else low = middle;
  }
  return { totalRuns: high, additionalRuns: high - n, assumesObservedRateHolds: true };
}

function asInterval(value, name, { requireMeasured }) {
  if (value != null && typeof value === 'object') {
    const point = Number(value.point);
    const lo = Number(value.lo);
    const hi = Number(value.hi);
    if (!Number.isFinite(point) || !Number.isFinite(lo) || !Number.isFinite(hi)) {
      fail(`${name} must be { point, lo, hi } with finite numbers; received ${JSON.stringify(value)}`);
    }
    if (lo > point || hi < point) {
      fail(`${name} interval [${lo}, ${hi}] does not contain its point estimate ${point}`);
    }
    return { point, lo, hi, assumed: false, successes: value.successes, runs: value.runs };
  }
  if (requireMeasured) {
    fail(
      `${name} must be a measurement with a confidence interval, not the bare value "${value}". `
      + 'A point estimate with no interval converts sampling noise into a confident verdict — '
      + 'build one with measuredProportion({ successes, runs }).',
    );
  }
  const point = Number(value);
  if (!Number.isFinite(point)) {
    fail(`${name} must be a finite number or { point, lo, hi }; received "${value}"`);
  }
  return { point, lo: point, hi: point, assumed: true };
}

const pp = (proportion) => `${proportion >= 0 ? '+' : ''}${(proportion * 100).toFixed(1)}pp`;
const percent = (fraction) => `${fraction >= 0 ? '+' : ''}${(fraction * 100).toFixed(1)}%`;

/**
 * The verdict: does the cost arithmetic settle this skill, and if not, what
 * would settle it?
 *
 *   costVerdict({ skill, p0: measuredProportion({ successes, runs }), rho })
 *   → { verdict, reason, runsNeeded, detail }
 *
 * p₀ must arrive as a measurement with an interval (bare numbers are refused).
 * ρ may be { point, lo, hi } — a bare number is accepted but recorded as an
 * assumed zero-width interval and warned about, since the SPEC's ρ̂ carries a BCa
 * bootstrap CI and pretending otherwise overstates the verdict.
 *
 * Because the margin p₀(1+ρ)−1 is monotone in both arguments, the whole
 * confidence region is covered by two corners:
 *   best case for the skill  = (p₀.lo, ρ.lo)  → condemn only if even this fails
 *   worst case for the skill = (p₀.hi, ρ.hi)  → acquit only if even this survives
 * Anything in between is CANNOT-YET-TELL. Condemning on the point estimate alone
 * would drop skills for sampling noise, which is the mirror image of the
 * benchmark error this tool exists to stop.
 */
export function costVerdict({ skill = null, p0, rho, z = DEFAULT_Z } = {}) {
  const baseline = asInterval(p0, 'p0', { requireMeasured: true });
  const overhead = asInterval(rho, 'rho', { requireMeasured: false });
  requireProportion(baseline.point, 'p0.point');
  requireProportion(baseline.lo, 'p0.lo');
  requireProportion(baseline.hi, 'p0.hi');
  requireOverhead(overhead.lo, 'rho.lo');
  requireOverhead(overhead.hi, 'rho.hi');
  if (overhead.lo > overhead.hi) {
    fail(`rho interval is inverted: lo ${overhead.lo} exceeds hi ${overhead.hi}`);
  }

  const label = skill ? `${skill}: ` : '';
  const warnings = [];
  if (overhead.assumed) {
    warnings.push('rho was supplied as a point estimate with no interval; this verdict does not account for token-overhead sampling error');
  }
  // SPEC §4 rung 1 gates measurability, not economics — but a p₀ outside the
  // live band makes any downstream outcome test uninformative, so it travels
  // with the verdict rather than being discovered later.
  if (baseline.point <= 0.10 || baseline.point >= 0.90) {
    warnings.push(`p0 ${baseline.point.toFixed(3)} is outside the live band 0.10 < p0 < 0.90; outcome measurement on this task may be UNTESTABLE`);
  }
  // The corners below are read off a RECTANGLE formed from two separately
  // constructed intervals. Two marginal 95% intervals give a rectangle covering
  // roughly 90%, not 95%, so the corner that condemns is more aggressive than
  // its nominal level suggests. This module receives both intervals already
  // built and cannot re-level them; the fix belongs at construction time (build
  // p0 with measuredProportion at z for 1-alpha/2, and the rho bootstrap at the
  // same split). Saying so beats silently overstating the coverage.
  if (!overhead.assumed && baseline.lo < baseline.hi && overhead.lo < overhead.hi) {
    warnings.push('the verdict reads corners of a rectangle built from two separately constructed intervals; joint coverage is below the nominal level of either (Bonferroni-split them at construction time for a true joint region)');
  }

  const bestCaseMargin = impossibilityMargin(baseline.lo, overhead.lo);
  const worstCaseMargin = impossibilityMargin(baseline.hi, overhead.hi);
  const pointMargin = impossibilityMargin(baseline.point, overhead.point);

  const requiredDelta = breakEven(baseline.point, overhead.point);
  const availableHeadroom = headroom(baseline.point);
  const ceiling = maxSurvivableRho(baseline.point);

  // Targets that would settle the question, expressed on p₀ so `runsNeeded` is
  // computable: condemn needs p₀.lo > 1/(1+ρ.lo); acquit needs p₀.hi ≤ 1/(1+ρ.hi).
  const condemnTarget = 1 / (1 + overhead.lo);
  const acquitTarget = 1 / (1 + overhead.hi);

  const canCountRuns = Number.isInteger(baseline.successes) && Number.isInteger(baseline.runs) && baseline.runs > 0;
  const runsFor = (target, side) => {
    if (!canCountRuns) return null;
    if (target > 1) return null; // already satisfied by definition; nothing to buy
    return runsToResolveProportion({
      successes: baseline.successes,
      runs: baseline.runs,
      target,
      side,
      z,
    });
  };

  const detail = {
    scopeLimit: SCOPE_LIMIT,
    p0: { point: baseline.point, lo: baseline.lo, hi: baseline.hi, successes: baseline.successes ?? null, runs: baseline.runs ?? null },
    rho: { point: overhead.point, lo: overhead.lo, hi: overhead.hi, intervalAssumed: overhead.assumed },
    breakEvenDelta: requiredDelta,
    headroom: availableHeadroom,
    maxSurvivableRho: ceiling,
    requiredNormalizedGain: requiredNormalizedGain(baseline.point, overhead.point),
    margin: { point: pointMargin, bestCaseForSkill: bestCaseMargin, worstCaseForSkill: worstCaseMargin },
    // SPEC §4 rung 2 words the ladder's screening test as
    // lower CI(ρ̂) > ρ_max(upper CI(p₀)) — a mixed corner, and a strictly more
    // aggressive condemnation than the joint rule used for `verdict` here.
    // Reported so the ladder implementation gets the exact number it expects
    // without this module quietly picking one of the two behaviours.
    ladderCondemns: (() => {
      const ladderCeiling = maxSurvivableRho(baseline.hi);
      return ladderCeiling == null ? null : overhead.lo > ladderCeiling;
    })(),
    warnings,
    nonInferiorityGuard: NON_INFERIORITY_GUARD,
  };

  if (bestCaseMargin > 0) {
    return {
      verdict: VERDICTS.CONDEMNED,
      reason:
        `${label}needs ${pp(requiredDelta)} to break even against ${pp(availableHeadroom)} of headroom `
        + `at rho=${percent(overhead.point)}, p0=${(baseline.point * 100).toFixed(1)}%. `
        + `Impossible across the whole confidence region (p0 as low as ${(baseline.lo * 100).toFixed(1)}%, `
        + `rho as low as ${percent(overhead.lo)}), so the pass rate need never be measured. `
        + `${NON_INFERIORITY_GUARD.reason}`,
      runsNeeded: 0,
      detail,
    };
  }

  if (worstCaseMargin <= 0) {
    return {
      verdict: VERDICTS.SURVIVABLE,
      reason:
        `${label}cost arithmetic cannot condemn this: even at p0=${(baseline.hi * 100).toFixed(1)}% and `
        + `rho=${percent(overhead.hi)} the break-even improvement ${pp(breakEven(baseline.hi, overhead.hi))} `
        + `fits inside ${pp(headroom(baseline.hi))} of headroom. `
        + 'This is not KEEP — it says only that a paying improvement is arithmetically possible, not that one exists.',
      // Whether the skill actually helps needs sigma_run and psi from
      // `calibrate`; stating a run count here would be an invented number.
      runsNeeded: null,
      detail: { ...detail, runsNeededSource: 'outcome sample size requires measured sigma_run and psi from calibrate' },
    };
  }

  // Straddles the boundary. Say which way the point estimate leans and what it
  // would cost to get there, but do not pretend the question is settled.
  const leaning = pointMargin > 0 ? 'condemnation' : 'survival';
  const condemnRuns = runsFor(condemnTarget, 'lower');
  const acquitRuns = runsFor(acquitTarget, 'upper');
  const chosen = pointMargin > 0 ? condemnRuns : acquitRuns;
  return {
    verdict: VERDICTS.CANNOT_YET_TELL,
    reason:
      `${label}the confidence region straddles break-even: impossible at p0=${(baseline.hi * 100).toFixed(1)}%/`
      + `rho=${percent(overhead.hi)}, survivable at p0=${(baseline.lo * 100).toFixed(1)}%/rho=${percent(overhead.lo)}. `
      + `Point estimate leans toward ${leaning} (needs ${pp(requiredDelta)} against ${pp(availableHeadroom)} of headroom). `
      + (chosen
        ? `At the observed rate, ${chosen.additionalRuns} more no-skill runs would resolve it.`
        : canCountRuns
          ? 'No number of further no-skill runs resolves it at the observed rate; tighten rho instead.'
          : 'p0 arrived without its raw successes/runs, so the extra no-skill runs cannot be computed.'),
    runsNeeded: chosen ? chosen.additionalRuns : null,
    detail: {
      ...detail,
      runsNeededFor: 'p0',
      resolution: {
        condemnRequiresP0LowerBoundAbove: condemnTarget <= 1 ? condemnTarget : null,
        acquitRequiresP0UpperBoundAtMost: acquitTarget <= 1 ? acquitTarget : null,
        condemnRuns,
        acquitRuns,
      },
    },
  };
}
