import { getRun, inTx, nowIso, openDb, recordEvent } from "../db.ts";
import { ALLOWED_TRANSITIONS } from "../state-machine.ts";
import { RUN_STATUSES, RunStatusSchema } from "../types.ts";

export function cmdState(pos: string[], rawReason: string | undefined): number {
  const runId = pos[0];
  const rawNext = pos[1];
  if (!runId || !rawNext) {
    throw new Error("Usage: jigu state <run_id> <STATUS> [--reason <text>]");
  }
  const parsedStatus = RunStatusSchema.safeParse(rawNext);
  if (!parsedStatus.success) {
    throw new Error(`Invalid status: ${rawNext}. Allowed: ${RUN_STATUSES.join(", ")}`);
  }
  const nextStatus = parsedStatus.data;
  const reason = (rawReason ?? "").trim();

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
      recordEvent(db, runId, "STATE_CHANGE", {
        from: run.status,
        to: nextStatus,
        reason,
        retries_reset: resetRetries,
      });
    });
    console.log(`Run ${runId}: ${run.status} -> ${nextStatus}`);
    return 0;
  } finally {
    db.close();
  }
}
