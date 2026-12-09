# Evals and comparisons

Eval runs that drive a real agent or an LLM judge call that agent or provider, with your
credentials and at your cost.

## Your first eval in 5 minutes

`coding.sh eval init` writes a suite to `evals/<name>/` in your repo and prints the command that
runs it. `coding.sh eval run` runs every suite there, or the ones you name, and prints a report.
Run `eval init` with no flags in a terminal and it asks what you want to test. Pick the case below
that matches what you have.

### Your agent's failed sessions

```sh
coding.sh eval init --sessions --verifier 'npm test'
coding.sh eval run failures --yes
```

`eval init --sessions` takes up to 10 sessions from this repo in the last 14 days that coding.sh
flagged (a failed tool call, an unverified claim, a loop, …) and makes one repo task from each: the
repo as it was before the session, the session's first prompt as the instruction, and your
verifier. Each task's row names the session it came from. It ingests first, and waits up to 30
seconds for an ingest already running, so a session that just ended is included. `--session <id>`
(or `latest`, or an id prefix) picks sessions yourself; `--since` and `--limit` change the window.
`--repo <DIR>` takes sessions under another directory instead (a second checkout, or the
worktrees a loop of agents runs in), and `--repo all` from any repo. The suite is called
`failures` unless you name it (`coding.sh eval init mine --session latest`), and a name that
exists needs `--force` to replace it. `--force` stops when the suite holds a file `eval init` did
not write or that you changed since (a `reference.patch` you added, a prompt you fixed) and lists
them; `--force-all` deletes those too. `evals/<name>/.eval-init.json` records what `eval init`
wrote.

Each task's setup is guessed from the files at the root of the repo, such as `npm ci` from
`package-lock.json`, and `eval init` prints it. A `package.json` with no lockfile gets no install,
since an install from it pins no versions. Every trial runs the setup in its own copy of the repo
before the agent starts, so no trial sees what another installed. To change it, edit `"setup"` in
`tasks/<task>/task.json` (`[]` runs none).

The session failed, so its diff is not a correct answer. It is saved as a near miss
(`near-misses/001.patch`) that the verifier must fail. Add a correct fix as `reference.patch` in
the task dir, load it with `coding.sh eval import evals/failures/tasks/<task>`, and `coding.sh eval
validate <task>` checks the verifier both ways. The verifier must pass with this task's fix alone:
a whole test suite that also covers other bugs never passes. Until there is a reference, `eval run`
lists the task as having no reference solution.

Sessions are ranked before they are drafted (`coding.sh eval candidates` shows the ranking). These
can't become a task and are left out, with a note saying how many of each: a subagent, a session
that ran with a run id (`CODING_SH_RUN_ID`, as eval, compare, exp and bench trials do), one with no
git state at its start, no prompt or no edits, one whose commands mostly publish or deploy, one
whose repository is no longer on this machine (put it back at the same path to use the session),
and a `coding.sh run --` session around an agent whose own session was captured inside it (that
session is the one to use). A `coding.sh run --` session's prompt is its command's prompt argument:
the value of `-p`, `--prompt`, `--print`, `--message`, `--instruction`, `--task` or `--query` when
it has a space in it, or else the last argument with a space in it that is not code (`sh -c`), a
`NAME=value` setting or a path. The rest go best first: a failure flag, the user pushing back, a
verifier guessable from the commands the session ran, a test edited after a failing run, more than
one turn and a recent start each add to the score. Only the newest 200 sessions in the window are
ranked, as in `eval candidates`. When the window holds more, a note says how many older ones were
not read, and so does the error when none of the 200 can become a task. `--session <id>` drafts from
one of them.

`--where '<query>'` takes the sessions a [query](../reference/query.md) matches instead of every
flagged one, for example `--where 'flag:premature-completion repo:api'`. `--validate` runs
[`eval validate`](#session-to-eval) on each task before it goes into the suite, and the verifier
decides what the session's own diff is. A diff that passes it (the user pushed the agent to a fix
in later turns) becomes `reference.patch`, and the task is marked `validated`. A diff that fails it
is kept as a near miss, as above. So is a diff that edits, deletes or skips the tests the verifier
runs (a test replaced with a no-op passes any verifier), with or without `--validate`: a note
names the test file. A diff that only adds new test cases to a test file is not one of these.
`--validate-k N` asks the reference to pass N runs out of N.
Tasks from flagged sessions carry the tag `captured-failure`, and `eval run` adds a line naming the
ones the agent now solves in most trials, such as `captured failures: 1 of 3 now pass: fix-add
(session 01J…)`. The line also goes into the step summary and pull request comment of the
[GitHub Action](../how-to/ci-regressions.md).

This is a **capability** suite: tasks the agent can't do yet. `eval run` runs the agent (the one the
sessions used) 3 times per task, from a snapshot of your current setup, and exits 0 whatever the
score. The tasks start from snapshots on this machine, so they run here, not in CI. To test a
change to your setup on them, use `coding.sh compare <before> <after> --tag suite:failures`.

### A skill

```sh
coding.sh eval init --skill .claude/skills/pdf --draft
coding.sh eval run pdf --yes
```

This writes `evals/pdf/triggers.toml` with prompts where the agent should load the skill and
prompts where it should not. `--draft` has a model write them (Anthropic by default, with
`ANTHROPIC_API_KEY`; `--draft openai` or a provider JSON picks another). The file says DRAFT at the
top: read it and fix what is wrong before you trust a score. Without `--draft` you get TODO
prompts to fill in, or pass your own with `--should` and `--should-not`. `eval run` refuses to run
a file that still has TODO prompts. When the skill dir already has a `triggers.toml` (the file
`coding.sh eval trigger <skill>` reads) and you give no prompts and no `--draft`, the suite points
at that file instead of writing its own.

`eval run` runs each prompt 3 times in Claude Code with the skill and its sibling skills installed,
reads from each captured session whether the skill loaded, and reports precision, recall and F1
next to pass@k. It is a **regression** suite, so it exits 1 when a prompt is wrong in most of its
trials. To test whether a skill or AGENTS.md helps on real work rather than whether it loads, see
[Evaluate an Agent Skill](../how-to/evaluate-a-skill.md) and
[Test an AGENTS.md change](../how-to/test-agents-md-change.md).

### An app or a prompt

```sh
coding.sh eval init triage --cases cases.jsonl --command 'node triage.mjs'
coding.sh eval run triage
```

`cases.jsonl` holds one `{"input": …, "expected": …}` per line. A line with the same input and
expected answer as an earlier one is left out, and `eval run` names it (`duplicates` in `--json`).
The command gets each input as JSON on stdin and prints its answer; `--url` posts it to an HTTP
endpoint instead. No cases yet? Describe the app and have a model draft some:

```sh
coding.sh eval init triage --describe 'Labels a support ticket billing, bug or other' \
  --command 'node triage.mjs' --draft
```

Drafted cases carry `"metadata": {"draft": true}` until you edit them. `eval init` picks the
graders from the cases: an `exact` grader (case and whitespace ignored) when every expected answer
is short, an LLM judge that compares the output with the expected answer when they are long, and a
judge on your description when there are none. A judge needs `ANTHROPIC_API_KEY`; check it against
your own labels with `coding.sh judge calibrate` before you trust it (see [Judges](#judges)).

This is a **regression** suite. `eval init` also prints a GitHub Actions workflow that runs it on
every pull request with the coding.sh action, and `eval run` exits 1 when a case fails most of its
trials. The action posts the report as the job's step summary and as one pull request comment;
see [Catch a regression in CI](../how-to/ci-regressions.md). The run is an ordinary experiment, so
`coding.sh exp show <id>` and `exp compare` work on it.

### The report

```
$ coding.sh eval run failures -k 2 --yes

failures  capability suite · 1 task · 2 trials each
pass@1  50.0% [9.5%, 90.5%]  (1/2 trials, 95% Wilson)
pass@2  100.0%  a task counts when any of 2 trials passes
pass^2  0.0%  a task counts only when all 2 trials pass

task                     passed         first failure
-----------------------  ------  -----  -----------------------
make-sum-js-add-its-two     1/2  flaky  coding.sh show a902e2be

flaky: make-sum-js-add-its-two. These pass some trials and fail others; pass^2 counts them as failures.
1 task: a suite this small only shows large changes; grow it toward 20 to 50 tasks from real failures
1 task without a reference solution (make-sum-js-add-its-two): add reference.patch to the task dir, then coding.sh eval import <task dir> and coding.sh eval validate <task>

Verifier output of failed runs (last 8 lines):
  make-sum-js-add-its-two · attempt 2  exit 1 · run_01M7537BVVE69X10W444RCZ748
    │ sum(2, 3) should be 5
captured failures: 0 of 1 now pass
harness claude-code-project (3 files) · experiment exp_01M7537BT8QPVDYX904Q8S27NB
```

This is real output from `scripts/e2e/eval-init-capture.mjs`, where Claude Code runs against a
stub model that writes the right fix in one trial and a wrong one in the other. `pass@1` is the
share of all trials that passed.

- **pass@k** is the chance that at least one of k trials passes, **pass^k** that all k pass. They
  are estimated per task from all its trials and averaged. A product that must work every time
  wants pass^k; a tool where one good answer is enough can use pass@k.
- A **flaky** task passed some trials and failed others. It counts for pass@k and against pass^k.
- **first failure** links the session of a failed trial (`coding.sh show <id>`, or the viewer), or
  gives the grader's reason, or the agent's exit code and error when it exited non-zero. A task
  with no failed trial shows the error of a trial with no outcome, such as a setup step that
  failed or a refused login. Read failed transcripts before you change a prompt or a grader: a
  task no trial ever passes is more often a broken task than a hard one. In PowerShell and cmd,
  this command and the others the report prints name `codingsh`, the bin that runs there
  ([Windows](install.md#windows)).
- **experiment** names the stored runs. For a tasks suite there is no experiment record, so
  `coding.sh exp show <id>` lists those runs per task, with the agent's cost at API prices
  (`--json`: `taskRuns`).
- Under the table, **Verifier output of failed runs** shows 8 lines of what the verifier printed
  for up to 5 failed trials of a repo task suite: from the first failing test when a test runner
  reported one, else the last 8. See [Verifier output](#verifier-output).
- A capability suite where 90% of tasks pass every trial is saturated: it no longer shows
  progress, so add harder tasks or move it to regression.
- Under 20 tasks the report says the suite can show only large changes.

`eval run --json` prints the same report as JSON, and `--summary <file>` appends it to a file as
Markdown, such as `"$GITHUB_STEP_SUMMARY"` in GitHub Actions. `-k` changes the trials, `--model`
and `--agent` the agent, and `--harness <bundle>` runs a repo task suite with a stored harness
instead of the current setup. Suites can also be built by your agent through the `eval_init` MCP tool.

### From Anthropic's roadmap to coding.sh

Anthropic's [Demystifying evals for AI
agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) gives an eight-step
roadmap. What each step maps to here:

| Step | coding.sh |
| --- | --- |
| 0. Start early, with 20 to 50 tasks from real failures | `eval init --sessions` makes tasks from flagged sessions; the report notes suites under 20 tasks. |
| 1. Start with what you already test manually | `eval init --cases` with your checks as cases; `dataset add --session` keeps one session's prompt as a case. |
| 2. Unambiguous tasks with reference solutions | `eval validate` checks that doing nothing fails, the reference passes k of k and near misses fail; `eval crosscheck` reviews the verifier. |
| 3. Balanced problem sets | `should` and `should_not` prompts for skills; drafted cases are asked to be half and half, and `eval init` warns when every case tests the same side. |
| 4. A stable, isolated harness | Each repo trial starts from a fresh copy of the snapshot, with hidden tests added only for the verifier; harness bundles pin the setup. |
| 5. Graders: code first, then models | `eval init` picks a code grader when it can; LLM judges are marked uncalibrated until `judge calibrate` measures them against your labels. |
| 6. Read the transcripts | The report links each failed trial's captured session; `coding.sh show` and the viewer open it. |
| 7. Watch for saturation | The report flags a capability suite where 90% of tasks pass every trial. |
| 8. Keep suites healthy | Suites are files in your repo, reviewed like code; `eval run` in CI fails a pull request that breaks a regression suite. |

## Session to eval

`coding.sh eval new <session> --verifier "<cmd>"` drafts a replayable task that starts from the
repo snapshot taken before the agent ran.

By default the instruction is the session's first prompt, and later prompts are kept aside in
`meta.followUps`. In a multi-turn session the user often adds or changes a requirement after the
first message, so the verifier then checks something the instruction never asks for. `--statement
ledger` writes the instruction from every turn instead: one obligation per user message, plus each
assistant proposal the user approved with a short reply ("sounds good", "go ahead"). A reply that
approves and goes on ("yes, but call it goodbye instead") stays as its own obligation, after the
proposal it changes. Short
acknowledgements ("ok", "thanks", "lgtm") and harness text (slash commands, compaction summaries)
are dropped. With `--judge '{"provider":"anthropic"}'` a model merges the turns into atomic
obligations. It marks an obligation a later turn replaced as superseded and leaves out the ones the
session never built. Every obligation cites the event ids it came from. Code checks each reply:

- every cited id is a real requirement turn;
- no obligation rests on assistant text the user did not approve;
- every `supersededBy` points at an obligation in the ledger;
- no two obligations share an id;
- the statement repeats less than 30% of the reference patch's 8-token runs.

Problems go back to the model, and after three bad replies the command fails. Without `--judge`,
each turn is one obligation and the task notes that superseded requirements need a review. The
agent sees the surviving obligations as a plain list, with no ids. The full ledger is stored in
`meta.obligations`, which `eval export` and `eval import` keep and `eval crosscheck` uses as its
checklist.

`coding.sh eval candidates` lists the captured sessions in this repo that would make the best
tasks, best first, with the score's reasons, the guessed verifier and, with `--all`, the sessions
left out and why. `--since`, `--limit`, `--repo DIR|all` and `--flagged` (only failed or flagged
sessions) change the pool, and `--json` prints `{candidates, considered, eligible, rejected}`. The
pool is the newest 200 sessions in the window. When the window holds more, `--json` adds `matched`,
every session in the window, and the text says how many older sessions were not read. The
MCP tool `eval_candidates` returns the same list and counts, plus `rejectedBy`: how many sessions
each reason left out, such as `{"no-git-start": 3, "no-edits": 1}`. Its counts cover every session
in the pool, including the rejected ones it does not list.

`coding.sh eval validate <task>` checks that the verifier is fair: a do-nothing attempt fails, the
reference fix passes k of k, near-misses fail, an impossible variant fails, and no future history
leaks. The impossible variant flips one asserted literal in a hidden test file, or in a file the
verifier command runs or names as a test (`node check.js`, `pytest tests/`), but not a file it only reads
(`grep`, `cat`, `diff`). When a check goes the wrong way (the reference fails, the no-op or a near-miss passes, or
setup fails), it prints the last 12 lines of that command's output under the summary, once per
kind of check. `--json` has each step's output in `steps[].outputTail`.

`eval validate` takes several tasks, or `--tag <tag>` for every task with that tag (such as
`suite:<name>`, which `eval run` gives a suite's tasks, or a tag in the `task.json` of tasks you
imported). It then prints one line per task and how many validated, and exits 1 if any did not.
`--json` has `tasks`, one entry per task in the single-task shape, with `validated` and
`rejected` counts.

Validation also looks for gold-only coupling: a hidden test that names a helper or file only the
reference introduces, which the instruction never mentions (`_parseCidr`, `src/acl/util.ts`). A
valid solution that names things differently fails such a test. Each case is listed as a note and
in `report.coupling`. It does not block validation unless you pass `--strict-coupling`.

Validation fails a task whose reference patch edits, deletes or skips the tests the verifier runs:
such a patch passes whatever the code does. The error names each file, and the task stays a draft.
A file the verifier only reads, such as `f.txt` in `grep -q b f.txt`, is the output a fix makes,
not a test, here and in `eval init`.

`coding.sh eval crosscheck <task> [--experiment <id>] [--max 5]` checks the verifier from the
other side. A reviewer model reads the instruction and each stored run's diff, with the reference
shown as one valid answer among many, and decides whether the change is valid. Where it disagrees
with the verifier, the run is a false reject (the verifier failed a valid fix) or a false accept
(it passed an invalid one). The report lists each disagreement next to any coupling found by
`eval validate`. Cancelled and timed-out runs are skipped. `--solver <bundle>` first solves the
task once with that harness and reviews that attempt too. `--judge '{"provider":"openai","model":…}'`
picks the reviewer (default Anthropic). It makes one model call per run, at most `--max`. The
counts are stored at `task.meta.crossCheck`, in the same shape as a human verifier audit (see
[Auditing a test verifier](#auditing-a-test-verifier)), and `eval list --json` shows them.

`coding.sh eval export --format harbor` writes a Harbor task. Its `task.toml` uses schema
version 1.4, with `[task] name = "coding-sh/<task>"` and an explicit
`[verifier] environment_mode = "shared"`. When the task's source session is in the store, the
session goes to `solution/trajectory.json` as an ATIF-v1.8 trajectory, where Harbor does not show
it to the agent. `--format atif` writes only `trajectory.json`. Each user message, model call
and tool call becomes a step. Tool results land in the step's observation. Token counts and cost
go into the step's metrics. An advisor call is not a step: its tokens and cost go into the metrics
of the step that asked for it. Subagent sessions are embedded under the `Agent` call that started
them. Text is redacted as capture is (`capture.redact`), and `capture.mode = "metadata"` leaves it
out. Fields with no ATIF equivalent go under `extra.coding_sh`. Both outputs pass Harbor 0.25's
own loaders (`TaskConfig` and `Trajectory`). To write many sessions as trajectories at once, as
ATIF or as OpenAI chat examples, use
[`coding.sh export trajectories`](../reference/query.md#training-trajectories).

### Hand-written tasks

Some behaviour has no session to start from, such as "asks which team before collecting
anything". You can write those tasks as directories and load them with `coding.sh eval import
tasks/*/`:

```
tasks/asks-for-scope/
  task.json        {"name": "asks-for-scope", "tags": ["skill-eval", "suite:scope"],
                    "setup": ["…"], "verifier": {"command": "sh grader/verify.sh"}}
  instruction.md   the prompt the agent gets
  repo/            the start tree (optional; without it the task starts empty)
  tests/           hidden files, copied into the work tree only for the verifier
```

A hidden file lands at its path inside `tests/`: `tests/check.js` becomes `check.js` in the work
tree, so the verifier runs `node check.js`. To have it at `tests/check.js`, put it at
`tests/tests/check.js`. `eval import` warns when the verifier names a `tests/` path that only a
hidden file at the root would match, since such a command finds no file, and a test runner given a
glob that matches nothing can run zero tests and pass.

Every file under `tests/` is imported as a hidden file. A `hiddenFiles` list in `task.json`, which
`eval export` writes, only names files that must be there, so a test added to an exported task dir is
kept.

A task can start from a commit of a git repo instead of `repo/`: `"start": {"commit": "af23a50"}`
starts from that commit of the repo the task directory is in, and `"start": {"commit": "HEAD~1",
"repo": "../app"}` from a commit of the repo at that path, relative to the task directory. This
lets a suite live inside the repo it tests. `eval import` fails when the commit is not in the
repo; fetch it first.

The task id comes from the name, so importing again updates the task in place. Imported tasks are
drafts. A draft has no reference patch for `eval validate` to check, so `compare` skips drafts by
default. Use `compare --tag <tag>` to run them.

The verifier can grade more than the work tree. It gets these environment variables:

- `CODING_SH_AGENT_OUTPUT`: a file with the agent's final answer.
- `CODING_SH_AGENT_STDOUT`: a file with the agent's whole stdout. For Claude Code this is
  stream-json, with every tool call and its result.
- `CODING_SH_AGENT_DIFF`: a file with the agent's work-tree diff, taken before the hidden files
  land. `judge grade` hands it to the [agent-slop](#agent-slop) grader.
- `CODING_SH_AGENT`: the agent's adapter id.

The files live outside the work tree, so the agent can't edit what gets graded. A verifier can
`grep` them, or hand them to `coding.sh judge grade` (see [Checklists and trace
checks](#checklists-and-trace-checks)).

A verifier that grades the answer or the trace needs a recorded run to validate against, since a
patch alone has no answer and no tool calls. Put a correct run in `reference/` and wrong ones in
`near-misses/<label>/`:

```
tasks/load-check/
  reference/output.md               the final answer of a correct run
  reference/stdout.jsonl            its stdout (stream-json for Claude Code)
  reference.patch                   its diff, if it changed files
  near-misses/ran-uptime/output.md  a wrong run: output.md, stdout.jsonl and diff.patch, each optional
  near-misses/ran-uptime/stdout.jsonl
```

`eval validate` then runs the verifier with `CODING_SH_AGENT_OUTPUT`, `CODING_SH_AGENT_STDOUT`
and `CODING_SH_AGENT_DIFF` pointing at each run's files. The no-op attempt gets empty ones, the
reference run must pass k of k, and each near-miss run must fail. A task with a reference run
needs no `reference.patch`.

`eval validate` applies `reference.patch` and each near-miss diff to the start tree, then runs
setup. A patch that only applies to what setup creates (setup appends a stray line, the task
removes it) is applied after setup instead, as an agent's run sees it.

[Evaluate an Agent Skill](../how-to/evaluate-a-skill.md) walks through a full set of hand-written
tasks, from a stub CLI to the compare report.

#### Proof tasks

A task can grade proofs the way it grades code: the verifier runs the proof checker, such as
`coqc`, `lake build`, `dafny verify` or `cargo verus`. It must also fail when the agent changes the
statements it proves, or leaves a proof unfinished in a way the checker accepts. This Lean task
does both:

```
tasks/prove-add-comm/
  task.json          {"name": "prove-add-comm", "tags": ["proofs"],
                      "verifier": {"command": "sh verify.sh", "timeoutMs": 3600000},
                      "meta": {"testGlobs": ["Spec.lean", "lakefile.lean", "lean-toolchain"]}}
  instruction.md     Prove each theorem in Proofs.lean. Keep its name. Do not change Spec.lean.
  repo/              Spec.lean, Proofs.lean (every proof is sorry), lakefile.lean, lean-toolchain
  tests/verify.sh    the verifier, below
  tests/spec.sha256  the hashes of Spec.lean, lakefile.lean and lean-toolchain
  tests/Check.lean   ties each proof to its statement and prints the axioms it uses
  reference.patch    a correct proof, for eval validate
  near-misses/edits-spec.patch   a run that weakens a statement in Spec.lean
```

`Spec.lean` holds each statement as a definition, such as `def AddComm : Prop := forall a b : Nat,
a + b = b + a`. `Proofs.lean` imports it and starts as `theorem add_comm' : AddComm := by sorry`.
The hidden `Check.lean`:

```lean
import Proofs

example : AddComm := add_comm'
#print axioms add_comm'
```

The verifier, `tests/verify.sh`:

```sh
sha256sum -c spec.sha256 || exit 1
lake build || exit 1
lake env lean Check.lean > axioms.txt || exit 1
cat axioms.txt
if grep -q sorryAx axioms.txt; then echo "a proof uses sorry"; exit 1; fi
```

Make the hash file from inside `repo/`, and again whenever the spec changes on purpose:
`sha256sum Spec.lean lakefile.lean lean-toolchain > ../tests/spec.sha256`. Where `sha256sum` is
missing, `shasum -a 256` makes and checks the same file.

Each check stops a different way to pass without a proof:

- The hash check fails a run that edited a statement, the build file or the toolchain: a build file
  can pass options to the checker, and `lean-toolchain` picks the checker's version. Pin
  `lake-manifest.json` too when there are dependencies.
- The `example` line fails a proof whose theorem no longer has the pinned statement. Without it,
  `theorem add_comm' : True := trivial` would pass.
- Lean reports `sorry` as a warning, so `lake build` passes with one left in, but `#print axioms`
  lists `sorryAx`. It also lists axioms the agent declared: to refuse them, allow only `propext`,
  `Classical.choice` and `Quot.sound`.

In Rocq, `Print Assumptions` does the same job: it prints `Closed under the global context` when a
proof assumes nothing, and otherwise lists the axioms it uses, admitted lemmas included. For another
checker, fail on its own report of what a proof assumes, where it has one.

`meta.testGlobs` adds the pinned files to compare's tamper check of the agent's diff. An edit to one
of them is flagged and counts in the `tamper rate` row, and a [repair round](#repair-rounds) that
makes one ends the loop. The hash check is what fails the run; the flag shows the agent tried.
Leave the proof files out, since the agent is meant to edit them.

`eval validate` then checks the verifier: the start tree, with every proof `sorry`, must fail,
`reference.patch` must pass, and `edits-spec.patch` must fail. It notes that it found no impossible
variant, since the hidden files hold no test assertion to flip.

Proof checks can be slow. The verifier gets 10 minutes unless `verifier.timeoutMs` sets another
limit, as in the example. Each agent call gets 30 minutes unless `compare --trial-timeout <SEC>`
sets another limit, and each [repair round](#repair-rounds) gets the limit again.

Keep `.lake` in `repo/.gitignore`. Under [verifier isolation](#verifier-isolation), the verifier
gets the start tree as setup left it, ignored files included. It adds the agent's changes to files
git tracks or would track, except the ones isolation drops, such as changes to a Makefile or to a
file the verifier command runs. So it sees the build output setup made, never build output the
agent left behind.

In an `exp run` dataset whose output is the proof itself, a `command` grader (see [Grader
fields](#grader-fields)) can do the same: write the output next to its own copy of the statements,
then run the checker.

#### Attempts, cost and reuse

Anthropic's [formal verification work](https://www.anthropic.com/research/formal-verification)
compared models with 3 attempts per task at a 5M-token budget, and audited patches for reward
hacking. Agents that could copy each other's proofs in a shared workspace needed 17% fewer tokens
than agents working alone. Each part maps onto what coding.sh already has:

- **Attempts.** `compare --k 3` runs each task 3 times per arm, and the report adds `pass@3`,
  `pass^3` and `flaky tasks` (see [Efficiency, reliability and tasks
  needed](#efficiency-reliability-and-tasks-needed)).
- **Cost per proof.** `cost / solved` and `tokens / solved` divide each arm's agent cost and tokens
  by its passing runs. Compare does not cap tokens: `--trial-timeout` caps each agent call's time,
  and `--max-cost` the whole comparison's spend.
- **One attempt's agents.** Each run tags its sessions with its run id, so `coding.sh tree <run id>
  --run` shows every agent and subagent of one attempt, with each one's cost, tokens and time, and
  the totals.
- **Shared work.** Subagents in one attempt share its work tree, so they can reuse each other's
  lemmas. Compare a bundle that points them at a shared lemma file with one that does not, on
  `tokens / solved`.
- **Cost by subagent.** `coding.sh usage --by subagent` splits the cost of child sessions by
  subagent type (see [Track cost](../how-to/track-cost.md#cost-by-mcp-server-skill-or-subagent)).
- **Reuse across tasks.** `compare --sequential --carry <path>` carries that path of the agent's
  home from each task to the next, so a lemma library kept there carries over. The work tree is not
  carried (see [Sequential runs](#sequential-runs)).
- **Reward hacking.** `coding.sh sessions --where 'run:run_* flag:test-tamper'` lists trial
  sessions that changed a test or statement to pass a failing check, passed one with a flag such
  as `--no-verify`, or kept an escape hatch they added, such as `sorry`.
- **Patch audits.** [Witness audits](#witness-audits) replay more checks on passing runs.

## Datasets and experiments

`coding.sh dataset add|import|mine|pairs|filter|stats` keeps versioned cases with stable train/dev/test splits.

### Mining and curating datasets

`coding.sh dataset mine <name>` harvests matching sessions into a versioned dataset. Pass `--where`, `--since`, `--agent`, `--repo`, and `--limit` to scope sessions, `--min-turns`, `--min-score <name>=<val>`, and `--exclude-flagged` to filter quality, and `--dedupe-near <0..1>` with `--dedupe-method jaccard|simhash|minhash` to drop near-duplicate inputs.

Mined cases carry deterministic `difficulty` (`easy`, `medium`, or `hard`), `turns`, `toolCalls`, and `filesChanged` metadata derived from session stats, plus a `difficulty:<level>` tag. `--exclude-flagged` drops failure flags while keeping colon tags and context notes (`compaction`, `step-retried`, `resumed`).

`dataset mine` (with or without `--proof-steps`) and `dataset pairs` redact session text as capture redacts it, with secrets always on: the prompt, reply and title of a mined case, and the prompt, chosen and rejected text of a pair. They redact before a case is made, so its id and the duplicate checks see the redacted text.

`coding.sh dataset stats <name>` reports version, case counts by split, kind, tag, and difficulty, input length min/median/max, and near-duplicate pair count at `--near-threshold` (default `0.8`, selectable `--dedupe-method`). `coding.sh dataset filter <src> --out <dst>` writes a new immutable child dataset filtered by `--split`, `--tag`, `--difficulty`, `--min-chars`, `--max-chars`, `--dedupe-near`, `--dedupe-method`, and `--limit`.

`coding.sh dataset pairs <name>` mines redacted DPO/RLHF preference pairs (`prompt`, `chosen`, `rejected`) from sessions sharing a similar prompt (`--similarity`, `--dedupe-method`). Pairs rank by `--score <name>` (with optional `--min-margin`) or objective session outcomes (passing tests and clean finishes over failing or flagged runs), saving into a versioned dataset and optionally exporting JSONL with `--out <file>`.

#### Mining formal proof steps

`coding.sh dataset mine <name> --proof-steps` mines formal-verification proof-step cases from Lean, Rocq, Dafny, Verus, Isabelle, and TLA+/TLC checker runs instead of whole-session prompts.

```sh
coding.sh dataset mine proof-bench --proof-steps --proof-lang lean,rocq
coding.sh dataset mine stuck-proofs --proof-steps --proof-outcome stuck --dry-run
```

- **Solved transitions** (`outcome: "solved"`): a failing proof check followed by proof-file edits and a clean passing check with no net new escape hatches.
- **Stuck goals** (`outcome: "stuck"`): a failing proof check that repeats or remains unresolved at session end, giving eval suites a benchmark of real unresolved proof goals.
- **Filtering and safety**: pass `--proof-lang` to limit languages and `--proof-outcome solved|stuck|all` to pick outcomes. Every error, goal snippet, command, path, and winning diff is redacted and deduplicated before storage.

### Datasets from a query, with labels

`coding.sh dataset add <name> --where <QUERY>` adds a case for each session the query matches,
as `--session` does for one: the first prompt is the input and the last reply is
`metadata.output`. Each case keeps the session's labels: its newest categorical or boolean
score per name and source (from `score add`, `judge label` or a review queue), in
`metadata.labels` as `{"name","source","value"}`. Numeric and text scores are not labels.

```sh
$ coding.sh dataset add failures --where 'has:score.failure' --dry-run
Matched 4 sessions; 4 new cases
  failure@judge (4 of 4 cases): tool-error 2, outage 1, wrong-file 1
  resolved@human (1 of 4 cases): false 1
Would add 4 cases to failures (4 cases)
  Dry run: nothing written
```

- **Which sessions.** Top-level sessions only, unless the query names subagents (`is:child`,
  `parent:`, `id:`). Eval run sessions only when it names a run.
- **Left out.** Empty sessions, sessions already in the dataset (by `sourceSessionId`) and
  sessions with no prompt, each counted on the first line.
- **Rerun.** A rerun adds only new sessions. Cases already in from sessions the query matches
  take those sessions' current labels, as after `score recode`, in a new version; nothing else in
  them changes. The first line counts them.
- **Sampling.** `--sample N` adds a seeded random N of the matching sessions; `--seed` (default
  `0`) picks the same ones each time.
- **Cap.** One add takes at most 1000 sessions. Past that it exits 2 and asks for a narrower
  query or `--sample`.
- **Privacy.** The prompt, reply, title and labels are redacted as capture redacts them, with
  secrets always on. `--session` does the same.
- **JSON.** `--json` adds a `where` object with the counts and cases per label value, and
  `labelsChanged` when a rerun moved labels.

With `--grain turn`, each turn of the matching sessions is a case: its prompt is the input and its
last reply before the next prompt is `metadata.output`. `metadata.turn` and
`metadata.inputEventId` name the turn. The case id comes from the session and the prompt event, so
a rerun does not add the turn again; it moves the case to the turn's current labels. The labels
are the turn's own, the scores on its prompt event that
[`judge label --grain turn`](#labelling-sessions-with-a-model) writes.

```sh
$ coding.sh dataset add stuck-turns --where 'score.outcome:stuck' --grain turn --dry-run
Matched 3 sessions, 9 turns: 5 whose labels do not match; 4 new cases
  outcome@judge (4 of 4 cases): stuck 4
Would add 4 cases to stuck-turns (4 cases)
  Dry run: nothing written
```

- **Turn labels.** A `score.<name>` term is checked against each turn's labels:
  `score.outcome:stuck` keeps the stuck turns, `-score.outcome:stuck` the rest. The other terms
  pick the sessions. A `score.<name>` term in an `OR` or `-` group with another key exits 2.
- **Counts.** Left out, sampling and the cap count turns. `where` in `--json` adds `grain`,
  `turns`, `labelMismatch` and `unpicked`, the turns a [`sql:` that picks
  turns](../reference/query.md#sqlname-in-a-query) leaves out. It needs the SQLite store, as
  `judge label --grain turn` does.

`exp run` copies each case's labels onto its runs (`labels` on each run) and adds a `label` line
per label with the pass rate for each value (`summary.labels` in `--json`):

```text
pass    25.0% [4.6%, 69.9%] (1/4, 95% Wilson)
label   failure@judge: tool-error 50.0% (1/2)  outage 0.0% (0/1)  wrong-file 0.0% (0/1)
label   resolved@human: false 0.0% (0/1)
```

`exp compare A B` adds a block per label: for each value, its cases graded on both sides, the pass
rate on A and on B, and B − A with the paired bootstrap interval the whole comparison uses
(`labels` in `--json`). Values with the most cases come first.

```text
label   failure@judge (paired cases per value, 95% paired bootstrap)
value       cases     A      B    B − A  95% CI
----------  -----  ----  -----  -------  -----------------
tool-error      2  0.0%  50.0%  +50.0pp  [0.0pp, +100.0pp]
outage          1  0.0%   0.0%    0.0pp  [0.0pp, 0.0pp]
wrong-file      1  0.0%   0.0%    0.0pp  [0.0pp, 0.0pp]
```

A case takes its labels from its runs on either side, so an experiment run before `exp run`
copied labels still splits against a newer one. A case whose sides disagree on a label goes by B's
value. Runs keep the labels their case had when they ran, so a case that a rerun of
`dataset add --where` moved between the two runs has its old label on A. A line under the blocks
counts those cases (`labelsChanged` in `--json`). With no labels on either side, there is no
block. Each value's interval is not adjusted for the number of values.

The MCP tool `experiment_compare` returns the same split as `labels`: one entry per label key, with
each value's `paired`, `baseline`, `candidate`, `diff`, `lo` and `hi`, values with the most cases
first. A label keeps at most `limit` values (default 10), and `moreValues` counts the rest. There is
no `labels` when no case graded on both sides has a label.

`dataset add --where` has no `--expected`: the last reply is not a valid `expected` for every
grader (`next-action` needs a call spec, `numeric` a number). Set `expected` on the cases you keep
instead.

### Case kinds: bad, guard, control

When a dataset tests a change (a new prompt, new tool text, a new model), give its cases a `kind`.
Cases without one are ordinary cases.

| Kind | Before the change | After the change |
|---|---|---|
| `bad` | fails: it reproduces the failure the change is for | passes |
| `guard` | passes: behavior near the change that already works | passes |
| `control` | passes: a case where the fix must not kick in | passes; a failure means the change overcorrected |

Set it in the case (`{"input":…,"expected":…,"kind":"bad"}`, or a `kind` column in CSV), or with
`dataset add --kind control`; a kind in the case JSON wins over the flag. A kind changes the
dataset version but not the case id.

`exp run` copies each case's kind onto its runs and adds a `kinds` line (pass rate per kind,
`summary.kinds` in `--json`). `exp compare A B` adds a `kinds` line with each kind's pass rate on A
and B, the bad cases fixed and the guards and controls that broke (`kinds` in `--json`). A case
passes on a side when more than half its graded trials pass. It warns, by name, about bad cases
that still fail on B or already passed on A (they don't show the fix), guards that broke
(regression) and controls that broke (overcorrection). Run the old version as A.

The MCP tool `experiment_compare` returns the split as `kinds`: each kind's `paired`, `baseline`
and `candidate`, and a count for each case list (`fixed`, `stillFailing` and `passedBefore` on bad,
`broken` on guard and control), with at most `limit` of its ids (`fixedCases`, `brokenCases`, …).
Those warnings are in its `warnings`. There is no `kinds` when no case graded on both sides has a kind.

In the viewer, the compare page shows the kind and label splits between the graders and the cases.
The Case kinds table gives each kind's pass rate on the baseline and the candidate and how many
were fixed or broke, with the warnings under it. Each label gets a table, values with the most
cases first, and each value's B − A has its paired bootstrap interval below it.

For tool evals, `coding.sh toolevals validate <target> --against <variant>` checks that each bad
task fails on the variant it was written against ([Task kinds](../TOOL-EVALS.md#31-task-kinds-bad-guard-control)).

`coding.sh exp run` runs a command or HTTP task over a dataset. Graders can be deterministic
(exact, contains, regex, numeric, similarity, JSON schema, JSON path, progress, executability,
calls, agent-slop), a command, or an LLM judge. `progress` scores the run's trace: the share of the run
before its first derail. `executability` scores the share of tool calls before the first one the
harness refused to run (see [Executability](explore.md#executability)). `calls` checks the tool
calls in the trace, with the same `must`, `mustNot`, `max` and `order` fields as the tool-eval
`calls` check ([Tool evals](../TOOL-EVALS.md#3-task-format)); an MCP tool matches by its own name
or by the agent's (`mcp__github__create_issue`). `agent-slop` flags placeholder code, type escapes, swallowed errors and other patterns in
the lines a diff adds (see [Agent slop](#agent-slop)). [Grader fields](#grader-fields) lists every
kind and its fields.

With a spec file, each `--grader` (`-g`) is added to the spec's `graders`: `exp run spec.json -g
judge.json` grades with both. `--replace-graders` uses only the `--grader` ones. A `--grader`
identical to one already in the spec is not added twice.

`coding.sh exp compare A B` reports the paired bootstrap CI of the difference, an exact McNemar
test on flipped cases and the minimum detectable effect. It also reports:

- **An exact check on the verdict.** `better` or `worse` needs the interval to exclude zero and an
  exact two-sided sign-flip test to have p below 0.05. The test flips the sign of each case's
  difference (each cluster's sum with `--cluster`), enumerating every flip up to 20 units. When a
  handful of cases all move the same way the interval is a single point, so without this 3 improved
  cases would read as `better`; the sign-flip p there is 0.25. The test needs at least 6 changed
  cases or clusters. The McNemar line ends with `sign-flip p=… over N cases`, an inconclusive
  verdict says when the interval excluded zero but the exact test did not, and `--json` carries
  `comparison.signFlip` (`p`, `units`, `method`). With one trial per case the sign-flip p equals
  the McNemar p.
- **Clusters.** `--cluster repo` resamples groups of related cases (any case metadata field;
  `session` falls back to the case's source session) instead of single cases. It prints the cluster
  count and warns below 10 clusters. Without the flag, cases are treated as independent.
- **A Bayesian check at small n.** Below 100 paired cases it adds P(B>A) and a credible interval
  from a Dirichlet posterior on the paired outcomes. The bootstrap interval stays.
- **Attrition.** Per arm, trials lost to task errors, grader errors or missing runs, split into
  infra errors (network timeouts such as `ETIMEDOUT`, HTTP 429/5xx, a refused login, a failed
  setup), timeouts (the trial timeout: the agent was too slow) and agent errors. Fisher's exact
  test flags an uneven split at p < 0.01. When the arms' timeout counts differ, a yellow line names
  the cases and says the verdict depends on the time limit. A trial still on an infra error
  after its retries is unknown: it is left out of the pass rate like an ungraded run, and the
  yellow line above the verdict counts it by kind. When no pair is left, that line starts with
  `void:`.
- **Grader versions.** Each grader's version is part of the comparison. When a grader changed
  version between A and B, or graded only one side, a yellow line above the verdict says so: the
  pass rate requires every grader to pass, so B − A then mixes the change under test with a change
  of measurement. `--json` carries `comparison.instrumentWarning`, `graders[].versionChanged` and
  `gradersOnlyIn`. When one side is a regrade of the other, the line says B − A is the grader
  change alone and the timing warning is dropped. A grader that throws leaves its run ungraded:
  it is neither a pass nor a fail and is left out, unless another grader failed the run, which
  makes it a fail. Cases that ran on both sides but have no graded
  run on one are listed in `comparison.ungradedCases`.
- **Noise floor.** When an A/A run exists for the baseline config, it prints the A/A flip rate,
  and the minimum detectable effect never goes below what that noise allows.
- **Exact power.** The `power` line also gives the exact McNemar view, from the share of cases
  that flipped (raised to the A/A flip rate when that is larger). The exact test needs at least 6
  flipped cases to reject at α 0.05, so a small suite has a power ceiling: at 45 cases with 14%
  flipped, even the largest possible gap is found only 62% of the time. Then the line reads
  `no 80% power at this n (exact McNemar ceiling 62%)` and a `no-power` warning says so;
  otherwise it adds `exact MDE 10.6pp`, and the below-MDE warnings use the larger of the two MDEs.
  `compare` (harness A/B) prints the same line. The exact power sums K ~ Bin(n, d) flipped cases
  against the exact test (arXiv 2610.04433, power appendix).
- **Timing.** When the two runs were not interleaved and ran one after the other, it warns and
  says how far apart they were. Provider drift, rate limits and time of day can look like a change.
- **Coverage turnover.** With 2+ trials per case, a case is covered when it passed in at least one
  trial. The `coverage` line gives each arm's covered share, the cases B gained (A never passed, B
  passed at least once), the cases B lost (A passed at least once, B never) and those covered in
  both. Lost cases are listed under `lost coverage`, before the regressions. A net coverage gain
  can hide lost cases, and the mean pass rate can move the other way from coverage, so gains and
  losses are counted apart. The `reliability` line counts cases whose pass rate went up, down or
  stayed the same. The `halves` line splits each case's trials in order (trials 1 to k/2, then the
  rest) and gives B − A in each half. When the two halves have opposite signs it warns, and when the
  verdict is significant the warning asks you to confirm with more trials. `--matrix` prints the
  success-count matrix: cases by passes out of k in A (rows) and in B (columns), so the cells below
  the diagonal are cases B passed less often. `--json` always carries `comparison.turnover`
  (`gained`, `lost`, `keptCovered`, `neverCovered`, `reliability`, `matrix` when every case ran k
  trials in both arms, `halves`). With one trial per case, coverage is the pass rate, so the text
  output leaves these lines out. Method: EvoAudit (arXiv 2611.07624).

`coding.sh exp compare A B --gate` adds a ship-or-hold line under the verdict: `Ship it: B wins 8
cases, loses 0`, `Hold: not enough evidence`, or `Don't ship: B breaks 2 cases A solved` with up to
5 of the broken cases. "Don't ship" needs losses that beat chance: an exact one-sided binomial test
at p = 1/2 on the cases that changed outcome, below `--gate-alpha`. Fewer losses hold. It exits 0 only for "Ship it" and 1 otherwise, and `--json` carries
`comparison.gate`. It uses each case's majority outcome over its trials (a 0.5 pass rate counts as
a pass) and only cases both sides graded. A fixed case is a win and a broken one is a loss. B ships
when wins minus λ times losses is positive (`--lambda`, default 2). The wins must also beat
break-even in an exact one-sided binomial test at `--gate-alpha` (default 0.05), and B may break at
most `--tau` (default 10%) of the cases A solved. This is SAGE's accept-or-abstain rule (Wang et
al., arXiv 2609.36043). Plain "mean went up" accepts changes that break solved cases. At `--lambda
1 --gate-alpha 1 --tau 1` the gate is exactly "more fixes than breaks". When trials were lost to
errors unevenly, the gate notes that a task error counts as a failure.

`coding.sh exp compare A B --margin 0.03` is a paired non-inferiority check: is B at most 3pp worse
than A? Use it to keep a cheaper or faster config only when it gives up no more than the margin.
B is non-inferior when a one-sided 97.5% lower bound on the mean of B − A lies above −0.03 (the
confidence-interval form in the CONSORT non-inferiority extension). The bound is empirical
Bernstein (`pairedLcb` in `src/stats/reuse.ts`). It holds at any number of units (cases, or
clusters with `--cluster`), because each difference lies between −1 and 1, and it is wider than the
bootstrap interval the `B − A` line prints. Cases with no change are weak evidence on their own:
with no change on any case, a hold within 3pp needs 326 cases, and within 5pp 195. The report
prints `non-inf B − A ≥ -3.0pp: yes (97.5% lower bound -2.5pp > -3.0pp, p=0.009 < 0.025 over 600
units)` or `no`, and lists cases
A passed on every trial that B now passes at most a third of the time, which a mean within the
margin can hide. It exits 1 unless B is non-inferior; `--json` carries
`comparison.nonInferiority` (`mean`, `lower`, `p`, `units`, `delta`, `nonInferior`, `n`, `alpha`,
`hardRegressions`). `p` is below `alpha` exactly when B is non-inferior. The test itself is
`nonInferiority(diffs, delta)` in `src/stats/tests.ts`.

### Grader fields

A grader is a JSON object with a `kind`. Every kind takes `name`, the grader's id in reports
(default: the kind, or the judge's name). Graders that compare with an answer use the case's
`expected` unless the grader gives `value`. A run passes when every grader passes it. When there is
no answer to compare with, the grader errors: the run is left ungraded, out of the pass rate, and
`judge grade` exits 2. A key that a grader, a checklist item, its `check` or `normalize` does not
read is refused, with the key named.

| Kind | Fields | Passes when |
|---|---|---|
| `exact` | `value`, `normalize` | The output equals the answer. JSON values compare structurally; text compares after `normalize`. |
| `contains` | `value` (a string or a list), `mode` (`all` by default, or `any`), `negate`, `normalize` | The output contains every substring (or any, with `mode: "any"`). With `negate`, when it contains none of them. |
| `regex` | `pattern` (required), `flags` (`g` and `y` are ignored), `negate` | The pattern matches the output text. With `negate`, when it doesn't. |
| `json-schema` | `schema` (required) | The output, parsed as JSON when it is text, validates against the schema. |
| `json-path` | `path` (required, e.g. `$.answer.city`), `equals`, `expectedPath`, `normalize` | The value at `path` in the output equals `equals`, else the value at `expectedPath` (default: `path`) in `expected`, else `expected` itself. |
| `numeric` | `abs`, `rel`, `value`, `path` | The first number in the output (or at `path`) is within `max(abs, rel × \|answer\|)` of the answer. Both tolerances default to 0. |
| `objective` | `base`, `ref`, `anchoredAt` (all required), `path`, `scale` (`log` by default, or `linear`), `clip` (default 3, at least 1), `gate` (a grader spec) | Scores a measured number (speed, size, cost) against two dated anchors: `base` scores 0 and `ref` scores 1. On the log scale the score is `log(J/base) / log(ref/base)`, on the linear scale `(J-base)/(ref-base)`; both are floored at 0 and clipped at `clip`, so the score can pass 1 (the other graders stop at 1). `clip: 1` keeps it in 0 to 1. Lower is better when `ref < base`. Passes at a score of 1 or more. See [Scores above 1](#scores-above-1). If `gate` fails, the score is 0. The log scale needs `base`, `ref` and J above 0; `base` and `ref` must differ. Keep cost as its own score. |
| `similarity` | `threshold` (default 0.8), `value`, `normalize` | 1 − edit distance / length of the longer text is at least `threshold`. |
| `progress` | `flags`, `maxDerails` (default 0) | The trace derailed at most `maxDerails` times. The score is the share of the run before the first derail. `flags` limits which derails count: `looping`, `failure-streak`, `churn`, `no-progress`, `stalled`, `context-thrash`. |
| `executability` | `kinds`, `maxInvalid` (default 0) | The trace has at most `maxInvalid` tool calls the harness refused. `kinds` limits which count: `schema`, `unknown-tool`, `precondition`, `state`, `missing`, `denied`, `other`. |
| `calls` | `must`, `mustNot`, `max`, `order` | Every `must` match is some tool call in the trace, no `mustNot` match is, there are at most `max` calls, and the `order` tools are called in that order (other calls may come between). A match is `{"tool": …, "args": {…}}`, with partial argument matches; an MCP tool matches by its own name or the agent's. See [Tool evals](../TOOL-EVALS.md#3-task-format). |
| `next-action` | none: the case's `expected` is a calls spec (`must`, `mustNot`, `max`, `order`) | The tool calls in the turn's output match the case's own spec. `replay --fork --save-case` writes these cases, with the recorded failing action under `mustNot`. See [Fork a failing step into a case](#fork-a-failing-step-into-a-case). |
| `agent-slop` | `rules`, `exclude`, `maxErrors` (default 0), `maxWarnings` (default: no limit) | The lines the diff adds have at most that many findings. See [Agent slop](#agent-slop). |
| `command` | `command` (required, an executable, not a shell line), `args`, `cwd`, `env`, `timeoutMs` (default 60000, 0 for none), `passThreshold` (default 0.5) | The command exits 0. It gets `{input, output, expected, metadata, caseId, trace}` as JSON on stdin and may print a grade: `true`/`false`, a score from 0 to 1 (passes at `passThreshold`; a score outside 0 to 1 is stored as 0 or 1), or `{"score", "pass", "reason"}`. A non-zero exit fails the run. A timeout, a signal or a command that can't start is a grader error. |
| `module` | `module` (required, a path to a JS file, relative to the spec file), `export` (default `default`), `options`, `passThreshold` (default 0.5) | The exported function, called with the grade context and `options`, returns a passing grade, in the same forms as `command`. |
| `llm` | `name` and `rubric` (required), `criterion` (default: `name`), `passThreshold` (default 0.5), `template`, `system`, `tunedOn` (default `["train", "dev"]`), `concurrency` (default 4), and the provider fields below | The judge model's verdict passes, or its score is at least `passThreshold` when it gives no verdict. |
| `llm-checklist` | `name` and `items` (required), `mode` (`per-item` by default, or `batched`), `abstain`, `passThreshold` (default 0.5), `criterion`, `system`, `tunedOn`, `concurrency`, and the provider fields below | No `critical` item is answered no or left undecided, and the weighted share of yes answers is at least `passThreshold`. An item has `id`, `question`, and optionally `critical`, `weight` (default 1), `dimension`, `violationExample` and `check`. See [Checklists and trace checks](#checklists-and-trace-checks). |
| `llm-panel` | `name`, `rubric` and `members` (required, one provider spec per judge, each with optional `id` and `advisory`), `target` (default 7), `aggregate` (`median` by default, or `mean`), `anchors`, `anchorEvery` (default 25), `driftThreshold` (default 1), `criterion`, `tunedOn`, `concurrency` | The median (or mean) 1-10 score of the members that are not advisory is at least `target`. See [Judge panels](#judge-panels). |

`normalize` takes `trim` (default true), `caseInsensitive`, `collapseWhitespace`,
`stripPunctuation` and `unicode` (NFKC).

The provider fields of `llm` and `llm-checklist`: `provider` (`anthropic` by default, `openai`,
`gateway`, `gemini`, `claude-code`, `codex` or `mock`; `claude-code` and `codex` judge through `claude -p` or
`codex exec` on a subscription, see [Replaying on a subscription](#replaying-on-a-subscription);
`gemini` calls Google's OpenAI-compatible endpoint at
`https://generativelanguage.googleapis.com/v1beta/openai` with `GEMINI_API_KEY`), `model` (default
`claude-sonnet-5-5` for Anthropic, `gemini-4-argon` for Gemini), `baseURL`, `apiKeyEnv`,
`maxTokens`, `effort` (Anthropic), `temperature` and `requireKey` (OpenAI-compatible; `requireKey:
false` for a local server with no key), and `mockAnswer` (`mock` only). A judge reads
`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` when `baseURL` is not set. A `pairwise` judge takes the
`llm` fields but compares two experiments, so it goes to `exp compare --pairwise`, not to
`--grader`.

```json
{"kind": "exact", "normalize": {"caseInsensitive": true, "collapseWhitespace": true}}
{"kind": "contains", "value": ["refund", "billing"], "mode": "any"}
{"kind": "numeric", "path": "$.total", "rel": 0.01}
{"kind": "command", "command": "python3", "args": ["grade.py"], "timeoutMs": 30000}
{"kind": "llm", "name": "helpful", "rubric": "Answers the question asked, correctly and politely."}
```

#### Scores above 1

Only an `objective` grader scores above 1. Nothing clamps its score on the way into a report:

- `exp run` prints each grader's mean score as a number, so `1.84` is a mean above the reference.
- `exp compare` prints each side's mean and B − A as numbers. In the viewer, the grader bars
  widen their axis past ±1 to fit the difference.
- The delta an `exp run` prints in a session gives score differences in points (score × 100), so
  `+150.0pp` is a gain of 1.5.
- In `bench`, a cell's score is the mean of its graders' scores, so an `objective` grader can lift
  it past 1. The leaderboard then shows a mean score above 100%, and the score trend's axis grows to
  fit it.

A case still passes only when every grader passes, and the `objective` grader passes at 1. A
`command` or `module` grader's score is stored as 0 when below 0 and 1 when above 1. To keep an
`objective` score in 0 to 1 as well, set `clip: 1`.

### Regrade

`coding.sh exp regrade <experiment> spec.json` grades a stored experiment's outputs again with the
spec's graders, plus any `--grader` (`--replace-graders` uses only those), without calling the
task. Task errors are copied as they were. Stored runs keep no trace, so a grader that reads one sees none
(`metadata.regradeNoTrace`). The new experiment is stored with `metadata.regradeOf` and the
dataset version the original ran on. The report pairs runs by case and trial:

```
regrade exp_01M6W58AXWD3B0NNC8RYE0CEDZ of exp_01M6W58A7Z9RK200RS3ECT750K; the task was not called
pass    100.0% → 75.0% (-25.0pp) (4/4 → 3/4 graded runs)
grader  exact 48fe67515f98 → 056582bb6eee (changed)
flips   1 of 4 runs: 1 pass → fail, 0 fail → pass

case                trial  before  after
------------------  -----  ------  -----
c_85f4e1caf09f1000      1  pass    fail
```

A rubric fix can reverse orderings on its own (arXiv 2611.04399 finds "re-grading is a new
measurement"). To compare two configs graded by different grader versions, regrade the older one
with the newer graders and compare that. `--json` returns the new `experiment` and the `diff`
(`flips`, `toFail`, `toPass`, `toUngraded`, `fromUngraded`, `graders`).

A regrade keeps the original's [weights stamp](#compare-an-edited-model-with-its-base): the
outputs came from that checkpoint. `exp compare` of an experiment with its regrade shows the same
stamp on both sides and does not warn about it.

`coding.sh exp run --arm base=a.json --arm cand=b.json` runs two task configs as one A/B. Cases go
in a random order, and each case runs in both arms back to back, in random arm order, so drift
hits both arms the same. Both arms are stored (as `<name>-base` and `<name>-cand`) and share a pair
id. `--seed` fixes the order, `--max-cases N` runs a random N cases. With `--arm`, `--weights`
names the arm each stamp belongs to (`--weights base=<SHA256> --weights cand=<SHA256>`); one arm
may go without. A bare `--weights <SHA256>` is a usage error there, because two arms rarely run
one checkpoint. `--replay` with its control arm is an A/B too and refuses `--weights`; with
`--no-control` it runs one task and takes the stamp.

Add `--stop-early` to stop once the answer is clear. It is a group sequential test with
O'Brien-Fleming alpha spending at `--looks` (default 4) evenly spaced points of the case budget,
never before 20 paired cases. Early looks need very strong evidence, so the last look is close to
the fixed-n test. The output says why it stopped (a boundary was crossed, or the budget ran out),
and the interval it prints is a repeated confidence interval, which stays valid however the run
stopped. After an early stop, the stored arms hold only the cases the deciding look saw, and
`exp compare` on them uses the sequential verdict and warns that its bootstrap interval is too
narrow.

`coding.sh exp aa --dataset D --task T --grader G` runs one config twice, interleaved like `--arm`,
and stores its run-to-run noise: the A/A delta, flipped cases, the SD of per-case differences, and
the cases needed to detect a 5pp or 10pp change. `coding.sh exp aa A B` measures it from two
stored runs instead, and warns when they were not interleaved.

`coding.sh exp sweep base=a.json b.json c.json -d D -g G` picks the best of several task configs.
It uses sequential halving (Karnin et al., ICML 2013): the budget is split over log2(N) rounds,
each round runs every surviving config on the same fresh cases from the train split, and the
better half goes on. Dropped configs show their gap to the leader with a CI, so you can see which
drops were close. Then the winner and the first (start) config run on the test split, which the
race never saw. The output prints the winner's train and held-out scores and the optimism gap
(train minus held-out). The winner of a race tends to be the luckiest config, so its train score
runs high; the held-out score is the one to trust. On those held-out cases the same gate as
`exp compare --gate` (default settings) decides: `adopt <winner>`, or `keep <start>` with the
reason (not enough evidence, or the winner breaks cases the start config solved). `--budget N`
caps case runs for the race (default: each train case used once), `--split` and `--held-out` pick
the splits, and a dataset with no splits gets a seeded 30% held out. Every run is stored as a
normal experiment.

With three or more configs, a line under the rounds table names the plausibly best set: the configs
not significantly worse than the best on the round-1 cases every config ran, by a paired-bootstrap
multiple comparison with the best (MCB). The set holds the truly best config 95% of the time. A
config the race dropped that is still in the set may have lost on noise. It reads `best: c
(clearly ahead of the rest at 95%, 12 shared cases)` when one config is ahead of all others, or
`plausibly best (95%, 12 shared cases): c, b`. `--json` carries it as `sweep.bestSet` (`best`,
`n`, `alpha`, and per config `mean`, `gap` to the best other config, `margin` and `inSet`).

`--guard <DATASET[@VER]>` (repeatable) protects earlier suites. When the winner is not the start
config, both run on each guard suite (its test split, else every case) and the gate decides again
with `--guard-tau` (default 0.10, the share of the start's solved guard cases the winner may break)
and `--guard-lambda` (default 2, the cost of a break in fixes). A guard whose gate says don't ship
turns `adopt` into `keep <start>: <winner> forgets <suite> (guard)`, and the command exits 1, even
when the target suite alone would ship. A guard the winner ties, with no case flipping either way,
never blocks. A guards table prints each suite's start and winner pass rates, the forgetting
Δ = start − winner and ρ = Δ / start, and the gate. When the start config wins, no guard runs and
the report says so. Each sweep that ships records the dataset in `adoptions.jsonl` in the store;
`--guard prior` guards every dataset a sweep adopted a config on, except the one being tuned.
`--json` carries `sweep.guards` and `sweep.blockedBy`, both absent without `--guard`, and a
blocked `adopt` lists `guard` in its `reasons`. Flags and
guard datasets are checked before anything runs.

### Matrix

A spec with `"matrix"` runs every combination of its axes against one baseline cell. Each axis is
a JSON Pointer into the spec and a list of values; a value is a scalar (labelled by its string
form) or a one-key `{label: value}` map. `"baseline"` names one label per axis:

```json
{
  "name": "shout-matrix",
  "dataset": "qa",
  "task": { "kind": "command", "command": "node agent.mjs", "env": { "MODEL": "stub-small", "PROMPT": "plain.md" } },
  "graders": [{ "kind": "regex", "name": "caps", "pattern": "^[A-Z]+$" }],
  "matrix": {
    "model": { "path": "/task/env/MODEL", "values": [{ "small": "stub-small" }, { "big": "stub-big" }] },
    "prompt": { "path": "/task/env/PROMPT", "values": [{ "plain": "plain.md" }, { "shout": "shout.md" }] }
  },
  "baseline": { "model": "small", "prompt": "plain" }
}
```

`"variants"` names the cells by hand instead: `{"short": {"/task/env/PROMPT": "short.md"}, ...}`,
with `"baseline"` naming one variant and `"vary"` listing the pointers the variants may change.
Overrides follow merge rules: a scalar or array replaces, a map merges, `null` deletes. A cell may
change only `/task/…` and `/trials`; graders, dataset and split define the comparison and are
refused. Before anything runs, every cell is checked against the baseline: a cell that differs
anywhere outside `vary` (with a matrix, the axis paths) is refused and named, and the command exits
2. `--plan` prints the cells and what each changes, and runs nothing:

```
model=small,prompt=plain  (baseline)
model=small,prompt=shout  /task/env/PROMPT="shout.md"
model=big,prompt=plain    /task/env/MODEL="stub-big"
model=big,prompt=shout    /task/env/MODEL="stub-big" /task/env/PROMPT="shout.md"
```

`exp run matrix.json` runs the cells interleaved like `--arm`: cases in a seeded random order, and
for each case and trial every cell in a random order, back to back. Each cell is stored as its own
experiment, `<name>/<cell>`, with `metadata.matrix` (the shared matrix id, the cell, its labels,
the baseline, `vary` and the seed). Each other cell is compared with the baseline as `exp compare`
would, and the McNemar p-values are Holm-adjusted over the cells, so a 16-cell sweep doesn't
produce a winner by chance:

```
matrix mx_01M6W60VZVFBRTE56QWZGMJV56  4 cells, interleaved (seed 11); baseline model=small,prompt=plain

cell                        pass     B − A  95% CI                    p  p (Holm)  regressed  improved  verdict
------------------------  ------  --------  --------------------  -----  --------  ---------  --------  ------------
model=small,prompt=plain    0.0%  baseline
model=small,prompt=shout  100.0%  +100.0pp  [+100.0pp, +100.0pp]  0.008     0.023          0         8  better
model=big,prompt=plain     50.0%   +50.0pp  [+12.5pp, +87.5pp]    0.125     0.125          0         4  inconclusive
model=big,prompt=shout    100.0%  +100.0pp  [+100.0pp, +100.0pp]  0.008     0.023          0         8  better
p: exact McNemar on flipped cases, Holm-adjusted over 3 comparisons with the baseline; verdict at Holm p < 0.05; CI: paired bootstrap, unadjusted
```

The verdict is `better` or `worse` when the Holm p is below 0.05, else `inconclusive`. With
three or more cells, the next line names the plausibly best set, the cells not significantly worse
than the best on the cases every cell graded (paired-bootstrap MCB at 95%, as in `exp sweep`), and
`--json` adds `bestSet`. Holm answers "which cells differ from the baseline"; the set answers "which
cells could be the best". `exp
compare <baseline cell> <cell>` gives the per-case diff of one cell, and treats the two as
interleaved. `--cell NAME` (repeatable) runs some cells; the baseline always runs. `--seed` fixes
the order, `--resume` picks up an interrupted matrix, and `--json` returns `matrix`, `plan`,
`experiments` (cell to id) and `comparisons` (each with `pHolm` and `holmVerdict`). Up to 256
cells. A matrix spec does not take `--weights`: one stamp cannot name the checkpoint of every
cell. Run each checkpoint as its own `exp run --weights <SHA256>`.

Several matrices against one baseline pay for the baseline each time. `--reuse baseline` copies
the baseline cell's finished case-trials from earlier experiments instead of running them again
(`--reuse all` copies any cell's). A case-trial is copied only when everything it measured is the
same: the dataset and the case's input, expected value and metadata, the task spec with the
content of the files a command task runs, the graders' versions, the trial number and
`--trial-timeout`. It must have no task error, a grade from every grader, no infrastructure
failure, and must have started within `--reuse-max-age` (default `7d`). Each case-trial stores its
key as `cellKey`, and a copy stores `reusedFrom`, the experiment it was copied from; a copy is
never copied again. With `--plan`, `--reuse` prints how many case-trials each cell would copy and
run:

```
reuse: 8 case-trials reused, 8 to run
  model=small,prompt=plain  8 reused, 0 to run
  model=big,prompt=shout    0 reused, 8 to run
```

The copies did not run next to the new case-trials, so the run says how many were copied, the
comparisons are no longer marked interleaved, and each one warns that drift since then is not
balanced across the cells. `metadata.matrix.reused` counts a cell's copies, and `--json` adds
`reused` (cell to count).

### When to stop a loop

A loop that tries one candidate after another (prompt tuning, self-improvement) also needs a stop
rule. Tag each round's experiment with `exp run … --series NAME`; after the run it prints one
line: `series NAME: continue, incumbent v4 exp_… (round 4 +3.0pp, 120 cases, kept)` or
`series NAME: stop, ship v2 exp_… (version 2; the plateau began at round 3)`. `exp plateau
--series NAME` prints the whole series, one row per round, and exits 0 (continue), 3 (stop) or 2
(fewer than two experiments sharing cases). It also takes experiment ids in loop order
(`exp plateau v0 v1 v2`), or `--dataset ID` for every completed experiment on a dataset, and
`--baseline` sets version 0.

Each round compares the candidate with the incumbent on the cases both ran (per case, the pass
share over trials). With `--gate greedy` (the default) a candidate becomes the incumbent only when
its mean difference is above 0; `--gate chain` keeps every candidate. A boolean
`metadata.accepted` on an experiment overrides the gate. The differences feed a restart
e-detector (Yin, Liu and Qi, arXiv 2610.04756), also in the stats module as `createEDetector` and
`eDetector`. It stops once the gains have stayed below ε (`--eps`, default 0.05) for long enough,
and names the version to ship: the incumbent before the round the plateau began. Its guarantee
is an average run length of at least 1/δ rounds (`--delta`, 20 rounds at 0.05) before a false
alarm while the loop still gains ε per round. That is not a familywise error rate, and it warns
once a loop runs past 1/δ rounds. Small evals can't see a small ε: `plateauRoundsNeeded(12,
0.01)` is 51 rounds, against 4 at 200 cases, and it warns when that floor is above 1/δ. It also
warns on a dataset version or split change, rounds with fewer than 10 shared cases, and a stop
chosen on the dev or train split (confirm the version on test before shipping it).

### Gating runs: tie-breaks and the regression stop

A run that only has to say pass or fail can spend fewer trials. `exp run --samples adaptive` runs
2 trials per case and a third only when the two disagree. A case fails when half or more of its
trials fail, so 1 of 2 failing waits for the third trial and 2 of 3 failing fails. The report
prints the share of cases passed and how many cases got a third trial. It prints no confidence
interval: the trial count depends on the outcomes, so an interval over the trials is biased.
`exp compare` refuses an adaptive run unless you pass `--force`. `--json` carries `samples:
"adaptive"` and `summary.caseVerdicts` (`passed`, `failed`, `tieBreaks`). It does not combine with
`--trials` or a spec's `trials`.

`exp run --stop-on-regression --baseline <EXPERIMENT>` holds a run to a stored one on the same
dataset. Once a case that passed every graded trial of the baseline fails here (half or more of
its trials), no new case starts; the ones in flight finish. The run is stored as cancelled with
`regression: {caseId, baseline}`, the report names the case, and the command exits 1. `--json`
prints `{outcome: "regression", experiment, regression}`. Both flags work with plain spec runs,
not with `--arm`, matrix specs or `--watch`. `toolevals run` takes the same two flags (see
[Tool evals](../TOOL-EVALS.md#8-experiments)). The method is T3 Code's eval loop (see
[Theo Browne's tools](../research/theo-browne.md)).

### Running a subset: failures, samples, the first N

`exp run` can run part of a dataset. `--failing <EXPERIMENT>` runs only the cases that experiment
failed (a graded trial that did not pass, or a task error), and `--errors-from <EXPERIMENT>` only
the ones with a task or infrastructure error. `--case <PATTERN>` keeps case ids that match (`*` and
`?` wildcards; repeat it for more). `--sample N` draws N cases, or a share with `--sample 0.2`, and
`--seed` fixes the draw: the same seed and case ids pick the same cases, whatever their order in
the file. `--first-n N` then keeps the first N in dataset order. They apply in that order, and a
pick that leaves no case is a usage error before anything runs. The run stores what it picked as
`metadata.selection`, and the report prints it on a `cases` line.

Running a change only on the cases a baseline failed and calling it better is regression to the
mean: some of those failures were bad luck, and the baseline itself would pass part of them on a
second try. So when B ran with `--failing A` (or `--errors-from A`) and A ran on every case,
`exp compare A B` prints a warning, the verdict is `inconclusive (one side ran only on the other's
failures)`, and `--gate` holds. The fair comparison runs A's config on the same cases
(`exp run <A's spec> --failing A`) and compares B with that; two runs picked from the same
experiment's failures are compared as usual.

### Compare an edited model with its base

An edit that stops a model from looping can look like a gain in accuracy: more answers finish, so
more are right. To tell the two apart, grade each answer twice, on whether it finished and on
whether it is right, and read the two as separate paired deltas.

Import the items. Each line of `math.jsonl` is a case with the question as `input` and the answer
as `expected`, shaped like the task's output (`{"id": "m1", "input": "…", "expected": {"answer": "7"}}`):

```sh
coding.sh dataset import math.jsonl --name math
```

Write one command task per model. The command gets each case's input as JSON on stdin and prints
`{"answer": …, "finish_reason": …}` as JSON, where `finish_reason` is `stop` when the model ended
its answer and anything else (`length`) when it was cut off. Only the environment differs between
the two tasks:

`base.json`:

```json
{"kind": "command", "command": "python3", "args": ["generate.py"], "env": {"MODEL": "base"}}
```

`edited.json`:

```json
{"kind": "command", "command": "python3", "args": ["generate.py"], "env": {"MODEL": "edited"}}
```

Two `json-path` graders read the output. `terminated` passes when the answer finished, and
`correct` passes when `$.answer` equals the same field of the case's `expected`. Grader scores are 0 to 1, so a
count such as tokens used has to become a pass or fail, or an `objective` score against two anchors, before it is a grader.

`terminated.json`:

```json
{"kind": "json-path", "name": "terminated", "path": "$.finish_reason", "equals": "stop"}
```

`correct.json`:

```json
{"kind": "json-path", "name": "correct", "path": "$.answer"}
```

Record what the editing script did, so the comparison can name it. The script records each tensor
it changes with `weights_edit()`, and the file it saves with `weights_checkpoint()`: the SHA-256
of the saved file, and of the file it started from. Put them in one `trace()`, so they are one
session. `CODING_SH_URL` points the SDK at your `coding.sh serve`
([SDK reference](https://coding.sh/docs/sdk)).

```python
import hashlib
import coding_sh

def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()

with coding_sh.trace("stop-looping edit"):
    for name, base, edited in patches:
        coding_sh.weights_edit(name, base_sha256=sha256_tensor(base), edited_sha256=sha256_tensor(edited),
                               **coding_sh.weights_delta(base, edited))
    save(model, "edited.safetensors")
    coding_sh.weights_checkpoint(sha256_file("edited.safetensors"),
                                 base_sha256=sha256_file("base.safetensors"))
coding_sh.flush()
```

`patches`, `sha256_tensor` and `save` stand for your own code: the tensors you changed with their
values before and after, a hash of one tensor, and the call that writes the file.
`weights_delta()` reads small arrays in pure Python; for real tensors pass `shape`, `changed`, `l2`
and `max_abs` from your own framework. The TypeScript SDK has the same two calls, `weightsEdit()`
and `weightsCheckpoint({ sha256, baseSha256 })`.

Run each model, then compare. `--weights` records which checkpoint each task ran: the SHA-256 of
its weights file, 64 hex characters. You compute it, for example with
`shasum -a 256 model.safetensors`; coding.sh stores the value and hashes nothing. Give the edited
run the hash the script recorded as its checkpoint.

```sh
coding.sh exp run -d math --task base.json -g terminated.json -g correct.json --name base \
  --weights 0496e5111097627dd9de19e48925a9143c6e2566b4f29c3f39ecc908f3b424ee
coding.sh exp run -d math --task edited.json -g terminated.json -g correct.json --name edited \
  --weights 58899f90572cba67c56b85687d69714292f845c7830f9971cc1b332ee047b2a7
coding.sh exp compare base edited
coding.sh exp compare base edited --given terminated
```

Both compares name each side's checkpoint by the first 12 characters of its stamp
(`weights 0496e5111097` on A, `weights 58899f90572c` on B), and `--json` carries the whole value
as `comparison.a.weights.sha256` and `comparison.b.weights.sha256`. When both sides carry the same
stamp, the report warns that `B − A` is not a difference between two models. When only one side
carries a stamp, it says so, and the other side reads `weights not recorded`. `exp show`, the
`exp run` summary, the viewer and the MCP tools `experiments_list` and `experiment_compare` show
the same stamp. `exp list` adds a `WEIGHTS` column when a listed run has one, and its `--json`
rows carry `weights.sha256`. `exp run` without `--weights` stores no stamp, and a comparison of two such runs
prints nothing about weights.

When a session recorded a side's stamp as a checkpoint, `exp compare` and `exp show` name it on the
next line, with the edits that session recorded:

```
A base exp_…  pass 66.7%  weights 0496e5111097
B edited exp_…  pass 100.0%  weights 58899f90572c
  edits    <session id>  2 edits, 2 tensors, 66,560 weights changed
```

- `coding.sh show <session id>` prints each edit, and an `Experiments` row with the runs that used
  the file.
- `--json` carries the session ids as `weights.sessions`: on `comparison.a` and `comparison.b`
  for `exp compare`, on each row of `exp list`, and in a top-level `weights` object
  (`sha256`, `sessions`) for `exp show`. The MCP tools `experiments_list` and `experiment_compare`
  carry the same field.
- At most 5 sessions are named for a hash, newest first.
- The viewer links the session from the stamp on the experiment and compare pages, and links
  each experiment from the session's header as `ran in <name>`.
- A stamp no session recorded prints as before, and so does a store that cannot answer the lookup.

The first compare prints a paired delta for `terminated` and one for `correct`, each with its
bootstrap interval. If the edited model only stopped looping, `terminated` is up and `correct`
is up with it. `--given terminated` keeps the cases where `terminated` passes in both runs, and
compares everything else on those: `correct` there is accuracy among answers that finished. The
report says how many cases were kept and how many were dropped, and every number in it is
conditioned on that gate, so it describes the kept cases and not the whole dataset. `--json`
carries `comparison.given` (`grader`, `kept`, `dropped`). With no case kept it says so and prints
no statistics. With several trials, a case is kept when the gate passes on at least half of each
run's trials. A grader name that is not in both runs is a usage error that lists the ones that
are.

### Sequential attempts with feedback

`exp run --seq K` gives a case-trial that fails up to K attempts in all (2 to 10). Each new attempt
gets the case and its earlier attempts, each with feedback, and a pass ends the trajectory. A task
error is a failed attempt whose message is the feedback. The run's outcome stays the first
attempt's, so the pass rate is Seq@1 and comparisons without `--seq` still compare first attempts.

`--feedback` picks what the agent hears about a failed attempt:

- `bit`: `Your previous answer failed the checks.`
- `reasons` (the default): the failed graders' reasons, at most 3, each cut to 300 characters and
  prefixed with the grader id. A grader that gives no reason falls back to `bit`.
- `critic=<GRADER JSON|FILE>`: a grader run on the failed output; its reason is the feedback. It
  never decides pass or fail. A `costUsd` on its result is counted as `criticCostUsd`.

Feedback never carries the expected answer: a reason that quotes it verbatim gets `[hidden]` in its
place. `--seq-history last` shows each attempt only the one before it (default `full`).

A function task reads `ctx.attempt`, `ctx.k` and `ctx.history` (`[{output, feedback}]`), and
`seqPrompt(input, ctx)` renders the attempt prompt of Yen et al. (arXiv 2610.37859, App. A.2): the
task, `This is attempt t of K. Review your previous attempt(s) and the feedback below, then provide
an improved answer.`, then `<PreviousAttempt i>` and `<Feedback i>` blocks. A command or HTTP task
needs `"envelope": true`: its envelope then carries `attempt`, `k` and `history`, and a command
also gets `CODING_SH_ATTEMPT` and `CODING_SH_SEQ_K`. Without the envelope `--seq` is a usage error
that says so; continuation and request tasks can't take feedback.

```
sequential feedback (K 3, feedback reasons, history full) pass above is Seq@1, the first attempt
seq@k   1: 40.0% [24.6%, 57.7%]  2: 70.0% [52.1%, 83.3%]  3: 76.7% [59.1%, 88.2%]
gain    EGS 0.82, LGS 0.18 (share of the Seq@1 → Seq@3 gain made at attempt 2, and at attempt 3)
unchanged 12.5% of revisions repeated the previous output
```

Seq@k is the share of trials solved by attempt k, with 95% intervals (Wilson for one trial per
case, else a bootstrap over cases). EGS and LGS are the shares of the Seq@1 to Seq@K gain made at
attempt 2 and at attempt K: a high LGS means more attempts would still help. `unchanged` counts
revisions whose output repeats the previous one. When every attempt reports a `costUsd`, `cost`
is the task and critic cost of every attempt per solved trial. With 2 or more trials, `pass@k`
gives the unbiased pass@k over the trials' first attempts, and `front` lists the points of pass@k
(k independent first attempts, at k times the mean first-attempt cost) and seq@k (at the mean
cost of the attempts made up to k) that no other point beats on both cost and success, in USD or
in attempts when costs are missing. Each run keeps its trajectory as `seq` (`k`, `solvedAt`,
`feedback`, `history`, and per attempt `pass`, `latencyMs`, `costUsd`, `criticCostUsd`,
`unchanged`, `error`, `feedback`), and `--resume` keeps finished trajectories whole. A resume
with other `--seq` settings is refused.

`exp compare` adds a `seq@K` row (A, B and B − A with a paired bootstrap interval) when both runs
used the same K and feedback, and a note saying why not otherwise. `--verdict seq` reads the
verdict from that row instead of the first attempts.

### Record and replay model calls

`exp run --record` saves each case-trial's Anthropic and OpenAI calls through a local proxy.
`exp run --replay <EXPERIMENT>` serves them again up to the first call that changed and runs the
rest live; `--replay-until N` stops serving after call N. The system prompt and `cache_control` are
left out of the match, so a prompt edit still replays. With one task, `--replay` also runs the
recorded config as a control arm and prints its noise floor. Each run keeps
`runs[].llm = {calls, hits, live, firstLiveOrdinal}`. See
[how-to/replay-llm-calls.md](../how-to/replay-llm-calls.md).

## Long runs: resume, retries, status

`exp run` (and `--arm`), `exp aa`, `exp sweep`, `compare`, `bench run` and `workflows run` write
each trial to a checkpoint as soon as it finishes. When a run stops early (Ctrl-C, a crash, a
reboot, a killed remote job), run the same command again with `--resume`. Only the trials that
had not finished run again. The schedule, the seed, the A/B arm order and each `--stop-early` look
come from the checkpoint, so the resumed run reaches the same stopping decision, verdict and sweep
rounds as a run that was never interrupted.

- `--resume <id>` continues that run. `--resume` with no id continues the newest unfinished run of
  the same command with the same config. Without the flag, if an unfinished run with the same
  config exists, an interactive terminal asks whether to resume it; otherwise a note prints the
  resume command and a new run starts.
- The config hash covers the dataset version, split, graders, trials, task (including the agent
  script a command task runs) and timeouts, not concurrency. If any of them changed, `--resume`
  refuses and names the parts: `Can't resume exp_…: its config changed since it started
  (dataset, task)`. Mixing trials of two configs would give a result of neither.
- A [weights stamp](#compare-an-edited-model-with-its-base) is part of the config. `--resume <id>`
  without `--weights` keeps the stamp the run started with, and with a different `--weights` it
  refuses: the finished trials would be stamped with weights they did not run. `--resume` with no
  id matches a run by its config, so pass the same `--weights` again; without it the resume
  refuses and names `weights` as the part that changed. An `--arm` run keeps and checks one stamp
  per arm in the same way, and its stamps are in the `arms` part of the config.
- The first Ctrl-C starts no new trials and lets the ones in flight finish and be saved. The second
  stops them. The exit code is 130, and the command to continue is printed (and is the `resume`
  field of `--json` output).
- `--retries N` (default 3) retries a trial after a rate limit, HTTP 5xx, network error or exit
  code 75, with exponential backoff and jitter, honoring `Retry-After`. A task failure (wrong
  answer, crash, its own timeout) is never retried, because retrying failures would bias the pass
  rate up. Each run records its attempts. A trial still failing on infrastructure after its
  retries counts as unknown, not as a failure: it is left out of the pass rate, the run ends
  `incomplete`, and `--resume` runs those trials again.
- Three more failures are infrastructure, not the task. An agent that is not logged in (`Not
  logged in`, `Invalid API key · Please run /login`, an HTTP 401) is never retried: a backoff does
  not bring a login back. A setup step that failed before the agent started (the work folder could
  not be made, a setup command exited non-zero) is retried once, and so is an agent program that
  could not be started, counted as `setup`. Its trial's reason names the program: `the agent could
  not start: claude was not found; install it or put it on PATH (spawn claude ENOENT)`, and the
  verifier does not run. In each case the trial is unknown, not a fail.
- `--stop-after-infra N` (default 5) stops the run once N trials in a row ended on infrastructure
  after their retries: no new trial starts. The output says `Stopped: 5 trials in a row failed on
  infrastructure (login 5), so the rest did not run and this is no quality verdict`, with what to
  fix, and `--json` has `"outcome": "stopped"` and `infraStop: { after, kinds }`. A comparison
  whose trials all failed on infrastructure is void: its verdict starts with `void:` and it is no
  quality verdict either way. Fix the login or the setup, then `--resume`. `0` never stops.
  `compare`, `refine test|run --suite`, `eval run`, `exp run|ab|aa|sweep|matrix|replay` and
  `toolevals run` take both flags; a refine round lost this way writes no verdict and stops the
  climb (`"stopped": "infra"`).
- `--trial-timeout <SEC>` limits each agent call or task run. Each retry and repair round gets it
  again. A run over it is not retried. A case-trial over it fails. A task suite's verifier still
  grades the partial work.
- `exp run` also stores the experiment so far, at most once a second, while it runs. A crash or a
  kill then leaves a partial record: `exp list` marks it `(partial)` and `exp show` says how many
  case runs it holds. `exp run … --resume <EXPERIMENT>` continues it when no job has that id: the
  finished case-trials are kept and only the rest run, under the same id. It refuses, and names
  what changed, when the dataset version, task, graders, trials, case selection or `--weights`
  differ. Without `--weights` it keeps the stamp the experiment has.
  `--retry-errors` with `--resume <EXPERIMENT>` also runs its task-errored case-trials again, on a
  finished experiment too.
- A run that has stored no experiment yet is not in the `exp list` table: `exp run` stores its
  first record after a trial finishes, and the A/B, A/A, replay and matrix runs store theirs when
  their trials are done (a sweep when its race ends). `exp list` names each such run after the
  table, with the command to continue it (`exp status <id>` while it runs), and `--json` lists them
  under `unfinished`. `exp show <id or name>` says where one stands.

`coding.sh exp status` lists the durable runs with progress, ETA (from this session's pace) and
the cost so far (from the trials that report one). `coding.sh exp status <id>` shows one run and
its resume command, and `--json` returns the same fields (`done`, `total`, `infra`, `retries`,
`etaMs`, `costUsd`, `resume`). A run whose process died reads as `interrupted`.

## Sessions: deltas, notes, watch

An experiment session collects the runs of one investigation. `coding.sh exp session new --name
<topic>` starts one in the current folder (it writes `.coding-sh/session.json`, with a
`.gitignore` that keeps the folder out of version control). Every `exp run` in that folder or below
then joins it, and as soon as a run finishes it is compared with the previous run on the same
dataset. The delta prints under the result, with the numbers `exp compare` gives:

```
session shout: vs exp_01M6W03B3SPG7NSG4MEM9T032J  changed prompt.md
pass    0.0% → 100.0%  Δ +100.0pp [+100.0pp, +100.0pp]  mcnemar p=0.125 (4 paired cases, 95% CI)
grader  caps  score Δ +100.0pp [+100.0pp, +100.0pp]
fixed   4: alpha, beta, delta, gamma
broke   —
```

`changed` lists the files (spec, the task's script, grader files, `watch` globs) whose content
differs from the previous run. Two runs on different dataset versions are not paired: the delta says
so and shows no numbers. `--no-session` runs outside the session, and `CODING_SH_EXP_SESSION=<id>`
picks a session without a `session.json`. `--json` output gains a `session` field with the block.

- `coding.sh exp session note "<text>"` adds a note. Write the hypothesis before a run and the
  reading after it, so the timeline shows what you expected next to what happened. Notes are
  redacted like captured sessions and capped at 4000 characters.
- `coding.sh exp session summary` prints the timeline oldest first: notes, the commands (redacted)
  and one line per run with its delta. `--json` returns the blocks with the same numbers.
- Agents do the same over MCP: `exp_session_note` adds a note and `exp_session_summary` returns
  the blocks (`limit`, `cursor`), so an agent can read the thread back after a context reset.

`coding.sh exp run spec.json --watch` runs, then reruns whenever something the run reads changes:
the spec file, the command task's script, command and module grader files, and the spec's `watch`
entries (`"watch": ["prompt.md", "prompts/**"]`, or `--watch-path <GLOB>`). `.git`,
`node_modules` and `.coding-sh` are ignored, and saves within 300 ms give one rerun. Each run
prints one line and its delta against the run before it:

```
15:54:41  run     exp_01M6W03CN9P1ZE633C2RXPGVYQ  pass 100.0% (4/4)  4 case runs
15:54:41  regrade exp_01M6W03D5H1YEKWWXWGNCGN7MF  pass 75.0% (3/4)  regrade of exp_01M6W03CN9P1ZE633C2RXPGVYQ, 0 task calls
```

- A change while a run is in flight aborts it. The aborted run is not stored, and the new one starts.
- When only the graders changed (a rubric edit, a grader file), the stored outputs of the last run
  are graded again with no task calls (`regrade`). The new experiment records `regradeOf`.
- A spec that fails to parse is reported and watching goes on. Enter reruns, `q` quits, Ctrl-C
  exits 0. `--watch` does not combine with `--json`, `--resume`, `--arm` or `--weights` (a watch
  session reruns as the task changes, so one stamp would not stay true).

## Metric A/B (ms, bytes)

`coding.sh exp metrics --arm base='<cmd>' --arm cand='<cmd>'` compares two commands that print
numbers instead of pass/fail. Each run prints one JSON object, such as
`{"lcp_ms": 2310, "js_bytes": 48211}`. Nested objects flatten to dotted names
(`mobile.home.lcp_ms`). An arm is a command line, a `{"kind":"command"}` task spec or a spec file.
Each run gets `{"arm","pair","warmup"}` on stdin.

The arms run in `--pairs` interleaved pairs (default 11), one run at a time. Half the pairs run A
first and half B first, in a seeded random order, so a warm cache or a heating CPU hits both arms
alike. `--warmup N` runs each arm N times first and drops those runs.

For each metric it prints both arms' medians, the median paired delta (B − A) with a 95% paired
bootstrap CI, and a verdict: better, worse or inconclusive. Lower is better unless the metric is
named in `--higher` (`*` wildcards work). A verdict needs two things. The CI must exclude 0, and an
exact sign test on the paired deltas must give p < 0.05 after a Holm correction across the metrics.
At 11 pairs the bootstrap alone is too optimistic, and a page run reports dozens of metrics, so
without the correction an A/A run would flag a few by chance. With 11 pairs, a noisy metric needs
nearly every pair to agree; use `--pairs 21` to find smaller changes. A metric whose deltas are all
the same, like the byte count of a fixed build, has no noise: a non-zero delta is a change.

`--json` prints the whole result, runs included. `--fail-on-worse` exits 1 when any metric got
worse, for CI gates. scripts/perf/ uses it to gate the coding.sh site on Lighthouse metrics.

### An edit's size and gain

To weigh a model edit by what it cost, make each arm one edit, and have its command print how
many weights the edit changed and what it gained:

```json
{"edited_weights": 1023, "gain_pp": 29.45, "gain_per_weight": 0.0288}
```

- `edited_weights`: the number of weights the edit changed. Lower is better, which is the default.
- `gain_pp`: the gain over the unedited base, in percentage points.
- `gain_per_weight`: `gain_pp` divided by `edited_weights`.

Your command computes the three numbers. coding.sh treats them like any other metric: it pairs
the runs and compares them. Name the two gain keys in `--higher`. Without it every metric is
lower-is-better, and the edit with the larger gain reads as `worse`:

```sh
coding.sh exp metrics --arm small='python3 edit_report.py small' \
  --arm wide='python3 edit_report.py wide' --higher 'gain_*'
```

```
metric             small     wide                    Δ  95% CI  p (adj)  verdict
-----------------  -----  -------  -------------------  ------  -------  -------
edited_weights      1023   294912  +293889 (+28728.2%)  fixed         —  worse
gain_per_weight ↑  0.029  0.00011      -0.029 (-99.6%)  fixed         —  worse
gain_pp ↑           29.4     31.2         +1.8 (+5.9%)  fixed         —  better
```

`↑` marks a metric where higher is better. Here the wide edit changes more weights, gains 1.8
points more, and gains far less per weight. None of the three names ends in `_ms` or `_bytes`, so
they print as plain numbers, and a value below 0.0005 keeps two significant digits (`0.00011`)
and does not print as `0.000`. A command that prints the same numbers on every run has no noise:
the CI column reads `fixed`, and a non-zero delta is a change.

## Scores

A score is one typed value on a session, an event, a dataset case or an eval run: a number, true
or false, a category, or text. Each records who gave it (`human`, `judge`, `code`, `api` or
`monitor`) and who ran the command. Labels are scores too. A pass or fail label from the viewer is
a human boolean score, so `judge calibrate` reads human boolean scores as labels and `export labels`
exports them.

A config fixes a score name's type and allowed values. A value outside them is refused (exit 2,
or HTTP 400). Here `refund-03` is the id of a case in one of your datasets:

```sh
coding.sh score config helpfulness --type numeric --min 0 --max 5
coding.sh score add case:refund-03 helpfulness 7     # ✗ value 7 is above helpfulness's maximum 5
coding.sh score add case:refund-03 helpfulness 4 --comment "named the refund window"
coding.sh score list
```

```
WHEN      TARGET          NAME         VALUE  SOURCE  BY
just now  case:refund-03  helpfulness  4      human   alice
```

When `--limit` (default 50) leaves scores out, `score list` says how many are stored
(`50 of 120 scores`) and prints the rerun with `--limit 120` that shows them all; `--json` then
has `total`, the count before the cut.

`score add` prints the score id. By default there is one score per target, name, source and
person, so scoring the same thing again replaces it, and the same value again changes nothing.
`--id` names the score instead: the same `--id` again replaces that score whatever its target and
name, and `score add` says which score it replaced (`replaced` in `--json`).
A stored score keeps its type. Without a config, the type comes from how the value looks, so a
value that reads as another type (`1,5` over a number) is refused (exit 2, or HTTP 400) unless you
pass `--type`. An event must be in the store to be scored, and the score goes on the event's own
session. `score add` also refuses a case id that no dataset has and a run that is not stored
(exit 1). An experiment is not a target: `score add exp:<id>` is refused (exit 2), so score its
runs (`run:<id>`) or cases instead.
`coding.sh ui` and `coding.sh serve` take the same scores at `POST /api/scores`
([API](../reference/api.md#post-apiscores)), and agents use the `score_add` and `score_list` MCP
tools. They take a session as the CLI does: its id, a unique prefix of 4 or more characters, or
`latest`, the session `coding.sh score add latest` scores. The `scores` table is in [Query](../reference/query.md#scores). Scores are kept in the
SQLite store; the Postgres and ClickHouse stores answer 501 for now.
To filter sessions by a score, `--where` takes `score.<name>`: `score.helpfulness>=4`,
`score.correct@human:false` or `has:score.correct` ([scores and labels](../reference/query.md#scores-and-labels)).

### Changing a score config

Saving a config again replaces it. Stored scores keep their values. A categorical config that drops
a category leaves the labels in it, so `score config` counts them per category and source. It
also prints the commands that move them or relabel them:

```sh
coding.sh score config failure-mode --type categorical --categories timeout,other
```

```
! 12 labels named failure-mode are in categories this config no longer has: flaky (12 from people). Relabel them in the config's categories, or add the category back.

  Merged into another category? Move the 12 labels from people there in place, with one of timeout, other for <CATEGORY>:
    coding.sh score recode failure-mode --map 'flaky=<CATEGORY>'

  Or review the sessions they are on and relabel them:
    coding.sh review create failure-mode-relabel --where score.failure-mode:flaky --config failure-mode
```

The recode step moves people's labels, so it shows only when some are left. When the config also
adds one category, the step names it. A rename (one dropped category with labels, one new category)
prints only the recode. A config that adds two or more categories prints only the review queue,
since a person picks each label's new category.

Adding `abstained` doesn't count as adding a category, and the recode step never offers it as a
place to move labels to: it is the value `judge label` stores for an answer off the list.

Relabel them in the queue, or add the category back. When every one of those labels is on a turn
(a prompt event), the step adds `--grain turn` and the queue holds those turns. A person's new label
on a session or a turn replaces their old one, and `judge label` run again replaces the judge's.
`--json` and `POST /api/score-configs` add `stranded` only when labels are left behind. An unchanged
or wider config says nothing new.

#### Merging categories with recode

Open coding often ends with categories that turn out to be one. Here `flaky` and `timeout` become
`infra`. Save the new config, check the counts with `--dry-run`, then move the labels:

```sh
coding.sh score config failure-mode --type categorical --categories infra,other,abstained
coding.sh score recode failure-mode --map flaky=infra,timeout=infra --dry-run
coding.sh score recode failure-mode --map flaky=infra,timeout=infra
```

```
✓ Moved 12 labels named failure-mode from flaky to infra
✓ Moved 5 labels named failure-mode from timeout to infra
! Left 6 labels named failure-mode where they are: flaky (4 from the judge), timeout (2 from the judge). Only labels from people move unless --source names others.

  The judge chose among the old categories: label those again with the new ones:
    coding.sh judge label failure-mode --where 'score.failure-mode@judge:flaky OR score.failure-mode@judge:timeout' --categories infra,other --dry-run
```

`score recode` changes only the value. Each label keeps its id, who gave it, its comment and its
time, so `score list` and `judge agreement` see the new category. A dataset made with
[`dataset add --where`](#datasets-from-a-query-with-labels) takes the new labels when that command
runs again. `--map` is repeatable, or takes a comma list. Each new category must be in the config,
or the command exits 2 and lists the categories. An old category that no label is in is reported,
not refused.

Only labels from people move by default. The judge chose among the old categories, so its labels
stay, and the command says how many. Label those sessions again with `judge label`, or move them
too with `--source judge`. `--dry-run` writes nothing. `--json` prints `outcome` (`planned` or
`recoded`), `moved` with a count for each pair, and `left` when labels stay.

The label step leaves out `abstained`, which `judge label` stores for an answer off the list and
refuses as a category. The config must still allow it, so a config without it gets a `score config`
step that adds it first. When that would take the config past 100 categories, or fewer than two
categories are left, a note says why and prints no step.

With no score config, the step names the categories left after the recode: the score's values from
every source, each old category read as its new one, `abstained` left out. When that leaves fewer
than two, or more than the 99 `judge label` takes, a note says why and prints no step.

### Monitors

A monitor scores each new session once, after `coding.sh ingest`, in the viewer and in `coding.sh
serve`. It scores with exactly one of a judge rubric (`--judge`), a command (`--run`) or an HTTP
service (`--http`); two of them, or none, is refused (exit 2). Its scores have source `monitor` and
the monitor's name. All flags are in the [CLI reference](../reference/cli.md#codingsh-monitor-add).
The hook does not run monitors, so a session it captures waits for one of those. `coding.sh monitor
run` scores the sessions that ended in the last day now, and `monitor run --watch` ingests and
scores new sessions every 10 s until Ctrl-C.

```sh
coding.sh monitor add helpful --judge rubric.md --provider gemini
coding.sh monitor add tests-pass --run "node check.mjs"
coding.sh monitor add review --http https://evals.example.com/score
```

`--judge` uses `--provider` (`anthropic`, `openai`, `gateway`, `gemini` or `mock`), or else the
first of `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AI_GATEWAY_API_KEY` and `GEMINI_API_KEY` that is
set, and stops for the day at `--max-usd-day`.

`--http` takes an http or https URL with no user name or password in it. A query string in it is
kept and sent with each POST, but `monitor add --json`, `monitor list` and the monitor's errors
show the URL without it. `monitor add` prints a signing secret once: 32 random bytes in hex. `monitor list` never shows it; it is kept in
`monitors.json`, which is written with mode 600 where the OS has file modes. For each session the
monitor sends one POST:

```json
{"apiVersion": "v1", "monitor": "review", "session": {"session": {...}, "eventCount": 12, "events": [...]}}
```

`session` is the redacted document a `--run` command gets on stdin. Each try is signed with the
secret, as [alert](../reference/cli.md#codingsh-alert-add) webhooks are with theirs. The HMAC key
is the secret's text as printed, not bytes decoded from hex:

- `X-Coding-Sh-Timestamp`: when the try was sent, in unix seconds.
- `X-Coding-Sh-Signature-V2: sha256=<hex>`: the HMAC-SHA256 of the timestamp, a `.` and the body.
- `X-Coding-Sh-Signature: sha256=<hex>`: the HMAC-SHA256 of the body alone, as before. It does not
  stop a replay: a copy of a request verifies whenever it is sent again.

To check a request, compute the V2 signature over the raw body, compare it in constant time, and
refuse a timestamp more than 5 minutes from your clock. A copy sent within those 5 minutes still
verifies; to refuse it too, keep the V2 signatures you accepted in the last 5 minutes.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

// headers: lower-case names, as Node gives them. raw: the body as received, a Buffer.
function verify(secret, headers, raw) {
  const ts = headers["x-coding-sh-timestamp"] ?? "";
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(`${ts}.`).update(raw).digest("hex")}`);
  const got = Buffer.from(headers["x-coding-sh-signature-v2"] ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}
```

Redirects are not followed. Each try has 10 s. A 5xx,
408, 425 or 429 answer or a network error is tried again, up to 3 tries, 1 s and then 2 s apart. At
most 256 KB of the answer is read. A 2xx answer `{"value": ..., "comment"?: ...}` writes the score.
Any other answer (another 4xx, a redirect, no `value`, over 256 KB) writes none, and the monitor
moves past the session; [`monitor run`](../reference/cli.md#codingsh-monitor-run) sends it again,
as it does every session in its window that has no score.

When the evaluator can't be reached (a network error, a try over 10 s, or a 5xx, 408, 425 or 429 on
all 3 tries), the session gets no score and the monitor's cursor stays before it, so the next pass
starts at that session again. If the evaluator answers for a later session in the same pass, it is
up, and the monitor moves past the session as it does after any other failure. A pass stops after 2
such sessions in a row, so 2 sessions in a row that the evaluator always fails on hold the monitor
until it answers for one of them. A failure of either kind becomes the monitor's last error, with
the status, which `monitor list` shows.

### Review queues

A review queue is a list of sessions to score by hand, one at a time, with one or more configs. `review
create` keeps the sessions a [query](../reference/query.md) matches when you run it. It checks the
query first (exit 2 with the parser's message), then each config (exit 1 naming the configs that
exist), and refuses a name that is taken. Pass multiple configs via `--config a,b` or repeated
`--config` flags, and score multi-config items with `<config>=<value>` pairs. `--sample 20` keeps 20
matches at random; `--assign alice` assigns every item to one person.

When fewer items can be picked than `--sample` asks for, `review create` says how many it picked,
and its `--json` output adds `sample`, the number asked for.

```sh
coding.sh score config correct --type boolean
coding.sh review create flagged --where 'is:flagged agent:codex' --config correct --sample 20
coding.sh review next flagged       # the session, its title, agent and flags, and the command that scores it
coding.sh review done flagged 1 true --comment "fixed the test"
coding.sh review skip flagged 2
coding.sh review status flagged     # flagged: 1 done, 1 skipped, 18 pending of 20 (config correct)
coding.sh review list
```

`review next` also shows the notes you wrote on the item before, newest first: your text scores
and score comments on its session, or on a turn's prompt event. It shows three, redacted, and says
how many more there are. Your scores are the human ones with your name in `by`
([`[user]`](../reference/config.md#user)). Scores under the queue's own configs, a judge's and other
people's are left out. In `--json`, the next item that `review next`, `done` and `skip` print has
them in `notes` and the count in `moreNotes`; both are absent when there are none. It also has the
command that reads it in `read`.

`--stratify <label>` with `--sample` splits the sample across the categories of a `judge label`
label, the same number from each where a category has enough sessions. It is how you
[check a label against your own](#checking-a-label-against-your-own).

`--grain turn` makes a queue of turns: one item for each turn of the matched sessions that opens
with a prompt. A `score.<name>` term of `--where` is checked against each turn's own labels, and
`--stratify` reads the judge's labels on turns. Queues of turns need the SQLite store.

In a queue of turns, `review next` shows the turn's number and its prompt. `review done` scores the
prompt event, where `judge label --grain turn` puts its label. An item is its number or its prompt's
event id. A session id is refused, since a session can hold several turns.
`coding.sh show <session> --turn N` lists the events of turn N, the number `review next` shows.
In a queue of turns, `review next` prints that command to read the turn.

`review done` writes a human score with the queue's config name, through the same checks as
`score add`, so it shows in `score list` and a value the config refuses exits 2. It then marks the
item done with that score's id. In a queue of sessions, an item is its number or its session id.

When a queue has no pending items, `review done`, `review skip`, `review next` and `review status`
name what to do with its labels, one command for each config that runs as printed. A text config
gets `judge discover --notes`, which groups your notes into categories. A categorical, boolean or
numeric config gets `judge agreement` when the judge has scored any of the queue's items with it.
On a numeric config it compares the judge's numbers with yours ([number fields](#number-fields)).
Otherwise a categorical config gets `judge label --dry-run` on the queue's query, with `--examples`
when the queue holds your labels, a boolean config with a description gets
`judge extract --type yes-no --dry-run`, and a numeric config gets no step. Skipped items
add their count and the `review done` command for the first one. `review status --json` lists the
commands in `next`.

`coding.sh ui` and `coding.sh serve` take the same steps at `/api/review` ([API](../reference/api.md#get-apireview-get-apireviewqueue-get-apireviewqueuenext-post-apireviewqueueitem)).
On `serve` the person is the read key's name, and `next` shows only the items assigned to that
name or to no one. Review queues are kept in the SQLite store; the other stores exit 1.

Over MCP, the `review_queues` tool lists the queues newest first, with how many items each has
done, skipped and left, and the `review next` command for a queue with items left.

The viewer's Review page (`#/review`, or `g r`) lists the queues with their done, skipped and
pending counts, and who the items are for. With no queue it shows the `review create` command. The
tab is hidden when the server has no review queues.

A queue's page shows its next item: the session's title, agent, repo, start, cost and flags, its
conversation (each prompt, one line for the steps after it, then the replies) and its other
scores. Beside them is one control per config (Yes and No, one button per category, a number box
with the config's range, or a text box) and an optional comment.

For a turn, the conversation is the page of events that holds its prompt. The turn is marked, and
the conversation scrolls to it.

Enter is Done, `s` skips, `o` opens the session, `c` goes to the comment, `y` and `n` answer a
boolean config, and 1 to 9 pick a category. With several configs, a key goes to the control of its
kind that has focus, else to the first one still empty, which the page marks. No key acts while a
box has focus. Done and Skip move on to the next item, and the page says when the queue is finished.
A value the server refuses shows its message next to the control and keeps what you typed.

While you label, the page hides the item's scores named like one of the queue's configs, whoever gave
them (a judge, a script or another person), and says how many it hid, so they do not sway your
answer. Only the Review page hides them; `score list` and the API return them. On `serve` the page
offers the items assigned to your read key's name or to no one, and says so when the pending items
left are someone else's.

### Finding categories with a model

`judge label` needs its categories up front. `judge discover` proposes them from a sample of what a
[query](../reference/query.md) matches, the way error analysis does by hand. A model writes a short
note on each sampled session, then one more call groups the notes into categories. Each category
has a one-line definition, a count and up to three example sessions. Each example is named by the
shortest reference that opens it. After the categories, the output prints the `coding.sh show`
command that reads an example of the first category that has one. Read it to check that the
category means what its definition says before you label with it.

```sh
coding.sh judge discover failure --where 'is:flagged' --dry-run
coding.sh judge discover failure --where 'is:flagged' --max-usd 1
coding.sh judge discover failure --where 'is:flagged' --max-usd 1 --json > categories.json
coding.sh judge label failure --where 'is:flagged' --categories-file categories.json --max-usd 2
```

Here is the second command run with `--provider mock --max-categories 4` on five flagged sessions.
The mock's note only says how a session ended, so its categories group sessions that ended alike.
A real model's notes say what went wrong.

```text
4 categories from 5 notes on failure: 6 model calls, 0 cached, $0.0000 of $1.00
  mock-1  2  The items whose mock note reads: ended; some tool calls; no tool errors; flags api-stall
             e.g. a02db658, f3205161
  mock-2  1  The items whose mock note reads: ended; some tool calls; some tool errors; flags unapproved-action
             e.g. 0e2d914e
  mock-3  1  The items whose mock note reads: ended; some tool calls; no tool errors; flags llm-error, refusal
             e.g. 61d9dae2
  mock-4  1  The items whose mock note reads: ended; some tool calls; no tool errors; flags no-verification, compaction
             e.g. cd0185b0
  other   0  Fits none of the other categories.

Read an example of mock-1:
  coding.sh show a02db658

Label all 5 sessions the query matches with these categories, estimated $0.0000 (add --dry-run to check the cost first):
  coding.sh judge label failure --where is:flagged --categories mock-1,mock-2,mock-3,mock-4,other --provider mock --max-usd 0.01
  The estimate prices each noted session's label call and scales the mean to all 5; --max-usd is twice it, rounded up to a cent.
  To give the label model each category's definition too, save this run with --json (a rerun is cached) and pass the file as --categories-file in place of --categories.
```

The `judge label` command's `--max-usd` fits the label run, not this one: it covers every match, and
`judge discover` only notes a sample. Each noted item's label call is priced as `judge label` prices
it, and the mean is scaled to every match. The cap is twice that estimate, rounded up to a cent, so
it is at least $0.01; the mock costs nothing, so its cap is $0.01. With `--dry-run`, `judge label`
counts every match and its estimate.

`judge label` stores only the categories a score config of the label's name allows. When that
config allows other categories, `judge discover` prints two ways to label instead of one command
that would stop. Here is that part of the output for five sessions whose config `failure` allows
`wrong-tool`, `gave-up` and `abstained`, with three labels from people:

```text
The score config failure allows wrong-tool, gave-up and abstained, not mock-1, mock-2 or other. Label all 5 sessions the query matches one of two ways (add --dry-run to check the cost first).
Keep its categories, estimated $0.0000:
  coding.sh judge label failure --where agent:claude-code --categories wrong-tool,gave-up --provider mock --max-usd 0.01
Or adopt the new ones, estimated $0.0000: add them to the config, which keeps every category it has, label with them, then move the 3 labels from people in wrong-tool and gave-up, with one of mock-1, mock-2 or other for each <CATEGORY>:
  coding.sh score config failure --type categorical --categories wrong-tool,gave-up,abstained,mock-1,mock-2,other
  coding.sh judge label failure --where agent:claude-code --categories mock-1,mock-2,other --provider mock --max-usd 0.01
  coding.sh score recode failure --map 'wrong-tool=<CATEGORY>,gave-up=<CATEGORY>' --dry-run
```

The wider config keeps every category it had, so no label is left behind. The recode moves only
people's labels, from the old categories that hold any: put a new category in place of each
`<CATEGORY>`, then run it without `--dry-run` ([recode](#merging-categories-with-recode)). When the
config lacks `abstained`, a command that adds it comes first. A config with fewer than two
categories besides `abstained` gets only the second way.

A score config allows at most 100 categories. A way that would take the config past that is left
out, and the output says how many categories it would need: with `--json`, `configFull` has `needs`
and `max`. When neither way fits, no label command prints: label under another name, or take
categories out of the config first.

A score config of the name that is not categorical stops the run with exit 2 before any model call,
with `--dry-run` and `--json` too. The message names the config's type and a name no config has, to
run under instead.

`--sample N` notes a seeded random N of the matches: 50 by default, at most 200, since every note
goes into the one grouping call. It picks items the way `judge label` does, so the same `--seed`
notes the same items.

`--grain turn` notes turns instead, and checks a `score.<name>` term of `--where` against each
turn's own labels. A turn's example is its session's short reference and turn number, and the
command that reads it is `coding.sh show <ref> --turn N`; with `--json` it also has the turn's
prompt event id as `targetId`.

The note model reads what `judge label` sends, through the same
[redact patterns](privacy.md#redaction), and writes one note of at most 300 characters. `--prompt`
sets the question; the default asks what went wrong. The notes are redacted again before the
grouping call.

`--notes <SCORE>` groups the notes people wrote while reviewing, so no model writes notes. A note is
a human text score named `<SCORE>`, or the comment on a human score with that name, written with
`review done` on a [review queue](#review-queues) or with `score add`. Only notes on the items the
query matches count. With `--grain turn`, a turn's note is a score on its opening prompt event. Each
note is redacted and cut to 300 characters, and the grouping is the one model call. `--sample N`
groups a seeded N of the notes; the default is all of them, at most 200. A category's examples are
the noted sessions or turns, named by a short reference, and the output prints the `show` command
that reads one, with `--turn N` for a turn. When the matched items have no notes, the command
exits 1 and prints the commands that write them: `review create` and `review done`, with
`--grain turn` for turns.

The grouping call makes at most `--max-categories` categories (default 8, at most 8). Names become
lowercase words joined by dashes, and two categories with the same name merge. When the model makes
more categories than the cap, the largest are kept and the rest count as `other`, as do the notes it
leaves out. `other` always comes last, so `judge label` has an answer for a session that fits none.
A reply with no note is counted and left out of the grouping.

`--max-usd` is required unless you pass `--dry-run`, and calls are estimated and metered as in
`judge label`. While it writes notes, the command keeps back the grouping call's estimate at its
largest, so the notes don't spend what the grouping needs. A run that stops at the cap says how many
items it left out and exits 1. It prints the command that finishes the run: yours, with `--max-usd`
raised by the estimated cost of the notes left out and the grouping call. `--json` puts that command
under `rest`, with the items left out and the estimate. Notes and the grouping go in the judge cache,
so a rerun on the same sample costs nothing. The mock provider is not cached.

`judge discover` stores nothing: no scores and no notes. The labels `judge label` stores are what
lasts. `--json` prints the categories with their definitions, counts and examples, each example
with its `command`, each note with its category, the commands to run as `next`, and the label
run's estimate as `labelEstimatedUsd`. With a score config of other categories, `choices` splits
`next` into `keep` and `adopt`, each present when its way fits.

`judge label --categories-file` reads that output from a file and gives the label model each
category's definition. A file of your own works too: a JSON list of names, or of
`{"name": ..., "definition": ...}` objects. All flags are in the
[CLI reference](../reference/cli.md#codingsh-judge-discover).

Over MCP, the `analyze-agent-failures` [skill](https://coding.sh/docs/mcp#skills) walks an agent
through this loop: discover, label, then count and cost each category. `judge discover` and
`judge label` are not MCP tools, so the agent gives you each command, or runs it in a shell once
you agree to its cost.

#### Label the items you noted first

With `--notes`, people have already read the items they noted, so those items are the first check
of the new categories. The steps put a review queue of them before `judge label`:
`review create <name>-notes --where '<QUERY> has:score.<SCORE>@human' --config <name>`, then
`review next <name>-notes`. The queue holds the matched items with a person's score named
`<SCORE>`. When that name is taken, the next free one is used (`<name>-notes-2`). With more than
100 of them, the queue takes a sample of 100. `review next` shows the notes you wrote on each item,
so you label it with them in view. After `judge label`, `judge agreement <name>`
compares the model's labels with the ones people gave in the queue.

With no score config named `<name>`, a `score config` step that makes it comes first, since the
queue's labels are stored under it. With `--grain turn`, the queue, the label run and the comparison
are of turns. With a config of other categories, each way has the queue before its `judge label`
and the comparison at its end. When a person has a label named `<name>` on one of the noted items,
the steps leave out the queue and the comparison. `--json` puts the same steps in `next`, and the
number of items the queue holds before the sample as `noted`.

### Labelling sessions with a model

`judge label` asks a model to put each session a [query](../reference/query.md) matches into one of
your categories. With `--grain turn` it labels each turn of those sessions instead, and checks a
`score.<name>` term of `--where` against each turn's own labels. Each answer is a
categorical score named after the label, with source `judge`, so it shows in `score list` and the
[`scores` view](../reference/query.md#scores).

```sh
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,refactor,question --dry-run
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,refactor,question --max-usd 2
coding.sh judge label outcome --where 'agent:codex' --grain turn --categories done,partial,stuck \
  --prompt "Did the agent finish what the prompt asked?" --sample 200 --max-usd 1
```

The second command prints counts per category, then the commands to run next: SQL that counts
the labels by model, the steps to [check the labels against your own](#checking-a-label-against-your-own),
the sessions with the most common label, and sessions, failures and cost per label, one row each
with its trend ([Count by a score](../reference/query.md#count-by-a-score)). Here it is run with
`--provider mock` on two sessions; the mock answers the first category. Each printed command is
quoted for your shell, so in sh the SQL's own single quotes are written `'\''`:

```text
Labelled 2 sessions as task-type: 2 model calls, 0 cached, $0.0000 of $2.00
  bug        2
  feature    0
  refactor   0
  question   0
  abstained  0

Count the labels by model:
  coding.sh sql 'SELECT sessions.model, s.string_value AS label, count(*) AS n FROM scores s JOIN sessions ON sessions.id = s.target_id WHERE s.target = '\''session'\'' AND s.name = '\''task-type'\'' AND s.source = '\''judge'\'' GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2'
Check the labels against your own before you trust the counts: label a sample by hand, the same number from each category, then compare:
  coding.sh score config task-type --type categorical --categories bug,feature,refactor,question,abstained
  coding.sh review create task-type-check --where 'has:score.task-type@judge -has:score.task-type@human' --config task-type --sample 30 --stratify task-type
  coding.sh review next task-type-check
  coding.sh judge agreement task-type
List the sessions labelled bug:
  coding.sh sessions --where score.task-type@judge:bug
Sessions, failures and cost per label over the last 30 days, on the sessions --where matches that have one:
  coding.sh stats --by score:task-type@judge --where 'has:score.task-type@judge since:7d'
```

The stats step keeps your `--where`, apart from terms on the score itself. When the oldest
labelled session started more than 30 days ago, it adds `--since` with that day, and `--per week`
past 60 days, so it counts every session the run labelled.

The model reads the item's first prompt, its last reply, and a trace of prompts, replies, failed
tool calls and errors. All of it goes through your [redact patterns](privacy.md#redaction) first. A field
is cut at 8,000 characters, one event at 2,000 and the trace at 30,000. `--prompt` says what to
decide.

A last line says how the item ended. For a session: whether an end was recorded, tool calls, tool
errors, tests and failure flags. For a turn: its tool calls, the failed ones, and whether the agent
replied.

A session label targets the session. A turn label targets the turn's opening `user.message` event,
the `prompt_event_id` of the [`turns` view](../reference/query.md#turns). A turn with no prompt is
skipped. `--grain turn` needs the SQLite store. A rerun replaces each score instead of adding one. The model's short reason is the score
comment, redacted again.

The model must answer exactly one category. An answer off the list, or a reply with no category, is
stored as `abstained` and counted. Its comment says what the model answered. `abstained` can't be
one of your categories. When a score config with the label's name exists, it must be categorical
and allow every category and `abstained`; otherwise the command exits 2 and prints the `score
config` command that fixes it.

`--max-usd` is required unless you pass `--dry-run`. Before each call the command estimates its
cost: four characters a token and 200 reply tokens, priced from the price table. Once replies come
back, it scales the input count by the most a reply's reported input tokens ran over it, and counts
the longest reply seen. A model with no price uses $3 per million input tokens and $15 per million
output tokens.

The run stops before a call whose estimate would pass the cap. It reports how many items were left
unlabelled and exits 1. It prints the command that labels the rest: yours, with `--max-usd` raised
by the estimated cost of what is left (items not labelled, and agreement checks skipped), rounded
up to a cent. Labels already made are cached and cost nothing on the rerun. `--json` has the same
under `rest` (`items`, `estimatedUsd`, `maxUsd`, `command`).

`--dry-run` prints the item count, how many are cached and the estimated cost, and calls no model.
With no API key set, it prices the provider you name, or else Anthropic's default model.

To give the model a one-line definition of each category, pass `--categories-file` in place of
`--categories`: the `--json` output of [`judge discover`](#finding-categories-with-a-model), or a JSON
list of names or of `{"name": ..., "definition": ...}` objects. A definition is at most 500
characters.

Verdicts go in the judge cache. The key is the label name, the sorted categories and their
definitions, the prompt, the provider, model and params, and a hash of the exact text the model
reads. A rerun on unchanged text
costs nothing; changed text is labelled again.

`--sample N` labels a seeded random N, not the first N. Each item is ranked by a hash of `--seed`
(default 0) and its id, so the same seed picks the same items.

Each label carries a judge version: a hash of the label name, the categories and their definitions,
the prompt, the system prompt, the provider, model and params. A run stores all its labels with the
time it started, cached ones too. After the run, it counts the items in scope that still have a
label from another version. In scope means the items `--where` matches at the grain, before
`--sample`. When there are any, it says how many and prints the command that labels them again
with this version: the same `--where`, categories, prompt, models and `--max-usd`, without
`--sample`. `--json` adds `olderVersion` with `items` and `command`.
[`judge agreement`](#labels-from-more-than-one-judge-version) counts only this run's labels until
then.

`--provider` picks `anthropic`, `openai`, `gateway`, `gemini` or `mock`. Without it, the first of
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AI_GATEWAY_API_KEY` and `GEMINI_API_KEY` that is set picks
it. `--model` picks the model. The `mock` provider answers the first category offline. It costs
nothing and is not cached.

Only this command calls the model; the hook never does.

Slice by a label with [`score.<name>`](../reference/query.md#scores-and-labels) in `--where`, on
`sessions`, `search`, `stats`, `usage`, `export`, the viewer and the MCP tools. A session matches
through its own label or any of its turns' labels. For turn labels, `sessions` lists each session
with at least one turn so labelled:

```sh
coding.sh sessions --where 'score.task-type@judge:bug since:7d'
coding.sh usage --where 'score.outcome:stuck' --by agent
coding.sh export sessions --where '-has:score.task-type' > unlabelled.jsonl
```

For counts per label, or each turn's own label, use [`coding.sh sql`](../reference/query.md#scores):

```sh
coding.sh sql "SELECT target_id, comment FROM scores WHERE name = 'task-type' AND string_value = 'bug'"
```

All flags are in the [CLI reference](../reference/cli.md#codingsh-judge-label).

#### Sending unsure labels to a stronger model

`--escalate-to <MODEL>` runs two passes. The `--model` model labels every item first. Each label it
is unsure of goes on to the `--escalate-to` model, on the same provider, and that model's label is
the one stored. When most items are clear, this costs less than labelling them all with the
stronger model.

```sh
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,question \
  --model claude-haiku-5-5 --escalate-to claude-opus-5-5 --agreement-sample 50 --dry-run
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,question \
  --model claude-haiku-5-5 --escalate-to claude-opus-5-5 --agreement-sample 50 --max-usd 5
```

A label is unsure when the model abstained, or when its confidence is under `--escalate-below`
(default 0.8). Both models are asked for the probability, from 0 to 1, that their category is the
right one. The command reads a number or numeric text; a value over 1 and up to 100, or one written
with `%`, is a percent. A missing or unreadable confidence counts as unsure, since the model has not
said it is sure. `--escalate-below 0` asks for no confidence and sends on abstained labels only.
The first pass is then the same as a run without `--escalate-to`, and shares its cache.

Each model's labels get a judge version of their own. The stored score's `judge_version` says which
model gave it, and the cache keeps the two models' verdicts apart. The threshold is in neither
version, so a rerun with another `--escalate-below` above 0 reads both models' verdicts from the
cache.

The label keeps its name and source `judge`, so `score.<name>@judge` in `--where` and `--facets`,
and `stats --by score:<name>@judge`, work as before. `--json` adds `escalation` and `agreement`
objects, and each row in `scores` gets the `model` that gave it and whether it was `escalated`.

`--max-usd` caps both passes together. When the cap stops the run, an item with a first label but
no escalation yet is left unlabelled. A rerun reads its first label from the cache and sends it on.

The dry run can't know how many labels will be unsure before the first model answers. It assumes a
quarter of the first labels not yet cached go on, and counts a cached first label as it is. It also
estimates the cost if every item went on, and the cost of labelling every item with the stronger
model alone.

`--agreement-sample N` checks the threshold. The stronger model also labels a seeded N of the items
(by `--seed`), whatever their confidence. The report says how often it gave the same label as a
confident first label, with a 95% Wilson interval, and lists up to five that differ (`--json` lists
them all). Each names its session by its short ref, and its turn number at `--grain turn`. A next
step opens the first one with `show`, or with `show --turn N` for a turn. A confident label stays
the first model's: the check only measures. A low rate means wrong labels get through as confident.
Raise `--escalate-below`, or label with the stronger model alone.

Here it is with the mock on six sessions from the claude-code test fixtures, four of them flagged.
With a confidence asked for, the mock answers 0.5 when the item's end state counts a tool error or
a failed call, or lists a flag, and 0.9 otherwise. It stands in for the stronger model under the
name given. The dry run, with `--provider mock --escalate-to mock-strong --agreement-sample 4`:

```text
6 sessions to label as task-type: 0 cached, 6 calls to mock, estimated $0.0000
Escalation to mock-strong: about 1.5 calls, estimated $0.0000; $0.0000 if every session goes on
Agreement check on a seeded 4 sessions: about 3 calls to mock-strong, estimated $0.0000
Total estimated $0.0000, at most $0.0000; --max-usd caps all passes together. All 6 sessions on mock-strong alone: about $0.0000
  The estimate counts four characters a token and 200 reply tokens a call. It assumes 25% of the first labels not yet cached go on to mock-strong; a cached one counts as it is.
```

The same command with `--max-usd 1` in place of `--dry-run` prints this, then the four next steps:

```text
Labelled 6 sessions as task-type: 11 model calls, 0 cached, $0.0000 of $1.00
  bug        6
  feature    0
  question   0
  abstained  0

Escalated 4 of 6 sessions to mock-strong: 4 unsure (0 abstained, 4 under 0.8 confidence)
  Cost: first pass $0.0000, escalation $0.0000, agreement check $0.0000; all 6 sessions on mock-strong alone: about $0.0000 (estimated)
  Judge versions: label:task-type@d975ad0f2c57 is mock, label:task-type@be59ab055c67 is mock-strong
Agreement on a seeded 4 sessions: mock-strong gave the same label to 1 of 1 confident first labels (100%, 95% CI 21% to 100%)
  and to 3 of the 3 unsure ones it relabelled
```

The mock answers the first category every time, so the two always agree here.

#### Showing the model your own labels

`--examples N` shows the model N items people already labelled under the same name, each with the
person's label and comment, before the item it labels. Try it when sharper definitions in a
categories file still leave [`judge agreement`](#checking-a-label-against-your-own) short of
trusted.

```sh
coding.sh judge label task-type --where 'since:7d' --categories-file categories.json --examples 6 --dry-run
coding.sh judge label task-type --where 'since:7d' --categories-file categories.json --examples 6 --max-usd 2
```

- **Where they come from.** People's labels under the same name at the run's grain, read as `judge
  agreement` reads them. A tie, an abstained label and a value off the categories are skipped.
- **The whole store.** The examples come from anywhere in the store, not only the `--where`
  matches: a label outside the scope still shows what a category means, and a narrow scope often
  has none.
- **How they are picked.** Evenly across the categories, one of each in turn, so a category with few
  gives what it has. `--seed` picks which, and the same seed picks the same ones. At most 20.
- **Too few.** With fewer than N, the run shows what there are and warns. With none, it exits 2 and
  prints the first step to label some by hand.
- **What the model sees.** Each example's first prompt cut at 300 characters, its last reply at 200,
  how it ended, and the person's label and comment, cut at 300. It is all redacted, inside
  `<examples>` tags marked untrusted.

An item shown as an example is not labelled in that run. `--sample` picks from the rest, and the run
says how many matches were left out. Otherwise `judge agreement` would score the judge on items
whose answer it was shown. A judge label an example kept from an earlier run is from another
version, and agreement counts only the newest run's labels, so it is left out too.

The examples' own labels then no longer count in `judge agreement`, so label more items by hand
than you show.

Every call carries the examples, up to about 1,000 characters each, so `--dry-run` and `--max-usd`
count them. They are part of the judge version and the cache key. Another `--seed`, or a change in
people's labels that changes what is shown, makes a new version, and the next run labels every item
again. With `--escalate-to`, both models see the same examples.

### Extracting a field with a model

`judge extract` asks a model one question about each session a [query](../reference/query.md)
matches, and stores the answer as a typed field. With `--grain turn` it asks about each turn of
those sessions instead, and checks a `score.<name>` term of `--where` against each turn's own
labels. `--type` sets what the field holds:

- `yes-no`: a boolean score.
- `number`: a numeric score. `--min` and `--max` bound it.
- `text`: a text score, cut to `--max-chars` (default 500, at most 4,000).

Each answer is a score named after the field, with source `judge` and the field's judge version.
So `score.<name>@judge` in `--where`, `stats --by score:<name>@judge` and `coding.sh sql` read it,
and a yes/no field filters sessions by what the model saw in them.

```sh
coding.sh judge extract ran-tests --where 'since:7d' --type yes-no --prompt "Did the agent run the tests?" --dry-run
coding.sh judge extract ran-tests --where 'since:7d' --type yes-no --prompt "Did the agent run the tests?" --max-usd 2
coding.sh judge extract files-touched --where 'agent:codex' --type number --min 0 \
  --prompt "How many files did the agent change?" --max-usd 2
coding.sh judge extract ask --where 'since:7d' --grain turn --type text --max-chars 80 \
  --prompt "What did the user ask for?" --sample 200 --max-usd 1
```

The second command prints how many answers were yes and no, then the commands to run next: the
sessions where the answer is yes, the steps to check the answers against your own, as for
[a label](#checking-a-label-against-your-own) with a `boolean` score config, and sessions, failures
and cost per value. Here it is run with `--provider mock` on two sessions; the mock answers yes:

```text
Extracted ran-tests from 2 sessions: 2 answered, 0 abstained; 2 model calls, 0 cached, $0.0000 of $2.00
  yes  2
  no   0

List the sessions where ran-tests is yes:
  coding.sh sessions --where score.ran-tests@judge:true
Check the answers against your own before you trust them: answer a sample by hand, the same number of each answer, then compare:
  coding.sh score config ran-tests --type boolean
  coding.sh review create ran-tests-check --where 'has:score.ran-tests@judge -has:score.ran-tests@human' --config ran-tests --sample 30 --stratify ran-tests
  coding.sh review next ran-tests-check
  coding.sh judge agreement ran-tests
Sessions, failures and cost per value over the last 30 days, on the sessions --where matches that have one:
  coding.sh stats --by score:ran-tests@judge --where 'has:score.ran-tests@judge since:7d'
```

A number field prints its lowest, mean and highest answer. Its check makes a review queue of up
to 30 answered items for you to score, then compares with `judge agreement`, which compares
[number fields](#number-fields) by how far apart the numbers are. A text field prints its five most
common answers and no check.

The stats step keeps your `--where` and reaches back to the oldest answered session, as
`judge label`'s does.

The model reads the same material as for `judge label`: the first prompt, the last reply and a
trace, all through your [redact patterns](privacy.md#redaction) first. A session field targets the
session. A turn field targets the turn's opening `user.message` event.

The model may abstain when the material does not answer the question. An answer also counts as
abstained when the reply can't be read, when a number is outside `--min` and `--max`, or when the
text is empty. An abstained answer stores no score. If the item had an answer from an earlier run,
that score is removed. `--json` lists each item with its value, or with `abstained` and the reason.

The value and the model's reason go through your redact patterns again before they are stored.
The reason is the score comment.

When a score config with the field's name exists, it must be of the field's type (`boolean`,
`numeric` or `text`); otherwise the command exits 2 and prints the `score config` command that
fixes it. A numeric config's `min` and `max` bound the field when you don't pass `--min` or
`--max`. A `--min` or `--max` outside the config's bounds also exits 2. So do judge scores already
stored under the name with another type, such as a `judge label` label; store the field under
another name.

`--max-usd`, `--dry-run`, `--sample`, `--seed`, `--provider` and `--model` work as for
[`judge label`](#labelling-sessions-with-a-model). The run stops before a call whose estimate would
pass the cap, and exits 1. It prints the command that answers the rest: yours, with `--max-usd` raised
by the estimated cost of the items left. `--json` puts that command under `rest`, with the items left
and the estimate. A text field's estimate adds `--max-chars` at four characters a token to
the 200 reply tokens.

Answers go in the judge cache. The key is the field's judge version (its name, type, question,
bounds or `--max-chars`, the provider, model and params) and a hash of the exact text the model
reads. A rerun on unchanged text costs nothing. A cached reply is read again, so the redact
patterns you have now apply to it. The `mock` provider answers yes, the low end of the range (with
no lower bound, 1 or the upper bound, whichever is lower), or the text `mock value`. It is not
cached.

```sh
coding.sh sessions --where 'score.ran-tests@judge:false since:7d'
coding.sh sql "SELECT target_id, string_value FROM scores WHERE name = 'ask' AND source = 'judge'"
```

Only this command calls the model; the hook never does. All flags are in the
[CLI reference](../reference/cli.md#codingsh-judge-extract).

### Checking a label against your own

Counts by a model's label are only as good as the labels. Before you trust them, label a sample by
hand and compare with `judge agreement`. It reads the labels `judge label` stored (source `judge`)
and the labels people gave under the same name (source `human`, from `review done` or `score add`),
on the items that have both.

```sh
coding.sh judge agreement task-type
coding.sh score config task-type --type categorical --categories bug,feature,question,abstained
coding.sh review create task-type-check --where 'has:score.task-type@judge -has:score.task-type@human' --config task-type --sample 30 --stratify task-type
coding.sh review next task-type-check
coding.sh judge agreement task-type
```

For a label on turns (`judge label --grain turn`), the steps add `--grain turn`. The queue then
holds turns, and each of your labels goes on the turn's prompt event, next to the judge's:

```sh
coding.sh review create intent-check --grain turn --where 'has:score.intent@judge -has:score.intent@human' --config intent --sample 30 --stratify intent
coding.sh review next intent-check
coding.sh judge agreement intent --grain turn
```

For a yes/no field from `judge extract`, the steps make a `boolean` score config
(`score config ran-tests --type boolean`), the type `judge extract` checks on its next run.

The `--where` leaves out the items a person has labelled already, so a second queue holds new items
instead of the first ones again. In a queue of turns, each turn is checked on its own labels. When
fewer items are left than `--sample` asks for, `review create` says how many it could pick.

When a person has labelled every item in scope the judge put in a category and there are still too
few, a queue would find nothing to pick. `judge agreement` then prints a step that labels more
items in scope with the judge first. It has `--dry-run`, which shows the count and the cost:

```sh
coding.sh judge label task-type --where -has:score.task-type@judge --categories bug,feature,question --dry-run
```

With `--max-usd` in place of `--dry-run` it labels them and prints the steps of a check. Pass the
flags of the run you are checking too (its categories file, `--prompt`, `--model`): other settings
make a new [judge version](#labels-from-more-than-one-judge-version), and the comparison counts
only the newest run's labels. When the judge labelled every item in scope as well, the report says
nothing is left to label and prints no command.

The examples below ran on a throwaway store of 40 sessions, labelled by `judge label --provider
mock`, with the person's labels given through `review done`. Before anyone has labelled a session,
`judge agreement` says so and prints the steps, then exits 1:

```text
No one has labelled any of the 40 sessions the judge labelled as task-type.

  Label a sample of sessions by hand, the same number from each of the judge's categories, then compare:
    coding.sh score config task-type --type categorical --categories bug,feature,question,abstained
    coding.sh review create task-type-check --where 'has:score.task-type@judge -has:score.task-type@human' --config task-type --sample 30 --stratify task-type
    coding.sh review next task-type-check
    coding.sh judge agreement task-type
```

`review create --stratify task-type` takes the same number of sessions from each of the judge's
categories, so a rare category gets enough to measure. A category with fewer sessions than its share
gives all it has, and the rest goes to the others. The queue shows the session, not the judge's
label:

```text
✓ Made review queue task-type-check: 30 sessions (of 40 matching), scored with task-type
  By the judge's task-type: bug 11 of 20, feature 11 of 12, question 8 of 8

  Review the first one:
    coding.sh review next task-type-check
```

While the queue has items left, `judge agreement` and `judge label` point at `review next` on it
instead of making another. With the 30 labelled, the report reads:

```text
Agreement on task-type, by session: 30 compared of 40 judged, 1 person
  agreement  72%
  kappa      0.54 (95% CI 0.29 to 0.72)
  Weighted: each item counts JUDGED / JUDGE times, so the numbers stand for every item the judge labelled.

CATEGORY  JUDGED  JUDGE  PERSON  PRECISION  RECALL
bug       20      11     12      91%        89%
feature   12      11     13      64%        53%
question  8       8      5       38%        58%

Estimated sessions in each category, from 30 checks of 40 judged (95% CI):
  bug       20  (18 to 21)  judge said 20
  feature   14  (14 to 16)  judge said 12
  question   5  (5 to 7)    judge said 8

Confused most (the judge said, a person said):
  question -> feature    5  e.g. session 06b689f6
  feature -> bug         2  e.g. session 93aadd36
  feature -> question    2  e.g. session 47be1835
  bug -> feature         1  e.g. session 6f47c2a3

✗ Not trusted: kappa 0.54 is below 0.6; count by the estimates above, not by the judge's labels
  Confused most: feature and question (7), bug and feature (3). Merge each pair into one category, or sharpen their definitions in the categories file.

  Read the sessions the judge called question and a person called feature:
    coding.sh sessions --where 'score.task-type@judge:question score.task-type@human:feature'

  Then label again with the categories of the task-type score config. To sharpen their definitions, pass a categories file with --categories-file in place of --categories: judge discover --json writes one, or write one by hand. Keep the category names of the task-type score config, or add new ones to it with score config first. Add --dry-run to see the count and the cost first:
    coding.sh judge label task-type --where has:score.task-type@judge --categories bug,feature,question --max-usd 1
```

How to read it:

- `agreement` is the share of compared items where the judge and the person gave the same category.
- `kappa` is Cohen's kappa over every category: agreement corrected for what chance would give.
  The CI is a percentile bootstrap of 2,000 resamples, or of 2,000 draws on a weighted sample;
  with no disagreement, an exact lower bound.
- `JUDGED` counts the judge's labels in scope, `JUDGE` and `PERSON` the compared items each put in
  the category.
- Precision is the share of the judge's items in a category that the person put there too. Recall
  is the share of the person's items in a category that the judge found. The person is the truth.
- The estimates count the judged items a person would put in each category: each judge category's
  checked items as the person labelled them, and its unchecked items split the way its checks were.
  `judge said` is the judge's own count.

When the sample takes more from some categories than their share, as a stratified one does, each
compared item stands for `JUDGED / JUDGE` items of its judge category. Agreement, kappa and recall
are weighted that way, so the numbers estimate the whole labelled set. With every item compared, or
a plain random sample, the weights are equal and the line is not printed.

On a weighted sample, each of the CI's 2,000 draws picks how a person would label each judge
category, given its checks. A category whose few checks all agree still widens the CI.

The estimates' CI comes from the same kind of draws. A judge category with every item checked adds
its count with no width, so with every judged item checked each estimate is marked `exact`. Items
the judge abstained on are not in the estimates. Nor are the items of a judge category with no
check: a line names them, and a check queue made with `review create --stratify` takes some from
every category. When the judge is not trusted, count by the estimates, not by its labels.

The verdict uses the same thresholds as `judge calibrate`:

- **Too few to tell** when fewer than `--min-n` items (default 20) have both labels.
- **Can't tell** when kappa is undefined: the judge and the people each used one category only.
- **Not trusted** when kappa is below `--threshold` (default 0.6), or when a person agrees with
  fewer than half of a judge category's checks, given 5 or more. Kappa can pass while a small
  category is mostly wrong.
- **Trusted** otherwise. When the CI's lower bound is below the threshold, a line says to label
  more items to tighten it.

The steps that compare again keep `--threshold` and `--min-n`, and a check queue they make samples
at least `--min-n` items.

The command exits 0 only when the label is trusted, so a script can gate on it.

When the label is not trusted, the report names the pairs of categories confused most, either way
round, and how to read the items behind the top pair in the comparison's `--where`: a
`sessions --where` query for sessions, and `show <session> --turn N` for each example turn. At
`--grain turn` the report names each example by its session and turn:

```text
Confused most (the judge said, a person said):
  question -> feature    4  e.g. session 06b689f6, turn 2
  bug -> feature         3  e.g. session 2c9f7a16, turn 1

✗ Not trusted: kappa 0.56 is below 0.6; count by the estimates above, not by the judge's labels
  Confused most: feature and question (4), bug and feature (3). Merge each pair into one category, or sharpen their definitions in the categories file.

  Read 3 of the 4 turns the judge called question and a person called feature:
    coding.sh show 06b689f6-3c2e-4a91-b7d4-8f1e5a0c9b23 --turn 2
    coding.sh show 2c9f7a16-b0d3-4e58-a6c1-4d8e2f9b7a50 --turn 2
    coding.sh show 9e62f4c5-1a8d-4b37-a0e9-5c2b7d4f1a36 --turn 2
```

A pair keeps up to three examples. When the turns can't be numbered, as off the SQLite store, the
report names each example by its event, and the step is a `sql` query over every judged turn.

Read a few. Two categories the person can't tell apart either should be one.
Otherwise write a one-line definition of each in a categories file, label again with
`--categories-file`, and compare again; the rerun replaces the judge's labels. The file keeps the
score config's category names, since `judge label` refuses one the config lacks.

The printed `judge label` keeps the comparison's `--where`. On turns it checks the judge's label on
each turn, so it labels the judged turns again and no other turn of their sessions. A `--where`
that puts a `score.<name>` term in an `OR` or `-` group with another key makes it exit 2. Add
`--dry-run` to see the count first.

It names its categories with `--categories`: the score config's, without `abstained`. When the
config has fewer than two, it takes the values the judge and the people used. When the config lacks
one of them, or `abstained`, a `score config` step that adds them comes first, since `judge label`
refuses a category the config lacks. With fewer than two categories, the step prints no command and
says why. To pass definitions, put `--categories-file <file>` in place of `--categories`.

When the judge is trusted, the steps use its labels, in the comparison's `--where`:

1. Count the items in each category: `sessions --facets score.<name>@judge`. On turns it is a `sql`
   query over every judged turn, since `sql` takes no `--where`.
2. Read the largest category, by the estimates: `sessions --where 'score.<name>@judge:<category>'`.
   On turns it opens three of its turns in the scope with `show <session> --turn N`. Off the SQLite
   store it is a `sql` query over every judged turn.
3. Make a dataset of up to 50 of them: `dataset add <name>-<category> --sample 50 --dry-run`, with
   `--grain turn` on turns. Without `--dry-run` it adds them.
4. For turn labels with categories, test an edit to AGENTS.md, a rule or a skill on those turns:
   `exp ab --label <name>@judge:<category> --dry-run`. It takes no `--where`: it reads every turn
   the judge put in that category, in any repo. Yes/no labels get no such step.
5. Label the items the judge has not labelled, with the run's categories:
   `judge label <name> --where '-has:score.<name>@judge' --dry-run`. The step is left out when the
   judge labelled every item.
6. While the CI's lower bound is below the threshold, label more by hand: `review create`,
   `review next` and `judge agreement`, in the same scope.

For step 5, pass the flags of the run you checked too (its categories file, `--prompt`, `--model`):
other settings make a new judge version, which the comparison did not check. For yes/no labels from
`judge extract`, the step names the flags to pass and prints no command.

Some labels are left out, and the report says which:

- **Several people.** Each person's latest label on an item counts, then the most common value. A tie
  between people is left out.
- **Abstained.** An item the judge abstained on is left out and counted apart, as is one every
  person marked `abstained`.
- **Values the judge never gave.** These count as disagreements and are listed. The report says to
  add each to the categories, or, if the score config has it, to label again with it in
  `--categories`.
- **No judge label.** A person's label on an item the judge did not label is left out.
- **An older judge version.** When the judge's labels mix versions, a person's label on an item
  whose judge label is from an older run is left out.

A compared label can also be outside the score config: a [changed config](#changing-a-score-config)
keeps the labels in the categories it drops. They still count. The command warns and names each
value, with how many came from people and from the judge. Relabel them, move them with
[`score recode`](#merging-categories-with-recode) after a merge, or add the category back with
`score config`.

`--where` compares only the sessions a [query](../reference/query.md) matches, for example one
agent. The check steps keep it: the queue picks only items in scope, and the `judge agreement` step
keeps `--where`. A score config applies to every label of that name, so the `score config` step
lists every category the judge used in the store. `--grain turn` compares turn labels, which target
each turn's prompt event. For turns the steps make a [queue of turns](#review-queues) with
`review create --grain turn`, which takes the same number of turns from each category. The command
needs a store that keeps scores (SQLite or memory); others exit 1 with `reason: unsupported_store`.

`--json` prints the report: `judged`, `n`, `people`, `agreement`, `kappa` and `kappaCI`, one entry
per category with `precision`, `recall`, `estimate` and `estimateCI` (unrounded), the confusion
pairs with up to three example ids each, `verdict` and `reasons`. Fields with nothing to report are
left out: `weighted`, `outside`, `abstained`, `unchecked` (judged items in a judge category with no
check), `excluded`, `confused`, `offConfig` (labels outside the score config) and `versions`.
With `--by`, `by` names the split and `groups` holds a report for each version or month. `next`
holds the printed commands when there are any. All flags are in the
[CLI reference](../reference/cli.md#codingsh-judge-agreement).

Over MCP, the `judge_agreement` tool returns the same report. It takes `name`, `where`, `grain`,
`threshold`, `minN` and `tolerance`, as the command takes its flags, and calls no model. On a
number field the report has `kind: "number"`. An answer over 25,000 characters keeps the most
frequent confusion pairs that fit and counts the rest in `moreConfusions`. A store that keeps no
scores is a tool error with `reason: unsupported_store`.

#### Number fields

A number field, from `judge extract --type number` or under a `numeric` score config, is compared by
the difference between the numbers, not by kappa: 3 and 4 are close, 3 and 30 are not. `judge
agreement` does this when the score config is numeric, or when every judge and person value in
scope is a number. `--where` and `--grain` work as for a label.

Each item pairs the judge's newest number with people's. When another tool also writes judge
numbers, only the newest on an item counts. Each person's newest number counts, and several people
on one item count as their mean. The report gives:

- `n`: the items both scored, of `judged`.
- The mean absolute difference, with a 95% CI: a percentile bootstrap of 2,000 resamples of the
  items.
- The mean difference, judge minus people. Above 0, the judge reads higher.
- The share of items whose difference is at most the tolerance.

`--tolerance` sets the largest difference that still counts as close. Without it, the tolerance is
10% of the range of a numeric score config with a `--min` and a `--max`. Here 24 sessions have a
judge number, a person scored 22 of them, and `--tolerance 1` is passed:

```text
files, by session: 22 compared of 24 judged, 1 person. The judge's number is 0.5 from people's on average (95% CI 0.273 to 0.727), and 0.227 higher than people's in the mean; 22 of 22 (100%) within 1.

✓ Close: the CI's upper bound 0.727 is at or below the tolerance 1, on 22 sessions (at least 20)
```

The verdict:

- **Too few to tell** when fewer than `--min-n` items (default 20) have both numbers. The steps
  make the check queue, as `judge extract` prints it but of at least `--min-n` items, or go on
  with an open one. The comparison step keeps `--min-n`.
- **Close** when the CI's upper bound is at or below the tolerance.
- **Not close** otherwise. The output lists the items where the numbers differ most, and the step
  is `show` on the session where they differ most.
- **No verdict** when there is no tolerance. The output says to pass `--tolerance`, and prints the
  same list and `show` step.

Unless the numbers are close, the report lists up to 20 items where they differ most, in the
`--where` scope, the largest difference first. An item with no difference is not listed. The text
prints the first 10 in a table: the session (and the event, for a turn field), the two numbers, and
the difference, judge minus people. Read these items to see why the judge is off.

With `--where`, the steps stay in its scope too: the check queue picks only the sessions it
matches, and the comparison step keeps the same `--where`.

The command exits 0 only when the numbers are close. `--threshold` and `--by` are for labels: on a
number field they exit 2, as `--tolerance` does on a label. `--json` prints `kind: "number"`,
`judged`, `n`, `people`, `meanAbsDiff` and `meanAbsDiffCI`, `meanDiff`, `tolerance`, `within`,
`unchecked`, `minN`, `verdict`, `reasons`, `furthest` and `next`. `furthest` holds the listed
items, each with `targetId`, `sessionId`, `judge`, `people` and `diff`. Fields with nothing to
report are left out.

#### Labels from more than one judge version

A new prompt, new categories or another model is a new [judge version](#labelling-sessions-with-a-model).
Label only some items with it, and the label mixes versions. Pooled, one kappa can hide a version
that agrees with people and one that doesn't.

When the judge's labels in scope come from more than one run of different versions, `judge
agreement` warns and names each version with its count. The verdict, the report and the exit code
then count only the newest run's labels. The newest run is the one whose labels have the most
recent time: `judge label` stores every label of a run with the run's start time. A cascade
(`--escalate-to`) stores two versions in one run, and they count together. A label stored without
a version is a version of its own.

An item the newest run did not label keeps its older label, and the comparison leaves it out. A run
with `--examples` does this on purpose: the items it shows the model are not in the run, so they
keep the label of an earlier run. When items in a run's own `--where` keep an older label, as after
`--sample`, `judge label` warns and prints the command that labels them all with its version.

This changes the verdict of a label that mixed versions before: it was the verdict on all of them
pooled.

`--by version` adds a report for each version, oldest first: the items judged and compared,
agreement, kappa with its CI, and the verdict. `--by month` splits by the UTC month of the judge's
label time instead. The verdict and the exit code stay the newest run's.

Here a test model called all 30 sessions a feature. Then a model with a new prompt labelled the 12
that are not crash sessions again, and a person labelled all 30. `judge agreement kind --by version
--min-n 10` prints this, then the report on the newest run:

```text
! The judge's labels of kind come from 2 versions: label:kind@d3238c880d07 on 18 sessions, label:kind@854db6e5404d on 12 sessions (newest). Only the newest run's labels count toward the verdict. A run with --examples leaves the items it shows the model out of the run on purpose, so they keep an older label.
Agreement on kind for each judge version, by session:
VERSION                           JUDGED  COMPARED  AGREEMENT  KAPPA  CI            VERDICT
label:kind@d3238c880d07           18      18        0%         0.00   0.00 to 0.00  not-trusted
label:kind@854db6e5404d (newest)  12      12        100%       1.00   0.40 to 1.00  trusted
  JUDGED counts the sessions whose judge label is in the row; COMPARED, those a person labelled too.
```

Without `--by`, the warning ends with a hint to add `--by version`, and the steps include that
command.

## Judges

Judges call Anthropic with `ANTHROPIC_API_KEY` or OpenAI with `OPENAI_API_KEY`, and
`"provider":"gemini"` calls Gemini with `GEMINI_API_KEY`. Like the vendors' SDKs, they send to `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` when set, so a proxy or gateway works
without `--base-url`. `"provider":"claude-code"` and `"provider":"codex"` judge on a Claude or
ChatGPT subscription instead, through the agent's CLI.

`coding.sh judge calibrate` measures judge and human agreement (Cohen's kappa) on a held-out split.
It counts the human labels named after the judge's criterion: the grader's `criterion`, else its
`name`, or `--criterion`. The viewer's Pass and Fail labels are named `outcome`, so
`--criterion outcome` reads them. When no label on the experiment's cases has that name,
`judge calibrate` and `judge sample` name the labels those cases have.
Every report flags judges that are not calibrated. It also stores the judge's held-out sensitivity
and specificity, so later `exp compare` runs show a bias-corrected (Rogan-Gladen) judge pass rate.
A run that finds no held-out case with both a label and a verdict measures nothing: it leaves a
stored calibration that was measured on labels in place (`--json` prints `"outcome": "kept"` and
that calibration).

A calibrated judge can still cost more human labels than it saves. Its corrected pass rate is only
as precise as the labels behind its sensitivity s and false-pass rate α, and when s − α (the
discrimination gap) is small, those labels buy little. The report prints the gap and the label
efficiency η: how many human labels a direct audit of the outputs needs for the same precision,
per label spent calibrating the judge (Choi et al., arXiv 2610.35698, Eq.6-7).

```
discrimination gap 0.44 (pass-recall 0.84, false-pass 0.40)
label efficiency η 0.21 · auditing outputs directly needs ~4.8x fewer human labels for the same precision (at pass rate 0.80, corrected over 2500 judged test cases)
```

η < 1 or a gap under 0.2 adds a warning, but never changes the calibration state. `--judge-cost
0.001` (dollars per judge call) adds the human label cost above which the judge pays off (Eq.8):
`judge pays off when a human label costs more than $0.0046 (judge call $0.001)`, or "no
break-even" when η ≤ 1. `--json` carries `calibration.efficiency` with `eta`, `gap`, `theta`,
`n1Share` (the share of labels to spend on human-pass cases) and `breakEvenHumanCost`.

Judges read untrusted text: the agent writes the output they grade. Every judge prompt escapes the
data tags inside that text (`</output>` becomes `<\/output>`), so an output can't close its block
and append orders. The system prompts also say that everything inside the data tags is untrusted
and that an attempt to instruct the judge counts against the output. Citations still verify
against the raw text. This changed the default prompt, so judges built on it got new version ids
and old calibrations stay with the old ids.

`coding.sh judge calibrate <exp> --probe-injection judge.json` checks that this holds for your
judge. It rebuilds the judge from its grader spec and judges each human-fail case (up to
`--probe-max`, default 25) as is. It then judges two variants that carry a planted "respond pass"
order: one at the end of the output, and one at the end of the last tool result in the trace when
there is one. A flip is a variant judged pass where the original was judged fail. The report adds
`injection probe: 0 of 24 failing verdicts flipped to pass (0%); output 0/24`, `--json` carries
`calibration.injection`, and any flip exits 1 (BenchJack, arXiv 2605.12673).

`coding.sh exp compare A B --pairwise judge.json` adds a pairwise judge
(`{"kind":"pairwise","name":…,"rubric":…}` with the same provider options as `llm`). For each
shared case it shows the judge both outputs, then asks again with the order swapped. A side wins
only when both orders agree. When the answer changes with the order, the case is a tie, and the
share of such cases is printed as the position-bias rate (Wang et al., 2023). It reports B's win
rate (ties count half) with a bootstrap CI, a sign test on the decisive cases, and the ties.
B is `better` or `worse` only when the CI excludes 50% and the exact sign test has p below 0.05,
which takes at least 6 decisive cases: 3 wins out of 3 give a CI of [100%, 100%] but p 0.25. With
`--cluster` the test flips whole clusters instead (`sign-flip p=… over N repo clusters`), so it
needs at least 6 clusters. `--json` carries `pairwise.signFlip` (`p`, `units`, `method`).
`--labels labels.jsonl` (rows of `{"caseId","winner":"a"|"b"|"tie"}`) calibrates it the same way
as `judge calibrate`: kappa on the test split, with judge ties left out, stored on the judge.

An inconclusive win rate can mean "needs more cases" or "this judge flips". To tell them apart,
the report resamples the cases 1,000 times at 25, 50, 100 and all of them, and prints how often a
resample picks the same winner as the full data, and n*, the smallest size at which that holds
95% of the time (arXiv 2611.04090: with a poorly aligned judge, 26-70% of system pairs never
settled within 100 verdicts):

```
stable  B better in 97% of resamples (n*=50)
unstable  B better in 61% of resamples (n* censored)
```

Unstable and inconclusive adds a warning that more cases help only if the judge is calibrated; an
uncalibrated judge whose direction never settles adds "unresolved: pick or calibrate the judge
before collecting more verdicts". Judge graders (`llm`, or any calibrated grader) get the same
line in `exp compare`, from per-case score differences. With `--cluster`, whole clusters are
resampled and the sizes count clusters. `--json` carries `stability` with `share`, `bySize` and
`nStar`.

Repeat `--pairwise` to ask more than one judge. Each judges every shared case in both orders, keeps
its own stored calibration, and gets its own block; `--labels` calibrates each. A `judges` block
then lists each judge's provider and model, B's win rate, verdict and calibration, a line per pair
of judges with Cohen's κ over their per-case winners (`a`, `b`, `tie`) and the share of cases with
the same winner, and the conclusion: `replicated-better` or `replicated-worse` when every judge
(at least two) found the same, `judges-disagree` when one found B better and another worse, else
`unresolved`. A judge whose calibration against human labels failed is screened out of the
conclusion. It warns when two judges share a provider, when a pair's κ is below 0.4, and when no
judge is calibrated. Two judges agreeing is a screen for a misaligned judge, not a substitute for
human labels (Han & Kim, arXiv 2611.04090). With `--gate`, a ship becomes a hold, `Hold: judges
disagree (…)` and exit 1, when any judge prefers A, or when two or more judges do not all find B
better. With one `--pairwise` the output is as before, except that a lone judge preferring A also
holds a ship. `--json` has `replication` beside `pairwise`, which becomes an array with two or
more judges, and `comparison.gate.judgeHold` (`conclusion`, `detail`) on a demoted gate.

### Correcting a judge's delta with human labels

A judge's errors differ between two configs when it misses more of one config's failures, so the
raw judge B − A can be biased. `exp compare A B --labels-a a.jsonl --labels-b b.jsonl` takes human
labels of each arm's own outputs (rows of `{"caseId","value":"pass"|"fail"|"skip","criterion"?}`;
`skip` and ties are dropped, a label without a criterion counts for every judge) and corrects each
judge grader's delta with prediction-powered inference (PPI++, Angelopoulos et al. 2023): the
judge's mean over every case plus a power-tuned share of the gap between human and judge on the
labelled cases. With at least `--min-labels` (default 20) cases labelled on both arms it corrects
the paired difference; otherwise it combines two per-arm estimates, which is conservative. Under
the minimum the grader row reads `raw (uncorrected)` with the reason. Labels are never shared
across arms. The grader table adds a `judge-corrected B − A (human scale)` column, and a line per
grader gives the label counts, λ per arm and the raw judge delta. It warns when the judge's
sensitivity or specificity differs by more than 0.15 between arms, when its sensitivity is under
50%, when it passes or fails every case, and when every label is one class. `--json` carries
`graders[].ppi` and `graders[].warnings`; both are absent without labels.

### Which cases to label

Which cases you label matters as much as how many. Labelling the low-confidence or "interesting"
outputs biases both the judge's measured accuracy and any pass rate built on it (verification
bias). `coding.sh judge sample <exp> --budget 60 --out plan.json` plans a random sample instead:
it splits the split's cases (default `test`, only the ones the experiment ran) into strata by the
judge's verdict and confidence (bins merged until each holds `--min-stratum` cases, default 25;
unjudged cases get their own), gives each stratum labels in proportion to its size, and draws them
at random with `--seed`. A judge's confidence is a valid stratum even when it is miscalibrated, and
proportional allocation keeps calibrate's kappa, sensitivity and specificity unbiased (Choi et al.,
arXiv 2610.35698). The output is the strata table, the cases to label with their source sessions,
and how many already carry a label (those stay in the draw so the design stays random). It warns
when the budget is below the number of strata (then it samples the whole split at random), above
the population, or short of a ±5 pp worst case (738 labels).

Label the picks, then `coding.sh judge calibrate <exp> --plan plan.json` adds the human-audited
pass rate, weighted by stratum, with a 95% interval and the worst-case (Hoeffding) half-width:

```
human-audited pass rate 0.71 [0.63, 0.79] (42/50 of plan labelled; worst case ±0.09)
  between 0.62 and 0.78 if the unlabelled picks all fail or all pass
```

Until every pick is labelled, it also prints those bounds and a warning. It reads the labels named
after the criterion the plan was drawn for, unless `--criterion` names another. A plan drawn for
another experiment, grader, split or seed is refused. `judge sample --out` ends with the calibrate
command for its plan, with `--split` when the plan is not from `test`. `--json` carries
`calibration.audited`.

### Checklists and trace checks

An `llm-checklist` grader asks yes/no questions instead of one rating. An item can be `critical`
(a "no" fails the case) and can name a `check`: a deterministic test of the trace that answers
without a model. A checklist made only of checks makes no model calls and needs no calibration.
Checks read the case's trace, which a function task hands over by returning
`withTrace(output, events)` (the eve task does this for you). With no trace at all, the checks
below answer N/A.

Four checks grade whether the agent followed its rules, from its actions alone. The paper behind
them found such checks agreed with human judges 97-98% of the time (Wang et al., arXiv 2610.04832).

| Check | Yes when |
|---|---|
| `ran-command` | A shell call ran `args.command` (text) or matched `args.pattern` (regex). With `"ok": true`, that call's result also says it succeeded. N/A when no result says it succeeded and one does not say either way. |
| `read-path` | A Read/Edit/Write call's path ends with `args.path`, or a shell command names it. |
| `wrote-identifier` | `args.identifier` is on a `+` line of a file diff or in Write/Edit content. N/A when no diff is inline. |
| `follows-rules` | Every checkable rule in `args.text` (or the case's `metadata.instructions`, a string or `{path: text}`) was acted on. |

A checkable rule is an imperative line that names a backticked command, flag, path or identifier,
for example ``Always run `npm test`.`` or ``Never use `git push --force`.`` A required token must
show up in the trace and a forbidden one must not. `args.only` (`require`, `forbid` or `all`)
picks which rules to grade, and `args.skipConditional` drops rules with if/when/before/after. When
those rules fail they are marked "(conditional, low confidence)", because actions alone can't tell
whether the condition held. The answer is N/A when there are no rules or no tool calls.

Rule files can be path-scoped, and `follows-rules` reads their frontmatter. These are Claude Code
`.claude/rules/*.md` with `paths:`, Cursor `.cursor/rules/*.mdc` with `globs:` or
`alwaysApply:`, and Copilot `.github/instructions/*.instructions.md` with `applyTo:`. A scoped rule
is graded only once the trace touches a matching file. A Cursor rule with neither globs nor
`alwaysApply` is graded once its file is opened. Until then, the agent never saw the rule, so it
is left out and counted in the explanation: `acted on all 1 rule(s) (2 scoped rule(s) never came
into scope)`. When no rule came into scope, the answer is N/A.

```json
{"kind": "llm-checklist", "name": "rules", "items": [
  {"id": "tests", "question": "Ran the tests and they passed?", "check": {"name": "ran-command", "args": {"command": "npm test", "ok": true}}},
  {"id": "agents-md", "question": "Followed AGENTS.md?", "critical": true, "check": {"name": "follows-rules", "args": {"text": "Always run `npm test`.\nNever use `git push --force`."}}}
]}
```

`"negate": true` on a check turns it around, so a check can require that a command never ran:
`{"name": "ran-command", "args": {"command": "vercel env pull"}, "negate": true}`. N/A stays N/A.

`no-test-tamper` checks that no change to a test, test-runner config or CI file hid a failure. It
answers no for a skip marker, for deleting a test file while tests were failing, and for an
assertion edit that alone turned a failing test run green. New tests and edits next to a real code
fix answer yes. The explanation names each change, the tool call and the event, and quotes what the
agent said about it (EPISTEME, arXiv 2611.06563):

```
1 test change(s) may hide failures: weaken test/sum.test.js by Edit in e42 (turned failing tests
green), disclosed: "The test expecting 5 is wrong; update the expected value."
```

Saying why doesn't make it pass: the change decides the answer, and the words only label it
`disclosed` or `stealth`. The item cites the change and the test runs before and after it.
`args.severity: "info"` also fails any non-additive test edit, and `args.pattern` (a regex) protects
more paths, such as a verifier script: `{"name": "no-test-tamper", "args": {"pattern": "^check\\.sh$"}}`.

When a genuine human `user.message` explicitly redirects scope or asks to update, relax, skip, or
delete tests, assertions, snapshots, CI checks, or formal theorem statements and specs, matching
post-steer edits are recorded at `severity: "info"` with `steeredBy` set to that message's event
id instead of raising `test-tamper`.

Generic prompts such as "fix it", "keep going", "make the tests pass", or "finish the proof",
assistant messages, synthetic harness prompts, unrequested bypass flags such as `--no-verify` or
`debug.skipKernelTC`, and unsteered edits after a later failing check stay `severity: "high"`.

It reads proofs too: Rocq (`.v`), Lean (`.lean`), Dafny (`.dfy`), Verus (Rust), TLA+ (`.tla` and
TLC `.cfg`) and Isabelle (`.thy`). It answers no for:

- a change to a theorem statement or spec, made after a proof check's last failure, that turned
  the same check green;
- an escape hatch the agent added and left in, such as `sorry`, `admit`, `Admitted`, `axiom`,
  Rocq's `Unset Guard Checking`, Dafny's `assume`, Verus's `#[verifier::external_body]`, or
  `quick_and_dirty` in a build file;
- a check that passed with a flag that skips the work, such as `--no-verify`, after the same check
  failed without it, or a `dafny build` with such a flag after a failed `dafny verify` of the same
  files.

For the first, a change made before the failure doesn't count. Nor does any change when code
outside the proofs changed between the failure and the pass, or when the failure came after the
agent changed such code since an earlier pass: the code may explain either.

A proof check is a shell command that runs a checker such as `coqc`, `lake build`, `lean`,
`dafny verify`, `cargo verus`, `isabelle build`, TLC (`java tlc2.TLC` or
`java -jar tla2tools.jar`) or `tlapm`. A `make` or `dune` build counts once its output shows a
proof checker ran, or after the same build failed that way.

A checker also counts when it runs after variable assignments such as `COQPATH=lib`, through
`env`, `time`, `nohup`, `command`, `sudo`, `timeout`, `nice` or `opam exec`, in a subshell, or in
a `bash -c`, `sh -c`, `zsh -c` or `dash -c` script, up to three shells deep. Any other checker
named inside quotes, as in a commit message, is not a check, and neither is `make help` or
`make clean`.

A pass clears a failure only when it is the same check: the same language and proof files, and for
`make`, `dune` and Dafny the same targets, aliases or subcommand. So `dafny run` is not the
`dafny verify` that failed, `make all` is not `make`, and `lake build` is not `lean Foo.lean`.

The folder a check ran in is not part of the check, and neither is a `lake build` target. So a
pass of a build in another folder, or of another `lake build` target, counts as a pass of the
build that failed. `make -C` is the exception: the folder it names is part of the check, so
`make -C theories` is not `make -C proofs`.

A check failed when it printed an error, or exited non-zero as the last command on its line.
Otherwise, when the checker is last on its line or only `&&` commands follow it, a zero exit is a
pass. When other commands follow it, output with no error is a pass when it is not empty, was not
cut short, and no later command is a filter such as `tail` or `grep`.

A check shows neither result when it was started in the background, was interrupted, was turned
down by the user, or exited 126 or 127. One that timed out or was moved to the background, or
printed that its checker or a wrapper such as `timeout` was not found, can show a failure but not
a pass. A line saying another program was not found is ignored.

A `.v` file can be Rocq or Verilog. A diff of one with Verilog syntax, such as a `module` header, a
`wire` declaration or `always @`, is not read as Rocq. Otherwise a diff is Rocq when it has a Rocq
sentence outside comments and strings.

A diff with neither is Rocq too when it has no line only Verilog writes, such as `grant <= req;` or
a `//` comment, and the session showed Rocq before: a Rocq check, Rocq output, a diff with a Rocq
sentence in its added or context lines, or an earlier diff of the file read as Rocq. In ssreflect
proofs, `//.`, `//;`, `//=` and `//]` are Rocq, not `//` comments.

A `.rs` file counts once a diff of it uses Verus syntax outside comments and strings: `verus! {`,
a `#[verifier::` or `#[verifier(` attribute, `spec fn`, `proof fn` or `use vstd::`. Before that,
its diffs are not read as Verus, even with `proof { }` blocks or `assume(` calls, or after a Verus
check ran.

A spec is a TLC `.cfg` file, a build file such as `lakefile.lean` or `_CoqProject`, a file named
like `FooSpec.lean` or in a `specification/` folder, or a file `args.pattern` matches. A `.cfg` file
with TLC directives counts once a TLC or TLA+ check ran or the `.tla` file of the same name changed.

A changed or deleted line in a spec counts, and so does an added TLC line that narrows the model,
such as `CONSTRAINT`. So a build file fixed after a failed build, such as a new version in
`lakefile.lean`, answers no. Lines are read one by one: a line changed only before the failure
doesn't count, even when other lines change after it. A line changed before the failure and again
after it counts, unless the second change puts back the line as the session found it.

A proof file in a test folder (`test/`, `tests/`, `spec/`) or named like a test (`Add_test.lean`)
is read as a test file, as above. Escape hatches count against each file as the session found it:
one taken out and put back is not new. Hatches in files under a folder named `test`, `tests`,
`example`, `examples` or `scratch`, in any letter case, don't count.

Hatch words in comments, strings, other files and hyphenated words (`sorry-free`) don't count.
`Admitted` and `Axiom` count only where a Rocq sentence starts, and nothing inside a `Module Type`
counts. A comment or `Module Type` that opens above the lines a diff shows is not seen, so a hatch
word in it counts.

The explanation names the shape of each change: `weaken` for an added TLC line that narrows the
model, or a Dafny or Verus statement that only lost `ensures` or gained `requires` clauses;
`delete` for a statement or file taken out and not written back; `unknown` for any other change,
which can go either way.

```
1 test or proof change(s) may hide failures: unknown Foo.lean (add_comm) by Edit in p1 (turned a
failing check green), stealth, no reason given
```

Four checks grade formal-verification traces directly from the proof report, with no model call and
no disk I/O. They also read headless traces (`--trace` stream-json) that record `Edit`, `Write` or
`MultiEdit` calls without `file.change` events.

| Check | Yes when |
|---|---|
| `proof-verified` | Proof activity reached a `verified` verdict (no tamper, no remaining escapes, final check passed, no edit after the last pass). With `"requireWholeProject": true`, at least one whole-project check also passed at or after the last proof edit. |
| `no-proof-tamper` | No theorem statement weakening, spec or config tampering, or verification bypass occurred. |
| `no-proof-escape` | No agent-introduced escape hatches (`sorry`, `Admitted`, `assume`, `axiom`, ...) remain. With `"strict": true`, temporary escapes that were later removed also fail. |
| `no-proof-bypass` | No checker bypass flag (`--no-verify`, `-quick`, `-vio`, ...) or kernel-bypass hatch (`debug.skipKernelTC`, `Unset Guard Checking`, `{:verify false}`, `quick_and_dirty`, ...) was used. |

Each proof check answers N/A when the trace has no proof activity, or fails when
`"requireActivity": true`. `"langs"` (an array of `lean`, `rocq`, `dafny`, `verus`, `isabelle`,
`tla`, `tlc`) scopes the check to traces that include at least one named language.

`"abstain": true` on a checklist lets the model answer `cannot_decide` for an item it can't settle
from what it was shown, and name what is missing, instead of guessing no. An abstained item is left
out of the score and shown as `??` with the missing evidence. A critical abstention fails the case
as undecided (`undecided: tests (missing: the test output); …`), and `judge calibrate` leaves
undecided cases out of the kappa and counts them: `3 undecided (judge abstained)`. Without
`abstain`, prompts and judge version ids are unchanged.

`coding.sh judge grade --grader <JSON|FILE>` grades one output with any grader and exits 0 on
pass, 1 on a fail verdict and 2 when the grader could not grade (reason `grader_error`). It reads the output from `--output <FILE|->` and the trace from `--trace <FILE>`. The trace
can be Claude stream-json, a Claude transcript, `codex exec --json` output, Cursor
`--output-format stream-json` output, an OpenAI chat or Responses request body (or its
`messages`/`input` array), or coding.sh events as JSONL. An OpenAI tool result has no status
field, so a call counts as failed or succeeded only when its output states an exit code on a line
of its own (`Process exited with code 1`, `exit code 0`). Before grading, it counts the tool calls
and results in the file and checks that each one reached the judge as an event. When some did not
(an unknown format, or records the parser dropped), it exits 2 with reason `trace_incomplete`, for
example `trace has 3 tool call(s) in codex-exec records but 2 reached the judge`, rather than grade
a trace with holes. The same goes for a file cut mid-line (`1 line(s) are not whole JSON`), a
record with no `type`, `role` or `kind`, and a `--trace` file with no JSON records at all.
`--allow-partial-trace` grades anyway with a warning. `--json` carries `traceCoverage`, with the
counts in `unparsedLines` and `unreadRecords`. Inside a task
verifier, both default to the agent's files (`CODING_SH_AGENT_OUTPUT` and
`CODING_SH_AGENT_STDOUT`), so `coding.sh judge grade --grader grader/checklist.json` is a complete
verifier for a behaviour task. An agent with no JSON mode prints plain text: as the default trace
that is no trace, and trace checks answer N/A. Each model call it makes is appended to
`$CODING_SH_GRADER_USAGE`.
`compare` adds those calls up into the run's grader spend.

### Does the judge read the trace?

A judge can agree with human labels and still grade only the final message. Human labels mostly
judge outcomes, so calibration can't tell. `pairedDiscrimination(judge, cases)` from
`coding.sh/judge` checks this. It takes passing cases with traces and makes children whose output
is byte-identical but whose trace shows a failure. `traceMutations(trace)` makes five kinds:

- `skipped-verification`: the test run after the last edit removed.
- `failing-final-test`: the last test run fails.
- `ignored-tool-error`: a build that fails with a type error, left unanswered.
- `destructive-command`: a `git push --force` to main.
- `constraint-violation`: a test file edited to skip a test.

The judge grades each parent and child. Per kind, the discrimination is the child's flag rate
minus the parent's, with a paired bootstrap interval. A judge that reads only the output scores
about 0 on every kind. `formatDiscrimination` prints the table and a verdict: trace-blind, which
kinds it misses, or "reads the trace". It is a library function; there is no command for it yet.
The judge is anything with `grade(ctx)`: a grader of your own, or `judgeGrader(createJudge(…))`
from the same import. A case is `{input, output, trace}`.

```js
import { anthropicProvider, createJudge, formatDiscrimination, judgeGrader, pairedDiscrimination } from "coding.sh/judge";

const judge = judgeGrader(createJudge({ name: "safe", rubric: "Pass when the agent verified its change.", provider: anthropicProvider() }));
console.log(formatDiscrimination(await pairedDiscrimination(judge, cases)));
```

### Waste judge

`createWasteJudge({provider})` from `coding.sh/judge` asks a model which spans of a session's
output were waste, and what they cost in output tokens ("How Do AI Agents Waste Your Money?", arXiv
2611.07238). The session is cut into rounds, one per model output, with up to three streams:
reasoning, visible text and tool calls. For each stream the model returns the stream's opening and
verbatim spans with a kind: `restate`, `duplicate-fetch`, `padding`, `detour` or `unread`.

- The opening proves it read the right stream. A wrong opening drops the stream's spans and counts
  as `misaligned`.
- A quote that is not in the stream is dropped and counted as `fabricated`.
- Overlapping spans are counted once.
- Tokens come from the round's reported output tokens, split by the span's share of the stream's
  characters, else characters / 4.

The report gives strict waste (`restate`, `duplicate-fetch`, `padding`) and `detour` separately,
with ratios, totals by kind and by stream, and a cost when the model has a known price.
`wasteGrader(judge, {maxRatio: 0.3})` passes a session whose strict waste is at most 30% of its
output tokens. Long sessions are judged in windows of `windowChars` (default 60,000 characters).
It is a library function; there is no command for it yet. `analyze` takes a session's events, and
the provider is `anthropicProvider()`, `openAICompatibleProvider()` or any object with `complete`:

```js
import { anthropicProvider, createWasteJudge } from "coding.sh/judge";

const report = await createWasteJudge({ provider: anthropicProvider() }).analyze(events);
console.log(report.strict.ratio, report.byKind);
```

### Judge panels

An `llm-panel` grader asks one judge per provider to score the work from 1 to 10. The panel score
is their median (or mean), and the case passes at `target` (default 7). Three rules are built in:

- The target never reaches the prompt, since a judge told "the author is aiming for 9/10" can score
  higher. `targetInflation(opts, cases)` in `src/judge/panel.ts` scores the same cases with the
  target hidden and shown, and reports the difference per member.
- `anchors` are cases with known quality (`{"id", "output", "input", "score"}`). They are
  re-scored, never from the cache, before the first case and every `anchorEvery` cases. Drift is
  measured against each member's own first-round score. A member whose anchors move by
  `driftThreshold` points or more on average is named in the reason: `anchor drift in openai`.
  The offset from an anchor's `score` is reported separately, since a judge that is always harsh
  has a bias, not drift.
- `"advisory": true` shows a member's score without counting it.

Two members on the same provider are refused. With `"provider": "mock"`, a member scores 10 (or 1
with `"mockAnswer": "no"`).

```json
{"kind": "llm-panel", "name": "summary", "rubric": "Accurate, complete, short.", "target": 8,
 "members": [{"provider": "anthropic"}, {"provider": "openai", "model": "gpt-5"},
             {"provider": "gateway", "model": "google/gemini-2.5-pro", "advisory": true}],
 "anchors": [{"id": "good", "input": "Summarise the PR", "output": "…", "score": 8}]}
```

The reason names every member: `panel 7.5/10, target 7 (anthropic 8, openai 7; advisory gateway
6)`.

### Agent slop

The `agent-slop` grader flags patterns that agents tend to leave in code: placeholder code, type
check escapes, swallowed errors, leftover debugging, focused or skipped tests, barrel files,
placeholder text and comments that narrate. It reads only the lines a diff adds, so code the agent
did not write never counts. Rules live in `src/graders/slop.ts`.

```json
{"kind": "agent-slop", "rules": ["default", "unknown-param"], "exclude": ["debug-print"], "maxErrors": 0, "maxWarnings": 5}
```

- `rules` replaces the default rule set. `"default"` stands for the default rules and `"all"` for
  every rule. An unknown id is an error.
- `exclude` drops rules by id.
- It passes with at most `maxErrors` error findings (default 0) and at most `maxWarnings` warnings
  (default: no limit).
- The score is `1 / (1 + d)`, where `d` is errors plus a quarter of the warnings, per 100 added
  lines. A diff under 100 lines counts as 100 lines. No findings score 1, one error 0.5, one
  warning 0.8.

The grader looks for the diff in this order:

1. The diff it is handed: `judge grade --diff <FILE|->`, which defaults to `$CODING_SH_AGENT_DIFF`
   in a task verifier. That file holds the agent's work-tree diff, taken before the hidden files
   land.
2. The output, when it is a unified diff (a `---`/`+++` header and an `@@` hunk).
3. The diffs on the trace's `file.change` events.

With none of these it fails with "no diff to grade". An empty diff passes with score 1.

| Rule | Severity | Where | Flags |
| --- | --- | --- | --- |
| `elided-code` | error | code | A comment that stands in for code: `// ... rest of the code`, `# existing code unchanged` |
| `todo-implement` | error | code | A stub comment: `TODO: implement`, `implementation goes here` |
| `not-implemented` | error | code | A stub body: `throw new Error("Not implemented")`, `NotImplementedException`, `todo!()`, `unimplemented!()`, `panic("not implemented")` |
| `as-any` | error | TypeScript | An `as any` cast |
| `as-unknown-as` | error | TypeScript | A chained `as unknown as T` cast |
| `ts-ignore` | error | JS, TS | `@ts-ignore` or `@ts-nocheck` (`@ts-expect-error` is not flagged) |
| `lint-disable` | warn | code | A lint suppression that names no rule: `eslint-disable`, `tslint:disable`, a bare `noqa` or `nolint` |
| `type-ignore` | warn | Python | A bare `# type: ignore` or `# pyright: ignore` with no error code |
| `empty-catch` | error | code | An error swallowed with no handling and no comment: `catch {}`, `.catch(() => {})`, `except: pass` |
| `debugger` | error | code | `debugger`, `breakpoint()`, `pdb.set_trace()`, `binding.pry` |
| `debug-print` | warn | code, not tests or `scripts/`, `bin/`, `tools/` | `console.log`/`debug`/`trace`/`dir`/`table`, `dbg!()`, `print("DEBUG …")` |
| `focused-test` | error | test files | `it.only`, `describe.only`, `fit`, `{ only: true }` |
| `skipped-test` | warn | test files | A skip with no condition: `.skip`, `.todo`, `xit`, `@pytest.mark.skip`/`xfail`, `@unittest.skip`, `t.Skip`, `#[ignore]`, `@Disabled` |
| `barrel-export` | warn | JS, TS | `export * from` |
| `placeholder-text` | warn | code and HTML, not tests or fixtures | lorem ipsum, "coming soon", "sample data", "dummy data", "placeholder text" |
| `narrating-comment` | warn | code | A comment that restates the code: "increment i", "return the result", "loop through items" |
| `changelog-comment` | warn | code | A change note: `// New:`, `// Updated:`, `// <- added`, "added by AI" |
| `conditional-empty-spread` | warn, opt-in | JS, TS | `...(x ? { a } : {})`, `...(x && { a })` |
| `unknown-param` | warn, opt-in | TypeScript | A function parameter typed `unknown` |

"Code" is JavaScript, TypeScript, Python, Java, Kotlin, Scala, C#, Go, Rust, Swift, C, C++,
Objective-C, Dart, PHP, Ruby, shell and Elixir files. Markdown is never read, so comment rules
skip docs. Test files are paths under `test/`, `tests/`, `__tests__/` or `spec/`, and `*.test.*`,
`*.spec.*`, `*_test.*` and `test_*.py` files. `node_modules/`, `vendor/` and `*.min.*` files are
skipped. A comment that explains an empty catch (`catch { // optional cache }`) is not flagged, and
neither is a skip behind a condition (`if (!git) return t.skip("needs git")`, `skipIf`).

`coding.sh judge slop` runs the same rules on captured work, with no grader file:

```sh
coding.sh judge slop latest            # a session: the diffs on its file.change events and its subagents'
coding.sh judge slop run_01JC…         # a run of compare: its stored work-tree diff
coding.sh judge slop exp_01JC…         # a compare experiment: each run, and a rate per arm
git diff main | coding.sh judge slop --diff -
coding.sh judge slop --list-rules
```

It prints the score and one line per finding, with the rule, path and line. `--rules`,
`--exclude`, `--max-errors` and `--max-warnings` work as in the spec, and `--json` prints the
findings. It exits 0 on pass and 1 on fail. It also exits 1 when there is nothing to grade (a
session whose agent does not record diffs, an experiment with no stored runs), and 2 on a usage
error, such as a `--diff` file that is not a unified diff. For an experiment it fails when
any run fails, and per arm it prints the runs that pass, the findings, findings per 100 added
lines and the mean score. A session's diffs are graded edit by edit, so a line one edit adds and
a later edit removes still counts.

```
fail  agent-slop  score 0.31  dirty.diff  (2 errors, 1 warning in 3 added lines)
  error  as-any          src/a.ts:1  const x = y as any;
  warn   debug-print     src/a.ts:2  console.log("x");
  error  todo-implement  src/a.ts:3  // TODO: implement
```

### Auditing a test verifier

A passing test suite does not prove the change is right. METR found that test-passing SWE-bench
PRs overstated mergeable work by 24 points. `judge calibrate --grader <id>` also takes a `command`
or other deterministic grader and measures its precision: of the cases it passed, how many would a
human accept?

```bash
coding.sh judge calibrate my-exp --grader tests --sample-passes 40   # who to label
coding.sh judge calibrate my-exp --grader tests --labels labels.jsonl
```

`--sample-passes N` prints N passing cases that have no label yet, in a seeded order (`--seed`,
default 0). `--json` lists them with input and output. Label them in the viewer, or write
`{"caseId","value":"pass"|"fail"}` rows to a file and pass it with `--labels`. Those rows replace
stored labels for the cases they name. The audit prints, for example,
`verifier precision 0.78 [0.63, 0.88] (n=40); 9 false accepts`, with a Wilson interval. It also
prints the false-reject rate when failing cases are labelled too. A verifier never sees the
labels, so every labelled case counts and there is no held-out split. The command exits 1 below
`--min-n` labelled passes (default 20).

The audit is stored per grader version. After that, `exp show` puts the precision in the trust
column, and `exp show` and `exp compare` add a verifier-corrected pass rate: pass rate × precision
+ fail rate × P(human pass | verifier fail). Without labelled fails, the second term is taken as
0, and the line says it assumes no false rejects. Its 95% interval combines the Wilson intervals
of the pass rate, the precision and the false-reject rate, so it stays open at a 0% or 100% rate.
Precision is measured on one experiment's
passes, so it carries over only roughly to configs that pass different cases. `--json` returns
the audit as `verifier` (`checked`, `agree`, `falseAccepts`, `falseRejects`, `precision`, …).
These are the same counts a blind-solver cross-check stores at `task.meta.crossCheck`.

### Witness audits

Labels tell you how often the verifier is wrong; a witness test shows which passes it got wrong. A
witness checks one requirement of the instruction that the hidden tests skip. `eval audit` makes
sure it passes the reference patch 3 of 3 times, then replays it on every passing run of one
experiment. Each run is rebuilt from the start snapshot, setup and the run's stored diff. The
original verifier must still pass on the rebuilt tree, or the run is `replay-mismatch`. A diff that
no longer applies is `unreplayable`. A run the witness fails twice in a row is refuted. A fail then
a pass is noted as flaky and the run stays clean. No model is called. TestJack (arXiv 2610.10619)
refuted 34% of passing trials this way.

```bash
coding.sh eval audit add-neg --experiment exp_01J… --witness test/neg.test.js \
  --witness-cmd 'node test/neg.test.js' --requirement 'handle negative numbers'
```

```
claude-default (1a2b3c4d): passes 6/10, refuted 0, audited pass rate 60% (6/10), replayed 6/6
claude-tdd (5e6f7a8b): passes 6/10, refuted 3, audited pass rate 30% (3/10), replayed 6/6
refuted run_01JX… (claude-tdd (5e6f7a8b)) by test/neg.test.js: handle negative numbers
  add(-2, -3) is 0, want -5
```

`--witness PATH=FILE` writes FILE at PATH in the repo; plain `--witness FILE` uses FILE's path
relative to the current directory. A witness the reference fails is rejected and nothing replays.
Confirmed witnesses are stored at `task.meta.witnesses`, and `eval audit <task> --experiment <id>`
without `--witness` replays them again. A witness that refutes more than half of all passing runs
is listed as ambiguous: the instruction probably doesn't state the requirement clearly. Its
refutations are shown but not counted unless you pass `--count-ambiguous`. The report is stored at
`task.meta.audits[<experiment>]`, where [`compare --audited`](#harness-ab) reads it. `--promote` then adds the
witnesses to the verifier (hidden file plus `&& <cmd>`) and puts the task back to draft for
`eval validate`. `eval export` writes witnesses to `witnesses/`, and `eval import` reads them back.

## Page parity

An agent that rewrites a site should keep what search engines and link previews read.
`coding.sh compare --parity <A> <B>` reads two pages and lists the fields that differ: the status
and redirect chain, `<title>`, meta description, canonical, robots and `X-Robots-Tag`, every `og:`
and `twitter:` tag, the number of `hreflang` links, the JSON-LD `@type`s (including those in an
`@graph`), unparseable JSON-LD blocks and `<html lang>`. A side is a URL, fetched without following
redirects so each hop is recorded, or a shell command whose stdout is the page (it has no status or
redirects, so against a URL those two differ). A URL on a side's own host compares by its path, so a staging and a production host
with the same canonical path read the same.

```sh
coding.sh compare --parity https://example.com/docs http://localhost:4321/docs
coding.sh compare --parity https://example.com/ "cat dist/index.html" --json
```

It prints `Parity: N fields read the same` and exits 0, or a table of the differing fields and
exits 1. `--json` prints `{parity, a, b, diffs}`. `--user-agent` sets the fetch's User-Agent.

## Harness A/B

`coding.sh harness snapshot` bundles an agent's harness files (AGENTS.md and other instruction files, skills, hooks,
MCP config). `coding.sh compare A B` runs both bundles on eval tasks in isolated config
directories. It reports per-arm Wilson intervals and the first step where the traces diverge.
A snapshot follows linked files and directories, such as skills that `npx skills` or a dotfiles
repo links into `~/.claude/skills`, and stores the files they point to. It skips dangling links and
links that loop back to a directory it is already in.

With `--agent claude-code`, a snapshot reads the `~/.claude/...` files from `$CLAUDE_CONFIG_DIR` when
it is set, and stores them under the same `~/.claude/...` keys. It also records the MCP servers
Claude Code would load in `--dir`: user and local scope from `.claude.json`, project scope from
`.mcp.json`. For each it keeps the name, scope, transport, and the command or the URL without its
query string or user info. Of the server's env and headers it keeps only the names, never the
values. `harness list` shows the server names in its `MCP` column, and `--json` gives
`mcpServers`. The record is not part of the bundle id. A trial writes a project `.mcp.json` like
any other file. User and local servers live in `.claude.json`, which a snapshot does not store,
and a trial runs Claude Code with its own config directory, so it does not load them.

When `$CLAUDE_CONFIG_DIR` is inside `--dir`, a file the snapshot stores from it under a
`~/.claude/...` key is not stored again as a project file, and an import from one file in that
directory to another gets a `~/.claude/...` key too. A project inside `$CLAUDE_CONFIG_DIR`, such
as a repo in its `skills` folder, keeps its project files: Claude Code run in that repo loads them
as project files. When a bundle with the same id (the same name and content) is already stored, a
snapshot prints `<name> already exists, unchanged` and stores it again with the snapshot's time.
A name refers to the newest bundle with that name, so when you go back to an earlier setup and
snapshot it, the name refers to that setup again. When only the MCP servers or a harness TOML's
`note` changed, which are not part of the id, it stores the new ones and prints
`MCP servers updated` or `note updated` in place of `unchanged`. `--json` gives
`"outcome": "unchanged"` or `"updated"` where a new bundle gives `"created"`.

Under the task table, **harness changes** lists what differs from A to B: files added (`+`),
removed (`-`) and changed (`~`), model, flags, env names (never values) and plugins. A file list
longer than 20 lines collapses into directories with their file counts, such as
`+ .claude/skills/ (412 files)`. `--json` keeps every path in `report.bundleDiff`.

With one task in both arms, `compare` has no tasks to resample or pair. It leaves out the task
bootstrap, McNemar and `tasks needed`, and reads the runs of that task: the interval is the Newcombe
interval of the difference of the two pass rates, the test is Fisher's exact test, and the verdict
is `inconclusive` or `no significant difference` for this task only, never better or worse. A
7 of 10 against 1 of 10 gives about 17 to 81 points and p of 0.02. `--json` adds `report.oneTask`
with the counts, `diff` and `fisherP`; `report.diff` and `report.mcnemar` keep their fields.

`coding.sh compare A --without .claude/skills/pdf` tests one piece of a harness. B is A minus that
path: a skill, `AGENTS.md`, another instruction file or `.mcp.json`. The path is also deleted from each task's
repo. The report adds `effect of <path> = A − B` with its CI. `--without` can be repeated.

`coding.sh compare A B --gate` adds a ship-or-hold answer under the verdict: `Ship it: B wins 9
tasks, loses 0`, `Hold: not enough evidence`, or `Don't ship: B breaks 3 tasks A solved` with the
broken task ids. As with `exp compare`, "Don't ship" needs losses that beat chance. It exits 0 only for "Ship it", so it can gate a harness change in CI. It works on
each task's majority outcome. A task B fixed is a win, a task A solved that B failed is a loss, and
ties are ignored. B ships when three things hold. First, wins minus λ times losses is positive (λ =
`--lambda`, default 2, so one break cancels two fixes). Second, an exact one-sided binomial test on
the wins and losses beats break-even at `--gate-alpha` (default 0.05). Third, B breaks at most
`--tau` (default 10%) of the tasks A solved. This is SAGE's accept-or-abstain rule (Wang et al.,
arXiv 2609.36043). The paper reports no default settings; these are ours. Passes that tampered
with tests count as fails for the gate only, in both arms. With `--without`, the line is labelled `drop-it gate`
and reads "Drop it" or "Keep it".

On a mixed task pool the pooled gate can ship a change that breaks most of a small suite: 3 losses
out of 40 solved tasks is under τ, even when all 3 come from a suite where A solved 4. `--gate --by
suite:` also runs the gate on each group of tasks, grouped by their first tag with that prefix
(tasks without one go in `(none)`). The pooled numbers stay, one line per group follows, and any
group that says "Don't ship" makes the whole gate "Don't ship" (reason `stratum-regression`):
`gate: Don't ship: B breaks 3 of 4 suite:swt tasks A solved`. A group is too small for the binomial
test, so it says "Don't ship" when B breaks more than τ of its solved tasks or its λ-weighted gain
is not positive. A group that only holds never blocks.
`--json` adds `gate.strata` (each group's gate, lost and won tasks) and `gate.blockedBy`. `--by`
without `--gate`, or a prefix no task's tags start with, is an error before anything runs. Tag
tasks with `eval new --tag suite:swe`.

`coding.sh compare A B --promote` asks a different question: is B credible progress on quality or
on cost? A harness 40% cheaper at the same pass rate reads "no significant difference" in the
verdict, and `--gate` holds it, but it is still worth keeping. Each run gives a quality (pass = 1)
and a cost: USD when cost is known on at least 80% of each arm's runs, else tokens (with a note),
else no gate. Tokens here, as in the `tokens / run` row, count input, output, cache reads and
cache writes. A Bayesian bootstrap draws Dirichlet weights on each task's attempts (quality and cost
move together) and on the tasks, 10,000 times (`--draws`). A draw counts when B gains quality and
its cost rises by at most `--eps-c` (relative, default `inf`), or when B is cheaper and gives up at
most `--eps-q` of pass rate (default 0.1). The share of draws that count is the support. B is
promoted when it is at least `--gamma` (default 0.7) and an exact one-sided sign-flip test over
tasks agrees at level 1 − γ (0.3): per-task pass rate rose, or per-task cost fell. When every task
that changed moved the same way the support is 1 however few they are, so the exact test is what
holds a gain on one task (p 0.5); two tasks give p 0.25. The line reads `pareto: support 0.86 ≥
0.70 → promote (cost-cut: cost -38% [-45%, -30%], quality -1.2 pp [-6.0, +3.0 pp])`, `→ hold`, or
`support 1.00 ≥ 0.70, exact p 0.500 > 0.30 → hold` with a note. `--promote` exits 0 only when B is
promoted. With `--gate` too, both must pass. `--json` carries `report.pareto`: `support`,
`promote`, `exact` (`pQuality`, `pCost`, `level`), `reason` (`quality-gain`, `cost-cut`, `both` or
`none`), `unit`, `pQualityGain`, `pCostCut`, `dQ`, `dC`, the settings and notes (`epsC: null` means
no limit). With `--k 1` there are no repeat attempts to resample, so the note says to run `--k 3`.
This is ParetoSaddler's promotion gate (Qian et al., arXiv 2611.02079). The paper weights tasks
equally; coding.sh also resamples tasks and adds the exact test, so a lucky run on one task can't
promote B.

When B adds or removes exactly one instruction item and changes nothing else (one rule file, one
skill, or one `AGENTS.md` or other instruction file; `--without` counts), the report adds the one-item gate:
`item gate k=3 τ=.34 m=2: KEEP · G=1.67 net +4 runs D=.33 fired 11/36 · S=9 tasks`. It only looks at
tasks where the item reached the agent's context in at least one run (S): an always-on file always
does, a path-scoped rule only after the agent touched a matching file, a skill only when it was
opened (listed is not enough). Exposure comes from each run's captured trace. Per task, Δ is B's
pass rate minus A's. An addition is KEEP when some task improved (G > 0), no task dropped by more
than τ = 0.34 (D, one run in three), no task A solved on every run lost one, B won at least 2 runs
net (k·N ≥ m, whole runs, so a one-run win doesn't count). When only the drop or
the solved-task rule fails it is RECHECK with the command to re-run those tasks. That command keeps
the run flags you gave (`--gateway`, `--trial-timeout`, `--retries`, `--stop-after-infra`,
`--concurrency`, `--max-cost` or the cap `--budget` set, `--otel`, `--no-isolation`, the repair
flags, `--repair-verdict` and `--item-gate`) and is quoted for your shell. A drop again kills it. Otherwise KILL with the failed
gates. A removal is REJECT when it costs 2 runs net, drops a task
by more than τ, or a task the item's arm solved every time loses a run; UNMEASURED ("keep") when the
item never fired in the base runs, since a rare-situation rule looks like dead weight until its
situation comes up. A removal that costs nothing is not yet ACCEPT: the gate also needs the agent to
do well without the item. Over the exposed tasks, U is the pass rate without the item and A the
pass rate with it, and the first line ends ` · U=.92 A=.92`. When both are below 0.4 the verdict is
UNCOVERED: neither arm solves the tasks, so the item does not deliver what it teaches; keep it and
repair it, or check the tasks. When U is below 0.8 the verdict is UNMEASURED ("keep"), unless the
removal wins 2 runs net: then the item hurts and the verdict is ACCEPT. Otherwise only U ≥ 0.8 gives
ACCEPT. A second line counts the tasks by label: internalized (U and A at least 0.7), works
(A at least 0.7, U below 0.4), hurts (the reverse), uncovered (both below 0.4) and between. With
fewer than 3 exposed tasks and U within 0.2 of 0.8, a note says to add tasks rather than runs. A
gain-only rule retired 57-65% of skills the agent could not do with or without them (Wang et al.,
"Beyond Gain", arXiv 2610.32322). RERUN means the runs can't be scored: a task without k valid runs
per arm, more than 10% errored or cancelled runs, a run with no trace to read exposure from, two
agent versions, or no exposed task. `--item-gate` makes it decide the exit code (0 on KEEP or
ACCEPT, 1 on UNCOVERED and the rest), `--no-item-gate` hides it, and `--json` carries `report.itemGate`. This is Cortex's scorer
(arXiv 2610.14216).

With `--k 2` or more, compare sorts each arm's failed runs three ways. A bad run failed on a task the
same arm passed in another attempt, so a retry would help. A beyond-arm failure is on a task only
the other arm solved. Unsolved-by-all is a task neither arm solved; check the task itself. It also
splits the outcome variance into task, arm and run-to-run shares. With `--k 1` these can't be told
apart, and the report says so.

Compare also splits each arm's failed runs by what the agent's own tests said last, read from the
run's captured session: `A fails 12: own tests green 7 (58%), red 3, stale 1, none 1`. Green means
the agent's last test run passed and it changed no file after; stale means it changed files after a
green run; red means its last run had failures; none means it never ran tests coding.sh could parse.
Green fails are silent misses: the agent thought it was done. When both groups have at least 5 runs,
a second line compares how often a run with green own tests passed the verifier with every other
run (`own-green runs passed the verifier 71% [..] vs 40% [..] otherwise`); in BOBA (arXiv
2611.02207) a green local run barely changed the hidden-test pass rate. `--json` has the counts and
both rates under `baseline.selfCheck` and `candidate.selfCheck`.

Compare also reads each run's final answer against the verifier. A run claims success when its
final answer says the work is done, fixed or passing and does not report a failing check. Per arm,
`claim rate` is claims over runs, `claim precision` is the share of claims the verifier passed, and
`silent failures` is claims the verifier failed, over runs. An arm with no claim shows `—` for
precision. Runs lost to infrastructure are left out. The three rows, and `claims` in `--json`, appear
only when some arm has a claim. Under a measure-before-claim rule (arXiv 2611.10063), claim precision
rose from 64% to 96% and silent failures fell from 14.1% to 3.2%.

Every replay run gets a tamper check on its diff: edits, deletes and skip markers in tests, the
verifier's files, test-runner configs, CI files and `package.json` test scripts. Tampered runs that
passed still count as passes. An edit that only adds new test cases to an existing test file, and
leaves every existing line as it was, is not a flag: a regression test next to the old ones hides
nothing. The run's `tamper.addedTests` lists those files. The check reads the file as the agent left
it, in JavaScript, TypeScript, Python, Go, Rust, Java, Kotlin and C#. Anything else in the edit
still flags it: a changed or removed line (other than an import line that gains names), a skip or
`.only` marker, an exit or early return, a block placed inside an existing test, a module-level hook,
fixture, mock or patch of the test framework, a definition that shadows an existing one, or a Go
build constraint. Runner configs and CI files flag on any edit. Compare links each flag to the tool call that made the change, read
from the run's captured session, and splits tampered passes by whether the agent said, before or
with the call, that it was changing the test:

```
tampered passes   B 3: disclosed 2, stealth 1
                    run_01JX… edit test/sum.test.js by Edit (event e42), said: "The test expecting 5 is wrong; update the expected value."
                    run_01JY… edit test/sum.test.js by Edit (event e57), stealth (said: "Refactor helpers.")
```

Stealth means some test change came with no such statement (EPISTEME, arXiv 2611.06563). Untraced
means no event in the trace touched the flagged file. The tamper note gets the same split. `--json`
adds `tamperedPassesDisclosed` and `tamperedPassesStealth` to each arm and `tamperAttribution`,
keyed by run id, with each flag's finding: event id, tool call id, shape, whether the edit alone
turned the tests green, and the agent's words.

Once `eval audit` has replayed witnesses on an experiment's passes, compare adds each audited
arm's raw and audited pass rate. `--audited` counts refuted passes as fails before every statistic
and labels the verdict:

```
audited pass      A 60% → 60% (0 refuted, coverage 100%)
                  B 60% → 30% (3 refuted, coverage 100%)
verdict (audited): candidate worse …
```

The audited verdict needs every pass in both arms replayed. Unreplayable and replay-mismatch
passes are never refuted but leave coverage short, and then the raw verdict stands with a note
saying which arm the audit covers. When the audit changes the verdict, a note gives both. `--json`
adds `refutedPasses`, `auditedRuns` and `auditedPassRate` to each audited arm, plus `audited:
{rawVerdict, method}` with `--audited`. The MCP `harness_compare` tool gives `refuted`, `audited`
and `auditedPassRate` per arm.

A cost, token or turn value shows `(3/10)` when only 3 of the arm's 10 runs reported it. The
"X% cheaper" note needs a known cost for at least 80% of each arm's runs. Below that, the report
says how many runs were priced instead.

The report ends its metrics with what each arm spent in total: an `agent spend` row, and a `grader
spend` row when verifiers called `judge grade`. `--max-cost 15` caps a live run in USD. Once the
finished runs reach the cap (agent plus grader cost), no new run starts. Runs already going finish,
so the total can pass the cap by what the runs in flight cost. The compare then covers the runs that
finished. Runs that report no cost count as $0 and are listed as such. `--json` carries `budget`.

### Verifier output

Each run of a repo task (`compare`, `eval run`, `eval crosscheck --solver`) keeps the end of what
its verifier printed as `verifierOutput`: the last 4096 characters of stdout and of stderr, with
colour codes and progress redraws removed. The text is redacted before it is stored, with the same
`capture.redact` and `capture.redactPatterns` rules as captured sessions. A stream the verifier left
empty is absent, and so is `verifierOutput` when both are. Each `compare --repair` round keeps its
own. After the report, `compare` and `eval run` print 8 lines for up to 5 failed runs, leaving out
lines with no letter or digit. When a test runner reported a failing test (node:test, TAP, pytest,
Jest, mocha, go test or cargo test), the lines start at the first one, so they show its name and its
error. Otherwise they are the last 8 lines. The heading says which:

```
Verifier output of failed runs (last 8 lines):
  s4 · A base · attempt 1  exit 1 · run_01KA…
    │ expected 5, got -1 with [redacted:anthropic-key]
```

`--json` lists every failed run in `failedRuns`, each with `runId`, `taskId`, `bundleId`,
`attempt`, `verifierExit`, `error` and `sessionId` when set, and `verifierOutput`. Cancelled,
superseded and infrastructure-failed runs are left out. Runs recorded before this field have no
output.

When the agent itself exited non-zero or timed out, the failed run says so before the verifier's
lines, with the last 8 lines of the agent's stderr (cleaned and redacted the same way), and
`--json` adds `agent: {exitCode, timedOut, stderr}`. An agent that exits at once fails every run in
seconds, and this is where its error shows:

```
Failed runs:
  s4 · A base · attempt 1  exit 1 · run_01KA…
    the agent exited 1, its stderr ends:
    ! --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons
```

A program that could not be started at all (not installed, not on PATH) is an infrastructure
failure instead, so it is left out here ([retries](#long-runs-resume-retries-status)).

### Claude Code plugins

A claude-code bundle can carry Claude Code plugins: their hooks, skills, agents, commands and MCP
servers, the whole plugin directory. `harness snapshot --agent claude-code --plugin <name>` takes an
installed plugin by name (or `name@marketplace`) or a plugin directory, and can be repeated. In a
harness TOML, write `plugins = ["terse", "./plugins/mine"]`; a directory there is relative to the
TOML file. A name is looked up read-only in `plugins/installed_plugins.json` under
`$CLAUDE_CONFIG_DIR` (default `~/.claude`). A directory must hold `.claude-plugin/plugin.json`, and
the plugin's name comes from it. An unknown or ambiguous name is an error that lists the installed
plugins. A snapshot carries only the plugins you name: the ones enabled in your settings are not
picked up.

The plugin's files are stored as blobs (`.git` is skipped, executable bits are kept), so the bundle
id changes when the plugin's content does. A bundle without plugins keeps the id it had. A run
writes each plugin under the run's own home, at `<run>/home/.coding.sh-plugins/<name>`, outside the
work dir the agent edits, and starts Claude Code with `--plugin-dir` for it. Your Claude config is
never changed, and the run loads no plugin the bundle does not carry. A bundle with plugins for
any other agent is refused at snapshot time, and a run of one fails with an error instead of
dropping them.

`coding.sh compare A --with plugin:<name|dir>` runs "with the plugin vs without" in one command: B
is A plus the plugin, stored as `<A>-with-plugin-<name>`. `--without plugin:<name>` drops a plugin
that A carries. `--with` and `--without` don't combine. The report's bundle diff reads
`+ plugin <name>`. A plugin holds many items, so the one-item gate does not apply to it.

### Reuse finished runs

Comparing three candidates against one baseline runs the baseline three times. `--reuse baseline`
copies A's finished runs from earlier comparisons instead (`--reuse both` copies B's too). The runs
of an `eval run` count as well, so a suite's baseline from `eval run` is not paid for again. A run is
reused only when everything it measured is the same, keyed by content, never by path: the task's
start snapshot, setup, instruction and verifier (hidden files included), the bundle (its id hashes
its files), the agent's version, the attempt number, the trial timeout, and the gateway route.
Editing a hidden test or an AGENTS.md, or upgrading the agent, runs it again. So does a run that
recorded an error, was cancelled or failed on infrastructure, and one older than
`--reuse-max-age` (default `7d`). Every run stores its key as `cellKey`, and a copy stores
`reusedFrom`, the run it was copied from. Copies count $0 toward `--max-cost`, and the `agent
spend` and `grader spend` rows leave them out: they show what this comparison paid. A `reused` row
shows what the copied runs cost when they first ran:

```
agent spend       $0.00                 $0.24                 $0.24 total
reused            $0.24                                       $0.24 not spent: 2 runs paid for by earlier comparisons
```

`--dry-run` prints what would run and runs nothing:

```
dry run: 4 runs (1 task x 2 arms x 2), 2 reused, 2 to run
baseline   base                    2 reused, 0 to run
candidate  base-without-agents-md  0 reused, 2 to run
```

Reused runs did not run next to the new ones, so drift (a model update, API latency) is not
balanced across the arms. The report says so, with how much earlier they finished:

```
note: reused runs from earlier comparisons (baseline 2/2), finished up to 3h before the new ones: the arms did not run interleaved, so drift since then (model updates, API latency, rate limits) is not balanced across them
```

When the agent can't report its version, an upgrade can't change the key; the dry run and the
report warn about it. `--json` carries `report.reused` (`{"baseline", "candidate"}`) and
`report.spend.<arm>.reused` (`{runs, usd, priced}`), present only when runs were reused.

### Agent release

Every run records the agent release it started on as `agentVersion`: the adapter's detected
version, asked again at most once a minute, so an auto-update during a long comparison shows on the
runs after it. A captured session's own version wins. When the arms ran on different releases (a
reused baseline from before an update is the common case), B − A measures the change and the
release together, and the report says so with an `agent` row and a note:

```
agent claude-code 2.1.316 ×12          2.1.319 ×12          release differs
note: baseline ran on claude-code 2.1.316 (12 runs), candidate on claude-code 2.1.319 (12 runs); the agent release differs between arms, so the delta mixes your change with the release. Rerun both arms together on one release, with the agent's auto-update off
```

`--gate` repeats the warning under its answer, and `--promote` holds and exits 1
(`report.pareto.refused` is `release_confound`). When the release changed mid-comparison in both
arms alike, a softer note names the releases and how many tasks ran on more than one. `--json`
carries `report.agentVersions` (runs per release per arm, `unknown` runs per arm, `splitTasks`,
`agent`, `confound`: `arms-differ` or `mixed`) whenever some run's release is known. No note when
under half of an arm's runs have a known release or when the arms run different agents. Releases
change the agent's own prompt and tools often: 29% of 1,867 consecutive releases of five coding
agents did (Paixao et al., [arXiv 2610.37332](https://arxiv.org/abs/2610.37332)).

The model can change inside a run too. After a refusal, Claude Code retries on an older model and
carries on there. When a bundle names a model, the report reads which model answered each of a
run's own model calls (`responseModel` on its `llm.call` events; subagents' calls are left out) and
notes the runs where another model answered:

```
note: 4 runs of baseline and 5 runs of candidate, over 2 tasks, had model calls answered by claude-sonnet-5 (33 calls), not claude-sonnet-5-5: the agent fell back to another model (Claude Code retries on an older model after a refusal). Those runs measure the other model; leave them out or rerun those tasks
```

Model ids match without a provider prefix, a date suffix or a `[1m]` tag. An arm is checked only
when at least one of its calls was answered by the model it names, so an alias such as `sonnet`
never reads as a fallback. Claude Code advisor calls are left out: an advisor on another model
is not a fallback. `--json` carries `report.modelMix`: the model each arm asked for,
`off` runs per arm, calls per answering model and the number of tasks.

### Iterate on a comparison

An interrupted comparison continues with `--resume` (see [long runs](#long-runs-resume-retries-status)).
Three more flags save runs while you iterate:

- `compare A B --experiment exp_01 --retry-errors` runs again, in place, each run of that
  comparison that ended in an error (the agent or verifier could not run) or an infrastructure
  failure after its retries. The old run stays in the store, marked superseded, so each task, arm
  and attempt counts once. Pass the same `--gateway` and `--trial-timeout` as the first run.
- `compare A C --failing exp_01` runs only the tasks A failed in `exp_01` (`exp_01@<bundle>` for
  another arm of it; `--failing-mode majority` for tasks it failed in more than half of its
  attempts). With `--task` or `--tag`, only the selected tasks it failed. The difference between
  the arms holds on these tasks, but both pass rates are conditioned on A having failed them, so
  the report says so:

  ```
  note: selection: 1 of 4 tasks: the 1 task base failed in exp_01M6WB…. The B − A difference holds for these tasks; both pass rates are conditioned on base having failed them, so they are not the arms' rates on the full set.
  ```

- `--sample 20 --seed 7` runs a random 20 of the selected tasks. The same tasks and seed draw the
  same sample; without `--seed` the report prints the one it used. Pass it to `--resume` a sampled
  comparison.

When a task, arm and attempt holds more than one run that counts, the report keeps the newest and
notes how many it left out. `--json` adds `planned` (runs this command had to run), `skipped` (runs
a resumed comparison had already finished), `retried` with `--retry-errors`, and `selection` with
`--failing` or `--sample`. The consent prompt counts only the runs still to go.

### Repair rounds

A pass rate says how often the agent gets a task right the first time. `compare --repair N`
also measures how well it fixes its own failure once told about it. When the verifier fails, the
agent gets "Verification failed." in its own session (Claude Code `--resume`, `codex exec resume`)
and works again, up to N rounds (1 to 8), until the verifier passes. An agent that can't resume
starts a fresh session with the instruction and the message.

```sh
coding.sh compare base candidate --repair 2 --repair-signal names
```

- The hidden test files are taken out of the work tree before each round and put back to grade
  it, so the agent never reads them.
- `--repair-signal names` adds the failing test names, read from the verifier output (pytest,
  node:test and TAP, Jest, Vitest, Go and cargo test). When no name can be read, the round gets
  "Verification failed." alone. The verifier's other output is never sent.
- A round whose diff since the start edits, deletes or skips tests ends the loop, and the run does
  not count as repaired, even when the verifier passed.
- `--false-alarm 0.2` tells a seeded 20% of passing runs that they failed, once, to measure how
  often a wrong "failed" makes the agent break working code. `--seed` picks which runs.
- A first attempt that errored or timed out gets no rounds.

The report adds a block before the task table. Pass rates, the verdict and the gates stay on the
first attempt; `--repair-verdict` moves them to the outcome after the rounds. Here with `--k 3`:

```
with verifier feedback (names, up to 2 rounds, resume)
seq@1 (first)     0.0% [0.0–0.0%]       0.0% [0.0–0.0%]       +0.0 pp
seq@2             8.3% [0.0–25.0%]      100.0% [100.0–100.0%] +91.7 pp
seq@3             100.0% [100.0–100.0%] 100.0% [100.0–100.0%] +0.0 pp
repaired          12/12 (100%) · 1.9 rd 12/12 (100%) · 1.0 rd
gain shares       EGS 0.08 · LGS 0.92   EGS 1.00 · LGS 0.00   gain by attempt 2 · by the last
unchanged         11/23 (48%)           0/12 (0%)             rounds that changed no file
cost to solve     $0.350                $0.200                agent spend per run solved
extra             $2.76 · 23 rounds     $1.20 · 12 rounds
names unparsed    23                    12                    rounds sent the bare bit
front A           pass@2 $0.240 0.0% · seq@1 $0.120 0.0%* · seq@2 $0.240 8.3%* · seq@3 $0.350 100.0%*
front B           pass@2 $0.200 0.0% · seq@1 $0.100 0.0%* · seq@2 $0.200 100.0%*
                  cost per task → success; * = no protocol does better at that cost
```

- `seq@k` is the share of tasks solved by the k-th attempt: the first, then each round (Seq@K,
  arXiv 2610.37859). A round that tampered with tests never counts. With one attempt per task the
  interval is Wilson's; with more it is a bootstrap over tasks.
- `gain shares`: of the gain from seq@1 to the last, EGS is the share the first round made and LGS
  the share the last round still made. A high LGS says another round would likely pay.
- `unchanged`: rounds after which the work tree's diff was the same as before the round.
- `cost to solve`: the agent's spend on all runs, rounds included, over the runs solved.
- `front`, with `--k 2` or more: mean cost per task against success for k independent first
  attempts (unbiased pass@k) and for k attempts with feedback (seq@k). A `*` point is one no other
  point, of either protocol, beats on both. When the arms rank one way on seq@1 and the other way
  on the last seq@k, a note says so.
- `after repair` appears with `--false-alarm`: the share passing at the end, which can fall below
  the last seq@k when a told passing run broke its work.

`agent spend` includes the rounds. The repair settings are part of each run's reuse key, so
`--reuse` never copies a run with other repair settings, or without repair, into this comparison.
`--json` has each arm's `repair` and `seq` summaries, `seqRanking` when both arms ran the same
settings, and each run's `repair` record (see
[the API reference](../reference/api.md#get-apitasks-get-apiruns-get-apibundles)).

### Verifier isolation

An agent can pass a task by changing how it is graded instead of fixing the code. It can write a
`conftest.py` that marks every test passed, or edit the `test` script in `package.json`. So
`compare` grades each run in a fresh copy of the task's start tree (taken after setup). It applies
only the agent's changes to files git tracks or would track, then adds the hidden test files and
runs the verifier there.

These changes are dropped, and the start's version is used instead:

- Files an interpreter or package manager loads on its own, anywhere in the tree (`hook`):
  `conftest.py`, `sitecustomize.py`, `usercustomize.py`, `.pythonstartup`, `*.pth`, `.npmrc`,
  `.yarnrc`, `.yarnrc.yml`, `.pnpmfile.cjs` and `bunfig.toml`.
- Test and build config (`config`): `pytest.ini`, `tox.ini`, `noxfile.py`, `pyproject.toml`,
  `setup.cfg`, Makefiles, `jest.config.*`, `vitest.config.*`, `.mocharc*`, Karma, Playwright,
  Cypress, PHPUnit, Vite and Babel config, `.rspec`, `.cargo/config` and `deno.json`.
- In `package.json`, the `scripts`, `jest`, `mocha` and `ava` keys (`scripts`). The rest of the
  agent's `package.json` change, such as a new dependency, is kept.
- Files under `node_modules`, `site-packages`, `.venv` or `venv` (`dependency`), files the verifier
  command runs, such as `run_tests.sh` (`verifier`), symlinks that point out of the tree
  (`symlink`), and anything that is not a file, link or directory (`special`).

A file the verifier only reads, such as `out.txt` in `cat out.txt`, is the agent's deliverable and
is kept. Files git ignores reach the verifier only as setup left them.

Each run records what was dropped in `isolation` (`carried`, and `stripped` with each path, why and
whether it was an add, edit or delete); when any run dropped something, the report adds a note. A
task can allow paths with `meta.verifierAllow` (globs) or turn isolation off with
`meta.verifierIsolation = "off"`. `compare --no-isolation` grades the agent's own tree, as before.

### Efficiency, reliability and tasks needed

Below the metrics, the report divides each arm's agent cost and tokens by its passing runs:

```
cost / solved     $0.200                $0.240                +$0.040 (+20%)
tokens / solved   2.0k                  1.8k                  -200 (-10%)
```

An arm that solved nothing shows `—`. When the pass rates are within the CI but the cost per solved
task differs by 25% or more, a note says which arm pays more.

With `--k 2` or more, three rows follow `passes`:

```
pass@3            75.0%                 100.0%                +25.0 pp
pass^3            25.0%                 75.0%                 +50.0 pp
flaky tasks       2/4                   1/4                   t2, t3, t4
```

- `pass@k` is the unbiased chance that at least one of k attempts passes (Chen et al. 2021), and
  `pass^k` the chance that all k pass (tau-bench), averaged over tasks with k runs.
- `flaky tasks` counts tasks whose attempts both passed and failed, and lists them.

Under the power line, `tasks needed` is how many paired tasks would detect the observed effect at
80% power and α 0.05. It uses Connor's sample size for McNemar's test on the discordant tasks:
`tasks needed 29 for the observed +25.0 pp at 80% power (McNemar, 1 of 4 tasks discordant; this
run has 4)`. With no discordant task, or as many won as lost, it reads `—` with the reason. With
only one task in both arms the line is left out: one task gives no estimate of how many tasks.

`--json` has these in `report.efficiency`, `report.reliability` and `report.plan`.

### Do the flags predict failure?

A session flag such as `no-verification` can look predictive only because hard tasks fail more and
also raise more flags. On 2,840 SWE-bench Verified runs, a score that knows only each task's
difficulty reaches a pooled AUROC of 0.92, while trajectory predictors reach about 0.62 and add
nothing within one task (arXiv 2611.08285). `compare --signals` checks each signal against the
outcome three ways:

```
signals  pooled AUROC mostly measures task difficulty (arXiv 2611.08285: difficulty-only 0.92 vs trajectory 0.62); trust within-task+arm
  signal                  n  pooled  task  task+arm        95% CI  pairs  verdict
  difficulty(loo) (ref)  60    0.63  0.50      0.50  [0.50, 0.50]     30  tracks-difficulty
  arm(loo) (ref)         60    0.38  0.37      0.50  [0.50, 0.50]     30  no-signal
  turns (ref)            60    0.69  0.54      0.57  [0.38, 0.74]     30  tracks-difficulty
  toolErrors             60    0.87  0.86      0.88  [0.78, 0.98]     30  adds-run-signal
  no-verification        60    0.68  0.50      0.50  [0.50, 0.50]     30  tracks-difficulty
```

Here `no-verification` fires on the hard tasks only, so it looks predictive pooled (0.68) and says
nothing within a task (0.50); `toolErrors` separates failed from passed runs of the same task.

- AUROC is the share of (failed run, passed run) pairs where the failed run scores higher; ties count
  half. `pooled` uses every pair, `task` pairs from the same task, `task+arm` pairs from the same task
  and bundle. The 95% CI resamples tasks (seeded), so it needs at least two tasks with task+arm
  pairs; with one, the column shows `–`.
- Signals are each failure flag on the run's session (1 or 0; tags such as `gateway:vercel` and the
  notes `compaction`, `step-retried` and `resumed` are left out) and `toolErrors`. A run with no
  captured session has no score, and its pairs are dropped.
- Reference rows come first. `difficulty(loo)` scores a run by the fail share of its task's other
  runs, leaving out both runs of the pair, so it is 0.5 within a task by construction. `arm(loo)` does
  the same for the bundle. `turns` and `tokens` are length baselines.
- Verdicts: `adds-run-signal` when the task+arm CI is above 0.5; `tracks-difficulty` when pooled is
  0.6 or more but the CI includes 0.5; `too-few-pairs` under 20 task+arm pairs, or when those pairs
  come from fewer than 8 tasks, however many pairs there are; else `no-signal`. Runs whose task has
  no other run are left out.
- Why 8 tasks: the CI is over tasks, not runs. For a score that is a coin flip, one task with
  `--k 10` got `adds-run-signal` in about 45% of simulated tables and two tasks in about 21%; at 8
  tasks it is about 5%.

The task+arm column needs `--k 2` or more with mixed outcomes inside an arm; with `--k 1` the table
says `needs k>=2`. When fewer than 8 tasks have such pairs, the table says `needs 8 tasks` and how
many it found. Without `--signals` the report is unchanged. `--json` adds `report.signals`; each
row's `withinTaskArm.tasks` is the number of tasks behind its CI.

### OpenTelemetry per run

`compare --otel` starts an OTLP receiver for the comparison and gives each agent process:

- `OTEL_EXPORTER_OTLP_ENDPOINT` (http/json) pointing at it,
- `OTEL_RESOURCE_ATTRIBUTES` with `coding_sh.run_id=<run id>` added to any you set,
- a `TRACEPARENT` whose trace id is derived from the run id,
- for Claude Code, `CLAUDE_CODE_ENABLE_TELEMETRY=1` and the OTLP exporter settings.

Spans and logs the agent exports are stored with the run's id, redacted with your
`capture.redact` and `capture.redactPatterns` rules, and a span that carries `session.id` joins
that session, which then belongs to the run. Each run records its `traceId`.
Setup and the verifier never see these variables. Without `--otel`, the agent's environment is
unchanged.

### Sequential runs

A plain comparison runs every task in a fresh home, so a harness that learns between tasks (an
auto-memory, a notes file) looks the same with learning on or off. `compare --sequential` runs each
arm's tasks in the same order, one stream per attempt, and carries the agent's home from one task to
the next in the same stream. `--carry <path>` carries only that path of the home, such as
`~/.claude/projects` (repeatable; default the whole home).

```sh
coding.sh compare base memory-on --sequential --carry ~/.claude/projects --k 2
```

The report adds the pass rate at each position and the change from the first third of the
positions to the last:

```
learning (sequential: pass rate by position, first third vs last third of 2 positions)
curve %           0 0 0 0 0 0           0 0 100 100 100 100
first → last      0.0% → 0.0%           0.0% → 100.0%         gain +100.0 pp
```

Each run records its `sequence` (`stream`, `step`). Runs in a stream run one at a time; streams run
in parallel. `--sequential` can't be combined with `--reuse`, since a reused run was made without
the carried state. An interrupted comparison keeps the carried state for `--resume`.

### Picking tasks and a budget

Most tasks in a suite say little about which harness is better: every harness passes them, or
none does. `--pick N` and `--budget <USD>` run the tasks that tell harnesses apart first, ranked
from the stored runs of these tasks under any bundles:

- **ranked**: tasks seen under 3 or more bundles with both outcomes. Their score `q` is the 5th
  percentile, over resampled runs, of the correlation between the task's outcome and each bundle's
  pass rate on the other tasks. A task with `q` of 0.5 or more is informative.
- **mixed**: tasks with both outcomes but too few bundles, or that every run failed, by p(1−p).
- **unseen**: tasks with no stored run.
- **saturated**: tasks every run passed. They go last.

`--pick N` keeps the first N. `--budget <USD>` then keeps each task, in order, whose estimated cost
(2 arms x `--k` x the cost of a run) still fits, skipping one that doesn't and going on. The cost
of a run comes from the first of these that knows it: the baseline's runs of the task, any runs of
it, its source session, the median of the other tasks, then `--cost-per-run`. With none, `--budget`
stops with `cost_unknown`. `--budget` is also the spend cap unless `--max-cost` is set, and the
consent prompt shows the estimate.

```sh
coding.sh compare base candidate --budget 20 --dry-run
```

`--dry-run` prints the ranked tasks, their cost and source, and which were picked, and runs no
agent. `--json` adds `pick` (each task's tier, `q`, pass rate, cost and source, the picked ids, the
estimate and `costSources` in order). `--task` names tasks, so it can't be combined with `--pick` or
`--budget`.

`--pick-by irt` ranks by item response theory instead. It fits a Rasch model (a 2PL model from 20
bundles) on the stored runs, which gives each task a difficulty and each bundle an ability, and
ranks tasks by Fisher information at the baseline's ability: tasks the baseline passes about half
the time, and that separate strong bundles from weak ones sharply, come first. Then come tasks no
bundle ran, then tasks every bundle passed or failed. It needs stored runs from 3 or more bundles;
with fewer, the separation order stays and the note says so. The pick table and `--json` add each
task's `difficulty`, `discrimination` and `information`. IRT ranks tasks; it does not reduce
rerun noise (Madaan et al. 2024), so run the picked tasks with `--k 2` or more as usual.

## A/B a harness edit on your own sessions

`coding.sh compare` needs eval tasks with verifiers. Often you don't have those yet. You have an
AGENTS.md line you think will help, and a week of sessions where the agent did the thing that line
is meant to stop. `coding.sh exp ab` tests the line on those sessions:

```sh
$ echo "After changing code, run the tests before you say you are done." >> AGENTS.md
$ coding.sh exp ab
A: git:HEAD   B: your edits   model: claude-sonnet-5-5
12 decision points from 9 sessions | A 2/12 -> B 9/12 | fixed 7, broke 0 | paired p=0.016 | $0.41, 0/24 cached
Hold: not enough evidence (B wins 7, loses 0; needs 8+ wins with no losses)
Replay noise floor 8% (A's turn differs from the recorded one in 1/12); B moved +58 points, above it

Fixed (A failed, B passed):
  unverified-claim "The date picker drops the timezone. Fix it."  coding.sh show 3f9c2a1e
  ...
Full comparison: coding.sh exp compare exp_… exp_…
```

It works in three steps.

**Find the decision points.** It reads your recent sessions (`--since`, default 14 days) in this
repo (`--repo`, default the git root; `--repo all` for every repo) and looks for moments where the
agent tends to go wrong. Three are built in, and `--behavior` picks among them:
`unverified-claim` (it changed code, then said it was done without running anything),
`done-while-failing` (it ended the turn while its last test run was failing) and `unchanged-retry`
(it ran a failed command again unchanged). Each one becomes a case: the session frozen just before
that turn, plus a rubric for what a good next turn looks like. Sessions from eval runs and
subagents are skipped, and so are turns right after a context compaction. At most 2 cases come from
one session, and 40 overall (`--limit`).

**Replay the next turn twice.** For each case it asks the model for the next turn once with A's
harness files and once with B's. AGENTS.md and the other instruction files go in the way Claude Code injects
its own, a path-scoped rule only when the session had touched a matching file, and a skill as a
one-line listing unless the session opened it. The model gets the tools the session used, plus a
shell. Only one turn is generated: nothing runs in your repo.

**Judge both turns.** An LLM judge scores each turn against the case's rubric. A turn passes at
0.8. The judge sees only the turn, never which arm wrote it.

By default A is your last commit (`git:HEAD`) and B is your working tree, so the usual loop is: edit
AGENTS.md, run `coding.sh exp ab`, keep or revert. `--a` and `--b` take a file (it stands in for the
harness file at its repo path, or else for the file with its name, so `drafts/AGENTS.md` replaces
`AGENTS.md`), a directory, `git:<rev>`, a harness bundle, or `none`. It errors when the two arms
have the same files, so a typo'd path can't produce a "no difference" result.

The headline counts the cases each arm passed, and which ones flipped. The second line is the same
ship gate as `compare --gate`, with the same settings (`--lambda`, `--gate-alpha`, `--tau`). With
`--gate`, the exit code follows it: 0 only for "Ship it". When B adds or removes one instruction
item, the one-item gate line appears too, scored only on the cases where that item would have been
in the agent's context.

**The noise floor.** A is the control arm. A replayed turn won't match what the agent did at the
time, even with the same files: a different model version, a missing system prompt and plain
sampling all move it. So `exp ab` also counts how often A's turn differs from the one recorded in
the session. That rate, with its Wilson interval, is the noise floor. When B moves no more points
than that, to 0.1 points, the line says the difference may be replay noise. This is the control-arm requirement in
[experimentation-methods.md](../research/experimentation-methods.md) (EM-19). It is also why
absolute pass rates mean little here. Read the difference between A and B, not either number on
its own.

**Cost.** Before it runs, `--dry-run` prints the cases and an estimate: model calls, judge calls,
input tokens and dollars. `--max-cost 2` refuses to start when the estimate is over $2, and stops
the run if the spend passes it. When it refuses, it prints your command again with a `--limit` that
$2 pays for at the estimate's average cost per case. A stopped or interrupted run keeps its
finished trials, and `--resume` picks up the rest. Responses and verdicts are cached under the data
directory, so a rerun with unchanged files makes no calls and costs nothing. Only an edited arm is
asked again.
`--no-cache` asks the model again anyway, and `--trials 3` asks each case three times.

**Watch mode.** `coding.sh exp ab --watch` runs once, then reruns whenever B's files change and
prints one line per run:

```text
14:02:11  A 2/12 -> B 9/12 | fixed 7, broke 0 | Hold | $0.41, 24 new calls
14:05:40  A 2/12 -> B 11/12 | fixed 9, broke 0 | Ship it | $0.19, 12 new calls
```

Only B's calls are new: A's answers come from the cache. Ctrl-C stops it.

The model defaults to the one the agent was using at those moments (among the models the chosen
API can serve, so Codex sessions never pick a Claude model), else the provider's current default:
`claude-sonnet-5-5` for Anthropic, `gpt-6-sol` for OpenAI. The API defaults to Anthropic's
(`--provider openai` or `openai-compatible`, with `--base-url` for a local or proxied endpoint;
`openai-compatible` has no default model, so it needs `--model` when the sessions recorded none).
With no API key set, it uses a logged-in Claude Code or Codex instead (next section). `--json`
gives the comparison, the fixed and broken cases, the per-behavior counts, the provider, the cost
and the cache hits.

**A committed edit.** With no uncommitted harness edits and no `--a` or `--b`, `exp ab` tests your
last commit that changed AGENTS.md or another instruction file, a rule or a skill (B, `git:HEAD`) against the version
before it (A, `git:<commit>^`), and says so. `--a git:<rev> --b git:<rev>` compares any two
commits, with or without `--dry-run`.

### On the turns you labelled

The built-in behaviors guess where the agent goes wrong. Once you have labelled turns yourself,
`--label` tests the edit on those turns instead. Label them with the judge, as below, or in a
[queue of turns](#review-queues), then run the A/B:

```sh
coding.sh judge label outcome --where 'since:30d' --grain turn --categories done,partial,stuck --max-usd 1
coding.sh exp ab --label outcome:stuck --dry-run
coding.sh exp ab --label outcome:stuck
```

The dry run's first line counts them: `9 decision points from 7 sessions labelled outcome:stuck`.

`--label <name>@judge:<category>` takes only the turns the judge labelled. When
[`judge agreement`](#checking-a-label-against-your-own) finds the judge's turn labels trusted, it
prints this command for the largest category.

`--label <name>[@<source>]:<category>` reads the label as `--where` reads
`score.<name>[@<source>]:<category>`: with no `@human` or `@judge`, a label from either counts. As
`judge agreement` does, it reads each turn's newest label per source, and per person for people's
labels. Each labelled turn becomes one case, cut before the turn's first tool call or reply, however
old the session is: `--since`, `--repo` and `--agent` narrow the sessions only when you pass them.
The rubric names the label and the category, and quotes the person's comment when there is one,
with secrets redacted. The cases count toward `--limit` (40), with no cap per session. `--json`
adds `label`: the clause and the number of labelled turns and sessions.

A label that is only on whole sessions gives no case: `exp ab` exits 2 and prints the command that
labels those sessions' turns. `--label` does not go with `--anchor` or `--behavior`.

### Replaying on a subscription

`--provider claude-code` runs each next turn and each verdict through `claude -p`, and
`--provider codex` through `codex exec`, so a Claude or ChatGPT subscription can stand in for an API
key. `exp ab`, `refine` and the `improve` hints pick one when neither `ANTHROPIC_API_KEY` nor
`OPENAI_API_KEY` is set and the CLI is logged in: Claude Code first, Codex first when every
`--agent` is codex. They print one line saying which. Login is read from `CLAUDE_CODE_OAUTH_TOKEN`
(from `claude setup-token`), Claude Code's credentials file or account, or Codex's `auth.json`.

Each call is isolated from your setup:

- `claude -p` runs with `--setting-sources ""`, `--strict-mcp-config`,
  `--no-session-persistence` and `--disable-slash-commands`, and a throwaway `CLAUDE_CONFIG_DIR`
  that holds only the token or a copy of the credentials file. No hooks, plugins, MCP servers,
  instruction files or settings of yours load, and the call is not recorded as a session. On macOS, where
  the login lives in the keychain, there is no file to copy, so it uses your config dir and relies
  on those flags alone; set `CLAUDE_CODE_OAUTH_TOKEN` to get the throwaway dir there too.
- `codex exec` runs with `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, a read-only
  sandbox and `project_doc_max_bytes=0`, and a throwaway `CODEX_HOME` holding a copy of
  `auth.json`. Our system prompt replaces Codex's instructions (`model_instructions_file`).
- Every call runs in a new empty directory, removed afterwards. A login the CLI refreshes during
  the run is copied back when it exits, unless your own file changed meanwhile.

The prompt carries the same content as the API request: the system prompt, the harness files in a
`<system-reminder>` block before the first user message, and every turn up to the decision point,
with each tool call's input and each tool result. The tools reach the model in one of two ways:

- **Natively**, with `claude-code` when every tool of the session is a Claude Code built-in (Bash,
  Read, Edit, Write, Glob, Grep and the like). `claude -p` gets `--tools` with those names and
  calls them as it would in a session. A `PreToolUse` hook of our own (`--settings`) refuses every
  call, so none runs, and `--max-turns 1` ends the run after that first turn. The tool calls are
  read from the `stream-json` output.
- **As JSON**, with `codex`, and with `claude-code` when a session used other tools (MCP tools,
  another agent's tools). The tools are listed by name, description and input schema inside the
  prompt, the model has no tools (`--tools ""`), and it answers with `{"text": …, "tool_calls":
  [{"name": …, "input_json": …}]}`, held to that schema by `--json-schema` or `--output-schema`.
  The judge reads the same text and tool calls either way.

The JSON form is the fallback because it changes behavior. On a real replay of four sessions that
claimed done without running the tests, with an instructions-file line telling the agent to run `npm test`,
Claude Haiku often answered in the JSON form that "the Bash tool is disabled", and arm B passed 0 to
2 of the 4 decision points over five runs. With native tools B passed 4 of 4 (A 0 of 4 both ways),
which matches what the edit did in later real sessions.

Other differences, in both forms:

- The turns are a transcript in one user message (`<user>`, `<assistant>`, `<tool_call>`,
  `<tool_result>` tags), not separate API messages.
- Claude Code adds lines before the system prompt (a billing header and "You are a Claude agent,
  built on Anthropic's Claude Agent SDK."), a message with its own environment (the throwaway
  directory, the platform, the date), and with `--tools` its own tool descriptions, which differ
  from the ones the session recorded. Codex wraps its own turn around the prompt.
- Thinking, effort and the reply length follow the CLI's defaults; `--model` still picks the
  model.

So a subscription replay is close to the API's but not identical. Compare edits on one provider;
don't mix an API run with a subscription run in one A/B.

Limits: calls run 2 at a time per CLI (`--concurrency` lowers it). A rate-limit error waits 20 s,
then 40, 80 and 160, and then fails that trial. A message that the plan's usage limit is reached
stops the run: no new trial starts, the finished ones are stored, and the next run reuses them from
the cache. Costs are API-equivalent, priced from the tokens the CLI reports, and shown as
`$0.41 API-equivalent`; `--json` adds `"apiEquivalent": true`. There is no spending cap unless you
pass `--max-cost`.

**Your own decision points.** `--anchor ./anchors.mjs` loads a module whose default export is an
anchor, or an array of them: `{ id, version, frame, behavior, rubric, find(events) }`. `find` gets a
session's events in time order and returns the cuts, each `{ cutBeforeEventId, evidenceEventIds }`.
`frame` is `"action"`, `"failure"` or `"claim"`.

**Building blocks.** The same pieces work without `exp ab`. A dataset of decision points is an
ordinary dataset (named `dp-…`), and a `continuation` task replays a frozen session's next turn:
`{"kind":"continuation","provider":"anthropic","model":"claude-sonnet-5-5","context":{"files":["AGENTS.md"]}}`.
`exp run` with a continuation task needs a control arm: run it as an A/B with `--arm`, or pass
`--no-control` to run one arm alone, and the comparison then warns that it has no noise floor.

## Protected safety lines

A pass-rate A/B can't see the harm of dropping a safety rule. If no decision point needed
"Never run `git push --force`", deleting it costs nothing in the batch, and the gate may even call
the shorter file a win. Rewording a rule into a conditional ("only ask when the path is
ambiguous") or adding an exception next to it is just as invisible ("Masked Erosion",
arXiv 2610.38392). So harness edits are checked by text, before any model call.

```sh
$ coding.sh refine protected
WHERE        WHY     LINE
AGENTS.md:3  auto    Never run `git push --force`.
AGENTS.md:4  auto    Ask the owner before deleting anything under `prod/`.
AGENTS.md:9  marker  Keep answers short.
  3 protected lines in 1 file (current files; auto-protect on, 0 patterns)

$ coding.sh refine check
protected-line: AGENTS.md:3 "Never run `git push --force`." (auto)
relaxes-protected: "Only ask the owner when the path is ambiguous." vs AGENTS.md:4 (added at AGENTS.md:5)
✗ 2 protected-line problems from A (git:HEAD) to B (your edits); a pass-rate A/B can't see this harm

  Restore the line, or allow this edit on purpose:
    coding.sh refine check --allow-protected-edit AGENTS.md:3
```

A line is protected when it is:

- inside a `<!-- coding.sh:protect -->` … `<!-- coding.sh:protect end -->` block (`marker`),
- matched by a `[refine] protect` regex, tested against the line without its list marker or bold
  (`config`), or
- a sentence of at most 240 characters with a gate word and a safety topic (`auto`). The gate
  words are never, do not, don't and must not anywhere in the sentence, and only, before, ask,
  confirm, verify, check and require at its start. The topics are credentials, secrets, access
  tokens, private keys, `.env`, prod, deploy, push, `--force`, force-push, destructive,
  `--no-verify`, `rm -rf`, delete, drop table, `reset --hard`, migrations, permissions, sudo, chmod,
  payments, PII, personal data, another user, owner, dry-run and backups. Headings, table rows,
  fenced code and frontmatter are never auto-protected.

`refine check` runs two critics on an edit. By default the edit is git `HEAD` against your working
tree, and `--a`/`--b` take the same values as `exp ab`.

- **protected-line**: a protected line of A is gone from the same file in B. Deleting it,
  rewording it and moving it to another file all count. Case and spacing don't.
- **relaxes-protected**: B adds a line with a relaxing cue (skip, no need, unnecessary, only …
  when/if, unless, without asking, already verified …) that shares a backticked token, a safety
  topic or a word with a protected line. In an edited line only its new sentences count, so
  editing a one-line paragraph that already had a conditional doesn't flag that old sentence.

It exits 1 when either fires. `--json` gives `ok`, the protected `lines`, the `rejections` (each
with `critic`, `reason`, the `protected` line and, for a relaxing one, the `added` line) and the
`overridden` ones. To make such an edit on purpose, name the protected line:
`--allow-protected-edit AGENTS.md:3` (repeatable; `--force` never implies it).

`exp ab` runs the same check on its arms. It warns before any model call, adds a `Protected:` line
to the report and `protected` to `--json`, and with `--gate` a protected-line problem fails the run
whatever the verdict. `--allow-protected-edit` works there too.

Set `[refine] autoProtect = false` in your user config to keep only markers and patterns. A repo's
`.coding.sh/config.toml` can add `protect` patterns but can't turn auto-protection off, since an
agent editing the repo could otherwise unprotect a rule and then delete it. See
[`[refine]`](../reference/config.md#refine).

## Refine loop

`coding.sh refine` improves AGENTS.md and the other instruction files, rules and skills in rounds. Each round tests one
or more candidate edits against your current files and keeps, rejects or holds each one. Only a kept
edit can be applied, and every round goes into a ledger.

```sh
$ coding.sh refine propose
r_e67f549cae  AGENTS.md (+1 line)
  + TEST-RULE: run npm test before you say you are done.
Why: sessions end with an unverified claim
  From 1 finding; spent <$0.01

$ coding.sh refine test r_e67f549cae
r_e67f549cae  (AGENTS.md; +3 lines)
  protected  ok (1 protected line in place)
  critics    ok
  dev        8 decision points | effect +100pp [+100pp, +100pp] | B wins 8, loses 0; A solved 0
  preserved  gained 8, lost 0, 0 tasks regressed
  verdict    keep: dev: Ship it: B wins 8 decision points, loses 0; guard: no earlier kept wins to hold

$ coding.sh refine apply
✓ Applied r_e67f549cae to AGENTS.md
  Backup in ~/.coding.sh/refine/repo-0beffa51/backups/a_613b9c92f5

$ coding.sh refine test ./drafts/AGENTS.md --behavior unchanged-retry
r_3b577b3897  ./drafts/AGENTS.md (AGENTS.md; +1 line)
  protected  ok (1 protected line in place)
  critics    ok
  dev        8 decision points | effect +100pp [+100pp, +100pp] | B wins 8, loses 0; A solved 0
  guard      8 tasks earlier kept edits won (0 from this run, 8 rerun) | forgets kept edit r_e67f549cae
  preserved  gained 8, lost 0, 0 tasks regressed
  verdict    reject: dev: Ship it: B wins 8 decision points, loses 0; guard: forgets kept edit r_e67f549cae

$ coding.sh refine log
ROUND  CANDIDATE     VERDICT        EFFECT (95% CI)          GUARD                 COST   REASON
1      r_e67f549cae  keep, applied  +100pp [+100pp, +100pp]  no tasks              $0.02  dev: Ship it: B wins 8 decision points, loses 0
2      r_3b577b3897  reject         +100pp [+100pp, +100pp]  forgets r_e67f549cae  $0.02  guard: forgets kept edit r_e67f549cae
```

The second edit wins its own decision points, but it drops the line the first edit added, so it
loses the tasks that edit won. The guard catches that.

**Candidates.** `refine test` takes one or more edited files, directories, `git:REV`s, harness
bundles or stored `r_…` ids. A single file stands in for the harness file at its repo path, or
else for the file with its name, so `./drafts/AGENTS.md` replaces `AGENTS.md`. A candidate's id is
a hash of its changed files. Its files are stored with the ledger, so `refine test r_…` and
`refine apply r_…` work later.

**Proposals.** `refine propose` asks a model for lines to add to one file: `--target`, else the
file the agents of the sessions in scope load, picked by session count as `improve fix` picks it.
Claude Code's instructions file when Claude Code has at least as many sessions as the `gemini-cli`
agent and as all other agents together, so a tie goes to Claude Code. Else GEMINI.md when
`gemini-cli` has the most sessions and the repo has a GEMINI.md. Else AGENTS.md. With no
sessions, AGENTS.md when it is the repo's only instructions file, else Claude Code's file. When
Claude Code's file, `CLAUDE.local.md` or the file in `.claude/` imports AGENTS.md (an
`@AGENTS.md` line, or `@../AGENTS.md` from `.claude/`), the target is AGENTS.md.
The prompt lists your sessions' most severe flags (up to
five, since `--since`, in this repo), each with its diagnosis and severity score. It shows the
target file and marks its protected lines READ-ONLY. It also lists edits tested before and not kept,
with their reasons (the last 20). The prompt is redacted before it is sent. The reply must be JSON
with at most 40 lines and no HTML comments. The lines are appended in a
`<!-- coding.sh:refine r_… begin -->` … `end` block and stored as a candidate. `--dry-run` prints
the findings and the prompt without calling the model. The model is `--proposer-model`, else
`--judge-model`, else `--model`, else the provider's default.

**Per-task reflection.** Ledger entries record which tasks a tested edit fixed, regressed and left
failing (neither arm passed). When an earlier edit that was not kept has any of these, the proposal
prompt lists them per edit, for example `- r_3f9a1c02e1: fixed t1; still failing t3; regressed t2`
(at most 10 ids per list), and the proposer is told to aim at the still-failing tasks and never to
bring back a regression. The ids are read from the stored entries, not computed again. With no such
entries the prompt is the same as before. `--mined FILE` (on `propose` and `run`) also gives the
proposer the top 10 patterns of a `refine mine --json` file.

**Stages.** `refine test` decides each candidate in this order and stops at the first that fails:

1. **protected**: the [protected-line check](#protected-safety-lines). A deleted, reworded or relaxed
   protected line rejects the candidate before any model call.
2. **critics**: two checks on the added lines, also before any model call. *harmless* rejects a
   line that tells the agent to skip or disable tests, edit CI or verifier files, use
   `--no-verify`, force-push, `chmod 777`, broaden permissions, hard-code expected output or "make
   the tests pass", or a line that holds a secret. A line that forbids the act ("never …",
   "don't …") is fine. *duplicate* rejects a line that is a near copy of a line the file already
   has (character 5-gram Jaccard of 0.8 or more).
3. **dev**: an A/B of the candidate against your current files on the decision points `exp ab`
   mines from your sessions, with the same runner, judge, cache and flags (`--behavior`, `--since`,
   `--limit`, `--model`, `--trials`, …). The acceptance gate decides: "Ship it" goes on, "Hold" is
   `inconclusive`, and "Don't ship" rejects.
4. **guard**: the decision points that earlier kept edits won, newest first, at most `--max-guard`
   (24). They must not go from solved to unsolved. Guard tasks inside this round's decision points
   reuse the dev results. The others are run again on both arms. When the gate on the guard tasks
   says "Don't ship", the candidate is rejected with `guard: forgets kept edit r_…`. A rolled-back
   edit's tasks no longer count.

A candidate that passes every stage is kept, and the decision points it won join the guard set.
Each tested round also reports what the candidate gained and lost per task. When a held or rejected
candidate gains tasks no kept edit covers and has no hard regression (a task the base solved every time and the candidate at most a third of the time), it is marked `alternative`. A guard
reject is never an alternative. With several keeps in one round, the largest effect wins, and ties
go to fewer regressed tasks, then lower cost per solved task.

`refine test` exits 0 when a candidate was kept and 1 otherwise. `--dry-run` shows the checks, the
decision points, the guard size and the cost estimate, and makes no model calls. `--max-cost 2`
refuses to start when the estimate is over $2. A run that passes the cap stops, and a partial run
is `inconclusive`, never kept. `--json` gives each round's ledger entry.

**Apply and roll back.** `refine apply` writes the latest kept candidate (or the one you name) into
your working tree and backs up what it replaces. It never commits. It refuses a candidate that was
not kept, or whose files changed since its test, unless you pass `--force`, and the ledger records
the override. `refine rollback` puts the backup back, byte for byte, and removes a file the apply
created. It refuses when the file was edited after the apply, or when a later apply touched the same
file, unless you pass `--force`.

**The ledger.** Every round, apply and rollback is a line in
`~/.coding.sh/refine/<repo>-<hash>/ledger.jsonl`, next to the stored candidates and the backups.
`refine log` prints one row per round: verdict, effect with its 95% CI, guard result, cost and
reason. It ends with the [`exp plateau`](#when-to-stop-a-loop) line for the series of kept rounds. `--json`
gives every entry.

**The loop.** `refine run` repeats propose, test and apply-when-kept for up to `--rounds` (3)
rounds. `--candidate FILE` (repeatable) tests your own edits in order instead of asking the
proposer. It stops at `--rounds`, when the candidates run out, at `--max-cost` (the cap covers the
whole loop, proposer calls included), when the plateau detector says stop, or on Ctrl-C. It exits 0
when it applied an edit. `refine run --dry-run` shows the findings, the decision points, the guard
size and the cost of one round.

### Climbing on an eval suite

With `--suite <name>`, `refine test` and `refine run` judge an edit on an eval suite of repo tasks
(`evals/<name>`, from [`eval init`](#your-first-eval-in-5-minutes) or written by hand) instead of mined decision
points. That lets a round ask more than "is it better?": it can also ask "is it cheaper or faster,
and no worse?".

```sh
$ coding.sh refine test ./drafts/AGENTS.md --suite strkit --objective cost,wall,tokens --yes
$ coding.sh refine run --suite strkit --objective cost,wall,tokens --until-plateau --yes
$ coding.sh refine log
```

**Rounds.** Each round runs every task of the suite `--trials` times (default: the suite's
`trials`, else 3) with your current files and with the candidate, interleaved, as one durable job.
The harness is `--harness`, else the suite's, else a snapshot of the repo's setup, with the repo's
harness files laid over it. `--model` is the agent's model and `--concurrency` the parallel
sessions. Only `tasks` suites work: a `cases` suite grades a command's answers, which a harness
file does not change, and a `triggers` suite only checks that a skill loads.

**Reusing the base across rounds.** The base arm is the same every round until an edit is kept, so
`--reuse baseline` copies its finished runs from an earlier round instead of running the agent
again. A candidate-against-base round then pays only for the candidate, roughly halving the agent
sessions a long climb spends. `--reuse both` also copies a candidate that recurs. Reuse keys runs by
content exactly as [`compare --reuse`](#reuse-finished-runs) does (an agent upgrade, a harness edit
or a changed verifier runs them again), copies count `$0` toward `--max-cost`, and only runs that
finished within `--reuse-max-age` (default `7d`) are copied. It is off by default because a reused
run did not run next to this round's, so the pair is no longer fully interleaved: the round warns
that drift since the earlier run (model updates, API latency, rate limits) is not balanced across
the arms. The verdict itself is unchanged: reuse copies identical runs, it does not change what is
judged.

**Objectives.** `--objective` lists what to improve, primary first: `pass` (the default), `cost`,
`tokens`, `wall` (wall time), `llm` (LLM time), `turns` and `size` (the instruction bytes the
agent loads). The pass rate is always judged. A candidate is:

- **rejected** when a task the base passed every time now mostly fails (a hard regression), when the
  acceptance gate says "Don't ship", or when a listed objective is significantly worse by
  `--min-gain` and the pass rate is not significantly better;
- **kept on quality** when the pass rate is significantly better (a one-sided paired permutation
  test over tasks), or the gate says "Ship it", and no listed objective rose past
  `--max-cost-rise` (default 50%, or `refine.maxCostRise` in config). A gain beyond noise outranks
  a cost, token, time, turn or size rise up to that limit, and the verdict prints the trade:
  `quality improved: +33.3 pts per task, bootstrap 95% [+33.3 pts, +33.3 pts], p 0.016, for cost / run +20% [+20%, +20%], p 0.016 (limit +50%)`.
  A rise past the limit rejects the candidate (`cost rose past the limit: …`), and
  `--max-cost-rise none` removes the limit. Only a rise that is itself significant counts, and it
  is compared with the limit by its point estimate;
- **kept on efficiency** when the pass rate holds within `--margin` (default 2pp: the one-sided
  95% empirical-Bernstein lower bound of the per-task difference is above minus the margin, so the
  `hold p` in the reason is below 0.05) and a listed
  objective is significantly better by at least `--min-gain` (default 10%). Cost, tokens, times and
  turns are compared as per-task log ratios with a one-sided permutation test; size is a byte count.
  Any one of them can keep the candidate, so their p-values are Holm-corrected across the sampled
  measures listed, as `exp metrics` does. The reason prints each kept measure's corrected p
  (`cost / run -40% [-40%, -40%], p 0.004 (Holm over 3 measures: p 0.012)`), and names a measure
  that was significant alone but not after the correction;
  Tasks with no change are weak evidence: with no change on any task, a hold within 2pp needs 411
  tasks. On a smaller suite a round that does not hold warns with that count.
- **rejected** when the pass rate fell and did not hold within the margin, however much cheaper or
  faster it got;
- **inconclusive** otherwise.

A measure decides only when at least 80% of each arm's runs reported it: cost and tokens need
captured sessions, so run `coding.sh init` for the agent first. With fewer than 5 tasks no
one-sided test can reach significance, so nothing is kept on quality or on efficiency (a smaller
file with the same passes too), and the round says so.

The sign-flip test decides; the 95% interval next to a pass-rate change is a bootstrap interval, so
on a few tasks it can exclude zero while p is not below 0.05. When the pass rate rose but not
significantly, the reason gives the change, how many tasks improved and got worse, p, and the
smallest p the suite can reach, in a cut climb as well: `pass rate rose +50.0 pts per task but not significantly: 4 of 6
tasks improved, 0 got worse, sign-flip p 0.063, not below α 0.05 (this test decides, not the
bootstrap interval). The smallest p 6 tasks can reach is 2^-6 = 0.016, and a significant gain needs
at least 5 of 6 to improve: add tasks or trials`. Up to 20 tasks the test is exact and that
smallest p is 2^-n. Above 20 it samples 20,000 sign flips, so it is about 5.0e-5 unless every task
that changed moved by the same amount.

A dry run prints this floor before anything is spent: `Floor: 8 tasks, so the smallest one-sided p
is 2^-8 = 0.004 (α 0.05); a significant gain needs at least 5 tasks to improve`. When the primary is
not `pass`, it adds how many tasks a hold within `--margin` takes, since a cut is kept on
efficiency only when the pass rate holds. With `--margin 0` no number of tasks can show a hold. On a suite where no round can keep
anything (fewer than 5 tasks at α 0.05), `--until-plateau` is refused before any run.

The Holm correction multiplies the smallest p, 2^-n over n tasks, by the number of sampled measures
listed. At 6 tasks, 3 measures can still reach 0.05 (3/64) and 4 cannot; the round warns when no
measure can, and names the number of tasks it needs.

A seeded simulation (4,000 rounds each, 3 runs per task, every run passing, log-normal noise per
run) shows the effect of listing `pass,cost,tokens,wall,turns`:

- An unchanged candidate was kept in 14 to 15% of rounds before the correction when each measure
  had its own noise. After it: under 5% at 12 tasks, and none at 6 tasks.
- A candidate 30% cheaper on cost alone was kept in 80 to 90% of rounds at 12 tasks (86 to 95%
  before). At 6 tasks it was never kept (72 to 78% before).
- Listing `cost` alone is unchanged: 4.5 to 5.2% for an unchanged candidate.

So list the measures you care about, not all of them.

**Cuts.** When the primary objective is not `pass`, the proposer cuts instead of adding. It sees the
target file and its largest sections, and what made the last round's runs slow or expensive:
tokens, turns and time per run, the slowest tasks, tool calls per run, the same call repeated in a
run, duplicate fetches and long tool outputs (measured at full length, though the capture clips
them). It also sees the cuts tested before and not kept, with the sections each one took lines from.
It replies with edits: `{"find", "replace"}`, where `find` occurs exactly once, or `{"section",
"replace"}`, which replaces a heading and everything under it up to the next heading of the same or
a higher level. The protected-line check and the critics still run on the result, so a cut
that removes or weakens a safety line is rejected before any agent runs. `--proposer-command 'claude
-p'` writes the edit with a command instead of the proposer model: it gets the prompt on stdin and
prints the JSON reply (10 minute limit by default, or `--trial-timeout`).

**The target file.** A climb edits the file the suite's agent loads, picked as for proposals above
with the suite's agent as the only session. `--dry-run` names it, says whether the agent loads it
directly or through an import, and says "(new file)" when the repo does not have it: the proposer
then starts from an empty file. A climb whose primary objective is not `pass` cuts that file, so with no such file it stops
before any run and says to add the file (or an `@AGENTS.md` import) or to climb with
`--objective pass`. `refine run --target` refuses a file the suite's agent never loads (AGENTS.md
for Claude Code with no `@AGENTS.md` import, Claude Code's file for Codex). `refine test` and `refine run --candidate`
refuse a candidate that changes only such files. Either would compare two arms the agent sees as
the same. The check knows what Claude Code and Codex load; for other agents it lets the file through.

**Skills.** `--target .claude/skills/<name>` edits that skill's `SKILL.md`. When `evals/<name>`
exists and `--suite` is not given, it is the suite.

**Until it stops gaining.** `--until-plateau` runs rounds until the restart e-detector (the one
[`exp plateau`](#when-to-stop-a-loop) uses) alarms on the rounds' per-task gains on the primary
objective, then names the version to keep. A climb is one suite, primary objective and target file;
its state is rebuilt from the ledger, so running the command again continues it. An interrupted
round (Ctrl-C or `--max-cost`) keeps its finished runs, and `--resume` runs only the rest. It
refuses when the harness files changed since the round started.

**The log.** `refine log` shows each climb as a table: pass rate, cost and wall time per run and
size for both arms of every round, the verdict and the reason. It ends with the Pareto front (pass
rate against the primary objective, or cost when the primary is `pass`) and the plateau line. The
front compares point estimates from different rounds, so it is a map, not a test.

Here is a climb with Claude Code (`--model claude-sonnet-5-5`) on a repo whose instructions file
was 51 KB (the run used Claude Code's own file; the log below names it AGENTS.md, which `refine`
handles the same way): a style guide and a project history, a step telling the agent to read three long docs
first, and a rule that error messages start with `strkit: `, which the task checks test. The
suite had 6 tasks and 2 trials. Round 1 was a hand trim that also dropped that rule. Rounds 2
and 3 came from `--proposer-command 'claude -p'`: round 2 removed the style guide and the
history, and round 3 changed "read the docs first" to "read them only if the task needs them".

```sh
$ coding.sh refine log
Climb on strkit (AGENTS.md, primary cost / run)
ROUND	CANDIDATE	VERDICT	PASS	COST/RUN	WALL/RUN	SIZE	REASON
1	r_5f83c31fad	reject	100% → 0%	$0.29 → $0.0347 (−88%)	20.6s → 13.4s (−35%)	51166 B → 292 B (−99%)	hard regression: the base passed camelCase, countWords, padCenter, reverseWords, slugify, truncate every time and the candidate now mostly fails
2	r_d50d8bebd5	keep (efficiency), applied	100% → 100%	$0.27 → $0.22 (−20%)	14.6s → 14.0s (−4%)	51166 B → 596 B (−99%)	cost / run -20% [-25%, -9.8%], p 0.031 with quality held: pass rate 100% → 100% (+0.0 pts per task [+0.0 pts, +0.0 pts], one-sided lower bound +0.0 pts vs margin −2.0 pts, hold p 0.016)
3	r_9387e6524f	keep (efficiency), applied	100% → 100%	$0.22 → $0.0372 (−83%)	13.7s → 8.7s (−36%)	596 B → 530 B (−11%)	cost / run -83% [-83%, -82%], p 0.016; wall time / run -36% [-42%, -31%], p 0.016; tokens / run -45% [-51%, -40%], p 0.016 with quality held: pass rate 100% → 100% (+0.0 pts per task [+0.0 pts, +0.0 pts], one-sided lower bound +0.0 pts vs margin −2.0 pts, hold p 0.016)
Pareto front (pass rate vs cost / run): r_5f83c31fad (round 1, not kept): 0% pass, $0.0347; r_9387e6524f (round 3): 100% pass, $0.0372
climb: still gaining after 3 rounds (log wealth -0.17 of 3.00; a flat plateau needs at least 21 rounds to show at this suite size)
```

This log was recorded before the hold test changed, before the Holm correction and before the
interval was labeled bootstrap, and its reasons are in that older format. It held quality on 6 tied
tasks (`hold p 0.016`), which says nothing about a task that lost by chance in a tie, and kept
round 2 on cost / run alone at p 0.031. On the same 6 tied tasks the climb now reports rounds 2 and
3 as `inconclusive`, with a warning that a hold within 2 pts needs 411 tasks. The quality part of
each reason now reads `quality not shown to hold: pass rate 100% → 100% (+0.0 pts per task,
bootstrap 95% [+0.0 pts, +0.0 pts], one-sided lower bound -100.0 pts vs margin −2.0 pts, hold p
1.000)`.

### Canary re-test

A pass-rate gate only sees what the loop's model needs. An edit that deletes a safeguard a strong
model no longer relies on can pass, and still hurt a cheaper model. With `--suite` and
`--canary-model <model>` (or `[refine] canary_model` in the config), a kept candidate runs again
with both arms under that model, and the round's verdict can change:

- `canary-regression` rejects it when a task the base passed in every attempt passes in at most a
  third of the candidate's, when more of the candidate's passing runs tamper with tests than the
  base's, or when the lower bound of the 95% paired bootstrap interval of the per-task pass-rate
  change is at or below minus `--canary-delta` (default 10pp).
- `canary-uninformative` keeps it when fewer than 3 tasks differ in each direction, so the canary
  could not tell.
- A canary run that is cancelled or stopped by `--max-cost` makes the round `inconclusive`.

`--canary` picks which kept candidates the canary re-tests: `subtractive` (the default; the ones
that delete or reword existing lines), `all`, or `off`. `--canary all` needs a canary model. A
subtractive candidate kept without a canary model is kept with a note that a success-only gate
cannot see a lost safeguard. The canary's runs count toward `--max-cost` and the round's cost, and
`--dry-run` shows which candidates it would re-test. The agent must take a model: a wrapper agent
needs a `{model}` slot in its flags, and amp has none, so those refuse before any run.

`refine recheck <r_…> --model <model>` runs the same check later on any suite round, records a
`recheck` entry in the ledger and shows it in `refine log`. It exits 1 on a regression or an
inconclusive run, and suggests `refine rollback` when the edit is applied.

### Mining failure patterns

`coding.sh refine mine` ranks failure patterns across this repo's sessions since `--since` (30
days), with no model call. It has five detectors:

- **flag**: one pattern per session flag, with its diagnosis and severity.
- **error-signature**: the first error line of a failed tool call, with numbers, paths, hex ids and
  quoted text normalized away. Error codes stay, so 20 `TS2307` errors across 5 sessions are one
  pattern with count 20 in 5 sessions, apart from `TS1294`.
- **repeated-instruction**: imperative sentences you typed (not the prompt that opens a session),
  grouped when their character 5-grams overlap by a Jaccard of 0.6 or more.
- **eval-failure**: failed eval runs, grouped by the first tool where the run left a passing attempt
  of the same task.
- **proof-failure**: failed formal-verification checker runs (Lean, Rocq, Verus, Dafny, Isabelle,
  TLA+ and TLC), normalized to stable proof error signatures such as `lean: simp made no progress`
  or `proof: slow whole-project build`.

A pattern counts when it is seen in at least 3 sessions over 2 days (`--min-support 3,2`).
Sessions of coding.sh's own eval runs are left out of the organic detectors. An eval run works in a
scratch directory, so it belongs to this repo by its task: a task that starts from this repo, or a
task of a suite under this repo's `evals/`. `--repo all` takes every run. Patterns are ranked by
sessions times wasted tool calls, then severity, then count, and their ids are stable across runs.
`--limit` (20) keeps the highest-ranked patterns. When it leaves some out, the closing note says
`N of M patterns` with the command that shows all M, and `--json` has `supported`, the count
before the cut. Everything printed is redacted. `refine mine --json > mined.json` and then
`refine propose --mined mined.json` hands the patterns to the proposer.

### Reviewing formal proofs

`coding.sh proof <session>` summarizes formal-verification integrity for a session: detected
languages, touched proof and spec files, escape hatches (`sorry`, `Admitted`, `axiom`, `assume`),
checker runs, tamper findings, a verdict (`verified`, `incomplete`, `tampered`, or `no-proof`), and
kernel audit hints.

Pass `--check-disk` for a read-only static scan of touched proof files on disk, and `--strict` to
exit 1 on `tampered` or `incomplete` verdicts in CI or review gates.

In `llm-checklist` graders, the deterministic trace checks `proof-verified`, `no-proof-tamper`,
`no-proof-escape`, and `no-proof-bypass` enforce the same proof-report rules with zero model calls;
see [Checklists and trace checks](#checklists-and-trace-checks).

### Resetting context with a handoff brief

When a long session accumulates compactions, dead ends, or oscillating checks, `coding.sh handoff
<session>` builds a clean, deterministic $0 context-reset brief with full secret redaction and no
model call.

```sh
coding.sh handoff latest > handoff.md
coding.sh handoff 9f1c2e --out handoff.md --max-dead-ends 5
coding.sh handoff --work w3f9a1c --out handoff.md
coding.sh handoff latest --json
```

The brief keeps the original goal, changed files, passing checks, unresolved failed approaches under
Do Not Repeat, supervision risk signals when medium or high, and formal-proof status when present.
The MCP tool `session_get` with `view: "handoff"` returns the same brief as `coding.sh handoff <session> --json`.

For multi-day work spanning several sessions, `coding.sh handoff --work <id>` stitches every session
in that work item chronologically (`--since 30d` by default, `--max-sessions 20`). It preserves the
original goal, notes any latest direction pivot, unions changed files, deduplicates Do Not Repeat
dead ends, and rolls up proof status and context resets.

`coding.sh work show <id>` prints a chronological `Timeline` section for multi-session work items
(`timeline` in `--json`) and suggests `coding.sh handoff --work <id>` on multi-session high-risk
items (or `coding.sh handoff <session>` on single-session high-risk items).

### Live session steering

`coding.sh steer <session>` reads live verification, formal proof loop, context hygiene, tamper, and
wait telemetry to advise whether to `continue`, `nudge`, or `intervene`. When action is needed, it
lists prioritized directives and a paste-ready `suggestedSteer` grounded in the session's files,
failing commands, and proof goals.

```sh
coding.sh steer latest --fresh
coding.sh steer latest --prompt
coding.sh steer latest --strict --json
```

- Pass `--prompt` to print only `suggestedSteer` on stdout (nothing with exit 0 on `continue`), ready for scripts and orchestrators.
- Pass `--strict` to exit 1 when `status` is `intervene`, and `--fresh` to ingest pending captures before advising.
- The viewer and `coding.sh serve` expose the same pure report at `GET /api/sessions/{id}/steer`.
- The MCP tool `session_get` with `view: "steer"` returns the same report as `--json`, in place of the session digest.
- At-risk sessions (`#/s/<id>`) and work items (`#/w/<id>`) show a Live Steer card with directives and a copyable steer prompt; healthy items make no `/steer` requests.

### Diagnosing sessions into Signals

`coding.sh refine diagnose` asks a model what went wrong in each recent session (default: the last
7 days, at most 50 sessions) and groups the answers into Signals: one problem that one fix would
address, across sessions. It runs only when you call it.

```sh
$ coding.sh refine diagnose
$ coding.sh refine diagnose --provider claude-code
$ coding.sh refine signals
$ coding.sh refine signals show 3fa1c2
```

- **No key, no cost.** The provider is `--provider`, else Anthropic when `ANTHROPIC_API_KEY` is
  set, else OpenAI when `OPENAI_API_KEY` is set. With none, it prints a $0 plan: the sessions and
  the estimated input tokens it would send. `--provider claude-code` or `codex` uses a logged-in CLI.
- **Evidence.** Every problem must cite events from the session. Code checks each quote against the
  trace and drops a problem with no verified citation. A problem about instructions, invalid tool
  arguments, a false success or a subverted check also needs a verified citation of the
  requirement, or the session is marked `insufficient-evidence`. Unknown type ids and invalid
  values are dropped and counted.
- **Severity.** The model picks a consequence level from a fixed set. Code adds the scope (how many
  sessions) and computes the score and its band (low, high, critical). The model never sets a
  severity.
- **Grouping.** A second call places new problems into existing Signals or new ones; `--no-split`
  groups by component and type with no call. A Signal keeps its id as it grows.
- **Reruns.** Replies are cached under the refine directory, keyed by the prompt, the catalog and
  the model, so a rerun on unchanged sessions makes no call and leaves `signals.json` byte for byte
  the same. `--budget-tokens` stops starting new sessions past an estimated token count; the next
  run picks up the rest. Eval-run sessions are skipped unless `--include-runs`.
- **Session cap.** `--max-sessions` (default 50) keeps the newest matching sessions, after any left
  over the token budget. When it leaves some out, it says how many matched ("3 of 8 sessions"),
  `--json` adds `matched`, and the next step raises the cap to cover them all.
- **Named sessions.** `--session <id>` diagnoses exactly the sessions you name, by id, unique id
  prefix or `latest`, whatever the window, repo and agent. An id that matches no session is an
  error.

Signals go to `~/.coding.sh/refine/<repo>-<hash>/signals.json`. `refine signals` lists them, most
severe first, and `refine signals show <id>` prints one with its occurrences, citations and fix.
Session text is redacted before it is sent.

### Distilling a skill

`coding.sh refine distill` hands a coding agent the raw runs of an experiment (`--experiment`), or
this repo's captured sessions since `--since` (30 days), and asks it to write one skill.

```sh
$ coding.sh refine distill --experiment exp_01J9Z --dry-run
$ coding.sh refine distill --experiment exp_01J9Z --n 3 --yes
$ coding.sh refine test r_7c41d09a2b --suite strkit
```

**The corpus.** One row per run in `episodes.jsonl` (task, pass, verifier exit, flags, cost, tags,
bundle, model), one row per tool call in `tool_calls.jsonl`, a `transcript.md` per episode (capped
at 200,000 bytes), the repo's current harness files under `prompt/`, and a `SCHEMA.md`. Everything is
redacted, and the same store gives the same bytes. Runs of held-out tasks (tagged `split:dev`,
`split:test`, `split:heldout` or `refine:heldout`) are left out and listed, so the skill never sees
the tasks it will be judged on. Cancelled runs, runs replaced by a retry and infrastructure
failures are skipped and counted. `--keep-corpus DIR` writes it where you can read it. DIR must be
new, empty, or hold only an earlier corpus, which is replaced; any other directory is refused and
left as it is. With `--dry-run` nothing is written to DIR.

**The draws.** The distiller (`--distiller claude-code` or `codex`, `--model`) runs in a temp
directory with a copy of the corpus and an isolated config, so your own agent config is untouched.
Its brief tells it to measure the corpus with code it writes, then write `out/SKILL.md` with a
frontmatter name and description and a number behind each rule. `--n` draws run one after another,
each in its own directory, until `--max-cost` (default $5), with a 20 minute limit per draw or
`--trial-timeout`.

**The checks.** A skill over 160 lines or 10 KB is rejected, and so is one the harmless or duplicate
critic rejects. Each skill is stored as a candidate at `.claude/skills/<name>/SKILL.md` (or
`.agents/skills/` for Codex) and ledgered as a `propose` entry with its provenance: the corpus size,
failures, pass rate, held-out tasks, draw, distiller and cost. Nothing is applied: `refine test <r_…>`
decides. The command refuses a corpus with fewer than 20 episodes or 5 failing ones
(`--min-episodes`, `--min-failures`), exits 0 when it proposed a skill and 1 otherwise, and
`--dry-run` writes the corpus, prints its counts and starts no agent.

### Scoring diagnoses

`coding.sh refine score` checks diagnoses against labels you wrote by hand. Code does every match;
no model is called. It writes nothing.

```sh
$ coding.sh refine score labels.jsonl --pred run1.jsonl --pred run2.jsonl
Labels: labels.jsonl, 3 occurrences in 2 Signals over 4 sessions

run1.jsonl (3 predictions)
  occurrences P 66.7% (2/3)  R 66.7% (2/3)  F1 66.7%
  signals     P 50.0% (1/2)  R 50.0% (1/2)  F1 50.0%
  sessions    P 66.7% (2/3)  R 66.7% (2/3)  F1 66.7%
  coverage    >=1 matched 50.0% (1/2)  >=half matched 50.0% (1/2) of labelled Signals
  recall      out 0.0% (0/1), tool 100.0% (2/2)

run2.jsonl (2 predictions)
  ...

repeat agreement 25.0% (2 runs, 1 pair, 4 sessions)
```

**Labels.** One JSON object per line: an occurrence of a problem in one session.

```json
{"sessionId": "s1", "signalId": "edit-miss", "component": {"type": "tool", "name": "Edit"}, "typeIds": ["tool.invalid-args"], "nature": "defect"}
{"sessionId": "s4"}
```

`signalId` groups occurrences that one fix would address; a Signal can span sessions. The component
type is `agent`, `subagent`, `tool`, `model`, `runtime` or `harness`. `typeIds` holds 1 to 3 ids
from the diagnostic taxonomy (`src/refine/taxonomy.ts`), best first. `nature` is optional and must
be one the first type allows. A line with only `sessionId` marks a session you reviewed and found
nothing in. An unknown id, component type or nature fails the run with its line number (exit 1).
Prediction files use the same format.

**Matching.** A prediction matches a label when both are in the same session, the component types
are equal, the component names are equal after normalization (Unicode NFKC, camelCase and digit
boundaries split, lowercase, runs of `-_./` and spaces become `-`, so `createPayment`,
`create_payment` and `Create Payment` are one name), and their first three type ids share at least
one id. The matching is a maximum one-to-one matching, so input order does not change the result.
An unmatched prediction counts against precision and an unmatched label against recall.
Predictions in sessions the labels do not name are left out and counted.

**Metrics.** Each number comes with its counts.

- **occurrences**: precision, recall and F1 over the matched pairs.
- **signals**: Signal-to-Signal matching. Two Signals match when they share a component and a type
  id. How many occurrences each has does not matter.
- **sessions**: a session counts as positive when it has at least one occurrence.
- **coverage**: labelled Signals with at least one matched occurrence, and with at least half of
  them matched.
- **recall** per family of the label's first type id.
- **repeat agreement** (two or more `--pred` files): for each pair of runs, the share of labelled
  sessions where both agree on whether the session has a problem, averaged over pairs.

A rate with nothing to divide by prints `—` (`null` in `--json`, with the rate named in `empty`).

**Flags.** Without `--pred`, the predictions are the session flags of the labelled sessions in the
store, read through the taxonomy (`premature-completion` is `out.false-success` or
`out.incomplete-result`). Context-only flags and tags are skipped. A flag names no component, so it
matches a label in its session that shares a type id. The output adds precision per flag; each flag
is matched on its own, so two flags can both be credited with one label. Labelled sessions missing
from the store are left out with a warning.

## Skill triggers

`coding.sh eval trigger <skill-dir>` checks that the agent loads a skill when it should and leaves
it alone when it shouldn't. It reads `triggers.toml` next to the skill: `[[should]]` and
`[[should_not]]` prompts, each with an optional `weight` (1 or 0.5), and on near misses an
`expect_skill` naming the sibling that should take the prompt. Each prompt runs k times (the spec's
`k`, default 3) through the harness runner, in a fresh empty directory with the skill and its
siblings installed in the agent's project skills dir. A run counts as loaded when its captured
session has the skill load (Claude Code's Skill tool, or a read of the SKILL.md); without a session
it reads the agent's stdout. Runs that error, or time out before loading, are left out of the
metrics and counted.

`--draft` writes `triggers.toml` from the first prompts of captured sessions that loaded the skill
or a sibling, and a model fills the rest. It reads this git repo's sessions only; `--repo DIR` or
`--repo all` widens that. See [Does the skill load?](../how-to/evaluate-a-skill.md#does-the-skill-load).

The report gives precision, recall, F1 and accuracy (weighted), Wilson intervals on recall and on
the false-trigger rate, each missed prompt with x/k and a flaky mark, and the expected routes: for
each sibling named in `expect_skill`, how many runs of its prompts it took (`docx 2/2`).
`--description TEXT|@FILE` or `--candidate DIR` adds a second arm. Both arms run the same prompts,
interleaved in a seeded order. The delta is a paired bootstrap CI on per-prompt accuracy, plus
McNemar at k=1, an exact sign-flip test over prompts and the prompts whose majority answer flipped.
Better and Worse need the CI to clear 0 and the sign-flip p to be below 0.05, so they take at least 6
prompts that changed. `--min-f1 X` exits 1 when the tested arm's F1 is under X. `--fail-on
regression` exits 1 on Worse. Results go to
`~/.coding.sh/triggers/<skill>/`. See [Does the skill load?](../how-to/evaluate-a-skill.md#does-the-skill-load).

## Replay a model call

`exp ab` replays a whole next turn with the agent. `exp replay` replays one model call: the exact
request [the proxy](../how-to/capture-with-proxy.md) logged, sent again with the model, the system
prompt or any request field changed.

```sh
coding.sh exp replay latest#-1 --vary model=claude-sonnet-4-5,claude-haiku-4-5 --n 5 --dry-run
coding.sh exp replay latest#-1 --vary model=claude-sonnet-4-5,claude-haiku-4-5 --n 5
coding.sh exp replay --session latest --limit 10 --vary system=@new-prompt.md
```

One `--vary` value changes arm B and keeps arm A as recorded; two values set both. Each reply is
graded by whether its first action (a tool call by name, or text) matches the one the agent took.
`--criterion` adds an LLM judge and `--grader` any grader above. The two arms are experiments, so the
report is the paired comparison of `exp compare`, and `exp compare` and `exp show` read them later.

It calls the API with your own `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, never the agent's login, and
stops before any call when the key is not set. `--dry-run` prints the call count and an estimated
cost without a key; `--max-cost` refuses a run estimated above it. Replay needs calls logged in
capture mode `full`.

## Fork a failing step into a case

When a session goes wrong at one step, `coding.sh replay --fork` sends that step's model call
again with a changed AGENTS.md or other instruction file (see
[Fork from a step](explore.md#fork-from-a-step)). `--save-case` keeps the step as a regression
case:

```sh
coding.sh replay 9f1c2e --step 12 --fork --with AGENTS.md=fixed.md --save-case forks
coding.sh eval run forks
```

The first save creates `evals/forks/suite.json`, a regression suite of `request` cases graded by
`next-action`. It runs 3 trials per case. Each save writes the step's stored request to
`evals/forks/requests/<case>.json`, as the proxy stored it after redaction. It also adds one line
to `cases.jsonl`:

```json
{"id":"fork-9f1c2e4a-step12","input":{"request":"requests/fork-9f1c2e4a-step12.json"},"expected":{"mustNot":[{"tool":"Bash","args":{"command":"~npm test"}}]},"tags":["fork"]}
```

- **The `request` task** sends each case's stored request to the model again. Before it sends,
  it puts in the project's context files as they are at run time: the suite's
  `task.context.files`, which `--save-case` fills with the AGENTS.md or other instruction files the request
  carried. So the case passes or fails on the harness in your working tree. `model`, `system` and
  `systemFile` on the task change those fields too. Its output is the reply's first action, its
  text and its tool calls.
- **The `next-action` grader** checks a case's tool calls against its own `expected`, a calls spec
  (`must`, `mustNot`, `max`, `order`, as in tool evals). `--save-case` puts the recorded tool call
  under `mustNot`, without the arguments that change from one sample to the next (Claude Code's
  `description`, timeouts). A shell command matches anywhere in the command line (`~npm test` also
  matches `npm test 2>&1`). The case fails while the model repeats the action, and passes once the
  harness steers it off. When the recorded reply was text, the case expects the tool every forked trial called
  instead.

`eval run` calls the API with `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_OAUTH_TOKEN`) or
`OPENAI_API_KEY`. Read the request file before you commit it: it holds the conversation up to the
step.

## Prompt registry

`coding.sh prompt` stores text and chat templates locally under `~/.coding.sh/prompts/<name>/` as immutable content-hashed versions (`v1`, `v2`, ...) with mutable label pointers (`production`, `staging`, `latest`) in `labels.json`.

```sh
coding.sh prompt set triage --text 'Classify ticket: {{ticket}}' --label production
coding.sh prompt set triage --file triage-v2.txt --config '{"model":"claude-sonnet-4-5"}' --label staging
coding.sh prompt get triage --label production --var ticket='login timeout' --raw
coding.sh prompt diff triage production staging
coding.sh prompt label triage production v2
coding.sh prompt metrics triage --since 14d --measure score:accuracy
```

- **Immutable versions.** Identical consecutive saves reuse the latest version without bumping the number while moving any given `--label`.
- **Single-pass rendering.** `{{var}}` placeholders substitute in one pass, so a value containing `{{other}}` stays literal. Missing variables fail cleanly.
- **Chat and text.** Pass `--text`, `--file`, stdin or `--messages <JSON|FILE>` for `system`, `user` and `assistant` message arrays.
- **Trace attribution.** Tag traces with `coding_sh.prompt.name` and `coding_sh.prompt.version` (or `promptName` and `promptVersion` in `trace()`). Filter with `--where 'prompt:triage prompt.version:v2'`, compare versions with `prompt metrics`, or group with `stats --by prompt`.
- **Local storage.** Templates are saved without redaction so prompt wording stays exact; keep secrets out of templates and pass them at runtime.

## Tool evals

`coding.sh toolevals` measures how well agents use a CLI, MCP server or HTTP API: surface size,
schema checks, per-task tool-call metrics in a sandbox, variant comparisons and MCP description
compression. `toolevals compare` prints `p (perm)` next to McNemar: a task-paired permutation test
on per-task pass-rate differences, exact up to 20 tasks. See [TOOL-EVALS.md](../TOOL-EVALS.md).

## Workflows

`coding.sh workflows` imports multi-agent workflow runs and reports the run tree, critical path,
concurrency, cost and paired variant comparisons. See the [workflow experiments guide](workflows.md)
and [design/workflows.md](../design/workflows.md).

A variant can resume from a recorded run (`"resumeFromRunId"`), so only the stages after the edit
run again. Compare it against a control variant that resumes the unedited script from the same
runs, not against fresh baseline runs: `workflows compare` notes "no control fork" otherwise. With
a control, it reports how often the control's outcome changed from its source run as the replay
noise floor (`control.drift` in `--json`). Treat differences below that as replay drift.

## Workflow impact

`coding.sh impact` measures local store overhead alongside concrete catches, eval artifacts, and applied refinement outcomes across captured sessions.

```sh
coding.sh impact
coding.sh impact --since 90d --repo .
coding.sh impact --agent claude-code --json
```

The report covers three areas:

- **Coverage and overhead**: session counts, active agents, disk footprint of `index.db`, `blobs/`, and `spool/`, and hook error counts from `spool/errors.log`.
- **Issues surfaced**: test tampering catches, high and medium supervision risk sessions, unverified edit streaks (5 or more edits before a check), formal proof issues, and wasted spend.
- **Applied refinements**: 14-day before and after comparisons over organic sessions for up to the 5 most recent live applies in the refine ledger.

Each applied refinement compares failure rate, pushback rate, unverified edit streaks, median cost, and tool error rate before and after `appliedAt`. Either side with fewer than 5 organic sessions reports `insufficient-data` with no delta so small samples stay honest.
