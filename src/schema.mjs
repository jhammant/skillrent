// Row and task-manifest schema for the skillrent measurement ledger, plus the
// anti-screening interlock.
//
//   import { normalizeManifest, normalizeRow, assertAntiScreening } from './schema.mjs';
//
//   const manifest = normalizeManifest({
//     id: 'git-40', created_at: '2026-07-01T09:00:00Z', source: 'git',
//     tasks: [{ id: 't-01', class: 'refactor', verifier_class: 'test-suite' }],
//     skills_first_named: { 'my-skill': '2026-07-14T18:20:00Z' },
//   });
//   assertAntiScreening({ manifest, skillId: 'my-skill' });   // throws: suite is younger
//   const row = normalizeRow({ recorded_at, skill_id: 'my-skill', ... });
//
// Nothing here reads the clock or the filesystem — ledger.mjs owns both — so
// every function in this file is deterministic and testable without fakes.
//
// Rows carry RAW numerators and denominators only. No function here stores a
// ratio; gradedFraction() recomputes one on demand and returns null when the
// data cannot support it.

import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 1;

export const ARMS = Object.freeze(['control', 'treatment', 'placebo']);

// Verifier class is the cheapest strong moderator on record (+20.0% on
// code-test tasks, -11.4% numeric-tolerance, -12.5% exact-artifact), so it is a
// closed enum. Free text would fragment the moderator into singleton cells and
// silently disable the disaggregation the verdict ladder depends on.
export const VERIFIER_CLASSES = Object.freeze([
  'test-suite',
  'numeric-tolerance',
  'exact-artifact',
  'structural',
  'perf',
]);

// Ordered best-first. The last tier measured net negative, which makes
// provenance the strongest cheap prior available — so 'unknown' is a real,
// writable value rather than an absent field. A row that cannot state its tier
// must say so instead of inheriting a flattering default.
export const PROVENANCE_TIERS = Object.freeze([
  'expert-curated',
  'scraped',
  'model-self-generated',
  'unknown',
]);

// Cache reads price ~10x lower than fresh input, and per-attempt versus
// per-success cost can disagree in SIGN. One merged token count cannot be
// un-mixed afterwards, so the split is structural, not optional.
export const CACHE_CLASSES = Object.freeze(['fresh', 'cache_read', 'cache_write']);

export const TOKEN_FIELDS = Object.freeze(CACHE_CLASSES.map((cls) => `tokens_${cls}`));

export const SCREENING_OVERRIDE_FLAG = '--i-know-this-is-biased';

export const SCREENING_REASONS = Object.freeze({
  SUITE_PREDATES_SKILL: 'suite-predates-skill',
  SUITE_CREATED_AFTER_SKILL: 'suite-created-after-skill-was-named',
  FIRST_NAMED_UNKNOWN: 'skill-first-named-unknown',
  OVERRIDDEN: 'overridden',
});

// The complete row vocabulary, in written order. Unknown keys are refused
// rather than ignored: `tokens_cache_reads` silently becoming a missing value
// would turn a measured cost into "unreported" and bias rho toward zero.
export const ROW_FIELDS = Object.freeze([
  'schema',
  'recorded_at',
  'skill_id',
  'skill_sha',
  'skill_provenance',
  'skill_source',
  'task_id',
  'task_class',
  'verifier_class',
  'manifest_hash',
  'arm',
  'rep',
  'criteria_passed',
  'criteria_total',
  'tokens_fresh',
  'tokens_cache_read',
  'tokens_cache_write',
  'wall_ms',
  'model',
  'harness',
  'effort',
  'screening_override',
  'invoked',
  'skill_read',
  'propensity',
  'prereg_hash',
  'seed',
]);

const ROW_FIELD_SET = new Set(ROW_FIELDS);

// Keys a caller reaching for a boolean endpoint would plausibly write. They get
// a targeted error instead of a generic "unknown field", because the binary
// endpoint is the single most consequential mistake this schema exists to stop.
const BINARY_ENDPOINT_ALIASES = Object.freeze([
  'pass', 'passed', 'success', 'succeeded', 'ok', 'correct', 'solved', 'result',
]);

const MANIFEST_TASK_FIELDS = Object.freeze([
  'id', 'class', 'verifier_class', 'criteria_total', 'origin',
]);

// Rejects "2026-07-01 09:00:00" and bare dates. Both parse happily and then
// compare wrong by up to a day across machines — and the interlock is exactly
// one timestamp comparison, so an ambiguous input is refused, never coerced.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function fail(source, message) {
  throw new Error(`${source}: ${message}`);
}

function requireString(value, field, source) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(source, `"${field}" must be a non-empty string; received ${describe(value)}`);
  }
  return value;
}

function optionalString(value, field, source) {
  if (value == null) return null;
  return requireString(value, field, source);
}

function requireEnum(value, allowed, field, source) {
  if (!allowed.includes(value)) {
    fail(source, `"${field}" must be one of ${allowed.join(', ')}; received ${describe(value)}`);
  }
  return value;
}

function requireCount(value, field, source) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(source, `"${field}" must be a non-negative integer; received ${describe(value)}`);
  }
  return value;
}

// null means "this harness did not report it", which is a fact worth storing.
// Zero means "measured, and it was zero". Conflating them is how a missing
// cache-write count becomes a free-looking skill.
function optionalCount(value, field, source) {
  if (value == null) return null;
  return requireCount(value, field, source);
}

function requireNonNegativeNumber(value, field, source) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(source, `"${field}" must be a non-negative finite number; received ${describe(value)}`);
  }
  return value;
}

function optionalBoolean(value, field, source) {
  if (value == null) return null;
  if (typeof value !== 'boolean') {
    fail(source, `"${field}" must be true, false, or null; received ${describe(value)}`);
  }
  return value;
}

function requireIsoInstant(value, field, source) {
  requireString(value, field, source);
  if (!ISO_INSTANT.test(value) || !Number.isFinite(Date.parse(value))) {
    fail(
      source,
      `"${field}" must be an ISO 8601 instant with an explicit offset `
      + `(e.g. 2026-07-01T09:00:00Z); received ${describe(value)}`,
    );
  }
  return value;
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object' && value !== null) return Array.isArray(value) ? 'an array' : 'an object';
  return String(value);
}

function rejectUnknownKeys(input, allowed, source, hint = null) {
  for (const key of Object.keys(input)) {
    if (allowed.has(key)) continue;
    if (hint) {
      const hinted = hint(key);
      if (hinted) fail(source, hinted);
    }
    fail(source, `unknown field "${key}"; known fields are ${[...allowed].join(', ')}`);
  }
}

// Deterministic serialization for hashing: keys sorted, no whitespace, and
// undefined/NaN refused rather than dropped — a hash that silently ignores a
// field cannot detect the edit that changed it.
function canonicalize(value, source, path) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(source, `${path} is ${String(value)}, which cannot be hashed`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalize(item, source, `${path}[${index}]`)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const parts = keys.map((key) => {
      if (value[key] === undefined) fail(source, `${path}.${key} is undefined, which cannot be hashed`);
      return `${JSON.stringify(key)}:${canonicalize(value[key], source, `${path}.${key}`)}`;
    });
    return `{${parts.join(',')}}`;
  }
  return fail(source, `${path} has unhashable type ${typeof value}`);
}

export function canonicalJson(value, { source = 'value' } = {}) {
  return canonicalize(value, source, '$');
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Domain-separated so a suite hash can never be mistaken for a skill hash if
// the two are ever compared or federated side by side.
export function skillSha(content) {
  if (typeof content !== 'string') {
    throw new Error('skillSha: skill content must be a string');
  }
  return sha256(`skillrent-skill-v${SCHEMA_VERSION}\n${content}`);
}

export function manifestHash(manifest) {
  const source = 'manifest hash';
  const identity = {
    schema: manifest?.schema ?? SCHEMA_VERSION,
    id: requireString(manifest?.id, 'id', source),
    created_at: requireIsoInstant(manifest?.created_at, 'created_at', source),
    source: requireString(manifest?.source, 'source', source),
    tasks: manifest?.tasks,
  };
  // skills_first_named is deliberately OUTSIDE the hash. It grows every time a
  // new skill is named against an already-frozen suite; folding it in would
  // change the suite's identity and orphan every row already written against it.
  return sha256(
    `skillrent-manifest-v${SCHEMA_VERSION}\n${canonicalJson(identity, { source })}`,
  );
}

function normalizeManifestTask(input, index, source) {
  const where = `${source} task[${index}]`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(where, `must be an object; received ${describe(input)}`);
  }
  rejectUnknownKeys(input, new Set(MANIFEST_TASK_FIELDS), where);
  return Object.freeze({
    id: requireString(input.id, 'id', where),
    class: requireString(input.class, 'class', where),
    verifier_class: requireEnum(input.verifier_class, VERIFIER_CLASSES, 'verifier_class', where),
    // Declared rubric size, if the suite fixed one. Rows are cross-checked
    // against it so a rubric edited mid-campaign is caught rather than averaged.
    criteria_total: optionalCount(input.criteria_total, 'criteria_total', where),
    origin: optionalString(input.origin, 'origin', where),
  });
}

/**
 * Validate and freeze a task manifest, computing (or verifying) its hash.
 *
 * `created_at` is the freeze moment; `skills_first_named` records, per skill id,
 * the moment that skill was first named in this project. Those two timestamps
 * are the entire anti-screening interlock.
 */
export function normalizeManifest(input, { source = 'manifest' } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(source, `must be an object; received ${describe(input)}`);
  }
  rejectUnknownKeys(
    input,
    new Set(['schema', 'id', 'created_at', 'source', 'tasks', 'skills_first_named', 'hash']),
    source,
  );

  const schema = input.schema ?? SCHEMA_VERSION;
  if (schema !== SCHEMA_VERSION) {
    fail(source, `schema version ${describe(schema)} is not supported (this build writes v${SCHEMA_VERSION})`);
  }
  if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
    fail(source, '"tasks" must be a non-empty array — an empty suite measures nothing');
  }

  const tasks = input.tasks.map((task, index) => normalizeManifestTask(task, index, source));
  const seen = new Set();
  for (const task of tasks) {
    if (seen.has(task.id)) fail(source, `duplicate task id ${describe(task.id)}`);
    seen.add(task.id);
  }

  const firstNamedInput = input.skills_first_named ?? {};
  if (typeof firstNamedInput !== 'object' || firstNamedInput === null || Array.isArray(firstNamedInput)) {
    fail(source, `"skills_first_named" must be an object mapping skill id to ISO instant; received ${describe(firstNamedInput)}`);
  }
  const skillsFirstNamed = {};
  for (const key of Object.keys(firstNamedInput).sort()) {
    requireString(key, 'skills_first_named key', source);
    skillsFirstNamed[key] = requireIsoInstant(
      firstNamedInput[key], `skills_first_named.${key}`, source,
    );
  }

  const manifest = {
    schema,
    id: requireString(input.id, 'id', source),
    created_at: requireIsoInstant(input.created_at, 'created_at', source),
    source: requireString(input.source, 'source', source),
    tasks: Object.freeze(tasks),
    skills_first_named: Object.freeze(skillsFirstNamed),
  };
  const hash = manifestHash(manifest);
  // A supplied hash that disagrees means the frozen suite was edited after the
  // fact. Silently re-hashing would launder exactly the edit the freeze exists
  // to make visible.
  if (input.hash != null && input.hash !== hash) {
    fail(
      source,
      `hash mismatch: manifest declares ${describe(input.hash)} but its contents hash to "${hash}" `
      + '— the task suite was edited after it was frozen',
    );
  }
  manifest.hash = hash;
  return Object.freeze(manifest);
}

/**
 * Record the moment a skill id was first named against this suite, returning a
 * new manifest. First naming wins: a later call is a no-op, because moving the
 * timestamp forward is precisely how the interlock below would be defeated.
 */
export function noteSkillFirstNamed(manifest, skillId, at, { source = 'manifest' } = {}) {
  requireString(skillId, 'skillId', source);
  requireIsoInstant(at, 'at', source);
  if (manifest?.skills_first_named?.[skillId] != null) return manifest;
  return normalizeManifest({
    ...manifest,
    hash: undefined,
    skills_first_named: { ...manifest?.skills_first_named, [skillId]: at },
  }, { source });
}

/**
 * ANTI-SCREENING INTERLOCK.
 *
 * A suite created AFTER a skill was first named may have been written — even
 * unconsciously — around what that skill happens to do. That is how a published
 * +16.6pp became an upper bound (22% task acceptance, "tasks solvable without
 * procedural guidance are rejected"), and a personal tool reproduces the same
 * bias by default unless it refuses.
 *
 * Fails closed: an unknown first-named moment is refused too, because the
 * alternative is inventing a timestamp to compare against.
 *
 * @returns {{allowed: boolean, screened: boolean|null, reason: string, basis: string,
 *            override: boolean, manifest_created_at: string,
 *            skill_first_named_at: string|null, detail: string}}
 */
export function checkAntiScreening({ manifest, skillId, override = false, source = 'anti-screening' } = {}) {
  requireString(skillId, 'skillId', source);
  const createdAt = requireIsoInstant(manifest?.created_at, 'manifest.created_at', source);
  const firstNamedAt = manifest?.skills_first_named?.[skillId] ?? null;

  let basis;
  let screened;
  let detail;
  if (firstNamedAt == null) {
    basis = SCREENING_REASONS.FIRST_NAMED_UNKNOWN;
    // null, not false: whether this suite was screened is unknown, and saying
    // "not screened" here would be inventing the answer.
    screened = null;
    detail = `suite "${manifest?.id}" does not record when skill "${skillId}" was first named, `
      + 'so it cannot be shown to predate the skill';
  } else {
    requireIsoInstant(firstNamedAt, `manifest.skills_first_named.${skillId}`, source);
    // Strictly-before is required. Equal timestamps mean the suite was frozen in
    // the same instant the skill was named, which proves nothing about ordering.
    screened = Date.parse(createdAt) >= Date.parse(firstNamedAt);
    basis = screened
      ? SCREENING_REASONS.SUITE_CREATED_AFTER_SKILL
      : SCREENING_REASONS.SUITE_PREDATES_SKILL;
    detail = screened
      ? `suite "${manifest.id}" was created ${createdAt}, at or after skill "${skillId}" was first `
        + `named ${firstNamedAt} — its tasks may have been screened for skill-dependence`
      : `suite "${manifest.id}" was created ${createdAt}, before skill "${skillId}" was first `
        + `named ${firstNamedAt}`;
  }

  const clean = basis === SCREENING_REASONS.SUITE_PREDATES_SKILL;
  return Object.freeze({
    allowed: clean || override === true,
    screened,
    reason: clean ? basis : (override === true ? SCREENING_REASONS.OVERRIDDEN : basis),
    basis,
    override: override === true,
    manifest_created_at: createdAt,
    skill_first_named_at: firstNamedAt,
    detail,
  });
}

export function assertAntiScreening(options = {}) {
  const check = checkAntiScreening(options);
  if (!check.allowed) {
    throw new Error(
      `Refusing to measure skill "${options.skillId}" against this task suite: ${check.detail}. `
      + `Freeze a suite from history that predates the skill, or pass ${SCREENING_OVERRIDE_FLAG} `
      + '(override: true) to record the measurement as knowingly biased.',
    );
  }
  return check;
}

function binaryEndpointHint(key) {
  if (!BINARY_ENDPOINT_ALIASES.includes(key)) return null;
  return `"${key}" looks like a binary endpoint. Record criteria_passed/criteria_total instead: `
    + 'a binary outcome carries ~5-8x the variance of the graded one and is structurally blind '
    + 'to partial gains, which is how 39 of 49 skills "yielded zero".';
}

/**
 * Validate and freeze one ledger row — a single (skill, task, class, arm, rep)
 * observation. Returns a frozen object with the canonical key order used on disk.
 */
export function normalizeRow(input, { source = 'ledger row' } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(source, `must be an object; received ${describe(input)}`);
  }
  rejectUnknownKeys(input, ROW_FIELD_SET, source, binaryEndpointHint);

  const schema = input.schema ?? SCHEMA_VERSION;
  if (schema !== SCHEMA_VERSION) {
    fail(source, `schema version ${describe(schema)} is not supported (this build writes v${SCHEMA_VERSION})`);
  }

  if (typeof input.criteria_passed === 'boolean' || typeof input.criteria_total === 'boolean') {
    fail(source, binaryEndpointHint('passed'));
  }
  const criteriaTotal = requireCount(input.criteria_total, 'criteria_total', source);
  if (criteriaTotal < 1) {
    fail(source, '"criteria_total" must be at least 1 — a row with nothing graded cannot express an outcome');
  }
  const criteriaPassed = requireCount(input.criteria_passed, 'criteria_passed', source);
  if (criteriaPassed > criteriaTotal) {
    fail(source, `"criteria_passed" (${criteriaPassed}) exceeds "criteria_total" (${criteriaTotal})`);
  }

  const row = {
    schema,
    recorded_at: requireIsoInstant(input.recorded_at, 'recorded_at', source),
    skill_id: requireString(input.skill_id, 'skill_id', source),
    // Verdicts fork on skill_sha because an edited skill is a different skill.
    // Null is permitted (the content may be unavailable) and downstream must
    // then decline to fork rather than assume continuity.
    skill_sha: optionalString(input.skill_sha, 'skill_sha', source),
    skill_provenance: requireEnum(
      input.skill_provenance ?? 'unknown', PROVENANCE_TIERS, 'skill_provenance', source,
    ),
    skill_source: optionalString(input.skill_source, 'skill_source', source),
    task_id: requireString(input.task_id, 'task_id', source),
    task_class: requireString(input.task_class, 'task_class', source),
    verifier_class: requireEnum(input.verifier_class, VERIFIER_CLASSES, 'verifier_class', source),
    manifest_hash: requireString(input.manifest_hash, 'manifest_hash', source),
    arm: requireEnum(input.arm, ARMS, 'arm', source),
    rep: requireCount(input.rep, 'rep', source),
    criteria_passed: criteriaPassed,
    criteria_total: criteriaTotal,
    tokens_fresh: optionalCount(input.tokens_fresh, 'tokens_fresh', source),
    tokens_cache_read: optionalCount(input.tokens_cache_read, 'tokens_cache_read', source),
    tokens_cache_write: optionalCount(input.tokens_cache_write, 'tokens_cache_write', source),
    wall_ms: requireNonNegativeNumber(input.wall_ms, 'wall_ms', source),
    // Same model on a different harness moves outcomes ~8pp, and rows missing
    // any of these three are dropped rather than imputed — so they are required
    // at write time, where the value is still knowable. A harness with no
    // effort dial writes "none" explicitly.
    model: requireString(input.model, 'model', source),
    harness: requireString(input.harness, 'harness', source),
    effort: requireString(input.effort, 'effort', source),
    // A flag, not a measurement: false is the honest default, and true must
    // travel with the row so every downstream report can flag the bias.
    screening_override: input.screening_override === true,
    // Diagnostic only. 99.2% invocation against 66.2% resolution-given-invoked
    // says discovery is not the bottleneck; nothing may be scored on these.
    invoked: optionalBoolean(input.invoked, 'invoked', source),
    skill_read: optionalBoolean(input.skill_read, 'skill_read', source),
    // Logged propensity keeps an adaptively-allocated period analysable by IPW.
    propensity: input.propensity == null
      ? null
      : requireNonNegativeNumber(input.propensity, 'propensity', source),
    prereg_hash: optionalString(input.prereg_hash, 'prereg_hash', source),
    seed: input.seed == null
      ? null
      : (typeof input.seed === 'number'
        ? requireCount(input.seed, 'seed', source)
        : requireString(input.seed, 'seed', source)),
  };
  if (row.propensity != null && row.propensity > 1) {
    fail(source, `"propensity" must be between 0 and 1; received ${row.propensity}`);
  }
  return Object.freeze(row);
}

/** Recompute the graded endpoint. Null when the denominator cannot support it. */
export function gradedFraction(row) {
  const total = row?.criteria_total;
  const passed = row?.criteria_passed;
  if (!Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(passed)) return null;
  return passed / total;
}

/** Cache classes this row did not report. Empty array means fully measured. */
export function missingTokenClasses(row) {
  return CACHE_CLASSES.filter((cls) => row?.[`tokens_${cls}`] == null);
}

/**
 * Total trajectory tokens, or null if any cache class went unreported. Summing
 * a null as zero would understate overhead and manufacture a favourable rho —
 * the exact substitution this tool exists to detect.
 */
export function totalTokens(row) {
  if (missingTokenClasses(row).length > 0) return null;
  return CACHE_CLASSES.reduce((sum, cls) => sum + row[`tokens_${cls}`], 0);
}

/**
 * True when the row's rubric has a single criterion, i.e. the graded endpoint
 * has degenerated to the binary one. Reports should count these: the variance
 * penalty applies whether or not the field names admit it.
 */
export function isBinaryEndpoint(row) {
  return row?.criteria_total === 1;
}
