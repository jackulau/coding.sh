// Shared JSON POST for remote sinks: bounded by a timeout, never throws, and
// maps HTTP status to a SinkAck that ingest uses to back off or keep going.
import { maskStoreUrl } from "../core/store-url.ts";
import type { SinkAck } from "../core/types.ts";

export const DEFAULT_TIMEOUT_MS = 10_000;
/** Backoff when the server is unreachable or doesn't say when to retry. */
export const DEFAULT_RETRY_MS = 30_000;

/** Retry-After as delta-seconds or an HTTP date → ms from now (bounded to 1h). */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const s = value.trim();
  let ms: number | undefined;
  if (/^\d+$/.test(s)) ms = Number(s) * 1000;
  else {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) ms = Math.max(0, t - now);
  }
  return ms === undefined ? undefined : Math.min(ms, 3_600_000);
}

export async function postJson(
  url: string,
  body: unknown,
  opts: { headers?: Record<string, string>; timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<SinkAck> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "coding.sh", ...opts.headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    const e = err as Error;
    const reason = e.name === "TimeoutError" ? `timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms` : (e.cause as Error | undefined)?.message ?? e.message;
    return { ok: false, error: `POST ${redactUrl(url)} failed: ${redactUrlsIn(reason, url)}`, retryAfterMs: DEFAULT_RETRY_MS };
  }
  // Drain the body so the connection can be reused; keep a little for errors.
  const text = await res.text().catch(() => "");
  if (res.ok) return { ok: true };
  const error = `POST ${redactUrl(url)} → ${res.status} ${res.statusText}${text ? `: ${bodyExcerpt(text, url, 300)}` : ""}`;
  if (res.status === 429 || res.status === 408 || res.status >= 500) {
    return { ok: false, error, retryAfterMs: parseRetryAfter(res.headers.get("retry-after")) ?? DEFAULT_RETRY_MS };
  }
  // Other 4xx: the request itself is wrong (auth, payload). Retrying won't help until config changes.
  return { ok: false, error };
}

/** What redactUrl puts in place of a path segment that holds a secret, as store URLs show a password. */
const MASK = "***";
/** A path segment shaped like a key: 24 or more base64url or hex characters, with letters and digits. */
const KEY_SEGMENT = /^(?=[^\d]*\d)(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9_-]{24,}={0,2}$/;
/** Slack incoming webhooks and workflow triggers: everything after /services/ (or /triggers/) is the secret. */
const SLACK_HOOK_HOSTS = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);
const isDiscordHost = (host: string): boolean => /(?:^|\.)discord(?:app)?\.com$/.test(host);

/**
 * `path` with its secret segments as ***. On a Slack hook host every segment after the first;
 * on Discord the token in /api/webhooks/<id>/<token> (the id stays: it lets no one post, and it
 * tells two webhooks apart); anywhere, a segment shaped like a key. Each segment it hides goes on
 * `hidden`.
 */
function maskPath(path: string, host: string, hidden?: string[]): string {
  const segs = path.split("/");
  if (SLACK_HOOK_HOSTS.has(host) && segs.slice(2).some(Boolean)) {
    // The whole rest first: a server that echoes the path then shows none of it.
    hidden?.push(segs.slice(2).join("/"), ...segs.slice(2).filter(Boolean));
    return `${segs[0]}/${segs[1]}/${MASK}`;
  }
  if (isDiscordHost(host)) {
    const w = segs.indexOf("webhooks");
    if (w > 0 && segs[w + 2]) {
      hidden?.push(segs[w + 2]!);
      segs[w + 2] = MASK;
    }
  }
  for (let i = 0; i < segs.length; i++) {
    if (!KEY_SEGMENT.test(segs[i]!)) continue;
    hidden?.push(segs[i]!);
    segs[i] = MASK;
  }
  return segs.join("/");
}

/** redactUrl for a string `new URL` refuses: the same cuts made on the text. */
function redactRaw(s: string, hidden?: string[]): string {
  const cut = s.replace(/[?#][\s\S]*$/, "");
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)([\s\S]*)$/i.exec(cut);
  if (!m) return maskPath(cut, "", hidden);
  const host = m[2]!.slice(m[2]!.lastIndexOf("@") + 1);
  return `${m[1]}${host}${maskPath(m[3]!, host.replace(/:\d*$/, "").toLowerCase(), hidden)}`;
}

function redact(url: string, hidden?: string[]): string {
  // A password with / ? # or @ in it ends the authority early (postgres://u:pa/ss@h): maskStoreUrl
  // finds where it really ends and puts *** in its place, so neither branch below shows any of it.
  const s = maskStoreUrl(url);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return redactRaw(s, hidden);
  }
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  // An opaque path (mailto:, or C:\ read as a scheme) has no segments to mask.
  if (u.pathname.startsWith("/")) u.pathname = maskPath(u.pathname, u.hostname, hidden);
  return u.href;
}

/**
 * A URL as errors and logs print it: scheme, host, port and path, without the user name,
 * password, query string or fragment, and with *** in place of a path segment that holds a
 * secret (a Slack or Discord webhook token, or a segment shaped like a key). A string that is
 * not a URL gets the same cuts made on its text. Never throws.
 */
export function redactUrl(url: string): string {
  return redact(url);
}

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/**
 * `text` (a fetch error, a response body) with each URL in it as redactUrl prints it, and, when
 * `url` is given, each path segment redactUrl hides from it as ***: fetch puts the whole URL
 * in some errors, and a server may echo the path it was sent.
 */
export function redactUrlsIn(text: string, url?: string): string {
  let out = text.replace(URL_IN_TEXT, (m) => redact(m));
  if (url === undefined) return out;
  const hidden: string[] = [];
  redact(url, hidden);
  // Longest first, so a whole hidden path goes before its parts. A short segment would also
  // match ordinary words in the text.
  for (const s of hidden.sort((x, y) => y.length - x.length)) if (s.length >= 8) out = out.replaceAll(s, MASK);
  return out;
}

/** The start of a response body for an error: at most `max` characters, masked by redactUrlsIn before the cut. */
export function bodyExcerpt(text: string, url: string, max: number): string {
  return redactUrlsIn(text.slice(0, max + 2048), url).slice(0, max);
}
