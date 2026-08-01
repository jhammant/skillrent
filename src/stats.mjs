// Statistics for skillrent verdicts.
//
// Nothing in this module returns a bare point estimate. Every result carries
// its interval, or an explicit `null` with a `reason` when the data cannot
// support one. The failure this whole tool exists to prevent is a point
// estimate near zero being read as "no effect" when it actually means "not
// measured" — and a point estimate with no interval attached is precisely the
// shape that mistake takes.
//
// Two kinds of failure, handled differently: a caller passing nonsense (a
// negative count, a probability of 1.4) throws immediately with the received
// value; data that is merely insufficient returns null plus a reason. Never a
// plausible substitute — silently filling in a number is the exact sin.
//
//   import {
//     mcnemarExact, minimumDetectableEffect, requiredRuns,
//     normalizedGain, pairedCI, hierarchicalBootstrap, aaTest,
//   } from './stats.mjs';
//
//   // Reported "null" from 565 paired tasks, 10 flips one way and 3 the other:
//   mcnemarExact(10, 3, { nPairs: 565, p0: 0.898 });
//   // → { p: 0.0923, significant: false, interpretation: 'non-result', ... }
//
//   // p0 is itself a measurement. Hand over its interval, or its raw counts,
//   // and it is carried into the normalized gain. Without one, `null-result`
//   // is withheld: a baseline treated as exact can only shrink the gain
//   // interval, and a shrunken gain interval is how "not measured" becomes
//   // "no effect".
//   mcnemarExact(10, 10, { nPairs: 20_000, p0Successes: 48, p0Runs: 50 });
//
//   // What the instrument can express BEFORE any finding is quoted:
//   minimumDetectableEffect({ nTasks: 11, repsPerArm: 1, targetDelta: 0.012 });
//   // → { resolution: 0.0909, ... }  9.1pp, ~8x the effect being chased
//
//   normalizedGain(0.012, 0.898);   // → { estimate: 0.1176, ci: null, reason }
//   normalizedGain(0.166, 0.339);   // → { estimate: 0.2511, ci: null, reason }
//
//   aaTest(oneArmOfRuns);           // → { passed: true, ... } or the pipeline is broken

export const DEFAULT_ALPHA = 0.05;
export const DEFAULT_POWER = 0.8;
// ROPE is on the NORMALIZED gain g, never on raw percentage points: 1pp against
// a 10% headroom and 1pp against a 66% headroom are not the same claim.
export const DEFAULT_ROPE = 0.05;
// calibrate() measures sigma_run. Above this the design cannot promise any
// resolution worth quoting, so the tool refuses rather than issuing a verdict
// it knows is noise.
export const MAX_TRUSTWORTHY_SIGMA_RUN = 0.6;
export const DEFAULT_RESAMPLES = 2_000;
// A bootstrap that moves between runs makes a verdict irreproducible, so the
// seed is fixed by default and echoed in every result that used it.
export const DEFAULT_SEED = 20_260_801;
export const BELOW_RESOLUTION = 'below instrument resolution';
// Fewer splits than this cannot estimate a false-positive rate to any useful
// precision, and a guard that reports a pass it cannot support is worse than
// no guard at all.
export const MIN_AA_SPLITS = 20;

// ---------------------------------------------------------------------------
// Input validation. Bad inputs throw; thin data returns null with a reason.
// ---------------------------------------------------------------------------

function requireFiniteNumber(value, description) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`${description} must be a finite number; received "${value}"`);
  }
  return number;
}

function requireCount(value, description) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new Error(`${description} must be a non-negative integer; received "${value}"`);
  }
  return number;
}

function requirePositiveInteger(value, description) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${description} must be a positive integer; received "${value}"`);
  }
  return number;
}

function requireProbability(value, description) {
  const number = requireFiniteNumber(value, description);
  if (number < 0 || number > 1) {
    throw new Error(`${description} must be a probability in [0, 1]; received "${value}"`);
  }
  return number;
}

// alpha and power are rates, not proportions of anything: 0 or 1 makes the
// arithmetic degenerate rather than merely extreme, so they are excluded.
function requireOpenProbability(value, description) {
  const number = requireFiniteNumber(value, description);
  if (number <= 0 || number >= 1) {
    throw new Error(`${description} must be strictly between 0 and 1; received "${value}"`);
  }
  return number;
}

function requireNumberArray(values, description) {
  if (!Array.isArray(values)) {
    throw new Error(`${description} must be an array; received "${typeof values}"`);
  }
  return values.map((value, index) => requireFiniteNumber(value, `${description}[${index}]`));
}

// ---------------------------------------------------------------------------
// Special functions. Zero dependencies is a hard constraint, so the handful of
// distributions this module needs are implemented here rather than pulled in.
// ---------------------------------------------------------------------------

const LANCZOS = [
  0.999_999_999_999_809_93,
  676.520_368_121_885_1,
  -1_259.139_216_722_402_8,
  771.323_428_777_653_13,
  -176.615_029_162_140_59,
  12.507_343_278_686_905,
  -0.138_571_095_265_720_12,
  9.984_369_578_019_571_6e-6,
  1.505_632_735_149_311_6e-7,
];

function logGamma(x) {
  if (x < 0.5) {
    // Reflection: the Lanczos series is only accurate for x >= 0.5.
    return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x);
  }
  const z = x - 1;
  let series = LANCZOS[0];
  for (let i = 1; i < LANCZOS.length; i += 1) series += LANCZOS[i] / (z + i);
  const t = z + LANCZOS.length - 1.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(series);
}

function logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

// Continued fraction for the regularized incomplete beta (modified Lentz).
function betaContinuedFraction(a, b, x) {
  const tiny = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let result = d;
  for (let m = 1; m <= 300; m += 1) {
    const m2 = 2 * m;
    let numerator = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + numerator * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + numerator / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    result *= d * c;
    numerator = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + numerator * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + numerator / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    result *= delta;
    if (Math.abs(delta - 1) < 3e-16) break;
  }
  return result;
}

export function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  // Converge from whichever side is on the fast branch of the fraction.
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a;
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

// I_x(a, b) is monotone in x, so bisection inverts it without needing a
// derivative and cannot diverge the way Newton does near the boundaries.
function inverseIncompleteBeta(p, a, b) {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 200; i += 1) {
    const mid = (low + high) / 2;
    if (incompleteBeta(mid, a, b) < p) low = mid;
    else high = mid;
    if (high - low < 1e-15) break;
  }
  return (low + high) / 2;
}

// Acklam's rational approximation, then one Halley refinement against the true
// CDF — the raw approximation is only ~1e-9, and BCa endpoints amplify error.
const ACKLAM_A = [
  -3.969_683_028_665_376e1, 2.209_460_984_245_205e2, -2.759_285_104_469_687e2,
  1.383_577_518_672_69e2, -3.066_479_806_614_716e1, 2.506_628_277_459_239,
];
const ACKLAM_B = [
  -5.447_609_879_822_406e1, 1.615_858_368_580_409e2, -1.556_989_798_598_866e2,
  6.680_131_188_771_972e1, -1.328_068_155_288_572e1,
];
const ACKLAM_C = [
  -7.784_894_002_430_293e-3, -3.223_964_580_411_365e-1, -2.400_758_277_161_838,
  -2.549_732_539_343_734, 4.374_664_141_464_968, 2.938_163_982_698_783,
];
const ACKLAM_D = [
  7.784_695_709_041_462e-3, 3.224_671_290_700_398e-1, 2.445_134_137_142_996,
  3.754_408_661_907_416,
];

export function normalCdf(x) {
  // erfc via the Numerical Recipes Chebyshev fit; |error| < 1.2e-7, which is
  // well inside the resolution of anything this module reports.
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const erfc = t * Math.exp(
    -z * z - 1.265_512_23 + t * (1.000_023_68 + t * (0.374_091_96 + t * (0.096_784_18
      + t * (-0.186_288_06 + t * (0.278_868_07 + t * (-1.135_203_98 + t * (1.488_515_87
        + t * (-0.822_152_23 + t * 0.170_872_77))))))))
  );
  return x >= 0 ? 1 - erfc / 2 : erfc / 2;
}

export function normalQuantile(p) {
  const probability = requireOpenProbability(p, 'normalQuantile p');
  const pLow = 0.024_25;
  let x;
  if (probability < pLow) {
    const q = Math.sqrt(-2 * Math.log(probability));
    x = (((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q
      + ACKLAM_C[4]) * q + ACKLAM_C[5])
      / ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
  } else if (probability <= 1 - pLow) {
    const q = probability - 0.5;
    const r = q * q;
    x = (((((ACKLAM_A[0] * r + ACKLAM_A[1]) * r + ACKLAM_A[2]) * r + ACKLAM_A[3]) * r
      + ACKLAM_A[4]) * r + ACKLAM_A[5]) * q
      / (((((ACKLAM_B[0] * r + ACKLAM_B[1]) * r + ACKLAM_B[2]) * r + ACKLAM_B[3]) * r
        + ACKLAM_B[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - probability));
    x = -(((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q
      + ACKLAM_C[4]) * q + ACKLAM_C[5])
      / ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
  }
  const error = normalCdf(x) - probability;
  const density = Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI);
  if (density > 0) {
    const u = error / density;
    x -= u / (1 + (x * u) / 2);
  }
  return x;
}

// Two-sided critical value of Student's t: P(|T| > t) = alpha.
export function tCritical(alpha, df) {
  const level = requireOpenProbability(alpha, 'tCritical alpha');
  const degrees = requireFiniteNumber(df, 'tCritical df');
  if (degrees <= 0) throw new Error(`tCritical df must be positive; received "${df}"`);
  const x = inverseIncompleteBeta(level, degrees / 2, 0.5);
  return Math.sqrt((degrees * (1 - x)) / x);
}

// One-sided quantile, which is what a power term needs.
function tQuantile(p, df) {
  const probability = requireOpenProbability(p, 'tQuantile p');
  if (probability === 0.5) return 0;
  const magnitude = tCritical(2 * (1 - Math.max(probability, 1 - probability)), df);
  return probability > 0.5 ? magnitude : -magnitude;
}

// ---------------------------------------------------------------------------
// Intervals shared by several estimators.
// ---------------------------------------------------------------------------

function interval(low, high, level, method) {
  return { low, high, level, method };
}

// Clopper-Pearson: exact rather than Wald because every proportion this tool
// handles is liable to sit at 0 or 1 (a task nobody ever passes, a skill that
// never flips an outcome), where Wald reports a zero-width interval — a
// confident-looking interval around a number that was never measured.
export function clopperPearson(successes, trials, options = {}) {
  const k = requireCount(successes, 'clopperPearson successes');
  const n = requireCount(trials, 'clopperPearson trials');
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  if (k > n) {
    throw new Error(`clopperPearson successes (${k}) cannot exceed trials (${n})`);
  }
  if (n === 0) {
    return {
      estimate: null,
      ci: null,
      reason: 'no trials: a proportion cannot be computed from zero observations',
    };
  }
  const low = k === 0 ? 0 : inverseIncompleteBeta(alpha / 2, k, n - k + 1);
  const high = k === n ? 1 : inverseIncompleteBeta(1 - alpha / 2, k + 1, n - k);
  return {
    estimate: k / n,
    ci: interval(low, high, 1 - alpha, 'clopper-pearson'),
    reason: null,
  };
}

// Where a confidence interval sits relative to the region of practical
// equivalence. 'inside' is the only one that licenses accepting the null;
// 'overlaps' means undecided and must never be rendered as "no effect".
export function classifyAgainstRope(ci, rope = DEFAULT_ROPE) {
  const width = requireFiniteNumber(rope, 'rope');
  if (width <= 0) throw new Error(`rope must be positive; received "${rope}"`);
  if (!ci || !Number.isFinite(ci.low) || !Number.isFinite(ci.high)) return null;
  if (ci.low >= -width && ci.high <= width) return 'inside';
  if (ci.low > width || ci.high < -width) return 'excludes';
  return 'overlaps';
}

// ---------------------------------------------------------------------------
// McNemar
// ---------------------------------------------------------------------------

// Exact two-sided binomial test on the discordant pairs.
//
// b = tasks the treatment arm passed and the control failed, c = the reverse.
// Concordant pairs carry no information about the difference and are excluded
// by construction, which is why b and c must be stored separately: a mean
// delta cannot tell "no effect" apart from "not measured".
//
// The reference case is the reconstructed figure behind a published "null"
// headline: b=10, c=3 out of 565 pairs gives p = 0.092. Not significant — and
// a non-result is not a null result, which is the distinction this function
// exists to make. Pass nPairs and p0 and it will say which one it is.
//
// p0 is the baseline pass rate, and it is a MEASUREMENT with its own sampling
// error. Supply that error as `p0CI: { low, high }`, or as raw `p0Successes`
// and `p0Runs` and it is built here. Without it the normalized gain is computed
// against a baseline treated as exact, which can only make the gain interval
// too narrow — and a too-narrow gain interval is the one thing that turns "not
// measured" into "no effect". So `null-result` is withheld until p0 arrives
// with an interval. A caller who genuinely knows p0 exactly can say so with
// `p0CI: { low: p0, high: p0 }`; that assumption then appears in the output
// instead of hiding in the absence of an argument.
export function mcnemarExact(b, c, options = {}) {
  const flipsUp = requireCount(b, 'mcnemarExact b');
  const flipsDown = requireCount(c, 'mcnemarExact c');
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  const rope = requireFiniteNumber(options.rope ?? DEFAULT_ROPE, 'rope');
  const nPairs = options.nPairs == null
    ? null
    : requireCount(options.nPairs, 'mcnemarExact nPairs');
  const p0Runs = options.p0Runs == null ? null : requirePositiveInteger(options.p0Runs, 'mcnemarExact p0Runs');
  const p0Successes = options.p0Successes == null
    ? null
    : requireCount(options.p0Successes, 'mcnemarExact p0Successes');
  if ((p0Successes == null) !== (p0Runs == null)) {
    throw new Error('mcnemarExact needs p0Successes and p0Runs together, or neither');
  }
  const p0 = options.p0 != null
    ? requireProbability(options.p0, 'mcnemarExact p0')
    : (p0Runs != null ? p0Successes / p0Runs : null);

  // Three uncertain components once p0 carries an interval (discordance rate,
  // direction, baseline), two without it. Each is taken at alpha/components so
  // the joint region is at least 1-alpha by Bonferroni.
  let p0CI = null;
  if (options.p0CI != null) {
    const low = requireProbability(options.p0CI.low, 'mcnemarExact p0CI.low');
    const high = requireProbability(options.p0CI.high, 'mcnemarExact p0CI.high');
    if (low > high) throw new Error(`mcnemarExact p0CI is inverted: low ${low} exceeds high ${high}`);
    if (p0 != null && (p0 < low || p0 > high)) {
      throw new Error(`mcnemarExact p0CI [${low}, ${high}] does not contain p0 ${p0}`);
    }
    p0CI = { low, high, level: options.p0CI.level ?? null, method: options.p0CI.method ?? 'supplied' };
  }
  const components = p0CI != null || p0Runs != null ? 3 : 2;
  const share = alpha / components;
  if (p0CI == null && p0Runs != null) {
    const measured = clopperPearson(p0Successes, p0Runs, { alpha: share });
    p0CI = { ...measured.ci, method: 'clopper-pearson' };
  }
  const discordant = flipsUp + flipsDown;
  if (nPairs != null && discordant > nPairs) {
    throw new Error(
      `mcnemarExact discordant pairs (${discordant}) cannot exceed total pairs (${nPairs})`,
    );
  }

  // Under H0 the discordant pairs are Binomial(n, 0.5). That distribution is
  // symmetric, so doubling the smaller tail is the exact two-sided p-value
  // rather than the usual approximation, and is capped at 1 for b == c.
  let p = 1;
  if (discordant > 0) {
    const smaller = Math.min(flipsUp, flipsDown);
    let tail = 0;
    for (let i = 0; i <= smaller; i += 1) {
      tail += Math.exp(logChoose(discordant, i) - discordant * Math.LN2);
    }
    p = Math.min(1, 2 * tail);
  }

  // Conditional on the discordant count, b ~ Binomial(discordant, pi). This is
  // the estimate the test is actually about; the odds ratio is its transform.
  const favours = discordant === 0
    ? {
      estimate: null,
      ci: interval(0, 1, 1 - alpha, 'vacuous'),
      reason: 'no discordant pairs: the direction of the effect is unobserved',
    }
    : clopperPearson(flipsUp, discordant, { alpha });

  const oddsRatio = discordant === 0 || flipsDown === 0 || flipsUp === 0
    ? {
      estimate: null,
      ci: null,
      reason: discordant === 0
        ? 'no discordant pairs: the odds ratio is undefined'
        : 'a zero cell makes the odds ratio unbounded; read favoursTreatment instead',
    }
    : {
      estimate: flipsUp / flipsDown,
      ci: interval(
        favours.ci.low / (1 - favours.ci.low),
        favours.ci.high / (1 - favours.ci.high),
        1 - alpha,
        'exact-conditional',
      ),
      reason: null,
    };

  // Delta needs the denominator. Without the total pair count the flip counts
  // alone cannot say whether 13 discordant pairs came out of 20 or 20,000, so
  // the honest answer is null rather than a number that looks like an effect.
  let discordanceRate = {
    estimate: null,
    ci: null,
    reason: 'nPairs not supplied: the discordance rate has no denominator',
  };
  let delta = {
    estimate: null,
    ci: null,
    reason: 'nPairs not supplied: a paired difference has no denominator',
  };
  if (nPairs != null && nPairs > 0) {
    // Each component interval is taken at alpha/components so all of them
    // together form a joint region of at least 1-alpha (Bonferroni).
    // Conservative on purpose: the direction that overstates uncertainty is the
    // safe one here.
    discordanceRate = clopperPearson(discordant, nPairs, { alpha: share });
    const piCi = discordant === 0
      ? interval(0, 1, 1 - share, 'vacuous')
      : clopperPearson(flipsUp, discordant, { alpha: share }).ci;
    // delta = psi * (2*pi - 1), monotone in both arguments, so the extremes of
    // the joint region sit on its corners.
    const corners = [];
    for (const psi of [discordanceRate.ci.low, discordanceRate.ci.high]) {
      for (const pi of [piCi.low, piCi.high]) corners.push(psi * (2 * pi - 1));
    }
    delta = {
      estimate: (flipsUp - flipsDown) / nPairs,
      ci: interval(Math.min(...corners), Math.max(...corners), 1 - alpha, 'exact-conditional'),
      reason: null,
    };
  }

  const gain = p0 == null || delta.estimate == null
    ? {
      estimate: null,
      ci: null,
      reason: p0 == null
        ? 'p0 not supplied: raw pp cannot be normalized to headroom'
        : delta.reason,
    }
    : normalizedGain(delta.estimate, p0, { deltaCI: delta.ci, p0CI, alpha });

  const significant = p < alpha;
  // Accepting the null requires knowing the headroom AND how well it is known.
  // 1pp against a 10.2% ceiling is a different claim from 1pp against 66%, and
  // a ceiling estimated from 50 runs is a different claim again from one
  // estimated from 4,000. Without p0 this refuses to call anything a null
  // result; without p0's interval it still refuses, because a baseline treated
  // as exact only ever shrinks the gain interval, and a shrunken gain interval
  // is how "not measured" becomes "no effect".
  const ropePosition = classifyAgainstRope(gain.ci, rope);
  let interpretation;
  let label;
  if (significant) {
    interpretation = 'significant';
    label = `significant at alpha=${alpha}: p=${p.toPrecision(3)} on ${discordant} discordant pairs`;
  } else if (ropePosition === 'inside' && p0CI != null) {
    interpretation = 'null-result';
    label = `null result: p=${p.toPrecision(3)} and the normalized-gain interval lies entirely inside +/-${rope}, with p0's own interval carried through`;
  } else {
    interpretation = 'non-result';
    let why;
    if (ropePosition === 'inside') {
      why = 'the normalized-gain interval lies inside the ROPE only because p0 was treated as exact — supply p0CI (or p0Successes/p0Runs) before accepting the null';
    } else if (gain.ci == null) {
      why = 'without a bounded normalized gain nothing can be excluded';
    } else {
      why = 'the normalized-gain interval still spans effects larger than the ROPE';
    }
    label = `non-result: p=${p.toPrecision(3)} fails to reject, and ${why} — this is "not measured", not "no effect"`;
  }

  return {
    b: flipsUp,
    c: flipsDown,
    discordant,
    nPairs,
    p,
    alpha,
    rope,
    p0,
    // The interval actually used for p0, or null when the caller supplied none.
    // Null here is why a `ropePosition` of 'inside' does not become a null
    // result: it records that the baseline was assumed exact.
    p0CI,
    bonferroniComponents: components,
    significant,
    discordanceRate,
    favoursTreatment: favours,
    oddsRatio,
    delta,
    normalizedGain: gain,
    ropePosition,
    interpretation,
    label,
  };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

// The smallest effect the design can express — reported BEFORE any finding.
//
// Two separate floors, and the binding one is whichever is larger:
//
//   quantization: a per-task score with `repsPerArm` runs can only move in
//     steps of 1/repsPerArm, so the mean over nTasks tasks moves in steps of
//     1/(nTasks*repsPerArm). At 1 run/arm over 11 tasks that is 1/11 = 9.1pp —
//     roughly eight times the effect actually being chased, which is how a
//     genuine uniform +2-3pp gets recorded as a column of exact zeros. "39 of
//     49 skills yield zero" is that artifact, not a finding.
//   sampling noise: the usual (t_alpha + t_beta) * SE floor, which needs a
//     measured sigma_run. It is not defaulted — an assumed sigma produces a
//     resolution claim with nothing behind it.
//
// Tasks are the unit of independence (repeats within a task share the task's
// difficulty), so the t degrees of freedom come from nTasks, not from the
// total run count. Treating every run as independent is what makes an
// under-powered design look adequately powered on paper.
export function minimumDetectableEffect({
  nTasks,
  repsPerArm,
  sigmaRun = null,
  alpha = DEFAULT_ALPHA,
  power = DEFAULT_POWER,
  targetDelta = null,
} = {}) {
  const tasks = requirePositiveInteger(nTasks, 'nTasks');
  const reps = requirePositiveInteger(repsPerArm, 'repsPerArm');
  const level = requireOpenProbability(alpha, 'alpha');
  const targetPower = requireOpenProbability(power, 'power');
  const sigma = sigmaRun == null ? null : requireFiniteNumber(sigmaRun, 'sigmaRun');
  if (sigma != null && sigma < 0) {
    throw new Error(`sigmaRun must be non-negative; received "${sigmaRun}"`);
  }
  const target = targetDelta == null ? null : requireFiniteNumber(targetDelta, 'targetDelta');

  const perTask = 1 / reps;
  const perSkill = 1 / (tasks * reps);

  let statistical = {
    estimate: null,
    ci: null,
    reason: 'sigmaRun not supplied: run `calibrate` — an assumed sigma is not a measurement',
  };
  // With sigmaRun unmeasured the sampling floor is ABSENT, not zero. The
  // resolution below is then the quantization floor alone, which is a LOWER
  // bound on the real minimum detectable effect: the design cannot do better,
  // and with any run-to-run noise it does worse. Reporting `trustworthy: true`
  // there promises a resolution on the strength of a term nobody measured —
  // the same substitution the module refuses everywhere else.
  let trustworthy = sigma != null;
  let untrustworthyReason = sigma != null
    ? null
    : 'sigmaRun not supplied: the sampling-noise floor is absent, not zero, so the resolution below is a LOWER bound and no resolution is promised. Measure it with `calibrate`';
  const resolutionIsLowerBound = sigma == null;
  if (sigma != null) {
    if (tasks < 2) {
      statistical = {
        estimate: null,
        ci: null,
        reason: 'one task provides no between-task degrees of freedom for a sampling floor',
      };
    } else {
      const df = tasks - 1;
      // Two arms of independent runs, paired within task: the paired
      // difference has variance 2*sigma^2 per rep.
      const standardError = sigma * Math.sqrt(2 / (tasks * reps));
      const estimate = (tCritical(level, df) + tQuantile(targetPower, df)) * standardError;
      statistical = {
        estimate,
        ci: interval(-estimate, estimate, targetPower, 'two-sided-t-power'),
        reason: null,
        standardError,
        df,
      };
    }
    if (sigma > MAX_TRUSTWORTHY_SIGMA_RUN) {
      trustworthy = false;
      untrustworthyReason = `sigmaRun ${sigma} exceeds ${MAX_TRUSTWORTHY_SIGMA_RUN}: run-to-run noise dominates, so no resolution is promised at this budget`;
    }
  }

  const resolution = Math.max(perSkill, statistical.estimate ?? 0);
  const binding = statistical.estimate != null && statistical.estimate > perSkill
    ? 'sampling-noise'
    : 'quantization';

  let targetReport = null;
  if (target != null) {
    const magnitude = Math.abs(target);
    // Clears every floor the tool has actually computed...
    const expressible = magnitude > 0 && magnitude >= resolution;
    // ...but that is only a certified yes when every floor was computed. An
    // unmeasured sigma leaves one out, and a sigma above the trust threshold
    // means the design promises nothing at this budget.
    const certain = expressible && trustworthy;
    let note = null;
    if (!expressible) {
      note = `${BELOW_RESOLUTION}: a true effect of ${target} renders as zero at this N`;
    } else if (resolutionIsLowerBound) {
      note = 'clears the quantization floor, but sigmaRun was never measured, so the sampling floor is missing from this comparison: expressibility is NOT established. Run `calibrate`';
    } else if (!trustworthy) {
      note = `clears the computed floor, but ${untrustworthyReason} — expressibility is NOT established at this sigma`;
    }
    targetReport = {
      delta: target,
      expressible,
      certain,
      // How many times bigger the instrument's floor is than the effect being
      // chased. Above 1 means a real effect of this size renders as zero.
      resolutionMultiple: magnitude > 0 ? resolution / magnitude : null,
      note,
    };
  }

  return {
    nTasks: tasks,
    repsPerArm: reps,
    alpha: level,
    power: targetPower,
    sigmaRun: sigma,
    quantization: { perTask, perSkill },
    statistical,
    resolution,
    // True when `resolution` omits the sampling term because sigmaRun was never
    // measured: the real floor is this or worse, never better.
    resolutionIsLowerBound,
    binding,
    target: targetReport,
    // Any displayed effect inside this band is unmeasured, not absent.
    indistinguishableFromZero: interval(-resolution, resolution, targetPower, 'instrument-resolution'),
    trustworthy,
    untrustworthyReason,
    label: `resolution ${(resolution * 100).toFixed(1)}pp (${binding}-bound${
      resolutionIsLowerBound ? ', and a LOWER bound: sigma_run unmeasured' : ''
    }); anything smaller is ${BELOW_RESOLUTION}`,
  };
}

// ---------------------------------------------------------------------------
// Sample size
// ---------------------------------------------------------------------------

// Iterates the t-corrected sample size for a paired mean difference: the
// critical values depend on df, which depends on n. Starting from the normal
// approximation and re-solving converges in a few passes and avoids the
// under-count that using z alone produces at small n.
function solvePairedN(effect, sdOfDifference, alpha, power) {
  const zSum = normalQuantile(1 - alpha / 2) + normalQuantile(power);
  let n = Math.max(2, Math.ceil((zSum * zSum * sdOfDifference * sdOfDifference) / (effect * effect)));
  for (let i = 0; i < 50; i += 1) {
    const df = Math.max(1, n - 1);
    const tSum = tCritical(alpha, df) + tQuantile(power, df);
    const next = Math.max(
      2,
      Math.ceil((tSum * tSum * sdOfDifference * sdOfDifference) / (effect * effect)),
    );
    if (next === n) break;
    n = next;
  }
  return n;
}

// Connor's formula for a paired binary endpoint: the number of PAIRS needed
// depends on the discordance rate psi, not on the marginal pass rates, which
// is why psi has to be measured rather than assumed away.
//
// The feasibility floor is psi >= |delta|, NOT psi > delta^2. delta = (b-c)/N
// and psi = (b+c)/N, and |b-c| <= b+c for non-negative counts, so a paired
// design simply cannot produce a net delta larger than its discordance rate.
// delta^2 is the weaker condition that keeps the sqrt real; guarding on it
// leaves the whole band delta^2 < psi < |delta| answerable, and that band is
// exactly where the formula returns its CHEAPEST — and most impossible — run
// counts. (psi = 0.05 against delta = 0.20 used to come back as "14 runs",
// beneath the 74-run lower end of the interval printed beside it.)
function connorPairs(delta, psi, alpha, power) {
  if (psi < Math.abs(delta)) return null;
  if (psi <= delta * delta) return null;
  const zAlpha = normalQuantile(1 - alpha / 2);
  const zBeta = normalQuantile(power);
  const numerator = zAlpha * Math.sqrt(psi) + zBeta * Math.sqrt(psi - delta * delta);
  return Math.ceil((numerator * numerator) / (delta * delta));
}

// How many runs before a verdict is even possible.
//
// The binary endpoint is the expensive one and the answer is usually
// unaffordable — that asymmetry is the product, not a defect to hide. Returns
// an interval on the run count as well as a point figure, because the count
// depends on a discordance rate that is itself estimated.
export function requiredRuns({
  p0,
  targetDelta,
  power = DEFAULT_POWER,
  alpha = DEFAULT_ALPHA,
  psi = null,
  psiPairs = null,
  psiDiscordant = null,
  repsPerArm = 1,
  sigmaRun = null,
  budgetRuns = null,
} = {}) {
  const baseline = requireProbability(p0, 'p0');
  const delta = requireFiniteNumber(targetDelta, 'targetDelta');
  const level = requireOpenProbability(alpha, 'alpha');
  const targetPower = requireOpenProbability(power, 'power');
  const reps = requirePositiveInteger(repsPerArm, 'repsPerArm');
  const magnitude = Math.abs(delta);
  if (magnitude === 0) {
    throw new Error('targetDelta must be non-zero: no N can resolve an effect of exactly zero');
  }
  const p1 = baseline + delta;
  if (p1 < 0 || p1 > 1) {
    throw new Error(
      `p0 (${baseline}) + targetDelta (${delta}) leaves the [0, 1] range; the effect is not achievable`,
    );
  }

  // psi, in order of preference: measured counts, a supplied rate, or the
  // independence value. Independence is labelled 'assumed' and is conservative
  // for real paired runs, which are positively correlated — it errs toward
  // demanding more runs, never fewer.
  let psiEstimate;
  let psiBasis;
  let psiCi = null;
  if (psiDiscordant != null && psiPairs != null) {
    const measured = clopperPearson(
      requireCount(psiDiscordant, 'psiDiscordant'),
      requirePositiveInteger(psiPairs, 'psiPairs'),
      { alpha: level },
    );
    psiEstimate = measured.estimate;
    psiCi = measured.ci;
    psiBasis = 'measured';
  } else if (psi != null) {
    psiEstimate = requireProbability(psi, 'psi');
    psiBasis = 'supplied';
  } else {
    psiEstimate = baseline * (1 - p1) + p1 * (1 - baseline);
    psiBasis = 'assumed-independence';
  }

  const pairs = connorPairs(magnitude, psiEstimate, level, targetPower);
  // A discordance rate below |delta| is arithmetically impossible for a real
  // paired design (|b-c|/N <= (b+c)/N), so this is a bad input, not an answer
  // of "a handful of runs".
  if (pairs == null) {
    return {
      p0: baseline,
      p1,
      targetDelta: delta,
      alpha: level,
      power: targetPower,
      psi: { estimate: psiEstimate, ci: psiCi, basis: psiBasis },
      pairs: null,
      runs: null,
      ci: null,
      reason: `discordance ${psiEstimate} is below |delta| ${magnitude}, which no paired design can produce (|b-c| <= b+c); measure psi with \`calibrate\``,
      graded: null,
      sufficient: null,
    };
  }

  // Bounds on the run count come from bounds on psi. The floor psi = |delta|
  // is a real constraint, not a guess: every unit of net delta requires at
  // least one discordant pair, so psi can never be smaller.
  const psiLow = psiCi ? Math.max(magnitude, psiCi.low) : magnitude;
  const psiHigh = psiCi ? psiCi.high : Math.max(psiEstimate, baseline * (1 - p1) + p1 * (1 - baseline));
  const bestCase = connorPairs(magnitude, Math.min(psiLow + 1e-9, 1), level, targetPower);
  const worstCase = connorPairs(magnitude, Math.min(psiHigh, 1), level, targetPower);

  // One pair costs one run in each arm.
  const runs = pairs * 2;
  const graded = sigmaRun == null
    ? {
      estimate: null,
      ci: null,
      reason: 'sigmaRun not supplied: the graded endpoint N cannot be derived without a measured run-level sigma',
    }
    : (() => {
      const sigma = requireFiniteNumber(sigmaRun, 'sigmaRun');
      if (sigma <= 0) throw new Error(`sigmaRun must be positive; received "${sigmaRun}"`);
      const sdOfDifference = sigma * Math.sqrt(2 / reps);
      const tasks = solvePairedN(magnitude, sdOfDifference, level, targetPower);
      return {
        estimate: tasks * reps * 2,
        tasks,
        repsPerArm: reps,
        ci: null,
        reason: 'point figure at the supplied sigma; propagate a sigma interval for bounds',
      };
    })();

  return {
    p0: baseline,
    p1,
    targetDelta: delta,
    alpha: level,
    power: targetPower,
    psi: { estimate: psiEstimate, ci: psiCi, basis: psiBasis },
    pairs,
    runs,
    // Not a sampling interval on an estimate — the plausible range of the
    // answer given the uncertainty in psi. Quoting the point figure alone
    // invites planning a campaign that cannot reach a verdict.
    ci: interval(
      bestCase == null ? null : bestCase * 2,
      worstCase == null ? null : worstCase * 2,
      1 - level,
      psiBasis === 'measured' ? 'psi-interval' : 'psi-bounds',
    ),
    reason: null,
    graded,
    sufficient: budgetRuns == null
      ? null
      : requireCount(budgetRuns, 'budgetRuns') >= runs,
    label: `${runs} runs (${pairs} pairs) to resolve ${delta} at ${Math.round(targetPower * 100)}% power, psi ${psiBasis}`,
  };
}

// ---------------------------------------------------------------------------
// Normalized gain
// ---------------------------------------------------------------------------

// g = delta / (1 - p0): the share of the available headroom actually captured.
//
// This is the arithmetic that reconciles the two headline benchmarks. +1.2pp
// on an 89.8% baseline is g = 11.8%; +16.6pp on 33.9% is g = 25.1% — same
// sign, factor 1.6, once the ceiling is divided out. Compared as raw pp they
// look like a contradiction (factor 14) and get written up as one.
export function normalizedGain(delta, p0, options = {}) {
  const effect = requireFiniteNumber(delta, 'delta');
  const baseline = requireProbability(p0, 'p0');
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  if (Math.abs(effect) > 1) {
    throw new Error(`delta must be a fraction, not percentage points; received "${delta}"`);
  }
  const headroom = 1 - baseline;
  if (headroom <= 0) {
    // Not an error — a real and important state. A skill at a 100% baseline
    // has nothing to win, which is the impossibility case, and inventing a
    // gain here would manufacture the exact number the tool must not produce.
    return {
      estimate: null,
      ci: null,
      headroom: 0,
      reason: 'headroom is zero: no improvement is achievable, so a normalized gain is undefined',
    };
  }

  const deltaCI = options.deltaCI ?? null;
  const p0CI = options.p0CI ?? null;
  if (!deltaCI) {
    return {
      estimate: effect / headroom,
      ci: null,
      headroom,
      reason: 'no interval supplied for delta: g inherits delta\'s uncertainty and cannot be bounded from a point estimate',
    };
  }

  // g is monotone in delta and (for delta of either sign) monotone in p0, so
  // the extremes of the joint rectangle sit on its corners.
  const deltas = [deltaCI.low, deltaCI.high].map(
    (value, index) => requireFiniteNumber(value, `deltaCI[${index}]`),
  );
  const baselines = p0CI
    ? [p0CI.low, p0CI.high].map((value, index) => requireProbability(value, `p0CI[${index}]`))
    : [baseline];
  // A p0 bound at exactly 1 leaves zero headroom, and g = delta/(1-p0) diverges
  // there. Skipping that corner and keeping the others returns a narrow,
  // confident-looking interval for a quantity with no finite bound — and the
  // collapse is not even monotone: p0.high of 0.999999 gives an upper end of
  // 10,000, and p0.high of exactly 1 used to give 0.10. Clopper-Pearson on an
  // all-pass baseline (50/50) has high === 1 exactly, so this is reachable from
  // real data on precisely the high-baseline skills this tool is about.
  const corners = [];
  let unbounded = false;
  for (const d of deltas) {
    for (const b of baselines) {
      const room = 1 - b;
      if (room <= 0) {
        if (d === 0) corners.push(0);
        else unbounded = true;
        continue;
      }
      corners.push(d / room);
    }
  }
  if (unbounded) {
    return {
      estimate: effect / headroom,
      ci: null,
      headroom,
      reason: 'the supplied p0 interval reaches a 100% ceiling, where g is unbounded: no finite normalized-gain interval exists, so none is reported',
    };
  }
  if (corners.length === 0) {
    return {
      estimate: effect / headroom,
      ci: null,
      headroom,
      reason: 'the supplied p0 interval reaches a 100% ceiling, where g is undefined',
    };
  }
  return {
    estimate: effect / headroom,
    ci: interval(
      Math.min(...corners),
      Math.max(...corners),
      deltaCI.level ?? 1 - alpha,
      p0CI ? 'corner-propagated' : 'delta-propagated',
    ),
    headroom,
    reason: null,
  };
}

// ---------------------------------------------------------------------------
// Paired intervals and the graded-endpoint bootstrap
// ---------------------------------------------------------------------------

function toDifferences(input, description) {
  if (Array.isArray(input)) {
    if (input.length > 0 && typeof input[0] === 'object' && input[0] !== null) {
      return input.map((pair, index) => {
        const treatment = requireFiniteNumber(pair.treatment, `${description}[${index}].treatment`);
        const control = requireFiniteNumber(pair.control, `${description}[${index}].control`);
        return treatment - control;
      });
    }
    return requireNumberArray(input, description);
  }
  if (input && typeof input === 'object') {
    const control = requireNumberArray(input.control, `${description}.control`);
    const treatment = requireNumberArray(input.treatment, `${description}.treatment`);
    if (control.length !== treatment.length) {
      throw new Error(
        `${description}.control (${control.length}) and .treatment (${treatment.length}) must be the same length; unpaired data cannot be paired after the fact`,
      );
    }
    return treatment.map((value, index) => value - control[index]);
  }
  throw new Error(`${description} must be an array of differences, an array of pairs, or {control, treatment}`);
}

function mean(values) {
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

// Paired t interval on the mean difference.
export function pairedCI(input, options = {}) {
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  const differences = toDifferences(input, 'pairedCI input');
  const n = differences.length;
  if (n === 0) {
    return { estimate: null, ci: null, n: 0, reason: 'no pairs: nothing to estimate' };
  }
  const point = mean(differences);
  if (n === 1) {
    return {
      estimate: point,
      ci: null,
      n,
      reason: 'a single pair has no dispersion: an interval cannot be computed',
    };
  }
  let sumSquares = 0;
  for (const value of differences) sumSquares += (value - point) ** 2;
  const sd = Math.sqrt(sumSquares / (n - 1));
  const standardError = sd / Math.sqrt(n);
  const df = n - 1;
  const critical = tCritical(alpha, df);
  return {
    estimate: point,
    ci: interval(point - critical * standardError, point + critical * standardError, 1 - alpha, 'paired-t'),
    n,
    sd,
    standardError,
    df,
    tCritical: critical,
    reason: null,
  };
}

// mulberry32. Seeded so a verdict is reproducible: two runs of the same
// bootstrap over the same ledger must not disagree about a decision.
function createRandom(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return function next() {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function percentileOf(sorted, q) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, q));
  const index = clamped * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (index - lower) * (sorted[upper] - sorted[lower]);
}

// BCa endpoints from the bootstrap distribution plus a jackknife acceleration.
// Plain percentile intervals are biased when the statistic is skewed, which
// paired agent scores reliably are (a floor at 0 and a ceiling at 1).
function bcaEndpoints(bootstrapped, observed, jackknife, alpha) {
  const below = bootstrapped.reduce(
    (count, value) => count + (value < observed ? 1 : value === observed ? 0.5 : 0),
    0,
  );
  const proportion = below / bootstrapped.length;
  if (proportion <= 0 || proportion >= 1 || jackknife.length < 2) {
    return { lowQ: alpha / 2, highQ: 1 - alpha / 2, method: 'percentile' };
  }
  const z0 = normalQuantile(proportion);
  const jackMean = mean(jackknife);
  let sumCubes = 0;
  let sumSquares = 0;
  for (const value of jackknife) {
    const deviation = jackMean - value;
    sumSquares += deviation * deviation;
    sumCubes += deviation ** 3;
  }
  const acceleration = sumSquares === 0 ? 0 : sumCubes / (6 * sumSquares ** 1.5);
  const zLow = normalQuantile(alpha / 2);
  const zHigh = normalQuantile(1 - alpha / 2);
  const adjust = (z) => normalCdf(z0 + (z0 + z) / (1 - acceleration * (z0 + z)));
  return { lowQ: adjust(zLow), highQ: adjust(zHigh), method: 'bca', z0, acceleration };
}

// Single-level bootstrap over independent observations.
export function bootstrapCI(values, options = {}) {
  const observations = requireNumberArray(values, 'bootstrapCI values');
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  const resamples = requirePositiveInteger(options.resamples ?? DEFAULT_RESAMPLES, 'resamples');
  const seed = options.seed ?? DEFAULT_SEED;
  const statistic = options.statistic ?? mean;
  const n = observations.length;
  if (n === 0) {
    return { estimate: null, ci: null, n: 0, reason: 'no observations: nothing to resample' };
  }
  const observed = statistic(observations);
  if (n === 1) {
    return {
      estimate: observed,
      ci: null,
      n,
      reason: 'a single observation has no resampling variation: an interval cannot be computed',
    };
  }
  const random = createRandom(seed);
  const bootstrapped = new Array(resamples);
  const draw = new Array(n);
  for (let r = 0; r < resamples; r += 1) {
    for (let i = 0; i < n; i += 1) draw[i] = observations[Math.floor(random() * n)];
    bootstrapped[r] = statistic(draw);
  }
  const jackknife = observations.map((_, index) => statistic(
    observations.filter((__, other) => other !== index),
  ));
  const { lowQ, highQ, method } = bcaEndpoints(bootstrapped, observed, jackknife, alpha);
  const sorted = bootstrapped.slice().sort((a, b) => a - b);
  return {
    estimate: observed,
    ci: interval(percentileOf(sorted, lowQ), percentileOf(sorted, highQ), 1 - alpha, method),
    n,
    resamples,
    seed,
    reason: null,
  };
}

function normalizeTasks(tasks, description) {
  if (!Array.isArray(tasks)) {
    throw new Error(`${description} must be an array of tasks; received "${typeof tasks}"`);
  }
  return tasks.map((task, index) => {
    if (!task || typeof task !== 'object') {
      throw new Error(`${description}[${index}] must be an object`);
    }
    const taskId = task.taskId ?? task.id ?? String(index);
    if (Array.isArray(task.differences)) {
      const differences = requireNumberArray(task.differences, `${description}[${index}].differences`);
      if (differences.length === 0) {
        throw new Error(`${description}[${index}].differences is empty; drop the task rather than scoring it as zero`);
      }
      return { taskId, kind: 'differences', differences };
    }
    const control = requireNumberArray(task.control ?? [], `${description}[${index}].control`);
    const treatment = requireNumberArray(task.treatment ?? [], `${description}[${index}].treatment`);
    if (control.length === 0 || treatment.length === 0) {
      throw new Error(
        `${description}[${index}] needs at least one run in each arm; a task measured in only one arm cannot contribute a paired difference`,
      );
    }
    return { taskId, kind: 'arms', control, treatment };
  });
}

function taskDifference(task) {
  if (task.kind === 'differences') return mean(task.differences);
  return mean(task.treatment) - mean(task.control);
}

function resampleTask(task, random) {
  if (task.kind === 'differences') {
    const n = task.differences.length;
    let total = 0;
    for (let i = 0; i < n; i += 1) total += task.differences[Math.floor(random() * n)];
    return total / n;
  }
  const resampleArm = (values) => {
    let total = 0;
    for (let i = 0; i < values.length; i += 1) total += values[Math.floor(random() * values.length)];
    return total / values.length;
  };
  return resampleArm(task.treatment) - resampleArm(task.control);
}

// Hierarchical bootstrap for the graded endpoint: resample TASKS, then trials
// within each drawn task. Resampling trials alone treats repeats of the same
// task as independent evidence about the skill, which shrinks the interval by
// roughly sqrt(reps) and manufactures confidence that was never measured. The
// task is the unit that generalizes.
export function hierarchicalBootstrap(tasks, options = {}) {
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  const resamples = requirePositiveInteger(options.resamples ?? DEFAULT_RESAMPLES, 'resamples');
  const seed = options.seed ?? DEFAULT_SEED;
  const normalized = normalizeTasks(tasks, 'hierarchicalBootstrap tasks');
  const nTasks = normalized.length;
  if (nTasks === 0) {
    return { estimate: null, ci: null, nTasks: 0, reason: 'no tasks: nothing to resample' };
  }
  const perTask = normalized.map(taskDifference);
  const observed = mean(perTask);
  if (nTasks === 1) {
    return {
      estimate: observed,
      ci: null,
      nTasks,
      perTask,
      reason: 'one task provides no between-task variation: an interval would describe run noise only',
    };
  }
  const random = createRandom(seed);
  const bootstrapped = new Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let total = 0;
    for (let i = 0; i < nTasks; i += 1) {
      total += resampleTask(normalized[Math.floor(random() * nTasks)], random);
    }
    bootstrapped[r] = total / nTasks;
  }
  const jackknife = perTask.map(
    (_, index) => mean(perTask.filter((__, other) => other !== index)),
  );
  const { lowQ, highQ, method } = bcaEndpoints(bootstrapped, observed, jackknife, alpha);
  const sorted = bootstrapped.slice().sort((a, b) => a - b);
  return {
    estimate: observed,
    ci: interval(percentileOf(sorted, lowQ), percentileOf(sorted, highQ), 1 - alpha, `hierarchical-${method}`),
    nTasks,
    perTask,
    resamples,
    seed,
    // Four tasks is not enough for a between-task interval to mean much; the
    // number is still returned, but never without this attached.
    warning: nTasks < 4
      ? `only ${nTasks} tasks: the between-task interval is not trustworthy`
      : null,
    reason: null,
  };
}

// ---------------------------------------------------------------------------
// A/A
// ---------------------------------------------------------------------------

function shuffled(values, random) {
  const copy = values.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function containsZero(ci) {
  return ci != null && Number.isFinite(ci.low) && Number.isFinite(ci.high)
    && ci.low <= 0 && ci.high >= 0;
}

// Split one arm against itself and analyse it with the real pipeline. There is
// no effect to find, so anything the pipeline reports here is its own false
// positive rate. This guard ships before any measurement is trusted: a
// pipeline that finds a difference on A/A cannot be believed when it finds one
// on A/B.
//
// Accepts either a flat array of runs from one arm, or per-task runs
// ([{ taskId, values }]) — the latter is preferred, because it splits WITHIN
// each task and so exercises the same paired, clustered path a real comparison
// takes. A flat split silently drops the clustering, which is one of the ways
// a broken pipeline stays hidden.
export function aaTest(samples, options = {}) {
  const alpha = requireOpenProbability(options.alpha ?? DEFAULT_ALPHA, 'alpha');
  const splits = requirePositiveInteger(options.splits ?? 100, 'splits');
  const resamples = requirePositiveInteger(options.resamples ?? DEFAULT_RESAMPLES, 'resamples');
  const splitResamples = requirePositiveInteger(options.splitResamples ?? 500, 'splitResamples');
  const seed = Number(options.seed ?? DEFAULT_SEED);

  if (!Array.isArray(samples)) {
    throw new Error(`aaTest samples must be an array; received "${typeof samples}"`);
  }

  const paired = samples.length > 0 && typeof samples[0] === 'object' && samples[0] !== null;
  const discarded = [];
  let usable;
  if (paired) {
    usable = [];
    for (const [index, task] of samples.entries()) {
      if (!task || typeof task !== 'object') {
        throw new Error(`aaTest samples[${index}] must be an object`);
      }
      const values = requireNumberArray(
        task.values ?? task.runs ?? task.differences ?? [],
        `aaTest samples[${index}].values`,
      );
      const taskId = task.taskId ?? task.id ?? String(index);
      // A task with one run cannot be split against itself. Dropping it is
      // correct; hiding the drop is not, so the rate is reported.
      if (values.length < 2) discarded.push(taskId);
      else usable.push({ taskId, values });
    }
  } else {
    usable = requireNumberArray(samples, 'aaTest samples');
  }

  const usableCount = usable.length;
  const minimum = paired ? 2 : 4;
  if (usableCount < minimum) {
    return {
      passed: null,
      pipeline: paired ? 'paired-within-task' : 'two-sample',
      primary: null,
      falsePositiveRate: { estimate: null, ci: null, reason: 'too few usable samples to split' },
      discarded,
      discardRate: paired && samples.length > 0 ? discarded.length / samples.length : 0,
      reason: `A/A needs at least ${minimum} ${paired ? 'tasks with 2+ runs each' : 'runs'}; a guard that cannot run must not report a pass`,
    };
  }

  // One split, analysed exactly as a real comparison would be.
  const evaluateSplit = (splitSeed, bootstrapResamples) => {
    const random = createRandom(splitSeed);
    if (paired) {
      const tasks = usable.map((task) => {
        const order = shuffled(task.values, random);
        // Equal halves: an odd run is dropped rather than handed to one side,
        // because an unbalanced split puts a real mean difference into an A/A
        // comparison and the guard would then be measuring its own arithmetic.
        const half = Math.floor(order.length / 2);
        return {
          taskId: task.taskId,
          control: order.slice(0, half),
          treatment: order.slice(half, 2 * half),
        };
      });
      return hierarchicalBootstrap(tasks, {
        alpha,
        resamples: bootstrapResamples,
        seed: splitSeed + 1,
      });
    }
    const order = shuffled(usable, random);
    const half = Math.floor(order.length / 2);
    const armA = order.slice(0, half);
    const armB = order.slice(half, 2 * half);
    // Unpaired data: resample the difference of independent arm means.
    const differences = new Array(bootstrapResamples);
    const boot = createRandom(splitSeed + 1);
    const resampleMean = (values) => {
      let total = 0;
      for (let i = 0; i < values.length; i += 1) total += values[Math.floor(boot() * values.length)];
      return total / values.length;
    };
    for (let r = 0; r < bootstrapResamples; r += 1) {
      differences[r] = resampleMean(armB) - resampleMean(armA);
    }
    const sorted = differences.sort((a, b) => a - b);
    return {
      estimate: mean(armB) - mean(armA),
      ci: interval(
        percentileOf(sorted, alpha / 2),
        percentileOf(sorted, 1 - alpha / 2),
        1 - alpha,
        'two-sample-percentile',
      ),
      nTasks: null,
      resamples: bootstrapResamples,
      seed: splitSeed + 1,
    };
  };

  const primary = evaluateSplit(seed, resamples);
  const primaryFindsDifference = primary.ci != null && !containsZero(primary.ci);

  // An interval of zero width contains zero and therefore never rejects. A
  // pipeline that emits nothing else has no power at all: it would sail through
  // A/A and then return "no effect" for every A/B it is ever handed. Counting
  // these separately is what stops "0 rejections in 100 splits" from being read
  // as a clean bill of health.
  const isDegenerate = (ci) => ci != null && Number.isFinite(ci.low) && Number.isFinite(ci.high)
    && ci.high - ci.low === 0;

  // The false-positive rate over many splits is the actual guard. A single
  // split rejecting is expected alpha of the time and would make this test
  // itself a coin flip.
  let falsePositiveRate = {
    estimate: null,
    ci: null,
    reason: `fewer than ${MIN_AA_SPLITS} splits: a false-positive rate cannot be estimated`,
  };
  let rejections = null;
  let degenerateSplits = 0;
  let evaluated = 0;
  if (splits >= MIN_AA_SPLITS) {
    rejections = 0;
    for (let s = 0; s < splits; s += 1) {
      const result = evaluateSplit(seed + 1_000 * (s + 1), splitResamples);
      if (result.ci == null) continue;
      evaluated += 1;
      if (isDegenerate(result.ci)) degenerateSplits += 1;
      if (!containsZero(result.ci)) rejections += 1;
    }
    falsePositiveRate = evaluated === 0
      ? { estimate: null, ci: null, reason: 'no split produced an interval' }
      : {
        ...clopperPearson(rejections, evaluated, { alpha }),
        splits: evaluated,
        rejections,
        degenerateSplits,
      };
  }

  // Three outcomes, not two. `false` is a positive finding of breakage;
  // `true` is a certification; `null` is "this guard could not run", which is
  // the honest answer whenever the evidence cannot support either.
  //
  //   - every split degenerate: the pipeline has no resolving variation, so a
  //     rate of 0/N measures the arithmetic, not the pipeline.
  //   - no estimable rate: MIN_AA_SPLITS exists precisely because one split
  //     finds nothing 1-alpha of the time by construction. Reading that as a
  //     pass reintroduces the unsupported certification the constant was added
  //     to prevent. A single split that DOES reject is still decisive the other
  //     way, so that stays a `false`.
  const allDegenerate = evaluated > 0 && degenerateSplits === evaluated;
  let passed;
  let reason;
  if (falsePositiveRate.estimate != null && !allDegenerate) {
    // Fail only when the interval on the false-positive rate sits ENTIRELY
    // above nominal. A point rate above alpha on a handful of splits is noise,
    // and a guard that cries wolf gets switched off.
    passed = falsePositiveRate.ci.low <= alpha;
    reason = passed
      ? null
      : 'the pipeline reports a difference between an arm and itself: no A/B result from it can be believed until this is fixed';
  } else if (allDegenerate) {
    passed = null;
    reason = `every one of the ${evaluated} splits produced a zero-width (degenerate) interval: the pipeline has no resolving variation on this data, so it cannot reject anything and its 0/${evaluated} rejection rate certifies nothing. A constant scorer, a zeroed difference column and a dead harness all look exactly like this`;
  } else if (primaryFindsDifference) {
    passed = false;
    reason = 'the pipeline reports a difference between an arm and itself: no A/B result from it can be believed until this is fixed';
  } else {
    passed = null;
    reason = `${falsePositiveRate.reason}, and one split finding nothing is expected ${((1 - alpha) * 100).toFixed(0)}% of the time even from a broken pipeline: run at least ${MIN_AA_SPLITS} splits before treating this as a pass`;
  }

  return {
    passed,
    basis: falsePositiveRate.estimate != null
      ? `false-positive rate over ${falsePositiveRate.splits} splits`
      : 'single split',
    pipeline: paired ? 'paired-within-task' : 'two-sample',
    alpha,
    seed,
    primary: {
      estimate: primary.estimate,
      ci: primary.ci,
      findsDifference: primaryFindsDifference,
      degenerate: isDegenerate(primary.ci),
    },
    falsePositiveRate,
    discarded,
    discardRate: paired && samples.length > 0 ? discarded.length / samples.length : 0,
    reason,
  };
}
