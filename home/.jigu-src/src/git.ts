import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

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

export function tryRepoTop(cwd: string): string | null {
  const res = git(cwd, ["rev-parse", "--show-toplevel"]);
  return res.rc === 0 && res.stdout ? resolve(res.stdout) : null;
}

export function currentBranch(top: string): string {
  return git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
}

export function headSha(top: string): string {
  const res = git(top, ["rev-parse", "--verify", "HEAD"]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Cannot resolve HEAD in ${top}`);
  }
  return res.stdout;
}

export function resolveCommitSha(top: string, ref: string): string {
  const res = git(top, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Invalid git ref/commit for --base: ${ref}`);
  }
  return res.stdout;
}

export function tryResolveCommitSha(top: string, ref: string): string | null {
  const res = git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return res.rc === 0 && res.stdout ? res.stdout : null;
}

export function mergeBase(top: string, a: string, b: string): string | null {
  const res = git(top, ["merge-base", a, b]);
  return res.rc === 0 && res.stdout ? res.stdout : null;
}

export function worktreeTreeHash(top: string): string {
  const idxRes = git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (idxRes.rc !== 0) {
    throw new Error(`Cannot locate git index: ${idxRes.stderr}`);
  }
  const realIdx = idxRes.stdout;
  const tmpDir = mkdtempSync(join(tmpdir(), "jigu-idx-"));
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

export function changedFilesBetween(top: string, baseSha: string, targetSha: string): string[] {
  return gitZ(top, ["diff", "--name-only", "--no-renames", "-z", baseSha, targetSha]).toSorted();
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

export function tryCommitTree(top: string, sha: string): string | null {
  const res = git(top, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
  return res.rc === 0 && res.stdout ? res.stdout : null;
}

export function remoteDefaultHead(top: string, remote = "origin"): string | null {
  const res = git(top, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/HEAD^{commit}`]);
  if (res.rc === 0 && res.stdout) return res.stdout;
  if (remote !== "origin") {
    const fallback = git(top, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]);
    if (fallback.rc === 0 && fallback.stdout) return fallback.stdout;
  }
  return null;
}

export function defaultBranchName(top: string, remote = "origin"): string {
  const sym = git(top, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
  if (sym.rc === 0 && sym.stdout) {
    return sym.stdout.replace(new RegExp(`^${remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`), "");
  }
  if (remote !== "origin") {
    const originSym = git(top, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    if (originSym.rc === 0 && originSym.stdout) {
      return originSym.stdout.replace(/^origin\//, "");
    }
  }
  if (git(top, ["show-ref", "--verify", "--quiet", "refs/heads/main"]).rc === 0) return "main";
  if (git(top, ["show-ref", "--verify", "--quiet", "refs/heads/master"]).rc === 0) return "master";
  return "main";
}

export function commonDir(dir: string): string | null {
  const res = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return res.rc === 0 && res.stdout ? resolve(res.stdout) : null;
}

// Runs from older versions may store only the worktree top, so linked worktrees are matched by their common git dir.
export function sameRepository(runRoot: string, top: string, runCommonDir?: string | null): boolean {
  if (resolve(runRoot) === resolve(top)) return true;
  const targetCd = commonDir(top);
  if (!targetCd) return false;
  if (runCommonDir && resolve(runCommonDir) === targetCd) return true;
  const a = commonDir(runRoot);
  return a !== null && a === targetCd;
}

export function treesInRange(top: string, fromExclusive: string, toInclusive: string, maxCount = 2000): string[] {
  const res = git(top, ["log", "--format=%T", "-n", String(maxCount), `${fromExclusive}..${toInclusive}`]);
  if (res.rc !== 0 || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
}

function sanitizeSlugPart(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Extracts a stable lowercase "owner__repo" slug from SSH or HTTPS remote URLs (e.g. git@github.com:Owner/Repo.git).
export function parseRemoteRepoSlug(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let pathPart: string | null = null;
  const scp = /^[^@\s/]+@[^:\s/]+:(.+)$/.exec(trimmed);
  if (scp?.[1]) {
    pathPart = scp[1];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }
  if (!pathPart) return null;
  const parts = pathPart
    .replace(/\\/g, "/")
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length < 2) return null;
  const owner = sanitizeSlugPart(parts[parts.length - 2] ?? "");
  const repo = sanitizeSlugPart(parts[parts.length - 1] ?? "");
  if (!owner || !repo) return null;
  return `${owner}__${repo}`;
}

export function repoExternalSlugs(top: string, remote = "origin"): string[] {
  const slugs: string[] = [];
  const urlRes = git(top, ["remote", "get-url", remote]);
  if (urlRes.rc === 0 && urlRes.stdout) {
    const remoteSlug = parseRemoteRepoSlug(urlRes.stdout);
    if (remoteSlug) slugs.push(remoteSlug);
  }
  const cd = commonDir(top);
  const rootName = cd && basename(cd) === ".git" ? basename(dirname(cd)) : basename(top);
  const dirSlug = sanitizeSlugPart(rootName);
  if (dirSlug && !slugs.includes(dirSlug)) {
    slugs.push(dirSlug);
  }
  return slugs;
}
