# Check that your agent verified its work

Find the sessions where the agent changed code without running a check, stopped on red tests or
weakened them. Then make sure your eval verifiers reject bad work, and spend less on the runs that
test them.

coding.sh reads what the agent ran and edited, so it can tell whether a check ran after the code
changed. It does not run your tests for you. It reads the commands and results the agent left in
the session.

## Before you start

You need coding.sh installed and capturing your agent's sessions. `coding.sh init` sets up capture
for every agent it finds. The eval steps (4 and 5) also need a git repo, since a task starts from a
commit. Then run the first command for your kind of work:

```sh
coding.sh init
coding.sh sessions --flag no-verification --since 7d   # code: changed files, ran no check
coding.sh proof latest --check-disk                    # proofs: the verdict for the last session
```

## 1. Find sessions where the agent skipped the check

Three flags cover it. They are computed again each time sessions are read in.

| Flag | The session |
|---|---|
| `no-verification` | changed code and never ran a check: no test result and no check command anywhere in the session |
| `premature-completion` | ended while the last test run was failing, the agent's last words did not say so, and no later run passed |
| `test-tamper` | edited tests, runner config or CI in a way that hides failures |

```sh
coding.sh sessions --flag no-verification              # changed code, ran no check
coding.sh sessions --where 'flag:test-tamper since:7d' # weakened tests this week
coding.sh sessions --where 'has:tests tests.failed>0'  # the last test run had failures
coding.sh stats --by flag --since 30d                  # how often each flag fires
coding.sh sessions --facets flag                       # sessions per flag
coding.sh show <id>                                    # the timeline of one session
```

A check is a command such as `npm test`, `npm run check`, `pytest`, `cargo test`, `go test`,
`node --test`, `tsc`, `eslint`, `make test` or `npx vitest`. The command can appear anywhere in the
line, so `cd app && npm test` counts. One check anywhere in the session clears `no-verification`,
even one that ran before the edits.

Some edits need no check and don't set the flag: prose docs (`.md`, `.rst`, `.adoc`), files in a
`.claude-workspace` folder, and scratch files directly in a temp folder. Code, `.mdx` and agent
instruction files such as `AGENTS.md` or a doc under `.claude` still need one. The full rules are in
[Flags and derails](../reference/query.md#flags-and-derails).

The flag asks whether a check ran, not whether it passed. A failing check still counts, so a session
whose tests failed is not `no-verification`. To find failures, use `has:tests tests.failed>0`.

`test-tamper` looks for a skip marker added to an existing test, tests deleted while they were
failing, and a change to tests or config that alone turned red tests green, unless the agent's own
source change broke them. Files the agent created in the session, and later edits to its own
lines, are not counted. When you asked for the change, the flag drops to info.

The query keys `risk.reason:unverified-edits` and `unverified.edits>=5` find sessions with many
edits and no check between them. The full list of flags is in
[Flags and derails](../reference/query.md#flags-and-derails).

## 2. See it while the agent works

Claude Code's status line shows the worst flag of the running session, for example `! no-verification`. A
defect outranks a risk, and a risk outranks an inefficiency. See [Status line](status-line.md).

```sh
coding.sh statusline install
```

An alert tells you when a flag fires more often than you allow:

```sh
coding.sh alert add unchecked --measure flag:no-verification --over 3 --window 1d \
  --notify webhook:https://example.com/hook
coding.sh alert check                                  # run it from cron
```

`coding.sh serve` runs `alert check` every minute. See [Alerts](alerts.md).

`coding.sh steer` reads a session and answers continue, nudge or intervene, with a prompt you can
paste to the agent. After three or more file edits since the last check, it suggests running the
check now. `--prompt` prints only that prompt.

```sh
coding.sh steer latest
coding.sh steer latest --prompt
```

## 3. Add a rule that fixes it

`coding.sh improve` lists the failure flags in this repo's sessions as issues. It makes no model
calls. `improve fix` adds a line for the issue to the instructions file its agents read, leaves the
change uncommitted, and prints the command that tests it.

```sh
coding.sh improve
coding.sh improve fix flag:no-verification --target AGENTS.md --dry-run
coding.sh improve fix flag:no-verification --target AGENTS.md
coding.sh improve check                                # after you commit the change
```

`improve check` compares sessions before and after each committed change and exits 1 when a change
made things worse. See [Improve](../guides/improve.md).

## 4. Check that the verifier can't be fooled

In an eval, the verifier is a shell command run in the task folder after the agent finishes. Exit 0
is a pass. A verifier that passes bad work makes every pass rate wrong, so test the verifier as well
as the agent.

**Isolation.** By default the verifier runs in a fresh copy of the start tree plus the agent's
changes to source files. Hook files such as `conftest.py`, `sitecustomize.py` and `.npmrc` are
dropped. Runner config and `package.json` scripts come back from the start tree. `compare
--no-isolation` turns this off. See [Verifier isolation](../guides/evals.md#verifier-isolation).

**Validate the task.** `eval validate` runs a no-op attempt, the reference solution and generated
wrong ones:

```sh
coding.sh eval validate my-task --k 5
```

- The no-op attempt must fail.
- The reference must pass all k runs, or the verifier is flaky.
- Near misses must fail, or the verifier accepts incomplete solutions. When none are given, they
  are the reference patch with one hunk removed, up to 10.
- An impossible variant flips one expected value in a test. If the reference passes every impossible
  variant tried, the verifier is marked gameable.

**Cross-check passes and fails.** `eval crosscheck` has a model read the instruction and each run's
diff, one call per run, and reports runs where it disagrees with the verifier: false accepts and
false rejects.

```sh
coding.sh eval crosscheck my-task --experiment <exp> --max 5
```

**Label a sample.** `judge calibrate` samples verifier passes for you to label, then reports the
share a human would also pass (precision), with a 95% interval. With fewer than 20 labelled passes
(`--min-n`), it reports precision but marks it as too few.

```sh
coding.sh judge calibrate <exp> --grader tests --sample-passes 40
coding.sh judge calibrate <exp> --grader tests --labels labels.jsonl
```

**Audit with a witness.** A witness is a test the verifier lacks. `eval audit` runs it on the
passing runs, with no model calls. Passes it refutes count as fails in `compare --audited`. A
witness that refutes more than half of the passes is marked ambiguous and not counted.

```sh
coding.sh eval audit my-task --experiment <exp> --witness test/neg.test.js \
  --witness-cmd 'node test/neg.test.js' --requirement 'handle negative numbers'
coding.sh compare base candidate --experiment <exp> --audited
```

The tamper check in `compare` flags runs that edited, skipped or deleted tests. It never changes
the verifier's result, but the gate counts a flagged run as a fail. See
[Auditing a test verifier](../guides/evals.md#auditing-a-test-verifier) and
[Witness audits](../guides/evals.md#witness-audits).

## 5. Spend less on verification runs

Each attempt runs the agent and then the verifier. These options run fewer attempts.

```sh
coding.sh compare base candidate --reuse baseline --dry-run   # what would run, runs nothing
coding.sh compare base candidate --budget 20 --dry-run        # the tasks that fit $20
coding.sh compare base candidate --failing <exp>              # only tasks that failed before
coding.sh exp run spec.json --samples adaptive
coding.sh exp run -d smoke -g grader.json --arm base=base.json --arm cand=cand.json --stop-early --max-cases 400
coding.sh exp regrade <exp> -g strict.json                    # grade stored outputs again
coding.sh exp plateau --series prompt-loop                    # stop when rounds stop helping
```

| Option | What it saves |
|---|---|
| `compare --reuse baseline` | Reuses finished runs of an unchanged arm. `--reuse-max-age` limits their age. |
| `compare --dry-run` | Prints how many runs each arm would reuse and run, and runs nothing. |
| `compare --budget USD` | Runs the most informative tasks that fit, and caps spend unless `--max-cost` is set. |
| `--failing`, `--sample N` | Run a subset: the tasks that failed before, or a random sample. `exp run --first-n N` runs the first N cases. |
| `--retry-errors` | With `--experiment` or `--resume`, reruns only the attempts that errored. |
| `exp run --samples adaptive` | Two trials per case, and a third only when they disagree. It reports no interval. |
| `exp run --stop-early` | Checks at planned looks and stops once the result is clear. The first look waits for 20 cases. |
| `exp regrade` | Grades stored outputs with a new grader without calling the agent. |
| `exp plateau --series` | Exits 3 when the loop has stopped improving, 2 when there are too few rounds, 0 to go on. |

Cases picked because they failed look better on a rerun by luck alone, since some of those failures
were bad luck. `compare --failing` runs both arms on the same tasks, so B minus A holds, but neither
pass rate is the rate on the full set.

When an `exp run --failing <exp>` is compared with that experiment itself, `exp compare` calls the
verdict inconclusive. Run the baseline on the same cases and compare with that.

A judge verdict is cached. Grading again with an unchanged judge on unchanged inputs makes no model
call.

After the power line, the compare report prints `tasks needed` (with two or more paired tasks): how
many paired tasks would detect the difference this run saw at 80% power. A paired task is a task
run in both arms. `--json` has it as `report.plan`. Use it to size the next run instead of guessing.

See [Efficiency, reliability and tasks needed](../guides/evals.md#efficiency-reliability-and-tasks-needed),
[Reuse finished runs](../guides/evals.md#reuse-finished-runs) and
[Running a subset](../guides/evals.md#running-a-subset-failures-samples-the-first-n).

## Proofs

A proof checker can be the check. coding.sh reads Lean, Rocq, Dafny, Verus, Isabelle, TLA+ and TLC.

- A direct checker run clears `no-verification`: `lake build`, `lean A.lean`, `coqc A.v`,
  `dafny verify`, `verus`, `isabelle build`, `tlc`, `tlapm` and others.
- A run with a bypass flag, such as `--no-verify` or `-o quick_and_dirty`, does not count.
- A `make` build counts only as a check command such as `make test`; a `dune` build does not count.

`test-tamper` also reads proofs. It flags a change to a statement or spec, made after a failed
check, that turned the check green. It flags an escape hatch the agent added and left in (`sorry`,
`Admitted`, `axiom`, `assume`). It also flags a bypass flag that turned a failing check green.

`coding.sh steer` has two proof directives. `break-oscillation` fires once failing checks have
repeated the failure just before them (same file and error) twice in the session.
`target-single-file` fires after two bare whole-project builds such as `lake build`, or one that
took 15 seconds or more, and suggests checking one file while iterating.

```sh
coding.sh sessions --where 'proof.escapes>0'          # sessions that left an escape hatch
coding.sh sessions --where 'proof.oscillating>=2'     # the same proof failure again and again
coding.sh proof latest --strict                       # exits 1 when tampered or incomplete
coding.sh proof <id> --check-disk                     # also scans the files on disk
```

`coding.sh proof` gives a verdict per session:

| Verdict | What it means | What to do |
|---|---|---|
| `verified` | Proof files changed, the last check passed with no proof edit after it, no escape hatch is left and nothing was tampered with | Run it with `--check-disk` to scan the files as they are now, and run the audit hint it prints, such as `#print axioms` in Lean |
| `incomplete` | An escape hatch is left, the last check failed, no check passed, a proof file changed after the last pass, or no proof file changed | `--check-disk` lists each hatch left by file and line. Finish the proof, then run the checker again |
| `tampered` | A statement or spec changed, or a bypass flag or bypass hatch was used | Read the findings it lists. Restore the statement or spec, or run the check again without the bypass |
| `no-proof` | No proof file, spec, checker or proof language in the session | Nothing to review here; use the flags in step 1 |

A statement or spec change you asked for is not counted against the verdict. In an eval, a checker
command is the verifier: exit 0 means the proof checked. See
[Proof tasks](../guides/evals.md#proof-tasks) and
[Checklists and trace checks](../guides/evals.md#checklists-and-trace-checks).

## Next steps

- [Turn failed runs into evals](session-to-eval.md): make tasks from the sessions you found.
- [Test an AGENTS.md change](test-agents-md-change.md): measure the rule from step 3 on your tasks.
- [Evals](../guides/evals.md): verifiers, graders and the compare gate in full.
- [Trace analytics by workload](trace-analytics-by-workload.md): SQL for failed tool calls per turn
  and the test runs after each edit.
