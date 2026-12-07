// The derived relations every `coding.sh sql` query can read: tool_calls, llm_calls, turns,
// file_changes, tests and subagents. Each is a TEMP VIEW over `events` that the query child
// creates before it turns query_only on, so nothing is written to the index and no migration
// is needed. The views live in the connection's temp schema and go away with it.
//
// Turns are numbered by the person's prompts, as the stats count waits (wait-stats.ts
// promptBy "person"): a user.message on the session's own thread (not a subagent's prompt
// inside it), not marked as an agent's (`from: "agent"`), and not harness markup (isSyntheticPrompt,
// a task notice, an interrupt). Events before the first prompt belong to turn 1. Most captures
// store no turn id on tool, file and test events, so the number, not the stored turn_id, is the
// join key: (session_id, turn).
//
// A row's turn is a running count: the session's prompts up to its time, read in the same pass as
// the rows themselves, so the cost grows with the events read, not with turns times events. Every
// grouping is a window function partitioned by session_id, with one row kept per group, never a
// GROUP BY or a CTE: SQLite pushes a filter on session_id down through a window partitioned by it,
// so `WHERE session_id = ?` reads that session's events from events_session_ts. It does not push a
// filter under a GROUP BY. Window functions and json_extract need SQLite 3.25, older than the
// SQLite in the oldest Node the CLI supports.

/** One column of a derived relation, as `coding.sh sql --schema` and docs/reference/query.md list it. */
export interface RelationColumn {
  name: string;
  type: "TEXT" | "INTEGER" | "REAL";
  desc: string;
}

export interface DerivedRelation {
  name: string;
  /** What one row is. */
  grain: string;
  /** The columns that name a row. */
  keys: string[];
  /** How it joins the relations around it. */
  joins: string[];
  columns: RelationColumn[];
  /** The SELECT behind the view. */
  select: string;
}

/** Leading characters trimmed before a prompt is tested for harness markup (JS \s for ASCII). */
const WS = "' ' || char(9, 10, 11, 12, 13)";

/**
 * Prefixes of a user.message the person did not type (sessions.ts SYNTHETIC_PROMPT, COMMAND_PROMPT,
 * DELEGATED_NOTICE; claude-transcript.ts INTERRUPT_PROMPT), as GLOB patterns: `[[]` is a literal `[`.
 */
export const NOT_PERSON_GLOBS: readonly string[] = [
  "<task-notification>*",
  "<local-command-stdout>*",
  "<local-command-stderr>*",
  "<local-command-caveat>*",
  "<system-reminder>*",
  "<bash-input>*",
  "<bash-stdout>*",
  "<bash-stderr>*",
  "<user-prompt-submit-hook>*",
  "<command-name>*",
  "<command-message>*",
  "<command-args>*",
  "Delegated task node:*",
  "[[]Request interrupted by user*",
];

/** The session's own subagent id: set in a subagent's session, NULL in a top-level one. */
const OWN = "(SELECT json_extract(s.parent, '$.subagentId') FROM sessions s WHERE s.id = e.session_id)";

/**
 * True when event `e` is a person's prompt: a user.message on the session's own thread (not a
 * subagent's prompt inside it), not marked as an agent's, and not harness markup.
 */
const IS_PROMPT = `(e.kind = 'user.message'
  AND e.subagent_id IS ${OWN}
  AND json_extract(e.payload, '$.from') IS NOT 'agent'
  AND NOT EXISTS (SELECT 1 FROM (SELECT ltrim(coalesce(json_extract(e.payload, '$.text'), ''), ${WS}) AS t)
    WHERE ${NOT_PERSON_GLOBS.map((g) => `t GLOB '${g}'`).join(" OR ")}))`;

/**
 * The turn of a row: how many of the person's prompts the session has up to its time, at least 1.
 * `prompt` is 1 on a prompt's row. The default frame takes in the rows with the same time, so a
 * prompt opens its turn even when another event shares its millisecond.
 */
const turnOf = (prompt: string, session = "e.session_id", ts = "e.ts"): string =>
  `max(1, sum(${prompt}) OVER (PARTITION BY ${session} ORDER BY ${ts}))`;

/**
 * The turn of event `e`. A view that needs it reads its own kinds and user.message, numbers the
 * turns, then drops the prompts.
 */
const E_TURN = turnOf(IS_PROMPT);

/** A time in whole milliseconds: a start or end worked out from a duration (events.duration_ms is REAL) can have a fraction. */
const wholeMs = (x: string): string => `CAST(round(${x}) AS INTEGER)`;

/** A tool use id; an empty one is no id, as in the session stats. */
const USE_ID = "nullif(json_extract(e.payload, '$.toolUseId'), '')";

/** Leaves out a wrapper (a Codex code-mode cell), as the session stats do: the calls it runs are the ones counted. */
const NOT_WRAPPER = `(instr(e.payload, '"wrapper"') = 0 OR json_extract(e.payload, '$.wrapper') IS NOT 1)`;

/** Folds a call's start and end rows into one, by window functions over `p`. */
function pairColumns(): string {
  const start = (x: string): string => `CASE WHEN kind = 'tool.start' THEN ${x} END`;
  const end = (x: string): string => `CASE WHEN kind = 'tool.end' THEN ${x} END`;
  return [
    `max(tool) OVER p AS call_tool`,
    `max(mcp) OVER p AS call_mcp`,
    `min(${start("ts")}) OVER p AS s_ts`,
    `max(${end("ts")}) OVER p AS e_ts`,
    `max(${end("duration_ms")}) OVER p AS dur`,
    `min(${end("ok")}) OVER p AS call_ok`,
    `max(${end("error")}) OVER p AS call_error`,
    `max(subagent_id) OVER p AS call_subagent`,
    `max(${start("parent_id")}) OVER p AS call_parent`,
    `min(${start("id")}) OVER p AS s_id`,
    `min(${end("id")}) OVER p AS e_id`,
  ].join(",\n    ");
}

/** A session's tool.start and tool.end rows, with or without a tool use id. */
const toolRows = (withId: boolean): string => `SELECT e.id, e.session_id, e.ts, e.kind, e.tool, e.mcp, e.ok, e.error, e.duration_ms,
    e.subagent_id, e.parent_id, ${USE_ID} AS use_id
  FROM events e
  WHERE e.kind IN ('tool.start', 'tool.end') AND ${NOT_WRAPPER} AND ${USE_ID} IS ${withId ? "NOT " : ""}NULL`;

/** One row per call: the first row of each partition of `p`. */
const paired = (rows: string, partition: string): string => `SELECT session_id, 'call' AS kind, 0 AS prompt, use_id,
    call_tool, call_mcp, s_ts, e_ts, dur, call_ok, call_error, call_subagent, call_parent, s_id, e_id
  FROM (SELECT session_id, use_id, ${pairColumns()}, row_number() OVER p AS row
    FROM (${rows})
    WINDOW p AS (PARTITION BY ${partition}))
  WHERE row = 1`;

// A call's rows are paired first: on its tool use id, or for calls with none (Devin, Gemini CLI) on
// the tool and n, so the n-th start of a tool in a session pairs with its n-th end. Then each call
// takes the turn at its start (its end when it has no start), counted with the session's prompts.
// Window functions, not GROUP BY, keep a filter on session_id reaching the events index: SQLite
// pushes it into a subquery partitioned by session_id, not under a GROUP BY.
const TOOL_CALLS = `SELECT session_id, turn, use_id, call_tool, call_mcp, coalesce(s_ts, ${wholeMs("e_ts - dur")}), e_ts,
  coalesce(dur, e_ts - s_ts), call_ok, call_error, call_subagent, call_parent, s_id, e_id
FROM (SELECT *, ${turnOf("prompt", "session_id", "coalesce(s_ts, e_ts)")} AS turn
  FROM (${paired(toolRows(true), "session_id, use_id")}
    UNION ALL
    ${paired(`SELECT *, row_number() OVER (PARTITION BY session_id, tool, kind ORDER BY ts, id) AS n FROM (${toolRows(false)})`, "session_id, tool, n")}
    UNION ALL
    SELECT e.session_id, e.kind, ${IS_PROMPT}, NULL, NULL, NULL, e.ts, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM events e
    WHERE e.kind = 'user.message'))
WHERE kind = 'call'`;

/** A response id; an empty one is no id. */
const RESPONSE_ID = "nullif(json_extract(e.payload, '$.responseId'), '')";

/** Capture paths that replay a recorded history (sessions.ts BACKFILL_SOURCES). */
const HISTORY_SOURCES = "'transcript', 'backfill', 'store'";

/** A call with a token count or a cost above 0 (sessions.ts carriesUsage). */
const CARRIES_USAGE = "(input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR cost_usd > 0)";

// A call is counted once, as the session's usage counts it (sessions.ts foldSession, sansProxy and
// sansOtel). The proxy's copy is left out when the session has a model call from another capture
// path (a gateway's record is not one). The copy an agent's OTLP logs carry (otel-log) is left out
// when the session has a call from a recorded history (a transcript, backfill or store). Then a
// replay is left out, and of the calls that share a response id, the first that carries usage is
// kept (the first, when none does). A call with no response id is a partition of its own. The
// paths a session has are window aggregates over session_id, so a filter on it still reaches the
// events index.
const LLM_CALLS = `SELECT session_id, turn, id, ts, model, provider, duration_ms, ttft_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, ok, error, subagent_id, source
FROM (SELECT *, row_number() OVER (PARTITION BY session_id, response ORDER BY ${CARRIES_USAGE} IS NOT 1, ts, id) AS copy
  FROM (SELECT *,
      max(kind = 'llm.call' AND source IS NOT 'proxy' AND source IS NOT 'gateway') OVER s AS other_calls,
      max(kind = 'llm.call' AND source IN (${HISTORY_SOURCES})) OVER s AS history_calls
    FROM (SELECT e.id, e.session_id, e.ts, e.kind, e.model, e.duration_ms, e.ok, e.error, e.subagent_id, e.source,
        json_extract(e.payload, '$.provider') AS provider,
        json_extract(e.payload, '$.ttftMs') AS ttft_ms,
        json_extract(e.usage, '$.inputTokens') AS input_tokens,
        json_extract(e.usage, '$.outputTokens') AS output_tokens,
        json_extract(e.usage, '$.cacheReadTokens') AS cache_read_tokens,
        json_extract(e.usage, '$.cacheWriteTokens') AS cache_write_tokens,
        json_extract(e.usage, '$.costUsd') AS cost_usd,
        e.kind = 'llm.call' AND instr(e.payload, '"replay"') > 0 AND json_extract(e.payload, '$.replay') IS 1 AS replay,
        coalesce(${RESPONSE_ID}, e.id) AS response, ${E_TURN} AS turn
      FROM events e
      WHERE e.kind IN ('user.message', 'llm.call'))
    WINDOW s AS (PARTITION BY session_id))
  WHERE kind = 'llm.call' AND NOT replay AND NOT (source IS 'proxy' AND other_calls IS 1)
    AND NOT (source IS 'otel-log' AND history_calls IS 1))
WHERE copy = 1`;

/** Kinds stamped at the end of what they describe (sessions.ts END_KINDS): their ts is the end. */
const END_KINDS = "'turn.end', 'tool.end', 'subagent.end'";

// The turn's span, turn id and prompt come from its events; the counts and tokens from the rows of
// llm_calls and tool_calls, so they agree with those views. The sums are window aggregates over
// (session_id, turn) with one row kept per turn, not a GROUP BY, so a filter on session_id reaches
// each source. The turn id is the first one by time on the session's own thread: `w` orders the
// rows that have one first, by time, and its frame is the whole turn, so the sums stay whole.
const TURNS = `SELECT t.session_id, t.turn, t.turn_id, t.started_at, ${wholeMs("t.ended_at")},
  (SELECT substr(trim(json_extract(p.payload, '$.text'), ${WS}), 1, 100) FROM events p WHERE p.id = t.prompt_id),
  t.prompt_id, t.llm_calls, t.tool_calls, t.tool_errors,
  t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_write_tokens, t.cost_usd
FROM (SELECT session_id, turn, first_value(turn_id) OVER w AS turn_id, min(started_at) OVER w AS started_at, max(ended_at) OVER w AS ended_at,
    max(prompt_id) OVER w AS prompt_id, count(llm) OVER w AS llm_calls, count(tool) OVER w AS tool_calls,
    count(CASE WHEN tool_ok = 0 THEN 1 END) OVER w AS tool_errors,
    sum(input_tokens) OVER w AS input_tokens, sum(output_tokens) OVER w AS output_tokens,
    sum(cache_read_tokens) OVER w AS cache_read_tokens, sum(cache_write_tokens) OVER w AS cache_write_tokens,
    sum(cost_usd) OVER w AS cost_usd, row_number() OVER w AS row
  FROM (
    SELECT session_id, turn, prompt_id, turn_id, started_at, ended_at, NULL AS llm, NULL AS tool, NULL AS tool_ok,
      NULL AS input_tokens, NULL AS output_tokens, NULL AS cache_read_tokens, NULL AS cache_write_tokens, NULL AS cost_usd
    FROM (SELECT session_id, ${turnOf("prompt", "session_id", "started_at")} AS turn, CASE WHEN prompt THEN id END AS prompt_id,
        turn_id, started_at, ended_at
      FROM (SELECT e.id, e.session_id, e.ts AS started_at, ${IS_PROMPT} AS prompt,
          CASE WHEN e.kind IN (${END_KINDS}) THEN e.ts ELSE e.ts + coalesce(e.duration_ms, 0) END AS ended_at,
          CASE WHEN e.turn_id IS NOT NULL AND e.subagent_id IS ${OWN} THEN e.turn_id END AS turn_id
        FROM events e
        WHERE e.kind NOT IN ('session.start', 'session.end')))
    UNION ALL
    SELECT session_id, turn, NULL, NULL, NULL, NULL, 1, NULL, NULL,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd
    FROM llm_calls
    UNION ALL
    SELECT session_id, turn, NULL, NULL, NULL, NULL, NULL, 1, ok, NULL, NULL, NULL, NULL, NULL
    FROM tool_calls
  )
  WINDOW w AS (PARTITION BY session_id, turn ORDER BY turn_id IS NULL, started_at, turn_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)) t
WHERE t.row = 1`;

const FILE_CHANGES = `SELECT session_id, turn, id, ts, path, op, additions, deletions, tool, use_id, subagent_id
FROM (SELECT e.id, e.session_id, e.ts, e.kind, e.tool, e.subagent_id,
    json_extract(e.payload, '$.path') AS path, json_extract(e.payload, '$.op') AS op,
    json_extract(e.payload, '$.additions') AS additions, json_extract(e.payload, '$.deletions') AS deletions,
    ${USE_ID} AS use_id, ${E_TURN} AS turn
  FROM events e
  WHERE e.kind IN ('file.change', 'user.message'))
WHERE kind = 'file.change'`;

const TESTS = `SELECT session_id, turn, id, ts, runner, passed, failed, skipped, use_id, subagent_id
FROM (SELECT e.id, e.session_id, e.ts, e.kind, e.subagent_id,
    json_extract(e.payload, '$.runner') AS runner, json_extract(e.payload, '$.passed') AS passed,
    json_extract(e.payload, '$.failed') AS failed, json_extract(e.payload, '$.skipped') AS skipped,
    ${USE_ID} AS use_id, ${E_TURN} AS turn
  FROM events e
  WHERE e.kind IN ('test.result', 'user.message'))
WHERE kind = 'test.result'`;

// A subagent's start and end share a partition of `p` on the subagent id; one row per partition is
// kept. The child's session: childSessionId on either event, else the session that names this one
// and this subagent id as its parent.
const SUBAGENTS = `SELECT session_id, coalesce(s_turn, any_turn), sid, type, description, use_id,
  coalesce(child, (SELECT c.id FROM sessions c
    WHERE c.parent_session_id = x.session_id AND json_extract(c.parent, '$.subagentId') = x.sid ORDER BY c.started_at LIMIT 1)),
  coalesce(s_ts, ${wholeMs("e_ts - dur")}), e_ts, coalesce(dur, e_ts - s_ts), ok, status, s_id, e_id
FROM (SELECT session_id, sid,
    min(CASE WHEN kind = 'subagent.start' THEN turn END) OVER p AS s_turn, min(turn) OVER p AS any_turn,
    max(type) OVER p AS type, max(description) OVER p AS description, max(use_id) OVER p AS use_id, max(child) OVER p AS child,
    min(CASE WHEN kind = 'subagent.start' THEN ts END) OVER p AS s_ts,
    max(CASE WHEN kind = 'subagent.end' THEN ts END) OVER p AS e_ts,
    max(CASE WHEN kind = 'subagent.end' THEN duration_ms END) OVER p AS dur,
    min(CASE WHEN kind = 'subagent.end' THEN ok END) OVER p AS ok,
    max(CASE WHEN kind = 'subagent.end' THEN status END) OVER p AS status,
    min(CASE WHEN kind = 'subagent.start' THEN id END) OVER p AS s_id,
    min(CASE WHEN kind = 'subagent.end' THEN id END) OVER p AS e_id,
    row_number() OVER p AS row
  FROM (SELECT e.id, e.session_id, e.ts, e.kind, e.ok, e.duration_ms,
      json_extract(e.payload, '$.subagentId') AS sid,
      json_extract(e.payload, '$.type') AS type,
      json_extract(e.payload, '$.description') AS description,
      ${USE_ID} AS use_id,
      json_extract(e.payload, '$.childSessionId') AS child,
      json_extract(e.payload, '$.status') AS status,
      ${E_TURN} AS turn
    FROM events e
    WHERE e.kind IN ('subagent.start', 'subagent.end', 'user.message'))
  WHERE kind <> 'user.message' AND sid IS NOT NULL
  WINDOW p AS (PARTITION BY session_id, sid)) x
WHERE row = 1`;

const SESSION_ID: RelationColumn = { name: "session_id", type: "TEXT", desc: "The session (sessions.id)" };
const TURN: RelationColumn = { name: "turn", type: "INTEGER", desc: "Turn number in the session, from 1 (turns.turn)" };
const SUBAGENT_ID: RelationColumn = {
  name: "subagent_id",
  type: "TEXT",
  desc: "Subagent that made it (events.subagent_id); NULL for the main agent's events in a top-level session",
};

/** The derived relations, in the order `--schema` and the docs list them. */
export const DERIVED: readonly DerivedRelation[] = [
  {
    name: "turns",
    grain: "One row per turn: a person's prompt and everything until the next one",
    keys: ["session_id", "turn"],
    joins: ["sessions on turns.session_id = sessions.id", "llm_calls, tool_calls, file_changes, tests, subagents on (session_id, turn)"],
    columns: [
      SESSION_ID,
      { name: "turn", type: "INTEGER", desc: "Turn number, from 1. Events before the first prompt belong to turn 1" },
      { name: "turn_id", type: "TEXT", desc: "The first turn id by time on the turn's own-thread events, when the capture stores one" },
      { name: "started_at", type: "INTEGER", desc: "Time of the turn's first event" },
      { name: "ended_at", type: "INTEGER", desc: "When the turn's last event ended" },
      { name: "prompt", type: "TEXT", desc: "First 100 characters of the prompt; NULL for a turn 1 with no prompt or a prompt captured without its text" },
      { name: "prompt_event_id", type: "TEXT", desc: "The prompt's user.message event (events.id); NULL for a turn 1 with no prompt" },
      { name: "llm_calls", type: "INTEGER", desc: "Model calls in the turn (rows of llm_calls)" },
      { name: "tool_calls", type: "INTEGER", desc: "Tool calls in the turn (rows of tool_calls)" },
      { name: "tool_errors", type: "INTEGER", desc: "Tool calls that ended with ok = 0" },
      { name: "input_tokens", type: "INTEGER", desc: "Sum of llm_calls.input_tokens; NULL when no call recorded any" },
      { name: "output_tokens", type: "INTEGER", desc: "Sum of llm_calls.output_tokens" },
      { name: "cache_read_tokens", type: "INTEGER", desc: "Sum of llm_calls.cache_read_tokens" },
      { name: "cache_write_tokens", type: "INTEGER", desc: "Sum of llm_calls.cache_write_tokens" },
      { name: "cost_usd", type: "REAL", desc: "Sum of llm_calls.cost_usd" },
    ],
    select: TURNS,
  },
  {
    name: "llm_calls",
    grain: "One row per model call (an llm.call event; a replay, a repeated response id or a second capture path's copy is left out)",
    keys: ["event_id"],
    joins: ["turns on (session_id, turn)", "events on llm_calls.event_id = events.id"],
    columns: [
      SESSION_ID,
      TURN,
      { name: "event_id", type: "TEXT", desc: "The llm.call event (events.id)" },
      { name: "ts", type: "INTEGER", desc: "Time of the call" },
      { name: "model", type: "TEXT", desc: "Model" },
      { name: "provider", type: "TEXT", desc: "Provider, when the capture names it" },
      { name: "duration_ms", type: "REAL", desc: "How long the call took, in milliseconds" },
      { name: "ttft_ms", type: "REAL", desc: "Time to the first token in milliseconds, when recorded" },
      { name: "input_tokens", type: "INTEGER", desc: "Input tokens" },
      { name: "output_tokens", type: "INTEGER", desc: "Output tokens" },
      { name: "cache_read_tokens", type: "INTEGER", desc: "Tokens read from the prompt cache" },
      { name: "cache_write_tokens", type: "INTEGER", desc: "Tokens written to the prompt cache" },
      { name: "cost_usd", type: "REAL", desc: "Cost in US dollars, when stored" },
      { name: "ok", type: "INTEGER", desc: "1 or 0 when the capture says whether the call succeeded" },
      { name: "error", type: "TEXT", desc: "Error text of a failed call" },
      SUBAGENT_ID,
      { name: "source", type: "TEXT", desc: "Capture path that produced the event, such as hook, transcript or otel-span" },
    ],
    select: LLM_CALLS,
  },
  {
    name: "tool_calls",
    grain: "One row per tool call: its tool.start and tool.end paired on the tool use id (calls with no id: the n-th start of a tool with its n-th end)",
    keys: ["session_id", "tool_use_id"],
    joins: ["turns on (session_id, turn)", "file_changes, tests, subagents on (session_id, tool_use_id)", "events on start_event_id or end_event_id"],
    columns: [
      SESSION_ID,
      { name: "turn", type: "INTEGER", desc: "Turn of the start (of the end, for a call seen only by its end)" },
      { name: "tool_use_id", type: "TEXT", desc: "Tool use id the agent gave the call; NULL where the capture has none" },
      { name: "tool", type: "TEXT", desc: "Tool name" },
      { name: "mcp", type: "TEXT", desc: "MCP server, for a call to an MCP tool" },
      { name: "started_at", type: "INTEGER", desc: "Time of the start" },
      { name: "ended_at", type: "INTEGER", desc: "Time of the end; NULL when the call has no end" },
      { name: "duration_ms", type: "REAL", desc: "Duration the end records, else ended_at - started_at" },
      { name: "ok", type: "INTEGER", desc: "1 or 0 from the end; NULL when the call has no end (still running, or the capture stopped)" },
      { name: "error", type: "TEXT", desc: "Error text from the end, for a failed call" },
      SUBAGENT_ID,
      { name: "parent_id", type: "TEXT", desc: "Event that ran this call, such as a Codex code-mode cell's tool.start" },
      { name: "start_event_id", type: "TEXT", desc: "The tool.start event; NULL when only the end was captured" },
      { name: "end_event_id", type: "TEXT", desc: "The tool.end event; NULL when the call has no end" },
    ],
    select: TOOL_CALLS,
  },
  {
    name: "file_changes",
    grain: "One row per file.change event: one file one edit touched",
    keys: ["event_id"],
    joins: ["turns on (session_id, turn)", "tool_calls on (session_id, tool_use_id)"],
    columns: [
      SESSION_ID,
      TURN,
      { name: "event_id", type: "TEXT", desc: "The file.change event (events.id)" },
      { name: "ts", type: "INTEGER", desc: "Time of the change" },
      { name: "path", type: "TEXT", desc: "File path as the agent gave it" },
      { name: "op", type: "TEXT", desc: "add, modify or delete" },
      { name: "additions", type: "INTEGER", desc: "Lines added, when known" },
      { name: "deletions", type: "INTEGER", desc: "Lines removed, when known" },
      { name: "tool", type: "TEXT", desc: "Tool that made the change" },
      { name: "tool_use_id", type: "TEXT", desc: "The tool call that made it (tool_calls.tool_use_id)" },
      SUBAGENT_ID,
    ],
    select: FILE_CHANGES,
  },
  {
    name: "tests",
    grain: "One row per test.result event: one test run a tool call made",
    keys: ["event_id"],
    joins: ["turns on (session_id, turn)", "tool_calls on (session_id, tool_use_id)"],
    columns: [
      SESSION_ID,
      TURN,
      { name: "event_id", type: "TEXT", desc: "The test.result event (events.id)" },
      { name: "ts", type: "INTEGER", desc: "Time of the result" },
      { name: "runner", type: "TEXT", desc: "Test runner, such as vitest or pytest, when known" },
      { name: "passed", type: "INTEGER", desc: "Tests passed" },
      { name: "failed", type: "INTEGER", desc: "Tests failed" },
      { name: "skipped", type: "INTEGER", desc: "Tests skipped, when the runner reports it" },
      { name: "tool_use_id", type: "TEXT", desc: "The tool call that ran the tests (tool_calls.tool_use_id)" },
      SUBAGENT_ID,
    ],
    select: TESTS,
  },
  {
    name: "subagents",
    grain: "One row per subagent a session launched: its subagent.start and subagent.end paired on the subagent id",
    keys: ["session_id", "subagent_id"],
    joins: ["turns on (session_id, turn)", "sessions on subagents.child_session_id = sessions.id", "tool_calls on (session_id, tool_use_id)"],
    columns: [
      SESSION_ID,
      TURN,
      { name: "subagent_id", type: "TEXT", desc: "Subagent id" },
      { name: "type", type: "TEXT", desc: "Subagent type, such as Explore" },
      { name: "description", type: "TEXT", desc: "What the parent asked it to do, in short" },
      { name: "tool_use_id", type: "TEXT", desc: "The tool call that launched it (tool_calls.tool_use_id)" },
      { name: "child_session_id", type: "TEXT", desc: "The subagent's own session, when it has one (sessions.id)" },
      { name: "started_at", type: "INTEGER", desc: "Time of the start" },
      { name: "ended_at", type: "INTEGER", desc: "Time of the end; NULL when it has no end" },
      { name: "duration_ms", type: "REAL", desc: "Duration the end records, else ended_at - started_at" },
      { name: "ok", type: "INTEGER", desc: "1 or 0 from the end; NULL when it has no end" },
      { name: "status", type: "TEXT", desc: "Status the end reports, such as completed" },
      { name: "start_event_id", type: "TEXT", desc: "The subagent.start event" },
      { name: "end_event_id", type: "TEXT", desc: "The subagent.end event" },
    ],
    select: SUBAGENTS,
  },
];

/** The statements that create the derived views, in dependency order (turns reads llm_calls and tool_calls). */
export function viewStatements(): { name: string; sql: string }[] {
  const order = ["llm_calls", "tool_calls", "turns", "file_changes", "tests", "subagents"];
  return order.map((name) => {
    const r = DERIVED.find((d) => d.name === name)!;
    return { name, sql: `CREATE TEMP VIEW ${r.name}(${r.columns.map((c) => c.name).join(", ")}) AS ${r.select}` };
  });
}

/** The grain and key of each table and view the index keeps, for `--schema`. */
export const BASE_RELATIONS: Readonly<Record<string, { grain: string; keys: string[] }>> = {
  sessions: { grain: "One row per session; a subagent with its own transcript is its own session", keys: ["id"] },
  events: { grain: "One row per captured event", keys: ["id"] },
  scores: { grain: "One row per score on a session, event, dataset case or eval run", keys: ["id"] },
  score_configs: { grain: "One row per score config", keys: ["id"] },
  labels: { grain: "One row per pass, fail or skip label: a view over scores", keys: ["id"] },
  runs: { grain: "One row per eval run", keys: ["id"] },
  tasks: { grain: "One row per eval task", keys: ["id"] },
  bundles: { grain: "One row per harness bundle", keys: ["id"] },
  experiments: { grain: "One row per experiment", keys: ["id"] },
  datasets: { grain: "One row per dataset version", keys: ["id", "version"] },
  dataset_latest: { grain: "One row per dataset: its newest version", keys: ["id"] },
  judges: { grain: "One row per judge", keys: ["id"] },
  review_queues: { grain: "One row per review queue", keys: ["name"] },
  review_items: { grain: "One row per item in a review queue", keys: ["queue", "item_id"] },
  views: { grain: "One row per saved view (a --where query kept under a name)", keys: ["name"] },
  session_facets: { grain: "One row per distinct kind, tool or mcp value in a session", keys: ["key", "value", "session_id"] },
  cwds: { grain: "One row per working directory events point at (events.cwd_id)", keys: ["id"] },
  events_fts: { grain: "The full-text index behind coding.sh search (rowid = events.rowid)", keys: ["rowid"] },
  kv: { grain: "One row per bookkeeping key", keys: ["key"] },
  cursors: { grain: "One row per capture source: how far ingest has read it", keys: ["source"] },
  migrations: { grain: "One row per applied index migration", keys: ["version"] },
};

/** Lists every table and view of the index with its columns; FTS shadow tables and SQLite's own are left out. */
export const SCHEMA_SQL = `SELECT m.name AS relation, m.type AS type, p.name AS column, p.type AS column_type
FROM sqlite_schema m, pragma_table_info(m.name) p
WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite%' AND m.name NOT GLOB 'events_fts_*'
ORDER BY m.name, p.cid`;
