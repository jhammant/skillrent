#!/usr/bin/env node

// `skillrent` — does this skill pay its rent?
//
// This build ships the half of the SPEC that costs ZERO runs, plus a reader for
// whatever measurement evidence already exists:
//
//   audit      static signals, provenance, pinned-specifics diff   0 runs
//   economics  the impossibility test — can ANY gain repay it?     0 runs
//   verdict    audit + economics + any ledger evidence             0 runs
//   power      what effect size could this design even express?    0 runs
//
// The measurement campaign (`probe`, `measure`, `adjudicate`), the hook
// installer (`watch`) and federation are deliberately ABSENT rather than
// stubbed. A command that pretends to measure is worse than a missing one: the
// entire point of this tool is to stop a static signal being read as a measured
// result, and a stub that prints a plausible number would be the first thing it
// should have caught.
//
// Two rules every output here obeys:
//   1. `verdict` always states what it does not know, and never implies a
//      measured result from static signals.
//   2. `power` runs before any measurement and states the minimum detectable
//      effect plainly — the defence against reporting a quantization artifact
//      ("39 of 49 skills yield zero") as a finding.

import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { SEVERITY, SIZE_IS_NOT_COST, auditSkill } from './audit.mjs';
import {
  NON_INFERIORITY_GUARD,
  SCOPE_LIMIT,
  VERDICTS,
  costVerdict,
  measuredProportion,
  overheadFromTotals,
} from './economics.mjs';
import { readLedger, summarizeCells } from './ledger.mjs';
import { isBinaryEndpoint, totalTokens } from './schema.mjs';
import { BELOW_RESOLUTION, minimumDetectableEffect, requiredRuns } from './stats.mjs';

const VALUE_OPTIONS = new Set([
  'repo',
  'skills',
  'set-size',
  'min-severity',
  'ledger',
  'p0',
  'p0-runs',
  'rho',
  'rho-lo',
  'rho-hi',
  'tasks',
  'reps',
  'sigma-run',
  'target-delta',
  'alpha',
  'power',
  'psi',
  'psi-pairs',
  'psi-discordant',
]);
const BOOLEAN_OPTIONS = new Set(['all', 'json', 'help', 'version']);

// Commands this build actually implements. The SPEC and `audit.mjs` both quote
// remedies from the full tool (`skillrent probe --n 5`), and printing one of
// those verbatim would tell a user to run something that does not exist.
const IMPLEMENTED_COMMANDS = new Set(['audit', 'economics', 'verdict', 'power']);

const SEVERITY_ORDER = ['info', 'low', 'medium', 'high', 'critical'];

function helpText(version) {
  return `skillrent ${version} — does this skill pay its rent?

Usage:
  skillrent audit [<skill|path> | --all] [--repo <path>] [--set-size <n>]
      [--skills <dir>] [--min-severity <info|low|medium|high|critical>] [--json]
  skillrent economics <skill> --p0 <k/n> --rho <fraction>
      [--p0-runs <n>] [--rho-lo <f> --rho-hi <f>] [--json]
  skillrent verdict [<skill|path> | --all] [--ledger <path>] [--repo <path>]
      [--p0 <k/n>] [--rho <fraction>] [--skills <dir>] [--json]
  skillrent power --tasks <n> --reps <n> [--sigma-run <s>] [--target-delta <d>]
      [--p0 <rate>] [--alpha <a>] [--power <p>]
      [--psi <r> | --psi-discordant <k> --psi-pairs <n>] [--json]
  skillrent --version

Arguments:
  --p0 <k/n>        baseline pass rate as successes/runs, e.g. 18/20. A bare
                    rate is refused for audit/economics/verdict: a point
                    estimate with no denominator has no interval, and a verdict
                    built on one converts sampling noise into a confident call.
                    \`power\` accepts a bare rate — there it is a planning
                    assumption, not a measurement.
  --rho <fraction>  trajectory-token overhead as a FRACTION: +450.8% is 4.508,
                    -34.8% is -0.348. A trailing % is honoured (450.8%).
  --tasks/--reps    design size for \`power\`: tasks in the suite, repetitions
                    per arm per task.
  --sigma-run <s>   measured run-to-run standard deviation. Never defaulted —
                    an assumed sigma produces a resolution claim with nothing
                    behind it.

Skill lookup order for a bare name: --skills, $SKILLRENT_SKILLS (colon-
separated), ./.claude/skills, ./skills, ~/.claude/skills. A path with a
separator is used as given.

Not in this build (deliberately, not stubbed): probe, measure, adjudicate,
calibrate, watch, prune, federate. Those spend runs; everything above spends
none.
`;
}

function optionName(name) {
  return name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

export function parseArgs(argv) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '-h') {
      options.help = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      positionals.push(argument);
      continue;
    }
    const equal = argument.indexOf('=');
    const rawName = argument.slice(2, equal < 0 ? undefined : equal);
    if (BOOLEAN_OPTIONS.has(rawName)) {
      if (equal >= 0) throw new Error(`Option --${rawName} does not take a value`);
      options[optionName(rawName)] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(rawName)) throw new Error(`Unknown option --${rawName}`);
    const value = equal >= 0 ? argument.slice(equal + 1) : argv[++index];
    if (value == null || value === '') throw new Error(`Option --${rawName} requires a value`);
    options[optionName(rawName)] = value;
  }
  return { options, positionals };
}

// The version lives in package.json and is read from there rather than copied
// into a constant. A hardcoded string drifts from the published one the first
// time a release is cut in a hurry, and then bug reports arrive filed against a
// build that never existed.
async function readVersion() {
  const url = new URL('../package.json', import.meta.url);
  try {
    return JSON.parse(await readFile(url, 'utf8')).version;
  } catch (error) {
    throw new Error(`Could not read the version from ${url.pathname}: ${error.message}`, { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function out(text) {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const pp = (value) => (value == null ? 'n/a' : `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}pp`);
const pct = (value) => (value == null ? 'n/a' : `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}%`);
const rateOf = (value) => (value == null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const count = (value) => (value == null ? 'n/a' : Number(value).toLocaleString('en-US'));

function heading(title) {
  return `\n${title}\n${'-'.repeat(title.length)}`;
}

// `firstIndent` exists so a bullet hangs: the marker sits on the first line and
// the continuation lines align under the text, not under the marker. Without it
// a wrapped bullet reads as two separate items.
function wrap(text, width = 78, indent = '  ', firstIndent = indent) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const prefix = lines.length === 0 ? firstIndent : indent;
    if (line === '') line = word;
    else if (`${line} ${word}`.length + prefix.length <= width) line += ` ${word}`;
    else {
      lines.push(prefix + line);
      line = word;
    }
  }
  if (line !== '') lines.push((lines.length === 0 ? firstIndent : indent) + line);
  return lines.join('\n');
}

// `audit.mjs` quotes remedies from the full SPEC tool ("skillrent probe --n 5").
// Annotate every one this build cannot run, so nobody is sent to execute a
// command that does not exist and concludes the install is broken.
function noteCommand(text) {
  const body = String(text ?? '');
  const missing = [...new Set(
    [...body.matchAll(/\bskillrent\s+([a-z][a-z-]*)/g)]
      .map((match) => match[1])
      .filter((name) => !IMPLEMENTED_COMMANDS.has(name)),
  )];
  if (missing.length === 0) return body;
  return `${body}   [${missing.map((name) => `\`${name}\``).join(', ')} not in this build]`;
}

// ---------------------------------------------------------------------------
// Argument parsing for the quantities that must not be invented
// ---------------------------------------------------------------------------

function finiteNumber(raw, flag) {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${flag} must be a finite number; received "${raw}"`);
  return value;
}

/**
 * p₀ for a verdict, as successes/runs.
 *
 * `economics.costVerdict` refuses a bare rate on purpose: a point estimate with
 * no denominator has no interval, and condemning a skill on one would drop it
 * for sampling noise — the mirror image of the benchmark error this tool
 * exists to stop. So the CLI refuses it too, and says exactly how to fix it.
 */
function parseMeasuredP0(raw, runsRaw, flag = '--p0') {
  const text = String(raw).trim();
  const slash = text.indexOf('/');
  if (slash >= 0) {
    const successes = Number(text.slice(0, slash));
    const runs = Number(text.slice(slash + 1));
    if (!Number.isInteger(successes) || !Number.isInteger(runs) || successes < 0 || runs <= 0) {
      throw new Error(`${flag} "${raw}" must be whole successes over whole runs, e.g. 18/20`);
    }
    if (successes > runs) throw new Error(`${flag} "${raw}": successes cannot exceed runs`);
    return measuredProportion({ successes, runs });
  }
  const value = finiteNumber(text.replace(/%$/, ''), flag);
  const proportion = text.endsWith('%') ? value / 100 : value;
  if (runsRaw == null) {
    throw new Error(
      `${flag} "${raw}" is a bare rate with no denominator. Supply it as successes/runs `
      + `(e.g. ${flag} 18/20) or add --p0-runs <n>. A rate with no denominator has no confidence `
      + 'interval, and a verdict built on one turns sampling noise into a confident call — which is '
      + 'the exact failure this tool exists to detect.',
    );
  }
  const runs = Number(runsRaw);
  if (!Number.isInteger(runs) || runs <= 0) throw new Error(`--p0-runs must be a positive whole number; received "${runsRaw}"`);
  const successes = proportion * runs;
  // Rounding here would invent a success (or destroy one) and then hand the
  // result to Wilson as if it had been observed.
  if (Math.abs(successes - Math.round(successes)) > 1e-9) {
    throw new Error(
      `${flag} ${proportion} over ${runs} runs implies ${successes.toFixed(4)} successes, which is not a whole `
      + `run. Supply the raw counts instead, e.g. ${flag} ${Math.round(successes)}/${runs}.`,
    );
  }
  return measuredProportion({ successes: Math.round(successes), runs });
}

/** p₀ as a planning assumption (`power` only) — no denominator required. */
function parsePlanningP0(raw, flag = '--p0') {
  const text = String(raw).trim();
  const slash = text.indexOf('/');
  if (slash >= 0) {
    const successes = Number(text.slice(0, slash));
    const runs = Number(text.slice(slash + 1));
    if (!Number.isInteger(successes) || !Number.isInteger(runs) || runs <= 0 || successes < 0 || successes > runs) {
      throw new Error(`${flag} "${raw}" must be whole successes over whole runs, e.g. 18/20`);
    }
    return { value: successes / runs, basis: `${successes}/${runs} observed` };
  }
  const value = finiteNumber(text.replace(/%$/, ''), flag);
  const proportion = text.endsWith('%') ? value / 100 : value;
  if (proportion < 0 || proportion > 1) {
    throw new Error(`${flag} must be a proportion in [0,1] (or a percentage with a % suffix); received "${raw}"`);
  }
  return { value: proportion, basis: 'planning assumption, not a measurement' };
}

function parseRho(raw, flag = '--rho') {
  const text = String(raw).trim();
  if (text.endsWith('%')) return finiteNumber(text.slice(0, -1), flag) / 100;
  const value = finiteNumber(text, flag);
  // The largest overhead in the source data is +450.8% = 4.508. A bare 450.8
  // means +45,080%, which condemns every skill it touches — almost certainly a
  // percentage typed as a fraction, so refuse rather than silently agree.
  if (Math.abs(value) >= 100) {
    throw new Error(
      `${flag} "${raw}" is a fraction, so this is ${(value * 100).toFixed(0)}% overhead. `
      + `If you meant a percentage, write it with the suffix: ${flag} ${value}%.`,
    );
  }
  return value;
}

function parseRhoArgument(options) {
  if (options.rho == null && options.rhoLo == null && options.rhoHi == null) return null;
  const point = options.rho == null ? null : parseRho(options.rho);
  const lo = options.rhoLo == null ? null : parseRho(options.rhoLo, '--rho-lo');
  const hi = options.rhoHi == null ? null : parseRho(options.rhoHi, '--rho-hi');
  if (lo == null && hi == null) return point;
  if (lo == null || hi == null) throw new Error('--rho-lo and --rho-hi must be supplied together');
  if (point == null) throw new Error('--rho-lo/--rho-hi need a point estimate: also pass --rho');
  return { point, lo, hi };
}

// ---------------------------------------------------------------------------
// Skill discovery
// ---------------------------------------------------------------------------

function searchRoots(options) {
  const roots = [];
  if (options.skills) roots.push(resolvePath(options.skills));
  for (const entry of (process.env.SKILLRENT_SKILLS ?? '').split(':')) {
    if (entry.trim() !== '') roots.push(resolvePath(entry.trim()));
  }
  roots.push(resolvePath('.claude/skills'), resolvePath('skills'), join(homedir(), '.claude', 'skills'));
  return [...new Set(roots)];
}

async function isSkillDirectory(path) {
  for (const name of ['SKILL.md', 'skill.md']) {
    try {
      if ((await stat(join(path, name))).isFile()) return true;
    } catch { /* try the other spelling */ }
  }
  return false;
}

async function resolveSkill(nameOrPath, options) {
  if (nameOrPath.includes('/') || nameOrPath.includes('\\') || isAbsolute(nameOrPath)) {
    return resolvePath(nameOrPath);
  }
  const roots = searchRoots(options);
  for (const root of roots) {
    const candidate = join(root, nameOrPath);
    if (await isSkillDirectory(candidate)) return candidate;
  }
  throw new Error(
    `No skill named "${nameOrPath}" under ${roots.join(', ')}. `
    + 'Pass a path instead, or point --skills at the directory that holds it.',
  );
}

/**
 * Every skill directory across the search roots.
 *
 * Deduplicated by REAL path: a personal `~/.claude/skills` is mostly symlinks
 * into working repos, and counting the same skill twice would both double the
 * findings and inflate the set size that `assessSizeAndFocus` bands against.
 */
async function discoverSkills(options) {
  const found = new Map();
  for (const root of searchRoots(options)) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue; // a search root that does not exist is not an error
    }
    for (const entry of entries) {
      const path = join(root, entry.name);
      let info;
      try {
        info = await stat(path); // stat, not lstat: symlinked skills are real skills
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;
      if (!await isSkillDirectory(path)) continue;
      let key = path;
      try {
        key = await realpath(path);
      } catch { /* unresolvable link: fall back to the literal path */ }
      if (!found.has(key)) found.set(key, path);
    }
  }
  return [...found.values()].sort();
}

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------

function severityCounts(findings) {
  const counts = {};
  for (const level of SEVERITY_ORDER) counts[level] = 0;
  for (const item of findings) counts[item.severity] += 1;
  return counts;
}

function printAudit(report, { minSeverity }) {
  const floor = SEVERITY[minSeverity] ?? SEVERITY.info;
  const shown = report.findings.filter((item) => item.rank >= floor);
  const counts = severityCounts(report.findings);

  out(`\nskillrent audit — ${report.skill.name}   (tier ${report.tier}, ${report.runs} runs)`);
  out(`  ${report.skill.entryPath}`);
  out(`  ${report.skill.moduleCount} instruction file(s), ${count(report.skill.bytes)} bytes, bundle ${report.skill.bundleSha.slice(0, 12)}`);
  out(wrap(report.skill.bytesNote, 78, '    '));
  out(`  repo: ${report.repo.root ?? 'none supplied'}${report.repo.root ? ` (${count(report.repo.indexed)} files indexed)` : ''}`);
  if (report.repo.root == null) out(wrap(report.repo.note, 78, '    '));

  out(heading(`FINDINGS   ${SEVERITY_ORDER.slice().reverse().map((level) => `${level} ${counts[level]}`).join('  ')}`));
  if (shown.length === 0) out(`  (nothing at or above ${minSeverity})`);
  for (const item of shown) {
    out(`\n  [${item.severity}] ${item.id}`);
    out(wrap(item.summary, 78, '    '));
    out(wrap(`why: ${item.reason}`, 78, '      '));
    for (const piece of item.evidence) {
      out(wrap(noteCommand(piece.detail) + (piece.source ? `   (${piece.source})` : ''), 78, '        ', '      - '));
    }
  }

  out(heading('NOT MEASURED BY THIS AUDIT'));
  for (const item of report.unmeasured) {
    out(`  ${item.quantity}: null`);
    out(wrap(item.why, 78, '      '));
    out(`      how: ${noteCommand(item.howToMeasure)}`);
  }
  out(`\n  ${report.scoreNote.replace(/\s+/g, ' ')}`);
}

function staleCount(report) {
  const specifics = report.signals?.pinnedSpecifics?.specifics ?? [];
  return specifics.filter((specific) => specific.status === 'contradicted').length;
}

// A sweep prints a table, not fifteen full reports. Printing the whole thing
// per skill buries the two findings that matter under thirteen copies of the
// same boilerplate, and a report nobody reads is a report that failed.
function printAuditSweep(reports, { minSeverity }) {
  const floor = SEVERITY[minSeverity];
  const ok = reports.filter((report) => !report.failed);
  out(`\nskillrent audit — ${reports.length} skill(s), 0 runs`);
  out(wrap(SIZE_IS_NOT_COST, 78, '  '));

  const width = Math.max(12, ...ok.map((report) => report.skill.name.length));
  out(heading('SUMMARY'));
  out(`  ${'SKILL'.padEnd(width)}  CRIT  HIGH   MED   LOW  INFO  STALE  SHAPE               PROVENANCE`);
  for (const report of ok) {
    const counts = severityCounts(report.findings);
    const stale = (report.repo.root == null ? '?' : String(staleCount(report))).padStart(5);
    out(`  ${report.skill.name.padEnd(width)}  ${
      [counts.critical, counts.high, counts.medium, counts.low, counts.info]
        .map((value) => String(value).padStart(4)).join('  ')
    }  ${stale}  ${report.signals.shape.shape.padEnd(18)}  ${report.signals.provenance.tier} (${report.signals.provenance.confidence})`);
  }
  for (const report of reports.filter((entry) => entry.failed)) {
    out(`  ${report.path}: FAILED — ${report.error}`);
  }
  if (ok.some((report) => report.repo.root == null)) {
    out(wrap('STALE is "?" for every skill: no --repo was supplied, so pinned specifics are unchecked, '
      + 'which is not the same as clean.', 78, '  '));
  }

  const listed = ok.flatMap((report) => report.findings
    .filter((item) => item.rank >= floor)
    .map((item) => ({ skill: report.skill.name, item })));
  out(heading(`FINDINGS AT OR ABOVE ${minSeverity.toUpperCase()}`));
  if (listed.length === 0) out('  (none)');
  for (const { skill, item } of listed) {
    out(`\n  ${skill}  [${item.severity}] ${item.id}`);
    out(wrap(item.summary, 78, '    '));
    for (const piece of item.evidence.slice(0, 4)) {
      out(wrap(noteCommand(piece.detail) + (piece.source ? `   (${piece.source})` : ''), 78, '        ', '      - '));
    }
  }
  out(`\n  Run \`skillrent audit <skill>\` for the full evidence on one skill.`);
  out('  Cost was not measured: this sweep executed nothing.');
}

async function auditCommand(options, positionals) {
  const paths = await targetPaths(options, positionals, 'audit');
  // Set size is a measured moderator (1 skill +18.0pp, >=4 only +10.1pp) and it
  // is a property of the INSTALLED SET, so `--all` knows it for free. A single
  // audit only knows it if the caller says.
  const setSize = options.setSize != null
    ? Number(options.setSize)
    : (options.all ? paths.length : null);
  if (options.setSize != null && (!Number.isInteger(setSize) || setSize < 1)) {
    throw new Error(`--set-size must be a positive whole number; received "${options.setSize}"`);
  }
  const minSeverity = options.minSeverity ?? 'info';
  if (!SEVERITY_ORDER.includes(minSeverity)) {
    throw new Error(`--min-severity must be one of ${SEVERITY_ORDER.join(', ')}; received "${minSeverity}"`);
  }

  const reports = [];
  for (const path of paths) {
    try {
      reports.push(await auditSkill(path, {
        repoRoot: options.repo ? resolvePath(options.repo) : null,
        skillSetSize: setSize,
      }));
    } catch (error) {
      // One unreadable skill must not abandon an `--all` sweep, but it must not
      // vanish either: it becomes a reported failure, never a silent skip.
      reports.push({ failed: true, path, error: error.message });
    }
  }

  if (options.json) {
    writeJson(reports.length === 1 && !options.all ? reports[0] : reports);
    return 0;
  }
  if (options.all) {
    printAuditSweep(reports, { minSeverity });
    return 0;
  }
  for (const report of reports) {
    if (report.failed) {
      out(`\nskillrent audit — ${report.path}\n  FAILED: ${report.error}`);
      continue;
    }
    printAudit(report, { minSeverity });
  }
  return 0;
}

// ---------------------------------------------------------------------------
// economics
// ---------------------------------------------------------------------------

function printEconomics(name, call, p0) {
  const detail = call.detail;
  out(`\nskillrent economics — ${name}   (0 runs)`);

  out(heading('INPUTS'));
  out(`  p0    ${rateOf(detail.p0.point)}   ${p0.successes}/${p0.runs} observed, Wilson 95% [${rateOf(detail.p0.lo)}, ${rateOf(detail.p0.hi)}]`);
  out(`  rho   ${pct(detail.rho.point)}   ${detail.rho.intervalAssumed
    ? 'point estimate, no interval supplied'
    : `interval [${pct(detail.rho.lo)}, ${pct(detail.rho.hi)}]`}`);

  out(heading('ARITHMETIC   (Delta* = p0 * rho  vs  H = 1 - p0)'));
  out(`  break-even improvement    ${pp(detail.breakEvenDelta)}`);
  out(`  available headroom        ${pp(detail.headroom)}`);
  out(`  max survivable rho        ${detail.maxSurvivableRho == null ? 'undefined at p0 = 0' : pct(detail.maxSurvivableRho)}`);
  out(`  share of headroom needed  ${detail.requiredNormalizedGain == null
    ? 'undefined — headroom is zero'
    : `${(detail.requiredNormalizedGain * 100).toFixed(1)}% of everything available`}`);
  out(`  margin p0(1+rho)-1        ${detail.margin.point.toFixed(4)}   (>0 is impossible)`);
  out(`     best case for skill    ${detail.margin.bestCaseForSkill.toFixed(4)}`);
  out(`     worst case for skill   ${detail.margin.worstCaseForSkill.toFixed(4)}`);

  out(heading(`VERDICT   ${call.verdict}`));
  out(wrap(call.reason));
  out(`\n  runs needed: ${call.runsNeeded == null ? 'unknown from this data' : call.runsNeeded}`);
  if (call.runsNeeded == null && detail.runsNeededSource) out(wrap(detail.runsNeededSource, 78, '    '));

  if (detail.warnings.length > 0) {
    out(heading('WARNINGS'));
    for (const warning of detail.warnings) out(wrap(warning, 78, '    ', '  - '));
  }

  out(heading('WHAT THIS DOES NOT KNOW'));
  out(wrap('delta — whether the skill actually helps. This command never measured it and does not need to: '
    + 'the break-even test asks only whether ANY achievable delta could repay the tokens.'));
  out(wrap(`non-inferiority guard (mandatory before acting): ${NON_INFERIORITY_GUARD.reason} `
    + `Floor: delta >= ${pp(NON_INFERIORITY_GUARD.deltaFloor)}. Runs needed: unknown until psi is measured.`));
  out(`\n  Scope limit: ${SCOPE_LIMIT}.`);
}

async function economicsCommand(options, positionals) {
  if (positionals.length !== 1) {
    throw new Error('economics takes exactly one skill name. Usage: skillrent economics <skill> --p0 <k/n> --rho <fraction>');
  }
  if (options.p0 == null) throw new Error('economics requires --p0 <successes/runs> (e.g. --p0 18/20)');
  if (options.rho == null) throw new Error('economics requires --rho <fraction> (+450.8% is 4.508, or write 450.8%)');

  // The skill argument is a LABEL here, not a path: the arithmetic is pure, and
  // reasoning about a skill you have not installed is a legitimate use.
  const name = positionals[0];
  const p0 = parseMeasuredP0(options.p0, options.p0Runs);
  const rho = parseRhoArgument(options);
  const call = costVerdict({ skill: name, p0, rho });

  if (options.json) {
    writeJson({ tool: 'skillrent economics', runs: 0, skill: name, ...call });
    return 0;
  }
  printEconomics(name, call, p0);
  return 0;
}

// ---------------------------------------------------------------------------
// verdict — audit + economics + whatever the ledger already holds
// ---------------------------------------------------------------------------

const LEDGER_DEFAULT = '.skillrent/ledger.jsonl';

// Row fields that must be constant before rows may be pooled, with the reason
// pooling across them is wrong. Surfacing the mixture beats averaging it away.
const POOLING_KEYS = Object.freeze([
  ['model', 'benefit is inverted-U in capability and a flipped sign makes the verdict model-specific; tiers are never pooled'],
  ['harness', 'the same model on a different harness moves outcomes by ~8pp'],
  ['effort', 'effort level changes both cost and outcome'],
  ['skill_sha', 'verdicts fork on skill_sha — a revised skill is a different skill'],
  ['manifest_hash', 'rows from two frozen suites answer two different questions'],
]);

function poolingBlockers(rows) {
  const blockers = [];
  for (const [key, why] of POOLING_KEYS) {
    const values = [...new Set(rows.map((row) => row[key]).filter((value) => value != null))];
    if (values.length > 1) blockers.push({ field: key, values, why });
  }
  return blockers;
}

/**
 * Everything the ledger can say about one skill, and nothing it cannot.
 *
 * p₀ comes only from BINARY control rows. A graded score of 4/6 is the primary
 * effect-size endpoint but it is not a pass rate; averaging graded fractions
 * into a proportion and handing it to Wilson would manufacture a denominator
 * that was never run.
 */
function ledgerEvidence(all, skillId) {
  const rows = all.filter((row) => row.skill_id === skillId);
  const evidence = {
    rows: rows.length,
    arms: [...new Set(rows.map((row) => row.arm))].sort(),
    tasks: [...new Set(rows.map((row) => row.task_id))].length,
    blockers: poolingBlockers(rows),
    problem: null,
    p0: null,
    p0Reason: null,
    gradedControl: null,
    rho: null,
    rhoReason: null,
    rhoTasks: 0,
    rhoExcluded: [],
    perTaskBaselines: [],
    invoked: null,
    delta: null,
    deltaReason: 'the outcome arm is not analysed in this build; `adjudicate` is where a delta comes from',
  };
  if (rows.length === 0) {
    evidence.p0Reason = 'no ledger rows for this skill';
    evidence.rhoReason = 'no ledger rows for this skill';
    return evidence;
  }

  // Duplicate (cell, rep) rows are a real crash-and-resume outcome. Rather than
  // silently keeping one, refuse to derive anything and say so: a double-counted
  // repetition biases every estimate downstream.
  try {
    summarizeCells(rows);
  } catch (error) {
    evidence.problem = error.message;
    evidence.p0Reason = 'ledger has duplicate observations; nothing is derived from it until they are resolved';
    evidence.rhoReason = evidence.p0Reason;
    return evidence;
  }

  if (evidence.blockers.length > 0) {
    const fields = evidence.blockers.map((blocker) => blocker.field).join(', ');
    evidence.p0Reason = `rows mix ${fields}; pooling is refused`;
    evidence.rhoReason = evidence.p0Reason;
    return evidence;
  }

  const control = rows.filter((row) => row.arm === 'control');
  const treatment = rows.filter((row) => row.arm === 'treatment');

  const invokedRows = rows.filter((row) => row.invoked != null);
  evidence.invoked = invokedRows.length === 0
    ? null
    : { rows: invokedRows.length, invoked: invokedRows.filter((row) => row.invoked === true).length };

  const binaryControl = control.filter((row) => isBinaryEndpoint(row));
  if (binaryControl.length === 0) {
    evidence.p0Reason = control.length === 0
      ? 'no control-arm rows'
      : `${control.length} control row(s), none with a binary endpoint. A pass rate needs pass/fail runs; `
        + 'graded criteria are a different quantity and are not converted into one here';
  } else {
    const successes = binaryControl.reduce((sum, row) => sum + row.criteria_passed, 0);
    evidence.p0 = measuredProportion({ successes, runs: binaryControl.length });
  }

  const gradedTotal = control.reduce((sum, row) => sum + row.criteria_total, 0);
  if (gradedTotal > 0) {
    evidence.gradedControl = {
      passed: control.reduce((sum, row) => sum + row.criteria_passed, 0),
      total: gradedTotal,
      note: 'graded criteria fraction on the control arm — NOT a pass rate, and never used as p0',
    };
  }

  // Per-task baselines, for the UNTESTABLE rung. Only tasks with binary control
  // runs can contribute; the rest are named as unprobed rather than assumed live.
  const byTask = new Map();
  for (const row of binaryControl) {
    const bucket = byTask.get(row.task_id) ?? { task: row.task_id, successes: 0, runs: 0 };
    bucket.successes += row.criteria_passed;
    bucket.runs += 1;
    byTask.set(row.task_id, bucket);
  }
  evidence.perTaskBaselines = [...byTask.values()].map((bucket) => ({
    ...bucket,
    p0: bucket.successes / bucket.runs,
    live: bucket.successes / bucket.runs > 0.10 && bucket.successes / bucket.runs < 0.90,
  }));

  // rho, paired by task. An unpaired total is a statement about which tasks each
  // arm happened to run, not about what the skill costs.
  const armTaskMean = (armRows) => {
    const means = new Map();
    for (const row of armRows) {
      const tokens = totalTokens(row);
      const bucket = means.get(row.task_id) ?? { sum: 0, reps: 0, missing: false };
      if (tokens == null) bucket.missing = true;
      else bucket.sum += tokens;
      bucket.reps += 1;
      means.set(row.task_id, bucket);
    }
    return means;
  };
  const controlMeans = armTaskMean(control);
  const treatmentMeans = armTaskMean(treatment);
  const logRatios = [];
  for (const [task, controlBucket] of controlMeans) {
    const treatmentBucket = treatmentMeans.get(task);
    if (treatmentBucket == null) {
      evidence.rhoExcluded.push({ task, why: 'no treatment-arm rows' });
      continue;
    }
    if (controlBucket.missing || treatmentBucket.missing) {
      evidence.rhoExcluded.push({ task, why: 'a cache class went unreported; summing it as zero would understate overhead' });
      continue;
    }
    const controlMean = controlBucket.sum / controlBucket.reps;
    const treatmentMean = treatmentBucket.sum / treatmentBucket.reps;
    const ratio = overheadFromTotals(controlMean, treatmentMean);
    if (ratio == null || treatmentMean <= 0) {
      evidence.rhoExcluded.push({ task, why: 'a zero token total leaves the ratio undefined' });
      continue;
    }
    logRatios.push(Math.log(1 + ratio));
  }
  for (const task of treatmentMeans.keys()) {
    if (!controlMeans.has(task)) evidence.rhoExcluded.push({ task, why: 'no control-arm rows' });
  }
  if (logRatios.length === 0) {
    evidence.rhoReason = treatment.length === 0
      ? 'no treatment-arm rows: overhead needs both arms on the same tasks'
      : 'no task has usable token totals in both arms';
  } else {
    // rho-hat = exp(lambda-hat) - 1 over paired tasks. Overhead is right-skewed
    // and multiplicative, so the mean is taken in log space. The SPEC's BCa
    // bootstrap interval is `measure`'s job: this is a point estimate and is
    // labelled as one everywhere it is printed.
    const lambda = logRatios.reduce((sum, value) => sum + value, 0) / logRatios.length;
    evidence.rho = Math.exp(lambda) - 1;
    evidence.rhoTasks = logRatios.length;
    evidence.rhoReason = 'point estimate over paired tasks; no interval — the BCa bootstrap belongs to `measure`, which is not in this build';
  }
  return evidence;
}

const NOT_EVALUABLE = 'not-evaluable';

function evaluateLadder(evidence, economics) {
  const rungs = [];
  const add = (rung, name, status, why, unlock = null) => rungs.push({ rung, name, status, why, unlock });

  add(0, 'NEVER-FIRED', NOT_EVALUABLE,
    'needs invocation counts across >=100 sessions, which come from transcript archaeology, not from run rows'
    + (evidence.invoked ? ` (the ledger records ${evidence.invoked.invoked}/${evidence.invoked.rows} rows as invoked, which is not a session count)` : ''),
    '`watch --install` — not in this build');

  const probed = evidence.perTaskBaselines.length;
  if (probed < 8) {
    add(1, 'UNTESTABLE', NOT_EVALUABLE,
      `the rung asks whether >=8 tasks sit in the live band 0.10 < p0 < 0.90; only ${probed} task(s) have baseline runs`,
      '`probe --n 5` — not in this build');
  } else {
    const live = evidence.perTaskBaselines.filter((task) => task.live).length;
    if (live < 8) add(1, 'UNTESTABLE', 'fired', `only ${live} of ${probed} probed tasks sit in the live band; write harder tasks`);
    else add(1, 'UNTESTABLE', 'clear', `${live} of ${probed} probed tasks sit in the live band`);
  }

  if (economics == null) {
    const missing = [];
    if (evidence.p0 == null) missing.push(`p0 (${evidence.p0Reason})`);
    if (evidence.rho == null) missing.push(`rho (${evidence.rhoReason})`);
    add(2, 'CONDEMNED', NOT_EVALUABLE, `needs both p0 and rho; missing ${missing.join(' and ')}`,
      'measure rho with `measure` and p0 with `probe` (neither is in this build), or supply --p0/--rho');
  } else if (economics.verdict === VERDICTS.CONDEMNED) {
    add(2, 'CONDEMNED', 'fired', economics.reason);
  } else if (economics.verdict === VERDICTS.SURVIVABLE) {
    add(2, 'CONDEMNED', 'clear', economics.reason);
  } else {
    add(2, 'CONDEMNED', 'undecided', economics.reason);
  }

  const outcomeUnlock = '`adjudicate` — not in this build';
  add(3, 'PURE-WASTE', NOT_EVALUABLE, 'needs a confidence sequence on delta inside the ROPE, which needs the outcome arm', outcomeUnlock);
  add(4, 'FREE-TO-KEEP', NOT_EVALUABLE, 'needs delta inside the ROPE, which needs the outcome arm', outcomeUnlock);
  add(5, 'SAVES-TOKENS', NOT_EVALUABLE,
    'needs an upper confidence bound on rho <= 0 AND the outcome non-inferiority check; this build produces neither an interval on rho nor a delta',
    '`measure` + `adjudicate` — neither is in this build');
  add(6, 'SCOPE-IT', NOT_EVALUABLE, 'needs per-class effects, which need the outcome arm across >=8 cells', outcomeUnlock);
  add(7, 'KEEP / HARMFUL', NOT_EVALUABLE, 'needs a confidence sequence excluding the ROPE plus undegraded negative controls', outcomeUnlock);
  add(8, 'UNRESOLVED', NOT_EVALUABLE, 'this rung means "budget spent without a resolution"; no measurement budget was spent here', null);

  const fired = rungs.find((entry) => entry.status === 'fired');
  const undecided = rungs.find((entry) => entry.status === 'undecided');
  const cleared = rungs.filter((entry) => entry.status === 'clear');
  let verdict;
  let reason;
  if (fired) {
    verdict = fired.name;
    reason = fired.why;
  } else if (undecided) {
    verdict = 'CANNOT-YET-TELL';
    reason = undecided.why;
  } else {
    verdict = 'INSUFFICIENT-EVIDENCE';
    // Saying "nothing could be evaluated" when rungs 1 and 2 were in fact
    // evaluated and cleared would be its own small fabrication, and this file
    // does not get to make the mistake it is auditing for.
    reason = cleared.length === 0
      ? 'No rung of the ladder could be evaluated from the evidence available. This is not "no effect" '
        + 'and not "the skill is fine" — it is "not measured". The static audit above ranks priors over '
        + 'populations of skills; it says nothing about what this skill does to your tasks.'
      : `Rung(s) ${cleared.map((entry) => `${entry.rung} ${entry.name}`).join(', ')} were evaluated and did `
        + 'not fire, so nothing here condemns the skill. Nothing here endorses it either: every rung that '
        + 'could say the skill HELPS needs the outcome arm, which was never run. This is "not measured", '
        + 'not "no effect".';
  }
  return { verdict, reason, rungs };
}

function unknowns(evidence) {
  return [
    {
      quantity: 'p0 — baseline pass rate on your tasks',
      known: evidence.p0 != null,
      value: evidence.p0 == null ? null : evidence.p0.point,
      display: evidence.p0 == null ? null : rateOf(evidence.p0.point),
      why: evidence.p0 == null ? evidence.p0Reason : `${evidence.p0.successes}/${evidence.p0.runs} binary control runs`,
      wouldTake: 'at least 5 no-skill runs per task across >=8 tasks (`probe --n 5`, not in this build), or pass --p0 <k/n>',
    },
    {
      quantity: 'rho — trajectory-token overhead',
      known: evidence.rho != null,
      value: evidence.rho,
      display: evidence.rho == null ? null : pct(evidence.rho),
      why: evidence.rho == null
        ? evidence.rhoReason
        : `paired over ${evidence.rhoTasks} task(s); ${evidence.rhoReason}`,
      wouldTake: '~48 paired runs resolves rho to about +/-87% (K=8 tasks x n=3 reps, `measure`, not in this build)',
    },
    {
      quantity: 'delta — whether the skill actually helps',
      known: false,
      value: null,
      why: evidence.deltaReason,
      wouldTake: 'graded endpoint: ~16 runs for delta=0.15, ~36 for 0.10. Binary endpoint: ~374 runs at '
        + 'delta=0.20/psi=0.25, ~932 at delta=0.10/psi=0.10, ~18,600 at delta=0.012 on a 0.90 baseline. '
        + 'All require sigma_run and psi from `calibrate` first (not in this build).',
    },
    {
      quantity: 'invocation rate',
      known: false,
      value: null,
      why: 'a NEVER-FIRED skill is condemned at zero runs, but only session-level transcript archaeology can say so',
      wouldTake: '`watch --install` (not in this build)',
    },
  ];
}

function printVerdict(result) {
  const { name, audit, evidence, economics, ladder } = result;
  out(`\nskillrent verdict — ${name}   (0 runs)`);
  out(`  ${audit.skill.entryPath}`);

  const counts = severityCounts(audit.findings);
  out(heading('STATIC AUDIT   (priors over populations of skills, not a measurement)'));
  out(`  ${SEVERITY_ORDER.slice().reverse().map((level) => `${level} ${counts[level]}`).join('  ')}`);
  for (const item of audit.findings.filter((entry) => entry.rank >= SEVERITY.medium)) {
    out(`  [${item.severity}] ${item.summary}`);
  }
  if (audit.findings.every((item) => item.rank < SEVERITY.medium)) out('  (nothing at medium or above)');

  out(heading('MEASURED EVIDENCE'));
  out(`  ledger              ${result.ledger.path}${result.ledger.exists ? `  (${count(result.ledger.rows)} rows, ${count(evidence.rows)} for this skill)` : '  — not found'}`);
  if (result.ledger.corrupt > 0) out(`  corrupt lines       ${result.ledger.corrupt} — read but not parsed; they are excluded, not repaired`);
  if (evidence.problem) out(wrap(`ledger problem: ${evidence.problem}`, 78, '  '));
  for (const blocker of evidence.blockers) {
    out(wrap(`REFUSING TO POOL: rows mix ${blocker.field} (${blocker.values.join(', ')}) — ${blocker.why}`, 78, '  '));
  }
  const p0Line = evidence.p0 == null
    ? `NOT MEASURED — ${evidence.p0Reason}`
    : `${rateOf(evidence.p0.point)}  (${evidence.p0.successes}/${evidence.p0.runs}, Wilson 95% [${rateOf(evidence.p0.lo)}, ${rateOf(evidence.p0.hi)}])`;
  out(`  p0 (pass rate)      ${result.p0Source === 'supplied' ? '[supplied on the command line] ' : ''}${p0Line}`);
  if (evidence.gradedControl) {
    out(`  graded control      ${evidence.gradedControl.passed}/${evidence.gradedControl.total} criteria — ${evidence.gradedControl.note}`);
  }
  out(`  rho (token cost)    ${result.rhoSource === 'supplied' ? '[supplied on the command line] ' : ''}${evidence.rho == null ? `NOT MEASURED — ${evidence.rhoReason}` : `${pct(evidence.rho)}  (${evidence.rhoTasks} paired task(s), no interval)`}`);
  out('  delta (benefit)     NOT MEASURED — no outcome arm is analysed in this build');

  out(heading('LADDER'));
  for (const rung of ladder.rungs) {
    out(`  ${rung.rung} ${rung.name.padEnd(15)} ${rung.status}`);
    out(wrap(rung.why, 78, '      '));
    if (rung.unlock) out(`      unlock: ${rung.unlock}`);
  }

  out(heading(`VERDICT   ${ladder.verdict}`));
  out(wrap(ladder.reason));

  out(heading('WHAT THIS DOES NOT KNOW'));
  for (const item of result.unknowns) {
    out(`  ${item.quantity}: ${item.known ? (item.display ?? String(item.value)) : 'UNKNOWN'}`);
    out(wrap(item.why, 78, '      '));
    if (!item.known) out(wrap(item.wouldTake, 78, '        ', '      would take: '));
  }

  if (economics) {
    out(heading('COST ARITHMETIC'));
    out(wrap(economics.reason));
    out('\n  Non-inferiority guard, mandatory before acting on CONDEMNED or SAVES-TOKENS:');
    out(wrap(NON_INFERIORITY_GUARD.reason, 78, '    '));
  }
  out(`\n  Scope limit: ${SCOPE_LIMIT}.`);
}

// Same reasoning as the audit sweep: a table across skills, with the honesty
// columns (p0, rho) showing "-" wherever nothing was measured. A blank in this
// table is the point of the tool, not a rendering gap.
function printVerdictSweep(results, ledgerPath) {
  const ok = results.filter((result) => !result.failed);
  out(`\nskillrent verdict — ${results.length} skill(s), 0 runs`);
  out(`  ledger: ${ledgerPath}`);

  const width = Math.max(12, ...ok.map((result) => result.name.length));
  out(heading('SUMMARY'));
  out(`  ${'SKILL'.padEnd(width)}  ${'VERDICT'.padEnd(22)}  ${'P0'.padStart(8)}  ${'RHO'.padStart(9)}  ROWS  CRIT/HIGH`);
  for (const result of ok) {
    const counts = severityCounts(result.audit.findings);
    out(`  ${result.name.padEnd(width)}  ${result.ladder.verdict.padEnd(22)}  ${
      (result.evidence.p0 == null ? '-' : rateOf(result.evidence.p0.point)).padStart(8)}  ${
      (result.evidence.rho == null ? '-' : pct(result.evidence.rho)).padStart(9)}  ${
      String(result.evidence.rows).padStart(4)}  ${counts.critical}/${counts.high}`);
  }
  for (const result of results.filter((entry) => entry.failed)) {
    out(`  ${result.path}: FAILED — ${result.error}`);
  }

  out(heading('WHAT THIS SWEEP DOES NOT KNOW'));
  out(wrap('A "-" in P0 or RHO means the quantity was never measured. Nothing in this table says a skill '
    + 'helps: delta was not measured for any of them, and no rung above CONDEMNED can be reached without '
    + 'the outcome arm. Read a blank as "not measured", never as "no effect".'));
  out('\n  Run `skillrent verdict <skill>` for the full ladder and the per-quantity unknowns.');
  out(`  Scope limit: ${SCOPE_LIMIT}.`);
}

async function verdictOne(path, options, ledger) {
  const audit = await auditSkill(path, {
    repoRoot: options.repo ? resolvePath(options.repo) : null,
  });
  const name = audit.skill.name;
  const evidence = ledgerEvidence(ledger.rows, name);

  // Command-line values override the ledger and are stamped as supplied, so a
  // number typed by a human is never later mistaken for one that was recorded.
  let p0Source = evidence.p0 == null ? 'none' : 'ledger';
  if (options.p0 != null) {
    evidence.p0 = parseMeasuredP0(options.p0, options.p0Runs);
    evidence.p0Reason = 'supplied on the command line';
    p0Source = 'supplied';
  }
  let rhoSource = evidence.rho == null ? 'none' : 'ledger';
  const suppliedRho = parseRhoArgument(options);
  if (suppliedRho != null) {
    evidence.rho = typeof suppliedRho === 'number' ? suppliedRho : suppliedRho.point;
    evidence.rhoReason = 'supplied on the command line';
    rhoSource = 'supplied';
  }

  const economics = evidence.p0 != null && evidence.rho != null
    ? costVerdict({ skill: name, p0: evidence.p0, rho: rhoSource === 'supplied' ? suppliedRho : evidence.rho })
    : null;
  const ladder = evaluateLadder(evidence, economics);

  return {
    tool: 'skillrent verdict',
    runs: 0,
    name,
    path,
    generatedAt: audit.generatedAt,
    ledger: { path: ledger.path, exists: ledger.exists, rows: ledger.rows.length, corrupt: ledger.corrupt.length },
    audit,
    evidence,
    p0Source,
    rhoSource,
    economics,
    ladder,
    unknowns: unknowns(evidence),
    notImplemented: {
      commands: ['probe', 'measure', 'adjudicate', 'calibrate', 'watch', 'prune', 'federate'],
      why: 'this build ships the zero-run half of the tool. The measurement campaign is absent rather than '
        + 'stubbed, so no output here can be mistaken for a measured result.',
    },
    scopeLimit: SCOPE_LIMIT,
  };
}

async function verdictCommand(options, positionals) {
  const paths = await targetPaths(options, positionals, 'verdict');
  const ledgerPath = options.ledger ?? process.env.SKILLRENT_LEDGER ?? LEDGER_DEFAULT;
  const ledger = await readLedger(resolvePath(ledgerPath));

  const results = [];
  for (const path of paths) {
    try {
      results.push(await verdictOne(path, options, ledger));
    } catch (error) {
      results.push({ failed: true, path, error: error.message });
    }
  }

  if (options.json) {
    writeJson(results.length === 1 && !options.all ? results[0] : results);
    return 0;
  }
  if (options.all) {
    printVerdictSweep(results, ledger.path);
    return 0;
  }
  for (const result of results) {
    if (result.failed) {
      out(`\nskillrent verdict — ${result.path}\n  FAILED: ${result.error}`);
      continue;
    }
    printVerdict(result);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// power
// ---------------------------------------------------------------------------

function printPower(report) {
  const mde = report.mde;
  out(`\nskillrent power — ${mde.nTasks} task(s) x ${mde.repsPerArm} rep(s) per arm   (0 runs)`);
  out(`  alpha ${mde.alpha}, power ${mde.power}, sigma_run ${mde.sigmaRun == null ? 'NOT SUPPLIED' : mde.sigmaRun}`);

  out(heading(`MINIMUM DETECTABLE EFFECT   ${pp(mde.resolution)}`));
  out(wrap(`A true effect smaller than ${pp(mde.resolution)} cannot be expressed by this design. It renders as `
    + 'EXACTLY ZERO. A column of zeros from a design like this is a quantization artifact, not a null result — '
    + 'read it as "not measured", never as "no effect".'));
  out(`\n  binding floor     ${mde.binding}`);
  out(`  quantization      per task ${pp(mde.quantization.perTask)}, per skill ${pp(mde.quantization.perSkill)}`);
  out(`  sampling noise    ${mde.statistical.estimate == null
    ? `not computed — ${mde.statistical.reason}`
    : `${pp(mde.statistical.estimate)}  (SE ${mde.statistical.standardError.toFixed(4)}, df ${mde.statistical.df})`}`);
  out(`  zero band         [${pp(mde.indistinguishableFromZero.low)}, ${pp(mde.indistinguishableFromZero.high)}] is indistinguishable from zero`);
  if (!mde.trustworthy) out(wrap(`REFUSING A RESOLUTION PROMISE: ${mde.untrustworthyReason}`));

  if (mde.target) {
    out(heading(`TARGET EFFECT   ${pp(mde.target.delta)}`));
    out(`  expressible       ${mde.target.expressible ? 'yes' : `NO — ${BELOW_RESOLUTION}`}`);
    if (mde.target.resolutionMultiple != null) {
      out(`  floor / target    ${mde.target.resolutionMultiple.toFixed(1)}x`);
    }
    if (mde.target.note) out(wrap(mde.target.note));
  }

  if (report.required) {
    const runs = report.required;
    out(heading('RUNS REQUIRED TO RESOLVE THAT TARGET'));
    out(`  baseline p0       ${rateOf(runs.p0)}   (${report.p0Basis})`);
    if (runs.reason) {
      out(wrap(runs.reason));
    } else {
      out(`  binary endpoint   ${count(runs.runs)} runs (${count(runs.pairs)} pairs)`);
      out(`                    range ${count(runs.ci.low)}-${count(runs.ci.high)} runs from ${runs.psi.basis} discordance psi=${runs.psi.estimate.toFixed(3)}`);
      out(`  graded endpoint   ${runs.graded.estimate == null ? `not computed — ${runs.graded.reason}` : `${count(runs.graded.estimate)} runs (${runs.graded.tasks} tasks x ${runs.graded.repsPerArm} reps x 2 arms)`}`);
      out(wrap('The graded endpoint has ~5-8x lower variance than the binary one. Every published benchmark '
        + 'uses the binary endpoint and is structurally blind to real gains at these sample sizes.'));
    }
  }

  out(heading('WHAT THIS DOES NOT KNOW'));
  if (mde.sigmaRun == null) {
    out(wrap('sigma_run was not supplied, so the sampling-noise floor above is absent, not zero. The '
      + 'resolution shown is the quantization floor alone and is a LOWER bound on the true minimum '
      + 'detectable effect — the real design cannot do better, and with noise it will do worse. '
      + 'sigma_run is measured by `calibrate` (not in this build).'));
  }
  out(wrap('This command describes an instrument, not a skill. It says what a design could express; it says '
    + 'nothing about whether any effect is there.'));
}

async function powerCommand(options, positionals) {
  if (positionals.length > 0) throw new Error('power takes no positional arguments');
  if (options.tasks == null || options.reps == null) {
    throw new Error('power requires --tasks <n> and --reps <n>');
  }
  const nTasks = Number(options.tasks);
  const repsPerArm = Number(options.reps);
  if (!Number.isInteger(nTasks) || nTasks < 1) throw new Error(`--tasks must be a positive whole number; received "${options.tasks}"`);
  if (!Number.isInteger(repsPerArm) || repsPerArm < 1) throw new Error(`--reps must be a positive whole number; received "${options.reps}"`);

  const targetDelta = options.targetDelta == null ? null : parseRho(options.targetDelta, '--target-delta');
  const mde = minimumDetectableEffect({
    nTasks,
    repsPerArm,
    sigmaRun: options.sigmaRun == null ? null : finiteNumber(options.sigmaRun, '--sigma-run'),
    alpha: options.alpha == null ? undefined : finiteNumber(options.alpha, '--alpha'),
    power: options.power == null ? undefined : finiteNumber(options.power, '--power'),
    targetDelta,
  });

  // The run-count question needs a baseline and a target. Both absent is the
  // normal case — the minimum detectable effect above stands on its own.
  let required = null;
  let p0Basis = null;
  if (options.p0 != null && targetDelta != null) {
    const planning = parsePlanningP0(options.p0);
    p0Basis = planning.basis;
    required = requiredRuns({
      p0: planning.value,
      targetDelta,
      alpha: options.alpha == null ? undefined : finiteNumber(options.alpha, '--alpha'),
      power: options.power == null ? undefined : finiteNumber(options.power, '--power'),
      psi: options.psi == null ? null : finiteNumber(options.psi, '--psi'),
      psiPairs: options.psiPairs == null ? null : Number(options.psiPairs),
      psiDiscordant: options.psiDiscordant == null ? null : Number(options.psiDiscordant),
      repsPerArm,
      sigmaRun: options.sigmaRun == null ? null : finiteNumber(options.sigmaRun, '--sigma-run'),
    });
  }

  const report = {
    tool: 'skillrent power',
    runs: 0,
    mde,
    required,
    p0Basis,
    note: 'runnable before any measurement; describes the instrument, not the skill',
  };
  if (options.json) {
    writeJson(report);
    return 0;
  }
  printPower(report);
  // Half the inputs cannot produce half an answer: a run count needs both a
  // baseline and a target, and neither is inferred from the other.
  if (required == null && (options.p0 != null || targetDelta != null)) {
    out(`\n  For run counts, add ${options.p0 == null ? '--p0 <rate>' : '--target-delta <d>'}: a sample size needs both a baseline and a target.`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

async function targetPaths(options, positionals, command) {
  if (options.all) {
    if (positionals.length > 0) throw new Error(`${command} takes either a skill or --all, not both`);
    const paths = await discoverSkills(options);
    if (paths.length === 0) {
      throw new Error(`No skills found under ${searchRoots(options).join(', ')}. Point --skills at a skills directory.`);
    }
    return paths;
  }
  if (positionals.length === 0) throw new Error(`${command} needs a skill name or path, or --all`);
  if (positionals.length > 1) throw new Error(`${command} takes one skill at a time; use --all to sweep`);
  return [await resolveSkill(positionals[0], options)];
}

export async function main(argv = process.argv.slice(2)) {
  const { options, positionals } = parseArgs(argv);
  const version = await readVersion();
  if (options.version) {
    out(version);
    return 0;
  }
  const [command, ...rest] = positionals;
  if (options.help || command == null) {
    out(helpText(version));
    return command == null && !options.help ? 1 : 0;
  }

  switch (command) {
    case 'audit':
      return auditCommand(options, rest);
    case 'economics':
      return economicsCommand(options, rest);
    case 'verdict':
      return verdictCommand(options, rest);
    case 'power':
      return powerCommand(options, rest);
    // Named explicitly so the campaign commands fail with the reason rather
    // than with "unknown command", which reads like a typo and sends people
    // looking for a spelling mistake that is not there.
    case 'probe':
    case 'measure':
    case 'adjudicate':
    case 'calibrate':
    case 'watch':
    case 'prune':
    case 'federate':
    case 'aa':
    case 'tasks':
      throw new Error(
        `\`${command}\` is not in this build. It spends measurement runs, and this build ships only the `
        + 'zero-run commands (audit, economics, verdict, power). It is absent rather than stubbed on purpose: '
        + 'a command that pretends to measure would produce exactly the confident-looking non-result this '
        + 'tool exists to detect.',
      );
    default:
      throw new Error(`Unknown command "${command}". Run skillrent --help for usage.`);
  }
}

// Resolve argv[1] through any symlinks before comparing. An installed CLI is
// almost always reached via a link — `npm link`, a package-manager shim, or a
// hand-made symlink in ~/.local/bin — and then argv[1] is the LINK path while
// import.meta.url is the REAL path. Compared unresolved this check is false,
// main() never runs, and the command exits 0 printing nothing: a silent
// success that looks correct in every smoke test.
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  let resolved = entry;
  try {
    resolved = realpathSync(entry);
  } catch {
    /* not a real path (e.g. a virtual entry) — fall back to the raw value */
  }
  return import.meta.url === pathToFileURL(resolved).href;
})();

if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const json = process.argv.includes('--json');
    if (json) process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
    else process.stderr.write(`skillrent: ${error.message}\n`);
    process.exitCode = 1;
  }
}
