#!/usr/bin/env node
/**
 * wf - Deterministic pre-landing quality gate & evidence harness (Wave 1 Core MVP).
 * Zero external dependencies: runs natively on Node 26+ using `node:sqlite`.
 *
 * State DB: ~/.local/state/wf/wf.sqlite (override with WF_STATE_DIR)
 * Artifacts: ~/.local/state/wf/runs/<run_id>/artifacts/
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, platform, arch, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

type RunStatus = "RUNNING" | "GATED" | "BLOCKED" | "WAITING_HUMAN" | "READY_TO_LAND" | "LANDED" | "ABORTED";
type GateOutcome = "PASS" | "TEST_FAILED" | "ENV_BLOCKED" | "FLAKY_WARNING";

interface GateSpec {
  name: string;
  cmd: string[];
  kind?: "default" | "addon" | "cli";
  envBlockedExitCodes?: number[];
}

interface PathAddonSpec {
  name: string;
  patterns: string[];
  cmd: string[];
  envBlockedExitCodes?: number[];
}

interface RepoGatesConfig {
  default_gates?: GateSpec[];
  path_addons?: PathAddonSpec[];
  protected_acceptance_tests?: string[];
}

interface RunRow {
  run_id: string;
  stack_id: string | null;
  repo_root: string;
  branch: string;
  base_sha: string;
  status: RunStatus;
  spec_path: string | null;
  spec_hash: string;
  gate_def_hash: string;
  risk: string;
  retry_count: number;
  max_retries: number;
  owner_pid: number;
  created_at: string;
  updated_at: string;
}

const VALID_STATUSES: Set<string> = new Set([
  "RUNNING",
  "GATED",
  "BLOCKED",
  "WAITING_HUMAN",
  "READY_TO_LAND",
  "LANDED",
  "ABORTED",
]);

const ENV_BLOCKED_RE =
  /(ECONNREFUSED|EADDRINUSE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|Cannot connect to the Docker daemon|docker daemon is not running|not recognized as an internal or external command|command not found|ENV_BLOCKED:|auth(entication)? expired|token expired)/i;

const LOCK_CANDIDATES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "go.sum",
  "mise.lock",
];

function stateRoot(): string {
  return resolve(process.env.WF_STATE_DIR || join(homedir(), ".local", "state", "wf"));
}

function artifactsDir(runId: string): string {
  const dir = join(stateRoot(), "runs", runId, "artifacts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function openDb(): DatabaseSync {
  const root = stateRoot();
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, "wf.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      stack_id TEXT,
      repo_root TEXT NOT NULL,
      branch TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      status TEXT NOT NULL,
      spec_path TEXT,
      spec_hash TEXT NOT NULL,
      gate_def_hash TEXT NOT NULL,
      risk TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      owner_pid INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gate_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(run_id),
      gate_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      cmd_json TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      input_fingerprint TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      artifact_path TEXT,
      duration_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(run_id),
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

function inTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function git(cwd: string, args: string[]): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { rc: res.status ?? -1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

function repoTop(cwd: string): string {
  const res = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Not inside a git worktree: ${cwd}`);
  }
  return resolve(res.stdout);
}

/**
 * Compute git tree hash of the live worktree (tracked + non-ignored untracked) without mutating real index.
 */
function worktreeTreeHash(top: string): string {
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
      // Preserve index mtime (floored to whole seconds so it never rounds up across a second boundary)
      // so git's racy-git check still rereads same-second, same-size edits made right after commit.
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

function fileHashOrNone(filePath: string | null): string {
  if (!filePath) return "none";
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Referenced file does not exist: ${abs}`);
  }
  return sha256(readFileSync(abs));
}

function lockfilesHash(top: string): string {
  const parts: string[] = [];
  for (const name of LOCK_CANDIDATES) {
    const p = join(top, name);
    if (existsSync(p)) {
      parts.push(`${name}:${sha256(readFileSync(p))}`);
    }
  }
  return parts.length ? sha256(parts.join("\n")) : "none";
}

function loadRepoConfig(top: string): { config: RepoGatesConfig; rawHash: string } {
  const cfgPath = join(top, ".wf", "gates.json");
  if (!existsSync(cfgPath)) {
    return { config: {}, rawHash: "none" };
  }
  const raw = readFileSync(cfgPath, "utf8");
  return { config: JSON.parse(raw) as RepoGatesConfig, rawHash: sha256(raw) };
}

function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, "/");
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const c = norm[i];
    if (c === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  re += "$";
  return new RegExp(re);
}

function matchesAny(filePath: string, patterns: string[]): boolean {
  const norm = filePath.replace(/\\/g, "/");
  return patterns.some((pat) => globToRegExp(pat).test(norm));
}

function changedFilesSince(top: string, baseSha: string): string[] {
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
  return [...files].sort();
}

function computeInputFingerprint(
  treeHash: string,
  baseSha: string,
  specHash: string,
  gateDefHash: string,
  lockHash: string,
): string {
  const payload = JSON.stringify({
    tree: treeHash,
    base: baseSha,
    spec: specHash,
    gates: gateDefHash,
    locks: lockHash,
    env: { platform: platform(), arch: arch(), node: process.version },
  });
  return sha256(payload);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function recordEvent(db: DatabaseSync, runId: string, eventType: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events(run_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)").run(
    runId,
    eventType,
    JSON.stringify(payload),
    nowIso(),
  );
}

function getRun(db: DatabaseSync, runId: string): RunRow | undefined {
  return db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
}

function latestRunForRepo(db: DatabaseSync, top: string, branch: string): RunRow | undefined {
  return db
    .prepare("SELECT * FROM runs WHERE repo_root = ? AND branch = ? ORDER BY created_at DESC LIMIT 1")
    .get(top, branch) as RunRow | undefined;
}

function parseFlags(argv: string[]): { pos: string[]; flags: Record<string, string[]>; bools: Set<string> } {
  const pos: string[] = [];
  const flags: Record<string, string[]> = {};
  const bools = new Set<string>();
  const boolFlags = new Set(["--json", "--approve-acceptance-change", "--help", "-h"]);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (boolFlags.has(tok)) {
      bools.add(tok);
    } else if (tok.startsWith("--") && i + 1 < argv.length) {
      const val = argv[++i];
      if (!flags[tok]) flags[tok] = [];
      flags[tok].push(val);
    } else {
      pos.push(tok);
    }
  }
  return { pos, flags, bools };
}

function firstFlag(flags: Record<string, string[]>, name: string): string | undefined {
  return flags[name]?.[0];
}

function parseCmdArg(spec: string): GateSpec {
  const eq = spec.indexOf("=");
  if (eq <= 0) {
    throw new Error(`Invalid --cmd format (expected name=command): ${spec}`);
  }
  const name = spec.slice(0, eq).trim();
  const cmdStr = spec.slice(eq + 1).trim();
  return { name, cmd: [cmdStr], kind: "cli" };
}

function resolveGates(top: string, baseSha: string, cliCmds: string[]): { gates: GateSpec[]; gateDefHash: string; protectedPatterns: string[] } {
  const { config, rawHash } = loadRepoConfig(top);
  const changed = changedFilesSince(top, baseSha);
  const gates: GateSpec[] = [];

  // Default gates are ALWAYS included (path rules can only add, never subtract)
  for (const g of config.default_gates ?? []) {
    gates.push({ ...g, kind: "default" });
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

  const gateDefHash = sha256(
    JSON.stringify({
      repoConfigHash: rawHash,
      resolvedGates: gates.map((g) => ({ name: g.name, cmd: g.cmd, kind: g.kind })),
    }),
  );
  return { gates, gateDefHash, protectedPatterns: config.protected_acceptance_tests ?? [] };
}

function resolveCommitSha(top: string, ref: string): string {
  const res = git(top, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (res.rc !== 0 || !res.stdout) {
    throw new Error(`Invalid git ref/commit for --base: ${ref}`);
  }
  return res.stdout;
}

function insertRunRecord(
  db: DatabaseSync,
  cwd: string,
  flags: Record<string, string[]>,
): { run_id: string; status: RunStatus; repo_root: string; branch: string; base_sha: string; spec_hash: string; gate_def_hash: string } {
  const top = repoTop(cwd);
  const branch = git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
  const head = git(top, ["rev-parse", "HEAD"]).stdout;
  const rawBase = firstFlag(flags, "--base");
  const baseSha = rawBase ? resolveCommitSha(top, rawBase) : head;
  const runId = firstFlag(flags, "--run-id") || `${branch.replace(/[^a-zA-Z0-9._-]/g, "-")}-${randomBytes(4).toString("hex")}`;
  const stackId = firstFlag(flags, "--stack") || null;
  const risk = firstFlag(flags, "--risk") || "medium";
  const maxRetries = Number.parseInt(firstFlag(flags, "--max-retries") || "3", 10);
  const specPath = firstFlag(flags, "--spec") ? resolve(cwd, firstFlag(flags, "--spec")!) : null;
  const specHash = fileHashOrNone(specPath);
  const { gateDefHash } = resolveGates(top, baseSha, flags["--cmd"] ?? []);
  const ts = nowIso();
  inTx(db, () => {
    db.prepare(
      `INSERT INTO runs(run_id, stack_id, repo_root, branch, base_sha, status, spec_path, spec_hash, gate_def_hash, risk, retry_count, max_retries, owner_pid, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, 0, ?, 0, ?, ?)`,
    ).run(runId, stackId, top, branch, baseSha, specPath, specHash, gateDefHash, risk, maxRetries, ts, ts);
    recordEvent(db, runId, "INIT", { repo_root: top, branch, base_sha: baseSha, risk, max_retries: maxRetries, spec_path: specPath });
  });
  return { run_id: runId, status: "RUNNING", repo_root: top, branch, base_sha: baseSha, spec_hash: specHash, gate_def_hash: gateDefHash };
}

function cmdInit(cwd: string, flags: Record<string, string[]>, asJson: boolean): number {
  const db = openDb();
  try {
    const out = insertRunRecord(db, cwd, flags);
    console.log(asJson ? JSON.stringify(out, null, 2) : `Initialized run ${out.run_id} (status=RUNNING, base=${out.base_sha.slice(0, 8)})`);
    return 0;
  } finally {
    db.close();
  }
}

const MAX_CONSECUTIVE_ENV_BLOCKED = 5;

function gateTimeoutMs(): number {
  const raw = Number.parseInt(process.env.WF_GATE_TIMEOUT_MS || "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

function runShellOrExec(
  cmd: string[],
  cwd: string,
  artDir: string,
): { rc: number; stdout: string; stderr: string; durationMs: number; spawnErrorCode: string | null } {
  const expanded = cmd.map((part) => part.replaceAll("{artifacts_dir}", artDir));
  const opts = { cwd, encoding: "utf8" as const, timeout: gateTimeoutMs(), maxBuffer: 64 * 1024 * 1024 };
  const t0 = Date.now();
  const res =
    expanded.length === 1
      ? spawnSync(expanded[0], { ...opts, shell: true })
      : spawnSync(expanded[0], expanded.slice(1), { ...opts, shell: false });
  const durationMs = Date.now() - t0;
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  let rc: number;
  if (res.error) {
    rc = errCode === "ENOENT" || errCode === "EACCES" ? 127 : 124;
  } else {
    rc = res.status ?? 1;
  }
  const stderr = (res.stderr ?? "") + (res.error ? `\n${res.error.message}` : "");
  return { rc, stdout: res.stdout ?? "", stderr, durationMs, spawnErrorCode: errCode };
}

function classifyFailure(
  rc: number,
  stderr: string,
  spawnErrorCode: string | null,
  envBlockedCodes?: number[],
): "ENV_BLOCKED" | "TEST_FAILED" {
  // Timeouts and buffer overflows are real gate failures that must consume retries
  if (spawnErrorCode && spawnErrorCode !== "ENOENT" && spawnErrorCode !== "EACCES") {
    return "TEST_FAILED";
  }
  if (envBlockedCodes?.includes(rc)) return "ENV_BLOCKED";
  if (rc === 126 || rc === 127) return "ENV_BLOCKED";
  const stderrTail = stderr.split(/\r?\n/).slice(-20).join("\n");
  if (ENV_BLOCKED_RE.test(stderrTail)) return "ENV_BLOCKED";
  return "TEST_FAILED";
}

function cmdGate(cwd: string, flags: Record<string, string[]>, bools: Set<string>): number {
  const asJson = bools.has("--json");
  const approveAcceptance = bools.has("--approve-acceptance-change");
  const top = repoTop(cwd);
  const branch = git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
  const head = git(top, ["rev-parse", "HEAD"]).stdout;
  const db = openDb();

  try {
    let run: RunRow | undefined;
    const reqRunId = firstFlag(flags, "--run-id");
    if (reqRunId) {
      run = getRun(db, reqRunId);
      if (!run) throw new Error(`Unknown run_id: ${reqRunId}`);
    } else {
      run = latestRunForRepo(db, top, branch);
    }

    let autoInitialized = false;
    if (!run) {
      const created = insertRunRecord(db, cwd, flags);
      run = getRun(db, created.run_id)!;
      autoInitialized = true;
    }

    // Claim active execution lock atomically: reject live concurrent owner, recover dead crashed owner
    let lockClaimed = false;
    inTx(db, () => {
      const fresh = getRun(db, run!.run_id)!;
      if (fresh.owner_pid > 0 && fresh.owner_pid !== process.pid) {
        if (isPidAlive(fresh.owner_pid)) {
          throw new Error(`Another wf gate process (pid=${fresh.owner_pid}) is already running for run ${fresh.run_id}.`);
        }
        recordEvent(db, fresh.run_id, "RECOVERED_STALE_OWNER", { previous_pid: fresh.owner_pid, new_pid: process.pid });
      }
      db.prepare("UPDATE runs SET owner_pid = ?, updated_at = ? WHERE run_id = ?").run(process.pid, nowIso(), fresh.run_id);
      lockClaimed = true;
    });

    try {

    // Block whenever retry budget is exhausted, regardless of status manipulation
    if (run.retry_count >= run.max_retries) {
      const msg = {
        run_id: run.run_id,
        status: run.status,
        reason: "retry_limit_reached",
        retry_count: run.retry_count,
        max_retries: run.max_retries,
      };
      console.log(asJson ? JSON.stringify(msg, null, 2) : `BLOCKED: run ${run.run_id} reached max retries (${run.retry_count}/${run.max_retries}). Reset state explicitly after human review.`);
      return 3;
    }

    const reqBase = firstFlag(flags, "--base");
    if (reqBase && resolveCommitSha(top, reqBase) !== run.base_sha) {
      throw new Error(`Cannot override --base on existing run ${run.run_id} (fixed base_sha=${run.base_sha}). Start a new run with wf init if base changed.`);
    }
    const baseSha = run.base_sha;
    const specPath = firstFlag(flags, "--spec") ? resolve(cwd, firstFlag(flags, "--spec")!) : run.spec_path;
    const specHash = fileHashOrNone(specPath);
    const { gates, gateDefHash, protectedPatterns } = resolveGates(top, baseSha, flags["--cmd"] ?? []);

    if (gates.length === 0) {
      throw new Error("No gates defined. Add .wf/gates.json or pass --cmd name=command.");
    }

    // Protected acceptance test check (only protects explicitly configured acceptance tests; helper unit tests remain editable)
    const changed = changedFilesSince(top, baseSha);
    const touchedAcceptance = protectedPatterns.length > 0 ? changed.filter((f) => matchesAny(f, protectedPatterns)) : [];
    const initialTree = worktreeTreeHash(top);
    if (touchedAcceptance.length > 0 && !approveAcceptance) {
      inTx(db, () => {
        db.prepare("UPDATE runs SET status = 'WAITING_HUMAN', updated_at = ? WHERE run_id = ?").run(nowIso(), run!.run_id);
        recordEvent(db, run!.run_id, "PROTECTED_ACCEPTANCE_MODIFIED", { files: touchedAcceptance });
      });
      const out = {
        run_id: run.run_id,
        status: "WAITING_HUMAN",
        reason: "protected_acceptance_tests_modified",
        files: touchedAcceptance,
      };
      console.log(
        asJson
          ? JSON.stringify(out, null, 2)
          : `WAITING_HUMAN: protected acceptance tests modified (${touchedAcceptance.join(", ")}). Re-run with --approve-acceptance-change after human approval.`,
      );
      return 4;
    }
    if (touchedAcceptance.length > 0 && approveAcceptance) {
      inTx(db, () => {
        recordEvent(db, run!.run_id, "ACCEPTANCE_APPROVED", { base_sha: baseSha, tree: initialTree, files: touchedAcceptance });
      });
    }

    const lockHash = lockfilesHash(top);
    const artDir = artifactsDir(run.run_id);
    const results: Array<{
      gate: string;
      kind: string;
      exit_code: number;
      outcome: GateOutcome;
      input_fingerprint: string;
      duration_ms: number;
      artifact_path: string;
    }> = [];

    let anyTestFailed = false;
    let anyEnvBlocked = false;
    let anyFlaky = false;

    for (const g of gates) {
      const beforeTree = worktreeTreeHash(top);
      const beforeFp = computeInputFingerprint(beforeTree, baseSha, specHash, gateDefHash, lockHash);
      const exec = runShellOrExec(g.cmd, top, artDir);
      const afterTree = worktreeTreeHash(top);
      const mutatedWorktree = afterTree !== beforeTree;
      const recordedFp = mutatedWorktree ? `${beforeFp}>${computeInputFingerprint(afterTree, baseSha, specHash, gateDefHash, lockHash)}` : beforeFp;

      const logFile = join(artDir, `gate-${g.name.replace(/[^a-zA-Z0-9._-]/g, "_")}-${Date.now()}.log`);
      writeFileSync(logFile, `CMD: ${JSON.stringify(g.cmd)}\nEXIT: ${exec.rc}\n--- STDOUT ---\n${exec.stdout}\n--- STDERR ---\n${exec.stderr}\n`, "utf8");

      let outcome: GateOutcome;
      if (mutatedWorktree) {
        outcome = "TEST_FAILED";
        anyTestFailed = true;
      } else if (exec.rc === 0) {
        // Distinguish ENV_BLOCKED recovery (normal PASS) from TEST_FAILED recovery on identical fingerprint (FLAKY_WARNING)
        const prevFail = db
          .prepare(
            "SELECT 1 FROM gate_results WHERE run_id = ? AND gate_name = ? AND input_fingerprint = ? AND outcome = 'TEST_FAILED' LIMIT 1",
          )
          .get(run.run_id, g.name, beforeFp);
        if (prevFail) {
          outcome = "FLAKY_WARNING";
          anyFlaky = true;
        } else {
          outcome = "PASS";
        }
      } else {
        const cls = classifyFailure(exec.rc, exec.stderr, exec.spawnErrorCode, g.envBlockedExitCodes);
        outcome = cls;
        if (cls === "ENV_BLOCKED") anyEnvBlocked = true;
        else anyTestFailed = true;
      }

      inTx(db, () => {
        db.prepare(
          `INSERT INTO gate_results(run_id, gate_name, kind, cmd_json, exit_code, outcome, input_fingerprint, head_sha, artifact_path, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          run!.run_id,
          g.name,
          g.kind || "default",
          JSON.stringify(g.cmd),
          exec.rc,
          outcome,
          recordedFp,
          head,
          logFile,
          exec.durationMs,
          nowIso(),
        );
        if (outcome === "FLAKY_WARNING") {
          recordEvent(db, run!.run_id, "FRICTION", { kind: "FLAKY_WARNING", gate: g.name, input_fingerprint: beforeFp });
        } else if (outcome === "ENV_BLOCKED") {
          recordEvent(db, run!.run_id, "FRICTION", { kind: "ENV_BLOCKED", gate: g.name, exit_code: exec.rc });
        } else if (mutatedWorktree) {
          recordEvent(db, run!.run_id, "WORKTREE_MUTATED_DURING_GATE", { gate: g.name });
        }
      });

      results.push({
        gate: g.name,
        kind: g.kind || "default",
        exit_code: exec.rc,
        outcome,
        input_fingerprint: recordedFp,
        duration_ms: exec.durationMs,
        artifact_path: logFile,
      });
    }

    // Update run state atomically in single transaction
    let nextStatus: RunStatus;
    let nextRetry = run.retry_count;
    let frictionHint: string | null = null;

    if (anyEnvBlocked && !anyTestFailed) {
      // ENV_BLOCKED does not consume retry budget, but consecutive blocks still cap out to WAITING_HUMAN
      const recentSummaries = db
        .prepare("SELECT payload_json FROM events WHERE run_id = ? AND event_type = 'GATE_SUMMARY' ORDER BY id DESC LIMIT ?")
        .all(run.run_id, MAX_CONSECUTIVE_ENV_BLOCKED) as Array<{ payload_json: string }>;
      let consecutiveBlocked = 1;
      for (const row of recentSummaries) {
        try {
          const p = JSON.parse(row.payload_json) as { status?: string };
          if (p.status === "BLOCKED") consecutiveBlocked += 1;
          else break;
        } catch {
          break;
        }
      }
      if (consecutiveBlocked >= MAX_CONSECUTIVE_ENV_BLOCKED) {
        nextStatus = "WAITING_HUMAN";
        frictionHint = "ENV_BLOCKED_LIMIT_REACHED: 環境障害が連続したため停止しました(reflect/correct起動候補)。";
      } else {
        nextStatus = "BLOCKED";
        frictionHint = "ENV_BLOCKED: 環境障害を解消して同じ入力で再実行してください(reflect/correct候補)。";
      }
    } else if (anyTestFailed) {
      nextRetry = run.retry_count + 1;
      if (nextRetry >= run.max_retries) {
        nextStatus = "WAITING_HUMAN";
        frictionHint = "RETRY_LIMIT_REACHED: リトライ上限に達しました(reflect/correct起動候補)。";
      } else {
        nextStatus = "RUNNING";
      }
    } else {
      nextStatus = "GATED";
      if (anyFlaky) {
        frictionHint = "FLAKY_WARNING: 同一入力でTEST_FAILED後に成功しました。原因確認を推奨(reflect/correct候補)。";
      }
    }

    inTx(db, () => {
      db.prepare(
        `UPDATE runs SET status = ?, spec_path = ?, spec_hash = ?, gate_def_hash = ?, retry_count = ?, owner_pid = 0, updated_at = ? WHERE run_id = ?`,
      ).run(nextStatus, specPath, specHash, gateDefHash, nextRetry, nowIso(), run!.run_id);
      if (nextRetry >= run!.max_retries && anyTestFailed) {
        recordEvent(db, run!.run_id, "FRICTION", { kind: "RETRY_LIMIT_REACHED", retry_count: nextRetry, max_retries: run!.max_retries });
      }
      recordEvent(db, run!.run_id, "GATE_SUMMARY", { status: nextStatus, retry_count: nextRetry, results: results.map((r) => ({ gate: r.gate, outcome: r.outcome })) });
    });

    const summary = {
      run_id: run.run_id,
      auto_initialized: autoInitialized,
      status: nextStatus,
      retry_count: nextRetry,
      max_retries: run.max_retries,
      spec_hash: specHash,
      gate_def_hash: gateDefHash,
      results,
      friction_hint: frictionHint,
    };

    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      for (const r of results) {
        console.log(`${r.outcome.padEnd(13)} ${r.gate} (${r.duration_ms}ms, exit=${r.exit_code})`);
      }
      console.log(`Run ${run.run_id}: status=${nextStatus} (retries=${nextRetry}/${run.max_retries})`);
      if (frictionHint) console.log(`Note: ${frictionHint}`);
    }

    if (nextStatus === "GATED") return 0;
    if (nextStatus === "BLOCKED") return 2;
    if (nextStatus === "WAITING_HUMAN") return 3;
    return 1;
    } finally {
      if (lockClaimed && run) {
        try {
          db.prepare("UPDATE runs SET owner_pid = 0 WHERE run_id = ? AND owner_pid = ?").run(run.run_id, process.pid);
        } catch {
          // ignore cleanup failure on exit
        }
      }
    }
  } finally {
    db.close();
  }
}

function cmdCheck(cwd: string, flags: Record<string, string[]>, bools: Set<string>): number {
  const asJson = bools.has("--json");
  const top = repoTop(cwd);
  const branch = git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
  const db = openDb();
  try {
    const reqRunId = firstFlag(flags, "--run-id");
    const run = reqRunId ? getRun(db, reqRunId) : latestRunForRepo(db, top, branch);
    if (!run) {
      console.error("No wf run found for this branch.");
      return 1;
    }
    const reqBase = firstFlag(flags, "--base");
    if (reqBase && resolveCommitSha(top, reqBase) !== run.base_sha) {
      throw new Error(`Cannot override --base on existing run ${run.run_id} (fixed base_sha=${run.base_sha}).`);
    }
    const baseSha = run.base_sha;
    const specPath = firstFlag(flags, "--spec") ? resolve(cwd, firstFlag(flags, "--spec")!) : run.spec_path;
    const specHash = fileHashOrNone(specPath);
    const { gates, gateDefHash, protectedPatterns } = resolveGates(top, baseSha, flags["--cmd"] ?? []);
    const nowTree = worktreeTreeHash(top);
    const lockHash = lockfilesHash(top);
    const nowFp = computeInputFingerprint(nowTree, baseSha, specHash, gateDefHash, lockHash);

    const changed = changedFilesSince(top, baseSha);
    const touchedAcceptance = protectedPatterns.length > 0 ? changed.filter((f) => matchesAny(f, protectedPatterns)) : [];
    let acceptanceApproved = true;
    if (touchedAcceptance.length > 0) {
      const approvals = db
        .prepare("SELECT payload_json FROM events WHERE run_id = ? AND event_type = 'ACCEPTANCE_APPROVED' ORDER BY id DESC")
        .all(run.run_id) as Array<{ payload_json: string }>;
      acceptanceApproved = approvals.some((a) => {
        try {
          const p = JSON.parse(a.payload_json) as { base_sha?: string; tree?: string };
          return p.base_sha === baseSha && p.tree === nowTree;
        } catch {
          return false;
        }
      });
    }

    const rows = gates.map((g) => {
      const latest = db
        .prepare("SELECT outcome, input_fingerprint, exit_code, head_sha FROM gate_results WHERE run_id = ? AND gate_name = ? ORDER BY id DESC LIMIT 1")
        .get(run.run_id, g.name) as { outcome: GateOutcome; input_fingerprint: string; exit_code: number; head_sha: string } | undefined;
      if (!latest) return { gate: g.name, state: "MISSING" };
      if (latest.input_fingerprint !== nowFp) return { gate: g.name, state: "STALE", recorded_outcome: latest.outcome };
      if (latest.outcome === "PASS" || latest.outcome === "FLAKY_WARNING") {
        return { gate: g.name, state: latest.outcome };
      }
      return { gate: g.name, state: latest.outcome };
    });

    const ok = acceptanceApproved && rows.length > 0 && rows.every((r) => r.state === "PASS" || r.state === "FLAKY_WARNING");
    const out = {
      run_id: run.run_id,
      ok,
      current_fingerprint: nowFp,
      unapproved_acceptance_tests: acceptanceApproved ? [] : touchedAcceptance,
      gates: rows,
    };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const r of rows) console.log(`${r.state.padEnd(13)} ${r.gate}`);
      if (!acceptanceApproved) {
        console.log(`UNAPPROVED    acceptance tests (${touchedAcceptance.join(", ")})`);
      }
    }
    return ok ? 0 : 1;
  } finally {
    db.close();
  }
}

function cmdStatus(cwd: string, flags: Record<string, string[]>, bools: Set<string>): number {
  const asJson = bools.has("--json");
  const top = repoTop(cwd);
  const branch = git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
  const db = openDb();
  try {
    const reqRunId = firstFlag(flags, "--run-id");
    const run = reqRunId ? getRun(db, reqRunId) : latestRunForRepo(db, top, branch);
    if (!run) {
      console.log(asJson ? JSON.stringify({ found: false }) : "No wf run found.");
      return 1;
    }
    const staleOwner = run.owner_pid > 0 && !isPidAlive(run.owner_pid);
    const gates = db
      .prepare("SELECT gate_name, outcome, exit_code, duration_ms, created_at FROM gate_results WHERE run_id = ? ORDER BY id DESC LIMIT 20")
      .all(run.run_id);
    const frictions = db
      .prepare("SELECT payload_json, created_at FROM events WHERE run_id = ? AND event_type = 'FRICTION' ORDER BY id DESC")
      .all(run.run_id);
    const out = { found: true, run, stale_owner_detected: staleOwner, recent_gates: gates, frictions };
    console.log(asJson ? JSON.stringify(out, null, 2) : `Run ${run.run_id} | status=${run.status} | retries=${run.retry_count}/${run.max_retries} | staleOwner=${staleOwner}`);
    return 0;
  } finally {
    db.close();
  }
}

const ALLOWED_TRANSITIONS: Record<RunStatus, Set<RunStatus>> = {
  RUNNING: new Set(["GATED", "BLOCKED", "WAITING_HUMAN", "ABORTED"]),
  GATED: new Set(["RUNNING", "READY_TO_LAND", "LANDED", "ABORTED"]),
  BLOCKED: new Set(["RUNNING", "WAITING_HUMAN", "ABORTED"]),
  WAITING_HUMAN: new Set(["RUNNING", "ABORTED"]),
  READY_TO_LAND: new Set(["RUNNING", "LANDED", "ABORTED"]),
  LANDED: new Set([]),
  ABORTED: new Set([]),
};

function cmdState(pos: string[], flags: Record<string, string[]>): number {
  if (pos.length < 2) throw new Error("Usage: wf state <run_id> <STATUS> [--reason <text>]");
  const [runId, rawNext] = pos;
  if (!VALID_STATUSES.has(rawNext)) {
    throw new Error(`Invalid status: ${rawNext}. Allowed: ${[...VALID_STATUSES].join(", ")}`);
  }
  const nextStatus = rawNext as RunStatus;
  const reason = (firstFlag(flags, "--reason") || "").trim();
  const db = openDb();
  try {
    const run = getRun(db, runId);
    if (!run) throw new Error(`Unknown run_id: ${runId}`);
    if (!ALLOWED_TRANSITIONS[run.status].has(nextStatus)) {
      throw new Error(`Invalid transition: ${run.status} -> ${nextStatus}`);
    }
    if (run.status === "WAITING_HUMAN" && nextStatus === "RUNNING" && !reason) {
      throw new Error("Transitioning from WAITING_HUMAN to RUNNING requires --reason <text>.");
    }
    const resetRetries = nextStatus === "RUNNING" && (run.status === "WAITING_HUMAN" || run.status === "BLOCKED");
    inTx(db, () => {
      db.prepare("UPDATE runs SET status = ?, retry_count = ?, updated_at = ? WHERE run_id = ?").run(
        nextStatus,
        resetRetries ? 0 : run.retry_count,
        nowIso(),
        runId,
      );
      recordEvent(db, runId, "STATE_CHANGE", { from: run.status, to: nextStatus, reason, retries_reset: resetRetries });
    });
    console.log(`Run ${runId}: ${run.status} -> ${nextStatus}`);
    return 0;
  } finally {
    db.close();
  }
}

function cmdFriction(pos: string[]): number {
  if (pos.length < 3) throw new Error("Usage: wf friction <run_id> <kind> <note>");
  const [runId, kind, ...rest] = pos;
  const note = rest.join(" ");
  const db = openDb();
  try {
    const run = getRun(db, runId);
    if (!run) throw new Error(`Unknown run_id: ${runId}`);
    inTx(db, () => {
      recordEvent(db, runId, "FRICTION", { kind, note });
    });
    console.log(`Recorded friction [${kind}] for ${runId}`);
    return 0;
  } finally {
    db.close();
  }
}

function cmdReport(flags: Record<string, string[]>, bools: Set<string>): number {
  const asJson = bools.has("--json");
  const days = Number.parseInt(firstFlag(flags, "--since") || "30", 10);
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const db = openDb();
  try {
    const runsByStatus = db
      .prepare("SELECT status, COUNT(*) AS cnt FROM runs WHERE created_at >= ? GROUP BY status")
      .all(cutoff);
    const gateStats = db
      .prepare("SELECT gate_name, outcome, COUNT(*) AS cnt FROM gate_results WHERE created_at >= ? GROUP BY gate_name, outcome ORDER BY gate_name, outcome")
      .all(cutoff);
    const frictions = db
      .prepare("SELECT run_id, payload_json, created_at FROM events WHERE event_type = 'FRICTION' AND created_at >= ? ORDER BY id DESC LIMIT 50")
      .all(cutoff);
    const out = { since_days: days, runs_by_status: runsByStatus, gate_stats: gateStats, frictions };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  } finally {
    db.close();
  }
}

function main(): number {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      "Usage: wf <init|gate|check|status|state|friction|report> [options]\n" +
        "  wf init     [--run-id <id>] [--stack <id>] [--base <sha>] [--spec <file>] [--risk low|medium|high] [--max-retries <n>]\n" +
        "  wf gate     [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--approve-acceptance-change] [--json]\n" +
        "  wf check    [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--json]\n" +
        "  wf status   [--run-id <id>] [--json]\n" +
        "  wf state    <run_id> <RUNNING|GATED|BLOCKED|WAITING_HUMAN|READY_TO_LAND|LANDED|ABORTED> [--reason <text>]\n" +
        "  wf friction <run_id> <kind> <note>\n" +
        "  wf report   [--since <days>] [--json]",
    );
    return 0;
  }
  const { pos, flags, bools } = parseFlags(args.slice(1));
  const cwd = process.cwd();
  switch (sub) {
    case "init":
      return cmdInit(cwd, flags, bools.has("--json"));
    case "gate":
      return cmdGate(cwd, flags, bools);
    case "check":
      return cmdCheck(cwd, flags, bools);
    case "status":
      return cmdStatus(cwd, flags, bools);
    case "state":
      return cmdState(pos, flags);
    case "friction":
      return cmdFriction(pos);
    case "report":
      return cmdReport(flags, bools);
    default:
      console.error(`Unknown subcommand: ${sub}`);
      return 2;
  }
}

try {
  process.exit(main());
} catch (err: unknown) {
  console.error(`wf error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
