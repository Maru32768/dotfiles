import { existsSync } from "node:fs";
import { join } from "node:path";
import { getRun, latestRunForRepo, latestVerifiedTree, openDb } from "../db.ts";
import { loadRepoConfig } from "../gates.ts";
import { currentBranch, headSha, repoTop, tryCommitTree, tryRepoTop, worktreeTreeHash } from "../git.ts";
import { computeNextCommand, reconcileLandedRuns } from "../reconcile.ts";
import { isPidAlive } from "../state-machine.ts";

export interface StatusOptions {
  runId?: string;
  asJson: boolean;
  brief: boolean;
}

export function cmdStatus(cwd: string, opts: StatusOptions): number {
  const top = opts.brief ? tryRepoTop(cwd) : repoTop(cwd);
  if (!top) {
    if (opts.asJson) {
      console.log(JSON.stringify({ found: false, in_git_repo: false }));
    }
    return 0;
  }
  const branch = currentBranch(top);
  const legacyWfConfig = existsSync(join(top, ".wf", "gates.json"));
  let configInfo: {
    exists: boolean;
    source: "repo" | "external" | "none";
    path: string | null;
    gateNames: string[];
    addonCount: number;
    error: string | null;
  };
  try {
    const loaded = loadRepoConfig(top);
    configInfo = {
      exists: loaded.exists,
      source: loaded.source,
      path: loaded.path,
      gateNames: (loaded.config.default_gates ?? []).map((g) => g.name),
      addonCount: (loaded.config.path_addons ?? []).length,
      error: null,
    };
  } catch (err) {
    configInfo = {
      exists: true,
      source: "none",
      path: null,
      gateNames: [],
      addonCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const db = openDb();
  try {
    reconcileLandedRuns(db, top);
    const run = opts.runId ? getRun(db, opts.runId) : latestRunForRepo(db, top, branch);

    let next = computeNextCommand({ hasConfig: configInfo.exists, run });
    if (run && run.status === "GATED") {
      const verifiedTree = latestVerifiedTree(db, run.run_id);
      if (verifiedTree) {
        const curTree = worktreeTreeHash(top);
        const curHeadTree = tryCommitTree(top, headSha(top));
        if (curTree !== verifiedTree) {
          next = "jigu gate";
        } else if (curHeadTree !== verifiedTree) {
          next = "git commit && git push";
        } else {
          next = "git push";
        }
      }
    }

    if (opts.brief) {
      if (configInfo.error) {
        console.log(`jigu: invalid .jigu/gates.json (${configInfo.error}) | next: fix .jigu/gates.json`);
        return 0;
      }
      if (!configInfo.exists) {
        if (legacyWfConfig) {
          console.log(
            `jigu: legacy .wf/gates.json found — migrate to .jigu/gates.json (pushes currently logged as UNGATED_PUSH)`,
          );
        } else {
          console.log(`jigu: not configured (.jigu/gates.json missing; optional: jigu setup)`);
        }
        return 0;
      }
      const gateSummary = [
        configInfo.gateNames.length > 0 ? configInfo.gateNames.join(",") : "none",
        configInfo.addonCount > 0 ? `+${configInfo.addonCount} addons` : "",
      ]
        .filter(Boolean)
        .join(" ");
      const sourceTag = configInfo.source === "external" ? "external, " : "";
      if (!run || run.status === "LANDED" || run.status === "ABORTED") {
        console.log(
          `jigu: configured (${sourceTag}gates=${gateSummary}) | branch=${branch} no active run | next: ${next}`,
        );
        return 0;
      }
      console.log(
        `jigu: configured (${sourceTag}gates=${gateSummary}) | run=${run.run_id} status=${run.status} retries=${run.retry_count}/${run.max_retries} | next: ${next}`,
      );
      return 0;
    }

    if (!run) {
      console.log(
        opts.asJson
          ? JSON.stringify({ found: false, configured: configInfo.exists, legacy_wf_config: legacyWfConfig, next })
          : "No jigu run found.",
      );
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
    const out = {
      found: true,
      configured: configInfo.exists,
      config_source: configInfo.source,
      config_path: configInfo.path,
      legacy_wf_config: legacyWfConfig,
      run,
      stale_owner_detected: staleOwner,
      recent_gates: gates,
      frictions,
      next,
    };
    console.log(
      opts.asJson
        ? JSON.stringify(out, null, 2)
        : `Run ${run.run_id} | status=${run.status} | retries=${run.retry_count}/${run.max_retries} | staleOwner=${staleOwner} | next=${next}`,
    );
    return 0;
  } finally {
    db.close();
  }
}
