# Trace analytics by workload

A trace of an agent run has no single unit: a question may be about a session, turn, model call,
tool call, file change or test run. This guide gives five workloads their commands and SQL, and
says what coding.sh leaves to you.

Each workload asks different questions of the same traces, so each needs a different unit.

## The units

| Unit | Where it is | One row |
|---|---|---|
| Session | `coding.sh sessions`, the `sessions` table | One agent run. A subagent's work is a child session. |
| Turn | the `turns` view | A person's prompt and everything until the next one. |
| Model call | the `llm_calls` view | One model call, with tokens, cost and timing. |
| Tool call | the `tool_calls` view | A tool's start and end, paired on the tool use id. |
| File change | the `file_changes` view | One file that one edit touched. |
| Test run | the `tests` view | One test run a tool call made, with passed and failed counts. |

The views join on `session_id` and `turn`. Tool calls, file changes and test runs also share
`tool_use_id`. One session, split into its turns:

```sh
coding.sh sql "SELECT t.turn, t.prompt, t.llm_calls, t.tool_calls,
  (SELECT count(*) FROM file_changes f WHERE f.session_id = t.session_id AND f.turn = t.turn) AS file_changes,
  (SELECT count(*) FROM tests x WHERE x.session_id = t.session_id AND x.turn = t.turn) AS test_runs
FROM turns t WHERE t.session_id = '11111111-2222-4333-8444-555555555555'"
```

```text title=output
turn  prompt                                          llm_calls  tool_calls  file_changes  test_runs
1     Add a sum function in sum.js and run the tests  5          4           2             1
2     Thanks!                                         1          0           0             0
```

`coding.sh sql --schema` lists every column, and [Derived views](../reference/query.md#derived-views)
explains each one.

To run a query like this again, save it with `:session` in place of the id and give the id with
`--param` ([Saved queries](../reference/query.md#saved-queries)).

Counting and joining fit SQL: cost per turn, failed calls per tool, test runs after an edit. Reading
a run in order does not. To see what the agent read, why it took a step and what a tool printed,
read the session with `coding.sh show` (`--turn N` for one turn), an evidence folder or a
trajectory.

The views hold short text: `turns.prompt` keeps the first 100 characters. The whole text is in the
blob store, and `export` reads it back.

What the agent changed matters as much as what it said. coding.sh keeps each file change, each
test run, the full tool output in blobs, and the commit each session started from. A session it
records live gets a snapshot of the working tree when it ends; `coding.sh run` also takes one
before the agent starts. [Privacy and redaction](../guides/privacy.md#what-is-stored-and-where) lists what is kept
and where.

Each section below ends with what coding.sh does not do for that workload.

## Before you start

- coding.sh has captured sessions ([Quickstart](https://coding.sh/docs/quickstart)).
- The examples run on coding.sh's test fixtures: Claude Code and Codex sessions in `/work/demo`.
  Your IDs and numbers will differ.
- Run each `sql` block below with `coding.sh sql "<query>"`. It prints a table in a terminal and
  tab-separated values when piped. `--csv` prints CSV and `--json` prints one document.
- `sql` reads the SQLite index only. With a Postgres or ClickHouse store, use `coding.sh export` or
  the database's own client.

## Train models

- **Question:** which runs should a model learn from, written in a shape a trainer reads?
- **Unit:** the session, as one trajectory per line.

Export every session as ATIF, with a manifest:

```sh
coding.sh export trajectories --out train/
jq '{format, where, counts}' train/manifest.json
```

```text title=output
/work/demo/train
  Exported 19 trajectories (atif)
{
  "format": "atif",
  "where": null,
  "counts": {
    "selected": 19,
    "exported": 19,
    "skipped": 0,
    "cut_fields": 0
  }
}
```

Export only clean runs in OpenAI's chat fine-tuning shape. `tests.failed:0` keeps sessions whose
last test run passed:

```sh
coding.sh export trajectories --format openai --where 'tests.failed:0 tool.errors:0' > clean.jsonl
jq -c '{first: .messages[0], metadata}' clean.jsonl
```

```text title=output
  Exported 1 trajectory (openai)
{"first":{"role":"user","content":"Fix the failing test"},"metadata":{"session_id":"0193aaaa-1111-7222-8333-444455556666","agent":"codex","model":"gpt-5.5","started_at":"2026-11-01T10:00:00.000Z","ended_at":"2026-11-01T10:00:09.600Z","turns":1,"tool_calls":5,"tool_errors":0,"tests_passed":6,"tests_failed":0,"files_changed":1,"flags":["compaction"],"cost_usd":0.027450000000000002,"compactions":[{"message_index":9}]}}
```

`metadata` is not an OpenAI field. For a trainer that accepts only OpenAI's keys, drop it with
`jq -c 'del(.metadata)' clean.jsonl > train.jsonl`. For a repeatable random pick, pass
`--sample 200 --seed 1`; the manifest records the seed.

Every string goes through your `[capture]` redaction rules when you export, with the secret rules
always on. A rule added after capture still applies. With this in `~/.coding.sh/config.toml`:

```toml
[capture]
redactPatterns = ["datatool"]
```

```sh
coding.sh export trajectories --format openai --where 'flag:unapproved-action' > unapproved.jsonl
jq -c '.messages[0]' unapproved.jsonl
```

```text title=output
  Exported 1 trajectory (openai)
{"role":"user","content":"[redacted:pattern] stopped working, can you fix it?"}
```

The index still holds the text as it was captured. Only the export is redacted again.

A text whose blob is gone stays the short preview the event kept, which ends in the clip mark `…`.
`coding.sh gc` removes tool output blobs older than `retention.toolOutputDays` (90 by default).
Exporting after gc removed three of them:

```text title=output
  Exported 19 trajectories (atif); 3 texts still cut (gc removed the blobs with the whole text)
```

`counts.cut_fields` in the manifest gives the total, and each `exported` entry with a cut text has
its own `cut_fields`. ATIF marks each such step, tool call or result with
`extra.coding_sh.cut: true`; the openai format counts them in `metadata.cut_fields`. Export before
gc runs, or raise `retention.toolOutputDays`, to keep whole texts.

To read what went into a set as plain files first, write an [evidence folder](#review-quality) for
the same filter: `coding.sh export --evidence check/ --where 'tests.failed:0 tool.errors:0'`.

coding.sh writes ATIF and OpenAI chat lines only. Any other trainer format needs a conversion of
your own. See [Training trajectories](../reference/query.md#training-trajectories) for every field.

## Build datasets and evals

- **Question:** which runs make good test cases, and how do they become a dataset?
- **Unit:** the session, as one case. For a repo task, the session plus the repo at its start.

Pick sessions with SQL. Here, sessions whose last test run had failures:

```sh
coding.sh sql "SELECT t.session_id, t.runner, t.passed, t.failed FROM tests t
  WHERE t.ts = (SELECT max(x.ts) FROM tests x WHERE x.session_id = t.session_id) AND t.failed > 0"
```

```text title=output
session_id                            runner  passed  failed
0193cccc-1111-7222-8333-444455556666  pytest  3       1
11111111-2222-4333-8444-555555555555  vitest  3       1
```

Save the query, then pass it to `dataset add` as
[`sql:<name>`](../reference/query.md#sqlname-in-a-query), which works in any `--where`. It
matches the sessions in the query's `session_id` column:

```sh
coding.sh sql --save last-test-red "SELECT t.session_id FROM tests t
  WHERE t.ts = (SELECT max(x.ts) FROM tests x WHERE x.session_id = t.session_id) AND t.failed > 0"
coding.sh dataset add red-tests --where 'sql:last-test-red' --split test
```

```text title=output
  Matched 2 sessions; 2 new cases
  No new case has a label: a session's categorical and boolean scores become its case's labels
✓ red-tests: 2 cases
red-tests@c388991b14d98ee7
```

A query that also returns `prompt_event_id` picks turns: with `--grain turn`, a top-level
`sql:<name>` keeps only the turns it returns.

```sh
coding.sh sql --save failing-turns "SELECT session_id, prompt_event_id FROM turns WHERE tool_errors > 0"
coding.sh dataset add failing-turns --grain turn --where 'sql:failing-turns'
```

To pick by query keys instead of SQL, `dataset mine` takes the same `--where` and adds quality and
near-duplicate filters. `--dry-run` shows what it would keep:

```sh
coding.sh dataset mine clean --where 'tests.failed:0' --exclude-flagged --dry-run
```

```text title=output
Matched 1 session: 1 kept, 0 dropped
  Dry run: nothing written
```

A filter you use in several steps can be saved once as a view. `view:<name>` in any `--where`
stands for its query and joins the other terms, so the dataset, the labels and the stats read the
same sessions:

```sh
coding.sh views save red-tests --where 'tests.failed>0'
coding.sh dataset add red-tests --where 'view:red-tests' --split test
coding.sh judge label failure-mode --where 'view:red-tests since:7d' --categories setup,logic,flaky
coding.sh stats --where 'view:red-tests agent:codex'
```

See [`view:<name>` in a query](../reference/query.md#viewname-in-a-query).

For coding agents, `coding.sh eval candidates` ranks sessions to replay as repo tasks, and
`coding.sh eval init --sessions` writes the suite. Both need sessions captured in a git repo,
with the repo's state at their start. [Turn failed runs into evals](session-to-eval.md) walks
through both.

A case's input is the session's first prompt. coding.sh does not know the right answer for a case
made from a session: the agent's last reply is kept in the case's metadata as `output`, so grade
these cases with a judge or a `command` grader.

## Review quality

- **Question:** which runs went wrong, and at which step?
- **Unit:** the session to triage, then the tool call, the file change and the test run.

Start from the flags:

```sh
coding.sh sessions --where is:flagged
coding.sh sessions --facets flag
```

```text title=output
ID                                    AGENT        STARTED      DURATION  TURNS  TOOLS         TITLE
a02db658-05c8-4147-9d3b-1bceaf81e223  claude-code  Dec 2 17:54  18s       1      1             What files are here?
0e2d914e-f383-4ebe-9296-48220ed3ed73  claude-code  Nov 9 05:25  370ms     1      5 (1 failed)  datatool stopped working, can you fix it?
61d9dae2-ad59-4cd4-9234-6ddfc6d1f1a7  claude-code  Nov 8 19:37  2.1s      3      2             What files are here?
f3205161-efab-4b61-bb5e-4f1195467e35  claude-code  Nov 8 07:03  4.5s      1      1             Print the numbers.
cd0185b0-305a-4df2-92fa-6fc6caffdb55  claude-code  Nov 7 20:48  3.3s      2      10            Tidy notes.txt and greet.
11111111-2222-4333-8444-555555555555  claude-code  Nov 1 10:00  31s       2      4 (1 failed)  Add a sum function in sum.js and run the tests

  6 of these 6 sessions are flagged (api-stall 2, unapproved-action 1, llm-error 1). See what to fix first and the line that fixes it:
    coding.sh improve
FLAG             SESSIONS
compaction       3
hook:settings    3
hook:unknown     3
api-stall        2
hook:plugin      2
cache:low        1
llm-error        1
model:fallback   1
model:switch     1
no-verification  1
```

A flag with a colon, such as `hook:settings`, is a tag, not a failure. Open one session to see the
step:

```sh
coding.sh show 11111111
```

```text title=output
Add a sum function in sum.js and run the tests
  Session       11111111-2222-4333-8444-555555555555
  Agent         claude-code  2.1.300  claude-opus-4-5
  Repo          /work/demo
  Turns         2, 4 tool calls (1 failed), 1 file changed
  Flags         premature-completion
  Verify        1 check (1 failed, median 2.0s); 1 unverified at end

   +4.6s  tool        Bash npx vitest run  failed 2.0s
   +4.6s  tests       3 passed, 1 failed
   +5.5s  tool        Edit /work/demo/sum.js  ok 100ms
   +5.5s  file        modify sum.js
   +9.8s  assistant   Done: sum.js now coerces inputs and all tests pass.
```

The output above keeps the lines that matter here. The agent edited `sum.js` after the failed run,
ran nothing after the edit, and said all tests pass.

Failed tool calls per turn:

```sql
SELECT session_id, turn, count(*) AS failed_calls, group_concat(tool) AS tools
FROM tool_calls
WHERE ok = 0
GROUP BY session_id, turn
ORDER BY failed_calls DESC, session_id
```

```text title=output
session_id                            turn  failed_calls  tools
0193cccc-1111-7222-8333-444455556666  1     1             shell
0e2d914e-f383-4ebe-9296-48220ed3ed73  1     1             Bash
11111111-2222-4333-8444-555555555555  1     1             Bash
11ca04d8-6d0e-4f00-86fc-d2cead23134d  2     1             Bash
557dbd37-5f0f-4dfc-8ddb-a90b5013856a  1     1             Bash
```

Each edit, with the test runs after it and the failures in the last of them:

```sql
SELECT f.session_id, f.turn, f.path, f.op, f.tool,
  (SELECT count(*) FROM tests x WHERE x.session_id = f.session_id AND x.ts > f.ts) AS test_runs_after,
  (SELECT x.failed FROM tests x WHERE x.session_id = f.session_id AND x.ts > f.ts
    ORDER BY x.ts DESC LIMIT 1) AS last_failed
FROM file_changes f
ORDER BY f.session_id, f.ts
```

```text title=output
session_id                            turn  path         op      tool         test_runs_after  last_failed
0193aaaa-1111-7222-8333-444455556666  1     src/math.ts  modify  apply_patch  1                0
11111111-2222-4333-8444-555555555555  1     sum.js       add     Write        1                1
11111111-2222-4333-8444-555555555555  1     sum.js       modify  Edit         0
cd0185b0-305a-4df2-92fa-6fc6caffdb55  1     notes.txt    modify  Bash         0
cd0185b0-305a-4df2-92fa-6fc6caffdb55  1     gen.txt      add     Bash         0
cd0185b0-305a-4df2-92fa-6fc6caffdb55  1     out.txt      add     Bash         0
```

`tests` holds the runs coding.sh could read counts from. A check with no counts, such as `tsc` or
`eslint`, is not a row there, but it still clears `no-verification`. [Check that your agent
verified its work](verify-agent-work.md) lists what counts as a check.

To hand a session to a reviewer or a model as files, write an evidence folder:

```sh
coding.sh export --evidence review/ --where 'flag:premature-completion'
```

```text title=output
/work/demo/review
  Wrote 1 session, 8 files
```

```text title=review/
index.md
11111111-2222-4333-8444-555555555555/index.md
11111111-2222-4333-8444-555555555555/session.json
11111111-2222-4333-8444-555555555555/events.jsonl
11111111-2222-4333-8444-555555555555/tools/0001-write.txt
11111111-2222-4333-8444-555555555555/tools/0002-bash.txt
11111111-2222-4333-8444-555555555555/tools/0003-edit.txt
11111111-2222-4333-8444-555555555555/tools/0004-agent.txt
```

Each session's `index.md` has its stats and a timeline that links every tool call to its file.
See [Evidence folders](../reference/query.md#evidence-folders).

Flags and test counts come from what the agent ran. coding.sh does not run your tests or decide
whether a change was right; for that, run an eval with a verifier.

## Build products and agents

- **Question:** where do cost and time go, per turn, per model and per tool?
- **Unit:** the turn and the model call, with the tool call for time.

The most expensive turns:

```sql
SELECT session_id, turn, llm_calls, tool_calls, tool_errors, input_tokens, output_tokens,
  round(cost_usd, 4) AS cost_usd
FROM turns
ORDER BY cost_usd DESC
LIMIT 5
```

```text title=output
session_id                            turn  llm_calls  tool_calls  tool_errors  input_tokens  output_tokens  cost_usd
90d4f087-a6f7-4c6d-b9a1-8056df4700e8  1     3          1           0            75886         7074           0.8873
cd0185b0-305a-4df2-92fa-6fc6caffdb55  1     10         9           0            400           300            0.2298
3237ea33-26be-4229-b1c2-c8fb71d0b32c  1     4          2           0            160           120            0.1002
61d9dae2-ad59-4cd4-9234-6ddfc6d1f1a7  2     2          1           0            80            60             0.0902
61d9dae2-ad59-4cd4-9234-6ddfc6d1f1a7  3     2          0           0            80            60             0.0707
```

Tokens, cost and latency per model. `ttft_ms` is the time to the first token, when the capture
records it:

```sql
SELECT model, count(*) AS calls, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
  round(sum(cost_usd), 4) AS cost_usd, round(avg(duration_ms)) AS avg_ms, max(duration_ms) AS max_ms,
  round(avg(ttft_ms)) AS avg_ttft_ms
FROM llm_calls
GROUP BY model
ORDER BY cost_usd DESC
```

```text title=output
model              calls  input_tokens  output_tokens  cost_usd  avg_ms  max_ms  avg_ttft_ms
claude-fable-5-2   1      75646         7014           0.8857
claude-sonnet-4-5  51     3800          1501           0.539     292     3150    232
claude-opus-5-5    4      160           120            0.1366    21      32      21
claude-opus-4-8    2      80            60             0.0902    7       7       7
claude-opus-4-5    6      1390          265            0.0439    933     1500    883
gpt-5.5            3      2300          240            0.0275    843     1050    695
gpt-5              9      2040          260            0.0052    220     1000    113
gpt-5.5-mini       2      1100          55             0.0011    340     380     330
claude-haiku-4-5   2      620           32             0.0008    1250    1600    1250
```

The tool mix, with errors and time:

```sql
SELECT tool, count(*) AS calls, sum(ok = 0) AS errors, round(avg(duration_ms)) AS avg_ms,
  max(duration_ms) AS max_ms
FROM tool_calls
GROUP BY tool
ORDER BY calls DESC
LIMIT 8
```

```text title=output
tool               calls  errors  avg_ms  max_ms
Bash               19     4       1036    11630
Read               14     0       108     585
exec_command       5      0       460     2100
Agent              4      0       788     3000
spawn_agent        1      0       100     100
shell              1      1       800     800
mcp__docs__search  1      0       300     300
apply_patch        1      0       200     200
```

Where a turn's time went, split into model calls and tool calls:

```sql
SELECT t.session_id, t.turn, t.ended_at - t.started_at AS turn_ms,
  (SELECT round(sum(l.duration_ms)) FROM llm_calls l WHERE l.session_id = t.session_id AND l.turn = t.turn) AS model_ms,
  (SELECT round(sum(c.duration_ms)) FROM tool_calls c WHERE c.session_id = t.session_id AND c.turn = t.turn) AS tool_ms
FROM turns t
ORDER BY turn_ms DESC
LIMIT 5
```

```text title=output
session_id                            turn  turn_ms  model_ms  tool_ms
11111111-2222-4333-8444-555555555555  1     23000    4600      5200
a02db658-05c8-4147-9d3b-1bceaf81e223  1     17815    2765      11630
0193aaaa-1111-7222-8333-444455556666  1     9490     2530      4700
f3205161-efab-4b61-bb5e-4f1195467e35  1     4514     2242      75
90d4f087-a6f7-4c6d-b9a1-8056df4700e8  1     4343     3758      585
```

Calls can overlap, and a turn also holds time spent in neither, so the two sums can add up to more
or less than `turn_ms`. `coding.sh show` prints p50 and p95 model call time for one session, and
`coding.sh stats --by model --since 30d` prints the p95 per model. [Track cost and
tokens](track-cost.md) covers cost by agent, repo and day.

Traces show how the agent did on the tasks people happened to give it, so two models in them did
not get the same tasks. [Compare models on your own sessions](compare-models.md) puts them side by
side with 95% intervals. To run two setups on the same tasks, see [Compare two agents on your
repo](compare-agents.md).

## Audit changes

- **Question:** which session wrote a change, what was hidden, and what is kept?
- **Unit:** the commit and the file change, traced back to the session.

Inside a git repo, `coding.sh attribution` matches each commit's added lines to the session that
wrote them, and `coding.sh blame` does it for one file:

```sh
coding.sh attribution
coding.sh blame sum.js
```

```text title=output
1 commit since Nov 1 09:50: 3 of 3 added lines by 1 session (100%)

COMMIT    DATE         AGENT LINES  SESSIONS              SUBJECT
013e52e4  Nov 1 10:05  3/3          11111111 claude-code  feat: add sum

sum.js at 013e52e4: 3 of 3 lines by 1 agent session

1  013e52e4  11111111 claude-code  export function sum(a, b) {
2  013e52e4  11111111 claude-code    return Number(a) + Number(b);
3  013e52e4  11111111 claude-code  }

SESSION                               AGENT        MODEL            LINES
11111111-2222-4333-8444-555555555555  claude-code  claude-opus-4-5  3
```

Without git, `file_changes` names the session, agent and model behind each file:

```sql
SELECT f.path, f.op, f.tool, s.id AS session_id, s.agent, s.model
FROM file_changes f
JOIN sessions s ON s.id = f.session_id
ORDER BY f.path, f.ts
```

```text title=output
path         op      tool         session_id                            agent        model
gen.txt      add     Bash         cd0185b0-305a-4df2-92fa-6fc6caffdb55  claude-code  claude-sonnet-4-5
notes.txt    modify  Bash         cd0185b0-305a-4df2-92fa-6fc6caffdb55  claude-code  claude-sonnet-4-5
out.txt      add     Bash         cd0185b0-305a-4df2-92fa-6fc6caffdb55  claude-code  claude-sonnet-4-5
src/math.ts  modify  apply_patch  0193aaaa-1111-7222-8333-444455556666  codex        gpt-5.5
sum.js       add     Write        11111111-2222-4333-8444-555555555555  claude-code  claude-opus-4-5
sum.js       modify  Edit         11111111-2222-4333-8444-555555555555  claude-code  claude-opus-4-5
```

Redaction runs at ingest, before the index, the blobs or a sink, and each session counts what it
replaced in `stats.redactions`. Here the store was ingested with `redactPatterns = ["datatool"]`:

```sh
coding.sh sql "SELECT id, title, json_extract(stats, '$.redactions') AS redactions FROM sessions
  WHERE json_extract(stats, '$.redactions') IS NOT NULL"
coding.sh sessions --flag secret:exposed
```

```text title=output
id                                    title                                                redactions
0e2d914e-f383-4ebe-9296-48220ed3ed73  [redacted:pattern] stopped working, can you fix it?  {"pattern":8}
557dbd37-5f0f-4dfc-8ddb-a90b5013856a  [redacted:pattern] stopped working. What's wrong?    {"pattern":7}
  No sessions
```

`secret:exposed` marks a session where redaction replaced a vendor token: the agent and its model
provider saw it, so rotate it. None of these fixtures has one.

An export with `--out <dir>` writes a manifest of what left the store. It also records the
coding.sh version and when the export ran:

```sh
coding.sh export trajectories --where 'flag:unapproved-action' --out audit/
jq -c '{where, filters, counts, exported}' audit/manifest.json
```

```text title=output
/work/demo/audit
  Exported 1 trajectory (atif)
{"where":"flag:unapproved-action","filters":{},"counts":{"selected":1,"exported":1,"skipped":0,"cut_fields":0},"exported":[{"session_id":"0e2d914e-f383-4ebe-9296-48220ed3ed73","agent":"claude-code"}]}
```

`coding.sh attribution export` writes [Agent Trace](https://agent-trace.dev) records for other
tools; see [See which agent session wrote each commit](attribute-commits.md).

Working-tree snapshots under `~/.coding.sh/repos/` are not redacted, and `coding.sh purge` does not
rewrite them. [Privacy and redaction](../guides/privacy.md) lists what is stored and how to remove a
leaked value.

## Summary

| Workload | Unit | Start with |
|---|---|---|
| Train models | Session, as one trajectory | `coding.sh export trajectories --format openai --out train/` |
| Build datasets and evals | Session, as one case | `coding.sh dataset add <name> --session <id>` |
| Review quality | Session, then tool call, file change and test run | `coding.sh sessions --where is:flagged`, then `coding.sh show <id>` |
| Build products and agents | Turn and model call | `coding.sh sql "SELECT * FROM turns ORDER BY cost_usd DESC LIMIT 5"` |
| Audit changes | Commit and file change | `coding.sh attribution` |

## Next steps

- [Query reference](../reference/query.md): query keys, `sql`, the derived views and `export`.
- [Turn failed runs into evals](session-to-eval.md): cases and repo tasks from sessions.
- [Check that your agent verified its work](verify-agent-work.md): the verification flags.
- [See which agent session wrote each commit](attribute-commits.md): attribution and Agent Trace.
- [Privacy and redaction](../guides/privacy.md): what is stored, and redaction rules.
