// coding.sh score recode: labels move to a merged or renamed category in place, and score config
// names the recode when it drops categories that labels use.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { cliCommand } from "../../src/cli/next-steps.ts";
import type { Score } from "../../src/core/types.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { shellWords } from "../cli/_cmd.ts";
import { cli, ok, seed, session, T0 } from "../query/_seed.ts";

let env: TmpEnv;

const label = (id: string, over: Partial<Score>): Score => ({ id, target: "session", targetId: "sess-1", sessionId: "sess-1", name: "task-type", dataType: "categorical", value: "question", source: "human", by: "ana", ts: T0, ...over });

before(async () => {
  env = tmpEnv();
  await seed(env.dataHome, {
    sessions: [1, 2, 3, 4].map((n) => session(`sess-${n}`, { startedAt: T0 + n * 60_000 })),
    events: [{ id: "evt-1", v: 0, sessionId: "sess-2", ts: T0 + 1000, agent: "claude-code", kind: "user.message", payload: { text: "how does it work" } }],
    scores: [
      // Three labels from people in question (one on a turn), one in feature, and two from the judge in question.
      label("h-1", { comment: "asked how the cache works", ts: T0 + 1 }),
      label("h-2", { targetId: "sess-2", sessionId: "sess-2", by: "bo", ts: T0 + 2 }),
      label("h-3", { target: "event", targetId: "evt-1", sessionId: "sess-2", ts: T0 + 3 }),
      label("h-4", { targetId: "sess-3", sessionId: "sess-3", value: "feature", ts: T0 + 4 }),
      label("j-1", { source: "judge", by: "judge", judgeVersion: "jv-1", ts: T0 + 5 }),
      label("j-2", { targetId: "sess-4", sessionId: "sess-4", source: "judge", by: "judge", judgeVersion: "jv-1", ts: T0 + 6 }),
    ],
  });
  ok(["score", "config", "task-type", "--type", "categorical", "--categories", "bug,feature"]);
});
after(() => env.restore());

const json = (args: string[]) => JSON.parse(ok([...args, "--json"]).stdout);
const labels = (): Score[] => json(["score", "list", "--name", "task-type"]).items;
const byId = (items: Score[]) => Object.fromEntries(items.map((s) => [s.id, s]));

describe("coding.sh score recode", () => {
  test("a NEW outside the config's categories exits 2 and lists them; a bad --map or --source exits 2; nothing moves", () => {
    const before = labels();
    const off = cli(["score", "recode", "task-type", "--map", "question=nope"]);
    assert.equal(off.status, 2, off.stderr);
    assert.match(off.stderr, /"nope" is not one of task-type's categories: bug, feature/);
    const offJson = cli(["score", "recode", "task-type", "--map", "question=feature,bug=nope", "--json"]);
    assert.equal(offJson.status, 2);
    assert.equal((JSON.parse(offJson.stderr.trim().split("\n").at(-1)!) as { reason: string }).reason, "invalid_score");
    for (const args of [["--map", "question"], ["--map", "=feature"], ["--map", "question="], [], ["--map", "question=feature", "--source", "people"], ["--map", "question=bug,question=feature"], ["--map", "feature=feature"]]) {
      const r = cli(["score", "recode", "task-type", ...args]);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    }
    assert.equal(cli(["score", "recode", "--map", "question=feature"]).status, 2, "no name");
    ok(["score", "config", "stars", "--type", "numeric", "--min", "0", "--max", "5"]);
    const numeric = cli(["score", "recode", "stars", "--map", "1=2"]);
    assert.equal(numeric.status, 2);
    assert.match(numeric.stderr, /stars's config is numeric: recode moves categorical labels only/);
    assert.deepEqual(labels(), before);
  });

  test("--dry-run writes nothing and says what would move; a real run moves people's labels in place and leaves the judge's", () => {
    const before = labels();
    const dry = ok(["score", "recode", "task-type", "--map", "question=feature", "--dry-run"]);
    assert.equal(dry.stdout, "");
    assert.match(dry.stderr, /Would move 3 labels named task-type from question to feature/);
    assert.match(dry.stderr, /Dry run: nothing changed\./);
    // The steps come in the order to take them: the recode, then the judge on the labels it leaves.
    assert.match(dry.stderr, /Dry run: nothing changed\.\n\n\s+Move them:\n\s+(coding\.sh|codingsh) score recode task-type --map question=feature\n\n\s+The judge chose among the old categories/);
    assert.deepEqual(labels(), before, "a dry run writes nothing");
    const plan = json(["score", "recode", "task-type", "--map", "question=feature", "--dry-run"]);
    assert.deepEqual(plan, {
      outcome: "planned",
      name: "task-type",
      sources: ["human"],
      moved: [{ from: "question", to: "feature", count: 3 }],
      left: [{ category: "question", count: 2, sources: { judge: 2 } }],
    });
    assert.deepEqual(labels(), before);

    const r = ok(["score", "recode", "task-type", "--map", "question=feature"]);
    assert.match(r.stderr, /✓ Moved 3 labels named task-type from question to feature/);
    assert.match(r.stderr, /! Left 2 labels named task-type where they are: question \(2 from the judge\)\. Only labels from people move unless --source names others\./);
    // judge label needs abstained in the config, which lacks it: the step that adds it comes first.
    assert.match(
      r.stderr,
      /label those again with the new ones\. First add abstained, the value an answer off the list gets, to the config:\n\s+(coding\.sh|codingsh) score config task-type --type categorical --categories bug,feature,abstained\n\n\s+Then label them again:\n\s+(coding\.sh|codingsh) judge label task-type --where .?score\.task-type@judge:question.? --categories bug,feature --dry-run\n/,
    );
    assert.doesNotMatch(r.stderr, /Dry run/);

    // Each moved label keeps its id, target, person, comment and time: only the value changed.
    const was = byId(before);
    const now = byId(labels());
    assert.deepEqual(Object.keys(now).sort(), Object.keys(was).sort());
    for (const id of ["h-1", "h-2", "h-3"]) assert.deepEqual(now[id], { ...was[id], value: "feature" });
    for (const id of ["h-4", "j-1", "j-2"]) assert.deepEqual(now[id], was[id]);
    assert.equal(now["h-1"]!.comment, "asked how the cache works");
    assert.equal(now["h-2"]!.by, "bo");
    // score list shows them under the new value; only the judge's are still in question.
    const listed = ok(["score", "list", "--name", "task-type", "--source", "human"]).stdout;
    assert.doesNotMatch(listed, /question/);
    assert.equal(listed.match(/\tfeature\t/g)?.length, 4, listed);

    // Again: none of the people's labels is in question now, and the judge's are named.
    const again = ok(["score", "recode", "task-type", "--map", "question=feature"]);
    assert.match(again.stderr, /No label from people named task-type is in question/);
    assert.match(again.stderr, /Left 2 labels named task-type/);

    // --source judge moves the judge's too, and then nothing is left in question.
    const judged = json(["score", "recode", "task-type", "--map", "question=feature", "--source", "judge"]);
    assert.deepEqual(judged, { outcome: "recoded", name: "task-type", sources: ["judge"], moved: [{ from: "question", to: "feature", count: 2 }] });
    for (const id of ["j-1", "j-2"]) assert.deepEqual(byId(labels())[id], { ...was[id], value: "feature" });
    const gone = ok(["score", "recode", "task-type", "--map", "question=feature", "--source", "human,judge"]);
    assert.match(gone.stderr, /No label named task-type is in question: nothing to move/);
    assert.doesNotMatch(gone.stderr, /Left/);
  });

  test("score config names the recode for a rename or a merge, and keeps the relabel queue for a split", () => {
    const set = (name: string, categories: string) => ok(["score", "config", name, "--type", "categorical", "--categories", categories]);
    const add = (target: string, name: string, value: string, ...flags: string[]) => ok(["score", "add", target, name, value, ...flags]);
    const bin = "(?:coding\\.sh|codingsh)";

    // A rename: one dropped category with labels, one new category. The step runs as printed.
    set("failure", "flaky,timeout,other");
    add("sess-1", "failure", "flaky");
    add("sess-2", "failure", "flaky");
    add("sess-3", "failure", "flaky", "--source", "judge");
    const renamed = set("failure", "intermittent,timeout,other");
    assert.match(renamed.stderr, /3 labels named failure are in categories this config no longer has: flaky \(3: 2 from people, 1 from the judge\)/);
    assert.match(renamed.stderr, new RegExp(`Renamed flaky to intermittent\\? Move the 2 labels from people there in place:\\n\\s+${bin} score recode failure --map flaky=intermittent\\n`));
    assert.doesNotMatch(renamed.stderr, /review create/);
    assert.deepEqual(json(["score", "recode", "failure", "--map", "flaky=intermittent"]).moved, [{ from: "flaky", to: "intermittent", count: 2 }]);

    // A merge into a new category: every dropped category goes to it.
    add("sess-4", "failure", "timeout");
    const merged = set("failure", "infra,other");
    assert.match(merged.stderr, new RegExp(`Merged them into infra\\? Move the 3 labels from people there in place:\\n\\s+${bin} score recode failure --map intermittent=infra,timeout=infra\\n`));
    assert.match(merged.stderr, /Or review the sessions they are on and relabel them:\n\s+.*review create failure-relabel /);

    // A merge into a kept category (question folded into feature): the step names the categories to pick from.
    set("kind", "bug,feature,question");
    add("sess-1", "kind", "question");
    add("sess-2", "kind", "question");
    const folded = set("kind", "bug,feature");
    assert.match(folded.stderr, new RegExp(`Merged into another category\\? Move the 2 labels from people there in place, with one of bug, feature for <CATEGORY>:\\n\\s+${bin} score recode kind --map ['"]?question=<CATEGORY>['"]?\\n`));
    assert.match(folded.stderr, /Or review the sessions they are on and relabel them:\n\s+.*review create kind-relabel --where .?score\.kind:question.? --config kind\n/);

    // A split (two new categories) or only the judge's labels stranded: the relabel queue alone.
    ok(["score", "recode", "kind", "--map", "question=feature"]);
    const split = set("kind", "bug,feature-request,how-to");
    assert.match(split.stderr, /2 labels named kind are in categories this config no longer has: feature \(2 from people\)/);
    assert.doesNotMatch(split.stderr, /score recode/);
    assert.match(split.stderr, /\n {2}Review the sessions they are on and relabel them:/);
    set("mode", "a,b");
    add("sess-4", "mode", "a", "--source", "judge");
    const judgeOnly = set("mode", "b,c");
    assert.doesNotMatch(judgeOnly.stderr, /score recode/);
    assert.match(judgeOnly.stderr, /review create mode-relabel/);
  });
});

describe("coding.sh score recode: a config with abstained", () => {
  test("the label step it prints runs as printed, and the merge hint leaves abstained out", () => {
    ok(["score", "config", "topic", "--type", "categorical", "--categories", "bug,feature,question,abstained"]);
    ok(["score", "add", "sess-1", "topic", "question"]);
    ok(["score", "add", "sess-2", "topic", "question", "--source", "judge"]);
    ok(["score", "add", "sess-3", "topic", "question", "--source", "judge"]);

    // question folded into another category: abstained, the value judge label stores for an answer off the list, is no place for a person's label.
    const folded = ok(["score", "config", "topic", "--type", "categorical", "--categories", "bug,feature,abstained"]);

    // The recode moves the person's label and prints the judge label step for the judge's two.
    const r = ok(["score", "recode", "topic", "--map", "question=feature"]);
    assert.match(r.stderr, /Moved 1 label named topic from question to feature/);
    const step = r.stderr.match(/The judge chose among the old categories: label those again with the new ones:\n\s+(.+)\n/)?.[1];
    assert.ok(step, r.stderr);
    const words = shellWords(step);
    assert.deepEqual(words.slice(1, 4), ["judge", "label", "topic"]);
    // As printed (a dry run), with the offline mock so no model API is reached.
    const label = cli([...words.slice(1), "--provider", "mock", "--json"]);
    assert.equal(label.status, 0, `${step}\n${label.stderr}`);
    const plan = JSON.parse(label.stdout) as { dryRun: boolean; matched: number };
    assert.equal(plan.dryRun, true);
    assert.equal(plan.matched, 2);
    assert.equal(words[words.indexOf("--categories") + 1], "bug,feature");
    assert.doesNotMatch(r.stderr, /First add abstained/);

    assert.match(folded.stderr, /Merged into another category\? Move the 1 label from people there in place, with one of bug, feature for <CATEGORY>:\n/);
    assert.doesNotMatch(folded.stderr, /with one of [^:\n]*abstained/);
  });
});

describe("coding.sh score recode: no score config", () => {
  const where = "score.failure-mode@judge:flaky OR score.failure-mode@judge:timeout";
  before(() => {
    ok(["score", "add", "sess-1", "failure-mode", "flaky", "--source", "judge"]);
    ok(["score", "add", "sess-2", "failure-mode", "timeout", "--source", "judge"]);
    ok(["score", "add", "sess-3", "failure-mode", "flaky"]);
    ok(["score", "add", "sess-4", "failure-mode", "other"]);
  });

  test("the judge label step names the categories left after the recode and runs as printed", () => {
    const r = ok(["score", "recode", "failure-mode", "--map", "flaky=infra,timeout=infra", "--dry-run"]);
    const step = cliCommand(process.env, ["judge", "label", "failure-mode", "--where", where, "--categories", "infra,other", "--dry-run"]);
    assert.ok(r.stderr.includes(`The judge chose among the old categories: label those again with the new ones:\n    ${step}\n`), r.stderr);
    assert.doesNotMatch(r.stderr, /<A,B/);
    // As printed: a dry run that needs no provider or key.
    const words = shellWords(step);
    const run = cli(words.slice(1));
    assert.equal(run.status, 0, `${step}\n${run.stderr}`);
    assert.match(run.stdout, /\b2 sessions\b/, run.stdout);
  });

  test("when every label maps to one category, a note says why and no judge label step is printed", () => {
    const r = ok(["score", "recode", "failure-mode", "--map", "flaky=infra,timeout=infra,other=infra", "--dry-run"]);
    assert.match(r.stderr, /The judge chose among the old categories\. Labelling those again needs at least two categories besides abstained; after the recode the labels have only infra\./);
    assert.doesNotMatch(r.stderr, /judge label/);
  });

  test("judge label takes at most 99 categories: 100 after the recode is a note, 99 a step", async () => {
    const wide = (id: string, value: string, over: Partial<Score> = {}) => label(id, { name: "wide", value, ...over });
    await seed(env.dataHome, {
      scores: [wide("w-j", "c000", { source: "judge", by: "judge" }), ...Array.from({ length: 100 }, (_, i) => wide(`w-${i}`, `c${String(i + 1).padStart(3, "0")}`))],
    });
    const over = ok(["score", "recode", "wide", "--map", "c000=c001", "--dry-run"]);
    assert.match(over.stderr, /Labelling those again takes at most 99 categories besides abstained; after the recode the labels have 100\./);
    assert.doesNotMatch(over.stderr, /judge label/);
    const fits = ok(["score", "recode", "wide", "--map", "c000=c001,c100=c099", "--dry-run"]);
    const step = fits.stderr.match(/label those again with the new ones:\n\s+(.+)\n/)?.[1];
    assert.ok(step, fits.stderr);
    const words = shellWords(step);
    assert.equal(words[words.indexOf("--categories") + 1]!.split(",").length, 99);
    const run = cli(words.slice(1));
    assert.equal(run.status, 0, `${step}\n${run.stderr}`);
  });
});
