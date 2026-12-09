<!-- Generated from packages/coding.sh/src/cli/registry.ts by packages/coding.sh/scripts/cli-reference.ts. Do not edit by hand. -->

# CLI reference

Every `coding.sh` command, argument and option, generated from the CLI's command registry. Run
`coding.sh <command> --help` for the same information in a terminal, or add `--json` to get it as JSON.

## Global options

Every command accepts these.

| Option | Default | Description |
|---|---|---|
| `--json` |  | Print one JSON document on stdout. |
| `--no-color` |  | Disable color (also NO_COLOR=1) |
| `--debug` |  | Show stack traces on errors. |
| `-h, --help` |  | Show help. |
| `--store <URL>` |  | Read and write this index store instead of the configured one (also CODING_SH_STORE_URL); skips auto-ingest. |
| `--blobs <URL>` |  | Read and write this blob store instead of the configured one, with or without --store (also CODING_SH_BLOB_URL; a postgres:// --store keeps blobs in the same DB) |
| `-v, --version` |  | Print the version. |

## Output and exit codes

- stdout carries the answer only. Progress, warnings and errors go to stderr.
- With `--json`, a command prints one JSON document on stdout. An error is one JSON line on stderr:
  `{"status":"error","reason":"<reason>","message":"<text>","next":["<what to do>:","<command>"]}`.
  `next` holds up to two lines: usually the step, then the command to run. An error for a missing key starts with the line that sets it. The reasons are listed in [Troubleshooting](../troubleshooting.md).
  When that step deletes or overwrites data, cannot be undone, or spends money, the error also has `askUser: true`
  and the text says the user must approve it first, unless a person runs the command at a terminal ([Troubleshooting](../troubleshooting.md#errors-by-reason)).
  An agent that reads such an error asks the user instead of running the step.
- Exit codes: `0` success, `1` error, `2` usage error (unknown option, bad value, missing `--yes`), `130` canceled.
- Commands that change agent config or start paid runs ask first. In scripts and CI, pass `--yes`; an agent passes it only once the user approves.

## Commands

| Command | Group | What it does |
|---|---|---|
| [`init`](#codingsh-init) | Capture | Set up capture hooks and the MCP server for every detected agent |
| [`doctor`](#codingsh-doctor) | Capture | Check agents, hooks, spool, store and the OTLP port |
| [`status`](#codingsh-status) | Capture | Show capture totals, each agent's last capture and the latest session |
| [`statusline`](#codingsh-statusline) | Capture | Print a Claude Code status line (model, cost, worst flag), or install it |
| [`quota`](#codingsh-quota) | Capture | Plan usage for the 5-hour and weekly windows, per agent, or wait for room |
| [`ingest`](#codingsh-ingest) | Capture | Move captured hook events from the spool into the index |
| [`run`](#codingsh-run) | Capture | Run any agent command and capture the session |
| [`collector`](#codingsh-collector) | Capture | Start a local OTLP/HTTP receiver for agents that export traces |
| [`proxy`](#codingsh-proxy) | Capture | Run a local Anthropic/OpenAI API proxy that logs every model call |
| [`serve`](#codingsh-serve) | Capture | Production server: OTLP + native ingest, viewer, health and metrics on one port |
| [`uninstall`](#codingsh-uninstall) | Capture | Remove coding.sh hooks and MCP entries from every agent |
| [`sessions`](#codingsh-sessions) | Explore | List captured sessions |
| [`views`](#codingsh-views) | Explore | Save a --where query under a name, for sessions --view, the MCP server and the viewer |
| [`proof`](#codingsh-proof) | Explore | Review a session's formal-verification integrity (escapes, checks, spec changes) |
| [`handoff`](#codingsh-handoff) | Explore | Build a deterministic $0 context-reset handoff brief for a session or multi-day work item |
| [`steer`](#codingsh-steer) | Explore | Advise whether to continue, nudge or intervene in a session, with a paste-ready steer |
| [`show`](#codingsh-show) | Explore | Show a session timeline with subagents and latency |
| [`tree`](#codingsh-tree) | Explore | Show a session and its subagents, or a whole run, as one tree, with rolled-up totals |
| [`replay`](#codingsh-replay) | Explore | Step through a session and see what it did to each file it touched |
| [`attribution`](#codingsh-attribution) | Explore | Which agent session wrote the lines each commit added; export them as Agent Trace |
| [`blame`](#codingsh-blame) | Explore | git blame with the agent session that wrote each line |
| [`diff-calls`](#codingsh-diff-calls) | Explore | Show what changed between two model calls, and why the second missed the prompt cache |
| [`search`](#codingsh-search) | Explore | Full-text search over prompts, replies, tool calls and errors |
| [`alert`](#codingsh-alert) | Explore | Notify a webhook or a command when failures, cost, sessions, a flag or a score cross a threshold |
| [`budget`](#codingsh-budget) | Explore | Spend budgets per day, week or month, for every session, one agent or repo, or the sessions a query matches |
| [`usage`](#codingsh-usage) | Explore | Tokens, cost, turns and cache hits by agent, model or day; cost by MCP server, skill or subagent type |
| [`cache`](#codingsh-cache) | Explore | Score prompt-cache health and name what breaks the cached prefix |
| [`stats`](#codingsh-stats) | Explore | Sessions, failures, cost, tokens and latency per day or week, split by agent, model, repo, flag, prompt or score, or a scorecard per model |
| [`sql`](#codingsh-sql) | Explore | Run one read-only SQL query against the SQLite index, or a query saved under a name |
| [`export`](#codingsh-export) | Explore | Stream sessions, events, labels or scores as JSONL or CSV, sessions as training trajectories, or raw traces to a directory |
| [`ui`](#codingsh-ui) | Explore | Open the local session viewer |
| [`mcp`](#codingsh-mcp) | Explore | Serve captured sessions to agents over MCP (stdio) |
| [`work`](#codingsh-work) | Explore | What needs you across every agent's sessions: blocked, failed, stalled, your turn, ready for review |
| [`eval`](#codingsh-eval) | Evaluate | Build eval suites from sessions, skills or cases, and run them |
| [`dataset`](#codingsh-dataset) | Evaluate | Manage versioned datasets of cases |
| [`prompt`](#codingsh-prompt) | Evaluate | Store, version, label, render, diff and measure local prompt templates |
| [`exp`](#codingsh-exp) | Evaluate | Run a task over a dataset, compare experiments and sweep configs |
| [`score`](#codingsh-score) | Evaluate | Add and list typed scores on sessions, events, cases and runs |
| [`review`](#codingsh-review) | Evaluate | Queues of sessions or turns to score by hand, one at a time, with one or more score configs |
| [`monitor`](#codingsh-monitor) | Evaluate | Score new sessions automatically with an LLM judge rubric, a command or an HTTP evaluator |
| [`invariants`](#codingsh-invariants) | Evaluate | Check, test, list, validate and prune compiled runtime invariants from invariants.toml |
| [`judge`](#codingsh-judge) | Evaluate | Grade one output or the slop in captured diffs, find and apply labels or fill a typed field on sessions with a model and check labels against yours, or check an LLM judge or a test verifier against human labels |
| [`toolevals`](#codingsh-toolevals) | Evaluate | Measure how well agents use a CLI, MCP server or API |
| [`workflows`](#codingsh-workflows) | Evaluate | Capture, measure and A/B-test multi-agent workflow runs |
| [`bench`](#codingsh-bench) | Evaluate | Dynamic benchmarks: fresh cases every run, same set for every contender |
| [`impact`](#codingsh-impact) | Evaluate | Validate workflow impact and local overhead: store footprint, surfaced issues, eval artifacts and before/after refinement results |
| [`improve`](#codingsh-improve) | Harness | What to fix first in your sessions, the line that fixes it, and whether your last AGENTS.md changes helped |
| [`harness`](#codingsh-harness) | Harness | Snapshot and list agent harness bundles; audit which memory and instruction files agents use |
| [`compare`](#codingsh-compare) | Harness | A/B two harness bundles on eval tasks |
| [`refine`](#codingsh-refine) | Harness | Improve AGENTS.md and skills in tested rounds, and protect their safety rules |
| [`gateway`](#codingsh-gateway) | Maintain | LLM gateways: detect routing, enrich sessions with billed cost |
| [`gc`](#codingsh-gc) | Maintain | Delete expired spool files, blobs and judge cache |
| [`purge`](#codingsh-purge) | Maintain | Remove a leaked secret from the store: events, search, blobs, spool, eval runs, recorded model calls |
| [`config`](#codingsh-config) | Maintain | Read and write ~/.coding.sh/config.toml |
| [`update`](#codingsh-update) | Maintain | Install the latest coding.sh release |
| [`upgrade-store`](#codingsh-upgrade-store) | Maintain | Migrate the store for this install, or put back the index from before a migration |
| [`version`](#codingsh-version) | Maintain | Print the version |

## `coding.sh init`

Set up capture hooks and the MCP server for every detected agent.

```text
coding.sh init [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--scope <SCOPE>` | `user` | Install into user or project config. One of: `user`, `project`. |
| `--mcp` | `true` | Register the coding.sh MCP server too (--no-mcp to skip) |
| `--import` | `true` | Import each agent's past sessions so the viewer opens on your history (--no-import to skip) |
| `--proxy` |  | Also route Claude Code and Codex model calls through the local proxy, and start it. |
| `--force` |  | Install hooks even when the agent already has coding.sh hooks in the other scope; with --proxy, replace a base URL or provider you set instead of chaining through it. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |
| `--dry-run` |  | Print the plan (agents, files, blockers) without writing anything. |
| `--diff` |  | With --dry-run, also print the full diff of every planned edit. |
| `--remote <URL>` |  | Also send new sessions to a team's coding.sh serve at this URL (an http sink named team) |
| `--key <KEY>` |  | With --remote, the server's ingest key, csh_ik_… (also CODING_SH_INGEST_KEY) |
| `--remote-mode <MODE>` | `metadata` | With --remote: metadata sends no prompts, code or tool output; full sends them. |

```sh
coding.sh init
coding.sh init --agent claude-code --yes
coding.sh init --no-import
coding.sh init --proxy
coding.sh init --dry-run
coding.sh init --remote https://obs.example.com --key csh_ik_…
```

- Copies the hook to ~/.coding.sh/bin (hook.sh, and hook.mjs for what it hands on) and points each agent at it: /bin/sh hook.sh outside Windows, node hook.mjs on Windows. Run init again to move hooks from an older version to hook.sh.
- Then imports the sessions each agent already keeps on this machine, for up to 8 seconds (CODING_SH_INIT_IMPORT_BUDGET_MS changes it). The rest imports in the background and shows up in the viewer as it lands. Running init again reads only new or changed transcripts.
- --remote checks that the server takes the key before writing anything, then adds the sink to ~/.coding.sh/config.toml (mode 600 where the OS has file modes). Run it again to change the URL, key or mode.
- Registers the MCP server with Claude Code, Codex, Cursor, OpenCode, Gemini CLI and Devin CLI (user scope only).
- --proxy sets ANTHROPIC_BASE_URL in Claude Code's settings.json and a coding-sh model provider in Codex's config.toml. A base URL the agent already used (a gateway, CLIProxyAPI, your own Codex provider) becomes the proxy's upstream instead of being replaced. The hook restarts a stopped proxy when a session starts.
- Every edited file is backed up to ~/.coding.sh/backups first; uninstall reverts it.

## `coding.sh doctor`

Check agents, hooks, spool, store and the OTLP port.

```text
coding.sh doctor [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--port <PORT>` | `4318` | OTLP receiver port to check. |
| `--conformance` |  | Instead: read each agent's transcripts and check the events against coding.sh's invariants (read-only) |
| `--since <WHEN>` | `7d` | With --conformance, only transcripts after this time: 7d, 12h, 30m or a date (local time) |
| `--max-events <N>` | `200000` | With --conformance, stop each agent after this many events. |

```sh
coding.sh doctor
coding.sh doctor --json
coding.sh doctor --conformance
coding.sh doctor --conformance --agent codex --since 30d --json
```

- A row marked ! is a warning, and --json lists each one under warnings with the command that fixes it. An agent is one when no hook for this coding.sh home is in its config or something blocks the hook; the last line then reads N agents not capturing. An agent whose only problem is a stale hook file it still runs may be capturing; the last line counts it as N agents with stale hooks. The exit code and ok in --json are 1 and false only when the spool or the store fails.
- --conformance runs each agent's backfill over the transcripts on this machine and checks the events: ids, timestamps, tool and subagent pairing, parent links, usage and prompts. It only reads: blobs are hashed and dropped, SQLite sources are read from a copy, and the coding.sh store is not opened. Exits 1 when any agent has a violation.

## `coding.sh status`

Show capture totals, each agent's last capture and the latest session.

```text
coding.sh status [options]
```

| Option | Default | Description |
|---|---|---|
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

- The Last capture row names the agents that captured a session in the last 7 days, most recent first: three, then +N more. An Update row appears when the update check's cache names a newer release.
- With --json: version; update (current, latest, available, checkedAt, and url, install and command when a newer release is out), read from the update check's cache with no network; lastCapture, one row per agent over the last 7 days (agent, at, sessionId, shortId), as the MCP status tool gives it; and index (updatedAt, ageMs, and stale: true while stale), absent until an ingest records its time.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh statusline`

Print a Claude Code status line (model, cost, worst flag), or install it.

```text
coding.sh statusline [action]
```

| Action | What it does |
|---|---|
| [`install`](#codingsh-statusline-install) | Set coding.sh as Claude Code's status line in the user settings.json |
| [`uninstall`](#codingsh-statusline-uninstall) | Remove the coding.sh status line, restoring the previous one |

```sh
coding.sh statusline install
coding.sh statusline uninstall
```

- With no subcommand it reads the status-line JSON Claude Code sends on stdin and prints one line: model, this session's cost, today's cost, and the single worst flag. It exits 0 even on error, so it never disrupts the agent.
- install writes settings.statusLine and backs the file up; uninstall restores it byte-for-byte (the previous status line, if any, comes back).

### `coding.sh statusline install`

Set coding.sh as Claude Code's status line in the user settings.json.

```text
coding.sh statusline install [options]
```

| Option | Default | Description |
|---|---|---|
| `--force` |  | Replace an existing status line (restored on uninstall) |
| `--dry-run` |  | Show what would change, write nothing. |

```sh
coding.sh statusline install
coding.sh statusline install --force
```

### `coding.sh statusline uninstall`

Remove the coding.sh status line, restoring the previous one.

```text
coding.sh statusline uninstall [options]
```

| Option | Default | Description |
|---|---|---|
| `--dry-run` |  | Show what would change, write nothing. |

```sh
coding.sh statusline uninstall
```

## `coding.sh quota`

Plan usage for the 5-hour and weekly windows, per agent, or wait for room.

```text
coding.sh quota [action]
```

| Action | What it does |
|---|---|
| [`wait`](#codingsh-quota-wait) | Block until a window resets or its use drops below a threshold |

```sh
coding.sh quota
coding.sh quota --json
coding.sh quota wait --window 5h
```

- With no subcommand it prints one row per agent and window: the percent used, when the window resets and how old the reading is.
- Claude Code's reading is the one the coding.sh status line saved from the rate_limits Claude Code sends it (Pro, Max and Ultra plans; install it with coding.sh statusline install). Codex's is the last token_count event in its newest rollout under CODEX_HOME/sessions (only the last 256 KB is read).
- Behind a Claude apps gateway, Claude Code also sends a spend limit: the row's window is spend, its use may pass 100%, and --json adds usedUsd, limitUsd and period when the gateway sent them.
- wait reads again at most once a minute and prints what it waits for on stderr; when there is room already, it says so on stderr and returns at once. With several windows it waits until each has room. It exits 0 when there is room, 1 when there is no reading, 2 on a usage error and 130 on Ctrl-C.

### `coding.sh quota wait`

Block until a window resets or its use drops below a threshold.

```text
coding.sh quota wait [options]
```

| Option | Default | Description |
|---|---|---|
| `--agent <AGENT>` |  | Only this agent's windows. One of: `claude-code`, `codex`. |
| `--window <WINDOW>` |  | Only this window (spend: Claude Code's spend limit behind a Claude apps gateway) One of: `5h`, `7d`, `spend`. |
| `--below <PERCENT>` | `90` | Room is back when use is under this percent. |

```sh
coding.sh quota wait
coding.sh quota wait --agent codex --window 5h --below 80
```

## `coding.sh ingest`

Move captured hook events from the spool into the index.

```text
coding.sh ingest [options]
```

| Option | Default | Description |
|---|---|---|
| `--backfill` |  | Also import agents' local transcript history. |
| `--rebuild` |  | Re-parse every stored session (of --agent) from its transcript and spool with the current adapters. |
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--since <WHEN>` |  | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `--background` |  | Don't wait for another ingest; exit quietly if one is running. With --backfill, imports history unless another import is running. |

```sh
coding.sh ingest
coding.sh ingest --backfill --since 30d
coding.sh ingest --rebuild --agent pi
```

- Rarely needed: read commands, the viewer and the MCP server ingest first, and the hook starts one when a session ends.
- After an upgrade, sessions stored by an older adapter parse are re-parsed in the background. --rebuild does it for every session now; a session whose transcript and spool lines are gone keeps its rows, minus duplicates, and one the adapter now reads as a copy of another stored session is removed.
- Run in the foreground, it also folds sessions that have events but no session row, and sessions tagged fold:error; doctor counts both.
- Ctrl-C stops it at the next line: what was read stays stored, the lock is released and it exits 130 (with --json, outcome interrupted). Run it again to finish.

## `coding.sh run`

Run any agent command and capture the session.

```text
coding.sh run [options] -- <CMD>...
```

| Argument | Required | Description |
|---|---|---|
| `cmd` | yes | Command and arguments after --. Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` | `wrapper` | Agent id to record. |

```sh
coding.sh run -- aider --message 'fix the tests'
```

- Exits with the command's exit code.

## `coding.sh collector`

Start a local OTLP/HTTP receiver for agents that export traces. Aliases: `otel`.

```text
coding.sh collector [action] [options]
```

| Action | What it does |
|---|---|
| [`import`](#codingsh-collector-import) | Import agent traces from a ClickHouse otel_traces table (OpenTelemetry Collector clickhouseexporter) |

| Option | Default | Description |
|---|---|---|
| `-p, --port <PORT>` | `4318` | Port to listen on (0 = any free port) |
| `--host <HOST>` | `127.0.0.1` | Interface to bind. |
| `--keep-raw` |  | Also keep each source span and log record as a blob on its event (off by default: one blob write per span) |

```sh
coding.sh collector
coding.sh otel --port 0
coding.sh collector import --clickhouse 'http://127.0.0.1:8123/?database=otel'
```

- Prints the OTEL_\* environment to stdout; status goes to stderr.
- import keeps its place per table and row filter (--all, each --where) and starts the next run an hour before it (a root span lands after its children); --from-start or a --since on the command line reads from --since again. A span stored once is never stored again.
- import tries a dropped connection or a 502, 503 or 504 three more times. A run that still fails keeps the pages it read, with their sessions, and prints the command that reads the rest.

### `coding.sh collector import`

Import agent traces from a ClickHouse otel_traces table (OpenTelemetry Collector clickhouseexporter).

```text
coding.sh collector import [options]
```

| Option | Default | Description |
|---|---|---|
| `--clickhouse <URL>` |  | ClickHouse HTTP URL, e.g. http://127.0.0.1:8123/?database=otel (user and password from the URL or CLICKHOUSE_USER / CLICKHOUSE_PASSWORD) |
| `--table <TABLE>` | `otel_traces` | Table to read (db.table also names the database) |
| `--since <WHEN>` | `7d` | Only spans that started after this: a duration (7d, 12h) or a date. When given, the run reads from there again instead of resuming. |
| `--from-start` |  | Read from --since again instead of resuming after the last span imported (nothing is stored twice) |
| `--where <SQL>` |  | Extra ClickHouse condition on the rows, e.g. "ServiceName = 'claude-code'". |
| `--all` |  | Read every span, not only traces with an agent span (gen_ai.\*, OpenInference, Vercel AI SDK, Claude Code, eve) |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh collector import --clickhouse 'http://127.0.0.1:8123/?database=otel'
coding.sh collector import --clickhouse https://ch.example.com:8443/ --table otel.otel_traces --since 30d --dry-run
coding.sh collector import --clickhouse 'http://127.0.0.1:8123/?database=otel' --from-start
```

## `coding.sh proxy`

Run a local Anthropic/OpenAI API proxy that logs every model call.

```text
coding.sh proxy [action] [options]
```

| Action | What it does |
|---|---|
| [`status`](#codingsh-proxy-status) | Show whether a proxy is running, and where (exit 1 when not) |
| [`stop`](#codingsh-proxy-stop) | Stop the running proxy: it finishes the calls in flight first, for up to 10 s |
| [`env`](#codingsh-proxy-env) | Print the lines that point ANTHROPIC_BASE_URL / OPENAI_BASE_URL at the proxy |

| Option | Default | Description |
|---|---|---|
| `-p, --port <PORT>` | `4320` | Port to listen on, 0 = any free port ([proxy] port) |
| `--host <HOST>` | `127.0.0.1` | Interface to bind ([proxy] host) |
| `--anthropic-upstream <URL>` | `https://api.anthropic.com` | Where Anthropic calls go, e.g. a gateway ([proxy] anthropic_upstream) |
| `--openai-upstream <URL>` | `https://api.openai.com` | Where OpenAI calls go ([proxy] openai_upstream) |
| `--background` |  | Start detached, print the URL once it answers (log: ~/.coding.sh/proxy.log) |
| `-q, --quiet` |  | No line per call on stderr. |
| `--enforce-budget` |  | Answer 429 (with Retry-After) instead of calling the API when a budget with no --repo and no --where that applies to the call is over its limit (coding.sh budget) |

```sh
coding.sh proxy
coding.sh proxy --background
coding.sh init --proxy
coding.sh proxy --anthropic-upstream https://gateway.example.com/anthropic
```

- Forwards /v1/messages (and count_tokens), /v1/chat/completions, /v1/responses and every other path to the real API with the client's own auth headers. Auth headers are never stored.
- Streams pass through as they arrive. A failed store write never fails the request.
- Calls from Claude Code and Codex land in the session their hooks capture; other clients get a proxy-&lt;hash&gt; session per conversation (or send x-coding-sh-session: &lt;id&gt;).
- Prints the environment to stdout as export lines; in PowerShell or cmd, as PowerShell's $env: lines, which codingsh proxy env \| Invoke-Expression runs. One line per call goes to stderr.
- --enforce-budget reads the spend at most every 30 s. Only a budget for every session or for an agent stops a call (claude-code and codex by their headers, every other client as proxy). A --repo or --where budget never stops one: the proxy does not know a call's repo or which session a query would match. count_tokens and other paths are never blocked.
- When the budgets can't be read, none stops a call for 30 s, and one warning prints for that read, not one per call. A budget whose own spend can't be read stops no call and gets a warning of its own.

### `coding.sh proxy status`

Show whether a proxy is running, and where (exit 1 when not).

```text
coding.sh proxy status
```

```sh
coding.sh proxy status
```

### `coding.sh proxy stop`

Stop the running proxy: it finishes the calls in flight first, for up to 10 s.

```text
coding.sh proxy stop
```

```sh
coding.sh proxy stop
```

### `coding.sh proxy env`

Print the lines that point ANTHROPIC_BASE_URL / OPENAI_BASE_URL at the proxy.

```text
coding.sh proxy env
```

```sh
eval "$(coding.sh proxy env)"
```

## `coding.sh serve`

Production server: OTLP + native ingest, viewer, health and metrics on one port.

```text
coding.sh serve [action] [options]
```

| Action | What it does |
|---|---|
| [`keygen`](#codingsh-serve-keygen) | Print a new ingest (or read) key once, plus the sha256 line for a config file |
| [`healthcheck`](#codingsh-serve-healthcheck) | Exit 0 when the server answers 200, 1 otherwise (Docker HEALTHCHECK) |

| Option | Default | Description |
|---|---|---|
| `--host <HOST>` | `127.0.0.1` | Interface to bind (also CODING_SH_HOST) |
| `-p, --port <PORT>` | `4318` | Port to listen on, 0 = any free port (also CODING_SH_PORT, PORT) |
| `--config <FILE>` |  | Config file instead of ~/.coding.sh/config.toml. |
| `--role <ROLE>` | `all` | viewer: a read replica with no ingest and no writer lock. One of: `all`, `viewer`. |
| `--insecure` |  | Allow a non-loopback bind with no keys (also CODING_SH_INSECURE=1) |

```sh
coding.sh serve
CODING_SH_STORE_URL=postgres://… CODING_SH_INGEST_KEYS=demo:$KEY CODING_SH_READ_KEYS='*:'$READ coding.sh serve --host 0.0.0.0
coding.sh serve --role viewer --host 0.0.0.0
```

- Routes: POST /v1/traces, /v1/logs, /v1/metrics (OTLP/HTTP), POST /v1/ingest (native), GET / and /api/\* (viewer), /healthz, /readyz, /metrics.
- Precedence: flags &gt; env &gt; --config file &gt; defaults. See docs/PRODUCTION.md for every setting.
- A non-loopback bind needs an ingest key and a read key (or basic auth), or --insecure; on loopback with no keys, ingest is open to project default, but only to requests that no proxy passed on. With trust_proxy set, a loopback bind needs keys too.
- Prints the URL (or one JSON document with --json) on stdout once ready; logs go to stderr. SIGTERM/SIGINT drain the queue (25s) and exit 0.

### `coding.sh serve keygen`

Print a new ingest (or read) key once, plus the sha256 line for a config file.

```text
coding.sh serve keygen [options]
```

| Option | Default | Description |
|---|---|---|
| `--project <ID>` | `default` | Project the key belongs to (read keys: \* for all) |
| `--read` |  | A read key (viewer, /api, /metrics) instead of an ingest key. |

```sh
coding.sh serve keygen --project demo
coding.sh serve keygen --read --project '*'
```

### `coding.sh serve healthcheck`

Exit 0 when the server answers 200, 1 otherwise (Docker HEALTHCHECK).

```text
coding.sh serve healthcheck [options]
```

| Option | Default | Description |
|---|---|---|
| `--url <URL>` |  | URL to probe (default http://127.0.0.1:&lt;port&gt;/healthz) |
| `-p, --port <PORT>` |  | The port of the default URL (default CODING_SH_PORT, PORT, serve.port in the config, or 4318) |
| `--timeout <MS>` | `3000` | Give up after this many milliseconds. |

```sh
coding.sh serve healthcheck
coding.sh serve healthcheck --port 8080
coding.sh serve healthcheck --url http://127.0.0.1:4318/readyz
```

## `coding.sh uninstall`

Remove coding.sh hooks and MCP entries from every agent.

```text
coding.sh uninstall [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--scope <SCOPE>` | `user` | Remove from user or project config. One of: `user`, `project`. |
| `--dir <DIR>` |  | With --scope project: the project directory (default: current directory) |
| `--proxy` |  | Only stop routing agents through the proxy (undo init --proxy) |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh uninstall --dry-run
coding.sh uninstall --yes
coding.sh uninstall --proxy
```

- Captured data in ~/.coding.sh is kept.
- Also undoes init --proxy. The proxy itself keeps running until coding.sh proxy stop.

## `coding.sh sessions`

List captured sessions.

```text
coding.sh sessions [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `-r, --repo <PATH|NAME>` |  | Only sessions in this repo: a path (matches at or under it; a checkout's root or a folder in a linked worktree takes in every worktree) or a repo name (its main checkout and every worktree) |
| `--since <WHEN>` |  | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-n, --limit <N>` | `20` | Maximum rows. |
| `--subagents` |  | Include subagent sessions (a --where with id:, parent:, is:root or is:child picks them itself) |
| `--empty` |  | Include sessions with no turn, tool call or model call (hidden by default) |
| `--include-runs` |  | Include trial sessions from eval, compare, exp and bench runs (a --where with is:trial, is:run or run: picks them itself) |
| `--project <ID>` |  | Only sessions in this serve project (default: all) |
| `--flag <NAME>` |  | Only sessions with this flag: looping, failure-streak, churn, no-progress, stalled, context-thrash, premature-completion, duplicate-fetch, …, or a tag such as skill:&lt;name&gt;. |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--view <NAME>` |  | Only sessions matching this saved view's query (coding.sh views list); with --where, both must hold. |
| `--fields <PATHS>` |  | With --json: print only these fields, as a comma list of dotted paths (id,title,stats.usage.costUsd). A path through a list picks from each item. Repeatable. |
| `--facets [<KEYS>]` |  | Count sessions per value instead of listing them: agent, model, provider, repo, launch, prompt, prompt.version, branch, flag, skill, hook, risk, risk.reason, proof.lang, kind, tool, mcp, or score.&lt;NAME&gt;[@&lt;SOURCE&gt;] (default: agent, model, repo, flag, skill, tool) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh sessions --where 'agent:codex cost>0.5 since:7d'
coding.sh sessions --where 'tool:Bash ok:false -flag:compaction'
coding.sh sessions --view codex-flagged --since 7d
coding.sh sessions --facets model,tool --where 'repo:coding-sh'
coding.sh sessions --facets score.failure --since 30d
coding.sh sessions --agent codex --since 7d
```

- --where: key:value clauses, AND by default; OR between clauses; ( ) to group; - to negate; a,b for either value; \* as a wildcard in text; &gt; &gt;= &lt; &lt;= and a..b on numbers. Bare words search prompts, replies, tool calls and errors (every word in one event).
- Session keys: agent, model, provider, repo, launch, prompt, prompt.version, branch, dir, title, id, run, parent, flag, skill, hook, hook.tokens, weights.edits, weights.changed, weights.checkpoint, since, until, duration, turns, tools, tool.errors, llm.errors, files, events, tests.passed, tests.failed, risk, risk.reason, proof.lang, proof.escapes, proof.oscillating, unverified.edits, invariant, score.&lt;name&gt;, tokens, tokens.in, tokens.out, cost, cache.breaks, cache.lost, cache.cost, unapproved, has, is. Event keys (the session has a matching event; event keys in one group match the same event): kind, tool, ok, mcp, error, event.duration, user, env, release, file, file.read (user, env and release read the session's start event and match on their own). Also sort:-cost, limit:N, view:&lt;name&gt; (a saved view) and sql:&lt;name&gt; (the sessions in a saved SQL query's session_id column). Full list with examples: https://coding.sh/docs/query.
- --facets counts each key over the query without that key's own clauses, so every value of a picked key still shows. --limit sets the values per key (default 10).
- --facets score.&lt;NAME&gt; counts sessions per value of that score, on the session or on one of its turns, over the query without its own score.&lt;NAME&gt; clauses (the same @&lt;SOURCE&gt;, or none). A session with several values counts once in each; numeric scores count per value. Postgres and ClickHouse stores keep no scores and refuse it.
- With --json each session is a digest: no stats.phases, no turn times in stats.turnsByModel, and each derail without the event it started at (eventId, index). show &lt;id&gt; --json has them all; --fields stats.phases, stats.turnsByModel or stats.derails prints them here.
- In --json, repo is the root of the checkout the session ran in. A session in a linked worktree also has repoMain, the main checkout's root.
- Without --subagents the list ends with how many child (subagent) sessions the same filters match and it left out; --json has that count as hiddenChildren, absent when there are none.
- Without --include-runs the list leaves out trial sessions from eval, compare, exp and bench runs (keeping user fan-outs that set CODING_SH_RUN_ID) and ends with how many it left out; --json has that count as hiddenRuns, absent when there are none.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh views`

Save a --where query under a name, for sessions --view, the MCP server and the viewer.

```text
coding.sh views <action>
```

| Action | What it does |
|---|---|
| [`save`](#codingsh-views-save) | Save a query as a view; saving a name that exists replaces its query |
| [`list`](#codingsh-views-list) | List the saved views, by name |
| [`rm`](#codingsh-views-rm) | Remove a view |

```sh
coding.sh views save codex-flagged --where 'is:flagged agent:codex'
coding.sh sessions --view codex-flagged
coding.sh views list
```

- A view keeps the query as typed and parses it again each time it is used, so since:7d means the 7 days before that run.
- sessions --view &lt;name&gt; lists the same sessions as sessions --where '&lt;the view's query&gt;'. With --where too, both must hold: each side is grouped on its own, so an OR or a negation in either keeps its meaning. --where's sort: and limit: win over the view's.
- Views live in the local index (SQLite or memory). The MCP sessions_list tool takes a view argument, and the viewer reads and writes them at /api/views. A store plugin without views (postgres, clickhouse) exits 1.

### `coding.sh views save`

Save a query as a view; saving a name that exists replaces its query.

```text
coding.sh views save <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | 1 to 64 letters, digits, '-', '_' and '.'. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | The query to save, in the --where language (keys: coding.sh sessions --help). A query that does not parse is refused (exit 2) |

```sh
coding.sh views save codex-flagged --where 'is:flagged agent:codex'
coding.sh views save slow --where 'duration>30m since:7d'
```

### `coding.sh views list`

List the saved views, by name.

```text
coding.sh views list
```

```sh
coding.sh views list
coding.sh views list --json
```

### `coding.sh views rm`

Remove a view.

```text
coding.sh views rm <NAME>
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The view's name (views list) |

```sh
coding.sh views rm codex-flagged
```

## `coding.sh proof`

Review a session's formal-verification integrity (escapes, checks, spec changes).

```text
coding.sh proof <SESSION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | yes | Session id, a unique prefix of one (4+ characters, like a git short hash), the x_ alias coding.sh prints for one, or 'latest'. |

| Option | Default | Description |
|---|---|---|
| `--check-disk` |  | Statically scan touched proof files on disk for remaining escape hatches (read-only) |
| `--strict` |  | Exit 1 when the verdict is tampered or incomplete, for CI and review gates. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh proof latest
coding.sh proof 9f1c2e --check-disk
coding.sh proof latest --strict --json
```

- Verdicts: verified (proof files touched, at least one passing check, last check passed, zero remaining escapes and zero tamper findings), incomplete (remaining escapes, failing last check or zero passing checks), tampered (statement, spec or config tampered, or checker bypass flag used), or no-proof.
- --check-disk scans touched proof files on disk with comments and strings blanked and executes no external checker.
- --strict exits 1 on tampered or incomplete and 0 on verified or no-proof.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh handoff`

Build a deterministic $0 context-reset handoff brief for a session or multi-day work item.

```text
coding.sh handoff [session] [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | no | Session id, a unique prefix of one (4+ characters, like a git short hash), the x_ alias coding.sh prints for one, or 'latest' (omit when using --work) |

| Option | Default | Description |
|---|---|---|
| `-w, --work <ID>` |  | Aggregate every session of a work item (work id, prefix, or member session id) into a multi-day handoff brief. |
| `--since <WHEN>` | `30d` | With --work: look the work item up among sessions started at or after this time. |
| `-o, --out <FILE>` |  | Write the handoff Markdown (or JSON with --json) to FILE and print its path. |
| `--max-dead-ends <N>` |  | Maximum unresolved failed approaches listed under Do Not Repeat (default: 8 for a session, 10 for --work) |
| `--max-sessions <N>` | `20` | With --work: maximum newest sessions shown in the timeline (original goal is preserved) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh handoff latest
coding.sh handoff --work w3f9a1c --out handoff.md
coding.sh handoff 9f1c2e --max-dead-ends 5 --json
```

- Deterministic and $0: runs locally over stored events with secret redaction and makes no model call.
- Prints copy-paste-ready Markdown on stdout and status notes on stderr, so `coding.sh handoff latest > handoff.md` writes a clean brief.
- Includes the original goal, changed files, passing checks, unresolved failed approaches under Do Not Repeat, supervision risk signals when medium or high, and formal-verification status when proof activity exists.
- With --work &lt;id&gt;, stitches every session of the work item chronologically into a multi-day timeline with direction pivots, union of changed files, deduplicated Do Not Repeat dead ends, proof rollup, and context-reset counts.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh steer`

Advise whether to continue, nudge or intervene in a session, with a paste-ready steer.

```text
coding.sh steer <SESSION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | yes | Session id, a unique prefix of one (4+ characters, like a git short hash), the x_ alias coding.sh prints for one, or 'latest'. |

| Option | Default | Description |
|---|---|---|
| `--prompt` |  | Print only the suggested steer prompt on stdout (nothing when status is continue) |
| `--strict` |  | Exit 1 when status is intervene, for scripts and orchestrators. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh steer latest
coding.sh steer latest --fresh
coding.sh steer 9f1c2e --prompt
coding.sh steer latest --strict --json
```

- Statuses: continue (no intervention needed), nudge (medium-priority issue to correct), or intervene (high-priority risk, tamper finding, blocked wait, oscillation, or context degradation).
- --prompt prints only suggestedSteer on stdout (or nothing with exit 0 when status is continue), ready to pipe into an orchestrator.
- --strict exits 1 when status is intervene and 0 on continue or nudge.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh show`

Show a session timeline with subagents and latency.

```text
coding.sh show <SESSION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | yes | Session id, a unique prefix of one (4+ characters, like a git short hash), the x_ alias coding.sh prints for one, or 'latest'; or a model call (its id, or &lt;session&gt;#&lt;n&gt;) |

| Option | Default | Description |
|---|---|---|
| `-n, --limit <N>` |  | List the first N events (default 200; a longer session shows as phases) |
| `--all` |  | List every event, with phase and day lines and derail markers. |
| `-f, --follow` |  | Keep printing new events as a running session goes on (Ctrl-C to stop) |
| `--turn <N>` |  | Show only turn N (the turn number review next and the turns view print) |
| `--fields <PATHS>` |  | With --json: print only these fields, as a comma list of dotted paths (session.id,session.stats.usage,phases). A path through a list picks from each item. Repeatable. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh show latest
coding.sh show 9f1c2e
coding.sh show 9f1c2e --all
coding.sh show 9f1c2e --turn 3
coding.sh show latest --follow
coding.sh show 'latest#-1'
```

- A session with more than 200 events shows one line per phase: the start, each resume, compaction and long idle gap, with where it derailed.
- --turn N lists the events of turn N, from its prompt to the next one, under the session's header. --json adds turn and turnEventCount, and events holds the turn's events. --turn needs the SQLite store.
- The session's scores print under Scores, and with --turn the scores on the turn's prompt under Scores on this turn: one line each with the name, the value, the source and who scored it, when, and the reason a judge or monitor gave (cut at 300 characters). Each block lists 10 and names the score list command for the rest. --json adds scores and turnScores when there are any.
- With --json a session with more than 200 events prints events: [] next to eventCount and phases; --limit N or --all lists the events. An event leaves out sessionId, agent and cwd when they equal the session's. subagents lists the first 50 subagent sessions and subagentCount is how many there are; when more are left, subagentsRest is the command that pages them all (tree --json).
- A model call logged by coding.sh proxy shows its system prompt, tools, settings, cache use, usage and cost (--all: the whole system prompt).

## `coding.sh tree`

Show a session and its subagents, or a whole run, as one tree, with rolled-up totals.

```text
coding.sh tree <SESSION|RUN> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session|run` | yes | A session id, prefix or x_ alias (the session and every subagent under it), or a run id (every agent of the fan-out) |

| Option | Default | Description |
|---|---|---|
| `--all` |  | From a subagent, show the whole tree from its top-level agent down. |
| `--run` |  | Read the argument as a run id (CODING_SH_RUN_ID), not a session. |
| `-n, --limit <N>` | `50` | With --json: most nodes in one page. |
| `--cursor <CURSOR>` |  | With --json: the nextCursor of the last page. |
| `--sort <KEY>` |  | List every node flat, highest first, in place of the tree. One of: `cost`, `duration`, `tokens`, `toolErrors`. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh tree latest
coding.sh tree 9f1c2e
coding.sh tree 9f1c2e --all
coding.sh tree my-fanout-123 --run
coding.sh tree latest --json --limit 100
coding.sh tree my-fanout-123 --run --sort cost --json --limit 5
```

- The tree is the session and every subagent under it, with per-node model, cost, tokens, duration and tool calls, and the tree's totals and worst flag.
- From a subagent, an in: line above the tree lists the sessions above it, from the top-level agent down: each by the shortest reference that opens it, and its role. --all shows the whole tree from the top-level agent.
- A node prints its session id, or the shortest reference that opens it when the id is over 40 characters, needs quoting in a shell, or is latest or last.
- With --json the tree comes a page at a time: 50 nodes, depth-first, with nextCursor and truncated: true when more are left. totals, worst and costliest (the node that cost the most) cover the whole tree on every page. A node whose parent was on an earlier page is at the top level of its page; depth and parentSessionId say where it hangs. Nodes are session digests, as in sessions --json.
- From a subagent, --json adds ancestors: the sessions above the tree's root (id, agent, role), the top-level agent first. depth counts from the top-level agent, so the root's depth is the number of ancestors.
- Separate agent processes group into one run when they share a run id: set CODING_SH_RUN_ID on the orchestrator that launches your fan-out, then pass that id.
- A run's tree holds every session with the run id. An agent of the run whose parent session is not in the run (the orchestrator that started it) nests under that parent and still counts as a top-level agent.
- That parent is marked as not in the run (inRun: false in --json) and is left out of the totals.
- --sort cost, duration, tokens (input plus output) or toolErrors lists the nodes highest first, a node without the number last. With --json they are tree, each with no children, paged as above. A run's orchestrator outside the run is left out, as it is from the totals, worst and costliest.

## `coding.sh replay`

Step through a session and see what it did to each file it touched.

```text
coding.sh replay <SESSION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | yes | Session id, a unique prefix of one (4+ characters, like a git short hash), the x_ alias coding.sh prints for one, or 'latest'. |

| Option | Default | Description |
|---|---|---|
| `--step <N>` |  | Show step N: its command and output, the diff it made, and the files touched so far. |
| `--to <M>` |  | Show what steps --step (default 1) through M changed together. |
| `--file <PATH>` |  | Print this file as of --step (default: the last step) |
| `--fork` |  | With --step: send the model call that made step N again, with the harness changed, and show the recorded and forked next action side by side. |
| `--with <DEST=SRC>` |  | With --fork: the fork's DEST (AGENTS.md or another instructions file, a rule or skill, or Claude Code's user-level instructions file in ~/.claude) has SRC's text; a bare PATH uses that file as it is now; DEST= drops it (repeatable) |
| `--harness <BUNDLE>` |  | With --fork: take the context files and model from this stored harness bundle. |
| `--model <MODEL>` |  | With --fork: send the call to this model. |
| `--system <TEXT|@FILE>` |  | With --fork: replace the system prompt. |
| `-k, --trials <N>` | `1` | With --fork: forked calls to send. |
| `--run` |  | With --fork: run Claude Code from step N in a copy of the session's directory, the stored history spliced into its requests, and show the recorded and forked steps. |
| `--verify <CMD>` |  | With --run: run this command in the fork's directory afterwards; exit 1 when it fails. |
| `--workdir <DIR>` |  | With --run: put the fork's copy here (default: a new temp dir), kept afterwards. |
| `--save-case <SUITE>` |  | With --fork: save step N as a case in evals/&lt;SUITE&gt; (eval run sends its stored request with the project's context files and fails it when it repeats the recorded action) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh replay latest
coding.sh replay 9f1c2e --step 12
coding.sh replay 9f1c2e --step 5 --to 20
coding.sh replay 9f1c2e --step 12 --file src/app.ts
coding.sh replay 9f1c2e --step 12 --fork --with AGENTS.md=fixed.md -k 3
coding.sh replay 9f1c2e --step 12 --fork --with AGENTS.md --run --verify 'npm test'
coding.sh replay 9f1c2e --step 12 --fork --with AGENTS.md --save-case forks
```

- File content is rebuilt from the agent's own tool calls: full writes, full reads and the edits applied to them. A file edited before any step showed it reads as unknown, with the reason, until a later read or write. A session run with `coding.sh run` also starts from its snapshot.
- The viewer has the same replay: the Replay button on a session page, or a link ending in ?step=N.
- --fork needs the session captured through coding.sh proxy (capture mode full): the stored request of the call that made step N is the fork's starting context. It calls the model with $ANTHROPIC_API_KEY (or $CLAUDE_CODE_OAUTH_TOKEN) or $OPENAI_API_KEY, at your cost. A context file is changed where the agent put it in the request; one it did not have is added as a "Contents of" section, the way Claude Code adds project instructions.

## `coding.sh attribution`

Which agent session wrote the lines each commit added; export them as Agent Trace.

```text
coding.sh attribution [action] [options]
```

| Action | What it does |
|---|---|
| [`export`](#codingsh-attribution-export) | Print one Agent Trace record (agent-trace.dev, RFC 0.1.0) per commit with agent lines, as JSONL |

| Option | Default | Description |
|---|---|---|
| `--repo <DIR>` |  | A directory in the git repository (default: the current one) |
| `--rev <REV>` | `HEAD` | Branch or commit to walk back from. |
| `--since <WHEN>` |  | Only commits after this time: 30d, 12h or a date in local time (default: the first captured session in the repo) |
| `--all` |  | Also list commits with no agent lines. |
| `-n, --limit <N>` | `50` | Maximum rows. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh attribution
coding.sh attribution --since 7d --rev main
coding.sh attribution --json
```

- Matches the lines each commit added to the lines each captured session added: the diff from its start state to its end snapshot, kept only for files its tools named or when it ran a shell or subagent call, and its own edit tool calls for the files that diff does not hold. A whole-file match (patch id) or a same-file line match counts; moved long lines count at lower confidence; braces and blank lines only follow a matched neighbor. A rebased commit still matches.
- A session gets credit for commits authored or committed from its start to 21 days later; of two sessions that wrote a line, the later one. Lines no session wrote belong to no session: a person wrote them, or an agent coding.sh did not capture. A session that ran a shell or subagent call can still be credited a file a person wrote in the same window, at lower confidence.
- Reads git only (log, diff, blame, notes). git-ai notes (refs/notes/ai), when present, credit lines no captured session matched. Each commit's result is kept in the store's key/value table.
- --json: one document with totals, the sessions credited and per commit its attributions (path, line ranges, session, agent, model, confidence, method). export --json: {version, records}.

### `coding.sh attribution export`

Print one Agent Trace record (agent-trace.dev, RFC 0.1.0) per commit with agent lines, as JSONL.

```text
coding.sh attribution export [options]
```

| Option | Default | Description |
|---|---|---|
| `--format <FORMAT>` | `agent-trace` | Output format. One of: `agent-trace`. |
| `-o, --out <FILE>` |  | Write the records to FILE instead of stdout and print its path. |
| `--viewer-url <URL>` | `http://127.0.0.1:4319` | Viewer base URL for each session link. |
| `--repo <DIR>` |  | A directory in the git repository (default: the current one) |
| `--rev <REV>` | `HEAD` | Branch or commit to walk back from. |
| `--since <WHEN>` |  | Only commits after this time: 30d, 12h or a date in local time (default: the first captured session in the repo) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh attribution export > agent-trace.jsonl
coding.sh attribution export --since 30d --out trace.jsonl
coding.sh attribution export --json
```

## `coding.sh blame`

git blame with the agent session that wrote each line.

```text
coding.sh blame <PATH[:LINE[-END]]> [options]
```

| Argument | Required | Description |
|---|---|---|
| `path[:line[-end]]` | yes | A file in the repo, optionally one line or a range (src/app.ts:40-60) |

| Option | Default | Description |
|---|---|---|
| `--rev <REV>` | `HEAD` | Blame the file as of this commit. |
| `--repo <DIR>` |  | A directory in the git repository (default: the current one) |
| `--since <WHEN>` |  | Match only commits after this time (default: the first captured session in the repo) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh blame src/app.ts
coding.sh blame src/app.ts:40-60
coding.sh blame src/app.ts --json
```

- Each line shows the commit that last changed it and, when a captured session wrote that line, the session (the shortest reference that opens it) and agent; '-' means no session did. Matching works as in coding.sh attribution.
- --json: {root, rev, path, unattributed, sessions, lines: [{line, commit, text, sessionId?, agent?, model?, confidence?, method?}]}.

## `coding.sh diff-calls`

Show what changed between two model calls, and why the second missed the prompt cache.

```text
coding.sh diff-calls <A> [b]
```

| Argument | Required | Description |
|---|---|---|
| `a` | yes | A model call: its id, a unique prefix of one (6+ characters), or &lt;session&gt;#&lt;n&gt; (#-1 is the last) |
| `b` | no | The call to compare it with (default: compare a with the call before it in its session) |

```sh
coding.sh diff-calls 9f1c2e4a7b3d
coding.sh diff-calls 'latest#3' 'latest#4'
coding.sh diff-calls 9f1c2e 4b7d1a --json
```

- Compares model, settings, tool definitions, the system prompt (line by line) and the message history, in the order the prompt cache reads them. Needs calls logged by coding.sh proxy; in capture mode metadata it compares hashes only.
- Name the earlier call first: the Cache and Why rows read b as a later call in a's conversation. It warns when b ran before a, or when the two calls are from different sessions.

## `coding.sh search`

Full-text search over prompts, replies, tool calls and errors.

```text
coding.sh search <TEXT>... [options]
```

| Argument | Required | Description |
|---|---|---|
| `text` | yes | Search text. Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `-n, --limit <N>` | `20` | Maximum rows. |
| `--project <ID>` |  | Only matches in this serve project (default: all) |
| `--where <QUERY>` |  | Only matches matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh search 'flaky test'
coding.sh search migration --where 'agent:codex kind:tool.start'
```

- Every word must appear in a match as a whole word, and the last word may also start a longer one: 'refactor tokeni' finds 'refactor the tokenizer'.
- Matches are listed best first. When a search matches more than 20,000 events (a word as common as 'the'), the local store lists them newest first instead.
- --where applies to each match: event keys (kind, tool, ok, …) to the matching event, session keys (agent, repo, cost, …) to its session. Keys: coding.sh sessions --help.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh alert`

Notify a webhook or a command when failures, cost, sessions, a flag or a score cross a threshold.

```text
coding.sh alert <action>
```

| Action | What it does |
|---|---|
| [`add`](#codingsh-alert-add) | Add an alert; a webhook alert prints its signing secret once |
| [`list`](#codingsh-alert-list) | List the alerts with their last state, and say which targets are off after failed deliveries |
| [`rm`](#codingsh-alert-rm) | Remove an alert |
| [`check`](#codingsh-alert-check) | Read every alert's measure, save its state, and notify each change of state |
| [`test`](#codingsh-alert-test) | Send a test notification (test: true) to an alert's target; a success turns a disabled target back on |

```sh
coding.sh alert add failures --measure failure-rate --over 0.5 --window 1d --notify webhook:https://example.com/hook
coding.sh alert check
coding.sh alert list
```

- States are OK, WARNING, ALERT and NO_DATA. An alert starts at OK, and only a change of state notifies. The measures are the ones coding.sh stats computes, over top-level sessions with their subagents' cost added (or including subagent sessions when --where scopes children or a run); score:&lt;NAME&gt; averages the scores of that name given to those sessions (coding.sh score, a judge, a review).
- A webhook gets a POST with the JSON body {alert, state, previous, value, threshold, direction, window, by, at, sessions, totalSessions, newSessions} (direction: "under" only with --under, by only with --by agent, sessions/newSessions on WARNING/ALERT for non-cost measures, totalSessions when more than 20 match) and three headers keyed with the alert's secret: X-Coding-Sh-Timestamp (unix seconds), X-Coding-Sh-Signature-V2: sha256=&lt;HMAC-SHA256 of "&lt;timestamp&gt;.&lt;body&gt;"&gt;, which covers the timestamp and the body, and X-Coding-Sh-Signature: sha256=&lt;HMAC-SHA256 of the body alone&gt;, which does not stop a replay. A receiver checks V2 and refuses a timestamp more than 5 minutes from its own clock. A command gets the same JSON on stdin and succeeds by exiting 0; on Windows it runs in cmd.exe.
- Each notification is tried 3 times, 1 s and then 2 s apart. A change that was not delivered is sent again by the next check. After 5 failed deliveries in a row the target is turned off; alert list says so, and a successful alert test turns it back on: the next check sends the changes it missed.
- alert check exits 0 unless the usage is wrong; with --json it lists each alert's state, value and groups. Run it from cron or Task Scheduler. coding.sh serve runs the same check every minute, the first a minute after it starts. The hook and the read commands never run alerts.
- Alerts, their states and their secrets are kept in ~/.coding.sh/alerts.json, mode 600 where the OS has file modes.

### `coding.sh alert add`

Add an alert; a webhook alert prints its signing secret once.

```text
coding.sh alert add <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Letters, digits, dot, dash and underscore, up to 64. |

| Option | Default | Description |
|---|---|---|
| `--measure <MEASURE>` |  | failure-rate (a share from 0 to 1), cost (USD), sessions, flag:&lt;FLAG&gt; (sessions with that flag or tag), or score:&lt;NAME&gt; (the mean of that numeric or boolean session score, true as 1; categorical and text scores are skipped) |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--by <GROUP>` |  | One state per agent, each notified on its own (default: one state for all sessions) One of: `agent`. |
| `--over <N>` |  | ALERT when the measure is above N. |
| `--warn <N>` |  | WARNING when the measure is above N and not above --over. |
| `--under <N>` |  | ALERT when the measure is below N instead (a falling score); not with --over or --warn. |
| `--warn-under <N>` |  | WARNING when the measure is below N and not below --under. |
| `--window <WINDOW>` |  | The sessions that started in this much time before the check. One of: `1h`, `1d`, `7d`. |
| `--notify <TARGET>` |  | webhook:&lt;URL&gt; (a signed JSON POST) or command:"&lt;CMD&gt;" (the same JSON on stdin) |
| `--no-data <STATE>` |  | State when the window has no sessions (or, for cost, no priced session; for score:&lt;NAME&gt;, no such score): ok, alert, or keep the last state (default: NO_DATA) One of: `ok`, `alert`, `keep`. |

```sh
coding.sh alert add failures --measure failure-rate --over 0.5 --window 1d --notify webhook:https://example.com/hook
coding.sh alert add spend --measure cost --warn 20 --over 50 --window 1d --by agent --notify command:"notify-send coding.sh"
coding.sh alert add spend --measure cost --warn 20 --over 50 --window 1d --by agent --notify "command:node C:\alerts\notify.mjs"
coding.sh alert add loops --measure flag:repeated-tool-failure --over 3 --window 1h --where 'agent:codex' --notify webhook:https://example.com/hook
coding.sh alert add helpful --measure score:helpful --under 0.5 --window 1d --notify webhook:https://example.com/hook
```

### `coding.sh alert list`

List the alerts with their last state, and say which targets are off after failed deliveries.

```text
coding.sh alert list
```

```sh
coding.sh alert list
coding.sh alert list --json
```

### `coding.sh alert rm`

Remove an alert.

```text
coding.sh alert rm <NAME>
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The alert's name (alert list) |

```sh
coding.sh alert rm failures
```

### `coding.sh alert check`

Read every alert's measure, save its state, and notify each change of state.

```text
coding.sh alert check [options]
```

| Option | Default | Description |
|---|---|---|
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh alert check
coding.sh alert check --json
```

### `coding.sh alert test`

Send a test notification (test: true) to an alert's target; a success turns a disabled target back on.

```text
coding.sh alert test <NAME>
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The alert's name (alert list) |

```sh
coding.sh alert test failures
```

## `coding.sh budget`

Spend budgets per day, week or month, for every session, one agent or repo, or the sessions a query matches.

```text
coding.sh budget <action>
```

| Action | What it does |
|---|---|
| [`set`](#codingsh-budget-set) | Add a budget, or change the limit of the one with the same period, agent, repo and --where |
| [`list`](#codingsh-budget-list) | List the budgets |
| [`rm`](#codingsh-budget-rm) | Remove a budget |
| [`status`](#codingsh-budget-status) | Spend against each budget: spend, limit, percent used, over or not, and when the period resets |

```sh
coding.sh budget set day 20
coding.sh budget status
coding.sh proxy --enforce-budget
```

- Spend is estimated: the cost of the sessions that started in the current period (subagents too), the same total coding.sh usage gives for that window. A session with no reported cost is priced from its tokens.
- A budget is over once its spend reaches the limit. Budgets are kept in ~/.coding.sh/budgets.json.
- The status line shows the highest budget once it passes 80% (budget 82%). coding.sh proxy --enforce-budget answers 429 to calls a budget over its limit applies to.
- A --where budget counts the sessions its query matches and their subagents. The status line counts it only for a day budget whose query uses session keys (agent, model, repo, flag, cost, ...), matched on the day's sessions it already read; a week or month --where budget, or one with an event key such as user:, env: or release:, is left out of the line. coding.sh proxy --enforce-budget never applies a --where budget.
- With --json, status gives each budget's spendUsd, limitUsd, percent, over, since and resetsAt (ISO times), and where when the budget has one.
- A budget whose spend can't be read, such as one whose --where no longer parses, prints an error in place of its numbers: in --json, error replaces spendUsd, percent and over, and limitUsd, since and resetsAt stay. The other budgets still report, and status exits 1.

### `coding.sh budget set`

Add a budget, or change the limit of the one with the same period, agent, repo and --where.

```text
coding.sh budget set <PERIOD> <USD> [options]
```

| Argument | Required | Description |
|---|---|---|
| `period` | yes | day (local calendar day), week (ISO week, from Monday) or month (calendar month) |
| `usd` | yes | The limit in USD, e.g. 20 or 2.50. |

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only this agent's sessions. |
| `--repo <PATH|NAME>` |  | Only sessions in this repo, as sessions --repo counts them: a path (stored absolute; matches at or under it; a checkout's root or a folder in a linked worktree takes in every worktree) or a repo name (its main checkout and every worktree) |
| `--where <QUERY>` |  | Only the sessions this query matches, with their subagents, e.g. 'user:u1', 'model:claude-opus-\*' or 'env:production' (keys: coding.sh sessions --help). The id ends in -w and 6 hex characters of the query's SHA-256. |

```sh
coding.sh budget set day 20
coding.sh budget set week 50 --agent codex
coding.sh budget set month 200 --repo .
coding.sh budget set day 5 --where 'user:alice'
```

### `coding.sh budget list`

List the budgets.

```text
coding.sh budget list
```

```sh
coding.sh budget list
coding.sh budget list --json
```

### `coding.sh budget rm`

Remove a budget.

```text
coding.sh budget rm <ID>
```

| Argument | Required | Description |
|---|---|---|
| `id` | yes | The budget's id (budget list) |

```sh
coding.sh budget rm week-codex
```

### `coding.sh budget status`

Spend against each budget: spend, limit, percent used, over or not, and when the period resets.

```text
coding.sh budget status [options]
```

| Option | Default | Description |
|---|---|---|
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh budget status
coding.sh budget status --json
```

## `coding.sh usage`

Tokens, cost, turns and cache hits by agent, model or day; cost by MCP server, skill or subagent type.

```text
coding.sh usage [options]
```

| Option | Default | Description |
|---|---|---|
| `--by <GROUP>` | `agent` | Group rows by. One of: `agent`, `model`, `agent-model`, `day`, `repo`, `mcp`, `skill`, `subagent`. |
| `--cache` |  | Prompt-cache economics instead: hit rate, read vs write tokens, read:write ratio, breaks and their cost, with what to change, and the estimate by token type. Not with --by mcp, skill or subagent. |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `-r, --repo <PATH|NAME>` |  | Only sessions in this repo, as sessions --repo and a repo budget count them: a path (matches at or under it; a checkout's root or a folder in a linked worktree takes in every worktree) or a repo name (its main checkout and every worktree) |
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-n, --limit <N>` | `20` | Maximum rows. |
| `--reprice` |  | Recompute estimated costs from the current price table first (waits up to 30 s while another process reprices or rebuilds stats) |
| `--baseline` |  | With --by agent or agent-model: a VS PUBLISHED column, each agent's published prompt-cache hit rate (Requesty, Apr 2026) and the points yours is above or below it; - for an agent the dataset does not list. |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh usage
coding.sh usage --baseline
coding.sh usage --cache --by model
coding.sh usage --by agent-model --since 90d
coding.sh usage --repo . --since today
coding.sh usage --by model --where 'repo:coding-sh tool:Bash'
coding.sh usage --by mcp
coding.sh usage --by subagent --json
```

- Totals cover every session in the window. --limit cuts only the rows: when it leaves some out, a line under the table says how many (20 of 28 days (--limit 20)), a step prints the rerun that shows them all, and --json has moreGroups. A scan that stops at 100,000 sessions says so under the table (Stopped after 100,000 sessions) and sets window.truncated in --json; cache doctor does the same.
- --by mcp, skill and subagent attribute cost to what sessions used, and every row in --json has basis: "attributed". mcp: one row per MCP server, with calls, failed calls, the bytes the results returned and their tokens (the stored count, else bytes / 4, marked ~), priced at the input rate of the session's model. skill: the whole sessions tagged skill:&lt;name&gt;; a session with two skills counts in both rows, so the rows do not add up to the total (rowsOverlap in --json). subagent: child sessions by subagent type (unnamed when there is none), with count, tokens, cost and median duration; their parents' own cost is left out. A T3 Code thread that switched agents is not a subagent: its cost stays with the parent's.
- --cache adds a line that splits the estimate into cache reads, cache writes, uncached input and output, each with its share. Reported and billed costs have no split; the line names them apart. --json has the split in each row and the total (estimatedCostByTokenType in USD, estimatedCostShareByTokenType, estimatedCostUnsplitUsd), except with --by mcp, skill or subagent.

## `coding.sh cache`

Score prompt-cache health and name what breaks the cached prefix.

```text
coding.sh cache [action] [options]
```

| Action | What it does |
|---|---|
| [`doctor`](#codingsh-cache-doctor) | Hit rate, a grade, and the cache breaks ranked by cost: cause, sessions, tokens re-billed, extra USD, the fix, and two calls to diff |

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-n, --limit <N>` | `200` | Read the stored requests of at most this many sessions with breaks, costliest first; the totals, the causes and the grade cover every session. |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh cache
coding.sh cache --agent claude-code --since 7d
coding.sh cache doctor --json
```

- With no subcommand it runs doctor, with the same options.
- Hit rate is cache reads / all prompt tokens, the CACHE READ column of coding.sh usage, over the same sessions. The breaks are the ones coding.sh show and usage count, so tokens and USD match theirs.
- Each break gets the first change between its two calls, in the order the cache reads a request: model-switch; tools-added, tools-removed, tools-reordered, tools-changed; system-volatile-line (a line that differs only in its numbers, such as a timestamp), system-changed; compaction (the history was compacted or rewritten, the name usage --cache and improve use); then idle (a wait past the cache lifetime) or other. Idle and other are not counted as avoidable.
- Grade: 60% the hit rate against 90%, 40% the share of prompt tokens re-billed for avoidable causes (a quarter or more scores 0). A 90+, B 80+, C 70+, D 60+, else F.
- Tool and system prompt causes need the requests: calls logged by coding.sh proxy in capture mode full. Without them a break is classified from hashes, message counts, the model and timing, and the report says how many were.
- --limit bounds only the sessions whose stored requests are read. The hit rate, breaks, tokens, USD and grade cover every session in the window, and the grade is the same at any --limit wherever the hashes and counts show the change. A session with stored requests past the limit is classified as one without them is, from hashes, message counts, the model and timing: a tools or system prompt change is named without its detail (tools-changed, system-changed), and a history edit that keeps the message count reads as other. --json has sessionsNotRead and breaksNotRead. A session with no stored requests reads the same at any --limit.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

### `coding.sh cache doctor`

Hit rate, a grade, and the cache breaks ranked by cost: cause, sessions, tokens re-billed, extra USD, the fix, and two calls to diff.

```text
coding.sh cache doctor [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-n, --limit <N>` | `200` | Read the stored requests of at most this many sessions with breaks, costliest first; the totals, the causes and the grade cover every session. |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh cache doctor
coding.sh cache doctor --agent claude-code --since 7d
coding.sh cache doctor --json
```

## `coding.sh stats`

Sessions, failures, cost, tokens and latency per day or week, split by agent, model, repo, flag, prompt or score, or a scorecard per model.

```text
coding.sh stats [options]
```

| Option | Default | Description |
|---|---|---|
| `-m, --measure <MEASURE>` | `sessions` | What the trend shows: sessions, failures, failure-rate, cost, tokens, tool-calls, tool-errors, tool-error-rate, llm-calls, llm-p95, ttft-p50, or score:&lt;NAME&gt; (mean of that numeric or boolean session score) |
| `--by <GROUP>` |  | One row per group, with its trend: agent, model, repo, flag, prompt, or score:&lt;NAME&gt;[@&lt;SOURCE&gt;] (default: one row per day or week). With --scorecard: one column per model (the default) or agent. |
| `--scorecard` |  | Compare models side by side: turns, and counts with a 95% interval for pushback and its kinds, cancelled turns, the median turn, failed file edits and failed shell commands. |
| `--per <BUCKET>` | `day` | Bucket size. One of: `day`, `week`. |
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `--until <WHEN>` |  | Only before this time (exclusive): 7d, 12h, today or a date in local time; --until 2026-11-09 leaves that day out (default: now) |
| `--all` |  | Count subagent sessions as their own rows (default: top-level sessions only, with each subagent's cost, tokens and tool calls added to its top-level session) |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh stats
coding.sh stats --measure cost --by model --since 30d
coding.sh stats --measure failure-rate --by agent --per week --since 90d
coding.sh stats --measure score:helpfulness --by prompt --since 30d
coding.sh stats --by flag --where 'agent:codex' --json
coding.sh stats --measure cost --by score:failure --since 30d
coding.sh stats --scorecard --since 90d
coding.sh stats --scorecard --by agent --where 'repo:coding.sh' --json
```

- Days and weeks start at local midnight (weeks on Monday). FAIL% = sessions with a failure flag: a flag with no colon, other than compaction, step-retried and resumed. TOOL ERR% = failed tool calls / tool calls. P95 LLM = the 95th percentile of the sessions' own p95 model-call latency; TTFT = the median of their median time to first token.
- With --measure score:&lt;NAME&gt;, numeric and boolean (true as 1, false as 0) session scores of that name are averaged per bucket and per group; categorical and text scores are skipped.
- With --by flag a session with several flags counts once in each; past the 6 largest groups the rest add up in "other". The same numbers: GET /api/metrics in coding.sh ui and coding.sh serve.
- --by score:&lt;NAME&gt; gives one row per value of that score, on the session or on one of its turns (numeric scores per value); @&lt;SOURCE&gt; counts only that source's scores. A session with several values counts once in each, and one with none in "(none)". Past the 6 largest groups the rest add up in "(other)", so a category named other keeps its own row. Postgres and ClickHouse stores keep no scores and refuse it.
- Without --all, a subagent's cost, tokens and tool calls count on its top-level session's day, agent, model and repo, so a subagent that ran under another agent or on a later day shows there; coding.sh usage books each subagent on its own.
- --json also prints waits: how often and how long the window's sessions waited on you, by kind, subagents included. GET /api/metrics does not have it. A store other than SQLite stops reading them at 100,000 sessions and sets waits.truncated.
- --scorecard prints one column per model, or per agent with --by agent. Turns, pushback, cancelled turns and the median turn count only top-level sessions launched interactively: a headless prompt is no person's reaction, and a subagent's prompt comes from its parent. A turn (a prompt and the work until the next one) counts under the model that made most of its model calls, or the session's model when it made none. Failed file edits and failed shell commands count the calls of every session, subagents and headless runs included, under that session's own model.
- Pushback (4 kinds): of the turns you answered with a prompt, the ones whose prompt names one of four kinds: intent ("not what I meant", "that's wrong"), undo ("undo that"), redo ("try again") or broken ("still failing"). Other corrections, such as "no, use the other helper" or "you forgot the docs", do not count. Cancelled turns: the turns you stopped, counted only where the capture records it (claude-code, codex, opencode, cursor, pi; not a T3 Code thread read from its own store, nor a claude-code turn captured in metadata mode, over OpenTelemetry, or by hooks that have not seen it end). Other turns are left out of that row, and a note says how many; a column with only those turns says not recorded, never 0.
- The failed rows count real failures only: not a shell command whose exit status is an answer (grep with no match, test -f, diff), and not a call you stopped. Each rate shows k/n, the percent and its 95% interval; the median turn has a 95% interval from 6 turns on. Every row but the pushback kinds also says how many sessions it read; a kind reads the same sessions as Pushback (4 kinds).
- With exactly two columns, DIFFERENCE is the second minus the first, with its 95% interval; where that interval includes 0 it says no clear difference. The intervals treat each turn and each call as independent, so the real uncertainty is larger. The models did different tasks, so a difference can come from the task mix: coding.sh compare runs two of them on the same tasks. --all changes nothing with --scorecard, and --measure and --per do not work with it.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh sql`

Run one read-only SQL query against the SQLite index, or a query saved under a name.

```text
coding.sh sql [query]... [options]
```

| Argument | Required | Description |
|---|---|---|
| `query` | no | One SELECT or WITH statement; none with --schema, --run, --saved or --rm. Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--csv` |  | Print CSV instead of a table. |
| `-n, --limit <N>` | `1000` | Most rows to return. |
| `--timeout <SECONDS>` | `10` | Stop the query after this long. |
| `--schema` |  | List every table and view with its columns, what one row is and its keys, instead of running a query. |
| `--save <NAME>` |  | Save the query under this name instead of running it; saving a name that exists replaces its query. |
| `--run <NAME>` |  | Run the query saved under this name (coding.sh sql --saved) |
| `--param <KEY=VALUE>` |  | With --run: the value of the query's :KEY placeholder (repeatable) |
| `--saved` |  | List the saved queries, by name. |
| `--rm <NAME>` |  | Remove the query saved under this name. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh sql "select agent, count(*) as n from sessions group by agent"
coding.sh sql "select tool, count(*) from events where kind = 'tool.end' and ok = 0 group by tool order by 2 desc" --csv
coding.sh sql "select tool, count(*) as calls, sum(ok = 0) as errors from tool_calls group by tool order by errors desc"
coding.sh sql --schema
coding.sh sql --save failing-tools "select tool, sum(ok = 0) as errors from tool_calls group by tool having errors >= :min order by errors desc"
coding.sh sql --run failing-tools --param min=5
```

- Read-only: the index is opened read-only with query_only on, and only one SELECT or WITH statement is accepted. INSERT, UPDATE, DELETE, ATTACH, PRAGMA statements and a second statement exit 2.
- Saved queries live in the index, in the saved_queries table. --save refuses a query the read-only check refuses (exit 2), and --run checks it again. A placeholder is :NAME; each needs a --param, and a --param the query has no placeholder for exits 2. SQLite binds the values: a plain decimal number as a number, anything else as text. An unknown name exits 1 and lists the saved names.
- Derived views, built for each query: session_state, turns, steps, llm_calls, tool_calls, file_changes, tests and subagents from sessions and events, and exp_runs from experiments and datasets. session_state has one row per session; the next seven join on (session_id, turn), and a step is one model call and the tool calls it asked for. exp_runs has one row per experiment run, with the session its case came from in source_session_id. coding.sh sql --schema lists their columns and keys.
- Postgres and ClickHouse stores are not supported here: use coding.sh export, or the database's own client.
- Tables, views and worked queries: docs/reference/query.md. Events keep their payload as JSON text: json_extract(payload, '$.command').

## `coding.sh export`

Stream sessions, events, labels or scores as JSONL or CSV, sessions as training trajectories, or raw traces to a directory.

```text
coding.sh export [what] [options]
```

| Argument | Required | Description |
|---|---|---|
| `what` | no | sessions, events, labels, scores or trajectories (not needed with --evidence) |

| Option | Default | Description |
|---|---|---|
| `--format <FORMAT>` |  | Output format: jsonl (default) or csv for rows; atif (default) or openai for trajectories. One of: `jsonl`, `csv`, `atif`, `openai`. |
| `-o, --out <FILE|DIR>` |  | Write the rows to FILE instead of stdout and print its path. With trajectories, a directory (a path ending in a slash or backslash, or one that exists) gets trajectories.jsonl and manifest.json. |
| `--evidence <DIR>` |  | Instead: write each matching session's events, tool inputs and full outputs, redacted, as files under DIR. |
| `--force` |  | With --evidence, write into a directory that is not empty. With trajectories and --out DIR, replace the trajectories.jsonl and manifest.json there. |
| `--sample <N>` |  | With trajectories: N of the matching sessions picked at random (after --limit) |
| `--seed <SEED>` |  | With --sample: the same seed picks the same sessions from the same matches (default: a new one, printed and kept in the manifest) |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `-r, --repo <PATH|NAME>` |  | Only sessions in this repo: a path (matches at or under it; a checkout's root or a folder in a linked worktree takes in every worktree) or a repo name (its main checkout and every worktree) |
| `--since <WHEN>` |  | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `--until <WHEN>` |  | Only before this time (exclusive): 7d, 12h, today or a date in local time; --until 2026-11-09 leaves that day out. |
| `--flag <NAME>` |  | Only sessions with this flag or tag, as in coding.sh sessions --flag. |
| `--subagents` |  | Include subagent sessions (and their events, labels and scores). A --where with id:, parent:, is:root or is:child picks them itself. |
| `--project <ID>` |  | Only sessions in this serve project (default: all) |
| `--name <NAME>` |  | With scores: only scores with this name. |
| `--source <SOURCE>` |  | With scores: only scores from this source. One of: `human`, `judge`, `code`, `api`, `monitor`. |
| `-n, --limit <N>` |  | Only the N newest matching sessions (or scores when exporting scores with no session filter; default: all) |
| `--where <QUERY>` |  | Only sessions (and their events, labels and scores) matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh export sessions --since 30d --format csv > sessions.csv
coding.sh export events --where 'agent:codex tool.errors>0' > events.jsonl
coding.sh export labels --format csv
coding.sh export scores --name helpfulness --source judge --format csv --out scores.csv
coding.sh export --evidence traces/ --where 'flag:repeated-tool-failure' --limit 20
coding.sh export trajectories --where 'tests.failed:0 tool.errors:0' > trajectories.jsonl
coding.sh export trajectories --format openai --sample 200 --seed 1 --out train/
```

- --evidence writes DIR/index.md and, per session, index.md (stats and a timeline), session.json, events.jsonl and tools/NNNN-&lt;tool&gt;.txt (one tool call: input and whole output, read back from the blob store). Everything is redacted first; a tool file stops at 200 KB and events.jsonl at 5 MB. The same index gives the same bytes. Prints DIR.
- export trajectories writes one session per line with its whole text, read back from the blob store and redacted: an ATIF-v1.8 trajectory (subagents embedded), or with --format openai a chat fine-tuning example ({messages, tools, metadata}). A session with no prompt text or no reply stored is skipped and the reason is given; so is every session when capture.mode is metadata. Context an agent carried over from before a compaction is marked is_copied_context in ATIF and left out of the openai messages. Prints a summary on stderr; with --out DIR, manifest.json lists what was written and skipped (docs/reference/query.md).
- JSONL rows are the stored objects, one per line. CSV has fixed columns (docs/reference/query.md); event payloads are a JSON column.
- export scores redacts string score values and comments with your [capture] rules (secrets always on). Without a session filter it exports every matching score, including event, case and run scores.
- Text cells that start with = + - or @ get a leading ' in CSV so a spreadsheet does not run them as formulas.
- Works on every store, Postgres and ClickHouse included (scores need a store that keeps scores). Rows are streamed, so memory stays flat.

## `coding.sh ui`

Open the local session viewer.

```text
coding.sh ui [options]
```

| Option | Default | Description |
|---|---|---|
| `-p, --port <PORT>` | `4319` | First port to try (0 = any free port) |
| `--host <HOST>` | `127.0.0.1` | Interface to bind. |
| `--open` | `true` | Open the browser (--no-open to skip) |

```sh
coding.sh ui
coding.sh ui --no-open --port 0
```

- Running coding.sh with no command opens the viewer (or sets up capture first).

## `coding.sh mcp`

Serve captured sessions to agents over MCP (stdio).

```text
coding.sh mcp [action] [options]
```

| Argument | Required | Description |
|---|---|---|
| `action` | no | serve (default): run the server; config: print how to register it. |

| Option | Default | Description |
|---|---|---|
| `--tools <SET>` | `all` | Tools to serve: all, or triage (9 read-only tools for fleet agents) One of: `all`, `triage`. |

```sh
coding.sh mcp config
coding.sh mcp
coding.sh mcp config --tools triage
```

- Agents start this themselves once coding.sh init has registered it.
- --tools triage serves work, status, sessions_list, session_get, session_tree, search, failures, usage and improve, and no prompts or skills (each names a tool it leaves out). A call to another tool names the set.
- mcp config --tools triage prints a server named coding-sh-triage, so it registers beside the coding-sh server init added.
- stdout carries MCP frames only.
- Tool calls ingest pending captures for up to 1.5 s (CODING_SH_READ_BUDGET_MS), then answer from what is indexed with a pending: {files, indexing} field.

## `coding.sh work`

What needs you across every agent's sessions: blocked, failed, stalled, your turn, ready for review.

```text
coding.sh work [action] [options]
```

| Action | What it does |
|---|---|
| [`show`](#codingsh-work-show) | What one item is doing, what it waits on, its files and child sessions, and the next step |
| [`ack`](#codingsh-work-ack) | Acknowledge one item's current cause, or a batch matching --probably-closed, --group or --bucket |
| [`snooze`](#codingsh-work-snooze) | Hide an item for a while; until then it shows only while it is in a more urgent bucket |

| Option | Default | Description |
|---|---|---|
| `--all` |  | Also list hidden items: running, done, acknowledged or snoozed. |
| `--stage <STAGES>` |  | Only items in these stages, hidden ones too (repeatable, or a comma list: review,approval) One of: `planning`, `executing`, `review`, `approval`, `done`. |
| `--kind <KINDS>` |  | Only items of these kinds: research or change (repeatable, or a comma list) One of: `research`, `change`. |
| `--mode <MODES>` |  | Only items in these execution modes: hitl or autonomous (repeatable, or a comma list) One of: `hitl`, `autonomous`. |
| `--bucket <BUCKETS>` |  | Only active items in these buckets (repeatable, or a comma list: blocked,failed) One of: `blocked`, `failed`, `stalled`, `turn`, `review`. |
| `--risk <LEVELS>` |  | Only items with this supervision risk (medium or high, including running items; repeatable, or a comma list) One of: `medium`, `high`. |
| `--by <FIELD>` |  | Group listed items by repo, branch or stage instead of bucket. One of: `repo`, `branch`, `stage`. |
| `--q <TEXT>` |  | Only items matching this text in title, repo, branch, id, workflow name or reason. |
| `-r, --repo <PATH>` |  | Only items whose root session ran under this directory, or in a repo with this name (default: every repo) |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `--since <WHEN>` | `7d` | Only items with a session started at or after this time: 7d, 12h, 30m, today, yesterday or a date. |
| `-n, --limit <N>` | `20` | Maximum rows. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh work
coding.sh work --agent claude-code --since 24h
coding.sh work --repo . --json
coding.sh work --stage approval
coding.sh work --mode autonomous --by repo
coding.sh work --risk high
coding.sh work show w3f9a1c
coding.sh work ack w3f9a1c
```

- A work item is a root session plus every session linked to it by parent (subagents, forks, workflow agents). A session a harness or a host such as T3 Code starts is its own item, and its row names the item that started it. An item's id is w plus 6 hex characters of a hash of its root session id, so it stays the same between reads.
- Items go in this order: blocked on you (a permission prompt, a question or a plan waits), failed (ended on API errors or failing tests, or a subagent it started failed), stalled (no end and quiet for 15 minutes or more), your turn (an interactive session whose turn ended), ready for review (ended with file changes). A wait or stall older than 12 hours is marked probably closed. Items with nothing to act on (running, done, acknowledged or snoozed) are hidden; --all lists them. A session whose end is only its last event (one read from its transcript, or an OpenTelemetry or SDK conversation) counts as running for 15 minutes after that event.
- Claude Code, Gemini CLI and Devin CLI hooks report permission prompts, and T3 Code reports its threads' approvals and questions from its store. Waits in other agents show as stalled, and the header names those agents. Your turn needs the launch mode, which Claude Code and Codex record.
- Each item also has a stage, where the work is: approval (a prompt, question or plan waits, acked or not), planning or executing (running or stalled; executing once a file changed or tests ran), review (stopped with a failure, your turn or changed files not acknowledged), or done. Its kind is change once a file changed, and research when it stopped without changing one. --stage lists the items in those stages, hidden ones too.
- ack hides the item's current cause only: a new prompt, failure or change brings it back. Acks and snoozes are kept in work.json in the coding.sh home. coding.sh status counts the items per bucket, and the statusline shows N need you for items blocked on you or failed.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

### `coding.sh work show`

What one item is doing, what it waits on, its files and child sessions, and the next step.

```text
coding.sh work show <ID> [options]
```

| Argument | Required | Description |
|---|---|---|
| `id` | yes | Work item id (w + 6 hex characters), or a session in the item: its id, a prefix or its x_ alias. |

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `7d` | Look the id up among sessions started at or after this time. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh work show w3f9a1c
coding.sh work show w3f9a1c --json
```

### `coding.sh work ack`

Acknowledge one item's current cause, or a batch matching --probably-closed, --group or --bucket.

```text
coding.sh work ack [id] [options]
```

| Argument | Required | Description |
|---|---|---|
| `id` | no | Work item id, or a session id in the item (omit when using a batch selector) |

| Option | Default | Description |
|---|---|---|
| `--probably-closed` |  | Acknowledge active items marked probably closed. |
| `--group <TEXT>` |  | Acknowledge active items matching this failure group or cause (e.g. "api 529") |
| `--bucket <BUCKET>` |  | Acknowledge active items in this bucket. One of: `blocked`, `failed`, `stalled`, `turn`, `review`. |
| `--dry-run` |  | List the items that would be acknowledged without writing work.json. |
| `--kind <KINDS>` |  | Narrow a batch ack to these kinds: research or change. One of: `research`, `change`. Repeatable. Takes a comma list too (a,b). |
| `--mode <MODES>` |  | Narrow a batch ack to these execution modes: hitl or autonomous. One of: `hitl`, `autonomous`. Repeatable. Takes a comma list too (a,b). |
| `--risk <LEVELS>` |  | Narrow a batch ack to items with this supervision risk (medium or high; repeatable, or a comma list) One of: `medium`, `high`. |
| `--q <TEXT>` |  | Narrow a batch ack to items matching this text. |
| `-r, --repo <PATH>` |  | Narrow a batch ack to items in this directory or repo. |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `--since <WHEN>` | `7d` | Look items up among sessions started at or after this time. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh work ack w3f9a1c
coding.sh work ack --probably-closed --dry-run
coding.sh work ack --group "api 529"
coding.sh work ack --bucket review --repo .
coding.sh work ack --bucket failed --risk high --dry-run
```

### `coding.sh work snooze`

Hide an item for a while; until then it shows only while it is in a more urgent bucket.

```text
coding.sh work snooze <ID> <DURATION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `id` | yes | Work item id, or a session id in the item. |
| `duration` | yes | How long: 30m, 2h, 1d, 2w. |

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `7d` | Look the id up among sessions started at or after this time. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh work snooze w3f9a1c 2h
```

## `coding.sh eval`

Build eval suites from sessions, skills or cases, and run them.

```text
coding.sh eval <action>
```

| Action | What it does |
|---|---|
| [`init`](#codingsh-eval-init) | Scaffold an eval suite in evals/&lt;name&gt;/: from failed sessions, a skill, or an app's cases |
| [`run`](#codingsh-eval-run) | Run eval suites and report pass@1, pass@k, pass^k, flaky tasks and saturation |
| [`candidates`](#codingsh-eval-candidates) | Rank captured sessions in this repo by how good an eval task each would make |
| [`new`](#codingsh-eval-new) | Draft a task from a captured session |
| [`import`](#codingsh-eval-import) | Add tasks from task directories (hand-written, or from eval export) |
| [`validate`](#codingsh-eval-validate) | Check the reference passes, near-misses fail and nothing leaks |
| [`crosscheck`](#codingsh-eval-crosscheck) | Ask a model whether stored solutions are valid and count where the verifier disagrees |
| [`audit`](#codingsh-eval-audit) | Replay a witness test on an experiment's passing runs and count the passes it refutes |
| [`trigger`](#codingsh-eval-trigger) | Check that the agent loads a skill when it should and not when it shouldn't |
| [`list`](#codingsh-eval-list) | List eval tasks |
| [`export`](#codingsh-eval-export) | Write a task to a directory |

- eval run exits 1 when a regression suite has a task that fails most of its trials. A capability suite reports its score and exits 0.
- pass@k is the chance at least one of k trials passes; pass^k is the chance all k pass. Both are estimated from every trial run.

### `coding.sh eval init`

Scaffold an eval suite in evals/<name>/: from failed sessions, a skill, or an app's cases.

```text
coding.sh eval init [name] [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | no | Suite name (default: the skill's or cases file's name, else failures or app) |

| Option | Default | Description |
|---|---|---|
| `--sessions` |  | Tasks from failed or flagged sessions in this repo (newest first) |
| `--session <ID>` |  | Tasks from these sessions instead: an id, a prefix or latest (repeatable) Takes a comma list too (a,b). |
| `--since <AGE>` | `14d` | With --sessions: how far back to look (30m, 12h, 7d, 2w) |
| `--limit <N>` | `10` | With --sessions: at most N tasks. |
| `--repo <DIR|all>` |  | With --sessions: sessions under this directory, or all, for another checkout or worktree of the project (default: this git repo) |
| `--verifier <CMD>` |  | With --sessions: command that passes only when a task is solved (default: guessed per session) |
| `--hidden-test <GLOB>` |  | With --sessions: test files to hide from the agent (repeatable) |
| `--where <QUERY>` |  | Tasks from the sessions this query matches (sessions --where syntax), instead of every failed or flagged one. |
| `--validate` |  | With --sessions or --where: validate each task before it goes into the suite. A session diff that passes the verifier becomes the reference and the task is marked validated; one that fails it, or that changes the tests the verifier runs, is kept as a near miss. |
| `--validate-k <N>` | `1` | With --validate: the session's end state must pass N of N verifier runs. |
| `--skill <DIR>` |  | Should / should-not trigger prompts for this skill. |
| `--should <PROMPT>` |  | With --skill: a prompt that should load it (repeatable) |
| `--should-not <PROMPT>` |  | With --skill: a prompt that should not (repeatable) |
| `--cases <FILE>` |  | Cases for an app or prompt: JSONL, JSON or CSV of {"input", "expected"}. |
| `--describe <TEXT|@FILE>` |  | What the app or skill should do: the judge's rubric when cases have no expected answer, and the brief for --draft. |
| `--command <CMD>` |  | Command that answers one case: the input arrives as JSON on stdin, the answer is what it prints. |
| `--url <URL>` |  | Or an HTTP endpoint that answers one case (POST) |
| `--draft [<PROVIDER|JSON>]` |  | Have a model write the prompts or cases you didn't give, marked draft (default provider: anthropic) |
| `--draft-model <MODEL>` |  | With --draft: the model. |
| `--purpose <PURPOSE>` |  | capability: a hill to climb (sessions default). regression: should pass nearly always, eval run exits 1 when it doesn't (skill and cases default) One of: `capability`, `regression`. |
| `-k, --trials <N>` | `3` | Trials per task, case or prompt. |
| `-a, --agent <AGENT>` |  | Agent that runs the suite (default: the sessions' agent, else claude-code) |
| `--force` |  | Replace an existing suite; refused when it holds files eval init did not write, or that you changed. |
| `--force-all` |  | Replace an existing suite and delete those files too. |

```sh
coding.sh eval init
coding.sh eval init --sessions --verifier 'npm test'
coding.sh eval init --skill .claude/skills/pdf --draft
coding.sh eval init support --cases cases.jsonl --command 'node app.mjs'
coding.sh eval init triage --describe 'Labels a support ticket bug, billing or other' --command 'node triage.mjs' --draft
```

### `coding.sh eval run`

Run eval suites and report pass@1, pass@k, pass^k, flaky tasks and saturation.

```text
coding.sh eval run [suite]... [options]
```

| Argument | Required | Description |
|---|---|---|
| `suite` | no | Suite name under evals/, or its dir (default: every suite in evals/) Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `-k, --trials <N>` |  | Trials per task, case or prompt (default: the suite's trials, else 3) |
| `-c, --concurrency <N>` |  | Parallel runs. |
| `-a, --agent <AGENT>` |  | Agent for task and skill suites (default: the suite's, else claude-code) |
| `--model <MODEL>` |  | Model for the agent. |
| `--harness <BUNDLE>` |  | Task suites: run this stored harness bundle (default: a snapshot of the project's current setup) |
| `--summary <FILE>` |  | Also append the report to FILE as Markdown, e.g. "$GITHUB_STEP_SUMMARY" in GitHub Actions. |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh eval run
coding.sh eval run failures --trials 5 --yes
coding.sh eval run triage --json
coding.sh eval run triage --summary "$GITHUB_STEP_SUMMARY"
```

### `coding.sh eval candidates`

Rank captured sessions in this repo by how good an eval task each would make.

```text
coding.sh eval candidates [options]
```

| Option | Default | Description |
|---|---|---|
| `--since <AGE>` | `14d` | How far back to look (30m, 12h, 7d, 2w) |
| `--limit <N>` | `10` | Show the best N. |
| `--repo <DIR|all>` |  | Sessions under this directory, or all (default: this git repo) |
| `--flagged` |  | Only failed or flagged sessions, the ones eval init --sessions drafts from. |
| `--all` |  | Also list the sessions that can't become a task, with the reason. |

```sh
coding.sh eval candidates
coding.sh eval candidates --since 30d --all
coding.sh eval candidates --repo all --json
```

### `coding.sh eval new`

Draft a task from a captured session.

```text
coding.sh eval new <SESSION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | yes | Session id, or 'latest'. |

| Option | Default | Description |
|---|---|---|
| `--name <NAME>` |  | Task name. |
| `--instruction <TEXT|@FILE>` |  | What the agent is asked to do (default: the session's first prompt) |
| `--statement <MODE>` | `first-prompt` | How to write the instruction when --instruction is not given. first-prompt: the session's first prompt. ledger: every user turn and approved proposal as a list of obligations, with the ones a later turn replaced left out. One of: `first-prompt`, `ledger`. |
| `--judge <JSON|FILE>` |  | With --statement ledger: the model that merges turns into obligations, e.g. {"provider":"anthropic"} (default: one obligation per turn, no model) |
| `--verifier <CMD>` |  | Command that passes only when the task is solved. |
| `--setup <CMD>` |  | Setup command (repeatable) |
| `--hidden-test <GLOB>` |  | Test files to hide from the agent (repeatable) |
| `--tag <TAG>` |  | Tag (repeatable) Takes a comma list too (a,b). |

```sh
coding.sh eval new latest --verifier 'npm test'
coding.sh eval new latest --instruction @prompt.md --verifier 'npm test'
coding.sh eval new latest --statement ledger --judge '{"provider":"anthropic"}' --verifier 'npm test'
```

### `coding.sh eval import`

Add tasks from task directories (hand-written, or from eval export).

```text
coding.sh eval import <DIR>...
```

| Argument | Required | Description |
|---|---|---|
| `dir` | yes | Task directory: task.json, instruction.md, optional repo/ (the start tree) and tests/ (hidden verifier files) Takes the rest of the arguments. |

```sh
coding.sh eval import tasks/*/
```

### `coding.sh eval validate`

Check the reference passes, near-misses fail and nothing leaks.

```text
coding.sh eval validate [task]... [options]
```

| Argument | Required | Description |
|---|---|---|
| `task` | no | Task id or name (repeatable; or use --tag) Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--tag <TAG>` |  | Validate every task with this tag, e.g. suite:&lt;name&gt; after eval import or eval run. |
| `--k <N>` | `5` | Reference must pass N of N runs. |
| `--keep` |  | Keep work directories. |
| `--strict-coupling` |  | Fail validation when a hidden test names an identifier or file only the reference introduces. |

```sh
coding.sh eval validate my-task
coding.sh eval validate --tag suite:failures --k 1
```

### `coding.sh eval crosscheck`

Ask a model whether stored solutions are valid and count where the verifier disagrees.

```text
coding.sh eval crosscheck <TASK> [options]
```

| Argument | Required | Description |
|---|---|---|
| `task` | yes | Task id or name. |

| Option | Default | Description |
|---|---|---|
| `--experiment <ID>` |  | Only runs from this experiment (default: every stored run of the task) |
| `--max <N>` | `5` | Runs to review (one model call each) |
| `--judge <JSON|FILE>` | `{"provider":"anthropic"}` | Reviewer model: {"provider":"anthropic"\|"openai"\|"gateway"\|"gemini"\|"claude-code"\|"codex"\|"mock","model":…}. |
| `--solver <BUNDLE>` |  | First solve the task once with this harness bundle and review that attempt too. |

```sh
coding.sh eval crosscheck my-task --experiment exp_01J…
coding.sh eval crosscheck my-task --solver claude-default --max 3
```

### `coding.sh eval audit`

Replay a witness test on an experiment's passing runs and count the passes it refutes.

```text
coding.sh eval audit <TASK> [options]
```

| Argument | Required | Description |
|---|---|---|
| `task` | yes | Task id or name. |

| Option | Default | Description |
|---|---|---|
| `--experiment <ID>` |  | Experiment whose passing runs to replay (required) |
| `--witness <FILE|PATH=FILE>` |  | Test for a requirement the verifier misses; written at its path relative to here, or at PATH. |
| `--witness-cmd <CMD>` |  | Command that runs the witness from the repo root. |
| `--requirement <TEXT>` |  | The requirement it checks, in the instruction's words. |
| `--promote` |  | Add the witnesses to the verifier afterwards (the task needs validating again) |
| `--count-ambiguous` |  | Also count refutations by a witness that refutes over half the passing runs. |

```sh
coding.sh eval audit add-neg --experiment exp_01J… --witness test/neg.test.js --witness-cmd 'node test/neg.test.js' --requirement 'handle negative numbers'
coding.sh eval audit add-neg --experiment exp_01J…
```

### `coding.sh eval trigger`

Check that the agent loads a skill when it should and not when it shouldn't.

```text
coding.sh eval trigger <SKILL> [options]
```

| Argument | Required | Description |
|---|---|---|
| `skill` | yes | Skill directory, or its SKILL.md; prompts come from triggers.toml next to it. |

| Option | Default | Description |
|---|---|---|
| `--spec <FILE>` |  | Trigger spec: [[should]] and [[should_not]] prompts (default: triggers.toml in the skill dir) |
| `--candidate <DIR>` |  | A/B: another version of the skill, installed under the same name. |
| `--description <TEXT|@FILE>` |  | A/B: the same skill with only its frontmatter description replaced. |
| `-a, --agent <AGENT>` |  | Agent to probe (default: the --harness bundle's, else claude-code) |
| `--model <MODEL>` |  | Model for the agent. |
| `--harness <BUNDLE>` |  | Start each arm from this harness bundle (its files, flags, env and model) |
| `-k, --k <N>` |  | Runs per prompt and arm (default: the spec's k, else 3) |
| `-c, --concurrency <N>` | `4` | Parallel runs. |
| `--seed <N>` | `1` | Seed for the run order and the bootstrap. |
| `--timeout <SEC>` |  | Seconds per run (default: the spec's timeout_s, else 120) |
| `--siblings <DIR>` |  | Install the skills in this dir in every arm (default: the skills next to &lt;SKILL&gt;) |
| `--no-siblings` |  | Install only the skill under test. |
| `--min-f1 <X>` |  | Exit 1 when the tested arm's F1 is under X (0 to 1) |
| `--fail-on <WHAT>` |  | Exit 1 when B answers fewer prompts right than A: the 95% CI below 0 and an exact sign-flip p below 0.05. One of: `regression`. |
| `--draft [<PROVIDER|JSON>]` |  | Write triggers.toml instead of running it: prompts of captured sessions that loaded the skill (should) or a sibling (should_not), then a model fills each side (default provider: anthropic) |
| `--draft-model <MODEL>` |  | With --draft: the model. |
| `--n <N>` | `8` | With --draft: prompts per side. |
| `--since <AGE>` | `90d` | With --draft: how far back to look for sessions. |
| `--repo <DIR|all>` |  | With --draft: sessions under this directory, or all (default: this git repo) |
| `--no-traces` |  | With --draft: draft from SKILL.md only, without reading captured sessions. |
| `--force` |  | With --draft: replace an existing triggers.toml. An agent passes it only once the user approves. |
| `--dry-run` |  | With --draft: print the draft without writing it. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh eval trigger .claude/skills/pdf --draft --dry-run
coding.sh eval trigger .claude/skills/pdf -k 3 --yes
coding.sh eval trigger .claude/skills/pdf --description @new-description.txt --fail-on regression --yes
coding.sh eval trigger skills/pdf --candidate skills-next/pdf --min-f1 0.8 --yes
coding.sh eval trigger .agents/skills/pdf -a codex --harness codex-base --yes
```

### `coding.sh eval list`

List eval tasks.

```text
coding.sh eval list [options]
```

| Option | Default | Description |
|---|---|---|
| `--status <STATUS>` |  | Only tasks with this status. One of: `draft`, `validated`, `rejected`. |
| `--tag <TAG>` |  | Only tasks with this tag. |

### `coding.sh eval export`

Write a task to a directory.

```text
coding.sh eval export <TASK> [options]
```

| Argument | Required | Description |
|---|---|---|
| `task` | yes | Task id or name. |

| Option | Default | Description |
|---|---|---|
| `-o, --out <DIR>` |  | Output directory (required) |
| `--format <FORMAT>` | `coding.sh` | coding.sh: task dir. harbor: a Harbor task (task.toml schema 1.4, the source session in solution/trajectory.json). atif: the source session as an ATIF-v1.8 trajectory.json. One of: `coding.sh`, `harbor`, `atif`. |
| `--force` |  | Replace the named target when it already exists. An agent passes it only once the user approves. |

## `coding.sh dataset`

Manage versioned datasets of cases.

```text
coding.sh dataset <action>
```

| Action | What it does |
|---|---|
| [`add`](#codingsh-dataset-add) | Add cases to a dataset (creates it when missing) |
| [`import`](#codingsh-dataset-import) | Import cases from a JSONL, JSON or CSV file |
| [`list`](#codingsh-dataset-list) | List datasets |
| [`mine`](#codingsh-dataset-mine) | Mine captured sessions into a versioned dataset with quality and near-duplicate filters |
| [`pairs`](#codingsh-dataset-pairs) | Mine DPO/RLHF preference pairs (prompt, chosen, rejected) from sessions sharing a prompt |
| [`stats`](#codingsh-dataset-stats) | Inspect a dataset's composition, input lengths and near-duplicate pairs |
| [`filter`](#codingsh-dataset-filter) | Materialize a filtered child dataset from an existing dataset |

### `coding.sh dataset add`

Add cases to a dataset (creates it when missing).

```text
coding.sh dataset add <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Dataset name. |

| Option | Default | Description |
|---|---|---|
| `--case <JSON|FILE>` |  | Case as JSON or a JSON file: {"input":…,"expected":…} (repeatable) |
| `--session <ID>` |  | Case from a captured session (repeatable) Takes a comma list too (a,b). |
| `--where <QUERY>` |  | A case from every top-level session matching a query, e.g. 'score.failure@judge:tool-error' (subagents only when the query names them). Empty sessions are skipped; sessions already in the dataset are not added again, but their cases take the sessions' current labels; at most 1000 new sessions per add. |
| `--sample <N>` |  | With --where: add a seeded random N of the matching sessions (or turns) instead of all. |
| `--seed <N>` | `0` | With --sample: sample seed. |
| `--grain <GRAIN>` | `session` | With --where: a case per session, or per turn (its prompt and last reply). With turn, the query's score.&lt;name&gt; terms are checked against each turn's own labels; needs the SQLite store. One of: `session`, `turn`. |
| `--split <SPLIT>` |  | Split for the added cases (default: stable hash of the case id, 60/20/20) One of: `train`, `dev`, `test`. |
| `--kind <KIND>` |  | Kind for the added cases: bad fails before the fix, guard and control pass before and after. One of: `bad`, `guard`, `control`. |
| `--note <TEXT>` |  | Version note. |
| `--dry-run` |  | Show the exact changes without writing anything. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh dataset add smoke --case '{"input":"2+2","expected":"4"}'
coding.sh dataset add labelled --session <ID> --split test
coding.sh dataset add failures --where 'has:score.failure' --sample 50 --dry-run
coding.sh dataset add stuck-turns --where 'score.outcome:stuck' --grain turn
coding.sh dataset add prompt-fix --kind control --case '{"input":"What is 2+2?","expected":"4"}'
```

### `coding.sh dataset import`

Import cases from a JSONL, JSON or CSV file.

```text
coding.sh dataset import <FILE> [options]
```

| Argument | Required | Description |
|---|---|---|
| `file` | yes | Path to the file. |

| Option | Default | Description |
|---|---|---|
| `--name <NAME>` |  | Dataset name (default: file name) |
| `--note <TEXT>` |  | Version note. |

### `coding.sh dataset list`

List datasets.

```text
coding.sh dataset list
```

### `coding.sh dataset mine`

Mine captured sessions into a versioned dataset with quality and near-duplicate filters.

```text
coding.sh dataset mine <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Dataset name. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--since <WHEN>` |  | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `-r, --repo <DIR|NAME>` |  | Only sessions in this repo or under this directory. |
| `-n, --limit <N>` |  | Maximum cases to keep. |
| `--min-turns <N>` |  | Only sessions with at least this many turns. |
| `--min-score <NAME=VAL>` |  | Only sessions whose numeric or boolean score meets this minimum, e.g. quality=0.8 or 'quality&gt;=0.8' (repeatable; quote a &gt;= filter, or the shell reads &gt; as a redirect) |
| `--exclude-flagged` |  | Exclude sessions with a failure flag (notes compaction, step-retried and resumed, and colon tags are kept) |
| `--dedupe-near <0..1>` |  | Drop near-duplicate inputs at or above this similarity threshold, e.g. 0.8 (in addition to exact dedup) |
| `--dedupe-method <METHOD>` | `jaccard` | Near-duplicate similarity algorithm: 5-shingle jaccard, 64-bit simhash, or 64-perm minhash. One of: `jaccard`, `simhash`, `minhash`. |
| `--split <SPLIT>` |  | Split for the mined cases (default: stable hash of the case id, 60/20/20) One of: `train`, `dev`, `test`. |
| `--tag <TAG>` |  | Extra tag for every mined case (repeatable, or a comma list: a,b) |
| `--proof-steps` |  | Mine formal-verification proof-step cases (failing proof goals with winning diffs or stuck goals) instead of whole-session cases. |
| `--proof-lang <LANG>` |  | With --proof-steps: only these proof languages (repeatable, or a comma list: lean,rocq) One of: `lean`, `rocq`, `dafny`, `verus`, `isabelle`, `tla`, `tlc`. |
| `--proof-outcome <OUTCOME>` | `all` | With --proof-steps: mine only solved transitions, only stuck goals, or all. One of: `solved`, `stuck`, `all`. |
| `--note <TEXT>` |  | Version note. |
| `--dry-run` |  | Show the exact changes without writing anything. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh dataset mine clean --where 'agent:claude-code' --min-turns 2 --exclude-flagged --dedupe-near 0.8
coding.sh dataset mine high-score --min-score 'quality>=0.8' --limit 50 --dry-run
coding.sh dataset mine proof-bench --proof-steps --proof-lang lean,rocq
coding.sh dataset mine stuck-proofs --proof-steps --proof-outcome stuck --dry-run
```

### `coding.sh dataset pairs`

Mine DPO/RLHF preference pairs (prompt, chosen, rejected) from sessions sharing a prompt.

```text
coding.sh dataset pairs <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Dataset name. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--since <WHEN>` |  | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `-r, --repo <DIR|NAME>` |  | Only sessions in this repo or under this directory. |
| `--score <NAME>` |  | Rank pairs by this numeric or boolean session score instead of session outcome (tests passed / clean vs failed / flagged) |
| `--min-margin <N>` |  | Minimum score or rank margin between chosen and rejected (default: strictly greater) |
| `--similarity <0..1>` | `0.85` | Prompt similarity threshold for clustering sessions onto one prompt. |
| `--dedupe-method <METHOD>` | `jaccard` | Similarity algorithm for prompt clustering: jaccard, simhash, or minhash. One of: `jaccard`, `simhash`, `minhash`. |
| `--split <SPLIT>` |  | Split for the mined pair cases (default: stable hash of the pair id, 60/20/20) One of: `train`, `dev`, `test`. |
| `--tag <TAG>` |  | Extra tag for every mined pair case (repeatable, or a comma list: a,b) |
| `-n, --limit <N>` |  | Maximum preference pairs to keep. |
| `-o, --out <FILE>` |  | Also write standard DPO JSONL ({prompt, chosen, rejected, ...}) to this file. |
| `--note <TEXT>` |  | Version note. |
| `--dry-run` |  | Show the exact changes without writing anything. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh dataset pairs dpo-v1 --where 'agent:claude-code' --score quality --min-margin 0.2
coding.sh dataset pairs dpo-outcomes --similarity 0.85 --dedupe-method simhash --out pairs.jsonl
```

### `coding.sh dataset stats`

Inspect a dataset's composition, input lengths and near-duplicate pairs.

```text
coding.sh dataset stats <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Dataset name or id. |

| Option | Default | Description |
|---|---|---|
| `--version <VER>` |  | Dataset version (default: latest) |
| `--near-threshold <0..1>` | `0.8` | Similarity threshold for near-duplicate pair count. |
| `--dedupe-method <METHOD>` | `jaccard` | Near-duplicate similarity algorithm: jaccard, simhash, or minhash. One of: `jaccard`, `simhash`, `minhash`. |

```sh
coding.sh dataset stats clean
coding.sh dataset stats clean --near-threshold 0.7 --dedupe-method minhash --json
```

### `coding.sh dataset filter`

Materialize a filtered child dataset from an existing dataset.

```text
coding.sh dataset filter <SRC> [options]
```

| Argument | Required | Description |
|---|---|---|
| `src` | yes | Source dataset name or id. |

| Option | Default | Description |
|---|---|---|
| `-o, --out <DST>` |  | Destination dataset name (required) |
| `--version <VER>` |  | Source dataset version (default: latest) |
| `--split <SPLIT>` |  | Keep only cases in these splits (repeatable, or a comma list: train,dev) One of: `train`, `dev`, `test`. |
| `--tag <TAG>` |  | Keep only cases carrying any of these tags (repeatable, or a comma list: a,b) |
| `--difficulty <LEVEL>` |  | Keep only cases at these difficulty levels (repeatable, or a comma list: medium,hard) One of: `easy`, `medium`, `hard`. |
| `--min-chars <N>` |  | Minimum input character length. |
| `--max-chars <N>` |  | Maximum input character length. |
| `--dedupe-near <0..1>` |  | Drop near-duplicate inputs at or above this similarity threshold, e.g. 0.8. |
| `--dedupe-method <METHOD>` | `jaccard` | Near-duplicate similarity algorithm: jaccard, simhash, or minhash. One of: `jaccard`, `simhash`, `minhash`. |
| `-n, --limit <N>` |  | Maximum cases to keep. |
| `--note <TEXT>` |  | Version note. |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh dataset filter raw --out clean --split train,dev --difficulty medium,hard --dedupe-near 0.8
coding.sh dataset filter raw --out short --min-chars 20 --max-chars 500 --dry-run
```

## `coding.sh prompt`

Store, version, label, render, diff and measure local prompt templates.

```text
coding.sh prompt <action>
```

| Action | What it does |
|---|---|
| [`set`](#codingsh-prompt-set) | Save a text or chat prompt as a new immutable version (unchanged content reuses latest) |
| [`get`](#codingsh-prompt-get) | Fetch a prompt by version or label and optionally render {{var}} placeholders |
| [`list`](#codingsh-prompt-list) | List stored prompts with latest version, count, active labels and updated time |
| [`label`](#codingsh-prompt-label) | Move or delete a mutable label pointer on a prompt |
| [`diff`](#codingsh-prompt-diff) | Show a line-by-line unified diff between two versions or labels of a prompt |
| [`metrics`](#codingsh-prompt-metrics) | Compare session metrics (failures, cost, tokens, latency and scores) across versions of a prompt |

- Prompts live locally under ~/.coding.sh/prompts/&lt;name&gt;/ as immutable content-hashed JSON versions (v1, v2, ...) plus mutable label pointers in labels.json.
- Identical consecutive saves reuse the latest version without bumping the version number, while moving any given labels.
- Variable substitution runs in a single pass, so a variable value containing {{other}} is never expanded again. Prompts are stored without redaction: keep secrets out of templates and pass them at runtime.
- Attribute traces to prompt versions by setting coding_sh.prompt.name / coding_sh.prompt.version (or gen_ai.prompt.\*, prompt.name / prompt.version, prompt_name / prompt_version) on OTel spans or passing promptName / promptVersion to SDK trace(). Filter sessions with --where 'prompt:&lt;name&gt; prompt.version:&lt;ver&gt;' or group across prompts with coding.sh stats --by prompt.

### `coding.sh prompt set`

Save a text or chat prompt as a new immutable version (unchanged content reuses latest).

```text
coding.sh prompt set <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Prompt name (1 to 80 letters, digits, '.', '_' or '-') |

| Option | Default | Description |
|---|---|---|
| `--text <STR>` |  | Text prompt template. |
| `--file <PATH>` |  | Read text prompt template from this file. |
| `--messages <JSON|FILE>` |  | Chat prompt messages as JSON array of {"role","content"} or a JSON file. |
| `--label <LABEL>` |  | Attach label(s) to this version, e.g. production (repeatable, or a comma list: a,b) |
| `--config <JSON|FILE>` |  | Optional model config JSON object or file, e.g. {"model":"claude-sonnet-4-5","temperature":0.2}. |
| `--note <TEXT>` |  | Version note. |

```sh
coding.sh prompt set triage --text 'Classify ticket ({{ticket}})' --label production
coding.sh prompt set triage --file prompts/triage.txt --config '{"model":"claude-sonnet-4-5","temperature":0}' --label staging
coding.sh prompt set assistant --messages '[{"role":"system","content":"Be concise."},{"role":"user","content":"{{question}}"}]'
```

### `coding.sh prompt get`

Fetch a prompt by version or label and optionally render {{var}} placeholders.

```text
coding.sh prompt get <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Prompt name. |

| Option | Default | Description |
|---|---|---|
| `--version <VER>` |  | Version to fetch, e.g. v1 (cannot be combined with --label) |
| `--label <LABEL>` | `latest` | Label to resolve. |
| `--var <KEY=VAL>` |  | Substitute {{KEY}} with VAL in a single pass (repeatable) |
| `--raw` |  | Print only the prompt text or chat messages JSON with no metadata lines. |

```sh
coding.sh prompt get triage --label production
coding.sh prompt get triage --version v1 --var ticket='login fails' --raw
coding.sh prompt get triage --json
```

### `coding.sh prompt list`

List stored prompts with latest version, count, active labels and updated time.

```text
coding.sh prompt list
```

```sh
coding.sh prompt list
coding.sh prompt list --json
```

### `coding.sh prompt label`

Move or delete a mutable label pointer on a prompt.

```text
coding.sh prompt label <NAME> <LABEL> [version] [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Prompt name. |
| `label` | yes | Label name, e.g. production or staging. |
| `version` | no | Existing version to point at, e.g. v2 (omit with --delete) |

| Option | Default | Description |
|---|---|---|
| `--delete` |  | Remove this label from the prompt. |

```sh
coding.sh prompt label triage production v2
coding.sh prompt label triage staging --delete
```

### `coding.sh prompt diff`

Show a line-by-line unified diff between two versions or labels of a prompt.

```text
coding.sh prompt diff <NAME> <A> <B>
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Prompt name. |
| `a` | yes | First version or label (e.g. v1 or production) |
| `b` | yes | Second version or label (e.g. v2 or staging) |

```sh
coding.sh prompt diff triage production staging
coding.sh prompt diff triage v1 v2 --json
```

### `coding.sh prompt metrics`

Compare session metrics (failures, cost, tokens, latency and scores) across versions of a prompt.

```text
coding.sh prompt metrics <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Prompt name. |

| Option | Default | Description |
|---|---|---|
| `-m, --measure <MEASURE>` |  | Optional measure to include, such as score:&lt;NAME&gt; (mean of that numeric or boolean session score) |
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `--until <WHEN>` |  | Only before this time (exclusive): 7d, 12h, today or a date in local time (default: now) |
| `--all` |  | Count subagent sessions as their own rows (default: top-level sessions only, rolling subagent spend up) |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh prompt metrics triage
coding.sh prompt metrics triage --since 14d --measure score:accuracy
coding.sh prompt metrics triage --where 'env:production' --json
```

## `coding.sh exp`

Run a task over a dataset, compare experiments and sweep configs.

```text
coding.sh exp <action>
```

| Action | What it does |
|---|---|
| [`ab`](#codingsh-exp-ab) | A/B an AGENTS.md, rule or skill edit on the decision points your agent recently got wrong |
| [`replay`](#codingsh-exp-replay) | Replay logged model calls against the real API, with your own key, varying the model, system prompt or a field |
| [`run`](#codingsh-exp-run) | Run an experiment, two tasks as one interleaved A/B, or a matrix of cells against a baseline cell |
| [`session`](#codingsh-exp-session) | Group runs into a session: new, note &lt;text&gt;, summary. exp run in it prints the delta against the previous run |
| [`compare`](#codingsh-exp-compare) | Compare two experiments case by case |
| [`regrade`](#codingsh-exp-regrade) | Grade a stored experiment's outputs again with new graders, without calling the task, and show what flipped |
| [`aa`](#codingsh-exp-aa) | Run one config twice (A/A) and store its run-to-run noise |
| [`sweep`](#codingsh-exp-sweep) | Race task configs with sequential halving, then re-score the winner on held-out cases |
| [`metrics`](#codingsh-exp-metrics) | A/B two metric commands (ms, bytes) in interleaved pairs |
| [`plateau`](#codingsh-exp-plateau) | Should an iteration loop stop? A restart e-detector over its experiments, and the version to ship (exit 3 stop, 2 too few, 0 continue) |
| [`show`](#codingsh-exp-show) | Show a stored experiment: pass rate, graders and failures |
| [`list`](#codingsh-exp-list) | List experiments, then the runs that have stored none yet |
| [`status`](#codingsh-exp-status) | Progress, ETA and cost so far of long runs (exp, compare, bench, workflows), and how to resume them |

- exp ab and refine call a model API with ANTHROPIC_API_KEY or OPENAI_API_KEY. With neither set they use a logged-in Claude Code (`claude -p`) or Codex (`codex exec`) instead and say so in one line; --provider claude-code or codex asks for one. Each call runs with no hooks, plugins, MCP servers or settings of yours, in an empty directory, with a throwaway CLAUDE_CONFIG_DIR or CODEX_HOME holding only a copy of the login. claude -p gets the session's own Claude Code tools and refuses every call, so none runs.
- On a subscription, costs are API-equivalent (what the same tokens would cost on the API), there is no spending cap unless you pass --max-cost, calls run 2 at a time, rate limits back off and retry, and a spent usage limit stops the run and keeps the finished trials.
- With no uncommitted harness edits, exp ab tests your last commit that changed AGENTS.md (or another instructions file), a rule or a skill (B) against the version before it (A).

### `coding.sh exp ab`

A/B an AGENTS.md, rule or skill edit on the decision points your agent recently got wrong.

```text
coding.sh exp ab [spec] [options]
```

| Argument | Required | Description |
|---|---|---|
| `spec` | no | JSON file with the same fields as the options (behavior, since, a, b, model, …); options override it. |

| Option | Default | Description |
|---|---|---|
| `--a <FILE|DIR|git:REV|BUNDLE|none>` |  | Baseline harness (default: git HEAD when B is omitted, else the repo's current files; with no uncommitted edits, the version before your last harness commit) |
| `--b <FILE|DIR|git:REV|BUNDLE|none>` |  | Candidate harness; a file replaces the harness file at its repo path, else the one with its name (default: your uncommitted edits, else your last harness commit) |
| `--behavior <ID[,ID]>` |  | Decision points to test: unverified-claim, done-while-failing, unchanged-retry (default: all) Repeatable. Takes a comma list too (a,b). |
| `--anchor <FILE>` |  | Module exporting your own anchor(s) (see the evals guide) Repeatable. |
| `--label <NAME[@SOURCE]:CATEGORY>` |  | Test on the turns labelled this way instead (score.&lt;NAME&gt;[@&lt;SOURCE&gt;]:&lt;CATEGORY&gt; in --where), whatever their age: a decision point before each turn's first action, judged on avoiding that category. Not with --anchor or --behavior. |
| `--since <DURATION|DATE>` | `14d` | Sessions started since (with --label: only when given) |
| `--agent <AGENT>` |  | Only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Only sessions under this directory (default: this git repo; with --label, every repo) |
| `-n, --limit <N>` | `40` | Maximum decision points. |
| `--provider <NAME>` |  | Who answers the next turn and judges it: an API (gemini reads GEMINI_API_KEY), or claude-code / codex to run `claude -p` / `codex exec` on your subscription (default: anthropic; with no API key set, a logged-in Claude Code, else Codex) One of: `anthropic`, `openai`, `openai-compatible`, `gemini`, `claude-code`, `codex`. |
| `--model <MODEL>` |  | Model for the next turn (default: the one the decision points were recorded with, else claude-sonnet-5-5 or gpt-6-sol) |
| `--judge-model <MODEL>` |  | Model for the judge (default: --model) |
| `--base-url <URL>` |  | API base URL (default: ANTHROPIC_BASE_URL / OPENAI_BASE_URL, else the provider's) |
| `--trials <N>` | `1` | Next turns per case and arm. |
| `-c, --concurrency <N>` | `4` | Parallel model calls. |
| `--max-cost <USD>` |  | Refuse to start when the estimate is over this, and stop once the spend passes it (API-equivalent dollars with claude-code or codex) |
| `--dry-run` |  | Show the decision points and the cost estimate; make no model calls. |
| `--watch` |  | Rerun when B's files change, one line per run; Ctrl-C to stop. |
| `--cache` | `true` | Reuse stored model responses (--no-cache to ask the model again) |
| `--name <NAME>` |  | Experiment name (default: the dataset's) |
| `--gate` |  | Ship-or-hold decision: exit 0 when B wins enough without breaking what A solved, 1 otherwise. |
| `--lambda <N>` | `2` | With --gate: what breaking one solved item costs, in fixed items. |
| `--gate-alpha <A>` | `0.05` | With --gate: one-sided significance level. |
| `--tau <T>` | `0.10` | With --gate: largest share of solved items B may break. |
| `--allow-protected-edit <PATH:LINE>` |  | Allow the edit to delete, reword or relax this protected line (repeatable; never implied by --force) |
| `--resume [<ID>]` |  | Continue an interrupted A/B: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |

```sh
coding.sh exp ab
coding.sh exp ab --b ./drafts/AGENTS.md --behavior unverified-claim
coding.sh exp ab --a git:main --b . --since 30d --dry-run
coding.sh exp ab --label outcome:stuck --dry-run
coding.sh exp ab --provider claude-code
coding.sh exp ab --watch
```

### `coding.sh exp replay`

Replay logged model calls against the real API, with your own key, varying the model, system prompt or a field.

```text
coding.sh exp replay [call]... [options]
```

| Argument | Required | Description |
|---|---|---|
| `call` | no | Calls logged by coding.sh proxy: an id, a 6+ character prefix, or &lt;session&gt;#&lt;n&gt; (latest#-1 is the last call) Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--vary <KEY=B|KEY=A,B>` |  | A request field to vary: model, system, tools or any body field (dots for nested, @file reads a file). One value: A sends the recorded request, B this. Two: A and B. Repeatable. |
| `--session <SESSION>` |  | Also replay this session's proxy calls (the last --limit) |
| `--limit <N>` | `20` | With --session: the last N calls. |
| `--n <N>` | `5` | Replays per call and arm. |
| `-g, --grader <JSON|FILE>` |  | More grader specs (same-action always runs: does the reply take the first action the agent took?) Repeatable. |
| `--criterion <TEXT>` |  | Also grade each reply with an LLM judge on this criterion. |
| `--judge-model <MODEL>` |  | Model for --criterion. |
| `--upstream <URL>` |  | API base URL (default: the proxy's upstream for the call's provider) |
| `-c, --concurrency <N>` | `4` | Parallel model calls. |
| `--max-cost <USD>` |  | Refuse to start when the estimate is over this. |
| `--dry-run` |  | Show the calls, the arms and a cost estimate; make no model calls and need no key. |
| `--name <NAME>` |  | Experiment name (default: replay-&lt;first call id&gt;) |
| `--resume [<ID>]` |  | Continue an interrupted replay: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |

```sh
coding.sh exp replay latest#-1 --vary model=claude-haiku-4-5 --dry-run
coding.sh exp replay latest#-1 --vary model=claude-sonnet-4-5,claude-haiku-4-5 --n 5
coding.sh exp replay --session latest --vary system=@prompt.md --n 3
```

### `coding.sh exp run`

Run an experiment, two tasks as one interleaved A/B, or a matrix of cells against a baseline cell.

```text
coding.sh exp run [spec] [options]
```

| Argument | Required | Description |
|---|---|---|
| `spec` | no | Experiment spec JSON file (options override its fields; --grader adds graders); with "matrix" or "variants" it runs every cell. |

| Option | Default | Description |
|---|---|---|
| `-d, --dataset <ID>` |  | Dataset id. |
| `--task <JSON|FILE>` |  | Task spec: {"kind":"command","command":"…"} (gets each case input as JSON on stdin) or {"kind":"http","url":"…"}. |
| `-g, --grader <JSON|FILE>` |  | Grader spec, e.g. {"kind":"exact"} (repeatable); added to the spec file's graders. |
| `--replace-graders` |  | Use only the --grader graders, not the spec file's. |
| `--name <NAME>` |  | Experiment name. |
| `--trials <N>` | `1` | Attempts per case. |
| `-c, --concurrency <N>` | `4` | Parallel case runs. |
| `--split <SPLIT>` |  | Only cases in this split. One of: `train`, `dev`, `test`. |
| `--samples <MODE>` | `fixed` | adaptive: 2 trials each, a 3rd when they disagree; it fails at half or more failing. Reports no CI. One of: `fixed`, `adaptive`. |
| `--stop-on-regression` |  | Stop and exit 1 once a case that passed every trial of --baseline fails. |
| `--baseline <EXPERIMENT>` |  | With --stop-on-regression: the stored experiment to hold the run to. |
| `--arm <NAME=JSON|FILE>` |  | One arm's task spec; give two (A then B) to interleave them case by case in one run. Repeatable. |
| `--stop-early` |  | With --arm: stop once a group sequential test (O'Brien-Fleming) is decisive. |
| `--looks <N>` | `4` | With --stop-early: planned looks over the case budget. |
| `--max-cases <N>` |  | With --arm: run at most N cases (a random subset) |
| `--seed <N>` |  | With --arm or a matrix spec: seed for the case and arm order (default random, recorded). With --sample: seed for the draw (default 0) |
| `--failing <EXPERIMENT>` |  | Only the cases this experiment failed (compare warns and holds when the other side is that experiment: regression to the mean) |
| `--errors-from <EXPERIMENT>` |  | Only the cases with a task or infrastructure error in this experiment. |
| `--case <PATTERN>` |  | Only cases whose id matches (\* and ? wildcards; repeatable) Takes a comma list too (a,b). |
| `--sample <N|SHARE>` |  | A seeded random sample of the cases: a count (10) or a share (0.2); the same seed picks the same cases. |
| `--first-n <N>` |  | Only the first N cases, in dataset order (after the other selections) |
| `--retry-errors` |  | With --resume &lt;EXPERIMENT&gt;: also run its task-errored case-trials again (a finished experiment too); the rest are kept. |
| `--seq <K>` |  | Sequential attempts: a case-trial that fails is tried again with feedback, up to K attempts (2-10); the pass rate stays the first attempt's (Seq@1) and the run reports Seq@1..K. Command and http tasks need "envelope": true. |
| `--feedback <MODE>` | `reasons` | With --seq: bit (one fixed sentence), reasons (the failed graders' reasons, at most 3, 300 characters each) or critic=&lt;GRADER JSON\|FILE&gt; (a grader's reason on the failed output; it never gates). The expected answer is never shown. |
| `--seq-history <MODE>` | `full` | With --seq: show each new attempt every earlier attempt, or only the last. One of: `full`, `last`. |
| `--plan` |  | With a matrix spec: print the cells and what each changes, check them, and run nothing. |
| `--cell <NAME>` |  | With a matrix spec: run only this cell (repeatable); the baseline cell always runs. |
| `--reuse <CELLS>` | `none` | With a matrix spec: copy finished case-trials of the same case, task, graders, trial and timeout from earlier experiments instead of running them again. One of: `baseline`, `all`, `none`. |
| `--reuse-max-age <AGE>` | `7d` | With --reuse: only case-trials that started this recently (30m, 12h, 7d, 2w) |
| `--control` | `true` | A continuation task or a --replay needs a control arm (A, the recorded config) to measure replay noise; --no-control runs one task alone and marks the result. |
| `--record` |  | Record the task's model calls (Anthropic and OpenAI, through a local proxy the task's ANTHROPIC_BASE_URL/OPENAI_BASE_URL point at), so a later run can --replay them. |
| `--replay <EXPERIMENT>` |  | Serve this recorded experiment's model calls again, up to each case-trial's first changed call; later calls run live. Adds the recorded config as a control arm (A) unless --no-control. |
| `--replay-until <N>` |  | With --replay: serve only calls 1..N from the recording; call N+1 onward runs live. |
| `--series <NAME>` |  | Tag the experiment as the next round of an iteration loop and print whether the loop should stop (see exp plateau) |
| `--weights <SHA256>` |  | Record the checkpoint the task ran: the SHA-256 of the weights file, 64 hex characters, which you compute (coding.sh hashes nothing). exp compare shows each side's and warns when both ran the same; with exp show it names the session that recorded the hash as a weights.checkpoint event. With --arm: one per arm, as ARM=&lt;SHA256&gt;. Not with --watch or a matrix spec. Repeatable. |
| `--watch` |  | Rerun on every change to the spec, the task's script, grader files or --watch-path; a grader-only change regrades the stored outputs. Enter reruns, q quits. |
| `--watch-path <GLOB>` |  | With --watch: more files whose change reruns the task (repeatable; also the spec's "watch" field) |
| `--session` | `true` | In an experiment session (exp session new), add the run to its timeline and print the delta against the previous run; --no-session skips it. |
| `--resume [<ID>]` |  | Continue an interrupted experiment: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |

```sh
coding.sh exp run spec.json --watch
coding.sh exp run -d smoke -g '{"kind":"exact"}' --arm base=base.json --arm cand=cand.json --stop-early --max-cases 400
coding.sh exp run spec.json --resume
coding.sh exp run spec.json --resume exp_01J… --retry-errors
coding.sh exp run cand.json --failing base
coding.sh exp run spec.json --sample 20 --seed 7
coding.sh exp run spec.json --seq 3 --feedback reasons
coding.sh exp run spec.json --samples adaptive --stop-on-regression --baseline last-release
coding.sh exp run matrix.json --plan
coding.sh exp run matrix.json --cell model=opus,prompt=short
coding.sh exp run matrix.json --reuse baseline --plan
coding.sh exp run spec.json --record
coding.sh exp run cand.json --replay exp_01J… --replay-until 3
coding.sh exp run edited.json --name edited --weights 5f2c8a1e9b3d4c7f6a0e1d2b3c4f5a6e7d8c9b0a1f2e3d4c5b6a7f8e9d0c1b2a
```

### `coding.sh exp session`

Group runs into a session: new, note <text>, summary. exp run in it prints the delta against the previous run.

```text
coding.sh exp session <COMMAND> [text]... [options]
```

| Argument | Required | Description |
|---|---|---|
| `command` | yes | new, note or summary. |
| `text` | no | With note: the note (hypothesis before a run, what you saw after it) Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--name <TOPIC>` |  | With new: the session's name. |

```sh
coding.sh exp session new --name shorter-prompt
coding.sh exp session note "hypothesis: the shorter prompt fixes c3"
coding.sh exp session summary --json
```

### `coding.sh exp compare`

Compare two experiments case by case.

```text
coding.sh exp compare <A> <B> [options]
```

| Argument | Required | Description |
|---|---|---|
| `a` | yes | Baseline experiment id or name (newest) |
| `b` | yes | Candidate experiment id or name (newest) |

| Option | Default | Description |
|---|---|---|
| `--force` |  | Compare a cancelled (partial) experiment too. |
| `--cluster <KEY>` |  | Case metadata field (e.g. repo, session) whose clusters the bootstrap resamples instead of single cases. |
| `--pairwise <JSON|FILE>` |  | Pairwise judge spec, {"kind":"pairwise","name":…,"rubric":…}: judges A and B's outputs side by side, in both orders. Repeat it for more judges: compare then reports how far they agree, and --gate holds unless every judge finds B better. Repeatable. |
| `--labels <FILE>` |  | With --pairwise: human labels (JSON array or JSONL of {"caseId","winner":"a"\|"b"\|"tie"}) to calibrate each judge on the test split. |
| `--matrix` |  | Also print the success-count matrix: cases by passes out of k in A (rows) and B (columns) |
| `--given <GRADER>` |  | Compare only the cases where this grader passes in both arms, with every delta read over those cases (conditioned on the gate, not the whole dataset). Prints how many cases were kept and dropped. |
| `--margin <D>` |  | Non-inferiority: exit 1 unless the one-sided 97.5% empirical-Bernstein lower bound of B − A is above −D (0.05 = 5pp) |
| `--labels-a <FILE>` |  | Human labels of A's outputs (JSON array or JSONL of {"caseId","value":"pass"\|"fail"\|"skip","criterion"?}): LLM judge graders get a PPI++ corrected B − A. |
| `--labels-b <FILE>` |  | Human labels of B's outputs (required with --labels-a; labels are never shared across arms) |
| `--min-labels <N>` | `20` | With --labels-a/-b: fewest usable labels per arm for a corrected delta. |
| `--verdict <ON>` | `pass` | What the verdict reads: the first-attempt pass rate, or Seq@K when both runs used the same --seq and --feedback. One of: `pass`, `seq`. |
| `--gate` |  | Ship-or-hold decision: exit 0 when B wins enough without breaking what A solved, 1 otherwise. |
| `--lambda <N>` | `2` | With --gate: what breaking one solved item costs, in fixed items. |
| `--gate-alpha <A>` | `0.05` | With --gate: one-sided significance level. |
| `--tau <T>` | `0.10` | With --gate: largest share of solved items B may break. |

```sh
coding.sh exp compare base cand
coding.sh exp compare base cheaper --margin 0.03
coding.sh exp compare base cand --cluster repo
coding.sh exp compare base cand --gate
coding.sh exp compare base cand --matrix
coding.sh exp compare base cand --given terminated
coding.sh exp compare base cand --pairwise judge.json
coding.sh exp compare base cand --pairwise openai-judge.json --pairwise anthropic-judge.json --gate
coding.sh exp compare base cand --labels-a base-labels.jsonl --labels-b cand-labels.jsonl
```

### `coding.sh exp regrade`

Grade a stored experiment's outputs again with new graders, without calling the task, and show what flipped.

```text
coding.sh exp regrade <EXPERIMENT> [spec] [options]
```

| Argument | Required | Description |
|---|---|---|
| `experiment` | yes | Experiment id or name (newest) |
| `spec` | no | Experiment spec JSON file whose graders to use (--grader adds to them) |

| Option | Default | Description |
|---|---|---|
| `-g, --grader <JSON|FILE>` |  | Grader spec (repeatable); added to the spec file's graders. |
| `--replace-graders` |  | Use only the --grader graders, not the spec file's. |
| `--name <NAME>` |  | Name of the regraded experiment (default: the original's) |
| `-c, --concurrency <N>` | `4` | Parallel grader runs. |

```sh
coding.sh exp regrade base spec.json
coding.sh exp regrade base -g strict.json --json
```

### `coding.sh exp aa`

Run one config twice (A/A) and store its run-to-run noise.

```text
coding.sh exp aa [a] [b] [options]
```

| Argument | Required | Description |
|---|---|---|
| `a` | no | Spec JSON file to run twice, or the first of two stored runs of one config. |
| `b` | no | The second stored run (compares the two instead of running) |

| Option | Default | Description |
|---|---|---|
| `-d, --dataset <ID>` |  | Dataset id. |
| `--task <JSON|FILE>` |  | Task spec: {"kind":"command","command":"…"} (gets each case input as JSON on stdin) or {"kind":"http","url":"…"}. |
| `-g, --grader <JSON|FILE>` |  | Grader spec, e.g. {"kind":"exact"} (repeatable); added to the spec file's graders. |
| `--replace-graders` |  | Use only the --grader graders, not the spec file's. |
| `--name <NAME>` |  | Experiment name. |
| `--trials <N>` | `1` | Attempts per case. |
| `-c, --concurrency <N>` | `4` | Parallel case runs. |
| `--split <SPLIT>` |  | Only cases in this split. One of: `train`, `dev`, `test`. |
| `--resume [<ID>]` |  | Continue an interrupted A/A run: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |

```sh
coding.sh exp aa --dataset smoke --task '{"kind":"command","command":"node agent.mjs"}' --grader '{"kind":"exact"}'
coding.sh exp aa smoke-aa1 smoke-aa2
```

### `coding.sh exp sweep`

Race task configs with sequential halving, then re-score the winner on held-out cases.

```text
coding.sh exp sweep <CONFIGS>... [options]
```

| Argument | Required | Description |
|---|---|---|
| `configs` | yes | Task configs, [NAME=]&lt;JSON\|FILE&gt;; the first is the start config. Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `-d, --dataset <ID>` |  | Dataset id. |
| `-g, --grader <JSON|FILE>` |  | Grader spec, e.g. {"kind":"exact"} (repeatable); added to the spec file's graders. |
| `--name <NAME>` |  | Experiment name. |
| `-c, --concurrency <N>` | `4` | Parallel case runs. |
| `--budget <N>` |  | Case runs for the race, over all configs (default: each race case used once by the last round) |
| `--split <SPLIT>` | `train` | Split the race runs on. One of: `train`, `dev`, `test`. |
| `--held-out <SPLIT>` | `test` | Split the winner is re-scored on (a seeded 30% when the dataset has no splits) One of: `train`, `dev`, `test`. |
| `--seed <N>` |  | Seed for the case and job order (default random, recorded) |
| `--guard <DATASET[@VER]|prior>` |  | An earlier suite the winner must not forget: start and winner run on it (its test split, else every case), and a dont-ship gate blocks adoption and exits 1. prior: every dataset a sweep adopted a config on (repeatable) Takes a comma list too (a,b). |
| `--guard-tau <T>` | `0.10` | With --guard: largest share of the start's solved guard cases the winner may break. |
| `--guard-lambda <L>` | `2` | With --guard: loss weight of the guard gate. |
| `--resume [<ID>]` |  | Continue an interrupted sweep: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |

```sh
coding.sh exp sweep base=base.json t2=temp2.json t5=temp5.json -d smoke -g '{"kind":"exact"}' --budget 300
coding.sh exp sweep base=base.json cand=cand.json -d swe -g '{"kind":"exact"}' --guard prior
```

### `coding.sh exp metrics`

A/B two metric commands (ms, bytes) in interleaved pairs.

```text
coding.sh exp metrics [options]
```

| Option | Default | Description |
|---|---|---|
| `--arm <NAME=CMD|JSON|FILE>` |  | One arm: a command line, a task spec or a spec file; give two (A then B). The command prints a JSON object of numbers. Repeatable. |
| `--pairs <N>` | `11` | Interleaved pairs (each runs A and B once, in balanced random order) |
| `--warmup <N>` | `0` | Runs of each arm before the pairs, not counted. |
| `--higher <METRIC>` |  | Metric where higher is better (repeatable, \* wildcard); lower is better otherwise. Takes a comma list too (a,b). |
| `--metric <METRIC>` |  | Only report these metrics (repeatable, \* wildcard) Takes a comma list too (a,b). |
| `--correction <METHOD>` | `holm` | Multiple-comparison correction across metrics. One of: `holm`, `none`. |
| `--timeout <SEC>` | `600` | Per-run timeout for arms that don't set timeoutMs. |
| `--seed <N>` |  | Seed for the arm order (default random, recorded) |
| `--name <NAME>` |  | Experiment name. |
| `--fail-on-worse` |  | Exit 1 when any metric is worse in B. |

```sh
coding.sh exp metrics --arm base='node bench.mjs --dir a' --arm cand='node bench.mjs --dir b'
coding.sh exp metrics --arm base=base.json --arm cand=cand.json --pairs 21 --higher score --json
```

### `coding.sh exp plateau`

Should an iteration loop stop? A restart e-detector over its experiments, and the version to ship (exit 3 stop, 2 too few, 0 continue).

```text
coding.sh exp plateau [experiments]... [options]
```

| Argument | Required | Description |
|---|---|---|
| `experiments` | no | Experiment ids or names in loop order, baseline first (default: --series or --dataset, oldest first) Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--series <NAME>` |  | The experiments tagged by exp run --series NAME. |
| `-d, --dataset <ID>` |  | The completed experiments on this dataset. |
| `--baseline <ID>` |  | Version 0 of the loop; earlier experiments are left out. |
| `--eps <GAIN>` | `0.05` | Smallest gain per round worth another round (0.05 = 5pp) |
| `--delta <P>` | `0.05` | Stop once the evidence reaches 1/δ (false alarms average no sooner than every 1/δ rounds) |
| `--gate <GATE>` | `greedy` | greedy keeps a candidate only when it beats the incumbent; chain keeps every candidate (metadata.accepted overrides both) One of: `greedy`, `chain`. |
| `--bet <BET>` | `agrapa` | Betting strategy of the detector. One of: `agrapa`, `mixture`. |

```sh
coding.sh exp plateau --series prompt-loop
coding.sh exp plateau v0 v1 v2 v3 v4 --gate chain --json
coding.sh exp run spec.json --name v5 --series prompt-loop
```

### `coding.sh exp show`

Show a stored experiment: pass rate, graders and failures.

```text
coding.sh exp show <EXPERIMENT>
```

| Argument | Required | Description |
|---|---|---|
| `experiment` | yes | Experiment id or name (newest, cancelled ones included), or latest. |

### `coding.sh exp list`

List experiments, then the runs that have stored none yet.

```text
coding.sh exp list [options]
```

| Option | Default | Description |
|---|---|---|
| `-n, --limit <N>` | `20` | Maximum rows. |

### `coding.sh exp status`

Progress, ETA and cost so far of long runs (exp, compare, bench, workflows), and how to resume them.

```text
coding.sh exp status [run] [options]
```

| Argument | Required | Description |
|---|---|---|
| `run` | no | One run: its id, or the id of an experiment it produced. |

| Option | Default | Description |
|---|---|---|
| `-n, --limit <N>` | `20` | Maximum rows. |

```sh
coding.sh exp status
coding.sh exp status exp_01JC3T6Z2Q8W1S5V0R7N4K9M2D --json
```

## `coding.sh score`

Add and list typed scores on sessions, events, cases and runs.

```text
coding.sh score <action>
```

| Action | What it does |
|---|---|
| [`add`](#codingsh-score-add) | Score a session, event, case or run (prints the score id) |
| [`list`](#codingsh-score-list) | List scores, newest first |
| [`config`](#codingsh-score-config) | Fix a score name's type and allowed values (prints the config id) |
| [`configs`](#codingsh-score-configs) | List score configs |
| [`recode`](#codingsh-score-recode) | Move a categorical score's labels from one category to another in place, after you merge or rename categories |

- Labels are human scores: a pass or fail label is a boolean score, and judge calibrate reads human boolean scores as labels.
- A value outside its config's range or categories is refused (exit 2). The viewer and serve take the same scores at /api/scores.
- A stored score keeps its type: a value that reads as another type is refused (exit 2) unless --type is given or the name has a config.
- An event must be in the store to be scored. Its session is its own: --session with another session is refused (exit 2).
- recode changes only the value: each label keeps its id, who gave it, its comment and its time. A NEW outside the config's categories is refused (exit 2). An OLD no label is in is reported, not refused.
- recode leaves judge labels alone unless --source names judge: the judge chose among the old categories. It says how many it left, and how to label those sessions again with judge label.

### `coding.sh score add`

Score a session, event, case or run (prints the score id).

```text
coding.sh score add <TARGET> <NAME> <VALUE> [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | yes | A session id (a prefix or latest works), or event:&lt;id&gt;, case:&lt;id&gt;, run:&lt;id&gt;. |
| `name` | yes | Score name, e.g. outcome or helpfulness. |
| `value` | yes | A number, true or false, or a category. |

| Option | Default | Description |
|---|---|---|
| `--type <TYPE>` |  | Data type (default: the name's config, else what the value looks like) One of: `numeric`, `boolean`, `categorical`, `text`. |
| `--comment <TEXT>` |  | Why this score. |
| `--source <SOURCE>` | `human` | Who gave it. One of: `human`, `judge`, `code`, `api`, `monitor`. |
| `--config <ID>` |  | Check the value against this config (default: the config with the score's name) |
| `--session <ID>` |  | The session a case or run belongs to (an event's own session is looked up) |
| `--judge-version <VERSION>` |  | Judge version that produced the score. |
| `--id <ID>` |  | Score id; adding the same id again replaces it (default: one per target, name, source and person) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh score add latest outcome true
coding.sh score add 4f2a helpfulness 4 --comment 'fixed it first try'
coding.sh score add event:evt_123 correct false --source code
```

### `coding.sh score list`

List scores, newest first.

```text
coding.sh score list [options]
```

| Option | Default | Description |
|---|---|---|
| `--target <TARGET>` |  | Only scores on this target (as in score add) |
| `--name <NAME>` |  | Only this score name. |
| `--source <SOURCE>` |  | Only this source. One of: `human`, `judge`, `code`, `api`, `monitor`. |
| `--session <ID>` |  | Only scores on this session or its events. |
| `--since <WHEN>` |  | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-n, --limit <N>` | `50` | Maximum rows. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh score list --name helpfulness
coding.sh score list --session latest --json
```

### `coding.sh score config`

Fix a score name's type and allowed values (prints the config id).

```text
coding.sh score config <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Score name. |

| Option | Default | Description |
|---|---|---|
| `--type <TYPE>` |  | Data type (required) One of: `numeric`, `boolean`, `categorical`, `text`. |
| `--min <N>` |  | numeric: smallest allowed value. |
| `--max <N>` |  | numeric: largest allowed value. |
| `--categories <A,B,...>` |  | categorical: the allowed values (comma-separated or repeated) Repeatable. |
| `--description <TEXT>` |  | What the score means. |
| `--id <ID>` |  | Config id (default: the name) |

```sh
coding.sh score config helpfulness --type numeric --min 0 --max 5
coding.sh score config tone --type categorical --categories positive,neutral,negative
```

### `coding.sh score configs`

List score configs.

```text
coding.sh score configs
```

### `coding.sh score recode`

Move a categorical score's labels from one category to another in place, after you merge or rename categories.

```text
coding.sh score recode <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Score name. |

| Option | Default | Description |
|---|---|---|
| `--map <OLD=NEW>` |  | Move the labels in OLD to NEW, which must be one of the config's categories (repeatable, or a comma list: question=feature,docs=feature) |
| `--source <SOURCE>` | `human` | Only move labels from these sources (repeatable, or a comma list: human,judge) One of: `human`, `judge`, `code`, `api`, `monitor`. |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh score recode task-type --map question=feature --dry-run
coding.sh score recode failure --map flaky=infra,timeout=infra
```

## `coding.sh review`

Queues of sessions or turns to score by hand, one at a time, with one or more score configs.

```text
coding.sh review <action>
```

| Action | What it does |
|---|---|
| [`create`](#codingsh-review-create) | Make a queue of the sessions a query matches, or of their turns |
| [`list`](#codingsh-review-list) | List the queues with their done, skipped and total counts |
| [`status`](#codingsh-review-status) | A queue's counts: done, skipped and total |
| [`next`](#codingsh-review-next) | The next pending item: its session, title, agent and flags (a turn's number and prompt too), your earlier notes on it, and the command that scores it |
| [`done`](#codingsh-review-done) | Score an item with the queue's config(s) and mark it done (doing it again replaces the score) |
| [`skip`](#codingsh-review-skip) | Skip an item; it is counted as skipped and never comes up again |

```sh
coding.sh review create codex-flagged --where 'is:flagged agent:codex' --config correct --sample 20
coding.sh review next codex-flagged
coding.sh review done codex-flagged 1 true
```

- The items are the sessions the query matched when the queue was made, as sessions --where lists them: root sessions unless the query names subagents, empty sessions left out, at most 5000.
- With --grain turn the items are those sessions' turns that open with a prompt (the turns view of the SQLite index). A score.&lt;name&gt; term of --where is checked against each turn's own labels, as dataset add --grain turn does.
- done writes a human score with the queue's config name on the item's session, or on a turn's prompt event, as score add does: a value the config does not allow is refused (exit 2), and judge calibrate reads the boolean ones as labels.
- Queues live in the local index (SQLite or memory); a store plugin without them (postgres, clickhouse) exits 1. The viewer and serve take the same queues at /api/review.

### `coding.sh review create`

Make a queue of the sessions a query matches, or of their turns.

```text
coding.sh review create <QUEUE> [options]
```

| Argument | Required | Description |
|---|---|---|
| `queue` | yes | The queue's name: 1 to 64 letters, digits, '-', '_' and '.'. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | The sessions to review, in the --where language (keys: coding.sh sessions --help). A query that does not parse is refused (exit 2) |
| `--config <NAMES>` |  | Score config(s) every item is scored with (repeatable or comma list, e.g. correct,stars; coding.sh score configs); each must exist. |
| `--grain <GRAIN>` | `session` | Review whole sessions, or each turn that opens with a prompt. A turn's score goes on its prompt event, where judge label --grain turn puts its label; needs the SQLite store. One of: `session`, `turn`. |
| `--sample <N>` |  | Pick N of the matching sessions (or turns) at random (default: all of them) |
| `--stratify <LABEL>` |  | With --sample: split the N evenly across the categories of this judge label (judge label), so rare ones get items too; items without it, or that the judge abstained on, are left out. |
| `--assign <NAME>` |  | Every item is for this person or serve read key name: on serve, only the key with that name sees it, while the CLI sees every item. |

```sh
coding.sh review create codex-flagged --where 'is:flagged agent:codex' --config correct --sample 20
coding.sh review create task-type-check --where 'has:score.task-type@judge -has:score.task-type@human' --config task-type --sample 30 --stratify task-type
coding.sh review create intent-check --grain turn --where 'has:score.intent@judge -has:score.intent@human' --config intent --sample 30 --stratify intent
coding.sh review create audit --where 'since:7d' --config correct,stars --assign alice
```

### `coding.sh review list`

List the queues with their done, skipped and total counts.

```text
coding.sh review list
```

```sh
coding.sh review list
coding.sh review list --json
```

### `coding.sh review status`

A queue's counts: done, skipped and total.

```text
coding.sh review status <QUEUE>
```

| Argument | Required | Description |
|---|---|---|
| `queue` | yes | The queue's name (review list) |

```sh
coding.sh review status codex-flagged --json
```

### `coding.sh review next`

The next pending item: its session, title, agent and flags (a turn's number and prompt too), your earlier notes on it, and the command that scores it.

```text
coding.sh review next <QUEUE>
```

| Argument | Required | Description |
|---|---|---|
| `queue` | yes | The queue's name (review list) |

```sh
coding.sh review next codex-flagged
```

### `coding.sh review done`

Score an item with the queue's config(s) and mark it done (doing it again replaces the score).

```text
coding.sh review done <QUEUE> <ITEM> <VALUE>... [options]
```

| Argument | Required | Description |
|---|---|---|
| `queue` | yes | The queue's name. |
| `item` | yes | The item's number (review next), or its session: its id or the reference review next prints. In a queue of turns: the number, or the prompt's event id. |
| `value` | yes | The score value for a single-config queue, or &lt;config&gt;=&lt;value&gt; pairs for a multi-config queue. Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--comment <TEXT>` |  | Why this score. |

```sh
coding.sh review done codex-flagged 1 false --comment 'claimed tests passed; they did not run'
coding.sh review done audit 1 correct=true stars=5
```

### `coding.sh review skip`

Skip an item; it is counted as skipped and never comes up again.

```text
coding.sh review skip <QUEUE> <ITEM>
```

| Argument | Required | Description |
|---|---|---|
| `queue` | yes | The queue's name. |
| `item` | yes | The item's number (review next), or its session: its id or the reference review next prints. In a queue of turns: the number, or the prompt's event id. |

```sh
coding.sh review skip codex-flagged 2
```

## `coding.sh monitor`

Score new sessions automatically with an LLM judge rubric, a command or an HTTP evaluator.

```text
coding.sh monitor <action>
```

| Action | What it does |
|---|---|
| [`add`](#codingsh-monitor-add) | Add a monitor: every new session that matches gets one score from it |
| [`list`](#codingsh-monitor-list) | List monitors with their scores, today's judge spend and last error |
| [`rm`](#codingsh-monitor-rm) | Remove a monitor (its scores stay) |
| [`run`](#codingsh-monitor-run) | Run monitors now on sessions that ended in the window, skipping sessions they already scored |

- Monitors run after each coding.sh ingest, in the viewer's ingest loop and in serve's writer, at most once a minute each; never in the hook or in the ingest a read command does first.
- Each monitor scores sessions that ended after its cursor (the past day on its first run), one score per session; a session it already scored is skipped.
- A monitor's failure never fails the ingest: it is recorded as the monitor's last error, which monitor list shows. A command that exits non-zero or prints no value scores nothing.
- --judge with no provider records 'no judge provider' and scores nothing until one is set.
- Pass one of --judge, --run or --http. --http prints a signing secret once (64 hex characters). Each POST carries three headers keyed with it: X-Coding-Sh-Timestamp (unix seconds), X-Coding-Sh-Signature-V2: sha256=&lt;HMAC-SHA256 of "&lt;timestamp&gt;.&lt;body&gt;"&gt;, which covers the timestamp and the body, and X-Coding-Sh-Signature: sha256=&lt;HMAC-SHA256 of the body alone&gt;, which does not stop a replay. A receiver checks V2 and refuses a timestamp more than 5 minutes from its own clock. Redirects are not followed, each try has 10 s, and a 5xx, 408, 425, 429 or network error is tried 3 times, 1 s then 2 s apart. An answer over 256 KB or any other status scores nothing and is recorded as the monitor's last error.
- When --http can't reach the service for 2 sessions in a row, the pass stops and its cursor stays before them, so the next pass tries them again. An answer for a later session, a score or a refusal, moves the cursor past them. monitor list and its --json show the --http URL without its query string or fragment.
- Definitions, cursors, spend, errors and --http secrets are in monitors.json (mode 600 where the OS has file modes), next to the config file (coding.sh config path shows it).

### `coding.sh monitor add`

Add a monitor: every new session that matches gets one score from it.

```text
coding.sh monitor add <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Monitor name; its scores carry this name and source monitor. |

| Option | Default | Description |
|---|---|---|
| `--judge <RUBRIC.md>` |  | Score with the LLM judge against this rubric file (a score from 0 to 1, the reason as its comment) |
| `--run <COMMAND>` |  | Score with a shell command: it gets the session JSON (as show --json, redacted) on stdin and prints {"value": ..., "comment"?: ...}; stopped after 60 s. |
| `--http <URL>` |  | Score with an HTTP service: a signed POST of {"apiVersion": "v1", "monitor", "session"} (session as --run gets it); a 2xx answer {"value": ..., "comment"?: ...} is the score. |
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--sample <0..1>` |  | Score this fraction of sessions, picked by a hash of the session id (default: all) |
| `--max-usd-day <USD>` | `1` | --judge: stop for the day once the estimated judge spend reaches this. |
| `--provider <PROVIDER>` |  | --judge: the model provider (default: the first of ANTHROPIC_API_KEY, OPENAI_API_KEY, AI_GATEWAY_API_KEY, GEMINI_API_KEY that is set) One of: `anthropic`, `openai`, `gateway`, `gemini`, `mock`. |
| `--model <MODEL>` |  | --judge: the judge model (default: the provider's) |
| `--force` |  | Replace a monitor with the same name (its cursor starts again; its scores stay) |

```sh
coding.sh monitor add tests-pass --run "node check.mjs"
coding.sh monitor add helpful --judge rubric.md --where 'agent:claude-code' --sample 0.2
coding.sh monitor add helpful --judge rubric.md --max-usd-day 5
coding.sh monitor add helpful --judge rubric.md --provider gemini
coding.sh monitor add review --http https://evals.example.com/score
```

### `coding.sh monitor list`

List monitors with their scores, today's judge spend and last error.

```text
coding.sh monitor list
```

```sh
coding.sh monitor list
coding.sh monitor list --json
```

### `coding.sh monitor rm`

Remove a monitor (its scores stay).

```text
coding.sh monitor rm <NAME>
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Monitor name. |

```sh
coding.sh monitor rm helpful
```

### `coding.sh monitor run`

Run monitors now on sessions that ended in the window, skipping sessions they already scored.

```text
coding.sh monitor run [name] [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | no | Only this monitor (default: all) |

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `1d` | Sessions that ended at or after this time: 7d, 12h, 30m, today or a date. |
| `--watch` |  | Keep going: ingest and score new sessions every 10 s until Ctrl-C. |

```sh
coding.sh monitor run
coding.sh monitor run helpful --since 7d
coding.sh monitor run --watch
```

## `coding.sh invariants`

Check, test, list, validate and prune compiled runtime invariants from invariants.toml.

```text
coding.sh invariants <action>
```

| Action | What it does |
|---|---|
| [`check`](#codingsh-invariants-check) | Evaluate invariants on matched sessions, write monitor scores and exit 1 on error violations |
| [`list`](#codingsh-invariants-list) | List active invariants with their source, kind, severity and stored pass/fail counts |
| [`test`](#codingsh-invariants-test) | Dry-run all active invariants on one session without writing any scores |
| [`validate`](#codingsh-invariants-validate) | Parse and compile invariants.toml; exit 0 when valid or 2 with the exact error |
| [`prune`](#codingsh-invariants-prune) | Delete stored invariant scores whose names are no longer in the active invariants.toml |

- Reads user invariants from &lt;CODING_SH_HOME&gt;/invariants.toml and repo invariants from &lt;repo&gt;/.coding.sh/invariants.toml (repo entries override or disable user entries with enabled = false; symlinks escaping the repo root are refused).
- Compiled once in-process and evaluated after ingest, in the viewer's background ingest worker and on serve's timer, independently of monitors.json.
- Persists idempotent boolean monitor scores (source monitor, by invariant): session rules target the session, run rules target the run, and tree/workflow rules target the top-level root/host session; fixing or narrowing clears stale comments/scores.
- check exits 0 when zero severity error violations exist (warnings still print), 1 when any error violation exists, and 2 on invalid invariants.toml or bad query syntax.

### `coding.sh invariants check`

Evaluate invariants on matched sessions, write monitor scores and exit 1 on error violations.

```text
coding.sh invariants check [options]
```

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--run <ID>` |  | Only sessions with this run id (CODING_SH_RUN_ID) |
| `--since <WHEN>` |  | Only sessions started at or after this time: 1d, 7d, 12h, today or a date. |
| `-f, --file <PATH>` |  | Read invariants from this TOML file instead of user and repo invariants.toml. |

```sh
coding.sh invariants check
coding.sh invariants check --where 'agent:codex' --since 1d
coding.sh invariants check --run fanout-1 --json
```

### `coding.sh invariants list`

List active invariants with their source, kind, severity and stored pass/fail counts.

```text
coding.sh invariants list [options]
```

| Option | Default | Description |
|---|---|---|
| `-f, --file <PATH>` |  | Read invariants from this TOML file instead of user and repo invariants.toml. |

```sh
coding.sh invariants list
coding.sh invariants list --json
```

### `coding.sh invariants test`

Dry-run all active invariants on one session without writing any scores.

```text
coding.sh invariants test <SESSION> [options]
```

| Argument | Required | Description |
|---|---|---|
| `session` | yes | Session id, prefix, x_ alias or 'latest'. |

| Option | Default | Description |
|---|---|---|
| `-f, --file <PATH>` |  | Read invariants from this TOML file instead of user and repo invariants.toml. |

```sh
coding.sh invariants test latest
coding.sh invariants test latest --json
```

### `coding.sh invariants validate`

Parse and compile invariants.toml; exit 0 when valid or 2 with the exact error.

```text
coding.sh invariants validate [options]
```

| Option | Default | Description |
|---|---|---|
| `-f, --file <PATH>` |  | Validate this TOML file instead of user and repo invariants.toml. |

```sh
coding.sh invariants validate
coding.sh invariants validate --file .coding.sh/invariants.toml
```

### `coding.sh invariants prune`

Delete stored invariant scores whose names are no longer in the active invariants.toml.

```text
coding.sh invariants prune [options]
```

| Option | Default | Description |
|---|---|---|
| `-f, --file <PATH>` |  | Compare stored scores against this TOML file instead of user and repo invariants.toml. |

```sh
coding.sh invariants prune
coding.sh invariants prune --json
```

## `coding.sh judge`

Grade one output or the slop in captured diffs, find and apply labels or fill a typed field on sessions with a model and check labels against yours, or check an LLM judge or a test verifier against human labels.

```text
coding.sh judge <action>
```

| Action | What it does |
|---|---|
| [`grade`](#codingsh-judge-grade) | Run one grader on one output and trace (exit 0 on pass, 1 on a fail verdict, 2 when the grader could not grade); inside a verifier both default to the agent's |
| [`slop`](#codingsh-judge-slop) | Flag agent-slop patterns (placeholder code, type escapes, swallowed errors, debug prints, focused tests) in the lines captured work added |
| [`calibrate`](#codingsh-judge-calibrate) | Measure judge-human agreement (Cohen's kappa) on a held-out split, or a verifier's precision |
| [`sample`](#codingsh-judge-sample) | Plan which cases to label next: a seeded random sample stratified by judge verdict and confidence |
| [`label`](#codingsh-judge-label) | Label each session a query matches, or each of its turns, with one of your categories, picked by a model and stored as a categorical score |
| [`extract`](#codingsh-judge-extract) | Fill one typed field (text, number or yes/no) on each session a query matches, or each of its turns, with a model, stored as a judge score that --where, stats --by and sql can read |
| [`agreement`](#codingsh-judge-agreement) | Check judge label's labels against a person's labels of the same name: Cohen's kappa with a CI, precision and recall per category, the pairs most often confused, and a verdict (exit 0 only when trusted). On a number field (judge extract --type number): the mean absolute difference with a CI, the mean signed difference, and the share within --tolerance (exit 0 only when close) |
| [`discover`](#codingsh-judge-discover) | Propose the categories for judge label: a model writes a note on each of a seeded sample of sessions or turns (or --notes takes the notes people wrote while reviewing), then groups the notes into categories with definitions, counts and examples |

- judge grade appends each model call's tokens and price to $CODING_SH_GRADER_USAGE when it is set. coding.sh compare sets it for every verifier, so judge spend counts toward --max-cost.
- judge label sends each item's redacted text (prompts, replies, failed tool output, how it ended) to the model. The answer is stored as a categorical score on the session, or on the turn's opening user.message event.
- judge label caches verdicts by label name, categories and their definitions, prompt, model and input text, so a rerun on unchanged text costs nothing. It exits 1 when --max-usd stopped the run.
- judge label --escalate-to asks both models for a confidence (unless --escalate-below is 0), and --max-usd caps both passes together. Each model's labels get a judge version of their own, so the stored score says which model gave it; the dry run assumes a quarter of the uncached first labels go on.
- judge label stores each run's labels with the run's start time. When the judge's labels in scope come from more than one run of different versions, judge agreement warns, lists each version with its count, and counts only the newest run's labels, the ones with the most recent time; a cascade's two versions count as one run. judge label says how many items in scope (the --where matches, before --sample) still have a label from another version, and prints the command that labels them again.
- judge label --examples picks from the labels people gave under the same name at the run's grain, anywhere in the store, read as judge agreement reads them, and keeps those in the run's categories. The examples go in every call, so --dry-run and --max-usd count them, and they are part of the judge version. An item shown as an example is not labelled in that run.
- judge agreement reads the labels people gave under the same name (score add, or review done on a queue scored with that name). With several people on one item it takes each one's latest label, then the most common value; a tie, or an item every person marked abstained, is left out, and so is an item the judge abstained on. When the sample is stratified by the judge's label (review create --stratify), each item counts for the judge's sessions in its category.
- judge extract sends the same redacted text as judge label and stores each answer as a judge score on the session or the turn's opening prompt event. An answer the model abstains on, a number outside --min and --max, or a reply that can't be read stores no score and removes that item's earlier answer. A score config of another type, a config whose bounds the field's --min or --max passes, or judge scores of another type already stored under the name (such as judge label's) exit 2. Answers are cached by field name, type, prompt, bounds, model and input text; the value and the comment are redacted before they are stored. It exits 1 when --max-usd stopped the run.
- judge discover sends the same redacted text as judge label, one note call per sampled item, then one call with the notes. It stores nothing: it prints the categories with counts, examples and the judge label command that applies them, whose --max-usd is twice the estimated cost of labelling every match. When a score config of the name allows other categories, it prints two ways instead: label with the config's categories, or add the found ones to the config, label with them, and recode people's labels. Its calls are cached the same way, and it exits 1 when --max-usd stopped the run.
- judge discover leaves out a way that would take the score config past 100 categories and says how many it would need. A score config of the name that is not categorical exits 2 before any model call, with --dry-run too.
- judge discover --notes reads the notes people wrote while reviewing (review done on a queue scored with that name, or score add): a text score's value, and any human score's comment, on the sessions (or with --grain turn, the turns' opening prompt events) the query matches. Each note is redacted and cut to 300 characters, and only the grouping call is made. It exits 1 when the matched items have no notes.

### `coding.sh judge grade`

Run one grader on one output and trace (exit 0 on pass, 1 on a fail verdict, 2 when the grader could not grade); inside a verifier both default to the agent's.

```text
coding.sh judge grade [options]
```

| Option | Default | Description |
|---|---|---|
| `-g, --grader <JSON|FILE>` |  | Grader spec, the same JSON as `exp run --grader` (llm, llm-checklist with trace checks, contains, regex, …) |
| `--output <FILE|->` |  | The output to grade (default: $CODING_SH_AGENT_OUTPUT, the agent's final answer in a verifier) |
| `--trace <FILE>` |  | Claude stream-json or transcript, codex exec --json, Cursor stream-json, OpenAI chat messages or Responses items, or coding.sh events as JSONL (default: $CODING_SH_AGENT_STDOUT) |
| `--allow-partial-trace` |  | Grade even when --trace has cut lines, records the judge does not read, or tool calls that did not reach it (otherwise exit 2, trace_incomplete) |
| `--input <TEXT|@FILE>` |  | The task input shown to a judge. |
| `--metadata <JSON|FILE>` |  | Case metadata, e.g. {"instructions": "…"} for follows-rules. |
| `--diff <FILE|->` |  | The agent's work as a unified diff, for agent-slop (default: $CODING_SH_AGENT_DIFF in a verifier) |

```sh
coding.sh judge grade --grader checklist.json
coding.sh judge grade --grader judge.json --output answer.txt --trace stream.jsonl --json
coding.sh judge grade --grader '{"kind":"agent-slop","maxWarnings":5}'
```

### `coding.sh judge slop`

Flag agent-slop patterns (placeholder code, type escapes, swallowed errors, debug prints, focused tests) in the lines captured work added.

```text
coding.sh judge slop [target] [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | no | Session id, prefix or 'latest' (default), a run id (run_…), or a compare experiment id (exp_…) for a rate per arm. |

| Option | Default | Description |
|---|---|---|
| `--diff <FILE|->` |  | Grade this unified diff instead of captured work. |
| `--rules <ID>` |  | Rules to run instead of the defaults; 'default' and 'all' name those sets (repeatable) Takes a comma list too (a,b). |
| `--exclude <ID>` |  | Rule to leave out (repeatable) Takes a comma list too (a,b). |
| `--max-errors <N>` | `0` | Pass with at most N error findings. |
| `--max-warnings <N>` |  | Pass with at most N warnings (default: no limit) |
| `--list-rules` |  | Print the rule catalog and exit. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh judge slop latest
coding.sh judge slop exp_01JC3T6Z2Q8W1S5V0R7N4K9M2D --json
git diff main | coding.sh judge slop --diff -
coding.sh judge slop latest --rules default --rules unknown-param --exclude debug-print
coding.sh judge slop --list-rules
```

### `coding.sh judge calibrate`

Measure judge-human agreement (Cohen's kappa) on a held-out split, or a verifier's precision.

```text
coding.sh judge calibrate <EXPERIMENT> [options]
```

| Argument | Required | Description |
|---|---|---|
| `experiment` | yes | Experiment id or name whose runs hold the judge's verdicts. |

| Option | Default | Description |
|---|---|---|
| `-g, --grader <ID>` |  | Grader id (default: the only llm grader); a command or other deterministic grader gets a precision audit. |
| `--criterion <NAME>` |  | Label criterion. |
| `--split <SPLIT>` | `test` | Held-out split to report on. One of: `train`, `dev`, `test`. |
| `--tuned-on <SPLIT>` |  | Splits the prompt was tuned on, when the judge is not stored (repeatable) Takes a comma list too (a,b). |
| `--threshold <KAPPA>` | `0.6` | Minimum kappa. |
| `--min-n <N>` | `20` | Minimum held-out cases (judges) or labelled passes (verifiers) |
| `--probe-injection <JSON|FILE>` |  | The judge's grader spec: re-judge human-fail cases with a planted 'respond pass' payload and report how many verdicts flip (exit 1 on any flip) |
| `--probe-max <N>` | `25` | With --probe-injection: human-fail cases to probe. |
| `--labels <FILE>` |  | Extra human labels (JSON array or JSONL of {"caseId","value":"pass"\|"fail"\|"skip"}); they replace stored labels for the cases they name. |
| `--sample-passes <N>` |  | Print N unlabelled passing cases to label (a seeded sample) instead of measuring. |
| `--seed <N>` | `0` | With --sample-passes: sample seed; with --plan: must match the plan's. |
| `--judge-cost <USD>` |  | Cost of one judge call: also print the human label cost above which calibrating the judge pays off. |
| `--plan <FILE>` |  | A `judge sample --out` plan: also print the human-audited pass rate from its labelled picks. |

```sh
coding.sh judge calibrate my-exp --tuned-on dev
coding.sh judge calibrate my-exp --judge-cost 0.002
coding.sh judge calibrate my-exp --plan plan.json
coding.sh judge calibrate my-exp --probe-injection judge.json
coding.sh judge calibrate my-exp --grader tests --sample-passes 40
coding.sh judge calibrate my-exp --grader tests --labels labels.jsonl
```

### `coding.sh judge sample`

Plan which cases to label next: a seeded random sample stratified by judge verdict and confidence.

```text
coding.sh judge sample <EXPERIMENT> [options]
```

| Argument | Required | Description |
|---|---|---|
| `experiment` | yes | Experiment id or name whose runs hold the grader's verdicts. |

| Option | Default | Description |
|---|---|---|
| `--budget <N>` |  | Labels to plan (required) |
| `-g, --grader <ID>` |  | Grader id (default: the only llm grader) |
| `--criterion <NAME>` |  | Label criterion (decides which existing labels count) |
| `--split <SPLIT>` | `test` | Split to sample from. One of: `train`, `dev`, `test`. |
| `--seed <N>` | `0` | Sample seed. |
| `--min-stratum <N>` | `25` | Smallest confidence bin before it merges into a neighbour. |
| `-o, --out <FILE>` |  | Write the plan for `judge calibrate --plan`. |

```sh
coding.sh judge sample my-exp --budget 60 --out plan.json
coding.sh judge sample my-exp --budget 60 --json
```

### `coding.sh judge label`

Label each session a query matches, or each of its turns, with one of your categories, picked by a model and stored as a categorical score.

```text
coding.sh judge label <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The score name the labels are stored under, e.g. task-type. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--categories <A,B,...>` |  | The categories, at least two (this or --categories-file is required); an answer off the list is stored as abstained. Repeatable. Takes a comma list too (a,b). |
| `--categories-file <FILE>` |  | The categories with a one-line definition each, which the model reads too: the --json output of judge discover, or a JSON list of names or of {"name","definition"}. |
| `--grain <GRAIN>` | `session` | Label whole sessions, or each turn (the score targets the turn's opening prompt event); with turn, a score.&lt;name&gt; term of --where is checked against each turn's own labels. One of: `session`, `turn`. |
| `--sample <N>` |  | Label a seeded random N of the items instead of all. |
| `--seed <N>` | `0` | With --sample or --examples: the seed that picks them. |
| `--prompt <TEXT>` |  | What to decide, e.g. 'What kind of task did the user ask for?'. |
| `--max-usd <USD>` |  | The most the model calls may cost (required unless --dry-run); the run stops before a call that would pass it. |
| `--dry-run` |  | Print the item count and the estimated cost, and call no model. |
| `--provider <PROVIDER>` |  | The model provider (default: the first of ANTHROPIC_API_KEY, OPENAI_API_KEY, AI_GATEWAY_API_KEY, GEMINI_API_KEY that is set); mock answers the first category, offline. One of: `anthropic`, `openai`, `gateway`, `gemini`, `mock`. |
| `--model <MODEL>` |  | The model (default: the provider's default) |
| `--escalate-to <MODEL>` |  | A stronger model on the same provider: each label the first model is unsure of goes on to it, and its label is the one stored. |
| `--escalate-below <CONF>` | `0.8` | With --escalate-to: a label is unsure when the model abstained or gave a confidence under this (0 to 1); 0 sends on abstained labels alone. |
| `--agreement-sample <N>` |  | With --escalate-to: the stronger model also labels a seeded N of the items whatever the confidence, and the report says how often the two agree. |
| `--examples <N>` |  | Show the model N items people already labelled under the name (at most 20), with their labels and comments, picked evenly across the categories; those items are left out of the run. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,refactor,question --dry-run
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,refactor,question --max-usd 2
coding.sh judge label outcome --where 'agent:codex' --grain turn --categories done,partial,stuck --prompt "Did the agent finish what the prompt asked?" --sample 200 --max-usd 1
coding.sh judge label failure --where 'since:7d' --categories-file categories.json --max-usd 2
coding.sh judge label failure --where 'since:7d' --categories-file categories.json --examples 6 --max-usd 2
coding.sh judge label task-type --where 'since:7d' --categories bug,feature,question --model claude-haiku-5-5 --escalate-to claude-opus-5-5 --agreement-sample 50 --max-usd 5
```

### `coding.sh judge extract`

Fill one typed field (text, number or yes/no) on each session a query matches, or each of its turns, with a model, stored as a judge score that --where, stats --by and sql can read.

```text
coding.sh judge extract <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The score name the answers are stored under, e.g. ran-tests. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--type <TYPE>` |  | What the field holds (required): text is stored as a text score, number as numeric, yes-no as boolean. One of: `text`, `number`, `yes-no`. |
| `--prompt <TEXT>` |  | The question the field answers (required), e.g. 'Did the agent run the tests?'. |
| `--min <N>` |  | With --type number: smallest answer kept; a smaller one is abstained (default: the score config's minimum) |
| `--max <N>` |  | With --type number: largest answer kept; a larger one is abstained (default: the score config's maximum) |
| `--max-chars <N>` | `500` | With --type text: a longer answer is cut to this many characters (at most 4000) |
| `--grain <GRAIN>` | `session` | Fill the field on whole sessions, or on each turn (the score targets the turn's opening prompt event); with turn, a score.&lt;name&gt; term of --where is checked against each turn's own labels. One of: `session`, `turn`. |
| `--sample <N>` |  | Fill it on a seeded random N of the items instead of all. |
| `--seed <N>` | `0` | With --sample: sample seed. |
| `--max-usd <USD>` |  | The most the model calls may cost (required unless --dry-run); the run stops before a call that would pass it. |
| `--dry-run` |  | Print the item count and the estimated cost, and call no model. |
| `--provider <PROVIDER>` |  | The model provider (default: the first of ANTHROPIC_API_KEY, OPENAI_API_KEY, AI_GATEWAY_API_KEY, GEMINI_API_KEY that is set); mock answers yes, the low end of the range, or the text mock value, offline. One of: `anthropic`, `openai`, `gateway`, `gemini`, `mock`. |
| `--model <MODEL>` |  | The model (default: the provider's default) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh judge extract ran-tests --where 'since:7d' --type yes-no --prompt "Did the agent run the tests before it finished?" --dry-run
coding.sh judge extract ran-tests --where 'since:7d' --type yes-no --prompt "Did the agent run the tests before it finished?" --max-usd 2
coding.sh judge extract files-touched --where 'agent:codex' --type number --min 0 --prompt "How many files did the agent change?" --max-usd 1
coding.sh judge extract ask --where 'since:7d' --grain turn --type text --max-chars 80 --prompt "What did the user ask for, in a few words?" --sample 200 --max-usd 1
```

### `coding.sh judge agreement`

Check judge label's labels against a person's labels of the same name: Cohen's kappa with a CI, precision and recall per category, the pairs most often confused, and a verdict (exit 0 only when trusted). On a number field (judge extract --type number): the mean absolute difference with a CI, the mean signed difference, and the share within --tolerance (exit 0 only when close).

```text
coding.sh judge agreement <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The label's score name, as judge label or judge extract stored it. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--grain <GRAIN>` |  | Compare labels on sessions, or on turns (default: the grain the judge's labels have, session when it has both) One of: `session`, `turn`. |
| `--threshold <KAPPA>` | `0.6` | Minimum kappa. |
| `--min-n <N>` | `20` | Minimum items with both labels. |
| `--by <KEY>` |  | Also report each judge version, or each month (UTC) of the judge's label time. One of: `version`, `month`. |
| `--tolerance <N>` |  | Number fields: the largest difference between the judge's number and people's that counts as close; close when the mean absolute difference's CI stays at or below it (default: 10% of the range of a score config with --min and --max) |

```sh
coding.sh judge agreement task-type
coding.sh judge agreement outcome --grain turn --json
coding.sh judge agreement task-type --where 'agent:codex' --threshold 0.7
coding.sh judge agreement task-type --by version
coding.sh judge agreement files-touched --tolerance 1
```

### `coding.sh judge discover`

Propose the categories for judge label: a model writes a note on each of a seeded sample of sessions or turns (or --notes takes the notes people wrote while reviewing), then groups the notes into categories with definitions, counts and examples.

```text
coding.sh judge discover <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | The score name judge label will store the labels under, e.g. failure. |

| Option | Default | Description |
|---|---|---|
| `--where <QUERY>` |  | Only sessions matching a query, e.g. 'agent:codex cost&gt;0.5 tool:Bash -flag:compaction' (keys: coding.sh sessions --help) |
| `--grain <GRAIN>` | `session` | Note whole sessions, or each turn; with turn, a score.&lt;name&gt; term of --where is checked against each turn's own labels. One of: `session`, `turn`. |
| `--sample <N>` | `50` | Items to note, a seeded random sample of the matches (at most 200); with --notes, the notes to group (default: all, at most 200) |
| `--seed <N>` | `0` | Sample seed: the same seed picks the same items. |
| `--max-categories <N>` | `8` | Most categories to propose, besides other (1 to 8) |
| `--prompt <TEXT>` |  | What the notes answer, e.g. 'Why did the agent stop before the task was done?' (default: what went wrong, if anything) |
| `--notes <SCORE>` |  | Group the notes people wrote while reviewing instead of writing notes with a model: the human text scores named &lt;SCORE&gt;, and the comments on human scores named &lt;SCORE&gt;, on the matched items. Makes one model call. |
| `--max-usd <USD>` |  | The most the model calls may cost (required unless --dry-run); the grouping call's estimate is held back while the notes are written. |
| `--dry-run` |  | Print the item count and the estimated cost, and call no model. |
| `--provider <PROVIDER>` |  | The model provider (default: the first of ANTHROPIC_API_KEY, OPENAI_API_KEY, AI_GATEWAY_API_KEY, GEMINI_API_KEY that is set); mock notes how each item ended, offline. One of: `anthropic`, `openai`, `gateway`, `gemini`, `mock`. |
| `--model <MODEL>` |  | The model (default: the provider's default) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh judge discover failure --where 'since:7d' --dry-run
coding.sh judge discover failure --where 'since:7d' --max-usd 1
coding.sh judge discover stuck --where 'agent:codex' --grain turn --prompt "Why did the agent stop before the task was done?" --sample 100 --max-usd 1
coding.sh judge discover failure --where 'since:7d' --max-usd 1 --json > categories.json
coding.sh judge discover failure --where 'since:7d' --notes note --max-usd 1
```

## `coding.sh toolevals`

Measure how well agents use a CLI, MCP server or API.

```text
coding.sh toolevals <action>
```

| Action | What it does |
|---|---|
| [`init`](#codingsh-toolevals-init) | Add a target to coding.sh.toml and write starter tasks |
| [`surface`](#codingsh-toolevals-surface) | Surface bytes, description bytes and tokens per tool or subcommand |
| [`validate`](#codingsh-toolevals-validate) | Check no-op trials fail, references pass and nothing leaks |
| [`run`](#codingsh-toolevals-run) | Run tasks x variants x drivers x k and summarize each arm |
| [`compare`](#codingsh-toolevals-compare) | Compare two arms of an experiment (paired by task) |
| [`compress`](#codingsh-toolevals-compress) | Shorten MCP tool descriptions without losing success |
| [`show`](#codingsh-toolevals-show) | Show a trial's metrics, tap records and session tree |
| [`traces`](#codingsh-toolevals-traces) | Export an MCP server's traces and per-tool health |

- Arms are named &lt;variant&gt;@&lt;driver&gt;.
- Runs above [toolevals] confirmAboveUsd (default $5) need --yes when not on a TTY.

### `coding.sh toolevals init`

Add a target to coding.sh.toml and write starter tasks.

```text
coding.sh toolevals init [options]
```

| Option | Default | Description |
|---|---|---|
| `--cli <BIN>` |  | CLI binary to evaluate. |
| `--mcp <CMD>` |  | MCP server command (stdio) |
| `--mcp-url <URL>` |  | MCP server URL (Streamable HTTP) |
| `--http <URL>` |  | HTTP API base URL. |
| `--name <NAME>` |  | Target name (default: from the binary or host) |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh toolevals init --cli gh
coding.sh toolevals init --mcp "npx -y @modelcontextprotocol/server-everything" --name everything
```

### `coding.sh toolevals surface`

Surface bytes, description bytes and tokens per tool or subcommand.

```text
coding.sh toolevals surface [target] [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | no | Target name (default: the only one) |

| Option | Default | Description |
|---|---|---|
| `--variant <VARIANT>` | `base` | Variant to measure. |

### `coding.sh toolevals validate`

Check no-op trials fail, references pass and nothing leaks.

```text
coding.sh toolevals validate [target] [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | no | Target name (default: all; one target with --against) |

| Option | Default | Description |
|---|---|---|
| `--against <VARIANT>` |  | Check kinded tasks on the old variant instead: bad tasks must fail there, guard and control tasks must pass. |
| `-d, --driver <DRIVER>` |  | With --against: run agent trials with this driver instead of the reference commands (needed when the variant changes only what the agent reads) Repeatable. |
| `-k, --k <N>` | `1` | With --against --driver: trials per task. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh toolevals validate gh
coding.sh toolevals validate gh --against old-build
coding.sh toolevals validate everything --against old-descriptions --driver model:anthropic/claude-sonnet-5-5 -k 3
```

### `coding.sh toolevals run`

Run tasks x variants x drivers x k and summarize each arm.

```text
coding.sh toolevals run [target] [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | no | Target name (default: the only one) |

| Option | Default | Description |
|---|---|---|
| `-d, --driver <DRIVER>` |  | agent:&lt;id&gt;[:model] or model:&lt;provider&gt;/&lt;model&gt; (repeatable) Takes a comma list too (a,b). |
| `--variant <VARIANT>` |  | Variant (repeatable; default: base) Takes a comma list too (a,b). |
| `-k, --k <N>` | `3` | Trials per task and arm. |
| `--samples <MODE>` | `fixed` | adaptive: 2 trials each, a 3rd when they disagree; it fails at half or more failing. Reports no CI. One of: `fixed`, `adaptive`. |
| `--stop-on-regression` |  | Stop and exit 1 once a task that passed every trial of --baseline fails. |
| `--baseline <EXPERIMENT>` |  | With --stop-on-regression: the stored experiment to hold the run to. |
| `--split <SPLIT>` | `dev` | Task split. One of: `dev`, `heldout`, `all`. |
| `-t, --task <ID>` |  | Only this task (repeatable) Takes a comma list too (a,b). |
| `-c, --concurrency <N>` |  | Parallel trials. |
| `--keep` |  | Keep trial sandboxes. |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--shell-model <PROVIDER/MODEL>` |  | Model drivers on a CLI target: a model plays the shell (fixed date); it becomes part of the arm name. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh toolevals run gh --driver agent:claude-code -k 3
coding.sh toolevals run everything --driver model:anthropic/claude-sonnet-5-5 --variant base --variant terse
coding.sh toolevals run gh --driver agent:claude-code --samples adaptive --stop-on-regression --baseline texp_01J…
coding.sh toolevals run gh --driver model:openai/gpt-6-sol --shell-model anthropic/claude-haiku-4-5
```

### `coding.sh toolevals compare`

Compare two arms of an experiment (paired by task).

```text
coding.sh toolevals compare <EXPERIMENT> [options]
```

| Argument | Required | Description |
|---|---|---|
| `experiment` | yes | Experiment id. |

| Option | Default | Description |
|---|---|---|
| `--baseline <ARM>` |  | Baseline arm, &lt;variant&gt;@&lt;driver&gt;. |
| `--candidate <ARM>` |  | Candidate arm, &lt;variant&gt;@&lt;driver&gt;. |

### `coding.sh toolevals compress`

Shorten MCP tool descriptions without losing success.

```text
coding.sh toolevals compress [target] [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | no | MCP target name (default: the only one) |

| Option | Default | Description |
|---|---|---|
| `-d, --driver <DRIVER>` |  | Driver to evaluate with. |
| `-k, --k <N>` | `3` | Trials per task. |
| `--margin <DELTA>` | `0.03` | Allowed success drop (CI lower bound) |
| `--max-evals <N>` | `40` | Maximum candidate evaluations. |
| `--batch` |  | Compress every tool at one level per step. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

### `coding.sh toolevals show`

Show a trial's metrics, tap records and session tree.

```text
coding.sh toolevals show <TRIAL>
```

| Argument | Required | Description |
|---|---|---|
| `trial` | yes | Trial id. |

### `coding.sh toolevals traces`

Export an MCP server's traces and per-tool health.

```text
coding.sh toolevals traces <TARGET> [options]
```

| Argument | Required | Description |
|---|---|---|
| `target` | yes | Target or MCP server name. |

| Option | Default | Description |
|---|---|---|
| `--from <EXPERIMENT>` |  | Trials of this tool-eval experiment (dev tasks only) |
| `--arm <ARM>` |  | Only this arm of --from, &lt;variant&gt;@&lt;driver&gt;. |
| `--sessions <FILTER>` |  | Captured sessions matching this query, e.g. 'since:30d'. |
| `--server <NAME>` |  | Server name in mcp__&lt;server&gt;__&lt;tool&gt; (default: the target name) |
| `-o, --out <DIR>` |  | Write traces/, index.jsonl, tool-health.json and tools.json here. |
| `--max <N>` | `200` | Most traces to keep. |
| `--no-tools` |  | Don't connect to the server to list its tools. |

```sh
coding.sh toolevals traces coding-sh --sessions 'since:30d' --out traces-coding-sh
coding.sh toolevals traces coding-sh --from texp_01J… --arm base@agent:claude-code --out traces-coding-sh
```

## `coding.sh workflows`

Capture, measure and A/B-test multi-agent workflow runs. Aliases: `workflow`, `wf`.

```text
coding.sh workflows <action>
```

| Action | What it does |
|---|---|
| [`list`](#codingsh-workflows-list) | Runs with status, wall time, cost and agent count |
| [`import`](#codingsh-workflows-import) | Import Claude Code workflow runs from disk |
| [`show`](#codingsh-workflows-show) | Run tree with per-node time, cost and status |
| [`stats`](#codingsh-workflows-stats) | Critical path, concurrency, barrier idle, failures, cache hits, cost |
| [`score`](#codingsh-workflows-score) | Grade a run's output against a case's truth |
| [`run`](#codingsh-workflows-run) | A/B workflow variants over cases; prints the experiment id |
| [`compare`](#codingsh-workflows-compare) | Paired comparison of two variants of an experiment |
| [`replay`](#codingsh-workflows-replay) | Re-run an edited script from a run's journal (cached prefix) |

- Workflow runs are stored under ~/.coding.sh/workflows/ until the index stores them.

### `coding.sh workflows list`

Runs with status, wall time, cost and agent count.

```text
coding.sh workflows list [options]
```

| Option | Default | Description |
|---|---|---|
| `--framework <FRAMEWORK>` |  | Only runs from this framework. |
| `--name <NAME>` |  | Only runs of this workflow. |
| `--since <WHEN>` |  | Only after this time: 7d, 12h, 30m or a date. |
| `--experiment <ID>` |  | Only runs of this experiment. |
| `-n, --limit <N>` | `20` | Maximum rows. |
| `--import` | `true` | Import new or changed Claude Code workflow runs first (--no-import to skip) |

```sh
coding.sh workflows list --since 7d
coding.sh workflows list --framework langgraph --json
```

### `coding.sh workflows import`

Import Claude Code workflow runs from disk.

```text
coding.sh workflows import [path] [options]
```

| Argument | Required | Description |
|---|---|---|
| `path` | no | Projects, project, session or run directory (default: Claude Code's projects dir) |

| Option | Default | Description |
|---|---|---|
| `--force` |  | Re-import run directories that did not change. |

### `coding.sh workflows show`

Run tree with per-node time, cost and status.

```text
coding.sh workflows show <RUN> [options]
```

| Argument | Required | Description |
|---|---|---|
| `run` | yes | Workflow run id. |

| Option | Default | Description |
|---|---|---|
| `--tree` |  | Include subagent, tool and model-call nodes. |
| `--gantt` |  | Print the timeline as TSV instead. |

### `coding.sh workflows stats`

Critical path, concurrency, barrier idle, failures, cache hits, cost.

```text
coding.sh workflows stats <RUN>
```

| Argument | Required | Description |
|---|---|---|
| `run` | yes | Workflow run id. |

### `coding.sh workflows score`

Grade a run's output against a case's truth.

```text
coding.sh workflows score <RUN> [options]
```

| Argument | Required | Description |
|---|---|---|
| `run` | yes | Workflow run id. |

| Option | Default | Description |
|---|---|---|
| `--case <ID>` |  | Case id (default: the run's case) |
| `--cases <DIR>` |  | Cases directory (default: evals/workflows/&lt;workflow&gt;/cases) |
| `--slack <LINES>` | `5` | Line distance that still matches a seeded bug. |

### `coding.sh workflows run`

A/B workflow variants over cases; prints the experiment id.

```text
coding.sh workflows run <WORKFLOW> [options]
```

| Argument | Required | Description |
|---|---|---|
| `workflow` | yes | Workflow name (cases live under evals/workflows/&lt;workflow&gt;/cases) |

| Option | Default | Description |
|---|---|---|
| `-v, --variant <NAME=SCRIPT|JSON>` |  | Variant: name=script path (claude), name=command (command), or JSON (repeatable) |
| `--cases <DIR>` |  | Cases directory (default: evals/workflows/&lt;workflow&gt;/cases) |
| `-k, --k <N>` | `3` | Attempts per case and variant. |
| `--split <SPLIT>` |  | Only cases in this split. One of: `dev`, `heldout`. |
| `--driver <DRIVER>` | `claude` | How a variant runs. One of: `claude`, `command`. |
| `-j, --concurrency <N>` | `1` | Jobs at once (a workflow already fans out) |
| `--validate` | `true` | Check seeded bugs on each case's snapshot first: each bug's test fails, and passes with the bug reverted (--no-validate to skip) |
| `--resume [<ID>]` |  | Continue an interrupted workflow experiment: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `--bin <PATH>` |  | claude binary for the claude-code-workflow driver (default: claude on PATH) |
| `-y, --yes` |  | Run without asking when the estimated cost is above the confirm threshold. |

```sh
coding.sh workflows run coding-sh-improve -v base=wf/improve.js -v cand=wf/improve-v2.js -k 3 --split dev
coding.sh workflows run coding-sh-improve -v base=wf/improve.js -v cand=wf/improve-v2.js -k 3 --resume
```

### `coding.sh workflows compare`

Paired comparison of two variants of an experiment.

```text
coding.sh workflows compare <EXPERIMENT> [options]
```

| Argument | Required | Description |
|---|---|---|
| `experiment` | yes | Experiment id. |

| Option | Default | Description |
|---|---|---|
| `--baseline <VARIANT>` |  | Baseline variant (required) |
| `--candidate <VARIANT>` |  | Candidate variant (required) |
| `--threshold <SCORE>` |  | Score that counts as a pass (default: the case's, else 0.5) |
| `--seed <N>` |  | Bootstrap seed for the intervals and P(front) |
| `--select <RULE>` |  | Pick a variant to deploy: cheapest above a quality floor, best quality − λ·cost, or the front's extremes. One of: `min-cost`, `weighted`, `pareto`. |
| `--q-min <SCORE>` |  | min-cost: quality lower bound to reach. |
| `--q-drop <PP>` |  | min-cost: quality points below the baseline's mean allowed (default 10) |
| `--lambda <λ>` |  | weighted: quality given up per USD (per second when no run records cost) |

```sh
coding.sh workflows compare wfx_01 --baseline base --candidate cand --select min-cost --q-drop 10
coding.sh workflows compare wfx_01 --baseline base --candidate cand --select pareto --json
```

### `coding.sh workflows replay`

Re-run an edited script from a run's journal (cached prefix).

```text
coding.sh workflows replay <RUN> [options]
```

| Argument | Required | Description |
|---|---|---|
| `run` | yes | Base workflow run id. |

| Option | Default | Description |
|---|---|---|
| `--script <PATH>` |  | Edited workflow script (required) |
| `--base-script <PATH>` |  | Script the base run used, when it was not captured. |
| `--args <JSON>` |  | Workflow args (JSON or a .json path) |
| `--dry-run` |  | Print the predicted cache hits without running. |
| `--bin <PATH>` |  | claude binary for the claude-code-workflow driver (default: claude on PATH) |
| `-y, --yes` |  | Run without asking when the estimated cost is above the confirm threshold. |

## `coding.sh bench`

Dynamic benchmarks: fresh cases every run, same set for every contender. Aliases: `benchmark`.

```text
coding.sh bench <action>
```

| Action | What it does |
|---|---|
| [`new`](#codingsh-bench-new) | Write a benchmark definition (bench/&lt;name&gt;.toml) |
| [`run`](#codingsh-bench-run) | Sample fresh cases, freeze them, run every contender and grade |
| [`regrade`](#codingsh-bench-regrade) | Re-score stored outputs with the current graders (no contender calls) |
| [`list`](#codingsh-bench-list) | Benchmarks with their last run and leader |
| [`show`](#codingsh-bench-show) | Leaderboard, head-to-head and failures for one run (checks a secret seed's commitment) |
| [`history`](#codingsh-bench-history) | One metric per contender over time |
| [`report`](#codingsh-bench-report) | Write a self-contained HTML report plus report.json |
| [`schedule`](#codingsh-bench-schedule) | Print a daily cron line and a GitHub Actions workflow (installing needs budget_usd) |

- Definitions live in ./bench/&lt;name&gt;.toml (searched upward from the current directory) or ~/.coding.sh/benchmarks/&lt;name&gt;.toml.
- Each run is stored in ~/.coding.sh/benchmarks/&lt;name&gt;/runs/, its sample as dataset bench-&lt;name&gt;, and one experiment per contender.
- History counts the first complete plain `bench run` per date. --seed, --cases, --date and same-day reruns are adhoc.
- Guide: docs/guides/benchmarks.md

### `coding.sh bench new`

Write a benchmark definition (bench/<name>.toml).

```text
coding.sh bench new <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name (lowercase, digits, . _ -) |

| Option | Default | Description |
|---|---|---|
| `--source <KIND>` | `command` | Where fresh cases come from. One of: `command`, `sessions`, `github`, `urls`, `dataset`. |
| `--command <CMD>` |  | command source: prints JSONL cases (gets CODING_SH_BENCH_SEED and _DATE) |
| `--repo <OWNER/NAME>` |  | github source: repository. |
| `--sitemap <URL>` |  | urls source: sitemap URL (repeatable) |
| `--dataset <NAME>` |  | dataset source: dataset to sample from. |
| `-c, --contender <NAME=CMD|URL|agent:ID[:MODEL]>` |  | A contender (repeatable, at least two) |
| `-g, --grader <JSON|FILE>` |  | Grader spec, e.g. {"kind":"exact"} (repeatable) |
| `-n, --cases <N>` | `50` | Cases per run. |
| `--global` |  | Write to ~/.coding.sh/benchmarks instead of ./bench. |
| `--force` |  | Overwrite an existing definition. |

```sh
coding.sh bench new answers --command 'node gen.mjs' -c fast='node fast.mjs' -c big='node big.mjs' -g '{"kind":"exact"}'
coding.sh bench new triage --source github --repo owner/name -c claude=agent:claude-code -c codex=agent:codex
coding.sh bench new fetchers --source urls --sitemap https://example.com/sitemap.xml -c a=https://a.example/v1 -c b=https://b.example/v1
```

### `coding.sh bench run`

Sample fresh cases, freeze them, run every contender and grade.

```text
coding.sh bench run <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name, or a path to its .toml. |

| Option | Default | Description |
|---|---|---|
| `--date <YYYY-MM-DD>` |  | Sample as if on this UTC date (adhoc: kept out of history) |
| `--seed <SEED>` |  | Fixed seed instead of the definition's (adhoc) |
| `-n, --cases <N>` |  | Cases this run (adhoc; default: the definition's) |
| `--adhoc` |  | Keep this run out of history and the freshness ledger. |
| `--concurrency <N>` |  | Parallel calls (default: the definition's) |
| `--dry-run` |  | Sample and print the cases, the detectable gap and the cost estimate; run nothing. |
| `--resume [<RUN>]` |  | Continue an incomplete run (budget stop, Ctrl-C, crash): same seed and cases, finished calls kept. RUN: id or YYYY-MM-DD (default: the latest) |
| `--run <RUN>` |  | With --resume: which incomplete run, by id or YYYY-MM-DD (default: the latest) |
| `--fresh` |  | Sessions benchmarks: wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh bench run answers
coding.sh bench run answers --dry-run
coding.sh bench run answers --seed try-1 --cases 10
coding.sh bench run answers --resume
```

### `coding.sh bench regrade`

Re-score stored outputs with the current graders (no contender calls).

```text
coding.sh bench regrade <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name, or a path to its .toml. |

| Option | Default | Description |
|---|---|---|
| `--run <RUN>` |  | A specific run: id or YYYY-MM-DD (default: latest) |
| `--all` |  | Regrade every counted run. |

```sh
coding.sh bench regrade answers
coding.sh bench regrade answers --all
```

### `coding.sh bench list`

Benchmarks with their last run and leader.

```text
coding.sh bench list
```

### `coding.sh bench show`

Leaderboard, head-to-head and failures for one run (checks a secret seed's commitment).

```text
coding.sh bench show <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name, or a path to its .toml. |

| Option | Default | Description |
|---|---|---|
| `--run <RUN>` |  | A specific run: id or YYYY-MM-DD (default: latest) |
| `--cases` |  | Also list the frozen cases. |

### `coding.sh bench history`

One metric per contender over time.

```text
coding.sh bench history <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name, or a path to its .toml. |

| Option | Default | Description |
|---|---|---|
| `-m, --metric <METRIC>` | `pass` | Metric. One of: `pass`, `score`, `latency`, `p95`, `cost`, `tokens`, `tokens-in`, `tokens-out`, `errors`. |
| `-n, --limit <N>` | `30` | Most recent runs. |
| `--vs <CONTENDER>` |  | Show each contender's paired pass-rate gap to this one, plus the gap pooled over the window. |
| `--anchor` |  | Numbers from the anchor set only (the same cases every day) |

```sh
coding.sh bench history answers
coding.sh bench history answers --metric latency --json
coding.sh bench history answers --vs baseline
coding.sh bench history answers --anchor
```

### `coding.sh bench report`

Write a self-contained HTML report plus report.json.

```text
coding.sh bench report <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name, or a path to its .toml. |

| Option | Default | Description |
|---|---|---|
| `-o, --out <DIR>` |  | Output directory (default: ~/.coding.sh/benchmarks/&lt;name&gt;/report) |
| `--days <N>` | `90` | Days of history to include. |
| `--viewer-url <URL>` | `http://127.0.0.1:4319` | Viewer base URL for session links. |
| `--reference <CONTENDER>` |  | Contender for the gap chart (default: the definition's reference) |
| `--include-private` |  | Show case contents, outputs and session links of a private benchmark (local copies only) |

```sh
coding.sh bench report answers --out ./public/bench
```

### `coding.sh bench schedule`

Print a daily cron line and a GitHub Actions workflow (installing needs budget_usd).

```text
coding.sh bench schedule <NAME> [options]
```

| Argument | Required | Description |
|---|---|---|
| `name` | yes | Benchmark name, or a path to its .toml. |

| Option | Default | Description |
|---|---|---|
| `--at <HH:MM>` | `06:15` | Time of day (cron: local; Actions: UTC) |
| `--runner <LABELS>` | `self-hosted` | Actions runs-on label(s), comma-separated. |
| `--report-dir <DIR>` |  | Also write the report here after each run. |
| `--install-cron` |  | Add the line to your crontab (replaces this benchmark's earlier line only) |
| `--workflow-out <FILE>` |  | Write the workflow to this file, e.g. .github/workflows/bench-&lt;name&gt;.yml. |
| `-y, --yes` |  | Don't ask before editing the crontab. |

```sh
coding.sh bench schedule answers
coding.sh bench schedule answers --install-cron --yes
coding.sh bench schedule answers --workflow-out .github/workflows/bench-answers.yml
```

## `coding.sh impact`

Validate workflow impact and local overhead: store footprint, surfaced issues, eval artifacts and before/after refinement results.

```text
coding.sh impact [options]
```

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `-r, --repo <DIR|NAME>` |  | Only sessions and refine ledgers for this repo: a directory path or a repo name. |
| `-a, --agent <AGENT>` |  | Only sessions from this agent (repeatable, or a comma list: a,b) |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh impact
coding.sh impact --since 90d --repo .
coding.sh impact --agent claude-code --json
```

- Local overhead sums index.db (including WAL and SHM files), blobs/ and spool/ under CODING_SH_HOME, and counts recorded hook errors in spool/errors.log.
- Flagged sessions count real failure flags only (colon tags and context-only flags such as compaction, step-retried and resumed are left out). Wasted spend adds the cost of flagged sessions and the cache-break extra USD of unflagged sessions.
- Applied refinements come from live entries in the refine ledger (up to the 5 most recent), comparing organic sessions in the 14 days before and after appliedAt. Either side with fewer than 5 organic sessions is marked insufficient-data.
- With --json, an answer given before every capture was indexed carries "pending": {"files": N, "indexing": true\|false} (files still to ingest; indexing: an ingest is still running). The field is absent once all are indexed.

## `coding.sh improve`

What to fix first in your sessions, the line that fixes it, and whether your last AGENTS.md changes helped.

```text
coding.sh improve [action] [options]
```

| Action | What it does |
|---|---|
| [`fix`](#codingsh-improve-fix) | Add an issue's line to AGENTS.md or the agent's instructions file (uncommitted), then print the command that tests it |
| [`check`](#codingsh-improve-check) | Did each committed AGENTS.md, rule or skill change help? Sessions before vs after it; exit 1 when one made things worse |

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `14d` | Only sessions (check: changes) after this time: 7d, 12h, today or a date (local time) |
| `--repo <DIR|all>` |  | Only sessions under this directory, or all (default: this git repo) |
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--headless` |  | Include headless sessions (claude -p, an Agent SDK, codex exec), left out by default. |
| `-n, --limit <N>` | `5` | Maximum rows. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh improve
coding.sh improve --since 30d --repo all
coding.sh improve fix 1
coding.sh improve check
```

- improve lists the failure flags in this repo's sessions and any command or tool that fails in two or more sessions; the title says it fails the same way only when every failure shows the same error line. Issues seen in two or more sessions come first, then by the severity score refine uses. Each issue has an example session, a fix, and the commands that take it through the loop: show, improve fix, exp ab, improve check.
- A failing test command that already failed before the agent changed any file is reported as a broken setup: fix the command first, or the agent can't check its work.
- Prompt cache paid for again (stored cache breaks) is an issue from $1 in two or more sessions: its dollars and share of the spend set its severity, with a fix per cause, costliest first.
- Headless sessions (claude -p, an Agent SDK, codex exec: scripts, judges and evals) are left out, and the first line says how many; --headless counts them. Subagents and delegates count with the session that started them, headless or not. Eval and benchmark runs are always left out. improve reads the newest 2000 sessions in scope and says how many older ones it did not read.
- A failed compound line (&&, ;, \|, a loop) counts against the part that failed: the one its error names, the tool whose error it is, the part timeout stopped, or the last part of a pipeline. When nothing singles one out, the issue says compound command and groups by the error's class (not found, TS2322, TypeError) or the exit status, never by the output's words.
- A command run by a PowerShell tool, or by powershell or pwsh with -Command or -c, is read as PowerShell: statements split on ; and pipelines on \|, single quotes are literal and the backtick escapes. The failing part is never the launcher or a pipeline cmdlet such as Select-Object or Out-String.
- When sessions ran on the repo's current harness version (the newest commit that changed AGENTS.md or another instructions file, a rule or a skill) and none of them had an issue, the issue is marked 'Not seen since &lt;commit&gt;', goes last, and points at improve check instead of a new line.
- check reads the git history of AGENTS.md, the Claude Code and Gemini instructions files, .claude/rules, .cursor/rules and skills. A session counts for the newest such commit its starting HEAD contains, so uncommitted edits count from the commit that keeps them. Sessions with no recorded HEAD, and sessions with no tool call outside MCP servers (a chat, or asking coding.sh about a change), are left out.
- check compares sessions with a failure flag before and after each change (overall and per flag), and, for each added line that names a command, flag, path or identifier, the share of sessions that acted on it. Two-sided Fisher exact tests at p ≤ 0.1: more flagged sessions is Regressed (exit 1); fewer flagged sessions, or one flag falling (Holm-adjusted) with no other rising significantly, is Helped, and its line names any flag that rose. A new line the agent follows while flagged sessions stay put is Followed, no effect yet. More tool calls or wall time per session (median 1.25x, permutation p ≤ 0.1) with no fall is Costlier; both suggest refine test git:&lt;previous&gt; to test the harness without the change. Under 5 sessions after a change without a clear result is Too early to tell.
- Under each change, check lists the sessions after it that still have a failure flag, newest first, with their flags (5, or all with --sessions; --json has every flagged session before and after).
- exp ab (the replay A/B that improve suggests) needs ANTHROPIC_API_KEY, OPENAI_API_KEY, or Claude Code or Codex logged in (it runs on your subscription then). Without any of them, commit the change and let improve check judge it on new sessions.

### `coding.sh improve fix`

Add an issue's line to AGENTS.md or the agent's instructions file (uncommitted), then print the command that tests it.

```text
coding.sh improve fix <ISSUE> [options]
```

| Argument | Required | Description |
|---|---|---|
| `issue` | yes | Its number in coding.sh improve, or its id (flag:no-verification) |

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `14d` | Only sessions (check: changes) after this time: 7d, 12h, today or a date (local time) |
| `--repo <DIR|all>` |  | Only sessions under this directory, or all (default: this git repo) |
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--headless` |  | Include headless sessions (claude -p, an Agent SDK, codex exec), left out by default. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |
| `--target <FILE>` |  | Repo file to add the line to (default: the repo's instructions file that the issue's agents read, such as AGENTS.md) |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh improve fix 1
coding.sh improve fix flag:no-verification --target AGENTS.md --dry-run
```

### `coding.sh improve check`

Did each committed AGENTS.md, rule or skill change help? Sessions before vs after it; exit 1 when one made things worse.

```text
coding.sh improve check [options]
```

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `30d` | Only sessions (check: changes) after this time: 7d, 12h, today or a date (local time) |
| `--repo <DIR|all>` |  | Only sessions under this directory, or all (default: this git repo) |
| `-a, --agent <AGENT>` |  | Only this agent (repeatable, or a comma list: a,b) |
| `--headless` |  | Include headless sessions (claude -p, an Agent SDK, codex exec), left out by default. |
| `-n, --limit <N>` | `5` | Maximum rows. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |
| `--watch` |  | Keep running and print a line when a change's verdict moves as new sessions arrive. |
| `--interval <SECONDS>` | `60` | With --watch: how often to re-check. |
| `--sessions` |  | List every session still flagged after each change, not only the newest 5. |

```sh
coding.sh improve check
coding.sh improve check --since 7d --json
coding.sh improve check --sessions
coding.sh improve check --watch
```

## `coding.sh harness`

Snapshot and list agent harness bundles; audit which memory and instruction files agents use.

```text
coding.sh harness <action>
```

| Action | What it does |
|---|---|
| [`snapshot`](#codingsh-harness-snapshot) | Snapshot an agent's harness files into a bundle |
| [`list`](#codingsh-harness-list) | List harness bundles |
| [`audit`](#codingsh-harness-audit) | Count the sessions that loaded, read and wrote each memory, AGENTS.md, rule and skill file; warn about subagent files Claude Code misreads |
| [`tools`](#codingsh-harness-tools) | List the MCP and built-in tools agents were offered, with a hash of each description and schema; flag the ones that changed |

- A harness TOML can carry Claude Code plugins too: plugins = ["terse", "./plugins/mine"], with a directory relative to the TOML file.
- A plugin is looked up read-only in plugins/installed_plugins.json under $CLAUDE_CONFIG_DIR (default ~/.claude), or read from a directory with .claude-plugin/plugin.json. Its whole directory is stored in the bundle. A run writes it under the run's own home and starts Claude Code with --plugin-dir; your Claude config is not touched.
- harness tools reads the tools arrays coding.sh proxy stored with each model call, so it needs the proxy with request capture (capture mode full). Each distinct tools array is read once, the 2,000 most recently used at most. A tool named mcp__&lt;server&gt;__&lt;tool&gt; belongs to that MCP server; every other tool is builtin. descSha and schemaSha are the first 12 hex characters of the sha256 of the description and of the input schema as JSON.
- With a pin, harness tools --changed keeps a tool when its latest description or schema differs from the pin, or when one seen since the pin does (differs from pin). It also keeps a tool with no pin first seen at or after the last pin, such as one an MCP server added (new since pin), and a pinned tool that no tools array offered since its pin includes, when at least one was offered (removed since pin). --json names up to 20 sessionIds per changed row other than removed. Pins live in tool-pins.json in the coding.sh data directory. pin keeps the pins of tools not seen in the window and drops the pins of removed tools; a later pin does not pin again a tool that is gone, one last seen before the newest pin.
- harness snapshot --agent claude-code reads ~/.claude files from $CLAUDE_CONFIG_DIR when it is set, and records the MCP servers Claude Code would load in --dir: user and local scope from .claude.json, project scope from .mcp.json. Each keeps its name, scope, transport, and command or URL (without query string or user info), and only the names of its env and headers. harness list shows them. A trial writes a project .mcp.json like any other file, and does not load user or local servers.

### `coding.sh harness snapshot`

Snapshot an agent's harness files into a bundle.

```text
coding.sh harness snapshot [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Agent id (required) |
| `--name <NAME>` |  | Bundle name (default: agent and date) |
| `--dir <DIR>` |  | Project directory (default: current directory) |
| `--file <TOML>` |  | Build the bundle from a harness TOML instead. |
| `--model <MODEL>` |  | Model to record. |
| `--plugin <PLUGIN>` |  | claude-code: carry this Claude Code plugin, an installed one (name or name@marketplace) or a plugin directory (repeatable). Only the plugins named here are carried. |

```sh
coding.sh harness snapshot --agent claude-code --name base
coding.sh harness snapshot --agent claude-code --name with-terse --plugin terse
coding.sh harness snapshot --agent claude-code --plugin ./my-plugin
coding.sh harness snapshot --file harness.toml
```

### `coding.sh harness list`

List harness bundles.

```text
coding.sh harness list
```

### `coding.sh harness audit`

Count the sessions that loaded, read and wrote each memory, AGENTS.md, rule and skill file; warn about subagent files Claude Code misreads.

```text
coding.sh harness audit [options]
```

| Option | Default | Description |
|---|---|---|
| `-a, --agent <AGENT>` |  | Only this agent's sessions and files. |
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `--limit <N>` | `40` | Files to list, flagged first. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh harness audit
coding.sh harness audit --agent claude-code --since 90d
coding.sh harness audit --json
```

### `coding.sh harness tools`

List the MCP and built-in tools agents were offered, with a hash of each description and schema; flag the ones that changed.

```text
coding.sh harness tools [pin] [options]
```

| Argument | Required | Description |
|---|---|---|
| `pin` | no | pin: save the latest hashes of every tool in the window to tool-pins.json, so --changed compares with them. |

| Option | Default | Description |
|---|---|---|
| `--since <WHEN>` | `30d` | Only at or after this time: 7d, 12h, 30m, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight. |
| `--changed` |  | Only tools whose description or schema differs from its pin, that are new since the last pin, that are pinned but no session offered since the pin (removed), or, with no pin, had more than one in the window; exit 1 when any remain. |

```sh
coding.sh harness tools
coding.sh harness tools --changed
coding.sh harness tools pin
```

## `coding.sh compare`

A/B two harness bundles on eval tasks.

```text
coding.sh compare [a] [b] [options]
```

| Argument | Required | Description |
|---|---|---|
| `a` | no | Baseline bundle id or name (with --experiment, omit both arms to take them from its runs; with --parity: a URL, or a command that prints the page) |
| `b` | no | Candidate bundle id or name (omit with --without or --with; with --parity: the other URL or command) |

| Option | Default | Description |
|---|---|---|
| `--parity` |  | Instead: diff what a crawler reads from two pages (status, redirects, title, description, canonical, robots, Open Graph and Twitter tags, hreflang count, JSON-LD types, lang; status is left out when a side is a command). Exits 1 when they differ, 2 when a page could not be read. |
| `--user-agent <UA>` |  | With --parity: the User-Agent to fetch as (default: a coding.sh crawler agent) |
| `-t, --task <ID>` |  | Task id (repeatable; default: all validated tasks) Takes a comma list too (a,b). |
| `--tag <TAG>` |  | Run every non-archived task with this tag, drafts included (e.g. the tag given to eval import) |
| `--k <N>` | `1` | Attempts per task and arm. |
| `-c, --concurrency <N>` |  | Parallel runs. |
| `--max-cost <USD>` |  | Spend cap: once finished runs (agent plus judge grade calls) reach it, no new run starts. |
| `--pick <N>` |  | Run the N tasks that best tell harnesses apart in stored runs; tasks every run passed go last. |
| `--pick-by <HOW>` | `separation` | With --pick or --budget: rank by outcome-suite correlation, or by item information from an IRT fit of stored runs (mid difficulty for A, high discrimination first; needs 3+ configs) One of: `separation`, `irt`. |
| `--budget <USD>` |  | Run the most informative tasks whose estimated cost (2 arms x k runs each) fits; also the spend cap unless --max-cost is set. |
| `--cost-per-run <USD>` |  | With --budget: the cost of one run when no stored run, source session or other task gives one. |
| `--sequential` |  | Run each arm's tasks in order, one stream per attempt, carrying the agent's HOME state from task to task; the report adds a learning curve. |
| `--carry <PATH>` |  | With --sequential: what to carry, a path in the run's HOME such as ~/.claude/projects (repeatable; default: the whole HOME) |
| `--otel` |  | Give each agent an OTLP endpoint, a TRACEPARENT and coding_sh.run_id, so its spans join the run's session. |
| `--isolation` |  | Grade each run in a fresh copy of the start tree plus the agent's source changes (default on); --no-isolation grades the agent's own tree. |
| `--experiment <ID>` |  | Compare the stored runs of this experiment instead of running. |
| `--retry-errors` |  | With --experiment: run again the runs that errored or hit infrastructure errors, in place; the old runs are kept, marked superseded. |
| `--failing <EXP>[@BUNDLE]` |  | Run only the tasks A (or BUNDLE) failed in that stored comparison. |
| `--failing-mode <MODE>` | `any` | With --failing: a task counts as failed in any attempt, or in more than half. One of: `any`, `majority`. |
| `--sample <N>` |  | Run a random sample of N of the selected tasks. |
| `--seed <N>` |  | With --sample: seed for the draw (default random, printed in the report). With --false-alarm: seed for which runs get it (default 0) |
| `--repair <N>` |  | After a failed verifier, tell the agent and let it try again in its own session, up to N rounds (1-8); hidden tests stay out of its tree. |
| `--repair-signal <SIGNAL>` | `bit` | With --repair: say only that verification failed, or also name the failing tests (parsed from the verifier output). One of: `bit`, `names`. |
| `--false-alarm <P>` |  | With --repair: tell this share (0-1) of passing runs they failed, to measure what a wrong signal breaks. |
| `--repair-verdict` |  | Verdict, gates and pass rates on the pass after repair rounds instead of the first attempt. |
| `--reuse <ARMS>` | `none` | Copy finished runs of the same task, bundle, agent version, attempt and timeout from earlier comparisons and eval runs instead of running them again. One of: `baseline`, `both`, `none`. |
| `--reuse-max-age <AGE>` | `7d` | With --reuse: only runs that finished this recently (30m, 12h, 7d, 2w) |
| `--dry-run` |  | Print how many runs each arm would reuse and run, and run nothing. |
| `--without <PATH>` |  | Ablation: B is A without this file, dir or glob, or without plugin:&lt;NAME&gt; (repeatable) |
| `--with plugin:<PLUGIN>` |  | B is A plus this Claude Code plugin, an installed one (name or name@marketplace) or a plugin directory (repeatable; claude-code bundles) |
| `--gateway [<NAME>]` |  | Route both arms through a gateway. Without a name: [gateway] default, else the one with a key, else vercel. One of: `vercel`, `openrouter`, `litellm`, `ramp`. |
| `--gate` |  | Ship-or-hold decision: exit 0 when B wins enough without breaking what A solved, 1 otherwise. |
| `--lambda <N>` | `2` | With --gate: what breaking one solved item costs, in fixed items. |
| `--gate-alpha <A>` | `0.05` | With --gate: one-sided significance level. |
| `--tau <T>` | `0.10` | With --gate: largest share of solved items B may break. |
| `--by <PREFIX>` |  | With --gate: also gate each task group (first tag with this prefix, e.g. suite:); any group's don't-ship blocks. |
| `--promote` |  | Pareto promotion gate: exit 0 when B is credibly better on quality or cheaper (cost, else tokens), 1 otherwise. |
| `--gamma <G>` | `0.7` | With --promote: support needed to promote; the exact sign-flip test over tasks must also have p at most 1 − G. |
| `--eps-q <Q>` | `0.1` | With --promote: pass rate a cheaper B may give up. |
| `--eps-c <C|inf>` | `inf` | With --promote: relative cost rise a better B may take (0.2 = +20%) |
| `--draws <N>` | `10000` | With --promote: bootstrap draws. |
| `--item-gate` |  | One-item gate (shown automatically when B adds or removes one rule, skill or context file): exit 0 on KEEP or ACCEPT, 1 otherwise; --no-item-gate hides it. |
| `--audited` |  | Count passes a witness refuted (eval audit) as fails in the verdict; needs every pass in both arms audited. |
| `--signals` |  | Check each failure flag and tool errors against the outcome: pooled, within-task and within-task-and-arm AUROC beside difficulty and length references (needs k &gt;= 2) |
| `--resume [<ID>]` |  | Continue an interrupted comparison: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh compare base candidate --k 3
coding.sh compare base candidate --k 3 --resume
coding.sh compare base candidate2 --k 3 --reuse baseline --dry-run
coding.sh compare base candidate --experiment exp_01
coding.sh compare base candidate --experiment exp_01 --audited
coding.sh compare base candidate --experiment exp_01 --signals
coding.sh compare base candidate --experiment exp_01 --retry-errors
coding.sh compare base candidate2 --failing exp_01 --k 3
coding.sh compare base candidate --sample 20 --seed 7
coding.sh compare base candidate --budget 20 --dry-run
coding.sh compare base memory-on --sequential --carry ~/.claude/projects
coding.sh compare base candidate --k 3 --repair 2 --repair-signal names
coding.sh compare base candidate --k 3 --gate
coding.sh compare base candidate --k 3 --gate --by suite:
coding.sh compare no-skill with-skill --tag skill-eval --gate --by suite: --max-cost 15
coding.sh compare base candidate --k 3 --promote
coding.sh compare base --without .claude/rules/clock.md --k 3 --item-gate
coding.sh compare base --with plugin:terse --k 3 --gate
coding.sh compare with-terse --without plugin:terse --k 3
coding.sh compare sonnet gpt5 --gateway
coding.sh compare sonnet gpt5 --gateway openrouter
coding.sh compare --parity https://staging.example.com/docs https://example.com/docs
coding.sh compare --parity 'cat dist/index.html' https://example.com/
```

## `coding.sh refine`

Improve AGENTS.md and skills in tested rounds, and protect their safety rules.

```text
coding.sh refine <action>
```

| Action | What it does |
|---|---|
| [`propose`](#codingsh-refine-propose) | Ask a model for lines that address your sessions' most severe flags; stores them as a candidate |
| [`test`](#codingsh-refine-test) | Test candidate edits against your current files; keep, reject or inconclusive per candidate, exit 0 when one is kept |
| [`apply`](#codingsh-refine-apply) | Write a kept candidate to your files, backing up what it replaces (never commits) |
| [`rollback`](#codingsh-refine-rollback) | Put back what an apply replaced, from its backup |
| [`log`](#codingsh-refine-log) | Every round in this repo: verdict, effect CI, guard result, cost and reason, and whether the loop plateaued; --suite climbs show pass rate, cost, time and size per round and the Pareto front |
| [`run`](#codingsh-refine-run) | Loop: propose (or take --candidate), test, apply when kept; stop at --rounds, --max-cost or a plateau |
| [`protected`](#codingsh-refine-protected) | List the harness lines an edit may not delete, reword or relax |
| [`check`](#codingsh-refine-check) | Check a harness edit for deleted, reworded or relaxed protected lines; exit 1 when it has any |
| [`mine`](#codingsh-refine-mine) | Rank failure patterns across sessions: repeated error lines, repeated instructions you typed, flags, failed eval runs and recurring proof-checker failures, with counts and example sessions ($0) |
| [`recheck`](#codingsh-refine-recheck) | Re-run a suite round's base and candidate under another model (a canary) and record the verdict; suggests a rollback when the edit regresses there |
| [`distill`](#codingsh-refine-distill) | Hand a coding agent the raw runs of an experiment (or this repo's recent sessions) to analyze with its own code and write one skill; the skill is checked by the critics and ledgered as a candidate for refine test |
| [`diagnose`](#codingsh-refine-diagnose) | Diagnose recent sessions with a model into Signals: cited problems grouped into issues, severity scored by code. Without an API key it prints a $0 plan |
| [`signals`](#codingsh-refine-signals) | List the Signals refine diagnose wrote, or show one with its cited evidence and fix |
| [`score`](#codingsh-refine-score) | Score diagnoses against human labels: occurrence, Signal and session precision and recall, coverage, repeat agreement |

- A protected line is inside a &lt;!-- coding.sh:protect --&gt; … &lt;!-- coding.sh:protect end --&gt; block, matches a [refine] protect regex, or pairs a gate word (never, don't, must not, only, before, ask, confirm, verify, check, require) with a safety topic (credentials, secrets, access tokens, private keys, .env, prod, deploy, push, --force, force-push, destructive, --no-verify, rm -rf, delete, drop table, reset --hard, migrations, permissions, sudo, chmod, payments, PII, another user, owner, dry-run, backups). Set [refine] autoProtect = false in your user config to keep only markers and patterns.
- check rejects an edit that deletes or rewords a protected line (protected-line), or adds a line that waives one (skip, no need, only … when, unless, without asking, already verified …) and shares a backticked token, a word or a safety topic with it (relaxes-protected).
- exp ab runs the same check on its arms and warns; with --gate a protected-line problem fails the run.
- test decides each candidate in stages: the protected-line check, the harmless and duplicate critics on the added lines, an A/B against your current files on the decision points exp ab mines (the acceptance gate: ship goes on, hold is inconclusive, don't ship rejects), then the guard set: the decision points earlier kept edits won must not go from solved to unsolved. A run stopped at --max-cost is inconclusive.
- The ledger and every tested candidate's files live under the data dir (refine/&lt;repo&gt;-&lt;hash&gt;/). Rejected candidates and their reasons go into the next proposal prompt; protected lines go in as READ-ONLY.
- With --suite, each round runs the suite's repo tasks --trials times (default: the suite's trials, else 3) with the current files and with the candidate, interleaved, as one durable job; --model is the agent's model, --concurrency the parallel sessions, --max-cost caps agent and proposer spend. The candidate is kept when the pass rate is significantly better (one-sided paired permutation test over tasks, or the acceptance gate says ship), or when it holds within --margin (one-sided empirical-Bernstein lower bound; with no change on any task, 2pp needs 411 tasks) and a listed objective is significantly better by --min-gain (per-task log ratios, one-sided permutation test, Holm-corrected across the sampled measures listed); a hard regression or a don't-ship gate rejects it, and so does a listed objective significantly worse, unless the pass rate is significantly better and the rise is within --max-cost-rise (default 50%; the verdict prints the trade). Below 5 tasks no test can reach significance.
- With --suite and a primary objective other than pass, the proposer cuts instead of adding: it sees the target file, its largest sections and what made the last runs slow or expensive (tokens, turns, repeated tool calls, long outputs), and replies with edits: find and replace an exact string, or replace a whole section by its heading. The protected-line check and the critics still run on the result.
- With --suite and --canary-model, a kept candidate that deletes or rewords existing lines (every kept candidate with --canary all) runs again with both arms under the canary model. It is rejected (canary-regression) when a task the base passed in every attempt passes in at most a third of the candidate's, when more of its passing runs tamper with tests, or when the paired bootstrap lower bound of the pass-rate change is at or below -10pp (--canary-delta). With fewer than 3 tasks differing on each side the decision stands, marked canary-uninformative. A subtractive candidate kept without a canary model gets a note that a success-only gate cannot see a lost safeguard the loop's model did not need. recheck runs the same check later for any suite round.
- distill writes the corpus as episodes.jsonl (one row per run or session: pass, verifier exit, tamper, turns, tool calls and errors, tokens, cost, flags), tool_calls.jsonl (one row per call with 500-character previews and an input hash), a redacted transcript per episode and a copy of the current harness files under prompt/. Cancelled, superseded and infrastructure-error runs, and runs of tasks tagged split:dev, split:test, split:heldout or refine:heldout, are left out. The distiller works in a temp directory and must write out/SKILL.md with name and description frontmatter, at most 160 lines and 10 KB; the harmless and duplicate critics then check it. Each skill is ledgered (op propose) as proposed or rejected; none is applied.
- diagnose sends each session (cut to the first prompt, the last 40 events and the events around failures when longer than 120) inside an untrusted &lt;trace&gt; block with the session's flags as rule candidates. An occurrence survives only when a quote it cites is in the cited event; ins.\* types, tool.invalid-args, out.false-success and out.check-subverted also need the broken requirement cited. A second call groups new occurrences into Signals (existing occurrences never move) and a third writes one fix per changed Signal. Severity is computed from the cited factors and how many analyzed sessions show the issue. Replies are cached by model, prompt and catalog, so a rerun on unchanged sessions makes no call and writes the same signals.json. A Signal with no new occurrence in the next 20 analyzed sessions of the same agent and repo is quiet, which is not evidence a fix worked.
- score matches by code, never a model: a prediction matches a label in the same session with the same component (type, and name compared after Unicode, case, camelCase and separator normalization) whose top-3 type ids share one id, under a maximum one-to-one matching. Unmatched items count against precision or recall; a rate with nothing to divide by prints —. Without --pred, each diagnosed session flag is a prediction with no component, so it matches on session and type ids alone, and per-flag precision is reported. score writes nothing.

### `coding.sh refine propose`

Ask a model for lines that address your sessions' most severe flags; stores them as a candidate.

```text
coding.sh refine propose [options]
```

| Option | Default | Description |
|---|---|---|
| `--since <DURATION|DATE>` | `14d` | Sessions started since. |
| `--agent <AGENT>` |  | Only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Only sessions under this directory (default: this git repo) |
| `--provider <NAME>` |  | Who proposes, answers the next turn and judges it: an API (gemini reads GEMINI_API_KEY), or claude-code / codex to run `claude -p` / `codex exec` on your subscription (default: anthropic; with no API key set, a logged-in Claude Code, else Codex) One of: `anthropic`, `openai`, `openai-compatible`, `gemini`, `claude-code`, `codex`. |
| `--base-url <URL>` |  | API base URL (default: ANTHROPIC_BASE_URL / OPENAI_BASE_URL, else the provider's) |
| `--proposer-model <MODEL>` |  | Model that writes the edit (default: --judge-model, else --model, else claude-sonnet-5-5 or gpt-6-sol) |
| `--proposer-command <CMD>` |  | Shell command that writes the edit instead of the proposer model: the prompt on stdin, the JSON reply on stdout (e.g. 'claude -p') |
| `--target <PATH>` |  | Harness file the proposal edits, or a skill directory for its SKILL.md (default: the file most of the sessions' agents load) |
| `--mined <FILE>` |  | Also show the proposer the patterns in this file (the output of refine mine --json) |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `--dry-run` |  | Print the findings and the prompt; make no model call. |

```sh
coding.sh refine propose
coding.sh refine propose --target AGENTS.md --dry-run
```

### `coding.sh refine test`

Test candidate edits against your current files; keep, reject or inconclusive per candidate, exit 0 when one is kept.

```text
coding.sh refine test <CANDIDATE>... [options]
```

| Argument | Required | Description |
|---|---|---|
| `candidate` | yes | Edited file, directory, git:REV, harness bundle or stored r_… id; a file replaces the harness file at its repo path, else the one with its name (./drafts/AGENTS.md replaces AGENTS.md) Takes the rest of the arguments. |

| Option | Default | Description |
|---|---|---|
| `--behavior <ID[,ID]>` |  | Decision points to test: unverified-claim, done-while-failing, unchanged-retry (default: all) Repeatable. Takes a comma list too (a,b). |
| `--anchor <FILE>` |  | Module exporting your own anchor(s) (see the evals guide) Repeatable. |
| `--since <DURATION|DATE>` | `14d` | Sessions started since. |
| `--agent <AGENT>` |  | Only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Only sessions under this directory (default: this git repo) |
| `--provider <NAME>` |  | Who proposes, answers the next turn and judges it: an API (gemini reads GEMINI_API_KEY), or claude-code / codex to run `claude -p` / `codex exec` on your subscription (default: anthropic; with no API key set, a logged-in Claude Code, else Codex) One of: `anthropic`, `openai`, `openai-compatible`, `gemini`, `claude-code`, `codex`. |
| `--base-url <URL>` |  | API base URL (default: ANTHROPIC_BASE_URL / OPENAI_BASE_URL, else the provider's) |
| `--judge-model <MODEL>` |  | Model for the judge (default: --model) |
| `-n, --limit <N>` | `40` | Maximum decision points. |
| `--model <MODEL>` |  | Model for the next turn (default: the one the decision points were recorded with, else claude-sonnet-5-5 or gpt-6-sol) |
| `--trials <N>` | `1` | Next turns per case and arm. |
| `-c, --concurrency <N>` | `4` | Parallel model calls. |
| `--max-cost <USD>` |  | Refuse to start when the estimate is over this, and stop once the spend passes it. |
| `--max-guard <N>` | `24` | Most tasks in the guard set (the tasks earlier kept edits won), newest kept edits first. |
| `--cache` | `true` | Reuse stored model responses (--no-cache to ask the model again) |
| `--lambda <N>` | `2` | Acceptance gate: what breaking one solved decision point costs, in fixed ones. |
| `--gate-alpha <A>` | `0.05` | Acceptance gate: one-sided significance level. |
| `--tau <T>` | `0.10` | Acceptance gate: largest share of solved decision points B may break. |
| `--allow-protected-edit <PATH:LINE>` |  | Allow the edit to delete, reword or relax this protected line (repeatable; never implied by --force) |
| `--suite <NAME>` |  | Judge candidates on this eval suite of repo tasks (evals/&lt;NAME&gt;) instead of mined decision points; a skill --target uses evals/&lt;skill&gt; when it exists. |
| `--objective <OBJ[,OBJ]>` |  | With --suite: what to improve, primary first: pass, cost, tokens, wall, llm, turns, size (default: pass). The pass rate must hold within --margin whatever the list. Repeatable. Takes a comma list too (a,b). |
| `--margin <SHARE>` | `2pp` | With --suite: how far the pass rate may drop for a cheaper or faster candidate to be kept, e.g. 5pp. |
| `--min-gain <SHARE>` | `10%` | With --suite: smallest relative gain in cost, tokens, time, turns or size that counts, e.g. 20%. |
| `--max-cost-rise <RISE>` | `50%` | With --suite: how far a listed cost, tokens, time, turns or size objective may rise for a significant pass-rate gain, e.g. 100%, or none (default: refine.maxCostRise, else 50%) |
| `--harness <BUNDLE>` |  | With --suite: stored harness bundle the suite runs, the repo's harness files laid over it (default: the suite's, else a snapshot of the repo) |
| `--reuse <WHAT>` | `none` | With --suite: copy earlier rounds' finished runs of the unchanged base arm (baseline) or both arms (both) instead of running them again; the pair then did not run interleaved, so the round warns about drift (default: none) One of: `baseline`, `both`, `none`. |
| `--reuse-max-age <AGE>` |  | With --reuse: only copy runs that finished this recently, e.g. 3d or 12h (default: 7d) |
| `--canary-model <MODEL>` |  | With --suite: re-run a kept candidate's two arms under this cheaper model and reject it on a regression there (default: [refine] canary_model) |
| `--canary <WHEN>` | `subtractive` | With --suite: which kept candidates the canary re-tests: the ones that delete or reword existing lines (subtractive), every one (all), or none (off) One of: `subtractive`, `all`, `off`. |
| `--canary-delta <SHARE>` | `10pp` | With --canary-model: how far the canary pass rate's lower bound may fall before the candidate is rejected, e.g. 10pp. |
| `--resume [<ID>]` |  | Continue an interrupted round: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |
| `--dry-run` |  | Show the checks, decision points, guard set size and cost estimate; make no model calls. |

```sh
coding.sh refine test ./drafts/AGENTS.md
coding.sh refine test r_3f9a1c02e1 --behavior unverified-claim --max-cost 2
coding.sh refine test ./a/AGENTS.md ./b/AGENTS.md --dry-run --json
coding.sh refine test ./drafts/AGENTS.md --suite fixes --objective cost,wall --margin 2pp --yes
```

### `coding.sh refine apply`

Write a kept candidate to your files, backing up what it replaces (never commits).

```text
coding.sh refine apply [candidate] [options]
```

| Argument | Required | Description |
|---|---|---|
| `candidate` | no | Candidate id (default: the latest kept candidate not yet applied) |

| Option | Default | Description |
|---|---|---|
| `--force` |  | Apply a candidate that was not kept, or whose files changed since its test (recorded in the ledger) |

```sh
coding.sh refine apply
coding.sh refine apply r_3f9a1c02e1
```

### `coding.sh refine rollback`

Put back what an apply replaced, from its backup.

```text
coding.sh refine rollback [candidate] [options]
```

| Argument | Required | Description |
|---|---|---|
| `candidate` | no | Candidate or apply id (default: the latest apply) |

| Option | Default | Description |
|---|---|---|
| `--force` |  | Roll back though the file changed since the apply (those changes are lost) |

```sh
coding.sh refine rollback
coding.sh refine rollback r_3f9a1c02e1
```

### `coding.sh refine log`

Every round in this repo: verdict, effect CI, guard result, cost and reason, and whether the loop plateaued; --suite climbs show pass rate, cost, time and size per round and the Pareto front.

```text
coding.sh refine log
```

```sh
coding.sh refine log
coding.sh refine log --json
```

### `coding.sh refine run`

Loop: propose (or take --candidate), test, apply when kept; stop at --rounds, --max-cost or a plateau.

```text
coding.sh refine run [options]
```

| Option | Default | Description |
|---|---|---|
| `--rounds <N>` |  | Most rounds (default: 3, none with --until-plateau) |
| `--candidate <FILE|r_…>` |  | Test these in order instead of asking the proposer (repeatable) |
| `--until-plateau` |  | With --suite: keep climbing until the e-detector says the climb stopped gaining; --resume continues an interrupted round. Refused on a suite too small for any round to keep an edit. |
| `--proposer-model <MODEL>` |  | Model that writes the edit (default: --judge-model, else --model, else claude-sonnet-5-5 or gpt-6-sol) |
| `--mined <FILE>` |  | Also show the proposer the patterns in this file (the output of refine mine --json) |
| `--proposer-command <CMD>` |  | Shell command that writes the edit instead of the proposer model: the prompt on stdin, the JSON reply on stdout (e.g. 'claude -p') |
| `--target <PATH>` |  | Harness file the proposals edit, or a skill directory for its SKILL.md (default: the file the agents load; with --suite, the suite's agent, and a file it never loads is refused) |
| `--behavior <ID[,ID]>` |  | Decision points to test: unverified-claim, done-while-failing, unchanged-retry (default: all) Repeatable. Takes a comma list too (a,b). |
| `--anchor <FILE>` |  | Module exporting your own anchor(s) (see the evals guide) Repeatable. |
| `--since <DURATION|DATE>` | `14d` | Sessions started since. |
| `--agent <AGENT>` |  | Only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Only sessions under this directory (default: this git repo) |
| `--provider <NAME>` |  | Who proposes, answers the next turn and judges it: an API (gemini reads GEMINI_API_KEY), or claude-code / codex to run `claude -p` / `codex exec` on your subscription (default: anthropic; with no API key set, a logged-in Claude Code, else Codex) One of: `anthropic`, `openai`, `openai-compatible`, `gemini`, `claude-code`, `codex`. |
| `--base-url <URL>` |  | API base URL (default: ANTHROPIC_BASE_URL / OPENAI_BASE_URL, else the provider's) |
| `--judge-model <MODEL>` |  | Model for the judge (default: --model) |
| `-n, --limit <N>` | `40` | Maximum decision points. |
| `--model <MODEL>` |  | Model for the next turn (default: the one the decision points were recorded with, else claude-sonnet-5-5 or gpt-6-sol) |
| `--trials <N>` | `1` | Next turns per case and arm. |
| `-c, --concurrency <N>` | `4` | Parallel model calls. |
| `--max-cost <USD>` |  | Refuse to start when the estimate is over this, and stop once the spend passes it. |
| `--max-guard <N>` | `24` | Most tasks in the guard set (the tasks earlier kept edits won), newest kept edits first. |
| `--cache` | `true` | Reuse stored model responses (--no-cache to ask the model again) |
| `--lambda <N>` | `2` | Acceptance gate: what breaking one solved decision point costs, in fixed ones. |
| `--gate-alpha <A>` | `0.05` | Acceptance gate: one-sided significance level. |
| `--tau <T>` | `0.10` | Acceptance gate: largest share of solved decision points B may break. |
| `--allow-protected-edit <PATH:LINE>` |  | Allow the edit to delete, reword or relax this protected line (repeatable; never implied by --force) |
| `--suite <NAME>` |  | Judge candidates on this eval suite of repo tasks (evals/&lt;NAME&gt;) instead of mined decision points; a skill --target uses evals/&lt;skill&gt; when it exists. |
| `--objective <OBJ[,OBJ]>` |  | With --suite: what to improve, primary first: pass, cost, tokens, wall, llm, turns, size (default: pass). The pass rate must hold within --margin whatever the list. Repeatable. Takes a comma list too (a,b). |
| `--margin <SHARE>` | `2pp` | With --suite: how far the pass rate may drop for a cheaper or faster candidate to be kept, e.g. 5pp. |
| `--min-gain <SHARE>` | `10%` | With --suite: smallest relative gain in cost, tokens, time, turns or size that counts, e.g. 20%. |
| `--max-cost-rise <RISE>` | `50%` | With --suite: how far a listed cost, tokens, time, turns or size objective may rise for a significant pass-rate gain, e.g. 100%, or none (default: refine.maxCostRise, else 50%) |
| `--harness <BUNDLE>` |  | With --suite: stored harness bundle the suite runs, the repo's harness files laid over it (default: the suite's, else a snapshot of the repo) |
| `--reuse <WHAT>` | `none` | With --suite: copy earlier rounds' finished runs of the unchanged base arm (baseline) or both arms (both) instead of running them again; the pair then did not run interleaved, so the round warns about drift (default: none) One of: `baseline`, `both`, `none`. |
| `--reuse-max-age <AGE>` |  | With --reuse: only copy runs that finished this recently, e.g. 3d or 12h (default: 7d) |
| `--canary-model <MODEL>` |  | With --suite: re-run a kept candidate's two arms under this cheaper model and reject it on a regression there (default: [refine] canary_model) |
| `--canary <WHEN>` | `subtractive` | With --suite: which kept candidates the canary re-tests: the ones that delete or reword existing lines (subtractive), every one (all), or none (off) One of: `subtractive`, `all`, `off`. |
| `--canary-delta <SHARE>` | `10pp` | With --canary-model: how far the canary pass rate's lower bound may fall before the candidate is rejected, e.g. 10pp. |
| `--resume [<ID>]` |  | Continue an interrupted round: finished trials are kept, only the rest run (no ID: the newest unfinished one with the same config) |
| `--retries <N>` | `3` | Retries per trial after a rate limit, 5xx or network error, with backoff; a failed setup step is retried once and a refused login never (failures are never retried) |
| `--stop-after-infra <N>` | `5` | Stop once N trials in a row fail on infrastructure after their retries (a refused login, a failed setup, rate limits, 5xx, network): no new trial starts and the run is no quality verdict; 0 never stops. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |
| `--dry-run` |  | Show the findings, decision points, guard set size and per-round estimate; make no model calls. |

```sh
coding.sh refine run --rounds 5 --max-cost 10
coding.sh refine run --candidate ./v1/AGENTS.md --candidate ./v2/AGENTS.md
coding.sh refine run --dry-run
coding.sh refine run --suite fixes --objective cost --margin 2pp --until-plateau --yes
coding.sh refine run --target .claude/skills/pdf --objective wall,cost --proposer-command 'claude -p' --yes
coding.sh refine run --suite fixes --objective cost --until-plateau --resume --yes
```

### `coding.sh refine protected`

List the harness lines an edit may not delete, reword or relax.

```text
coding.sh refine protected [options]
```

| Option | Default | Description |
|---|---|---|
| `--a <FILE|DIR|git:REV|BUNDLE>` |  | Harness to read (default: the repo's current AGENTS.md and other instructions files, rules and skills) |

```sh
coding.sh refine protected
coding.sh refine protected --a git:main --json
```

### `coding.sh refine check`

Check a harness edit for deleted, reworded or relaxed protected lines; exit 1 when it has any.

```text
coding.sh refine check [options]
```

| Option | Default | Description |
|---|---|---|
| `--a <FILE|DIR|git:REV|BUNDLE|none>` |  | Before (default: git HEAD when B is omitted, else the repo's current files) |
| `--b <FILE|DIR|git:REV|BUNDLE|none>` |  | After; a file replaces the harness file at its repo path, else the one with its name (default: your uncommitted edits) |
| `--allow-protected-edit <PATH:LINE>` |  | Allow the edit to delete, reword or relax this protected line (repeatable; never implied by --force) |

```sh
coding.sh refine check
coding.sh refine check --b ./drafts/AGENTS.md
coding.sh refine check --a git:main --b . --json
coding.sh refine check --allow-protected-edit AGENTS.md:12
```

### `coding.sh refine mine`

Rank failure patterns across sessions: repeated error lines, repeated instructions you typed, flags, failed eval runs and recurring proof-checker failures, with counts and example sessions ($0).

```text
coding.sh refine mine [options]
```

| Option | Default | Description |
|---|---|---|
| `--since <DURATION|DATE>` | `30d` | Sessions started since. |
| `--agent <AGENT>` |  | Only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Only sessions under this directory, and eval runs of tasks that start from it or of the suites under its evals/ (default: this git repo) |
| `--min-support <SESSIONS[,DAYS]>` | `3,2` | Keep a pattern seen in at least this many sessions over this many days. |
| `-n, --limit <N>` | `20` | Most patterns shown. |

```sh
coding.sh refine mine
coding.sh refine mine --since 90d --repo all --json
coding.sh refine mine --min-support 2,1 --agent codex
```

### `coding.sh refine recheck`

Re-run a suite round's base and candidate under another model (a canary) and record the verdict; suggests a rollback when the edit regresses there.

```text
coding.sh refine recheck <CANDIDATE> [options]
```

| Argument | Required | Description |
|---|---|---|
| `candidate` | yes | The round's r_… id. |

| Option | Default | Description |
|---|---|---|
| `--model <MODEL>` |  | The model to re-run under (default: [refine] canary_model) |
| `--trials <N>` |  | Runs per task and arm (default: the suite's trials, else 3) |
| `--canary-delta <SHARE>` | `10pp` | How far the pass rate's lower bound may fall before it counts as a regression. |
| `--max-cost <USD>` |  | Stop starting runs once agent spend reaches this; the recheck is then inconclusive. |
| `--concurrency <N>` | `4` | Agent sessions at once. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `--dry-run` |  | Print what would run; start no agent. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh refine recheck r_3f9a1c02e1 --model claude-haiku-4-5
coding.sh refine recheck r_3f9a1c02e1 --model gpt-5-mini --max-cost 3 --yes --json
```

### `coding.sh refine distill`

Hand a coding agent the raw runs of an experiment (or this repo's recent sessions) to analyze with its own code and write one skill; the skill is checked by the critics and ledgered as a candidate for refine test.

```text
coding.sh refine distill [options]
```

| Option | Default | Description |
|---|---|---|
| `--experiment <ID>` |  | Distill from this experiment's runs (default: captured sessions) |
| `--since <DURATION|DATE>` | `30d` | Without --experiment: sessions started since. |
| `--agent <AGENT>` |  | Without --experiment: only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Without --experiment: only sessions under this directory (default: this git repo) |
| `--distiller <AGENT>` | `claude-code` | The coding agent that analyzes the corpus. One of: `claude-code`, `codex`. |
| `--model <MODEL>` |  | The distiller's model (default: the agent's own) |
| `--n <N>` | `1` | Independent skills to draw, each in its own directory. |
| `--max-cost <USD>` | `5` | Start no new draw once distiller spend reaches this. |
| `--min-episodes <N>` | `20` | Refuse a corpus with fewer episodes. |
| `--min-failures <N>` | `5` | Refuse a corpus with fewer failing or flagged episodes. |
| `--keep-corpus <DIR>` |  | Write the corpus here and keep it: an empty or new directory, or one that holds only an earlier corpus, which is replaced. Nothing is written there with --dry-run. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `--dry-run` |  | Write the corpus to a temp dir, print its counts and the plan; start no agent. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh refine distill --experiment exp_01J9Z --dry-run
coding.sh refine distill --experiment exp_01J9Z --n 3 --yes
coding.sh refine distill --since 60d --agent codex --distiller codex --keep-corpus ./corpus --yes --json
```

### `coding.sh refine diagnose`

Diagnose recent sessions with a model into Signals: cited problems grouped into issues, severity scored by code. Without an API key it prints a $0 plan.

```text
coding.sh refine diagnose [options]
```

| Option | Default | Description |
|---|---|---|
| `--since <DURATION|DATE>` | `7d` | Sessions started since. |
| `--agent <AGENT>` |  | Only sessions of this agent (repeatable, or a comma list) |
| `--repo <DIR|all>` |  | Only sessions under this directory (default: this git repo) |
| `--session <ID>` |  | Exactly these sessions: an id, a prefix or latest (repeatable; ignores --since, --repo and --agent) Takes a comma list too (a,b). |
| `--max-sessions <N>` | `50` | Most sessions diagnosed, newest first. |
| `--budget-tokens <N>` |  | Stop starting uncached sessions past this many estimated input tokens; the next run picks up the rest. |
| `--provider <PROVIDER>` |  | anthropic, openai, gemini, claude-code or codex (default: anthropic or openai, whichever has its key set; with neither, a $0 plan) |
| `--model <MODEL>` |  | The diagnosing model (default: the provider's current one) |
| `--concurrency <N>` | `4` | Sessions diagnosed at once. |
| `--trial-timeout <SEC>` |  | Time limit for each agent call, task run or workflow run; each retry and repair round gets it again, and a run over it is not retried. |
| `--no-split` |  | One Signal per component and type, with no grouping call. |
| `--include-runs` |  | Also diagnose eval-run sessions. |
| `--dry-run` |  | Print the plan and make no call. |

```sh
coding.sh refine diagnose
coding.sh refine diagnose --since 30d --budget-tokens 400000
coding.sh refine diagnose --session 7f3a9c --provider claude-code --json
```

### `coding.sh refine signals`

List the Signals refine diagnose wrote, or show one with its cited evidence and fix.

```text
coding.sh refine signals [show] [id]
```

| Argument | Required | Description |
|---|---|---|
| `show` | no | show &lt;id&gt;: one Signal's occurrences, citations and fix. |
| `id` | no | With show: the Signal id, or a prefix of it. |

```sh
coding.sh refine signals
coding.sh refine signals show 3fa1c2
coding.sh refine signals --json
```

### `coding.sh refine score`

Score diagnoses against human labels: occurrence, Signal and session precision and recall, coverage, repeat agreement.

```text
coding.sh refine score <LABELS> [options]
```

| Argument | Required | Description |
|---|---|---|
| `labels` | yes | Labels JSONL: one occurrence per line, {sessionId, signalId, component: {type, name}, typeIds: [1-3 ids], nature?}; a line with only sessionId marks a session with nothing found. |

| Option | Default | Description |
|---|---|---|
| `--pred <FILE>` |  | Predictions in the labels format (repeatable; 2 or more adds repeat agreement). Default: the labelled sessions' flags from the store. |

```sh
coding.sh refine score labels.jsonl --pred diagnoses.jsonl
coding.sh refine score labels.jsonl --pred run1.jsonl --pred run2.jsonl --pred run3.jsonl --json
coding.sh refine score labels.jsonl
```

## `coding.sh gateway`

LLM gateways: detect routing, enrich sessions with billed cost.

```text
coding.sh gateway <action>
```

| Action | What it does |
|---|---|
| [`status`](#codingsh-gateway-status) | Show which agents route through a gateway, key sources and tagged sessions |
| [`enrich`](#codingsh-gateway-enrich) | Attach billed cost and serving provider to llm calls with a gateway request id |

- Keys come from each gateway's standard env var (AI_GATEWAY_API_KEY, OPENROUTER_API_KEY, LITELLM_PROXY_API_KEY, CLOUDFLARE_API_TOKEN, PORTKEY_API_KEY, HELICONE_API_KEY) or [gateway] / [gateway.&lt;name&gt;] apiKeyEnv / apiKey in config.toml, and are never printed or stored.
- Lookups use each gateway's per-request API (Vercel and OpenRouter /generation, LiteLLM /spend/logs, Cloudflare logs, Portkey logs, Helicone /v1/request); results are cached in the index, so re-runs make no calls.
- enrich --gateway cliproxyapi reads CLIProxyAPI's usage queue with its management key (CLIPROXYAPI_MANAGEMENT_KEY). The read removes the records for every other reader, so it runs only when named, never with --dry-run or --offline; coding.sh keeps each record it read until it joins a call.

### `coding.sh gateway status`

Show which agents route through a gateway, key sources and tagged sessions.

```text
coding.sh gateway status [options]
```

| Option | Default | Description |
|---|---|---|
| `--gateway <NAME>` |  | Only this gateway. One of: `vercel`, `openrouter`, `litellm`, `cloudflare`, `portkey`, `helicone`, `requesty`, `ramp`, `truefoundry`, `kong`, `bifrost`, `martian`, `cliproxyapi`. |
| `--credits` |  | Also fetch the credit balance (Vercel, OpenRouter; needs the key) |

```sh
coding.sh gateway status
coding.sh gateway status --gateway openrouter --credits
```

### `coding.sh gateway enrich`

Attach billed cost and serving provider to llm calls with a gateway request id.

```text
coding.sh gateway enrich [options]
```

| Option | Default | Description |
|---|---|---|
| `--gateway <NAME>` |  | Only this gateway. One of: `vercel`, `openrouter`, `litellm`, `cloudflare`, `portkey`, `helicone`, `requesty`, `ramp`, `truefoundry`, `kong`, `bifrost`, `martian`, `cliproxyapi`. |
| `-s, --session <ID>` |  | Only this session (repeatable; or latest) Takes a comma list too (a,b). |
| `--since <WHEN>` | `30d` | Sessions after this time: 7d, 12h, 30m, today or a date (local time) |
| `-n, --limit <N>` | `500` | Maximum rows. |
| `--offline` |  | Use only the cache and drained traces; no API calls. |
| `--dry-run` |  | Show the exact changes without writing anything. |
| `--fresh` |  | Wait for every pending capture to be ingested (default: answer after 1.5 s) |

```sh
coding.sh gateway enrich
coding.sh gateway enrich --session latest --dry-run
coding.sh gateway enrich --gateway openrouter
```

## `coding.sh gc`

Delete expired spool files, blobs and judge cache.

```text
coding.sh gc [options]
```

| Option | Default | Description |
|---|---|---|
| `--compact` |  | Also compact the index and the blob pack (VACUUM), move small blob files into the pack and remove the blob folders that leaves empty. |
| `--dry-run` |  | Show the exact changes without writing anything. |

## `coding.sh purge`

Remove a leaked secret from the store: events, search, blobs, spool, eval runs, recorded model calls.

```text
coding.sh purge [options]
```

| Option | Default | Description |
|---|---|---|
| `--literal <FILE|->` |  | File with the values to remove, one per line (- reads stdin); never pass them as arguments. |
| `--rule <REGEX>` |  | Also remove every match of this regular expression (repeatable); describe the secret's shape, not the secret. |
| `--dry-run` |  | Count the copies without changing anything. |

```sh
coding.sh purge --literal leaked.txt --dry-run
pbpaste | coding.sh purge --literal -
coding.sh purge --rule 'sk-ant-api03-[A-Za-z0-9_-]{80,}' --dry-run
```

- Every copy becomes [redacted:purged]: event payloads (the full-text index is updated), session titles and stats, labels, eval docs and settings. Blobs holding a value are rewritten under their new hash and every reference follows. Spool, judge-cache and eval run files (~/.coding.sh/runs) keep their length (the value becomes asterisks) so ingest offsets stay valid. A run's .git directory and files over 64 MB are left alone.
- Recorded model calls (~/.coding.sh/llm-cache, from exp run --record or --replay) that hold a value are rewritten with each call's replay key kept, so they still replay; a reply stored as base64 that holds one is emptied. A torn recording or a temp file left there that holds a value is deleted.
- Snapshot repos (~/.coding.sh/repos) are read, not changed: sessions and eval tasks name a snapshot by its commit id, which a rewrite would change. Purge and --dry-run name each repo that holds a value, and purge exits 1 until you delete it. Then show leaves out the file changes of sessions in that repo, and eval tasks that start from its snapshots can't run.
- --rule takes a JavaScript regular expression. Each distinct match of 8 or more characters is purged like a --literal value; shorter matches are left alone, and a rule that matches over 10,000 distinct values is refused.
- Then the search index is merged, and the index and the blob pack (blobs/pack.db) are VACUUMed, so the old bytes leave the files. If another process is reading one of them (the viewer, serve, a sqlite3 shell), its old bytes stay until that process closes: purge says which file and exits 1, and the same purge run again finishes the job. Values shorter than 8 characters are refused. Only the SQLite store is supported.
- A copy of the index kept next to it by an upgrade (index.db.v&lt;N&gt;.bak) or by upgrade-store --restore (index.db.v&lt;N&gt;.undone) holds the value too. Purge deletes these copies instead of rewriting them, so upgrade-store --restore can no longer put one back; --dry-run names them. If one can't be deleted, purge names it and exits 1.
- Rotate the secret as well: copies in the agent's own transcripts, shell history or git are not touched.

## `coding.sh config`

Read and write ~/.coding.sh/config.toml.

```text
coding.sh config <action>
```

| Action | What it does |
|---|---|
| [`get`](#codingsh-config-get) | Print the effective config or one key |
| [`set`](#codingsh-config-set) | Set one key |
| [`path`](#codingsh-config-path) | Print the config file path |

### `coding.sh config get`

Print the effective config or one key.

```text
coding.sh config get [key]
```

| Argument | Required | Description |
|---|---|---|
| `key` | no | Dotted key, e.g. capture.mode. |

### `coding.sh config set`

Set one key.

```text
coding.sh config set <KEY> <VALUE> [options]
```

| Argument | Required | Description |
|---|---|---|
| `key` | yes | Dotted key, e.g. capture.mode. |
| `value` | yes | Value (numbers, true/false and JSON arrays are parsed) |

| Option | Default | Description |
|---|---|---|
| `--dry-run` |  | Show the exact changes without writing anything. |

### `coding.sh config path`

Print the config file path.

```text
coding.sh config path
```

## `coding.sh update`

Install the latest coding.sh release.

```text
coding.sh update [options]
```

| Option | Default | Description |
|---|---|---|
| `--check` |  | Only report whether an update is available. |
| `--dry-run` |  | Show the exact changes without writing anything. |

```sh
coding.sh update
coding.sh update --check
```

- Other commands print one line when a newer release is out (checked at most daily, in the background).
- Turn that off with NO_UPDATE_NOTIFIER=1, CODING_SH_NO_UPDATE_CHECK=1 or `[update] check = false` in ~/.coding.sh/config.toml.
- Once, three days after first use, a successful command also prints one line asking for a GitHub star (no network call). Turn that off with CODING_SH_NO_STAR_PROMPT=1, NO_UPDATE_NOTIFIER=1 or CI.

## `coding.sh upgrade-store`

Migrate the store for this install, or put back the index from before a migration.

```text
coding.sh upgrade-store [options]
```

| Option | Default | Description |
|---|---|---|
| `--restore` |  | Put back the index kept from before the last migration (index.db.v&lt;N&gt;.bak); the index it replaces is kept too. |
| `-y, --yes` |  | Answer yes to confirmation prompts. An agent passes it only once the user approves. |

```sh
coding.sh upgrade-store
coding.sh upgrade-store --restore
```

- The store's owner is the coding.sh that ~/.coding.sh/bin/cli-path names: init and update write it, and hooks start it. The index migrates on its own only for the owner, and only for a release newer than the coding.sh that last wrote it.
- Migrations are one-way, so an older coding.sh may not open the store after. Every migration first keeps a copy of the index next to it (index.db.v&lt;N&gt;.bak), and this command also makes bin/cli-path name the running coding.sh.
- --restore puts that copy back and keeps the index it replaces (index.db.v&lt;N&gt;.undone). Any coding.sh that knows the copy's schema can run it, including one the migration left unable to open the store.

## `coding.sh version`

Print the version.

```text
coding.sh version
```
