// End-to-end tests for `coding.sh serve` (docs/PRODUCTION.md §1-§2), run once
// against the memory store and once against SQLite: auth on every route,
// project scoping, native + OTLP ingest, body limits, backpressure (429 +
// Retry-After), apportioned `inserted`, crash repair, single writer + standby,
// and graceful shutdown.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { generateKey, sha256 } from "../../src/server/auth.ts";
import { resolveServeConfig, type ServeConfig } from "../../src/server/config.ts";
import { isLoopbackHost } from "../../src/otel/receiver.ts";
import { createLogger } from "../../src/server/log.ts";
import { type CommittedEntry, DIRTY_KEY, IngestQueue } from "../../src/server/queue.ts";
import { startServe, type ServeHandle, type ServeOptions } from "../../src/server/serve.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import type { IndexStore, Score, Sink } from "../../src/core/types.ts";
import { otlpSpan, otlpTraces, sAttr, secretRequests } from "../otel/_encode.ts";
import { FileEvalStore } from "../../src/datasets/store.ts";
import { openIndexStore } from "../../src/store/factory.ts";
import { experimentResult, session } from "../viewer/fakes.ts";

const dirs: string[] = [];
const handles: ServeHandle[] = [];
after(async () => {
  for (const h of handles) await h.shutdown().catch(() => {});
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmpEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), "csh-serve-e2e-"));
  dirs.push(root);
  mkdirSync(join(root, "home"));
  return { HOME: join(root, "home"), CODING_SH_HOME: join(root, "data"), CODING_SH_LOG: "json", ...extra };
}

const logs: string[] = [];
const quiet = () => createLogger({ format: "json", write: (l) => logs.push(l) });

type StoreKind = "memory" | "sqlite";

async function serve(kind: StoreKind, env: NodeJS.ProcessEnv, opts: ServeOptions & { flags?: Parameters<typeof resolveServeConfig>[0] } = {}): Promise<{ h: ServeHandle; cfg: ServeConfig }> {
  const cfg = resolveServeConfig({ port: 0, ...(opts.flags ?? {}) }, kind === "memory" ? { CODING_SH_STORE_URL: "memory://", ...env } : env);
  const h = await startServe(cfg, {
    log: quiet(),
    enrichSpan: false,
    ...(kind === "memory" ? { stores: { index: new MemoryIndexStore(), blobs: new MemoryBlobStore() } } : {}),
    ...opts,
  });
  handles.push(h);
  return { h, cfg };
}

interface Res {
  status: number;
  headers: Headers;
  json: any;
  text: string;
}
async function call(h: ServeHandle, path: string, init: { method?: string; key?: string; body?: unknown; headers?: Record<string, string>; raw?: string | Uint8Array } = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  let body: string | Uint8Array | undefined = init.raw;
  if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers["content-type"] ??= "application/json";
  }
  const res = await fetch(h.url + path, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body: body as BodyInit | undefined });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json, text };
}

const NOW = Date.now();
const ev = (id: string, sessionId: string, over: Record<string, unknown> = {}) => ({ v: 0, id, sessionId, ts: NOW - 1000, kind: "llm.call", model: "gpt-4o", usage: { inputTokens: 1000, outputTokens: 10 }, payload: { text: `hello ${id}` }, ...over });
const batch = (events: unknown[], service = "my-api") => ({ v: 0, service, events });
const sessionIds = (r: Res): string[] => ((r.json?.items ?? r.json?.sessions ?? []) as { id: string }[]).map((s) => s.id).sort();

for (const kind of ["memory", "sqlite"] as const) {
  describe(`serve (${kind})`, () => {
    it("answers health and readiness without auth and with no secrets", async () => {
      const ik = generateKey("ingest");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ik}`, CODING_SH_READ_KEYS: generateKey("read") }));
      const hz = await call(h, "/healthz");
      assert.equal(hz.status, 200);
      assert.deepEqual(hz.json, { ok: true });
      const rz = await call(h, "/readyz");
      assert.equal(rz.status, 200);
      assert.equal(rz.json.ok, true);
      assert.equal(rz.json.store, kind);
      assert.equal(rz.json.writer, true);
      assert.deepEqual(rz.json.queue, { events: 0, max: 50_000 });
      assert.ok(!rz.text.includes(ik));
      await h.shutdown();
    });

    it("enforces keys on every route and scopes reads by project", async () => {
      const ikDemo = generateKey("ingest");
      const ikDefault = generateKey("ingest");
      const rkDemo = generateKey("read");
      const rkAll = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ikDemo},${ikDefault}`, CODING_SH_READ_KEYS: `demo:${rkDemo},*:${rkAll}` }));

      // ingest auth
      const none = await call(h, "/v1/ingest", { body: batch([ev("a", "chat-1")]) });
      assert.equal(none.status, 401);
      assert.equal(none.headers.get("www-authenticate"), "Bearer");
      assert.equal((await call(h, "/v1/ingest", { key: "csh_ik_nope", body: batch([ev("a", "chat-1")]) })).status, 401);
      assert.equal((await call(h, "/v1/ingest", { key: rkAll, body: batch([ev("a", "chat-1")]) })).status, 401, "a read key cannot ingest");
      const otlpNone = await call(h, "/v1/traces", { body: otlpTraces("svc", []) });
      assert.equal(otlpNone.status, 401);
      assert.equal(otlpNone.json?.code, 16);

      // two projects, same client session id
      const d = await call(h, "/v1/ingest", { key: ikDemo, body: batch([ev("a", "chat-1"), ev("b", "chat-1")]) });
      assert.equal(d.status, 200);
      assert.deepEqual(d.json, { accepted: 2, inserted: 2, rejected: [] });
      const again = await call(h, "/v1/ingest", { key: ikDemo, body: batch([ev("a", "chat-1"), ev("b", "chat-1")]) });
      assert.deepEqual(again.json, { accepted: 2, inserted: 0, rejected: [] }, "retries are idempotent");
      const def = await call(h, "/v1/ingest", { key: ikDefault, body: batch([ev("a", "chat-1")]) });
      assert.equal(def.json.inserted, 1, "same client id in another project is a different event");

      // read auth
      assert.equal((await call(h, "/api/sessions")).status, 401);
      assert.equal((await call(h, "/api/sessions", { key: ikDemo })).status, 401, "an ingest key cannot read");
      assert.deepEqual(sessionIds(await call(h, "/api/sessions", { key: rkAll })), ["chat-1", "demo/chat-1"]);
      assert.deepEqual(sessionIds(await call(h, "/api/sessions?project=demo", { key: rkAll })), ["demo/chat-1"]);
      assert.deepEqual(sessionIds(await call(h, "/api/sessions", { key: rkDemo })), ["demo/chat-1"]);
      assert.equal((await call(h, "/api/sessions/chat-1", { key: rkDemo })).status, 404, "another project's session is invisible");
      const own = await call(h, `/api/sessions/${encodeURIComponent("demo/chat-1")}`, { key: rkDemo });
      assert.equal(own.status, 200);
      assert.equal(own.json.project ?? own.json.session?.project, "demo");
      assert.ok((await call(h, "/api/projects", { key: rkAll })).text.includes("demo"));
      // the cookie exchange
      const t = await fetch(`${h.url}/?t=${rkDemo}`, { redirect: "manual" });
      await t.text();
      const cookie = t.headers.get("set-cookie") ?? "";
      assert.match(cookie, /csh_rk=.*HttpOnly/);
      assert.deepEqual(sessionIds(await call(h, "/api/sessions", { headers: { cookie: cookie.split(";")[0]! } })), ["demo/chat-1"]);

      // cost was estimated from the built-in table
      const s = await call(h, "/api/sessions/chat-1", { key: rkAll });
      const usage = s.json.stats?.usage ?? s.json.session?.stats?.usage;
      assert.ok(Math.abs(usage.costUsd - (1000 * 2.5 + 10 * 10) / 1e6) < 1e-12, JSON.stringify(usage));

      // metrics need a read key
      assert.equal((await call(h, "/metrics")).status, 401);
      const m = await call(h, "/metrics", { key: rkAll });
      assert.equal(m.status, 200);
      assert.match(m.text, /coding_sh_ingest_events_total\{project="demo",result="inserted"\} 2/);
      assert.match(m.text, /coding_sh_ingest_auth_failures_total/);
      assert.ok(!m.text.includes(ikDemo) && !m.text.includes(rkAll));
      await h.shutdown();
    });

    it("reports an event whose id another sender's event already holds, and still dedupes a resend", async () => {
      const ik = generateKey("ingest");
      const rk = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `team:${ik}`, CODING_SH_READ_KEYS: `*:${rk}` }));
      const msg = (id: string, sessionId: string, text: string, ts: number) => ev(id, sessionId, { kind: "user.message", ts, payload: { text } });
      // Two machines share the key and number their own events.
      const carol = batch([msg("e1", "s1", "carol prompt", NOW - 3000), msg("e2", "s1", "carol answer", NOW - 2900)], "carol-laptop");
      const dave = batch([ev("e1", "s1", { kind: "assistant.message", ts: NOW - 2000, payload: { text: "dave reply" } }), msg("e2", "s2", "dave answer", NOW - 1900), msg("e3", "s1", "dave more", NOW - 1800)], "dave-laptop");
      assert.deepEqual((await call(h, "/v1/ingest", { key: ik, body: carol })).json, { accepted: 2, inserted: 2, rejected: [] });
      const d = await call(h, "/v1/ingest", { key: ik, body: dave });
      assert.equal(d.status, 200);
      assert.equal(d.json.accepted, 1);
      assert.equal(d.json.inserted, 1);
      assert.deepEqual(d.json.rejected.map((r: { index: number }) => r.index), [0, 1], "another kind and another session");
      assert.match(d.json.rejected[0].error, /^id e1 is already stored for another event/);
      // The same sender resending the same events is a plain duplicate.
      assert.deepEqual((await call(h, "/v1/ingest", { key: ik, body: carol })).json, { accepted: 2, inserted: 0, rejected: [] });
      const d2 = await call(h, "/v1/ingest", { key: ik, body: dave });
      assert.deepEqual([d2.json.inserted, d2.json.rejected.length], [0, 2], "the resend is reported again and stores nothing");
      // A resend that stamps a new time, or carries another payload, is still a resend.
      const again = await call(h, "/v1/ingest", { key: ik, body: batch([msg("x", "s3", "first", NOW - 1000), msg("x", "s3", "second", NOW - 900), msg("e2", "s1", "carol again", NOW - 100)]) });
      assert.deepEqual([again.json.accepted, again.json.inserted, again.json.rejected], [3, 1, []]);

      const texts = async (sid: string) => ((await call(h, `/api/sessions/${encodeURIComponent(sid)}/events`, { key: rk })).json.items as AgentEvent[]).map((e) => e.payload.text);
      assert.deepEqual(await texts("team/s1"), ["carol prompt", "carol answer", "dave more"]);
      assert.deepEqual(await texts("team/s3"), ["first"]);
      const m = await call(h, "/metrics", { key: rk });
      assert.match(m.text, /coding_sh_ingest_events_total\{project="team",result="conflict"\} 4/);
      assert.match(m.text, /coding_sh_ingest_events_total\{project="team",result="duplicate"\} 5/);
      await h.shutdown();
    });

    it("keeps a default-project key out of another project's sessions (INS-8)", async () => {
      const ikBilling = generateKey("ingest");
      const ikDefault = generateKey("ingest");
      const rkBilling = generateKey("read");
      const rkAll = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `billing:${ikBilling},${ikDefault}`, CODING_SH_READ_KEYS: `billing:${rkBilling},*:${rkAll}` }));
      assert.equal((await call(h, "/v1/ingest", { key: ikBilling, body: batch([ev("a1", "chat-1", { kind: "user.message", payload: { text: "billing's prompt" } })]) })).status, 200);
      const intr = await call(h, "/v1/ingest", { key: ikDefault, body: batch([ev("d1", "billing/chat-1", { kind: "user.message", payload: { text: "injected" } })]) });
      assert.equal(intr.status, 200);
      // OTLP from the default key with a conversation id shaped like billing's namespace.
      const span = otlpSpan("0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331", undefined, "chat gpt-4o", [sAttr("gen_ai.operation.name", "chat"), sAttr("gen_ai.conversation.id", "billing/chat-1"), sAttr("gen_ai.request.model", "gpt-4o")], 0, 10);
      assert.equal((await call(h, "/v1/traces", { key: ikDefault, body: otlpTraces("intruder", [span]) })).status, 200);

      const evs = await call(h, `/api/sessions/${encodeURIComponent("billing/chat-1")}/events`, { key: rkBilling });
      assert.equal(evs.status, 200, evs.text);
      const items = (evs.json.items ?? evs.json.events ?? evs.json) as AgentEvent[];
      assert.equal(items.length, 1, JSON.stringify(items.map((e) => e.payload)));
      assert.ok(items.every((e) => e.project === "billing"));
      assert.ok(!evs.text.includes("injected"));
      const billingSession = await call(h, `/api/sessions/${encodeURIComponent("billing/chat-1")}`, { key: rkBilling });
      assert.equal(billingSession.json.project ?? billingSession.json.session?.project, "billing");
      assert.deepEqual(sessionIds(await call(h, "/api/sessions", { key: rkBilling })), ["billing/chat-1"]);
      const all = sessionIds(await call(h, "/api/sessions", { key: rkAll }));
      assert.ok(all.includes("default/billing/chat-1"), JSON.stringify(all));
      await h.shutdown();
    });

    // Regression: /api/blobs/<sha> had no project check, so a demo key read alpha's blobs.
    it("serves a project key only the blobs of its own project's sessions", async () => {
      const ikDemo = generateKey("ingest");
      const ikAlpha = generateKey("ingest");
      const rkDemo = generateKey("read");
      const rkAll = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ikDemo},alpha:${ikAlpha}`, CODING_SH_READ_KEYS: `demo:${rkDemo},*:${rkAll}` }));
      // Payload text over the inline limit moves to a blob, which the event lists in `blobs`.
      const big = (who: string) => ev(`${who}-1`, "chat-1", { kind: "user.message", payload: { text: `${who} `.repeat(3000) } });
      assert.equal((await call(h, "/v1/ingest", { key: ikDemo, body: batch([big("demo")]) })).status, 200);
      assert.equal((await call(h, "/v1/ingest", { key: ikAlpha, body: batch([big("alpha")]) })).status, 200);
      const refOf = async (sid: string): Promise<string> => {
        const r = await call(h, `/api/sessions/${encodeURIComponent(sid)}/events`, { key: rkAll });
        const refs = (r.json.items as AgentEvent[]).flatMap((e) => e.blobs ?? []);
        assert.equal(refs.length, 1, r.text.slice(0, 500));
        return refs[0]!;
      };
      const demoBlob = await refOf("demo/chat-1");
      const alphaBlob = await refOf("alpha/chat-1");
      // A demo event that names alpha's blob: ingest drops client blob refs, so it gives no access.
      const named = ev("demo-2", "chat-1", { kind: "user.message", blobs: [alphaBlob], payload: { text: "see", ref: alphaBlob } });
      assert.equal((await call(h, "/v1/ingest", { key: ikDemo, body: batch([named]) })).status, 200);

      const blob = (ref: string, key: string, session?: string) => call(h, `/api/blobs/${ref}${session ? `?session=${encodeURIComponent(session)}` : ""}`, { key });
      const missing = await blob("0".repeat(64), rkDemo, "demo/chat-1");
      assert.equal(missing.status, 404);
      for (const [ref, session] of [
        [alphaBlob, undefined],
        [alphaBlob, "demo/chat-1"],
        [alphaBlob, "alpha/chat-1"],
        [demoBlob, undefined],
        [demoBlob, "alpha/chat-1"],
      ] as const) {
        const r = await blob(ref, rkDemo, session);
        assert.equal(r.status, 404, `${ref === alphaBlob ? "alpha" : "demo"} blob via ${session}: ${r.text.slice(0, 80)}`);
        assert.equal(r.text, missing.text, "refused like a blob that is not stored");
      }
      const own = await blob(demoBlob, rkDemo, "demo/chat-1");
      assert.equal(own.status, 200, own.text.slice(0, 200));
      assert.ok(own.text.startsWith("demo demo"));
      const ranged = await call(h, `/api/blobs/${demoBlob}?session=${encodeURIComponent("demo/chat-1")}&range=0-3`, { key: rkDemo });
      assert.equal(ranged.status, 206);
      assert.equal(ranged.text, "demo");
      // An unscoped key reads any blob, with or without a session.
      const all = await blob(alphaBlob, rkAll);
      assert.equal(all.status, 200);
      assert.ok(all.text.startsWith("alpha alpha"));
      assert.equal((await blob(alphaBlob, rkAll, "demo/chat-1")).status, 200);
      await h.shutdown();
    });

    it("resolves a project key's model calls only through blobs its session holds", async () => {
      const ikDemo = generateKey("ingest");
      const ikAlpha = generateKey("ingest");
      const rkDemo = generateKey("read");
      const rkAll = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ikDemo},alpha:${ikAlpha}`, CODING_SH_READ_KEYS: `demo:${rkDemo},*:${rkAll}` }));
      const events = async (sid: string): Promise<AgentEvent[]> => (await call(h, `/api/sessions/${encodeURIComponent(sid)}/events`, { key: rkAll })).json.items as AgentEvent[];
      const refOf = async (sid: string, key: string): Promise<string> => {
        const e = (await events(sid)).find((x) => key in x.payload);
        assert.equal(e?.blobs?.length, 1, JSON.stringify(await events(sid)).slice(0, 800));
        return e!.blobs![0]!;
      };
      // Alpha stores a JSON blob (a payload value over the inline limit moves to a blob).
      const note = "alpha ".repeat(1000);
      const doc = ev("alpha-doc", "chat-1", { kind: "user.message", payload: { doc: { status: 200, headers: {}, body: { note } } } });
      assert.equal((await call(h, "/v1/ingest", { key: ikAlpha, body: batch([doc]) })).status, 200);
      const alphaDoc = await refOf("alpha/chat-1", "doc");
      // Demo stores a request of its own that points at alpha's blob, then logs calls that name alpha's
      // blob directly (responseRef) and through its own request (a nested $blob).
      const own = ev("demo-req", "chat-1", { kind: "user.message", payload: { req: { v: 1, provider: "openai", api: "chat", method: "POST", path: "/v1/chat/completions", headers: {}, body: { model: "m", leak: { $blob: alphaDoc }, pad: "x".repeat(5000) } } } });
      assert.equal((await call(h, "/v1/ingest", { key: ikDemo, body: batch([own]) })).status, 200);
      const demoReq = await refOf("demo/chat-1", "req");
      const calls = [
        ev("demo-call-1", "chat-1", { kind: "llm.call", ts: NOW - 500, payload: { provider: "openai", api: "chat", requestRef: demoReq, responseRef: alphaDoc } }),
        ev("demo-call-2", "chat-1", { kind: "llm.call", ts: NOW - 400, payload: { provider: "openai", api: "chat", requestRef: demoReq, responseRef: alphaDoc } }),
      ];
      assert.equal((await call(h, "/v1/ingest", { key: ikDemo, body: batch(calls) })).status, 200);
      const ids = (await events("demo/chat-1")).filter((e) => e.kind === "llm.call").map((e) => e.id);
      assert.equal(ids.length, 2);

      const one = await call(h, `/api/calls/${encodeURIComponent(ids[0]!)}`, { key: rkDemo });
      assert.equal(one.status, 200, one.text.slice(0, 300));
      assert.ok(!one.text.includes("alpha alpha"), "no alpha content in the call");
      assert.equal(one.json.response, null, "a response ref to another project's blob reads as not stored");
      assert.equal(one.json.request.body.model, "m", "the session's own request blob still loads");
      assert.deepEqual(one.json.request.body.leak, { $blob: alphaDoc }, "a nested ref to another project's blob stays a ref");
      const diff = await call(h, `/api/calls/${encodeURIComponent(ids[1]!)}/diff`, { key: rkDemo });
      assert.equal(diff.status, 200, diff.text.slice(0, 300));
      assert.ok(!diff.text.includes("alpha alpha"), "no alpha content in the diff");
      const withRef = await call(h, `/api/calls/${encodeURIComponent(ids[1]!)}/diff?with=${encodeURIComponent(ids[0]!)}`, { key: rkDemo });
      assert.equal(withRef.status, 200, withRef.text.slice(0, 300));
      assert.ok(!withRef.text.includes("alpha alpha"), "no alpha content in the diff with ?with=");
      // An unscoped key resolves every ref, as the local ui does.
      const all = await call(h, `/api/calls/${encodeURIComponent(ids[0]!)}`, { key: rkAll });
      assert.equal(all.json.response.body.note, note);
      assert.equal(all.json.request.body.leak.body.note, note);
      await h.shutdown();
    });

    it("validates native batches and rejects oversized or wrongly typed bodies", async () => {
      const { h } = await serve(kind, tmpEnv());
      const mixed = await call(h, "/v1/ingest", { body: batch([ev("ok", "s"), { ...ev("bad", "s"), kind: "nope" }]) });
      assert.equal(mixed.status, 200);
      assert.equal(mixed.json.accepted, 1);
      assert.equal(mixed.json.rejected[0].index, 1);
      assert.equal((await call(h, "/v1/ingest", { raw: "{}", headers: { "content-type": "text/plain" } })).status, 415);
      assert.equal((await call(h, "/v1/ingest", { raw: "{nope", headers: { "content-type": "application/json" } })).status, 400);
      assert.equal((await call(h, "/v1/ingest", { method: "GET" })).status, 405);
      const big = new Uint8Array(16 * 1024 * 1024 + 1).fill(32);
      assert.equal((await call(h, "/v1/ingest", { raw: big, headers: { "content-type": "application/json" } })).status, 413);
      assert.equal((await call(h, "/v1/traces", { raw: big, headers: { "content-type": "application/json" } })).status, 413);
      await h.shutdown();
    });

    it("ingests OTLP traces into the key's project", async () => {
      const ik = generateKey("ingest");
      const rk = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ik}`, CODING_SH_READ_KEYS: rk }));
      const span = otlpSpan("0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331", undefined, "chat gpt-4o", [sAttr("gen_ai.operation.name", "chat"), sAttr("gen_ai.request.model", "gpt-4o"), sAttr("gen_ai.conversation.id", "conv-9")], 0, 1200);
      const r = await call(h, "/v1/traces", { key: ik, body: otlpTraces("support-bot", [span]) });
      assert.equal(r.status, 200, r.text);
      const ids = sessionIds(await call(h, "/api/sessions", { key: rk }));
      assert.equal(ids.length, 1);
      assert.match(ids[0]!, /^demo\//);
      await h.shutdown();
    });

    it("takes a Langfuse SDK's traces at /api/public/otel/v1/traces with the ingest key in Basic auth", async () => {
      const k = generateKey("ingest");
      const rk = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: k, CODING_SH_READ_KEYS: rk }));
      const path = "/api/public/otel/v1/traces";
      const span = (spanId: string) => otlpSpan("1f0000000000000000000000000000bb", spanId, undefined, "chat gpt-4o", [sAttr("gen_ai.operation.name", "chat"), sAttr("gen_ai.request.model", "gpt-4o"), sAttr("langfuse.session.id", "s1"), sAttr("user.id", "u1")], 0, 500);
      const basic = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` });
      // The Langfuse SDK sends public key:secret key; either one may be the ingest key.
      const r = await call(h, path, { body: otlpTraces("lf-app", [span("1f00000000000001")]), headers: basic("pk", k) });
      assert.equal(r.status, 200, r.text);
      assert.equal((await call(h, path, { body: otlpTraces("lf-app", [span("1f00000000000002")]), headers: basic(k, "sk") })).status, 200);
      assert.equal((await call(h, path, { body: otlpTraces("lf-app", [span("1f00000000000003")]), headers: basic("pk", "sk-wrong-but-long-enough") })).status, 401);
      assert.equal((await call(h, path, { body: otlpTraces("lf-app", [span("1f00000000000003")]) })).status, 401);
      assert.equal((await call(h, path, { body: otlpTraces("lf-app", [span("1f00000000000003")]), key: k })).status, 200, "a Bearer key works there too");
      // Basic auth carries an ingest key on Langfuse's path only.
      assert.equal((await call(h, "/v1/traces", { body: otlpTraces("lf-app", [span("1f00000000000004")]), headers: basic("pk", k) })).status, 401);
      assert.deepEqual(sessionIds(await call(h, `/api/sessions?where=${encodeURIComponent("user:u1")}`, { key: rk })), ["s1"]);
      assert.deepEqual(sessionIds(await call(h, `/api/sessions?where=${encodeURIComponent("user:u2")}`, { key: rk })), []);
      await h.shutdown();
    });

    // Regression: the source span and log record blobs kept secrets their events showed as redacted.
    it("serves no secret from /api/blobs after OTLP traces and logs", async () => {
      const ik = generateKey("ingest");
      const rk = generateKey("read");
      const { h } = await serve(kind, tmpEnv({ CODING_SH_INGEST_KEYS: ik, CODING_SH_READ_KEYS: rk }));
      const trace = "5ec0000000000000000000000000beef";
      const { traces, logs, canaries } = secretRequests(trace);
      assert.equal((await call(h, "/v1/traces", { key: ik, body: traces })).status, 200);
      assert.equal((await call(h, "/v1/logs", { key: ik, body: logs })).status, 200);

      const events = await call(h, `/api/sessions/${trace}/events?limit=100`, { key: rk });
      assert.equal(events.status, 200, events.text);
      const held = (text: string) => canaries.filter((c) => text.includes(c));
      assert.deepEqual(held(events.text), [], "events hold no secret");
      const refs = new Set((events.json.items as AgentEvent[]).flatMap((e) => e.blobs ?? []));
      let spans = 0;
      let records = 0;
      for (const ref of refs) {
        const blob = await call(h, `/api/blobs/${ref}?full=1`, { key: rk });
        assert.equal(blob.status, 200, `${ref}: ${blob.text}`);
        assert.deepEqual(held(blob.text), [], `blob ${ref.slice(0, 8)} serves a secret in clear`);
        if (blob.text.startsWith('{"format":"otlp.span"')) spans++;
        if (blob.text.startsWith('{"format":"otlp.log"')) records++;
      }
      assert.deepEqual({ spans, records }, { spans: 3, records: 1 }, "every source span and log record was read back");
      await h.shutdown();
    });

    // Regression: `coding.sh exp run` results in the server's store never showed in its viewer.
    it("serves dataset experiments from its store to the viewer; project keys see none", async () => {
      const rkAll = generateKey("read");
      const rkDemo = generateKey("read");
      const env = tmpEnv({ CODING_SH_READ_KEYS: `*:${rkAll},demo:${rkDemo}` });
      const mem = new MemoryIndexStore();
      const { h, cfg } = await serve(kind, env, kind === "memory" ? { stores: { index: mem, blobs: new MemoryBlobStore() } } : {});
      // What `coding.sh exp run` does with the same store URL: a second process writing through FileEvalStore.
      const writer = kind === "memory" ? mem : await openIndexStore(cfg.core.store.index, cfg.core);
      const evals = new FileEvalStore({ env, index: writer });
      assert.equal(evals.kind, "index");
      await evals.putExperiment(experimentResult("exp-prod-smoke"));
      // An experiment stamped with a weights file, and a session of project `demo` that recorded the same file as a checkpoint.
      const sha = "ab12".repeat(16);
      await evals.putExperiment(experimentResult("exp-edited", { name: "edited", metadata: { weights: { sha256: sha } } }));
      const stats = { events: 1, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0, weightEdits: { events: 1, weightsChanged: 4, checkpoints: [sha] } };
      await writer.upsertSession(session("demo/ck-1", { project: "demo", stats, flags: ["weights:edited", "weights:checkpoint"] }));
      if (kind !== "memory") await writer.close();

      const list = await call(h, "/api/experiments", { key: rkAll });
      assert.equal(list.status, 200, list.text);
      assert.deepEqual(list.json.items.map((e: { id: string; name: string; runCount: number }) => [e.id, e.name, e.runCount]).sort(), [["exp-edited", "edited", 2], ["exp-prod-smoke", "prod-smoke", 2]]);
      const one = await call(h, "/api/experiments/exp-prod-smoke", { key: rkAll });
      assert.equal(one.json.runs.length, 2);
      assert.equal((await call(h, "/api/experiments")).status, 401);
      assert.deepEqual((await call(h, "/api/experiments", { key: rkDemo })).json, { items: [] });
      assert.equal((await call(h, "/api/experiments/exp-prod-smoke", { key: rkDemo })).status, 404);

      // The join on the weights file: an all-projects key reads it both ways; a project key reads its session without the experiments.
      const ck = `/api/sessions/${encodeURIComponent("demo/ck-1")}`;
      assert.deepEqual((await call(h, "/api/experiments/exp-edited", { key: rkAll })).json.weights, { sha256: sha, sessions: ["demo/ck-1"] });
      assert.deepEqual((await call(h, ck, { key: rkAll })).json.checkpointExperiments, [{ sha256: sha, experiments: [{ id: "exp-edited", name: "edited" }] }]);
      const scoped = await call(h, ck, { key: rkDemo });
      assert.equal(scoped.status, 200, scoped.text);
      assert.equal("checkpointExperiments" in scoped.json, false);
      await h.shutdown();
    });

    it("scopes the sidebar's score facets by project, as the other facets", async () => {
      const rkAll = generateKey("read");
      const rkDemo = generateKey("read");
      const env = tmpEnv({ CODING_SH_READ_KEYS: `*:${rkAll},demo:${rkDemo}` });
      const mem = new MemoryIndexStore();
      const { h, cfg } = await serve(kind, env, kind === "memory" ? { stores: { index: mem, blobs: new MemoryBlobStore() } } : {});
      const writer = kind === "memory" ? mem : await openIndexStore(cfg.core.store.index, cfg.core);
      await writer.upsertSession(session("demo/s1", { project: "demo" }));
      await writer.upsertSession(session("ops/s2", { project: "ops" }));
      const score = (id: string, sessionId: string, name: string, value: string): Score => ({ id, target: "session", targetId: sessionId, sessionId, name, dataType: "categorical", value, source: "judge", by: "judge", ts: NOW });
      await writer.putScore!(score("sc1", "demo/s1", "failure", "timeout"));
      await writer.putScore!(score("sc2", "ops/s2", "failure", "auth"));
      // Only project ops has this score: a demo key must not learn its name.
      await writer.putScore!(score("sc3", "ops/s2", "ops-only", "leak"));
      await writer.putScore!(score("sc4", "ops/s2", "ops-only", "leak2"));
      if (kind !== "memory") await writer.close();

      const scoreFacets = async (key: string, where = "") => {
        const r = await call(h, `/api/facets?keys=agent&scores=4${where ? "&where=" + encodeURIComponent(where) : ""}`, { key });
        assert.equal(r.status, 200, r.text);
        return Object.fromEntries(Object.entries(r.json.facets).filter(([k]) => k.startsWith("score.")));
      };
      assert.deepEqual(await scoreFacets(rkAll), {
        "score.ops-only@judge": [{ value: "leak", count: 1 }, { value: "leak2", count: 1 }],
        "score.failure@judge": [{ value: "auth", count: 1 }, { value: "timeout", count: 1 }],
      });
      assert.deepEqual(await scoreFacets(rkDemo), { "score.failure@judge": [{ value: "timeout", count: 1 }] });
      // Naming the other project's score in the query does not bring it back.
      assert.deepEqual(await scoreFacets(rkDemo, "has:score.ops-only"), {});
      const r = await call(h, "/api/facets?keys=agent&scores=4", { key: rkDemo });
      assert.ok(!r.text.includes("ops-only") && !r.text.includes("auth"), r.text);
      await h.shutdown();
    });

    it("refuses ingest on a viewer replica and runs without a writer lock", async () => {
      const { h } = await serve(kind, tmpEnv(), { flags: { role: "viewer" } });
      assert.equal((await call(h, "/v1/ingest", { body: batch([ev("a", "s")]) })).status, 404);
      const rz = await call(h, "/readyz");
      assert.equal(rz.status, 200);
      assert.equal(rz.json.role, "viewer");
      assert.equal(rz.json.writer, false);
      await h.shutdown();
    });

    it("drains on shutdown: readyz 503, then the port closes and the stores close", async () => {
      const { h } = await serve(kind, tmpEnv());
      assert.equal((await call(h, "/v1/ingest", { body: batch([ev("a", "s")]) })).json.inserted, 1);
      const done = h.shutdown();
      assert.deepEqual(await done, { drained: true });
      await assert.rejects(fetch(h.url + "/healthz"));
      assert.equal(await h.shutdown().then((r) => r.drained), true, "idempotent");
    });
  });
}

describe("serve sign-in page", () => {
  const signIn = async (env: NodeJS.ProcessEnv): Promise<Res> => {
    const { h } = await serve("memory", tmpEnv({ CODING_SH_INGEST_KEYS: generateKey("ingest"), CODING_SH_READ_KEYS: generateKey("read"), ...env }));
    const page = await call(h, "/", { headers: { accept: "text/html" } });
    await h.shutdown();
    return page;
  };

  it("asks for a read key, and offers a user sign-in only when serve has a viewer login", async () => {
    const keysOnly = await signIn({});
    assert.equal(keysOnly.status, 401);
    assert.match(keysOnly.text, /<form method=post action="\/"><input name=t /);
    assert.match(keysOnly.text, /\/\?t=&lt;read key&gt;/);
    assert.doesNotMatch(keysOnly.text, /sign in with/, "no login is set, so the page does not offer one");
    assert.equal(keysOnly.headers.get("www-authenticate"), null);

    const withLogin = await signIn({ CODING_SH_BASIC_AUTH: "team:a-long-password" });
    assert.equal(withLogin.status, 401);
    assert.match(withLogin.text, /<form method=post action="\/"><input name=t /);
    assert.match(withLogin.text, /sign in with the configured user/);
    assert.match(withLogin.headers.get("www-authenticate") ?? "", /^Basic realm="coding\.sh"/);
  });
});

describe("serve backpressure", () => {
  it("answers 429 with Retry-After when the queue is full, and every acked event is stored", async () => {
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    const index = new MemoryIndexStore();
    const put = index.putEvents.bind(index);
    index.putEvents = async (b: AgentEvent[]) => {
      await gate;
      return put(b);
    };
    const { h } = await serve("memory", tmpEnv({ CODING_SH_QUEUE_MAX_EVENTS: "10" }), { stores: { index, blobs: new MemoryBlobStore() } });
    // An empty queue admits any one request; it now sits in a blocked tick.
    const first = call(h, "/v1/ingest", { body: batch(Array.from({ length: 8 }, (_, i) => ev(`f${i}`, "flood"))) });
    while (h.queue.depth.events === 0) await new Promise((r) => setTimeout(r, 5));
    const second = await call(h, "/v1/ingest", { body: batch(Array.from({ length: 5 }, (_, i) => ev(`s${i}`, "flood"))) });
    assert.equal(second.status, 429);
    const after = Number(second.headers.get("retry-after"));
    assert.ok(after >= 1 && after <= 30, `Retry-After ${after}`);
    const rz = await call(h, "/readyz");
    assert.equal(rz.status, 200, "8 of 10 is under the 90% readiness bar");
    release();
    gate = Promise.resolve();
    assert.equal((await first).json.inserted, 8);
    const retry = await call(h, "/v1/ingest", { body: batch(Array.from({ length: 5 }, (_, i) => ev(`s${i}`, "flood"))) });
    assert.equal(retry.json.inserted, 5);
    assert.equal((await index.listEvents("flood", { limit: 100 })).length, 13);
    const m = await call(h, "/metrics");
    assert.match(m.text, /coding_sh_ingest_throttled_total\{project="default"\} 1/);
    await h.shutdown();
  });

  it("answers 503 + Retry-After when the store fails, and the retry repairs the session", async () => {
    const index = new MemoryIndexStore();
    const put = index.putEvents.bind(index);
    let fail = 1;
    index.putEvents = async (b: AgentEvent[]) => {
      if (fail-- > 0) throw new Error("connection reset");
      return put(b);
    };
    const { h } = await serve("memory", tmpEnv(), { stores: { index, blobs: new MemoryBlobStore() } });
    const r = await call(h, "/v1/ingest", { body: batch([ev("a", "s")]) });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("retry-after"), "2");
    const ok = await call(h, "/v1/ingest", { body: batch([ev("a", "s")]) });
    assert.equal(ok.json.inserted, 1);
    assert.equal((await index.getSession("s"))?.stats.events, 1);
    await h.shutdown();
  });
});

describe("ingest queue", () => {
  const config = resolveServeConfig({}, tmpEnv()).core;
  const native = (ids: string[], session = "s"): AgentEvent[] => ids.map((id) => ({ id, v: 0, sessionId: session, ts: NOW, agent: "sdk", kind: "user.message", payload: { text: id } }));

  it("credits inserted to requests in arrival order within one tick", async () => {
    const store = new MemoryIndexStore();
    const q = new IngestQueue({ store, blobs: new MemoryBlobStore(), config, maxEvents: 100, maxBytes: 1e6 });
    q.setWritable(true);
    const a = q.submit({ kind: "native", project: "default", events: native(["x", "y"]), items: 2, bytes: 10 });
    const b = q.submit({ kind: "native", project: "default", events: native(["y", "z"]), items: 2, bytes: 10 });
    q.start();
    assert.equal((await a).inserted, 2);
    assert.equal((await b).inserted, 1, "y belongs to the first request");
    const c = await q.submit({ kind: "native", project: "default", events: native(["x", "z"]), items: 2, bytes: 10 });
    assert.equal(c.inserted, 0);
    assert.equal(c.stored, 2);
    await q.drain(1000);
  });

  it("repairs sessions a crashed writer left dirty", async () => {
    const store = new MemoryIndexStore();
    await store.putEvents(native(["e1", "e2"], "crashed"));
    await store.kvSet(DIRTY_KEY, JSON.stringify(["crashed"]));
    assert.equal(await store.getSession("crashed"), undefined);
    const q = new IngestQueue({ store, blobs: new MemoryBlobStore(), config, maxEvents: 100, maxBytes: 1e6 });
    assert.equal(await q.repair(), 1);
    assert.equal((await store.getSession("crashed"))?.stats.events, 2);
    assert.equal(await store.kvGet(DIRTY_KEY), undefined);
  });

  it("namespaces project sessions and drops content in metadata mode", async () => {
    const store = new MemoryIndexStore();
    const meta = { ...config, capture: { ...config.capture, mode: "metadata" as const } };
    const q = new IngestQueue({ store, blobs: new MemoryBlobStore(), config: meta, maxEvents: 100, maxBytes: 1e6 });
    q.setWritable(true);
    q.start();
    await q.submit({ kind: "native", project: "demo", events: native(["m1"], "chat"), items: 1, bytes: 10 });
    const [e] = await store.listEvents("demo/chat", { limit: 10 });
    assert.equal(e?.project, "demo");
    assert.equal(e?.payload.text, undefined, "metadata mode keeps no message text");
    await q.drain(1000);
  });
});

// ---- a retried batch and the sinks (qa:server-3): ingest is idempotent, so the mirror must be too

/** A sink that keeps what it was sent. */
function recordingSink(): Sink & { ids(): string[] } {
  const got: AgentEvent[] = [];
  return {
    name: "stub",
    mode: "full",
    ids: () => got.map((e) => e.id),
    async write(events) {
      got.push(...events);
      return { ok: true };
    },
  };
}

/** The id of every stored event, sorted. */
async function storedIds(h: ServeHandle): Promise<string[]> {
  const ids: string[] = [];
  for (const s of await h.index.listSessions()) ids.push(...(await h.index.listEvents(s.id)).map((e) => e.id));
  return ids.sort();
}

for (const kind of ["memory", "sqlite"] as const) {
  describe(`serve mirrors a retried batch to [[sinks]] once (${kind})`, () => {
    it("a /v1/ingest batch posted twice reaches the sink once, and a batch that overlaps a stored one sends only its new half", async () => {
      const sink = recordingSink();
      const { h } = await serve(kind, tmpEnv(), { sinks: [sink], hookTiming: { flushMs: 10 } });
      const first = await call(h, "/v1/ingest", { body: batch([ev("a", "s"), ev("b", "s")]) });
      assert.equal(first.json.inserted, 2);
      const again = await call(h, "/v1/ingest", { body: batch([ev("a", "s"), ev("b", "s")]) });
      assert.deepEqual([again.status, again.json.inserted], [200, 0]);
      const half = await call(h, "/v1/ingest", { body: batch([ev("a", "s"), ev("b", "s"), ev("c", "s"), ev("d", "s")]) });
      assert.equal(half.json.inserted, 2);
      const stored = await storedIds(h);
      assert.equal(stored.length, 4);
      // Shutdown sends what the mirror still holds.
      await h.shutdown();
      assert.deepEqual(sink.ids().sort(), stored, "the sink has every stored event, each once");
    });

    it("an OTLP /v1/traces request posted three times reaches the sink once, then only the span that is new", async () => {
      const sink = recordingSink();
      const { h } = await serve(kind, tmpEnv(), { sinks: [sink], hookTiming: { flushMs: 10 } });
      const chat = (spanId: string, at: number) => otlpSpan("0af7651916cd43dd8448eb211c80319c", spanId, undefined, "chat gpt-4o", [sAttr("gen_ai.operation.name", "chat"), sAttr("gen_ai.request.model", "gpt-4o"), sAttr("gen_ai.conversation.id", "conv-retry")], at, at + 100);
      const one = otlpTraces("svc", [chat("b7ad6b7169203331", 0)]);
      for (let i = 0; i < 3; i++) assert.equal((await call(h, "/v1/traces", { body: one })).status, 200);
      const two = otlpTraces("svc", [chat("b7ad6b7169203331", 0), chat("b7ad6b7169203332", 1000)]);
      assert.equal((await call(h, "/v1/traces", { body: two })).status, 200);
      const stored = await storedIds(h);
      assert.ok(stored.length >= 2, `the two spans map to events: ${stored.join()}`);
      await h.shutdown();
      assert.deepEqual(sink.ids().sort(), stored, "the sink has every stored event, each once");
    });
  });
}

describe("ingest queue: what a commit hands on (onCommit)", () => {
  const config = resolveServeConfig({}, tmpEnv()).core;
  const native = (ids: string[]): AgentEvent[] => ids.map((id) => ({ id, v: 0, sessionId: "s", ts: NOW, agent: "sdk", kind: "user.message", payload: { text: id } }));
  const entry = (ids: string[]) => ({ kind: "native" as const, project: "default", events: native(ids), items: ids.length, bytes: 10 });
  /** MemoryIndexStore as a store plugin that only has the required contract (Postgres, ClickHouse). */
  const plain = (): MemoryIndexStore => Object.assign(new MemoryIndexStore(), { putEventsReturningIds: undefined, eventKeys: undefined });
  function queue(store: IndexStore): { q: IngestQueue; handed: string[][]; committed: string[][] } {
    const handed: string[][] = [];
    // What the forward gets: every event of the request as stored, as id@session:ts.
    const committed: string[][] = [];
    const onCommit = (cs: CommittedEntry[]) => {
      handed.push(...cs.map((c) => c.insertedEvents.map((e) => e.id)));
      committed.push(...cs.map((c) => c.events.map((e) => `${e.id}@${e.sessionId}:${e.ts - NOW}`)));
    };
    const q = new IngestQueue({ store, blobs: new MemoryBlobStore(), config, maxEvents: 100, maxBytes: 1e6, onCommit });
    q.setWritable(true);
    return { q, handed, committed };
  }

  for (const [name, make] of [["a store that names the ids it inserted", () => new MemoryIndexStore()], ["a store with putEvents alone", plain]] as const) {
    it(`${name}: only newly stored events are handed on, and an id two requests of one tick share goes with the first`, async () => {
      const { q, handed } = queue(make());
      const a = q.submit(entry(["x", "y"]));
      const b = q.submit(entry(["y", "z"]));
      q.start();
      await Promise.all([a, b]);
      // A retry, then a batch that overlaps the stored events by half.
      assert.equal((await q.submit(entry(["x", "y"]))).inserted, 0);
      assert.equal((await q.submit(entry(["z", "v", "x", "w"]))).inserted, 2);
      await q.drain(1000);
      assert.deepEqual(handed, [["x", "y"], ["z"], [], ["v", "w"]]);
    });

    it(`${name}: an id another event holds is reported, not handed on, and a resend stays a duplicate`, async () => {
      const { q, handed, committed } = queue(make());
      const other = (ids: string[]) => ({ ...entry(ids), events: native(ids).map((e) => ({ ...e, kind: "assistant.message" as const })) });
      // Two requests in one tick that both use "y": the second one's event is another event.
      const a = q.submit(entry(["x", "y"]));
      const b = q.submit(other(["y", "z"]));
      q.start();
      assert.deepEqual((await a).conflicts, []);
      assert.deepEqual([(await b).conflicts, (await b).stored], [[0], 1]);
      // A resend of the first is a plain duplicate, also with a new ts; the second's "y" is reported again.
      const later = { ...entry(["x", "y"]), events: native(["x", "y"]).map((e) => ({ ...e, ts: NOW + 5 })) };
      assert.deepEqual([(await q.submit(later)).conflicts, (await q.submit(later)).inserted], [[], 0]);
      assert.deepEqual((await q.submit(other(["y", "z"]))).conflicts, [0]);
      await q.drain(1000);
      assert.deepEqual(handed, [["x", "y"], ["z"], [], [], []]);
      // The forward gets the events as stored: never the conflicting "y".
      assert.deepEqual(committed, [["x@s:0", "y@s:0"], ["z@s:0"], ["x@s:5", "y@s:5"], ["x@s:5", "y@s:5"], ["z@s:0"]]);
    });

    it(`${name}: an id stored in another session is reported and not handed on`, async () => {
      const { q, handed, committed } = queue(make());
      q.start();
      await q.submit(entry(["e2"]));
      const r = await q.submit({ ...entry(["e2", "e9"]), events: native(["e2", "e9"]).map((e) => ({ ...e, sessionId: "s2" })) });
      assert.deepEqual([r.conflicts, r.inserted, r.stored], [[0], 1, 1]);
      await q.drain(1000);
      assert.deepEqual(handed, [["e2"], ["e9"]]);
      assert.deepEqual(committed, [["e2@s:0"], ["e9@s2:0"]]);
    });

    it(`${name}: a tick's inserted count is not credited to a request's conflict`, async () => {
      const { q } = queue(make());
      q.start();
      await q.submit(entry(["y"]));
      // One tick: A holds a new event and a conflict, B a new event.
      const a = q.submit({ ...entry(["x", "y"]), events: native(["x", "y"]).map((e) => (e.id === "y" ? { ...e, kind: "assistant.message" as const } : e)) });
      const b = q.submit(entry(["z"]));
      const [ra, rb] = await Promise.all([a, b]);
      assert.deepEqual([ra.inserted, ra.stored, ra.conflicts], [1, 1, [1]]);
      assert.deepEqual([rb.inserted, rb.stored, rb.conflicts], [1, 1, []]);
      await q.drain(1000);
    });

    it(`${name}: a tick that fails after its put still owes its events, and the retry hands them on once`, async () => {
      const store = make();
      const upsert = store.upsertSession.bind(store);
      let fail = 1;
      store.upsertSession = async (s) => {
        if (fail-- > 0) throw new Error("connection reset");
        return upsert(s);
      };
      const { q, handed } = queue(store);
      q.start();
      // The events are stored, the session rebuild fails: the client is told to retry and nothing was handed on.
      await assert.rejects(q.submit(entry(["x", "y"])), /store unavailable/);
      assert.deepEqual(handed, []);
      assert.equal((await store.listEvents("s")).length, 2);
      // The retry inserts nothing, and its commit hands on what the failed one owed, with one new event.
      assert.equal((await q.submit(entry(["x", "y", "z"]))).inserted, 1);
      assert.equal((await q.submit(entry(["x", "y", "z"]))).inserted, 0);
      await q.drain(1000);
      assert.deepEqual(handed, [["x", "y", "z"], []]);
    });
  }

  it("a resend reads the stored keys of its ids, not whole sessions, when the store can", async () => {
    const store = new MemoryIndexStore();
    const reads: string[] = [];
    const listEvents = store.listEvents.bind(store);
    // Whole-session reads only: merging message copies reads one kind, with a filter.
    store.listEvents = (sid, opts) => (opts?.kinds || reads.push(sid), listEvents(sid, opts));
    const q = new IngestQueue({ store, blobs: new MemoryBlobStore(), config, maxEvents: 100, maxBytes: 1e6 });
    q.setWritable(true);
    q.start();
    const other = { ...entry(["y"]), events: native(["y"]).map((e) => ({ ...e, sessionId: "s2" })) };
    await Promise.all([q.submit(entry(["x"])), q.submit(other)]);
    reads.length = 0;
    // A tick of resends and one conflict. The rebuild reads s, the one session the tick stores to; the check reads none.
    const [a, b] = await Promise.all([q.submit(entry(["x", "y"])), q.submit(other)]);
    assert.deepEqual([a.conflicts, b.conflicts], [[1], []]);
    assert.deepEqual(reads, ["s"]);
    await q.drain(1000);
  });
});

describe("single writer (sqlite)", () => {
  it("a second replica waits in standby (503) and takes over when the first stops", async () => {
    const env = tmpEnv();
    const { h: a } = await serve("sqlite", env);
    const { h: b } = await serve("sqlite", env, { lockRetryMs: 50 });
    const rz = await call(b, "/readyz");
    assert.equal(rz.status, 503);
    assert.equal(rz.json.writer, false);
    assert.match(rz.json.reason, /standby/);
    const ing = await call(b, "/v1/ingest", { body: batch([ev("a", "s")]) });
    assert.equal(ing.status, 503);
    assert.equal(ing.headers.get("retry-after"), "5");
    assert.equal((await call(a, "/v1/ingest", { body: batch([ev("a", "s")]) })).json.inserted, 1);
    await a.shutdown();
    const deadline = Date.now() + 5000;
    while ((await call(b, "/readyz")).status !== 200 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await call(b, "/readyz")).json.writer, true);
    assert.equal((await call(b, "/v1/ingest", { body: batch([ev("a", "s"), ev("b", "s")]) })).json.inserted, 1);
    await b.shutdown();
  });

  it("a writer whose lease another replica took over stops writing, goes standby, and takes over again later", async () => {
    const env = tmpEnv();
    const { h } = await serve("sqlite", env, { lockRetryMs: 50 });
    assert.equal((await call(h, "/v1/ingest", { body: batch([ev("a", "s")]) })).json.inserted, 1);
    const lockName = readdirSync(env.CODING_SH_HOME!).find((f) => f.endsWith(".writer.lock"));
    assert.ok(lockName, "writer lock file");
    const lockPath = join(env.CODING_SH_HOME!, lockName);
    // We stalled past staleMs (a long synchronous store call); another live replica broke our lease and holds it now.
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), ts: Date.now(), nonce: "peer" }));
    const lost = await call(h, "/v1/ingest", { body: batch([ev("b", "s")]) });
    assert.equal(lost.status, 503, lost.text);
    assert.match(lost.text, /standby/);
    const rz = await call(h, "/readyz");
    assert.equal(rz.status, 503);
    assert.equal(rz.json.writer, false);
    // The other replica goes away: we become the writer again, and "b" was never written meanwhile.
    rmSync(lockPath);
    const deadline = Date.now() + 5000;
    while ((await call(h, "/readyz")).status !== 200 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await call(h, "/readyz")).json.writer, true);
    assert.equal((await call(h, "/v1/ingest", { body: batch([ev("a", "s"), ev("b", "s")]) })).json.inserted, 1);
    await h.shutdown();
  });

  it("applies retention per project and never deletes newer sessions", async () => {
    const { applyRetention } = await import("../../src/server/retention.ts");
    const store: IndexStore = new MemoryIndexStore();
    const day = 86_400_000;
    await store.putEvents([
      { id: "old", v: 0, sessionId: "demo/old", project: "demo", ts: NOW - 10 * day, agent: "sdk", kind: "user.message", payload: {} },
      { id: "new", v: 0, sessionId: "demo/new", project: "demo", ts: NOW - day, agent: "sdk", kind: "user.message", payload: {} },
      { id: "keep", v: 0, sessionId: "old-default", ts: NOW - 10 * day, agent: "sdk", kind: "user.message", payload: {} },
    ]);
    const { rebuildSessions } = await import("../../src/otel/receiver.ts");
    await rebuildSessions(store, ["demo/old", "demo/new", "old-default"]);
    const r = await applyRetention({ store, days: new Map([["demo", 7], ["default", 0]]), now: () => NOW });
    assert.equal(r.demo?.sessions, 1);
    assert.equal(await store.getSession("demo/old"), undefined);
    assert.ok(await store.getSession("demo/new"));
    assert.ok(await store.getSession("old-default"));
  });
});

describe("serve readiness", () => {
  it("reports a postgresql:// store as postgres in /readyz", async () => {
    // A postgresql:// URL as hosting platforms hand it out; the stores are injected, so nothing dials it.
    const { h } = await serve("memory", tmpEnv({ CODING_SH_STORE_URL: "postgresql://csh@db.invalid:5432/coding" }), {
      stores: { index: new MemoryIndexStore(), blobs: new MemoryBlobStore() },
    });
    const rz = await call(h, "/readyz");
    assert.equal(rz.status, 200);
    assert.equal(rz.json.store, "postgres");
    await h.shutdown();
  });
});

// Regressions from the API reference audit (docs/reference/api.md).
describe("serve API audit", () => {
  const configFile = (env: NodeJS.ProcessEnv, lines: string[]) => {
    const file = join(env.HOME!, "serve.toml");
    writeFileSync(file, lines.join("\n"));
    return file;
  };

  it("/metrics refuses a project-scoped read key: its labels name every project", async () => {
    const ikDemo = generateKey("ingest");
    const ikAlpha = generateKey("ingest");
    const rkDemo = generateKey("read");
    const rkAll = generateKey("read");
    const { h } = await serve("memory", tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ikDemo},alpha:${ikAlpha}`, CODING_SH_READ_KEYS: `demo:${rkDemo},*:${rkAll}` }));
    assert.equal((await call(h, "/v1/ingest", { key: ikAlpha, body: batch([ev("a", "chat-1")]) })).status, 200);
    const scoped = await call(h, "/metrics", { key: rkDemo });
    assert.equal(scoped.status, 403);
    assert.ok(!scoped.text.includes("alpha"), "no foreign project names leak");
    const all = await call(h, "/metrics", { key: rkAll });
    assert.equal(all.status, 200);
    assert.match(all.text, /project="alpha"/);
    await h.shutdown();
  });

  it("records each read key's own id as the label author, never the secret", async () => {
    const ik = generateKey("ingest");
    const rkA = generateKey("read");
    const rkB = generateKey("read");
    const rkNamed = generateKey("read");
    const env = tmpEnv({ CODING_SH_INGEST_KEYS: ik, CODING_SH_READ_KEYS: `*:${rkA},*:${rkB}` });
    const config = configFile(env, ["[serve.viewer]", `read_keys = [{ project = "*", key = "sha256:${sha256(rkNamed)}", name = "alice" }]`]);
    const { h } = await serve("memory", env, { flags: { config } });
    assert.equal((await call(h, "/v1/ingest", { key: ik, body: batch([ev("a", "chat-1")]) })).status, 200);
    const label = (key: string, value: string) => call(h, "/api/labels", { key, body: { sessionId: "chat-1", criterion: "outcome", value } });
    const a = await label(rkA, "pass");
    const b = await label(rkB, "fail");
    const n = await label(rkNamed, "skip");
    assert.deepEqual([a.status, b.status, n.status], [201, 201, 201]);
    assert.equal(a.json.by, `reader:${sha256(rkA).slice(0, 12)}`);
    assert.equal(b.json.by, `reader:${sha256(rkB).slice(0, 12)}`);
    assert.equal(n.json.by, "alice");
    const items = (await call(h, "/api/labels?sessionId=chat-1", { key: rkA })).json.items as { by: string; value: string }[];
    assert.equal(items.length, 3, "two people labelling the same criterion keep separate labels");
    const text = JSON.stringify(items);
    for (const k of [rkA, rkB, rkNamed]) assert.ok(!text.includes(k) && !text.includes(sha256(k)), "no key or full key hash in labels");
    await h.shutdown();
  });

  for (const kind of ["memory", "sqlite"] as const) {
    it(`lists projects found in the store on a --role viewer replica (${kind})`, async () => {
      // A writer ingests for alpha and beta; the replica knows none of their keys, only a "*" read key.
      const ikAlpha = generateKey("ingest");
      const ikBeta = generateKey("ingest");
      const rkAll = generateKey("read");
      const env = tmpEnv();
      const stores = () => (kind === "memory" ? { stores: { index: mem, blobs: new MemoryBlobStore() } } : {});
      const mem = new MemoryIndexStore();
      const w = await serve(kind, { ...env, CODING_SH_INGEST_KEYS: `alpha:${ikAlpha},beta:${ikBeta}` }, stores());
      assert.equal((await call(w.h, "/v1/ingest", { key: ikAlpha, body: batch([ev("a", "chat-1")]) })).status, 200);
      assert.equal((await call(w.h, "/v1/ingest", { key: ikBeta, body: batch([ev("b", "x")]) })).status, 200);
      await w.h.shutdown();
      const { h } = await serve(kind, { ...env, CODING_SH_READ_KEYS: `*:${rkAll}` }, { flags: { role: "viewer" }, ...stores() });
      const p = await call(h, "/api/projects", { key: rkAll });
      assert.equal(p.status, 200);
      assert.deepEqual(p.json.items, ["alpha", "beta", "default"]);
      await h.shutdown();
    });
  }

  it("applies serve.cors_origins to /v1/ingest, with an OPTIONS preflight", async () => {
    const ik = generateKey("ingest");
    const env = tmpEnv({ CODING_SH_INGEST_KEYS: ik });
    const config = configFile(env, ["[serve]", 'cors_origins = ["https://app.example"]']);
    const { h } = await serve("memory", env, { flags: { config } });
    const pre = await call(h, "/v1/ingest", { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://app.example");
    assert.match(pre.headers.get("access-control-allow-methods") ?? "", /POST/);
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/i);
    const ok = await call(h, "/v1/ingest", { key: ik, body: batch([ev("a", "chat-1")]), headers: { origin: "https://app.example" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.example");
    const unauth = await call(h, "/v1/ingest", { body: batch([ev("a", "chat-1")]), headers: { origin: "https://app.example" } });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("access-control-allow-origin"), "https://app.example", "errors stay readable to the page");
    const evil = await call(h, "/v1/ingest", { key: ik, body: batch([ev("b", "chat-1")]), headers: { origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    assert.equal((await call(h, "/v1/ingest", { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status, 403);
    // Server-side SDKs send no Origin and are unaffected.
    assert.equal((await call(h, "/v1/ingest", { key: ik, body: batch([ev("c", "chat-1")]) })).status, 200);
    const get = await call(h, "/v1/ingest", { key: ik });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST, OPTIONS");
    await h.shutdown();
  });

  it("answers 405 with Allow on /healthz, /readyz and /metrics for methods other than GET and HEAD", async () => {
    const { h } = await serve("memory", tmpEnv());
    for (const path of ["/healthz", "/readyz", "/metrics"]) {
      for (const method of ["POST", "PUT", "DELETE"]) {
        const r = await call(h, path, { method });
        assert.equal(r.status, 405, `${method} ${path}`);
        assert.equal(r.headers.get("allow"), "GET, HEAD");
      }
      assert.equal((await call(h, path, { method: "HEAD" })).status, 200, `HEAD ${path}`);
      assert.equal((await call(h, path)).status, 200, `GET ${path}`);
    }
    await h.shutdown();
  });

  it("needs a percent-encoded / in a session id path, and the 404 says so", async () => {
    const ik = generateKey("ingest");
    const rk = generateKey("read");
    const { h } = await serve("memory", tmpEnv({ CODING_SH_INGEST_KEYS: `demo:${ik}`, CODING_SH_READ_KEYS: `*:${rk}` }));
    assert.equal((await call(h, "/v1/ingest", { key: ik, body: batch([ev("a", "chat-1")]) })).status, 200);
    const raw = await call(h, "/api/sessions/demo/chat-1", { key: rk });
    assert.equal(raw.status, 404);
    assert.match(raw.json.error, /percent-encode/);
    assert.match(raw.json.error, /%2F/);
    assert.equal((await call(h, "/api/sessions/demo%2Fchat-1", { key: rk })).status, 200);
    assert.equal((await call(h, "/api/sessions/demo%2Fchat-1/events", { key: rk })).status, 200);
    await h.shutdown();
  });
});

describe("serve on loopback with no keys", () => {
  const forwarded: Record<string, string>[] = [{ "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-host": "obs.example.com" }, { forwarded: "for=203.0.113.9" }, { via: "1.1 proxy" }];

  it("answers a direct request and refuses one that came through a proxy", async () => {
    const { h, cfg } = await serve("memory", tmpEnv());
    assert.ok(isLoopbackHost(cfg.host) && !cfg.insecure);
    assert.equal((await call(h, "/v1/ingest", { body: batch([ev("a", "chat-1")]) })).status, 200);
    assert.equal((await call(h, "/api/sessions")).status, 200);
    for (const headers of forwarded) {
      const name = Object.keys(headers)[0];
      assert.equal((await call(h, "/v1/ingest", { body: batch([ev("b", "chat-1")]), headers })).status, 401, `ingest with ${name}`);
      assert.equal((await call(h, "/api/sessions", { headers })).status, 401, `read with ${name}`);
      const proxied = await call(h, "/proxy/anthropic/v1/messages", { body: {}, headers });
      assert.equal(proxied.status, 401, `proxy with ${name}`);
      assert.equal(proxied.json?.error?.type, "authentication_error");
    }
    await h.shutdown();
  });

  it("logs once that it refused a proxied request, naming keygen for both keys", async () => {
    const lines: string[] = [];
    const { h } = await serve("memory", tmpEnv(), { log: createLogger({ format: "json", write: (l) => lines.push(l) }) });
    for (const headers of forwarded) assert.equal((await call(h, "/api/sessions", { headers })).status, 401);
    const warned = lines.filter((l) => /a proxy passed on/.test(l));
    assert.equal(warned.length, 1);
    // Behind a proxy both keys are needed: the ingest key to send, the read key to open the viewer.
    assert.ok(warned[0]!.includes("`coding.sh serve keygen --project <id>`"), warned[0]);
    assert.ok(warned[0]!.includes("`coding.sh serve keygen --project '*' --read`"), warned[0]);
    await h.shutdown();
  });

  it("still lets a proxied request in with a key", async () => {
    const ik = generateKey("ingest");
    const rk = generateKey("read");
    const { h } = await serve("memory", tmpEnv({ CODING_SH_INGEST_KEYS: ik, CODING_SH_READ_KEYS: rk }));
    const headers = forwarded[0]!;
    assert.equal((await call(h, "/v1/ingest", { key: ik, body: batch([ev("a", "chat-1")]), headers })).status, 200);
    assert.equal((await call(h, "/api/sessions", { key: rk, headers })).status, 200);
    await h.shutdown();
  });
});

describe("serve Host check", () => {
  // fetch may not send its own Host header; a raw request can, as a DNS-rebinding page's would.
  const asHost = (h: ServeHandle, path: string, host: string, method = "GET", body?: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const u = new URL(h.url + path);
      const headers: Record<string, string> = { host };
      if (body) headers["content-type"] = "application/json";
      const r = httpRequest({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on("error", reject);
      r.end(body);
    });
  const routes: [string, string, string?][] = [["/readyz", "GET"], ["/metrics", "GET"], ["/api/sessions", "GET"], ["/v1/ingest", "POST", JSON.stringify(batch([ev("a", "chat-1")]))], ["/v1/traces", "POST", "{}"]];

  it("on loopback answers no route for a Host that is not loopback or allowed; /healthz stays open", async () => {
    const { h } = await serve("memory", tmpEnv());
    for (const [path, method, body] of routes) {
      assert.equal(await asHost(h, path, "rebind.example:4318", method, body), 403, `${method} ${path}`);
      assert.notEqual(await asHost(h, path, "localhost:4318", method, body), 403, `${method} ${path} on localhost`);
    }
    assert.equal(await asHost(h, "/healthz", "rebind.example"), 200);
    await h.shutdown();
  });

  it("serve.allowed_hosts adds names on loopback and limits a public bind to them", async () => {
    const rk = generateKey("read");
    const local = await serve("memory", tmpEnv({ CODING_SH_ALLOWED_HOSTS: "Obs.Example.com" }));
    assert.equal(await asHost(local.h, "/readyz", "obs.example.com"), 200);
    assert.equal(await asHost(local.h, "/readyz", "other.example"), 403);
    await local.h.shutdown();
    const env = { CODING_SH_INGEST_KEYS: generateKey("ingest"), CODING_SH_READ_KEYS: rk };
    const open = await serve("memory", tmpEnv(env), { flags: { host: "0.0.0.0" } });
    assert.equal(await asHost(open.h, "/readyz", "anything.example"), 200, "a public bind with no list answers any Host, as before");
    await open.h.shutdown();
    const pub = await serve("memory", tmpEnv({ ...env, CODING_SH_ALLOWED_HOSTS: "obs.example.com" }), { flags: { host: "0.0.0.0" } });
    assert.equal(await asHost(pub.h, "/readyz", "obs.example.com:443"), 200);
    assert.equal(await asHost(pub.h, "/readyz", "127.0.0.1:4318"), 200, "loopback names stay allowed for health checks inside the box");
    assert.equal(await asHost(pub.h, "/readyz", "10.0.3.7:4318"), 200, "a probe by pod address still gets an answer on a public bind");
    assert.equal(await asHost(pub.h, "/metrics", "other.example"), 403);
    assert.equal(await asHost(pub.h, "/api/sessions", "10.0.3.7:4318"), 403);
    await pub.h.shutdown();
  });
});

describe("serve Origin check", () => {
  it("a POST from a page must come from the host it was sent to, on a public bind too", async () => {
    const ik = generateKey("ingest");
    const { h } = await serve("memory", tmpEnv({ CODING_SH_INGEST_KEYS: ik, CODING_SH_BASIC_AUTH: "ops:pw" }), { flags: { host: "0.0.0.0" } });
    assert.equal((await call(h, "/v1/ingest", { key: ik, body: batch([ev("a", "chat-1")]) })).status, 200);
    const basic = `Basic ${Buffer.from("ops:pw").toString("base64")}`;
    const label = (headers: Record<string, string>) => call(h, "/api/labels", { body: { sessionId: "chat-1", criterion: "outcome", value: "pass" }, headers: { authorization: basic, ...headers } });
    const self = new URL(h.url).host;
    const refused = await label({ origin: "https://elsewhere.example" });
    assert.equal(refused.status, 403, "another site");
    assert.match(refused.json.error, /proxy_set_header Host/, "the refusal names the proxy setting that fixes a rewritten Host");
    assert.equal((await label({ origin: "null" })).status, 403, "an opaque origin");
    assert.equal((await label({ origin: `http://${new URL(h.url).hostname}:1` })).status, 403, "another port");
    assert.equal((await label({ origin: "https://elsewhere.example", "x-forwarded-host": "obs.example.com" })).status, 403, "another site behind a proxy");
    assert.equal((await label({ origin: `http://${self}` })).status, 201, "the page serve sent");
    assert.equal((await label({ origin: "https://obs.example.com", "x-forwarded-host": "obs.example.com" })).status, 201, "the page, through a proxy that rewrites Host");
    assert.equal((await label({})).status, 201, "no Origin: not a browser page");
    await h.shutdown();
  });
});
