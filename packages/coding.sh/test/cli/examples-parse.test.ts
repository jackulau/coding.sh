// Every example in the registry (and in the workflows and bench specs it pulls
// in) is a command line a user will paste. Each one must parse against its own
// command's flags: no unknown option, no flag missing its short form.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseArgs } from "../../src/cli/args.ts";
import { COMMANDS, findCommand, type ActionSpec, type CommandSpec } from "../../src/cli/registry.ts";

interface Token {
  text: string;
  /** The characters of the word that sat outside quotes. */
  bare: string;
}

/** Shell-style split: single and double quotes group, backslash escapes inside double quotes. */
function tokens(line: string): Token[] {
  const out: Token[] = [];
  let cur = "";
  let bare = "";
  let has = false;
  let q: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === q) q = undefined;
      else if (ch === "\\" && q === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push({ text: cur, bare });
      cur = "";
      bare = "";
      has = false;
    } else {
      cur += ch;
      bare += ch;
    }
  }
  if (has || cur) out.push({ text: cur, bare });
  return out;
}

export function words(line: string): string[] {
  return tokens(line).map((t) => t.text);
}

// Outside quotes the shell reads these: globs (zsh stops at a glob that matches
// nothing), redirects, separators, subshells, braces and history. `$` is left out:
// the serve example means its $KEY and $READ.
const SHELL_CHARS = new Set([..."?*[]><&;()|{}!"]);
// A word that is only one of these is the example's own pipe or redirect.
const OPERATORS = new Set(["|", "||", "&&", ">", ">>", "<", "2>&1"]);
const PLACEHOLDER = /^<[A-Za-z][\w.:-]*>$/;
// Globs an example means the shell to expand.
const INTENDED_GLOBS = new Set(["tasks/*/"]);

/** The words of a line with a shell character outside quotes, other than operators, placeholders and intended globs. */
export function unquotedShell(line: string): string[] {
  return tokens(line)
    .filter((t) => [...t.bare].some((ch) => SHELL_CHARS.has(ch)))
    .map((t) => t.text)
    .filter((w) => !OPERATORS.has(w) && !PLACEHOLDER.test(w) && !INTENDED_GLOBS.has(w));
}

interface Example {
  where: string;
  line: string;
  cmd: CommandSpec;
  action?: ActionSpec;
}

function examples(): Example[] {
  const all: Example[] = [];
  for (const cmd of COMMANDS) {
    for (const line of cmd.examples ?? []) all.push({ where: cmd.name, line, cmd });
    for (const a of cmd.actions ?? []) for (const line of a.examples ?? []) all.push({ where: `${cmd.name} ${a.name}`, line, cmd, action: a });
  }
  return all;
}

describe("registry examples parse", () => {
  const list = examples();
  it("finds examples to check", () => assert.ok(list.length > 50));
  it("examples use coding.sh itself, never a made-up company", () => {
    assert.deepEqual(list.filter((e) => /acme/i.test(e.line)).map((e) => e.line), []);
  });
  it("unquotedShell finds what the shell would read and skips operators, placeholders and intended globs", () => {
    assert.deepEqual(unquotedShell("a x>=1 'y>=1' \"u?v\" w?x a[b] c;d | e 2>&1 > f <ID> tasks/*/ $KEY"), ["x>=1", "w?x", "a[b]", "c;d"]);
  });
  it("examples quote the characters the shell would read", () => {
    // Pasted as printed, `--min-score quality>=0.8` sent its output to a file named
    // `=0.8` and failed, and zsh stopped at the `?` of an unquoted URL.
    assert.deepEqual(list.flatMap((e) => unquotedShell(e.line).map((w) => `${e.where}: ${w}`)), []);
  });
  for (const ex of list) {
    it(`${ex.where}: ${ex.line}`, () => {
      // Pipelines and chains show a second command; check the first one.
      const first = ex.line.split(/\s(?:\|\||&&|\|)\s/)[0]!;
      // A redirect is the shell's, and a trailing … stands for the rest of an id.
      const raw = words(first);
      const w = (raw.includes(">") ? raw.slice(0, raw.indexOf(">")) : raw).map((t) => t.replace(/…$/, "0000000000"));
      if (w[0] !== "coding.sh") return; // not a coding.sh command line (npx, a script)
      const named = findCommand(w[1] ?? "");
      assert.ok(named, `unknown command in: ${ex.line}`);
      let tail = w.slice(2);
      let action: ActionSpec | undefined;
      if (named.actions && !(named.actionOptional && (tail[0] === undefined || tail[0].startsWith("-")))) {
        action = named.actions.find((a) => a.name === tail[0]);
        assert.ok(action, `unknown action ${tail[0]} in: ${ex.line}`);
        tail = tail.slice(1);
      }
      const args = action ? (action.args ?? []) : (named.args ?? []);
      const flags = action ? (action.flags ?? []) : (named.flags ?? []);
      const variadic = args.some((a) => a.variadic) && !named.passthrough;
      // Global flags (--json, --help …) are handled before the command's own.
      const own = tail.filter((t) => !["--json", "--no-color", "--quiet", "--debug", "--help", "-h"].includes(t));
      parseArgs(own, flags, { maxPositionals: named.passthrough ? 0 : variadic ? undefined : args.length });
    });
  }
});
