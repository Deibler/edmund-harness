/**
 * What each test file read, from the logs that reads.c writes. What it says is
 * complete or it says so: a test that did something that cannot be followed gets
 * `always`, and is run every time.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Tree } from "./tree.ts";

export type Reads = {
  /** Opened, or looked for and not found. */
  files: Set<string>;
  /** Listed: a new name in it matters. */
  folders: Set<string>;
  /** Why what it reads is not known. */
  always?: string;
};

/**
 * Programs that touch nothing but what their arguments name, and shell words
 * that do no more. For any other that cannot be seen into, nothing is known.
 */
const GIVEN = new Set(
  `[ afconvert awk break cat cd chmod clang continue curl cut do done echo elif else env esac eval exec
  exit export false fi find for function grep gzip head id if in ioreg kill launchctl local lsof mkdir mv
  pgrep plutil pmset printf profiles ps read return rm sandbox-exec sed set shift sips sleep source stat
  swiftc sysctl tail taskpolicy tee test then time touch tr trap true type ulimit uname unzip wait which
  while xargs zip bash sh`.split(/\s+/),
);

type Started = {
  pid: string;
  cwd: string;
  program: string;
  args: string[];
  /** Of the script it is, and of those it is handed. */
  text: string;
  /** Those it is handed whose text this is. */
  scripts: string[];
  cut: boolean;
};

function parseStart(line: string): Started {
  const [command = "", text = ""] = line.replaceAll("\x1d", "").split("\x1e");
  const [pid = "", cwd = "", program = "", ...args] = command.split("\x1f");
  // The end of a line is written as a space, and none of these names has one.
  const scripts = [...text.matchAll(/\x1c(\S+)/g)].map((m) => m[1]!);
  return { pid, cwd, program, args, text, scripts, cut: line.endsWith("\x1d") };
}

/** What a program that cannot be seen into is given, or why that cannot be said. */
function blind(started: Started, root: string, tree: Tree): { why?: string; paths?: string[] } {
  const { cwd, program, args, text, scripts, cut } = started;
  const name = basename(program);
  if (cut) return { why: `starts ${name}, and not all of how is known` };
  // A script is as good as what it says, whatever it is called.
  const isScript = text.startsWith("#!");
  if (!isScript && !GIVEN.has(name) && !name.startsWith("Google Chrome"))
    return { why: `starts ${name}` };
  const isShell = /^(ba|z)?sh$/.test(name);
  if (isShell && !isScript && args.every((a) => a.startsWith("-")))
    return { why: `tells ${name} what to do while it runs` };
  const runsOthers =
    isScript || isShell || text !== "" || /^(env|sandbox-exec|taskpolicy|xargs)$/.test(name);
  const paths: string[] = [];
  for (const word of [...args, text].join(" ").split(/[\s"'`;|&()<>{}$=,:\x1c]+/)) {
    if (!word || word.startsWith("-")) continue;
    const path = resolve(cwd, word);
    const at = relative(root, path);
    if (!at.startsWith("..") && (tree.state(at) !== "none" || word.startsWith(root))) {
      // With what lies beside it: a script or a header reads its neighbours.
      const folder = tree.isFolder(at) ? at : dirname(at);
      if (at === "" || folder === ".") return { why: `gives ${name} the whole repository` };
      paths.push(folder);
    }
    if (!runsOthers || scripts.includes(word) || GIVEN.has(basename(word))) continue;
    if (isProgram(word)) return { why: `has ${name} start ${basename(word)}` };
    // It may have been one while the test ran.
    if (word.startsWith("/") && word.length > 1 && !existsSync(dirname(path)))
      return { why: `gives ${name} what is gone by now` };
  }
  return { paths };
}

const isExecutable = (path: string) => {
  try {
    const s = statSync(path);
    return s.isFile() && (s.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};
const known = new Map<string, boolean>();
function isProgram(word: string): boolean {
  let is = known.get(word);
  if (is === undefined) {
    is = word.startsWith("/")
      ? isExecutable(word)
      : /^[\w.+-]+$/.test(word) && Bun.which(word) !== null;
    known.set(word, is);
  }
  return is;
}

/** The folder whose packages this is one of, wherever that is. */
const packagesOf = (path: string) => /^(?:(.*?)\/)?node_modules\/./.exec(path);
/** What says which versions are in it, whichever package manager wrote it. */
const locksIn = (folder: string, tree: Tree) =>
  tree.files.filter((f) => dirname(f) === (folder || ".") && /lock/i.test(basename(f)));

/** The logs in a folder, as what each test file read. */
export function readsIn(logs: string, root: string, tree: Tree): Map<string, Reads> {
  const names = existsSync(logs) ? readdirSync(logs) : [];
  const all = names.map((name) => ({
    pid: name,
    lines: readFileSync(join(logs, name), "utf8").split("\n").filter(Boolean),
  }));
  const saying = (kinds: string) => all.filter((l) => l.lines.some((x) => kinds.includes(x[0]!)));
  const children = new Set(saying("P").map((l) => l.pid));
  // One that can be seen into and wrote nothing was gone before it began.
  const visible = new Set<string>();
  for (const { lines } of all)
    for (const line of lines)
      if (line.startsWith("X ")) {
        const { pid, program } = parseStart(line.slice(2));
        if (children.has(pid)) visible.add(program);
      }

  const found = new Map<string, Reads>();
  const of = (test: string) => {
    const reads = found.get(test) ?? { files: new Set(), folders: new Set() };
    found.set(test, reads);
    return reads;
  };
  const read = (test: Reads, path: string, kind: string) => {
    const packages = packagesOf(path);
    if (packages) {
      if (kind !== "r") return;
      const folder = packages[1] ?? "";
      test.files.add(join(folder, "package.json"));
      for (const lock of locksIn(folder, tree)) test.files.add(lock);
    } else if (path === ".git" || path.startsWith(".git/")) {
      if (path !== ".git") test.always ??= "reads the history";
    } else if (kind === "w") {
      test.always ??= `writes ${path}`;
    } else if (path !== "" && !/(^|\/)node_modules$/.test(path)) {
      test.files.add(path);
      if (kind !== "r" || tree.state(path) !== "none") return;
      // Not in the repository, and yet the same as something that is: a copy.
      const originals = copied(join(root, path), tree);
      for (const original of originals) test.files.add(original);
      if (originals.length === 0)
        test.always ??= `reads ${path}, which the repository does not hold`;
    }
  };

  for (const { lines } of all) {
    let test: Reads | null = null;
    let isChild = false;
    let folders: string[] = [];
    let listed: string[] = [];
    // What the runner reads before it says which test it is for: the next one.
    let between: Array<[path: string, kind: string]> = [];
    const settle = () => {
      if (!test) return;
      // Bun lists every folder it imports from. In a test's own process the
      // program's own listings are told apart; in one it started, all count.
      for (const f of folders)
        if (isChild || listed.some((l) => l === "" || f === l || f.startsWith(`${l}/`)))
          test.folders.add(f);
      for (const l of listed) if (l === "" || tree.isFolder(l)) test.folders.add(l);
    };
    for (const line of lines) {
      const kind = line[0]!;
      const what = line.slice(2);
      const path = relative(root, what);
      if (kind === "N") {
        settle();
        test = null;
      } else if (kind === "T" || kind === "P") {
        settle();
        test = of(path);
        test.files.add(path);
        isChild = kind === "P";
        folders = [];
        listed = [];
        for (const [path, kind] of between) read(test, path, kind);
        between = [];
      } else if (!test) {
        if (kind === "r" || kind === "a") between.push([path, kind]);
      } else if (kind === "X") {
        const started = parseStart(what);
        const early = visible.has(started.program) && !started.cut;
        if (children.has(started.pid) || early) continue;
        const { paths, why } = blind(started, root, tree);
        if (why) test.always ??= why;
        for (const p of paths ?? []) for (const f of under(tree, p)) test.files.add(f);
      } else if (kind === "L") {
        if (!path.startsWith("..")) listed.push(path);
        else if (root.startsWith(what)) listed.push("");
      } else if (kind === "d") {
        if (path !== "" && !/(^|\/)(node_modules|\.git)(\/|$)/.test(path)) folders.push(path);
      } else read(test, path, kind);
    }
    settle();
  }

  // The process that hands out the tests reads how all of them are to be run.
  // Bun goes by files of the same names in every folder between here and what a
  // test loads, and reads those once for all the tests of a process: which test
  // the logs name for them is chance.
  const settings = new Set<string>();
  for (const { lines } of all.filter((l) => !l.lines.some((x) => "TP".includes(x[0]!))))
    for (const line of lines) {
      const path = relative(root, line.slice(2));
      if (line.startsWith("r ") && !path.includes("/") && tree.state(path) !== "none")
        settings.add(path);
    }
  for (const reads of found.values()) {
    const folders = new Set(["."]);
    for (const file of reads.files)
      for (let at = dirname(file); !folders.has(at); at = dirname(at)) folders.add(at);
    for (const folder of folders) for (const name of settings) reads.files.add(join(folder, name));
  }
  return found;
}

const copies = new Map<string, string[]>();
function copied(path: string, tree: Tree): string[] {
  let from = copies.get(path);
  if (!from) {
    try {
      from = tree.holding(readFileSync(path));
    } catch {
      from = [];
    }
    copies.set(path, from);
  }
  return from;
}

const under = (tree: Tree, folder: string) =>
  tree.files.filter((f) => f.startsWith(`${folder}/`)).concat(folder);
