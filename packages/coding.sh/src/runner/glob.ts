// Tiny glob matcher for overlay/hidden-test selection. Supports "**" (any
// depth, including zero dirs), "*" and "?" within a segment, and "{a,b}".
// Paths are POSIX-style and relative. A pattern without glob characters also
// matches everything under it when it names a directory ("dir" ≡ "dir/**").
//
// matchGlob runs a Thompson NFA so multi-star and multi-brace patterns take
// O(|pattern| * |path|) time instead of backtracking exponentially.
// globToRegExp compiles from the same parser and never throws on any input.

const MAX_CACHE = 1000;
const MAX_CACHE_KEY_LEN = 4096;
const MAX_BRACE_DEPTH = 32;

const SLASH = 0x2f;

const MATCH = 0;
const LIT = 1;
const NOT_SLASH = 2;
const ANY = 3;
const SPLIT = 4;

type GlobNode =
  | { kind: "lit"; code: number }
  | { kind: "anyChar" }
  | { kind: "segStar" }
  | { kind: "anyStar" }
  | { kind: "anyDirs" }
  | { kind: "alt"; branches: GlobNode[][] };

interface Braces {
  close: Map<number, number>;
  commas: Map<number, number[]>;
}

interface Nfa {
  start: number;
  kind: Uint8Array;
  arg: Int32Array;
  out1: Int32Array;
  out2: Int32Array;
  stamp: Int32Array;
  bufA: Int32Array;
  bufB: Int32Array;
  stack: Int32Array;
  gen: number;
}

const reCache = new Map<string, RegExp>();
const nfaCache = new Map<string, Nfa>();

function cacheGet<V>(map: Map<string, V>, key: string): V | undefined {
  const hit = map.get(key);
  if (hit !== undefined) {
    map.delete(key);
    map.set(key, hit);
  }
  return hit;
}

function cacheSet<V>(map: Map<string, V>, key: string, value: V): void {
  if (key.length > MAX_CACHE_KEY_LEN) return;
  if (map.size >= MAX_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Single-pass balanced `{...}` matcher; nesting past MAX_BRACE_DEPTH stays literal. */
function matchBraces(pattern: string): Braces {
  const close = new Map<number, number>();
  const commas = new Map<number, number[]>();
  const stack: { open: number; commas: number[] }[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "{") {
      stack.push({ open: i, commas: [] });
    } else if (c === ",") {
      if (stack.length > 0) stack[stack.length - 1]!.commas.push(i);
    } else if (c === "}") {
      const top = stack.pop();
      if (top && stack.length < MAX_BRACE_DEPTH) {
        close.set(top.open, i);
        commas.set(top.open, top.commas);
      }
    }
  }
  return { close, commas };
}

/** Push a node, collapsing adjacent redundant wildcards without changing the matched language. */
function pushNode(nodes: GlobNode[], node: GlobNode): void {
  const prev = nodes[nodes.length - 1];
  if (prev) {
    if (prev.kind === "anyStar" && (node.kind === "anyStar" || node.kind === "segStar" || node.kind === "anyDirs")) return;
    if (node.kind === "anyStar" && (prev.kind === "segStar" || prev.kind === "anyDirs")) {
      nodes[nodes.length - 1] = node;
      return;
    }
    if (prev.kind === "segStar" && node.kind === "segStar") return;
    if (prev.kind === "anyDirs" && node.kind === "anyDirs") return;
    if (prev.kind === "anyDirs" && node.kind === "segStar") {
      nodes[nodes.length - 1] = { kind: "anyStar" };
      return;
    }
  }
  nodes.push(node);
}

function parseRange(pattern: string, start: number, end: number, braces: Braces): GlobNode[] {
  const nodes: GlobNode[] = [];
  for (let i = start; i < end; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (i + 1 < end && pattern[i + 1] === "*") {
        if (i + 2 < end && pattern[i + 2] === "/") {
          pushNode(nodes, { kind: "anyDirs" });
          i += 2;
        } else {
          pushNode(nodes, { kind: "anyStar" });
          i += 1;
        }
      } else {
        pushNode(nodes, { kind: "segStar" });
      }
    } else if (c === "?") {
      pushNode(nodes, { kind: "anyChar" });
    } else if (c === "{" && braces.close.has(i)) {
      const close = braces.close.get(i)!;
      const commas = braces.commas.get(i)!;
      const branches: GlobNode[][] = [];
      let segStart = i + 1;
      for (const comma of commas) {
        branches.push(parseRange(pattern, segStart, comma, braces));
        segStart = comma + 1;
      }
      branches.push(parseRange(pattern, segStart, close, braces));
      pushNode(nodes, { kind: "alt", branches });
      i = close;
    } else {
      pushNode(nodes, { kind: "lit", code: pattern.charCodeAt(i) });
    }
  }
  return nodes;
}

function parseGlob(pattern: string): GlobNode[] {
  return parseRange(pattern, 0, pattern.length, matchBraces(pattern));
}

function escapeCode(code: number): string {
  const ch = String.fromCharCode(code);
  return /[.+^$()|[\]\\{}/]/.test(ch) ? `\\${ch}` : ch;
}

function nodesToRegExp(nodes: readonly GlobNode[]): string {
  let re = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "lit":
        re += escapeCode(node.code);
        break;
      case "anyChar":
        re += "[^/]";
        break;
      case "segStar":
        re += "[^/]*";
        break;
      case "anyStar":
        re += ".*";
        break;
      case "anyDirs":
        re += "(?:.*/)?";
        break;
      case "alt":
        re += node.branches.length === 1
          ? nodesToRegExp(node.branches[0]!)
          : `(?:${node.branches.map(nodesToRegExp).join("|")})`;
        break;
    }
  }
  return re;
}

interface NfaBuilder {
  kind: number[];
  arg: number[];
  out1: number[];
  out2: number[];
  add(kind: number, arg: number, out1: number, out2: number): number;
}

function emitNodes(nodes: readonly GlobNode[], next: number, b: NfaBuilder): number {
  let cur = next;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    switch (node.kind) {
      case "lit":
        cur = b.add(LIT, node.code, cur, -1);
        break;
      case "anyChar":
        cur = b.add(NOT_SLASH, 0, cur, -1);
        break;
      case "segStar": {
        const split = b.add(SPLIT, 0, -1, cur);
        const step = b.add(NOT_SLASH, 0, split, -1);
        b.out1[split] = step;
        cur = split;
        break;
      }
      case "anyStar": {
        const split = b.add(SPLIT, 0, -1, cur);
        const step = b.add(ANY, 0, split, -1);
        b.out1[split] = step;
        cur = split;
        break;
      }
      case "anyDirs": {
        const slash = b.add(LIT, SLASH, cur, -1);
        const loop = b.add(SPLIT, 0, -1, slash);
        const any = b.add(ANY, 0, loop, -1);
        b.out1[loop] = any;
        cur = b.add(SPLIT, 0, loop, cur);
        break;
      }
      case "alt": {
        const starts = node.branches.map((br) => emitNodes(br, cur, b));
        let entry = starts[starts.length - 1]!;
        for (let j = starts.length - 2; j >= 0; j--) {
          entry = b.add(SPLIT, 0, starts[j]!, entry);
        }
        cur = entry;
        break;
      }
    }
  }
  return cur;
}

function compileNfa(pattern: string): Nfa {
  const hit = cacheGet(nfaCache, pattern);
  if (hit) return hit;
  const kind: number[] = [];
  const arg: number[] = [];
  const out1: number[] = [];
  const out2: number[] = [];
  const b: NfaBuilder = {
    kind,
    arg,
    out1,
    out2,
    add(k, a, o1, o2) {
      const id = kind.length;
      kind.push(k);
      arg.push(a);
      out1.push(o1);
      out2.push(o2);
      return id;
    },
  };
  const accept = b.add(MATCH, 0, -1, -1);
  const start = emitNodes(parseGlob(pattern), accept, b);
  const size = kind.length;
  const nfa: Nfa = {
    start,
    kind: Uint8Array.from(kind),
    arg: Int32Array.from(arg),
    out1: Int32Array.from(out1),
    out2: Int32Array.from(out2),
    stamp: new Int32Array(size),
    bufA: new Int32Array(size),
    bufB: new Int32Array(size),
    stack: new Int32Array(size),
    gen: 0,
  };
  cacheSet(nfaCache, pattern, nfa);
  return nfa;
}

function runNfa(nfa: Nfa, text: string): boolean {
  const { kind, arg, out1, out2, stamp, stack } = nfa;
  let cur = nfa.bufA;
  let nxt = nfa.bufB;
  let gen = nfa.gen;

  const nextGen = (): number => {
    if (gen >= 0x7fff_0000) {
      stamp.fill(0);
      gen = 0;
    }
    return ++gen;
  };

  const addEpsilon = (root: number, list: Int32Array, len: number, g: number): number => {
    if (stamp[root] === g) return len;
    stamp[root] = g;
    let top = 0;
    stack[top++] = root;
    while (top > 0) {
      let s = stack[--top]!;
      for (;;) {
        if (kind[s] === SPLIT) {
          const b = out2[s]!;
          if (b >= 0 && stamp[b] !== g) {
            stamp[b] = g;
            stack[top++] = b;
          }
          const a = out1[s]!;
          if (a >= 0 && stamp[a] !== g) {
            stamp[a] = g;
            s = a;
            continue;
          }
        } else {
          list[len++] = s;
        }
        break;
      }
    }
    return len;
  };

  let curLen = addEpsilon(nfa.start, cur, 0, nextGen());
  const n = text.length;
  for (let i = 0; i < n && curLen > 0; i++) {
    const c = text.charCodeAt(i);
    const g = nextGen();
    let nxtLen = 0;
    for (let k = 0; k < curLen; k++) {
      const s = cur[k]!;
      const sk = kind[s]!;
      if (sk === LIT ? c === arg[s] : sk === NOT_SLASH ? c !== SLASH : sk === ANY) {
        nxtLen = addEpsilon(out1[s]!, nxt, nxtLen, g);
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
    curLen = nxtLen;
  }
  nfa.gen = gen;
  for (let k = 0; k < curLen; k++) {
    if (kind[cur[k]!] === MATCH) return true;
  }
  return false;
}

function normalizePattern(pattern: string): string {
  return pattern.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

export function hasGlob(p: string): boolean {
  return /[*?{]/.test(p);
}

export function globToRegExp(pattern: string): RegExp {
  const hit = cacheGet(reCache, pattern);
  if (hit) return hit;
  const out = new RegExp(`^${nodesToRegExp(parseGlob(pattern))}$`, "s");
  cacheSet(reCache, pattern, out);
  return out;
}

export function matchGlob(path: string, pattern: string): boolean {
  const p = normalizePattern(pattern);
  if (!hasGlob(p)) return path === p || path.startsWith(`${p}/`);
  return runNfa(compileNfa(p), path);
}

export function matchAny(path: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchGlob(path, p));
}

/** Leading directory of a pattern that contains no glob characters ("" for none). */
export function staticPrefix(pattern: string): string {
  const segs = normalizePattern(pattern).split("/");
  const out: string[] = [];
  for (const s of segs) {
    if (hasGlob(s)) break;
    out.push(s);
  }
  return out.join("/");
}
