/**
 * A store URL as `status` and `doctor` print it: the password (postgres://user:secret@host/db)
 * becomes `***`, and so do query values whose name holds a secret (?password=, ?sessionToken=,
 * ?sig=…). A path or a value that is not a URL is returned as it is.
 */

// store-postgres (src/pool.ts) and store-clickhouse (src/client.ts) keep copies of everything from
// here to hideParams: they run on any coding.sh release. Change the three together.

// A query name that is one of these words or ends in one: password, passwd, secret, token and
// signature right after any letter (sslpassword, sessionToken, X-Amz-Signature); pass, pwd, key,
// sig and auth after `_`, `-`, `.` or a camelCase letter (api_key, privateKey, auth).
const SECRET_PARAM = /(?:passw(?:or)?d|secret|token|signature|(?:api|access|private|secret)key)$|(?:^|[_.-])(?:pass|pwd|key|sig|auth)$/i;
const SECRET_PARAM_CAMEL = /[a-z0-9](?:Pass|Pwd|Key|Sig|Auth)$/;
// libpq parameters that hold a file path (sslkey, passfile…) or auth method names (require_auth).
const SHOWN_PARAMS = new Set(["sslkey", "sslcert", "sslrootcert", "sslcrl", "sslcrldir", "sslkeylogfile", "passfile", "require_auth"]);

function secretParam(name: string): boolean {
  return !SHOWN_PARAMS.has(name.toLowerCase()) && (SECRET_PARAM.test(name) || SECRET_PARAM_CAMEL.test(name));
}

function parse(s: string): URL | undefined {
  try {
    return new URL(s);
  } catch {
    return undefined;
  }
}

/** The last `@` after `start` and before the first query value (the first `=` after a `?` or `#`), or -1. */
function lastAt(value: string, start: number): number {
  const query = value.slice(start).search(/[?#]/);
  const eq = query < 0 ? -1 : value.indexOf("=", start + query);
  const at = value.lastIndexOf("@", eq < 0 ? value.length : eq);
  return at < start ? -1 : at;
}

/**
 * Where the password of scheme://user:password@host ends (the `@` before the host), or -1.
 * A `/`, `?` or `#` written as is in the password ends the authority, so the parser throws
 * (postgres://u:pa/ss@h), reads a port (postgres://u:12/ss@h) or, after an `@` in the password,
 * reads the rest as host and path (postgres://u:p@ss/word@h). Then the last `@` ends it, unless
 * a query value holds it (?application_name=me@x).
 */
function passwordEnd(value: string): number {
  const start = value.indexOf("://") + 3;
  const url = parse(value);
  const auth = value.slice(start).search(/[/?#]/);
  const authEnd = auth < 0 ? value.length : start + auth;
  if (url && (url.username || url.password)) {
    // A URL with a password names a server, whose path (a database name) holds no `@`. A path
    // that holds one (sqlite:///home/me@corp/index.db) comes with no user info.
    return url.password ? lastAt(value, start) : -1;
  }
  const at = value.lastIndexOf("@");
  if (at < start) return -1;
  if (!url) return at;
  // Parsed with no user info: after an authority that ends in a port or a bare `:` (u:12, u:), an
  // `@` ends a password. A path's `@` (sqlite:///home/me@corp/index.db) has no such authority before it.
  return /:\d*$/.test(value.slice(start, authEnd)) ? lastAt(value, start) : -1;
}

function hidePassword(value: string): string {
  const at = passwordEnd(value);
  if (at < 0) return value;
  const start = value.indexOf("://") + 3;
  const user = /^[^/?#@:]*(?=:)/.exec(value.slice(start, at));
  return `${value.slice(0, start)}${user ? `${user[0]}:` : ""}***${value.slice(at)}`;
}

function paramName(raw: string): string {
  try {
    return decodeURIComponent(raw.replaceAll("+", " "));
  } catch {
    return raw;
  }
}

/** `value` with the value of each secret query parameter written as `***`; the rest stays as written. */
function hideParams(value: string): string {
  const q = value.indexOf("?");
  if (q < 0) return value;
  const hash = value.indexOf("#", q);
  const end = hash < 0 ? value.length : hash;
  const query = value.slice(q, end).replace(/([?&])([^=&]*)=[^&]*/g, (all: string, sep: string, name: string) => (secretParam(paramName(name)) ? `${sep}${name}=***` : all));
  return `${value.slice(0, q)}${query}${value.slice(end)}`;
}

export function maskStoreUrl(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return hideParams(hidePassword(value));
}

/** `text` (an error message) with the password of every URL in it masked. */
export function maskUrlsIn(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (u) => maskStoreUrl(u));
}
