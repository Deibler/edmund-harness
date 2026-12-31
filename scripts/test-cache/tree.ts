/**
 * What the repository holds, by name: the state of a file, or of the names in a
 * folder, as a short text that is the same on every machine with this commit.
 */
import { spawnSync } from "node:child_process";
import { dirname, relative } from "node:path";

export type Tree = {
  /** Of a file: what is in it. Of a folder: that it is there. "none" for neither. */
  state(path: string): string;
  /** The names in a folder, as one text. */
  listing(path: string): string;
  isFolder(path: string): boolean;
  /** The files with just this in them. */
  holding(content: Uint8Array): string[];
  files: string[];
};

export function treeAt(root: string): Tree {
  const git = spawnSync("git", ["ls-files", "-s", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (git.status !== 0) throw new Error(`git ls-files: ${git.stderr}`);
  const blobs = new Map<string, string>();
  for (const line of git.stdout.split("\0")) {
    const [, mode, blob, path] = /^(\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line) ?? [];
    if (mode && blob && path) blobs.set(path, `${mode} ${blob.slice(0, 16)}`);
  }
  const names = new Map<string, Set<string>>();
  for (const path of blobs.keys()) {
    for (let at = path; at !== "."; at = dirname(at)) {
      const folder = dirname(at);
      const held = names.get(folder) ?? new Set();
      if (held.has(at)) break;
      names.set(folder, held.add(at));
    }
  }
  return {
    state: (path) => blobs.get(path) ?? (names.has(path) ? "folder" : "none"),
    listing: (path) => short([...(names.get(path) ?? [])].sort().join("\n")),
    isFolder: (path) => names.has(path),
    holding: (content) => {
      const hash = new Bun.CryptoHasher("sha1").update(`blob ${content.length}\0`).update(content);
      const blob = hash.digest("hex").slice(0, 16);
      return [...blobs].filter(([, state]) => state.endsWith(blob)).map(([path]) => path);
    },
    files: [...blobs.keys()],
  };
}

export const short = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);

/** Every test file there is, wherever it is: what Bun takes for one by its name. */
export const testFiles = (tree: Tree) =>
  tree.files.filter((f) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(f)).sort();

/**
 * What a record is only good with and no test can be seen to read: the Bun that
 * ran it, the workflow that made the machine ready, and what wrote it down.
 */
export function setup(root: string, tree: Tree): string {
  // <owner>/<repository>/<path>@<ref>, set by GitHub.
  const workflow = /^[^/]+\/[^/]+\/(.+)@/.exec(process.env.GITHUB_WORKFLOW_REF ?? "")?.[1];
  const own = `${relative(root, import.meta.dir)}/`;
  const parts = tree.files.filter((f) => f === workflow || f.startsWith(own)).sort();
  return short([Bun.version, ...parts.map((p) => `${p} ${tree.state(p)}`)].join("\n"));
}
