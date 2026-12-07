// dataset mine, mine --proof-steps and pairs write session text into a dataset. Each redacts it
// as capture does (secrets always on, plus the [capture] rules in the config) before the case is
// made, so what is stored, its id and its dedupe all see the redacted text.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FileEvalStore } from "../../src/datasets/store.ts";
import type { Dataset } from "../../src/datasets/types.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { event, ok, seed, session } from "../query/_seed.ts";

// Built at run time so the source holds no token-shaped string.
const TOKEN = ["ghp", "_", "Zx9".repeat(12)].join("");
const OTHER_TOKEN = ["ghp", "_", "Qw7".repeat(12)].join("");
const GH = "[redacted:github-token]";
// Caught only by the redactPatterns rule this file's config sets.
const TICKET = "ACME-4821";
const PATTERN = "[redacted:pattern]";

interface MineDoc {
  outcome: string;
  kept: number;
  droppedBy: Record<string, number>;
  duplicates: number;
}

const tool = (sid: string, n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent =>
  event(sid, n, { agent: "synthetic", kind, cwd: "/work/demo", payload });

/** A Rocq proof check that fails twice: a stuck proof-step whose error holds a ticket id. */
function stuckProof(sid: string): AgentEvent[] {
  const check = (n: number, id: string, output: string): AgentEvent[] => [
    tool(sid, n, "tool.start", { toolUseId: id, tool: "Bash", input: { command: "coqc Arithmetic.v" } }),
    tool(sid, n + 1, "tool.end", { toolUseId: id, tool: "Bash", ok: false, exitCode: 1, output }),
  ];
  return [
    ...check(1, "r1", `File "./Arithmetic.v", line 4, characters 2-12:\nError: Unable to unify "n + 0" with "n". See ${TICKET}.`),
    tool(sid, 3, "file.change", { toolUseId: "r2", path: "/work/demo/Arithmetic.v", op: "modify", diff: "@@ -2,2 +2,2 @@\n-  intros n. simpl.\n+  intros n. reflexivity." }),
    ...check(4, "r3", `File "./Arithmetic.v", line 4, characters 2-14:\nError: Unable to unify "n + 0" with "n". See ${TICKET}.`),
  ];
}

describe("dataset mine and pairs redact session text", () => {
  let env: TmpEnv;

  const dataset = async (id: string): Promise<Dataset> => {
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      const ds = await new FileEvalStore({ env: process.env, index }).getDataset(id);
      assert.ok(ds, `dataset ${id} was stored`);
      return ds;
    } finally {
      await index.close();
    }
  };
  const mine = (name: string, where: string, ...args: string[]): MineDoc =>
    JSON.parse(ok(["dataset", "mine", name, "--where", where, ...args, "--json"]).stdout) as MineDoc;

  before(async () => {
    env = tmpEnv();
    mkdirSync(env.dataHome, { recursive: true });
    writeFileSync(join(env.dataHome, "config.toml"), "[capture]\nredactPatterns = ['ACME-\\d+']\n");
    const chat = (id: string, prompt: string, reply: string, title = prompt) => ({
      session: session(id, { agent: "synthetic", title }),
      events: [
        event(id, 1, { agent: "synthetic", payload: { text: prompt } }),
        event(id, 2, { agent: "synthetic", kind: "assistant.message", payload: { text: reply } }),
      ],
    });
    const chats = [
      chat("mine-secret", `deploy with ${TOKEN} for ${TICKET}`, `done, pushed with ${TOKEN}`, `deploy ${TICKET} with ${TOKEN}`),
      // Same prompt but for the token: once redacted, the two inputs are the same.
      chat("dup-a", `rotate the key ${TOKEN} now`, "rotated"),
      chat("dup-b", `rotate the key ${OTHER_TOKEN} now`, "rotated too"),
      // Two runs of one prompt: the passing one is chosen, the flagged one rejected.
      chat("pair-good", `fix ${TICKET} using ${TOKEN}`, `fixed ${TICKET}, token ${TOKEN} kept out of logs`),
      chat("pair-bad", `fix ${TICKET} using ${TOKEN}`, `could not fix ${TICKET}`),
    ];
    chats[3]!.session.stats.testsPassed = 3;
    chats[4]!.session.flags = ["tool-error-loop"];
    await seed(env.dataHome, {
      sessions: [...chats.map((c) => c.session), session("proof-stuck", { agent: "synthetic", cwd: "/work/demo", repo: { root: "/work/demo", head: "abc123" }, stats: { events: 5, turns: 1, toolCalls: 2, toolErrors: 2, filesChanged: 1 } })],
      events: [...chats.flatMap((c) => c.events), ...stuckProof("proof-stuck")],
    });
  });
  after(() => env.restore());

  test("dataset mine stores the prompt, reply and title redacted", async () => {
    assert.equal(mine("mined", "id:mine-secret").kept, 1);
    const ds = await dataset("mined");
    const c = ds.cases[0]!;
    assert.equal(c.input, `deploy with ${GH} for ${PATTERN}`);
    assert.equal(c.metadata!.output, `done, pushed with ${GH}`);
    assert.equal(c.metadata!.title, `deploy ${PATTERN} with ${GH}`);
    const stored = JSON.stringify(ds);
    assert.ok(!stored.includes(TOKEN), "no token in the stored dataset");
    assert.ok(!stored.includes(TICKET), "no ticket id in the stored dataset");
  });

  test("dataset mine dedupes on the redacted prompt", async () => {
    const doc = mine("dups", "id:dup-a,dup-b");
    assert.equal(doc.kept, 1);
    assert.equal(doc.droppedBy["exact-duplicate"], 1);
    const ds = await dataset("dups");
    assert.equal(ds.cases[0]!.input, `rotate the key ${GH} now`);
  });

  test("dataset mine --proof-steps uses the capture rules too", async () => {
    assert.equal(mine("proofs", "id:proof-stuck", "--proof-steps").kept, 1);
    const ds = await dataset("proofs");
    const input = ds.cases[0]!.input as { error: string };
    assert.match(input.error, /See \[redacted:pattern\]\./);
    assert.ok(!JSON.stringify(ds).includes(TICKET), "no ticket id in the stored dataset");
  });

  test("dataset pairs stores the prompt, chosen and rejected redacted", async () => {
    const out = join(env.root, "pairs.jsonl");
    ok(["dataset", "pairs", "prefs", "--where", "id:pair-good,pair-bad", "--out", out, "--json"]);
    const ds = await dataset("prefs");
    assert.equal(ds.cases.length, 1);
    assert.equal(ds.cases[0]!.input, `fix ${PATTERN} using ${GH}`);
    for (const stored of [JSON.stringify(ds), readFileSync(out, "utf8")]) {
      assert.ok(!stored.includes(TOKEN) && !stored.includes(TICKET), "nothing to redact is left in the dataset or the JSONL");
    }
  });
});
