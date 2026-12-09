// init prints the import's first three errors. Past those it says how many more there were, so
// a user does not read three as all of them; three or fewer get no such line.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { reportImport, type ImportOutcome } from "../../src/cli/commands/init.ts";
import { Output } from "../../src/cli/output.ts";

function report(errors: string[]): string {
  let stderr = "";
  const out = new Output({ env: { NO_COLOR: "1" }, stdout: { write: () => true, isTTY: false }, stderr: { write: (s: string) => ((stderr += s), true), isTTY: false }, stdin: { isTTY: false } });
  const r: ImportOutcome = { agents: ["claude-code"], sessions: 2, events: 40, pendingFiles: 0, background: false, errors, ms: 1200 };
  reportImport(out, r, "coding.sh");
  return stderr;
}

const errs = (k: number) => Array.from({ length: k }, (_, i) => `claude-code: bad line ${i + 1}`);

describe("init: import errors", () => {
  test("past three, a line says how many more there were", () => {
    const text = report(errs(7));
    for (const i of [1, 2, 3]) assert.match(text, new RegExp(`^ {2}claude-code: bad line ${i}$`, "m"));
    assert.doesNotMatch(text, /bad line 4/);
    assert.match(text, /^ {2}…and 4 more errors$/m);
    assert.match(report(errs(4)), /^ {2}…and 1 more error$/m);
  });

  test("three or fewer: each is printed and no count follows", () => {
    for (const k of [0, 1, 3]) {
      const text = report(errs(k));
      assert.equal(text.match(/bad line/g)?.length ?? 0, k);
      assert.doesNotMatch(text, /more error/);
    }
  });
});
