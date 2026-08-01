// The append-only measurement ledger, and the interlock that guards it.
//
// Deterministic throughout: the clock is injected (`now: () => ...`), the
// manifest is built in-process, and every byte written lands in one mkdtemp
// directory that is removed afterwards. Nothing here touches the network or any
// path outside that directory.
//
// Two properties carry this file:
//
//   1. THE ANTI-SCREENING INTERLOCK. A suite created after a skill was first
//      named may have been written — even unconsciously — around what that skill
//      does. `openLedger` refuses it before a single trial is spent, and permits
//      it only under the explicit override, which then travels on every row.
//   2. RAW NUMERATORS AND DENOMINATORS, NEVER A RATIO. Nothing on disk is a
//      quotient. Every displayed ratio is recomputed at read time from the stored
//      counts, so it stays recomputable and auditable forever.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  cellKey,
  nextRep,
  openLedger,
  readLedger,
  summarizeCells,
} from '../src/ledger.mjs';
import {
  CACHE_CLASSES,
  ROW_FIELDS,
  SCREENING_OVERRIDE_FLAG,
  SCREENING_REASONS,
  checkAntiScreening,
  gradedFraction,
  normalizeManifest,
  totalTokens,
} from '../src/schema.mjs';

// Fixed instants. The interlock is exactly one timestamp comparison, so every
// one of them is stated explicitly rather than derived from the clock.
const SKILL_FIRST_NAMED = '2026-07-14T18:20:00Z';
const BEFORE_THE_SKILL = '2026-07-01T09:00:00Z';
const AFTER_THE_SKILL = '2026-07-20T00:00:00Z';
const RECORDED_AT = '2026-08-01T00:00:00Z';

const SKILL = 'k8s-ops';

const DEFAULTS = Object.freeze({
  skill_id: SKILL,
  skill_sha: 'a'.repeat(64),
  skill_provenance: 'expert-curated',
  model: 'claude-opus-5',
  harness: 'claude-code',
  effort: 'high',
});

let root = null;
let ledgerSeq = 0;

// A fresh path per ledger, so no test can see another's bytes.
const ledgerPath = (label) => join(root, `${String(ledgerSeq += 1).padStart(2, '0')}-${label}.jsonl`);

function manifestFrozenAt(createdAt, { firstNamed = { [SKILL]: SKILL_FIRST_NAMED } } = {}) {
  return normalizeManifest({
    id: 'git-40',
    created_at: createdAt,
    source: 'git',
    tasks: [
      { id: 't-01', class: 'refactor', verifier_class: 'test-suite', criteria_total: 6 },
      { id: 't-02', class: 'refactor', verifier_class: 'test-suite', criteria_total: 6 },
      { id: 't-bin', class: 'bugfix', verifier_class: 'test-suite' },
    ],
    skills_first_named: firstNamed,
  });
}

// The suite predates the skill: clean, no override anywhere.
const cleanManifest = () => manifestFrozenAt(BEFORE_THE_SKILL);
// The suite postdates the skill: the interlock must refuse it.
const screenedManifest = () => manifestFrozenAt(AFTER_THE_SKILL);

function openClean(path, extra = {}) {
  return openLedger({
    path,
    manifest: cleanManifest(),
    defaults: DEFAULTS,
    now: () => RECORDED_AT,
    fsync: false,
    ...extra,
  });
}

const row = (overrides = {}) => ({
  task_id: 't-01',
  arm: 'control',
  rep: 0,
  criteria_passed: 4,
  criteria_total: 6,
  tokens_fresh: 18_400,
  tokens_cache_read: 121_000,
  tokens_cache_write: 9_100,
  wall_ms: 41_233,
  ...overrides,
});

async function readLines(path) {
  const text = await readFile(path, 'utf8');
  return text.split('\n').filter((line) => line.trim() !== '');
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'skillrent-ledger-'));
});

after(async () => {
  if (root && root.startsWith(tmpdir() + sep)) await rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The anti-screening interlock
// ---------------------------------------------------------------------------

describe('anti-screening interlock', () => {
  test('refuses a suite created after the skill was first named', async () => {
    const path = ledgerPath('screened-refused');
    await assert.rejects(
      openLedger({ path, manifest: screenedManifest(), defaults: DEFAULTS, now: () => RECORDED_AT }),
      (error) => {
        assert.match(error.message, /Refusing to measure skill "k8s-ops"/);
        assert.ok(error.message.includes(AFTER_THE_SKILL), 'the refusal must quote the freeze moment');
        assert.ok(error.message.includes(SKILL_FIRST_NAMED), 'the refusal must quote the naming moment');
        assert.match(error.message, /screened for skill-dependence/);
        return true;
      },
    );

    // Refused BEFORE a single trial is spent — and before the file exists.
    await assert.rejects(stat(path), { code: 'ENOENT' });
  });

  test('the refusal names the override instead of leaving the caller stuck', async () => {
    await assert.rejects(
      openLedger({ path: ledgerPath('names-override'), manifest: screenedManifest(), defaults: DEFAULTS }),
      new RegExp(SCREENING_OVERRIDE_FLAG.replace(/-/g, '\\-')),
    );
    assert.equal(SCREENING_OVERRIDE_FLAG, '--i-know-this-is-biased');
  });

  test('permits the same suite under the explicit override', async () => {
    const path = ledgerPath('overridden');
    const ledger = await openLedger({
      path,
      manifest: screenedManifest(),
      defaults: DEFAULTS,
      override: true,
      now: () => RECORDED_AT,
      fsync: false,
    });

    assert.equal(ledger.screening.allowed, true);
    // Permitted is not the same as clean: the bias is still reported.
    assert.equal(ledger.screening.screened, true);
    assert.equal(ledger.screening.override, true);
    assert.equal(ledger.screening.reason, SCREENING_REASONS.OVERRIDDEN);
    assert.equal(ledger.screening.basis, SCREENING_REASONS.SUITE_CREATED_AFTER_SKILL);

    await ledger.append(row());
    await ledger.close();

    // The flag travels on the row, so no downstream report can lose it.
    const [line] = await readLines(path);
    assert.equal(JSON.parse(line).screening_override, true);
  });

  test('a clean suite records rows with the override flag false', async () => {
    const path = ledgerPath('clean');
    const ledger = await openClean(path);

    assert.equal(ledger.screening.allowed, true);
    assert.equal(ledger.screening.screened, false);
    assert.equal(ledger.screening.override, false);
    assert.equal(ledger.screening.reason, SCREENING_REASONS.SUITE_PREDATES_SKILL);

    await ledger.append(row());
    await ledger.close();

    const [line] = await readLines(path);
    assert.equal(JSON.parse(line).screening_override, false);
  });

  test('equal timestamps are refused — strictly-before is required', async () => {
    // A suite frozen in the same instant the skill was named proves nothing
    // about ordering, so it must not be waved through.
    const manifest = manifestFrozenAt(SKILL_FIRST_NAMED);
    const check = checkAntiScreening({ manifest, skillId: SKILL });
    assert.equal(check.screened, true);
    assert.equal(check.allowed, false);
    await assert.rejects(
      openLedger({ path: ledgerPath('equal-instant'), manifest, defaults: DEFAULTS }),
      /Refusing to measure/,
    );
  });

  test('fails closed when the naming moment is unknown', async () => {
    const manifest = manifestFrozenAt(BEFORE_THE_SKILL, { firstNamed: {} });
    const check = checkAntiScreening({ manifest, skillId: SKILL });

    // null, not false: whether this suite was screened is UNKNOWN, and claiming
    // "not screened" would be inventing the answer.
    assert.equal(check.screened, null);
    assert.equal(check.allowed, false);
    assert.equal(check.basis, SCREENING_REASONS.FIRST_NAMED_UNKNOWN);
    await assert.rejects(
      openLedger({ path: ledgerPath('unknown-naming'), manifest, defaults: DEFAULTS }),
      /Refusing to measure/,
    );
  });

  test('the interlock runs per skill on append, not only at open', async () => {
    // Opened with a skill the suite predates; a DIFFERENT skill named before the
    // freeze must still be caught on the row that introduces it.
    const manifest = manifestFrozenAt(AFTER_THE_SKILL, {
      firstNamed: { other: '2026-07-01T00:00:00Z' },
    });
    const path = ledgerPath('per-skill');
    const ledger = await openLedger({
      path, manifest, defaults: { ...DEFAULTS, skill_id: undefined }, now: () => RECORDED_AT, fsync: false,
    });
    await assert.rejects(ledger.append(row({ skill_id: 'other' })), /Refusing to measure skill "other"/);
    await ledger.close();
    // Nothing was written, so the refusal cost no trials and left no partial file.
    assert.deepEqual(await readLines(path), []);
  });
});

// ---------------------------------------------------------------------------
// Raw numerators and denominators
// ---------------------------------------------------------------------------

// Names a stored ratio would plausibly hide under. None may appear on disk.
const RATIO_KEYS = [
  'graded_fraction', 'gradedFraction', 'fraction', 'ratio', 'rate', 'pass_rate',
  'success_rate', 'accuracy', 'score', 'p0', 'rho', 'delta', 'mean', 'average',
  'tokens_total', 'total_tokens', 'percent', 'pct',
];

describe('the ledger stores raw counts, never a precomputed ratio', () => {
  test('a stored row carries the numerator and the denominator, and no quotient', async () => {
    const path = ledgerPath('raw-counts');
    const ledger = await openClean(path);
    await ledger.append(row({ criteria_passed: 4, criteria_total: 6 }));
    await ledger.close();

    const [line] = await readLines(path);
    const stored = JSON.parse(line);

    // Both halves of the endpoint, as whole counts.
    assert.equal(stored.criteria_passed, 4);
    assert.equal(stored.criteria_total, 6);
    assert.ok(Number.isInteger(stored.criteria_passed));
    assert.ok(Number.isInteger(stored.criteria_total));

    // ...and the quotient nowhere, under any name.
    for (const key of RATIO_KEYS) {
      assert.ok(!Object.hasOwn(stored, key), `ledger row must not store "${key}"`);
    }
    // ...nor under a name nobody thought of: 4/6 is 0.666..., and no stored
    // value may be it.
    const quotient = 4 / 6;
    for (const [key, value] of Object.entries(stored)) {
      assert.notEqual(value, quotient, `field "${key}" stores the precomputed ratio`);
    }
    assert.ok(!line.includes('0.666'), 'the raw line must not contain the computed fraction');

    // Every numeric field on disk is a whole count — a ratio could not survive.
    for (const [key, value] of Object.entries(stored)) {
      if (typeof value !== 'number') continue;
      assert.ok(Number.isInteger(value), `field "${key}" = ${value} is not a raw count`);
    }
  });

  test('the row vocabulary on disk is exactly the declared schema, in order', async () => {
    const path = ledgerPath('vocabulary');
    const ledger = await openClean(path);
    await ledger.append(row());
    await ledger.close();

    const [line] = await readLines(path);
    assert.deepEqual(Object.keys(JSON.parse(line)), [...ROW_FIELDS]);
  });

  test('token cost is stored per cache class and never merged into one figure', async () => {
    const path = ledgerPath('cache-classes');
    const ledger = await openClean(path);
    await ledger.append(row());
    await ledger.close();

    const [line] = await readLines(path);
    const stored = JSON.parse(line);
    for (const cls of CACHE_CLASSES) {
      assert.ok(Object.hasOwn(stored, `tokens_${cls}`), `tokens_${cls} must be stored separately`);
    }
    // The total is derived on demand, not stored: a merged count cannot be
    // un-mixed, and cache reads price ~10x lower than fresh input.
    assert.ok(!Object.hasOwn(stored, 'tokens_total'));
    assert.equal(totalTokens(stored), 18_400 + 121_000 + 9_100);
  });

  test('every displayed ratio is recomputable from the stored counts', async () => {
    const path = ledgerPath('recomputable');
    const ledger = await openClean(path);
    await ledger.appendAll([
      row({ task_id: 't-01', arm: 'control', rep: 0, criteria_passed: 4, criteria_total: 6 }),
      row({ task_id: 't-01', arm: 'control', rep: 1, criteria_passed: 3, criteria_total: 6 }),
      row({ task_id: 't-01', arm: 'treatment', rep: 0, criteria_passed: 5, criteria_total: 6 }),
      row({ task_id: 't-02', arm: 'control', rep: 0, criteria_passed: 2, criteria_total: 6 }),
    ]);
    await ledger.close();

    const { rows, corrupt } = await readLedger(path);
    assert.deepEqual(corrupt, []);
    assert.equal(rows.length, 4);

    // Per row: the fraction is a function, not a field.
    for (const stored of rows) {
      assert.equal(gradedFraction(stored), stored.criteria_passed / stored.criteria_total);
    }

    // Per cell: the summary's only ratio is recomputable from the summary's own
    // raw sums, which are themselves the sums of the stored counts.
    const cells = summarizeCells(rows);
    for (const cell of cells) {
      assert.equal(cell.graded_fraction, cell.criteria_passed / cell.criteria_total);
      const source = rows.filter((stored) => cellKey(stored) === cell.key);
      assert.equal(cell.criteria_passed, source.reduce((sum, r) => sum + r.criteria_passed, 0));
      assert.equal(cell.criteria_total, source.reduce((sum, r) => sum + r.criteria_total, 0));
      assert.equal(cell.reps, source.length);
    }

    const controlT01 = cells.find((cell) => cell.task_id === 't-01' && cell.arm === 'control');
    assert.equal(controlT01.criteria_passed, 7);
    assert.equal(controlT01.criteria_total, 12);
    assert.equal(controlT01.graded_fraction, 7 / 12);
  });

  test('the sufficient statistics federation exports are sums, not moments of a ratio', async () => {
    const path = ledgerPath('sufficient-stats');
    const ledger = await openClean(path);
    await ledger.appendAll([
      row({ rep: 0, criteria_passed: 4, criteria_total: 6 }),
      row({ rep: 1, criteria_passed: 3, criteria_total: 6 }),
    ]);
    await ledger.close();

    const { rows } = await readLedger(path);
    const [cell] = summarizeCells(rows);
    assert.equal(cell.sum_y, 4 / 6 + 3 / 6);
    assert.equal(cell.sum_y2, (4 / 6) ** 2 + (3 / 6) ** 2);
    // Neither was on disk: both are recomputed from the raw counts every time.
    const [line] = await readLines(path);
    assert.ok(!Object.hasOwn(JSON.parse(line), 'sum_y'));
    assert.ok(!Object.hasOwn(JSON.parse(line), 'sum_y2'));
  });

  test('an unreported cache class stays null and is never summed as zero', async () => {
    const path = ledgerPath('missing-class');
    const ledger = await openClean(path);
    await ledger.appendAll([
      row({ task_id: 't-02', rep: 0 }),
      row({ task_id: 't-02', rep: 1, tokens_cache_write: null }),
    ]);
    await ledger.close();

    const { rows } = await readLedger(path);
    assert.equal(rows[1].tokens_cache_write, null);
    assert.equal(totalTokens(rows[1]), null);

    const [cell] = summarizeCells(rows);
    // One unreported repetition poisons the class for the whole cell. Adding
    // zero would understate the overhead this tool exists to price.
    assert.equal(cell.tokens.cache_write, null);
    assert.deepEqual(cell.tokens_missing, ['cache_write']);
    assert.equal(cell.tokens_total, null);
    // The classes that WERE reported still sum honestly.
    assert.equal(cell.tokens.fresh, 18_400 * 2);
  });

  test('a duplicate observation is refused rather than double-counted', async () => {
    const path = ledgerPath('duplicates');
    const ledger = await openClean(path);
    await ledger.appendAll([row({ rep: 0 }), row({ rep: 0, criteria_passed: 5 })]);
    await ledger.close();

    const { rows } = await readLedger(path);
    assert.throws(() => summarizeCells(rows), /Duplicate observation/);
    // Deliberate resolutions are available, but never the default.
    assert.equal(summarizeCells(rows, { onDuplicate: 'first' })[0].criteria_passed, 4);
  });
});

// ---------------------------------------------------------------------------
// Append-only behaviour
// ---------------------------------------------------------------------------

describe('append-only', () => {
  test('reopening appends and never rewrites what is already there', async () => {
    const path = ledgerPath('append-only');
    const first = await openClean(path);
    await first.append(row({ rep: 0 }));
    await first.close();
    const afterFirst = await readFile(path, 'utf8');

    const second = await openClean(path);
    await second.append(row({ rep: 1, criteria_passed: 5 }));
    await second.close();
    const afterSecond = await readFile(path, 'utf8');

    assert.ok(afterSecond.startsWith(afterFirst), 'existing bytes must be untouched');
    assert.equal((await readLines(path)).length, 2);
  });

  test('a torn tail is reported as corrupt, not fused onto the next row', async () => {
    const path = ledgerPath('torn');
    const ledger = await openClean(path);
    await ledger.append(row({ rep: 0 }));
    await ledger.close();

    // Simulate a crash mid-write: a partial JSON line with no trailing newline.
    const { appendFile } = await import('node:fs/promises');
    await appendFile(path, '{"schema":1,"recorded_at":"2026-08-01T00:00:00Z","skill_id":"k8s-op', 'utf8');

    const torn = await readLedger(path);
    assert.equal(torn.rows.length, 1, 'the intact row must still be readable');
    assert.equal(torn.corrupt.length, 1);
    assert.match(torn.corrupt[0].reason, /torn write/);

    // The next writer terminates the torn line instead of truncating it away.
    const resumed = await openClean(path);
    await resumed.append(row({ rep: 1 }));
    await resumed.close();

    const reread = await readLedger(path);
    assert.equal(reread.rows.length, 2);
    assert.equal(reread.corrupt.length, 1, 'the torn line stays visible as corrupt');
    assert.deepEqual(reread.rows.map((stored) => stored.rep), [0, 1]);
  });

  test('resume picks the next repetition from max(rep)+1, never a count', async () => {
    const path = ledgerPath('resume');
    const ledger = await openClean(path);
    // rep 1 was discarded mid-campaign; the gap must not be refilled.
    await ledger.appendAll([row({ rep: 0 }), row({ rep: 2 })]);
    await ledger.close();

    const { rows } = await readLedger(path);
    assert.equal(nextRep(rows, { skill_id: SKILL, task_id: 't-01', task_class: 'refactor', arm: 'control' }), 3);
    assert.equal(nextRep(rows, { skill_id: SKILL, task_id: 't-02', task_class: 'refactor', arm: 'control' }), 0);
  });

  test('a missing ledger reads as empty — the resume path, not a fault', async () => {
    const result = await readLedger(join(root, 'never-written.jsonl'));
    assert.equal(result.exists, false);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.corrupt, []);
  });
});

// ---------------------------------------------------------------------------
// The frozen suite owns the moderators
// ---------------------------------------------------------------------------

describe('the frozen suite is authoritative', () => {
  test('a task outside the freeze cannot be measured against it', async () => {
    const path = ledgerPath('foreign-task');
    const ledger = await openClean(path);
    await assert.rejects(ledger.append(row({ task_id: 't-99' })), /not in frozen suite/);
    await ledger.close();
  });

  test('a row contradicting the suite\'s verifier class is refused, not merged', async () => {
    const path = ledgerPath('contradicting-class');
    const ledger = await openClean(path);
    await assert.rejects(ledger.append(row({ verifier_class: 'perf' })), /contradicts frozen suite value/);
    await ledger.close();
  });

  test('a rubric edited mid-campaign is caught rather than averaged', async () => {
    const path = ledgerPath('rubric-change');
    const ledger = await openClean(path);
    await assert.rejects(
      ledger.append(row({ criteria_total: 8, criteria_passed: 8 })),
      /the rubric changed mid-campaign/,
    );
    await ledger.close();
  });

  test('a boolean endpoint is refused with the reason, not silently accepted', async () => {
    const path = ledgerPath('binary-endpoint');
    const ledger = await openClean(path);
    await assert.rejects(
      ledger.append({ ...row(), task_id: 't-bin', passed: true }),
      /binary outcome carries ~5-8x the variance/,
    );
    await ledger.close();
  });

  test('every row is stamped with the suite hash it was measured against', async () => {
    const path = ledgerPath('manifest-hash');
    const manifest = cleanManifest();
    const ledger = await openClean(path);
    await ledger.append(row());
    await ledger.close();

    const [line] = await readLines(path);
    assert.equal(JSON.parse(line).manifest_hash, manifest.hash);
    assert.match(manifest.hash, /^[0-9a-f]{64}$/);

    // Rows from another suite answer a different question and are separated out.
    const other = await readLedger(path, { manifestHash: 'f'.repeat(64) });
    assert.deepEqual(other.rows, []);
    assert.equal(other.foreign.length, 1);
  });
});
