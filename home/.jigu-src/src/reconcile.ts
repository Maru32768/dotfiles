import type { DatabaseSync } from "node:sqlite";
import { inTx, latestVerifiedTree, nowIso, recordEvent } from "./db.ts";
import { commonDir, remoteDefaultHead, sameRepository, treesInRange, tryCommitTree } from "./git.ts";
import type { RunRow, RunStatus } from "./types.ts";

// Marks GATED / READY_TO_LAND runs as LANDED once their verified_tree appears on origin/HEAD after base_sha.
export function reconcileLandedRuns(db: DatabaseSync, top: string): string[] {
  const remoteHead = remoteDefaultHead(top);
  if (!remoteHead) return [];
  const cd = commonDir(top);
  const candidates = cd
    ? (db
        .prepare(
          `SELECT * FROM runs
           WHERE (git_common_dir = ? OR repo_root = ?) AND status IN ('GATED', 'READY_TO_LAND')
           ORDER BY updated_at DESC LIMIT 50`,
        )
        .all(cd, top) as unknown as RunRow[])
    : (db
        .prepare(
          `SELECT * FROM runs
           WHERE repo_root = ? AND status IN ('GATED', 'READY_TO_LAND')
           ORDER BY updated_at DESC LIMIT 50`,
        )
        .all(top) as unknown as RunRow[]);

  const landedIds: string[] = [];
  for (const run of candidates) {
    if (!sameRepository(run.repo_root, top, run.git_common_dir)) continue;
    const verifiedTree = latestVerifiedTree(db, run.run_id);
    if (!verifiedTree) continue;
    const baseTree = tryCommitTree(top, run.base_sha);
    if (baseTree && verifiedTree === baseTree) continue;
    const landedTrees = treesInRange(top, run.base_sha, remoteHead);
    if (!landedTrees.includes(verifiedTree)) continue;

    inTx(db, () => {
      const updated = db
        .prepare(
          "UPDATE runs SET status = 'LANDED', updated_at = ? WHERE run_id = ? AND status IN ('GATED', 'READY_TO_LAND')",
        )
        .run(nowIso(), run.run_id);
      if (updated.changes > 0) {
        recordEvent(db, run.run_id, "STATE_CHANGE", {
          from: run.status,
          to: "LANDED",
          reason: "auto_landed_on_origin_head",
          remote_head: remoteHead,
          verified_tree: verifiedTree,
          retries_reset: false,
        });
        landedIds.push(run.run_id);
      }
    });
  }
  return landedIds;
}

export function computeNextCommand(params: {
  hasConfig: boolean;
  run?: { run_id: string; status: RunStatus } | null;
  checkOk?: boolean;
}): string {
  const { hasConfig, run, checkOk } = params;
  if (!run) {
    return hasConfig ? "jigu gate" : "jigu setup";
  }
  switch (run.status) {
    case "RUNNING":
    case "BLOCKED":
      return "jigu gate";
    case "WAITING_HUMAN":
      return `jigu state ${run.run_id} RUNNING --reason "<reason>"`;
    case "GATED":
      return checkOk === false ? "jigu gate" : "git push";
    case "READY_TO_LAND":
      return "git push";
    case "LANDED":
    case "ABORTED":
      return hasConfig ? "jigu gate" : "jigu setup";
  }
}
