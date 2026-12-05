import { openDb } from "../db.ts";

export function cmdReport(sinceDays: number): number {
  const cutoff = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
  const db = openDb();
  try {
    const runsByStatus = db
      .prepare("SELECT status, COUNT(*) AS cnt FROM runs WHERE created_at >= ? GROUP BY status")
      .all(cutoff);
    const gateStats = db
      .prepare(
        "SELECT gate_name, outcome, COUNT(*) AS cnt FROM gate_results WHERE created_at >= ? GROUP BY gate_name, outcome ORDER BY gate_name, outcome",
      )
      .all(cutoff);
    const frictions = db
      .prepare(
        "SELECT run_id, payload_json, created_at FROM events WHERE event_type = 'FRICTION' AND created_at >= ? ORDER BY id DESC LIMIT 50",
      )
      .all(cutoff);
    const out = { since_days: sinceDays, runs_by_status: runsByStatus, gate_stats: gateStats, frictions };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  } finally {
    db.close();
  }
}
