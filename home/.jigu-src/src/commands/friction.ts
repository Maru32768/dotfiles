import { getRun, inTx, openDb, recordEvent } from "../db.ts";

export function cmdFriction(pos: string[]): number {
  const runId = pos[0];
  const kind = pos[1];
  const rest = pos.slice(2);
  if (!runId || !kind || rest.length === 0) {
    throw new Error("Usage: jigu friction <run_id> <kind> <note>");
  }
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
