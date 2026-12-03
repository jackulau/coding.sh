import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubHomePath } from "../../src/sinks/home-paths.ts";

const brew = "linuxbrew";

/** [input, what a full-mode sink sends]. */
const CASES: [string, string][] = [
  // The three shapes, and the forms other tools write them in.
  ["/Users/alice/src/app", "~/src/app"],
  ["/home/bob/work/app", "~/work/app"],
  ["/var/home/bob/x", "~/x"],
  ["C:\\Users\\Ann Lee\\code\\app", "~\\code\\app"],
  ["C:\\Users\\Ann Lee", "~"],
  ["C:\\\\Users\\\\bob\\\\x", "~\\\\x"],
  ["C:\\Users\\Conor O'Brien\\x", "~\\x"],
  ["/c/Users/ann/x", "~/x"],
  ["/mnt/c/Users/ann/x", "~/x"],
  ["/cygdrive/c/Users/alice/x", "~/x"],
  ["\\/Users\\/alice\\/x", "~\\/x"],
  ["file:///home/alice/x", "file://~/x"],
  // A name ends at a space or punctuation, so the rest of a command or sentence stays.
  ["cd C:\\Users\\alice && npm test", "cd ~ && npm test"],
  ["Set-Location C:\\Users\\alice; git status", "Set-Location ~; git status"],
  ["(/home/alice)", "(~)"],
  ["/home/alice, /home/bob", "~, ~"],
  ["HOME=/home/bob:/usr/bin", "HOME=~:/usr/bin"],
  // A path glued to a flag or an `=`.
  ["docker run -v/home/alice:/data img", "docker run -v~:/data img"],
  ["cc -I/home/alice/include", "cc -I~/include"],
  ["--dir=/home/alice/x", "--dir=~/x"],
  // A bare /home/<word> is scrubbed: it has a home folder's shape.
  ['router.push("/home/settings")', 'router.push("~")'],
  // Not a home folder.
  ["GET /users/42/orders", "GET /users/42/orders"],
  ["see /users/me endpoint", "see /users/me endpoint"],
  [`/home/${brew}/.linuxbrew/bin`, `/home/${brew}/.linuxbrew/bin`],
  ["/Users/Shared/x", "/Users/Shared/x"], // slop-allow personal-data: a shared folder, not a person
  ["C:\\Users\\Public\\x", "C:\\Users\\Public\\x"], // slop-allow personal-data: a shared folder, not a person
  ["C:/Users/Public/x", "C:/Users/Public/x"], // slop-allow personal-data: a shared folder, not a person
  ["https://example.com/home/about", "https://example.com/home/about"],
  ["x.y/home/about", "x.y/home/about"],
  ["src/home/page.tsx", "src/home/page.tsx"],
  ["/work/demo/x", "/work/demo/x"],
];

test("scrubHomePath puts ~ in place of each home folder and leaves the rest of the text", () => {
  for (const [input, want] of CASES) assert.equal(scrubHomePath(input), want, input);
});

/** Runs `fn` with this machine's home folder set to `home`. */
function withHome(home: string, fn: () => void): void {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("scrubHomePath scrubs this machine's home folder wherever it is, with either separator", () => {
  withHome("/export/home/alice", () => {
    assert.equal(scrubHomePath("/export/home/alice/x"), "~/x");
    assert.equal(scrubHomePath("\\export\\home\\alice\\x"), "~\\x");
    assert.equal(scrubHomePath("cd /export/home/alice"), "cd ~");
    assert.equal(scrubHomePath("/export/home/alicex"), "/export/home/alicex");
  });
  withHome("D:\\Profiles\\ann", () => {
    assert.equal(scrubHomePath("D:\\Profiles\\ann\\x"), "~\\x");
    assert.equal(scrubHomePath("d:/profiles/ANN/x"), "~/x");
    assert.equal(scrubHomePath("/d/Profiles/ann/x"), "~/x");
  });
});
