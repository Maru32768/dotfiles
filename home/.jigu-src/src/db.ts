import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { commonDir, sameRepository } from "./git.ts";
import type { RunRow } from "./types.ts";

export function stateRoot(): string {
  return resolve(process.env.JIGU_STATE_DIR || join(homedir(), ".local", "state", "jigu"));
}

export function artifactsDir(runId: string): string {
  const dir = join(stateRoot(), "runs", runId, "artifacts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function nowIso(): string {
  return new Date().toISOString();
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function isSqliteBusy(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

function initSchema(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      stack_id TEXT,
      repo_root TEXT NOT NULL,
      git_common_dir TEXT,
      branch TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      status TEXT NOT NULL,
      spec_path TEXT,
      spec_hash TEXT NOT NULL,
      gate_def_hash TEXT NOT NULL,
      cli_cmds_json TEXT,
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
  `);
  ensureColumn(db, "runs", "git_common_dir", "TEXT");
  ensureColumn(db, "runs", "cli_cmds_json", "TEXT");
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
  runId: string,
  eventType: string,
  payload: Record<string, unknown>,
): void {
  db.prepare("INSERT INTO events(run_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)").run(
    runId,
    eventType,
    JSON.stringify(payload),
    nowIso(),
  );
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
  runId?: string | null;
}

export function recordGuardEvent(db: DatabaseSync, input: GuardEventInput): void {
  db.prepare(
    `INSERT INTO guard_events(repo_root, git_common_dir, branch, action, decision, reason, target_ref, target_sha, run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.repoRoot,
    input.gitCommonDir,
    input.branch,
    input.action,
    input.decision,
    input.reason ?? null,
    input.targetRef ?? null,
    input.targetSha ?? null,
    input.runId ?? null,
    nowIso(),
  );
}

export function getRun(db: DatabaseSync, runId: string): RunRow | undefined {
  return db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
}

export function latestRunForRepo(db: DatabaseSync, top: string, branch: string): RunRow | undefined {
  const cd = commonDir(top);
  if (cd) {
    return db
      .prepare(
        `SELECT * FROM runs
         WHERE (repo_root = ? OR git_common_dir = ?) AND branch = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(top, cd, branch) as RunRow | undefined;
  }
  return db
    .prepare("SELECT * FROM runs WHERE repo_root = ? AND branch = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(top, branch) as RunRow | undefined;
}

export interface VerifiedSummary {
  verifiedTree: string;
  passedGates: string[];
}

export function latestVerifiedSummary(db: DatabaseSync, runId: string): VerifiedSummary | null {
  const rows = db
    .prepare("SELECT payload_json FROM events WHERE run_id = ? AND event_type = 'GATE_SUMMARY' ORDER BY id DESC")
    .all(runId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    try {
      const p = JSON.parse(row.payload_json) as {
        status?: string;
        verified_tree?: string;
        results?: Array<{ gate?: string; outcome?: string }>;
      };
      if (p.status === "GATED" && p.verified_tree) {
        const passedGates = (p.results ?? [])
          .filter((r) => r.gate && (r.outcome === "PASS" || r.outcome === "FLAKY_WARNING"))
          .map((r) => r.gate as string);
        return { verifiedTree: p.verified_tree, passedGates };
      }
    } catch {
      // skip unreadable rows
    }
  }
  return null;
}

export function latestVerifiedTree(db: DatabaseSync, runId: string): string | null {
  return latestVerifiedSummary(db, runId)?.verifiedTree ?? null;
}

export function findVerifiedRunForTree(
  db: DatabaseSync,
  top: string,
  treeHash: string,
): { run: RunRow; passedGates: string[] } | undefined {
  const cd = commonDir(top);
  const candidates = cd
    ? (db
        .prepare(
          `SELECT * FROM runs
           WHERE (git_common_dir = ? OR repo_root = ?) AND status IN ('GATED', 'READY_TO_LAND', 'LANDED')
           ORDER BY updated_at DESC, rowid DESC LIMIT 100`,
        )
        .all(cd, top) as unknown as RunRow[])
    : (db
        .prepare(
          `SELECT * FROM runs
           WHERE status IN ('GATED', 'READY_TO_LAND', 'LANDED')
           ORDER BY updated_at DESC, rowid DESC LIMIT 100`,
        )
        .all() as unknown as RunRow[]);

  for (const run of candidates) {
    if (!sameRepository(run.repo_root, top, run.git_common_dir)) continue;
    const summary = latestVerifiedSummary(db, run.run_id);
    if (summary && summary.verifiedTree === treeHash) {
      return { run, passedGates: summary.passedGates };
    }
  }
  return undefined;
}

export function parseSavedCmds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : [];
  } catch {
    return [];
  }
}
