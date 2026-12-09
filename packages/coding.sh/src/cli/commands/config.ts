// coding.sh config get [key] | set <key> <value> | path
//
// `set` edits one line of ~/.coding.sh/config.toml in place (comments and
// layout are kept), validates the result with the real loader, and writes
// it atomically with mode 0600. An invalid value fails and writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, defaultConfigToml, loadConfig, readUserConfigTable, validateUserName } from "../../core/config.ts";
import { paths } from "../../core/paths.ts";
import { maskStoreUrl, maskUrlsIn } from "../../core/store-url.ts";
import { parseToml, stringifyToml, TomlError } from "../../core/toml.ts";
import { upstreamProblem } from "../../proxy/state.ts";
import { section as refineSection } from "../../refine/config.ts";
import { UsageError } from "../args.ts";
import { printChanges } from "../changes.ts";
import { cliCommand } from "../next-steps.ts";
import { CliError } from "../output.ts";
import type { CommandContext } from "../types.ts";

/** Keys `config set` accepts (the dotted paths of Config scalars and arrays). */
export const SETTABLE = [
  "store.index",
  "store.blobs",
  "capture.mode",
  "capture.redact",
  "capture.redactPatterns",
  "capture.exclude",
  "capture.maxInlineBytes",
  "snapshot.enabled",
  "snapshot.maxFiles",
  "snapshot.timeoutMs",
  "retention.keepSpoolDays",
  "retention.toolOutputDays",
  "update.check",
  "user.name",
  "refine.maxCostRise",
  "refine.canary_model",
  "serve.forward.endpoint",
  "proxy.port",
  "proxy.host",
  "proxy.anthropic_upstream",
  "proxy.openai_upstream",
  "proxy.chatgpt_upstream",
] as const;

/**
 * Documented keys that the loaded Config does not carry: they sit in the user's file and the commands
 * that use them read them there. `config get` answers them from the file, and says "not set" when absent.
 */
export const FILE_KEYS = [
  "user.name",
  "refine.protect", "refine.autoProtect", "refine.maxCostRise", "refine.canary_model",
  "serve.host", "serve.port", "serve.retention_days", "serve.log", "serve.queue_max_events", "serve.queue_max_bytes",
  "serve.insecure", "serve.trust_proxy", "serve.cors_origins", "serve.allowed_hosts",
  "serve.viewer.read_keys", "serve.viewer.basic_user", "serve.viewer.basic_password_sha256",
  "serve.forward.endpoint", "serve.forward.headers", "serve.forward.mode", "serve.forward.max_buffer_spans",
  "proxy.port", "proxy.host", "proxy.anthropic_upstream", "proxy.openai_upstream", "proxy.chatgpt_upstream",
] as const;

/** Gateway names that get their own `[gateway.<name>]` table (docs/reference/config.md). */
const GATEWAY_NAMES = ["openrouter", "litellm", "cloudflare", "portkey", "helicone", "requesty", "ramp", "truefoundry", "kong", "bifrost", "martian"];

/**
 * The `[gateway]` keys `config get` reads from the file: the top-level ones (Vercel AI Gateway, plus
 * `default`) and each named gateway's table. Not in the loaded Config: the gateway commands read them.
 */
export function isGatewayKey(key: string): boolean {
  const m = /^gateway\.(?:([a-z]+)\.)?([A-Za-z]+)$/.exec(key);
  if (!m) return false;
  const [, name, leaf] = m;
  if (name === undefined) return ["apiKeyEnv", "apiKey", "baseUrl", "default"].includes(leaf!);
  return GATEWAY_NAMES.includes(name) && (["apiKeyEnv", "apiKey", "baseUrl"].includes(leaf!) || (name === "cloudflare" && ["accountId", "gatewayId"].includes(leaf!)));
}

function getPath(obj: unknown, key: string): unknown {
  let cur: unknown = obj;
  for (const part of key.split(".")) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * A value as `config get` and `config set` print it: a URL's password and its secret query values
 * as `***` (maskStoreUrl, as `status` and `doctor` print a store URL), and every header value as `***`.
 * `path` is the key's parts (`["sinks", "0", "headers"]`); the items of an array keep the array's path.
 */
function shown(v: unknown, path: readonly string[]): unknown {
  if (v === undefined) return v;
  if (path.at(-2) === "headers") return "***";
  if (typeof v === "string") return maskStoreUrl(v);
  if (Array.isArray(v)) return v.map((x) => shown(x, path));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shown(x, [...path, k])]));
  return v;
}

/** True when two loaded configs differ at most at the dotted path `key`. */
export function onlyKeyChanged(before: unknown, after: unknown, key: string): boolean {
  const strip = (v: unknown) => {
    const c = structuredClone(v) as Record<string, unknown>;
    const parts = key.split(".");
    let cur: Record<string, unknown> | undefined = c;
    for (const p of parts.slice(0, -1)) cur = cur && typeof cur[p] === "object" && cur[p] !== null ? (cur[p] as Record<string, unknown>) : undefined;
    if (cur) delete cur[parts[parts.length - 1]!];
    return JSON.stringify(c);
  };
  return strip(before) === strip(after);
}

/** CLI text → TOML literal: numbers, booleans and JSON arrays stay typed; anything else is a string. */
export function tomlLiteral(raw: string): string {
  const t = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(t) || t === "true" || t === "false") return t;
  if (t.startsWith("[")) {
    try {
      const v = JSON.parse(t) as unknown;
      if (Array.isArray(v)) return stringifyToml({ v }).replace(/^v = /, "").trim();
    } catch {
      // fall through: a string that happens to start with "["
    }
  }
  return JSON.stringify(raw);
}

/**
 * The table a header line opens: "capture" for `[capture]`; for an
 * array-of-tables line (`[[sinks]]`) a name no settable key can match, so the
 * keys under it never count as part of the table before it.
 */
const header = (line: string): string | undefined => {
  const m = /^\s*(\[\[?)\s*([^\][]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
  if (!m) return undefined;
  return m[1] === "[[" ? `[[${m[2]}]]` : m[2]!.replace(/\s*\.\s*/g, ".").replace(/"/g, "");
};

/** Sets `[table] key = literal` in TOML text, keeping everything else byte-for-byte. */
export function setTomlKey(text: string, table: string, key: string, literal: string): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let current = "";
  let headerIdx = -1;
  let lastInTable = -1;
  const keyRe = new RegExp(`^(\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*)(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h = header(line);
    if (h !== undefined) {
      current = h;
      if (h === table) headerIdx = lastInTable = i;
      continue;
    }
    if (current === table) {
      if (line.trim() && !line.trim().startsWith("#")) lastInTable = i;
      const m = keyRe.exec(line);
      if (m) {
        lines[i] = `${m[1]}${literal}`;
        return lines.join(nl);
      }
    }
  }
  if (headerIdx >= 0) {
    lines.splice(lastInTable + 1, 0, `${key} = ${literal}`);
    return lines.join(nl);
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return [...lines, ...(lines.length ? [""] : []), `[${table}]`, `${key} = ${literal}`, ""].join(nl);
}

export async function run(c: CommandContext): Promise<number> {
  const { out, env } = c;
  const file = paths(env).config;
  if (c.action === "path") {
    if (out.json) out.data({ path: file, exists: existsSync(file) });
    else out.print(file);
    return 0;
  }

  if (c.action === "get") {
    let config;
    try {
      config = loadConfig({ env, cwd: c.cwd });
    } catch (e) {
      if (e instanceof ConfigError) throw new CliError(`Can't read config: ${e.message}`, { reason: "invalid_config", next: ["Fix the file at:", file] });
      throw e;
    }
    const key = c.positionals[0];
    if (key === undefined) {
      // The keys the loaded Config does not carry (refine.*, serve.*, proxy.*) are read from the user's file.
      const full = structuredClone(config) as unknown as Record<string, unknown>;
      const table = readUserConfigTable(env).table;
      for (const k of FILE_KEYS) {
        const v = getPath(table, k);
        if (v === undefined || getPath(full, k) !== undefined) continue;
        const parts = k.split(".");
        let cur = full;
        for (const part of parts.slice(0, -1)) {
          const next = cur[part];
          cur = next && typeof next === "object" && !Array.isArray(next) ? (next as Record<string, unknown>) : (cur[part] = {}) as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = structuredClone(v);
      }
      const masked = shown(full, []) as Record<string, unknown>;
      if (out.json) out.data({ config: masked });
      else out.print(stringifyToml(masked).trimEnd());
      return 0;
    }
    let value = getPath(config, key);
    // A section the loaded Config does not carry ([refine], [serve], [proxy]): the file's table, as the full listing shows it.
    const fileSection = FILE_KEYS.some((k) => k.startsWith(`${key}.`));
    if (value === undefined && ((FILE_KEYS as readonly string[]).includes(key) || isGatewayKey(key) || fileSection)) {
      value = getPath(readUserConfigTable(env).table, key);
      if (fileSection && value && typeof value === "object" && !Array.isArray(value)) {
        const v = value as Record<string, unknown>;
        const known = Object.keys(v).filter((k) => FILE_KEYS.some((f) => f === `${key}.${k}` || f.startsWith(`${key}.${k}.`)));
        value = known.length ? Object.fromEntries(known.map((k) => [k, v[k]])) : undefined;
      }
      if (value === undefined) {
        if (out.json) out.data({ key, value: null });
        // stdout carries only the value, so `v=$(coding.sh config get k)` is empty for an unset key.
        else out.note(`${key} is not set`);
        return 0;
      }
      // A gateway key is never printed (docs/reference/config.md): say only that it is set.
      if (isGatewayKey(key) && key.endsWith(".apiKey")) {
        if (out.json) out.data({ key, set: true });
        else out.print(`${key} is set (keys are never printed)`);
        return 0;
      }
    }
    if (value === undefined) {
      // A close key, as a command to run, like `config set` and an unknown command.
      const { suggest } = await import("../args.ts");
      const s = suggest(key, [...new Set<string>([...SETTABLE, ...FILE_KEYS])]) ?? SETTABLE.find((k) => k.endsWith(`.${key.split(".").pop() ?? ""}`));
      throw new UsageError(`Unknown config key ${JSON.stringify(key)}`, { reason: "unknown_key", suggestion: s ? cliCommand(c.env, ["config", "get", s]) : undefined });
    }
    const masked = shown(value, key.split("."));
    if (out.json) out.data({ key, value: masked });
    else out.print(typeof masked === "string" ? masked : JSON.stringify(masked));
    return 0;
  }

  // set
  const [key, raw] = c.positionals as [string, string];
  if (!(SETTABLE as readonly string[]).includes(key)) {
    const { suggest } = await import("../args.ts");
    const s = suggest(key, SETTABLE);
    // The command again with the key it meant, the value quoted for the user's shell. A value that holds a
    // secret stays <VALUE>: one `config set` prints as *** (shown), or one with a URL password in it (maskUrlsIn).
    const secret = shown(raw, key.split(".")) !== raw || maskUrlsIn(raw) !== raw;
    const suggestion = !s ? undefined : secret ? `${cliCommand(c.env, ["config", "set", s])} <VALUE>` : cliCommand(c.env, ["config", "set", s, raw]);
    throw new UsageError(`Can't set ${JSON.stringify(key)}. Settable keys: ${SETTABLE.join(", ")}`, { reason: "unknown_key", suggestion });
  }
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  // A file that is not TOML at all: say so about the user's file, as `config get` does, not about the value.
  if (before !== undefined) {
    try {
      parseToml(before, file);
    } catch (e) {
      if (e instanceof TomlError) throw new CliError(`Can't read config: invalid TOML: ${e.message}`, { reason: "invalid_config", next: ["Fix the file at:", file] });
      throw e;
    }
  }
  // What the key read before this edit (the default when the file did not set it), for the confirmation.
  let previous: unknown;
  try {
    previous = getPath(loadConfig({ env }), key) ?? getPath(readUserConfigTable(env).table, key);
  } catch {
    previous = undefined; // an unreadable config: nothing to compare against
  }
  const dot = key.lastIndexOf(".");
  const after = setTomlKey(before ?? defaultConfigToml(env), key.slice(0, dot), key.slice(dot + 1), tomlLiteral(raw));

  // Validate with the real loader before touching the file, and check that the
  // edit changed exactly the key asked for and nothing else (a line edit in the
  // wrong table would otherwise pass: sinks[].mode takes the same values).
  const dir = await mkdtemp(join(tmpdir(), "codingsh-config-"));
  // Store env overrides would mask (or derive from) the file's store keys.
  const fileEnv = { ...env, CODING_SH_STORE_URL: undefined, CODING_SH_BLOB_URL: undefined };
  try {
    const probe = join(dir, "config.toml");
    let was: unknown;
    let wasError: string | undefined;
    if (before !== undefined) {
      await writeFile(probe, before);
      try {
        was = loadConfig({ env: fileEnv, file: probe });
      } catch (e) {
        was = undefined; // already invalid: nothing to compare against
        if (e instanceof ConfigError) wasError = e.message;
      }
    }
    await writeFile(probe, after);
    let now;
    try {
      now = loadConfig({ env: fileEnv, file: probe });
    } catch (e) {
      // The same error the file gave before the edit: another key is wrong, not this value. Name the user's file.
      if (e instanceof ConfigError && wasError === e.message) {
        throw new CliError(`Can't read config: ${e.message.split(probe).join(file)}`, { reason: "invalid_config", next: ["Fix the file at:", file] });
      }
      throw e;
    }
    // Keys the loader does not carry are checked where the commands that use them read them.
    if (key === "serve.forward.endpoint" && !/^https?:\/\/[^\s/]+/i.test(raw.trim())) throw new ConfigError("serve.forward.endpoint must be an http:// or https:// URL", probe);
    if (key === "proxy.port") {
      const n = Number(raw.trim());
      if (!/^\d+$/.test(raw.trim()) || n > 65535) throw new ConfigError("proxy.port must be a port from 0 to 65535 (0 = any free port)", probe);
    }
    if (key === "proxy.host" && !raw.trim()) throw new ConfigError("proxy.host must be a host name or address", probe);
    if (key.startsWith("proxy.") && key.endsWith("_upstream")) {
      const problem = upstreamProblem(raw.trim());
      if (problem) throw new ConfigError(`${key} ${problem}`, probe);
    }
    if (key.startsWith("refine.")) {
      refineSection(parseToml(after, probe), probe);
      if (key === "refine.canary_model" && !raw.trim()) throw new ConfigError("refine.canary_model must be a model name", probe);
    }
    if (key === "user.name") {
      const user = parseToml(after, probe).user as Record<string, unknown> | undefined;
      validateUserName(user?.name, probe);
    }
    if (was !== undefined && !onlyKeyChanged(was, now, key)) {
      throw new CliError(`Can't set ${key}: the edit would change other settings too`, {
        reason: "unsafe_edit",
        next: ["Edit the file by hand:", file],
      });
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      // An enum key ("must be one of "full", "metadata", got "ful""): name the close choice, as a bad --by does.
      const m = /must be one of (.+), got "([^"]*)"/.exec(e.message);
      const choices = m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!) : [];
      const { suggest } = await import("../args.ts");
      const s = m && choices.length ? suggest(m[2]!, choices) : undefined;
      throw new UsageError(`Invalid value for ${key}: ${e.message.replace(/^.*?: /, "")}`, { reason: "invalid_value", suggestion: s ? cliCommand(c.env, ["config", "set", key, s]) : undefined });
    }
    throw e;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const change = before === after ? undefined : { path: file, action: before === undefined ? ("create" as const) : ("modify" as const), summary: `set ${key}`, ...(before !== undefined ? { before } : {}), after };
  if (c.flags["dry-run"] === true) {
    if (out.json) out.data({ outcome: change ? "planned" : "unchanged", key, path: file, before: before ?? null, after });
    else if (change) printChanges(out, [change]);
    else out.ok(`${key} is already ${maskStoreUrl(raw)}`);
    return 0;
  }
  if (change) {
    const { atomicWrite } = await import("../../adapters/_shared/files.ts");
    await atomicWrite(file, after, 0o600);
  }
  const parts = key.split(".");
  const value = shown(getPath(loadConfig({ env }), key) ?? getPath(readUserConfigTable(env).table, key), parts);
  const prior = shown(previous, parts);
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  if (out.json) {
    const doc: Record<string, unknown> = { outcome: change ? "updated" : "unchanged", key, value };
    if (prior !== undefined) doc.previous = prior;
    doc.path = file;
    out.data(doc);
  }
  else {
    out.ok(change ? `Set ${key}${prior !== undefined ? ` (was ${show(prior)})` : ""}` : `${key} is already ${maskStoreUrl(raw)}`);
    out.print(show(value));
  }
  return 0;
}
