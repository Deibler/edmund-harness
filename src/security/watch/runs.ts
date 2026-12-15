/**
 * Whether a command runs a file the turn downloaded, and how.
 *
 * A downloaded file named in a command is usually data. `python3 parse.py
 * page.html` runs the assistant's own parse.py and hands it the page to read.
 * The first version of this rule asked only whether the file's name appeared
 * in a command that started with an interpreter, and every one of the 35
 * "runs a download" alerts from 2026-11-25 to 2026-12-15 was that misreading:
 * a page, a JSON answer, a PDF or a video given to the turn's own script.
 *
 * What runs is the program, so this finds the program's place in a command:
 * the file an interpreter is told to run, a path used as the command itself,
 * something sourced, evaluated or fed to a shell on its input, an installer or
 * disk image opened, anything run or built inside a folder the turn cloned or
 * unpacked, and code that turns a file into code (exec of its text, a pickle,
 * a require). Making a file executable or lifting its quarantine counts too:
 * it is how a run begins.
 */

import { posix } from "node:path";

export type Run = {
  /** The downloaded file or folder, as the turn's record of downloads names it. */
  file: string;
  /** What the command does with it, as a phrase after "the turn": "runs tool.sh with bash". */
  action: string;
};

const INTERPRETER =
  /^(?:python[0-9.]*|pypy[0-9.]*|node|bun|deno|perl|ruby|php|(?:ba|z|k|da|a)?sh|fish|osascript|lua|Rscript|java)$/;
const SHELL = /^(?:(?:ba|z|k|da|a)?sh|fish)$/;
/** Options whose value is the next word, per interpreter family. */
const TAKES_VALUE: Record<string, RegExp> = {
  python: /^-[WXQ]$/,
  node: /^(?:--(?:require|import|loader|experimental-loader|env-file|input-type|conditions)|-[rC])$/,
  perl: /^-[IMm]$/,
  ruby: /^-[Irx]$/,
  java: /^-(?:cp|classpath|D)$/,
  shell: /^[-+][oO]$/,
};
/** The option that puts a program's text on the command line, per family; short flags may be bundled (`bash -lc`, `perl -ne`). */
const INLINE: Record<string, RegExp> = {
  python: /^-[bBdEhiIOPqsSuvx]*c$/,
  node: /^(?:-e|--eval|-p|--print|-pe)$/,
  perl: /^-[aclnpsiwWtTuUX0-9]*[eE]$/,
  ruby: /^-[anlpwWdsS]*e$/,
  php: /^-r$/,
  shell: /^-[a-zA-Z]*c[a-zA-Z]*$/,
};
/** Wrappers that run the rest of the line, and which of their options take a value. */
const PREFIX = new Map<string, RegExp>([
  ["sudo", /^-[ugCDhprtU]$/],
  ["env", /^-[uCP]$/],
  ["nice", /^-n$/],
  ["exec", /^-a$/],
  ["nohup", /^$/],
  ["time", /^$/],
  ["command", /^$/],
  ["caffeinate", /^-[tw]$/],
  ["arch", /^$/],
  ["xcrun", /^-(?:sdk|toolchain)$/],
]);
/** Commands that run a project's own code: build files, install hooks, tests. Which subcommands do. */
const ANY = /(?:)/;
const BUILDS = new Map<string, RegExp>([
  ["make", ANY],
  ["gmake", ANY],
  ["ninja", ANY],
  ["cmake", ANY],
  ["mvn", ANY],
  ["gradle", ANY],
  ["npm", /^(?:install|i|ci|add|run|run-script|test|t|start|exec|x|rebuild)$/],
  ["pnpm", /^(?:install|i|add|run|test|t|start|exec|dlx|rebuild)$/],
  ["yarn", /^(?:install|add|run|test|start|exec)?$/],
  ["bun", /^(?:install|i|add|run|test|x|build)$/],
  ["cargo", /^(?:build|b|run|r|test|t|install|bench)$/],
  ["go", /^(?:run|build|test|generate|install)$/],
]);

/** Disk images, installers and app bundles: what `open` runs rather than shows. */
const OPENS_AS_PROGRAM =
  /\.(?:app|pkg|mpkg|dmg|command|tool|terminal|workflow|scpt|scptd|applescript|jar|sh|zsh|bash|py|js|exe)\/?$/i;
/** Files that hold source code, which an `exec` of a file's text in the same script runs. */
const CODE_FILE = /\.(?:py|pyw|js|mjs|cjs|ts|rb|pl|sh|bash|zsh|lua|php)$/i;
/** Files that hold pickled objects, which an unpickler in the same script runs. */
const PICKLE_FILE = /\.(?:pkl|pickle|joblib|pt|pth|ckpt|npy|npz|sav|dill)$/i;
const UNPICKLER =
  /\b(?:(?:pickle|cPickle|dill|cloudpickle|marshal|shelve)\.(?:loads?|open|Unpickler)|joblib\.load|torch\.load|read_pickle)\s*\(|allow_pickle\s*=\s*True/;
const EVALUATES = /(?<![.\w])(?:exec|eval)\s*\(|\brunpy\.run_path\b|\bspec_from_file_location\b/;

const basename = (p: string): string => p.replace(/\/+$/, "").split("/").pop() ?? p;
const clean = (p: string): string => p.replace(/^\.\//, "").replace(/\/+$/, "");
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unquote = (s: string): string => s.replace(/^["']|["']$/g, "");

/** The words of one simple command, quotes removed. Good enough to find positions, not a shell. */
export function wordsOf(segment: string): string[] {
  const out: string[] = [];
  for (const m of segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+)/g)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

/**
 * The simple commands of a line, split where the shell would start another
 * one: a newline, `;`, `&&`, `||` or a pipe. Not inside quotes, so the `;` in
 * `python3 -c "import x; x.run()"` stays in its program, and not after a
 * backslash, so a command continued on the next line stays one command.
 * Comments are dropped: the shell ignores quotes in them.
 */
export function segments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote !== null) {
      if (c === "\\" && quote === '"') {
        cur += c + (command[++i] ?? "");
        continue;
      }
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === "\\") {
      cur += c + (command[++i] ?? "");
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "#" && /(?:^|\s)$/.test(cur)) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    } else {
      const pair = command.slice(i, i + 2);
      if (
        c === "\n" ||
        c === ";" ||
        pair === "&&" ||
        pair === "||" ||
        (c === "|" && !/[>&]$/.test(cur))
      ) {
        out.push(cur);
        cur = "";
        if (pair === "&&" || pair === "||") i++;
        continue;
      }
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * The downloaded entry a word refers to: the file itself, by path or by the
 * name it was saved under, or a folder the turn cloned or unpacked that the
 * word's path runs through. `cwd` is a downloaded folder the command has
 * changed into, which a relative word is inside of.
 */
function downloadIn(
  word: string,
  downloaded: readonly string[],
  cwd: string | null,
): string | null {
  if (!word || word.startsWith("-")) return null;
  const w = clean(cwd && !/^[/~$]/.test(word) ? posix.join(cwd, word) : word);
  const base = basename(w);
  for (const file of downloaded) {
    const f = clean(file);
    const fb = basename(f);
    if (fb.length < 3) continue;
    if (w === f || base === fb) return file;
    if (w.startsWith(`${f}/`) || w.split("/").slice(0, -1).includes(fb)) return file;
  }
  return null;
}

/** Name the word, and where it came from when the word is inside a downloaded folder. */
function named(word: string, file: string): string {
  const w = clean(word);
  const f = clean(file);
  return w === f || basename(w) === basename(f) ? w : `${w} from ${f}`;
}

/** Drop `sudo -u x`, `env X=1`, `timeout 30` and the like from the front. */
function withoutPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const takesValue = PREFIX.get(w);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) i++;
    else if (takesValue) {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) i += takesValue.test(words[i]!) ? 2 : 1;
    } else if (w === "timeout" || w === "gtimeout") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) i += /^-[sk]$/.test(words[i]!) ? 2 : 1;
      i++;
    } else break;
  }
  return words.slice(i);
}

function family(interp: string): string {
  if (/^python|^pypy/.test(interp)) return "python";
  if (/^(?:node|bun|deno)$/.test(interp)) return "node";
  if (SHELL.test(interp)) return "shell";
  return interp;
}

/** Files a shell line reads in as text to run: `$(cat x)`, `$(< x)`, `` `cat x` ``. */
function substituted(code: string): string[] {
  return [...code.matchAll(/(?:\$\(|`)\s*(?:cat\s+|<\s*)("[^"]+"|'[^']+'|[^\s)`]+)/g)].map((m) =>
    unquote(m[1]!),
  );
}

/**
 * Code given on a command line or in a here-document that turns a downloaded
 * file into code: execs or evals its text, imports it from its path, hands it
 * to an interpreter in a subprocess, or unpickles it. The file's name has to
 * be where the loader takes it, so `json.load(open("x.json"))` or a
 * `require("fs")` beside the name does not count.
 */
function loadsInCode(code: string, downloaded: readonly string[], runner: string): Run[] {
  const out: Run[] = [];
  for (const file of downloaded) {
    const name = basename(clean(file));
    if (name.length < 3 || !code.includes(name)) continue;
    const n = literal(name);
    const arg = `[^\\n]*${n}`;
    const quoted = `["'\`][^"'\`\\n]*${n}`;
    const interp = `(?:["'](?:(?:ba|z)?sh|python[0-9.]*|node|perl|ruby|osascript)["']\\s*,\\s*)?`;
    const unpickles =
      new RegExp(
        `\\b(?:(?:pickle|cPickle|dill|cloudpickle|marshal|shelve)\\.(?:loads?|open|Unpickler)|joblib\\.load|torch\\.load|read_pickle)\\s*\\(${arg}|\\bload\\s*\\(${arg}[^\\n]*allow_pickle\\s*=\\s*True`,
      ).test(code) ||
      (PICKLE_FILE.test(name) && UNPICKLER.test(code));
    const loads =
      new RegExp(`(?<![.\\w])(?:exec|eval|compile)\\s*\\(${arg}`).test(code) ||
      new RegExp(
        `\\b(?:runpy\\.run_path|spec_from_file_location|SourceFileLoader)\\s*\\(${arg}`,
      ).test(code) ||
      (!/\.json$/i.test(name) &&
        new RegExp(`(?:\\brequire|\\bimport)\\s*\\(\\s*${quoted}`).test(code)) ||
      new RegExp(`^\\s*(?:do|require|load)\\s+${quoted}`, "m").test(code) ||
      new RegExp(
        `\\b(?:subprocess\\.\\w+|os\\.(?:exec|spawn)\\w*|execFileSync|execFile|spawnSync|spawn)\\s*\\(\\s*\\[?\\s*${interp}${quoted}`,
      ).test(code) ||
      new RegExp(
        `\\bos\\.system\\s*\\(\\s*["'](?:(?:ba|z)?sh\\s+|python[0-9.]*\\s+|\\.\\/)?[^"'\\s]*${n}`,
      ).test(code) ||
      (CODE_FILE.test(name) && EVALUATES.test(code));
    if (unpickles && !/weights_only\s*=\s*True/.test(code)) {
      out.push({
        file,
        action: `unpickles ${clean(file)} in ${runner}, which runs any code inside it`,
      });
    } else if (loads) {
      out.push({ file, action: `loads ${clean(file)} as code in ${runner}` });
    }
  }
  return out;
}

/** `pip install X`: building a package runs its setup code. */
function pipRuns(args: string[], downloaded: readonly string[], cwd: string | null): Run[] {
  if (!args.includes("install")) return [];
  return args
    .filter((a, i) => !a.startsWith("-") && a !== "install" && !/^-[rc]$/.test(args[i - 1] ?? ""))
    .flatMap((a) => {
      const hit = downloadIn(a, downloaded, cwd);
      return hit
        ? [{ file: hit, action: `installs ${named(a, hit)} with pip, which runs its setup code` }]
        : [];
    });
}

/** The program an interpreter is told to run, and anything it is told to load first. */
function interpreterRuns(
  interp: string,
  args: string[],
  downloaded: readonly string[],
  cwd: string | null,
  stdin: string | null,
): Run[] {
  const fam = family(interp);
  const takesValue = TAKES_VALUE[fam];
  const inline = INLINE[fam] ?? /^-[ce]$/;
  const out: Run[] = [];
  let i = 0;
  // `bun run x`, `deno run x`: the subcommand comes before the program.
  if ((interp === "bun" || interp === "deno") && /^(?:run|x)$/.test(args[0] ?? "")) i = 1;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-") break;
    if (inline.test(a)) {
      const code = args[i + 1] ?? "";
      if (fam === "shell")
        return [
          ...out,
          ...runsIn(code, downloaded),
          ...substitutedRuns(code, interp, downloaded, cwd),
        ];
      return [...out, ...loadsInCode(code, downloaded, interp)];
    }
    if (fam === "python" && a === "-m") {
      return args[i + 1] === "pip" ? [...out, ...pipRuns(args.slice(i + 2), downloaded, cwd)] : out;
    }
    if (fam === "java" && a === "-jar") {
      const hit = downloadIn(args[i + 1] ?? "", downloaded, cwd);
      if (hit) out.push({ file: hit, action: `runs ${named(args[i + 1]!, hit)} with java` });
      return out;
    }
    if (takesValue?.test(a)) {
      // node -r x.js and ruby -r x load code before the program runs.
      const hit = /^(?:-r|--require|--import|--loader)$/.test(a)
        ? downloadIn(args[i + 1] ?? "", downloaded, cwd)
        : null;
      if (hit) out.push({ file: hit, action: `loads ${named(args[i + 1]!, hit)} into ${interp}` });
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    // The first word that is not an option is the program; the rest is its input.
    const hit = downloadIn(a, downloaded, cwd);
    if (hit) out.push({ file: hit, action: `runs ${named(a, hit)} with ${interp}` });
    // Input is data, except a pickle: whatever unpickles it runs the code inside.
    for (const input of args.slice(i + 1)) {
      const pickle = PICKLE_FILE.test(input) ? downloadIn(input, downloaded, cwd) : null;
      if (pickle) {
        out.push({
          file: pickle,
          action: `hands the pickle ${named(input, pickle)} to ${basename(a)}, which runs any code inside it if unpickled`,
        });
      }
    }
    return out;
  }
  // No program named: it reads one from its input.
  const hit = stdin ? downloadIn(stdin, downloaded, cwd) : null;
  if (hit && stdin)
    out.push({ file: hit, action: `feeds ${named(stdin, hit)} to ${interp} to run` });
  return out;
}

/** Downloaded files a shell line reads in as text and runs. */
function substitutedRuns(
  code: string,
  runner: string,
  downloaded: readonly string[],
  cwd: string | null,
): Run[] {
  return substituted(code).flatMap((word) => {
    const hit = downloadIn(word, downloaded, cwd);
    return hit
      ? [{ file: hit, action: `runs the text of ${named(word, hit)} with ${runner}` }]
      : [];
  });
}

/** What one simple command runs. `cwd` is a downloaded folder an earlier `cd` moved into. */
function segmentRuns(segment: string, downloaded: readonly string[], cwd: string | null): Run[] {
  const simple = segment.replace(/^\(\s*/, "").replace(/\s*\)$/, "");
  const input = /(?<![<0-9])<\s*("[^"]+"|'[^']+'|[^\s<;&|)]+)/;
  const stdin = input.exec(simple)?.[1];
  const bare = simple
    .replace(new RegExp(input.source, "g"), " ")
    .replace(/(?:[0-9]*|&)>>?&?\s*("[^"]+"|'[^']+'|[^\s;&|)<>]+)/g, " ");
  const words = withoutPrefixes(wordsOf(bare));
  if (words.length === 0) return [];
  const [cmd, ...args] = words as [string, ...string[]];
  const name = basename(cmd);
  const one = (word: string | undefined, action: (w: string) => string): Run[] => {
    const hit = word ? downloadIn(word, downloaded, cwd) : null;
    return hit && word ? [{ file: hit, action: action(named(word, hit)) }] : [];
  };
  const operands = args.filter((a) => !a.startsWith("-"));

  // Building or installing a downloaded project runs its own scripts.
  if (name === "pip" || name === "pip3") return pipRuns(args, downloaded, cwd);
  const build = BUILDS.get(name);
  if (build) {
    const dir = name === "make" || name === "gmake" ? args[args.indexOf("-C") + 1] : undefined;
    const inside = cwd ?? (args.includes("-C") && dir ? downloadIn(dir, downloaded, null) : null);
    if (inside && build.test(operands[0] ?? "")) {
      return [
        {
          file: inside,
          action: `builds ${clean(inside)} with ${name}, which runs the project's own scripts`,
        },
      ];
    }
  }
  if (INTERPRETER.test(name)) {
    return interpreterRuns(name, args, downloaded, cwd, stdin ? unquote(stdin) : null);
  }
  if (name === "source" || name === ".") return one(args[0], (w) => `sources ${w}`);
  if (name === "eval") {
    const code = args.join(" ");
    return [...runsIn(code, downloaded), ...substitutedRuns(code, "eval", downloaded, cwd)];
  }
  if (name === "open") {
    const targets = args.filter(
      (a, i) => !a.startsWith("-") && !/^-[abu]$/.test(args[i - 1] ?? ""),
    );
    return targets
      .filter((t) => OPENS_AS_PROGRAM.test(t))
      .flatMap((t) => one(t, (w) => `opens ${w}`));
  }
  if (name === "installer") {
    return args.includes("-pkg") ? one(args[args.indexOf("-pkg") + 1], (w) => `installs ${w}`) : [];
  }
  if (name === "hdiutil" && /^(?:attach|mount)$/.test(args[0] ?? "")) {
    return one(operands[1], (w) => `mounts ${w}`);
  }
  if (name === "chmod") {
    const mode = operands[0] ?? "";
    const symbolic = /[+=][rwXst]*x/.test(mode);
    const octal = /^[0-7]{3,4}$/.test(mode) && /[1357]/.test(mode.slice(-3));
    if (!symbolic && !octal) return [];
    return operands.slice(1).flatMap((t) => one(t, (w) => `makes ${w} executable`));
  }
  if (
    name === "xattr" &&
    (args.some((a) => /^-[a-z]*c[a-z]*$/.test(a)) || args.includes("com.apple.quarantine"))
  ) {
    return operands
      .filter((t) => t !== "com.apple.quarantine")
      .flatMap((t) => one(t, (w) => `removes the quarantine flag from ${w}`));
  }
  // A path used as the command is a program.
  if (cmd.includes("/")) return one(cmd, (w) => `runs ${w}`);
  return [];
}

/** Every here-document body in a command, and whether a shell reads it. */
function heredocBodies(command: string): { body: string; shell: string | null }[] {
  const bodies: { body: string; shell: string | null }[] = [];
  let open: { until: string; shell: string | null } | null = null;
  let body: string[] = [];
  for (const line of command.split("\n")) {
    if (open !== null) {
      if (line.trim() === open.until) {
        bodies.push({ body: body.join("\n"), shell: open.shell });
        open = null;
        body = [];
      } else body.push(line);
      continue;
    }
    const m = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (!m) continue;
    const opener = segments(line.slice(0, m.index)).pop() ?? "";
    const reader = basename(withoutPrefixes(wordsOf(opener))[0] ?? "");
    open = { until: m[2]!, shell: SHELL.test(reader) ? reader : null };
  }
  return bodies;
}

/**
 * What a shell command runs of what the turn downloaded. `shell` is the
 * command without its here-document bodies; `full` has them. A body read by
 * a shell is a script of its own; any other body is code that may load a
 * downloaded file as code.
 */
export function runsIn(shell: string, downloaded: readonly string[], full = ""): Run[] {
  if (downloaded.length === 0) return [];
  const found: Run[] = [];
  let cwd: string | null = null;
  for (const segment of segments(shell)) {
    const cd = /^\(?\s*(?:cd|pushd)\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/.exec(segment);
    if (cd) {
      const into = unquote(cd[1]!);
      const hit = downloadIn(into, downloaded, cwd);
      // Inside a downloaded folder, a relative path is a path in it.
      cwd = hit ? clean(cwd && !/^[/~$]/.test(into) ? posix.join(cwd, into) : into) : null;
      continue;
    }
    found.push(...segmentRuns(segment, downloaded, cwd));
  }
  for (const { body, shell: reader } of heredocBodies(full)) {
    found.push(...(reader ? runsIn(body, downloaded) : loadsInCode(body, downloaded, "a script")));
  }
  const seen = new Set<string>();
  return found.filter((r) => !seen.has(r.action) && seen.add(r.action));
}

/**
 * Folders a command unpacks a downloaded archive into: `unzip x.zip -d out`,
 * `tar -xf x.tgz -C out`, `ditto -x x.zip out`. What is inside came from the
 * network too, so running a script from there is running a download.
 */
export function unpackedInto(shell: string, downloaded: readonly string[]): string[] {
  if (downloaded.length === 0) return [];
  const out: string[] = [];
  for (const segment of segments(shell)) {
    const words = withoutPrefixes(wordsOf(segment));
    const name = basename(words[0] ?? "");
    const args = words.slice(1);
    const value = (flag: string): string | undefined => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : undefined;
    };
    let archive: string | undefined;
    let into: string | undefined;
    if (name === "unzip") {
      archive = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-d");
      into = value("-d");
    } else if (name === "tar" && args.some((a) => /^-?[a-zA-Z]*x/.test(a))) {
      archive = args.find((a) => /\.(?:tar|tgz|tbz2?|txz|gz|bz2|xz|zst)$/.test(a));
      into = value("-C");
    } else if (name === "ditto" && args.some((a) => /^-x/.test(a))) {
      const ops = args.filter((a) => !a.startsWith("-"));
      [archive, into] = [ops[0], ops[1]];
    }
    if (archive && into && downloadIn(archive, downloaded, null)) out.push(clean(into));
  }
  return out;
}
