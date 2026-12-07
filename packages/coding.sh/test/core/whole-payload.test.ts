import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Emitter, emitText, emitToolEnd, emitToolStart } from "../../src/adapters/more/_util.ts";
import { withFullFailedOutputs } from "../../src/cli/commands/show.ts";
import { hashParts } from "../../src/core/ids.ts";
import type { AgentEvent, NormalizeContext } from "../../src/core/types.ts";
import { fullInput, fullOutput, keptOf, wholeEvent, wholeEventRead, withWholePayload } from "../../src/core/whole-payload.ts";
import { MemBlobs } from "../helpers-eval.ts";

const PROMPT = `Refactor the parser. ${"Keep the public API. ".repeat(200)}Done when tests pass.`;
const OUTPUT = `${"ok 1 - parses\n".repeat(300)}# pass 300`;
const COMMAND = `npm test -- ${"--grep parser ".repeat(300)}`;
const WIDE = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`field${i}`, `${i}`.repeat(700)]));
const BYTES = /…\[truncated \d+ bytes\]$/;

/** Events as the gemini-cli, goose, droid, ... adapters store them: cut by src/adapters/more/_util.ts. */
async function moreAdapterEvents() {
  const blobs = new MemBlobs();
  const ctx: NormalizeContext = { maxInlineBytes: 4096, id: (...p) => hashParts(...p), blob: (d) => blobs.put(d) };
  const em = new Emitter(ctx, { agent: "gemini-cli", sessionId: "s", ts: 1 }, ["s"]);
  await emitText(em, ctx, "user.message", PROMPT);
  await emitToolStart(em, ctx, "run_shell_command", "c1", { command: COMMAND });
  await emitToolEnd(em, ctx, { tool: "run_shell_command", toolUseId: "c1", input: { command: COMMAND }, ok: false, output: OUTPUT }, undefined);
  await emitToolStart(em, ctx, "write_note", "c2", WIDE);
  const find = (kind: AgentEvent["kind"], id?: string) => em.events.find((e) => e.kind === kind && e.payload.toolUseId === id)!;
  return { blobs, prompt: find("user.message"), start: find("tool.start", "c1"), end: find("tool.end", "c1"), wide: find("tool.start", "c2") };
}

describe("keptOf", () => {
  it("takes either clip's mark off, and has nothing for text with none", () => {
    assert.equal(keptOf("Refactor the…"), "Refactor the");
    assert.equal(keptOf("Refactor the…[truncated 4021 bytes]"), "Refactor the");
    assert.equal(keptOf("Refactor the parser"), undefined);
    assert.equal(keptOf("[truncated 12 bytes]"), undefined);
  });
});

describe("reading back the previews of src/adapters/more/_util.ts", () => {
  it("reads the whole prompt, tool input and tool output behind a …[truncated N bytes] preview", async () => {
    const { blobs, prompt, start, end, wide } = await moreAdapterEvents();
    // The clip marks the preview, not the event.
    assert.match(prompt.payload.text as string, BYTES);
    assert.equal(prompt.payload.truncated, undefined);
    assert.match((start.payload.input as { command: string }).command, BYTES);
    assert.match(end.payload.output as string, BYTES);
    assert.match(wide.payload.input as string, BYTES);

    assert.equal((await wholeEvent(prompt, blobs)).payload.text, PROMPT);
    assert.deepEqual((await wholeEvent(start, blobs)).payload.input, { command: COMMAND });
    assert.equal((await wholeEvent(end, blobs)).payload.output, OUTPUT);
    assert.deepEqual((await wholeEvent(wide, blobs)).payload.input, WIDE);
    for (const e of [prompt, start, end, wide]) assert.deepEqual((await wholeEventRead(e, blobs)).cut, []);
    // show --json, show's failed-output tail and export --evidence read the same way.
    assert.equal((await withWholePayload(prompt, blobs)).payload.text, PROMPT);
    assert.equal((await withFullFailedOutputs([end], blobs))[0]!.payload.output, OUTPUT);
    assert.equal(await fullOutput(blobs, end), OUTPUT);
    assert.deepEqual(await fullInput(blobs, start), { command: COMMAND });
    assert.deepEqual(await fullInput(blobs, wide), WIDE);
  });

  it("says which fields stay cut when gc removed the blob with their whole text", async () => {
    const { blobs, prompt, start, end, wide } = await moreAdapterEvents();
    for (const ref of [...blobs.data.keys()]) await blobs.delete(ref);
    const read = await Promise.all([prompt, start, end, wide].map((e) => wholeEventRead(e, blobs)));
    assert.deepEqual(read.map((r) => r.cut), [["text"], ["input"], ["output"], ["input"]]);
    assert.deepEqual(read.map((r) => r.event), [prompt, start, end, wide]);
  });
});

describe("wholeEventRead", () => {
  const ev = (kind: AgentEvent["kind"], payload: Record<string, unknown>, blobs?: string[]): AgentEvent => {
    const e = { id: kind, v: 0, sessionId: "s", ts: 1, agent: "codex", kind, payload } as AgentEvent;
    if (blobs) e.blobs = blobs;
    return e;
  };

  it("takes text that ends in … with its blobs there and none fitting as whole", async () => {
    const blobs = new MemBlobs();
    const raw = await blobs.put(JSON.stringify({ type: "function_call_output", output: "Waiting for the build…" }));
    const end = ev("tool.end", { tool: "shell", toolUseId: "c1", ok: true, output: "Waiting for the build…" }, [raw]);
    const msg = ev("assistant.message", { text: "Checking…" }, [raw]);
    assert.deepEqual(await wholeEventRead(msg, blobs), { event: msg, cut: [] });
    // The output is in the raw line: read from the JSON, the same text.
    assert.deepEqual((await wholeEventRead(end, blobs)).cut, []);
    await blobs.delete(raw);
    // Its blob gone, an output that ends in … may have been cut: it counts.
    assert.deepEqual((await wholeEventRead(end, blobs)).cut, ["output"]);
    assert.deepEqual((await wholeEventRead(msg, blobs)).cut, []);
  });

  it("takes text that ends in the clip's own mark as whole when no listed blob is gone", async () => {
    // A clip always lists the blob with the whole text: with none gone, the mark is part of the text.
    const blobs = new MemBlobs();
    const said = "coding.sh printed: abc…[truncated 5 bytes]";
    const raw = await blobs.put(JSON.stringify({ type: "message", note: "another line" }));
    for (const refs of [undefined, [raw]]) {
      const msg = ev("user.message", { text: said }, refs);
      const start = ev("tool.start", { tool: "shell", toolUseId: "c1", input: said }, refs);
      const wide = ev("tool.start", { tool: "note", toolUseId: "c2", input: { text: said } }, refs);
      const end = ev("tool.end", { tool: "shell", toolUseId: "c1", ok: true, output: said }, refs);
      for (const e of [msg, start, wide, end]) assert.deepEqual(await wholeEventRead(e, blobs), { event: e, cut: [] });
    }
  });

  it("counts a serve-offloaded field and a cut prompt of a truncated event whose blob is gone", async () => {
    const blobs = new MemBlobs();
    const offloaded = ev("tool.end", { tool: "Bash", ok: true, output: "line 1\nline 2", outputBlob: "0".repeat(64), truncated: true });
    const clipped = ev("user.message", { text: "Refactor the…", truncated: true }, ["1".repeat(64)]);
    assert.deepEqual((await wholeEventRead(offloaded, blobs)).cut, ["output"]);
    assert.deepEqual((await wholeEventRead(clipped, blobs)).cut, ["text"]);
  });
});
