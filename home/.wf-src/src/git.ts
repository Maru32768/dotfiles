import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function git(cwd: string, args: string[]): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { rc: res.status ?? -1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

export function repoTop(cwd: string): string {
  const res = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Not inside a git worktree: ${cwd}`);
  }
  return resolve(res.stdout);
}

export function resolveCommitSha(top: string, ref: string): string {
  const res = git(top, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Invalid git ref/commit for --base: ${ref}`);
  }
  return res.stdout;
}

export function worktreeTreeHash(top: string): string {
  const idxRes = git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (idxRes.rc !== 0) {
    throw new Error(`Cannot locate git index: ${idxRes.stderr}`);
  }
  const realIdx = idxRes.stdout;
  const tmpDir = mkdtempSync(join(tmpdir(), "wf-idx-"));
  const tmpIdx = join(tmpDir, "index");
  try {
    if (existsSync(realIdx)) {
      copyFileSync(realIdx, tmpIdx);
      // Preserve index mtime floored to whole seconds so git's racy-git check still rereads
      // same-second, same-size edits made right after commit.
      const st = statSync(realIdx);
      utimesSync(tmpIdx, Math.floor(st.atimeMs / 1000), Math.floor(st.mtimeMs / 1000));
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
    const add = spawnSync("git", ["-C", top, "-c", "advice.addEmbeddedRepo=false", "add", "-A"], {
      env,
      encoding: "utf8",
    });
    if (add.status !== 0) {
      throw new Error(`git add -A on temp index failed: ${add.stderr}`);
    }
    const wt = spawnSync("git", ["-C", top, "write-tree"], { env, encoding: "utf8" });
    if (wt.status !== 0) {
      throw new Error(`git write-tree failed: ${wt.stderr}`);
    }
    return wt.stdout.trim();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// NUL-separated so quoted or non-ASCII paths come back verbatim; trim() would also eat names' edge spaces.
function gitZ(top: string, args: string[]): string[] {
  const res = spawnSync("git", ["-C", top, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(res.stderr ?? "").trim()}`);
  }
  return (res.stdout ?? "").split("\0").filter((f) => f.length > 0);
}

// --no-renames lists both sides of a move, so `git mv` of a protected file still shows the protected path.
export function changedFilesSince(top: string, baseSha: string): string[] {
  const files = new Set<string>(gitZ(top, ["ls-files", "--others", "--exclude-standard", "-z"]));
  if (baseSha) {
    for (const f of gitZ(top, ["diff", "--name-only", "--no-renames", "-z", baseSha])) files.add(f);
  }
  return [...files].toSorted();
}

export function isAncestor(top: string, ancestorSha: string, descendantRef: string): boolean {
  return git(top, ["merge-base", "--is-ancestor", ancestorSha, descendantRef]).rc === 0;
}

export function commitTree(top: string, sha: string): string {
  const res = git(top, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Cannot resolve the tree of ${sha}`);
  }
  return res.stdout;
}

export function remoteDefaultHead(top: string): string | null {
  const res = git(top, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]);
  return res.rc === 0 && res.stdout ? res.stdout : null;
}

function commonDir(dir: string): string | null {
  const res = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return res.rc === 0 && res.stdout ? resolve(res.stdout) : null;
}

// Runs from older wf versions store only the worktree top, so linked worktrees are matched by their common git dir.
export function sameRepository(runRoot: string, top: string): boolean {
  if (resolve(runRoot) === resolve(top)) return true;
  const a = commonDir(runRoot);
  return a !== null && a === commonDir(top);
}
