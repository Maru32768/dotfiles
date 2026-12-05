import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTx, nowIso, openDb, recordEvent } from "../db.ts";
import { fileHashOrNone } from "../fingerprint.ts";
import { git, repoTop, resolveCommitSha } from "../git.ts";
import { resolveGates } from "../gates.ts";
import type { RunStatus } from "../types.ts";

export interface InitOptions {
  runId?: string;
  stackId?: string;
  base?: string;
  spec?: string;
  risk?: string;
  maxRetries?: number;
  cmds?: string[];
}

export interface InitResult {
  run_id: string;
  status: RunStatus;
  repo_root: string;
  branch: string;
  base_sha: string;
  spec_hash: string;
  gate_def_hash: string;
}

export function insertRunRecord(db: DatabaseSync, cwd: string, opts: InitOptions): InitResult {
  const top = repoTop(cwd);
  const branch = git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
  const head = git(top, ["rev-parse", "HEAD"]).stdout;
  const baseSha = opts.base ? resolveCommitSha(top, opts.base) : head;
  const runId = opts.runId || `${branch.replace(/[^a-zA-Z0-9._-]/g, "-")}-${randomBytes(4).toString("hex")}`;
  const stackId = opts.stackId ?? null;
  const risk = opts.risk || "medium";
  const maxRetries = opts.maxRetries ?? 3;
  const specPath = opts.spec ? resolve(cwd, opts.spec) : null;
  const specHash = fileHashOrNone(specPath);
  const { gateDefHash } = resolveGates(top, baseSha, opts.cmds ?? []);
  const ts = nowIso();

  inTx(db, () => {
    db.prepare(
      `INSERT INTO runs(run_id, stack_id, repo_root, branch, base_sha, status, spec_path, spec_hash, gate_def_hash, risk, retry_count, max_retries, owner_pid, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, 0, ?, 0, ?, ?)`,
    ).run(runId, stackId, top, branch, baseSha, specPath, specHash, gateDefHash, risk, maxRetries, ts, ts);
    recordEvent(db, runId, "INIT", {
      repo_root: top,
      branch,
      base_sha: baseSha,
      risk,
      max_retries: maxRetries,
      spec_path: specPath,
    });
  });

  return {
    run_id: runId,
    status: "RUNNING",
    repo_root: top,
    branch,
    base_sha: baseSha,
    spec_hash: specHash,
    gate_def_hash: gateDefHash,
  };
}

export function cmdInit(cwd: string, opts: InitOptions, asJson: boolean): number {
  const db = openDb();
  try {
    const out = insertRunRecord(db, cwd, opts);
    console.log(
      asJson
        ? JSON.stringify(out, null, 2)
        : `Initialized run ${out.run_id} (status=RUNNING, base=${out.base_sha.slice(0, 8)})`,
    );
    return 0;
  } finally {
    db.close();
  }
}
