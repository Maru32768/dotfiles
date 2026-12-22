import { inTx, openDb, recordEvent } from "../db.ts";
import { commonDir, repoTop, tryResolveCommitSha } from "../git.ts";

function sliceKey(top: string, commit?: string, pr?: string): string {
  if (pr !== undefined && commit === undefined && /^[1-9]\d*$/.test(pr)) return `pr:${pr}`;
  if (commit !== undefined && pr === undefined && /^[a-f0-9]{7,64}$/i.test(commit)) {
    const sha = tryResolveCommitSha(top, commit);
    if (sha?.startsWith(commit.toLowerCase())) return `commit:${sha}`;
  }
  throw new Error("Expected exactly one of --commit <existing commit SHA> or --pr <positive number>");
}

export function cmdSlice(cwd: string, commit?: string, pr?: string, asJson = false): number {
  const top = repoTop(cwd);
  const dir = commonDir(top);
  if (!dir) throw new Error("Cannot locate the Git common directory");
  const key = sliceKey(top, commit, pr);
  const db = openDb();
  try {
    const result = inTx(db, () => {
      const row = db
        .prepare(
          `SELECT count(*) AS total, count(*) FILTER (WHERE json_extract(payload_json, '$.key') = ?) AS seen
           FROM events WHERE event_type = 'SLICE_LANDED' AND git_common_dir = ?`,
        )
        .get(key, dir) as { total: number; seen: number };
      const recorded = row.seen === 0;
      if (recorded) recordEvent(db, top, dir, null, "SLICE_LANDED", { key });
      const count = row.total + Number(recorded);
      return { key, recorded, count, inventory_due: recorded && count % 10 === 0 };
    });
    if (asJson) console.log(JSON.stringify(result));
    else {
      const status = result.recorded ? "recorded" : "already recorded";
      console.log(`Slice ${key} ${status} (total=${result.count})${result.inventory_due ? " INVENTORY_DUE" : ""}`);
    }
    return 0;
  } finally {
    db.close();
  }
}
