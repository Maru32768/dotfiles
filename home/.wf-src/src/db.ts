import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunRow } from "./types.ts";

export function stateRoot(): string {
  return resolve(process.env.WF_STATE_DIR || join(homedir(), ".local", "state", "wf"));
}

export function artifactsDir(runId: string): string {
  const dir = join(stateRoot(), "runs", runId, "artifacts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function openDb(): DatabaseSync {
  const root = stateRoot();
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, "wf.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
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

export function getRun(db: DatabaseSync, runId: string): RunRow | undefined {
  return db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
}

export function latestRunForRepo(db: DatabaseSync, top: string, branch: string): RunRow | undefined {
  return db
    .prepare("SELECT * FROM runs WHERE repo_root = ? AND branch = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(top, branch) as RunRow | undefined;
}

export function latestVerifiedTree(db: DatabaseSync, runId: string): string | null {
  const rows = db
    .prepare("SELECT payload_json FROM events WHERE run_id = ? AND event_type = 'GATE_SUMMARY' ORDER BY id DESC")
    .all(runId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    try {
      const p = JSON.parse(row.payload_json) as { status?: string; verified_tree?: string };
      if (p.status === "GATED") return p.verified_tree ?? null;
    } catch {
      // skip unreadable rows
    }
  }
  return null;
}
