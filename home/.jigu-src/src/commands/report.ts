import { openDb } from "../db.ts";

export function cmdReport(sinceDays: number): number {
  const cutoff = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
  const db = openDb();
  try {
    const verRow = db.prepare("SELECT COUNT(*) AS cnt FROM verifications WHERE created_at >= ?").get(cutoff) as
      { cnt: number } | undefined;
    const gateStats = db
      .prepare(
        "SELECT gate_name, outcome, COUNT(*) AS cnt FROM gate_results WHERE created_at >= ? GROUP BY gate_name, outcome ORDER BY gate_name, outcome",
      )
      .all(cutoff);
    const frictions = db
      .prepare(
        "SELECT repo_root, branch, payload_json, created_at FROM events WHERE event_type = 'FRICTION' AND created_at >= ? ORDER BY id DESC LIMIT 50",
      )
      .all(cutoff);
    const guardStats = db
      .prepare(
        "SELECT decision, COUNT(*) AS cnt FROM guard_events WHERE created_at >= ? GROUP BY decision ORDER BY decision",
      )
      .all(cutoff) as Array<{ decision: string; cnt: number }>;

    const countOf = (d: string) => guardStats.find((g) => g.decision === d)?.cnt ?? 0;
    const allowed = countOf("ALLOW");
    const ungated = countOf("UNGATED_PUSH");
    const warned = countOf("WARN");
    const skipped = countOf("SKIPPED");
    const totalPushes = allowed + ungated + warned + skipped;
    const gatedPushRate = totalPushes > 0 ? Math.round((allowed / totalPushes) * 1000) / 1000 : null;

    const out = {
      since_days: sinceDays,
      verifications_count: verRow?.cnt ?? 0,
      gate_stats: gateStats,
      guard_stats: guardStats,
      gated_push_rate: gatedPushRate,
      frictions,
    };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  } finally {
    db.close();
  }
}
