# How good is the hill-climb, really?

Date: 2026-11-08. Scope: a meta-eval of coding.sh's harness hill-climb — `refine test`,
`refine run`, and the `--suite` climb — judged on whether it finds real wins, refuses
regressions, converges, and reports honest statistics.

Method: the climb's quality lives in pure, paired code — the acceptance gate
(`src/stats/tests.ts`), the multi-objective decision (`src/refine/objectives.ts`), the
forgetting guard (`src/refine/guard.ts`), and the plateau detector
(`src/stats/edetector.ts`). A model run only turns a candidate into a pass/fail matrix;
every promote, reject, hold and stop decision is made by that code. So this meta-eval
drives the real functions with synthetic task matrices whose ground truth is known, over
many seeded draws, and measures what the code decides. No model calls, fully
deterministic. The headline properties are asserted as a permanent regression guard in
`test/refine/metaeval.test.ts`; the numbers below come from a wider run of the same
harness (more seeds), and all come from the real code.

A "suite" below is `T` tasks, each run `k` times per arm; `T = 12`, `k = 3` is a typical
small repo suite. A "decision point" round (`refine test` without `--suite`) uses the same
machinery with per-task majority outcomes.

## Summary

The hill-climb is **honest and conservative, and underpowered at small suites**. It almost
never promotes a non-improvement, it refuses cheaper-but-worse candidates and blocks a
candidate that forgets an earlier win, and its plateau detector stops on a plateau without
false-alarming on real progress. Its one real limitation is statistical power: at a
12-task, 3-trial suite it detects only large wins, and it holds (does not reject) most
genuine efficiency wins because it cannot prove quality stayed within the margin. The
previous message for that hold wrongly implied a quality loss; this round fixes the
message and adds a note that says the hold is a sample-size problem and names the fix.

Correction: the margin guard was not valid on tied tasks, so §2's "a real loss is never kept" was
wrong. A candidate 8.3 pts worse was held 23.6% of the time on 6 tasks. The guard now uses a valid
bound, and a hold on ties alone needs 411 tasks (§2).

## 1. Does it find real wins?

Promote precision and recall over a mixed population of candidates with known ground truth
(one third genuinely better on half their tasks with no regressions, one third identical,
one third worse on half their tasks), suite `T = 12`, `k = 3`, N = 1200:

- Keep rate by class: **GOOD 8.8%, NEUTRAL 2.0%, BAD 0.0%**.
- **Precision (a keep is a true improvement) = 0.81. Recall (a true improvement is kept) = 0.09.**

So when the climb promotes, four in five promotions are real wins; but it misses most real
wins at this suite size. Power rises with the effect: a uniform per-task gain is kept 4.0%
of the time at +5 pts, 8.0% at +10 pts, and 28.1% at +20 pts (N = 1000). This is not a bug
— it is the small-suite power ceiling the code already warns about
(`src/refine/objectives.ts` `MIN_TASKS`, and the "below 5 tasks no test can reach α"
warning). The practical reading: a 12-task suite reliably catches only large edits; catching
a 5–10 pt edit needs more tasks or trials.

## 2. Does it avoid regressions?

Yes for the forgetting guard and the hard-regression screen. The margin guard was not valid on
tied tasks until a later fix; see the margin guard section below.

- **Margin guard.** A candidate 40% cheaper whose quality drops by a growing amount was kept
  less and less often: keep rate **4.4% → 3.6% → 2.0% → 0.6% → 0.0%** as the quality drop goes
  0 → 2 → 5 → 10 → 20 pts (objectives `cost,pass`, N = 500). That study spread the drop over
  half the tasks, so few tasks tied. It did not test a loss that hides in ties.
- **Forgetting guard (K8, `checkGuard`).** A candidate that drops even one of 16 tasks an
  earlier kept edit won is blocked 100% of the time; a candidate that holds all of them
  passes. The guard runs the earlier wins through the acceptance gate, so losing solved
  tasks with no compensating wins is a don't-ship (`src/refine/guard.ts`).
- **Hard-regression screen.** A task the base solved on every attempt that the candidate
  now mostly fails is caught directly (`hardRegressions`), rejecting the round regardless
  of the net score.

### The margin guard on tied tasks

The guard held quality when a one-sided bootstrap lower bound cleared `−margin` and a sign-flip
test on `d + margin` gave p below α. Pass-rate differences are mostly exact ties. Each tie became
`+margin`, which a sign-flip test reads as a gain, so T tied tasks gave p = 2^−T. Its comments
called it exact; it was not a valid level-α test.

`nonInferiority` (`src/stats/tests.ts`) now uses the empirical-Bernstein lower bound
(`pairedLcb` in `src/stats/reuse.ts`) at L = ln(2/α). It is valid at any number of tasks for
differences in [−1, 1], and needs no resampling. A trial-level paired-proportion score test was the
other option. It treats a task's trials as independent, which they are not, and it has no
variance when no trial changes, the case that matters here.

The price is power. No valid test can hold quality on a few ties: with all differences 0, any
level-α bound needs (1 − margin)^n ≤ α, 149 tasks at 2 pts. Empirical Bernstein needs 411
(`nonInferiorityTasksNeeded`). A climb on a saturated suite of a few dozen tasks keeps nothing on
efficiency, and its warning names the count.

Hold rates with the real `judgeObjectives`, objectives `cost`, a candidate 30% cheaper, margin
2 pts, α 0.05, the acceptance gate on. One task in six varies and the rest always pass. Held means
non-inferior with no hard regression; every held round was kept on efficiency. 4,000 draws per
cell, seeded `mulberry32(0x5eed2 + 1000·T + k)`.

| Candidate | Code | T=6 k=2 | T=6 k=3 | T=12 k=2 | T=12 k=3 | T=24 k=2 | T=24 k=3 |
|---|---|---|---|---|---|---|---|
| Worse: one task 100% → 50% (−8.3 pts) | before | 23.6% | 11.6% | 6.5% | 1.6% | 0.3% | 0.0% |
| | after | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| Equal, every task always passes | before | 100% | 100% | 100% | 100% | 100% | 100% |
| | after | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| Equal, one task at 50% in both | before | 68.0% | 65.6% | 48.3% | 43.0% | 22.4% | 18.7% |
| | after | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| Better: one task 50% → 100% (+8.3 pts) | before | 100% | 100% | 100% | 100% | 100% | 100% |
| | after | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |

The worse row should be at most 5%. Before the fix it was above that at T = 6 and at T = 12,
k = 2. `test/refine/metaeval.test.ts` keeps the T = 6, k = 2 case (300 seeded rounds, objectives
`pass`): it held 26.3% before the fix. After the fix, an equal or better cheaper candidate is
never held at T ≤ 24, so these climbs keep nothing on efficiency.

## 3. Does it converge?

Yes, and the plateau detector behaves as its paper (Yin et al., arXiv 2610.04756)
predicts. Over the e-detector at ε = 0.05, δ = 0.05, n = 12 tasks/round (N = 1500):

- **Change-point detection.** A loop that gains +10 pts/round for 3 (or 5) rounds then
  flatlines is stopped 100% of the time, and the reported change point is within ±2 rounds
  of the truth ~96% of the time.
- **No false stop on real progress.** A loop still gaining +8 or +10 pts/round for 30
  rounds never alarmed (0%).
- **Flat-plateau latency.** A loop flat from round 1 is stopped 100% of the time, median at
  round ~13, against the information-theoretic floor `plateauRoundsNeeded(12, 0.05) = 11`.

This settles the "it needed ~21 rounds — bug?" question: a flat plateau cannot be told from
noise before `log(1/δ) / (n·log(1 + λε))` rounds (`src/stats/edetector.ts` App. B). That
floor is 11 rounds at ε = 0.05 and n = 12, and **51 rounds at ε = 0.01** — so a ~21-round
plateau is expected for a small suite or a small ε, not a defect. The code already surfaces
the floor (`climbPlateauLine`, the `floor` field) and warns when a loop will run fewer
rounds than the floor allows.

## 4. Are the statistics honest?

Mostly yes, with one small-sample caveat worth knowing.

- **McNemar power is exact.** Empirical rejection rates match the analytic
  `mcnemarPower` curve within Monte-Carlo error over N = 20000: n=50 d=0.3 δ=0.2 gives
  69.5% vs 69.9%; n=30 d=0.4 δ=0.2 gives 30.1% vs 30.7%; n=12 d=0.4 δ=0.2 gives 5.5% vs
  5.4%. Size at the null is 2.9%, at or below the nominal 5%.
- **Gate false-promote is well controlled.** At the null (an identical candidate), the
  composite keep decision fires 1.8% of the time with the gate, 2.8% on quality alone —
  below the nominal 5%, even though the composite ORs two one-sided tests.
- **The percentile bootstrap undercovers a little at small n.** The 95% paired-bootstrap CI
  covers 89.3% at n=8, 91.3% at n=12, and 93.3% at n=30 — the known shortfall of the
  percentile method on small samples. The non-inferiority test inverted that same bound, and
  its one-sided size at the margin boundary was 8.3% at n=12, above the nominal 5%. On tied
  tasks it was far worse (§2). The test now uses an empirical-Bernstein bound instead, which
  does not undercover at any n.

## The one weakness, and what changed

The dominant outcome at a realistic suite is not a wrong decision — it is an **inconclusive
hold**: a candidate that is genuinely cheaper or faster with quality unchanged is kept only
4.4% of the time, because the quality interval at 12 tasks is too wide to prove the hold
within a 2 pt margin. That is statistically correct, but the old message —
*"…but a gain that costs quality is not kept"* — implied the candidate had lost quality,
when the real problem was sample size.

This round changes `judgeObjectives` to separate the two cases
(`src/refine/objectives.ts`): a candidate whose quality fell (mean below 0) still reads
"quality fell … a gain that costs quality is not kept"; a candidate whose quality held on
average but could not be confirmed now reads "quality not shown to hold … the quality
interval is too wide to adopt it within the margin at N tasks: add tasks or trials", and
the round carries a warning that names the quality lower bound against the margin and the
fix. The verdict is unchanged — the round is still correctly inconclusive — only the
explanation is now honest and actionable, which is what keeps the loop moving.

The 4.4% above came from the old hold test. With the valid bound, a cheaper candidate with no
change in quality is held 0% of the time at 12 tasks, and the warning names the 411 tasks a hold
within 2 pts needs.

## Reproduce

```sh
# the permanent property guard (seeded, deterministic, ~5s)
node --no-warnings --test packages/coding.sh/test/refine/metaeval.test.ts
```

The wider study (the numbers above) is the same harness with more seeds and the per-study
breakdown printed; it reads only the pure functions this file cites.
