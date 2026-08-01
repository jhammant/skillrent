// Adversarial tests for src/stats.mjs.
//
// Every case here was written to make the module report something FALSE, and
// the ones that are not marked as regression guards did exactly that before the
// accompanying fixes. Where a reference value exists it is computed
// independently (exact BigInt binomial, closed-form limits, brute force) rather
// than snapshotted from the implementation — a fixture derived from the code
// under test cannot detect that code being wrong.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BELOW_RESOLUTION,
  MIN_AA_SPLITS,
  aaTest,
  classifyAgainstRope,
  clopperPearson,
  mcnemarExact,
  minimumDetectableEffect,
  normalizedGain,
  requiredRuns,
} from '../src/stats.mjs';

// ---------------------------------------------------------------------------
// Independent references
// ---------------------------------------------------------------------------

// Exact two-sided binomial tail on the discordant pairs, in integer arithmetic.
// No floating point until the final division, so this cannot share a rounding
// error with the logGamma path the module uses.
function exactMcnemarP(b, c) {
  const n = BigInt(b + c);
  if (n === 0n) return 1;
  const choose = (top, k) => {
    let result = 1n;
    for (let i = 0n; i < k; i += 1n) result = (result * (top - i)) / (i + 1n);
    return result;
  };
  let tail = 0n;
  for (let i = 0n; i <= BigInt(Math.min(b, c)); i += 1n) tail += choose(n, i);
  const doubled = Number(2n * tail) / Number(2n ** n);
  return Math.min(1, doubled);
}

const seededRandom = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
};

// ---------------------------------------------------------------------------
// mcnemarExact: the p-value itself
// ---------------------------------------------------------------------------

describe('mcnemarExact p-value', () => {
  it('reproduces the documented b=10, c=3 reference to the exact rational', () => {
    // 2 * (C(13,0)+C(13,1)+C(13,2)+C(13,3)) / 2^13 = 2*378/8192 = 0.09228515625
    const expected = (2 * 378) / 8192;
    assert.equal(expected, 0.09228515625);
    assert.equal(exactMcnemarP(10, 3), expected);

    const { p } = mcnemarExact(10, 3, { nPairs: 565, p0: 0.898 });
    assert.ok(
      Math.abs(p - expected) < 1e-12,
      `p=${p} disagrees with the exact value ${expected}`,
    );
    assert.ok(Math.abs(p - 0.0923) < 5e-5, `p=${p} is not ~0.092`);
  });

  it('matches the exact binomial across a range of discordant tables', () => {
    const cases = [[0, 0], [1, 0], [3, 0], [10, 3], [13, 13], [50, 30], [200, 100], [500, 450]];
    for (const [b, c] of cases) {
      const expected = exactMcnemarP(b, c);
      const { p } = mcnemarExact(b, c);
      assert.ok(
        Math.abs(p - expected) <= 1e-9 * Math.max(expected, 1e-9),
        `b=${b} c=${c}: p=${p} vs exact ${expected}`,
      );
    }
  });

  it('never reports a p-value above 1, and reports exactly 1 when b === c', () => {
    for (const n of [0, 1, 4, 17, 100]) {
      const { p } = mcnemarExact(n, n);
      assert.equal(p, 1, `b=c=${n} should not reject`);
    }
  });
});

// ---------------------------------------------------------------------------
// mcnemarExact: does p0 uncertainty reach the verdict?
// ---------------------------------------------------------------------------

describe('mcnemarExact and uncertainty in p0', () => {
  // g = delta / (1 - p0). Ignoring the sampling error in p0 can only make the
  // gain interval too NARROW, and a too-narrow interval is what turns "not
  // measured" into "no effect". So the bias runs in the one direction the whole
  // module exists to prevent.
  it('refuses to accept the null from a p0 with no interval', () => {
    // 10 up, 10 down out of 20,000 pairs: delta is pinned near zero, and with
    // p0 treated as the exact constant 0.96 the gain interval lands inside the
    // ROPE. That is an accept-the-null claim resting on an unmeasured number.
    const bare = mcnemarExact(10, 10, { nPairs: 20_000, p0: 0.96 });
    assert.equal(classifyAgainstRope(bare.normalizedGain.ci, bare.rope), 'inside');
    assert.notEqual(
      bare.interpretation,
      'null-result',
      'a null result was claimed from a point estimate of p0',
    );
    assert.equal(bare.interpretation, 'non-result');
    assert.match(bare.label, /p0/);
  });

  it('propagates a supplied p0 interval into the normalized gain and the verdict', () => {
    const p0CI = clopperPearson(48, 50).ci; // [0.863, 0.995] — a real 50-run baseline
    const propagated = mcnemarExact(10, 10, {
      nPairs: 20_000, p0: 0.96, p0CI: { low: p0CI.low, high: p0CI.high },
    });
    const bare = mcnemarExact(10, 10, { nPairs: 20_000, p0: 0.96 });

    assert.ok(propagated.normalizedGain.ci != null);
    assert.ok(
      propagated.normalizedGain.ci.high > bare.normalizedGain.ci.high,
      'propagating p0 must widen the gain interval, never narrow it',
    );
    assert.equal(propagated.ropePosition, 'overlaps');
    assert.equal(propagated.interpretation, 'non-result');
    assert.equal(propagated.normalizedGain.ci.method, 'corner-propagated');
  });

  it('accepts the null only when p0 arrives with an interval tight enough to support it', () => {
    // 4,000 no-skill runs pin p0 hard enough that the whole gain region is
    // inside the ROPE even after p0's own error is carried through.
    const p0CI = clopperPearson(3_840, 4_000).ci;
    const result = mcnemarExact(10, 10, {
      nPairs: 400_000, p0: 0.96, p0CI: { low: p0CI.low, high: p0CI.high },
    });
    assert.equal(result.ropePosition, 'inside');
    assert.equal(result.interpretation, 'null-result');
    assert.match(result.label, /null result/);
  });

  it('builds the p0 interval itself from raw successes and runs', () => {
    const fromCounts = mcnemarExact(10, 10, { nPairs: 20_000, p0Successes: 48, p0Runs: 50 });
    assert.equal(fromCounts.p0, 0.96);
    assert.ok(fromCounts.p0CI != null, 'p0CI should be derived from the counts');
    assert.ok(fromCounts.p0CI.low < 0.96 && fromCounts.p0CI.high > 0.96);
    assert.equal(fromCounts.interpretation, 'non-result');
  });

  it('lets a caller assert an exactly known p0, but only explicitly', () => {
    const exact = mcnemarExact(10, 10, {
      nPairs: 20_000, p0: 0.96, p0CI: { low: 0.96, high: 0.96 },
    });
    assert.equal(exact.interpretation, 'null-result');
  });

  it('rejects a p0 interval that does not contain p0', () => {
    assert.throws(
      () => mcnemarExact(10, 10, { nPairs: 100, p0: 0.5, p0CI: { low: 0.6, high: 0.7 } }),
      /p0CI/,
    );
  });

  it('keeps the joint region at 1-alpha by splitting alpha across every component', () => {
    // Two uncertain components without p0, three with it: the delta interval
    // must widen when a third component joins the Bonferroni budget.
    const two = mcnemarExact(30, 10, { nPairs: 1_000, p0: 0.8 });
    const three = mcnemarExact(30, 10, {
      nPairs: 1_000, p0: 0.8, p0CI: { low: 0.75, high: 0.85 },
    });
    assert.ok(
      three.delta.ci.high > two.delta.ci.high && three.delta.ci.low < two.delta.ci.low,
      'adding a third uncertain component must widen, not reuse, the joint region',
    );
    assert.equal(two.delta.ci.level, 0.95);
    assert.equal(three.delta.ci.level, 0.95);
  });

  it('still keeps its point estimates inside its own intervals', () => {
    for (const [b, c, nPairs] of [[10, 3, 565], [0, 0, 100], [40, 2, 300], [1, 9, 50]]) {
      const r = mcnemarExact(b, c, { nPairs, p0: 0.7, p0CI: { low: 0.6, high: 0.8 } });
      assert.ok(
        r.delta.ci.low <= r.delta.estimate && r.delta.estimate <= r.delta.ci.high,
        `delta ${r.delta.estimate} outside [${r.delta.ci.low}, ${r.delta.ci.high}]`,
      );
      if (r.normalizedGain.ci) {
        assert.ok(
          r.normalizedGain.ci.low <= r.normalizedGain.estimate
            && r.normalizedGain.estimate <= r.normalizedGain.ci.high,
          `g ${r.normalizedGain.estimate} outside its interval`,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// normalizedGain
// ---------------------------------------------------------------------------

describe('normalizedGain', () => {
  it('reconciles the two published headlines', () => {
    assert.ok(Math.abs(normalizedGain(0.012, 0.898).estimate - 0.1176) < 5e-4);
    assert.ok(Math.abs(normalizedGain(0.166, 0.339).estimate - 0.2511) < 5e-4);
  });

  it('refuses a finite interval when the p0 interval reaches a 100% ceiling', () => {
    // g = delta/(1-p0) is UNBOUNDED as p0 -> 1. Dropping that corner and
    // returning the remaining ones produces a narrow, confident interval around
    // a quantity that was never bounded.
    const result = normalizedGain(0.005, 0.95, {
      deltaCI: { low: 0.001, high: 0.01, level: 0.95 },
      p0CI: { low: 0.90, high: 1 },
    });
    assert.equal(result.ci, null, 'an unbounded gain must not be reported as a finite interval');
    assert.match(result.reason, /unbounded|ceiling/i);
    assert.ok(Number.isFinite(result.estimate), 'the point estimate is still defined');
  });

  it('is monotone: raising the p0 upper bound can never narrow the gain interval', () => {
    const deltaCI = { low: 0.001, high: 0.01, level: 0.95 };
    let previous = -Infinity;
    for (const high of [0.96, 0.99, 0.999, 0.9999, 0.999999]) {
      const { ci } = normalizedGain(0.005, 0.95, { deltaCI, p0CI: { low: 0.90, high } });
      assert.ok(ci.high >= previous, `interval collapsed as p0.hi rose to ${high}`);
      previous = ci.high;
    }
    // ... and at exactly 1 the honest answer is "no interval", not a collapse
    // back below every one of the values above.
    const atOne = normalizedGain(0.005, 0.95, { deltaCI, p0CI: { low: 0.90, high: 1 } });
    assert.equal(atOne.ci, null);
  });

  it('survives a Clopper-Pearson p0 built from an all-pass baseline', () => {
    // 50/50 gives an upper bound of exactly 1, so this is reachable from real
    // data, not just from hand-written intervals.
    const p0CI = clopperPearson(50, 50).ci;
    assert.equal(p0CI.high, 1);
    const result = normalizedGain(0.001, 0.98, {
      deltaCI: { low: -0.002, high: 0.004, level: 0.95 },
      p0CI: { low: p0CI.low, high: p0CI.high },
    });
    assert.equal(result.ci, null);
    assert.equal(classifyAgainstRope(result.ci, 0.05), null);
  });

  it('reports headroom zero rather than inventing a gain at p0 = 1', () => {
    const result = normalizedGain(0.01, 1);
    assert.equal(result.estimate, null);
    assert.equal(result.headroom, 0);
    assert.match(result.reason, /headroom is zero/);
  });
});

// ---------------------------------------------------------------------------
// requiredRuns / Connor
// ---------------------------------------------------------------------------

describe('requiredRuns', () => {
  it('reproduces the SPEC headline for a binary delta of 1.2pp at p0 = 0.90', () => {
    const r = requiredRuns({ p0: 0.90, targetDelta: 0.012 });
    assert.equal(r.psi.basis, 'assumed-independence');
    assert.ok(Math.abs(r.runs - 18_600) / 18_600 < 0.05, `${r.runs} runs is not ~18,600`);
  });

  it('refuses a discordance rate below |delta|, which no paired design can produce', () => {
    // |b - c| <= b + c, so psi = (b+c)/N can never be smaller than |delta| =
    // |b-c|/N. Guarding on delta^2 instead of |delta| lets the whole band
    // delta^2 < psi < |delta| through, and it is exactly the band where the
    // answer looks CHEAPEST.
    for (const psi of [0.01, 0.05, 0.1, 0.15, 0.199]) {
      const r = requiredRuns({ p0: 0.5, targetDelta: 0.2, psi });
      assert.equal(r.runs, null, `psi=${psi} < |delta|=0.2 was answered with ${r.runs} runs`);
      assert.equal(r.pairs, null);
      assert.match(r.reason, /discordance/);
    }
  });

  it('still answers at and above psi = |delta|', () => {
    for (const psi of [0.2, 0.25, 0.5]) {
      const r = requiredRuns({ p0: 0.5, targetDelta: 0.2, psi });
      assert.ok(r.runs > 0, `psi=${psi} should be answerable`);
    }
  });

  it('never places its point estimate outside its own reported interval', () => {
    for (const targetDelta of [0.05, 0.1, 0.2, 0.3]) {
      for (const psi of [0.05, 0.12, 0.2, 0.35, 0.6, 0.9]) {
        const r = requiredRuns({ p0: 0.5, targetDelta, psi });
        if (r.runs == null) continue;
        assert.ok(
          r.ci.low <= r.runs && r.runs <= r.ci.high,
          `delta=${targetDelta} psi=${psi}: ${r.runs} runs sits outside [${r.ci.low}, ${r.ci.high}]`,
        );
      }
    }
  });

  it('refuses a measured discordance below |delta| too', () => {
    const r = requiredRuns({ p0: 0.5, targetDelta: 0.3, psiDiscordant: 5, psiPairs: 100 });
    assert.equal(r.runs, null);
    assert.equal(r.psi.basis, 'measured');
    assert.ok(r.psi.ci != null, 'the measured psi keeps its interval even when refused');
  });

  it('demands more runs as the target effect shrinks', () => {
    const big = requiredRuns({ p0: 0.5, targetDelta: 0.2, psi: 0.4 });
    const small = requiredRuns({ p0: 0.5, targetDelta: 0.05, psi: 0.4 });
    assert.ok(small.runs > big.runs * 4);
  });
});

// ---------------------------------------------------------------------------
// minimumDetectableEffect
// ---------------------------------------------------------------------------

describe('minimumDetectableEffect', () => {
  it('reports the documented 9.1pp quantization floor for 11 tasks at 1 rep', () => {
    const mde = minimumDetectableEffect({ nTasks: 11, repsPerArm: 1, targetDelta: 0.012 });
    assert.ok(Math.abs(mde.resolution - 1 / 11) < 1e-12);
    assert.equal(mde.binding, 'quantization');
    assert.equal(mde.target.expressible, false);
    assert.ok(Math.abs(mde.target.resolutionMultiple - (1 / 11) / 0.012) < 1e-9);
    assert.match(mde.target.note, new RegExp(BELOW_RESOLUTION));
  });

  it('does not promise a resolution it has not measured', () => {
    // With sigmaRun absent the sampling floor is ABSENT, not zero. Reporting
    // `trustworthy: true` here says the design's resolution is known when only
    // half of it is.
    const mde = minimumDetectableEffect({ nTasks: 200, repsPerArm: 3, targetDelta: 0.01 });
    assert.equal(mde.sigmaRun, null);
    assert.equal(mde.trustworthy, false, 'a resolution was promised with no measured sigma_run');
    assert.match(mde.untrustworthyReason, /sigmaRun|sigma_run/);
    assert.equal(mde.resolutionIsLowerBound, true);
    assert.match(mde.label, /lower bound/i);
  });

  it('does not certify a target as expressible when the resolution is unknown', () => {
    const mde = minimumDetectableEffect({ nTasks: 200, repsPerArm: 3, targetDelta: 0.01 });
    assert.equal(mde.target.certain, false, 'expressibility was certified without a sampling floor');
    assert.ok(mde.target.note != null, 'the caveat must travel with the target');
  });

  it('does not certify expressibility when sigma_run is too noisy to promise anything', () => {
    // Enough tasks that the sampling floor lands below the target, so the only
    // thing standing between this and a confident "yes" is the sigma guard.
    const mde = minimumDetectableEffect({
      nTasks: 10_000, repsPerArm: 1, sigmaRun: 0.9, targetDelta: 0.05,
    });
    assert.equal(mde.trustworthy, false);
    assert.equal(mde.target.expressible, true, 'the target does clear the computed floor');
    assert.equal(mde.target.certain, false, 'but nothing may be certified at this sigma');
    assert.match(mde.target.note, /sigma/i);
  });

  it('certifies expressibility when sigma is measured and the design can carry it', () => {
    const mde = minimumDetectableEffect({
      nTasks: 200, repsPerArm: 3, sigmaRun: 0.3, targetDelta: 0.15,
    });
    assert.equal(mde.trustworthy, true);
    assert.equal(mde.resolutionIsLowerBound, false);
    assert.equal(mde.target.expressible, true);
    assert.equal(mde.target.certain, true);
    assert.equal(mde.target.note, null);
  });

  it('takes the larger of the two floors', () => {
    const noisy = minimumDetectableEffect({ nTasks: 8, repsPerArm: 4, sigmaRun: 0.5 });
    assert.equal(noisy.binding, 'sampling-noise');
    assert.ok(noisy.resolution > noisy.quantization.perSkill);

    const quantized = minimumDetectableEffect({ nTasks: 3, repsPerArm: 1, sigmaRun: 0.01 });
    assert.equal(quantized.binding, 'quantization');
    assert.equal(quantized.resolution, 1 / 3);
  });
});

// ---------------------------------------------------------------------------
// aaTest
// ---------------------------------------------------------------------------

describe('aaTest', () => {
  const healthy = () => {
    const random = seededRandom(7);
    return Array.from({ length: 20 }, (_, t) => ({
      taskId: `t${t}`,
      values: Array.from({ length: 8 }, () => (random() < 0.25 + 0.5 * (t / 20) ? 1 : 0)),
    }));
  };

  it('passes real, noisy, clustered data (regression guard against a fix that just fails everything)', () => {
    const result = aaTest(healthy(), { splits: 100 });
    assert.equal(result.passed, true);
    assert.equal(result.pipeline, 'paired-within-task');
    assert.ok(result.falsePositiveRate.estimate != null);
    assert.ok(result.falsePositiveRate.ci.low <= 0.05);
  });

  it('fails a pipeline whose false-positive rate is provably above nominal', () => {
    // Three usable tasks out of fifty: the between-task interval is far too
    // narrow for the data and rejects against itself.
    const thin = Array.from({ length: 50 }, (_, t) => ({
      taskId: `t${t}`,
      values: t < 3 ? [1, 0] : [1],
    }));
    const result = aaTest(thin, { splits: 100 });
    assert.equal(result.passed, false);
    assert.ok(result.falsePositiveRate.ci.low > 0.05);
    assert.match(result.reason, /no A\/B result from it can be believed/);
  });

  it('does not certify a pipeline with no resolving variation at all', () => {
    // Every run identical: every split produces the degenerate interval [0, 0],
    // which trivially "contains zero" on all 100 splits. A dead scorer, a
    // zeroed difference column and a constant stub all look like this, and all
    // three would sail through a guard that only checks for over-rejection.
    const dead = Array.from({ length: 20 }, (_, t) => ({
      taskId: `t${t}`,
      values: Array(8).fill(1),
    }));
    const result = aaTest(dead, { splits: 100 });
    assert.notEqual(result.passed, true, 'a pipeline with zero variance was certified');
    assert.equal(result.passed, null);
    assert.match(result.reason, /degenerate|zero-width|no variation/i);
    assert.equal(result.falsePositiveRate.estimate, 0);
  });

  it('does not certify when every task is internally constant but tasks differ', () => {
    const perTaskConstant = Array.from({ length: 20 }, (_, t) => ({
      taskId: `t${t}`,
      values: Array(8).fill(t / 20),
    }));
    const result = aaTest(perTaskConstant, { splits: 100 });
    assert.notEqual(result.passed, true);
    assert.equal(result.passed, null);
  });

  it('does not report a pass it cannot support from a single split', () => {
    // MIN_AA_SPLITS exists because a false-positive rate cannot be estimated
    // below it. Falling back to "one split found nothing" reintroduces exactly
    // the unsupported pass the constant was added to prevent — a single split
    // finds nothing 1-alpha of the time by construction.
    const result = aaTest(healthy(), { splits: 1 });
    assert.notEqual(result.passed, true, 'a single split certified the pipeline');
    assert.equal(result.passed, null);
    assert.equal(result.basis, 'single split');
    assert.match(result.reason, new RegExp(String(MIN_AA_SPLITS)));
  });

  it('still reports a failure from a single split, because that much is decidable', () => {
    const thin = Array.from({ length: 50 }, (_, t) => ({
      taskId: `t${t}`,
      values: t < 3 ? [1, 0] : [1],
    }));
    const result = aaTest(thin, { splits: 1 });
    assert.ok(result.passed === false || result.passed === null);
    if (result.passed === false) assert.equal(result.primary.findsDifference, true);
  });

  it('refuses to run at all rather than passing on too little data', () => {
    const result = aaTest([{ taskId: 'a', values: [1, 0] }], { splits: 100 });
    assert.equal(result.passed, null);
    assert.match(result.reason, /must not report a pass/);
  });

  it('reports the discard rate for tasks it could not split', () => {
    const mixed = Array.from({ length: 10 }, (_, t) => ({
      taskId: `t${t}`,
      values: t < 5 ? [1, 0, 1, 0] : [1],
    }));
    const result = aaTest(mixed, { splits: 100 });
    assert.equal(result.discarded.length, 5);
    assert.equal(result.discardRate, 0.5);
  });
});
