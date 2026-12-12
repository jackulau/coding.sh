# Troubleshooting

Fixes for sessions that don't show up, traces that don't arrive, incomplete data and slow upgrades,
then every error `reason` with its fix.

Find your symptom below. If a command failed, look up its `reason` in
[Errors by reason](#errors-by-reason).

## Sessions don't show up

Start with doctor. It checks each agent's hooks, the spool and the store, and prints the fix under
each failing row.

```sh
coding.sh doctor          # one line per check
coding.sh doctor --json   # the same as one JSON document
```

```text
! Claude Code     installed, not hooked, no events yet
✓ Any command     no hooks needed; capture with coding.sh run -- <cmd>, no runs yet
! Hook            missing at ~/.coding.sh/bin/hook.mjs; run coding.sh init
✓ Spool           ~/.coding.sh/spool writable
✓ Store           sqlite sqlite://~/.coding.sh/index.db
  Receiver        port 4318 free; start with coding.sh collector
  Proxy           not running; route agents through it with coding.sh init --proxy
  AI Gateway      not configured, no key, 0 tagged sessions

  Capture the agents without hooks:
    coding.sh init --agent claude-code
1 agent not capturing
```

The rows and the last line go to stdout, and the next steps to stderr, so
`coding.sh doctor > doctor.txt` saves every row.

A `!` row is a warning. Run the command under it. If doctor is all `✓` and sessions still don't
show up, work down this list:

1. **Did the agent start before `init`?** Agents read their hook config at startup. Restart it.
2. **Is capture switched off?** `CODING_SH_DISABLE=1` in the agent's environment makes the hook
   write no event. It keeps the session id in `spool/disabled-sessions`, and ingest and
   `ingest --backfill` leave that session out.
3. **Is the repo excluded?** Run `coding.sh config get capture.exclude`. Sessions whose working
   directory matches are dropped at ingest.
4. **Did ingest fail?** Run `coding.sh ingest` and read its output. Hook failures go to
   `~/.coding.sh/spool/errors.log`; the hook always exits 0 so your agent carries on.
5. **Are you reading another store?** With `--store` or `CODING_SH_STORE_URL` set, commands skip
   the automatic ingest of your local spool. Run `coding.sh ingest --store <url>` to push it, or
   unset the variable.
6. **Is it older than `init`?** `init` imports past transcripts unless you passed `--no-import`.
   Run `coding.sh ingest --backfill --since 30d`. Running it again adds nothing new.
7. **Is its id `latest` or `last`?** Those words open your newest session. `sessions`, `tree`,
   `search`, `status`, `work`, `blame`, `attribution` and next steps print such a session by its
   `x_` alias, which opens it.

Some agents need one step of their own before a hook fires. doctor prints these under the agent's
row:

- **Codex: `coding.sh hook(s) not trusted yet`.** Codex runs a new or changed hook only after you
  approve it. Start `codex`, run `/hooks` and approve the coding.sh entries. coding.sh never writes
  trust state for you.
- **Codex: `hooks are disabled in config.toml ([features] hooks = false)`.** Remove that line or
  set it to `true` in `~/.codex/config.toml`. The note ends with the file and line number.
- **Cursor: `cursor-agent <version> predates CLI hooks`.** Run `cursor-agent update`; hooks need
  2026.01 or newer.
- **OpenCode: `<file> is stale`.** Run `coding.sh init --agent opencode`.

:::more Every doctor row
An agent captured by hooks gets `✓` only when a hook that runs this home's `hook.mjs` is in a
config doctor read, that file exists and nothing blocks it. When an agent row is a warning, the last
line is `N agents not capturing` in place of `ok`. An agent hooked in projects only is a warning too,
counted as `N agents hooked only in projects`.

An agent whose only problem is a stale hook file it still runs may be capturing. The last line
counts it as `N agents with stale hooks`.

doctor exits 1 only when the spool or the store fails, and `ok` in `doctor --json` says the same.
The warnings are in the JSON as `warnings`, each with a `check`, a `message`, the `agent` and its
`blockers` when it is about one, and the fix as `next`.

| Row says | Means | Fix |
|---|---|---|
| `not hooked` | The agent is installed but has no coding.sh hook in its user config or a project doctor checked, and no events in the last 5 minutes. | `coding.sh init --agent <id>` |
| `hooked only in <file> (project)` | The hook is in a project's config (`init --scope project`), and the user config has none. doctor looks in the current directory, its parents and the directories of the agent's recent sessions. Only sessions in that project are captured live; the note under the row names the projects. `doctor --json` lists them under `onlyInProjects`. | Nothing, if that project is all you want. To capture every folder, run `coding.sh uninstall --scope project --dir <project> --agent <id>` for each project, then `coding.sh init --agent <id>`. doctor prints these steps, one per project. |
| `hooks in <file> run <path>, not this home's hook` | The hooks run another coding.sh home's `hook.mjs`, usually because `HOME` or `CODING_SH_HOME` changed since they were written. They capture into that home. `doctor --json` lists each file under `hookFiles`. | `coding.sh init --agent <id>` hooks this home too. |
| `hooked …, but the hook it runs is missing` | The hooks run this home's `hook.sh` (`hook.mjs` on Windows), and that file or the `hook.mjs` beside it is gone. | `coding.sh init` |
| `events arriving, hook not in user config` | Events came in during the last 5 minutes, but doctor found no hook. They can come from an import, the proxy or a project doctor did not look in. | `coding.sh init --agent <id>`, or run doctor from the project. |
| `hooked but not firing` | The hook is in place but the agent will not run it. The note under the row says why. | Follow the note. |
| `hooked but stale` | The note names a hook file this coding.sh writes differently. Unless the note says the agent will not run it, the agent still runs it and may be capturing. | `coding.sh init --agent <id>` |
| `no events yet` | Nothing captured from this agent. Normal right after `init`. | Use the agent, then `coding.sh sessions`. |
| `reads its store` / `no store yet` | Host apps such as T3 Code are read from their own database, not hooks. | Nothing to do. |
| `Agents  none detected; …` | doctor found no supported agent. | `coding.sh run -- <cmd>` |
| `Hook missing at …/bin/hook.sh` (or `…/bin/hook.mjs`) | `init` has not run, or the file was deleted. Outside Windows the hooks run `hook.sh`, which needs `hook.mjs` beside it. | `coding.sh init` |
| `Hook …/bin/hook.mjs is stale` | The hook bin is from another coding.sh version, or `bin/cli-path` names no install that is still there. After `npm i -g`, the next session end refreshes it by itself. | `coding.sh update --refresh-bin` |
| `Hook hooks run the coding.sh … at …, another install` | `bin/cli-path` names another install that is still there. The hooks run it, and it owns the store. | `coding.sh upgrade-store` from the install the hooks should run (it asks first), or use the install the row names. |
| `MCP <agent>: <problem> (<file>)` | The agent's coding.sh MCP entry starts a command, script or CLI that is gone. | `coding.sh init` |
| `Status line runs coding.sh statusline, which PowerShell and cmd can't run (<file>)` | Windows only. Claude Code's status line names `coding.sh`, as older versions installed it. Claude Code runs it through PowerShell when Git Bash is not installed, so no status line shows. doctor only reads the file. | `codingsh statusline install` (in Git Bash, `coding.sh statusline install`) |
| `Spool spool/<agent>/<day>.jsonl not writable: EACCES` | Hooks can't append to that agent's file for today, so its events are lost. | Fix the file's owner or permissions. |
| `Spool N hook writes failed in the last day (…)` | Hooks logged write failures (`ENOSPC`, `EACCES`, …) to `spool/errors.log` in the last 24 hours. | Free disk space or fix permissions. The warning goes away a day after the last failure. |
| `Stats N model calls past physical limits (…)` | Recent stored model calls show more than 500 output tokens a second (10,000 for a model whose calls usually top 500, as on a fast host such as Cerebras or Groq), a first token outside the call, or a cost below $0 or above $50. A parser or unit bug, not a real call. | `coding.sh show <session>` for the session it names, and report it. |
| `Spool … not writable` | coding.sh can't write to `~/.coding.sh/spool` (or `$CODING_SH_HOME/spool`). | Fix the directory's owner or permissions. |
| `Store can't open: …` | The index could not be opened. The message has the cause. | See `store_unavailable` below. |
| `Ingest stopped 4h ago: …` | The ingest the hook starts at session end has failed since then, or the blob store refused writes in two ingests in a row (`blob_write_failed`; `ingest --json` says `"outcome": "stopped"`). Captures are not lost: the hook keeps writing them to the spool, and the next ingest that gets through stores them. `status --json` and `doctor --json` carry it as `ingestStopped`. | The command the row names, usually `coding.sh update` or `coding.sh upgrade-store`. For the blob store, check `blobs` in the `[store]` section of the file `coding.sh config path` prints, or `CODING_SH_BLOB_URL`. See [Store version errors](#store-version-errors). |
| `Sessions N sessions have events but no session row (…)` | The store has their events but no row, so `coding.sh sessions` leaves them out. | `coding.sh ingest` |
| `Sessions N sessions could not be folded (tagged fold:error)` | Building their stats from their events failed, so each keeps only what the events say. | Update coding.sh, then `coding.sh ingest` folds them again. |
| `Receiver port 4318 in use` | Something listens on the OTLP port, usually `coding.sh collector`. | Nothing, or `doctor --port <n>` to check another port. |
| `Proxy not running, but <agent> call it` | `init --proxy` routed the agent through the proxy, which is not running. | It starts at the next session start, or now with `coding.sh proxy --background`. |
| `Proxy <agent> no longer points at the proxy (<file>)` | The agent's config no longer routes it through the proxy. | With the user's approval, `coding.sh init --proxy` or `coding.sh uninstall --proxy`. |
:::

## Your agent's traces don't show up

For an agent or app sending over OpenTelemetry or the SDK:

1. **Is a receiver running?** OpenTelemetry goes to `coding.sh collector`; the SDKs need
   `coding.sh serve`, because the collector only takes OTLP. `serve` takes both. Both default to
   port 4318, so run one at a time.
2. **Is the SDK switched on?** Without `CODING_SH_URL` the SDKs send nothing. `CODING_SH_DEBUG=1`
   logs transport problems.
3. **Did the process exit before sending?** Spans and SDK events are sent in batches. Call
   `await flush()` (TypeScript), `coding_sh.flush()` (Python), or the OTel provider's
   `shutdown()` before a short script exits.
4. **Right protocol?** The Python OTLP HTTP exporter speaks protobuf only: set
   `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`. `OTEL_EXPORTER_OTLP_ENDPOINT` is the base URL; a
   signal-specific `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` must include `/v1/traces`.
5. **Are you looking under the right name?** The agent id comes from `OTEL_SERVICE_NAME`
   (kebab-cased) or `CODING_SH_SERVICE`. `coding.sh sessions --facets agent` lists every agent.

## Data looks incomplete

- **`status` says `Index updated 3h ago`, or `work` says `waits and stalls are as of then`.** No
  ingest has finished in 15 minutes. Run `coding.sh ingest`; if it fails, `status` says why.
- **No model latency or tokens.** Hooks see tool calls, not model calls. Most adapters read model
  calls from the transcript after the session ends. For Claude Code latency, run
  `coding.sh collector` and turn on its [OpenTelemetry export](https://coding.sh/docs/otel#claude-code).
- **No cost.** Most transcripts carry tokens, not dollars, and a model with no price keeps no cost.
  See [Where cost comes from](https://coding.sh/docs/cost#where-cost-comes-from).
- **Prompts and tool output are missing.** `capture.mode` is `metadata`, or a repo's
  `.coding.sh/config.toml` set it. Check with `coding.sh config get capture.mode`.
- **Text shows `[redacted:<kind>]`.** A redactor matched it. Redaction runs before anything is
  stored. See [Configuration](https://coding.sh/docs/config#capture).
- **Cursor headless runs have no prompt or reply.** `cursor-agent -p` does not fire the prompt and
  response hooks, a Cursor limitation.
- **`eval new` fails with `has no repo state`.** The session ran outside a git repository, so there
  is nothing to replay. Record it with `coding.sh run --` inside the repository. See
  [Turn failed runs into evals](https://coding.sh/docs/how-to/session-to-eval).
- **`eval new` fails with `has neither a start snapshot nor a HEAD`.** The session's transcript
  names the repository but no start commit: there is nothing to replay. Record it again with
  hooks or `coding.sh run --` in the repository.
- **`eval new` fails with `the session's repository … is gone`.** The repository moved or was
  deleted. Put it, or a clone with the named commit, back at that path, or record the session
  again.
- **`eval new` fails with `can't read the session's start state`.** The repository is there but no
  longer has the session's start commit.

If sessions look wrong in other ways, check what the adapters read with
[`doctor --conformance`](#check-what-the-adapters-read).

## Old sessions show doubled counts

Sessions captured before an upgrade keep the rows the older coding.sh parsed. When an agent's
parsing changes, coding.sh parses that agent's stored sessions again in the background, from their
transcripts and the hook lines still in the spool. It starts at the next session end, read or
viewer start.

Reads and new captures keep working while it runs, and each session is swapped in one step. A run
that is cut short picks up where it stopped.

- **Do it now.** `coding.sh ingest --rebuild` parses every session again (`--agent pi` for one
  agent). It prints how many it parsed, kept and removed.
- **Some sessions were kept.** A session whose transcript and spool lines are both gone keeps its
  rows, minus duplicates. `coding.sh ingest --rebuild --json` lists each one with the reason.
- **Hook lines without a transcript.** A Claude Code session is also kept when its hook lines
  remain and its transcript is gone (an eval run's temporary home).
- **Some sessions were removed.** A session stored from a copy of another session's transcript (a
  Claude Code subagent copied into a fork) is deleted, so its cost counts once. A copy with hook,
  OTel or SDK rows is kept.
- **Nothing happens.** It needs the local SQLite index (or a store plugin that supports it), and
  `CODING_SH_NO_AUTO_INGEST=1` turns off the background run. `--rebuild` still works.

## The first command after an upgrade is slow

When a new coding.sh changes the index layout, the first command that opens the index upgrades it,
once. On a store of 100,000 events or more it says so on stderr, then prints progress at most once
a second:

```text
coding.sh: the index holds 756,302 events; upgrading it from schema v8 to v11. This runs once.
coding.sh: upgrading the index: search index 300,000 of 756,302 events (39%)
coding.sh: index upgraded in 11.5s. Run `coding.sh gc --compact` to give back the space the old layout used. The index as it was is kept at ~/.coding.sh/index.db.v8.bak: `coding.sh upgrade-store --restore` puts it back, and it is yours to delete.
```

A smaller store upgrades without progress. When a person runs the command at a terminal, one dim
line then names the copy of the index it kept (not with `--json`, and not when stderr is piped):

```text
coding.sh: index upgraded to schema v11. The index as it was is kept at ~/.coding.sh/index.db.v8.bak: `coding.sh upgrade-store --restore` puts it back, and it is yours to delete.
```

A new coding.sh can also change the prices cost estimates come from, and so can a `[prices]` edit
in config.toml. Stored estimates are then repriced once. On the home's own `index.db`, the
background ingest that starts at the next session end, read or viewer start does it, so commands
don't wait.

Until that ingest finishes, sessions show their old estimates, the viewer shows
`Rebuilding stats…`, and MCP answers carry `index.refolding: true`.

With `CODING_SH_NO_AUTO_INGEST=1`, or on another store (a `[store]` setting, `--store` or
`CODING_SH_STORE_URL`), the first command that opens the index reprices it before it answers. At a
terminal, and not with `--json`, it prints progress after 2 seconds, at most once a second, then how
long it took. After an upgrade that printed progress, the closing line counts the repricing and
names both parts:

```text
coding.sh: repricing cost estimates: 400 of 1,000 sessions (40%)
coding.sh: index upgraded in 24.7s: migrate 1.2s, reprice 23.5s. The index as it was is kept at ~/.coding.sh/index.db.v8.bak: `coding.sh upgrade-store --restore` puts it back, and it is yours to delete.
```

- **Another command waits.** A command that opens the index while another process upgrades it
  waits and prints that process's progress (`waiting for another coding.sh (pid …)`).
- **Stopped halfway.** The upgrade runs in one transaction. If it is stopped, the index stays as it
  was and the next command starts it again. A repricing stopped halfway is finished by the next.
- **Repricing beside an ingest.** Events stored during a repricing stay in the totals: on SQLite
  each session's costs and totals commit as one, and on other stores repricing holds the ingest
  lock around them, a second at a time.
- **New captures during a repricing.** Reads show what is indexed; the repricing has the rest
  ingested between its steps where it can, else the next ingest does.
- **Where it can't.** With `--store` or `--blobs`, or with `CODING_SH_STORE_URL` or
  `CODING_SH_BLOB_URL` set, a repricing leaves new captures to the next ingest. `coding.sh serve`
  uses a Postgres `DATABASE_URL` as `CODING_SH_STORE_URL` when that is unset.
- **No background ingest.** A repricing also leaves them to the next ingest at an index open in an
  eval run or with `CODING_SH_NO_AUTO_INGEST=1`, and when its background ingest never runs.
- **A read-only home.** Where coding.sh can't make its lock file in the home, estimates wait to be
  repriced by a command that can, and `coding.sh usage --reprice` fails with the reason.
- **The index grew.** Run `coding.sh gc --compact` once the upgrade has finished.

If the command stops with `store_owned`, `store_version` or `store_newer` instead, see
[Store version errors](#store-version-errors).

## Check what the adapters read

`coding.sh doctor --conformance` runs each agent's backfill over the transcripts on this machine
and checks the events it produces. Use it when sessions look wrong, or after an agent update.

```sh
coding.sh doctor --conformance                      # every agent with transcripts from the last 7 days
coding.sh doctor --conformance --agent codex --since 30d
coding.sh doctor --conformance --json               # one JSON document with every count and example
```

```text
✓ Claude Code     50 events, 1 session, no violations
✗ OpenCode        0 events, 0 sessions, 1 violation: empty-backfill 1 (F3)
  empty-backfill: 1 source file(s), 32768 bytes, but the backfill produced no events

  See every violation:
    coding.sh doctor --conformance --json
1/2 agents conform
```

It only reads: nothing is stored, and reports hold ids, counts and short details, never prompt,
reply or tool text. Each agent stops after `--max-events` events (200,000 by default) or 60
seconds. doctor exits 1 when any agent has a violation:
[open an issue](https://github.com/jackulau/coding.sh/issues) with that agent's `--json` output.

:::more Every conformance rule
| Rule | What it means |
|---|---|
| `duplicate-id` | Two events share an id but differ in content, so the store keeps only one. |
| `usage-double-count` | Token usage is counted twice: two model calls with one message id both carry it, or a session or turn total sits next to per-call usage. |
| `negative-usage` | A token or cost field is negative or not a number. |
| `dangling-parent` | An event's `parentId` names an event that is not in the data. |
| `parent-other-session` | An event's parent is in another session. |
| `parent-link-broken` | A child session's start names a parent event that is not in its parent session. |
| `empty-backfill` | The agent's source files exist, but the backfill produced no events. |
| `session-without-prompt` | A session did work but has no user message, so it has no title. |
| `exit-code-not-failed` | The first lines of a tool's output report a nonzero exit code, but the call is not marked failed. |
| `tool-end-without-start` | A tool end has no matching start in its session. |
| `duplicate-tool-call` | Two different starts, or two different ends, share one tool call id in a session. |
| `end-before-start` | A tool, subagent or session ends before it starts. |
| `turn-end-repeated` | Two different turn ends close the same turn. |
| `bad-timestamp` | A timestamp is not a number of milliseconds between 2000 and 2100. |
| `negative-duration` | A duration is negative. |
| `backfill-threw` | The backfill threw instead of skipping what it could not read. |

A tool start with no end is counted, not reported: the call was cancelled or is still running.
Agents with no transcript changed since `--since` are left out unless you name them with
`--agent`. Sessions still being read when the limit hits skip the checks that need a whole
session.
:::

## Errors by reason

Every error prints a message and, usually, the next command to try. With `--json` it is one line on
stderr:

```json
{"status":"error","reason":"not_found","message":"Can't find session \"nope\"","next":["List sessions:","coding.sh sessions"]}
```

When the next step deletes or overwrites data, cannot be undone, or spends money (`--yes`,
`--force`, `purge`, a rollback), the JSON has `askUser: true`. An AI agent that hits such an error
asks you before it runs `next`.

The message says it needs your approval when an agent may be reading: without a terminal, or when
a variable that agents set is present (`CLAUDECODE`, `AI_AGENT`, `CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID`). At a terminal with none of them set, you approve the step yourself, so the
message leaves that out.

Exit codes: `1` error, `2` usage error, `130` canceled. Add `--debug` for a stack trace.

### Usage errors (exit 2)

The command line was wrong. Nothing ran.

| Reason | Example message | Fix |
|---|---|---|
| `unknown_command` | `Unknown command "workflows frob"` | `coding.sh --help` lists commands, and `coding.sh <command> --help` its actions. Typos get a suggestion. |
| `missing_command` | `Missing command for coding.sh dataset. Choose one of: add, import, list` | Add the action. |
| `unknown_action` | `Unknown workflows action "…"` | `coding.sh workflows --help` |
| `unknown_option` | `Unknown option --sinse` / `Did you mean --since?` | Check `coding.sh <command> --help`. In PowerShell or cmd, after a value with a space, the message also says how to write a double quote inside a value: Windows PowerShell 5.1 splits the value at one. |
| `missing_value` | `--since needs a value <WHEN>` | Give the option a value. |
| `invalid_value` | `Invalid value for capture.mode: capture.mode must be one of "full", "metadata", got "loud"` (config set) | Use one of the values the message lists. |
| `bad_flag` | `--facets: can't count foo; use agent, model, …` (sessions), or `--facets: can't count score.: …` for a bad score name or source | Use a value the message lists, or `score.<name>[@<source>]`. |
| `extra_argument` | `Unexpected argument "…"` | Quote arguments that contain spaces. In PowerShell or cmd the message also says how to write a double quote inside a value, as for `unknown_option`. |
| `missing_argument` | `Missing --out <DIR>` | Add the argument or option named. |
| `invalid_argument` | (bench) a bad `--date`, `--seed` or contender | Fix the value the message names. |
| `invalid_usage` | Any other usage error, such as `--by must be one of agent, model, …, got "foo"` | Read the message. |
| `confirmation_required` | `Set up coding.sh for 1 agent (2 config files, backed up first) needs confirmation from the user` | Not a terminal, so it can't ask. Re-run with `--yes`, or `--dry-run` first to see the changes. An AI agent asks you first (`askUser: true`). |
| `cost_confirmation_required` | `Estimated cost $7.20 exceeds confirmAboveUsd $5.00` | With `--json` this is `{"status":"action_required",…}`. Re-run with `--yes`, or raise `[toolevals] confirmAboveUsd`. |
| `insecure_bind` | `refusing to listen on 0.0.0.0 without auth: …` | Only some credentials are set. Set both `CODING_SH_INGEST_KEYS` and `CODING_SH_READ_KEYS` (make keys with `coding.sh serve keygen`), unset both to use the first-start keys, or pass `--insecure` on a trusted network. |
| `unknown_agent` | `Unknown agent "claude"` | Use an agent id from [Coding agents](https://coding.sh/docs/agents). |
| `unknown_flag` | `Unknown session flag "no-verificaton"` / `Did you mean --flag no-verification?` (sessions, export, search, usage) | Use the flag it names, or one from [Flags and derails](https://coding.sh/docs/query#flags-and-derails). |
| `unknown_key` | `Can't set "capture.mod". Settable keys: …`, or in `--where`: `unknown key "modle" at character 13` | Use a key from [Configuration](https://coding.sh/docs/config), or a `--where` key from [Query language](https://coding.sh/docs/query#filter-with---where). To search for the word itself, quote it. |
| `bad_operator` | `--where: tests.failed=0: a key takes ':' to match a value, not '='` | Write the clause with `:` (`tests.failed:0`), or `-key:value` for not equal. To search for the text itself, quote it. |
| `bad_value` | `--where: cost: must be a USD amount like 0.5, got "abc" at character 6` | Use a value the key takes; the message gives one. Durations need a unit (`duration>10m`). |
| `unterminated_quote`, `unbalanced_parens` | `--where: missing ')' at character 23` | Close the quote or parenthesis the caret points at. |
| `dangling_or`, `dangling_not`, `empty_group` | `--where: OR needs a clause on each side` | Put a clause after `OR` or `-`, or inside `( )`. |
| `bad_directive`, `too_long`, `bad_query` | `--where: sort: and limit: apply to the whole query; put them outside an OR` | Put `sort:` and `limit:` at the top level, outside parentheses, OR and `-`, and the same for a view that holds them. A query is at most 2,000 characters. |
| `unknown_view` | `--where: no view named "red". Saved views: red-tests. at character 13` | Use a name `coding.sh views list` shows, or save one with `coding.sh views save <name> --where '<query>'`. |
| `ref_cycle`, `ref_too_deep` | `--where: views form a loop: view:a -> view:b -> view:a` | Edit one of the views the message names so they no longer use each other, or nest them at most 8 deep. |
| `ref_not_allowed` | `view:red-tests: a saved view can't be used here` or `sql:slow: a saved SQL query can't be used here` (a budget, alert, monitor or invariant) | A stored query keeps its own text. Write the clauses there instead; `coding.sh views list` shows a view's query. |
| `unknown_query` | `--where: no saved query named "slow". Saved queries: slow-tool-loops. at character 0` | Use a name `coding.sh sql --saved` shows, or save one with `coding.sh sql --save <name> "<SELECT ...>"`. |
| `query_params` | `--where: sql:by-agent takes parameters (:agent), and a --where can't give them values` | Save a copy of the query with the values written in, and use that name. |
| `no_session_id` | `--where: sql:counts returns no session_id column; its columns are agent, n` | Return the session ids in a column named `session_id`: `SELECT s.id AS session_id ...`. |
| `too_many_rows` | `--where: sql:all returns more than 50,000 rows, the most a --where reads` | Narrow the query with `WHERE`, or put the rest of the filter in `--where`. |
| `invalid_case` | (dataset add) a case that is not `{"input":…}` JSON | Fix the `--case` JSON. |
| `invalid_grader` | `Invalid grader: …` | Fix the `--grader` JSON. See [Evals](https://coding.sh/docs/evals#graders). |
| `invalid_matrix` | `Invalid matrix in matrix.json: …` (exp run) | Fix the spec: a cell that differs from the baseline outside `vary`, an override of graders or the dataset, or a bad axis or baseline. `--plan` checks it without running. See [Experiments](https://coding.sh/docs/experiments#matrix). |
| `invalid_driver` | (toolevals) `Unknown agent "…"` or a malformed driver | Use `agent:<id>[:model]` or `model:<provider>/<model>`. |
| `invalid_arms` | (toolevals compare) a baseline or candidate that is not `<variant>@<driver>` | Use arm names from the experiment. |
| `bundle_mismatch` | `exp_… has no runs of good; it ran base and cand. Name the arm: --failing exp_…@<bundle>` (compare --failing) | The experiment did not run the arm `--failing` picked. Name one it ran after `@`. |
| `unsupported_target` | `compress works on MCP targets; gh is cli` | Run `compress` on an MCP target. |
| `unsupported_gateway` | `--gateway can route through vercel, openrouter, litellm, ramp; got "helicone"` | Pick one of those; other gateways are detect and enrich only. |
| `needs_driver` | (toolevals) `Variant old-text changes what the agent reads (descriptions); its reference commands can't fail on that. Pass --driver to run agent trials` | `validate --against` on a variant that changes only descriptions, hidden tools, a bundle or model settings: add `--driver <d>` so the kinded tasks run as agent trials. |
| `no_control` | `A continuation task needs a control arm: …` or `exp_… did not record a command or http task spec, so there is no control arm to replay` (exp run) | Run the recorded config as A and your change as B (`--arm control=… --arm cand=…`), or use `coding.sh exp ab`. `--no-control` runs it alone, without a noise floor. |
| `bad_arg` | `export what? one of sessions, events, labels` | Use one of the listed values. |
| `invalid_score` | `value 7 is above helpfulness's maximum 5` (score add), `"nope" is not one of task-type's categories: bug, feature` (score recode) | Use a value the score config allows. `coding.sh score configs` lists them. To recode into a new category, add it with `score config` first. |
| `too_short` | `1 value shorter than 8 characters; a short value would rewrite ordinary text` (purge) | Put the whole secret on its line, not a fragment. |
| `read_only` | `only SELECT and WITH queries are allowed (got DELETE)`, `DELETE is not allowed: sql is read-only`, `only one statement is allowed (found text after ';')`, or `sql:old is not one read-only query: …` in a `--where` | `coding.sh sql` and the MCP `sql` tool only read. Change data with the command that owns it. Save a `sql:<name>` query again as a `SELECT`. |
| `trace_incomplete` | `incomplete trace: 5 tool result(s) in the source but 3 reached the judge` (judge grade) | Tool calls in `--trace` did not reach the judge, a line was cut (`1 line(s) are not whole JSON`), a record is in no format the judge reads, or the file has no JSON records, so a grade would miss them. Fix the capture, or pass `--allow-partial-trace` to grade anyway. |
| `no_arm_difference` | (exp ab) `No arm difference: Claude Code does not load AGENTS.md, so A and B give all 12 cases the same context`; (refine --suite) `Claude Code (the agent of suite chores) does not load AGENTS.md, so every round would test an edit the agent never sees` | Edit the file the sessions' or suite's agent loads, or import the edited file there (an `@AGENTS.md` line in the agent's own instructions file counts), or pick sessions of an agent that loads it with `--agent`. |

### Errors (exit 1)

The command ran and something failed.

| Reason | Example message | Fix |
|---|---|---|
| `store_unavailable` | `Couldn't open the coding.sh store: no index store for "foo://". Install the npm package "coding.sh-store-foo" …` | Check what named the store: the URL given with `--store` or set in `CODING_SH_STORE_URL`, else `[store]` in the config (`coding.sh config path`). When the message says a key `references ${NAME}, which is not set`, set that variable or change the key it names, such as a sink's header. For `postgres://`, install `coding.sh-store-postgres` and check the database is reachable (`connect ECONNREFUSED` means it is not). |
| `store_missing` | `No coding.sh store at /work/typo.db. Nothing was created there` | A read (`sessions`, `show`, `search`, `stats`, `usage`, `export`, `sql`, `replay`, `dataset list`, `score list`, `score configs`, `eval list`, `eval export`, `exp list`, `exp show`, `tree`, `cache doctor`, `diff-calls`) named a SQLite file with `--store` or `CODING_SH_STORE_URL` that does not exist. Check the path. Commands that write create the file. |
| `no_fts5` | `Couldn't open the coding.sh store: this Node's SQLite has no FTS5; coding.sh needs Node 22.16 or newer` | Install Node 22.16 or newer. |
| `store_owned` | `~/.coding.sh/index.db is at index schema v8, and this coding.sh 0.1.5 would migrate it to v9. Your hooks run the coding.sh 0.1.4 at …/dist/cli.mjs, which may not open v9.` | Another install owns the store. Run `coding.sh upgrade-store` from the install your hooks should run, or use the one the message names. See [Store version errors](#store-version-errors). |
| `store_version` | `~/.coding.sh/index.db is at index schema v10. It was last written by coding.sh 0.1.6, and this coding.sh 0.1.6 is not a newer release, so it would migrate it to v11 only when asked.` | This build knows a newer schema than the release that wrote the store. Run `coding.sh upgrade-store` (it keeps a copy of the index; `--restore` puts it back), or use the release. See [Store version errors](#store-version-errors). |
| `store_newer` | `~/.coding.sh/index.db uses index schema v12, written by coding.sh 0.1.7, but this coding.sh 0.1.6 only knows up to v11. Your captures are safe: 12 capture files wait in the spool (…) and are indexed once a coding.sh that knows v12 runs.` | A newer coding.sh migrated the store. Update this one: `coding.sh update`. To go back instead, `coding.sh upgrade-store --restore` when the message offers it. `coding.sh status` still prints the home, the spool and `ingest stopped` before this error. |
| `no_backup` | `No index from before a migration is kept next to ~/.coding.sh/index.db: nothing to restore` | `upgrade-store --restore` found no `index.db.v<N>.bak` this coding.sh can open: none was kept, or a `coding.sh purge` deleted it. Update instead: `coding.sh update`. |
| `source_checkout` | `coding.sh is running from a source checkout (…), so it won't open your real store in ~/.coding.sh: …` | Set `CODING_SH_HOME` to a temp dir, or `CODING_SH_DEV_REAL_STORE=1` to use the real store. |
| `locked` | `Can't ingest: …` | Another ingest is running. Wait for it, then run `coding.sh ingest`. |
| `port_in_use` | `Can't start the collector: port 4318 is in use` | Stop the other process, or pass `--port 0` for any free port. Same for `ui`, `serve` and `proxy`. `init --proxy` writes no base URL while it can't use `proxy.port`: another program holds it, it is 0, or this home's proxy runs on another port. It prints the command that fixes it, such as `coding.sh config set proxy.port 4321`. Run that, then `coding.sh init --proxy` again. |
| `already_running` | `A coding.sh proxy is already running on http://127.0.0.1:4320 (pid 4182)` | Use the running one, or stop it first: `coding.sh proxy stop`. |
| `proxy_failed` | `The background proxy did not start` | Read `~/.coding.sh/proxy.log`, or run `coding.sh proxy` in the foreground to see the error. |
| `grader_error` | (judge grade) `grader error: …` (exit 2) | The grader could not grade, so there is no verdict. Check the grader's provider and API key, then run again. A fail verdict exits 1. |
| `fetch_failed` | (compare --parity) `Couldn't fetch https://example.com/: …` (exit 2) | Check the URL and that the site is reachable from this machine. A fetch that takes over 30 s fails too. |
| `redirect_loop` | (compare --parity) `https://example.com/ redirects more than 10 times` (exit 2) | Open the URL in a browser or `curl -sI` it to see where the redirects go. |
| `command_failed` | (compare --parity) `"npm run render" exited 1 and printed no page` (exit 2) | Run the command yourself; it must print the page's HTML on stdout. |
| `not_found` | `Can't find session "nope"` (a session id, a unique prefix of 4+ characters, or the `x_` alias coding.sh prints for one), `No sessions captured yet`, `Can't find experiment "a"` | List what exists: `coding.sh sessions`, `exp list`, `dataset list`, `eval list`, `harness list`. |
| `config_changed` | `Can't resume exp_…: its config changed since it started (dataset, task)` | `--resume` refuses when the dataset version, graders, trials, task, agent script or timeouts differ from the interrupted run. Restore them, or start a new run without `--resume`. |
| `target_exists` | `traces/ is not empty` (export --evidence) | Pass `--force` to write into it anyway, or pick an empty directory. |
| `file_in_use` | `Can't replace the export in out/: another program has one of its files open` (export trajectories --out DIR --force, mostly on Windows) | Close the program holding `trajectories.jsonl` or `manifest.json`, then run the command it prints. The earlier export is left as it was. |
| `already_complete` | `exp_… already finished; nothing to resume` | The run is done: `coding.sh exp show <id>`. |
| `busy` | `exp_… is still running (pid 4182 on desk); stop it first`, `an ingest is running and holds the store: …` (purge) | Another process is running it. Stop that process, or wait; `coding.sh exp status` shows its progress. For purge, try again in a minute. |
| `too_broad` | `the --rule patterns match more than 10000 distinct values, which is ordinary text, not one secret` (purge) | Anchor the pattern on the secret's prefix and length, and check it with `--dry-run`. |
| `cancelled_experiment` | `Experiment base (…) was cancelled after 3 case runs; comparing a partial result is misleading` | Re-run the experiment, or pass `--force` to `exp compare` to compare the partial result. |
| `arm_failed` | `arm cand: the first run failed: …` (exp metrics) | Run that arm's command by hand. It must exit 0 and print a JSON object of numbers. |
| `no_pairs` | `No pair finished in both arms, so there is nothing to compare` (exp metrics) | Read the run errors in the report, fix the arm, and rerun. |
| `unsupported_store` | `coding.sh sql reads the SQLite index; this store is postgres://…@db/csh`, `coding.sh purge rewrites the SQLite index; …`, a `--where` with event keys or bare words on a store plugin with no query path, a key an older Postgres or ClickHouse plugin doesn't know, a score filter (`score.<name>`, `invariant:`, `is:violating`), `view:<name>` or `sql:<name>`, `--facets score.<name>`, `stats --by score:<name>` or `judge agreement` on a store that does not keep scores | For sql, use `coding.sh export`, which reads every store, or query the database with its own client. For purge, remove the value with the database's own tools. For `--where`, upgrade the plugin, or use session keys only. For a score filter, facet or split, drop it or use the SQLite store. For `view:`, write the view's query instead. For `sql:`, use the SQLite store. For `judge agreement`, use the SQLite store. |
| `timeout` | `the query ran past 10s and was stopped` (sql, or `sql:<name>` in a `--where`, exit 2) | Narrow the query, or pass a longer `--timeout`. A `sql:<name>` query has 10 s: `coding.sh sql --run <name> --timeout 60` shows how long it takes. |
| `not_a_repo` | `not a git repository: /home/user/notes` (attribution, blame) | Run it inside the repository, or pass `--repo <dir>`. |
| `unknown_rev` | `no commit named no-such-branch in /work/demo` (attribution, blame) | Pass a branch, tag or commit that exists to `--rev`: `git log --oneline -n 20`. |
| `clickhouse_unreachable` | `Can't import from ClickHouse: can't reach ClickHouse at http://127.0.0.1:8123: ECONNREFUSED` (collector import) | Check the URL and port (8123, or 8443 with TLS) and that the server is up: `curl http://127.0.0.1:8123/ping`. `The import stopped after 5000 spans (455 sessions stored): …` means the connection dropped part-way and three more tries failed: those spans and their sessions are stored, so run the command it prints to read the rest. |
| `clickhouse_unauthorized` | `ClickHouse refused the credentials: … Authentication failed …` (collector import) | Pass the user and password in the URL or as `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD`. |
| `clickhouse_error` | `ClickHouse error: …` (collector import) | Usually a bad `--where`. Check the condition in your own client, or run with `--dry-run` first. A missing table is `not_found`: name it with `--table db.table`. `The import stopped after … spans (… sessions stored): …` is ClickHouse failing on a later page (a memory or time limit): what was read is stored, and the command it prints reads the rest. |
| `sql_error` | `SQLite: no such column: foo` (sql, or `sql:<name>` in a `--where`, exit 2) | List the tables and columns: `coding.sh sql "select name, sql from sqlite_schema"`. Run a `sql:<name>` query alone with `coding.sh sql --run <name>`. See [Query language](https://coding.sh/docs/query#tables). |
| `judge_error` | `The pairwise judge failed on every case: …` | Check the judge's `provider`, `model`, `baseURL` and API key variable, then re-run `exp compare --pairwise`. |
| `model_error` | ``Every model call failed (6 of 6 trials): claude-code: `claude -p` failed: …`` (exp ab) | Every replayed turn failed, so there is nothing to compare. Fix what the message names (the key, the login, the model name or the base URL), then run it again. When only some trials fail, exp ab warns and counts them as not passing. |
| `init_failed` | `no failed or flagged sessions in /work/demo in the last 14 days …` (eval init), a draft model that returned no usable JSON, or `evals/pdf has files eval init did not write, or that changed since: …` (eval init --force) | List the sessions it can draft from, further back, with `coding.sh eval candidates --flagged --since 90d --repo all` (with `--where`, `coding.sh sessions --where '<query>' --since 90d`), or name sessions with `--session <id>`. For a draft, check the provider and its API key. For --force, move the listed files out first, or pass `--force-all` to delete them. |
| `draft_suite` | `Suite pdf: 6 prompts in evals/pdf/triggers.toml still say TODO:` (eval run) | Write real prompts there, or have a model draft them: `coding.sh eval init pdf --skill <dir> --draft --force`. |
| `unsafe_edit` | `Can't set capture.mode: the edit would change other settings too` | Edit the config file by hand; the message prints its path. |
| `bad_budgets` | `Can't read the budgets: …` (budget, proxy --enforce-budget) | `budgets.json` in the data folder is not valid. Fix or delete it, then set the budgets again with `coding.sh budget set`. |
| `no_budget` | `answers has no budget_usd, so it can't be scheduled` | Add `budget_usd = 5` (or your cap) to the benchmark file. Printing the schedule works without one. |
| `ambiguous` | `2 tasks are named "…"`, `Session id prefix "9f1c" is ambiguous. It matches: …` | Pass one of the ids it prints, or more of the session id. |
| `exists` | `Target gh already exists in coding.sh.toml`, `bench/answers.toml already exists`, `An alert named "failures" exists` | Pick another name, or `--force` where offered. For an alert, `coding.sh alert rm <name>` first. |
| `delivery_failed` | `Test notification to webhook https://example.com/hook failed after 3 tries: POST … → 500` (alert test) | The webhook did not answer 2xx, or the command did not exit 0. Fix the target and run `coding.sh alert test <name>` again; until one succeeds, a target turned off after 5 failed deliveries stays off. On Windows a command runs in cmd.exe, where a sh command such as `notify-send` is not found: run a script by its full path, in a folder whose path has no spaces, as in `command:node C:\alerts\notify.mjs`. See [Run a command](how-to/alerts.md#run-a-command). |
| `conflict` | `Can't export to …: the directory is not empty` | Pick an empty directory, or add `--force`. |
| `no_agents` | `No supported agents found on this machine` | Install a supported agent, or use `coding.sh run -- <cmd>`. |
| `hook_missing` | `Can't find hook.mjs to install` | From a source checkout, run `npm run build` first. |
| `remote_unauthorized` | `https://obs.example.com refused the key. Nothing was changed` | `init --remote` needs an ingest key the server knows. A server with no configured keys prints its own only on the start that made them, and keeps them in `serve-keys.json` in its data folder. On the compose stack, copy the file out with `docker compose cp coding-sh:/data/serve-keys.json ./serve-keys.json`, then delete the copy. |
| `remote_unreachable` | `Can't reach https://obs.example.com: …. Nothing was changed` | Check the URL and that the server is up: `curl -s <url>/healthz`. |
| `remote_not_serve` | `https://obs.example.com/v1/ingest answered 404: that is not a coding.sh serve that takes ingest` | The URL points somewhere else, or at a `serve --role viewer` replica. Use the server's base URL (the one that answers `/readyz`), with the ingest role. |
| `remote_error` | `https://obs.example.com/v1/ingest answered 503. Nothing was changed` | The server is up but not ready, often while it waits for its database. Check `curl -s <url>/readyz` and try again. |
| `statusline_exists` | `Claude Code already has a status line: ~/bin/statusline.sh` (statusline install) | Keep it, or replace it with `coding.sh statusline install --force` (uninstall restores the old one). |
| `no_quota_reading` | `No plan usage reading for codex` (quota wait) | The agent has not reported plan usage yet. For Claude Code, install the status line (`coding.sh statusline install`) on a Pro, Max or Ultra plan; for Codex, run a session signed in with ChatGPT. `coding.sh quota` shows what there is. |
| `draft_failed` | `Couldn't draft a task from …: session … has no repo state; cannot build a task`, `… has neither a start snapshot nor a HEAD: …`, `… the session's repository … is gone` | Record the session inside a git repository, with hooks or `coding.sh run --`. A session backfilled from a transcript has no start commit. A moved repository goes back at its old path, or the session is recorded again. |
| `no_tasks` | `No validated tasks to run` | `coding.sh eval new` then `eval validate`, or add tool-eval tasks. |
| `unsupported_agent` | `Agent aider has no headless driver, so bundle … can't be run`, `--run forks Claude Code sessions; this one is codex` | Use an agent that can run headless. For `replay --fork`, leave out `--run`: it sends the one call again for any proxied agent. |
| `nothing_to_ablate` | `nothing to ablate: … is in neither bundle base nor any selected task's repo` (exit 2) | Check the `--without` path against `coding.sh harness list --json`. |
| `missing_key` | `--gateway needs an AI Gateway key in $AI_GATEWAY_API_KEY` (or `--gateway openrouter needs a key in $OPENROUTER_API_KEY (OpenRouter)`), `exp ab replays your sessions against the model API: set ANTHROPIC_API_KEY`, `refine asks a model to write the edit: set ANTHROPIC_API_KEY` | Export the named variable, or set `[gateway] apiKeyEnv` / `[gateway.<name>] apiKeyEnv`. The error prints the line that sets it. In PowerShell and cmd, the message names `$env:AI_GATEWAY_API_KEY`, and the line is PowerShell's `$env:AI_GATEWAY_API_KEY = '...'`; in cmd, run `set AI_GATEWAY_API_KEY=...` instead. For `exp ab` and `refine`, logging in to Claude Code or Codex also works: they run on your subscription. Without either, commit the AGENTS.md edit and run `coding.sh improve check` once new sessions arrive. |
| `missing_cli` | ``--provider claude-code runs `claude`, which is not on PATH`` | Install Claude Code (or Codex for `--provider codex`), or set an API key and use `--provider anthropic` or `openai`. |
| `not_logged_in` | ``--provider claude-code: `claude` is not logged in`` | Run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN`, or log in with `claude`; for Codex, `codex login`. |
| `no_rule` | `Issue 2 (npm test fails the same way in several sessions) has no line that fixes it: …` (improve fix) | Fix what the message says, such as the test command, instead of adding a line. |
| `missing_api_key` | `Driver model:anthropic/claude-sonnet-5 needs $ANTHROPIC_API_KEY`, `exp replay calls the Anthropic API with your own key, and $ANTHROPIC_API_KEY is not set`, `--fork calls the Anthropic API, and $ANTHROPIC_API_KEY is not set` | Export the variable it names, or for Anthropic a subscription token in `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`). The error prints the line that sets it. In PowerShell and cmd, the message names `$env:ANTHROPIC_API_KEY`, and the line is PowerShell's `$env:ANTHROPIC_API_KEY = '...'`; in cmd, run `set ANTHROPIC_API_KEY=...` instead. `exp replay` and `--fork` never reuse the agent's login (it is not stored). |
| `no_calls` | `This session has no model calls with stored requests` (replay --fork) | Capture the session through the proxy (`coding.sh init --proxy`) with `capture.mode = "full"`, then run the agent again. |
| `no_call` | `No stored model call comes before step 3` (replay --fork) | Fork a later step: the proxy started after that step's call. |
| `bad_step` | `step 40 is past the last step (31)` (replay --fork) | `coding.sh replay <session>` lists the steps. |
| `bad_with` | `--with "=x.md": expected DEST=SRC or a path`, `--with ../x.md is outside the fork's directory` | Give `--with AGENTS.md=fixed.md`, or a path inside the project or under `~/`. |
| `no_workdir` | `The session's directory /work/demo is not on this machine, so the fork has nothing to start from` (replay --fork --run) | Run it on the machine the session ran on, or fork without `--run`. |
| `workdir_exists` | `/tmp/fork already exists` (replay --fork --run --workdir) | Pick a new `--workdir`, or leave it out for a temp dir. |
| `no_prompt` | `The stored request has no prompt to start the agent with` (replay --fork --run) | Fork a step whose call starts from a user prompt, or fork without `--run`. |
| `nothing_to_check` | `Step 4's recorded reply was text, and the fork gave no single tool call to expect instead` (replay --fork --save-case) | Fork with a few trials first (`-k 3`), so the case has a tool call to expect. |
| `insufficient_data` | `Not enough to distill from: the corpus has 8 episodes; distilling needs at least 20` (refine distill) | Run more tasks, or run the printed step: your command again with `--min-episodes` and `--min-failures` at the corpus's counts (with `--experiment`), or further back (90 days, or twice a window of 90 days or more) in every repo. It keeps your other flags, such as `--distiller` and `--max-cost`. |
| `invalid_file` | `Couldn't import cases.csv: …`, `2 problems in labels labels.jsonl` (refine score) | Fix the file. Datasets accept JSONL, JSON and CSV. refine score prints each problem with its line number. |
| `invalid_config` | `Can't read config: …`, `Invalid serve configuration: …` (exit 2) | Fix the file or variable named in the message. See [Configuration](https://coding.sh/docs/config). |
| `no_config` | `No coding.sh.toml found in … or its parents` | `coding.sh toolevals init --cli <bin>` |
| `surface_failed` | `Couldn't read the gh surface: …` | The CLI or MCP server could not be started or listed. Run it by hand to see why. |
| `invalid_definition` | `bench/answers.toml: …` | Fix the benchmark file. |
| `invalid_cases` / `no_cases` | `Can't read cases from …`, `No cases in …`, `No decision points in sessions since 14d`, `No turn is labelled outcome:stuck` (exp ab, exit 2) | Check the workflow's cases directory. For `exp ab`, `refine test` and `refine run`, run the command it prints: your command again, looking twice as far back (at least `--since 90d`) and, when it looked in one repo, in every repo (`--repo all`). It keeps your other flags. The message lists what each behavior found. With `--label`, label some turns first: the message prints the command. |
| `session_labels_only` | `verdict:bad is on 3 whole sessions and on no turn` (exp ab --label, exit 2) | `exp ab --label` cuts before labelled turns. Run the printed command to label those sessions' turns, with the judge or in a review queue of turns. |
| `no_diff` | `Session … has no captured diffs`, `No stored runs in experiment exp_…` (judge slop) | The agent's capture records no diffs for its file changes, or the experiment is not a `compare` run (only those keep the agent's diff). Grade a diff directly: `git diff \| coding.sh judge slop --diff -`. |
| `over_budget` | `Estimated cost $3.10 is over --max-cost $1.00` (exp ab, exp replay, refine test, refine run) | Run the command it prints: your command again with fewer cases, `--limit` set to how many decision points the cap pays for at the estimate's average cost (`--n`, the replays per call, for `exp replay`). It keeps `--label`, `--max-cost` and your other flags. Or raise `--max-cost`. A run that passes the cap partway stops and can be resumed. |
| `cost_unknown` | `--budget needs a cost per run, and none is known: no cost known for 4 tasks (…)` (compare) | No stored run, source session or other task says what a run costs. Pass `--cost-per-run <USD>`. |
| `budget_too_small` | `--budget $0.10 fits no task: the cheapest costs $0.20 a run, times 2 arms x 1` (compare) | Raise `--budget`, or lower `--k`. |
| `bad_proposal` | `The proposer's reply is not a usable edit: …`, `… is not a usable cut: …` (refine propose, refine run) | Try again, or write the edit yourself and run `refine test` on it. `refine run` asks again and stops after three unusable replies in a row. |
| `proposer_failed` | `--proposer-command exited 1: …` (refine propose, refine run) | Run the command by hand with the prompt on stdin; it must print the JSON reply on stdout and exit 0. |
| `not_kept` | `r_… was not kept (reject: …)` (refine apply) | Apply only kept candidates, or pass `--force` to apply it anyway (the ledger records it). |
| `files_changed` | `AGENTS.md changed since r_… was tested`, `… changed since r_… was applied` (refine apply, refine rollback) | Run `refine test r_…` again on the current files, or pass `--force`. A forced rollback loses your later edits to the file. |
| `applied_over` | `r_… was applied over r_… on the same file; roll it back first` (refine rollback) | Roll back the newest apply first. |
| `already_applied` | `r_… is already in the working tree` (refine apply, exit 0) | Nothing to do. |
| `no_recordings` | `exp_… has no recorded model calls to replay` (exp run --replay) | Record a run first with `coding.sh exp run spec.json --record`, then replay that experiment. See [Replay LLM calls](https://coding.sh/docs/how-to/replay-llm-calls). |
| `not_replayable` | `None of these calls can be replayed` (exp replay) | Replay needs calls logged by `coding.sh proxy` with `capture.mode = "full"`: in `metadata` mode the request is not stored. |
| `missing_script` | `Run … has no captured script` | The workflow run can't be replayed. |
| `score_failed` | `Couldn't score wf_… on case-3: …` (workflows score) | The case's scorer threw. Check the case's truth file and, for a judge, its provider and API key. |
| `adaptive_samples` | `Experiment … ran adaptive samples: its trial count depends on its outcomes, so a paired CI over it is biased` (exp compare, toolevals compare) | Compare runs with a fixed trial count (`--trials`, `-k`). `exp compare --force` compares anyway. |
| `invalid_baseline` | `Baseline texp_… ran none of these tasks` (toolevals run --stop-on-regression) | Pass a baseline experiment of the same target and tasks. |
| `no_release` | `No coding.sh release has been published yet` | Install from source. |
| `update_check_failed` | `Couldn't check for updates: …` | Usually offline. Try again later. |
| `install_failed` | `npm install failed (exit 1): …` | Run the npm command it printed yourself to see the full error. |
| `no_install_target` | `coding.sh v… is out, but the release has no installable package` | Install with the one-line installer instead. |
| `error` | Any other failure. | Re-run with `--debug` and [open an issue](https://github.com/jackulau/coding.sh/issues). |

### Canceled (exit 130)

| Reason | Means |
|---|---|
| `canceled` | You answered no, or pressed Ctrl-C. `Canceled. Nothing was changed`. |

### Store version errors

Index migrations are one-way. A coding.sh that migrates `~/.coding.sh/index.db` to a newer schema
leaves every older install that shares it unable to open it, and ingest stops. So coding.sh
migrates only when it is sure, and keeps a copy to go back to.

| You see | Do this |
|---|---|
| `store_owned` | Run `coding.sh upgrade-store` from the install your hooks should run. It migrates the store and points the hooks there. Or use the install the message names. |
| `store_version` | You are running a source build or a stale `dist/`. Run `coding.sh upgrade-store` to migrate anyway (it keeps a copy), or use the release. |
| `store_newer` | A newer coding.sh migrated the store. Run `coding.sh update`, or `coding.sh upgrade-store --restore` when the message offers it. |
| `source_checkout` | Set `CODING_SH_HOME=$(mktemp -d)`, or `CODING_SH_DEV_REAL_STORE=1` to open the real store. |

Your captures are safe in every case: the hook keeps writing them to the spool, and they are
indexed once a coding.sh that can open the store runs. Meanwhile `coding.sh status`, the status
line and `coding.sh doctor` print `ingest stopped 4h ago` with the command that fixes it.

:::more When coding.sh migrates the store by itself
- **The store has an owner**: the coding.sh that `~/.coding.sh/bin/cli-path` names. Another install
  that would migrate it stops with `store_owned` and changes nothing.
- **A source checkout doesn't open the default home.** It stops with `source_checkout` unless
  `CODING_SH_HOME`, `--store` or `CODING_SH_STORE_URL` names a store.
- **Only a newer release migrates by itself.** The store records the newest coding.sh version that
  opened it. A build with a newer schema but not a newer version stops with `store_version`.

An upgrade in place (`coding.sh update`, `npm i -g coding.sh`) migrates as before, and an
`npm link` of a checkout counts as an install. A store from a release too old to record its version is
migrated by an install, and a source checkout stops the same way.
:::

:::more The copy kept before each migration
Before a migration changes a store that holds data, coding.sh copies the index to
`index.db.v<N>.bak` next to it (`N` is the schema it had).

- **Space.** On APFS, Btrfs and XFS the copy is a clone that takes no space until the files differ.
  Elsewhere it is a full copy, and the migration is refused, naming the space it needs, when that
  would not fit.
- **One copy is kept.** A later migration removes the older one. Delete the file once the new
  version works. `coding.sh purge` deletes it too, since a copy holds every event as it was.
- **Restore.** `coding.sh upgrade-store --restore` puts the copy back, from any coding.sh that knows
  the copy's schema. The index it replaces is kept as `index.db.v<N>.undone`, and later captures
  are ingested again from the spool.
- **After a restore** the build that migrated the store does not migrate it again by itself, and
  `bin/cli-path` points back at the install the upgrade took the hooks from.
- **In `--json`,** `upgrade-store` reports `"status": "migrated"` when it changed the schema,
  `"owned"` when it only made this install the store's owner (`from` equals `to`, no `backup`),
  and `"current"` when there was nothing to do.
- **With a store plugin,** `upgrade-store` reports `"plugin"`, or `"owned"` when it moved the hooks
  to this install. coding.sh migrates that store when it opens it.
:::

## Still stuck

- `coding.sh <command> --help` shows every option.
- `--debug` adds a stack trace to any error.
- [Open an issue](https://github.com/jackulau/coding.sh/issues) with the output of
  `coding.sh doctor --json` and `coding.sh version`. Check it for paths you'd rather not share first.
