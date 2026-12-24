import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function git(cwd: string, args: string[]): { rc: number; stdout: string; stderr: string } {
  const res = gitVerbatim(cwd, args);
  return { ...res, stdout: res.stdout.trim() };
}

export function gitVerbatim(cwd: string, args: string[]): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { rc: res.status ?? -1, stdout: res.stdout ?? "", stderr: (res.stderr ?? "").trim() };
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

export function resolveDefaultBaseSha(top: string, head: string): string {
  const remoteHead = remoteDefaultHead(top);
  if (remoteHead) {
    return mergeBase(top, head, remoteHead) ?? head;
  }
  const defBranch = defaultBranchName(top);
  const localDef = tryResolveCommitSha(top, `refs/heads/${defBranch}`);
  if (localDef && localDef !== head) {
    return mergeBase(top, head, localDef) ?? head;
  }
  return head;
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

export function untrackedFiles(top: string): string[] {
  return gitZ(top, ["ls-files", "--others", "--exclude-standard", "-z"]);
}

// --no-renames lists both sides of a move so moved test/config files remain visible under both paths.
export function changedFilesSince(top: string, baseSha: string): string[] {
  const files = new Set<string>(untrackedFiles(top));
  if (baseSha) {
    for (const f of gitZ(top, ["diff", "--name-only", "--no-renames", "-z", baseSha])) files.add(f);
  }
  return [...files].toSorted();
}

export function changedFilesBetween(top: string, baseSha: string, targetSha: string): string[] {
  return gitZ(top, ["diff", "--name-only", "--no-renames", "-z", baseSha, targetSha]).toSorted();
}

export interface FileDiffStat {
  path: string;
  status: "A" | "M" | "D";
  additions: number;
  deletions: number;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function readUntrackedTextLines(top: string, relPath: string): string[] | null {
  const abs = join(top, relPath);
  try {
    const st = statSync(abs);
    if (!st.isFile()) return null;
    const buf = readFileSync(abs);
    if (buf.length === 0) return [];
    if (isBinaryBuffer(buf)) return null;
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  } catch {
    return null;
  }
}

export function diffFileStatsSince(top: string, baseSha: string): FileDiffStat[] {
  const statusMap = new Map<string, "A" | "M" | "D">();
  const nsRes = spawnSync(
    "git",
    ["-C", top, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", baseSha],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (nsRes.status !== 0) {
    throw new Error(`git diff --name-status failed: ${(nsRes.stderr ?? "").trim()}`);
  }
  const nsTokens = (nsRes.stdout ?? "").split("\0");
  for (let i = 0; i + 1 < nsTokens.length; i += 2) {
    const rawCode = nsTokens[i] ?? "";
    const filePath = nsTokens[i + 1] ?? "";
    if (!rawCode || !filePath) continue;
    const code = rawCode[0];
    const mapped: "A" | "M" | "D" = code === "A" ? "A" : code === "D" ? "D" : "M";
    statusMap.set(filePath, mapped);
  }

  const statMap = new Map<string, { additions: number; deletions: number }>();
  const numRes = spawnSync(
    "git",
    ["-C", top, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", baseSha],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (numRes.status !== 0) {
    throw new Error(`git diff --numstat failed: ${(numRes.stderr ?? "").trim()}`);
  }
  for (const token of (numRes.stdout ?? "").split("\0")) {
    if (!token) continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(token);
    if (!m) continue;
    const additions = m[1] === "-" ? 0 : Number.parseInt(m[1] ?? "0", 10);
    const deletions = m[2] === "-" ? 0 : Number.parseInt(m[2] ?? "0", 10);
    const filePath = m[3] ?? "";
    statMap.set(filePath, { additions, deletions });
  }

  for (const rel of untrackedFiles(top)) {
    if (statusMap.has(rel)) continue;
    statusMap.set(rel, "A");
    const lines = readUntrackedTextLines(top, rel);
    statMap.set(rel, { additions: lines ? lines.length : 0, deletions: 0 });
  }

  const out: FileDiffStat[] = [];
  for (const [path, status] of [...statusMap.entries()].toSorted((a, b) => a[0].localeCompare(b[0]))) {
    const counts = statMap.get(path) ?? { additions: 0, deletions: 0 };
    out.push({ path, status, additions: counts.additions, deletions: counts.deletions });
  }
  return out;
}

export interface DiffLineChange {
  path: string;
  sign: "+" | "-";
  line: string;
}

function parseUnifiedZeroDiff(raw: string): DiffLineChange[] {
  const out: DiffLineChange[] = [];
  let inHeader = false;
  let oldPath = "";
  let curPath = "";
  for (const rawLine of raw.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      inHeader = true;
      oldPath = "";
      curPath = "";
      continue;
    }
    if (inHeader && rawLine.startsWith("--- ")) {
      oldPath = rawLine.slice(4).replace(/\t.*$/, "").replace(/^a\//, "");
      continue;
    }
    if (inHeader && rawLine.startsWith("+++ ")) {
      curPath = rawLine.slice(4).replace(/\t.*$/, "").replace(/^b\//, "");
      if (curPath === "/dev/null") curPath = oldPath;
      continue;
    }
    if (rawLine.startsWith("@@")) {
      inHeader = false;
      continue;
    }
    if (inHeader || !curPath) continue;
    if (rawLine.startsWith("+") || rawLine.startsWith("-")) {
      out.push({ path: curPath, sign: rawLine[0] as "+" | "-", line: rawLine.slice(1) });
    }
  }
  return out;
}

export function diffLineChangesSince(top: string, baseSha: string): DiffLineChange[] {
  const res = spawnSync(
    "git",
    [
      "-C",
      top,
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "-U0",
      baseSha,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`git diff -U0 failed: ${(res.stderr ?? "").trim()}`);
  }
  const out = parseUnifiedZeroDiff(res.stdout ?? "");

  for (const rel of untrackedFiles(top)) {
    const lines = readUntrackedTextLines(top, rel);
    if (!lines) continue;
    for (const line of lines) {
      out.push({ path: rel, sign: "+", line });
    }
  }
  return out;
}

export function diffLineChangesBetween(top: string, baseSha: string, targetSha: string): DiffLineChange[] {
  const res = spawnSync(
    "git",
    [
      "-C",
      top,
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "-U0",
      baseSha,
      targetSha,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`git diff -U0 ${baseSha} ${targetSha} failed: ${(res.stderr ?? "").trim()}`);
  }
  return parseUnifiedZeroDiff(res.stdout ?? "");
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
  const defBranch = defaultBranchName(top, remote);
  const candidates = [
    `refs/remotes/${remote}/HEAD`,
    `refs/remotes/${remote}/${defBranch}`,
    `refs/remotes/${remote}/main`,
    `refs/remotes/${remote}/master`,
  ];
  if (remote !== "origin") {
    candidates.push("refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master");
  }
  for (const ref of candidates) {
    const res = git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (res.rc === 0 && res.stdout) return res.stdout;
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

export function sameRepository(runRoot: string, top: string, runCommonDir?: string | null): boolean {
  if (resolve(runRoot) === resolve(top)) return true;
  const targetCd = commonDir(top);
  if (!targetCd) return false;
  if (runCommonDir && resolve(runCommonDir) === targetCd) return true;
  const a = commonDir(runRoot);
  return a !== null && a === targetCd;
}

function sanitizeSlugPart(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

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
