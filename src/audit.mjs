// `skillrent audit` — T0, the zero-run static pass. Everything that can be
// learned about a skill WITHOUT executing anything: no agent, no subprocess,
// no network. It reads the skill's own files and, optionally, the repository
// the skill claims to be about.
//
// Usage:
//   import { auditSkill } from './audit.mjs';
//   const report = await auditSkill('/path/to/skills/k8s-ops', {
//     repoRoot: '/path/to/repo',  // omit and pinned specifics stay `unverifiable`
//     skillSetSize: 12,           // how many skills are installed alongside it
//   });
//   for (const f of report.findings) console.log(f.severity, f.summary, f.evidence);
//
// Four signals, each carrying its own reason and its own evidence:
//   PROVENANCE          strongest cheap prior; model-self-generated is net negative
//   SIZE AND FOCUS      more modules and more length both measured worse
//   PINNED SPECIFICS    the one content signal with a documented harm mechanism
//   SHAPE               concrete template vs abstract guidance
//
// Two rules the whole module is built around:
//
//   1. There is no score. A single number lets the caller skip the evidence,
//      which is the failure mode this tool exists to prevent. `findings` is the
//      output; severity ranks it, evidence justifies it.
//   2. Anything that cannot be computed from the files at hand comes back
//      `null` with a reason beside it. Silently substituting a plausible value
//      is the exact sin `skillrent` audits for, and doing it here would be
//      self-refuting.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';

// Ordered so callers can sort and threshold without knowing the label set.
export const SEVERITY = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1, info: 0 });

// Printed next to every length or byte figure this module emits. Measured
// trajectory-token overhead ran -77.6%..+450.8% with "no consistent
// correlation" to correctness, and the file-size/overhead relationship is
// decoupled by roughly 500x. A linter that ranked skills by bytes would be
// confidently wrong, so no output here is ever allowed to imply that it does.
export const SIZE_IS_NOT_COST =
  'Static text weight, NOT run cost. File size and trajectory-token overhead are decoupled '
  + 'by ~500x in the source data; overhead is only knowable from paired runs (`skillrent measure`).';

// Ordinal in the source data: expert-curated > scraped > model-self-generated.
// Only the bottom tier has published per-skill deltas, so only the bottom tier
// carries numbers here. Inventing plausible pp values for the other two would
// be exactly the failure this tool detects.
//
// Named PRIORS, not TIERS: `schema.mjs` owns the tier-name enum that goes in
// the ledger, and two different objects called PROVENANCE_TIERS in one import
// list is a rename waiting to go wrong. The keys below are exactly that enum's
// members, so `signals.provenance.tier` drops straight into a ledger row.
export const PROVENANCE_PRIORS = Object.freeze({
  'expert-curated': Object.freeze({
    rank: 3,
    measuredPp: null,
    note: 'Best tier in the source data. Ranked ordinally; no per-skill pp published.',
  }),
  scraped: Object.freeze({
    rank: 2,
    measuredPp: null,
    note: 'Middle tier. Ranked ordinally; no per-skill pp published.',
  }),
  'model-self-generated': Object.freeze({
    rank: 1,
    measuredPp: Object.freeze([-8.1, -11.3, -11.5]),
    note: 'NET NEGATIVE in the source data: -8.1, -11.3 and -11.5pp. The only tier measured to hurt.',
  }),
  unknown: Object.freeze({
    rank: null,
    measuredPp: null,
    note: 'Not determinable from the text. The strongest cheap prior is unavailable — ask the author.',
  }),
});

// pp values are the source data's. The token cut points are skillrent's own
// convention: the source data named its bands but did not publish their
// boundaries, so a skill near a cut point is reported as `boundary: true`
// rather than being assigned a band it might not belong to.
export const LENGTH_BANDS = Object.freeze([
  Object.freeze({ band: 'compact', maxTokens: 1_000, measuredPp: 19.0 }),
  Object.freeze({ band: 'standard', maxTokens: 2_500, measuredPp: 21.5 }),
  Object.freeze({ band: 'detailed', maxTokens: 6_000, measuredPp: 14.5 }),
  Object.freeze({ band: 'comprehensive', maxTokens: Infinity, measuredPp: 0.7 }),
]);

// Marginal value per skill, by how many skills are installed. Measured against
// SET size, which is why applying these bands to a bundle's MODULE count is
// labelled `basis: 'analogy'` everywhere it happens below.
export const SET_SIZE_BANDS = Object.freeze([
  Object.freeze({ band: '1', max: 1, measuredPp: 18.0 }),
  Object.freeze({ band: '2-3', max: 3, measuredPp: 19.0 }),
  Object.freeze({ band: '>=4', max: Infinity, measuredPp: 10.1 }),
]);

const CHARS_PER_TOKEN = 4;
const INSTRUCTION_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.txt', '.rst']);
const SKILL_ENTRY_NAMES = ['SKILL.md', 'skill.md'];
const MAX_SKILL_FILES = 500;
const MAX_REPO_FILES = 5_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SPECIFICS = 200;
const SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  'vendor', '.venv', 'venv', '__pycache__', 'target', '.cache', '.turbo', '.pytest_cache',
]);
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tgz',
  '.bz2', '.xz', '.7z', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4',
  '.mov', '.avi', '.wasm', '.bin', '.so', '.dylib', '.dll', '.node', '.jar', '.class',
  '.pyc', '.o', '.a', '.exe', '.db', '.sqlite',
]);

// Rough and honest: ~4 chars/token for mixed prose and code, +/-20%. Used only
// to place a skill in a LENGTH band — never as a cost figure. See SIZE_IS_NOT_COST.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / CHARS_PER_TOKEN);
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

function evidence(detail, source = null) {
  return source == null ? { detail } : { detail, source };
}

// Skills write paths with forward slashes whatever the host OS is, so the index
// is keyed that way too — otherwise a repo-path pin would never match on a
// platform whose `sep` is a backslash and every path would look missing.
function toPosix(relativePath) {
  return sep === '/' ? relativePath : relativePath.split(sep).join('/');
}

function finding({ id, signal, severity, summary, reason, evidence: items = [], data = null }) {
  if (!Object.hasOwn(SEVERITY, severity)) {
    throw new Error(`audit: finding "${id}" used unknown severity "${severity}"`);
  }
  return { id, signal, severity, rank: SEVERITY[severity], summary, reason, evidence: items, data };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

// Deliberately NOT a YAML parser. Only unquoted top-level `key: value` scalars
// are interpreted; anything nested or multi-line is kept as raw text under
// `unparsed`, because a half-implemented YAML reader that silently mis-reads a
// nested value is worse than one that admits it cannot read it.
function parseFrontmatter(raw) {
  const values = {};
  const unparsed = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line) || line.trimStart().startsWith('-')) {
      unparsed.push(line);
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      unparsed.push(line);
      continue;
    }
    const [, key, rest] = match;
    if (rest === '') {
      unparsed.push(line); // a block value follows; we do not pretend to read it
      continue;
    }
    values[key] = rest.trim().replace(/^["'](.*)["']$/, '$1');
  }
  return { values, unparsed };
}

function splitFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!match) return { frontmatter: {}, frontmatterRaw: null, frontmatterUnparsed: [], body: text, bodyLineOffset: 0 };
  const { values, unparsed } = parseFrontmatter(match[1]);
  return {
    frontmatter: values,
    frontmatterRaw: match[1],
    frontmatterUnparsed: unparsed,
    body: text.slice(match[0].length),
    bodyLineOffset: match[0].split('\n').length - 1,
  };
}

async function walk(root, { maxFiles, skipPaths = new Set() }) {
  const files = [];
  let truncated = false;
  const queue = [root];
  while (queue.length > 0) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // an unreadable directory is not a reason to abandon the audit
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (skipPaths.has(full)) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        continue;
      }
      files.push(full);
    }
  }
  files.sort();
  return { files, truncated };
}

async function readTextFile(path) {
  if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return null;
  let info;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  if (info.size > MAX_FILE_BYTES) return null;
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  // A NUL in the head is the cheapest reliable binary sniff and keeps the
  // extension list from having to be exhaustive.
  if (text.slice(0, 4096).includes('\u0000')) return null;
  return { text, bytes: info.size };
}

// Accepts either the skill directory or the SKILL.md itself. Fails fast and
// loudly: an audit run against the wrong path would produce a confident report
// about nothing.
export async function loadSkill(skillPath, options = {}) {
  if (typeof skillPath !== 'string' || skillPath.length === 0) {
    throw new Error('audit: a skill path is required (directory containing SKILL.md, or the file itself)');
  }
  const absolute = isAbsolute(skillPath) ? skillPath : resolvePath(skillPath);
  let info;
  try {
    info = await stat(absolute);
  } catch (error) {
    throw new Error(`audit: cannot read skill at ${absolute}: ${error.message}`, { cause: error });
  }

  const root = info.isDirectory() ? absolute : resolvePath(absolute, '..');
  let entryPath = null;
  if (info.isDirectory()) {
    for (const name of SKILL_ENTRY_NAMES) {
      const candidate = join(root, name);
      try {
        if ((await stat(candidate)).isFile()) { entryPath = candidate; break; }
      } catch { /* try the next spelling */ }
    }
    if (entryPath == null) {
      throw new Error(`audit: no SKILL.md found in ${root} — this does not look like a skill directory`);
    }
  } else {
    entryPath = absolute;
  }

  const entry = await readTextFile(entryPath);
  if (entry == null) {
    throw new Error(`audit: ${entryPath} is unreadable, binary, or larger than ${MAX_FILE_BYTES} bytes`);
  }

  const { files, truncated } = await walk(root, { maxFiles: options.maxFiles ?? MAX_SKILL_FILES });
  const modules = [];
  const assets = [];
  for (const path of files) {
    if (path === entryPath) continue;
    const rel = toPosix(relative(root, path));
    const ext = extname(path).toLowerCase();
    if (INSTRUCTION_EXTENSIONS.has(ext)) {
      const file = await readTextFile(path);
      if (file == null) {
        // Unreadable instruction text still counts as a module the agent may
        // load; its tokens are unknown, and `null` says so rather than 0.
        modules.push({ path, relativePath: rel, text: null, bytes: null, tokens: null });
        continue;
      }
      modules.push({ path, relativePath: rel, text: file.text, bytes: file.bytes, tokens: estimateTokens(file.text) });
      continue;
    }
    let bytes = null;
    try { bytes = (await stat(path)).size; } catch { /* size unknown; stays null */ }
    assets.push({ path, relativePath: rel, bytes });
  }

  const split = splitFrontmatter(entry.text);
  const hash = createHash('sha256');
  hash.update(entry.text);
  for (const module of [...modules].sort((a, b) => a.relativePath.localeCompare(b.relativePath))) {
    hash.update(`\u0000${module.relativePath}\u0000`);
    if (module.text != null) hash.update(module.text);
  }

  return {
    root,
    entryPath,
    name: split.frontmatter.name ?? basename(root),
    description: split.frontmatter.description ?? null,
    frontmatter: split.frontmatter,
    frontmatterRaw: split.frontmatterRaw,
    frontmatterUnparsed: split.frontmatterUnparsed,
    text: entry.text,
    body: split.body,
    bodyLineOffset: split.bodyLineOffset,
    bytes: entry.bytes,
    modules,
    assets,
    filesTruncated: truncated,
    // Covers the WHOLE bundle — entry point plus every instruction module,
    // path-separated so renaming a module changes the digest. Deliberately not
    // called skillSha: `schema.mjs` exports a domain-separated skillSha() over
    // a single content string, and the ledger's `skill_sha` must come from
    // there. Two different digests under one name would fork verdicts wrongly.
    bundleSha: hash.digest('hex'),
  };
}

// ---------------------------------------------------------------------------
// Structure — shared by the provenance and shape signals
// ---------------------------------------------------------------------------

function fenceRanges(text) {
  const ranges = [];
  let open = null;
  let offset = 0;
  for (const line of text.split('\n')) {
    const fence = /^\s*(```|~~~)(.*)$/.exec(line);
    if (fence) {
      if (open == null) open = { start: offset, lang: fence[2].trim() || null, lines: 0 };
      else { ranges.push({ ...open, end: offset + line.length }); open = null; }
    } else if (open != null) {
      open.lines += 1;
    }
    offset += line.length + 1;
  }
  if (open != null) ranges.push({ ...open, end: text.length, unterminated: true });
  return ranges;
}

function analyzeStructure(body) {
  const lines = body.split('\n');
  const fences = fenceRanges(body);
  const codeLines = fences.reduce((sum, fence) => sum + fence.lines, 0);
  const headings = [];
  const headingRe = /^(#{1,6})[ \t]+(.+?)\s*$/gm;
  for (let match = headingRe.exec(body); match != null; match = headingRe.exec(body)) {
    const index = match.index;
    if (fences.some((fence) => index >= fence.start && index <= fence.end)) continue;
    headings.push({ level: match[1].length, title: match[2].trim(), index, line: lineAt(body, index) });
  }

  // Sections whose child-heading sets are byte-identical across three or more
  // parents is the fingerprint of a template expansion, not of someone writing
  // down what they know.
  const sections = [];
  for (let i = 0; i < headings.length; i += 1) {
    if (headings[i].level !== 2) continue;
    const children = [];
    for (let j = i + 1; j < headings.length && headings[j].level > 2; j += 1) {
      if (headings[j].level === 3) children.push(headings[j].title.toLowerCase());
    }
    sections.push({ title: headings[i].title, children });
  }
  const withChildren = sections.filter((section) => section.children.length > 0);
  const uniformSections = withChildren.length >= 3
    && new Set(withChildren.map((section) => section.children.join('|'))).size === 1;

  const links = body.match(/\]\((https?:\/\/[^)\s]+)\)|<https?:\/\/[^>\s]+>/g) ?? [];
  return {
    lineCount: lines.length,
    codeLines,
    codeRatio: lines.length > 0 ? codeLines / lines.length : 0,
    fences,
    headings,
    sections,
    uniformSections,
    linkCount: links.length,
    linkDensity: lines.length > 0 ? links.length / lines.length : 0,
  };
}

// ---------------------------------------------------------------------------
// Signal 1 — PROVENANCE
// ---------------------------------------------------------------------------

// Weight 3 = a marker that is close to dispositive on its own; weight 1 = a
// tell that only matters in aggregate. Kept as data so the report can show the
// caller exactly which strings drove the classification.
const PROVENANCE_MARKERS = Object.freeze([
  // model-self-generated
  { tier: 'model-self-generated', weight: 3, re: /\b(?:auto-?generated|generated (?:by|with|using)|this (?:skill|document|file) was generated)\b/i, why: 'explicit generation marker' },
  { tier: 'model-self-generated', weight: 3, re: /^\s*(?:generated_by|generator|autogenerated|created_by)\s*:\s*\S/mi, why: 'frontmatter names a generator' },
  { tier: 'model-self-generated', weight: 3, re: /\b(?:as an AI|I'?ll help you|certainly!|here'?s a comprehensive)\b/i, why: 'assistant-voice boilerplate left in the text' },
  { tier: 'model-self-generated', weight: 1, re: /\bit'?s (?:important|worth) (?:to note|noting)\b/i, why: 'model filler phrase' },
  { tier: 'model-self-generated', weight: 1, re: /\bby following these (?:steps|guidelines|best practices)\b/i, why: 'model filler phrase' },
  { tier: 'model-self-generated', weight: 1, re: /^\s*#{1,4}\s*(?:key takeaways|conclusion|overview and|summary)\b/mi, why: 'essay scaffolding heading' },
  { tier: 'model-self-generated', weight: 1, re: /\bremember to (?:always|never)\b/i, why: 'model filler phrase' },
  // scraped
  { tier: 'scraped', weight: 3, re: /^\s*(?:source|source_url|upstream|scraped_from|origin_url)\s*:\s*\S/mi, why: 'frontmatter names an upstream source' },
  { tier: 'scraped', weight: 3, re: /\b(?:adapted|excerpted|copied|imported|reproduced) from\b/i, why: 'attribution to an external document' },
  { tier: 'scraped', weight: 1, re: /\b(?:see|refer to) the (?:official|upstream) (?:docs|documentation)\b/i, why: 'reads as a docs mirror' },
  { tier: 'scraped', weight: 1, re: /\bcopyright\s+(?:\(c\)\s*)?\d{4}\b/i, why: 'carries a third-party copyright line' },
  // expert-curated / hand-written
  { tier: 'expert-curated', weight: 3, re: /\b(?:gotcha|footgun|the hard way|bit us|broke prod|burned us|do not do this|learned this)\b/i, why: 'war story — someone paid for this line' },
  { tier: 'expert-curated', weight: 3, re: /\b(?:we|our team|I) (?:learned|found|discovered|hit|ran into|had to)\b/i, why: 'first-person operational experience' },
  { tier: 'expert-curated', weight: 1, re: /\b(?:issue|ticket|PR)\s*#\d+\b|\b[A-Z]{2,6}-\d{2,6}\b/, why: 'references a real ticket or PR' },
  { tier: 'expert-curated', weight: 1, re: /\bas of \d{4}-\d{2}-\d{2}\b|\blast (?:verified|checked)\b/i, why: 'dated maintenance note' },
  { tier: 'expert-curated', weight: 1, re: /(?:~\/|\/Users\/|\/opt\/|\/srv\/|\/etc\/)[\w./-]+/, why: 'concrete local path from a real machine' },
]);

export function assessProvenance(skill) {
  const text = skill.text ?? '';
  const structure = analyzeStructure(skill.body ?? text);
  const scores = { 'expert-curated': 0, scraped: 0, 'model-self-generated': 0 };
  const markers = [];

  for (const marker of PROVENANCE_MARKERS) {
    const match = marker.re.exec(text);
    if (match == null) continue;
    scores[marker.tier] += marker.weight;
    markers.push({
      tier: marker.tier,
      weight: marker.weight,
      why: marker.why,
      matched: match[0].slice(0, 80),
      line: lineAt(text, match.index),
    });
  }

  if (structure.uniformSections) {
    scores['model-self-generated'] += 1;
    markers.push({
      tier: 'model-self-generated',
      weight: 1,
      why: 'every section repeats an identical sub-heading template',
      matched: structure.sections.find((section) => section.children.length > 0)?.children.join(' / ') ?? '',
      line: null,
    });
  }
  // A dense mat of outbound links with little text between them is a mirror of
  // someone else's documentation, not something a person composed.
  if (structure.linkDensity > 0.08 && structure.linkCount >= 8) {
    scores.scraped += 1;
    markers.push({
      tier: 'scraped',
      weight: 1,
      why: `link density ${(structure.linkDensity * 100).toFixed(0)}% over ${structure.linkCount} links`,
      matched: '',
      line: null,
    });
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topTier, topScore] = ranked[0];
  const [, runnerScore] = ranked[1];

  let tier = 'unknown';
  let confidence = 'none';
  if (topScore === 0) {
    tier = 'unknown';
    confidence = 'none';
  } else if (topScore === runnerScore) {
    // Two tiers tied is genuinely ambiguous — a lightly edited scrape looks
    // like both. Reporting either one would be a guess dressed as a reading.
    tier = 'unknown';
    confidence = 'none';
  } else if (topScore >= 3) {
    tier = topTier;
    confidence = 'strong';
  } else {
    tier = topTier;
    confidence = 'weak';
  }

  return {
    signal: 'provenance',
    tier,
    confidence,
    scores,
    markers,
    candidates: topScore > 0 && topScore === runnerScore ? ranked.filter(([, s]) => s === topScore).map(([t]) => t) : null,
    ...PROVENANCE_PRIORS[tier],
    why: 'Provenance is the strongest prior available at zero runs: expert-curated > scraped > '
      + 'model-self-generated, and the last tier is the only one measured NET NEGATIVE.',
  };
}

function provenanceFindings(provenance) {
  const items = provenance.markers.map((marker) => evidence(
    `${marker.tier}: ${marker.why}${marker.matched ? ` — "${marker.matched}"` : ''}`,
    marker.line == null ? 'SKILL.md' : `SKILL.md:${marker.line}`,
  ));

  if (provenance.tier === 'model-self-generated') {
    return [finding({
      id: 'provenance.model-self-generated',
      signal: 'provenance',
      severity: provenance.confidence === 'strong' ? 'high' : 'medium',
      summary: `Reads as model-self-generated (${provenance.confidence} evidence) — the one provenance tier measured net negative`,
      reason: 'Model-self-generated skills scored -8.1, -11.3 and -11.5pp in the source data. This is the '
        + 'strongest prior obtainable without a single run, and it points down.',
      evidence: [
        ...items,
        evidence('source data: -8.1, -11.3, -11.5pp for this tier', 'measured'),
      ],
      data: { tier: provenance.tier, confidence: provenance.confidence, measuredPp: provenance.measuredPp },
    })];
  }
  if (provenance.tier === 'unknown') {
    return [finding({
      id: 'provenance.unknown',
      signal: 'provenance',
      severity: 'medium',
      summary: provenance.candidates
        ? `Provenance ambiguous between ${provenance.candidates.join(' and ')} — not classified`
        : 'Provenance undeterminable from the text — the strongest cheap prior is unavailable',
      reason: 'No usable authorship signal, so the cheapest strong prior cannot be applied. Not treated as '
        + 'neutral and not guessed: ask whoever installed the skill where it came from.',
      evidence: items.length > 0 ? items : [evidence('no generation, attribution or first-person authorship markers found', 'SKILL.md')],
      data: { tier: 'unknown', scores: provenance.scores, candidates: provenance.candidates },
    })];
  }
  return [finding({
    id: `provenance.${provenance.tier}`,
    signal: 'provenance',
    severity: provenance.tier === 'expert-curated' ? 'info' : 'low',
    summary: `Reads as ${provenance.tier} (${provenance.confidence} evidence)`,
    reason: provenance.tier === 'expert-curated'
      ? 'Top provenance tier in the source data. Ordinal only — no pp figure is published for this tier, '
        + 'so this is a favourable prior, not a predicted gain.'
      : 'Middle provenance tier. Ordinal only — better than model-self-generated, worse than expert-curated, '
        + 'with no published pp figure to attach.',
    evidence: items,
    data: { tier: provenance.tier, confidence: provenance.confidence, measuredPp: null },
  })];
}

// ---------------------------------------------------------------------------
// Signal 2 — SIZE AND FOCUS
// ---------------------------------------------------------------------------

function bandFor(bands, value, key) {
  for (const band of bands) if (value <= band[key]) return band;
  return bands[bands.length - 1];
}

// True when the value sits within 15% of a cut point. The pp figures are the
// source data's but the boundaries are ours, so a skill straddling one must be
// reported as straddling it rather than being handed a band on our say-so.
function nearBoundary(bands, tokens) {
  for (const band of bands) {
    if (!Number.isFinite(band.maxTokens)) continue;
    if (Math.abs(tokens - band.maxTokens) / band.maxTokens <= 0.15) return band.maxTokens;
  }
  return null;
}

export function assessSizeAndFocus(skill, options = {}) {
  const entryTokens = estimateTokens(skill.text);
  const moduleTokens = skill.modules.reduce((sum, module) => (module.tokens == null ? sum : sum + module.tokens), 0);
  const modulesWithUnknownSize = skill.modules.filter((module) => module.tokens == null).length;
  // A bundle containing an unreadable module has an unknown total, and an
  // unknown total must not silently render as "the readable part".
  const bundleTokens = modulesWithUnknownSize > 0 ? null : entryTokens + moduleTokens;

  const entryBand = bandFor(LENGTH_BANDS, entryTokens, 'maxTokens');
  const bundleBand = bundleTokens == null ? null : bandFor(LENGTH_BANDS, bundleTokens, 'maxTokens');

  // Instruction documents the agent may load, entry point included. Not bytes,
  // not assets — the unit that competes for the agent's attention.
  const moduleCount = 1 + skill.modules.length;
  const moduleBand = bandFor(SET_SIZE_BANDS, moduleCount, 'max');

  const skillSetSize = Number.isFinite(options.skillSetSize) ? options.skillSetSize : null;
  const setBand = skillSetSize == null ? null : bandFor(SET_SIZE_BANDS, skillSetSize, 'max');

  return {
    signal: 'size-and-focus',
    bytes: skill.bytes,
    bytesNote: SIZE_IS_NOT_COST,
    tokensEstimated: true,
    tokenMethod: `chars/${CHARS_PER_TOKEN} (+/-20%)`,
    entry: {
      tokens: entryTokens,
      band: entryBand.band,
      measuredPp: entryBand.measuredPp,
      boundary: nearBoundary(LENGTH_BANDS, entryTokens),
      note: 'Always loaded when the skill fires.',
    },
    bundle: bundleTokens == null
      ? {
        tokens: null,
        band: null,
        measuredPp: null,
        note: `${modulesWithUnknownSize} module(s) unreadable — bundle total is unknown, not zero.`,
      }
      : {
        tokens: bundleTokens,
        band: bundleBand.band,
        measuredPp: bundleBand.measuredPp,
        boundary: nearBoundary(LENGTH_BANDS, bundleTokens),
        note: 'Worst case: every module read.',
      },
    moduleCount,
    moduleBand: {
      band: moduleBand.band,
      basis: 'analogy',
      measuredPp: null,
      note: `The ${moduleBand.band} band's measured pp (${moduleBand.measuredPp}) is for SKILL-SET size, `
        + 'not for module count inside one bundle. Applied here as a shape prior only; no pp is claimed.',
    },
    setSize: setBand == null
      ? { size: null, band: null, measuredPp: null, note: 'skillSetSize not supplied — set-size decay not evaluated.' }
      : { size: skillSetSize, band: setBand.band, measuredPp: setBand.measuredPp, basis: 'measured' },
    assetCount: skill.assets.length,
    truncated: skill.filesTruncated,
    why: 'Longer and less focused measured worse: by length Compact +19.0, Standard +21.5, Detailed +14.5, '
      + 'Comprehensive +0.7pp; by set size 1 skill +18.0, 2-3 +19.0, >=4 only +10.1pp. Bigger is worse.',
  };
}

function sizeFindings(size) {
  const findings = [];
  const target = size.bundle.tokens == null ? size.entry : size.bundle;
  const scope = size.bundle.tokens == null ? 'entry point' : 'bundle';

  // An unreadable module makes the bundle total unknown. Banding the readable
  // remainder and calling it the bundle would understate the skill by exactly
  // the amount nobody can see, so the gap is reported instead of closed.
  if (size.bundle.tokens == null) {
    findings.push(finding({
      id: 'size.bundle-unknown',
      signal: 'size-and-focus',
      severity: 'info',
      summary: 'Bundle length is UNKNOWN — at least one module could not be read',
      reason: 'The length band below covers the entry point only. The bundle total is null rather than the '
        + 'readable subtotal, which would read as a smaller skill than this actually is.',
      evidence: [
        evidence(size.bundle.note, 'skill'),
        evidence(`entry point ~${size.entry.tokens} est. tokens (${size.entry.band})`, 'SKILL.md'),
      ],
      data: { bundleTokens: null, entryTokens: size.entry.tokens },
    }));
  }

  if (target.band === 'comprehensive' || target.band === 'detailed') {
    findings.push(finding({
      id: `size.length.${target.band}`,
      signal: 'size-and-focus',
      severity: target.band === 'comprehensive' ? 'high' : 'medium',
      summary: `${scope} is ${target.band} (~${target.tokens} est. tokens, ${target.measuredPp >= 0 ? '+' : ''}${target.measuredPp}pp band)`,
      reason: target.band === 'comprehensive'
        ? 'Comprehensive skills measured +0.7pp — indistinguishable from nothing — while Compact measured '
          + '+19.0 and Standard +21.5pp. The length is paid for certainly; the benefit is not.'
        : 'Detailed skills measured +14.5pp against +21.5pp for Standard. Length past the Standard band '
          + 'gave back roughly a third of the gain.',
      evidence: [
        evidence(`~${target.tokens} estimated tokens by ${size.tokenMethod}`, size.bundle.tokens == null ? 'SKILL.md' : 'bundle'),
        evidence(`entry point ~${size.entry.tokens} tokens (${size.entry.band})`, 'SKILL.md'),
        evidence(`band pp: compact +19.0, standard +21.5, detailed +14.5, comprehensive +0.7`, 'measured'),
        evidence(SIZE_IS_NOT_COST, 'guard'),
        ...(target.boundary ? [evidence(`within 15% of the ${target.boundary}-token cut point — band is uncertain; cut points are skillrent's, not the source data's`, 'guard')] : []),
      ],
      data: { band: target.band, tokens: target.tokens, measuredPp: target.measuredPp, estimated: true },
    }));
  }

  if (size.moduleCount >= 4) {
    findings.push(finding({
      id: 'size.modules.many',
      signal: 'size-and-focus',
      severity: 'medium',
      summary: `${size.moduleCount} instruction modules in one skill — focus is diluted`,
      reason: 'Marginal value decayed hard with set size in the source data (1 skill +18.0, 2-3 +19.0, '
        + '>=4 only +10.1pp). Applied to a multi-module bundle this is an analogy, not a measurement: '
        + 'no pp is claimed for module count, only the direction, which is down.',
      evidence: [
        evidence(`modules: ${size.moduleCount} (SKILL.md + ${size.moduleCount - 1} more)`, 'skill'),
        evidence('set-size decay 18.0 -> 19.0 -> 10.1pp', 'measured'),
        evidence('module count is not set size — direction only, pp deliberately null', 'guard'),
      ],
      data: { moduleCount: size.moduleCount, basis: 'analogy', measuredPp: null },
    }));
  }

  if (size.setSize.size != null && size.setSize.band === '>=4') {
    findings.push(finding({
      id: 'size.set.saturated',
      signal: 'size-and-focus',
      severity: 'low',
      summary: `Installed alongside ${size.setSize.size} skills — marginal value band is ${size.setSize.measuredPp}pp, not ${SET_SIZE_BANDS[0].measuredPp}pp`,
      reason: 'A skill added to a large set is worth measurably less than the same skill added to an empty '
        + 'set. Solo A/B against {} overstates what this skill contributes here.',
      evidence: [
        evidence(`skill set size ${size.setSize.size} -> band ${size.setSize.band} (+${size.setSize.measuredPp}pp)`, 'measured'),
      ],
      data: size.setSize,
    }));
  }

  if (size.truncated) {
    findings.push(finding({
      id: 'size.truncated',
      signal: 'size-and-focus',
      severity: 'info',
      summary: `Skill directory exceeded ${MAX_SKILL_FILES} files — the audit saw only part of it`,
      reason: 'Reported counts are lower bounds. Stated rather than silently absorbed.',
      evidence: [evidence(`file walk capped at ${MAX_SKILL_FILES}`, 'guard')],
      data: { truncated: true },
    }));
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Signal 3 — PINNED SPECIFICS
// ---------------------------------------------------------------------------

// Each pattern names what it extracts and whether a miss against the repo can
// mean anything. `diffable: false` kinds are collected for the report but can
// only ever come back `confirmed` or `unverifiable` — never `contradicted` —
// because absence of a literal in a repo is not evidence the literal is wrong.
const SPECIFIC_PATTERNS = Object.freeze([
  {
    kind: 'api-version',
    re: /\b([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+\/)(v\d+(?:(?:alpha|beta)\d+)?)\b/g,
    diffable: true,
    why: 'a group-qualified API version is exactly the pin that goes stale and gets hallucinated forward',
  },
  {
    kind: 'api-channel-version',
    re: /\bv\d+(?:alpha|beta)\d+\b/g,
    diffable: false,
    why: 'pre-GA API channel; graduates or disappears, but a bare token has no owner to diff against',
  },
  {
    kind: 'api-path',
    re: /\/(?:api|apis)\/[A-Za-z0-9._{}-]+(?:\/[A-Za-z0-9._{}-]+)*/g,
    diffable: true,
    why: 'a hard-coded route the service may have moved or versioned away',
  },
  {
    kind: 'dependency-pin',
    re: /"([@A-Za-z0-9._/-]+)"\s*:\s*"([~^]?\d+\.\d+\.\d+[\w.+-]*)"/g,
    diffable: true,
    capture: (m) => ({ value: `${m[1]}@${m[2]}`, name: m[1], version: m[2] }),
    why: 'a manifest pin the repo can contradict directly',
  },
  {
    kind: 'dependency-pin',
    re: /\b(?:npm\s+i(?:nstall)?|yarn\s+add|pnpm\s+add)\s+((?:@[\w.-]+\/)?[\w.-]+)@(\d+(?:\.\d+){0,2}[\w.+-]*)/g,
    diffable: true,
    capture: (m) => ({ value: `${m[1]}@${m[2]}`, name: m[1], version: m[2] }),
    why: 'an install command pinning a version the repo may already have moved past',
  },
  {
    kind: 'dependency-pin',
    re: /\b([A-Za-z][\w.-]*)==(\d+(?:\.\d+){0,2}[\w.+-]*)/g,
    diffable: true,
    capture: (m) => ({ value: `${m[1]}==${m[2]}`, name: m[1], version: m[2] }),
    why: 'a pip pin the repo may contradict',
  },
  {
    kind: 'model-id',
    re: /\b(?:claude|gpt|gemini|llama|qwen|mistral|deepseek|kimi|o\d)[\w.]*-[\w.-]*\d[\w.-]*/gi,
    diffable: true,
    weak: true,
    why: 'hard-coded model ids rot faster than anything else in a skill',
  },
  {
    kind: 'repo-path',
    // The leading `(?:^|[\s`'"(<])` is what keeps URLs out: inside
    // `https://host/a/b.md` the path is preceded by `/`, which is not in that
    // class, so no match starts there. Without it every documentation link
    // would be extracted and then reported as a missing repo file.
    re: /(?:^|[\s`'"(<])((?:[\w.-]+\/){1,6}[\w.-]+\.[A-Za-z0-9]{1,6})(?=$|[\s`'")>,;:])/gm,
    diffable: true,
    capture: (m) => ({ value: m[1] }),
    why: 'a path into the repo the skill instructs the agent to open',
  },
  {
    kind: 'version-literal',
    re: /\bv?\d+\.\d+\.\d+(?:[-+][\w.]+)?\b/g,
    diffable: false,
    why: 'a bare semver in prose — real if it matches the repo, undiffable if it does not',
  },
  {
    kind: 'parameter',
    re: /--[a-z][\w-]*[= ](?:"[^"\n]{1,60}"|'[^'\n]{1,60}'|[\w./:%-]+)/g,
    diffable: false,
    why: 'a hard-coded flag value; may belong to a tool outside this repo',
  },
  {
    kind: 'env-var',
    re: /\b([A-Z][A-Z0-9_]{2,})=([\w./:@-]+)/g,
    diffable: false,
    capture: (m) => ({ value: `${m[1]}=${m[2]}`, name: m[1] }),
    why: 'a hard-coded environment value',
  },
]);

export function extractPinnedSpecifics(skill, options = {}) {
  const text = skill.text ?? '';
  const fences = fenceRanges(text);
  const inFence = (index) => fences.some((fence) => index >= fence.start && index <= fence.end);
  const limit = options.maxSpecifics ?? MAX_SPECIFICS;

  const found = new Map();
  let truncated = false;
  for (const pattern of SPECIFIC_PATTERNS) {
    const re = new RegExp(pattern.re.source, pattern.re.flags);
    for (let match = re.exec(text); match != null; match = re.exec(text)) {
      if (match[0].length === 0) { re.lastIndex += 1; continue; }
      const captured = pattern.capture ? pattern.capture(match) : { value: match[0] };
      if (!captured.value) continue;
      const value = captured.value.trim();
      const key = `${pattern.kind}:${value}`;
      const existing = found.get(key);
      if (existing) { existing.occurrences += 1; continue; }
      if (found.size >= limit) { truncated = true; continue; }
      found.set(key, {
        kind: pattern.kind,
        value,
        ...captured,
        stem: pattern.kind === 'api-version' ? match[1] : null,
        diffable: pattern.diffable === true,
        weak: pattern.weak === true,
        why: pattern.why,
        line: lineAt(text, match.index),
        inCodeBlock: inFence(match.index),
        occurrences: 1,
      });
    }
  }

  return { signal: 'pinned-specifics', specifics: [...found.values()], truncated };
}

// ---------------------------------------------------------------------------
// Repo index and the diff
// ---------------------------------------------------------------------------

// Tests inject `options.files` (an array of {path, text}) instead of touching
// disk. `skipPaths` MUST include the skill's own directory when the skill lives
// inside the repo: indexing the skill would make every one of its pins "confirm"
// itself and the whole staleness signal would silently return all-clear.
export async function buildRepoIndex(repoRoot, options = {}) {
  if (repoRoot == null) return null;
  const root = isAbsolute(repoRoot) ? repoRoot : resolvePath(repoRoot);
  if (Array.isArray(options.files)) {
    return indexFrom(root, options.files.map((file) => ({
      path: file.path,
      relativePath: toPosix(file.relativePath ?? (isAbsolute(file.path) ? relative(root, file.path) : file.path)),
      text: file.text,
    })), false);
  }

  let info;
  try {
    info = await stat(root);
  } catch (error) {
    // An explicit repoRoot that does not exist is a caller error, and quietly
    // degrading to "unverifiable" would hide a broken invocation behind a
    // clean-looking report.
    throw new Error(`audit: repoRoot ${root} cannot be read: ${error.message}`, { cause: error });
  }
  if (!info.isDirectory()) throw new Error(`audit: repoRoot ${root} is not a directory`);

  const skip = new Set(options.skipPaths ?? []);
  const { files, truncated } = await walk(root, { maxFiles: options.maxFiles ?? MAX_REPO_FILES, skipPaths: skip });
  const loaded = [];
  for (const path of files) {
    if ([...skip].some((skipped) => path === skipped || path.startsWith(`${skipped}${sep}`))) continue;
    const file = await readTextFile(path);
    if (file == null) continue;
    loaded.push({ path, relativePath: toPosix(relative(root, path)), text: file.text });
  }
  return indexFrom(root, loaded, truncated);
}

function indexFrom(root, files, truncated) {
  const byRelative = new Map();
  const byBasename = new Map();
  const topLevel = new Set();
  for (const file of files) {
    byRelative.set(file.relativePath, file);
    const base = basename(file.relativePath);
    if (!byBasename.has(base)) byBasename.set(base, []);
    byBasename.get(base).push(file.relativePath);
    const [first] = file.relativePath.split('/');
    if (first) topLevel.add(first);
  }
  let manifest = null;
  const manifestFile = byRelative.get('package.json');
  if (manifestFile) {
    try {
      manifest = JSON.parse(manifestFile.text);
    } catch {
      manifest = null; // an unparseable manifest yields no dependency evidence, not a fake one
    }
  }
  return { root, files, byRelative, byBasename, topLevel, manifest, truncated };
}

function searchLiteral(index, literal, limit = 3) {
  const hits = [];
  for (const file of index.files) {
    const at = file.text.indexOf(literal);
    if (at < 0) continue;
    hits.push({ path: file.relativePath, line: lineAt(file.text, at) });
    if (hits.length >= limit) break;
  }
  return hits;
}

function searchPattern(index, re, limit = 3) {
  const hits = [];
  for (const file of index.files) {
    const pattern = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (let match = pattern.exec(file.text); match != null && hits.length < limit; match = pattern.exec(file.text)) {
      hits.push({ path: file.relativePath, line: lineAt(file.text, match.index), matched: match[0] });
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Leading range operators are stripped here so `^5.0.0` parses to 5.0.0 and the
// caller can apply the operator's semantics itself. Without this every caret
// and tilde range in a real package.json failed to parse and every dependency
// pin came back `unverifiable` — a silent all-clear, the worst failure this
// module can have.
function parseSemver(value) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(value ?? '').replace(/^[\sv=^~<>]+/, ''));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) };
}

// Returns true / false / null. `null` means "this range is beyond what a
// zero-dependency comparator can decide" — the caller must then report
// `unverifiable`, never assume a mismatch.
function rangeAccepts(range, version) {
  const wanted = parseSemver(version);
  if (wanted == null) return null;
  const raw = String(range ?? '').trim();
  if (raw === '' || /[|\s]|^(?:\*|latest|workspace:|file:|git|https?:|npm:)/i.test(raw)) return null;
  const base = parseSemver(raw);
  if (base == null) return null;
  if (raw.startsWith('^')) {
    if (base.major > 0) return wanted.major === base.major && compareSemver(wanted, base) >= 0;
    if (base.minor > 0) return wanted.major === 0 && wanted.minor === base.minor && compareSemver(wanted, base) >= 0;
    return compareSemver(wanted, base) === 0;
  }
  if (raw.startsWith('~')) {
    return wanted.major === base.major && wanted.minor === base.minor && wanted.patch >= base.patch;
  }
  if (raw.startsWith('>=')) return compareSemver(wanted, base) >= 0;
  if (raw.startsWith('>')) return compareSemver(wanted, base) > 0;
  if (/^[<=]/.test(raw)) return null; // upper bounds and pinned-old ranges need real semver semantics
  return compareSemver(wanted, base) === 0;
}

function compareSemver(a, b) {
  return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

function manifestVersion(manifest, name) {
  if (manifest == null) return null;
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const range = manifest[field]?.[name];
    if (typeof range === 'string') return { range, field };
  }
  return null;
}

function diffDependency(specific, index) {
  const declared = manifestVersion(index.manifest, specific.name);
  if (declared == null) {
    return {
      status: 'unverifiable',
      confidence: null,
      evidence: [evidence(
        index.manifest == null
          ? 'no readable package.json in the repo'
          : `${specific.name} is not a dependency of this repo — the pin may be advice to add it`,
        'repo',
      )],
    };
  }
  const accepted = rangeAccepts(declared.range, specific.version);
  if (accepted === null) {
    return {
      status: 'unverifiable',
      confidence: null,
      evidence: [evidence(`repo declares ${specific.name}@${declared.range} — range not comparable without a semver resolver`, `repo:package.json (${declared.field})`)],
    };
  }
  if (accepted) {
    return {
      status: 'confirmed',
      confidence: 'strong',
      evidence: [evidence(`repo declares ${specific.name}@${declared.range}, which accepts ${specific.version}`, `repo:package.json (${declared.field})`)],
    };
  }
  return {
    status: 'contradicted',
    confidence: 'strong',
    evidence: [evidence(`skill pins ${specific.name}@${specific.version}; repo declares ${declared.range}`, `repo:package.json (${declared.field})`)],
  };
}

function diffRepoPath(specific, index) {
  const path = specific.value.replace(/^\.\//, '');
  const [first] = path.split('/');
  // Only paths rooted in a directory this repo actually has are treated as
  // claims ABOUT this repo. Everything else is illustrative and undiffable —
  // this gate is what keeps the staleness signal from firing on examples.
  if (!index.topLevel.has(first)) {
    return {
      status: 'unverifiable',
      confidence: null,
      evidence: [evidence(`"${first}/" is not a top-level directory of the repo — path is not a claim about this repo`, 'repo')],
    };
  }
  if (index.byRelative.has(path)) {
    return { status: 'confirmed', confidence: 'strong', evidence: [evidence(`${path} exists`, `repo:${path}`)] };
  }
  const moved = index.byBasename.get(basename(path)) ?? [];
  if (moved.length > 0) {
    return {
      status: 'contradicted',
      confidence: 'strong',
      evidence: [evidence(`${path} does not exist; ${basename(path)} is at ${moved.slice(0, 3).join(', ')}`, `repo:${moved[0]}`)],
    };
  }
  return {
    status: 'contradicted',
    confidence: 'strong',
    evidence: [evidence(`${path} does not exist anywhere in the repo, though "${first}/" does`, 'repo')],
  };
}

function diffVersioned(specific, index) {
  const hits = searchLiteral(index, specific.value);
  if (hits.length > 0) {
    return {
      status: 'confirmed',
      confidence: 'strong',
      evidence: hits.map((hit) => evidence(`present in the repo`, `repo:${hit.path}:${hit.line}`)),
    };
  }
  if (specific.stem) {
    const siblings = searchPattern(index, new RegExp(`${escapeRe(specific.stem)}v\\d+(?:(?:alpha|beta)\\d+)?`));
    if (siblings.length > 0) {
      const seen = [...new Set(siblings.map((hit) => hit.matched))];
      return {
        status: 'contradicted',
        confidence: 'strong',
        evidence: [
          evidence(`repo never mentions ${specific.value}`, 'repo'),
          ...siblings.map((hit) => evidence(`repo uses ${hit.matched}`, `repo:${hit.path}:${hit.line}`)),
          evidence(`same API group at a different version: ${seen.join(', ')}`, 'repo'),
        ],
      };
    }
  }
  return {
    status: 'unverifiable',
    confidence: null,
    evidence: [evidence('not found in the repo, and no same-family value found to contradict it — absence is not staleness', 'guard')],
  };
}

function diffModelId(specific, index) {
  const hits = searchLiteral(index, specific.value);
  if (hits.length > 0) {
    return { status: 'confirmed', confidence: 'strong', evidence: hits.map((hit) => evidence('present in the repo', `repo:${hit.path}:${hit.line}`)) };
  }
  const family = /^([A-Za-z]+)/.exec(specific.value)?.[1];
  if (family) {
    const siblings = searchPattern(index, new RegExp(`\\b${escapeRe(family)}[\\w.]*-[\\w.-]*\\d[\\w.-]*`, 'i'));
    const others = siblings.filter((hit) => hit.matched !== specific.value);
    if (others.length > 0) {
      return {
        status: 'contradicted',
        // Weak on purpose: a repo can legitimately reference several models,
        // so this is a prompt to check, not proof of a stale pin.
        confidence: 'weak',
        evidence: [
          evidence(`repo never mentions ${specific.value}`, 'repo'),
          ...others.slice(0, 3).map((hit) => evidence(`repo uses ${hit.matched}`, `repo:${hit.path}:${hit.line}`)),
        ],
      };
    }
  }
  return {
    status: 'unverifiable',
    confidence: null,
    evidence: [evidence('model id absent from the repo and no same-family id present to contradict it', 'guard')],
  };
}

export function diffPinnedSpecifics(specifics, index) {
  if (index == null) {
    return specifics.map((specific) => ({
      ...specific,
      status: 'unverifiable',
      confidence: null,
      evidence: [evidence('no repository supplied — the staleness diff did not run', 'guard')],
    }));
  }
  return specifics.map((specific) => {
    let result;
    if (!specific.diffable) {
      const hits = searchLiteral(index, specific.value);
      result = hits.length > 0
        ? { status: 'confirmed', confidence: 'weak', evidence: hits.map((hit) => evidence('present in the repo', `repo:${hit.path}:${hit.line}`)) }
        : { status: 'unverifiable', confidence: null, evidence: [evidence(`${specific.kind} has no owning identifier to diff against — absence proves nothing`, 'guard')] };
    } else if (specific.kind === 'dependency-pin') {
      result = diffDependency(specific, index);
    } else if (specific.kind === 'repo-path') {
      result = diffRepoPath(specific, index);
    } else if (specific.kind === 'model-id') {
      result = diffModelId(specific, index);
    } else {
      result = diffVersioned(specific, index);
    }
    return { ...specific, ...result };
  });
}

function pinnedFindings(diffed, { index, truncated }) {
  const findings = [];
  const contradicted = diffed.filter((specific) => specific.status === 'contradicted');

  for (const specific of contradicted.slice(0, 20)) {
    findings.push(finding({
      id: `pinned.stale.${specific.kind}.${specific.value}`,
      signal: 'pinned-specifics',
      severity: specific.confidence === 'strong' ? 'high' : 'medium',
      summary: `Pinned ${specific.kind} "${specific.value}" is contradicted by the repo`,
      reason: 'This is the one content signal with a documented causal harm mechanism: the agent copies the '
        + 'stale pin, hallucinates an API that no longer exists, and produces a worse answer than an '
        + 'unskilled agent reasoning from first principles.'
        + (specific.confidence === 'weak' ? ' Flagged weak — check it; a repo may legitimately carry several values.' : ''),
      evidence: [
        evidence(`skill says "${specific.value}"${specific.inCodeBlock ? ' inside a code block' : ''}${specific.occurrences > 1 ? ` (${specific.occurrences}x)` : ''}`, `SKILL.md:${specific.line}`),
        ...specific.evidence,
      ],
      data: { kind: specific.kind, value: specific.value, status: specific.status, confidence: specific.confidence, inCodeBlock: specific.inCodeBlock },
    }));
  }
  if (contradicted.length > 20) {
    findings.push(finding({
      id: 'pinned.stale.overflow',
      signal: 'pinned-specifics',
      severity: 'high',
      summary: `${contradicted.length - 20} further contradicted pins not listed individually`,
      reason: 'Listing is capped for readability; the count is not.',
      evidence: contradicted.slice(20).map((specific) => evidence(`${specific.kind} "${specific.value}"`, `SKILL.md:${specific.line}`)),
      data: { additional: contradicted.length - 20 },
    }));
  }

  if (index == null) {
    findings.push(finding({
      id: 'pinned.not-diffed',
      signal: 'pinned-specifics',
      severity: diffed.length > 0 ? 'medium' : 'info',
      summary: `${diffed.length} pinned specific(s) extracted, none diffed — no repoRoot supplied`,
      reason: 'The staleness diff is the highest-value part of the static audit and it did not run. These '
        + 'pins are neither confirmed nor stale; they are unchecked, which is not the same as clean.',
      evidence: diffed.slice(0, 10).map((specific) => evidence(`${specific.kind} "${specific.value}"`, `SKILL.md:${specific.line}`)),
      data: { extracted: diffed.length, diffed: 0 },
    }));
  } else if (contradicted.length === 0 && diffed.length > 0) {
    const confirmed = diffed.filter((specific) => specific.status === 'confirmed').length;
    const unverifiable = diffed.length - confirmed;
    findings.push(finding({
      id: 'pinned.clean',
      signal: 'pinned-specifics',
      severity: 'info',
      summary: `No pinned specific contradicted by the repo (${confirmed} confirmed, ${unverifiable} unverifiable)`,
      reason: 'Unverifiable is not clean: those values have no counterpart in the repo, so the diff can say '
        + 'nothing about them either way. Only the confirmed count is positive evidence.',
      evidence: [
        evidence(`${confirmed} pins matched repo content`, 'repo'),
        evidence(`${unverifiable} pins had nothing in the repo to compare against`, 'repo'),
      ],
      data: { confirmed, unverifiable, contradicted: 0 },
    }));
  }

  if (truncated) {
    findings.push(finding({
      id: 'pinned.truncated',
      signal: 'pinned-specifics',
      severity: 'info',
      summary: `Extraction capped at ${MAX_SPECIFICS} distinct specifics`,
      reason: 'Counts are lower bounds. Stated rather than silently absorbed.',
      evidence: [evidence(`cap ${MAX_SPECIFICS}`, 'guard')],
      data: { truncated: true },
    }));
  }
  if (index?.truncated) {
    findings.push(finding({
      id: 'pinned.repo-truncated',
      signal: 'pinned-specifics',
      severity: 'info',
      summary: `Repo index capped at ${MAX_REPO_FILES} files — "not found in the repo" is weaker than usual`,
      reason: 'A capped index can miss the file that would have confirmed a pin, biasing results toward '
        + 'unverifiable. Disclosed rather than corrected.',
      evidence: [evidence(`repo walk capped at ${MAX_REPO_FILES} files`, 'guard')],
      data: { repoTruncated: true },
    }));
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Signal 4 — CONCRETE TEMPLATE vs ABSTRACT GUIDANCE
// ---------------------------------------------------------------------------

const IMPERATIVE_RE = /^\s*(?:\d+[.)]\s+|[-*]\s+)?(?:always|never|you must|do not|don'?t|ensure that|copy|paste|run|add the following|use exactly)\b/gim;
const CRITERIA_RE = /\b(?:consider|depends on|trade-?off|prefer|when (?:in doubt|the|you|it)|if the|rather than|weigh|judgement|judgment|decide whether)\b/gi;
const TEMPLATE_BLOCK_LINES = 15;

// Cut points below are skillrent's own, not the source data's. What the source
// data supports is the direction: every skill that ACTIVELY DEGRADED
// performance was a concrete opinionated template. So the classification is
// reported with its raw measurements attached, and the caller can disagree.
export function assessShape(skill) {
  const body = skill.body ?? skill.text ?? '';
  const structure = analyzeStructure(body);
  const imperatives = (body.match(IMPERATIVE_RE) ?? []).length;
  const criteria = (body.match(CRITERIA_RE) ?? []).length;
  const templateBlocks = structure.fences.filter((fence) => fence.lines >= TEMPLATE_BLOCK_LINES);

  let shape;
  if (structure.codeRatio >= 0.25 || (templateBlocks.length >= 2 && imperatives >= 5)) {
    shape = 'concrete-template';
  } else if (structure.codeRatio < 0.10 && criteria >= imperatives) {
    shape = 'abstract-guidance';
  } else {
    shape = 'mixed';
  }

  return {
    signal: 'shape',
    shape,
    codeRatio: Number(structure.codeRatio.toFixed(3)),
    codeLines: structure.codeLines,
    lineCount: structure.lineCount,
    imperatives,
    criteria,
    templateBlocks: templateBlocks.map((fence) => ({ lang: fence.lang, lines: fence.lines, line: lineAt(body, fence.start) })),
    cutPoints: { concreteCodeRatio: 0.25, abstractCodeRatio: 0.10, templateBlockLines: TEMPLATE_BLOCK_LINES, basis: 'skillrent convention, not measured' },
    why: 'Every skill that actively degraded performance in the source data was a concrete opinionated '
      + 'template. Abstract guidance was not observed to harm; templates were.',
  };
}

function shapeFindings(shape) {
  if (shape.shape === 'concrete-template') {
    return [finding({
      id: 'shape.concrete-template',
      signal: 'shape',
      severity: 'high',
      summary: `Reads as a concrete opinionated template (${(shape.codeRatio * 100).toFixed(0)}% code lines, ${shape.imperatives} imperative directives)`,
      reason: 'Every skill that actively degraded performance in the source data was a concrete opinionated '
        + 'template. That is a base rate over the harmful cases, not a prediction that this skill harms — '
        + 'it is the reason to spend runs on this one rather than on an abstract-guidance skill.',
      evidence: [
        evidence(`${shape.codeLines}/${shape.lineCount} lines are inside code fences`, 'SKILL.md'),
        evidence(`${shape.imperatives} imperative directives vs ${shape.criteria} judgement/criteria phrases`, 'SKILL.md'),
        ...shape.templateBlocks.slice(0, 3).map((block) => evidence(`${block.lines}-line ${block.lang ?? 'unlabelled'} block to copy`, `SKILL.md:${block.line}`)),
        evidence('classification cut points are skillrent conventions; the raw counts above are the actual measurement', 'guard'),
      ],
      data: { shape: shape.shape, codeRatio: shape.codeRatio, imperatives: shape.imperatives, criteria: shape.criteria },
    })];
  }
  return [finding({
    id: `shape.${shape.shape}`,
    signal: 'shape',
    severity: 'info',
    summary: `Reads as ${shape.shape} (${(shape.codeRatio * 100).toFixed(0)}% code lines, ${shape.imperatives} imperatives / ${shape.criteria} criteria phrases)`,
    reason: shape.shape === 'abstract-guidance'
      ? 'Abstract guidance was not among the shapes observed to actively degrade performance. That is an '
        + 'absence of harm in the source data, not evidence of benefit.'
      : 'Neither clearly a template nor clearly guidance. The template harm prior applies only partially.',
    evidence: [
      evidence(`${shape.codeLines}/${shape.lineCount} lines inside code fences`, 'SKILL.md'),
      evidence(`${shape.imperatives} imperatives vs ${shape.criteria} criteria phrases`, 'SKILL.md'),
    ],
    data: { shape: shape.shape, codeRatio: shape.codeRatio },
  })];
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

// Everything a zero-run pass cannot know. Emitted as data AND as an info
// finding, because a caller that prints only findings must still be told that
// cost was not measured rather than left to infer it from the byte count.
function unmeasured() {
  return [
    {
      quantity: 'rho — trajectory-token overhead',
      value: null,
      why: 'Requires paired runs. Measured overhead ran -77.6%..+450.8% with no consistent correlation to '
        + 'correctness, and is decoupled from file size by ~500x. No static reading of this skill can estimate it.',
      howToMeasure: 'skillrent measure <skill> -K 8 -n 3',
    },
    {
      quantity: 'p0 — per-task baseline pass rate',
      value: null,
      why: 'The headroom denominator. Without it a +1.2pp and a +16.6pp result are indistinguishable.',
      howToMeasure: 'skillrent probe --n 5',
    },
    {
      quantity: 'delta — outcome effect',
      value: null,
      why: 'Needs the outcome arm. The static signals here are priors over populations of skills; none of '
        + 'them measures what THIS skill does to THIS task set.',
      howToMeasure: 'skillrent adjudicate <skill>',
    },
    {
      quantity: 'invocation rate',
      value: null,
      why: 'Transcript archaeology, not static text. A NEVER-FIRED skill is condemned at zero runs, but only '
        + 'the ledger can say so.',
      howToMeasure: 'skillrent watch --install',
    },
  ];
}

export async function auditSkill(skillPath, options = {}) {
  const skill = options.skill ?? await loadSkill(skillPath, options);

  // The skill's own directory is excluded from the repo index; without this a
  // skill checked into the repo it documents confirms every one of its own
  // pins and the staleness signal returns a silent all-clear.
  const index = options.repoIndex !== undefined
    ? options.repoIndex
    : await buildRepoIndex(options.repoRoot ?? null, {
      ...options,
      skipPaths: [...(options.skipPaths ?? []), skill.root],
    });

  const provenance = assessProvenance(skill);
  const size = assessSizeAndFocus(skill, options);
  const extracted = extractPinnedSpecifics(skill, options);
  const diffed = diffPinnedSpecifics(extracted.specifics, index);
  const shape = assessShape(skill);

  const findings = [
    ...provenanceFindings(provenance),
    ...sizeFindings(size),
    ...pinnedFindings(diffed, { index, truncated: extracted.truncated }),
    ...shapeFindings(shape),
  ];

  // The documented harm path, stated as one finding because its two halves are
  // much worse together: a stale pin the agent is told to copy verbatim.
  const strongStale = diffed.filter((specific) => specific.status === 'contradicted' && specific.confidence === 'strong');
  const copyable = strongStale.filter((specific) => specific.inCodeBlock);
  if (shape.shape === 'concrete-template' && copyable.length > 0) {
    findings.push(finding({
      id: 'combined.stale-template',
      signal: 'combined',
      severity: 'critical',
      summary: `${copyable.length} stale pin(s) sit inside copy-me code blocks of a concrete template`,
      reason: 'This is the full documented harm mechanism in one place: the shape that was present in every '
        + 'actively-degrading skill, carrying a specific the repo already contradicts, in a block written '
        + 'to be copied verbatim. The agent adopts the dead value instead of reasoning from first principles.',
      evidence: copyable.slice(0, 5).map((specific) => evidence(`"${specific.value}" (${specific.kind}) in a code block`, `SKILL.md:${specific.line}`)),
      data: { staleInCodeBlocks: copyable.length, shape: shape.shape },
    }));
  }

  const notMeasured = unmeasured();
  findings.push(finding({
    id: 'cost.unmeasured',
    signal: 'cost',
    severity: 'info',
    summary: 'Run cost is UNMEASURED — this audit executed nothing',
    reason: 'A static pass can rank priors; it cannot price a skill. Reporting bytes as if they were cost '
      + 'would be wrong by roughly 500x, and every length figure above carries that warning.',
    evidence: [
      evidence(SIZE_IS_NOT_COST, 'guard'),
      ...notMeasured.map((item) => evidence(`${item.quantity}: null — ${item.howToMeasure}`, 'unmeasured')),
    ],
    data: { trajectoryTokens: null, bytes: skill.bytes },
  }));

  findings.sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id));

  return {
    tool: 'skillrent audit',
    tier: 'T0',
    runs: 0,
    generatedAt: options.now ?? new Date().toISOString(),
    skill: {
      name: skill.name,
      description: skill.description,
      root: skill.root,
      entryPath: skill.entryPath,
      bundleSha: skill.bundleSha,
      bytes: skill.bytes,
      bytesNote: SIZE_IS_NOT_COST,
      moduleCount: 1 + skill.modules.length,
      modules: skill.modules.map((module) => module.relativePath),
      assets: skill.assets.map((asset) => asset.relativePath),
    },
    repo: index == null
      ? { root: null, indexed: 0, note: 'No repoRoot supplied — every pinned specific is unverifiable, which is not the same as clean.' }
      : { root: index.root, indexed: index.files.length, truncated: index.truncated === true, manifest: index.manifest != null },
    signals: { provenance, sizeAndFocus: size, pinnedSpecifics: { ...extracted, specifics: diffed }, shape },
    findings,
    unmeasured: notMeasured,
    score: null,
    scoreNote: 'Deliberately absent. A single number invites the caller to skip the evidence, which is the '
      + 'failure mode this tool exists to prevent. Read `findings`.',
  };
}
