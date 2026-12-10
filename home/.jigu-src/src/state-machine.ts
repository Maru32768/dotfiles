import type { DatabaseSync } from "node:sqlite";
import type { RunStatus } from "./types.ts";

export const MAX_CONSECUTIVE_ENV_BLOCKED = 5;

export const ALLOWED_TRANSITIONS: Record<RunStatus, Set<RunStatus>> = {
  RUNNING: new Set(["GATED", "BLOCKED", "WAITING_HUMAN", "ABORTED"]),
  GATED: new Set(["RUNNING", "READY_TO_LAND", "LANDED", "ABORTED"]),
  BLOCKED: new Set(["RUNNING", "WAITING_HUMAN", "ABORTED"]),
  WAITING_HUMAN: new Set(["RUNNING", "ABORTED"]),
  READY_TO_LAND: new Set(["RUNNING", "LANDED", "ABORTED"]),
  LANDED: new Set([]),
  ABORTED: new Set([]),
};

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

export type ApprovalScope = "acceptance" | "gates_config" | "base_advance";

export function requiredApprovalScopes(touchedAcceptance: string[], gateConfigWeakenings: string[]): ApprovalScope[] {
  const scopes: ApprovalScope[] = [];
  if (touchedAcceptance.length > 0) scopes.push("acceptance");
  if (gateConfigWeakenings.length > 0) scopes.push("gates_config");
  return scopes;
}

// Approvals recorded before scopes existed carry no scope and covered protected tests only.
export function isAcceptanceApproved(
  db: DatabaseSync,
  runId: string,
  baseSha: string,
  treeHash: string,
  gatesConfigHash: string,
  required: ApprovalScope[],
): boolean {
  if (required.length === 0) return true;
  const approvals = db
    .prepare("SELECT payload_json FROM events WHERE run_id = ? AND event_type = 'ACCEPTANCE_APPROVED' ORDER BY id DESC")
    .all(runId) as Array<{ payload_json: string }>;
  return approvals.some((a) => {
    try {
      const p = JSON.parse(a.payload_json) as {
        base_sha?: string;
        tree?: string;
        scope?: string[];
        gates_config_hash?: string;
      };
      const scope = p.scope ?? ["acceptance"];
      return (
        p.base_sha === baseSha &&
        p.tree === treeHash &&
        (p.scope === undefined || p.gates_config_hash === gatesConfigHash) &&
        required.every((r) => scope.includes(r))
      );
    } catch {
      return false;
    }
  });
}

export function countConsecutiveEnvBlocked(db: DatabaseSync, runId: string): number {
  const recentSummaries = db
    .prepare(
      "SELECT payload_json FROM events WHERE run_id = ? AND event_type = 'GATE_SUMMARY' ORDER BY id DESC LIMIT ?",
    )
    .all(runId, MAX_CONSECUTIVE_ENV_BLOCKED) as Array<{ payload_json: string }>;
  let consecutive = 1;
  for (const row of recentSummaries) {
    try {
      const p = JSON.parse(row.payload_json) as { status?: string };
      if (p.status === "BLOCKED") consecutive += 1;
      else break;
    } catch {
      break;
    }
  }
  return consecutive;
}
