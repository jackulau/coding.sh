// Config: built-in defaults ← ~/.coding.sh/config.toml ← <repo>/.coding.sh/config.toml.
//
// A repo-level file is untrusted (it arrives with `git clone`), so it may only
// touch capture/snapshot settings, and only in ways that keep or add privacy:
// redactors and patterns are unioned, never removed, and its patterns are literal text;
// snapshots can be turned off and their limits lowered, never the reverse. It can never add sinks or
// move the stores, which would let a repository exfiltrate your sessions.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Config, SinkConfig } from "./types.ts";
import { PRICE_TIERS, type Price, type Prices, type Rates, type TierRates } from "./pricing.ts";
import { dataHome, expandHome, paths } from "./paths.ts";
import { parseToml, stringifyToml, TomlError, type TomlTable } from "./toml.ts";
import { REDACTORS } from "./redact.ts";

export class ConfigError extends Error {
  readonly file?: string;
  constructor(message: string, file?: string) {
    super(file ? `${file}: ${message}` : message);
    this.name = "ConfigError";
    this.file = file;
  }
}

/** A `${NAME}` in the config whose variable is not set. */
export class ConfigEnvError extends ConfigError {
  readonly variable: string;
  /** The key that references it, such as `sinks[0].headers.Authorization`. */
  readonly where: string;
  constructor(variable: string, where: string, file?: string) {
    super(`${where} references \${${variable}}, which is not set in the environment`, file);
    this.variable = variable;
    this.where = where;
  }
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  /** Directory to search upward for a per-repo `.coding.sh/config.toml`. */
  cwd?: string;
  /** Explicit user config file (default: paths(env).config). */
  file?: string;
}

export function defaultConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = dataHome(env);
  return {
    home,
    store: {
      index: `sqlite://${join(home, "index.db")}`,
      blobs: `file://${join(home, "blobs")}`,
    },
    capture: {
      mode: "full",
      redact: ["secrets"],
      redactPatterns: [],
      exclude: [],
      maxInlineBytes: 4096,
    },
    snapshot: { enabled: true, maxFiles: 20000, timeoutMs: 2000 },
    sinks: [],
    retention: { keepSpoolDays: 7, toolOutputDays: 90 },
    update: { check: true },
  };
}

function isOptions(x: LoadConfigOptions | NodeJS.ProcessEnv): x is LoadConfigOptions {
  // Env var names are conventionally upper-case; these lower-case keys mark an options bag.
  return "env" in x || "cwd" in x || "file" in x;
}

/**
 * Loads the effective config. Accepts either options or a bare env object
 * (`loadConfig(process.env)`) for convenience.
 */
export function loadConfig(arg: LoadConfigOptions | NodeJS.ProcessEnv = {}): Config {
  const opts: LoadConfigOptions = isOptions(arg) ? arg : { env: arg };
  const env = opts.env ?? process.env;
  const base = defaultConfig(env);
  const file = opts.file ?? paths(env).config;
  let config = base;
  if (existsSync(file)) config = applyUserConfig(base, readToml(file), file, env);
  config = applyStoreEnv(config, base, env);
  return opts.cwd ? resolveRepoConfig(config, opts.cwd, env) : config;
}

/** True for URLs served by the Postgres plugin, which keeps blobs in the same database by default. */
export const isPostgresUrl = (url: string): boolean => /^postgres(?:ql)?:\/\//i.test(url);

/**
 * CODING_SH_STORE_URL / CODING_SH_BLOB_URL override the file (so a container or the
 * `--store`/`--blobs` flags can point any command at a shared store). A Postgres index
 * with no blob store chosen keeps blobs in the same database.
 */
function applyStoreEnv(config: Config, base: Config, env: NodeJS.ProcessEnv): Config {
  const index = env.CODING_SH_STORE_URL?.trim();
  const blobs = env.CODING_SH_BLOB_URL?.trim();
  if (!index && !blobs) return config;
  const out: Config = { ...config, store: { ...config.store } };
  if (index) out.store.index = expandStoreUrl(index, env);
  if (blobs) out.store.blobs = expandStoreUrl(blobs, env);
  else if (isPostgresUrl(out.store.index) && out.store.blobs === base.store.blobs) out.store.blobs = out.store.index;
  return out;
}

/** The user config file as a raw table (for sections other modules own, like [serve]). Empty when absent. */
export function readUserConfigTable(env: NodeJS.ProcessEnv = process.env, file?: string): { table: TomlTable; file: string } {
  const path = file ?? paths(env).config;
  return { table: existsSync(path) ? readToml(path) : {}, file: path };
}

const MAX_USER_NAME = 100;

/** Validates a `[user] name` value; throws ConfigError when invalid. */
export function validateUserName(v: unknown, file?: string): string {
  if (typeof v !== "string") throw new ConfigError(`user.name must be a string, got ${JSON.stringify(v)}`, file);
  const s = v.trim();
  if (!s || s.length > MAX_USER_NAME || /[\u0000-\u001f]/.test(s)) {
    throw new ConfigError(`user.name must be 1-${MAX_USER_NAME} non-whitespace characters with no control characters`, file);
  }
  return s;
}

/**
 * Reads `[user] name` from the user's config.toml (never a repo config).
 * Returns undefined when absent, invalid, or unreadable.
 */
export function readConfiguredUser(env: NodeJS.ProcessEnv = process.env, file?: string): string | undefined {
  try {
    const { table } = readUserConfigTable(env, file);
    const user = table.user;
    if (!user || typeof user !== "object" || Array.isArray(user)) return undefined;
    const raw = (user as TomlTable).name;
    if (typeof raw !== "string") return undefined;
    const s = raw.trim();
    if (!s || s.length > MAX_USER_NAME || /[\u0000-\u001f]/.test(s)) return undefined;
    return s;
  } catch {
    return undefined;
  }
}

/** Applies the nearest `.coding.sh/config.toml` above `cwd` (if any) onto `base`. */
export function resolveRepoConfig(base: Config, cwd: string, env: NodeJS.ProcessEnv = process.env): Config {
  const file = findRepoConfig(cwd, env);
  if (!file) return base;
  return applyRepoConfig(base, readToml(file), file);
}

/**
 * The homes the repo search stops at: $HOME, os.homedir(), and the OS account's home from the
 * user database. On Windows os.homedir() follows USERPROFILE, so with it moved (a test home) only
 * the user database still names the account's home, and the temp dir sits under it.
 */
export function searchStops(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const homes = new Set([resolve(expandHome("~", env)), resolve(homedir())]);
  try {
    homes.add(resolve(userInfo().homedir));
  } catch {
    // No user database entry (a container's arbitrary uid): the other two stand.
  }
  return homes;
}

/**
 * Finds `<dir>/.coding.sh/config.toml` walking up from cwd, stopping at the repo
 * root or a home (searchStops): a home's .coding.sh/config.toml is a user config.
 */
export function findRepoConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const homes = searchStops(env);
  const userConfig = resolve(paths(env).config);
  let dir = resolve(cwd);
  for (;;) {
    // <home>/.coding.sh/config.toml is a user config, not a repo override.
    if (homes.has(dir)) return undefined;
    const candidate = join(dir, ".coding.sh", "config.toml");
    if (candidate !== userConfig && existsSync(candidate)) return candidate;
    if (existsSync(join(dir, ".git"))) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function readToml(file: string): TomlTable {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read config: ${(err as Error).message}`, file);
  }
  try {
    return parseToml(text, file);
  } catch (err) {
    if (err instanceof TomlError) throw new ConfigError(`invalid TOML: ${err.message}`);
    throw err;
  }
}

// ---------------------------------------------------------------- validation

type Reader = {
  table(key: string): TomlTable | undefined;
  string(t: TomlTable, key: string, path: string): string | undefined;
  int(t: TomlTable, key: string, path: string, min?: number): number | undefined;
  bool(t: TomlTable, key: string, path: string): boolean | undefined;
  strings(t: TomlTable, key: string, path: string): string[] | undefined;
  oneOf<T extends string>(t: TomlTable, key: string, path: string, allowed: readonly T[]): T | undefined;
};

function reader(root: TomlTable, file: string): Reader {
  // The value as TOML-ish JSON: "5" in quotes is a string, 5 a number. No JavaScript type name.
  const bad = (path: string, want: string, got: unknown): never => {
    throw new ConfigError(`${path} must be ${want}, got ${JSON.stringify(got)}`, file);
  };
  const r: Reader = {
    table(key) {
      const v = root[key];
      if (v === undefined) return undefined;
      if (typeof v !== "object" || Array.isArray(v)) bad(key, "a table", v);
      return v as TomlTable;
    },
    string(t, key, path) {
      const v = t[key];
      if (v === undefined) return undefined;
      return typeof v === "string" ? v : bad(path, "a string", v);
    },
    int(t, key, path, min = 0) {
      const v = t[key];
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isInteger(v) || v < min) bad(path, `an integer >= ${min}`, v);
      return v as number;
    },
    bool(t, key, path) {
      const v = t[key];
      if (v === undefined) return undefined;
      return typeof v === "boolean" ? v : bad(path, "true or false", v);
    },
    strings(t, key, path) {
      const v = t[key];
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) bad(path, "an array of strings", v);
      return v as string[];
    },
    oneOf<T extends string>(t: TomlTable, key: string, path: string, allowed: readonly T[]): T | undefined {
      const v = r.string(t, key, path);
      if (v === undefined) return undefined;
      if (!(allowed as readonly string[]).includes(v)) throw new ConfigError(`${path} must be one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}, got ${JSON.stringify(v)}`, file);
      return v as T;
    },
  };
  return r;
}

/** Expands `scheme://~/x` and bare `~/x` against the user's home. */
export function expandStoreUrl(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)(~(?:\/.*)?)$/i.exec(url);
  if (m) return m[1]! + expandHome(m[2]!, env);
  return expandHome(url, env);
}

/** Replaces ${NAME} with env values so tokens can stay out of config files. */
export function interpolateEnv(s: string, env: NodeJS.ProcessEnv, where: string, file?: string): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined) throw new ConfigEnvError(name, where, file);
    return v;
  });
}

function applyUserConfig(base: Config, root: TomlTable, file: string, env: NodeJS.ProcessEnv): Config {
  const r = reader(root, file);
  const out: Config = structuredClone(base);

  const store = r.table("store");
  if (store) {
    const index = r.string(store, "index", "store.index");
    const blobs = r.string(store, "blobs", "store.blobs");
    if (index !== undefined) out.store.index = expandStoreUrl(interpolateEnv(index, env, "store.index", file), env);
    if (blobs !== undefined) out.store.blobs = expandStoreUrl(interpolateEnv(blobs, env, "store.blobs", file), env);
  }

  applyCapture(out, r, "replace", file);
  applySnapshot(out, r, "replace");

  const retention = r.table("retention");
  if (retention) {
    out.retention.keepSpoolDays = r.int(retention, "keepSpoolDays", "retention.keepSpoolDays") ?? out.retention.keepSpoolDays;
    out.retention.toolOutputDays = r.int(retention, "toolOutputDays", "retention.toolOutputDays") ?? out.retention.toolOutputDays;
  }

  const update = r.table("update");
  if (update) out.update.check = r.bool(update, "check", "update.check") ?? out.update.check;

  // `[prices."<model>"]`; `[pricing."<model>"]` is the older spelling. Both may appear; `prices` wins a model in both.
  const pricing = r.table("pricing");
  const prices = r.table("prices");
  if (pricing || prices) out.pricing = { ...(pricing ? parsePricing(pricing, file, "pricing") : {}), ...(prices ? parsePricing(prices, file, "prices") : {}) };

  const sinks = root.sinks;
  if (sinks !== undefined) {
    if (!Array.isArray(sinks) || !sinks.every((s) => typeof s === "object" && s !== null && !Array.isArray(s))) {
      throw new ConfigError("sinks must be an array of tables ([[sinks]])", file);
    }
    out.sinks = (sinks as TomlTable[]).map((s, i) => parseSink(s, i, r, env, file));
    const names = new Set<string>();
    for (const s of out.sinks) {
      const name = s.name ?? s.kind;
      if (names.has(name)) throw new ConfigError(`two sinks are named ${JSON.stringify(name)}; give each [[sinks]] a unique name`, file);
      names.add(name);
    }
  }
  return out;
}

/**
 * `[prices."<model>"]`: `input`, `output`, `cache_read?`, `cache_write?` in USD per 1M tokens; an
 * optional `long_context` table (`above` = prompt tokens, plus its own rates); and an optional table
 * per service tier (`batch`, `flex`, `priority`, `fast`, `ultrafast`) with its rates and its own
 * optional `long_context` (`above` defaults to the model's).
 */
function parsePricing(t: TomlTable, file: string, table: string): Prices {
  const out: Prices = {};
  for (const [model, v] of Object.entries(t)) {
    const where = `${table}.${JSON.stringify(model)}`;
    const p = rateTable(v, where, file);
    const price: Price = parseRates(p, where, file);
    const lc = p.long_context ?? p.longContext;
    if (lc !== undefined) {
      const { above, ...rates } = parseLong(lc, `${where}.long_context`, file);
      if (above === undefined) throw new ConfigError(`${where}.long_context needs above (the prompt tokens past which these rates apply)`, file);
      price.longContext = { above, ...rates };
    }
    for (const tier of PRICE_TIERS) {
      if (p[tier] === undefined) continue;
      const tw = `${where}.${tier}`;
      const tp = rateTable(p[tier], tw, file);
      const rates: TierRates = parseRates(tp, tw, file);
      const tlc = tp.long_context ?? tp.longContext;
      if (tlc !== undefined) {
        const long = parseLong(tlc, `${tw}.long_context`, file);
        if (long.above === undefined && !price.longContext) throw new ConfigError(`${tw}.long_context needs above, or ${where}.long_context must set it`, file);
        rates.longContext = long;
      }
      (price.tiers ??= {})[tier] = rates;
    }
    if (p.geo !== undefined) {
      if (typeof p.geo !== "object" || p.geo === null || Array.isArray(p.geo)) throw new ConfigError(`${where}.geo must be a table of multipliers by inference geography (us = 1.1)`, file);
      const g = p.geo as TomlTable;
      const geo: Record<string, number> = {};
      for (const [k, x] of Object.entries(g)) {
        if (typeof x !== "number" || !Number.isFinite(x) || x <= 0) throw new ConfigError(`${where}.geo.${k} must be a price multiplier > 0 (e.g. us = 1.1), got ${JSON.stringify(x)}`, file);
        geo[k.toLowerCase()] = x;
      }
      price.geo = geo;
    }
    out[model] = price;
  }
  return out;
}

function rateTable(v: unknown, where: string, file: string): TomlTable {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ConfigError(`${where} must be a table with input and output prices`, file);
  return v as TomlTable;
}

function parseRates(p: TomlTable, where: string, file: string): Rates {
  const num = (key: string, alt: string): number | undefined => {
    const x = p[key] ?? p[alt];
    if (x === undefined) return undefined;
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new ConfigError(`${where}.${key} must be a number >= 0 (USD per 1M tokens), got ${JSON.stringify(x)}`, file);
    return x;
  };
  const input = num("input", "input");
  const output = num("output", "output");
  if (input === undefined || output === undefined) throw new ConfigError(`${where} needs both input and output (USD per 1M tokens)`, file);
  const cacheRead = num("cache_read", "cacheRead");
  const cacheWrite = num("cache_write", "cacheWrite");
  const cacheWrite1h = num("cache_write_1h", "cacheWrite1h");
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
  };
}

function parseLong(v: unknown, where: string, file: string): Rates & { above?: number } {
  const p = rateTable(v, where, file);
  const above = p.above;
  if (above !== undefined && (typeof above !== "number" || !Number.isFinite(above) || above <= 0))
    throw new ConfigError(`${where}.above must be a number of prompt tokens > 0, got ${JSON.stringify(above)}`, file);
  return { ...parseRates(p, where, file), ...(above !== undefined ? { above } : {}) };
}

function parseSink(s: TomlTable, i: number, r: Reader, env: NodeJS.ProcessEnv, file: string): SinkConfig {
  const p = `sinks[${i}]`;
  const kind = r.string(s, "kind", `${p}.kind`);
  const endpoint = r.string(s, "endpoint", `${p}.endpoint`);
  if (!kind) throw new ConfigError(`${p}.kind is required (e.g. "otlp" or "http")`, file);
  if (!endpoint) throw new ConfigError(`${p}.endpoint is required`, file);
  const sink: SinkConfig = {
    kind,
    endpoint: interpolateEnv(endpoint, env, `${p}.endpoint`, file),
    // Remote sinks default to metadata-only: content leaves the machine only when asked for.
    mode: r.oneOf(s, "mode", `${p}.mode`, ["full", "metadata"] as const) ?? "metadata",
  };
  const name = r.string(s, "name", `${p}.name`);
  if (name !== undefined) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new ConfigError(`${p}.name may only contain letters, digits, ".", "_" and "-"`, file);
    sink.name = name;
  }
  const batchSize = r.int(s, "batchSize", `${p}.batchSize`, 1);
  if (batchSize !== undefined) sink.batchSize = batchSize;
  const since = r.string(s, "since", `${p}.since`);
  if (since !== undefined) {
    const at = /^\d{4}-\d{2}-\d{2}/.test(since) ? Date.parse(since) : NaN;
    if (!Number.isFinite(at)) throw new ConfigError(`${p}.since must be a time such as "2026-11-21T09:30:00Z", got ${JSON.stringify(since)}`, file);
    sink.since = at;
  }
  const headers = s.headers;
  if (headers !== undefined) {
    if (typeof headers !== "object" || Array.isArray(headers)) throw new ConfigError(`${p}.headers must be a table`, file);
    sink.headers = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v !== "string") throw new ConfigError(`${p}.headers.${k} must be a string`, file);
      sink.headers[k] = interpolateEnv(v, env, `${p}.headers.${k}`, file);
    }
  }
  return sink;
}

function applyCapture(out: Config, r: Reader, how: "replace" | "union", file: string): void {
  const capture = r.table("capture");
  if (!capture) return;
  const mode = r.oneOf(capture, "mode", "capture.mode", ["full", "metadata"] as const);
  const redact = r.strings(capture, "redact", "capture.redact");
  const patterns = r.strings(capture, "redactPatterns", "capture.redactPatterns");
  const exclude = r.strings(capture, "exclude", "capture.exclude");
  const maxInline = r.int(capture, "maxInlineBytes", "capture.maxInlineBytes", 256);
  for (const name of redact ?? []) {
    if (!(REDACTORS as readonly string[]).includes(name)) {
      throw new ConfigError(`capture.redact: unknown redactor ${JSON.stringify(name)} (expected ${REDACTORS.map((r) => JSON.stringify(r)).join(", ")})`, file);
    }
  }
  for (const [i, src] of (how === "replace" ? (patterns ?? []) : []).entries()) {
    try {
      new RegExp(src);
    } catch (err) {
      throw new ConfigError(`capture.redactPatterns[${i}] is not a valid regular expression: ${(err as Error).message}`, file);
    }
  }
  const union = (a: string[], b: string[] | undefined) => (b ? [...new Set([...a, ...b])] : a);
  if (how === "replace") {
    if (mode) out.capture.mode = mode;
    if (redact) out.capture.redact = redact.filter((x) => x !== "none");
    if (patterns) out.capture.redactPatterns = patterns;
    if (exclude) out.capture.exclude = exclude;
    if (maxInline !== undefined) out.capture.maxInlineBytes = maxInline;
  } else {
    // Repo overrides may only tighten privacy.
    if (mode === "metadata") out.capture.mode = "metadata";
    out.capture.redact = union(out.capture.redact, redact?.filter((x) => x !== "none"));
    // A repo's patterns are literal text: a regular expression from a cloned repo could take
    // forever to run on every event. Regular expressions come from the user's own config. An
    // empty one would match everywhere, so it is dropped.
    out.capture.redactPatterns = union(out.capture.redactPatterns, patterns?.filter((p) => p !== "").map(literalPattern));
    out.capture.exclude = union(out.capture.exclude, exclude);
    if (maxInline !== undefined) out.capture.maxInlineBytes = Math.min(out.capture.maxInlineBytes, maxInline);
  }
}

/** A regular expression that matches `s` as plain text. */
function literalPattern(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

function applySnapshot(out: Config, r: Reader, how: "replace" | "tighten"): void {
  const snapshot = r.table("snapshot");
  if (!snapshot) return;
  const enabled = r.bool(snapshot, "enabled", "snapshot.enabled");
  const maxFiles = r.int(snapshot, "maxFiles", "snapshot.maxFiles", 1);
  const timeoutMs = r.int(snapshot, "timeoutMs", "snapshot.timeoutMs", 1);
  if (how === "replace") {
    if (enabled !== undefined) out.snapshot.enabled = enabled;
    if (maxFiles !== undefined) out.snapshot.maxFiles = maxFiles;
    if (timeoutMs !== undefined) out.snapshot.timeoutMs = timeoutMs;
  } else {
    // A snapshot keeps the working tree's files as they are, not redacted, so a repo may turn
    // snapshots off or lower their limits, never turn them on or raise them.
    if (enabled === false) out.snapshot.enabled = false;
    if (maxFiles !== undefined) out.snapshot.maxFiles = Math.min(out.snapshot.maxFiles, maxFiles);
    if (timeoutMs !== undefined) out.snapshot.timeoutMs = Math.min(out.snapshot.timeoutMs, timeoutMs);
  }
}

function applyRepoConfig(base: Config, root: TomlTable, file: string): Config {
  const r = reader(root, file);
  const out: Config = structuredClone(base);
  applyCapture(out, r, "union", file);
  applySnapshot(out, r, "tighten");
  return out;
}

// ---------------------------------------------------------------- exclude globs

const isWin = process.platform === "win32";

/** Windows paths with `/` only, so `C:/work/**` and `~\x` globs match native `C:\work\…` paths. */
const slashed = (p: string): string => (isWin ? p.replaceAll("\\", "/") : p);

// Glob tokens other than a character code.
/** `**`: any characters. */
const ANY_RUN = -1;
/** `*`: any characters but `/`. */
const SEGMENT_RUN = -2;
/** `?`: one character but `/`. */
const ONE = -3;
const SLASH = 0x2f;

/** A path glob (`*`, `**`, `?`, leading `~`) as tokens. A `**` also takes the `/` after it. */
function globTokens(glob: string, env: NodeJS.ProcessEnv = process.env): number[] {
  let g = expandHome(glob, env);
  // Windows: give a rooted glob (`/work/**`) the drive resolve() gives paths.
  if (isWin && isAbsolute(g)) g = resolve(g);
  g = slashed(g).replace(/(?<!\/)\/+$/, "");
  const out: number[] = [];
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        out.push(ANY_RUN);
        i++;
        if (g[i + 1] === "/") i++;
      } else out.push(SEGMENT_RUN);
    } else if (c === "?") out.push(ONE);
    else out.push(fold(g.charCodeAt(i)));
  }
  return out;
}

/** NTFS paths are case-insensitive: Windows compares characters as a case-insensitive RegExp does. */
function fold(c: number): number {
  if (!isWin) return c;
  if (c < 128) return c >= 0x61 && c <= 0x7a ? c - 32 : c;
  const u = String.fromCharCode(c).toUpperCase();
  return u.length === 1 && u.charCodeAt(0) >= 128 ? u.charCodeAt(0) : c;
}

/**
 * True when the glob's tokens match all of `text`. A repo's config can set exclude globs, so this
 * walks a table of the text positions each token can reach rather than running a regular
 * expression, which can take hours on a glob with many stars. The time is at most the glob's
 * length times the text's.
 */
function globMatches(tokens: readonly number[], text: string): boolean {
  const n = text.length;
  // live[j] is 1 when the tokens so far match text[0, j); lo and hi bound the positions set.
  let live = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  live[0] = 1;
  let lo = 0;
  let hi = 0;
  for (const t of tokens) {
    next.fill(0, lo);
    let nlo = -1;
    let nhi = -1;
    if (t === ANY_RUN || t === SEGMENT_RUN) {
      for (let j = lo; j <= n; j++) {
        if (live[j] === 1 || (j > lo && next[j - 1] === 1 && (t === ANY_RUN || text.charCodeAt(j - 1) !== SLASH))) {
          next[j] = 1;
          if (nlo < 0) nlo = j;
          nhi = j;
        } else if (j > hi) break;
      }
    } else {
      for (let j = lo; j <= hi && j < n; j++) {
        if (live[j] !== 1) continue;
        const c = text.charCodeAt(j);
        if (t === ONE ? c !== SLASH : fold(c) === t) {
          next[j + 1] = 1;
          if (nlo < 0) nlo = j + 1;
          nhi = j + 1;
        }
      }
    }
    if (nlo < 0) return false;
    [live, next] = [next, live];
    lo = nlo;
    hi = nhi;
  }
  return live[n] === 1;
}

/** True when `path` or any of its ancestors matches one of the exclude globs. */
export function isExcluded(path: string, globs: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (!globs.length || !path) return false;
  const tokens = globs.map((g) => globTokens(g, env));
  let p = resolve(path);
  for (;;) {
    const s = slashed(p);
    if (tokens.some((t) => globMatches(t, s))) return true;
    const parent = dirname(p);
    if (parent === p) return false;
    p = parent;
  }
}

// ---------------------------------------------------------------- default file

/** TOML text for a fresh config.toml. Store URLs are left commented so CODING_SH_HOME keeps working. */
export function defaultConfigToml(env: NodeJS.ProcessEnv = process.env): string {
  const d = defaultConfig(env);
  const body = stringifyToml({ capture: d.capture, snapshot: d.snapshot, retention: d.retention });
  return [
    "# coding.sh config. Docs: https://coding.sh/docs/config",
    "# Per-repo overrides live in <repo>/.coding.sh/config.toml (capture/snapshot only).",
    "",
    "# [store]",
    '# index = "sqlite://~/.coding.sh/index.db"',
    '# blobs = "file://~/.coding.sh/blobs"',
    "",
    body.trimEnd(),
    "",
    "# Remote mirrors. mode defaults to \"metadata\" (no prompts, code or tool output).",
    "# [[sinks]]",
    '# kind = "otlp"',
    '# endpoint = "http://localhost:4318"',
    '# mode = "metadata"',
    '# headers = { Authorization = "Bearer ${OTEL_TOKEN}" }',
    "",
  ].join("\n");
}

/** Writes the default config if none exists (or `force`). Returns the path and whether it wrote. */
export function writeDefaultConfig(env: NodeJS.ProcessEnv = process.env, opts: { force?: boolean } = {}): { path: string; written: boolean } {
  const file = paths(env).config;
  if (existsSync(file) && !opts.force) return { path: file, written: false };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, defaultConfigToml(env), { mode: 0o600 });
  return { path: file, written: true };
}
