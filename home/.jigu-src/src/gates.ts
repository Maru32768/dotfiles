import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import picomatch from "picomatch";
import { sha256 } from "./fingerprint.ts";
import { changedFilesSince, git, gitVerbatim, repoExternalSlugs } from "./git.ts";
import { BUILTIN_INTEGRITY_GATE, RepoGatesConfigSchema, type GateSpec, type RepoGatesConfig } from "./types.ts";

const ENV_BLOCKED_RE =
  /(ECONNREFUSED|EADDRINUSE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|Cannot connect to the Docker daemon|docker daemon is not running|not recognized as an internal or external command|command not found|ENV_BLOCKED:|auth(entication)? expired|token expired)/i;

export function isTestPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  const base = basename(norm);
  return (
    /(^|\/)(tests?|__tests__|e2e|spec|specs)\//.test(norm) ||
    /[._-](test|spec)\.[^/]+$/.test(norm) ||
    /^test_.*\.py$/.test(base) ||
    /(Test|Tests|Spec)\.(java|kt|cs)$/.test(base) ||
    base.endsWith("_test.go")
  );
}

export function isScriptPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  const base = basename(norm);
  return (
    /^(package\.json|Makefile|justfile|Justfile|mise\.toml|Taskfile\.ya?ml|tox\.ini|noxfile\.py)$/.test(base) ||
    /\.(sh|bash|mk)$/.test(norm) ||
    /(^|\/)scripts\//.test(norm) ||
    norm.startsWith(".github/workflows/") ||
    norm === ".jigu/gates.json"
  );
}

function parseRepoConfig(raw: string, where: string, allowLegacyKeys = false): RepoGatesConfig {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${where}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  // When reading a pre-v4 base commit, translate legacy protected_acceptance_tests -> audit_paths so migration commits pass.
  if (allowLegacyKeys && parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
    const obj = { ...(parsedJson as Record<string, unknown>) };
    if ("protected_acceptance_tests" in obj) {
      if (!("audit_paths" in obj)) {
        obj.audit_paths = obj.protected_acceptance_tests;
      }
      delete obj.protected_acceptance_tests;
    }
    parsedJson = obj;
  }
  const result = RepoGatesConfigSchema.safeParse(parsedJson);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid .jigu/gates.json schema: ${details}`);
  }
  return result.data;
}

// Only an absent path means "no config"; a permission or I/O error must not pass for a missing config.
function lstatIfExists(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new Error(`Cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

export function configRoot(): string {
  return resolve(process.env.JIGU_CONFIG_DIR || join(homedir(), ".config", "jigu"));
}

export interface LoadedRepoConfig {
  config: RepoGatesConfig;
  rawHash: string;
  exists: boolean;
  source: "repo" | "external" | "none";
  path: string | null;
}

export function loadRepoConfig(top: string): LoadedRepoConfig {
  const missing: LoadedRepoConfig = { config: {}, rawHash: "none", exists: false, source: "none", path: null };
  const jiguDir = join(top, ".jigu");
  const cfgPath = join(jiguDir, "gates.json");
  // A symlink or junction would let the config live outside the tree that the fingerprint and the base comparison see.
  const dirSt = lstatIfExists(jiguDir);
  if (dirSt) {
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
      throw new Error(`${jiguDir} must be a regular directory`);
    }
    const st = lstatIfExists(cfgPath);
    if (st) {
      if (!st.isFile()) {
        throw new Error(`${cfgPath} must be a regular file`);
      }
      const raw = readFileSync(cfgPath, "utf8");
      return {
        config: parseRepoConfig(raw, cfgPath),
        rawHash: sha256(raw),
        exists: true,
        source: "repo",
        path: cfgPath,
      };
    }
  }

  // Fallback: per-repo external config in ~/.config/jigu/repos/<owner>__<repo>.json (keeps OSS repos clean).
  const reposDir = join(configRoot(), "repos");
  const reposDirSt = lstatIfExists(reposDir);
  if (reposDirSt && reposDirSt.isDirectory()) {
    for (const slug of repoExternalSlugs(top)) {
      const extPath = join(reposDir, `${slug}.json`);
      const extSt = lstatIfExists(extPath);
      if (!extSt) continue;
      if (!extSt.isFile()) {
        throw new Error(`${extPath} must be a regular file`);
      }
      const raw = readFileSync(extPath, "utf8");
      return {
        config: parseRepoConfig(raw, extPath),
        rawHash: sha256(raw),
        exists: true,
        source: "external",
        path: extPath,
      };
    }
  }
  return missing;
}

export type BaseRepoConfig =
  | { status: "missing" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; config: RepoGatesConfig; rawHash: string };

// Throws (exit 2) when git cannot answer, so a read failure never passes for "the base had no config".
export function loadBaseRepoConfig(top: string, baseSha: string): BaseRepoConfig {
  if (git(top, ["rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`]).rc !== 0) {
    throw new Error(`Base commit not available in git object store: ${baseSha}`);
  }
  const ls = git(top, ["ls-tree", baseSha, "--", ".jigu/gates.json"]);
  if (ls.rc !== 0) {
    throw new Error(`Cannot read .jigu/gates.json of base ${baseSha}: ${ls.stderr}`);
  }
  if (!ls.stdout) return { status: "missing" };
  const [mode, type, objectId] = ls.stdout.split(/\s+/);
  if ((mode !== "100644" && mode !== "100755") || type !== "blob" || !objectId) {
    return { status: "invalid", reason: `base .jigu/gates.json is not a regular file (mode ${mode ?? "?"})` };
  }
  // Verbatim: rawHash must equal the working-tree file's hash, trailing newline included.
  const blob = gitVerbatim(top, ["cat-file", "blob", objectId]);
  if (blob.rc !== 0) {
    throw new Error(`Cannot read .jigu/gates.json of base ${baseSha}: ${blob.stderr}`);
  }
  try {
    return {
      status: "ok",
      config: parseRepoConfig(blob.stdout, `${baseSha}:.jigu/gates.json`, true),
      rawHash: sha256(blob.stdout),
    };
  } catch (err) {
    return { status: "invalid", reason: err instanceof Error ? err.message : String(err) };
  }
}

function normExitCodes(codes?: number[]): string {
  return [...new Set(codes ?? [])].toSorted((a, b) => a - b).join(",");
}

export function detectGatesConfigWeakening(
  base: BaseRepoConfig,
  worktree: { config: RepoGatesConfig; exists: boolean; source?: "repo" | "external" | "none" },
): string[] {
  if (base.status === "missing") return [];
  if (base.status === "invalid") return [`base_config_invalid:${base.reason}`];
  if (!worktree.exists || worktree.source === "external") return ["gates_config_deleted"];
  const b = base.config;
  const w = worktree.config;
  const out: string[] = [];
  const compare = (
    kind: string,
    bg: { name: string; cmd: string[]; envBlockedExitCodes?: number[] },
    wg: { cmd: string[]; envBlockedExitCodes?: number[] } | undefined,
  ): boolean => {
    if (!wg) {
      out.push(`${kind}_removed:${bg.name}`);
      return false;
    }
    if (JSON.stringify(wg.cmd) !== JSON.stringify(bg.cmd)) out.push(`${kind}_cmd_changed:${bg.name}`);
    if (normExitCodes(wg.envBlockedExitCodes) !== normExitCodes(bg.envBlockedExitCodes)) {
      out.push(`${kind}_env_codes_changed:${bg.name}`);
    }
    return true;
  };
  for (const bg of b.default_gates ?? []) {
    compare(
      "default_gate",
      bg,
      (w.default_gates ?? []).find((g) => g.name === bg.name),
    );
  }
  for (const ba of b.path_addons ?? []) {
    const wa = (w.path_addons ?? []).find((a) => a.name === ba.name);
    if (compare("path_addon", ba, wa) && wa && ba.patterns.some((p) => !wa.patterns.includes(p))) {
      out.push(`path_addon_patterns_reduced:${ba.name}`);
    }
  }
  for (const bp of b.audit_paths ?? []) {
    if (!(w.audit_paths ?? []).includes(bp)) out.push(`audit_path_removed:${bp}`);
  }
  const baseIgnores = new Set(b.integrity?.ignore_paths ?? []);
  for (const wi of w.integrity?.ignore_paths ?? []) {
    if (!baseIgnores.has(wi)) out.push(`integrity_ignore_added:${wi}`);
  }
  return out;
}

export function matchesAny(filePath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const norm = filePath.replace(/\\/g, "/");
  const isMatch = picomatch(patterns, { dot: true });
  return isMatch(norm);
}

export function parseCmdArg(spec: string): GateSpec {
  const eq = spec.indexOf("=");
  if (eq <= 0) {
    throw new Error(`Invalid --cmd format (expected name=command): ${spec}`);
  }
  const name = spec.slice(0, eq).trim();
  const cmdStr = spec.slice(eq + 1).trim();
  if (!cmdStr) {
    throw new Error(`Empty command in --cmd: ${spec}`);
  }
  if (name === BUILTIN_INTEGRITY_GATE) {
    throw new Error(`Reserved gate name: ${BUILTIN_INTEGRITY_GATE}`);
  }
  return { name, cmd: [cmdStr], kind: "cli" };
}

export interface ResolvedGates {
  gates: GateSpec[];
  gateDefHash: string;
  worktree: LoadedRepoConfig;
  baseLoad: BaseRepoConfig;
  auditPaths: string[];
  integrityIgnorePaths: string[];
}

export function resolveGates(top: string, baseSha: string, cliCmds: string[]): ResolvedGates {
  const worktree = loadRepoConfig(top);
  const { config, rawHash } = worktree;
  const baseLoad = loadBaseRepoConfig(top, baseSha);
  const changed = changedFilesSince(top, baseSha);
  const gates: GateSpec[] = [];

  for (const g of config.default_gates ?? []) {
    gates.push({ name: g.name, cmd: g.cmd, kind: "default", envBlockedExitCodes: g.envBlockedExitCodes });
  }
  for (const addon of config.path_addons ?? []) {
    if (changed.some((f) => matchesAny(f, addon.patterns))) {
      gates.push({
        name: addon.name,
        cmd: addon.cmd,
        kind: "addon",
        envBlockedExitCodes: addon.envBlockedExitCodes,
      });
    }
  }
  for (const c of cliCmds) {
    gates.push(parseCmdArg(c));
  }

  const seen = new Set<string>();
  for (const g of gates) {
    if (g.name === BUILTIN_INTEGRITY_GATE) throw new Error(`Reserved gate name: ${BUILTIN_INTEGRITY_GATE}`);
    if (seen.has(g.name)) throw new Error(`Duplicate gate name: ${g.name}`);
    seen.add(g.name);
  }

  // Merge base and worktree audit_paths so a worktree edit cannot silently drop an audited pattern.
  const baseAudit = baseLoad.status === "ok" ? (baseLoad.config.audit_paths ?? []) : [];
  const worktreeAudit = config.audit_paths ?? [];
  const auditPaths = [...new Set([...baseAudit, ...worktreeAudit])];

  // Only honor ignore_paths already committed in base (or external config) so new ignores in the diff cannot bypass integrity.
  const integrityIgnorePaths =
    baseLoad.status === "ok"
      ? (baseLoad.config.integrity?.ignore_paths ?? [])
      : worktree.source === "external"
        ? (config.integrity?.ignore_paths ?? [])
        : [];

  const gateDefHash = sha256(
    JSON.stringify({
      repoConfigHash: rawHash,
      resolvedGates: [
        { name: BUILTIN_INTEGRITY_GATE, cmd: ["builtin:integrity"], kind: "builtin" },
        ...gates.map((g) => ({ name: g.name, cmd: g.cmd, kind: g.kind })),
      ],
    }),
  );

  return { gates, gateDefHash, worktree, baseLoad, auditPaths, integrityIgnorePaths };
}

function gateTimeoutMs(): number {
  const raw = Number.parseInt(process.env.JIGU_GATE_TIMEOUT_MS || "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

function winQuoteArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function winGradleWrapper(command: string, cwd: string, shell: boolean): string {
  // シェルに渡す文字列を引数に分解すると、引用符やリダイレクトの意味が変わる。
  const token = shell ? /^[ \t]*("[^"\r\n]+"|[^\s"&|<>^()]+)(?=$|[\s&|<>])/.exec(command)?.[1] : command;
  if (!token) return command;
  const path = shell && token.startsWith('"') ? token.slice(1, -1) : token;
  if (!/(?:^|[\\/])gradlew$/i.test(path)) return command;
  const bat = `${path}.bat`;
  if (!existsSync(resolve(cwd, bat))) return command;
  return command.replace(path, () => bat.replaceAll("/", "\\"));
}

function shouldRetryViaWinShell(first: string, cwd: string, errCode: string | null): boolean {
  if (process.platform !== "win32") return false;
  if (errCode !== "ENOENT" && errCode !== "EINVAL") return false;
  if (/\.(cmd|bat)$/i.test(first)) return true;
  if (existsSync(resolve(cwd, `${first}.bat`)) || existsSync(resolve(cwd, `${first}.cmd`))) return true;
  const whereRes = spawnSync("where.exe", [first], { encoding: "utf8" });
  if (whereRes.status !== 0) return false;
  return (whereRes.stdout ?? "").split(/\r?\n/).some((line) => /\.(cmd|bat)$/i.test(line.trim()));
}

export function runShellOrExec(
  cmd: string[],
  cwd: string,
  artDir: string,
  baseSha: string,
): { rc: number; stdout: string; stderr: string; durationMs: number; spawnErrorCode: string | null } {
  const expanded = cmd.map((part) => part.replaceAll("{artifacts_dir}", artDir).replaceAll("{base_sha}", baseSha));
  const opts = { cwd, encoding: "utf8" as const, timeout: gateTimeoutMs(), maxBuffer: 64 * 1024 * 1024 };
  const t0 = Date.now();
  let first = expanded[0] ?? "";
  if (process.platform === "win32") first = winGradleWrapper(first, cwd, expanded.length === 1);
  let res =
    expanded.length === 1
      ? spawnSync(first, { ...opts, shell: true })
      : spawnSync(first, expanded.slice(1), { ...opts, shell: false });
  let errCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  if (expanded.length > 1 && shouldRetryViaWinShell(first, cwd, errCode)) {
    const line = [first, ...expanded.slice(1)].map(winQuoteArg).join(" ");
    res = spawnSync(line, { ...opts, shell: true });
    errCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  }
  const durationMs = Date.now() - t0;
  let rc: number;
  if (res.error) {
    rc = errCode === "ENOENT" || errCode === "EACCES" ? 127 : 124;
  } else {
    rc = res.status ?? 1;
  }
  const stderr = (res.stderr ?? "") + (res.error ? `\n${res.error.message}` : "");
  return { rc, stdout: res.stdout ?? "", stderr, durationMs, spawnErrorCode: errCode };
}

export function classifyFailure(
  rc: number,
  stderr: string,
  spawnErrorCode: string | null,
  envBlockedCodes?: number[],
): "ENV_BLOCKED" | "TEST_FAILED" {
  // Timeouts and buffer overflows must consume retries rather than stalling as ENV_BLOCKED
  if (spawnErrorCode && spawnErrorCode !== "ENOENT" && spawnErrorCode !== "EACCES") {
    return "TEST_FAILED";
  }
  if (envBlockedCodes?.includes(rc)) return "ENV_BLOCKED";
  if (rc === 126 || rc === 127) return "ENV_BLOCKED";
  const stderrTail = stderr.split(/\r?\n/).slice(-20).join("\n");
  if (ENV_BLOCKED_RE.test(stderrTail)) return "ENV_BLOCKED";
  return "TEST_FAILED";
}
