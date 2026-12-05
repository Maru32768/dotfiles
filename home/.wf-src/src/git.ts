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

export function changedFilesSince(top: string, baseSha: string): string[] {
  const files = new Set<string>();
  if (baseSha) {
    const d1 = git(top, ["diff", "--name-only", baseSha]);
    if (d1.rc === 0 && d1.stdout) {
      for (const f of d1.stdout.split(/\r?\n/)) {
        if (f.trim()) files.add(f.trim());
      }
    }
  }
  const untracked = git(top, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked.rc === 0 && untracked.stdout) {
    for (const f of untracked.stdout.split(/\r?\n/)) {
      if (f.trim()) files.add(f.trim());
    }
  }
  return [...files].toSorted();
}
