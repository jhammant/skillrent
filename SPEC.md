# `skillrent` — does this skill pay its rent?

**Thesis.** Three questions hide inside "is this skill any good?", and they cost wildly different amounts to answer. *What does it charge?* — ~50 runs. *Could any achievable help pay that charge?* — arithmetic, 0 runs. *Does it actually help?* — 150–900 runs, and usually unaffordable. `skillrent` answers them in that order and stops the moment the answer is settled. Most skills are condemned or acquitted before the expensive question is ever asked.

## 1. The problem, in numbers

The two headline benchmarks look contradictory and aren't. SWE-Skills-Bench: +1.2pp on an 89.8% baseline. SkillsBench: +16.6pp on 33.9%. Convert to **normalized gain** `g = Δ/(1−p₀)`: 11.8% vs 25.1% — same sign, factor 1.6, fully explained by provenance (scraped vs top-quartile) and opposite-direction task screening. The apparent null is worse than that: it rests on **b=10, c=3 flipped tasks out of 565** (McNemar p=0.092), and at 1 run/arm × ~11 tasks/skill its instrument cannot express anything smaller than **9.1pp per skill** — eight times its own headline effect. "39 of 49 skills yield zero" is a quantization artifact. That is a **non-result, not a null result**, and `skillrent` exists to stop personal tooling from making the same mistake in both directions.

Meanwhile the cost side is unambiguous and cheap: trajectory-token overhead ran **−77.6% to +450.8%**, *entirely within the 24 skills that scored 100% in both arms*, with "no consistent correlation" to correctness. 16 of those 24 burned >5% extra tokens for provably nothing.

## 2. Commands

```bash
skillrent audit                    # T0: static + transcript archaeology. 0 runs, seconds
skillrent watch --install          # SessionStart/PostToolUse hooks → real ledger
skillrent calibrate                # measure σ_run and per-task baselines BEFORE promising resolution
skillrent tasks from-git --n 40    # mine paired tasks from real history; freeze + hash manifest
skillrent probe --n 5              # T1: control arm only → headroom map
skillrent measure <skill> -K 8 -n 3 [--placebo]   # T2: paired A/B, TOKENS ONLY
skillrent adjudicate <skill>       # T3: outcomes. contested skills only
skillrent verdict <skill|--all>    # decision + CI + exactly what would flip it
skillrent aa                       # A/A: split one arm, prove the pipeline finds nothing
skillrent prune --apply            # move losers to skills-attic/ (reversible, never rm)
skillrent federate export|pull     # Beta counts + sufficient stats only, never content
```

**Arms are leave-one-out, not add-to-empty.** Control = your real skill set *minus* the candidate; treatment = unchanged. Every published number is `{} vs {skill}`, but "should I delete this?" is a removal decision, and marginal value decays hard with set size (1 skill +18.0pp → ≥4 skills +10.1pp). Solo A/B overstates what deletion costs you.

**Anti-screening interlock.** `tasks from-git` hashes the manifest with a timestamp; `run` refuses a suite created *after* the skill was first named, absent `--i-know-this-is-biased`. This is exactly how SkillsBench's +16.6pp became an upper bound (22% acceptance; "tasks solvable without procedural guidance are rejected"), and a personal tool reproduces it by default.

## 3. What it measures

| Signal | Why it is load-bearing |
|---|---|
| **p₀, per task, ≥5 no-skill runs** | The headroom denominator. Without it +1.2pp and +16.6pp are indistinguishable. Gates everything downstream. |
| **ρ = Δ total trajectory tokens** | The real cost. *Not* file size — the two are decoupled by a factor of 500. |
| **Graded endpoint** `criteria_passed/total` | Primary. ~5–8× lower variance than binary; every published benchmark is binary and structurally blind to real gains. |
| **b and c, separately** | The only way to run McNemar. A mean delta cannot distinguish "no effect" from "not measured". |
| **Tokens by cache class** | Cache reads price ~10× lower; per-attempt and per-success cost disagree *in sign* ($0.54→$0.61 attempt, $1.28 vs $1.31 success). |
| **Invocation ≠ use; resolution\|invoked** | Diagnostic only. 99.2% invocation with 66.2% resolution\|invoked: discovery is not the bottleneck. **Never score a skill on being loaded.** |
| **Verifier class** (test-suite / numeric-tolerance / exact-artifact / structural / perf) | Cheapest strong moderator: +20.0% on code-test tasks, −11.4% numeric-tolerance, −12.5% exact-artifact. |
| **model / harness / effort on every row** | Same model, different harness moves outcomes ~8pp. A row without these is uninterpretable. |
| **Pinned specifics diffed vs repo** | The one content signal with a documented causal harm mechanism: copy stale `v1beta1` → hallucinate a CRD field → concept bleed, where the unskilled agent reasons correctly from first principles. |
| **Provenance** | Strongest cheap prior: expert-curated > scraped > model-self-generated, the last **net negative** (−8.1, −11.3, −11.5pp). |
| **Out-of-scope negative controls** | Mandatory block. In-scope-only measurement structurally hides scope-mismatch harm. |
| **Length-matched placebo** | Nobody has run one; SkillsBench concedes the confound in writing. Marked *unsupported* if skipped, never silently dropped. |

Append-only JSONL, one row per (skill, task, class, arm, rep). Raw numerators and denominators — every ratio recomputable at display time.

## 4. Reaching a verdict

**Break-even first.** Cost-per-success parity gives **Δ\* = p₀ · ρ**, against headroom H = 1−p₀. So:

> **Impossibility: Δ\* > H ⟺ ρ > (1−p₀)/p₀**

| p₀ | 0.95 | 0.90 | 0.80 | 0.50 | 0.34 |
|---|---|---|---|---|---|
| max survivable ρ | +5.3% | +11.1% | +25% | +100% | +194% |

`service-mesh-observability` at ρ=+450.8%, p₀=100% needs +450pp against 0pp of headroom — **condemned by arithmetic, pass rate never measured**. This needs only an *upper bound* on Δ and a one-arm proportion p₀, both cheap. Δ\* is monotone in ρ, so it never sign-breaks the way `CE=ΔP/ρ` did (which ranked its own best skill, +30pp/−34.8% tokens, worst of all winners).

**Estimators.** Token overhead in logs (`ρ̂ = exp(λ̂)−1`, BCa bootstrap over tasks — right-skewed, multiplicative). Outcomes: mean paired per-task difference on the graded endpoint, hierarchical bootstrap (tasks, then trials within task), reported **always as `g` beside raw pp**. Anytime-valid **empirical-Bernstein confidence sequence** on the bounded paired difference, because `verdict` invites peeking and fixed-N intervals die under optional stopping. ROPE = |g| < 0.05 — an HDI-vs-ROPE rule can *accept* the null, which a p-value cannot, and the pure-waste verdict depends on that.

**How many runs.** σ_run and ψ (discordance) are **measured by `calibrate`, not assumed**; if σ̂_run > 0.6 the tool refuses to promise a resolution at the requested budget rather than issuing a bad verdict. Illustrative (σ_run=0.45, τ=0.40, t-corrected, 80% power):

| Question | Endpoint | Runs |
|---|---|---|
| Overhead ±87% | ρ, K=8×n=3 | **48** |
| Overhead ±50% | ρ, K=16×n=3 | 96 |
| Graded Δ=0.15 | E1 | **~16** |
| Graded Δ=0.10 | E1 | ~36 |
| Binary Δ=0.20, ψ=0.25 | E2 | ~374 |
| Binary Δ=0.10, ψ=0.10 | E2 | ~932 |
| Binary Δ=0.012 @ p₀=0.90 | E2 | **~18,600** |

**48 runs resolves ±87% on overhead and essentially nothing on pass rate.** That asymmetry is not a flaw to hide — it *is* the product. Once n≥3, more tasks always beats more repeats (`τ²/K` has no *n* in it), so n is hard-capped at 5.

**Quantization guard.** Every report prints the smallest effect the current N can express (1/n per task). A displayed Δ=0 beneath that floor renders as **"below instrument resolution"** — never "no effect".

**Verdict ladder.**

```
0 NEVER-FIRED    0 invocations in ≥100 sessions → attic. 0 runs. Certain cost, certain zero.
1 UNTESTABLE     <8 tasks with 0.10 < p₀ < 0.90 → stop; write harder tasks
2 CONDEMNED      lower CI(ρ̂) > ρ_max(upper CI(p₀)) → drop, outcomes never measured
3 PURE-WASTE     Δ CS inside ROPE, ρ̂ CS > +10% → drop
4 FREE-TO-KEEP   Δ in ROPE and ρ in ROPE → stop measuring, leave it
5 SAVES-TOKENS   upper CI(ρ̂) ≤ 0 → keep, after non-inferiority guard (§5)
6 SCOPE-IT       sign flips across classes → narrow `description:`, don't delete
7 KEEP / HARMFUL CS excludes ROPE, negative controls not degraded
8 UNRESOLVED     budget spent → prints exact extra N, weeks, and dollars
```

**Disaggregation is mandatory.** Verdicts are computed per (skill × task-class × verifier-type). A global verdict prints only if per-class effects are homogeneous (I², max−min spread vs pooled CI); otherwise the tool **refuses to collapse** and emits a scope narrowing. A global mean near zero is fully compatible with +0.50 on one class and −0.67 on another.

**Multiplicity.** BH at q=0.10 across skills, plus hierarchical shrinkage (empirical-Bayes per skill) to kill "this cell looks big because n=9". Heterogeneity with <8 cells or <30 obs/cell returns `heterogeneity-untested`, not a confident-looking H — that is ASSAY's own 38.5%-power lesson written into the code.

**Pre-registration.** `prereg` hashes {primary endpoint, ROPE, stopping rule, manifest hash, planned N} before T2. Sequential + adaptive + five endpoints is a garden of forking paths; the report prints the hash and flags every deviation.

**UNRESOLVED is a first-class output**, printed as *"I could not measure this"* and never as *"no effect"*. That single distinction is the whole point.

## 5. What would make this wrong

1. **ρ rewards brevity unconditionally.** A skill saying "skip the tests, answer from memory" scores beautifully. **Guard, non-optional:** nothing exits at `SAVES-TOKENS` or `CONDEMNED` without an outcome **non-inferiority** check bounding Δ ≥ −5pp — ~1/3 the discordant pairs of proving superiority, but not free.
2. **Under-powered for benefit, by construction.** The tool will say `KEEP` rarely and honestly. Guard: the quantization floor on every report; `triage` mode is documented up front as able to return only DROP or UNDECIDED, never KEEP.
3. **No unbiased corpus exists.** Harvesting where the skill fired selects for the router; generating tasks from the skill's text manufactures an 89.8% baseline. Guard: disclosure, not correction — corpus provenance and the p₀ distribution print *above* every verdict.
4. **Break-even values a human minute at zero.** `--value-of-time $/hr` adjusts both arms. Scope limit printed on every verdict: **right for autonomous, batch and quota-bound work; wrong for interactive single-developer work.**
5. **Solution leakage from git-mined tasks.** Answers sit in CHANGELOGs and comments. Guard: shallow single-commit worktree with future history stripped; leakage inflates p₀ and shrinks the live set, which is visible in the headroom map.
6. **The developer isn't blind.** Guard: arm never surfaced mid-session; machine gates (test exit, commit-survives-7-days, revert detection) preferred over self-report; rubric judging done blind on the free pool, then **audited** — a classifier tries to guess the arm from the diff, and AUC > 0.7 demotes all graded results to advisory.
7. **Cheap replication buys power at the price of external validity.** Benefit is inverted-U in capability (Flash Lite 16.0% base gains +4.1pp; GLM 5.1 32.7% gains +25.7pp; two exact nulls at high competence). Guard: tiers are **never pooled**; sign-consistency is reported and a flipped sign stamps the verdict model-specific.
8. **The no-skill arm may not be clean.** Skills reference skills. Guard: diff the rendered system prompt between arms and assert the only delta is the target; verify from the tool-use log that the skill was read in B and absent in A, discard trials that can't prove it, report the discard rate (>10% flags the run untrustworthy).
9. **The placebo is unvalidated.** Irrelevant text may distract rather than be neutral, biasing toward over-crediting structure. Named, not solved.
10. **Verdicts expire.** Counts decay on a 60-day half-life and **fork on `skill_sha`**; a model rollover mid-flight voids the run.

**Design falsifiers:** if ρ is predicted by file size (r>0.5), shrink this to a linter. If real-world discordance exceeds ~25%, outcome testing costs ~374 runs and the cost-first ordering loses its edge. If per-class effects come back homogeneous at M≥30, the disaggregation machinery is overhead.

## 6. Reuse vs new

**Reused wholesale from `route-skill`:** `JsonStorage` fractional counts + atomic writes; the `OUTCOME_EVENTS` ladder (completed→verified→accepted, plus fractional `partial`); `record_swarm_outcome` weighting — a session is **one** observation weighted by fraction accepted, never n tasks, which is the clustering correction for free; the `bench:` namespacing pattern → `srent:` replay namespace at 0.3×, never mixed; federation exporting **Beta counts and sufficient stats (n, Σy, Σy², b, c) only, keyed to `skill_sha`**, k≥3, closed-enum contexts — a privacy-safe cross-user scoreboard by construction.

**Three deliberate departures.** Flat Beta(1,1) priors, not route-skill's seeded Beta(8,2) — a prior favouring `on` puts a thumb on the estimate the tool exists to produce. **Randomisation floor**: while a cell is undecided, assignment is forced 50/50 with propensity logged; Thompson is a regret minimiser and under-samples the arm it thinks is worse, which is exactly wrong for inference. It resumes afterwards as the *deployment policy*. Any adaptively-allocated period is analysed with IPW.

**From `local-llm-skill`:** the resumable batch runner with memory admission control is the overnight T2 executor; constrained-output-with-corrective-retry is the structured verifier-judge.
**From `free-llm-skill`:** 2nd/3rd blind judges for inter-rater α, placebo-text generation, staleness extraction, the blinding-leakage classifier. All free, and >95% of non-agent compute lands here.
**From `quotamax`:** refuse to open a T3 campaign at critical headroom; pace T2 blocks to `advice.parallelism`.

**Genuinely new:** the break-even/impossibility arithmetic; the headroom probe as a *gate on measurability*; the graded-endpoint estimator with hierarchical bootstrap; the empirical-Bernstein confidence sequence; the quantization guard; blinding audit; the manifest-freeze interlock; the staleness differ. ~900 lines on top of route-skill, no new dependencies (`random.betavariate` + stdlib keeps the zero-dep stance).

**Irreducible cost:** the agent-under-test arm must be the real harness — you cannot measure Claude Code skill overhead on a local 8B.

## 7. Tests

Deterministic, injected fakes, no network — same shape as route-skill's suite.

- **`FakeAgent`** replays a scripted ledger: fixed (task, arm, seed) → (pass, criteria, tokens, tool-log). Every statistical test runs against synthetic ground truth with a known Δ and known ρ.
- **Recovery tests.** Inject Δ=0.15, ψ=0.25 → assert `KEEP` within the stated N ±20%. Inject Δ=0 → assert `PURE-WASTE` or `UNRESOLVED`, **never** `KEEP` or `HARMFUL`, across 1,000 seeded replicates.
- **False-positive rate.** 1,000 A/A replicates through the full verdict pipeline; assert type-I ≤ 0.05 with sequential peeking after every block. This is `skillrent aa` as a unit test, and it ships before anything else.
- **Quantization regression.** Feed the exact SWE-Skills-Bench distribution (49 skills, 11 tasks, 1 run, b=10/c=3); assert the tool emits `below instrument resolution` + `UNRESOLVED`, and never the string "no effect".
- **Normalized-gain golden.** (89.8, +1.2) → g=11.8%; (33.9, +16.6) → g=25.1%. Locks the arithmetic that reconciles the literature.
- **Impossibility golden.** ρ=4.508, p₀=1.0 → `CONDEMNED`; ρ=0.05, p₀=0.90 → not condemned.
- **Sign-break guard.** Assert Δ\* is monotone in ρ and never ranks (+30pp, −34.8% tokens) below a degrading skill.
- **Heterogeneity refusal.** 6 cells × 20 obs → `heterogeneity-untested`, not an H statistic.
- **Arm-cleanliness.** Golden rendered system prompts; assert the A/B delta is exactly the target skill's block.
- **Transcript parser** against checked-in fixture jsonl (usage decomposition, `tool_use{name:"Skill"}`), including malformed and truncated rows.
- **Ledger** append-only, crash-mid-write, concurrent-writer, and resume-from-partial-run.
- **Property test:** every displayed ratio recomputable from stored raw numerator/denominator.

## 8. Out of scope

- **Judging skill *quality* as text.** No linting for prose style, no LLM "rate this skill 1–10". The ecosystem-quality score is used only as a recorded prior, never a verdict.
- **Scoring on invocation.** Explicitly refused; the data says discovery is not the binding constraint.
- **Skill *authoring* or auto-repair.** `skillrent` measures; it does not rewrite. (Model-self-generated skills are the one tier measured net negative — a self-fixing loop is the worst available idea.)
- **Cross-user marketplace rankings.** ρ belongs to (skill × corpus × model × harness × effort), and its sign flips by config. Federation pools *identical* configs only; no leaderboard.
- **Interaction effects.** Leave-one-out tests one point on a 2^k lattice. Additivity is assumed, is probably false, and is unidentified at any realistic N. Logged, not estimated.
- **Retrieval / `description:` tuning.** Different tool, low ceiling.
- **Non-Claude-Code harnesses**, and any run where `model_id`, `harness` or `effort_level` is unknown — such rows are dropped, not imputed.
- **Verdicts that outlive their model.** Expire on model change; no historical leaderboard.

The most useful thing this tool does is not rendering a judgement. It's telling you, for a few dollars, that most of the skills you were about to agonise over are `NEVER-FIRED`, `CONDEMNED`, or `FREE-TO-KEEP` — none of which requires knowing whether the skill is any good.