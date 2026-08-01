// Adversarial tests for src/economics.mjs.
//
// The impossibility boundary rho > (1 - p0)/p0 is the load-bearing claim of the
// whole tool: it condemns skills without ever measuring their pass rate. These
// tests attack it at both degenerate ends, check that the ceiling and the margin
// agree everywhere in between, and check that a verdict never rests on a number
// that was not measured.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CONDEMNED_EXAMPLE,
  MAX_SURVIVABLE_RHO_REFERENCE,
  SIGN_BREAK_GUARD_EXAMPLE,
  VERDICTS,
  breakEven,
  breakEvenSurplus,
  costPerSuccessRatio,
  costVerdict,
  headroom,
  impossibilityMargin,
  isImpossible,
  maxSurvivableRho,
  measuredProportion,
  rankByBreakEvenSurplus,
  requiredNormalizedGain,
  runsToResolveProportion,
  wilsonInterval,
} from '../src/economics.mjs';

describe('maxSurvivableRho', () => {
  it('matches the published table', () => {
    for (const { p0, publishedPercent, decimals } of MAX_SURVIVABLE_RHO_REFERENCE) {
      const got = maxSurvivableRho(p0) * 100;
      assert.equal(got.toFixed(decimals), publishedPercent.toFixed(decimals), `p0=${p0}`);
    }
  });

  it('is exactly the boundary of isImpossible for every p0 in (0, 1]', () => {
    // A skill sitting exactly at its own published ceiling breaks even. If the
    // ceiling is computed a bit BELOW the true value, that skill reads as
    // strictly above it and gets condemned by rounding. `(1 - p0)/p0` does this
    // for ~2.7% of p0; the reciprocal form does not.
    for (let i = 1; i <= 1000; i += 1) {
      const p0 = i / 1000;
      const ceiling = maxSurvivableRho(p0);
      assert.ok(ceiling != null);
      assert.equal(isImpossible(p0, ceiling), false, `p0=${p0} condemned AT its own ceiling`);
      assert.equal(
        isImpossible(p0, ceiling + Math.max(1e-9, Math.abs(ceiling) * 1e-9)),
        true,
        `p0=${p0} survived above its own ceiling`,
      );
      // Break-even at the ceiling consumes all of the headroom, up to rounding.
      if (p0 < 1) {
        assert.ok(
          Math.abs(breakEven(p0, ceiling) - headroom(p0)) < 1e-12,
          `p0=${p0}: break-even ${breakEven(p0, ceiling)} != headroom ${headroom(p0)}`,
        );
      }
    }
  });

  it('agrees with the value it publishes for the table', () => {
    // p0 = 0.80 is the case that gave the game away: (1 - p0)/p0 evaluates to
    // 0.24999999999999994, so a measured rho of exactly the printed +25%
    // cleared the ceiling while the margin form said it broke even.
    assert.equal(maxSurvivableRho(0.8), 0.25);
    assert.equal(isImpossible(0.8, 0.25), false);
    assert.equal(0.25 > maxSurvivableRho(0.8), false);
    assert.equal(maxSurvivableRho(0.5), 1);
    assert.equal(isImpossible(0.5, 1), false);
  });

  it('degenerates correctly at p0 -> 1: zero headroom, so any overhead is fatal', () => {
    assert.equal(maxSurvivableRho(1), 0);
    assert.equal(headroom(1), 0);
    assert.equal(isImpossible(1, 0), false, 'zero overhead exactly breaks even at p0 = 1');
    assert.equal(isImpossible(1, Number.EPSILON), true);
    assert.equal(isImpossible(1, 1e-9), true);
    // The ratio is a division by zero, so it must be refused, not reported.
    assert.equal(requiredNormalizedGain(1, 0.1), null);
    assert.equal(impossibilityMargin(1, 4.508), 4.508);
  });

  it('degenerates correctly at p0 -> 0: no finite ceiling exists', () => {
    assert.equal(maxSurvivableRho(0), null, 'must be null, never Infinity or 0');
    // Control never succeeds, so its cost per success is undefined and nothing
    // can be condemned by comparison with it.
    for (const rho of [0, 1, 1e6, 1e300]) {
      assert.equal(isImpossible(0, rho), false);
    }
    assert.equal(impossibilityMargin(0, 1e6), -1);
    // The ceiling is continuous and diverges as p0 -> 0, so no finite value can
    // stand in for it.
    let previous = 0;
    for (const p0 of [1e-1, 1e-2, 1e-3, 1e-6, 1e-9]) {
      const ceiling = maxSurvivableRho(p0);
      assert.ok(ceiling > previous, 'the ceiling must diverge as p0 -> 0');
      previous = ceiling;
    }
  });

  it('rejects a percentage passed where a proportion belongs', () => {
    assert.throws(() => maxSurvivableRho(95), /proportion/);
    assert.throws(() => breakEven(0.9, Number.NaN), /finite/);
    assert.throws(() => breakEven(0.9, -1), /greater than -1/);
  });
});

describe('impossibilityMargin monotonicity', () => {
  it('is monotone increasing in both arguments, so the corners bound the region', () => {
    // This is what makes costVerdict's two-corner check exact. If it ever stops
    // holding, the verdict can miss an interior extreme.
    const grid = [0, 0.05, 0.2, 0.5, 0.8, 0.95, 1];
    const rhos = [-0.9, -0.348, 0, 0.05, 1, 4.508];
    for (const rho of rhos) {
      for (let i = 1; i < grid.length; i += 1) {
        assert.ok(
          impossibilityMargin(grid[i], rho) >= impossibilityMargin(grid[i - 1], rho),
          `not monotone in p0 at rho=${rho}`,
        );
      }
    }
    for (const p0 of grid) {
      for (let i = 1; i < rhos.length; i += 1) {
        assert.ok(
          impossibilityMargin(p0, rhos[i]) >= impossibilityMargin(p0, rhos[i - 1]),
          `not monotone in rho at p0=${p0}`,
        );
      }
    }
  });

  it('agrees with the ceiling form of the same condition, which is the one used for decisions', () => {
    // costVerdict decides on the margin form but reports `ladderCondemns` from
    // the ceiling form. If those two disagree, one verdict object contains a
    // condemnation and an acquittal that differ only by rounding.
    for (let i = 1; i <= 1000; i += 1) {
      const p0 = i / 1000;
      for (const rho of [-0.5, 0, 0.05, 0.11, 0.25, 1, 4.508, maxSurvivableRho(p0)]) {
        assert.equal(
          impossibilityMargin(p0, rho) > 0,
          rho > maxSurvivableRho(p0),
          `p0=${p0} rho=${rho}: margin and ceiling disagree`,
        );
      }
    }
  });

  it('does not let the headroom form be used as a decision rule', () => {
    // Delta* > H is the third algebraic form and is NOT bit-equal to the other
    // two: at p0 = 0.80, rho = 0.25 it says impossible while both decision
    // paths say break-even. It is a display quantity only, and this test pins
    // the disagreement so nobody promotes it later.
    assert.equal(breakEven(0.8, 0.25) > headroom(0.8), true);
    assert.equal(impossibilityMargin(0.8, 0.25) > 0, false);
    assert.ok(Math.abs(breakEven(0.8, 0.25) - headroom(0.8)) < 1e-15);
  });
});

describe('costVerdict', () => {
  it('condemns the worked example without measuring a pass rate', () => {
    const p0 = measuredProportion({ successes: 24, runs: 24 });
    const call = costVerdict({ skill: CONDEMNED_EXAMPLE.skill, p0, rho: CONDEMNED_EXAMPLE.rho });
    assert.equal(call.verdict, VERDICTS.CONDEMNED);
    assert.equal(call.runsNeeded, 0);
    assert.ok(call.detail.margin.bestCaseForSkill > 0);
    assert.match(call.reason, /non-inferiority/i);
  });

  it('does not condemn rho = 0.05 at p0 = 0.90 (the ceiling is 11.1%)', () => {
    const p0 = measuredProportion({ successes: 90, runs: 100 });
    const call = costVerdict({ p0, rho: 0.05 });
    assert.notEqual(call.verdict, VERDICTS.CONDEMNED);
  });

  it('refuses a bare p0, because a point estimate is not a measurement', () => {
    assert.throws(() => costVerdict({ p0: 0.95, rho: 4.508 }), /confidence interval/);
  });

  it('propagates p0 uncertainty instead of condemning on the point estimate', () => {
    // 17/20 = 85%, ceiling 17.6%. rho = 20% condemns on the point estimate, but
    // p0 could be as low as 62%, where the ceiling is 60% and 20% is fine.
    const p0 = measuredProportion({ successes: 17, runs: 20 });
    assert.ok(isImpossible(p0.point, 0.20), 'the point estimate alone would condemn');
    const call = costVerdict({ p0, rho: 0.20 });
    assert.equal(call.verdict, VERDICTS.CANNOT_YET_TELL);
    assert.ok(call.detail.margin.point > 0);
    assert.ok(call.detail.margin.bestCaseForSkill <= 0);
    assert.ok(call.runsNeeded > 0, 'it must say what would settle it');
  });

  it('propagates rho uncertainty too, and says so when it cannot', () => {
    const p0 = measuredProportion({ successes: 24, runs: 24 });
    const bare = costVerdict({ p0, rho: 0.30 });
    assert.ok(bare.detail.rho.intervalAssumed);
    assert.ok(bare.detail.warnings.some((w) => /point estimate/.test(w)));

    const widened = costVerdict({ p0, rho: { point: 0.30, lo: -0.10, hi: 0.70 } });
    assert.equal(widened.detail.rho.intervalAssumed, false);
    assert.ok(
      widened.detail.margin.bestCaseForSkill < bare.detail.margin.bestCaseForSkill,
      'a wider rho must make the best case for the skill better, not worse',
    );
  });

  it('flags that two independent 95% intervals are not a 95% joint region', () => {
    // The verdict reads both corners of a rectangle built from two marginal
    // intervals. That rectangle covers ~90%, not 95%, so CONDEMNED off the
    // (p0.lo, rho.lo) corner is more aggressive than it looks.
    const p0 = measuredProportion({ successes: 90, runs: 100 });
    const call = costVerdict({ p0, rho: { point: 0.30, lo: 0.10, hi: 0.50 } });
    assert.ok(
      call.detail.warnings.some((w) => /joint/i.test(w)),
      'no warning that the joint coverage is below the nominal level',
    );
  });

  it('acquits only when even the worst corner survives', () => {
    const p0 = measuredProportion({ successes: 30, runs: 100 });
    const call = costVerdict({ p0, rho: 0.10 });
    assert.equal(call.verdict, VERDICTS.SURVIVABLE);
    assert.equal(call.runsNeeded, null, 'SURVIVABLE must not invent an outcome sample size');
    assert.ok(call.detail.margin.worstCaseForSkill <= 0);
    assert.match(call.reason, /not KEEP/);
  });

  it('never claims the pass rate was measured', () => {
    const p0 = measuredProportion({ successes: 24, runs: 24 });
    for (const rho of [-0.3, 0, 0.05, 4.508]) {
      const call = costVerdict({ p0, rho });
      assert.equal(call.detail.nonInferiorityGuard.required, true);
      assert.equal(call.detail.nonInferiorityGuard.deltaFloor, -0.05);
      assert.ok(call.detail.scopeLimit.includes('human minute at zero'));
    }
  });

  it('warns when p0 sits outside the measurable band', () => {
    for (const [k, n] of [[0, 24], [24, 24]]) {
      const call = costVerdict({ p0: measuredProportion({ successes: k, runs: n }), rho: 0.1 });
      assert.ok(call.detail.warnings.some((w) => /UNTESTABLE/.test(w)), `k=${k}`);
    }
  });

  it('reports the ladder screening rule separately from the joint rule', () => {
    // SPEC rung 2 is lower CI(rho) > rho_max(upper CI(p0)) — a mixed corner and
    // strictly more aggressive than the joint rule. It must never be quietly
    // substituted for the verdict.
    const p0 = measuredProportion({ successes: 17, runs: 20 });
    const call = costVerdict({ p0, rho: { point: 0.30, lo: 0.25, hi: 0.35 } });
    const ladderCeiling = maxSurvivableRho(call.detail.p0.hi);
    assert.equal(call.detail.ladderCondemns, call.detail.rho.lo > ladderCeiling);
    if (call.detail.ladderCondemns) {
      assert.notEqual(
        call.verdict, VERDICTS.SURVIVABLE,
        'the ladder condemns while the joint rule acquits: they must not both be reported as settled',
      );
    }
  });
});

describe('sign-break guard', () => {
  it('ranks the token-saving winner first, where CE = deltaP/rho does not', () => {
    const { deltaP, rho, brokenRatio } = SIGN_BREAK_GUARD_EXAMPLE;
    assert.ok(brokenRatio < 0, 'the broken ratio is negative for the best skill');
    const ranked = rankByBreakEvenSurplus([
      { id: 'winner', p0: 0.5, rho, deltaP },
      { id: 'degrading', p0: 0.5, rho: 0.10, deltaP: -0.05 },
      { id: 'mediocre', p0: 0.5, rho: 0.02, deltaP: 0.03 },
    ]);
    assert.equal(ranked[0].id, 'winner');
    assert.equal(ranked.at(-1).id, 'degrading');
  });

  it('keeps breakEvenSurplus monotone in rho and in deltaP', () => {
    let previous = Infinity;
    for (const rho of [-0.5, -0.1, 0, 0.1, 0.5, 2]) {
      const surplus = breakEvenSurplus(0.8, rho, 0.1);
      assert.ok(surplus < previous, 'surplus must fall as rho rises');
      previous = surplus;
    }
    previous = -Infinity;
    for (const deltaP of [-0.2, 0, 0.1, 0.3]) {
      const surplus = breakEvenSurplus(0.8, 0.1, deltaP);
      assert.ok(surplus > previous, 'surplus must rise as deltaP rises');
      previous = surplus;
    }
  });
});

describe('supporting arithmetic', () => {
  it('gives Wilson bounds that stay inside [0, 1] at the boundaries', () => {
    for (const [k, n] of [[0, 1], [1, 1], [0, 24], [24, 24], [50, 50]]) {
      const { point, lo, hi } = wilsonInterval(k, n);
      assert.ok(lo >= 0 && hi <= 1 && lo <= point && point <= hi, `k=${k} n=${n}`);
      assert.ok(hi > lo, 'a boundary proportion must not get a zero-width interval');
    }
  });

  it('refuses a run count when no number of runs can reach the target', () => {
    // The Wilson bounds converge on the observed rate and never cross it.
    assert.equal(
      runsToResolveProportion({ successes: 5, runs: 100, target: 0.5, side: 'lower' }),
      null,
    );
    assert.equal(
      runsToResolveProportion({ successes: 95, runs: 100, target: 0.5, side: 'upper' }),
      null,
    );
    const reachable = runsToResolveProportion({ successes: 90, runs: 100, target: 0.5, side: 'lower' });
    assert.equal(reachable.additionalRuns, 0, 'already resolved at 90/100 vs a 0.5 target');
  });

  it('returns null rather than infinity when the treatment arm never succeeds', () => {
    assert.equal(costPerSuccessRatio(0.5, 0.2, -0.5), null);
    assert.throws(() => costPerSuccessRatio(0.9, 0.2, 0.2), /above 1/);
  });
});
