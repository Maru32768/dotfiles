import { inTx, latestRunForRepo, openDb, recordEvent, recordGuardEvent } from "../db.ts";
import { commonDir, currentBranch, headSha, repoTop } from "../git.ts";

export function cmdSkip(cwd: string, rawReason: string | undefined, asJson: boolean): number {
  const reason = (rawReason ?? "").trim();
  if (!reason) {
    throw new Error('Usage: jigu skip --reason "<reason>"');
  }
  const top = repoTop(cwd);
  const cd = commonDir(top) ?? top;
  const branch = currentBranch(top);
  const sha = headSha(top);

  const db = openDb();
  try {
    const run = latestRunForRepo(db, top, branch);
    inTx(db, () => {
      db.prepare("INSERT INTO manual_skips(git_common_dir, commit_sha, reason, created_at) VALUES (?, ?, ?, ?)").run(
        cd,
        sha,
        reason,
        new Date().toISOString(),
      );
      recordGuardEvent(db, {
        repoRoot: top,
        gitCommonDir: cd,
        branch,
        action: "skip",
        decision: "MANUAL_SKIP",
        reason,
        targetRef: `refs/heads/${branch}`,
        targetSha: sha,
        runId: run?.run_id ?? null,
      });
      if (run) {
        recordEvent(db, run.run_id, "FRICTION", {
          kind: "manual_skip",
          commit_sha: sha,
          reason,
        });
      }
    });
    const out = {
      ok: true,
      commit_sha: sha,
      branch,
      reason,
      one_time: true,
      next: "git push",
    };
    console.log(asJson ? JSON.stringify(out, null, 2) : `Recorded one-time skip for ${sha.slice(0, 8)} (${reason}).`);
    return 0;
  } finally {
    db.close();
  }
}
