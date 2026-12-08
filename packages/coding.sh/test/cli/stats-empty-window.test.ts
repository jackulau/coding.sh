// coding.sh stats on a window with no session: "Widen the window" starts further back than the
// typed --since and keeps --by, --measure, --per, --until and --all, and "Drop --where" keeps the
// window. Each widened step, run as printed, finds the older session.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { ok, seed, session } from "../query/_seed.ts";

const DAY = 86_400_000;
const today = Math.floor(Date.now() / DAY) * DAY;
const at = (daysAgo: number) => today - daysAgo * DAY + 3_600_000;
const s = (id: string, daysAgo: number, over: Parameters<typeof session>[1] = {}) =>
  session(id, { startedAt: at(daysAgo), endedAt: at(daysAgo) + 60_000, ...over });

/** The arguments after `stats` of the step printed under `label`; undefined when there is no such step. */
function step(stderr: string, label: string): string[] | undefined {
  const lines = stderr.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === `${label}:`);
  if (i < 0) return undefined;
  const words = lines[i + 1]!.trim().split(" ");
  assert.match(words.slice(0, words.indexOf("stats")).join(" "), /(?:coding[.]sh|codingsh)$/);
  return words.slice(words.indexOf("stats") + 1);
}

/** The value after `flag` in `args`, and that the flag is there once. */
function value(args: readonly string[], flag: string): string | undefined {
  assert.ok(args.filter((a) => a === flag).length <= 1, `${flag} twice: ${args.join(" ")}`);
  const i = args.indexOf(flag);
  return i < 0 ? undefined : args[i + 1];
}

/** The sessions the step finds when it runs as printed. */
const found = (args: readonly string[]) => JSON.parse(ok(["stats", ...args, "--json"]).stdout).totals.sessions;

describe("stats: the next steps after an empty window", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: [s("old", 190, { agent: "codex" }), s("older", 450)] });
  });
  after(() => env.restore());

  test("widening starts before --since and keeps --by, --measure and --all, counting by week", () => {
    const r = ok(["stats", "--since", "180d", "--by", "agent", "--measure", "cost"]);
    assert.match(r.stderr, /No sessions from/);
    const args = step(r.stderr, "Widen the window");
    assert.ok(args, r.stderr);
    assert.equal(value(args, "--since"), "360d");
    assert.equal(value(args, "--by"), "agent");
    assert.equal(value(args, "--measure"), "cost");
    assert.equal(value(args, "--per"), "week");
    assert.equal(args.includes("--all"), false);
    assert.equal(found(args), 1);
    const all = step(ok(["stats", "--since", "180d", "--all"]).stderr, "Widen the window");
    assert.ok(all?.includes("--all"), all?.join(" "));
  });

  test("widening keeps --until, and the wider --since is still before it", () => {
    const r = ok(["stats", "--since", "100d", "--until", "50d"]);
    const args = step(r.stderr, "Widen the window");
    assert.ok(args, r.stderr);
    assert.equal(value(args, "--since"), "200d");
    assert.equal(value(args, "--until"), "50d");
    assert.equal(found(args), 1);
  });

  test("a typed --per day stays while the wider window fits in day rows, else it counts by week", () => {
    const fits = step(ok(["stats", "--since", "150d", "--per", "day"]).stderr, "Widen the window");
    assert.ok(fits);
    assert.equal(value(fits, "--since"), "300d");
    assert.equal(value(fits, "--per"), "day");
    assert.equal(found(fits), 1);
    // 600 days back to 195 days back is more than 400 day rows, which stats refuses.
    const long = step(ok(["stats", "--since", "300d", "--until", "195d", "--per", "day"]).stderr, "Widen the window");
    assert.ok(long);
    assert.equal(value(long, "--since"), "600d");
    assert.equal(value(long, "--until"), "195d");
    assert.equal(value(long, "--per"), "week");
    assert.equal(found(long), 1);
  });

  test("dropping --where keeps the window and the other flags", () => {
    const r = ok(["stats", "--since", "150d", "--where", "agent:codex", "--per", "day"]);
    assert.match(r.stderr, /No sessions from \S+ to \S+ matching the query/);
    const args = step(r.stderr, "Drop --where to see every session in the window");
    assert.ok(args, r.stderr);
    assert.equal(args.includes("--where"), false);
    assert.equal(value(args, "--since"), "150d");
    assert.equal(value(args, "--per"), "day");
    assert.equal(step(r.stderr, "Widen the window"), undefined);
  });
});
