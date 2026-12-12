---
name: query-agent-sessions
description: "Answers questions about captured agent sessions with read-only SQL over the coding.sh index: sessions and their repo state, turns, steps, model calls, tool calls, file changes, test runs and subagents, joined by session and turn. Use when a question needs a join, a group by or a filter the other coding.sh tools don't offer."
license: MIT
---

# Query agent sessions with SQL

The `sql` tool runs one read-only SELECT or WITH statement on the coding.sh SQLite index. Use it for
questions that cut across sessions in a way no other tool does: per turn, per edit, per model, or
one view joined to another.

## SQL or another tool

Try the tool made for the question first. It already pages, ranks and handles the edge cases.

| Question | Tool |
|---|---|
| Find sessions by agent, repo, date or flag | `sessions_list` |
| Find words in prompts, replies or tool output | `search` |
| Read one session, or one turn of it | `session_get` with `sessionId` and `turn` |
| Failing sessions, frequent tool errors, prompts that pushed back | `failures` |
| Tokens and cost by day, agent, model or repo | `usage` |
| Model-call and tool latency percentiles | `latency` |
| One session's subagent tree | `subagents` with `sessionId` |
| A join, a custom group by, a per-turn or per-edit question | `sql` |

## Calling it

- `query`: one SELECT or WITH statement. A write, PRAGMA, ATTACH or a second statement is refused.
- `schema: true`, in place of a query, lists every table and view with its columns, what one row
  is, and its join keys. Run it when unsure of a column name.
- `limit`: rows returned, 100 by default and at most 500. `truncated` is true when more rows
  matched or the page was cut to fit; `limitUsed` then says how many rows came back. Aggregate or
  filter in the query rather than paging through rows.
- `timeoutMs`: the query stops after this long, 10000 by default and at most 60000.
- Text cells over 2,000 characters are cut; select substr(column, 2001, 2000) for the next part.
- Times are Unix milliseconds: datetime(ts / 1000, 'unixepoch') reads one.
- A failed call names its cause: read_only for a write, sql_error with SQLite's message (often a
  wrong column name), timeout for a query that ran too long.

## Tables, views and join keys

sessions (one row per session) and events (one row per captured event) are tables. Nine views
are built for each query and are read-only like the tables:

| View | One row per | Keys |
|---|---|---|
| session_state | Session: its repo state at start and end, last test run, files changed | session_id |
| turns | A prompt and everything until the next one | session_id, turn |
| steps | Model call and the tool calls it asked for | session_id, step |
| llm_calls | Model call | event_id |
| tool_calls | Tool call, its start and end paired | session_id, tool_use_id |
| file_changes | File one edit touched | event_id |
| tests | Test run a tool call made | event_id |
| subagents | Subagent a session launched | session_id, subagent_id |
| exp_runs | Experiment run: one trial of one case | experiment_id, case_id, trial |

- session_state.session_id and turns.session_id are sessions.id.
- steps, llm_calls, tool_calls, file_changes, tests and subagents join turns on (session_id, turn).
- tool_calls joins steps on (session_id, step). steps.llm_event_id is the llm_calls.event_id of the
  call that started the step.
- file_changes, tests and subagents join the tool call that made them on (session_id, tool_use_id).
- subagents.child_session_id is the subagent's own session (sessions.id), when it has one.
- event_id, start_event_id, end_event_id, prompt_event_id and llm_event_id are events.id.
- tool_calls.ok and llm_calls.ok are 1, 0, or NULL when the capture does not say. turns.prompt is
  the first 100 characters of the prompt.
- sessions.stats and sessions.flags are JSON: json_extract(stats, '$.usage.costUsd'),
  json_each(flags). A flag with a colon, such as skill:pdf, is a tag, not a failure.
- scores is a table of scores and labels: name, value for a number, string_value for a category,
  source such as judge or api, comment, and session_id. A label on a session has target session;
  one on a turn has target event and target_id the turn's prompt_event_id. The
  analyze-agent-failures skill counts and costs sessions by a label.
- exp_runs.source_session_id is sessions.id; source_event_id joins turns.prompt_event_id and
  scores.target_id.

## Worked queries

Failed tool calls per turn, with the prompt that started the turn:

```sql
SELECT t.session_id, t.turn, t.prompt, count(*) AS failed, group_concat(DISTINCT c.tool) AS tools
FROM tool_calls c
JOIN turns t USING (session_id, turn)
WHERE c.ok = 0
GROUP BY t.session_id, t.turn
ORDER BY failed DESC, t.started_at DESC
LIMIT 20
```

Cost per turn by model:

```sql
SELECT session_id, turn, model, count(*) AS calls, sum(input_tokens) AS input_tokens,
  round(sum(cost_usd), 4) AS cost_usd
FROM llm_calls
GROUP BY session_id, turn, model
ORDER BY cost_usd DESC
LIMIT 20
```

Edits followed by a failing test run: each edit with the first test run after it in its session.
Uncomment the path line to look at one file or folder.

```sql
WITH runs AS (
  SELECT session_id, ts, runner, passed, failed,
    lag(ts) OVER (PARTITION BY session_id ORDER BY ts) AS prev_ts
  FROM tests)
SELECT f.session_id, f.turn, f.path, f.op, r.runner, r.passed, r.failed
FROM file_changes f
JOIN runs r ON r.session_id = f.session_id AND f.ts < r.ts AND (r.prev_ts IS NULL OR f.ts >= r.prev_ts)
WHERE r.failed > 0
-- AND f.path LIKE '%src/auth/%'
ORDER BY f.ts DESC
LIMIT 50
```

Sessions whose last test run failed, with the branch and how many files they changed:

```sql
SELECT s.id, s.agent, s.title, st.branch, st.files_changed,
  datetime(st.last_test_ts / 1000, 'unixepoch') AS last_test_at
FROM session_state st
JOIN sessions s ON s.id = st.session_id
WHERE st.last_test_status = 'failed'
ORDER BY s.started_at DESC
```

The steps that asked for the most tool calls, with the tools and how long each step took:

```sql
SELECT s.session_id, s.turn, s.step, s.model, s.tool_calls, s.failed_tools,
  group_concat(c.tool) AS tools, s.last_ts - s.first_ts AS ms
FROM steps s
JOIN tool_calls c ON c.session_id = s.session_id AND c.step = s.step
GROUP BY s.session_id, s.step
ORDER BY s.tool_calls DESC, s.first_ts DESC
LIMIT 20
```

The slowest tool calls:

```sql
SELECT session_id, turn, tool, mcp, round(duration_ms) AS ms, ok
FROM tool_calls
WHERE duration_ms IS NOT NULL
ORDER BY duration_ms DESC
LIMIT 10
```

Prompts that got pushback: turns whose next prompt starts or contains a correction. This is a
rough text match on the first 100 characters; `failures` uses a fuller detector. Edit the
patterns to taste (LIKE ignores ASCII case).

```sql
WITH pushback(pattern) AS (VALUES ('no %'), ('no,%'), ('nope%'), ('wait%'), ('actually%'),
  ('undo%'), ('revert%'), ('%not what i%'), ('%that''s wrong%'), ('%try again%'),
  ('%still fail%'), ('%didn''t work%'))
SELECT DISTINCT t.session_id, t.turn, t.prompt, n.prompt AS next_prompt
FROM turns t
JOIN turns n ON n.session_id = t.session_id AND n.turn = t.turn + 1
JOIN pushback p ON n.prompt LIKE p.pattern
ORDER BY t.started_at DESC
LIMIT 20
```

What each subagent cost. A subagent's model calls are in its own session, or in the parent's
with its subagent_id.

```sql
SELECT a.session_id, a.subagent_id, a.type, a.description, round(a.duration_ms) AS ms,
  count(l.event_id) AS llm_calls, round(sum(l.cost_usd), 4) AS cost_usd
FROM subagents a
LEFT JOIN llm_calls l ON l.session_id = a.child_session_id
  OR (l.session_id = a.session_id AND l.subagent_id = a.subagent_id)
GROUP BY a.session_id, a.subagent_id
ORDER BY cost_usd DESC
LIMIT 20
```

## After a query

- Open a row with `session_get` with `sessionId` (the row's session_id) and `turn`.
- Report numbers with the query that produced them, so the person can rerun it with
  `coding.sh sql "<query>"`.
