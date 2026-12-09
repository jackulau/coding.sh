/**
 * A store URL as `status` and `doctor` print it: the password (postgres://user:secret@host/db)
 * becomes `***`, and so do query values that name one (?password=, ?access_key=…). A path
 * or a value that is not a URL is returned as it is.
 */
const SECRET_PARAM = /^(?:password|passwd|pass|pwd|secret|token|access[_-]?key|secret[_-]?access[_-]?key|api[_-]?key|sslpassword)$/i;

// store-postgres (src/pool.ts) and store-clickhouse (src/client.ts) keep copies of parse,
// passwordEnd and hidePassword: they run on any coding.sh release. Change the three together.
function parse(s: string): URL | undefined {
  try {
    return new URL(s);
  } catch {
    return undefined;
  }
}

/**
 * Where the password of scheme://user:password@host ends (the `@` before the host), or -1.
 * A `/`, `?` or `#` written as is in the password ends the authority, so the parser throws
 * (postgres://u:pa/ss@h) or reads a port (postgres://u:12/ss@h); then the last `@` ends it.
 */
function passwordEnd(value: string): number {
  const start = value.indexOf("://") + 3;
  const url = parse(value);
  const auth = value.slice(start).search(/[/?#]/);
  const authEnd = auth < 0 ? value.length : start + auth;
  if (url && (url.username || url.password)) return url.password ? value.lastIndexOf("@", authEnd) : -1;
  const at = value.lastIndexOf("@");
  if (at < start) return -1;
  if (!url) return at;
  // Parsed with no user info: after an authority that ends in a port or a bare `:` (u:12, u:), an `@`
  // ends a password unless a query value holds it (?application_name=me@x). A path's `@`
  // (sqlite:///home/me@corp/index.db) has no such authority before it.
  return /:\d*$/.test(value.slice(start, authEnd)) && !value.slice(start, at).includes("=") ? at : -1;
}

function hidePassword(value: string): string {
  const at = passwordEnd(value);
  if (at < 0) return value;
  const start = value.indexOf("://") + 3;
  const user = /^[^/?#@:]*(?=:)/.exec(value.slice(start, at));
  return `${value.slice(0, start)}${user ? `${user[0]}:` : ""}***${value.slice(at)}`;
}

export function maskStoreUrl(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  const shown = hidePassword(value);
  const url = parse(shown);
  if (!url) return shown;
  let changed = false;
  for (const key of [...url.searchParams.keys()]) {
    if (SECRET_PARAM.test(key)) {
      url.searchParams.set(key, "***");
      changed = true;
    }
  }
  return changed ? url.toString().replaceAll("%2A%2A%2A", "***") : shown;
}

/** `text` (an error message) with the password of every URL in it masked. */
export function maskUrlsIn(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (u) => maskStoreUrl(u));
}
