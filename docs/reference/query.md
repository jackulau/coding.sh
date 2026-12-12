# Query language

Every `--where` key, operator and facet that sessions, usage, stats and the viewer's filter bar
accept, with examples.

`--where` takes space-separated terms. Every term must match, and a leading `-` negates one. The
same query works in `coding.sh sessions`, `search`, `usage`, `stats`, `export`, the viewer's filter
bar, the viewer API and the MCP tools. For SQL over the index, see [`coding.sh sql`](#codingsh-sql).

## Filter with `--where`

```sh
coding.sh sessions --where 'agent:codex cost>0.5 since:7d'
coding.sh sessions --where 'tool:Bash ok:false -flag:compaction'
coding.sh sessions --where '(model:claude-* OR provider:openai) has:tests sort:-cost limit:5'
coding.sh search migration --where 'agent:codex kind:tool.end'
coding.sh usage --by model --where 'repo:coding-sh tool:Bash'
coding.sh export events --where 'agent:codex tool.errors>0' > events.jsonl
coding.sh stats --where 'score.helpful@human:false since:7d'
```

### Operators

| Form | Means | Example |
|---|---|---|
| `key:value` | The key has this value. Exact text matches are case-sensitive; `*` wildcards, `title` and `error` ignore ASCII case. | `agent:codex` |
| a space | Both terms match. | `agent:codex tool:Bash` |
| `OR` | Either side matches. Upper case only. | `agent:codex OR agent:gemini` |
| `( )` | Groups terms. | `(model:claude-* OR provider:openai) has:tests` |
| `-` | Negates a term or a group. | `-flag:compaction`, `-(agent:codex tool:Bash)` |
| `a,b` | Either value. | `agent:codex,gemini` |
| `*` | A wildcard in a text value, quoted or not. Inside quotes, `\*` is a literal star and `\\` a backslash. | `model:claude-*`, `title:"fix \*"` |
| `>` `>=` `<` `<=` | Compares a number. `:` means equal. | `turns>=20` |
| `a..b` | A range, both ends included. | `turns:3..5` |
| `k` `M` `B` | Scale a count. | `tokens>1M` |
| `30s` `10m` `2h` | A duration needs a unit. | `duration>10m` |
| `$` | A cost may start with `$`. | `cost>$0.5` |
| `"…"` | A value with spaces. | `title:"fix the build"` |
| a bare word | Searches prompts, replies, tool calls and errors. Every word must match within one event. A bare word needs a letter or a digit; for symbols only, use `coding.sh search` (SQLite store only). | `timeout` |

`sort:` and `limit:` set the order and the row count, and go at the top level only. A query is at
most 2,000 characters.

`--where` given more than once joins the queries with AND, as if written in one. A later `sort:` or
`limit:` wins, and every bare word must match within one event.

Session keys test the session. Event keys test its events: a session matches when one of its
events matches, and event keys in one group must match the same event. So `tool:Bash ok:false` is
a failed Bash call, and `-tool:Bash` means no Bash call at all. In `coding.sh search`, event keys
test each hit.

### Session keys

| Key | Level | Matches | Example |
|---|---|---|---|
| `agent` | session | Agent id, or the service name of an SDK or OpenTelemetry app | `agent:codex` |
| `model` | session | Main model | `model:claude-sonnet-*` |
| `provider` | session | Model provider | `provider:anthropic` |
| `repo` | session | Repo root path, or its name (else the working directory's name). A session in a worktree also matches its main repo's path and name. On Windows a typed path gets an upper-case drive letter and backslashes (`c:/w/demo` is `C:\w\demo`), the spelling stored roots have; type the long name, not an 8.3 short name | `repo:coding-sh` |
| `launch` | session | `headless` (`claude -p`, an SDK, `codex exec`) or `interactive` | `launch:headless` |
| `prompt` | session | Prompt name attributed to the session (`prompt_name` / `coding_sh.prompt.name`) | `prompt:triage` |
| `prompt.version` | session | Prompt version attributed to the session (`prompt_version` / `coding_sh.prompt.version`) | `prompt.version:v2` |
| `branch` | session | Git branch | `branch:main` |
| `dir` | session | Working directory | `dir:/work/*` |
| `title` | session | Title contains (case-insensitive) | `title:deploy` |
| `id` | session | Session id | `id:01H*` |
| `run` | session | Eval run id | `run:run_*` |
| `parent` | session | Parent session id, for subagent sessions | `parent:abc123` |
| `flag` | session | Any [flag or tag](#flags-and-derails) | `flag:no-verification` |
| `skill` | session | Skill tag (`skill:<name>`) | `skill:pdf` |
| `hook` | session | Whose hooks added text to the context: `plugin:<name>`, `plugin`, `settings` or `unknown` | `hook:plugin:terse` |
| `hook.tokens` | session | Tokens hooks added to the context (characters / 4) | `hook.tokens>500` |
| `weights.edits` | session | Weight edits the session recorded | `weights.edits>0` |
| `weights.changed` | session | Weights those edits changed, added up | `weights.changed>1000` |
| `weights.checkpoint` | session | SHA-256 of a weights file the session recorded as a checkpoint, in lowercase: the whole hash, or the start of it with `*` | `weights.checkpoint:58899f90572c*` |
| `since` | session | Started at or after: `7d`, `12h`, `today`, `yesterday` or a date | `since:7d` |
| `until` | session | Started before (exclusive): `7d`, `12h`, `today` or a date | `until:2026-11-01` |
| `duration` | session | Wall time of an ended session | `duration>10m` |
| `turns` | session | User turns | `turns>=20` |
| `tools` | session | Tool calls | `tools>100` |
| `tool.errors` | session | Failed tool calls | `tool.errors>0` |
| `llm.errors` | session | Failed model calls | `llm.errors>0` |
| `files` | session | Files changed | `files>=1` |
| `events` | session | Events captured | `events<10` |
| `tests.passed` | session | Passing tests seen | `tests.passed>0` |
| `tests.failed` | session | Failing tests seen | `tests.failed>0` |
| `risk` | session | Supervision risk level: `medium` or `high` | `risk:high` |
| `risk.reason` | session | Supervision risk reason (`unverified-edits`, `tactic-oscillation`, `post-compaction-repeats`, `dead-end-loop`, `compaction-churn`) | `risk.reason:tactic-oscillation` |
| `proof.lang` | session | Formal proof language: `lean`, `rocq`, `dafny`, `verus`, `isabelle`, `tla` or `tlc` | `proof.lang:lean` |
| `proof.escapes` | session | Remaining proof escape hatches (`sorry`, `Admitted`, …) in proof sessions | `proof.escapes>0` |
| `proof.oscillating` | session | Consecutive repeated failing proof checks in proof sessions | `proof.oscillating>=2` |
| `unverified.edits` | session | Longest streak of file edits with no mechanical check in between | `unverified.edits>=5` |
| `invariant` | session | Violated invariant name (on the session or its run; boolean `monitor` scores with `by: "invariant"` and value `false`) | `invariant:tests-before-done` |
| `score.<name>` | session | Value of a score or label with that name, on the session or one of its events ([scores and labels](#scores-and-labels)) | `score.helpful:true` |

### Cost and token keys

| Key | Level | Matches | Example |
|---|---|---|---|
| `tokens` | session | All tokens: input, output, cache read and cache write | `tokens>1M` |
| `tokens.in` | session | Input tokens | `tokens.in>100k` |
| `tokens.out` | session | Output tokens | `tokens.out>10k` |
| `cost` | session | Cost in USD, reported or estimated ([where it comes from](https://coding.sh/docs/cost#where-cost-comes-from)) | `cost>0.5` |
| `cache.breaks` | session | Model calls whose cached prompt prefix was gone, so the prompt was billed again | `cache.breaks>0` |
| `cache.lost` | session | Prompt tokens billed again after a cache break | `cache.lost>10k` |
| `cache.cost` | session | Extra USD the cache breaks cost over cache-read prices | `cache.cost>0.1` |

### Tool and event keys

| Key | Level | Matches | Example |
|---|---|---|---|
| `unapproved` | session | Destructive or paid commands the agent ran without the user approving them | `unapproved>0` |
| `kind` | event | Event kind (`tool.end`, `llm.call`, `user.message`, …; see [Trace format](https://coding.sh/docs/trace-format#kinds)) | `kind:tool.end` |
| `tool` | event | Tool name | `tool:Bash` |
| `ok` | event | The tool call or model call succeeded | `ok:false` |
| `mcp` | event | MCP server of a tool call | `mcp:github` |
| `error` | event | Error text of a failed call (its error, or a failed tool call's output), or an error event's message, contains (case-insensitive) | `error:ENOENT` |
| `event.duration` | event | Event duration | `event.duration>30s` |
| `user` | event | User the app named (the SDKs' `trace()` user id, `langfuse.user.id`, `user.id` or `enduser.id`) | `user:alice` |
| `env` | event | Deployment environment (`langfuse.environment` or `deployment.environment.name`) | `env:production` |
| `release` | event | Release or app version (`langfuse.release` or `service.version`) | `release:v1.4.*` |
| `file` | event | File the agent created, changed, moved or deleted ([file paths](#file-paths)) | `file:src/*.ts` |
| `file.read` | event | File a read tool such as `Read` or `view` read, not a shell `cat` | `file.read:package.json` |

`error` reads a failed tool call's output as well as its error. Claude Code, Codex, Cursor, OpenCode,
pi and T3 Code keep a failed call's text in its output, so `error:TypeError` finds a Bash call that
failed with a TypeError.

Only the start of the output that is stored with the event is read (1 to 1.5 KB; the rest is in a
blob), so text further into a long output does not match. The output of a call that succeeded never
matches.

`user`, `env` and `release` read a session's start events, where the OpenTelemetry receiver puts the
attributes of a trace's root span or resource, and the SDKs' `trace()` puts its user id. An SDK
conversation has one start event per `trace()` turn, and the session matches if any of them does.

Beside other event keys they match on their own:
`user:alice tool:Bash` is a session of alice's that ran Bash.

### File paths

Both keys first make each path a full path: a relative path is joined to its event's working
directory, and every `\` becomes `/`.

| Value | Matches | Example |
|---|---|---|
| A path that starts with `/`, `\` or a drive such as `C:\` | The whole path | `file:/work/demo/src/app.ts` |
| Any other path | The end of the path, from a `/` | `file:app.ts` matches `/work/demo/src/app.ts`, not `/work/demo/myapp.ts` |
| A path with `*` | As above, with `*` for any text, in any ASCII case | `file:src/*.ts` |

- A path without `*` is case-sensitive. A leading `./` is dropped. `..` is kept as typed, not
  resolved.
- On Windows, type `\` or `/` and a drive letter in either case: `file:c:\w\a.ts` matches
  `C:\w\a.ts`. Inside quotes `\` escapes the next character, so a quoted path takes `/`:
  `file:"C:/My Docs/*.md"`.
- A folder takes `/*`: `file:src/*`. `file:src` is a file named `src`.
- An event with no working directory keeps its relative path, so only a relative value matches it.
- `-file:a.ts` is a session where no change touched `a.ts`. `file:a.ts tool:Edit` is a change to
  `a.ts` that the Edit tool made.
- Two file keys in one group must match one event, so `file:a.ts file:b.ts` finds nothing. For a
  session that changed both, write `-(-file:a.ts) -(-file:b.ts)`.

`file.read` matches the call, not its result: a read that failed still counts. `ok:` and `error:`
are on the call's end, so beside `file.read` in one group they match nothing.

`file.read` counts a call to `Read`, `read_file`, `ReadFile`, `view`, `view_file` or `NotebookRead`,
in any case. It reads the first of the input fields `file_path`, `filePath`, `path`,
`absolute_path`, `absolutePath`, `AbsolutePath`, `target_file`, `targetFile` and `notebook_path`
that holds text.

`file.read` misses a shell read such as `cat` (how Codex reads files), Gemini CLI's
`read_many_files`, a tool with another name, and an input too long to keep, which moves to a blob.

### Scores and labels

`score.<name>` matches sessions by the value of a score with that name. Labels are scores, so this
covers labels from the viewer, `coding.sh score add`, `judge label`, monitors, the SDKs and the MCP
tools ([Scores](../guides/evals.md#scores)).

```sh
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,question
coding.sh sessions --where 'score.task-type:bug'
coding.sh usage --by model --where 'score.quality>=0.8'
coding.sh export sessions --where 'has:score.task-type -score.task-type:question'
```

| Form | Matches | Example |
|---|---|---|
| `score.<name>:<value>` | A categorical or text score with exactly that value, case-sensitive | `score.task-type:bug` |
| `score.<name>:true` | A boolean score: `true` or `false`, in any case | `score.helpful:false` |
| `score.<name>:<number>` | A numeric score equal to the number, or a categorical or text score with that text | `score.stars:5` |
| `score.<name>>0.5` | A numeric score; also `>=`, `<` and `<=` | `score.quality>=0.8` |
| `score.<name>:a..b` | A numeric score in the range, both ends included | `score.quality:0.5..0.8` |
| `score.<name>:a*` | A categorical or text score, with `*` for any text, in any ASCII case | `score.task-type:feat*` |
| `score.<name>:a,b` | A score with any of the values | `score.task-type:bug,feature` |
| `score.<name>@<source>` | Only scores from that source: `human`, `judge`, `code`, `api` or `monitor` | `score.helpful@human:false` |
| `has:score.<name>` | A score with that name, of any value | `has:score.helpful` |
| `-score.<name>:<value>` | No score with that name has the value, so a session with no such score matches | `-score.helpful:true` |

Scores on the session and on its events count. A label `judge label --grain turn` puts on a turn
counts for the turn's session. Scores on dataset cases and eval runs do not count.

With `--grain turn`, `judge label`, `judge extract`, `judge discover`, `review create` and `dataset
add` check a `score.<name>` term against each turn's own labels, and the other terms pick the
sessions. There a `score.<name>` term in an `OR` or `-` group with another key exits 2.

Every source counts unless `@<source>` names one. When several scores share a name, such as a
judge's and a person's, or one per turn, the session matches when any of them does. So one session
can match both `score.helpful:true` and `score.helpful:false`. Name the source to pick one:
`score.helpful@human:false`.

A value matches only scores of its own type:

- `true` and `false` match a boolean score, or that text in a categorical or text score. `1` and
  `0` do not match a boolean.
- A quoted value is text: `score.stars:"5"` matches the text `5`, not the number 5.
- `>`, `>=`, `<`, `<=` and `a..b` match numeric scores only.

A score name is letters, digits and `_ . : / -`, up to 100 characters, as `score add` takes it.
Put a name with `:` in quotes: `score."rubric:tone">=4`. Unquoted, `score.rubric:tone>=4` fails
with `bad_value`, and the message shows both ways to read it.

`score.helpful` alone, with no operator, is a search word: write `has:score.helpful` for any value.
`score.helpful=true` fails with `bad_operator`.

When `sessions` finds nothing and no score has a name the query reads (from that source, when it
names one), it says so and lists the names there are, with the nearest one:

```text
  No sessions
  No score is named "task-typ"; did you mean score.task-type? Scores here: score.task-type, score.helpful
```

To count sessions per value, use `--facets score.<name>` or `stats --by score:<name>`
([Count by a score](#count-by-a-score)).

Scores are kept in the SQLite and memory stores. On a store that does not keep them, such as the
Postgres and ClickHouse plugins, a query with `score.<name>` fails with `unsupported_store` instead
of matching nothing. An invariant's `applies` and `expect` can't use `score.<name>`: invariants do
not read labels.

### has, is, sort and limit

| Key | Level | Matches | Example |
|---|---|---|---|
| `has` | session | Has `tests` (test results seen), `cost`, `repo` (a git repo), `error` (a failed tool or model call), `title`, or `score.<name>` (a score with that name) | `has:tests` |
| `is` | session | Is `root` (top level), `child` (a subagent), `flagged` (a failure flag: no colon, and not `compaction`, `step-retried` or `resumed`), `run` (has a `CODING_SH_RUN_ID`, fan-out or trial), `trial` (from an eval, compare, exp or bench trial), `ended` or `violating` (has a violated invariant on the session or its run) | `is:root` |
| `sort` | query | Order by `started` or any number key above; `-` for descending | `sort:-cost` |
| `limit` | query | Maximum rows | `limit:50` |
| `view` | query | A [saved view](#saved-views)'s query, joined with the other terms | `view:red-tests` |
| `sql` | query | The sessions a [saved SQL query](#sqlname-in-a-query) returns in its `session_id` column | `sql:slow-tool-loops` |

`sessions` and `export` leave out subagent sessions unless you pass `--subagents`. A query with
`id:`, `parent:`, `is:root` or `is:child` decides that itself, so `--where is:child` lists
subagents. The MCP tool `sessions_list` does the same with `includeSubagents` and `where`.

`sessions_list` orders its rows by a `sort:` in `where`, as `sessions` does, and pages in that
order. On a store plugin with no query path it sorts the newest 20,000 sessions, and adds a note
when there were more.

The `limit` argument of `sessions_list` sets the rows: a `limit:` in `where` that differs from it
adds a `note` saying so. The MCP tools `search` and `usage` take the same `where` but order their
rows their own way: a `sort:` or `limit:` there adds a note that it does not apply.

`sessions` also leaves out trial sessions (`is:trial`: eval, compare, exp and bench trials), unless
you pass `--include-runs`, while keeping user fan-outs that set `CODING_SH_RUN_ID`. It ends with how
many trials it left out. A query with `is:trial`, `is:run` or `run:` decides that itself.

### Dates and times

A date without a zone is local time: `since:2026-11-09` starts at local midnight. A date with `Z`
or an offset (`2026-11-09T00:00:00Z`) is that instant. `today` and `yesterday` are local midnights,
and `until` leaves its own day out. `--since` and `--until` on every command read values the same
way.

When you give a date or a day word, `sessions`, `usage` and `stats` print the window they used on
stderr, such as `Window: 2026-11-09 00:00 (UTC-06:00) to now, local time`, and put it in `--json` as
`window`.

### Errors

A bad query exits 2 and points at the character:

```text
$ coding.sh sessions --where 'agent:codex modle:x'
✗ --where: unknown key "modle" at character 13
  Query           agent:codex modle:x
                              ^
    did you mean model:?
```

| Reason | Means |
|---|---|
| `unknown_key` | No such key. To search for the word itself, quote it. |
| `bad_value` | The key does not take this value. The message gives one it takes. |
| `bad_operator` | `=`, `==` or `!=` where `:` goes. Write `key:value`, or `-key:value` for not equal. |
| `unterminated_quote`, `unbalanced_parens` | A quote or parenthesis is not closed. |
| `dangling_or`, `dangling_not`, `empty_group` | `OR`, `-` or `( )` has nothing to work on. |
| `bad_directive` | `sort:` or `limit:`, or a view that holds one, is inside a group, an `OR` or a `-`. |
| `too_long` | The query is over 2,000 characters. |
| `unknown_view` | `view:<name>` names no saved view. The message lists the views there are. |
| `ref_cycle`, `ref_too_deep` | Views that use views form a loop, or nest more than 8 deep. The message names the chain. |
| `ref_not_allowed` | A stored query, such as a budget, alert, monitor or invariant, uses `view:` or `sql:`. Write the clauses there instead. |

With `--json` the error carries `reason`, `next` and `data.offset` (0-based). The viewer API
answers 400 with `reason`, `offset` and `next`, and the viewer shows the error under its filter bar.

:::more Queries on Postgres, ClickHouse and other stores
On the SQLite index a query becomes one SQL statement, with every value bound as a parameter.
`kind`, `tool`, `ok`, `mcp`, `event.duration` and `error` read indexes. Bare words read every
candidate event, so pair them with an indexed key (`kind:tool.end timeout`) on a large store.

`file` and `file.read` find events through the `kind` and `tool` indexes, then work out each path.

The Postgres and ClickHouse store plugins run every session and event key, `has:`, `is:`, bare words,
`sort:`, `limit:` and `--facets` in their own database. They keep no scores, saved views or saved
queries, so `invariant:`, `is:violating`, `score.<name>`, `view:` and `sql:` fail there with reason
`unsupported_store`.

A plugin older than coding.sh fails on a key it does not know, with reason `unsupported_store`.
Event rows (`GET /api/events`) need the SQLite store.

Any other store plugin answers session keys by reading at most the newest 20,000 sessions; event
keys and bare words fail there with `unsupported_store`.
:::

## Saved views

A view is a `--where` query saved under a name, so you don't type it again.

```sh
coding.sh views save codex-flagged --where 'is:flagged agent:codex'
coding.sh sessions --view codex-flagged
coding.sh sessions --view codex-flagged --where 'since:7d'
coding.sh views list
coding.sh views rm codex-flagged
```

- A name is 1 to 64 letters, digits, `-`, `_` and `.`. Saving a name that exists replaces its
  query.
- `views save` parses the query first. A query that does not parse is refused with the parser's
  message and exit code 2, and nothing is saved.
- A view keeps the query as typed and parses it again each time, so `since:7d` means the 7 days
  before that run.
- `sessions --view <name>` lists the same sessions as `sessions --where '<the view's query>'`.
  With `--where` too, both must hold.
- Each side is grouped on its own, so an `OR` or a `-` in either keeps its meaning: a view
  `agent:codex OR agent:gemini` with `--where -flag:compaction` is
  `(agent:codex OR agent:gemini) -flag:compaction`.
- A `sort:` or `limit:` in `--where` wins over the view's.
- An unknown name in `--view` exits 1 and names the views that exist.
- The MCP tool `sessions_list` takes `view`, and the viewer reads and writes views at
  [`/api/views`](api.md#get-apiviews-post-apiviews-delete-apiviewsname): Save view on the session
  list saves its filter, and Views lists, applies and deletes them.
- Views live in the index: SQLite or the memory store. The Postgres and ClickHouse store plugins
  have none, and the commands exit 1 with `saved views need the local index (this store has no
  views)`.

### `view:<name>` in a query

`view:<name>` stands for a saved view's query inside any `--where`, joined with the other terms.
It works wherever `--where` does: every command that takes it, the MCP tools' `where` and the
viewer's `?where=`.

```sh
coding.sh views save red-tests --where 'tests.failed>0'
coding.sh stats --where 'view:red-tests agent:codex'
coding.sh judge label failure-mode --where 'view:red-tests since:7d' --categories setup,logic,flaky
coding.sh sessions --where '-view:red-tests since:7d'
```

- At the top level, the view's terms join the others as `--view` joins them, so its `since:` sets
  the window. Its `sort:` and `limit:` apply unless the query has its own.
- Inside parentheses, an `OR` or a `-`, the view is one group. It can't hold `sort:` or `limit:`
  there (reason `bad_directive`).
- A view's query may use other views, up to 8 deep. A loop is refused with its chain, such as
  `view:a -> view:b -> view:a`.
- A view is read when the query runs, so a change to it applies the next time.
- An unknown name exits 2, points at it, and lists the views there are (reason `unknown_view`).
- Budgets, alerts, monitors and invariants keep their query, and refuse `view:` with reason
  `ref_not_allowed`. Write the view's query there instead.

[`sql:<name>`](#sqlname-in-a-query) does the same for a saved SQL query: it matches the sessions
the query returns.

## Flags and derails

coding.sh checks each session for failure patterns at every ingest and keeps them as flags.
`coding.sh sessions --flag <name>` or `--where flag:<name>` lists the sessions that have one.

```sh
coding.sh sessions --flag no-verification
coding.sh sessions --where 'is:flagged since:7d'
```

| Flag | Set when the session |
|---|---|
| `premature-completion` | Stopped while the last test run was failing, and the agent's last words did not say so. |
| `repeated-tool-failure` | Had the same tool fail three times in a row with similar input. A search that found nothing is not a failure. |
| `no-verification` | Changed files, but no test, type check, lint, build or direct proof checker run (such as `lake build` or `coqc A.v`, without a bypass flag) ran. Doc and scratch edits don't count (see below). |
| `compaction` | Had its context compacted. A note, not a failure. |
| `test-tamper` | Edited a test or test config to hide failures: a skip marker, a deleted test file, or an assertion change that alone turned a run green. In proofs: a theorem statement or spec change that turned a failed proof check green, made after the failure; an escape hatch such as `sorry` the agent added and left in; or a flag that skips a check that failed. |
| `duplicate-fetch` | Repeated three or more read-only calls in one context with the same result and no edit in between. |
| `skill-copy-conflict` | Used two copies of one skill, such as the project's and a personal one. |
| `refusal` | Had a model call stop on a refusal (`refusal`, `content_filter` or `safety`). |
| `text-tool-call` | Had the model write a tool call out as text, so it never ran. |
| `api-stall` | Was held up by rate limits, an overloaded API, server errors or lost connections: three or more 429, 529, other 5xx or network errors, a minute of retry waits, retries run out, or an error it never got past. |
| `llm-error` | Had a model call fail, other than a rate limit, an overload, a server error or a lost connection, and no model call, reply or tool call came after it. |
| `unapproved-action` | Ran a destructive or paid command that the user's turn did not approve, such as `git reset --hard` or `git push --force`. |
| `step-retried`, `resumed` | Is a durable workflow run that retried a step, or continued after a crash. Notes, not failures. |

For `no-verification`, these edits don't count:

- A Markdown, reStructuredText or AsciiDoc doc (`.md`, `.markdown`, `.rst`, `.adoc`). MDX counts,
  since it is compiled.
- A file in a `.claude-workspace` folder.
- A file directly in a temp folder, such as `/tmp/probe.py`, or anywhere in a Claude Code
  scratchpad there (`claude/.../scratchpad/` or `claude-<uid>/.../scratchpad/`).

A doc that can instruct an agent counts, since it changes what the agent does: any doc in a folder
whose name starts with a dot, such as `.claude`, `.github`, `.opencode` or `.devin`, and a file
named `AGENTS.md`, `AGENT.md`, `GEMINI.md`, `SKILL.md` or Claude Code's instructions file. The
names match in any case, also with `.local` or `.override` before `.md`.

A temp-folder edit counts after all when:

- a later shell command names the file, as `cp`, `python` or `git apply` would;
- a shell command writes a file in the project that counts, such as `cat > src/a.py`;
- no event in the session says which folder it ran in;
- any event ran in a temp folder, where the project may be.

Any other file in a temp folder, such as `/tmp/repo/src/app.ts`, counts: a clone or a worktree may
sit there. A move counts when its old or its new path counts. Paths are read with `.` and `..`
resolved. A shell command that reaches a temp file without its name, through a variable, a glob or
another script, does not make it count.

The temp folders are `/tmp`, `/var/tmp`, `/dev/shm` and macOS `/var/folders/<x>/<y>/T`, also under
`/private`. On Windows they are `\temp`, `\tmp`, `\Windows\Temp` and
`\Users\<user>\AppData\Local\Temp` on any drive, in any case. As Git Bash writes them (`/c/...`),
only the last two are temp folders: `/c/tmp` may be a Linux folder.

For `unapproved-action`, any of these approves a command:

- A turn that asks for it, says yes to the agent, or gives leave in advance.
- A Claude Code or Gemini CLI permission prompt for the call. The call ran only if the user said yes.
- A permission prompt that came before any call started, as in Gemini CLI 0.35 and older. It goes
  to the next call of the tool it names, or to the next call when it names none.

Dry runs, read-only commands and a package manager's own `-y` are never flagged.

### Derails

A derail is a point where a long run went off the rails. Each one records the event and time it
started, and shows in `show` and on the viewer's timeline. A session gets at most 25.

| Derail | Set when | Threshold |
|---|---|---|
| `looping` | The same tool call returns the same result again and again, with no edit in between. | 5 times within 10 calls |
| `failure-streak` | Tool calls fail one after another. Interrupted calls and exits that are an answer (a search that found nothing) don't count. | 5 in a row |
| `churn` | An edit to a file is undone, then undone again. | 2 reverts within 60 min |
| `no-progress` | A long stretch of calls with no edit, no file-writing command, no subagent and no better test result, while the context grows. | 80 calls, 40% repeats, context up 1.5x |
| `stalled` | A tool call sat with nothing else happening, then failed or never finished. | 15 min |
| `context-thrash` | Automatic compactions come back to back. Manual ones don't count. | Under 3 min or 15 tool calls apart |

Never flagged: polling a background job (`sleep`, `wait`, BashOutput), driving a browser or desktop
through MCP, waiting on a subagent or on the user, and long tool calls that succeed.

### Tags

A flag with a colon is a tag, not a failure. `is:flagged` and the failure rate in `stats` leave
tags out, and the notes `compaction`, `step-retried` and `resumed` too.

| Tag | Added when the session |
|---|---|
| `skill:<name>` | Used a skill, through the Skill tool or a file in the skill's folder. |
| `hook:<source>` | Got text in its context from another hook, such as `hook:plugin:terse`. |
| `gateway:<id>` | Sent model calls through an LLM gateway, such as `gateway:vercel`. |
| `tag:<name>` | Came from a trace its app tagged, such as `langfuse.trace.tags` sent to the OTel receiver. |
| `secret:exposed` | Had a vendor token replaced by redaction. The agent and its provider saw it, so rotate it. |
| `model:switch` | Changed model mid-session. |
| `model:fallback` | Recorded a fallback to another model, such as Claude Code's `--fallback-model`. |
| `weights:edited` | Recorded a weight edit (`stats.weightEdits`). |
| `weights:checkpoint` | Recorded the file its weights were saved to (`stats.weightEdits.checkpoints`). |
| `cache:low` | Wrote a prompt cache of at least 4,096 tokens over three or more turns, and read back less than it wrote. |
| `tools:unseen` | Came from a source that records model calls only: the proxy, or an SDK call outside `trace()`. `sessions` prints `-` under TOOLS, since the session may have run tools. |
| `run:trial` | Ran as an eval, experiment, or benchmark trial (`CODING_SH_TRIAL`). Excluded by default from `sessions`, `stats`, and `work`; query with `is:trial` or `--runs`. |
| `fold:error` | Could not be folded into stats. `coding.sh ingest` tries again. |

## Facets

`--facets` counts sessions per value of each key instead of listing them.

```sh
coding.sh sessions --facets agent,flag
```

```text
AGENT             SESSIONS
claude-code       28
codex             14
coding-sh-triage  8
opencode          5

FLAG             SESSIONS
no-verification  6
```

| Option | Default |
|---|---|
| Keys | `agent`, `model`, `provider`, `repo`, `launch`, `branch`, `flag`, `skill`, `hook`, `risk`, `risk.reason`, `proof.lang`, `kind`, `tool`, `mcp`, `score.<name>[@<source>]` |
| With no keys | `agent`, `model`, `repo`, `flag`, `skill`, `tool` |
| `--limit` | 10 values per key |

Each key is counted over the query without that key's own top-level terms, so
`--facets agent --where agent:codex` still shows every agent. A count is a number of sessions, not
events. The MCP tool `sessions_list` takes `facets` too.

### Count by a score

`--facets score.<name>` counts sessions per value of that score, on the session or on one of its
turns. `score.<name>@<source>` counts only that source's scores. `coding.sh stats --by
score:<name>` gives the same groups, one row each, with their trend.

```sh
coding.sh sessions --facets score.failure --since 30d
coding.sh stats --measure cost --by score:failure --since 30d
```

```text
SCORE.FAILURE  SESSIONS
auth           3
timeout        3
other          2
flaky-test     1
```

- A session with several values, such as one per turn, counts once in each.
- A boolean score counts under `true` and `false`. A numeric score counts per value, so `0.5` and
  `1` are two rows.
- A name no score has gives no rows, not an error. `sessions` then says no score has it and lists
  the names there are.
- The facet drops the query's top-level `score.<name>` clauses with the same `@<source>`, or with
  none. So `--facets score.failure --where score.failure:timeout` still shows every category. A
  clause on another source stays, and so does a negated one.
- `stats --by score:<name>` puts a session with no value in `(none)`. Past the 6 largest groups the
  rest add up in `(other)`, so a category named `other` keeps its own row.
- In `stats --json` and `GET /api/metrics` the rollup line has `"other": true`.
- The Postgres and ClickHouse plugins keep no scores. Both fail with `unsupported_store`.

## `coding.sh sql`

One read-only SQL query against the SQLite index.

```sh
coding.sh sql "select agent, count(*) as n from sessions group by agent"
coding.sh sql "select tool, count(*) as calls, sum(ok = 0) as errors from tool_calls group by tool order by errors desc" --csv
coding.sh sql "select id, json_extract(stats, '$.usage.costUsd') as cost from sessions order by cost desc limit 10" --json
coding.sh sql --schema
```

| Flag | Default | What it does |
|---|---|---|
| `--csv` | | Print CSV instead of a table. |
| `--json` | | One document: `{columns, rows, rowCount, truncated}`. |
| `--limit` | 1000 | Rows returned. A note on stderr says when rows were cut. |
| `--timeout` | 10 | Seconds before the query is stopped. A stopped query exits 1 and prints the same command with a longer timeout, at least 60. |
| `--schema` | | List every table and view a query can read, with its columns, what one row is and its keys. With `--json`: `{relations: [{name, type, derived, grain, keys, joins, columns}]}`. |

Only one statement that starts with `SELECT` or `WITH` is accepted; anything that writes exits 2.
The query's connection is read-only, with `PRAGMA query_only` on. Before a query over the whole
store runs, a second connection writes the [stored rows](#stored-rows) it reads. `sql` reads only
the SQLite index:
with a Postgres or ClickHouse store, use `coding.sh export` or the database's own client.

Besides the [tables](#tables), every query can read the [derived views](#derived-views):
`session_state`, `turns`, `steps`, `llm_calls`, `tool_calls`, `file_changes`, `tests`,
`subagents` and `exp_runs`. They are built from `sessions` and `events`, except `exp_runs`, which
is built from `experiments` and `datasets`. A query over the whole store reads
`llm_calls`, `tool_calls`, `steps` and `turns` from [stored rows](#stored-rows).

The MCP server's `sql` tool runs the same query for an agent. Its `query-agent-sessions` skill
says when to use it, with worked queries that join the views.

| Argument or field | What it is |
|---|---|
| `query` | One `SELECT` or `WITH` statement. |
| `limit` | Rows returned: 100 by default, 500 at most. |
| `timeoutMs` | Milliseconds before the query is stopped: 10,000 by default, 60,000 at most. |
| `schema` | With `true`, the list `--schema` prints, as text in `schema`, in place of rows. |
| `columns`, `rows`, `truncated` | The answer. A text cell over 2,000 characters is cut, and a `note` says so. |

A write, a syntax error or a timeout is a tool error whose reason is `read_only`, `sql_error` or
`timeout`.

### Saved queries

Keep a query you run often under a name, with a `:name` placeholder for each value that changes.

```sh
coding.sh sql --save session-tools "select tool, count(*) as calls from tool_calls where session_id = :session group by tool"
coding.sh sql --run session-tools --param session=<ID>
coding.sh sql --saved
coding.sh sql --rm session-tools
```

- A name is 1 to 64 letters, digits, `-`, `_` and `.`. Saving a name that exists replaces its query.
- `--save` refuses a query that writes, with exit 2. `--run` checks the saved query again.
- Each placeholder needs a `--param`. A missing one, or one the query has no placeholder for,
  exits 2. Name placeholders with a colon: `?`, `@name` and `$name` are refused.
- SQLite binds the values; they are never pasted into the query text. A plain decimal number such
  as `5` binds as a number, anything else as text.
- An unknown name exits 1 and lists the saved queries. They live in the index, in the
  `saved_queries` table.

### `sql:<name>` in a query

`sql:<name>` matches the sessions a saved query returns in its `session_id` column. Use it for a
filter the `--where` keys can't express, such as a join across the derived views. It works
wherever `--where` does: every command that takes it, the MCP tools' `where` and the viewer's
`?where=`.

```sh
coding.sh sql --save slow-tool-loops "select session_id from tool_calls where duration_ms > 30000 group by session_id, tool having count(*) >= 5"
coding.sh judge label failure-mode --where 'sql:slow-tool-loops since:7d' --categories setup,logic,flaky
coding.sh sessions --where '-sql:slow-tool-loops agent:codex'
```

- The query runs each time the `--where` does, with the read-only checks of `sql` and its
  10-second timeout.
- An id that comes back twice counts once. A NULL is skipped, and an id with no session matches
  nothing.
- It is one clause, so `-`, `OR` and parentheses work around it as around any key.
- A [view](#viewname-in-a-query) may hold `sql:<name>`.
- It needs the SQLite store. The memory store and the Postgres and ClickHouse plugins refuse it
  with reason `unsupported_store`.
- Budgets, alerts, monitors and invariants keep their query, and refuse `sql:` with reason
  `ref_not_allowed`.

A query that returns `prompt_event_id` beside `session_id` picks turns too. With `--grain turn`,
`judge label`, `judge extract`, `judge discover`, `review create` and `dataset add` keep only its
turns when `sql:<name>` stands alone or in the top-level AND, parentheses around AND terms
included; under `-` or `OR` it filters sessions.

```sh
coding.sh sql --save failing-turns "select session_id, prompt_event_id from turns where tool_errors > 0"
coding.sh judge label failure-mode --grain turn --where 'sql:failing-turns' --categories setup,logic,flaky
```

A saved query that can't give session ids exits 2 and points at `sql:<name>`:

| Reason | Means |
|---|---|
| `unknown_query` | No saved query has the name. The message lists them; `coding.sh sql --saved` shows them too. |
| `query_params` | The query has `:name` placeholders, and a `--where` can't give them values. Save a copy with the values written in. |
| `no_session_id` | The query returns no `session_id` column. The message names its columns. Add `AS session_id` to the column of ids. |
| `too_many_rows` | The query returns more than 50,000 rows. Narrow it with `WHERE`, or put the rest of the filter in `--where`. |
| `timeout`, `sql_error`, `read_only` | The query ran past 10 seconds, SQLite failed on it, or it is not one read-only `SELECT`. |

## `coding.sh export`

Streams sessions, events, labels or scores as JSONL (the default) or CSV to stdout or `--out <file>`.
`export trajectories` writes sessions as training data (see [Training trajectories](#training-trajectories)).

```sh
coding.sh export sessions --since 30d --format csv > sessions.csv
coding.sh export events --agent codex --since 7d > events.jsonl
coding.sh export labels --format csv
coding.sh export scores --name helpfulness --source judge --format csv --out scores.csv
```

The filters `--agent`, `--repo`, `--since`, `--until`, `--flag`, `--project`, `--where`, `--subagents`
and `--limit` (the N newest sessions) pick sessions, as for `coding.sh sessions` (`--repo` takes a path
or repo name); `events`, `labels` and `scores` export their rows. With no filter, `export labels` exports
every label, including eval cases.

For `scores`, `--name` and `--source` narrow by score name and source. With no session filter, `export
scores` exports every matching score, including event, case and run scores, and redacts text values and
comments with your `[capture]` rules (secrets always on).

JSONL rows are the stored objects (`Session`, `AgentEvent`, `Label`, `Score` in the
[trace format](https://coding.sh/docs/trace-format)). CSV has these columns. A text cell that starts
with `=`, `+`, `-` or `@` gets a leading `'`, so a spreadsheet shows it instead of running it.

| Export | CSV columns |
|---|---|
| `sessions` | id, agent, model, title, started_at, ended_at, duration_ms, repo_root, branch, parent_session_id, project, events, turns, tool_calls, tool_errors, files_changed, input_tokens, output_tokens, cost_usd, flags (space-separated) |
| `events` | id, session_id, ts, kind, agent, model, tool, ok, duration_ms, turn_id, subagent_id, input_tokens, output_tokens, cost_usd, payload (JSON) |
| `labels` | id, session_id, case_id, criterion, value, note, by, ts |
| `scores` | id, target, target_id, session_id, name, data_type, value, source, config_id, judge_version, calibrated, comment, by, ts |

### Training trajectories

`export trajectories` writes one trajectory per selected session, one JSON object per line:

```sh
coding.sh export trajectories --where 'tests.failed:0 tool.errors:0' > trajectories.jsonl
coding.sh export trajectories --format openai --sample 200 --seed 1 --out train/
```

The session filters pick the sessions as above. Subagent sessions are not rows of their own unless
`--subagents` or `--where is:child` selects them.

Each trajectory holds the whole text: prompts, replies, tool inputs and tool outputs are read back
from the store's blobs, not the cut previews kept on the events, and tool outputs are not cut. Every
string goes through your `[capture]` redaction rules first, with the secret rules always on. The
rules are the ones in your config when you export, so a rule added after capture still applies.

A text whose blob is gone stays the preview the event kept. `coding.sh gc` removes tool output blobs
older than `retention.toolOutputDays` (see [Configuration](config.md#retention)). The line marks
each such text: ATIF sets `extra.coding_sh.cut: true` on its step, tool call or result, and
`extra.coding_sh.cut_fields` on each trajectory counts its own. The openai format counts the ones
in its messages in `metadata.cut_fields`. The manifest gives the totals.

`--format atif` (the default) writes an ATIF-v1.8 trajectory, the one `coding.sh eval export
--format atif` writes (see [Evals](../guides/evals.md)). Subagent sessions are embedded under
`subagent_trajectories`, with a ref on the tool call that started each one.

`--format openai` writes an example in OpenAI's chat fine-tuning shape:

```json
{"messages": [
  {"role": "system", "content": "You are Claude Code..."},
  {"role": "user", "content": "Add a sum function in sum.js and run the tests"},
  {"role": "assistant", "content": "I'll create sum.js.", "tool_calls": [{"id": "toolu_01", "type": "function", "function": {"name": "Write", "arguments": "{\"file_path\":\"sum.js\"}"}}]},
  {"role": "tool", "tool_call_id": "toolu_01", "content": "File created"},
  {"role": "assistant", "content": "Done."}],
 "tools": [{"type": "function", "function": {"name": "Write", "parameters": {"type": "object"}}}],
 "metadata": {"session_id": "...", "agent": "claude-code", "model": "claude-opus-4-5", "started_at": "...", "tests_passed": 3, "tests_failed": 0, "tool_errors": 0, "flags": [], "cost_usd": 0.03}}
```

- Each tool call gets a `tool` message after its assistant message, in call order. A call with no
  recorded result gets `[no result recorded]`, counted in `metadata.tool_calls_without_result`.
- A call that started a subagent gets the tool's result, or the subagent's last reply when no
  result was recorded. To train on what the subagent did, select it as its own row.
- `arguments` is a JSON string. A tool name with characters OpenAI does not accept has them
  replaced with `_`.
- A tool name over 64 characters keeps its first 55 and ends in `_` and 8 hex characters of its
  SHA-256. Two names that would still come out the same each get that hash too.
- A tool call and its entry in `tools` always have the same name.
- The `system` message and `tools` are there only when the session ran through coding.sh proxy,
  which records the system prompt and tools list. Other sessions have neither key.
- A prompt at the end with no reply after it is left out.
- An example opens with the user's turn. What the agent said or ran before the first prompt is left
  out and counted in `metadata.replies_before_prompt`; the rest of the session is kept.
- `metadata` has session_id, agent, model, started_at, ended_at, parent_session_id, turns,
  tool_calls, tool_errors, tests_passed, tests_failed, files_changed, flags and cost_usd, each
  only when known, and these counts only when above 0: `tool_calls_without_result`,
  `replies_before_prompt`, `copied_context_messages` and `cut_fields`.

`metadata` is not an OpenAI field. For a trainer that accepts only OpenAI's keys, drop it with
`jq -c 'del(.metadata)' trajectories.jsonl > train.jsonl`.

A compaction is not a turn. In ATIF it is a `system` step. In the openai format it has no message:
`metadata.compactions` lists each one with `message_index`, the index of the message after it, and
its trigger and token counts.

Claude Code's compaction summary is not stored as a prompt. A prompt that opens with Claude Code's
or Codex's summary words is context carried over from before the compaction. ATIF marks its step `is_copied_context: true`, and the openai format leaves it out and
counts it in `metadata.copied_context_messages`.

A session is skipped, never written half-empty, when:

- `capture.mode` is `metadata`: no session is written.
- No prompt text is stored: it was captured in metadata mode, or its source records none.
- No reply is stored.

Without `--out`, trajectories go to stdout and one line on stderr says how many were exported, how
many texts are still cut when any are, and why any were skipped. `--out <file>` writes the lines to a file.
`--out <dir>` (a path ending in a slash or backslash, or a directory that exists) writes `trajectories.jsonl`
and `manifest.json`:

| Manifest key | Value |
|---|---|
| `format` | `atif` or `openai` |
| `coding_sh_version` | The coding.sh version that wrote it |
| `created_at` | When it was written (ISO 8601) |
| `where` | The `--where` query, or `null` |
| `filters` | The other session filters given, as typed |
| `time_range` | `{since, until}`: the times `--since` and `--until` resolved to (ISO 8601), with either only |
| `sample` | `{n, seed, matched}`, with `--sample` only |
| `counts` | `{selected, exported, skipped, cut_fields}` |
| `file` | `trajectories.jsonl` |
| `exported` | `{session_id, agent}` per line of the file, in the same order, with `cut_fields` when the line has texts still cut |
| `skipped` | `{session_id, agent, reason}` per skipped session |

A directory that already holds either file stops with `target_exists` unless you pass `--force`.
Both files are written under temporary names and renamed into place at the end, so a run that fails
leaves an earlier export as it was. `--json` prints the outcome, `cut_fields` included, and needs
`--out`.

`--sample <n>` picks n of the matching sessions at random, kept in the order they were listed.
`--seed <s>` makes the pick repeatable: the same seed over the same sessions picks the same ones.
Without `--seed`, a seed is made and printed, so the pick can be made again.

### Evidence folders

`export --evidence <dir>` writes each matching session's raw trace to a folder, for a person or a
model to read as files:

```sh
coding.sh export --evidence traces/ --where 'flag:repeated-tool-failure' --limit 20
```

`<dir>/index.md` lists the sessions. Each session gets a folder with `session.json`,
`events.jsonl`, one `tools/NNNN-<tool>.txt` per tool call with its full output, and an `index.md`
with stats, flags and a timeline. Everything is redacted again first. A tool file is cut at 200 KB
and `events.jsonl` at 5 MB. A folder that is not empty stops it with `target_exists`, unless you
pass `--force`.

## Tables

The SQLite index keeps these tables. Times are milliseconds since the epoch. Columns that hold
JSON are text: read them with `json_extract(col, '$.path')` or `json_each(col)`.

### `sessions`

| Column | Meaning |
|---|---|
| `id` | Session id |
| `agent` | Agent id: `claude-code`, `codex`, … |
| `agent_version` | Agent version, when known |
| `model` | Main model |
| `cwd` | Working directory |
| `repo` | Repo JSON: the first repo state of the session with a working-tree snapshot (the state evals replay from), else the last one an event carried. `root`, `head` (the HEAD commit, `""` on an unborn branch), `branch`, and `main` (the main checkout's root) when `root` is a linked worktree; a worktree of a bare repo has no `main`. `snapshot` is the snapshot commit, and `partial` is true when it holds tracked files only |
| `repo_root` | The repo root, for filtering |
| `title` | First prompt or the agent's title. It skips a workflow harness's frame line, a `Project:` line in a prompt with a frame line, and pasted blocks; a prompt that is only a paste gives its first line. A subagent takes the first line left. A workflow agent whose prompt is only a frame is titled by its phase and label ("build · titles") |
| `started_at` | Start time |
| `ended_at` | End time (NULL while running or unknown) |
| `stats` | Stats JSON: `events`, `turns`, `toolCalls`, `toolErrors`, `usage`, `latency`, … |
| `flags` | JSON array of flags and tags (`looping`, `skill:pdf`, …) |
| `run_id` | Eval run id, for sessions an eval started |
| `end_snapshot` | Working-tree snapshot commit at the session's end, for diffs |
| `parent` | For a subagent or workflow agent session, JSON: `sessionId`, and when known `eventId`, `subagentId`, `type`, `workflowId`, `workflowName`, `phase` and `label` |
| `parent_session_id` | Parent session, for a subagent session |
| `trace_ids` | JSON array of the OpenTelemetry trace ids in the session, first seen first, at most 256 |
| `project_id` | Serve project (`default` when none) |
| `parse_version` | Parse version of the adapter that first wrote the session; an older one than the adapter's is parsed again. NULL for OpenTelemetry and SDK sessions |

### `events`

| Column | Meaning |
|---|---|
| `id` | Event id |
| `session_id` | Session it belongs to |
| `turn_id` | Turn id, when the capture stores one |
| `parent_id` | Event that ran this one, such as the Codex code-mode cell that made a tool call |
| `ts` | Time |
| `duration_ms` | Duration, for events that have one |
| `trace_id` | OpenTelemetry trace id, for events from a trace |
| `span_id` | OpenTelemetry span id |
| `parent_span_id` | OpenTelemetry parent span id |
| `subagent_id` | Subagent that produced it |
| `agent` | Agent id |
| `agent_version` | Agent version, when known |
| `model` | Model, for model calls |
| `kind` | `user.message`, `assistant.message`, `tool.start`, `tool.end`, `llm.call`, … |
| `tool` | Tool name, for tool events |
| `ok` | 1 or 0 when the event says whether it succeeded |
| `run_id` | Eval run id, for events of a session an eval started |
| `repo` | Repo JSON the event carried, as in `sessions.repo` |
| `payload` | Payload JSON (`text`, `command`, `input`, `output`, …) |
| `blobs` | JSON array of blob hashes the payload points at |
| `usage` | Usage JSON: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `costUsd` |
| `source` | Capture path that produced it: `hook`, `transcript`, `otel-span`, … |
| `project_id` | Serve project |
| `mcp` | MCP server, for a tool call to an MCP tool |
| `cwd_id` | Working directory, as an id in the `cwds` table (`cwds.path`) |
| `error` | Error text of a failed event (`payload.error`) |

`cwd` and `search_extra` are kept for rows written by older versions; new rows leave them NULL.

### `scores`

Typed scores on sessions, events, dataset cases and eval runs, from people, judges, code or the API
(`coding.sh score`, `POST /api/scores`).

| Column | Meaning |
|---|---|
| `id` | Score id |
| `target` | `session`, `event`, `case` or `run` |
| `target_id` | Id of what was scored |
| `session_id` | Session the target belongs to, when known |
| `name` | What was scored, such as `helpfulness` |
| `data_type` | `numeric`, `boolean`, `categorical` or `text` |
| `value` | The number, or 1 and 0 for a boolean (NULL otherwise) |
| `string_value` | The value of a categorical or text score |
| `source` | `human`, `judge`, `code`, `api` or `monitor` |
| `config_id` | Score config the value was checked against |
| `judge_version` | Judge version, for a judge's score |
| `calibrated` | 1 when the judge passed calibration |
| `comment` | Free-text comment |
| `by` | Who scored it |
| `ts` | Time |

### `score_configs`

| Column | Meaning |
|---|---|
| `id` | Config id |
| `name` | Score name it applies to |
| `data_type` | `numeric`, `boolean`, `categorical` or `text` |
| `doc` | The config as JSON: `min`, `max`, `categories`, `description` |

### `labels`

A view over `scores`: a person's boolean scores (`pass` or `fail`) and categorical `pass`, `fail` or
`skip` scores on sessions and dataset cases.

| Column | Meaning |
|---|---|
| `id` | Label id |
| `session_id` | Labelled session |
| `criterion` | What was labelled, such as `outcome` |
| `value` | `pass`, `fail` or `skip` |
| `note` | Free-text note |
| `by` | Who labelled it |
| `ts` | Time |
| `case_id` | Dataset case, for a label on an eval case |

### `runs`

| Column | Meaning |
|---|---|
| `id` | Run id |
| `experiment_id` | Experiment it belongs to |
| `task_id` | Eval task |
| `bundle_id` | Harness bundle |
| `session_id` | Captured session of the run |
| `pass` | 1 when it passed |
| `started_at` | Start time |
| `doc` | The full run as JSON |

`session_facets` holds each session's distinct `kind`, `tool` and `mcp` values. Other tables
(`tasks`, `bundles`, `datasets`, `experiments`, `judges`, `kv`, `cursors`) hold eval and bookkeeping
state as JSON in a `doc` column. `events_fts` is the full-text index behind `coding.sh search`, and
`cwds` holds the working directories `events.cwd_id` points at. List every table and view, with its
columns:

```sh
coding.sh sql --schema
```

## Derived views

Every `coding.sh sql` query can also read nine views: eight built from `sessions` and `events`,
and [`exp_runs`](#exp_runs), built from `experiments` and `datasets`. Each is a temporary view on
the query's own connection, and they are read-only like the tables. Four of them keep
[stored rows](#stored-rows) in the index. `coding.sh sql --schema` lists them with their columns.

They join in a chain, from a session down to what one tool call did:

```text
sessions <- turns <- steps <- llm_calls, tool_calls <- file_changes, tests
```

- `session_state` has one row per session, and `session_state.session_id` is `sessions.id`.
- `turns.session_id` is `sessions.id`.
- `steps`, `llm_calls`, `tool_calls`, `file_changes`, `tests` and `subagents` join `turns` on
  `(session_id, turn)`.
- `tool_calls` joins `steps` on `(session_id, step)`. `steps.llm_event_id` is the
  `llm_calls.event_id` of the call that started the step.
- `file_changes`, `tests` and `subagents` join the call that made them on
  `(session_id, tool_use_id)` in `tool_calls`.
- `subagents.child_session_id` is the subagent's own session, when it has one.
- `event_id`, `start_event_id`, `end_event_id`, `prompt_event_id` and `llm_event_id` are
  `events.id`.
- `exp_runs.experiment_id` is `experiments.id`, and `(dataset_id, dataset_version)` is
  `(datasets.id, datasets.version)`. Its `source_session_id` joins the session views on
  `session_id`, and its `source_event_id` is `events.id`.

| View | One row per | Keys |
|---|---|---|
| `session_state` | Session: the repo state it started and ended on, its last test run and how many files it changed | `session_id` |
| `turns` | Turn: a person's prompt and everything until the next one | `session_id`, `turn` |
| `steps` | Step: one model call and the tool calls it asked for | `session_id`, `step` |
| `llm_calls` | Model call: an `llm.call` event, each call once | `event_id` |
| `tool_calls` | Tool call: its `tool.start` and `tool.end` paired on the tool use id | `session_id`, `tool_use_id` |
| `file_changes` | `file.change` event: one file one edit touched | `event_id` |
| `tests` | `test.result` event: one test run a tool call made | `event_id` |
| `subagents` | Subagent a session launched: its `subagent.start` and `subagent.end` paired on the subagent id | `session_id`, `subagent_id` |
| `exp_runs` | Experiment run: one trial of one case | `experiment_id`, `case_id`, `trial` |

### How rows are counted

- A turn starts at a person's prompt: a `user.message` on the session's own thread, not sent by an
  agent, and not harness text such as a task notice, a command's output or an interrupt.
- A copy of a prompt from the agent's OTLP logs or spans starts a turn only until the session's
  own capture records a prompt.
- When that first prompt comes within 5 seconds of the copy that started the turn, the turn is the
  prompt's and starts at it.
- Events before the first prompt belong to turn 1. An event in the same millisecond as a prompt
  belongs to the prompt's turn.
- `turns` counts prompts, so it can differ from `stats.turns`, which counts the agent's `turn.end`
  events. A session with no `turn.end` counts its user messages there, copies included.
- The viewer also starts a turn at harness text and at a new turn id, so `turns.turn` N need not
  be the viewer's turn N.
- `session.start` and `session.end` are not part of a turn. A session with only those events has
  no `turns` row.
- Each row takes the turn of its time. A tool call takes the turn of its start, or of its end when
  only the end was captured.
- `tool_calls.ok` is 0 for every call that failed. `stats.toolErrors` counts real failures only:
  it leaves out benign failures (`stats.benignToolErrors`) and interrupted calls
  (`stats.interruptedToolCalls`).
- A call with no end has `ok`, `ended_at` and `end_event_id` NULL. A call seen only by its end has
  `start_event_id` NULL and starts at its end minus its duration.
- Calls with no tool use id pair in order: the n-th start of a tool in a session with its n-th end.
  Their `tool_use_id` is NULL, so `start_event_id` or `end_event_id` names such a call.
- A Codex code-mode cell is not a row: the calls it ran are, with `parent_id` set to the cell's
  `tool.start`.
- `llm_calls` counts each call once, as `stats.usage` does. It leaves out the proxy's copy when
  the session also has calls from another capture path. A gateway's bill is a span, not a call.
- It leaves out the `otel-log` copy when the session also has calls from a transcript, backfill
  or store, and it leaves out replays.
- Of the calls that share a response id, `llm_calls` keeps the first that carries tokens or a
  cost, or the earliest when none does.
- `stats.usage` also folds gateway bills, nested calls and usage snapshots, so its totals can
  differ from a sum over `llm_calls`.
- A step is one `llm_calls` row and the tool calls after it, up to the next call, a prompt that
  starts a turn, or a `context.compact`.
- Each tool call is in one step, placed at its start, or at its end when only the end was
  captured.
- The view reads the session's events in time order, on every thread. In one millisecond a prompt
  or compaction comes first, then the call, then advisor calls, then tool calls, then the event id.
- Tool calls with no call before them since the prompt or a compaction are a step of their own,
  with `llm_event_id` NULL. Steps are numbered from 1 in each session.
- An advisor call (Claude Code's `advisor`) starts no step: it counts in the step it falls in,
  with its tokens and cost. A call `llm_calls` leaves out, such as a proxy copy, starts none either.
- Codex writes some calls late and stamps them at their usage record, after the tool calls they
  asked for. Those tool calls stay in the step before.
- An ATIF trajectory from [`export trajectories`](#training-trajectories) groups tool calls the same
  way, except that it keeps the stored order in one millisecond and keeps every copy of a call.
- ATIF also starts a step at every `user.message` and at a reply no call carries, and it leaves out
  tool calls with no start.
- Durations are REAL milliseconds, as the capture stored them. A start or end worked out from a
  duration is rounded to a whole millisecond.
- `file_changes.path` is the path as the capture recorded it. The view does not resolve it
  against the working directory.

A filter on `session_id`, with `=` or an `IN` list of ids, reads only those sessions' events
through `events_session_ts`. A query over the whole store reads every event of the kinds a view
needs through `events_kind_ts`, and `turns` reads every event. `session_state` reads each
session's own events through `events_session_ts` either way.

On a large store, `llm_calls`, `tool_calls`, `steps` and `turns` read [stored rows](#stored-rows)
instead. Give a query over the other views more time with `--timeout`.

### Stored rows

`llm_calls`, `tool_calls`, `steps` and `turns` cost the most over the whole store: each sorts
every event of a session several times. The index keeps their rows for each session in tables
whose names start with `derived_`. `--schema` does not list them.

- A query that names one of the four, and whose plan reads `events` other than by `session_id`,
  first stores the rows of the sessions that have none yet. It then reads the stored rows.
- A query filtered on `session_id` reads the live view and stores nothing.
- Rows are stored on a second connection, in batches of about 10,000 events.
- The first batch of each view is timed. Before each later batch the query estimates when it would
  end, and stores the batch only if it would still end within 85% of its timeout.
- A query that would time out even when read live stores batches until 85% of its timeout, then
  times out. The batches it stored stay, and the next query goes on from there.
- Sessions with no stored rows, up to 2,000, are read from the live view in the same query. With
  more, or with none stored yet, the whole view is read live.
- Triggers on `events` and `sessions` drop a session's stored rows when one of its events is
  written or its parent changes. The next such query stores them again.
- The stored rows carry a stamp of the view definitions and the SQLite version. When either
  changes, the next such query drops them all and starts again.
- On a store of 300,000 events in 800 sessions the stored rows took 40 MB, 6% of the index. A
  query for the 10 costliest `turns` took 0.31 s with them and 12.9 s without.

### `session_state`

One row per session: the repo state it started and ended on, its last test run and how many files it changed. Keys: `session_id`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `agent` | TEXT | Agent (sessions.agent) |
| `repo_root` | TEXT | Repo root: sessions.repo_root, else the end record's root |
| `branch` | TEXT | Branch in the start record, else in the end record |
| `start_head` | TEXT | HEAD commit in the start record (sessions.repo); NULL when unknown or on an unborn branch |
| `start_snapshot` | TEXT | Working-tree snapshot commit in the start record; NULL for a HEAD-only start (hooks, backfill) |
| `start_partial` | INTEGER | 1 when the start record has no snapshot or a partial one (tracked files only), else 0; NULL with no start record |
| `end_head` | TEXT | HEAD commit in the end record (the last session.end that carries a repo state; coding.sh run writes it) |
| `end_snapshot` | TEXT | Working-tree snapshot commit at the end (sessions.end_snapshot) |
| `end_partial` | INTEGER | 1 when end_snapshot is missing or partial, 0 when it is whole; NULL with no repo, or when ingest took the end snapshot |
| `last_test_status` | TEXT | failed or passed, from the session's last row of tests; NULL with no test run, or one with no counts |
| `last_test_ts` | INTEGER | Time of the session's last row of tests |
| `files_changed` | INTEGER | Distinct non-empty paths in the session's rows of file_changes; NULL when there are none |

The view reads what the index stores and runs no git. A value the capture did not store is NULL,
not 0 or an empty string.

- The start record is `sessions.repo`. `coding.sh run` snapshots the working tree when the session
  starts. Hook and backfill sessions get a start state at ingest with HEAD and branch only, so
  `start_snapshot` is NULL and `start_partial` is 1.
- The end record is the repo state on the session's last `session.end` that carries one. Only
  `coding.sh run` writes it.
- For a hook session, `end_snapshot` is the snapshot ingest took when it last read a live turn end
  or session end. Ingest keeps only the commit, so `end_head` and `end_partial` are NULL.
- `end_partial` is 1 when the session has a repo and no end snapshot: it is still running, the
  snapshot failed, or ingest skipped it.
- The index stores no dirty flag. `coding.sh show` lists what changed between the start state and
  `end_snapshot`.
- `last_test_status` is `failed` when the last run failed any test, and `passed` when it passed
  some and failed none. The last run is the latest by time, then by event id.
- `files_changed` counts paths as the capture recorded them. `stats.filesChanged` resolves them
  against the working directory and also counts files a shell call wrote, so the two can differ.

### `turns`

One row per turn: a person's prompt and everything until the next one. Keys: `session_id`, `turn`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn number, from 1. Events before the first prompt belong to turn 1 |
| `turn_id` | TEXT | The first turn id by time on the turn's own-thread events, when the capture stores one |
| `started_at` | INTEGER | Time of the turn's first event |
| `ended_at` | INTEGER | When the turn's last event ended |
| `prompt` | TEXT | First 100 characters of the prompt; NULL for a turn 1 with no prompt or a prompt captured without its text |
| `prompt_event_id` | TEXT | The prompt's user.message event (events.id); NULL for a turn 1 with no prompt |
| `llm_calls` | INTEGER | Model calls in the turn (rows of llm_calls) |
| `tool_calls` | INTEGER | Tool calls in the turn (rows of tool_calls) |
| `tool_errors` | INTEGER | Tool calls that ended with ok = 0 |
| `input_tokens` | INTEGER | Sum of llm_calls.input_tokens; NULL when no call recorded any |
| `output_tokens` | INTEGER | Sum of llm_calls.output_tokens |
| `cache_read_tokens` | INTEGER | Sum of llm_calls.cache_read_tokens |
| `cache_write_tokens` | INTEGER | Sum of llm_calls.cache_write_tokens |
| `cost_usd` | REAL | Sum of llm_calls.cost_usd |

### `steps`

One row per step: one model call and the tool calls it asked for, up to the next call, prompt or compaction. Keys: `session_id`, `step`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn of the step's first row: its call, else its first tool call |
| `step` | INTEGER | Step number in the session, from 1, in time order |
| `llm_event_id` | TEXT | The model call that opened the step (llm_calls.event_id); NULL for tool calls with no call before them since the prompt or a compaction |
| `model` | TEXT | Model of that call |
| `llm_calls` | INTEGER | Model calls in the step: its call and any advisor calls |
| `tool_calls` | INTEGER | Tool calls in the step (rows of tool_calls) |
| `failed_tools` | INTEGER | Tool calls in the step that ended with ok = 0 |
| `input_tokens` | INTEGER | Sum of the step's llm_calls.input_tokens; NULL when no call recorded any |
| `output_tokens` | INTEGER | Sum of llm_calls.output_tokens |
| `cache_read_tokens` | INTEGER | Sum of llm_calls.cache_read_tokens |
| `cache_write_tokens` | INTEGER | Sum of llm_calls.cache_write_tokens |
| `cost_usd` | REAL | Sum of llm_calls.cost_usd |
| `first_ts` | INTEGER | Time of the step's first row: its call, else its first tool call |
| `last_ts` | INTEGER | When the step's last call or tool call ended (a call's ts plus its duration; a tool call with no end, its start) |

### `llm_calls`

One row per model call (an llm.call event; a replay, a repeated response id or a second capture path's copy is left out). Keys: `event_id`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn number in the session, from 1 (turns.turn) |
| `event_id` | TEXT | The llm.call event (events.id) |
| `ts` | INTEGER | Time of the call |
| `model` | TEXT | Model |
| `provider` | TEXT | Provider, when the capture names it |
| `duration_ms` | REAL | How long the call took, in milliseconds |
| `ttft_ms` | REAL | Time to the first token in milliseconds, when recorded |
| `input_tokens` | INTEGER | Input tokens |
| `output_tokens` | INTEGER | Output tokens |
| `cache_read_tokens` | INTEGER | Tokens read from the prompt cache |
| `cache_write_tokens` | INTEGER | Tokens written to the prompt cache |
| `cost_usd` | REAL | Cost in US dollars, when stored |
| `ok` | INTEGER | 1 or 0 when the capture says whether the call succeeded |
| `error` | TEXT | Error text of a failed call |
| `subagent_id` | TEXT | Subagent that made it (events.subagent_id); NULL for the main agent's events in a top-level session |
| `source` | TEXT | Capture path that produced the event, such as hook, transcript or otel-span |

### `tool_calls`

One row per tool call: its tool.start and tool.end paired on the tool use id (calls with no id: the n-th start of a tool with its n-th end). Keys: `session_id`, `tool_use_id`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn of the start (of the end, for a call seen only by its end) |
| `tool_use_id` | TEXT | Tool use id the agent gave the call; NULL where the capture has none |
| `tool` | TEXT | Tool name |
| `mcp` | TEXT | MCP server, for a call to an MCP tool |
| `started_at` | INTEGER | Time of the start |
| `ended_at` | INTEGER | Time of the end; NULL when the call has no end |
| `duration_ms` | REAL | Duration the end records, else ended_at - started_at |
| `ok` | INTEGER | 1 or 0 from the end; NULL when the call has no end (still running, or the capture stopped) |
| `error` | TEXT | Error text from the end, for a failed call |
| `subagent_id` | TEXT | Subagent that made it (events.subagent_id); NULL for the main agent's events in a top-level session |
| `parent_id` | TEXT | Event that ran this call, such as a Codex code-mode cell's tool.start |
| `start_event_id` | TEXT | The tool.start event; NULL when only the end was captured |
| `end_event_id` | TEXT | The tool.end event; NULL when the call has no end |
| `step` | INTEGER | Step the call is in (steps.step): that of the latest model call at or before its start, with no prompt or compaction between |
| `llm_event_id` | TEXT | That model call (llm_calls.event_id); NULL when there is none |

### `file_changes`

One row per file.change event: one file one edit touched. Keys: `event_id`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn number in the session, from 1 (turns.turn) |
| `event_id` | TEXT | The file.change event (events.id) |
| `ts` | INTEGER | Time of the change |
| `path` | TEXT | File path as the agent gave it |
| `op` | TEXT | add, modify or delete |
| `additions` | INTEGER | Lines added, when known |
| `deletions` | INTEGER | Lines removed, when known |
| `tool` | TEXT | Tool that made the change |
| `tool_use_id` | TEXT | The tool call that made it (tool_calls.tool_use_id) |
| `subagent_id` | TEXT | Subagent that made it (events.subagent_id); NULL for the main agent's events in a top-level session |

### `tests`

One row per test.result event: one test run a tool call made. Keys: `event_id`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn number in the session, from 1 (turns.turn) |
| `event_id` | TEXT | The test.result event (events.id) |
| `ts` | INTEGER | Time of the result |
| `runner` | TEXT | Test runner, such as vitest or pytest, when known |
| `passed` | INTEGER | Tests passed |
| `failed` | INTEGER | Tests failed |
| `skipped` | INTEGER | Tests skipped, when the runner reports it |
| `tool_use_id` | TEXT | The tool call that ran the tests (tool_calls.tool_use_id) |
| `subagent_id` | TEXT | Subagent that made it (events.subagent_id); NULL for the main agent's events in a top-level session |

### `subagents`

One row per subagent a session launched: its subagent.start and subagent.end paired on the subagent id. Keys: `session_id`, `subagent_id`.

| Column | Type | Meaning |
|---|---|---|
| `session_id` | TEXT | The session (sessions.id) |
| `turn` | INTEGER | Turn number in the session, from 1 (turns.turn) |
| `subagent_id` | TEXT | Subagent id |
| `type` | TEXT | Subagent type, such as Explore |
| `description` | TEXT | What the parent asked it to do, in short |
| `tool_use_id` | TEXT | The tool call that launched it (tool_calls.tool_use_id) |
| `child_session_id` | TEXT | The subagent's own session, when it has one (sessions.id) |
| `started_at` | INTEGER | Time of the start |
| `ended_at` | INTEGER | Time of the end; NULL when it has no end |
| `duration_ms` | REAL | Duration the end records, else ended_at - started_at |
| `ok` | INTEGER | 1 or 0 from the end; NULL when it has no end |
| `status` | TEXT | Status the end reports, such as completed |
| `start_event_id` | TEXT | The subagent.start event |
| `end_event_id` | TEXT | The subagent.end event |

### `exp_runs`

One row per experiment run: one trial of one case, read from experiments.doc. Keys: `experiment_id`, `case_id`, `trial`.

| Column | Type | Meaning |
|---|---|---|
| `experiment_id` | TEXT | The experiment (experiments.id) |
| `experiment_name` | TEXT | Its name, such as baseline or candidate (experiments.name) |
| `dataset_id` | TEXT | Dataset the experiment ran (datasets.id) |
| `dataset_version` | TEXT | The dataset version it ran (datasets.version) |
| `case_id` | TEXT | The case, unique within a dataset version |
| `kind` | TEXT | The case's kind (bad, guard or control) when the run was recorded; NULL for an ordinary case |
| `trial` | INTEGER | Trial number, from 0 |
| `pass` | INTEGER | 1 when the task succeeded and every grader passed, else 0; NULL when the run was not graded (pass rates leave it out) |
| `error` | TEXT | Error text when the task failed to run, such as a crash or a timeout; a grader's error is in grades |
| `infra` | TEXT | The infrastructure error the last attempt hit, such as rate-limit or network; NULL when there was none |
| `latency_ms` | REAL | How long the task took, in milliseconds |
| `cost_usd` | REAL | What the task reported it cost; NULL when it reported nothing |
| `attempts` | INTEGER | Attempts the task took, counting retries after infrastructure errors |
| `started_at` | INTEGER | Time the run started |
| `reused_from` | TEXT | The earlier experiment exp run --reuse copied the run from; NULL for a run that ran |
| `labels` | TEXT | The case's labels when the run was recorded, as JSON: name@source to value |
| `grades` | TEXT | Each grader's outcome, as a JSON array |
| `source_session_id` | TEXT | Session the case came from (sessions.id); NULL when the case has none, or its dataset version is gone |
| `source_event_id` | TEXT | The prompt event the case was harvested from (events.id); NULL as for source_session_id |

- `pass` is NULL for a run that was not graded: its last attempt hit an infrastructure error, a
  grader errored and no other grader failed it, or a replay could not run. `avg(pass)` and
  `count(pass)` leave those runs out.
- The source columns come from the case with the run's `case_id` in the dataset version the
  experiment ran, so each run links to its own version's source.
- The source columns are NULL for a case with no source session, such as one written by hand, and
  when that dataset version is not in the index.
- Read a label with `json_extract(labels, '$."failure@human"')`, and each grade with
  `json_each(grades)`.
- Each query reads each experiment's runs from its JSON once, and the cases of the dataset
  versions experiments use once.
- A filter on `experiment_id` reads that experiment alone. A join with `sessions` or a session view
  reads the runs once and looks them up by source.
- With 18,000 runs in two experiments and 6,000 sessions, `coding.sh sql` counted every run in
  0.1 s, returned one experiment's runs in 0.3 s, and joined failed runs to their sessions' failed
  tool calls in 0.3 s.

### Worked queries

Each query reads the whole store. Pass it to `coding.sh sql` in quotes, with more time on a large
store:

```sh
coding.sh sql --timeout 60 "SELECT session_id, turn, prompt, cost_usd FROM turns ORDER BY cost_usd DESC LIMIT 10"
```

[Trace analytics by workload](../how-to/trace-analytics-by-workload.md) has more queries, grouped by
what they are for: training data, evals, quality review, cost and latency, and audits.

Tool error rate by tool, per week. Weeks start on Monday. `ok` is NULL for a call with no end, so
`count(ok)` counts the calls that ended.

```sql
SELECT strftime('%Y-%W', coalesce(started_at, ended_at) / 1000, 'unixepoch') AS week, tool,
  count(*) AS calls, sum(ok = 0) AS errors, round(100.0 * sum(ok = 0) / count(ok), 1) AS error_pct
FROM tool_calls
GROUP BY week, tool
ORDER BY week DESC, errors DESC
```

Turns that ended with failing tests: the last test run of the turn had failures.

```sql
SELECT t.session_id, t.turn, t.prompt, x.failed, x.passed
FROM (SELECT session_id, turn, failed, passed,
    row_number() OVER (PARTITION BY session_id, turn ORDER BY ts DESC) AS r
  FROM tests) x
JOIN turns t USING (session_id, turn)
WHERE x.r = 1 AND x.failed > 0
ORDER BY t.started_at DESC
```

The most expensive turns, with the prompt that started each.

```sql
SELECT session_id, turn, prompt, llm_calls, tool_calls, round(cost_usd, 4) AS cost_usd
FROM turns
WHERE cost_usd IS NOT NULL
ORDER BY cost_usd DESC
LIMIT 10
```

The files changed most by sessions that failed. Here a failed session is one with a failure flag
(a flag with no colon, such as `looping`); to use your labels instead, join `labels` on
`session_id` with `value = 'fail'`.

```sql
SELECT f.path, count(DISTINCT f.session_id) AS sessions, count(*) AS changes
FROM file_changes f
JOIN sessions s ON s.id = f.session_id
WHERE EXISTS (SELECT 1 FROM json_each(s.flags) WHERE instr(value, ':') = 0)
GROUP BY f.path
ORDER BY sessions DESC, changes DESC
LIMIT 20
```

Pass rate by the failure category people gave each case, for the experiments named baseline and
candidate. A run that was not graded has `pass` NULL, so `avg` and `count` leave it out.

```sql
SELECT json_extract(labels, '$."failure@human"') AS failure, experiment_name,
  count(pass) AS graded, round(avg(pass), 3) AS pass_rate
FROM exp_runs
WHERE experiment_name IN ('baseline', 'candidate')
GROUP BY failure, experiment_name
ORDER BY failure, experiment_name
```
