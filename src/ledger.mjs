// Append-only JSONL measurement ledger: one row per (skill, task, class, arm, rep).
//
//   import { openLedger, readLedger, summarizeCells, nextRep } from './ledger.mjs';
//
//   const ledger = await openLedger({
//     path: 'runs/ledger.jsonl',
//     manifest,                                   // from schema.normalizeManifest
//     defaults: { skill_id: 'my-skill', skill_provenance: 'expert-curated',
//                 model: 'claude-opus-5', harness: 'claude-code', effort: 'high' },
//   });                                           // throws if the suite postdates the skill
//   await ledger.append({ task_id: 't-01', arm: 'treatment', rep: 0,
//                         criteria_passed: 4, criteria_total: 6,
//                         tokens_fresh: 18_400, tokens_cache_read: 121_000,
//                         tokens_cache_write: 9_100, wall_ms: 41_233 });
//   await ledger.close();
//
//   const { rows, corrupt } = await readLedger('runs/ledger.jsonl');
//   const cells = summarizeCells(rows);
//
// Every stored figure is a raw numerator or denominator. This module never
// writes a ratio and never fills a gap: an unreported token class stays null all
// the way through summarizeCells, which names it in `tokens_missing` rather than
// summing it as zero.

import { mkdir, open, stat } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';
import {
  CACHE_CLASSES,
  SCHEMA_VERSION,
  assertAntiScreening,
  gradedFraction,
  normalizeRow,
} from './schema.mjs';

const NEWLINE = 0x0a;

function requireManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || typeof manifest.hash !== 'string') {
    throw new Error(
      'A normalized manifest is required (see schema.normalizeManifest). A row without a frozen '
      + 'task-suite hash is uninterpretable, and the anti-screening interlock has nothing to check.',
    );
  }
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    throw new Error(`Manifest "${manifest.id}" contains no tasks`);
  }
  return manifest;
}

function requirePath(path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('A ledger path is required');
  }
  return path;
}

// Read only the final byte. A campaign ledger grows for days; slurping it on
// every open to answer one question about its last character does not scale.
async function endsWithNewline(path) {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw new Error(`Could not open ledger ${path}: ${error.message}`, { cause: error });
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return true;
    const buffer = Buffer.alloc(1);
    await handle.read(buffer, 0, 1, size - 1);
    return buffer[0] === NEWLINE;
  } finally {
    await handle.close();
  }
}

/**
 * Open a ledger for appending.
 *
 * The anti-screening interlock runs here, before a single trial is spent, and
 * again per skill on append — measuring 48 trials and then discovering the suite
 * was screened wastes real money.
 *
 * @param {object} options
 * @param {string} options.path            JSONL file; created with its parent directory
 * @param {object} options.manifest        frozen suite from schema.normalizeManifest
 * @param {object} [options.defaults]      row fields constant for this run (skill_*, model, harness, effort, …)
 * @param {boolean} [options.override]     record knowingly-screened measurements (--i-know-this-is-biased)
 * @param {() => string} [options.now]     injectable clock returning an ISO instant
 * @param {boolean} [options.fsync]        fsync each row (default true)
 * @returns {Promise<object>} handle with append/appendAll/close, `written`, `manifestHash`, `screening`
 */
export async function openLedger({
  path,
  manifest,
  defaults = {},
  override = false,
  now = () => new Date().toISOString(),
  fsync = true,
} = {}) {
  requirePath(path);
  requireManifest(manifest);
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
    throw new Error('Ledger defaults must be an object of row fields');
  }

  const tasksById = new Map(manifest.tasks.map((task) => [task.id, task]));
  const screening = new Map();

  function checkSkill(skillId) {
    if (screening.has(skillId)) return screening.get(skillId);
    const check = assertAntiScreening({ manifest, skillId, override });
    screening.set(skillId, check);
    return check;
  }

  const openingCheck = typeof defaults.skill_id === 'string' && defaults.skill_id.length > 0
    ? checkSkill(defaults.skill_id)
    : null;

  await mkdir(dirname(resolvePath(path)), { recursive: true });
  // A torn tail is never truncated away. Truncation would race a concurrent
  // writer and delete a row it is mid-write on; instead the next append is
  // prefixed with a newline, which terminates the torn line so readLedger can
  // report it as corrupt rather than silently fusing it to a valid row. If the
  // other writer's record did land in the meantime the prefix costs one blank
  // line, which the reader skips.
  let pendingNewline = !(await endsWithNewline(path));

  let handle;
  try {
    handle = await open(path, 'a');
  } catch (error) {
    throw new Error(`Could not open ledger ${path} for appending: ${error.message}`, { cause: error });
  }

  let writeQueue = Promise.resolve();
  let written = 0;
  let closed = false;

  function prepare(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error(`Ledger row must be an object; received ${input === null ? 'null' : typeof input}`);
    }
    const merged = { ...defaults, ...input };
    const where = `ledger row (task ${JSON.stringify(merged.task_id ?? null)}, `
      + `arm ${JSON.stringify(merged.arm ?? null)}, rep ${JSON.stringify(merged.rep ?? null)})`;

    const task = tasksById.get(merged.task_id);
    if (!task) {
      throw new Error(
        `${where}: task ${JSON.stringify(merged.task_id ?? null)} is not in frozen suite "${manifest.id}". `
        + 'A task added after the freeze is outside the hash and cannot be measured against it.',
      );
    }
    // The suite owns class and verifier class. Accepting a row that contradicts
    // the manifest would split one task across two moderator cells.
    for (const [field, expected] of [['task_class', task.class], ['verifier_class', task.verifier_class]]) {
      if (merged[field] != null && merged[field] !== expected) {
        throw new Error(
          `${where}: ${field} ${JSON.stringify(merged[field])} contradicts frozen suite value `
          + `${JSON.stringify(expected)} for task "${task.id}"`,
        );
      }
    }
    if (task.criteria_total != null
      && merged.criteria_total != null
      && merged.criteria_total !== task.criteria_total) {
      throw new Error(
        `${where}: criteria_total ${merged.criteria_total} contradicts the ${task.criteria_total} `
        + `criteria frozen for task "${task.id}" — the rubric changed mid-campaign, so these rows `
        + 'are not comparable',
      );
    }
    if (merged.manifest_hash != null && merged.manifest_hash !== manifest.hash) {
      throw new Error(
        `${where}: manifest_hash ${JSON.stringify(merged.manifest_hash)} is not this suite's `
        + `hash "${manifest.hash}"`,
      );
    }

    // A missing skill id is reported by normalizeRow, which names the field;
    // running the interlock first would blame it for a plain validation fault.
    const check = typeof merged.skill_id === 'string' && merged.skill_id.length > 0
      ? checkSkill(merged.skill_id)
      : null;
    return normalizeRow({
      ...merged,
      schema: merged.schema ?? SCHEMA_VERSION,
      recorded_at: merged.recorded_at ?? now(),
      task_class: task.class,
      verifier_class: task.verifier_class,
      manifest_hash: manifest.hash,
      screening_override: merged.screening_override === true || check?.override === true,
    }, { source: where });
  }

  // One write() per row, whole line at once: O_APPEND makes that atomic against
  // other appenders, whereas a split write could interleave two half-rows.
  function enqueue(row) {
    const operation = writeQueue.then(async () => {
      const line = `${pendingNewline ? '\n' : ''}${JSON.stringify(row)}\n`;
      pendingNewline = false;
      const payload = Buffer.from(line, 'utf8');
      const { bytesWritten } = await handle.write(payload);
      if (bytesWritten !== payload.byteLength) {
        throw new Error(
          `Short write to ledger ${path}: ${bytesWritten} of ${payload.byteLength} bytes. `
          + 'The ledger may now contain a partial row.',
        );
      }
      // A campaign row costs minutes of agent time and real money; losing
      // completed trials to a crash is more expensive than the fsync.
      if (fsync) await handle.sync();
      written += 1;
      return row;
    });
    writeQueue = operation.catch(() => {});
    return operation;
  }

  return {
    path,
    manifest,
    manifestHash: manifest.hash,
    screening: openingCheck,
    get written() {
      return written;
    },
    /** Validate, stamp and durably append one row. Resolves with the frozen row. */
    async append(row) {
      if (closed) throw new Error(`Ledger ${path} is closed`);
      return enqueue(prepare(row));
    },
    /** Append rows in order; the first invalid row throws before it is written. */
    async appendAll(rows) {
      if (!Array.isArray(rows)) throw new Error('appendAll expects an array of rows');
      const prepared = rows.map((row) => prepare(row));
      const results = [];
      for (const row of prepared) results.push(await enqueue(row));
      return results;
    },
    async close() {
      if (closed) return;
      closed = true;
      await writeQueue;
      await handle.close();
    },
  };
}

/** One-shot convenience: open, append, close. */
export async function appendRows(path, rows, options = {}) {
  const ledger = await openLedger({ ...options, path });
  try {
    return await ledger.appendAll(rows);
  } finally {
    await ledger.close();
  }
}

/**
 * Read a ledger.
 *
 * Bad lines are never dropped in silence: each lands in `corrupt` with its line
 * number and reason, and callers are expected to surface the count. Pass
 * `strict: true` to throw on the first one instead.
 *
 * @returns {Promise<{path: string, exists: boolean, rows: object[],
 *                    corrupt: object[], foreign: object[]}>}
 */
export async function readLedger(path, { strict = false, manifestHash = null } = {}) {
  requirePath(path);
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // A missing ledger is an empty ledger — this is the resume path, not a fault.
      return { path, exists: false, rows: [], corrupt: [], foreign: [] };
    }
    throw new Error(`Could not open ledger ${path}: ${error.message}`, { cause: error });
  }

  let text;
  try {
    text = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }

  const rows = [];
  const corrupt = [];
  const foreign = [];
  const lines = text.split('\n');
  const endsClean = text.length === 0 || text.endsWith('\n');
  if (endsClean) lines.pop();

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const raw = lines[index].replace(/\r$/, '');
    if (raw.trim() === '') continue;
    const torn = !endsClean && index === lines.length - 1;
    const record = { line: lineNumber, raw, reason: null };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      record.reason = torn
        ? `torn write (no trailing newline): ${error.message}`
        : `invalid JSON: ${error.message}`;
    }
    if (record.reason == null) {
      try {
        rows.push(normalizeRow(parsed, { source: `${path} line ${lineNumber}` }));
      } catch (error) {
        record.reason = error.message;
      }
    }
    if (record.reason != null) {
      if (strict) throw new Error(`Ledger ${path} line ${lineNumber}: ${record.reason}`);
      corrupt.push(record);
      continue;
    }
    if (manifestHash != null && rows.at(-1).manifest_hash !== manifestHash) {
      // Rows from another frozen suite are valid data about a different
      // question. Pooling them would mix corpora; dropping them without a word
      // would hide that the file is mixed.
      foreign.push(rows.pop());
    }
  }

  return { path, exists: true, rows, corrupt, foreign };
}

/** The unit of analysis: (skill, task, class, arm). JSON keeps ids unambiguous. */
export function cellKey(row) {
  return JSON.stringify([
    row?.skill_id ?? null,
    row?.task_id ?? null,
    row?.task_class ?? null,
    row?.arm ?? null,
  ]);
}

/** The unit of work: a cell plus its repetition index. */
export function rowKey(row) {
  return JSON.stringify([
    row?.skill_id ?? null,
    row?.task_id ?? null,
    row?.task_class ?? null,
    row?.arm ?? null,
    row?.rep ?? null,
  ]);
}

export function groupByCell(rows) {
  const cells = new Map();
  for (const row of rows ?? []) {
    const key = cellKey(row);
    const bucket = cells.get(key);
    if (bucket) bucket.push(row);
    else cells.set(key, [row]);
  }
  return cells;
}

/**
 * Next repetition index for a cell, for resuming an interrupted campaign.
 * Uses max(rep)+1 rather than a count, so a gap left by a discarded trial is
 * never silently refilled with a different trial's identity.
 */
export function nextRep(rows, cell) {
  const key = cellKey(cell);
  let highest = -1;
  for (const row of rows ?? []) {
    if (cellKey(row) !== key) continue;
    if (row.rep > highest) highest = row.rep;
  }
  return highest + 1;
}

function emptyTokenSums() {
  const sums = {};
  for (const cls of CACHE_CLASSES) sums[cls] = 0;
  return sums;
}

/**
 * Per-cell raw sufficient statistics. Everything returned is either a raw sum or
 * recomputed here from raw sums — nothing is read back from a stored ratio.
 *
 * Duplicate (cell, rep) rows are a real outcome of crash-and-resume. The default
 * is to throw, because double-counting a repetition biases every downstream
 * estimate; `onDuplicate: 'first'` keeps the earliest-recorded row instead.
 *
 * @param {object[]} rows
 * @param {{onDuplicate?: 'error'|'first'|'keep'}} [options]
 */
export function summarizeCells(rows, { onDuplicate = 'error' } = {}) {
  if (!['error', 'first', 'keep'].includes(onDuplicate)) {
    throw new Error(`onDuplicate must be "error", "first" or "keep"; received ${JSON.stringify(onDuplicate)}`);
  }
  const seen = new Map();
  const kept = [];
  for (const row of rows ?? []) {
    const key = rowKey(row);
    const first = seen.get(key);
    if (first) {
      if (onDuplicate === 'error') {
        throw new Error(
          `Duplicate observation for ${key} (recorded ${first.recorded_at} and ${row.recorded_at}). `
          + 'Counting a repetition twice biases every estimate downstream; pass '
          + '{ onDuplicate: "first" } to keep the earliest, or "keep" to sum both deliberately.',
        );
      }
      if (onDuplicate === 'first') continue;
    } else {
      seen.set(key, row);
    }
    kept.push(row);
  }

  const cells = new Map();
  for (const row of kept) {
    const key = cellKey(row);
    let cell = cells.get(key);
    if (!cell) {
      cell = {
        key,
        skill_id: row.skill_id,
        skill_shas: [],
        task_id: row.task_id,
        task_class: row.task_class,
        verifier_class: row.verifier_class,
        arm: row.arm,
        reps: 0,
        criteria_passed: 0,
        criteria_total: 0,
        graded_fraction: null,
        // Federation exports these and nothing else: sufficient statistics carry
        // no task content across a machine boundary.
        sum_y: 0,
        sum_y2: 0,
        tokens: emptyTokenSums(),
        tokens_total: null,
        tokens_missing: [],
        wall_ms: 0,
        binary_endpoint_reps: 0,
        screening_override_reps: 0,
        models: [],
        harnesses: [],
        efforts: [],
      };
      cells.set(key, cell);
    }
    cell.reps += 1;
    cell.criteria_passed += row.criteria_passed;
    cell.criteria_total += row.criteria_total;
    const y = gradedFraction(row);
    if (y != null) {
      cell.sum_y += y;
      cell.sum_y2 += y * y;
    }
    for (const cls of CACHE_CLASSES) {
      const value = row[`tokens_${cls}`];
      // One unreported repetition poisons the class total for the whole cell.
      // Marking it null is the honest outcome; adding zero would understate the
      // overhead this tool exists to price.
      if (value == null) cell.tokens[cls] = null;
      else if (cell.tokens[cls] != null) cell.tokens[cls] += value;
    }
    cell.wall_ms += row.wall_ms;
    if (row.criteria_total === 1) cell.binary_endpoint_reps += 1;
    if (row.screening_override) cell.screening_override_reps += 1;
    // A cell mixing models, harnesses, efforts or skill revisions must never be
    // pooled — benefit is inverted-U in capability and a flipped sign makes the
    // verdict model-specific. Surfaced, not merged away.
    pushDistinct(cell.models, row.model);
    pushDistinct(cell.harnesses, row.harness);
    pushDistinct(cell.efforts, row.effort);
    pushDistinct(cell.skill_shas, row.skill_sha);
  }

  return [...cells.values()].map((cell) => {
    cell.graded_fraction = cell.criteria_total > 0 ? cell.criteria_passed / cell.criteria_total : null;
    cell.tokens_missing = CACHE_CLASSES.filter((cls) => cell.tokens[cls] == null);
    cell.tokens_total = cell.tokens_missing.length > 0
      ? null
      : CACHE_CLASSES.reduce((sum, cls) => sum + cell.tokens[cls], 0);
    return cell;
  });
}

function pushDistinct(list, value) {
  if (value == null) return;
  if (!list.includes(value)) list.push(value);
}
