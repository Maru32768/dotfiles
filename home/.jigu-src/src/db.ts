import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { commonDir, sameRepository } from "./git.ts";
import type { GateOutcome, VerificationRow } from "./types.ts";

const SCHEMA_VERSION = 4;

export function stateRoot(): string {
  return resolve(process.env.JIGU_STATE_DIR || join(homedir(), ".local", "state", "jigu"));
}

export function artifactsDir(scopeKey: string): string {
  const safe = scopeKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dir = join(stateRoot(), "artifacts", safe);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function isSqliteBusy(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function readUserVersion(db: DatabaseSync): number {
  const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return verRow?.user_version ?? 0;
}

function initSchema(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
  `);

  // Fast-path check outside lock, then re-verify inside BEGIN IMMEDIATE so concurrent openers cannot drop tables twice.
  if (readUserVersion(db) < SCHEMA_VERSION) {
    inTx(db, () => {
      if (readUserVersion(db) >= SCHEMA_VERSION) return;
      db.exec(`
        DROP TABLE IF EXISTS events;
        DROP TABLE IF EXISTS gate_results;
        DROP TABLE IF EXISTS runs;
        DROP TABLE IF EXISTS verifications;
        DROP TABLE IF EXISTS gate_locks;

        CREATE TABLE verifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_root TEXT NOT NULL,
          git_common_dir TEXT,
          branch TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          tree_hash TEXT NOT NULL,
          input_fingerprint TEXT NOT NULL,
          gate_def_hash TEXT NOT NULL,
          repo_config_hash TEXT NOT NULL DEFAULT 'none',
          passed_gates_json TEXT NOT NULL,
          oracle_diff_json TEXT NOT NULL,
          diff_summary_json TEXT NOT NULL,
          dirty_worktree INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_verifications_tree ON verifications(tree_hash, created_at DESC);
        CREATE INDEX idx_verifications_repo_branch ON verifications(git_common_dir, branch, created_at DESC);

        CREATE TABLE gate_results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_root TEXT NOT NULL,
          git_common_dir TEXT,
          branch TEXT NOT NULL,
          gate_name TEXT NOT NULL,
          kind TEXT NOT NULL,
          cmd_json TEXT NOT NULL,
          exit_code INTEGER NOT NULL,
          outcome TEXT NOT NULL,
          input_fingerprint TEXT NOT NULL,
          tree_hash TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          artifact_path TEXT,
          duration_ms INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_gate_results_fp ON gate_results(git_common_dir, gate_name, input_fingerprint);
        CREATE INDEX idx_gate_results_thrash ON gate_results(git_common_dir, branch, gate_name, id DESC);

        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_root TEXT NOT NULL,
          git_common_dir TEXT,
          branch TEXT,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE gate_locks (
          lock_key TEXT PRIMARY KEY,
          owner_pid INTEGER NOT NULL,
          started_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS guard_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_root TEXT NOT NULL,
          git_common_dir TEXT,
          branch TEXT,
          action TEXT NOT NULL,
          decision TEXT NOT NULL,
          reason TEXT,
          target_ref TEXT,
          target_sha TEXT,
          run_id TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS manual_skips (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          git_common_dir TEXT NOT NULL,
          commit_sha TEXT NOT NULL,
          reason TEXT NOT NULL,
          used_at TEXT,
          created_at TEXT NOT NULL
        );

        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    });
  } else {
    ensureColumn(db, "verifications", "repo_config_hash", "TEXT NOT NULL DEFAULT 'none'");
  }
}

export function openDb(): DatabaseSync {
  const root = stateRoot();
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, "jigu.sqlite");
  const db = new DatabaseSync(dbPath);
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      initSchema(db);
      return db;
    } catch (err) {
      if (!isSqliteBusy(err) || attempt === 9) {
        db.close();
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
  return db;
}

export function inTx<T>(db: DatabaseSync, fn: () => T): T {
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

export function recordEvent(
  db: DatabaseSync,
  repoRoot: string,
  gitCommonDir: string | null,
  branch: string | null,
  eventType: string,
  payload: Record<string, unknown>,
): void {
  db.prepare(
    "INSERT INTO events(repo_root, git_common_dir, branch, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(repoRoot, gitCommonDir, branch, eventType, JSON.stringify(payload), nowIso());
}

export interface GuardEventInput {
  repoRoot: string;
  gitCommonDir: string | null;
  branch: string | null;
  action: string;
  decision: "ALLOW" | "BLOCK" | "WARN" | "UNGATED_PUSH" | "SKIPPED" | "MANUAL_SKIP";
  reason?: string | null;
  targetRef?: string | null;
  targetSha?: string | null;
}

export function recordGuardEvent(db: DatabaseSync, input: GuardEventInput): void {
  db.prepare(
    `INSERT INTO guard_events(repo_root, git_common_dir, branch, action, decision, reason, target_ref, target_sha, run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    input.repoRoot,
    input.gitCommonDir,
    input.branch,
    input.action,
    input.decision,
    input.reason ?? null,
    input.targetRef ?? null,
    input.targetSha ?? null,
    nowIso(),
  );
}

// Lock per worktree root so parallel linked worktrees (including detached HEADs) never collide.
export function claimGateLock(
  db: DatabaseSync,
  repoRoot: string,
  gitCommonDir: string | null,
  branch: string,
): { lockKey: string; recoveredStalePid: number | null } {
  const lockKey = resolve(repoRoot);
  return inTx(db, () => {
    const existing = db.prepare("SELECT owner_pid FROM gate_locks WHERE lock_key = ?").get(lockKey) as
      { owner_pid: number } | undefined;
    let recoveredStalePid: number | null = null;
    if (existing && existing.owner_pid !== process.pid) {
      if (isPidAlive(existing.owner_pid)) {
        throw new Error(`Another jigu gate process (pid=${existing.owner_pid}) is already running in ${lockKey}.`);
      }
      recoveredStalePid = existing.owner_pid;
      recordEvent(db, repoRoot, gitCommonDir, branch, "RECOVERED_STALE_OWNER", {
        previous_pid: existing.owner_pid,
        new_pid: process.pid,
      });
    }
    db.prepare(
      `INSERT INTO gate_locks(lock_key, owner_pid, started_at) VALUES (?, ?, ?)
       ON CONFLICT(lock_key) DO UPDATE SET owner_pid = excluded.owner_pid, started_at = excluded.started_at`,
    ).run(lockKey, process.pid, nowIso());
    return { lockKey, recoveredStalePid };
  });
}

export function releaseGateLock(db: DatabaseSync, lockKey: string): void {
  try {
    db.prepare("DELETE FROM gate_locks WHERE lock_key = ? AND owner_pid = ?").run(lockKey, process.pid);
  } catch {
    // ignore cleanup failure on exit
  }
}

export function parsePassedGates(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : [];
  } catch {
    return [];
  }
}

export function findVerificationsForTree(db: DatabaseSync, top: string, treeHash: string): VerificationRow[] {
  const cd = commonDir(top);
  const candidates = cd
    ? (db
        .prepare(
          `SELECT * FROM verifications
           WHERE tree_hash = ? AND (git_common_dir = ? OR repo_root = ?)
           ORDER BY id DESC LIMIT 20`,
        )
        .all(treeHash, cd, top) as unknown as VerificationRow[])
    : (db
        .prepare(
          `SELECT * FROM verifications
           WHERE tree_hash = ?
           ORDER BY id DESC LIMIT 20`,
        )
        .all(treeHash) as unknown as VerificationRow[]);

  return candidates.filter((row) => sameRepository(row.repo_root, top, row.git_common_dir));
}

export function latestVerificationForRepo(db: DatabaseSync, top: string, branch: string): VerificationRow | undefined {
  const cd = commonDir(top);
  const row = cd
    ? (db
        .prepare(
          `SELECT * FROM verifications
           WHERE (git_common_dir = ? OR repo_root = ?) AND branch = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(cd, top, branch) as VerificationRow | undefined)
    : (db
        .prepare(
          `SELECT * FROM verifications
           WHERE repo_root = ? AND branch = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(top, branch) as VerificationRow | undefined);
  return row;
}

export function hasPriorFailureForFingerprint(
  db: DatabaseSync,
  top: string,
  cd: string | null,
  gateName: string,
  inputFingerprint: string,
): boolean {
  const row = cd
    ? db
        .prepare(
          `SELECT 1 FROM gate_results
           WHERE (git_common_dir = ? OR repo_root = ?) AND gate_name = ? AND input_fingerprint = ? AND outcome = 'TEST_FAILED'
           LIMIT 1`,
        )
        .get(cd, top, gateName, inputFingerprint)
    : db
        .prepare(
          `SELECT 1 FROM gate_results
           WHERE repo_root = ? AND gate_name = ? AND input_fingerprint = ? AND outcome = 'TEST_FAILED'
           LIMIT 1`,
        )
        .get(top, gateName, inputFingerprint);
  return Boolean(row);
}

// Filters ENV_BLOCKED in SQL before LIMIT so long environment outages cannot push earlier failures out of the window.
export function consecutiveFailuresForGate(
  db: DatabaseSync,
  top: string,
  cd: string | null,
  branch: string,
  gateName: string,
  limit = 20,
): number {
  const rows = (
    cd
      ? db
          .prepare(
            `SELECT outcome FROM gate_results
             WHERE (git_common_dir = ? OR repo_root = ?) AND branch = ? AND gate_name = ? AND outcome != 'ENV_BLOCKED'
             ORDER BY id DESC LIMIT ?`,
          )
          .all(cd, top, branch, gateName, limit)
      : db
          .prepare(
            `SELECT outcome FROM gate_results
             WHERE repo_root = ? AND branch = ? AND gate_name = ? AND outcome != 'ENV_BLOCKED'
             ORDER BY id DESC LIMIT ?`,
          )
          .all(top, branch, gateName, limit)
  ) as Array<{ outcome: GateOutcome }>;

  let count = 0;
  for (const r of rows) {
    if (r.outcome === "TEST_FAILED") count += 1;
    else break;
  }
  return count;
}
