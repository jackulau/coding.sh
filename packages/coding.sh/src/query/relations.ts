// The derived relations every `coding.sh sql` query can read: session_state, turns, steps,
// llm_calls, tool_calls, file_changes, tests, subagents and exp_runs. Each is a TEMP VIEW over
// `events` (session_state reads `sessions` too; exp_runs reads `experiments` and `datasets`
// instead) that the query child creates before it turns query_only on. The views live in the
// connection's temp schema and go away with it. The child may also keep
// the rows of llm_calls, tool_calls, steps and turns in derived_* tables of the index, which the
// schema listing leaves out (derived-cache.ts); the views return the same rows either way.
//
// Turns are numbered by the person's prompts, as core/turn-stats.ts counts them (wait-stats.ts
// promptBy "person"): a user.message on the session's own thread (not a subagent's prompt
// inside it), not marked as an agent's (`from: "agent"`), and not harness markup (isSyntheticPrompt,
// a task notice, an interrupt). A copy of a prompt from the agent's OTLP export opens a turn only
// while the session has no prompt from its own capture (PROMPT). Events before the first prompt
// belong to turn 1. Most captures store no turn id on tool, file and test events, so the number,
// not the stored turn_id, is the join key: (session_id, turn).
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
 * NOT_PERSON_GLOBS less an agent's notices and the person's interrupt: harness markup, a prompt no
 * one sent (wait-stats.ts promptBy undefined).
 */
const MARKUP_GLOBS = NOT_PERSON_GLOBS.filter((g) => !["<task-notification>*", "Delegated task node:*", "[[]Request interrupted by user*"].includes(g));

/** True when the text of event `e`, with leading whitespace trimmed, matches one of `globs`. */
const textMatches = (globs: readonly string[]): string =>
  `EXISTS (SELECT 1 FROM (SELECT ltrim(coalesce(json_extract(e.payload, '$.text'), ''), ${WS}) AS t)
    WHERE ${globs.map((g) => `t GLOB '${g}'`).join(" OR ")})`;

/** A user.message on the session's own thread, not a subagent's prompt inside it. */
const MAIN_MESSAGE = `e.kind = 'user.message' AND e.subagent_id IS ${OWN}`;

/** From the agent's OTLP export (turn-stats.ts exported): a prompt there copies one its own capture records, under another id. */
const EXPORTED = "(e.source IS 'otel-log' OR e.source IS 'otel-span')";

/**
 * What event `e` is as a prompt, as columns PROMPT reads, each 0 or 1:
 * - by_person: a person's prompt on the session's own thread: not an agent's (`from: "agent"`, a
 *   task notice, a delegated result), not an interrupt and not harness markup.
 * - exported: such a prompt from the agent's OTLP export.
 * - own_prompt: a prompt on the session's own thread from its own capture, not from the OTLP
 *   export: the person's, an agent's or an interrupt, not harness markup.
 */
const PROMPT_FACTS = `CASE WHEN ${MAIN_MESSAGE}
    THEN json_extract(e.payload, '$.from') IS NOT 'agent' AND NOT ${textMatches(NOT_PERSON_GLOBS)} ELSE 0 END AS by_person,
  CASE WHEN ${MAIN_MESSAGE} THEN ${EXPORTED} ELSE 0 END AS exported,
  CASE WHEN ${MAIN_MESSAGE} AND NOT ${EXPORTED}
    THEN json_extract(e.payload, '$.from') IS 'agent' OR NOT ${textMatches(MARKUP_GLOBS)} ELSE 0 END AS own_prompt`;

/** How long after a prompt's OTLP copy the same prompt from the session's own capture may come (turn-stats.ts COPY_SLACK_MS). */
const COPY_SLACK_MS = 5000;

/**
 * 1 on a row whose prompt opens a turn, as core/turn-stats.ts opens one; reads PROMPT_FACTS, `ts`
 * and `id`:
 * - A person's prompt from the session's own capture opens a turn.
 * - A copy from the OTLP export opens one while the session has no own prompt yet: one from then on
 *   opens none, and a session with only copies keeps them all.
 * - When the session's first own person's prompt comes within COPY_SLACK_MS after the last copy
 *   before its first own prompt, it takes that copy's turn: the copy opens none.
 * Every window is partitioned by session_id. Rows in one millisecond are taken in id order.
 */
const PROMPT = ((): string => {
  const s = "PARTITION BY session_id";
  const firstOwn = `min(CASE WHEN own_prompt THEN ts END) OVER (${s})`;
  const firstPerson = `min(CASE WHEN by_person AND NOT exported THEN ts END) OVER (${s})`;
  const nextCopy = `min(CASE WHEN by_person AND exported THEN ts END) OVER (${s} ORDER BY ts, id ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)`;
  return `CASE WHEN NOT by_person THEN 0 WHEN NOT exported THEN 1 WHEN ${firstOwn} <= ts THEN 0
    WHEN ${firstPerson} - ts <= ${COPY_SLACK_MS} AND coalesce(${nextCopy} >= ${firstOwn}, 1) THEN 0 ELSE 1 END`;
})();

/**
 * The turn of a row: how many of the person's prompts the session has up to its time, at least 1.
 * `prompt` is 1 on a row that opens a turn. The default frame takes in the rows with the same time,
 * so a prompt opens its turn even when another event shares its millisecond.
 */
const turnOf = (ts = "ts"): string => `max(1, sum(prompt) OVER (PARTITION BY session_id ORDER BY ${ts}))`;

/**
 * The rows of `rows` with `prompt` and `turn` added. `rows` reads events e with id, session_id, ts and
 * PROMPT_FACTS; a view that needs the turn reads its own kinds and user.message, then drops the prompts.
 * A window function cannot nest in another, so the prompt and the turn take a level each. `more`
 * adds columns to the prompt's level: window functions partitioned by session_id there share its sort.
 */
const withTurn = (rows: string, more = ""): string => `SELECT *, ${turnOf()} AS turn FROM (SELECT *, ${PROMPT} AS prompt${more} FROM (${rows}))`;

/** A time in whole milliseconds: a start or end worked out from a duration (events.duration_ms is REAL) can have a fraction. */
const wholeMs = (x: string): string => `CAST(round(${x}) AS INTEGER)`;

/** A tool use id; an empty one is no id, as in the session stats. */
const USE_ID = "nullif(json_extract(e.payload, '$.toolUseId'), '')";

/** Leaves out a wrapper (a Codex code-mode cell), as the session stats do: the calls it runs are the ones counted. */
const NOT_WRAPPER = `(instr(e.payload, '"wrapper"') = 0 OR json_extract(e.payload, '$.wrapper') IS NOT 1)`;

/** Folds a call's start and end rows into one, by window functions over `p`. A prompt's row is a start. */
function pairColumns(): string {
  const start = (x: string): string => `CASE WHEN kind <> 'tool.end' THEN ${x} END`;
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

// One read of the session's tool.start, tool.end and user.message rows. A call's rows are paired: on
// its tool use id, or for calls with none (Devin, Gemini CLI) on the tool and n, so the n-th start of
// a tool in a session pairs with its n-th end. A prompt is a partition of its own. Then each call
// takes the turn at its start (its end when it has no start), counted with the session's prompts.
// Window functions, not GROUP BY, keep a filter on session_id reaching the events index: SQLite
// pushes it into a subquery partitioned by session_id, not under a GROUP BY, and only when every
// window of that subquery has the same PARTITION BY, so n and the prompt flag are computed a level
// apart. One read of the three kinds, not a read per kind, lets that filter pick events_session_ts
// over events_kind_ts. `at` is the time the turn and the step are taken at: the start, else the end.
const PAIRED = `use_id AS tool_use_id, call_tool AS tool, call_mcp AS mcp,
  coalesce(s_ts, ${wholeMs("e_ts - dur")}) AS started_at, e_ts AS ended_at, coalesce(dur, e_ts - s_ts) AS duration_ms,
  call_ok AS ok, call_error AS error, call_subagent AS subagent_id, call_parent AS parent_id, s_id AS start_event_id, e_id AS end_event_id,
  coalesce(s_ts, e_ts) AS at`;
const TOOL_ROWS = `SELECT session_id, turn, ${PAIRED}
FROM (SELECT *, ${turnOf("coalesce(s_ts, e_ts)")} AS turn
  FROM (SELECT session_id, use_id, max(prompt) OVER p AS prompt, max(kind = 'user.message') OVER p AS message,
      ${pairColumns()}, row_number() OVER p AS row
    FROM (SELECT *, row_number() OVER (PARTITION BY session_id, tool, kind, use_id IS NULL ORDER BY ts, id) AS n
      FROM (SELECT *, ${PROMPT} AS prompt
        FROM (SELECT e.id, e.session_id, e.ts, e.kind, e.tool, e.mcp, e.ok, e.error, e.duration_ms, e.subagent_id, e.parent_id,
            CASE WHEN e.kind <> 'user.message' THEN ${USE_ID} END AS use_id, ${PROMPT_FACTS}
          FROM events e
          WHERE e.kind IN ('tool.start', 'tool.end', 'user.message') AND (e.kind = 'user.message' OR ${NOT_WRAPPER}))))
    WINDOW p AS (PARTITION BY session_id, use_id, CASE WHEN use_id IS NULL THEN tool END, CASE WHEN use_id IS NULL THEN n END,
      CASE WHEN kind = 'user.message' THEN id END))
  WHERE row = 1)
WHERE NOT message`;

// The tool calls the steps read: TOOL_ROWS' pairing over tool.start and tool.end alone, with no turn.
// A prompt is a partition of its own there, so leaving the prompts out changes no call; the steps
// count the prompts beside the calls instead.
const TOOL_PAIRS = `SELECT session_id, ${PAIRED}
FROM (SELECT session_id, use_id, ${pairColumns()}, row_number() OVER p AS row
  FROM (SELECT *, row_number() OVER (PARTITION BY session_id, tool, kind, use_id IS NULL ORDER BY ts, id) AS n
    FROM (SELECT e.id, e.session_id, e.ts, e.kind, e.tool, e.mcp, e.ok, e.error, e.duration_ms, e.subagent_id, e.parent_id, ${USE_ID} AS use_id
      FROM events e
      WHERE e.kind IN ('tool.start', 'tool.end') AND ${NOT_WRAPPER}))
  WINDOW p AS (PARTITION BY session_id, use_id, CASE WHEN use_id IS NULL THEN tool END, CASE WHEN use_id IS NULL THEN n END))
WHERE row = 1`;

/** A response id; an empty one is no id. */
const RESPONSE_ID = "nullif(json_extract(e.payload, '$.responseId'), '')";

/** Capture paths that replay a recorded history (sessions.ts BACKFILL_SOURCES). */
const HISTORY_SOURCES = "'transcript', 'backfill', 'store'";

/** A call with a token count or a cost above 0 (sessions.ts carriesUsage). */
const CARRIES_USAGE = "(input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR cost_usd > 0)";

// A call is counted once, as the session's usage counts it (sessions.ts foldSession, sansProxy and
// sansOtel). The proxy's copy is left out when the session has a model call from another capture
// path. A gateway's billing record is a span, not a call: it is no row and leaves the proxy's calls
// in. The copy an agent's OTLP logs carry (otel-log) is left out when the session has a call from a
// recorded history (a transcript, backfill or store). Then a replay is left out, and of the calls
// that share a response id, the first that carries usage is kept (the first, when none does). A
// call with no response id is a partition of its own. The paths a session has are window aggregates
// over session_id on the prompt's level, so a filter on session_id still reaches the events index and
// they cost no sort of their own.
const CALL_PATHS = `,
      max(kind = 'llm.call' AND source IS NOT 'proxy') OVER (PARTITION BY session_id) AS other_calls,
      max(kind = 'llm.call' AND source IN (${HISTORY_SOURCES})) OVER (PARTITION BY session_id) AS history_calls`;
/** The calls a session counts, of rows that carry `kind`, `source`, `replay` and `prompt`, with `other_calls` and `history_calls`. */
const COUNTED_CALL = `kind = 'llm.call' AND NOT replay AND NOT (source IS 'proxy' AND other_calls IS 1)
    AND NOT (source IS 'otel-log' AND history_calls IS 1)`;
/** The copy number of a call among those that share its response id: 1 is the one kept. */
const COPY = `row_number() OVER (PARTITION BY session_id, response ORDER BY ${CARRIES_USAGE} IS NOT 1, ts, id) AS copy`;
/** Columns of an llm.call event `e` the steps read too. */
const CALL_COLUMNS = `e.id, e.session_id, e.ts, e.kind, e.model, e.duration_ms, e.source,
        json_extract(e.usage, '$.inputTokens') AS input_tokens,
        json_extract(e.usage, '$.outputTokens') AS output_tokens,
        json_extract(e.usage, '$.cacheReadTokens') AS cache_read_tokens,
        json_extract(e.usage, '$.cacheWriteTokens') AS cache_write_tokens,
        json_extract(e.usage, '$.costUsd') AS cost_usd,
        e.kind = 'llm.call' AND instr(e.payload, '"replay"') > 0 AND json_extract(e.payload, '$.replay') IS 1 AS replay,
        coalesce(${RESPONSE_ID}, e.id) AS response`;

const LLM_CALLS = `SELECT session_id, turn, id, ts, model, provider, duration_ms, ttft_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, ok, error, subagent_id, source
FROM (SELECT *, ${COPY}
  FROM (${withTurn(
    `SELECT ${CALL_COLUMNS}, e.ok, e.error, e.subagent_id,
        json_extract(e.payload, '$.provider') AS provider,
        json_extract(e.payload, '$.ttftMs') AS ttft_ms, ${PROMPT_FACTS}
      FROM events e
      WHERE e.kind IN ('user.message', 'llm.call')`,
    CALL_PATHS,
  )})
  WHERE ${COUNTED_CALL})
WHERE copy = 1`;

// Steps. A step is one model call and the tool calls it asked for: each llm_calls row opens one, and
// a tool call joins the step of the latest call at or before its time, in the session's events in
// time order on every thread, as toAtif() (src/eval/atif.ts) reads them. A prompt that opens a turn
// or a context.compact ends the step. A tool call with no call before it since then opens a step of
// its own with no call (ATIF's agent step with no model call), and the tools after it join that one.
// An advisor call opens no step: it joins the one it falls in. At the same millisecond a reset sorts
// first, then a call, then an advisor call, then a tool call; then the event id.
//
// MARKS is the calls, resets and tool calls in one list, by rank: 0 a reset, 1 a call, 2 an advisor
// call, 3 a tool call. Each arm of the UNION ALL partitions its windows by session_id, so a filter on
// session_id reaches both. The calls arm is llm_calls' rule over the calls and the resets, with no
// turn of its own; a prompt the copy rule drops (another row shares its response id) stays as a rank 0
// row with `live` 0, which the turns count and the steps do not.
//
// STEP_ROWS reads MARKS in step order (STEP_ORDER), with every window partitioned by session_id, the
// steps' last level by (session_id, step), so the filter still reaches events_session_ts. A level
// adds:
// - `turn`: the prompts up to the row, at least 1. A prompt sorts first in its millisecond, so this is
//   turnOf's count, the turn TOOL_ROWS and llm_calls give the same row.
// - `prior_ts`: the latest time of a call or tool call before the row, and `reset_ts`, of a live reset
//   up to it. A row after the reset in step order has a time at or after the reset's, so a tool or
//   advisor call follows a reset, or opens the session, exactly when prior_ts is NULL or below reset_ts.
// The next level adds `step`, the running count of the rows that open one: each call, and a tool or
// advisor call that follows a reset or opens the session. A reset has no step.
const STEP_ORDER = "ORDER BY ts, rank, id";
const MARKS = `SELECT session_id, ts, rank, id, live, prompt, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
    last_ts, NULL AS tool_use_id, NULL AS tool, NULL AS mcp, NULL AS started_at, NULL AS ended_at, NULL AS duration_ms, NULL AS ok,
    NULL AS error, NULL AS subagent_id, NULL AS parent_id, NULL AS start_event_id, NULL AS end_event_id
  FROM (SELECT session_id, ts, CASE WHEN kind <> 'llm.call' THEN 0 WHEN advisor THEN 2 ELSE 1 END AS rank, id, copy = 1 AS live, prompt,
      model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
      CASE WHEN kind = 'llm.call' THEN ${wholeMs("ts + coalesce(duration_ms, 0)")} END AS last_ts
    FROM (SELECT *, ${COPY}
      FROM (SELECT *, ${PROMPT} AS prompt${CALL_PATHS}
        FROM (SELECT ${CALL_COLUMNS},
            e.kind = 'llm.call' AND instr(e.payload, '"advisor"') > 0 AND json_extract(e.payload, '$.advisor') IS 1 AS advisor, ${PROMPT_FACTS}
          FROM events e
          WHERE e.kind IN ('user.message', 'llm.call', 'context.compact')))
      WHERE (${COUNTED_CALL}) OR (kind = 'user.message' AND prompt = 1) OR kind = 'context.compact')
    WHERE copy = 1 OR kind = 'user.message')
  UNION ALL
  SELECT session_id, at, 3, coalesce(start_event_id, end_event_id), 1, 0, NULL, NULL, NULL, NULL, NULL, NULL, coalesce(ended_at, at),
    tool_use_id, tool, mcp, started_at, ended_at, duration_ms, ok, error, subagent_id, parent_id, start_event_id, end_event_id
  FROM (${TOOL_PAIRS})`;

/** Opens a step: a call, or a tool or advisor call that follows a reset or opens the session. */
const OPENS = "CASE WHEN rank = 1 THEN 1 WHEN rank = 0 THEN 0 WHEN prior_ts IS NULL OR prior_ts < reset_ts THEN 1 ELSE 0 END";

/**
 * MARKS with `turn` and `step`. With `call`, also `last_call`: the latest call up to the row, as its
 * number in the session (fixed width, so the text order is the number order) and its id; with
 * `call_ts`, its time.
 */
const stepRows = (call: boolean): string => `SELECT *, CASE WHEN rank > 0 THEN sum(${OPENS}) OVER upto END AS step${
  call ? ",\n    max(CASE WHEN rank = 1 THEN printf('%020d', calls) || id END) OVER upto AS last_call" : ""
}
FROM (SELECT *, max(1, count(CASE WHEN prompt THEN 1 END) OVER upto) AS turn,
    max(CASE WHEN rank > 0 THEN ts END) OVER (PARTITION BY session_id ${STEP_ORDER} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_ts,
    max(CASE WHEN rank = 0 AND live THEN ts END) OVER upto AS reset_ts${
      call ? ",\n    count(CASE WHEN rank = 1 THEN 1 END) OVER upto AS calls, max(CASE WHEN rank = 1 THEN ts END) OVER upto AS call_ts" : ""
    }
  FROM (${MARKS})
  WINDOW upto AS (PARTITION BY session_id ${STEP_ORDER} ROWS UNBOUNDED PRECEDING))
WINDOW upto AS (PARTITION BY session_id ${STEP_ORDER} ROWS UNBOUNDED PRECEDING)`;

// The tool calls with the step each one joined and that step's call: the latest call, when no live
// reset came after it (at the same time a reset sorts before the call, so after it means a later time).
const TOOL_CALLS = `SELECT session_id, turn, tool_use_id, tool, mcp, started_at, ended_at, duration_ms, ok, error, subagent_id, parent_id,
  start_event_id, end_event_id, step, CASE WHEN call_ts >= coalesce(reset_ts, call_ts) THEN substr(last_call, 21) END
FROM (${stepRows(true)})
WHERE rank = 3`;

// One row per step: window aggregates over (session_id, step) with one row kept, not a GROUP BY.
// The step's first row is the one that opened it, so its turn is the step's.
const STEPS = `SELECT session_id, turn, step, llm_event_id, model, llm_calls, tool_calls, failed_tools,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, first_ts, last_ts
FROM (SELECT session_id, step, first_value(turn) OVER w AS turn,
    max(CASE WHEN rank = 1 THEN id END) OVER w AS llm_event_id, max(CASE WHEN rank = 1 THEN model END) OVER w AS model,
    count(CASE WHEN rank IN (1, 2) THEN 1 END) OVER w AS llm_calls, count(CASE WHEN rank = 3 THEN 1 END) OVER w AS tool_calls,
    count(CASE WHEN rank = 3 AND ok = 0 THEN 1 END) OVER w AS failed_tools,
    sum(input_tokens) OVER w AS input_tokens, sum(output_tokens) OVER w AS output_tokens,
    sum(cache_read_tokens) OVER w AS cache_read_tokens, sum(cache_write_tokens) OVER w AS cache_write_tokens,
    sum(cost_usd) OVER w AS cost_usd, min(ts) OVER w AS first_ts, max(last_ts) OVER w AS last_ts, row_number() OVER w AS row
  FROM (${stepRows(false)})
  WHERE rank > 0
  WINDOW w AS (PARTITION BY session_id, step ${STEP_ORDER} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))
WHERE row = 1`;

/** Kinds stamped at the end of what they describe (sessions.ts END_KINDS): their ts is the end. */
const END_KINDS = "'turn.end', 'tool.end', 'subagent.end'";

// The turn's span, turn id and prompt come from its events; the counts and tokens from the rows of
// llm_calls and tool_calls (TOOL_ROWS, the tool calls without their steps), so they agree with those views. The sums are window aggregates over
// (session_id, turn) with one row kept per turn, not a GROUP BY, so a filter on session_id reaches
// each source. The turn id is the first one by time on the session's own thread: `w` orders the
// rows that have one first, by time, and its frame is the whole turn, so the sums stay whole. A
// copy of a person's prompt that opens no turn is left out, so it moves no turn's start or end.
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
    SELECT session_id, turn, CASE WHEN prompt THEN id END AS prompt_id, turn_id, ts AS started_at, ended_at,
      NULL AS llm, NULL AS tool, NULL AS tool_ok,
      NULL AS input_tokens, NULL AS output_tokens, NULL AS cache_read_tokens, NULL AS cache_write_tokens, NULL AS cost_usd
    FROM (${withTurn(`SELECT e.id, e.session_id, e.ts, ${PROMPT_FACTS},
        CASE WHEN e.kind IN (${END_KINDS}) THEN e.ts ELSE e.ts + coalesce(e.duration_ms, 0) END AS ended_at,
        CASE WHEN e.turn_id IS NOT NULL AND e.subagent_id IS ${OWN} THEN e.turn_id END AS turn_id
      FROM events e
      WHERE e.kind NOT IN ('session.start', 'session.end')`)})
    WHERE prompt OR NOT (by_person AND exported)
    UNION ALL
    SELECT session_id, turn, NULL, NULL, NULL, NULL, 1, NULL, NULL,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd
    FROM llm_calls
    UNION ALL
    SELECT session_id, turn, NULL, NULL, NULL, NULL, NULL, 1, ok, NULL, NULL, NULL, NULL, NULL
    FROM (${TOOL_ROWS})
  )
  WINDOW w AS (PARTITION BY session_id, turn ORDER BY turn_id IS NULL, started_at, turn_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)) t
WHERE t.row = 1`;

const FILE_CHANGES = `SELECT session_id, turn, id, ts, path, op, additions, deletions, tool, use_id, subagent_id
FROM (${withTurn(`SELECT e.id, e.session_id, e.ts, e.kind, e.tool, e.subagent_id,
    json_extract(e.payload, '$.path') AS path, json_extract(e.payload, '$.op') AS op,
    json_extract(e.payload, '$.additions') AS additions, json_extract(e.payload, '$.deletions') AS deletions,
    ${USE_ID} AS use_id, ${PROMPT_FACTS}
  FROM events e
  WHERE e.kind IN ('file.change', 'user.message')`)})
WHERE kind = 'file.change'`;

const TESTS = `SELECT session_id, turn, id, ts, runner, passed, failed, skipped, use_id, subagent_id
FROM (${withTurn(`SELECT e.id, e.session_id, e.ts, e.kind, e.subagent_id,
    json_extract(e.payload, '$.runner') AS runner, json_extract(e.payload, '$.passed') AS passed,
    json_extract(e.payload, '$.failed') AS failed, json_extract(e.payload, '$.skipped') AS skipped,
    ${USE_ID} AS use_id, ${PROMPT_FACTS}
  FROM events e
  WHERE e.kind IN ('test.result', 'user.message')`)})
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
  FROM (${withTurn(`SELECT e.id, e.session_id, e.ts, e.kind, e.ok, e.duration_ms,
      json_extract(e.payload, '$.subagentId') AS sid,
      json_extract(e.payload, '$.type') AS type,
      json_extract(e.payload, '$.description') AS description,
      ${USE_ID} AS use_id,
      json_extract(e.payload, '$.childSessionId') AS child,
      json_extract(e.payload, '$.status') AS status,
      ${PROMPT_FACTS}
    FROM events e
    WHERE e.kind IN ('subagent.start', 'subagent.end', 'user.message')`)})
  WHERE kind <> 'user.message' AND sid IS NOT NULL
  WINDOW p AS (PARTITION BY session_id, sid)) x
WHERE row = 1`;

// One row per session: its sessions row and a few of its events, each a correlated subquery on
// `sessions s`, so a filter on session_id looks up one sessions row. No window, no GROUP BY, no git:
// a value the capture did not store is NULL. The start record is sessions.repo. The end record is
// the repo state on the session's last session.end that carries one, which `coding.sh run` writes;
// a hook session has none, and its end snapshot (sessions.end_snapshot, taken at ingest) is a
// commit id with no head or partial flag.
//
// Each subquery reads one kind of the session's events. With one kind, events_kind_ts (kind, ts,
// session_id) serves the filter and the order too, and SQLite can pick it, which walks that kind
// across every session: INDEXED BY keeps each read to the session's own events.
const OWN_EVENTS = "events e INDEXED BY events_session_ts WHERE e.session_id = s.id";
/** A value of the end record of session `s`, read from event `e`; NULL when there is none. */
const endRecord = (x: string): string =>
  `(SELECT ${x} FROM ${OWN_EVENTS} AND e.kind = 'session.end' AND e.repo IS NOT NULL ORDER BY e.ts DESC, e.id DESC LIMIT 1)`;
/** A value of the last test.result of session `s` (a row of tests), read from event `e`. */
const lastTest = (x: string): string => `(SELECT ${x} FROM ${OWN_EVENTS} AND e.kind = 'test.result' ORDER BY e.ts DESC, e.id DESC LIMIT 1)`;
const REPO_ROOT = `coalesce(s.repo_root, ${endRecord("json_extract(e.repo, '$.root')")})`;
const SESSION_STATE = `SELECT s.id, s.agent, ${REPO_ROOT},
  coalesce(json_extract(s.repo, '$.branch'), ${endRecord("json_extract(e.repo, '$.branch')")}),
  nullif(json_extract(s.repo, '$.head'), ''), json_extract(s.repo, '$.snapshot'),
  CASE WHEN s.repo IS NOT NULL THEN json_extract(s.repo, '$.snapshot') IS NULL OR json_extract(s.repo, '$.partial') IS 1 END,
  nullif(${endRecord("json_extract(e.repo, '$.head')")}, ''), s.end_snapshot,
  CASE WHEN s.end_snapshot IS NULL THEN CASE WHEN ${REPO_ROOT} IS NOT NULL THEN 1 END
    ELSE ${endRecord("CASE WHEN json_extract(e.repo, '$.snapshot') IS s.end_snapshot THEN json_extract(e.repo, '$.partial') IS 1 END")} END,
  ${lastTest("CASE WHEN json_extract(e.payload, '$.failed') > 0 THEN 'failed' WHEN json_extract(e.payload, '$.passed') > 0 THEN 'passed' END")},
  ${lastTest("e.ts")},
  (SELECT nullif(count(DISTINCT nullif(json_extract(e.payload, '$.path'), '')), 0) FROM ${OWN_EVENTS} AND e.kind = 'file.change')
FROM sessions s`;

// exp_runs: one row per run in experiments.doc, with the case it ran from the dataset version the
// experiment used. The plan is the point: each choice below kept a query from running past a
// minute on a store with a few thousand cases.
// - A json_extract on x.doc that SQLite evaluates once per run parses the whole document each time,
//   so the version comes from json_each over $.dataset, read once per experiment, and the runs from
//   one json_each over $.runs. CROSS JOIN keeps that order.
// - The cases are the MATERIALIZED CTE src_case: built once, from only the dataset versions
//   experiments use, and probed by scalar subqueries through an automatic index on (dataset,
//   version, case id). Under a filter or join on the source columns a LEFT JOIN becomes an inner
//   join, and SQLite then reads the cases first and every run again for each case.
// - The empty second arm of the UNION ALL keeps SQLite from flattening the view into the query that
//   reads it. SQLite takes a json_each to return a few rows, so a flattened view had tool_calls or
//   sessions inside the loop over runs. A filter on the view's columns still reaches the first
//   arm: WHERE experiment_id = ? reads one experiment.
// - CAST gives the source columns TEXT affinity, so a join on sessions.id can index them.
const EXP_RUNS = `WITH src_case AS MATERIALIZED (
  SELECT d.id AS dataset_id, d.version AS version, json_extract(c.value, '$.id') AS case_id,
    json_extract(c.value, '$.sourceSessionId') AS session_id, json_extract(c.value, '$.metadata.inputEventId') AS event_id
  FROM datasets d, json_each(d.doc, '$.cases') c
  WHERE (d.id, d.version) IN (SELECT dataset_id, json_extract(doc, '$.dataset.version') FROM experiments)
)
SELECT x.id, x.name, x.dataset_id, v.value,
  json_extract(r.value, '$.caseId'), json_extract(r.value, '$.kind'), json_extract(r.value, '$.trial'),
  CASE WHEN json_extract(r.value, '$.ungraded') IS 1 THEN NULL ELSE json_extract(r.value, '$.pass') END,
  json_extract(r.value, '$.error'), json_extract(r.value, '$.infra'),
  json_extract(r.value, '$.latencyMs'), json_extract(r.value, '$.costUsd'),
  coalesce(json_extract(r.value, '$.attempts'), 1), json_extract(r.value, '$.startedAt'),
  json_extract(r.value, '$.reusedFrom'), json_extract(r.value, '$.labels'), json_extract(r.value, '$.grades'),
  CAST((SELECT k.session_id FROM src_case k WHERE k.dataset_id = x.dataset_id AND k.version = v.value AND k.case_id = json_extract(r.value, '$.caseId')) AS TEXT),
  CAST((SELECT k.event_id FROM src_case k WHERE k.dataset_id = x.dataset_id AND k.version = v.value AND k.case_id = json_extract(r.value, '$.caseId')) AS TEXT)
FROM experiments x
CROSS JOIN json_each(x.doc, '$.dataset') v
CROSS JOIN json_each(x.doc, '$.runs') r
WHERE v.key = 'version'
UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0`;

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
    name: "session_state",
    grain: "One row per session: the repo state it started and ended on, its last test run and how many files it changed",
    keys: ["session_id"],
    joins: ["sessions on session_state.session_id = sessions.id", "turns, tests, file_changes on session_id"],
    columns: [
      SESSION_ID,
      { name: "agent", type: "TEXT", desc: "Agent (sessions.agent)" },
      { name: "repo_root", type: "TEXT", desc: "Repo root: sessions.repo_root, else the end record's root" },
      { name: "branch", type: "TEXT", desc: "Branch in the start record, else in the end record" },
      { name: "start_head", type: "TEXT", desc: "HEAD commit in the start record (sessions.repo); NULL when unknown or on an unborn branch" },
      { name: "start_snapshot", type: "TEXT", desc: "Working-tree snapshot commit in the start record; NULL for a HEAD-only start (hooks, backfill)" },
      { name: "start_partial", type: "INTEGER", desc: "1 when the start record has no snapshot or a partial one (tracked files only), else 0; NULL with no start record" },
      { name: "end_head", type: "TEXT", desc: "HEAD commit in the end record (the last session.end that carries a repo state; coding.sh run writes it)" },
      { name: "end_snapshot", type: "TEXT", desc: "Working-tree snapshot commit at the end (sessions.end_snapshot)" },
      { name: "end_partial", type: "INTEGER", desc: "1 when end_snapshot is missing or partial, 0 when it is whole; NULL with no repo, or when ingest took the end snapshot" },
      { name: "last_test_status", type: "TEXT", desc: "failed or passed, from the session's last row of tests; NULL with no test run, or one with no counts" },
      { name: "last_test_ts", type: "INTEGER", desc: "Time of the session's last row of tests" },
      { name: "files_changed", type: "INTEGER", desc: "Distinct non-empty paths in the session's rows of file_changes; NULL when there are none" },
    ],
    select: SESSION_STATE,
  },
  {
    name: "turns",
    grain: "One row per turn: a person's prompt and everything until the next one",
    keys: ["session_id", "turn"],
    joins: ["sessions on turns.session_id = sessions.id", "steps, llm_calls, tool_calls, file_changes, tests, subagents on (session_id, turn)"],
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
    name: "steps",
    grain: "One row per step: one model call and the tool calls it asked for, up to the next call, prompt or compaction",
    keys: ["session_id", "step"],
    joins: ["turns on (session_id, turn)", "tool_calls on (session_id, step)", "llm_calls on steps.llm_event_id = llm_calls.event_id"],
    columns: [
      SESSION_ID,
      { name: "turn", type: "INTEGER", desc: "Turn of the step's first row: its call, else its first tool call" },
      { name: "step", type: "INTEGER", desc: "Step number in the session, from 1, in time order" },
      { name: "llm_event_id", type: "TEXT", desc: "The model call that opened the step (llm_calls.event_id); NULL for tool calls with no call before them since the prompt or a compaction" },
      { name: "model", type: "TEXT", desc: "Model of that call" },
      { name: "llm_calls", type: "INTEGER", desc: "Model calls in the step: its call and any advisor calls" },
      { name: "tool_calls", type: "INTEGER", desc: "Tool calls in the step (rows of tool_calls)" },
      { name: "failed_tools", type: "INTEGER", desc: "Tool calls in the step that ended with ok = 0" },
      { name: "input_tokens", type: "INTEGER", desc: "Sum of the step's llm_calls.input_tokens; NULL when no call recorded any" },
      { name: "output_tokens", type: "INTEGER", desc: "Sum of llm_calls.output_tokens" },
      { name: "cache_read_tokens", type: "INTEGER", desc: "Sum of llm_calls.cache_read_tokens" },
      { name: "cache_write_tokens", type: "INTEGER", desc: "Sum of llm_calls.cache_write_tokens" },
      { name: "cost_usd", type: "REAL", desc: "Sum of llm_calls.cost_usd" },
      { name: "first_ts", type: "INTEGER", desc: "Time of the step's first row: its call, else its first tool call" },
      { name: "last_ts", type: "INTEGER", desc: "When the step's last call or tool call ended (a call's ts plus its duration; a tool call with no end, its start)" },
    ],
    select: STEPS,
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
    joins: ["turns on (session_id, turn)", "steps on (session_id, step)", "file_changes, tests, subagents on (session_id, tool_use_id)", "events on start_event_id or end_event_id"],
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
      { name: "step", type: "INTEGER", desc: "Step the call is in (steps.step): that of the latest model call at or before its start, with no prompt or compaction between" },
      { name: "llm_event_id", type: "TEXT", desc: "That model call (llm_calls.event_id); NULL when there is none" },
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
  {
    name: "exp_runs",
    grain: "One row per experiment run: one trial of one case, read from experiments.doc",
    keys: ["experiment_id", "case_id", "trial"],
    joins: [
      "experiments on exp_runs.experiment_id = experiments.id",
      "datasets on (dataset_id, dataset_version) = (datasets.id, datasets.version)",
      "sessions, turns, tool_calls and the other session views on source_session_id = session_id",
      "events on exp_runs.source_event_id = events.id",
    ],
    columns: [
      { name: "experiment_id", type: "TEXT", desc: "The experiment (experiments.id)" },
      { name: "experiment_name", type: "TEXT", desc: "Its name, such as baseline or candidate (experiments.name)" },
      { name: "dataset_id", type: "TEXT", desc: "Dataset the experiment ran (datasets.id)" },
      { name: "dataset_version", type: "TEXT", desc: "The dataset version it ran (datasets.version)" },
      { name: "case_id", type: "TEXT", desc: "The case, unique within a dataset version" },
      { name: "kind", type: "TEXT", desc: "The case's kind (bad, guard or control) when the run was recorded; NULL for an ordinary case" },
      { name: "trial", type: "INTEGER", desc: "Trial number, from 0" },
      { name: "pass", type: "INTEGER", desc: "1 when the task succeeded and every grader passed, else 0; NULL when the run was not graded (pass rates leave it out)" },
      { name: "error", type: "TEXT", desc: "Error text when the task failed to run, such as a crash or a timeout; a grader's error is in grades" },
      { name: "infra", type: "TEXT", desc: "The infrastructure error the last attempt hit, such as rate-limit or network; NULL when there was none" },
      { name: "latency_ms", type: "REAL", desc: "How long the task took, in milliseconds" },
      { name: "cost_usd", type: "REAL", desc: "What the task reported it cost; NULL when it reported nothing" },
      { name: "attempts", type: "INTEGER", desc: "Attempts the task took, counting retries after infrastructure errors" },
      { name: "started_at", type: "INTEGER", desc: "Time the run started" },
      { name: "reused_from", type: "TEXT", desc: "The earlier experiment exp run --reuse copied the run from; NULL for a run that ran" },
      { name: "labels", type: "TEXT", desc: "The case's labels when the run was recorded, as JSON: name@source to value" },
      { name: "grades", type: "TEXT", desc: "Each grader's outcome, as a JSON array" },
      { name: "source_session_id", type: "TEXT", desc: "Session the case came from (sessions.id); NULL when the case has none, or its dataset version is gone" },
      { name: "source_event_id", type: "TEXT", desc: "The prompt event the case was harvested from (events.id); NULL as for source_session_id" },
    ],
    select: EXP_RUNS,
  },
];

/** The statements that create the derived views, in dependency order (turns reads llm_calls). */
export function viewStatements(): { name: string; sql: string }[] {
  const order = ["session_state", "llm_calls", "tool_calls", "steps", "turns", "file_changes", "tests", "subagents", "exp_runs"];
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
  saved_queries: { grain: "One row per saved SQL query (sql --save)", keys: ["name"] },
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
WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite%' AND m.name NOT GLOB 'events_fts_*' AND m.name NOT GLOB 'derived_*'
ORDER BY m.name, p.cid`;
