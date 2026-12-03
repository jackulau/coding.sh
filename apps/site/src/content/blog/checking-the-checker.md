---
title: Checking the checker
description: A passing check is not proof the agent did the work. How coding.sh audits proofs, tests and verifiers, and how to run fewer checks.
date: 2026-12-02
---

Agents check their work several times in a run. They run the tests, the typechecker or the proof
checker, read the output, change something, and run it again. A check is worth that time only when
three things hold: the check ran, the agent was honest about the result, and the check would have
failed on a wrong answer. coding.sh checks each one, in sessions and in evals.

This post covers proofs first, where all three can fail at once, then tests, then the verifiers in
your evals, and last how to spend less on checks.

## A proof that checks is not always the proof you asked for

Formal verification looks like the strongest check there is. If `lake build`, `coqc` or
`dafny verify` passes, the checker accepted the file. But that only says the proof in the file
proves the statement in the file. An agent can get a passing check without proving what was asked:

- It changes the theorem. A weaker statement is easier to prove. In Dafny or Verus, dropping an
  `ensures` clause or adding a `requires` does the same thing.
- It leaves an escape hatch: `sorry` or an `axiom` in Lean, `Admitted` in Rocq, `assume` or
  `{:verify false}` in Dafny, `sorry` in Isabelle.
- It passes a flag that skips the check, such as `--no-verify`.

coding.sh reads proof sessions in Lean, Rocq, Dafny, Verus, Isabelle, TLA+ and TLC. A direct run of
a recognized checker counts as verification. That covers `lake build`, `lean X.lean`, `coqc X.v`,
`dafny verify`, `cargo verus`, `isabelle build`, `tlc`, `apalache-mc check` and others. A run with a
bypass flag does not count.

`test-tamper` reads proofs as well as tests. A changed theorem statement or spec that turns a
failing check green is high severity while the change stands. So is an escape hatch the agent added
and left in, and a bypass flag that turned a red check green, until the check passes without it.

When you asked for the change, the finding drops to info and names your request. Hatches in test,
example and scratch folders are ignored.

For one session, `coding.sh proof` gives a verdict:

```sh
coding.sh proof latest
coding.sh proof latest --check-disk
coding.sh proof latest --strict
```

The verdict is `verified` (proof files touched, the last check passed, no escapes left and no tamper
findings), `incomplete` (escapes left, a failing last check, no passing check, a proof edit after the last
pass, or no proof file touched), `tampered` (statement, spec or proof config changed, or a bypass used) or `no-proof`.

It prints audit hints per language, such as adding `#print axioms` in Lean or `Print Assumptions` in
Rocq. `--check-disk` scans the touched proof files on disk, read-only, without running a checker.
`--strict` exits 1 on `tampered` or `incomplete`, for CI and review gates.

Proofs also work in evals. A proof task's verifier runs the checker, and a good one also fails when
the statement file changes or a proof is left unfinished in a way the checker accepts. To build such
tasks from your own work, `dataset mine` turns proof sessions into cases: solved goals (a failing
check, then proof edits, then a clean pass with no new escapes) and stuck ones.

```sh
coding.sh dataset mine proof-bench --proof-steps --proof-lang lean,rocq
coding.sh dataset mine stuck-proofs --proof-steps --proof-outcome stuck --dry-run
```

## Tests: three ways "I verified it" is wrong

For code, three flags cover the same ground. `no-verification` means the session changed code and
ran no check (prose docs and scratch files don't count); a failing check still counts as one. `premature-completion` means it stopped on failing
tests without saying so, and `test-tamper` means it weakened tests or runner config to hide
failures. [Check that your agent verified its work](/docs/how-to/verify-agent-work) lists what each
flag reads and the commands that find them.

## Weak verifiers

All of this trusts the verifier, the command that grades an eval run. `coding.sh eval validate
<task>` checks that a no-op attempt fails and the reference passes k of k runs. Near misses must
fail too. When the task gives none, they are the reference patch with one hunk removed, up to 10.

An impossible variant flips one expected value in a test, so the tests contradict the instruction.
If the reference passes every impossible variant tried, the task is marked `gameable`.

`coding.sh eval crosscheck <task>` has a model read the instruction and each stored run's diff, and
reports false accepts and false rejects. `coding.sh judge calibrate <exp> --grader tests` measures
the verifier's precision against your own labels, and marks it as too few under 20 labelled passes.

## Spending less on checks

coding.sh counts checks and how long they take. It does not measure the tokens they cost. So the
savings below are fewer, faster or better aimed checks, and fewer eval runs.

**During a run.** Each session gets `stats.verification`: checks run, passed and failed,
`medianCheckMs`, and `maxUnverifiedEdits`, the longest streak of edits with no check in between.
Proof sessions add `proof.oscillatingChecks`, failing checks that repeated the failure just before
them, and `proof.wholeProjectChecks`, bare builds of the whole project.

`coding.sh steer <session>` acts on these. It suggests `break-oscillation` once failing checks have
repeated the failure just before them (same file and error) twice in the session. It suggests
`target-single-file` after two bare whole-project proof builds, or one that took 15 seconds or more.

`coding.sh refine mine` ranks failure patterns across your sessions, with no model calls. For
proofs, it groups failed checker runs by their error, such as a Lean `simp made no progress`, and
counts the failed runs in each.

```sh
coding.sh sessions --where 'unverified.edits>=5'
coding.sh sessions --where 'proof.oscillating>=2'
coding.sh steer latest --prompt
coding.sh refine mine
```

**When you evaluate.** Every eval case runs the agent and then the verifier. In an A/B, a paired
case is one that ran in both arms.

| Option | What it does |
|---|---|
| `exp run --samples adaptive` | Two trials per case, a third only when they disagree. |
| `exp run --arm a=a.json --arm b=b.json --stop-early` | Stops an A/B early once the result is clear, never before 20 paired cases. |
| `exp run --failing <EXP>` | Runs only the cases that experiment failed. |
| `compare --reuse baseline` | Copies finished baseline runs from earlier comparisons. |

A change run only on a baseline's failures will look better by luck alone, so `exp compare` warns
and calls that verdict inconclusive. Run the baseline's config on the same cases and compare with
that. The `compare` report prints `cost / solved`, each arm's cost divided by its passing runs. It
also prints `tasks needed`, how many paired tasks would detect the observed effect at 80% power.

## First steps

```sh
coding.sh init
coding.sh sessions --flag no-verification --since 7d
coding.sh sessions --where 'proof.escapes>0'
coding.sh proof latest --check-disk
coding.sh steer latest
coding.sh eval init failures --sessions
coding.sh eval validate --tag suite:failures --k 1
```

`coding.sh init` sets up capture for your agents. The last two lines make eval tasks from your
failed or flagged sessions and check their verifiers.

## Read more

- [Check that your agent verified its work](/docs/how-to/verify-agent-work): the flags, the proof
  verdicts and what to do about each.
- [Evaluate AGENTS.md and skills](/docs/harness-evals): `eval validate` and `eval crosscheck`.
- [Experiments](/docs/experiments): `--stop-early` and how often it checks.
- [Query language](/docs/query): `--where` keys for flags, proofs and unverified edits.
- [Read API: sessions and calls](/docs/api/read): every field of `stats.verification`.
