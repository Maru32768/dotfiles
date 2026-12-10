import { resolve } from "node:path";
import { getRun, latestRunForRepo, openDb, parseSavedCmds } from "../db.ts";
import { computeInputFingerprint, fileHashOrNone, lockfilesHash } from "../fingerprint.ts";
import { loadRepoConfig, resolveGates } from "../gates.ts";
import { currentBranch, repoTop, resolveCommitSha, sameRepository, worktreeTreeHash } from "../git.ts";
import { computeNextCommand, reconcileLandedRuns } from "../reconcile.ts";
import { isAcceptanceApproved, requiredApprovalScopes } from "../state-machine.ts";
import type { GateOutcome } from "../types.ts";

export interface CheckOptions {
  runId?: string;
  base?: string;
  spec?: string;
  cmds?: string[];
  asJson: boolean;
}

export function cmdCheck(cwd: string, opts: CheckOptions): number {
  const top = repoTop(cwd);
  const branch = currentBranch(top);
  const db = openDb();
  try {
    reconcileLandedRuns(db, top);
    const run = opts.runId ? getRun(db, opts.runId) : latestRunForRepo(db, top, branch);
    if (!run) {
      if (opts.asJson) {
        console.log(JSON.stringify({ ok: false, reason: "no_run", next: "jigu gate" }, null, 2));
      } else {
        console.error("No jigu run found for this branch.");
      }
      return 1;
    }
    if (opts.runId && !sameRepository(run.repo_root, top, run.git_common_dir)) {
      throw new Error(`Run ${run.run_id} belongs to ${run.repo_root}, not to this repository (${top}).`);
    }
    if (opts.base && resolveCommitSha(top, opts.base) !== run.base_sha) {
      throw new Error(`Cannot override --base on existing run ${run.run_id} (fixed base_sha=${run.base_sha}).`);
    }
    const baseSha = run.base_sha;
    const specPath = opts.spec ? resolve(cwd, opts.spec) : run.spec_path;
    const specHash = fileHashOrNone(specPath);
    const effectiveCmds = opts.cmds ?? parseSavedCmds(run.cli_cmds_json);
    const { gates, gateDefHash, gatesConfigHash, touchedAcceptance, gateConfigWeakenings } = resolveGates(
      top,
      baseSha,
      effectiveCmds,
    );
    const nowTree = worktreeTreeHash(top);
    const lockHash = lockfilesHash(top);
    const nowFp = computeInputFingerprint(nowTree, baseSha, specHash, gateDefHash, lockHash);

    const acceptanceApproved = isAcceptanceApproved(
      db,
      run.run_id,
      baseSha,
      nowTree,
      gatesConfigHash,
      requiredApprovalScopes(touchedAcceptance, gateConfigWeakenings),
    );

    const rows = gates.map((g) => {
      const latest = db
        .prepare(
          "SELECT outcome, input_fingerprint, exit_code, head_sha FROM gate_results WHERE run_id = ? AND gate_name = ? ORDER BY id DESC LIMIT 1",
        )
        .get(run.run_id, g.name) as
        { outcome: GateOutcome; input_fingerprint: string; exit_code: number; head_sha: string } | undefined;
      if (!latest) return { gate: g.name, state: "MISSING" };
      if (latest.input_fingerprint !== nowFp) {
        return { gate: g.name, state: "STALE", recorded_outcome: latest.outcome };
      }
      return { gate: g.name, state: latest.outcome };
    });

    const ok =
      run.status !== "ABORTED" &&
      acceptanceApproved &&
      rows.length > 0 &&
      rows.every((r) => r.state === "PASS" || r.state === "FLAKY_WARNING");
    const hasConfig = loadRepoConfig(top).exists;
    const next = ok
      ? "git push"
      : !acceptanceApproved
        ? "jigu gate --approve-acceptance-change"
        : computeNextCommand({ hasConfig, run, checkOk: false });
    const out = {
      run_id: run.run_id,
      ok,
      run_status: run.status,
      current_fingerprint: nowFp,
      unapproved_acceptance_tests: acceptanceApproved ? [] : touchedAcceptance,
      unapproved_gate_config_weakenings: acceptanceApproved ? [] : gateConfigWeakenings,
      gates: rows,
      next,
    };

    if (opts.asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const r of rows) console.log(`${r.state.padEnd(13)} ${r.gate}`);
      if (!acceptanceApproved) {
        console.log(`UNAPPROVED    ${[...touchedAcceptance, ...gateConfigWeakenings].join(", ")}`);
      }
    }
    return ok ? 0 : 1;
  } finally {
    db.close();
  }
}
