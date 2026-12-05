import { getRun, latestRunForRepo, openDb } from "../db.ts";
import { git, repoTop } from "../git.ts";
import { isPidAlive } from "../state-machine.ts";

export function cmdStatus(cwd: string, runId: string | undefined, asJson: boolean): number {
  const top = repoTop(cwd);
  const branch = git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "detached";
  const db = openDb();
  try {
    const run = runId ? getRun(db, runId) : latestRunForRepo(db, top, branch);
    if (!run) {
      console.log(asJson ? JSON.stringify({ found: false }) : "No wf run found.");
      return 1;
    }
    const staleOwner = run.owner_pid > 0 && !isPidAlive(run.owner_pid);
    const gates = db
      .prepare(
        "SELECT gate_name, outcome, exit_code, duration_ms, created_at FROM gate_results WHERE run_id = ? ORDER BY id DESC LIMIT 20",
      )
      .all(run.run_id);
    const frictions = db
      .prepare(
        "SELECT payload_json, created_at FROM events WHERE run_id = ? AND event_type = 'FRICTION' ORDER BY id DESC",
      )
      .all(run.run_id);
    const out = { found: true, run, stale_owner_detected: staleOwner, recent_gates: gates, frictions };
    console.log(
      asJson
        ? JSON.stringify(out, null, 2)
        : `Run ${run.run_id} | status=${run.status} | retries=${run.retry_count}/${run.max_retries} | staleOwner=${staleOwner}`,
    );
    return 0;
  } finally {
    db.close();
  }
}
