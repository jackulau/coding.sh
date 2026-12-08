# What to fix first

`coding.sh improve` ranks the problems in your recent sessions, proposes the AGENTS.md line that
fixes each, and checks whether your last edits helped.

`improve` reads the sessions coding.sh recorded in this repo, from any agent it captures. It lists
the issues that recur, the line that fixes each, and how your last instruction changes did on the
sessions after them. It makes no model calls.

## See what to fix first

Run it from the repo:

```sh
coding.sh improve
```

```text
47 sessions in coding.sh since 14d (claude-code 28, codex 14, opencode 5)

Fix first
1. Says it is done without running anything to check
   6 of 47 sessions, low 27; latest 2h ago
   e.g. "Skip the site deploy when CLOUDFLARE_API_TOKEN is unset"
   Fix: Name the check in AGENTS.md. Add: "Run `npm test` before you say you are done, and say what it printed."
   → See it happen: coding.sh show 8411007a
   → Add the line to your instructions file (uncommitted): coding.sh improve fix 1
   → Test the edit on the moments it went wrong: coding.sh exp ab --behavior unverified-claim
   → Commit it, then check new sessions against it: coding.sh improve check

Did your last changes help?
  4925549  Nov 11 04:13  AGENTS.md +129 -0  "Add AGENTS.md and package.json"
      + # AGENTS.md …
    No captured session ran with this change yet.
```

Each issue has a count, a severity, the newest example and the commands for the next step.
`coding.sh show <id>` opens the example session. The last step, `coding.sh eval init --sessions`,
turns the flagged sessions into an eval and keeps the `--since` and `--repo` you gave `improve`; a
date in `--since` becomes the days back to it, since `eval init` takes a duration.

`coding.sh sessions` ends with this step when it lists flagged sessions. It passes on your
`--since`, `--agent` and `--repo`; `--where` and `--flag` have no `improve` equivalent.

`improve` lists three kinds of issue:

| Kind | Example |
|---|---|
| A failure flag | The agent says it is done without running anything, or ends its turn while tests fail. [Concepts](../concepts.md) lists the flags. |
| A command that fails in two or more sessions | A broken `npm test` or a missing script. When the test command failed before the agent changed any file, the issue says to fix the command first. |
| Prompt cache paid for again | Model calls that found the cache gone, so the prompt was billed again. Listed from $1 in two or more sessions, with a fix for each cause. |

Issues seen in two or more sessions come first, then by severity. Example prompts, error lines and
commands are redacted before they are shown.

An issue that no session on the repo's current harness version had is marked "Not seen in the N
sessions since <commit> changed the harness" and goes last, without its Fix line. It is marked only
when that many clean sessions are unlikely by chance.

With `rate` the share of sessions that had the issue and `n` the sessions on the current version,
it is marked when (1 - rate)^n is below 0.2. An issue in 39% of sessions needs 4 clean sessions;
one in 5% needs 32. Until then it stays in its place with its fix.

:::more What improve leaves out
- Sessions older than 14 days, and sessions in other repos. `--since 30d` and `--repo all` widen it.
- Eval and benchmark runs. Subagents and delegates are read with the session that started them,
  even when they ran headless.
- Headless sessions (`claude -p`, an Agent SDK, `codex exec`): mostly scripts and judges nobody
  watched. The first line counts them, and `--headless` includes them.
- Sessions past the newest 2000 in scope. The report says how many older sessions it did not
  read; a shorter `--since` reads them all.
- In a compound line such as `cat Cargo.toml && cargo build`, the part that failed is the one
  counted.
- No part failed when the shell could not parse the line (`syntax error`, `unexpected EOF`).
- A removal that a safety check denied is the removal's failure, not the next part's. A stored
  command cut short (ending in `…`) is filed under a part only when the error names it.
- When nothing singles out a part, the issue says "A compound command", grouped by the error's
  class (`not found`, `TS2322`, `TypeError`) or exit status. An issue id never holds the output's
  words.
- The error line under a command comes from that command's own output: the line that names it,
  or all of the output when the other parts are setup steps such as `cd`.
- Otherwise the error line is the first one left after the lines that name another part are
  removed.
- When no line can be tied to the command, the issue shows no error line. The title says "fails
  the same way" only when every failure shows an error line and they all match, and "fails in
  several sessions" otherwise.
- A command run by a PowerShell tool, or by `powershell -Command <cmd>` or `pwsh -c <cmd>`, is
  read as PowerShell: statements split on `;` and pipelines on `|`, single quotes are literal and
  the backtick escapes.
- `npm test | Select-Object -Last 20` is counted under `npm test`, never under the launcher or a
  pipeline cmdlet such as `Select-Object` or `Out-String`.
- A Codex code-mode `exec` call only runs other tool calls, so its failures count once, under
  the calls it ran.
:::

## Add the line

```sh
coding.sh improve fix 1
```

```text
✓ Added to AGENTS.md (not committed):
+ Run `npm test` before you say you are done, and say what it printed.

  Test it on the moments it went wrong (A = committed, B = your edit):
    coding.sh exp ab --behavior unverified-claim

  Keep it: commit, then check new sessions against it:
    git add AGENTS.md && git commit -m "AGENTS.md: says it is done without running anything to check" && coding.sh improve check
```

In PowerShell or cmd, the commit step is three separate lines: `git add`, `git commit -m` and
`coding.sh improve check`. Windows PowerShell 5.1 has no `&&`.

The `improve fix` and `improve check` commands that `improve` prints keep the `--since`,
`--agent`, `--repo` and `--headless` you gave it, so `improve fix N` ranks the same sessions and
fixes the issue you saw.

`improve fix` appends the line to the repo's instructions file: AGENTS.md or the agent's own file,
whichever the repo has. With both, it picks the one the issue's agents read. It rewrites an
earlier wording of the line in place. When the file already has the line, it adds nothing; a line
that is there and still not followed needs rewording, or a place nearer the top.

| Flag | Default | What it does |
|---|---|---|
| `--target` | the file the agents read | Writes the line to another file. |
| `--dry-run` | off | Prints the line and writes nothing. |

Some issues, like a broken test command, have no line. For those, `improve` says what to fix
instead.

## Test it before you commit

```sh
coding.sh exp ab --behavior unverified-claim
```

`exp ab` replays the turns where the agent went wrong, once with the committed file and once with
your edit, and a judge grades both. It needs an API key, or a logged-in Claude Code or Codex.
[Test an AGENTS.md change](../how-to/test-agents-md-change.md) walks through it. This step is
optional: without a model, commit and let the next step judge it.

## Did your last change help?

Commit the line and keep working. After a few sessions:

```sh
git add AGENTS.md && git commit -m "AGENTS.md: run the tests before saying done"
coding.sh improve check
```

coding.sh records the git HEAD each session starts at. A session counts for the newest commit that
changed AGENTS.md, another instructions file, a rule or a skill. So an edit counts from the commit
that keeps it, not from when you saved the file.

For each such commit in the last 30 days, `check` compares the sessions before it with the sessions
after it. It asks three questions: did flagged sessions fall, did the agent follow the new lines,
and did each session take more work. Then it gives one verdict:

| Verdict | When |
|---|---|
| Helped | Fewer flagged sessions, or one flag fell while no other rose. |
| Followed, no effect yet | The agent does what the new line says, but flagged sessions did not fall. |
| Costlier | Sessions take at least 1.25 times the tool calls or time, and flagged sessions did not fall. |
| Regressed | More flagged sessions. `check` exits 1. |
| No clear change | 5 or more sessions after, and the difference could be chance. |
| Too early to tell | Fewer than 5 sessions after, and no clear result yet. |
| No captured session ran with this change yet | No session ran with the change. The line has no verdict word. When only headless sessions ran with it, the line says so, counts them and names `--headless` (`headless: true` in the MCP tools). |
| No sessions before it | Nothing to compare with, often the commit that added the file. |

For Followed and Costlier, `check` suggests `coding.sh refine test git:<previous>` to test the
harness without the change. Under each change it lists the sessions after it that still got a
flag. `coding.sh improve` shows the same verdicts for up to three recent changes.

| Flag | Default | What it does |
|---|---|---|
| `--since` | 30d | Changes after this time. |
| `--repo` | this checkout | Counts the sessions that ran in this folder or a folder under it: pass another checkout's folder, or `all`. `sessions --where repo:<name>` counts by repo name instead, so it also counts the repo's worktrees in other folders. |
| `--sessions` | off | Lists every flagged session after each change, not five. |
| `--watch` | off | Checks again every `--interval` seconds (60) and prints a line when a verdict moves. |
| `--json` | off | The counts, tests and flagged sessions as JSON. |

In CI or a cron job, `coding.sh improve check` exits 1 when a change regressed.

:::more How check decides
- Shares of sessions get a two-sided Fisher exact test at p ≤ 0.1. One flag's test is
  Holm-adjusted across the flags seen before the change.
- Tool calls and wall time per session get a permutation test on log(1 + x), when both sides have
  5 or more sessions.
- Following a line is counted only for added lines that name a command, flag, path or identifier,
  like `` `npm test` ``.
- An agent can follow a line without fixing what it targets. So a followed line is not Helped
  unless the failures fall too.
- Sessions with no tool calls, or only MCP calls, are left out, and so are sessions with no recorded
  git HEAD.

[How evals are computed](https://coding.sh/docs/eval-methods) has the details.
:::

## From inside your agent

The coding.sh MCP server (`coding.sh init` sets it up) runs the same loop:

| Tool or prompt | What it does |
|---|---|
| `improve` tool | The ranked issues with the line, the file it goes in and the next commands, plus recent verdicts. |
| `harness_changes` tool | Each change with its before and after counts, how often each new line was followed, and the verdict. |
| `harness_audit` tool | The instruction files and skills your sessions never read, and what each costs to load. |
| `/mcp__coding-sh__improve`, `/mcp__coding-sh__did-it-help`, `/mcp__coding-sh__trim` | Prompts that run the loop in Claude Code. |
| `improve-agent-setup`, `trim-agent-setup` skills | The same loop as [skills](https://coding.sh/docs/mcp#skills), for a host that loads skills from MCP servers. |

You can also ask in plain words: "did my AGENTS.md change last week help?"

## What it can't tell you

- Small samples give wide answers. With 6 sessions on each side, only a large change reaches
  p ≤ 0.1. No clear change means not proven, not no effect.
- Sessions differ in what you asked for. A week of harder tasks can look like a regression.
- Flags are heuristics that read the agent's words with patterns. Open the example before you act.

## Next steps

- [Test an AGENTS.md change](../how-to/test-agents-md-change.md): replay the bad turns with your
  edit before you commit.
- [Evaluate AGENTS.md and skills](https://coding.sh/docs/harness-evals): refine in tested rounds,
  and protect safety lines.
- [Concepts](../concepts.md): the failure flags and how sessions are built.
