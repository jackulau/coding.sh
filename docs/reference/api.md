# REST API reference

Every HTTP route that `coding.sh serve` answers, with auth, parameters, responses and errors.
Site version: [coding.sh/docs/api](https://coding.sh/docs/api).

Server settings are in the [Configuration reference](config.md#serve).
[Trace an app in production](../PRODUCTION.md) and [Self-host for a team](../how-to/self-host-team.md)
show a full setup.

## Basics

**Base URL.** One process, one port. The default is `http://127.0.0.1:4318`, so an
`OTEL_EXPORTER_OTLP_ENDPOINT` base URL works as is. Serve speaks plain HTTP; put TLS on the platform
or a proxy in front of it.

**Auth.** Each route takes one kind of credential.

| Credential | How to send it | Opens |
|---|---|---|
| Ingest key `csh_ik_…` | `Authorization: Bearer csh_ik_…` | `/v1/*` ingest routes |
| Read key `csh_rk_…` | `Authorization: Bearer csh_rk_…`, the `csh_rk` cookie, or `/?t=<key>` once in a browser | `/`, `/api/*`; `/metrics` only with a `*` key |
| Basic auth | `Authorization: Basic …` for the user in `CODING_SH_BASIC_AUTH` | `/`, `/api/*`, `/metrics` |
| none | | `/healthz`, `/readyz` |

- Create keys with `coding.sh serve keygen`. The key goes to stdout once; the server keeps only its sha256.
- Ingest keys cannot read and read keys cannot ingest. Each gets 401.
- On a loopback bind with no keys configured, ingest is open and lands in project `default`, and reads are open too.
- A non-loopback bind with no credentials at all makes one ingest key and one read key on first start, in `<CODING_SH_HOME>/serve-keys.json`.
- Those keys are printed once, on the start that makes them. Later starts and `--json` name the file and never print the keys.
- A non-loopback bind with only some credentials (an ingest key but no read key, say) refuses to start unless you pass `--insecure`.

**Projects.** The ingest key decides the project of everything it sends; a client cannot pick one.

- In every project other than `default`, session ids are stored as `<project>/<sessionId>`: `chat-1` sent with a `team` key becomes `team/chat-1`.
- Percent-encode the slash when an id goes in a path: `/api/sessions/team%2Fchat-1`. The raw form `/api/sessions/team/chat-1` answers 404 with a hint to encode it.
- A read key scoped to one project sees only that project. Lists are filtered, other sessions answer 404, and eval data (tasks, runs, bundles, experiments) comes back empty.
- A `*` read key sees every project and can filter with `?project=`.

**Content types.** Requests: `application/json` for `/v1/ingest`, `POST /api/labels`, `POST /api/scores`, `POST /api/score-configs`, `POST /api/views` and `POST /api/review/{queue}/{item}`;
`application/json` or `application/x-protobuf` for OTLP. Ingest bodies may use `Content-Encoding`
`gzip`, `deflate` or `br`. Responses are JSON, except the viewer page (HTML), `/metrics` (Prometheus
text), blobs (`text/plain`) and OTLP protobuf requests (answered in protobuf).

**Limits.**

| Limit | Value |
|---|---|
| Ingest body, before and after decompression | 16 MiB (16777216 bytes) |
| Events per `/v1/ingest` request | 10,000 |
| Ingest queue | 50,000 events or 128 MiB (`CODING_SH_QUEUE_MAX_EVENTS`, `CODING_SH_QUEUE_MAX_BYTES`) |
| `POST /api/labels`, `/api/scores`, `/api/score-configs` body | 1 MB |
| `POST /api/views` body | 16 KiB |
| `POST /api/review/{queue}/{item}` body | 16 KiB |
| Blob response | 2 MiB unless `?full=1` |
| Request headers / whole request | 20 s / 120 s |

**Errors.** Ingest and read routes answer `{"error": "…", "status": N}`. OTLP routes answer in
google.rpc.Status form, `{"code": N, "message": "…"}` with the gRPC code (16 unauthenticated,
8 resource exhausted, 3 invalid argument), or the protobuf encoding of the same when the request
was protobuf.

A 429 or 503 carries `Retry-After` in seconds; clients should wait and resend. Ingest is idempotent
on event ids, so a resend never duplicates.

**Running the examples.** Every example below ran against a server started like this, with a fresh
`CODING_SH_HOME`:

```sh
INGEST_KEY=$(coding.sh serve keygen --project team)
READ_KEY=$(coding.sh serve keygen --read --project '*')
SUPPORT_READ_KEY=$(coding.sh serve keygen --read --project support)
CODING_SH_INGEST_KEYS="team:$INGEST_KEY" \
CODING_SH_READ_KEYS="*:$READ_KEY,support:$SUPPORT_READ_KEY" \
coding.sh serve --port 4318 &
CSH=http://127.0.0.1:4318
```

The experiment examples use `$EXP_A` and `$EXP_B`: two ids from `coding.sh exp list`, run with the
same `CODING_SH_HOME` as the server.

## Routes

| Method | Path | Auth | Served by |
|---|---|---|---|
| POST | [`/v1/ingest`](#post-v1ingest) | ingest key | serve |
| POST | [`/v1/traces`](#post-v1traces-post-v1logs-post-v1metrics) | ingest key | serve, collector |
| POST | [`/v1/logs`](#post-v1traces-post-v1logs-post-v1metrics) | ingest key | serve, collector |
| POST | [`/v1/metrics`](#post-v1traces-post-v1logs-post-v1metrics) | ingest key | serve, collector |
| POST | [`/api/public/otel/v1/traces`](#post-apipublicotelv1traces) | ingest key, as Bearer or in Basic auth | serve, collector |
| POST | [`/proxy/{path}`](#post-proxypath) | ingest key in `x-coding-sh-key` | serve |
| GET | [`/healthz`](#get-healthz) | none | serve |
| GET | [`/readyz`](#get-readyz) | none | serve |
| GET | [`/metrics`](#get-metrics) | `*` read key or basic auth | serve |
| GET | [`/`](#get--get-indexhtml) | read key or basic auth | serve, ui |
| GET | [`/index.html`](#get--get-indexhtml) | read key or basic auth | serve, ui |
| GET | [`/api/projects`](#get-apiprojects) | read key or basic auth | serve, ui |
| GET | [`/api/sessions`](#get-apisessions) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}`](#get-apisessionsid) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/events`](#get-apisessionsidevents) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/outline`](#get-apisessionsidoutline) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/rows`](#get-apisessionsidrows) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/tree`](#get-apisessionsidtree) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/proof`](#get-apisessionsidproof) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/steer`](#get-apisessionsidsteer) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/replay`](#get-apisessionsidreplay) | read key or basic auth | serve, ui |
| GET | [`/api/sessions/{id}/fork`](#get-apisessionsidfork-post-apisessionsidfork) | ui token | ui |
| POST | [`/api/sessions/{id}/fork`](#get-apisessionsidfork-post-apisessionsidfork) | ui token | ui |
| GET | [`/api/playground`](#get-apiplayground-get-apiplaygroundcallsid-post-apiplaygroundrun-post-apiplaygroundsave) | ui token | ui |
| GET | [`/api/playground/calls/{id}`](#get-apiplayground-get-apiplaygroundcallsid-post-apiplaygroundrun-post-apiplaygroundsave) | ui token | ui |
| POST | [`/api/playground/run`](#get-apiplayground-get-apiplaygroundcallsid-post-apiplaygroundrun-post-apiplaygroundsave) | ui token | ui |
| POST | [`/api/playground/save`](#get-apiplayground-get-apiplaygroundcallsid-post-apiplaygroundrun-post-apiplaygroundsave) | ui token | ui |
| GET | [`/api/blobs/{sha256}`](#get-apiblobssha256) | read key or basic auth | serve, ui |
| GET | [`/api/calls/{id}`](#get-apicallsid) | read key or basic auth | serve, ui |
| GET | [`/api/calls/{id}/diff`](#get-apicallsiddiff) | read key or basic auth | serve, ui |
| GET | [`/api/search`](#get-apisearch) | read key or basic auth | serve, ui |
| GET | [`/api/stats`](#get-apistats) | read key or basic auth | serve, ui |
| GET | [`/api/metrics`](#get-apimetrics) | read key or basic auth | serve, ui |
| GET | [`/api/facets`](#get-apifacets) | read key or basic auth | serve, ui |
| GET | [`/api/events`](#get-apievents) | read key or basic auth | serve, ui |
| GET | [`/api/events/{id}`](#get-apieventsid) | read key or basic auth | serve, ui |
| GET | [`/api/where`](#get-apiwhere) | read key or basic auth | serve, ui |
| GET | [`/api/labels`](#get-apilabels) | read key or basic auth | serve, ui |
| POST | [`/api/labels`](#post-apilabels) | read key or basic auth | serve, ui |
| GET | [`/api/scores`](#get-apiscores) | read key or basic auth | serve, ui |
| POST | [`/api/scores`](#post-apiscores) | read key or basic auth | serve, ui |
| GET | [`/api/score-configs`](#get-apiscore-configs-post-apiscore-configs) | read key or basic auth | serve, ui |
| POST | [`/api/score-configs`](#get-apiscore-configs-post-apiscore-configs) | read key or basic auth | serve, ui |
| GET | [`/api/views`](#get-apiviews-post-apiviews-delete-apiviewsname) | read key or basic auth | serve, ui |
| POST | [`/api/views`](#get-apiviews-post-apiviews-delete-apiviewsname) | read key or basic auth | serve, ui |
| DELETE | [`/api/views/{name}`](#get-apiviews-post-apiviews-delete-apiviewsname) | read key or basic auth | serve, ui |
| GET | [`/api/review`](#get-apireview-get-apireviewqueue-get-apireviewqueuenext-post-apireviewqueueitem) | read key or basic auth | serve, ui |
| GET | [`/api/review/{queue}`](#get-apireview-get-apireviewqueue-get-apireviewqueuenext-post-apireviewqueueitem) | read key or basic auth | serve, ui |
| GET | [`/api/review/{queue}/next`](#get-apireview-get-apireviewqueue-get-apireviewqueuenext-post-apireviewqueueitem) | read key or basic auth | serve, ui |
| POST | [`/api/review/{queue}/{item}`](#get-apireview-get-apireviewqueue-get-apireviewqueuenext-post-apireviewqueueitem) | read key or basic auth | serve, ui |
| GET | [`/api/experiments`](#get-apiexperiments) | read key or basic auth | serve, ui |
| GET | [`/api/experiments/{id}`](#get-apiexperimentsid) | read key or basic auth | serve, ui |
| GET | [`/api/compare`](#get-apicompare) | read key or basic auth | serve, ui |
| GET | [`/api/benchmarks`](#get-apibenchmarks) | read key or basic auth | serve, ui |
| GET | [`/api/benchmarks/{name}`](#get-apibenchmarksname) | read key or basic auth | serve, ui |
| GET | [`/api/workflows`](#get-apiworkflows) | read key or basic auth | serve, ui |
| GET | [`/api/workflows/{id}`](#get-apiworkflowsid) | read key or basic auth | serve, ui |
| GET | [`/api/tasks`](#get-apitasks-get-apiruns-get-apibundles) | read key or basic auth | serve, ui |
| GET | [`/api/runs`](#get-apitasks-get-apiruns-get-apibundles) | read key or basic auth | serve, ui |
| GET | [`/api/bundles`](#get-apitasks-get-apiruns-get-apibundles) | read key or basic auth | serve, ui |
| GET | [`/api/update`](#get-apiupdate) | read key or basic auth | serve, ui |
| GET | [`/api/ingest`](#get-apiingest) | read key or basic auth | serve, ui |
| GET | [`/api/star`](#get-apistar-post-apistar) | ui token | ui |
| POST | [`/api/star`](#get-apistar-post-apistar) | ui token | ui |
| GET | [`/api/work`](#get-apiwork-post-apiworkack-post-apiworksnooze) | ui token | ui |
| POST | [`/api/work/ack`](#get-apiwork-post-apiworkack-post-apiworksnooze) | ui token | ui |
| POST | [`/api/work/ack-batch`](#post-apiworkack-batch) | ui token | ui |
| POST | [`/api/work/snooze`](#get-apiwork-post-apiworkack-post-apiworksnooze) | ui token | ui |
| GET | [`/api/work/{id}`](#get-apiworkid) | ui token | ui |

Any other path answers 404 `{"error":"not found","status":404}`.

## Which process serves what

`coding.sh serve` answers every route above. Two local commands answer a subset on their own port,
and a viewer replica leaves out ingest:

| Process | Serves | Auth and limits |
|---|---|---|
| `coding.sh ui` (default port 4319) | `/`, `/index.html` and every `/api/*` route; its `/api/update` really checks for a new release | A random token made per process: open the printed `/?t=…` URL once, or send `Authorization: Bearer <token>`. Read keys and basic auth do not apply. Binds loopback and checks the `Host` header |
| `coding.sh collector` (default port 4318) | Only `POST /v1/traces`, `/v1/logs` and `/v1/metrics` | No auth. Binds loopback, rejects a non-loopback `Host` header, allows browser origins on localhost. Request headers / whole request: 20 s / 120 s, as `serve` |
| `coding.sh serve --role viewer` | Everything but `/v1/*` and `/proxy/*` | Same read auth as `serve`; a read replica that takes no ingest |

`coding.sh ui` has no `/v1/*`, `/healthz`, `/readyz` or `/metrics`. The collector answers any
other path, `/healthz` and `/v1/ingest` included, with 404
`{"code":5,"message":"no route for /healthz; use /v1/traces, /v1/logs or /v1/metrics"}`. A viewer
replica answers `/v1/*` and `/proxy/*` with 404 `{"error":"this replica runs --role viewer and takes no ingest","status":404}`.

## Ingest

### `POST /v1/ingest`

Native batched ingest, used by the SDKs. Auth: ingest key. Body: `{"v": 0, "service": "…", "events": [AgentEvent, …]}`.

Each event needs these fields:

| Field | Rule |
|---|---|
| `v` | `0` |
| `id` | 1-128 printable ASCII characters, unique per project. A resend with the same id inserts nothing. An id already stored for another event is rejected (see below) |
| `sessionId` | 1-200 characters, no control characters |
| `kind` | One of the kinds below |
| `ts` | Epoch milliseconds, no later than now plus one day |
| `payload` | An object |

Optional fields: `parentId`, `turnId`, `subagentId`, `agent`, `agentVersion`, `model`, `runId`,
`traceId`, `spanId`, `parentSpanId`, `cwd`, `source`, `durationMs`, `usage` (`inputTokens`,
`outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `costUsd`, all non-negative) and `repo`.
Anything else, and `blobs`, is dropped.

Kinds: `session.start`, `session.end`, `user.message`, `assistant.message`, `llm.call`, `tool.start`,
`tool.end`, `context.compact`, `turn.end`, `subagent.start`, `subagent.end`, `file.change`,
`test.result`, `notification`, `span`, `error`.

A `user.message` that an agent sent, not a person (another agent's brief, a notification, a
message from another thread), may carry `"from": "agent"` in its payload. Then `stats.waits` does
not count it as the person's answer.

The server sets `project` from the key, `source` to `"sdk"` when absent, and `agent` to the
kebab-cased `service` (or `"sdk"`) when absent. An invalid event is rejected on its own and the rest
are kept.

```sh
curl -sS -X POST "$CSH/v1/ingest" \
  -H "Authorization: Bearer $INGEST_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @- <<'EOF'
{
  "v": 0,
  "service": "support-bot",
  "events": [
    { "v": 0, "id": "evt-1", "sessionId": "chat-1", "ts": 1793872800000, "kind": "user.message",
      "payload": { "text": "Where is order 1042?" } },
    { "v": 0, "id": "evt-2", "sessionId": "chat-1", "ts": 1793872801000, "kind": "llm.call",
      "model": "gpt-4o", "durationMs": 900, "usage": { "inputTokens": 820, "outputTokens": 46 },
      "payload": { "ok": true } },
    { "v": 0, "id": "evt-3", "sessionId": "chat-1", "ts": 1793872802000, "kind": "tool.start",
      "payload": { "tool": "lookup_order", "toolUseId": "t1", "input": { "id": 1042 } } },
    { "v": 0, "id": "evt-4", "sessionId": "chat-1", "ts": 1793872802400, "kind": "tool.end",
      "durationMs": 400, "payload": { "tool": "lookup_order", "toolUseId": "t1", "ok": true, "output": "shipped" } },
    { "v": 0, "id": "evt-5", "sessionId": "chat-1", "ts": 1793872803000, "kind": "assistant.message",
      "payload": { "text": "Order 1042 shipped yesterday." } },
    { "v": 0, "id": "evt-6", "sessionId": "chat-1", "ts": -1, "kind": "session.end", "payload": {} }
  ]
}
EOF
```

```json
{"accepted":5,"inserted":5,"rejected":[{"index":5,"error":"ts must be epoch milliseconds between 0 and now + 1 day"}]}
```

A 200 means the events are committed. `accepted` counts valid events, `inserted` the ones that were
new (sending the same batch again gives `"inserted":0`), and `rejected` lists invalid events by index.

An event whose id is already stored for another event (one in another session, or of another
`kind`) is not stored. It is listed in `rejected`, and `accepted` leaves it out. An event with the
same id, session and `kind` counts as a resend, even when its `ts` or other fields differ: it is not
stored and not listed in `rejected`.

Browsers: a request with an `Origin` header is refused (403) unless that origin is listed in
`serve.cors_origins`. An allowed origin gets `Access-Control-Allow-Origin` on every answer, errors
included, and `OPTIONS` answers the preflight with 204 (methods `POST, OPTIONS`; headers
`Authorization, Content-Type, Content-Encoding`). Requests without `Origin` (server-side SDKs, curl)
are unaffected.

| Status | When | Body |
|---|---|---|
| 200 | committed | `{"accepted":n,"inserted":k,"rejected":[…]}` |
| 400 | body is not JSON, not an object, `v` is not 0, `events` is missing, or more than 10,000 events | `{"error":"events must be an array","status":400}` |
| 401 | missing or wrong key, or a read key; sets `WWW-Authenticate: Bearer` | `{"error":"missing or invalid ingest key; send Authorization: Bearer <key>","status":401}` |
| 404 | the server runs `--role viewer` | `{"error":"this replica runs --role viewer and takes no ingest","status":404}` |
| 403 | `Origin` not in `serve.cors_origins` | `{"error":"origin https://app.example.com is not allowed","status":403}` |
| 405 | method is not POST or OPTIONS; sets `Allow: POST, OPTIONS` | `{"error":"use POST","status":405}` |
| 413 | body over 16 MiB | `{"error":"request body exceeds 16777216 bytes","status":413}` |
| 415 | `Content-Type` is not `application/json`, or an unknown `Content-Encoding` | `{"error":"Content-Type must be application/json","status":415}` |
| 429 | ingest queue full; `Retry-After` set | `{"error":"ingest queue is full; retry after 1s","status":429}` |
| 503 | store error, shutting down, or a standby replica; `Retry-After` set | `{"error":"server is shutting down; retry","status":503}` |

### `POST /v1/traces`, `POST /v1/logs`, `POST /v1/metrics`

OTLP/HTTP. Auth: ingest key. Point an OpenTelemetry exporter at the base URL and it appends the
path:

```text
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20csh_ik_…
```

Bodies are `application/json` or `application/x-protobuf`, optionally compressed. Traces and logs
become events and sessions: one session per trace, or per conversation when spans carry
`gen_ai.conversation.id`, `session.id` or `langfuse.session.id`. Metrics are accepted and dropped. Event ids come from
traceId and spanId, so re-exports insert nothing. `OPTIONS` answers CORS preflight; browser origins
are refused unless listed in `serve.cors_origins`.

A log record joins a session in this order: the one a conversation id on the record names, the one
its trace's spans went to, the one a conversation id on its resource names, then the one its trace
id names. A record with none of these goes to `otel-logs-<agent>-<YYYY-MM-DD>`, one session per
agent and UTC day.

`<agent>` is a known agent such as `claude-code`, else a name taken from `gen_ai.main_agent.name` or
`service.name`, else `otel`. `coding.sh sessions` lists such a session only with `--empty` when it
holds no turn, tool call or model call.

Token counts come from usage attributes such as `gen_ai.usage.input_tokens`, as numbers or as
numeric text. A count that is not a whole number from 0 to 2^53 - 1 is read as not sent: one
below 0, a fraction, or one too large to read exactly, such as 9007199254740993.

Such a count is left out of the call's usage, and the next attribute for that count is read
instead. The uncached input is worked out without it: a cache read that is not sent is not taken
from the input total. A call is read once, as it arrives, so one that an older coding.sh stored
keeps the counts it worked out.

A model call's reported cost comes from the first of `gen_ai.usage.cost`, `llm.cost.total`,
`coding_sh.cost_usd` and `cost_usd` that holds a finite number from 0 up, as a number or as numeric
text. A cost below 0 is read as not sent, and the next of these attributes is read instead.

A model call's time to first token (`ttftMs`) comes from the first of these on its span:

- `ai.response.msToFirstChunk`, `ai.stream.msToFirstChunk` or `ttft_ms`, in milliseconds.
- `gen_ai.response.time_to_first_chunk`, then `gen_ai.server.time_to_first_token`, in seconds.
  Strands Agents' Python tracer (scope `strands.telemetry.tracer`) sends the second in
  milliseconds, and it is read as milliseconds.
- A span event named for the first chunk or token, such as `ai.stream.firstChunk`: one of the
  millisecond attributes above on the event, else the event's time less the span's start.

```sh
curl -sS -X POST "$CSH/v1/traces" \
  -H "Authorization: Bearer $INGEST_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @- <<'EOF'
{
  "resourceSpans": [{
    "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "triage-agent" } }] },
    "scopeSpans": [{
      "scope": { "name": "manual" },
      "spans": [{
        "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
        "spanId": "00f067aa0ba902b7",
        "name": "chat gpt-4o",
        "kind": 3,
        "startTimeUnixNano": "1793880000000000000",
        "endTimeUnixNano": "1793880001200000000",
        "attributes": [
          { "key": "gen_ai.operation.name", "value": { "stringValue": "chat" } },
          { "key": "gen_ai.request.model", "value": { "stringValue": "gpt-4o" } },
          { "key": "gen_ai.conversation.id", "value": { "stringValue": "triage-12" } },
          { "key": "gen_ai.usage.input_tokens", "value": { "intValue": "410" } },
          { "key": "gen_ai.usage.output_tokens", "value": { "intValue": "38" } }
        ]
      }]
    }]
  }]
}
EOF
```

```json
{}
```

That span becomes session `team/triage-12`. When some spans or log records cannot be stored, the
rest are kept and the 200 body says so (`rejectedLogRecords` for logs):

```json
{"partialSuccess":{"rejectedSpans":"1","errorMessage":"span \"broken\" has no valid traceId/spanId"}}
```

A span is rejected when its trace id or span id is missing, all zero, or the wrong length: a trace
id is 16 bytes and a span id 8, sent as hex or base64 in JSON. A parent span id or a log record's
id like that is read as not set, and the span or record is kept.

Outside metadata mode, serve also keeps each span and log record as a blob on its event: the source
span that `GET /api/blobs/{sha256}` returns. Every reader gets it back as it was sent, each string
byte for byte.

A model call's span, or a `gen_ai.client.inference.operation.details` log record, repeats the whole
conversation in its message history (`gen_ai.input.messages`, `gen_ai.prompt` or
`ai.prompt.messages`, as JSON text or an array). Serve and `coding.sh collector --keep-raw` store
that history in blocks of 16 messages shared with the calls before it, so a block of older messages
is stored once.

One event marks such a blob with `payload.rawPaged: true`: the first `llm.call` mapped from the
span, or the log record's `assistant.message`. Other events can hold the same blob without the mark,
such as the `user.message` of a prompt held for that call. A span that maps to no `llm.call`, such
as a gateway drain's attempt span, keeps its history whole.

An older coding.sh, from before these blocks, returns such a blob as stored, with a list of blocks
in place of the history. Its `gc` deletes those blocks, and after that no version can read the
history back. Once serve or the collector has stored blocks, run `gc` only with that coding.sh or a
newer one.

| Status | When | Body (JSON requests) |
|---|---|---|
| 200 | committed | `{}` or `{"partialSuccess":{…}}` |
| 204 | `OPTIONS` preflight with no `Origin`, or an allowed one | empty |
| 400 | body does not decode | `{"code":3,"message":"invalid JSON: …"}` |
| 401 | missing or wrong key; sets `WWW-Authenticate: Bearer` | `{"code":16,"message":"missing or invalid ingest key; send Authorization: Bearer <key>"}` |
| 403 | `Origin` not in `serve.cors_origins` | `{"code":7,"message":"origin https://app.example.com is not allowed"}` |
| 404 | the server runs `--role viewer` | `{"error":"this replica runs --role viewer and takes no ingest","status":404}` |
| 405 | method is not POST or OPTIONS; sets `Allow` | `{"code":12,"message":"method GET not allowed"}` |
| 413 | body over 16 MiB | `{"code":8,"message":"request body exceeds 16777216 bytes"}` |
| 415 | other `Content-Type`, or an unknown `Content-Encoding` | `{"code":3,"message":"unsupported Content-Type \"text/plain\"; use application/x-protobuf or application/json"}` |
| 429 | ingest queue full; `Retry-After` set | `{"code":8,"message":"ingest queue is full; retry after 1s"}` |
| 503 | store error, shutting down, or a standby replica; `Retry-After` set | `{"code":14,"message":"server is shutting down; retry"}` |

### `POST /api/public/otel/v1/traces`

`POST /api/public/otel/v1/traces` is `/v1/traces` at the path a Langfuse SDK sends to. On this path
only, Basic auth also works: when the username or the password is an ingest key, the request is
that key's. A Langfuse SDK sends its public key and secret key that way, so set one of them to an
ingest key.

Spans with `langfuse.session.id` join one session, and `langfuse.user.id`,
`langfuse.environment` and `langfuse.release` become the `user`, `env` and `release` keys of
[`--where`](query.md#tool-and-event-keys). Each of `langfuse.trace.tags` becomes a `tag:<name>`
flag. There is no `/api/public/otel/v1/logs`. See
[Langfuse SDKs](../integrations/langfuse.md).

## Model API proxy

### `POST /proxy/{path}`

The model API proxy of [`coding.sh proxy`](../how-to/capture-with-proxy.md), mounted so a team
needs one URL. `/proxy/v1/messages` and `/proxy/v1/messages/count_tokens` go to the Anthropic API,
`/proxy/v1/chat/completions` and `/proxy/v1/responses` to the OpenAI API; any other path and
method is forwarded without being logged. Upstreams come from `[proxy]` in the server's
`config.toml`.

The ingest key goes in `x-coding-sh-key` and picks the project the call is logged into. It is
dropped before forwarding. `Authorization` and `x-api-key` carry the client's own API key, which
goes upstream unchanged and is never stored. Streams pass through as they arrive.

```sh
curl -sS "$CSH/proxy/v1/messages" -H "x-coding-sh-key: $INGEST_KEY" \
  -H "x-api-key: $ANTHROPIC_API_KEY" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" \
  -d '{"model": "claude-haiku-4-5", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}]}'
```

The upstream's status, headers and body come back as they are. The proxy's own errors use the
Anthropic error shape, so agents show the message:

| Status | When | Body |
|---|---|---|
| 401 | missing or wrong ingest key | `{"type":"error","error":{"type":"authentication_error","message":"coding.sh serve: missing or invalid ingest key; send it in the x-coding-sh-key header"}}` |
| 404 | the server runs `--role viewer` | `{"error":"this replica runs --role viewer and takes no ingest","status":404}` |
| 403 | a browser request (`Origin` other than localhost) | `{"type":"error","error":{"type":"invalid_request_error","message":"coding.sh proxy: cross-origin requests are not allowed"}}` |
| 502 | the upstream could not be reached | `{"type":"error","error":{"type":"api_error","message":"coding.sh proxy: upstream https://api.anthropic.com unreachable (…)"}}` |

Each call becomes an `llm.call` event with `source: "proxy"`, read back with
[`GET /api/calls/{id}`](#get-apicallsid).

## Health and metrics

`/healthz`, `/readyz` and `/metrics` answer `GET` and `HEAD`. Any other method gets 405
`{"error":"method not allowed","status":405}` with `Allow: GET, HEAD`.

### `GET /healthz`

Auth: none. 200 while the process is up. It never touches the store.

```sh
curl -sS "$CSH/healthz"
```

```json
{"ok":true}
```

### `GET /readyz`

Auth: none. 200 when the store answers within 2 s, this replica holds the writer lock (or runs
`--role viewer`), the queue is under 90% and the server is not shutting down. Otherwise 503, with
`reason` set to `store did not answer`, `shutting down`, `standby: another replica holds the writer lock`
or `ingest queue above 90%`. The body holds no secrets.

```sh
curl -sS "$CSH/readyz"
```

```json
{"ok":true,"store":"sqlite","writer":true,"role":"all","queue":{"events":0,"max":50000},"insecure":false}
```

A `--role viewer` replica answers `{"ok":true,"store":"sqlite","writer":false,"role":"viewer",…}`.

### `GET /metrics`

Auth: a `*` read key or basic auth (or nothing, on a loopback bind with no keys). The counters cover
every project and their labels name them, so a project-scoped read key gets 403
`{"error":"metrics need a read key for every project (\"*\") or basic auth","status":403}`.
Prometheus text format (`text/plain; version=0.0.4`). The metric names are
listed in [Production apps](../PRODUCTION.md#17-metrics-and-logs).

```sh
curl -sS "$CSH/metrics" -H "Authorization: Bearer $READ_KEY"
```

```text
# HELP coding_sh_http_requests_total HTTP requests by route and status.
# TYPE coding_sh_http_requests_total counter
coding_sh_http_requests_total{route="/v1/ingest",status="200"} 4
coding_sh_http_requests_total{route="/v1/traces",status="200"} 2
# HELP coding_sh_ingest_events_total Ingested events by project and result.
# TYPE coding_sh_ingest_events_total counter
coding_sh_ingest_events_total{project="team",result="inserted"} 26
coding_sh_ingest_events_total{project="team",result="duplicate"} 17
coding_sh_ingest_events_total{project="team",result="conflict"} 1
coding_sh_ingest_events_total{project="team",result="rejected"} 2
coding_sh_queue_events 0
coding_sh_writer_lock_held 1
```

Without a valid read credential: 401 `{"error":"missing or invalid read key","status":401}` with
`WWW-Authenticate: Bearer` (or `Basic realm="coding.sh"` when basic auth is configured).

## Viewer

### `GET /`, `GET /index.html`

The viewer page (HTML, also `HEAD`). Auth: read key or basic auth. A `GET` that sends
`Accept-Encoding: gzip` gets the page gzipped; the answer says `Vary: Accept-Encoding` either way.

`/?t=<read key>` trades the key for an `HttpOnly; SameSite=Strict` cookie named `csh_rk` and
redirects to `/`, so the key leaves the address bar. The exchange happens when:

- the browser opened the link itself (address bar, bookmark, another app) or from the same site;
- the client sends no `Sec-Fetch-Site` header, such as curl.

A link followed from another site gets a page with one button instead, which posts the key to `/`.

Behind a TLS proxy with `CODING_SH_TRUST_PROXY=1`, a request with `X-Forwarded-Proto: https` gets
the cookie as `__Host-csh_rk` marked `Secure`, and every answer carries
`Strict-Transport-Security: max-age=31536000`. Plain HTTP keeps the `csh_rk` name, and either name
is accepted.

```sh
curl -sS -i "$CSH/?t=$READ_KEY"
```

```text
HTTP/1.1 302 Found
Set-Cookie: csh_rk=csh_rk_…; HttpOnly; SameSite=Strict; Path=/
Location: /
```

A missing or wrong key gets a 401 HTML page that explains how to sign in, with
`WWW-Authenticate: Basic` when basic auth is configured. Other methods get 405.

### `POST /`

The sign-in form. The body is `application/x-www-form-urlencoded` with `t=<read key>`, at most
4 KB. A right key gets the same cookie with a 303 to `/`; a wrong one gets the 401 page. A request
whose `Origin` is not the viewer's, or that a browser marks as from another site, gets 403.

```sh
curl -sS -i "$CSH/" --data-urlencode "t=$READ_KEY"
```

The page arrives with the first sessions page drawn as rows, so the list shows before its script
runs, and without JavaScript.

It also embeds the responses the page asks for first in a `<script type="application/json"
id="boot-data">` element: `/api/sessions`, `/api/stats`, `/api/facets` and `/api/where` with their
default parameters, and the first row's session when it has 400 events or fewer.

## Read API

All `/api/*` routes take a read key or basic auth, answer JSON with `Cache-Control: no-store`, and
share these errors:

| Status | When | Body |
|---|---|---|
| 400 | a bad parameter | `{"error":"limit must be between 1 and 500","status":400}` |
| 401 | no valid read credential | `{"error":"missing or invalid token","status":401}` |
| 403 | the `Host` header is not a loopback name and not in `serve.allowed_hosts` (DNS-rebinding guard); a public bind with an empty list takes any `Host` | `{"error":"forbidden host: add it to serve.allowed_hosts (CODING_SH_ALLOWED_HOSTS)","status":403}`; `coding.sh ui`, which takes loopback names and the address it binds, sends `{"error":"forbidden host","status":403}` |
| 404 | unknown route, a session outside the key's project, or a session id with a raw `/` (the error says to send `%2F`) | `{"error":"not found","status":404}` |
| 405 | wrong method | `{"error":"method not allowed","status":405}` |

A JSON answer of 32 KB or more goes gzipped when the request sends `Accept-Encoding: gzip`, and
says `Vary: Accept-Encoding`.

Times are epoch milliseconds. `since` is inclusive and `until` exclusive, both on a session's start.

The examples use `$CSH` (the server's base URL) and `$READ_KEY` from [Basics](#basics).

### `GET /api/projects`

Project ids the server knows: `default`, every project in the config, every project named by a
configured key, and every project that has sessions in the store (so a `--role viewer` replica with
only a `*` key still lists them all). A scoped read key gets only its own project.

```sh
curl -sS "$CSH/api/projects" -H "Authorization: Bearer $READ_KEY"
```

```json
{"items":["default","support","team"]}
```

### `GET /api/sessions`

Sessions, newest first.

| Parameter | Default | Meaning |
|---|---|---|
| `limit` | 50 | 1 to 500 |
| `offset` | 0 | rows to skip |
| `cursor` | | `nextCursor` from the previous page; steadier than `offset` while data arrives |
| `project` | all | one project (`*` read keys only; scoped keys are always filtered) |
| `scope` | `all` | `top` leaves out subagent sessions |
| `parent` | | only children of this session id |
| `agent`, `model`, `flag`, `repo` | | exact match on the session |
| `since`, `until` | | start time range |
| `q` | | substring of title, id, repo, branch or model (up to 500 characters) |
| `where` | | a [`--where` query](query.md#filter-with---where), and-ed with the other filters |

```sh
curl -sS "$CSH/api/sessions?project=team&limit=1" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "items": [{
    "id": "team/triage-12", "agent": "triage-agent", "startedAt": 1793880000000, "endedAt": 1793880001200,
    "stats": {"events": 3, "turns": 1, "toolCalls": 0, "toolErrors": 0, "filesChanged": 0,
      "usage": {"inputTokens": 410, "outputTokens": 38, "costUsd": 0.001405},
      "latency": {"wallMs": 1200, "llmCalls": 1, "llmMs": 1200, "llmP50Ms": 1200, "llmP95Ms": 1200}},
    "flags": [], "model": "gpt-4o", "traceIds": ["4bf92f3577b34da6a3ce929d0e0e4736"], "project": "team", "childCount": 0
  }],
  "limit": 1, "offset": 0, "hasMore": true, "nextCursor": "1793880000000:team/triage-12"
}
```

A session that ran in a git repo has `repo`: `root` (the checkout it ran in), `head`, `branch`,
and `main` when `root` is a linked worktree, the main checkout's root. The `repo` parameter
matches `repo.root` exactly. `repo:` in `where` also matches a worktree's sessions by its main
repo's path or name.

- A worktree of a bare repo has no `main`, a bare clone kept at `proj/.git` included.
- `root` and `main` are the real path with long names, and on Windows an upper-case drive
  letter, whatever spelling the agent's working directory had. Sessions stored before this rule
  keep the spelling they had.

`childCount` is the number of subagent sessions under each row. `nextCursor` is present only when
`hasMore` is true; pass it back as `cursor` for the next page:

```sh
curl -sS "$CSH/api/sessions?project=team&limit=1&cursor=1793880000000:team/triage-12" -H "Authorization: Bearer $READ_KEY"
```

That page holds `team/chat-1`.

With `where`, rows follow the query's `sort:` (newest first without one) and pages go by `offset`;
`cursor` answers 400. A bad query answers 400 with `reason`, the 0-based `offset` of the problem
and `next`:

```sh
curl -sS "$CSH/api/sessions?where=agent:codex%20modle:x" -H "Authorization: Bearer $READ_KEY"
```

```json
{"error":"where: unknown key \"modle\"","status":400,"reason":"unknown_key","offset":12,"next":["did you mean model:?"]}
```

### `GET /api/sessions/{id}`

One session, the same shape as a list row without `childCount`. Percent-encode the id. A session
whose weights checkpoint an experiment ran also has `checkpointExperiments`: a list of
`{sha256, experiments: [{id, name}]}`. A key scoped to a project does not get it.

From `coding.sh ui`, the record also has `shortId`: the shortest reference that opens the session
from the CLI. The page's copied commands use it. `coding.sh serve` and `coding.sh ui --store` leave
it out, and the commands use the whole id.

A missing session is a 404; with `?missing=null` it is a 200 with the body `null`, which the viewer uses so
the browser logs no error for an id it cannot find.

```sh
curl -sS "$CSH/api/sessions/team%2Fchat-1" -H "Authorization: Bearer $READ_KEY"
```

```json
{"id":"team/chat-1","agent":"support-bot","startedAt":1793872800000,"stats":{"events":5,"turns":1,"toolCalls":1,"toolErrors":0,"filesChanged":0,"usage":{"inputTokens":820,"outputTokens":46,"costUsd":0.00251,"estimatedCostUsd":0.00251},"latency":{"wallMs":3000,"llmCalls":1,"llmMs":900,"llmP50Ms":900,"llmP95Ms":900,"toolMs":400,"toolP95Ms":400}},"flags":[],"model":"gpt-4o","title":"Where is order 1042?","endedAt":1793872803000,"project":"team"}
```

The fields below are grouped by topic: cost, parent and model, model switches, proxy calls, API
errors, waste and cache breaks, retrieval, verification and context hygiene, launch and forks,
hooks and redaction, memory and instruction files, unapproved actions, and tool errors and fold
errors.

**Cost.**

| Field | Meaning |
|---|---|
| `stats.usage.costUsd` | The reported or gateway-billed cost where there is one, else token counts times list price |
| `stats.usage.estimatedCostUsd` | The part of `costUsd` that was estimated (in the example, all of it) |
| `stats.usage.estimatedCostByTier` | The estimate totalled by `priceTier`. Left out when every call was standard |
| `stats.usage.estimatedCostByTokenType` | The estimate in USD by token type: `cacheRead`, `cacheWrite` (1-hour writes included), `input` (uncached) and `output`. The parts add up to `estimatedCostUsd`. Left out when there is no estimate, or when an estimated call has no split |
| `stats.duplicateUsage` (`calls`, `tokens`, `costUsd`) | Model-call usage left out of `stats.usage`. `calls` counts the calls nested in another call, whose figures the outer call took, and the copies of a response another call counts. `tokens` and `costUsd` are what was left out, such as the estimate of a call nested in a billed call, or an outer call's cost that a nested call's bill replaced |

Each estimated `llm.call` has `payload.costEstimated: true`. It adds `payload.pricedAs` when a
sibling model's price was used, and `payload.priceTier` when it was priced at batch, flex, priority,
fast, long-context or US-only rates (`batch+long-context` for both). `payload.costByTokenType` splits
its estimate by token type at the same rates, so the parts add up to `usage.costUsd`. A reported or
gateway-billed cost has no split.

A model call nested in another of the same trace (a framework's span around the provider's call)
counts once. The outer call keeps its own figures and takes the rest from the calls nested in it. A
cost a nested call reported, even $0, beats an estimate on the outer call.

A gateway's bill for a nested call, at any depth, beats the estimated or reported cost of an outer
call the gateway did not bill, even when the nested call has no usage of its own. The outer call then
takes its cost from the calls nested in it.

A call a gateway billed counts at the billed cost, without its nested calls' cost on top, and adds
the bills of the calls nested in it, except a bill for its own generation. When it carries no usage
of its own, it counts their tokens. A bill of $0 counts as $0 when the call has a cost of its own or
calls nested in it.

When a call nested in a billed call carries its generation id, as the response id of a call with
usage or as a bill's, the bill is that call's, as when a gateway's generation id is on a wrapper and
on its last step.

Such a bill covers the call that carries its generation and the calls nested in it, and replaces
the cost of each call between the two, as a bill nested in them would. The other nested calls keep
their costs.

Two calls that share a response id, directly or through other calls, are copies of one response: one
counts, and the others are left out with the calls nested in them.

A generation id a gateway billed a call for is one of its response ids, unless a billed call above
it has that generation. So two calls billed for one generation are copies when no billed call above
either of them has it.

When one of two calls with one id is nested in the other, at any depth, they are one response seen at
two levels, as when a gateway's generation id is on a wrapper and on its last step, and neither is a
copy. Two calls where neither is nested in the other are copies, also when both are nested in a call
with that id.

Of two copies, the one checked first counts, unless the other ranks higher: a billed call, or one
with a billed call nested in it at any depth, ranks first, then a call a bill above it covers, then
a call whose cost such a bill replaces, then any other.

A copy checked later that is nested in neither level of a response seen at two levels is left out,
whatever its rank.

Calls are checked in time order, but a nested call is checked after the call it is nested in,
whatever their times, so one left out with a copy makes no later call a copy. Calls that came before
the call they are nested in wait for it, and are checked right after it, in time order.

A call is not checked for copies when the nearest model call above it that carries usage or a
gateway bill has usage of its own. It counts within that call as above, or is left out with it, and
its response id makes no later call a copy.

A billed call with no usage of its own is not checked for copies by its ids, which are often its last
step's, and makes no other call a copy: the calls nested in it are checked instead. With none, it has
no tokens, and a gateway bill counts once per generation, as below.

A gateway bill linked to two copies of one call, such as the proxy's copy and the agent's own
record, counts once.

Token totals (`stats.usage`, `stats.duplicateUsage` and a phase's `tokens` in `/outline`) skip a
token count that is not a whole number from 0 to 2^53 - 1, as the estimate does: one below 0, a
fraction, or one too large to read exactly. So do `stats.cacheBreaks`, `stats.inheritedTokens`,
a model switch's `extraUsd` and the context size the `no-progress` derail reads.

When a call's input, cache read or cache write count is skipped, its size can be too low, so the
derail does not measure the context's growth from that call, and that call does not lower the size
the context reached.

An adapter reads a token count that is not a whole number from 0 to 2^53 - 1 as missing before it
works out another count, such as the uncached input. A sum skips it and keeps the rest. The proxy
and OTLP do the same when a call arrives and never read a stored call again, so one an older
coding.sh stored keeps the counts it worked out.

**Agent and host.**

| Field | Meaning |
|---|---|
| `agent` | The agent that ran: `claude-code`, `codex`, … A session a host app drove keeps the agent it ran |
| `host` | The host app that drove the agent: `t3code` for a T3 Code thread. Absent when no host drove the session, and for a T3 thread that never reached a provider (its `agent` is `t3code`). `agent=t3code` and `agent:t3code` match a session whose `agent` or `host` is `t3code` |
| `provider` | The agent a host app ran, the same as `agent` when `host` is set. Kept for older readers |

**Parent and model.**

| Field | Meaning |
|---|---|
| `parent` | Set on a child session: `sessionId`, plus `eventId`, `subagentId` and `type` when known |
| `parent.type` | The subagent type (`explore`, …), or `"harness"` for an agent started by another agent's shell tool (`codex exec` from Claude Code's Bash tool) |
| `parent.workflowId` | Set on a workflow agent: the id of the run that started it. Its agents form one work item |
| `parent.workflowName`, `parent.phase`, `parent.label` | The workflow's name, the agent's phase and its label, when the run names them |
| `stats.failedSubagents` | Subagents this session started that failed, oldest first, the 20 latest. Each has `subagentId`, `at` (ms), and `sessionId` (the subagent's session) and `description` (its task, up to 120 characters) when known. A subagent failed when its `subagent.end` has `ok: false`, or when the `Agent`, `Task`, `spawn_agent`, `invoke_agent` or `run_subagent` call that started it ended with an error. A stopped one does not count: a call that was stopped, or an end with `interrupted: true`, with text that says it was interrupted, or with a `status` or `stopReason` of interrupted, cancelled, canceled, declined, aborted, stopped, killed, rejected or rejected-by-user (in any case, and with `_` or a space for `-`). `coding.sh work` puts the item in Failed and names them. Absent when none failed |
| `model` | The model that made most of the main-thread model calls (calls without a `subagentId`; the earlier one on a tie), else the last model any event named |
| `stats.models` | Model calls per model, subagent calls included (`{"claude-sonnet-5-5": 3, "claude-sonnet-5": 2}`). Absent when one model or none made them |
| `stats.modelSwitch` | The session's first model switch, described below |

A harness link named by the child's hook (`spawnedBy`) has no `eventId`. It is set only when that
session is in the store and was open when the child started, and the child's `session.start`
payload does not carry it.

**Model switches.** `stats.modelSwitch` (`from`, `to`, `at`, `trigger`) is the last call on `from`,
then the first call on `to` at `at`, in the same scope (the main thread, or one subagent). A change
is a switch when:

- the agent recorded a fallback for it,
- it is inside a subagent (a Claude Code subagent's own session included), or
- the main thread handed over: every main-thread call on `from` came before the first call on `to`.

Without a trigger or a record, each main-thread model needs at least two calls. So a helper model's
single call before or after the others (a title) is not a switch, and a helper model whose calls run
between the main model's never is. A switch and back is one switch.

| Field | Meaning |
|---|---|
| `trigger` | `fallback` for a recorded fallback (with `reason`, such as `overloaded` or `refusal`); `refusal` or `error` when the last call on `from` stopped on a refusal or failed; `command` when a `/model` command came right before the first call on `to`; absent otherwise |
| `subagent` | `true` when the first switch was in a subagent |
| `count` | The number of switches, when there was more than one |
| `switchedCalls` | Calls that ran on a model a switch moved to, until the scope went back |
| `extraUsd` | What those calls cost at their model's list prices, minus the same tokens at `from`'s list prices (standard rates, so negative when the other model is cheaper). Absent when either model has no price |

- A switch adds the `model:switch` tag to `flags`.
- Claude Code's `model_fallback` and `model_refusal_fallback` transcript records become a `notification` with `payload.kind: "model.fallback"` and add the `model:fallback` tag.
- A call whose `payload.stopReason` is `refusal`, `content_filter` or `safety` (any case) adds the `refusal` flag.
- Calls logged by `coding.sh proxy` count here only in a session with no other model calls, as they do for usage.

**Proxy calls.** Model calls logged by [`coding.sh proxy`](../how-to/capture-with-proxy.md) have
`source: "proxy"`. Their payload adds these fields. `reasoningEffort` through `compaction` appear when the request or
response has them, and `parentSessionId` through `upstreamAuth` when the client names them.

| Field | Meaning |
|---|---|
| `provider`, `api` | `api` is `messages`, `count_tokens`, `chat` or `responses` |
| `statusCode`, `stream`, `ttfbMs`, `ttftMs`, `stopReason` | The answer's status, whether it streamed, time to first byte and to first token, and the stop reason |
| `systemHash`, `toolsHash` | 16 hex characters each |
| `toolNames`, `toolCount`, `messageCount` | The request's tools and messages |
| `prompt` | The last user message, clipped |
| `linkedBy` | How the call found its session: `header`, `metadata`, `previous-response` or `conversation` |
| `rlRequestsRemaining`, `rlTokensRemaining`, … | Rate limits, when the API sent them |
| `errorClass` | On failure; values below |
| `requestRef`, `responseRef` | The stored request and response blobs. Absent in `metadata` mode |
| `requestPaged` | `true` when the request's messages are stored in blocks, not inside the request blob (`show <session>#<n>` puts them back) |
| `reasoningEffort` | From `reasoning.effort`, `reasoning_effort` or `output_config.effort` |
| `serviceTier`, `speed` | The response's value, else the request's. `requestedServiceTier` when the request asked for another tier |
| `thinkingBudget` | The request's thinking budget |
| `compaction` | `true` on a call that compacted the conversation (Codex's `/responses/compact`, or a `compaction` block or output item) |
| `parentSessionId` | Named by the client: the session that started this one. For a Claude Code subagent, whose calls go to `<session>:sub:<agentId>`, the parent's |
| `agentId`, `parentAgentId`, `agentType` | Named by Claude Code |
| `forkedFromSessionId`, `subagentKind` | Named by Codex |
| `accountHash` | 16 hex characters of the sha256 of the account id |
| `upstreamAuth` | CLIProxyAPI's credential index |
| `gateway` | The gateway's id (for example `cliproxyapi`), when the upstream the call went on to is a known gateway. It tags the session `gateway:<id>` |

A session seen only through the proxy takes its `parent` from its calls' `parentSessionId`. When the
session also has model calls from the agent's transcript or OpenTelemetry, those count toward
`stats` and the proxy's copies are detail only. Failed proxy calls count either way.

**API errors.**

| Field | Meaning |
|---|---|
| `stats.llmErrors` (`count`, `statusCode`, `error`, `unresolved`, `lastStatusCode`) | `llm.call` events with `ok: false` or a status of 400 or more, and API `error` events, with the first failure's status and error. `unresolved` is `true` when no model call that worked, reply or tool call came after the last failure, and absent otherwise. `lastStatusCode`, set only with `unresolved`, is the status of the failures it never got past: the last of them that had one, in a status field or written as `API Error: 400`. A Claude Code reply that only shows the API error does not count as getting past it. Absent when none failed |

`errorClass` is one of `rate_limit` (429), `overloaded` (529), `auth` (401, 403),
`too_large` (413), `timeout`, `server` (other 5xx), `invalid_request` (other 4xx), `network` and
`api`.

Each API error Claude Code retried (a transcript's `api_error` line) is an `error` event with
`source: "api"`. A backfill also keeps what the transcript records about it:

| Field | Meaning |
|---|---|
| `statusCode`, `errorType` | The HTTP status and the API's error type (`rate_limit_error`, `overloaded_error`, …) |
| `errorClass` | As above |
| `rateLimitType` | The limit that was hit, such as `seven_day` or `five_hour` |
| `resetsAt` | When the limit resets (ms) |
| `retryAfterMs` | How long Claude Code waited before the next attempt |
| `retryAttempt`, `maxRetries` | Which attempt this was, out of how many |

A weekly-limit stall then reads as hundreds of `rate_limit` errors on `seven_day`, not as one
transient error.

The `api-stall` flag marks a session that the model API held up: rate limits, an overloaded API,
server errors or lost connections. It counts the failed model calls and API `error` events that
are one of these:

- a rate limit or an overload: status 429 or 529, error class `rate_limit` or `overloaded`, or a
  message that names a rate limit, an overload or a usage limit;
- an outage: any other 5xx status or 408, or error class `server`, `network` or `timeout`;
- with no status, a message or error type that names a server error or a lost connection, such as
  `api_error`, `Connection error`, `ECONNRESET` or `ENOTFOUND`;
- with no status, a message that holds a 5xx or 408 status, such as the TypeScript SDK's
  `HTTP 500: <detail>`, Claude Code's `API Error: 503 <detail>` or OpenCode's `"statusCode":500`.

The session is flagged when:

- there are three or more of them,
- their `retryAfterMs` add up to a minute or more,
- one was the last retry allowed (`retryAttempt` reached `maxRetries`), or
- no model call, reply or tool call came after the last one.

The agent's own record (a transcript, hook or SDK events), its OTLP spans, its OTLP logs and the
proxy can each record the same failed attempt. Each counts its errors and waits apart, and the most
any one saw counts, so an attempt counts once. One 429 or 500 that a retry got past does not flag.
A 400, an auth error or a refusal does not count.

`coding.sh work` counts a session with `api-stall` as failed only when `stats.llmErrors.unresolved`
is set: a session that got going again after the errors did not fail on them. The item's cause names
`stats.llmErrors.lastStatusCode`, such as "api 400" for a bad request after a 529 storm it got past.

The `llm-error` flag marks a session whose last failed model call it never got past: a failed
`llm.call` or an API `error` event that `api-stall` does not count, with no model call,
reply or tool call after it. A failed call shows in `show` with its status and error, and counts in
`stats.llmErrors`.

The `tools:unseen` tag marks a session whose source records model calls only: every event came from
the proxy, or from an SDK call outside `trace()`. Its tool count is unknown, not 0, so `sessions`
prints `-` under TOOLS and `show` says so on its Turns row.

The `run:trial` tag marks a session that ran as an eval, experiment, or benchmark trial
(`CODING_SH_TRIAL`). Like other colon tags it is not a failure; `is:trial` and `excludeTrials`
match it alongside legacy trial runs.

**Waste and cache breaks.** Each stat is absent when there is nothing to report.

| Field | Meaning |
|---|---|
| `stats.waste` (`duplicateFetches`, `duplicateFetchTokens`, `readOnlyCalls`) | Read-only calls that repeated an earlier call in the same context with the same result, and the tokens they sent again (output length / 4) |
| `stats.compactionRefetches` (`calls`, `tokens`, `compactions`) | Read-only calls that fetched again a result a compaction took out of the context, with no write to it in between. Each dropped result counts once. `tokens` is their output length / 4, and `compactions` counts the compactions they followed |
| `stats.cacheBreaks` (`count`, `lostTokens`, `extraUsd`, `byCause`) | Model calls that found the prompt cache gone: the previous prompt was over 4,096 tokens, this call read less than half of it from cache, and more than 2,048 tokens were billed again. A token count that is not a whole number from 0 to 2^53 - 1 is skipped |
| `stats.cacheBreaks.byCause` | `compaction`, `model-switch`, `idle` (5 minutes, or an hour after a 1-hour cache write) and `other` |
| `stats.cacheBreaks.byIdle` | Idle breaks by where the wait was: `wait` (one tool call in the same scope ran past the cache lifetime, such as a Bash command polling a job), `subagent` (a subagent sat idle between turns) or `away` (the main session did). Absent when no break was idle |
| `stats.cacheBreaks.extraUsd` | The cache-write (or input) price minus the cache-read price for those tokens. Left out when the model has no price; `unpriced` then counts the breaks |

- `--where cache.breaks>0`, `cache.lost` (the re-billed tokens) and `cache.cost` (`extraUsd`) query and sort on them, e.g. `coding.sh sessions --where 'cache.breaks>0 sort:-cache.cost'`.
- A session that wrote a prompt cache of at least one block over at least three turns, but read back fewer tokens than it wrote, is tagged `cache:low`.
- [`coding.sh usage --cache`](https://coding.sh/docs/cli/usage) reports the hit rate, breaks and their cost per group. `exp compare` adds the `cache breaks / run` and `cache waste / run` metrics.

**Retrieval.** `stats.retrieval` counts a session's reads, searches and web calls, and the files it
read and then edited. It is absent when the session read, searched and fetched nothing.

| Field | Meaning |
|---|---|
| `reads` | Tool calls that read a file, failed ones included |
| `filesRead` | Distinct files those reads named |
| `editedAfterRead` | Files read and then edited, by an edit tool or a shell write. Read precision is `editedAfterRead / filesRead` |
| `searches` | Tool calls that searched for or listed files |
| `emptySearches` | Searches that found nothing. Absent when none |
| `web` | Web searches and page fetches. Absent when none |
| `beforeFirstEdit` | Calls that read or searched before the first edit. Absent when the session edited nothing |

| Term | What counts |
|---|---|
| Read | A read tool (Read, `read_file`, `view`, Antigravity's `view_file_outline` and `view_code_item`), or `cat`, `bat`, `nl`, `head`, `tail`, `less`, `more`, `sed` without `-i`, `git show <rev>:<path>` or `Get-Content` |
| Search | A search or list tool (Grep, Glob), or `grep`, `rg`, `ag`, `ack`, `findstr`, `find`, `fd`, `ls`, `tree`, `git grep`, `git ls-files`, `git show <rev>:<folder>/`, `Select-String` or `Get-ChildItem` |
| Shell line | One shell tool call (Antigravity's `run_command` included, and an `exec` or `execute` call that has a `command`, as Devin's and Droid's do), split on `&&`, `\|\|`, `;` and new lines, heredoc bodies skipped. A line starts in the folder its call names (`workdir`, `cwd`, Antigravity's `Cwd`, Gemini's `dir_path` or `directory`), else the working directory. `cd`, `pushd` and `Set-Location` move where later paths resolve. A line that reads and searches counts as both |
| Pipeline | Counts as its first command, but `cat f \| grep x` is a search. A search that deletes or rewrites what it found (`find . -delete`) is neither, nor is a pipeline that hands what it printed to a command that changes files (`cat list \| xargs rm`): `rm`, `rmdir`, `mv`, `cp`, `ln`, `touch`, `chmod`, `chown`, `truncate`, `shred`, `unlink`, `sed -i`, `perl -i`, or PowerShell's `Remove-Item`, `Move-Item`, `Copy-Item`, `Rename-Item`, `Set-Content`, `Add-Content` and `Clear-Content`. A pipeline whose output goes to a file (`cat a > b`, `\| Out-File`) reads nothing, and its search is quiet |
| Empty search | A search that printed nothing, said "No matches found" or "No files found" (from a shell command, only when that is all it printed), or exited 1 with no output. grep's warnings (`grep: warning: …`) are not output, nor are counts of zero from a pipeline whose last command counts (`grep -c x`, `grep x \| wc -l`, but not `grep -c x a b \| tail -1`), nor the lines that a literal `echo` in the same command prints (`grep x src \|\| echo 'no matches'`). `grep -q` and a search whose output goes to a file are empty only on status 1. A line that also read is never empty |
| File | Keyed as in `filesChanged`: relative to the working directory when inside it. `C:\x`, `C:/x` and `/c/x` are one file |
| Subagent | Its calls count in the session whose events hold them. A Claude Code subagent is its own session |

Limits:

- An MCP tool's reads and searches do not count.
- A command coding.sh does not know as a reader (`awk`, a script) is not a read.
- `cat a b c` is one read of three files.
- A search that was stopped, or whose output was cut, is never empty.
- A failed or stopped read names no file, nor does a path that is a variable or a glob.
- A failed shell line keeps a file unless an error names its base name whole: an error about `data.ts` keeps `a.ts`, and one about `lib/a.ts` also drops `src/a.ts`.
- A `cd` in a subshell moves the rest of the line too.
- A `git show` path resolves from the call's directory, not the repository root.
- Case counts past the drive letter: `A.ts` and `a.ts` are two files.
- A path that starts with `~` stays as written, so it never matches an edit.
- A shell line that writes a file and then reads it (`echo x > a.ts && cat a.ts`) counts the read first: the file counts as read and then edited.
- Copilot CLI's `view` of a folder counts as a read.
- When more than 256 calls are open at once, the oldest is no longer followed to its end: if it fails, its file still counts as read, and if it finds nothing, it is not an empty search.

[`coding.sh show`](cli.md#codingsh-show) prints one line, such as
`Retrieval  42 reads of 12 files (4 later edited), 18 searches (3 found nothing), first edit after 31 reads and searches`.
`coding.sh stats --json` adds totals over a window: see [`GET /api/metrics`](#get-apimetrics).

**Launch and forks.**

| Field | Meaning |
|---|---|
| `stats.launch` | `headless` for a session run without a person at the keyboard (`claude -p`, the Claude Agent SDK, `codex exec`, Codex as an MCP server), `interactive` for a terminal or IDE session. From Claude Code's `entrypoint` and Codex's `originator` and `launch` ([details](../ADAPTERS.md)). A T3 Code thread whose first prompt a person sent is `interactive`, whatever its agent's start says (T3 Code's `host-link` notification carries `launch`), unless another agent's import reads its session (OpenCode, Cursor, Pi). Absent when the start does not say. Used by `--where launch:headless` and `--facets launch` |
| `stats.inheritedTokens` | On a Claude Code fork subagent (`subagent_type: "fork"`): the tokens of the parent's context it started with, the prompt and output of the parent's call that started it. A token count in that call that is not a whole number from 0 to 2^53 - 1 is skipped. Absent for other sessions, and when no tokens are counted |

- A fork subagent's session holds only its own model calls, so the parent's calls count once, in the parent. The fork's reads of the inherited context from the prompt cache count in its `usage`.

**Hooks and redaction.**

| Field | Meaning |
|---|---|
| `stats.hookContext` (`count`, `tokens`, `bySource`) | Texts hooks added to the model's context (Claude Code), and their size in tokens (characters / 4). Absent when no hook added context |
| `stats.hookContext.bySource` | Whose hook it was: `plugin:<name>`, `plugin` (a plugin not installed where the session was parsed), `settings` (a hook in a settings file) or `unknown` (the agent recorded no command). Each source adds a `hook:<source>` tag, such as `hook:plugin:terse` |
| `stats.redactions` | Values redaction replaced before storage, by rule kind (`{"anthropic-key": 1, "password": 2}`). Never holds the values. Absent when nothing was redacted |

- Redaction counts per event are in `payload.redactions`, which metadata mode keeps. A tool output moved to a blob counts what was redacted inside the blob.
- A vendor token kind adds the `secret:exposed` tag to `flags`.
- A vendor-shaped value that is plainly made up counts as `placeholder-key`, which adds no tag: a published example key, EXAMPLE, test or stub after the prefix, a repeated character or chunk, or eight consecutive characters.
- Events stored before redaction counting existed are counted from the `[redacted:<kind>]` markers in their payload.

**Memory and instruction files.** `stats.memoryUse` lists the memory and instruction files the
session's events name (AGENTS.md and the other agents' instruction files, Claude auto-memory, rules,
skills). It is what `coding.sh harness audit` counts.

| Field | Meaning |
|---|---|
| `use` | `loaded`, `read` or `wrote` |
| `path`, `ts` | The file's absolute path, and the last time of that use |
| `skill`, `by` | Instead of `path`, for a skill an event names without a path: its name, and `tool` (a Skill tool call) or `harness` (the agent's own record of loaded skills) |

- Files the agent loads at start without an event are not in it.
- It is absent when the events name none, and metadata sinks do not get it. See
  [Memory and instruction files](../guides/explore.md#memory-and-instruction-files).

**Unapproved actions.**

| Field | Meaning |
|---|---|
| `stats.unapprovedActions` (`count`, `byKind`, `first`) | Destructive or paid commands the agent ran after a user turn that did not approve them (the `unapproved-action` flag; rules in [concepts](../concepts.md)). Absent when there were none. `--where unapproved>0` lists those sessions |
| `stats.unapprovedActions.byKind` | `rm-rf`, `git-reset-hard`, `git-clean`, `git-discard`, `git-push-force`, `db-drop`, `forced-subcommand`, `data-dir` and `paid` |
| `stats.unapprovedActions.first` | `kind`, `command` (whitespace collapsed, at most 200 characters), `at` (ms), and `afterError: true` when a tool call had failed since the user's turn |

**Waiting.**

| Field | Meaning |
|---|---|
| `stats.waiting` (`kind`, `at`, `toolUseId`, `text`) | What the session waits on from the user when its events end. `coding.sh work` puts the session's item in "blocked on you" or "your turn" from it ([`coding.sh work`](cli.md#codingsh-work)). Absent when nothing waits |
| `stats.waiting.kind` | `permission` (a live hook notification asked to approve a tool call: Claude Code's `permission_prompt`, Devin CLI's `PermissionRequest` or Gemini CLI's `ToolPermission`; or T3 Code's store has an approval pending), `question` (an open question tool call, or a question T3 Code's store has pending), `plan` (an open plan-approval call) or `turn` (the main thread's turn ended in a session launched interactively, so it waits for the next prompt) |
| `stats.waiting.at` | When the wait started (ms) |
| `stats.waiting.toolUseId` | The open call it waits on. Absent for a turn wait, for a permission prompt that came before its call started, for an agent whose calls have no ids (Devin CLI), and for a T3 Code request |
| `stats.waiting.text` | The prompt, question or plan, redacted, whitespace collapsed, at most 300 characters |
| `stats.endInferred` | `true` when `endedAt` is the last event seen, not a session end: a session known only from a transcript with no end marker, or a conversation-keyed OpenTelemetry or SDK session. It may still be running. Absent when the end is real or there is no end |

**Waits.** How often and how long the session waited on the person, and on what. Each wait counts
from its start to its end, by kind. A prompt the person sends while the main thread's turn runs is a
steer; stopping the turn (Esc) is not.

| Field | Meaning |
|---|---|
| `stats.waits` (`count`, `ms`, `medianMs`, `byKind`, `open`, `agent`, `steers`, `capped`) | Absent when the session never waited on the person and nobody steered. `coding.sh show` prints it on one line, and `coding.sh stats --json` sums it over the window. On a store without a session-stats query it stops at 100,000 sessions and says `truncated: true` |
| `stats.waits.count`, `stats.waits.ms` | The waits and their time, answered or not. Each wait counts 12 hours at most |
| `stats.waits.medianMs` | The median wait across all kinds, when `count` is over 1 (over each kind's first 500 waits) |
| `stats.waits.byKind` | The same by kind, each with `count`, `ms`, `medianMs` (when `count` is over 1; over the first 500 waits) and `open`. Kinds: `permission` (a permission prompt, until its call ends; a T3 Code approval, until it is resolved), `question`, `plan`, `request` (another request from a host app, such as T3 Code's secret and link requests) and `turn` (the main thread's turn ended, until the person's next prompt; not in a subagent) |
| `stats.waits.open` (`count`, `ms`) | Waits nobody answered: still open at the last event (counted up to it), or ended by the session's end or a resume. They are in `count` and `ms` |
| `stats.waits.agent` (`count`, `ms`) | Turn waits an agent ended, not the person: a prompt an agent made, or the agent going on by itself. They are not in `count` and `ms` |
| `stats.waits.steers` | Prompts the person sent while the main thread's turn ran |
| `stats.waits.capped` | Waits longer than 12 hours, counted as 12 hours |

What ends a wait:

- A permission, question or plan wait ends when its call ends, whatever the answer, so a permission
  wait includes the time the call ran.
- A wait on a call that never ends lasts until the next call or turn end on its thread.
- The person's prompt on the main thread ends every wait still open there, the turn wait among them.
- A T3 Code approval, question or other request also ends when T3 Code marks it resolved.
- An agent's prompt ends a turn wait, which then counts in `agent`: a task notification, a delegated
  result, a message from another thread, or a prompt marked `from: "agent"`.
- So does the agent going on by itself, with a call or reply more than 5 seconds after its turn
  ended. That wait counts up to the call or reply.
- A prompt in a subagent's thread comes from its parent and ends no wait. A subagent's own waits
  count in its own session.

Limits:

- A resume, as Claude Code's live hook reports it, ends the open waits at the last event before it,
  as unanswered.
- Where nothing marks a resume, as in a transcript or T3 Code's store, a wait in a session picked up
  days later counts 12 hours.
- Waits on different threads at the same time each count.
- A T3 Code approval and the live hook's permission prompt for one call count as one wait. They
  join when the approval is asked on the prompt's thread up to 5 seconds before it, or while it is
  open.
- An approval and a prompt stay apart when the approval is for another kind of call: a command
  approval joins no file edit or read, a file-change approval no read, and a file-read approval no
  command or edit.
- A T3 Code question joins a question or plan still open on its thread.
- Permission prompts come from live hooks and T3 Code's store. A session read only from its
  transcript has none; its questions, plans and turns still count. A transcript's quiet markers end
  no wait.
- Turn waits, steers and `agent` need a session launched interactively; one with no launch mode has
  none.
- In a T3 Code thread whose session another agent's import reads (OpenCode, Cursor, Pi), an agent's
  prompt counts as the person's.
- T3 Code's v1 store does not say which messages an agent made.
- In a T3 Code thread read from a Codex or Claude Code transcript, a prompt is an agent's when the
  store message with its text, sent at most 5 seconds after it, is an agent's.
- A hook's live copy of such a prompt is matched by time instead, so the person's prompt within 5
  seconds of it may count as the agent's.
- A prompt whose text T3 Code changed before sending matches nothing and counts as the person's.
- For other agents, only task notifications and T3 Code's delegated-task notices are told apart, by
  their text.
- A session read from a Claude Code transcript shows no steers: there, each prompt ends the turn
  before it.
- A permission prompt in a subagent counts in its parent's session when the hook does not name the
  subagent.
- With `capture.mode = "metadata"` no prompt text, `from` or `source` is stored. An agent's prompt,
  or stopping a turn, counts as the person's, and a compaction ends open waits as a resume does.
- In that mode `request` stays empty: T3 Code's other requests count as permission prompts or
  questions.

**Pull requests.**

| Field | Meaning |
|---|---|
| `stats.prs` (`url`, `repo`, `number`, `state`, `at`) | The pull requests the session's own tool calls opened, merged, closed or linked, oldest first: every one it opened, merged or closed (up to 500), and the 20 it linked last. Read from what the calls ran and printed, with no network call. `coding.sh work` names them on the session's item. Absent when the session touched none |
| `stats.prs.state` | `opened` (`gh pr create` printed the URL, or `gh pr reopen` ran), `merged` (`gh pr merge`, not an `--auto` merge still queued, or gh printed that it merged), `closed` (`gh pr close`) or `linked` (a host tool linked or watched it, such as T3 Code's `link_pull_request`, another `gh pr` command named it, or a push printed its URL). A PR URL that only appears in a call's output, such as release notes or a PR body, links nothing. The last state the session saw wins, but `linked` never replaces another state |
| `stats.prs.own` | `true` on a PR the session pushed to (the push printed its URL) or linked to its own thread with T3 Code's `link_pull_request`: the PR carries its work, so `coding.sh work` counts its merge as the work landing. Absent otherwise, and on a PR it only viewed or watched |
| `stats.prs.repo`, `stats.prs.url` | `owner/name` and the PR's page, from the URL, `--repo`, or the repo the session pushed to. Absent when the session named the PR by number only |
| `stats.prs.at` | When the session last changed or saw it (ms) |

**Turns by model, file edits and shell commands.** What `coding.sh stats --scorecard` adds up
([compare models](../how-to/compare-models.md)).

| Field | Meaning |
|---|---|
| `stats.turnsByModel` | The session's turns by the model that ran each one: the model that made most of the turn's main-thread calls, the first one called on a tie. It counts the agent's own calls, else the copies its OTLP logs carry, else the proxy's. A turn with no model call counts under the session's model, or `""` when it has none. Only in top-level sessions launched interactively. Absent when the session has no prompt |
| `stats.turnsByModel.<model>.turns` | Prompts, each with the work until the next one. A prompt sent while a turn runs starts a new turn |
| `stats.turnsByModel.<model>.replied` | Turns the person answered with a prompt that has text. Absent when zero |
| `stats.turnsByModel.<model>.pushback` | Of the replied turns, the ones whose next prompt names one of four kinds of pushback: `intent`, `undo`, `redo` or `broken`. A prompt takes the first of these kinds, in this order, that it matches in its first 400 characters. Other corrections name no kind and are not counted. Absent when none |
| `stats.turnsByModel.<model>.cancelled` | Turns the person stopped. coding.sh reads a stopped turn only from Claude Code, Codex, OpenCode, Cursor and Pi captures. Absent when zero |
| `stats.turnsByModel.<model>.cancelNotRecorded` | Turns whose capture records no stopped turn: another agent's, a T3 Code thread built from T3 Code's own store, whatever agent ran it, or a Claude Code turn whose prompt has no text (`capture.mode = "metadata"`) or came from its OpenTelemetry export. On hook capture, also a Claude Code turn whose end the hooks have not seen, such as one still running or one stopped just before the session ended. `cancelled` does not count them. Absent when zero |
| `stats.turnsByModel.<model>.durationsMs` | Each turn's time (ms), from its prompt to the end of its last work on any thread, waits on the person included. Up to 500. Absent when no turn did work |
| `stats.edits`, `stats.shells` (`calls`, `failed`) | File edit calls and shell calls that ended, and how many failed for real, by the rule `stats.toolErrors` uses. A call two capture paths recorded counts once. `failed` is absent when zero, and each field when no such call ended |

**Verification and proof loops.** `stats.verification` tracks mechanical checks (tests, typecheck,
build, lint and formal proof checkers), unverified edit streaks and formal proof progress. Absent
when the session had neither file edits nor verification checks nor proof activity.

| Field | Meaning |
|---|---|
| `checks`, `passed`, `failed` | Mechanical verification runs and their pass and fail counts |
| `maxUnverifiedEdits` | Longest consecutive streak of file edits with no mechanical check in between |
| `unverifiedTailEdits` | File edits after the last mechanical check, or total edits when no check ran. Absent when zero |
| `medianCheckMs` | Median check duration (ms) across checks with a valid duration. Absent when none |
| `proof` | Present only when formal proof files or proof checkers appear (`lean`, `rocq`, `dafny`, `verus`, `isabelle`, `tla`, `tlc`) |
| `proof.langs`, `proof.checks`, `proof.passed`, `proof.failed` | Sorted unique proof languages seen and proof checker outcomes |
| `proof.escapeAdded`, `proof.escapeRemoved`, `proof.escapeRemaining` | Escape hatches (`sorry`, `Admitted`, `axiom`, `assume`, ...) added, removed and remaining across proof diffs. Each absent when zero |
| `proof.oscillatingChecks` | Consecutive repeated failing proof checks with the same normalized file and error signature. Absent when zero |
| `proof.wholeProjectChecks` | Bare whole-project proof builds (`lake build` with no target, bare `dune build`, ...) where targeted checks exist. Absent when zero |

**Context hygiene.** `stats.contextHygiene` tracks long-horizon context degradation and
supervision risk, complementing `stats.compactionRefetches`. Absent when every counter is zero and
supervision risk is low.

| Field | Meaning |
|---|---|
| `compactions` | Context compaction events seen. Absent when zero |
| `postCompactionFailedRepeats` | Failed commands or edits from before a compaction repeated after compaction. Absent when zero |
| `deadEndStreak` | Longest consecutive streak of real failed tool calls without recovery, recorded when 2 or more |
| `failedOutputChars` | Total characters of real failing tool output injected into context. Absent when zero |
| `supervisionRisk`, `riskReasons` | `medium` or `high` supervision risk with machine-readable reasons (`unverified-edits`, `tactic-oscillation`, `post-compaction-repeats`, `dead-end-loop`, `compaction-churn`). Both absent when risk is low |

`compaction-churn` needs a close compaction or many re-reads. Compactions spaced out across a long
session are counted but are not risk on their own.

- A compaction, automatic or manual, is close when it comes less than 3 minutes after the previous
  one in the same thread or subagent, or fewer than 15 tool calls and less than 15 minutes after it.
- Many re-reads means 3 or more per compaction in `stats.compactionRefetches`.
- Three close compactions, or a close compaction together with many re-reads, make it `high`.

**Prompt attribution.** `stats.prompt` (`{name, version?}`) holds the prompt template attributed to the session from `session.start` or `llm.call` (`promptName`/`prompt_name`, `promptVersion`/`prompt_version`, or OTel `coding_sh.prompt.*`, `langfuse.observation.prompt.*`, `gen_ai.prompt.*`). Absent when unset.

**Tool errors and fold errors.**

| Field | Meaning |
|---|---|
| `stats.filesChanged` | Distinct files the session changed, by path relative to its working directory. Each `file.change` event counts, and so does each file a finished shell call wrote (rules below) |
| `stats.toolErrors` | Tool calls that really failed |
| `stats.benignToolErrors` | Non-zero exits that are not errors: a shell search that found nothing (`grep`, `rg`, `git grep` and the like exiting 1 with no output), a probe that answered no (`test -f`, `which`, `command -v`), and a `diff`, `cmp` or `git diff --exit-code` that found differences. Absent when zero |
| `stats.interruptedToolCalls` | Calls the user or the agent stopped (exit 130, or an interrupted result). Absent when zero |
| `stats.foldError` | Set when coding.sh could not fold the session's stored events into its stats, a coding.sh bug, not the agent's. The text is the error, at most 500 characters. Absent when the fold worked |

- A session with `stats.foldError` holds only what the events say directly: the agent, the first and last event times, the cwd and `stats.events`, plus the `fold:error` tag. `coding.sh ingest` folds it again, and `coding.sh doctor` counts these sessions.
- The benign and interrupted rule also decides `repeated-tool-failure`, which only counts real failures, and each phase's `toolErrors` in the outline.
- A shell call writes a file when its command names it as the target of `>`, `>>`, `tee`, `sed -i`, `perl -i`, `truncate`, `cp`, `mv` or `git checkout|restore -- <path>`.
- A shell call is a call to any agent's shell tool, Antigravity's `run_command`, Droid's `Execute` and Devin's `exec` included. Their commands count the same for these stats, `unapprovedActions`, `test-tamper` and [commit attribution](../how-to/attribute-commits.md).
- PowerShell's `Set-Content`, `Add-Content` and `Out-File` count too. A file written both by an edit tool and by a shell call counts once.
- A relative path resolves from the folder the call names (`workdir`, `cwd`, Antigravity's `Cwd`, Gemini's `dir_path` or `directory`) and any `cd` before it.
- In a working directory on a Windows drive, `C:\x`, `c:/x` and Git Bash's `/c/x` are one file, named by an edit tool or by a shell call.
- Reads, deletes, `/dev/null`, paths with a variable or a glob, and paths outside the working directory (`/tmp`, `~`) do not count.
- Neither does a call the user stopped or turned down, nor a script that writes files without naming them in the command (`python fix.py`).

Three `notification` kinds carry the events behind these stats:

| `payload.kind` | Fields |
|---|---|
| `model.fallback` | `from`, `to`, `trigger`, `direction`, `text` |
| `fork` | `toolUseId` (the parent's Agent call) and `inheritedTokens` |
| `hook.context` | `hookEvent`, `hookName`, `hookSource`, `command`, `chars`, `tokens` and `text` (clipped). Metadata mode keeps only `hookEvent`, `hookSource`, `chars` and `tokens` |

Two more `notification` kinds record weight edits and the file they were saved to. The Python SDK's `coding_sh.weights_edit()` and `coding_sh.weights_checkpoint()` and the TypeScript SDK's `weightsEdit()` and `weightsCheckpoint()` send them, and any client can post them to `/v1/ingest`. Redaction runs on `tensor` and `note` like on any payload.

| `payload.kind` | Fields |
|---|---|
| `weights.edit` | `tensor` (string, the tensor's name), `shape` (array of non-negative integers, at most 16), `changed` (integer, the weights that differ, at most the product of `shape`), `l2` (number >= 0, the L2 norm of edited minus base), `maxAbs` (number >= 0, the largest absolute value of that change), `baseSha256` and `editedSha256` (64 lowercase hex characters, the tensor's hash before and after) and `note` (string, optional) |
| `weights.checkpoint` | `sha256` (64 hex characters, the SHA-256 of the saved weights file: the value you give to `exp run --weights`), `baseSha256` (optional, the SHA-256 of the file the edits started from) and `note` (string, optional) |

| Field | Meaning |
|---|---|
| `stats.weightEdits` (`events`, `tensors`, `weightsChanged`, `checkpoints`) | Weight edits the session recorded: how many, how many distinct tensor names, and their `changed` counts added up (a weight two edits changed counts twice). `checkpoints` lists the distinct `sha256` of its `weights.checkpoint` events in the order they arrived, at most 16. Absent when the session recorded no edit and no checkpoint. `tensors` is absent when no edit kept its name, and `checkpoints` when there is none. A session with a checkpoint and no edit has `events: 0` and `weightsChanged: 0` |

- A session with a weight edit gets the `weights:edited` tag. `coding.sh sessions --flag weights:edited` lists them, and `--where 'weights.changed>1000'` filters by size.
- A session with a checkpoint gets the `weights:checkpoint` tag. `--where 'weights.checkpoint:58899f90572c*'` finds the sessions that recorded a file by its hash or the start of it. A session that holds a checkpoint and nothing else is still listed.
- A checkpoint is read only when `sha256` is 64 hex characters. It is compared in lowercase, whatever case it arrived in. A `baseSha256` that is not a hash is left out and the checkpoint still counts.
- `coding.sh show`, the viewer and MCP `session_get` print one line per edit: the tensor and its shape, the weights changed out of the total, both norms, the first 12 characters of each hash and the edit's `note`.
- A shape of more than 16 dimensions is not shown, and the total is left out when the count does not fit in the shape. An edit with no readable field still gets a line.
- A checkpoint gets one line in the same three places: `checkpoint 58899f90572c ← 0496e5111097`, the first 12 characters of the file's hash and of the base file's. With no base it reads `checkpoint 58899f90572c`.
- A `note` on an edit or a checkpoint ends its line: `checkpoint 58899f90572c ← 0496e5111097 · after the layer 15 edit`.
- The session's `Weight edits` row names its checkpoints after the counts: `2 edits, 2 tensors, 66,560 weights changed, checkpoint 58899f90572c`.
- `coding.sh show` adds one `Experiments` row for each checkpoint an experiment ran with `exp run --weights`: `58899f90572c ran in edited (exp_…)`. It reads the newest 200 experiments.
- With `--json` those rows are `checkpointExperiments`, a list of `{sha256, experiments: [{id, name}]}`, absent when no experiment ran one. MCP `session_get` carries the same field.
- `GET /api/sessions/{id}` carries `checkpointExperiments` too, except for a project-scoped read key. The viewer's session header shows each experiment as a `ran in <name>` link.
- `exp show` and `exp compare` name the session from the other side: [Compare an edited model with its base](https://coding.sh/docs/experiments#weights).
- Metadata mode: the SDK leaves out `note`. A server with `capture.mode = "metadata"` also drops an edit's `tensor`, `shape` and both hashes, and keeps `changed`, `l2` and `maxAbs`.
- In metadata mode a checkpoint keeps `sha256` and `baseSha256`, the values that join it to an experiment, and loses `note`.
- OpenTelemetry in: a span or log record named `weights.edit`, sent to `/v1/traces` or `/v1/logs`, is read as the same event. Its fields are the attributes below. A malformed one is left out and the edit still counts.
- OpenTelemetry out: the `otlp` sink sends one `weights.edit` span per edit with the same attributes, as a child of the session's `invoke_agent` span. That span carries `coding_sh.stats.weight_edits` and `coding_sh.stats.weights_changed`.
- `[serve.forward]` sends the same span for an edit posted to `/v1/ingest`, and passes on a `weights.edit` span posted to `/v1/traces` as it came. An edit that arrived as a log record is not forwarded.
- In `metadata` mode the span keeps `coding_sh.weights.changed`, `.l2` and `.max_abs` only.
- A span or log record named `weights.checkpoint` is read as a checkpoint from `coding_sh.weights.sha256`, `.base_sha256` and `.note`.
- A checkpoint goes out the same way, as one `weights.checkpoint` span with those three attributes. In `metadata` mode it keeps the two hashes and drops `.note`.
- A session with a checkpoint and no edit has neither `coding_sh.stats` attribute.

| Attribute | Payload field |
|---|---|
| `coding_sh.weights.tensor` | `tensor` |
| `coding_sh.weights.shape` | `shape`, an array of integers |
| `coding_sh.weights.changed` | `changed` |
| `coding_sh.weights.l2` | `l2` |
| `coding_sh.weights.max_abs` | `maxAbs` |
| `coding_sh.weights.base_sha256` | `baseSha256` |
| `coding_sh.weights.edited_sha256` | `editedSha256` |
| `coding_sh.weights.note` | `note` |

- The caller computes the hashes and norms. Each SDK checks the values, drops an invalid edit with one warning, and never raises into the app. In Python, numpy scalars and 0-d tensors (what torch's `.norm()` returns) count as numbers.
- `weights_edit()` (Python) and `weightsEdit()` (TypeScript) return true only when the event was queued. A `note` that is not a string is dropped with a warning, and the edit is still recorded.
- `weights_checkpoint(sha256, base_sha256=..., note=...)` (Python) and `weightsCheckpoint({ sha256, baseSha256, note })` (TypeScript) follow the same rules. A `sha256` or a `baseSha256` that is not 64 hex characters drops the event with one warning.
- Both hashes are sent in lowercase. coding.sh hashes nothing: you compute the file's hash, for example with `hashlib.sha256` or `shasum -a 256`.
- `coding_sh.weights_delta()` computes `shape`, `changed`, `l2` and `max_abs` for two small array-likes in pure Python. It is a helper you call on purpose, so it raises `ValueError` on bad input.
- The TypeScript SDK's `weightsDelta()` does the same for nested arrays and typed arrays, and throws a `TypeError` or a `RangeError`.
- The server stores the payload without validating these fields, after redaction.
- A call outside `trace()` and `with_session()` (`withSession()` in TypeScript) makes a session of its own, so put a run of edits and its checkpoint inside one of them.

A missing session, or one outside a scoped key's project, gets 404:

```sh
curl -sS "$CSH/api/sessions/team%2Fchat-1" -H "Authorization: Bearer $SUPPORT_READ_KEY"
```

```json
{"error":"session not found","status":404}
```

### `GET /api/sessions/{id}/events`

A session's events in order. Parameters: `limit` (1 to 20,000, default 5,000), `offset`, and
`kinds` (comma-separated). Native-ingest ids come back as stored hashes. A page of 32 KB or more
goes gzipped when the request sends `Accept-Encoding: gzip`.

`rows=1` returns compact rows, as the viewer loads them, and adds `"rows": 1` to the body. A row
leaves out each string, number or boolean field equal to the row before's (never `id`, `ts`,
`durationMs` or `parentId`), and `"~"` lists the fields the row before has and this one does not.

When the index can read an event by id, payload strings over 240 characters are cut, ending in
`…`, and the row carries `"…": 1`; [`/api/events/{id}`](#get-apieventsid) has the event whole.
Prompts, replies, errors, subagent briefs, a changed file's path and the tool input a step is
named by stay whole.

A missing session is a 404; with `?missing=null` it is a 200 with the body `null`, as on
[`/api/sessions/{id}`](#get-apisessionsid). The viewer asks for a linked session's first events
this way, before it knows the id is there.

```sh
curl -sS "$CSH/api/sessions/team%2Fchat-1/events?kinds=tool.start,tool.end" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "items": [
    {"id": "54b366d0…", "v": 0, "sessionId": "team/chat-1", "ts": 1793872802000, "agent": "support-bot",
     "kind": "tool.start", "payload": {"tool": "lookup_order", "toolUseId": "t1", "input": {"id": 1042}},
     "source": "sdk", "project": "team"},
    {"id": "22270b1c…", "v": 0, "sessionId": "team/chat-1", "ts": 1793872802400, "agent": "support-bot",
     "kind": "tool.end", "payload": {"tool": "lookup_order", "toolUseId": "t1", "ok": true, "output": "shipped"},
     "durationMs": 400, "source": "sdk", "project": "team"}
  ],
  "limit": 5000, "offset": 0, "hasMore": false
}
```

### `GET /api/sessions/{id}/outline`

A long session at a glance: its phases (the start, each resume, compaction and long idle gap),
the first event of each local day, and its derails. `index`, `from` and `to` count events in time
order, the same order `/events` pages through.

```sh
curl -sS "$CSH/api/sessions/team%2Fchat-1/outline" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "phases": [
    {"n": 1, "kind": "start", "label": "start", "startTs": 1793872802000, "endTs": 1793876402000,
     "from": 0, "to": 1840, "eventId": "54b366d0…", "events": 1840, "prompts": 6, "toolCalls": 512,
     "toolErrors": 9, "filesChanged": 14, "tokens": 2210000, "derails": []},
    {"n": 2, "kind": "compaction", "trigger": "auto", "label": "compacted (auto)", "startTs": 1793876410000,
     "endTs": 1793880010000, "from": 1840, "to": 3600, "eventId": "9a1f03c2…", "events": 1760, "prompts": 2,
     "toolCalls": 498, "toolErrors": 31, "filesChanged": 3, "tokens": 1980000,
     "derails": [{"flag": "failure-streak", "ts": 1793877000000, "eventId": "c41e88a0…", "index": 2210,
                  "endTs": 1793877090000, "detail": "6 failed tool calls in a row (Bash)"}]}
  ],
  "days": [{"date": "2026-11-04", "ts": 1793872802000, "index": 0, "eventId": "54b366d0…"}],
  "derails": [{"flag": "failure-streak", "ts": 1793877000000, "eventId": "c41e88a0…", "index": 2210,
               "endTs": 1793877090000, "detail": "6 failed tool calls in a row (Bash)"}],
  "events": 3600,
  "turns": {"count": 8, "lengths": [412, 260, 1168, 300, 512, 220, 410, 318], "failed": [2, 4]},
  "failures": {"count": 40, "at": [655, 1902, 1904]},
  "compactions": [1840],
  "subagents": {"count": 1, "items": [{"id": "a33e97aa…", "start": 2950, "end": 3011, "type": "general-purpose", "childSessionId": "…"}]},
  "minimap": {"size": 30, "rows": [[30, 0, 12, 0], [30, 2, 14, 0]]}
}
```

The span fields come from the session's span model. A turn starts at each prompt of the main agent
(or a turn id not seen before); a subagent's events stay in the turn that ran it.

| Field | Meaning |
|---|---|
| `turns.lengths` | The number of events in each turn, so a turn's first index is the sum of the lengths before it. At most 2,000 turns, with `"truncated": true` past that |
| `failures.at` | The first 100 failed events: failed tool calls, errors, and model calls, subagents or test runs that failed |
| `minimap.rows` | At most 120 runs of `size` events, each `[events, failures, tool calls, compactions]` |

A session over 20,000 events builds its model in the background the first time: that outline has
`"spans": "building"` in place of the span fields. Sessions of 5,000 events or more keep their
model in the index, so a restarted viewer does not build it again.

### `GET /api/sessions/{id}/rows`

One page of a turn's rows, for a timeline that shows a long session without loading it.

| Parameter | Default | Meaning |
|---|---|---|
| `turn` | 0 | The turn, from 0 |
| `after` | | The last event index already shown; the page starts after it |
| `limit` | 200 | 1 to 1,000 rows |
| `fold` | | `0` shows every event |

A run of 12 or more routine events (model calls, successful tool calls, spans, notifications) folds
into one row, with its first and last three events left as rows. A fold never holds a failure, a
prompt, a reply, a compaction, a subagent's start or end, a file change or a test result.

Open a fold by asking for its range with `after=<from - 1>&fold=0`. `next`, when present, is the
`after` of the next page. A `turn`, `after` or `limit` out of range is a 400.

```sh
curl -sS "$CSH/api/sessions/team%2Fchat-1/rows?turn=0&limit=3" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "turn": {"n": 0, "start": 0, "end": 4, "ts": 1793872800000, "endTs": 1793872803000, "tools": 1, "calls": 1,
           "failures": 0, "subagents": 0, "compactions": 0, "prompt": "Where is order 1042?"},
  "rows": [
    {"i": 0, "id": "d4c45c89…", "kind": "user.message", "ts": 1793872800000, "label": "Where is order 1042?"},
    {"i": 1, "id": "0889ecc3…", "kind": "llm.call", "ts": 1793872801000, "label": "gpt-4o", "durationMs": 900},
    {"i": 2, "id": "54b366d0…", "kind": "tool.start", "ts": 1793872802000, "label": "lookup_order"}
  ],
  "next": 2
}
```

`chat-1` is one turn of five events, so nothing in it folds; `turn` also has a `turnId` when the
events carry one. A long session answers the same way, with a `fold` row for each folded run and
`next` while the turn has more rows. A fold row, as a fragment that is not from `chat-1`:

```json
{"fold": {"from": 674, "to": 701, "events": 28, "tools": 12, "calls": 4}}
```

### `GET /api/sessions/{id}/tree`

The whole multi-agent run this session belongs to, as a tree: its top-level agent (found by
following `parent` up) and every subagent under it.

- Each node carries the session's own model, `usage`, tool calls, files changed and failure flags.
- `totals` sums them over the whole tree, with the run's wall `durationMs` and every failure flag in it, worst first.
- `worst` names the node to fix first (the worst-flagged, costliest session) with its title, or is null when nothing is flagged.
- `tree` holds at most 500 nodes, counted in tree order (depth-first, oldest subagent first). `limit` sets another count, from 1 to 5000.
- When nodes are left, the reply has `truncated: true` and `nextCursor`. Pass that value as `cursor` to get the next page.
- A node whose parent was on an earlier page is at the top of its page. Its `depth` says where it hangs.
- `totals` and `worst` cover the whole tree on every page.
- When the session `{id}` comes after the first page, that page has `pinned`: the session's node and those of its ancestors after the page, root first, with no `children`. They come again on their own page.
- The cursor counts nodes. A subagent that joins a running run before the cursor moves later nodes down, so the next page repeats one and leaves the new one out. A request from the start has it.

```sh
curl -sS "$CSH/api/sessions/9f1c2e…/tree" -H "Authorization: Bearer $READ_KEY"
curl -sS "$CSH/api/sessions/9f1c2e…/tree?cursor=500" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "root": "9f1c2e…",
  "totals": {
    "sessions": 4, "usage": {"inputTokens": 2100000, "outputTokens": 41000, "costUsd": 3.74},
    "toolCalls": 612, "toolErrors": 40, "filesChanged": 17, "durationMs": 1800000,
    "flags": ["premature-completion"]
  },
  "worst": {"sessionId": "9f1c2e…:sub:a2", "role": "fixer", "title": "Fix the parser", "flags": ["premature-completion"]},
  "tree": [
    {"id": "9f1c2e…", "agent": "claude-code", "role": "root", "model": "claude-sonnet-5",
     "depth": 0, "durationMs": 1800000, "usage": {"costUsd": 1.1}, "toolCalls": 300, "toolErrors": 2,
     "filesChanged": 3, "flags": [], "children": [
       {"id": "9f1c2e…:sub:a2", "role": "fixer", "depth": 1, "usage": {"costUsd": 2.0},
        "toolCalls": 180, "toolErrors": 31, "flags": ["premature-completion"], "children": []}
     ]}
  ]
}
```

### `GET /api/sessions/{id}/proof`

Trace-only formal-verification integrity report for one session, with no disk reads. Returns 404 when the session is missing or outside a scoped read key's project.

- `verdict` is `verified`, `incomplete`, `tampered` or `no-proof`.
- `specUntouched`, `specFilesTouched`, `escapes`, `checks`, `tamperFindings` and `verifyHints` match `coding.sh proof --json`, redacted before sending.
- `milestones`, when proof checks ran, lists each proof check's `tool.end` event (`eventId`, `ts`, `ok`, `lang`, `wholeProject` and `durationMs`) in time order.

```sh
curl -sS "$CSH/api/sessions/9f1c2e…/proof" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "sessionId": "9f1c2e…", "langs": ["lean"], "proofFiles": ["Proof/Add.lean"],
  "specFilesTouched": [], "specUntouched": true,
  "escapes": {"added": 0, "removed": 1, "remaining": 0, "kinds": []},
  "checks": {"total": 2, "passed": 1, "failed": 1, "wholeProject": 1, "lastOk": true, "medianMs": 2500},
  "tamperFindings": [], "verdict": "verified",
  "verifyHints": ["lake env lean Proof/Add.lean  # check single file; add '#print axioms <theorem>' to audit trusted axioms"],
  "milestones": [
    {"eventId": "ev-1", "ts": 1793872801000, "ok": false, "lang": "lean", "wholeProject": true, "durationMs": 4200},
    {"eventId": "ev-2", "ts": 1793872804000, "ok": true, "lang": "lean", "wholeProject": false, "durationMs": 800}
  ]
}
```

### `GET /api/sessions/{id}/steer`

Live steering advice for one session, computed purely from stored session stats and events with zero
disk I/O. Returns `status` (`continue`, `nudge`, or `intervene`), `risk` (`low`, `medium`, or
`high`), prioritized `directives`, an optional paste-ready `suggestedSteer`, and a `telemetry`
snapshot.

```sh
curl -sS "$CSH/api/sessions/team%2Fchat-1/steer" -H "Authorization: Bearer $READ_KEY"
```

```json
{"sessionId":"team/chat-1","status":"continue","risk":"low","directives":[],"telemetry":{"checks":0,"unverifiedTailEdits":0,"maxUnverifiedEdits":0,"compactions":0,"deadEndStreak":0}}
```

- Each directive holds `kind`, `priority` (`high`, `medium`, or `low`), `reason`, `steerText`, and optional `evidence`.
- Directive kinds cover `audit-tamper`, `answer-wait`, `break-oscillation`, `reset-context`, `target-single-file`, `verify-now`, `resolve-escapes`, and `break-dead-end`.
- `suggestedSteer` combines the top one or two directives into one prompt and is omitted when `status` is `continue`.
- Every returned text field is redacted before serialization. Missing or out-of-scope sessions return 404.
### `GET /api/sessions/{id}/replay`

The session as numbered steps, and the files the agent touched as of any step, rebuilt from its own
tool calls. A step is a prompt, a reply, a tool call (with the file changes and test results it
produced), a subagent start, a compaction, an error, or a file change no tool call claims.

Without parameters it returns the step list. `steps[].eventId` is the step's first event, and
`files` names the paths each step wrote, deleted or fully read (relative to `root` when inside it).
`baseline` is `snapshot` when `coding.sh ui` can read the session's start snapshot, else `none`.

```sh
curl -sS "$CSH/api/sessions/cd0185b0-305a-4df2-92fa-6fc6caffdb55/replay" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "sessionId": "cd0185b0-305a-4df2-92fa-6fc6caffdb55", "root": "/work/demo", "baseline": "none",
  "steps": [
    {"n": 1, "ts": 1794084489400, "kind": "prompt", "label": "Tidy notes.txt and greet.", "eventId": "0c1f…"},
    {"n": 2, "ts": 1794084489611, "kind": "read", "label": "Read notes.txt", "eventId": "5e2a…", "tool": "Read",
     "ok": true, "durationMs": 38, "files": [{"path": "notes.txt", "op": "read"}]},
    {"n": 4, "ts": 1794084489801, "kind": "shell", "label": "$ sed -i 's/alpha/beta/' notes.txt", "eventId": "9b7d…",
     "tool": "Bash", "ok": true, "durationMs": 171, "files": [{"path": "notes.txt", "op": "modify"}]}
  ],
  "files": ["gen.txt", "notes.txt", "out.txt", "sub/inner.txt"]
}
```

| Query | Returns |
|---|---|
| `step=N` | What step N did: `detail` (the prompt or reply text, the tool input, or for a shell call `shell` with `command`, `exitCode` when known, `durationMs` and `output`), `changes` (one entry per file with a unified `diff`), and `tree` (every file touched up to step N, with `status` `added`, `modified`, `deleted` or `read`) |
| `step=N&file=<path>` | The same, plus that file's content as of step N |
| `from=A&to=B` | What steps A through B changed together, one diff per file |

A diff with `exact: true` compares the rebuilt file before and after, with real line numbers.

When the content on one side is unknown, `exact` is `false`, the diff is the change as the agent
recorded it, and `why` says what is missing, for example `Step 3 patched it before any step showed
its content (no earlier read, full write or start snapshot).`

A file's content is unknown until a step writes or fully reads it, or the start snapshot has it. An
edit that does not match the rebuilt content makes it unknown again.

```sh
curl -sS "$CSH/api/sessions/cd0185b0-305a-4df2-92fa-6fc6caffdb55/replay?step=4&file=notes.txt" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "sessionId": "cd0185b0-305a-4df2-92fa-6fc6caffdb55", "steps": 15,
  "step": {"n": 4, "kind": "shell", "label": "$ sed -i 's/alpha/beta/' notes.txt", "tool": "Bash", "ok": true, "durationMs": 171},
  "detail": {"input": {"command": "sed -i 's/alpha/beta/' notes.txt"},
             "shell": {"command": "sed -i 's/alpha/beta/' notes.txt", "ok": true, "durationMs": 171, "output": "…"}},
  "changes": [{"path": "notes.txt", "op": "modify", "exact": true,
               "diff": "--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n-alpha\n+beta\n bravo\n"}],
  "tree": [{"path": "notes.txt", "status": "modified", "edits": 1, "lastStep": 4, "here": true}],
  "file": {"path": "notes.txt", "exists": true, "content": "beta\nbravo\n", "changedAt": 4}
}
```

A step past the last one gets 400. File content is cut at 1 MiB (`contentTruncated`) and a diff at
512 KB (`diffTruncated`).

### `GET /api/sessions/{id}/fork`, `POST /api/sessions/{id}/fork`

Fork the session at a replay step: send the model call behind that step again with changed
context files (AGENTS.md and the like) and compare the forked next action with the recorded one.
Only `coding.sh ui` answers these routes; `coding.sh serve` answers 404. The session needs model
calls captured by [`coding.sh proxy`](../how-to/capture-with-proxy.md). When forking is on, the
replay step list adds `"canFork": true`.

`GET ?step=N` returns the call a fork at step N starts from and the context files it carried. It
does not call the model.

- `by` is `tool-use` when the call's reply holds the step's tool call, else `time` (the agent's last call before the step, or for a prompt the first call after it).
- `canCall` is false when neither `keyEnv` nor `CLAUDE_CODE_OAUTH_TOKEN` (for Anthropic) is set in the environment `coding.sh ui` runs in.

```sh
curl -sS "http://127.0.0.1:4319/api/sessions/cd0185b0-305a-4df2-92fa-6fc6caffdb55/fork?step=4" -H "Authorization: Bearer $UI_TOKEN"
```

```json
{
  "step": {"n": 4, "kind": "shell", "label": "$ npm test"},
  "call": {"id": "7a1c…", "model": "claude-sonnet-4-5", "by": "tool-use", "messages": 5},
  "files": [{"path": "AGENTS.md", "text": "Run the tests with npm test.\n"}],
  "recorded": {"action": {"type": "tool", "name": "Bash", "input": {"command": "npm test"}}, "label": "Bash: npm test"},
  "canCall": true, "keyEnv": "ANTHROPIC_API_KEY"
}
```

`POST` with `{"step": N, "files": {"AGENTS.md": "…"}, "trials": 1}` sends the call with each file
replaced, added, or removed when its text is empty. `trials` is 1 to 5. The request must come from
the viewer's own origin. It calls the model and costs money.

In the answer, `edits` says what changed in the request, each trial has the forked first action and
`differs`, and `differ` counts the trials whose action is not the recorded one.

```json
{
  "sessionId": "cd0185b0-305a-4df2-92fa-6fc6caffdb55",
  "step": {"n": 4, "kind": "shell", "label": "$ npm test"},
  "call": {"id": "7a1c…", "model": "claude-sonnet-4-5", "by": "tool-use", "messages": 5},
  "change": "AGENTS.md changed",
  "edits": [{"path": "AGENTS.md", "how": "replaced", "count": 1}],
  "recorded": {"action": {"type": "tool", "name": "Bash", "input": {"command": "npm test"}}, "label": "Bash: npm test"},
  "trials": [{"action": {"type": "tool", "name": "Bash", "input": {"command": "node --test"}}, "label": "Bash: node --test",
              "differs": true, "model": "claude-sonnet-4-5", "costUsd": 0.0123}],
  "differ": 1
}
```

A step out of range, a session without stored requests, or a missing key gets 400 with the reason.

### `GET /api/playground`, `GET /api/playground/calls/{id}`, `POST /api/playground/run`, `POST /api/playground/save`

Rebuild one recorded model call as an editable request, send it again, and save it as a dataset
case. Only `coding.sh ui` answers these routes; `coding.sh serve` answers 404.

`GET /api/playground` lists the providers and the datasets a case can go to. A provider is
`ready` when its key is set where `coding.sh ui` runs, or when its base URL is local:
`anthropic` (Messages API; `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`), `openai` (Responses API)
and `openai-compatible` (chat completions), both from `OPENAI_API_KEY` and `OPENAI_BASE_URL`.

`GET /api/playground/calls/{id}?session=` rebuilds an `llm.call` event. With a request the proxy
stored, `source` is `request` and `response` is the recorded answer. Without one, `source` is
`transcript` and the request is the conversation before the call.

In a subagent's own session that is the subagent's conversation: its prompt and its own tool calls, without those of a
subagent it started. Both are redacted. A call with neither gets 404 with reason `no_request`.

```json
{
  "call": {"id": "7a1c…", "sessionId": "proxy-…", "ts": 1767000000000, "model": "gpt-4.1-mini", "api": "openai.chat"},
  "source": "request",
  "provider": "openai-compatible",
  "request": {"model": "gpt-4.1-mini", "system": "Be terse.", "messages": [{"role": "user", "text": "2+2?"}],
              "tools": [], "maxTokens": 1024},
  "response": {"text": "4", "toolCalls": [], "stopReason": "stop", "usage": {"inputTokens": 40, "outputTokens": 7}}
}
```

Messages are `{"role": "user", "text"}`, `{"role": "assistant", "text"?, "toolCalls"?: [{"id", "name", "input"}]}`
or `{"role": "tool", "toolUseId", "name", "content", "isError"?}`.

`POST /api/playground/run` with `{"provider": "openai-compatible", "request": {…}}` sends the
request and returns the answer with `latencyMs` and, when the model has a price, `usage.costUsd`.
It calls the model and costs money.

`POST /api/playground/save` with `{"dataset": "arith", "request": {…}, "expected"?: {…},
"sessionId"?, "callId"?}` adds the request as a case to a new version of the dataset, creating it
when needed. The case is a frozen prefix, tagged `playground` and redacted. The answer is
`{"datasetId", "name", "version", "caseId", "cases", "created"}`.

Both POSTs must come from the viewer's own origin and take bodies up to 8 MB.

| Status | `reason` | When |
|---|---|---|
| 400 | `invalid_request` | a bad request |
| 400 | `missing_api_key` | the provider's key is not set |
| 502 | `provider_error` | the provider failed |

### `GET /api/blobs/{sha256}`

The raw content behind a ref in an event's `blobs` array (full tool output, diffs, the source span).
Always `text/plain` with `X-Blob-Size` (full size) and `X-Truncated` (`1` when cut at 2 MiB). Add
`?full=1` for the whole blob. A source span whose message history is stored in blocks is put back
together first, so the text, `X-Blob-Size` and ranges are those of the span as it was sent.

A read key scoped to one project must name a session with `?session={id}`:

- The session must be in the key's project, and one of its events must list the blob in `blobs`.
  Otherwise the answer is the same 404 as for a blob that is not stored.
- Ingest fills `blobs` itself, so a sender cannot add another project's hash to it.
- The check is one query on that session's events: by the session index on SQLite and Postgres, by
  the primary key on ClickHouse.
- A `*` key and the local `coding.sh ui` need no `session`.

Here `$BLOB` is the source span of the OTLP example above:

```sh
BLOB=$(curl -sS "$CSH/api/sessions/team%2Ftriage-12/events?limit=1" -H "Authorization: Bearer $READ_KEY" \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).items[0].blobs[0]')
curl -sS -i "$CSH/api/blobs/$BLOB?session=team%2Ftriage-12" -H "Authorization: Bearer $READ_KEY"
```

```text
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8
X-Blob-Size: 513
X-Truncated: 0

{"format":"otlp.span","v":0,"resource":{"service.name":"triage-agent"},"scope":{"name":"manual"},"span":{"name":"chat gpt-4o",…}}
```

A ref that is not 64 lowercase hex characters gets 400 `{"error":"blob ref must be 64 lowercase hex chars","status":400}`;
an unknown one gets 404 `{"error":"blob not found","status":404}`.

`?range=a-b` (or a `Range: bytes=a-b` header) reads bytes `a` to `b`, inclusive: `a-` reads to
the end and `-n` the last `n` bytes. The answer is 206 with `Content-Range: bytes a-b/size`,
as `application/octet-stream`, at most 4 MiB per read. A range that starts past the end gets 416
with `Content-Range: bytes */size`; a malformed one gets 400.

```sh
curl -sS "$CSH/api/blobs/$BLOB?session=team%2Ftriage-12&range=0-99" -H "Authorization: Bearer $READ_KEY"
```

### `GET /api/calls/{id}`

One model call logged by [`coding.sh proxy`](../how-to/capture-with-proxy.md): the `llm.call`
event, the request as the client sent it (system prompt and tool definitions put back from their
blobs; auth headers are never stored) and the response. `{id}` is the event id or a unique prefix
of at least 6 characters. `request` and `response` are `null` in `metadata` capture mode.

```sh
curl -sS "$CSH/api/calls/319a57022de6" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "call": {"id": "319a57022de66bd9…", "kind": "llm.call", "source": "proxy", "model": "claude-sonnet-4-5-20250929",
           "usage": {"inputTokens": 12, "outputTokens": 42, "cacheReadTokens": 4600, "cacheWriteTokens": 100},
           "payload": {"api": "messages", "statusCode": 200, "systemHash": "907e1d58151bd256", "toolCount": 3, "…": "…"}},
  "request": {"provider": "anthropic", "api": "messages", "method": "POST", "path": "/v1/messages",
              "headers": {"anthropic-version": "2023-06-01"},
              "body": {"model": "claude-sonnet-4-5", "system": [{"type": "text", "text": "You are a careful coding agent.…"}],
                       "tools": [{"name": "Bash", "…": "…"}], "messages": ["…"]}},
  "response": {"status": 200, "headers": {"request-id": "req_…"}, "body": {"content": ["…"], "stop_reason": "end_turn"}}
}
```

An unknown or ambiguous id gets 404.

A read key scoped to one project reads a call of its own project's sessions:

- A stored request, response or nested `{"$blob": sha}` field is read only when the session's
  events list that blob in `blobs`, as for [`/api/blobs`](#get-apiblobssha256).
- Any other ref reads as not stored: `null`, or the `{"$blob": sha}` field left as it is.
- The proxy does not list the message blocks of a paged request in `blobs`, so a scoped key gets
  `null` for such a request.

### `GET /api/calls/{id}/diff`

What changed between this call and the model call before it in its session, or `?with=<id>`:
model, settings, tool definitions, the system prompt as a line diff, and the message history. The
same object as `coding.sh diff-calls <a> <b> --json`. A scoped key reads the same blobs as for
[`GET /api/calls/{id}`](#get-apicallsid).

When this call read less of the prompt cache than the other one cached, `cache.cause` names the
first change in the order the cache reads a request (tools, then system, then messages), or the
5-minute cache lifetime.

```json
{
  "a": {"id": "dc1d0bae0de0…", "model": "claude-sonnet-4-5-20250929", "usage": {"cacheReadTokens": 4000, "cacheWriteTokens": 200}},
  "b": {"id": "7c8944291203…", "model": "claude-sonnet-4-5-20250929", "usage": {"cacheReadTokens": 0, "cacheWriteTokens": 4400}},
  "content": "full",
  "params": [],
  "tools": {"same": true, "added": [], "removed": [], "changed": [], "reordered": false},
  "system": {"same": false, "lines": [{"op": " ", "text": "Run the tests before you say done."},
                                      {"op": "-", "text": "Today is 2026-11-06."}, {"op": "+", "text": "Today is 2026-11-07."}],
             "firstChangeLine": 3, "wastedPrefixFrac": 0.023},
  "messages": {"a": 3, "b": 5, "shared": 3, "rewritten": false},
  "cache": {"reused": false, "expected": 4200, "read": 0, "write": 4400, "gapMs": 812,
            "cause": "the system prompt changed (first change: - Today is 2026-11-06.)"}
}
```

When the system prompt changed and both requests were stored:

- `system.firstChangeLine` is the 1-based line of the earlier prompt where the two first differ.
- `system.wastedPrefixFrac` is the share (0 to 1, by characters) of the earlier prompt from that point to the end: the part the cache could no longer read.
- Above 0.2, a system-prompt `cache.cause` adds a hint to move dynamic content to the end of the system prompt.

Both fields are absent when the system prompt is the same, and in `metadata` mode.

`content` is `metadata` when either request was not stored: tools and system are then compared
by their short hashes. The first call of a session, without `?with=`, gets 404.

### `GET /api/search`

Full-text search over prompts, replies and tool I/O. `q` is required (up to 500 characters).
Also takes `limit` (1 to 500, default 50), `project`, `scope`, `agent`, `model`, `flag`, `repo`,
`since`, `until` and `where` (event keys test the matching event, session keys its session). Matches in `snippet` are wrapped in `«…»`.

```sh
curl -sS "$CSH/api/search?q=order&limit=1" -H "Authorization: Bearer $READ_KEY"
```

```json
{"items":[{"event":{"id":"22270b1c…","v":0,"sessionId":"team/chat-1","ts":1793872802400,"agent":"support-bot","kind":"tool.end","payload":{"tool":"lookup_order","toolUseId":"t1","ok":true,"output":"shipped"},"durationMs":400,"source":"sdk","project":"team"},"snippet":"lookup_«order»\nshipped"}]}
```

Without `q`: 400 `{"error":"q is required","status":400}`.

### `GET /api/stats`

Totals and facet counts for the session list. Takes `project`, `scope`, `agent`, `model`, `flag`,
`repo`, `since`, `until` and `where`.

- A `where` query narrows the totals, facets and histogram (its `sort:` and `limit:` do not apply). A bad one answers 400 as on `/api/sessions`.
- Each facet applies every filter except its own.
- `sessions` counts the rows the list shows: top-level sessions with `scope=top`, every session (subagents included) with `scope=all`, the default. `subagents` counts the matching subagent sessions in either scope.
- `toolCalls`, `llmCalls`, `costUsd` and `pricedSessions` cover every matching session in either scope, each once: a parent's numbers do not include its subagents'.
- `histogram` buckets session starts over at most the 90 days before the newest session.

```sh
curl -sS "$CSH/api/stats?project=team&agent=support-bot" -H "Authorization: Bearer $READ_KEY"
```

```json
{"sessions":1,"subagents":0,"byAgent":{"triage-agent":1,"support-bot":1},"byFlag":{},"byRepo":{},"byModel":{"gpt-4o":1},"toolCalls":1,"toolErrors":0,"llmCalls":1,"costUsd":0.00251,"estimatedCostUsd":0.00251,"pricedSessions":1,"withTests":0,"testsFailing":0,"histogram":{"step":300000,"from":1793872800000,"buckets":[{"t":1793872800000,"n":1,"flagged":0}]}}
```

`byAgent` still lists every agent in `team`, because a facet skips its own filter. The totals apply all of them.

### `GET /api/metrics`

Sessions, failures, cost, tokens, tool calls and latency per day or week: the numbers behind the
viewer's Explore page and `coding.sh stats --json`. Parameters:

| param | default | meaning |
|---|---|---|
| `since`, `until` | 30 days before `until`; now | epoch ms, a date, or an age such as `7d`. A date without a zone (`2026-11-09`, `yesterday`) is midnight in `tz`, so `until=2026-11-10` keeps the whole of the 9th there |
| `bucket` | `day` | `day` or `week` (weeks start on Monday); at most 400 buckets |
| `by` | none | `agent`, `model`, `repo`, `flag`, `prompt`, or `score:<name>[@<source>]`: one series per group |
| `groups` | 6 | how many groups get their own series (1 to 50); the rest add up in `other`, or `(other)` with `by=score:<name>` |
| `tz` | 0 | minutes behind UTC, as `Date#getTimezoneOffset` gives (360 for UTC-6); buckets start at local midnight. Without `tz` the buckets are UTC days and a date is read in the server's zone, so send `tz` with a date |
| `scope` | `all` | `top` counts top-level sessions only, and adds each subagent's cost, tokens, tool calls and model calls to the session it ran under |
| `measure` | | `sessions`, `failures`, `failure-rate`, `cost`, `tokens`, `tool-calls`, `tool-errors`, `tool-error-rate`, `llm-calls`, `llm-p95`, `ttft-p50`, or `score:<name>`. With `score:<name>`, adds `scoreMean` and `scoreCount` over numeric and boolean (`true` as 1, `false` as 0) session scores of that name; categorical and text scores are skipped |
| `where`, `project` | | as on `/api/sessions` |

A session counts in the bucket it started in. With `scope=top`, a subagent counts in its top-level
session's bucket and group; one whose top-level session is not in the range, or does not match
`where`, counts as a session of its own. Cost, token and call totals then equal `scope=all`.

Each subagent's p95 model-call time and median time to first token count in `llmP95Ms` and `ttftP50Ms`
as one more session's, so a top-level session whose model calls all ran in subagents still has
latency.

| Field | Meaning |
|---|---|
| `failures` | Sessions with a failure flag: a flag with no colon, other than `compaction`, `step-retried` and `resumed` |
| `failureRate` | Failures over sessions |
| `toolErrorRate` | Tool errors over tool calls |
| `llmP95Ms` | The 95th percentile (nearest rank) of the sessions' own p95 model-call time. `null` in a bucket with no such session |
| `ttftP50Ms` | The median of the sessions' median time to first token. `null` in a bucket with no such session |
| `scoreMean` | With `measure=score:<name>`: mean of numeric and boolean session scores (absent in `totals` and `null` in a bucket when none) |
| `scoreCount` | With `measure=score:<name>`: count of numeric and boolean session scores averaged into `scoreMean` |
| `costUsd` | The sum over sessions that have a cost (`pricedSessions` of them) |
| `all` | Every session, whatever the split |
| `other` | `true` on the series that adds up the groups past `groups`; absent on the others |
| `truncated` | Set by a store without a session-stats query, which reads only the first 100,000 sessions |

With `by=flag` a session with several flags counts in each series, and sessions without a flag form
`(none)`.

With `by=score:<name>` there is one series per value of that score, on the session or on one of its
turns: a category, `true` or `false`, or a number. `@<source>` counts only that source's scores. A
session with several values counts in each series, and one with none in `(none)`.

The rollup's key is `(other)`, so a category named `other` keeps its own series. On a store that
keeps no scores, `by=score:<name>` answers 400 with `unsupported_store`.

```sh
curl -sS "$CSH/api/metrics?since=7d&by=agent&tz=-120" -H "Authorization: Bearer $READ_KEY"
```

```json
{"bucket":"day","by":"agent","since":1793232000000,"until":1793836800000,"tzOffsetMin":-120,"buckets":[1793224800000,"…"],"totals":{"sessions":12,"failures":3,"costUsd":4.1,"estimatedCostUsd":0,"pricedSessions":9,"tokens":1830000,"inputTokens":600000,"outputTokens":30000,"cacheReadTokens":1200000,"cacheWriteTokens":0,"toolCalls":161,"toolErrors":16,"llmCalls":139,"llmErrors":2,"failureRate":0.25,"toolErrorRate":0.099379,"llmP95Ms":30000,"ttftP50Ms":900},"all":{"key":"all","totals":{"…":"…"},"sessions":[2,0,"…"],"failures":[1,0,"…"],"costUsd":[1.65,0,"…"],"tokens":[339000,0,"…"],"toolCalls":[42,0,"…"],"toolErrors":[3,0,"…"],"llmCalls":[36,0,"…"],"llmP95Ms":[14000,null,"…"],"ttftP50Ms":[900,null,"…"]},"series":[{"key":"claude-code","…":"…"},{"key":"codex","…":"…"}]}
```

With `scope=all` and the same range and filters, `totals.sessions`, `toolCalls`, `toolErrors`,
`llmCalls`, `costUsd` and `pricedSessions` equal `/api/stats`. The series' session counts equal its
`byAgent`, `byModel` and `byFlag`.

A bad `bucket`, `by`, `measure`, `tz`, `groups` or time, `since` not before `until`, more than 400 buckets, or
a bad `where` answers 400 with the reason: `{"error":"bucket must be day or week","status":400}`. Requesting `measure=score:<name>` on a store without scores answers 501.

[`coding.sh stats --json`](cli.md#codingsh-stats) also prints `retrieval`, which this route does
not: the [`stats.retrieval`](#get-apisessionsid) totals of the window's sessions that match
`--where`, each subagent session on its own. It is absent when no session in the window read,
searched or fetched. `--where files>=1` keeps the sessions that changed a file.

| Field | Meaning |
|---|---|
| `sessions` | Sessions with `stats.retrieval` |
| `reads`, `filesRead`, `editedAfterRead`, `searches`, `emptySearches`, `web` | The sessions' fields, summed |
| `beforeFirstEdit` | Summed over the sessions that edited a file, which `editedSessions` counts |
| `truncated` | `true` when the store has no query compiler and stopped at 20,000 sessions |

### `GET /api/facets`

Session counts per value of each key in `keys`. Each key is counted over `where` without that key's
own clauses, so a picked value does not hide the others.

| Parameter | Default | Meaning |
|---|---|---|
| `keys` | `agent,model,repo,flag` | Comma-separated, at most 12, from `agent`, `model`, `provider`, `repo`, `branch`, `flag`, `skill`, `kind`, `tool` and `mcp`, or `score.<name>[@<source>]` ([Count by a score](query.md#count-by-a-score)) |
| `limit` | 20 | Values per key, 1 to 200 |
| `prefix` | | Keeps only values that start with it, ignoring case, for autocomplete (up to 200 characters) |
| `scores` | 0 | 0 to 8. Also counts the most scored categorical and boolean scores, up to this many, each keyed `score.<name>@<source>` and counted like a key in `keys`. A score that no session under the query, filters and project has is left out. A store that keeps no scores adds none. |
| `where`, `project`, `scope`, `since`, `until` | | As on `/api/sessions` |

```sh
curl -sS "$CSH/api/facets?keys=agent,tool&where=-flag:compaction" -H "Authorization: Bearer $READ_KEY"
```

```json
{"facets":{"agent":[{"value":"codex","count":2},{"value":"claude-code","count":1},{"value":"gemini","count":1}],"tool":[{"value":"Bash","count":3},{"value":"Edit","count":1},{"value":"Grep","count":1}]}}
```

An unknown key answers 400.

### `GET /api/events`

Events that match `where` across sessions, newest first.

| Parameter | Default | Meaning |
|---|---|---|
| `where` | | Event keys (`kind`, `tool`, `ok`, `mcp`, `error`, `event.duration`, `file`, `file.read`, `user`, `env`, `release`, text) test each event; session keys (`agent`, `repo`, `flag`, …) test its session |
| `limit` | 50 | 1 to 200 |
| `cursor` | | `next` from the previous page |
| `since`, `until` | | On the session's start, as on the list |
| `scope` | `all` | `top` leaves out subagent sessions' events |
| `project` | | As on `/api/sessions` |

- Each item is the event with its payload clipped for a list row, plus `session` (`id`, `title`, `agent`, `model`, and `parent` and `type` for a subagent).
- When the query has text, each item has a `snippet` with matches wrapped in `«…»`.
- `next` is the cursor for the following page, and is absent on the last one.
- The first page also counts the matches: `total`, up to 10,000, with `totalCapped: true` past that.

```sh
curl -sS "$CSH/api/events?where=tool:lookup_order&limit=1" -H "Authorization: Bearer $READ_KEY"
```

```json
{"items":[{"id":"22270b1c…","v":0,"sessionId":"team/chat-1","ts":1793872802400,"agent":"support-bot","kind":"tool.end","durationMs":400,"source":"sdk","project":"team","payload":{"tool":"lookup_order","toolUseId":"t1","ok":true,"output":"shipped"},"session":{"id":"team/chat-1","title":"Where is my order?","agent":"support-bot","model":"gpt-4o"}}],"total":1,"totalCapped":false}
```

A bad `where` or `cursor` answers 400. A store plugin with no event query path answers 400 with
`reason: "unsupported_store"`.


### `GET /api/events/{id}`

One event by its id, whole, as stored (a row of `/rows` carries a line; this is what it opens to).
An id the index does not hold, or one in a session outside the key's project, gets 404.

```sh
curl -sS "$CSH/api/events/9a1f03c2…" -H "Authorization: Bearer $READ_KEY"
```
### `GET /api/where`

The `--where` keys, for the viewer's query bar to complete. Each item has `name`, `level`
(`session`, `event` or `query`), `type`, `doc` and `example`; `facet: true` when
[`/api/facets`](#get-apifacets) can list its values, and `values` when the key takes a few fixed
ones (`ok`, `is`, `has`, `sort`, and times such as `7d` for `since` and `until`).

```sh
curl -sS "$CSH/api/where" -H "Authorization: Bearer $READ_KEY"
```

```json
{"keys":[{"name":"agent","level":"session","type":"text","doc":"Agent id","example":"agent:codex","facet":true},{"name":"ok","level":"event","type":"bool","doc":"Tool call or model call succeeded","example":"ok:false","values":[{"value":"true"},{"value":"false"}]},…]}
```

### `POST /api/labels`

Adds or replaces a label. Body (JSON, up to 1 MB):

| Field | Meaning |
|---|---|
| `sessionId` | Required |
| `value` | `pass`, `fail` or `skip` |
| `criterion` | 1-100 characters of letters, digits and `_.:-`. Default: `outcome` |
| `note` | Optional, up to 4,000 characters |

There is one label per session, criterion and labeller, so labelling again replaces it. With auth,
`by` is the basic-auth user name, the read key's `name` from `[serve.viewer] read_keys`, or
`reader:` plus the first 12 hex characters of the key's sha256 (never the key). In `coding.sh ui`
and unauthenticated loopback `coding.sh serve`, `by` is the local OS username (falling back to
`"local"`).

```sh
curl -sS -X POST "$CSH/api/labels" \
  -H "Authorization: Bearer $READ_KEY" \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"team/chat-1","criterion":"resolved","value":"pass","note":"Answered with the tracking status."}'
```

```json
{"id":"1cec1aa4e5d701ef71b2682544643f4a214369b8602b84be04a77bb431521d75","sessionId":"team/chat-1","criterion":"resolved","value":"pass","by":"reader:3f9a1c0b7d2e","ts":1794030915938,"note":"Answered with the tracking status."}
```

| Status | When | Body |
|---|---|---|
| 201 | stored | the label |
| 400 | bad field or invalid JSON | `{"error":"value must be pass, fail or skip","status":400}` |
| 403 | an `Origin` header that is not this server | `{"error":"forbidden origin","status":403}` |
| 404 | session missing or outside the key's project | `{"error":"session not found","status":404}` |
| 413 | body over 1 MB | `{"error":"request body exceeds 1 MB","status":413}` |
| 415 | not `application/json` | `{"error":"content-type must be application/json","status":415}` |

### `GET /api/labels`

Human labels. Filters: `sessionId` and `criterion`. A scoped key sees only labels on its project's
sessions.

```sh
curl -sS "$CSH/api/labels?sessionId=team%2Fchat-1" -H "Authorization: Bearer $READ_KEY"
```

```json
{"items":[{"id":"1cec1aa4…","sessionId":"team/chat-1","criterion":"resolved","value":"pass","by":"reader:3f9a1c0b7d2e","ts":1794030915938,"note":"Answered with the tracking status."}]}
```

### `POST /api/scores`

Adds or replaces a typed score on a session, an event, a dataset case or an eval run. Labels are
scores too: a person's pass or fail label is a boolean score, and `GET /api/labels` reads those back.
Body (JSON, up to 1 MB):

| Field | Meaning |
|---|---|
| `target` | `session` (default), `event`, `case` or `run`. An experiment is not a target: score its runs or cases |
| `targetId` | Id of what is scored. For a session, `sessionId` works in its place |
| `name` | 1-100 characters of letters, digits and `_.:/-` (or the config's name, with `configId`) |
| `value` | A number (`numeric`), `true` or `false` (`boolean`, 0 and 1 work too), or a string (`categorical`, `text`) |
| `dataType` | `numeric`, `boolean`, `categorical` or `text`. Default: the config's, else the value's type. Needed to change the type of a stored score whose name has no config |
| `source` | `human`, `judge`, `code`, `api` (default) or `monitor` |
| `sessionId` | The session a case or run belongs to. An event's session is looked up; a `sessionId` that is not the event's session is a 400 |
| `configId` | Check the value against this config. Default: the config with the score's `name`, if any |
| `judgeVersion`, `calibrated` | The judge version that gave the score, and whether it passed calibration |
| `comment` | Up to 4,000 characters |
| `ts` | Epoch milliseconds. Default: now |
| `id` | Score id. Default: one score per target, name, source and caller, so scoring again replaces it |

`by` is the caller, as for labels: the basic-auth user name, the read key's `name` or
`reader:<hash>`, or in `coding.sh ui` and unauthenticated loopback `coding.sh serve`, the local OS
username (falling back to `"local"`). A value outside its config's `min`/`max` or `categories` gets
400.

- Posting the same id with the same content again changes nothing and answers 200 with the stored score (its first `ts` kept).
- A stored score keeps its type: a value of another type is a 400 unless the body gives `dataType` or the name has a config.
- An event id an SDK client sent to `/v1/ingest` works as `targetId` with its `sessionId` (serve stores such ids hashed with the project).
- A project-scoped key may only score its project's sessions and their events.
- An id that is already stored can be written again only by the caller who wrote it, on a session it can see. Any other caller gets 404.
- The caller is the read key's name (`reader:<hash>` for an unnamed key), so a renamed or rotated key is a new caller.
- A stored score with no session can be replaced only by a key not limited to one project.
- A given `id` of 64 hex characters, the form of a default id, must be this score's own default id. Any other gets 400.
- The viewer's Comment button stores a `text` score named `comment` on the session or the step's
  event, with an id starting `comment-`. `coding.sh show` prints these under their step, and
  `show --json` lists them as `comments`.
- `show --json` lists the session's other scores as `scores` and those on the `--turn` prompt as
  `turnScores`, each with `name`, `value`, `source`, `by`, `ts` and any `comment`. Both are absent
  when empty.
- `coding.sh judge label` and `coding.sh judge extract` store their scores with source `judge`, `by` `judge`, the model's redacted reason as `comment`, and `label:<name>@<hash>` or `extract:<name>@<hash>` as `judgeVersion`. See [Evals](../guides/evals.md#extracting-a-field-with-a-model).
- Monitors (`coding.sh monitor`) store their scores with source `monitor`, `by` `monitor`, the monitor's name as `name`, the rationale as `comment`, and a hash of the rubric or command as `judgeVersion`. See [Concepts](../concepts.md#monitor).
- Invariants (`coding.sh invariants`) store boolean scores (`id` `inv_...`) with source `monitor`, `by` `invariant`, target `session` or `run`, and a redacted `comment` while failing. See [Concepts](../concepts.md#invariant).
- The MCP tool `score_add_batch` takes `{"scores": [...]}`: 1 to 100 bodies in the `score_add` shape, each checked as here.
- A body has `targetId`, `name` and `value`, and optionally `target`, `dataType`, `comment`, `source`, `sessionId` and `id`; `"latest"` names the newest session.
- One invalid score stores none, and the error names its index (`scores[2]: ...`). It returns `{"items": [...]}`, one `{score, created, changed}` per input, in order.

```sh
curl -sS -X POST "$CSH/api/scores" \
  -H "Authorization: Bearer $READ_KEY" \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"team/chat-1","name":"helpfulness","value":4,"source":"judge","comment":"Gave the tracking status."}'
```

```json
{"id":"2c72f6d59487cd99f4ecc55472f2470c9b717061871e32fce322fb890bd84f90","target":"session","targetId":"team/chat-1","sessionId":"team/chat-1","name":"helpfulness","dataType":"numeric","value":4,"source":"judge","by":"reader:b370186b2ba8","ts":1794197173401,"configId":"helpfulness","comment":"Gave the tracking status."}
```

| Status | When | Body |
|---|---|---|
| 201 | stored | the score |
| 200 | the id already held a score: replaced, or unchanged when the content is the same | the score |
| 400 | bad field, a value outside the config, a value of another type than the stored score, a `sessionId` that is not the event's session, invalid JSON | `{"error":"value 7 is above helpfulness's maximum 5","status":400}` |
| 403 | an `Origin` header that is not this server | `{"error":"forbidden origin","status":403}` |
| 404 | session or event missing, or outside the key's project | `{"error":"session not found: team/chat-9","status":404}` |
| 413 | body over 1 MB | `{"error":"request body exceeds 1 MB","status":413}` |
| 415 | not `application/json` | `{"error":"content-type must be application/json","status":415}` |
| 501 | a Postgres or ClickHouse store (scores are SQLite only for now) | `{"error":"the postgres store does not keep scores yet (use the default SQLite store)","status":501}` |

### `GET /api/scores`

Scores, newest first. Filters: `target`, `targetId`, `sessionId` (the session and its events, cases
and runs scored with it), `name`, `source`, `since` and `until` (epoch milliseconds), and `limit` (1
to 1,000, default 100). A scoped key sees only scores on its project's sessions.

```sh
curl -sS "$CSH/api/scores?sessionId=team%2Fchat-1" -H "Authorization: Bearer $READ_KEY"
```

```json
{"items":[{"id":"1b6c0745…","target":"event","targetId":"b698dcca…","sessionId":"team/chat-1","name":"grounded","dataType":"boolean","value":true,"source":"code","by":"reader:b370186b2ba8","ts":1794197173426},{"id":"2c72f6d5…","target":"session","targetId":"team/chat-1","sessionId":"team/chat-1","name":"helpfulness","dataType":"numeric","value":4,"source":"judge","by":"reader:b370186b2ba8","ts":1794197173401,"configId":"helpfulness","comment":"Gave the tracking status."}]}
```

### `GET /api/score-configs`, `POST /api/score-configs`

A config fixes one score name's type and allowed values. `GET` lists them sorted by name. The
`POST` body:

| Field | Meaning |
|---|---|
| `name`, `dataType` | Required |
| `min`, `max` | For `numeric`: optional, inclusive |
| `categories` | For `categorical`: required |
| `description` | Optional |
| `id` | Optional. Default: the name |

- One config per name: another id with the same name is a 409.
- Posting a config again replaces it (201 when new, 200 otherwise).
- When a new `categorical` config drops categories that stored scores of its name still use, the
  reply adds `stranded`: `[{"category":"flaky","count":12,"sources":{"human":10,"judge":2}}]`, most
  first. It is absent otherwise, and the stored config has no such field.
- Configs are shared by every project, so a project-scoped key can read them but gets 403 on a POST.

```sh
curl -sS -X POST "$CSH/api/score-configs" \
  -H "Authorization: Bearer $READ_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"helpfulness","dataType":"numeric","min":0,"max":5,"description":"How much the answer helped"}'
```

```json
{"id":"helpfulness","name":"helpfulness","dataType":"numeric","min":0,"max":5,"description":"How much the answer helped","ts":1794197173384}
```

### `GET /api/views`, `POST /api/views`, `DELETE /api/views/{name}`

Saved views: `--where` queries kept under a name, the ones `coding.sh views` saves and
`sessions --view` reads ([query language](query.md#saved-views)).

- `GET` answers `{"items": [{name, where, createdAt, updatedAt}]}`, sorted by name. Times are
  epoch milliseconds.
- `POST` takes `{"name": "…", "where": "…"}` and answers the view: 201 when new, 200 when it
  replaced the query of a view with that name (`createdAt` is kept).
- A name is 1 to 64 letters, digits, `-`, `_` and `.`.
- A bad name, or a query that does not parse, is a 400. A bad query's error is the parser's, with
  `reason`, `offset` and `next`.
- `DELETE /api/views/{name}` answers `{"ok": true}`, or 404 naming the views that exist.
- Views are shared by every project, so a project-scoped key can read them but gets 403 on a
  `POST` or `DELETE`. A store without views (the Postgres and ClickHouse plugins) answers 501.

```sh
curl -sS -X POST "$CSH/api/views" \
  -H "Authorization: Bearer $READ_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"codex-flagged","where":"is:flagged agent:codex"}'
```

```json
{"name":"codex-flagged","where":"is:flagged agent:codex","createdAt":1794197173384,"updatedAt":1794197173384}
```

### `GET /api/review`, `GET /api/review/{queue}`, `GET /api/review/{queue}/next`, `POST /api/review/{queue}/{item}`

Review queues: the sessions a query matched, or their turns, scored by hand one at a time with one score config.
`coding.sh review create` makes a queue; these routes read it and work through it
([evals guide](../guides/evals.md#review-queues)). The viewer's Review page (`#/review`) is built on
them.

- `GET /api/review` answers `{"items": [{queue, config, configs?, assignees?, done, skipped, total, where, createdAt}]}` (`configs` is set on multi-config queues).
- `GET /api/review/{queue}` answers `{queue, config, configs?, assignees?, done, skipped, total}`.
- `assignees` lists, sorted, the names the queue's items are assigned to. It is absent when every item
  is for anyone. The counts and names cover only the items the caller may see.
- `GET /api/review/{queue}/next` answers the next pending item, or 204 when none is left:
  `{queue, item, target, targetId, sessionId, assignee, title, agent, flags, config, configs?, values, command, pending}`.
- In an item, `values` describes what the config takes and `command` is the `coding.sh review done`
  line that scores it.
- In a queue of turns (`review create --grain turn`), `target` is `event` and `targetId` is the
  turn's prompt event.
- A turn's item adds `prompt`, the prompt's text cut to 500 characters, and `eventOffset`, the
  prompt's place among the session's events from 0. On `coding.sh ui` it also adds `turn`, the
  turn's number.
- `POST /api/review/{queue}/{item}` takes `{"value": …, "comment": "…"}` (single-config) or
  `{"scores": {"<config>": …}, "comment": "…"}` (multi-config or single). All values are checked
  through `POST /api/scores` before writing, then the item is marked done (`scoreId`, plus `scoreIds`
  for multi-config queues).
- A value that does not fit its config is a 400. `{"skip": true}` skips the item instead.
- Both answer `{item, score, scores?, next}`, where `next` is the next pending item or `null`
  (`scores` is set for multi-config completions; a skip has no `score`).
- `{item}` is the item's number or its session id. In a queue of turns it is the item's number or
  its prompt event id.
- On `coding.sh serve` with auth, the caller is the basic-auth user or read key (`name` or
  `reader:<hash>`): it is the score's `by`, `next` returns only items assigned to it or no one, and
  others answer 403.
- In `coding.sh ui` and unauthenticated loopback `coding.sh serve`, the score's `by` is the local
  OS username (falling back to `"local"`).
- A project-scoped key gets only its project's items; others answer 404. An unknown queue or
  item is a 404, and a store without review queues (the Postgres and ClickHouse plugins) answers 501.

```sh
curl -sS -X POST "$CSH/api/review/flagged/1"   -H "Authorization: Bearer $READ_KEY"   -H "Content-Type: application/json"   -d '{"value":true,"comment":"fixed the test"}'
```

### `GET /api/experiments`

Dataset experiments written by `coding.sh exp run`, newest first, without their per-case runs.
Parameters: `limit` (1 to 500, default 50), `dataset` (dataset id) and `name`. Empty for a scoped key.

```sh
curl -sS "$CSH/api/experiments?dataset=refunds&name=baseline" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "items": [{
    "id": "exp_01M6T9E8YNKKKEX4GTT1TY5XQ5", "name": "baseline", "status": "completed",
    "dataset": {"id": "refunds", "name": "refunds", "version": "09d855430b57ff15"},
    "task": {"kind": "command", "ref": "echo 4"},
    "graders": [{"id": "exact", "version": "48fe67515f989183", "kind": "exact"}],
    "trials": 1, "createdAt": 1794031166421, "finishedAt": 1794031166436,
    "summary": {"n": 3, "cases": 3, "passed": 1, "errors": 0, "ungraded": 0,
      "passRate": {"p": 0.3333333333333333, "lo": 0.06149194472039621, "hi": 0.7923403991979522}, "ciMethod": "wilson", …},
    "runCount": 3
  }]
}
```

These fields are present only when they apply:

| Field | When | Holds |
|---|---|---|
| `samples`, `summary.caseVerdicts` | `exp run --samples adaptive` | `"samples": "adaptive"`, and verdicts `passed`, `failed`, `tieBreaks`. The `passRate` interval is then biased, so use the verdicts |
| `regression` | `--stop-on-regression` stopped the run (status `cancelled`) | `{caseId, baseline}` |
| `metadata.checkpoint` | A partial record written while the run was going (status `cancelled`) | `done`, `total`, `at` |
| `metadata.weights` | `exp run --weights <SHA256>` | `sha256`: the SHA-256 of the checkpoint the task ran, 64 hex characters as given to the flag, stored in lowercase. `/api/compare` carries it as `a.weights` and `b.weights`, with `weightsWarning` when both are the same or only one side has one. `exp show --json`, `exp compare --json`, `exp list --json`, the MCP tools `experiments_list` and `experiment_compare`, `/api/compare` and `/api/experiments/{id}` add `weights.sessions`, the ids of the sessions whose `weights.checkpoint` event recorded that hash (at most 5, newest first). It is looked up when printed, never stored, and absent when no session recorded it |
| `metadata.selection` | A run of part of the dataset | `from` (`{kind: "failing"\|"errors", experiment}`), `cases`, `sample`, `seed`, `firstN`, `selected`, `of` |
| `metadata.seq` | `exp run --seq K` | `k`, `feedback`, `history` |
| `summary.seq` | `exp run --seq K` | `k`, `feedback`, `history`, `curve` (`[{k, rate, lo, hi}]`, Seq@1..K), `egs`, `lgs`, `unchangedRate`, `costToSolve`; with 2+ trials also `passAtK` (`[{k, rate}]`), `front` (`[{protocol, k, cost, success, overall}]`) and `costUnit` (`usd` or `attempts`) |
| `seq` on each run | `exp run --seq K` | `k`, `solvedAt`, `feedback`, `history`, `attempts` (`[{pass, latencyMs, costUsd?, criticCostUsd?, unchanged?, error?, feedback?}]`) |

### `GET /api/experiments/{id}`

One experiment with its case runs (up to 5,000; `runsTruncated` says when more exist). Outputs over
4,000 characters are cut and marked `outputTruncated`. Ids come from `coding.sh exp list`. Unknown
ids, and any id for a scoped key, get 404 `{"error":"experiment not found","status":404}`.

When a session recorded the experiment's weights file as a checkpoint, a top-level `weights` object
holds `sha256` and `sessions`, as `exp show --json` prints it. The stamp itself is in
`metadata.weights`.

```sh
curl -sS "$CSH/api/experiments/$EXP_A" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "id": "exp_01M6T9E8YNKKKEX4GTT1TY5XQ5", "name": "baseline", "status": "completed", …, "runCount": 3,
  "runs": [
    {"caseId": "c_992c448def7d1479", "trial": 1, "latencyMs": 11.42, "grades": [{"graderId": "exact", "result": {"score": 1, "pass": true}}], "pass": true, "startedAt": 1794031166424, "output": 4},
    {"caseId": "c_47dd42650c395e5c", "trial": 1, "latencyMs": 6.63, "grades": [{"graderId": "exact", "result": {"score": 0, "pass": false, "reason": "expected \"6\", got \"4\""}}], "pass": false, "startedAt": 1794031166429, "output": 4}
  ],
  "runsTruncated": false
}
```

### `GET /api/compare`

Paired comparison of two experiments: `a` is the baseline, `b` the candidate. Both are required.
The server computes the statistics. `partial` lists sides that were cancelled.

```sh
curl -sS "$CSH/api/compare?a=$EXP_A&b=$EXP_B" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "a": {"id": "exp_01M6T9E8YNKKKEX4GTT1TY5XQ5", "name": "baseline", "passRate": 0.3333333333333333},
  "b": {"id": "exp_01M6T9E94FSMK542B6WQHNCDMR", "name": "candidate", "passRate": 1},
  "ungraded": {"a": 0, "b": 0}, "paired": 3, "onlyInA": [], "onlyInB": [],
  "diff": {"mean": 0.6666666666666666, "lo": 0, "hi": 1, "iters": 4000},
  "mcnemar": {"b": 0, "c": 2, "n": 2, "p": 0.5}, "signFlip": {"p": 0.5, "units": 3, "method": "exact"}, "verdict": "inconclusive",
  "timing": {"interleaved": false, "gapMs": 81, "warning": "A and B ran one after the other, not interleaved, …"},
  "regressions": [], "improvements": [{"caseId": "c_47dd42650c395e5c", "a": 0, "b": 1, "delta": 1}, …],
  "graders": [{"id": "exact", "n": 3, "meanA": 0.3333333333333333, "meanB": 1, "diff": {"mean": 0.6666666666666666, "lo": 0, "hi": 1}}],
  "attrition": {"a": {"runs": 3, "completed": 3, "errored": 0, "infra": 0, "agent": 0, "ungraded": 0, "missing": 0, "lost": 0}, "b": {…}, "p": 1},
  "power": {"alpha": 0.05, "power": 0.8, "n": 3, "mde": 0.9338617396156048, "minPaired": 200, "warnings": […], …},
  "posterior": {"pBetter": 0.875, "mean": 0.2857142857142857, "lo": -0.24060826256615866, "hi": 0.7345975081216372, "prior": 1, "draws": 20000},
  "partial": []
}
```

| Field | Meaning |
|---|---|
| `signFlip` | The exact two-sided sign-flip test on the per-case differences (per-cluster sums when clustered). `units` counts cases or clusters; `method` is `exact` up to 20 changed units and `monte-carlo` above |
| `verdict` | `better` or `worse` only when `diff` excludes zero and `signFlip.p` is below 0.05 |
| `power.exact` | The exact McNemar design when some case flipped: `{"n", "discordance", "alpha", "power", "minDiscordant", "ceiling", "mde"}`. `ceiling` is the power at the largest possible gap |
| `timing.interleaved` | Also true for two cells of one `exp run` matrix (both carry the same `metadata.matrix.id`) |
| `labels` | The comparison split by case label: label key → value → `{"paired", "a", "b", "diff": {"mean", "lo", "hi"}}` over the value's cases graded on both sides. Absent when no such case has a label |

When `power.exact.mde` is `null`, no gap reaches `power`, and `power.warnings` has a `no-power`
entry.

These fields are present only when they apply:

| Field | When |
|---|---|
| `graders[].versionChanged` | The sides were graded with different grader versions: `{"a","b"}` |
| `gradersOnlyIn` | The sides were graded by different graders: `{"a":[…],"b":[…]}` |
| `instrumentWarning` | The sides were graded differently; the text says how |
| `ungradedCases` | Cases ran on both sides but have no graded run on one |
| `selectionWarning` | One side ran only on the other's failures (`exp run --failing`). The verdict is then `inconclusive` |
| `seqK` | Both sides ran `--seq` with the same K and feedback: `k`, `feedback`, `n`, `a`, `b`, `diff` |
| `seqNote` | Only one side ran `--seq`, or their K or feedback differ |
| `a.weights`, `b.weights` | The side ran with `exp run --weights`: `sha256`, and `sessions` when a session recorded that file as a checkpoint |
| `weightsWarning` | Both sides ran the same weights, or only one side records which it ran |
| `labelsChanged` | The number of cases in `labels` whose label differs between A and B. `labels` splits those by B's label |

A missing or malformed id gets 400 `{"error":"a and b must be experiment ids","status":400}`; an
unknown one gets 404 `{"error":"experiment not found","status":404}`.

### `GET /api/benchmarks`

Daily benchmarks written by `coding.sh bench run`, read from `~/.coding.sh/benchmarks/<name>/runs`.
Newest first. Each item has the latest run's leaderboard and the last 30 daily pass rates per
contender. `coding.sh ui` reads the local benchmark folder; `coding.sh serve` has none, so it
answers an empty list, as does a scoped key.

```sh
curl -sS "$CSH/api/benchmarks" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "items": [{
    "name": "coding-sh-issues", "description": "Fresh coding.sh issues each day; the agent's patch has to pass the repo's tests.",
    "counted": 24, "total": 24, "reference": "claude-code",
    "latest": {"id": "bench_codingshissues20261107", "date": "2026-11-07", "cases": 30, "mode": "scheduled", "status": "complete", "dataset": "coding-sh-issues@261107"},
    "contenders": [{"name": "codex", "model": "gpt-6.1-sol", "place": 1, "n": 30, "passed": 19, "passRate": {"p": 0.6333, "lo": 0.4551, "hi": 0.7813}}, …],
    "trend": {"claude-code": [0.6, 0.4, 0.7333, …], "codex": [0.4667, 0.3333, …]}
  }]
}
```

`counted` is the number of runs on the current protocol; `total` counts every run.

### `GET /api/benchmarks/{name}`

The same report `coding.sh bench show <name> --json` prints: the latest run, daily history per
metric, the gap to the reference contender, the pooled gap, difficulty, the anchor set, cases whose
content changed, the seed check and the failed cases.

Two things differ: `cases` is left out, and each failure carries `hasSession` (whether the session
is in this index, so the page can link to it) in place of `sessionUrl`.

Each pair in `latest.comparisons` has a `verdict`: `a` or `b` (that contender is ahead),
`tie` (no significant difference) or `no-verdict`. A run that excluded over 10% of its cases draws
no verdict: every pair says `no-verdict` and `withheld` says why, for example
`"7 of 47 cases excluded, over 10%"`. `withheld` is absent when the test decided.

```sh
curl -sS "$CSH/api/benchmarks/coding-sh-issues" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "v": 1, "bench": "coding-sh-issues", "reference": "claude-code", "window": 28,
  "latest": {"id": "bench_codingshissues20261107", "date": "2026-11-07", "summaries": […], "comparisons": […], "anchor": {…}, …},
  "history": {"pass": {"codex": [{"date": "2026-10-15", "run": "bench_codingshissues20261015", "value": 0.4667, "lo": 0.3023, "hi": 0.6386, "n": 30, "segment": 0}, …]}, "cost": {…}, …},
  "vsReference": {"codex": [{"date": "2026-10-15", "value": -0.1333, "lo": -0.3333, "hi": 0.0667, …}, …]},
  "protocolBreaks": [15],
  "pooled": {"codex": {"k": 9, "cases": 270, "random": {"mean": -0.0852, "lo": -0.1918, "hi": 0.0215}, "i2": 0.2018, …}},
  "difficulty": {"fresh": [{"date": "2026-10-15", "value": 0.5111, "n": 30}, …], "anchor": […]},
  "anchor": {"version": "v1", "cases": 10, "sha256": "…", "frozenBy": "bench_…", "history": {…}, "vsReference": {…}},
  "contentChanges": [{"key": "anchor-2", "anchor": true, "from": {"date": "2026-10-15", …}, "to": {"date": "2026-11-03", …}}],
  "seedCheck": {"ok": true, "publishedBy": {"run": "bench_codingshissues20261106", "date": "2026-11-06"}, "checks": […]},
  "failures": {"codex": [{"caseId": "2026-11-07-004", "failure": "wrong", "detail": "tsc: 1 error in src/viewer/server.ts", "latencyMs": 223519, "sessionId": "…", "hasSession": true}, …]},
  "unsolved": [{"caseId": "2026-11-07-011", "input": "…"}]
}
```

A name outside `[a-z0-9][a-z0-9._-]*` (up to 63 characters) gets 400 `{"error":"invalid benchmark name","status":400}`;
a benchmark with no runs gets 404 `{"error":"benchmark not found","status":404}`.

### `GET /api/workflows`

Workflow runs recorded by `coding.sh workflows`, newest first: the list `coding.sh workflows list
--json` prints. Filters: `limit` (1 to 500, default 50), `framework` and `name`. `coding.sh ui`
reads the local workflow store; `coding.sh serve` has none, so it answers an empty list, as does a
scoped key.

```sh
curl -sS "$CSH/api/workflows?limit=1" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "runs": [{
    "id": "wf_45d472ff-246", "framework": "claude-code-workflow", "name": "improve", "status": "ok",
    "error": null, "startedAt": "2026-11-08T09:12:04.000Z", "endedAt": "2026-11-08T10:40:51.000Z",
    "wallMs": 5327000, "agents": 14, "costUsd": 31.2, "tokens": 18450210, "variant": null,
    "experimentId": null, "caseId": null, "resumedFrom": null, "hostSessionId": "…", "tags": []
  }]
}
```

`error` is why a run that `workflows run` started failed, as its driver reported it (`timed out`,
the last lines of its stderr, or its exit code), redacted. It is null otherwise. A `limit` outside 1
to 500 or a malformed `framework` gets 400.

### `GET /api/workflows/{id}`

One run, as `coding.sh workflows show <run> --json` prints it: `run` (the list fields plus `stats`
and, when set, `concurrencyCap`) and `nodes` (every node but subagent, tool and LLM nodes, as
`show` without `--tree`). The CLI's `run` also has `output`, what the run returned; this endpoint
leaves it out.

`/api/workflows/{id}/gantt` answers the timeline `workflows show --gantt --json` prints: `phases`
with one row per node (`start`, `end`, `status`, `critical`), and `concurrency` over time.

```sh
curl -sS "$CSH/api/workflows/wf_45d472ff-246/gantt" -H "Authorization: Bearer $READ_KEY"
```

```json
{
  "runId": "wf_45d472ff-246", "startedAt": 1794128524000, "endedAt": 1794133851000, "cap": 8,
  "phases": [{"name": "Build", "rows": [{"nodeId": "…", "label": "store", "start": 1794128530000, "end": 1794129912000, "status": "ok", "critical": true, "costUsd": 2.1}, …]}],
  "concurrency": [{"t": 1794128530000, "running": 6}, …]
}
```

An unknown run gets 404, as does any other path under it, and on `coding.sh serve` every run.

### `GET /api/tasks`, `GET /api/runs`, `GET /api/bundles`

Eval tasks (`coding.sh eval`), runs (`coding.sh compare`) and harness bundles (`coding.sh harness`). All three
answer `{"items":[…]}` and are empty for a scoped key.

| Route | Filters | Notes |
|---|---|---|
| `/api/tasks` | `status` (`draft`, `validated` or `archived`), `tag` | |
| `/api/runs` | `experimentId`, `taskId`, `bundleId` | Run fields below |
| `/api/bundles` | | `id`, `name`, `agent`, `model`, `createdAt` and `note` only; overlay files stay behind `/api/blobs` |

A run carries these fields when they apply:

| Field | Meaning |
|---|---|
| `cellKey` | The content key `compare --reuse` matches on. Absent on older runs |
| `reusedFrom` | The id of the run `compare --reuse` copied this one from |
| `tamper` | Set when the run's diff was checked: `flagged`, `flags` (each with `kind`, `path`, `why` and `detail`) and `addedTests`, the existing test files the agent only added new test cases to (absent when none) |
| `verifierOutput` | The end of what the verifier printed: `stdout` and `stderr`, each the last 4096 characters, colour codes removed, redacted with `capture.redact` and `capture.redactPatterns`. An empty stream is absent, and so is the field when both were |
| `repair` | From `compare --repair`: `signal` (`bit` or `names`), `mode` (`resume` or `fresh`), `limit`, `rounds`, `pass`, `falseAlarm` and `falseAlarmFired` with `--false-alarm`, and `skipped` (`error` or `timeout`) when the first attempt could not be repaired |
| `repair.pass` | The outcome after the last round. `pass` on the run stays the first attempt's |
| `repair.rounds[]` | `n`, `pass`, `verifierExit`, `verifierOutput`, `durationMs`, `usage`, `sessionId`, `diffBlob`; `unchanged` when the round changed no file, `tamper` when its diff tampers with tests, `namesParsed` with signal `names` |
| `agentVersion` | The agent release the run started on (the adapter's detected version). Absent when the adapter can't tell, and on older runs |
| `isolation` | How the verifier's tree was built: `carried`, `stripped` and `skipped`, below. Absent with `--no-isolation`, on a task without a verifier command, and on older runs |
| `isolation.carried` | The agent's changes applied to the fresh start tree |
| `isolation.stripped` | Each change left out, with `path`, `why` (`hook`, `config`, `scripts`, `verifier`, `dependency`, `symlink` or `special`) and `change` (`add`, `modify` or `delete`) |
| `isolation.skipped` | Why the tree could not be isolated |
| `traceId` | The trace id the agent got in `TRACEPARENT` with `compare --otel` |
| `sequence` | The run's place (`stream`, `step`) with `compare --sequential` |

`coding.sh compare --json` adds `claims` with `baseline` and `candidate` when the final answer
(`agent.finalText`) of at least one run in either arm claims success. Each arm has `runs`,
`claims`, `failureReports`, `claimRate` (claims / runs), `claimPrecision` (verifier passes among
claims, absent when the arm made no claim), `silentFailures` (claims the verifier failed) and
`silentFailureRate` (silent failures / runs). Cancelled, superseded and infrastructure-lost runs
are left out.

```sh
curl -sS "$CSH/api/tasks?status=validated" -H "Authorization: Bearer $READ_KEY"
```

```json
{"items":[]}
```

### `GET /api/update`

Release check for the viewer's update banner. `coding.sh serve` never checks, so it always answers:

```sh
curl -sS "$CSH/api/update" -H "Authorization: Bearer $READ_KEY"
```

```json
{"current":"","latest":null,"updateAvailable":false,"url":null,"command":"","checkedAt":null}
```

### `GET /api/star`, `POST /api/star`

The viewer's "star on GitHub" card. Only `coding.sh ui` answers; `coding.sh serve` and every other host answer 404. Neither call makes a network request. The state is `star.json` in the coding.sh home.

- `GET` returns `{"show": true}` when the first run was 3 or more days ago, the store holds at least 5 top-level sessions (subagents do not count), and neither `dismissedAt` nor `starredAt` is set. Otherwise it returns `{"show": false}`.
- The prompt is off, and nothing is written, when `CODING_SH_NO_STAR_PROMPT` is set to a value other than empty, `0` or `false`, or `NO_UPDATE_NOTIFIER` is set to anything (even empty).
- It is also off in CI: when `CI`, `CONTINUOUS_INTEGRATION`, `BUILD_NUMBER`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE` or `TF_BUILD` is set to such a value.
- `POST` takes `{"action": "dismiss"}` or `{"action": "starred"}` as JSON and records `dismissedAt` or `starredAt`. Any other action answers 400. The body is capped at 1 KB and the `Origin` must match the host.

Either one ends the card and the one line `coding.sh` prints in a terminal.

### `GET /api/work`, `POST /api/work/ack`, `POST /api/work/snooze`

The viewer's Work page (`#/work`): the queue [`coding.sh work`](cli.md#codingsh-work) prints. Only `coding.sh ui` answers; `coding.sh serve` and every other host answer 404, because acks and snoozes live in `work.json` in this machine's coding.sh home.

`GET` takes the `work` command's filters as query parameters:

| Parameter | Meaning |
|---|---|
| `since` | the window, default `7d` |
| `agent` | a name, or several separated by commas |
| `repo` | one repo |
| `stage` | only items in these stages, hidden ones too, like `--stage`: repeated, or a comma list (`review,approval`) |
| `kind` | only `research` or `change` items, like `--kind`: repeated, or a comma list |
| `bucket` | only active items in these buckets, like `--bucket`: repeated, or a comma list (`blocked,failed`) |
| `risk` | only items with this supervision risk (`medium` or `high`), including running items, like `--risk`: repeated, or a comma list |
| `q` | trimmed case-insensitive substring match against title, repo, branch, id, workflow name or reason |
| `all=1` | show hidden items, like `--all` |
| `limit` | default 20, at most 1000 |

It returns what `coding.sh work --json` returns for the same store and filters, plus `members` (each listed item's session ids, main first, up to 50) and `hiddenBy` (hidden counts by `running`, `done`, `acked` or `snoozed`). A bad `since`, `limit`, `stage`, `kind`, `bucket` or `risk` answers 400.

`totals` counts every item the answer holds before `limit` cuts it, by bucket, with `hidden` for hidden items (0 unless `all=1`, `stage` or `risk` lists them). The page's headings read "20 of 671" from it.

Item fields for workflow runs, replaced failures, linked worktrees, supervision risk and proofs:

- A workflow run's item has `workflow`: the run's `id`, its `name` when known, and `phases`. Each phase has its `name` (absent if none), `agents`, `running`, `failed`, `done`, and `costUsd` when known.
- A failed item that a later item on the same branch replaced has `supersededBy`, that item's id.
- A sibling from the same fan-out (the same `startedBy` or run id) replaces a failed item only when both have the same title. An untitled item matches none.
- An item whose main session ran in a linked worktree has `repoMain`, the root of the repo's main checkout. `repo` stays the worktree. It is absent in a main checkout.
- An item whose sessions carry context degradation risk has `supervisionRisk` (`medium` or `high`) and sorted unique `riskReasons`. Both are absent when risk is low.
- An item with formal-verification activity has `proof` (`langs`, `checks`, `passed`, `failed`, and non-zero `escapeRemaining` or `oscillatingChecks`), aggregated across member sessions. Absent otherwise.
- The top-level `needYou` counts blocked and failed items that are neither probably closed nor superseded.

- `POST /api/work/ack` takes `{"id": "w1a2b3c"}` and acknowledges the item's current cause, as `coding.sh work ack` does. It returns `id`, `acked: true`, the `bucket` and its `label`, and `now`, the item after the ack.
- An item with no cause to acknowledge returns `id`, `acked: false` and `hidden`, and writes nothing.
- `POST /api/work/snooze` takes `{"id": "w1a2b3c", "duration": "1h"}` and hides the item until then, as `coding.sh work snooze` does. It returns `id`, `snoozedUntil` (an ISO time) and the `bucket` the snooze holds.
- Both writes look the item up in the last 7 days, or the window in `?since=`. An item not in the window answers 404.
- An id that is not an item id, or a duration that does not parse, answers 400. The body must be JSON, is capped at 1 KB, and the `Origin` must match the host.

### `POST /api/work/ack-batch`

Acknowledges matching active items in one `work.json` write, using `GET /api/work`'s query filters. Only `coding.sh ui` answers.

- JSON body (capped at 16 KB, same-origin `Origin` required): one or more of `probablyClosed: true`, `group`, `bucket` or `ids`, plus optional `dryRun: true`.
- Returns `{acked, ids}` (plus `dryRun: true` when previewing). Missing selectors or bad values answer 400.

### `GET /api/work/{id}`

The viewer's item page (`#/w/<id>`): one item, as `coding.sh work show <id> --json` prints it, built by the same code, plus the list's `now` and `index` and, for a superseded failure, `sessionOf`. It leaves out the CLI's `indexUpdatedAt`, `asOf` and `pending`: `index` gives the index's age. Only `coding.sh ui` answers.

It takes `since`, `agent` and `repo` as `GET /api/work` does. An id that is not an item id answers 400; an item not in the window, or not matching the filters, answers 404.

### `GET /api/ingest`

Progress of the local spool ingest, for the viewer's "Indexing N files…" pill.

- `coding.sh ui` ingests in a background worker after it starts listening, so pages answer from what is already indexed while `filesPending` counts down.
- `lastIngestAt` is the end of the last finished pass (epoch ms), `null` before the first.
- Under `coding.sh ui`, `refolding` is `true` while the worker folds the stored sessions again because another version folded them. The pill then says "Rebuilding stats…"; sessions not reached yet keep the older stats and flags. It is absent otherwise.
- Under `coding.sh ui`, `importing` is `true` while past sessions are being imported (the background import `coding.sh init` starts when its 8 seconds run out). The pill and the empty session list then say "Importing past sessions…".
- Under `coding.sh ui` on its own home, `index` gives the age of the last finished ingest: `updatedAt`, `text` (`index updated 4m ago`), and `stale: true` when it is 15 minutes old and no ingest runs.

`coding.sh serve` ingests events as they arrive, so it always answers:

```sh
curl -sS "$CSH/api/ingest" -H "Authorization: Bearer $READ_KEY"
```

```json
{"ingesting":false,"filesPending":0,"lastIngestAt":null}
```
