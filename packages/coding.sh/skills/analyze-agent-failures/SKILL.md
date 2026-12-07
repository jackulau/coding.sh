---
name: analyze-agent-failures
description: "Sorts many recorded agent sessions into failure categories with coding.sh: proposes categories from a sample, labels each session or turn with a model, then counts and costs each category. Use when the user asks why their agent sessions fail, which kinds of failure are most common or cost most, or wants sessions labelled by category."
license: MIT
---

# Analyze agent failures

Error analysis on recorded sessions: read a sample, name the kinds of failure, label every session
with one, then count and cost each kind. A label is a categorical score, so every coding.sh filter
and count can use it.

## What runs where

| Step | Runs through |
|---|---|
| Pick the sessions and read a few | MCP: `sessions_list`, `failures`, `session_get` |
| Propose categories | CLI: `coding.sh judge discover`, which calls a model |
| Label each session or turn | CLI: `coding.sh judge label`, which calls a model. For a few sessions you read yourself: MCP `score_add_batch` |
| Count and cost per category | MCP: `sessions_list` facets, `usage`, `sql`. CLI: `coding.sh stats --by score:<name>` |
| Open one category's sessions | MCP: `sessions_list`, `session_get`, `score_list` |

`judge discover` and `judge label` are not MCP tools, and they spend money. Give the user each
command, or run it in a shell only after the user agrees to its cost.

## 1. Pick the sessions

1. Agree with the user on a query for the sessions to study, such as `is:flagged since:30d`,
   `tool.errors>0 since:30d` or `tests.failed>0 agent:codex`.
2. Call `sessions_list` with `where` set to that query to see how many match. `failures` gives the
   failure flags and the most frequent tool errors over a window.
3. Open 3 to 5 of the sessions with `session_get` with `sessionId`, and say in one sentence each what
   went wrong. This catches a query that matches the wrong sessions.

## 2. Propose categories

`judge discover` has a model write a short note on a seeded sample of the matches, 50 by default,
then group the notes into at most 8 categories. Each category has a definition, a count and up to
three example sessions. It stores nothing.

```sh
coding.sh judge discover failure --where 'tool.errors>0 since:30d' --dry-run
coding.sh judge discover failure --where 'tool.errors>0 since:30d' --max-usd 1 --json > categories.json
```

- `--dry-run` prints the number of sessions, how many are cached and the estimated cost, and calls
  no model. Show it to the user and agree on a `--max-usd` above the estimate.
- Without `--dry-run`, `--max-usd` is required. The run stops before a call that would pass it,
  says how many sessions it left out and exits 1.
- `--grain turn` notes turns instead of sessions. `--prompt` sets the question; the default asks
  what went wrong. `--sample` changes the sample size, at most 200.
- Without `--provider`, the first API key set picks the provider: ANTHROPIC_API_KEY,
  OPENAI_API_KEY, AI_GATEWAY_API_KEY, then GEMINI_API_KEY. A rerun on the same sample is cached.
- `--provider mock` costs nothing, but its categories only say how sessions ended. Use it to try
  the commands, not to report.

Show the user the categories with their examples. Rename, merge or drop categories with them
before labelling: edit the names and definitions in categories.json, or pass the names to
`--categories`. Discover always ends the list with other, for a session that fits none.

## 3. Label every session

```sh
coding.sh judge label failure --where 'tool.errors>0 since:30d' --categories-file categories.json --dry-run
coding.sh judge label failure --where 'tool.errors>0 since:30d' --categories-file categories.json --max-usd 2
```

- The same rules: `--dry-run` first, then a `--max-usd` the user agrees to. Use the same query as
  discover, and `--grain turn` if discover used it.
- Each answer is a categorical score named after the label, here failure, with source judge and
  the model's reason as its comment. An answer off the list is stored as abstained. A rerun
  replaces each label, and an unchanged session is cached.
- A turn label goes on the prompt event that opens the turn, and counts for the turn's session.
- It prints the count per category and the commands to run next.
- `--escalate-to <MODEL>` sends only the labels the first model is unsure of to a stronger model.

To label a handful of sessions yourself instead, read each with `session_get` with `sessionId`,
then store the labels with `score_add_batch` with `scores`: one `score_add` input per session,
with `target: session`, `targetId`, `name`, `value`, `dataType: categorical` and a `comment`.
These labels have source api.

## 4. Check the labels against your own

Before you report counts, ask the user to label a sample by hand, the same number from each
category, then compare. judge label prints these steps too:

```sh
coding.sh review create failure-check --where has:score.failure@judge --config failure --sample 30 --stratify failure
coding.sh review next failure-check
coding.sh judge agreement failure
```

- review create needs a categorical score config named failure; judge label prints the
  `score config` command when there is none.
- judge agreement exits 0 only when kappa is at least 0.6 on 20 or more sessions. Otherwise give
  the counts as unchecked, and offer the pairs it says are confused: merge them, or sharpen their
  definitions in categories.json and label again.

## 5. Count and cost each category

- `sessions_list` with `facets: ["score.failure@judge"]` and the same `where` returns `facets`
  with sessions per category: `[{"value": "timeout", "count": 21}, ...]`. A session with labels on
  several turns counts once in each of their categories.
- `usage` with `where: "score.failure@judge:timeout"` gives one category's tokens and cost.
- On the CLI, `coding.sh stats` gives sessions, failure rate, cost, tokens and tool error rate
  per category, with a cost trend. Sessions with no label go in (none):

```sh
coding.sh stats --measure cost --by score:failure@judge --since 30d
```

- Sessions and cost per category with `sql`:

```sql
WITH labelled AS (
  SELECT DISTINCT session_id, string_value AS category
  FROM scores
  WHERE name = 'failure' AND source = 'judge')
SELECT l.category, count(*) AS sessions,
  round(sum(json_extract(s.stats, '$.usage.costUsd')), 2) AS cost_usd
FROM labelled l
JOIN sessions s ON s.id = l.session_id
GROUP BY l.category
ORDER BY cost_usd DESC
```

## 6. Look inside a category

- `sessions_list` with `where: "score.failure@judge:timeout"` lists one category's sessions.
  In `where`, `score.failure:auth,timeout` matches either value, `-has:score.failure` the sessions
  not labelled yet, and `has:score.failure@api` the sessions you labelled yourself.
- `score_list` with `name` and `source: judge` gives each label with the model's reason in
  `comment`.
- Failed tool calls per category:

```sql
SELECT l.string_value AS category, c.tool, count(*) AS failed,
  count(DISTINCT c.session_id) AS sessions
FROM scores l
JOIN tool_calls c ON c.session_id = l.session_id AND c.ok = 0
WHERE l.name = 'failure' AND l.source = 'judge' AND l.target = 'session'
GROUP BY 1, 2
ORDER BY failed DESC
LIMIT 20
```

- Turn labels, with the prompt that started each turn. A turn label's target is event, and its
  target_id is the turn's prompt_event_id:

```sql
SELECT t.session_id, t.turn, t.prompt, l.string_value AS label, l.comment
FROM scores l
JOIN turns t ON t.prompt_event_id = l.target_id
WHERE l.name = 'failure' AND l.target = 'event'
ORDER BY t.started_at DESC
LIMIT 20
```

## Report

- Give each category with its sessions, share and cost, largest first, one example session each,
  and the command or query behind each number.
- Open two or three sessions per category with `session_get` to check the labels.
- Then offer the next step: the improve-agent-setup skill finds the AGENTS.md line for the top
  category, and build-agent-evals turns its sessions into eval cases (`dataset add --where`
  keeps their labels).
