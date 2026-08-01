# skillrent

**Most agent skills can be condemned or acquitted without running anything.**

Three questions hide inside "is this skill any good?", and they cost wildly
different amounts to answer:

| Question | Cost |
|---|---|
| What does it charge? | ~48 runs |
| Could **any** achievable help repay that charge? | arithmetic, **0 runs** |
| Does it actually help? | 150–900 runs, usually unaffordable |

`skillrent` asks them in that order and stops the moment the answer is settled.
This build ships the zero-run half — the part that settles most skills — and
refuses to guess at the rest.

```text
$ skillrent economics service-mesh-observability --p0 24/24 --rho 4.508

ARITHMETIC   (Delta* = p0 * rho  vs  H = 1 - p0)
  break-even improvement    +450.8pp
  available headroom        +0.0pp
  max survivable rho        +0.0%

VERDICT   CONDEMNED
  needs +450.8pp to break even against +0.0pp of headroom at rho=+450.8%,
  p0=100.0%. Impossible across the whole confidence region, so the pass rate
  need never be measured.
```

Node 18+, ESM, **zero runtime dependencies**.

## Why

The two headline skill benchmarks look contradictory and aren't.
SWE-Skills-Bench: **+1.2pp on an 89.8% baseline**. SkillsBench: **+16.6pp on
33.9%**. Convert to normalized gain `g = Δ/(1−p₀)` — the share of available
headroom actually captured — and they become **11.8% vs 25.1%**: same sign,
factor 1.6, not factor 14.

The apparent null is worse than that. It rests on **b=10, c=3 flipped tasks out
of 565** (McNemar p=0.092), and at 1 run/arm over ~11 tasks per skill the
instrument cannot express anything smaller than **9.1pp per skill** — eight
times its own headline effect. "39 of 49 skills yield zero" is a quantization
artifact. That is a **non-result, not a null result**.

Meanwhile the cost side is unambiguous and cheap. Trajectory-token overhead ran
**−77.6% to +450.8%**, *entirely within the 24 skills that scored 100% in both
arms*, with no consistent correlation to correctness. Sixteen of those 24 burned
>5% extra tokens for provably nothing.

So: price the skill first, ask whether any achievable gain could repay the
price, and only then — rarely — spend the runs.

```mermaid
flowchart TD
  A[skill] --> B[audit<br/>0 runs]
  B --> C[power<br/>0 runs<br/>what could this design even detect?]
  C --> D{break-even<br/>Delta* = p0 · rho<br/>vs headroom H = 1 - p0}
  D -->|Delta* > H| E[CONDEMNED<br/>pass rate never measured]
  D -->|Delta* <= H| F[SURVIVABLE<br/>not KEEP — only 'possible']
  D -->|region straddles| G[CANNOT-YET-TELL<br/>+ exact runs to resolve]
  E --> H[non-inferiority guard<br/>mandatory before acting]
```

## The arithmetic

Rank on cost per **success**, not cost per attempt. Control spends `C` per
attempt at pass rate `p₀`, so `C/p₀` per success. Treatment spends `C(1+ρ)` at
`p₀+Δ`. Parity gives the break-even improvement:

```text
Δ* = p₀ · ρ
```

Available headroom is `H = 1 − p₀`. The skill is arithmetically impossible when
the improvement it must buy exceeds the headroom that exists to supply it:

```text
Δ* > H   ⟺   ρ > (1 − p₀)/p₀
```

| p₀ | 0.95 | 0.90 | 0.80 | 0.50 | 0.34 |
|---|---|---|---|---|---|
| max survivable ρ | +5.3% | +11.1% | +25% | +100% | +194% |

A skill on 90%-baseline tasks may spend **11.1% more tokens**, ever. Beyond
that, no achievable improvement pays for it — and you never have to measure
whether it improves anything.

`Δ*` is monotone in `ρ`, which is why it is used instead of a cost-efficiency
ratio `CE = ΔP/ρ`. `CE` sign-breaks when `ρ < 0`: in the source data it ranked
the single best skill (+30pp for 34.8% **fewer** tokens) worst of all winners,
because a negative denominator flips the ordering.

## How it decides

```mermaid
flowchart TD
    A[a skill] --> B["<b>audit</b> — static pass<br/>provenance · size · pinned specifics<br/><i>0 runs</i>"]
    B --> C{"is ρ known?"}
    C -- no --> D["report it as <b>UNMEASURED</b><br/>and say what would measure it"]
    C -- yes --> E["<b>economics</b><br/>Δ* = p₀·ρ  vs  H = 1−p₀<br/><i>0 runs</i>"]
    E --> F{"ρ &gt; (1−p₀)/p₀ ?"}
    F -- yes --> G["<b>CONDEMNED</b><br/>no achievable gain repays the cost"]
    F -- no --> H["<b>power</b> — what could this<br/>design even detect?<br/><i>0 runs</i>"]
    H --> I{"target effect above<br/>instrument resolution?"}
    I -- no --> J["<b>refuse to measure</b><br/>a design that returns zero<br/>regardless of the truth"]
    I -- yes --> K["spend the runs<br/><i>not in this build</i>"]
    G --> L[["<b>verdict</b> — combines the above,<br/>and always states what it does not know"]]
    D --> L
    J --> L
    K --> L
```

The two branches that terminate early — `CONDEMNED` and *refuse to measure* —
are the point. Both are reached without executing a skill even once.

## Install

```sh
git clone https://github.com/jhammant/skillrent.git
cd skillrent
npm link
skillrent --version
```

No install step fetches anything: there are no dependencies to fetch.

### 60-second tour

```sh
# 1. What could my planned experiment even detect?
skillrent power --tasks 11 --reps 1 --target-delta 0.012

# 2. Can this skill's overhead ever repay itself?
skillrent economics my-skill --p0 18/20 --rho 0.35

# 3. What do the static signals say about everything installed?
skillrent audit --all --repo ~/dev/my-project

# 4. What do we actually know — and not know?
skillrent verdict my-skill
```

Start with `power`. If your design can't express the effect you're chasing, the
other three answers don't matter yet.

## Commands

```text
skillrent audit [<skill|path> | --all] [--repo <path>] [--set-size <n>]
    [--skills <dir>] [--min-severity <info|low|medium|high|critical>] [--json]
skillrent economics <skill> --p0 <k/n> --rho <fraction>
    [--p0-runs <n>] [--rho-lo <f> --rho-hi <f>] [--json]
skillrent verdict [<skill|path> | --all] [--ledger <path>] [--repo <path>]
    [--p0 <k/n>] [--rho <fraction>] [--skills <dir>] [--json]
skillrent power --tasks <n> --reps <n> [--sigma-run <s>] [--target-delta <d>]
    [--p0 <rate>] [--alpha <a>] [--power <p>]
    [--psi <r> | --psi-discordant <k> --psi-pairs <n>] [--json]
```

Every command takes `--json`. Every command executes **zero runs**.

### `audit` — the static pass

Four signals, each carrying its own evidence: **provenance** (the strongest
cheap prior — model-self-generated skills measured net negative at −8.1, −11.3
and −11.5pp), **size and focus**, **pinned specifics diffed against your repo**,
and **shape** (every skill that actively degraded performance in the source data
was a concrete opinionated template).

```text
$ skillrent audit --all --min-severity high

  SKILL            CRIT  HIGH   MED   LOW  INFO  STALE  SHAPE               PROVENANCE
  agentic-qa          0     0     1     1     3      ?  mixed               expert-curated (weak)
  local-llm           0     0     2     1     2      ?  abstract-guidance   unknown (none)
  taxiql              0     1     1     1     3      ?  abstract-guidance   expert-curated (strong)
  STALE is "?" for every skill: no --repo was supplied, so pinned specifics
  are unchecked, which is not the same as clean.
```

Pass `--repo <path>` and the pinned-specifics diff runs: every version, flag,
path and API constant the skill pins is checked against the repository it claims
to describe. That is the one content signal with a documented causal harm
mechanism — copy a stale `v1beta1` into a code block, the agent hallucinates a
CRD field, and the *unskilled* agent that reasoned from first principles wins.

**There is no score.** A single number lets you skip the evidence, which is the
failure this tool exists to prevent.

### `power` — what could this design even detect?

Runnable **before any measurement**, and the headline defence against reporting
a quantization artifact as a finding:

```text
$ skillrent power --tasks 11 --reps 1 --target-delta 0.012

MINIMUM DETECTABLE EFFECT   +9.1pp
  A true effect smaller than +9.1pp cannot be expressed by this design. It
  renders as EXACTLY ZERO. A column of zeros from a design like this is a
  quantization artifact, not a null result — read it as "not measured", never
  as "no effect".

  binding floor     quantization
  quantization      per task +100.0pp, per skill +9.1pp
  sampling noise    not computed — sigmaRun not supplied: run `calibrate` —
                    an assumed sigma is not a measurement

TARGET EFFECT   +1.2pp
  expressible       NO — below instrument resolution
  floor / target    7.6x
```

That is the published benchmark's own design, and its own headline effect.

`σ_run` is never defaulted. Without it the sampling-noise floor is reported as
**absent, not zero**, and the resolution shown is labelled a lower bound.

Add `--p0` and `--target-delta` together and it prices the campaign:

```text
  binary endpoint   310 runs (155 pairs)
  graded endpoint   300 runs (50 tasks x 3 reps x 2 arms)
```

### `economics` — the impossibility test

```sh
skillrent economics my-skill --p0 18/20 --rho 0.05
```

`--p0` takes **successes/runs**, not a bare rate. A rate with no denominator has
no confidence interval, and condemning a skill on one would drop it for sampling
noise — the mirror image of the benchmark error this tool exists to stop. The
CLI refuses the bare form and says how to fix it.

Because the impossibility margin `p₀(1+ρ)−1` is monotone in both arguments, the
whole confidence region is covered by two corners: condemn only if even the
skill's best case fails, acquit only if even its worst case survives. Anything
between is `CANNOT-YET-TELL`, printed with the exact number of extra baseline
runs that would settle it.

`SURVIVABLE` is **not** `KEEP`. It says a paying improvement is arithmetically
possible, not that one exists.

### `verdict` — and what it does not know

```text
$ skillrent verdict local-llm

MEASURED EVIDENCE
  ledger              .skillrent/ledger.jsonl — not found
  p0 (pass rate)      NOT MEASURED — no ledger rows for this skill
  rho (token cost)    NOT MEASURED — no ledger rows for this skill
  delta (benefit)     NOT MEASURED — no outcome arm is analysed in this build

LADDER
  0 NEVER-FIRED     not-evaluable
      needs invocation counts across >=100 sessions …
  1 UNTESTABLE      not-evaluable
      the rung asks whether >=8 tasks sit in the live band 0.10 < p0 < 0.90;
      only 0 task(s) have baseline runs
  2 CONDEMNED       not-evaluable
      needs both p0 and rho …
  …

VERDICT   INSUFFICIENT-EVIDENCE

WHAT THIS DOES NOT KNOW
  p0 — baseline pass rate on your tasks: UNKNOWN
      would take: at least 5 no-skill runs per task across >=8 tasks
  rho — trajectory-token overhead: UNKNOWN
      would take: ~48 paired runs resolves rho to about +/-87%
  delta — whether the skill actually helps: UNKNOWN
      would take: ~16 runs for delta=0.15 on the graded endpoint; ~374 at
      delta=0.20 on the binary one; ~18,600 at delta=0.012 on a 0.90 baseline
```

`verdict` **always** states what it does not know. If the pass rate was never
measured it says so and reports what measuring it would take. A static signal is
never rendered as a measured result, and a blank is never rendered as a zero.

If a ledger exists, `verdict` reads it and refuses to pool rows that mix
`model`, `harness`, `effort`, `skill_sha` or `manifest_hash` — benefit is
inverted-U in model capability, the same model on a different harness moves
outcomes ~8pp, and a revised skill is a different skill. It reports the mixture
instead of averaging it away.

`p₀` is derived only from **binary** control rows. A graded score of 4/6 is the
primary effect-size endpoint but it is not a pass rate, and it is never
converted into one. `ρ` is computed only over tasks present in **both** arms; an
unpaired total is a statement about task mix, not about the skill.

## Not in this build

Deliberately absent, not stubbed:

```text
probe  measure  adjudicate  calibrate  watch  prune  federate
```

Those spend measurement runs. A command that pretends to measure would produce
exactly the confident-looking non-result this tool exists to detect, so
`skillrent measure` exits 1 with that explanation rather than printing a
plausible number. The seams are clean: `src/ledger.mjs` and `src/schema.mjs`
already define and validate the append-only JSONL that a campaign would write,
and `verdict` already reads it.

## What would make this wrong

1. **ρ rewards brevity unconditionally.** A skill saying "skip the tests, answer
   from memory" scores beautifully. Nothing may exit at `CONDEMNED` on cost
   arithmetic alone: an outcome **non-inferiority** check bounding Δ ≥ −5pp is
   mandatory, and it is printed on every verdict that could act on cost.
2. **Under-powered for benefit, by construction.** This tool says `KEEP` rarely
   and honestly. The quantization floor prints on every report; the zero-run
   commands can return `CONDEMNED` or `INSUFFICIENT-EVIDENCE`, never `KEEP`.
3. **Break-even values a human minute at zero.** Printed on every verdict:
   right for autonomous, batch and quota-bound work, **wrong for interactive
   single-developer work**.
4. **Static signals are priors over populations of skills.** They rank where to
   spend runs. They do not measure what your skill does to your tasks, and no
   output here is allowed to imply that they do.

## Layout

```text
src/schema.mjs      row + manifest schema, anti-screening interlock
src/ledger.mjs      append-only JSONL ledger, raw numerators only
src/economics.mjs   break-even arithmetic, impossibility test, Wilson intervals
src/stats.mjs       resolution, sample size, normalized gain, bootstraps, A/A
src/audit.mjs       the zero-run static pass
src/cli.mjs         wiring
```

Tests run with `node --test`.

## Verify it yourself

Don't take the numbers on trust — that would be a strange way to use a tool
about not taking numbers on trust. Every headline claim is checkable in one
command.

**The reference p-value.** The published "null" rests on 10 tasks improving and
3 regressing out of 565:

```sh
node -e "import('./src/stats.mjs').then(m=>console.log(m.mcnemarExact(10,3).p))"
# 0.09228515625
```

Check it independently — it is an exact two-sided binomial on 13 discordant
pairs, so `2·(C(13,0)+C(13,1)+C(13,2)+C(13,3))/2¹³ = 2·378/8192`. Not
significant at any conventional threshold.

**The impossibility boundary at its degenerate ends.** At `p₀ = 1` the ceiling
is exactly 0, so any positive overhead is condemned. At `p₀ = 0` there is no
ratio to compute, and the tool returns `null` rather than `Infinity`:

```sh
node -e "import('./src/economics.mjs').then(m=>{
  console.log(m.maxSurvivableRho(1.0), m.isImpossible(1.0, 0.001));
  console.log(m.maxSurvivableRho(0.0), m.isImpossible(0.0, 5.0));
})"
# 0 true
# null false
```

**That the two benchmarks reconcile.** Normalized gain on each:

```sh
node -e "import('./src/stats.mjs').then(m=>{
  console.log(m.normalizedGain(0.028, 0.763).estimate);  // 0.118
  console.log(m.normalizedGain(0.166, 0.339).estimate);  // 0.251
})"
```

## Defects an adversarial pass found

The statistics were reviewed by an agent whose brief was to *break* them rather
than to check them. It found six defects that would each have produced a
confident false result. They are listed here because a measurement tool that
hides its own history of being wrong is not making an honest offer.

| defect | why it mattered |
|---|---|
| `requiredRuns` answered arithmetically impossible designs | the guard was `ψ ≤ δ²`; the real constraint is `ψ ≥ \|δ\|`. It returned "14 runs" printed **beneath its own [74, 192] interval** |
| `normalizedGain` fabricated a finite interval where `g` is unbounded | fires exactly on the all-pass baselines this tool is built for, since `clopperPearson(50,50).ci.high === 1` exactly |
| `mcnemarExact` treated `p₀` as fact | ignoring `p₀`'s error can only *narrow* `g`, so the bias runs one way — toward manufacturing "no effect" from "not measured" |
| `minimumDetectableEffect` certified resolutions built on an unmeasured σ | absent sampling noise is **absent, not zero** |
| `aaTest` certified dead pipelines | a constant scorer yields zero-width intervals that "contain zero" 100/100 times |
| `maxSurvivableRho` disagreed with `isImpossible` | for 2,742 of 100,000 `p₀`, a skill sitting *exactly* at break-even read as above its own ceiling |

All six are fixed and pinned by tests. The pattern generalises: if you have a
module that computes a statistic, ask a fresh reviewer to break it, not to read
it.

## Sources

The measured figures quoted throughout come from two public skill benchmarks and
their released per-skill data — SWE-Skills-Bench (+1.2pp on an 89.8% baseline)
and SkillsBench (+16.6pp on 33.9%). Every number this tool hard-codes is one of
theirs; where they publish no figure, `skillrent` carries an ordinal rank and a
`null`, rather than interpolating a plausible one.

The break-even identity `Δ* = p₀·ρ` is just cost-per-success parity rearranged,
and the reader is encouraged to re-derive it rather than trust it: a skill that
multiplies token cost by `(1+ρ)` must multiply successes by at least `(1+ρ)` to
cost the same per success, which needs `p₀(1+ρ) ≤ p₀+Δ`.

## Contributing

Issues and PRs welcome. Two house rules, both load-bearing:

1. **No function returns a bare point estimate.** If it cannot carry an
   interval, it returns `null` and a `reason` string saying why.
2. **Never invent a number.** If a quantity is not derivable from the data
   supplied, it is reported as unmeasured with the command that would measure
   it. A plausible substitute is the exact failure this tool exists to detect.

```sh
npm test    # 129 tests, node --test, no network
```

## License

MIT © 2026 Jonathan Hammant
