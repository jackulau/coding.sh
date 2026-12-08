// usage --limit: a table the limit cut short says how many rows it left out ("20 of 25 days")
// and prints the rerun that shows them all; --json has moreGroups. One that holds every row
// says nothing and has no moreGroups.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { ok, seed, session } from "../query/_seed.ts";

const DAYS = 25;
let env: TmpEnv;
const json = (args: string[]) => JSON.parse(ok([...args, "--json"]).stdout) as { groups: unknown[]; moreGroups?: number; total: { sessions: number } };

before(async () => {
  env = tmpEnv();
  // One session a day at local noon, yesterday back to 25 days ago: 25 day rows inside the
  // default 30-day window, each with its own skill so --by skill has 25 rows too.
  const sessions = Array.from({ length: DAYS }, (_, i) => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - (i + 1));
    const id = `day-${String(i + 1).padStart(2, "0")}`;
    return session(id, { startedAt: d.getTime(), endedAt: d.getTime() + 60_000, flags: [`skill:${id}`] });
  });
  await seed(env.dataHome, { sessions });
});
after(() => env.restore());

test("--by day: the default limit says 20 of 25 days and prints the rerun with --limit 25", () => {
  const r = ok(["usage", "--by", "day"]);
  assert.match(r.stderr, /\b20 of 25 days \(--limit 20\)/);
  assert.match(r.stderr, /See all 25/);
  assert.ok(r.stderr.includes(cliCommand(process.env, ["usage", "--by", "day", "--limit", "25"])), r.stderr);
  const doc = json(["usage", "--by", "day"]);
  assert.equal(doc.groups.length, 20);
  assert.equal(doc.moreGroups, 5);
  assert.equal(doc.total.sessions, DAYS);
});

test("--by day: a typed -n is replaced in the rerun, and --cache says the same", () => {
  const r = ok(["usage", "--by", "day", "-n", "3", "--cache"]);
  assert.match(r.stderr, /\b3 of 25 days \(--limit 3\)/);
  assert.ok(r.stderr.includes(cliCommand(process.env, ["usage", "--by", "day", "--cache", "--limit", "25"])), r.stderr);
  assert.equal(json(["usage", "--by", "day", "-n", "3", "--cache"]).moreGroups, 22);
});

test("--by day --limit 30: every row fits, so no note, no step and no moreGroups", () => {
  const r = ok(["usage", "--by", "day", "--limit", "30"]);
  assert.doesNotMatch(r.stderr, / of \d+ days|See all/);
  const doc = json(["usage", "--by", "day", "--limit", "30"]);
  assert.equal(doc.groups.length, DAYS);
  assert.equal("moreGroups" in doc, false);
  // Exactly as many rows as the limit is not cut either.
  assert.equal("moreGroups" in json(["usage", "--by", "day", "--limit", String(DAYS)]), false);
});

test("--by skill: the attributed table says 20 of 25 skills and prints the rerun", () => {
  const r = ok(["usage", "--by", "skill"]);
  assert.match(r.stderr, /\b20 of 25 skills \(--limit 20\)/);
  assert.ok(r.stderr.includes(cliCommand(process.env, ["usage", "--by", "skill", "--limit", "25"])), r.stderr);
  const doc = json(["usage", "--by", "skill"]);
  assert.equal(doc.groups.length, 20);
  assert.equal(doc.moreGroups, 5);
  const all = json(["usage", "--by", "skill", "--limit", "30"]);
  assert.equal(all.groups.length, DAYS);
  assert.equal("moreGroups" in all, false);
});
