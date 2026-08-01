// The CLI surface, driven as a real process.
//
// Each invocation is a `spawnSync` of `src/cli.mjs` with an explicit argv, its
// cwd pinned to the test's own mkdtemp directory. No shell, no network, and
// nothing written outside that directory: every path the CLI is given is
// absolute and inside it, so the default `.skillrent/ledger.jsonl` and the
// relative skill-search roots can only resolve there. `--all` is never used —
// it would sweep the real machine's installed skills.
//
// The property this file exists for is the last line of the tool's defence:
//
//   A VERDICT ON A SKILL WITH NO MEASUREMENT DATA MUST SAY SO PLAINLY.
//
// Not "no effect", not a blank that reads as zero, not a number inferred from
// the static audit — "not measured", in those words, with the reason attached.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, sep } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { parseArgs } from '../src/cli.mjs';
import { SIZE_IS_NOT_COST } from '../src/audit.mjs';
import { openLedger } from '../src/ledger.mjs';
import { normalizeManifest } from '../src/schema.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

let root = null;
let skillPath = null;
let otherSkillPath = null;
let emptyLedger = null;
let foreignLedger = null;
let gradedLedger = null;

const SKILL_MD = `---
name: demo-skill
description: A skill with nothing measured about it.
---

# Demo skill

We learned the hard way that the queue must drain before a restart.
When in doubt, prefer the smaller change.
`;

const OTHER_MD = `---
name: other-skill
description: Another skill.
---

# Other skill

Prefer the smaller change when in doubt.
`;

/** Run the real CLI. cwd is the temp directory, so no relative path escapes it. */
function runCli(argv) {
  const result = spawnSync(process.execPath, [CLI, ...argv], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runCliJson(argv) {
  const result = runCli([...argv, '--json']);
  assert.equal(result.code, 0, `expected success; stderr was:\n${result.stderr}`);
  return { ...result, json: JSON.parse(result.stdout) };
}

/** Run the CLI expecting a refusal: exit 1, message on stderr, nothing on stdout. */
function runCliExpectingRefusal(argv) {
  const result = runCli(argv);
  assert.equal(result.code, 1, `expected exit 1; stdout was:\n${result.stdout}`);
  assert.equal(result.stdout, '', 'a refusal must not also print a report');
  return result.stderr;
}

async function writeSkill(name, text) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), text, 'utf8');
  return dir;
}

// A suite frozen before either skill was named, so the interlock is satisfied
// and the fixture ledgers are about measurement, not screening.
function manifest() {
  return normalizeManifest({
    id: 'git-40',
    created_at: '2026-07-01T09:00:00Z',
    source: 'git',
    tasks: [
      { id: 't-01', class: 'refactor', verifier_class: 'test-suite', criteria_total: 6 },
      { id: 't-02', class: 'refactor', verifier_class: 'test-suite', criteria_total: 6 },
    ],
    skills_first_named: {
      'demo-skill': '2026-07-14T18:20:00Z',
      'other-skill': '2026-07-14T18:20:00Z',
    },
  });
}

async function seedLedger(path, skillId) {
  const ledger = await openLedger({
    path,
    manifest: manifest(),
    defaults: {
      skill_id: skillId,
      skill_sha: 'b'.repeat(64),
      skill_provenance: 'expert-curated',
      model: 'claude-opus-5',
      harness: 'claude-code',
      effort: 'high',
    },
    now: () => '2026-08-01T00:00:00Z',
    fsync: false,
  });
  // Graded rows only: real evidence, but not pass/fail runs.
  await ledger.appendAll([
    {
      task_id: 't-01', arm: 'control', rep: 0, criteria_passed: 4, criteria_total: 6,
      tokens_fresh: 18_400, tokens_cache_read: 121_000, tokens_cache_write: 9_100, wall_ms: 41_233,
    },
    {
      task_id: 't-01', arm: 'treatment', rep: 0, criteria_passed: 5, criteria_total: 6,
      tokens_fresh: 20_000, tokens_cache_read: 130_000, tokens_cache_write: 9_100, wall_ms: 50_000,
    },
  ]);
  await ledger.close();
  return path;
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'skillrent-cli-'));
  skillPath = await writeSkill('demo-skill', SKILL_MD);
  otherSkillPath = await writeSkill('other-skill', OTHER_MD);
  emptyLedger = join(root, 'empty.jsonl'); // deliberately never created
  foreignLedger = await seedLedger(join(root, 'foreign.jsonl'), 'other-skill');
  gradedLedger = await seedLedger(join(root, 'graded.jsonl'), 'demo-skill');
});

after(async () => {
  if (root && root.startsWith(tmpdir() + sep)) await rm(root, { recursive: true, force: true });
});

/** Reports are hard-wrapped for the terminal; compare on collapsed whitespace. */
const collapse = (text) => text.replace(/\s+/g, ' ');

/**
 * Every occurrence of "no effect" in `text` must sit inside an explicit
 * negation — `not "no effect"` or `never as "no effect"`. The phrase appearing
 * bare anywhere in a report would be the exact error this tool exists to stop.
 */
function assertNoEffectAlwaysNegated(text) {
  const flat = collapse(text);
  const needle = 'no effect';
  let found = 0;
  for (let index = flat.indexOf(needle); index >= 0; index = flat.indexOf(needle, index + 1)) {
    found += 1;
    const before = flat.slice(Math.max(0, index - 14), index);
    assert.match(
      before,
      /(?:not|never as) "$/,
      `"no effect" at index ${index} is not negated; preceded by ${JSON.stringify(before)}`,
    );
  }
  return found;
}

// ---------------------------------------------------------------------------
// verdict — the unmeasured case
// ---------------------------------------------------------------------------

describe('verdict on a skill with no measurement data', () => {
  test('reports the pass rate as unmeasured, with the reason, and no value', async () => {
    const { code, json } = await runCliJson(['verdict', skillPath, '--ledger', emptyLedger]);
    assert.equal(code, 0);

    assert.equal(json.evidence.p0, null);
    assert.equal(json.evidence.p0Reason, 'no ledger rows for this skill');
    assert.equal(json.p0Source, 'none');
    assert.equal(json.evidence.rho, null);
    assert.equal(json.evidence.delta, null);
    assert.equal(json.evidence.rows, 0);
    assert.equal(json.ledger.exists, false);

    // The arithmetic is not attempted on absent inputs — no number is produced
    // from nothing.
    assert.equal(json.economics, null);
    assert.equal(json.runs, 0);
  });

  test('names the unknowns explicitly instead of leaving them blank', async () => {
    const { json } = await runCliJson(['verdict', skillPath, '--ledger', emptyLedger]);
    const byQuantity = new Map(json.unknowns.map((item) => [item.quantity.split(' —')[0], item]));

    const p0 = byQuantity.get('p0');
    assert.equal(p0.known, false);
    assert.equal(p0.value, null);
    assert.equal(p0.display, null);
    assert.equal(p0.why, 'no ledger rows for this skill');
    // ...and what it would take to know, so "unmeasured" is actionable.
    assert.match(p0.wouldTake, /probe --n 5|--p0 <k\/n>/);

    const delta = byQuantity.get('delta');
    assert.equal(delta.known, false);
    assert.equal(delta.value, null);

    for (const item of json.unknowns) {
      if (item.known) continue;
      assert.equal(item.value, null, `${item.quantity} is unknown but carries a value`);
      assert.ok(item.why && item.wouldTake, `${item.quantity} must say why and what it would take`);
    }
  });

  test('the ladder verdict is INSUFFICIENT-EVIDENCE, not a judgement', async () => {
    const { json } = await runCliJson(['verdict', skillPath, '--ledger', emptyLedger]);
    assert.equal(json.ladder.verdict, 'INSUFFICIENT-EVIDENCE');
    assert.match(json.ladder.reason, /not "no effect"/);
    assert.match(json.ladder.reason, /it is "not measured"/);
    assert.match(json.ladder.reason, /says nothing about what this skill does to your tasks/);

    // Every rung that could express a result needs runs nobody spent.
    for (const rung of json.ladder.rungs) {
      assert.equal(rung.status, 'not-evaluable', `rung ${rung.rung} ${rung.name} claimed ${rung.status}`);
    }
  });

  test('the printed report says NOT MEASURED and prints no pass rate', async () => {
    const { stdout } = await runCli(['verdict', skillPath, '--ledger', emptyLedger]);

    assert.match(stdout, /p0 \(pass rate\)\s+NOT MEASURED — no ledger rows for this skill/);
    assert.match(stdout, /rho \(token cost\)\s+NOT MEASURED/);
    assert.match(stdout, /delta \(benefit\)\s+NOT MEASURED/);
    assert.match(stdout, /VERDICT\s+INSUFFICIENT-EVIDENCE/);

    // The p0 line must not contain a rate: no digits at all on it.
    const p0Line = stdout.split('\n').find((line) => line.includes('p0 (pass rate)'));
    assert.ok(p0Line, 'the report must have a p0 line');
    assert.ok(!/\d/.test(p0Line.replace('p0', '')), `p0 line implies a value: ${p0Line}`);

    // "UNKNOWN", not an empty column that reads as zero.
    assert.match(stdout, /p0 — baseline pass rate on your tasks: UNKNOWN/);
    assert.match(stdout, /delta — whether the skill actually helps: UNKNOWN/);
  });

  test('the phrase "no effect" never appears except inside an explicit negation', async () => {
    const { stdout } = await runCli(['verdict', skillPath, '--ledger', emptyLedger]);
    const occurrences = assertNoEffectAlwaysNegated(stdout);
    assert.ok(occurrences > 0, 'the report must actively distinguish "not measured" from "no effect"');
    assert.match(stdout, /"not measured"/);
  });

  test('the report states which commands are absent rather than faking them', async () => {
    const { json } = await runCliJson(['verdict', skillPath, '--ledger', emptyLedger]);
    assert.deepEqual(
      json.notImplemented.commands,
      ['probe', 'measure', 'adjudicate', 'calibrate', 'watch', 'prune', 'federate'],
    );
    assert.match(json.notImplemented.why, /absent rather than stubbed/);

    const { stdout } = await runCli(['verdict', skillPath, '--ledger', emptyLedger]);
    // Remedies quoted from the full SPEC are annotated, so nobody is sent to run
    // a command this build does not have.
    assert.match(stdout, /not in this build/);
  });
});

describe('verdict does not borrow evidence it does not have', () => {
  test('rows for a different skill leave this skill unmeasured', async () => {
    const { json } = await runCliJson(['verdict', skillPath, '--ledger', foreignLedger]);
    assert.equal(json.ledger.exists, true);
    assert.ok(json.ledger.rows > 0, 'the ledger fixture must actually contain rows');
    assert.equal(json.evidence.rows, 0, 'none of them are for this skill');
    assert.equal(json.evidence.p0, null);
    assert.equal(json.evidence.p0Reason, 'no ledger rows for this skill');
    assert.equal(json.ladder.verdict, 'INSUFFICIENT-EVIDENCE');
  });

  test('a graded control arm is not converted into a pass rate', async () => {
    // This is the sharp case: there IS measured evidence for this skill, and the
    // pass rate is STILL reported as unmeasured, because a graded score of 4/6
    // is a different quantity from a pass/fail run.
    const { json } = await runCliJson(['verdict', skillPath, '--ledger', gradedLedger]);
    assert.equal(json.evidence.rows, 2);
    assert.equal(json.evidence.p0, null);
    assert.match(json.evidence.p0Reason, /none with a binary endpoint/);
    assert.match(json.evidence.p0Reason, /graded criteria are a different quantity/);

    // The graded numbers are still shown — as raw counts, labelled as not a p0.
    assert.equal(json.evidence.gradedControl.passed, 4);
    assert.equal(json.evidence.gradedControl.total, 6);
    assert.match(json.evidence.gradedControl.note, /NOT a pass rate, and never used as p0/);

    // rho IS derivable from these rows, and is labelled a point estimate.
    assert.ok(json.evidence.rho > 0);
    assert.equal(json.evidence.rhoTasks, 1);
    assert.match(json.evidence.rhoReason, /no interval/);

    const { stdout } = await runCli(['verdict', skillPath, '--ledger', gradedLedger]);
    assert.match(stdout, /p0 \(pass rate\)\s+NOT MEASURED/);
    assert.match(stdout, /graded control\s+4\/6 criteria/);
    assertNoEffectAlwaysNegated(stdout);
  });

  test('a p0 typed on the command line is stamped as supplied, never as recorded', async () => {
    const { json } = await runCliJson([
      'verdict', skillPath, '--ledger', emptyLedger, '--p0', '18/20', '--rho', '4.508',
    ]);
    assert.equal(json.p0Source, 'supplied');
    assert.equal(json.rhoSource, 'supplied');
    assert.equal(json.evidence.p0Reason, 'supplied on the command line');
    assert.equal(json.evidence.p0.successes, 18);
    assert.equal(json.evidence.p0.runs, 20);

    // With both inputs the arithmetic runs, and at rho = +450.8% it condemns.
    assert.equal(json.economics.verdict, 'CONDEMNED');
    assert.equal(json.ladder.verdict, 'CONDEMNED');

    const { stdout } = await runCli([
      'verdict', skillPath, '--ledger', emptyLedger, '--p0', '18/20', '--rho', '4.508',
    ]);
    assert.match(stdout, /\[supplied on the command line\]/);
    // Even a condemnation states that the benefit was never measured.
    assert.match(stdout, /delta \(benefit\)\s+NOT MEASURED/);
  });
});

// ---------------------------------------------------------------------------
// audit — size is not cost, on the printed surface too
// ---------------------------------------------------------------------------

describe('audit command', () => {
  test('prints the byte count with the size-is-not-cost guard beside it', async () => {
    const { code, stdout } = await runCli(['audit', skillPath]);
    assert.equal(code, 0);
    assert.match(stdout, /bytes/);
    // The guard is wrapped across lines, so compare on collapsed whitespace.
    assert.ok(
      stdout.replace(/\s+/g, ' ').includes(SIZE_IS_NOT_COST.replace(/\s+/g, ' ')),
      'the audit must print the size-is-not-cost guard',
    );
    assert.match(stdout, /Run cost is UNMEASURED — this audit executed nothing/);
    assert.match(stdout, /NOT MEASURED BY THIS AUDIT/);
  });

  test('the JSON report carries no score and no cost figure', async () => {
    const { json } = await runCliJson(['audit', skillPath]);
    assert.equal(json.score, null);
    assert.equal(json.runs, 0);
    assert.equal(json.tier, 'T0');
    for (const item of json.unmeasured) assert.equal(item.value, null);
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe('the CLI refuses rather than invents', () => {
  test('a bare p0 rate with no denominator is refused', () => {
    const stderr = runCliExpectingRefusal(['economics', 'demo-skill', '--p0', '0.9', '--rho', '0.5']);
    assert.match(stderr, /bare rate with no denominator/);
    // ...and the refusal explains why, in terms of what would go wrong.
    assert.match(stderr, /turns sampling noise into a confident call/);
    // ...and how to fix it, so the refusal is not a dead end.
    assert.match(stderr, /--p0 18\/20|--p0-runs/);
  });

  test('a p0 that implies a fractional success is refused, not rounded', () => {
    const stderr = runCliExpectingRefusal(['economics', 'demo-skill', '--p0', '0.9', '--p0-runs', '7', '--rho', '0.5']);
    assert.match(stderr, /which is not a whole run/);
  });

  test('a percentage typed as a fraction is refused', () => {
    // 450.8 as a fraction means +45,080% overhead, which condemns everything.
    const stderr = runCliExpectingRefusal(['economics', 'demo-skill', '--p0', '18/20', '--rho', '450.8']);
    assert.match(stderr, /If you meant a percentage, write it with the suffix/);
  });

  test('the campaign commands are absent, not stubbed', () => {
    for (const command of ['probe', 'measure', 'adjudicate', 'calibrate', 'watch', 'prune', 'federate', 'aa']) {
      const stderr = runCliExpectingRefusal([command, 'demo-skill']);
      assert.match(stderr, new RegExp(`\`${command}\` is not in this build`),
        `${command} must fail with the reason, not "unknown command"`);
      assert.match(stderr, /absent rather than stubbed/);
      assert.match(stderr, /would produce exactly the confident-looking non-result/);
    }
  });

  test('an unknown command is distinguished from a withheld one', () => {
    assert.match(runCliExpectingRefusal(['nonsense']), /Unknown command "nonsense"/);
  });

  test('power refuses to promise a resolution it cannot deliver', () => {
    const { json } = runCliJson(['power', '--tasks', '11', '--reps', '1']);
    // The SWE-Skills-Bench design: 11 tasks, 1 run per arm. Its instrument
    // cannot express anything below 1/11 = 9.1pp per skill — eight times its own
    // +1.2pp headline. "39 of 49 skills yield zero" is a quantization artifact.
    assert.ok(Math.abs(json.mde.quantization.perSkill - 1 / 11) < 1e-9);
    assert.equal(json.mde.quantization.perTask, 1);
    assert.ok(json.mde.resolution >= 1 / 11, `resolution was ${json.mde.resolution}`);

    // sigma_run was not supplied, so the noise floor is ABSENT, not zero.
    assert.equal(json.mde.sigmaRun, null);
    assert.equal(json.mde.statistical.estimate, null);
    assert.match(json.mde.statistical.reason, /assumed sigma is not a measurement/);

    const { stdout } = runCli(['power', '--tasks', '11', '--reps', '1']);
    const flat = collapse(stdout);
    assert.match(flat, /MINIMUM DETECTABLE EFFECT \+9\.1pp/);
    assert.match(flat, /quantization artifact, not a null result/);
    assert.match(flat, /read it as "not measured", never as "no effect"/);
    assert.match(flat, /the sampling-noise floor above is absent, not zero/);
    assertNoEffectAlwaysNegated(stdout);
  });
});

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

describe('parseArgs', () => {
  test('separates positionals from options and camel-cases names', () => {
    const { options, positionals } = parseArgs(['verdict', 'demo', '--p0-runs', '20', '--json']);
    assert.deepEqual(positionals, ['verdict', 'demo']);
    assert.equal(options.p0Runs, '20');
    assert.equal(options.json, true);
  });

  test('accepts --name=value as well as --name value', () => {
    const { options } = parseArgs(['--rho=0.5', '--p0', '18/20']);
    assert.equal(options.rho, '0.5');
    assert.equal(options.p0, '18/20');
  });

  test('rejects an unknown option instead of ignoring it', () => {
    assert.throws(() => parseArgs(['audit', '--reppo', 'x']), /Unknown option --reppo/);
  });

  test('rejects a value on a boolean option and a missing value on a value option', () => {
    assert.throws(() => parseArgs(['--json=yes']), /does not take a value/);
    assert.throws(() => parseArgs(['audit', '--repo']), /requires a value/);
  });
});
