// coding.sh collector (alias: otel): local OTLP/HTTP receiver. stdout gets the
// environment that points an agent's OpenTelemetry exporter here.
import { isoMs } from "../../core/dates.ts";
import { pricesFor } from "../../core/pricing.ts";
import { createRedactor } from "../../core/redact.ts";
import { FileEvalStore } from "../../datasets/store.ts";
import { createEveEvalsHandler, EVE_EVALS_PATH } from "../../integrations/eve/evals.ts";
import { ClickHouseError, importClickHouse } from "../../otel/clickhouse.ts";
import { isLoopbackHost, startReceiver } from "../../otel/receiver.ts";
import { SinkMirror } from "../../server/mirror.ts";
import { parseSince } from "../args.ts";
import { port as portFlag, str, withContext } from "../common.ts";
import { cliCommand, envLine, replaceFlag } from "../next-steps.ts";
import { CliError, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";

export function otelEnv(url: string): Record<string, string> {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: url,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_TRACES_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    // Claude Code exports only when this is set.
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  };
}

export async function run(c: CommandContext): Promise<number> {
  if (c.action === "import") return importRun(c);
  const { out } = c;
  const port = portFlag(c.flags.port, 4318);
  const host = str(c.flags.host) ?? "127.0.0.1";
  // The collector has no keys, so it stays on loopback. serve takes keys and a public bind.
  if (!isLoopbackHost(host)) {
    throw new CliError(`The collector only listens on loopback, not ${host}: it has no keys`, {
      reason: "invalid_value",
      exitCode: 2,
      next: ["To receive traces from other machines, run the server (it needs keys):", `coding.sh serve --host ${host}`],
    });
  }
  return withContext(c, async (ctx) => {
    let receiver;
    // [[sinks]] get what the receiver newly stores, as ingest sends them hook events: a batch posted again is sent once.
    const mirror = new SinkMirror({ sinks: ctx.sinks, blobs: ctx.blobs, config: ctx.config, log: { warn: (m, f) => out.warn(`${m}${f?.error ? `: ${String(f.error)}` : ""}`) } });
    try {
      receiver = await startReceiver({
        host,
        port,
        store: ctx.index,
        blobs: ctx.blobs,
        maxInlineBytes: ctx.config.capture.maxInlineBytes,
        prices: pricesFor(ctx.config.pricing),
        keepRaw: c.flags["keep-raw"] === true,
        onBatch: (b) => {
          mirror.add(b.insertedEvents, b.sessions);
          if (b.events.length) out.note(`${b.signal}: ${plural(b.events.length, "event")}, ${plural(b.sessions.length, "session")}${b.rejected ? `, ${b.rejected} rejected` : ""}`);
        },
        onError: (e) => out.warn(e.message),
        // eve's codingShReporter posts eval runs here: a dataset version and an experiment.
        routes: {
          [EVE_EVALS_PATH]: createEveEvalsHandler({
            store: new FileEvalStore({ env: c.env, index: ctx.index }),
            redactor: createRedactor({ redact: ctx.config.capture.redact, patterns: ctx.config.capture.redactPatterns, env: ctx.env }),
            onStored: (r) => out.note(`eve evals: ${r.experiment.created ? "stored" : "already had"} experiment ${r.experiment.id} (${r.experiment.passed}/${r.experiment.n} passed) on dataset ${r.dataset.id}@${r.dataset.version}`),
            onError: (e) => out.warn(e.message),
          }),
        },
      });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") throw new CliError(`Can't start the collector: port ${port} is in use`, { reason: "port_in_use", next: ["Pick another port:", "coding.sh collector --port 0"] });
      throw e;
    }
    const env = otelEnv(receiver.url);
    if (out.json) out.data({ url: receiver.url, host: receiver.host, port: receiver.port, env });
    else for (const [k, v] of Object.entries(env)) out.print(envLine(c.env, k, v));
    out.note(`Ready on ${receiver.url}`);
    out.note("Press Ctrl-C to stop");
    await new Promise<void>((resolve) => c.signal.addEventListener("abort", () => resolve(), { once: true }));
    await receiver.close();
    await mirror.close(5000);
    return 130;
  });
}

/** coding.sh collector import --clickhouse <url>: agent traces from an otel_traces table into the store. */
async function importRun(c: CommandContext): Promise<number> {
  const { out } = c;
  const url = str(c.flags.clickhouse);
  if (!url) {
    throw new CliError("Say where to import from: --clickhouse <url>", {
      reason: "missing_argument",
      exitCode: 2,
      next: [cliCommand(c.env, ["collector", "import", "--clickhouse", "http://127.0.0.1:8123/?database=otel"])],
    });
  }
  const sinceFlag = str(c.flags.since);
  const since = parseSince(sinceFlag ?? "7d");
  // A --since on the command line reads from that time again; without it (the 7d default) a run resumes at its saved cursor.
  const fromStart = c.flags["from-start"] === true || sinceFlag !== undefined;
  const table = str(c.flags.table) ?? "otel_traces";
  const where = str(c.flags.where);
  const dryRun = c.flags["dry-run"] === true;
  return withContext(c, async (ctx) => {
    const spin = out.spin(`Reading ${table}…`);
    let r;
    try {
      r = await importClickHouse({
        url,
        table,
        since,
        ...(where ? { where } : {}),
        genAiOnly: c.flags.all !== true,
        env: c.env,
        store: ctx.index,
        blobs: ctx.blobs,
        maxInlineBytes: ctx.config.capture.maxInlineBytes,
        prices: pricesFor(ctx.config.pricing),
        dryRun,
        fromStart,
        onPage: (p) => spin.update?.(`Read ${plural(p.spans, "span")}…`),
      });
    } catch (e) {
      throw clickhouseCliError(e, url, c);
    } finally {
      spin.stop();
    }
    if (out.json) {
      out.data({ outcome: dryRun ? "planned" : "imported", mode: r.mode, spans: r.spans, events: r.events, inserted: r.inserted, sessions: r.sessions.length, rejected: r.rejected, errors: r.errors, cursor: r.cursor ?? null });
      return r.errors.length ? 1 : 0;
    }
    const verb = dryRun ? "would map" : "mapped";
    out.row("Spans", `read ${plural(r.spans, "span")} (${r.mode === "json" ? "JSON" : "Map"} attributes)`, "ok");
    out.row("Events", dryRun ? `${verb} ${plural(r.events, "event")}` : `${verb} ${plural(r.events, "event")}, stored ${r.inserted} new`, "ok");
    out.row("Sessions", `${dryRun ? "would write" : "wrote"} ${plural(r.sessions.length, "session")}`, "ok");
    if (r.rejected) out.row("Rejected", `${plural(r.rejected, "span")}: ${r.errors.slice(0, 3).join("; ")}`, "warn");
    const nextAt = r.cursor && !dryRun ? isoMs(Number(BigInt(r.cursor.ts) / 1_000_000n)) : undefined;
    if (nextAt) out.note(`Next run starts after ${nextAt}`);
    if (!r.spans) out.note(c.flags.all === true ? "No spans in that range" : "No agent traces in that range (--all reads every span)");
    return r.errors.length ? 1 : 0;
  });
}

/**
 * The import's error, with the steps to take. Each command printed is the command line as the
 * user gave it (every flag kept), quoted for their shell, with the URL's credentials left out.
 */
function clickhouseCliError(e: unknown, url: string, c: CommandContext): unknown {
  if (!(e instanceof ClickHouseError)) return e;
  const { flags, env } = c;
  const safe = withoutCredentials(url);
  // Run in-process with no command line, the flags stand in for it.
  const fallback = ["collector", "import", "--clickhouse", url];
  for (const f of ["table", "where", "since"]) if (str(flags[f]) !== undefined) fallback.push(`--${f}`, str(flags[f])!);
  for (const f of ["all", "from-start", "dry-run"]) if (flags[f] === true) fallback.push(`--${f}`);
  const base = replaceFlag(c.argv ?? fallback, "clickhouse", safe);
  if (e.status === 401 || e.status === 403 || /AUTHENTICATION_FAILED|Authentication failed|REQUIRED_PASSWORD/i.test(e.message)) {
    // One line (a CliError has two: what it is, the command): `;` separates commands in sh and PowerShell.
    return new CliError(`ClickHouse refused the credentials: ${e.message}`, {
      reason: "clickhouse_unauthorized",
      next: ["Set the user and password in the environment (or in the URL) and run it again:", [envLine(env, "CLICKHOUSE_USER", "<user>"), envLine(env, "CLICKHOUSE_PASSWORD", "<password>"), cliCommand(env, base)].join("; ")],
    });
  }
  if (e.imported) {
    // The run got part of the way: those pages and their sessions are stored, and the same command reads on.
    return new CliError(`The import stopped after ${plural(e.imported.spans, "span")} (${plural(e.imported.sessions, "session")} stored): ${e.message}`, {
      reason: e.status === 0 ? "clickhouse_unreachable" : "clickhouse_error",
      next: ["Run it again to read the rest (nothing is stored twice):", cliCommand(env, base)],
    });
  }
  if (e.status === 0) {
    return new CliError(`Can't import from ClickHouse: ${e.message}`, {
      reason: "clickhouse_unreachable",
      next: ["Check the URL (ClickHouse's HTTP port is 8123, or 8443 with TLS):", "curl http://127.0.0.1:8123/ping"],
    });
  }
  if (e.status === 404 || /UNKNOWN_TABLE|UNKNOWN_DATABASE|doesn't exist|no SpanAttributes/i.test(e.message)) {
    return new CliError(`ClickHouse has no such traces table: ${e.message}`, {
      reason: "not_found",
      next: ["Name the database and table the collector writes to:", cliCommand(env, replaceFlag(base, "table", "otel.otel_traces"))],
    });
  }
  const dryRun = [...base];
  if (!dryRun.includes("--dry-run")) dryRun.push("--dry-run");
  return new CliError(`ClickHouse error: ${e.message}`, {
    reason: "clickhouse_error",
    next: ["Check the --where condition, or run the import with --dry-run first:", cliCommand(env, dryRun)],
  });
}

/**
 * The URL without the user and password it may carry, in its userinfo or as ClickHouse's `user`
 * and `password` query parameters, so a printed step never shows them. A URL with neither stays as
 * given.
 */
function withoutCredentials(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url.replace(/\/\/[^@/]*@/, "//");
  }
  const params = ["user", "password"].filter((k) => u.searchParams.has(k));
  if (!u.username && !u.password && !params.length) return url;
  u.username = "";
  u.password = "";
  for (const k of params) u.searchParams.delete(k);
  return u.href;
}
