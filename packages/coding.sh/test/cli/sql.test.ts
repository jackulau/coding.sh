// coding.sh sql: the commands it prints run as printed. Each test runs in a sandbox with its
// own CODING_SH_HOME; no real store is opened.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { run } from "../../src/cli/commands/sql.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

// A query that never ends on its own: only the timeout stops it.
const ENDLESS = "with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c";

let sb: Sandbox;
beforeEach(async () => {
  // SHELL names a POSIX shell, so the printed commands are quoted for sh on every platform.
  sb = sandbox({ SHELL: "/bin/sh" });
  await sb.seed([mkSession("s1", Date.parse("2026-11-01T10:00:00Z"))]);
});
afterEach(() => sb.cleanup());

describe("coding.sh sql", () => {
  test("a query stopped by --timeout prints itself again with a longer one, flags kept", async () => {
    const r = await runCmd({ run }, sb, { positionals: [ENDLESS], flags: { timeout: 0.2, csv: true, limit: 5 } });
    assert.equal(r.error?.reason, "timeout", String(r.error));
    assert.match(r.error.message, /ran past 0\.2s/);
    assert.deepEqual(r.error.next, ["Narrow the query, or allow longer:", `coding.sh sql '${ENDLESS}' --csv --limit 5 --timeout 60`]);
  });
});
