// Perf budget gate for the built site. Reads dist only, needs no browser, and
// exits 1 when a page goes over budget, so the Site workflow stops before deploy.
//
//   node scripts/perf-budget.mjs               static checks on dist
//   node scripts/perf-budget.mjs --dist <dir>  check another build
//
// Budgets sit about 10% above the numbers in docs/perf.md, so ordinary copy
// edits pass. If a change really needs more, raise the number here in the same
// commit and say why in the message. Load times (Lighthouse) are budgeted in
// scripts/perf/budgets.json and checked by .github/workflows/site-perf.yml.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, extname, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";
import { LOCALES, DEFAULT_LOCALE } from "../src/i18n/locales.mjs";

const KB = 1024;
const BUDGET = {
  // Brotli q11, per page. The CLI and API references are generated and grow
  // with the tool, so they get their own room. So do the pages the API
  // reference continues on (/docs/api/read is 26.3KB with the 0.1.6 routes) and
  // troubleshooting, which gains an entry per failure a new feature can show
  // (27.8KB with the 0.1.6 entries). Raised from 26KB for those three.
  // Troubleshooting is 30.5KB after the docs rebuild of 2026-11-11, so 33KB.
  // It is 33.0KB with the 2026-11-21 entries for a stale index and an unset ${NAME} in a store URL, so 36KB.
  // It is 36.1KB with the 2026-12-08 exp ab --label entries, so 40KB.
  // /docs/api/read is 30.3KB with the weight edit and checkpoint fields, so 33KB.
  // It is 33.0KB with stats.waiting and stats.endInferred and the star count in the header, so 36KB.
  // It is 37.2KB with stats.waits, so 40KB.
  // It is 40.6KB with stats.verification and stats.contextHygiene, so 45KB.
  // The front page names its translations (hreflang links, og:locale alternates and the
  // language switcher in its footer): 0.3KB, so / went from 24.5 to 25.5KB.
  // Its install box offers the agent prompt, npx and the script, in the hero and at the
  // bottom (the radios, two more buttons, a note each and their CSS): 25.1 to 25.7KB in the
  // 2026-11-21 build, so 26.5KB.
  htmlBrotli: {
    "/": 26.5 * KB,
    "/docs/cli/": 30 * KB,
    "/docs/api/": 30 * KB,
    "/docs/api/read/": 45 * KB,
    "/docs/api/read/search/": 30 * KB,
    "/docs/troubleshooting/": 40 * KB,
    // The config reference gains rows with each setting, like the CLI and API references. It
    // is 26.0KB in the 2026-11-21 build, right at the 26KB other pages get. A pull request's
    // check built from a shallow checkout then, which dated the page at the merge commit, and
    // those digits alone moved it a few bytes over. About 10% over.
    "/docs/config/": 28.6 * KB,
    // The agents page gains a row with each adapter. In the 2026-11-22 build its date alone
    // (dateModified) moves it between 26,521 and 26,630 bytes, across the 26KB other pages get.
    // About 10% over.
    "/docs/agents/": 28.6 * KB,
    // The query reference gains a row with each flag. In the 2026-11-26 build it is 26,624 bytes
    // without the proof part of the test-tamper row, right at the 26KB other pages get, and 26,699
    // with it. About 10% over. The derived views of coding.sh sql (each view's columns, keys and
    // joins, worked queries and what each view leaves out) make it 32,442 bytes in the 2026-12-06
    // build, so 35KB, about 10% over. Without the views, the 2026-12-06 build adds the File paths
    // section (file and file.read keys) and the export trajectories section (formats, skip reasons,
    // manifest): 31,623 bytes, from 28,658 without them. With the views and both sections, the
    // 2026-12-06 build is 35,502 bytes, so 38KB, about 10% over. The score keys (score.<name>,
    // has:score.<name>) and the Count by a score section (sessions --facets score.<name>, stats
    // --by score:<name>) make it 38,916 bytes in the 2026-12-07 build, so 42KB, about 10% over.
    "/docs/query/": 42 * KB,
    // The SDK reference is generated from both TypeScript and Python SDK sources and gains rows
    // with each trace/client option. Adding promptName/promptVersion (TS) and prompt_name/
    // prompt_version (Python) moves it just over the 26KB default with the GitHub star pill.
    // About 10% over.
    "/docs/sdk/": 28.6 * KB,
    // The front page in another language (/de, /ja, ...) is 24.5-24.8KB in the 2026-11-14
    // build: the same page as /, with longer words or wider characters. About 10% over.
    translated: 27.3 * KB,
    other: 26 * KB,
  },
  // Brotli q11 of all inline <style> and of all inline JS (<script> without
  // src, JSON-LD left out) per page. The CSS and the small scripts live in the
  // page, so these are the only checks that see them apart from the HTML total.
  // About 10% over the largest page of each group in the 2026-11-10 build;
  // docs and blog CSS reset to that after the docs rebuild of 2026-11-11 (tabs,
  // code tabs and the on-this-page rail; quickstart 8.1KB CSS and 4.0KB JS).
  // Home JS is 6.7KB with the 2026-11-14 front page: it draws its two pictures (one
  // session, and the agents to outputs diagram) and guesses the next click in inline
  // scripts, minified at build time by src/landing/pack.ts. So 7.4KB, about 10% over.
  // Home CSS is 8.2KB with the install box's choice of three (7.9KB before), so 8.5KB.
  inlineCss: { home: 8.5 * KB, docs: 8.9 * KB, changelog: 7.1 * KB, blog: 8.8 * KB, other: 5.5 * KB },
  inlineJs: { home: 7.4 * KB, docs: 4.4 * KB, changelog: 2.6 * KB, blog: 2.1 * KB, other: 1.4 * KB },
  preloadFonts: 28.5 * KB, // woff2 bytes preloaded by one page (26.6KB today)
  // A front page whose language needs the accented letters in the -rest fonts (German,
  // Spanish, French, Portuguese: `preloadRest` in src/i18n/locales.mjs) preloads those
  // too: 48.2KB with the 2026-11-14 fonts. About 10% over.
  preloadFontsRest: 53 * KB,
  moduleScripts: 1, // external <script type="module" src> per page
  // The cards are lossless PNG (gen-og.mjs, compressionLevel 9). Palette
  // quantization would get them near 25KB but changes pixels (a card has about
  // 650 colors). A card grows with its title: the one-word changelog card is
  // 29.7KB, and the largest, a three-line use-case title (replay-agent-session),
  // is 44.2KB. Raised from 40KB for those titles: only link-preview crawlers
  // fetch a card, never a page load. 48KB still fails that card if it gains an
  // alpha channel (49.0KB) or drops to compressionLevel 6 (50.1KB).
  ogPng: 48 * KB, // each social card
};

const distArg = process.argv.indexOf("--dist");
const DIST = resolve(distArg > 0 ? process.argv[distArg + 1] : join(dirname(fileURLToPath(import.meta.url)), "..", "dist"));
if (!existsSync(join(DIST, "index.html"))) {
  console.error(`perf-budget: no build at ${DIST}; run npm run build first`);
  process.exit(1);
}

// Failures are grouped by message, so one shared regression prints once with
// the pages it hits instead of once per page.
const failures = new Map();
const fail = (where, msg) => failures.set(msg, [...(failures.get(msg) ?? []), where]);
const fmt = (n) => `${(n / KB).toFixed(1)}KB`;
const read = (p) => readFileSync(p, "utf8");
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
// A site path like /docs/cli/x.js maps to dist/docs/cli/x.js.
const distFile = (href) => join(DIST, decodeURIComponent(href.split(/[?#]/)[0]));
const attr = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))?.slice(1).find((v) => v !== undefined);
const hasAttr = (tag, name) => new RegExp(`\\s${name}(\\s|=|/?>)`, "i").test(tag);

// The front page in each other language, and those that preload the -rest fonts.
const TRANSLATED = new Set(LOCALES.filter((l) => l !== DEFAULT_LOCALE).map((l) => l.path + "/"));
const PRELOAD_REST = new Set(LOCALES.filter((l) => l.preloadRest).map((l) => l.path + "/"));

// A file's path in dist with /, as the budgets name pages: on Windows relative() gives docs\cli\index.html.
const distPath = (f) => relative(DIST, f).split(sep).join("/");
const pages = walk(DIST)
  .filter((f) => f.endsWith(".html") && !distPath(f).startsWith("pagefind"))
  .map((f) => {
    const rel = "/" + distPath(f).replace(/index\.html$/, "");
    return { file: f, path: rel, html: read(f) };
  })
  .sort((a, b) => a.path.localeCompare(b.path));

// 1. HTML weight on the wire.
let worstHtml = { size: 0 };
for (const p of pages) {
  const size = brotliCompressSync(readFileSync(p.file), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  const max = BUDGET.htmlBrotli[p.path] ?? (TRANSLATED.has(p.path) ? BUDGET.htmlBrotli.translated : BUDGET.htmlBrotli.other);
  if (size > max) fail(p.path, `HTML is ${fmt(size)} brotli, budget ${fmt(max)}`);
  if (size / max > (worstHtml.size / worstHtml.max || 0)) worstHtml = { path: p.path, size, max };
}

// 1b. Inline CSS and inline JS on the wire, per page.
const group = (path) =>
  path === "/" || TRANSLATED.has(path) ? "home" : path.startsWith("/docs/") ? "docs" : path.startsWith("/changelog/") ? "changelog" : path.startsWith("/blog/") ? "blog" : "other";
const brotli = (text) => brotliCompressSync(Buffer.from(text), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const worstInline = { css: { size: 0 }, js: { size: 0 } };
for (const p of pages) {
  const css = [...p.html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const js = [...p.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, a]) => !attr(`<s ${a}>`, "src") && ["module", "text/javascript", undefined].includes(attr(`<s ${a}>`, "type")))
    .map((m) => m[2])
    .join("\n");
  for (const [kind, text, budget] of [["css", css, BUDGET.inlineCss], ["js", js, BUDGET.inlineJs]]) {
    const size = brotli(text);
    const max = budget[group(p.path)];
    if (size > max) fail(p.path, `inline ${kind === "css" ? "CSS" : "JS"} is ${fmt(size)} brotli, budget ${fmt(max)} (${group(p.path)})`);
    const w = worstInline[kind];
    if (size / max > (w.size / w.max || 0)) worstInline[kind] = { path: p.path, size, max };
  }
}

// 2. Preloaded fonts.
let worstFonts = { size: 0 };
for (const p of pages) {
  let size = 0;
  for (const tag of p.html.match(/<link\b[^>]*>/gi) ?? []) {
    if (attr(tag, "rel") !== "preload" || attr(tag, "as") !== "font") continue;
    const f = distFile(attr(tag, "href") ?? "");
    if (!existsSync(f)) fail(p.path, `preloaded font ${attr(tag, "href")} is missing from dist`);
    else size += statSync(f).size;
  }
  const max = PRELOAD_REST.has(p.path) ? BUDGET.preloadFontsRest : BUDGET.preloadFonts;
  if (size > max) fail(p.path, `preloads ${fmt(size)} of fonts, budget ${fmt(max)}`);
  if (size / max > (worstFonts.size / worstFonts.max || 0)) worstFonts = { path: p.path, size, max };
}

// 3. Startup JS: one external module per page, and no static imports from any
// startup module (a static import is a shared chunk on the critical path).
const staticImport = /(?<![\w$.])import\s*(?:["'`]|[\w$*{][^;()"'`]*?\bfrom\s*["'`])/;
let worstScripts = { n: 0 };
for (const p of pages) {
  const scripts = [...p.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(([, a]) => attr(`<s ${a}>`, "type") === "module");
  const external = scripts.filter(([, a]) => attr(`<s ${a}>`, "src"));
  if (external.length > BUDGET.moduleScripts)
    fail(p.path, `${external.length} external module scripts, budget ${BUDGET.moduleScripts} (${external.map(([, a]) => attr(`<s ${a}>`, "src")).join(", ")})`);
  if (external.length > worstScripts.n) worstScripts = { path: p.path, n: external.length };
  for (const [, a, body] of scripts) {
    const src = attr(`<s ${a}>`, "src");
    const code = src ? (existsSync(distFile(src)) ? read(distFile(src)) : "") : body;
    if (src && !code) fail(p.path, `module script ${src} is missing from dist`);
    const hit = code.match(staticImport);
    if (hit) fail(p.path, `startup module ${src ?? "(inline)"} has a static import: ${code.slice(hit.index, hit.index + 60)}`);
  }
}

// 4. Images: the first screenshot is the LCP candidate, and every image reserves its box.
// A docs screenshot (DocShot, <figure class="docshot">) sits below the page's
// lede and loads lazily, so the rule is for the first .shot outside one.
let imgCount = 0;
for (const p of pages) {
  const shotRe = /<figure\b[^>]*\sclass\s*=\s*"(?:[^"]*\s)?shot(?:\s[^"]*)?"/gi;
  const shotAt = [...p.html.matchAll(shotRe)].find((m) => !/<figure\b[^>]*\sclass\s*=\s*"(?:[^"]*\s)?docshot(?:\s[^"]*)?"[^>]*>\s*$/i.test(p.html.slice(Math.max(0, m.index - 200), m.index)))?.index ?? -1;
  if (shotAt >= 0) {
    const img = p.html.slice(shotAt).match(/<img\b[^>]*>/i)?.[0] ?? "";
    if (attr(img, "loading") !== "eager" || attr(img, "fetchpriority") !== "high")
      fail(p.path, `first .shot img must be loading="eager" fetchpriority="high"`);
  }
  for (const img of p.html.match(/<img\b[^>]*>/gi) ?? []) {
    imgCount++;
    if (!hasAttr(img, "width") || !hasAttr(img, "height")) fail(p.path, `img without width/height: ${img.slice(0, 100)}`);
  }
}

// 5. No page may need a *-rest font subset. Those faces exist only for rare
// glyphs; if a page uses one, its text reflows when the extra file arrives.
const decode = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&(nbsp|amp|lt|gt|quot|apos|copy|middot|rarr|larr|hellip|mdash|ndash);/g, (_, n) =>
      ({ nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", copy: "©", middot: "·", rarr: "→", larr: "←", hellip: "…", mdash: "—", ndash: "–" })[n],
    );
const cssEscapes = (s) => s.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
const parseRange = (r) =>
  r.split(",").map((part) => {
    const [a, b] = part.trim().replace(/^u\+/i, "").split("-");
    if (a.includes("?")) return [parseInt(a.replace(/\?/g, "0"), 16), parseInt(a.replace(/\?/g, "f"), 16)];
    return [parseInt(a, 16), parseInt(b ?? a, 16)];
  });
const cssFor = (p) => {
  const inline = [...p.html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const linked = (p.html.match(/<link\b[^>]*>/gi) ?? [])
    .filter((t) => attr(t, "rel") === "stylesheet" && existsSync(distFile(attr(t, "href") ?? "")))
    .map((t) => read(distFile(attr(t, "href"))));
  return [...inline, ...linked].join("\n");
};
let restFaces = 0;
for (const p of pages) {
  const css = cssFor(p);
  const rest = [];
  for (const [, body] of css.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
    const url = body.match(/url\(\s*["']?([^"')]+)/i)?.[1] ?? "";
    const range = body.match(/unicode-range\s*:\s*([^;}]+)/i)?.[1];
    if (/-rest\b[^/]*\.woff2$/i.test(url) && range) rest.push({ url, ranges: parseRange(range) });
  }
  restFaces = Math.max(restFaces, rest.length);
  if (!rest.length) continue;
  // A page may use a -rest glyph when it preloads that file (preloadRest), not otherwise.
  const preloaded = new Set(
    (p.html.match(/<link\b[^>]*>/gi) ?? []).filter((t) => attr(t, "rel") === "preload" && attr(t, "as") === "font").map((t) => attr(t, "href")),
  );
  const text =
    decode(
      p.html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
        // An element marked data-system-font is drawn without Geist, so its glyphs fetch nothing.
        .replace(/<(\w+)\b[^>]*\sdata-system-font\b[^>]*>[\s\S]*?<\/\1>/gi, "")
        .replace(/<[^>]*\splaceholder\s*=\s*"([^"]*)"[^>]*>/gi, " $1 ")
        .replace(/<[^>]+>/g, " "),
    ) + [...css.matchAll(/content\s*:\s*(["'])(.*?)\1/g)].map((m) => cssEscapes(m[2])).join("");
  const hits = new Map();
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    for (const f of rest) if (!preloaded.has(f.url) && f.ranges.some(([a, b]) => cp >= a && cp <= b)) hits.set(ch, f.url);
  }
  for (const [ch, url] of hits)
    fail(p.path, `uses U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")} "${ch}", which only ${url} has`);
}

// 6. Social cards.
const ogFiles = [join(DIST, "og-image.png"), ...(existsSync(join(DIST, "og")) ? walk(join(DIST, "og")) : [])].filter(
  (f) => extname(f) === ".png" && existsSync(f),
);
let worstOg = { size: 0 };
for (const f of ogFiles) {
  const size = statSync(f).size;
  if (size > BUDGET.ogPng) fail(distPath(f), `${fmt(size)}, budget ${fmt(BUDGET.ogPng)}`);
  if (size > worstOg.size) worstOg = { file: distPath(f), size };
}

console.log(`perf-budget: ${pages.length} pages, ${imgCount} images, ${ogFiles.length} OG cards`);
console.log(`  html     ${worstHtml.path} ${fmt(worstHtml.size)} of ${fmt(worstHtml.max)} (closest to budget)`);
console.log(`  css      ${worstInline.css.path} inline ${fmt(worstInline.css.size)} of ${fmt(worstInline.css.max)} (closest to budget)`);
console.log(`  js       ${worstInline.js.path} inline ${fmt(worstInline.js.size)} of ${fmt(worstInline.js.max)} (closest to budget)`);
console.log(`  fonts    ${worstFonts.path ?? "-"} preloads ${fmt(worstFonts.size)} of ${fmt(worstFonts.max ?? BUDGET.preloadFonts)}`);
console.log(`  scripts  ${worstScripts.path ?? "-"} has ${worstScripts.n} of ${BUDGET.moduleScripts} external modules`);
console.log(`  rest     ${restFaces} *-rest font faces checked`);
console.log(`  og       ${worstOg.file ?? "-"} ${fmt(worstOg.size)} of ${fmt(BUDGET.ogPng)}`);

if (failures.size) {
  for (const [msg, where] of failures) {
    const at = where.length > 3 ? `${where.slice(0, 3).join(", ")} and ${where.length - 3} more` : where.join(", ");
    console.log(`${process.env.GITHUB_ACTIONS ? "::error::perf budget: " : "  FAIL "}${at}: ${msg}`);
  }
  console.log(`perf-budget: ${failures.size} over budget`);
  process.exit(1);
}
console.log("perf-budget: ok");
