import { existsSync } from "node:fs";
import { join } from "node:path";
import { findVerificationsForTree, openDb, parsePassedGates } from "../db.ts";
import { computeDiffAndOracle, formatOracleLines } from "../diff-summary.ts";
import { loadRepoConfig, resolveGates } from "../gates.ts";
import {
  commonDir,
  currentBranch,
  headSha,
  repoTop,
  resolveDefaultBaseSha,
  tryCommitTree,
  tryRepoTop,
  worktreeTreeHash,
} from "../git.ts";
import { BUILTIN_INTEGRITY_GATE } from "../types.ts";

export interface StatusOptions {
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
  const cd = commonDir(top);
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

  if (opts.brief && configInfo.error) {
    console.log(`jigu: invalid .jigu/gates.json (${configInfo.error}) | next: fix .jigu/gates.json`);
    return 0;
  }
  if (opts.brief && !configInfo.exists) {
    if (legacyWfConfig) {
      console.log(
        `jigu: legacy .wf/gates.json found — migrate to .jigu/gates.json (pushes currently logged as UNGATED_PUSH)`,
      );
    } else {
      console.log(`jigu: not configured (.jigu/gates.json missing; optional: jigu setup)`);
    }
    return 0;
  }

  const head = headSha(top);
  const baseSha = resolveDefaultBaseSha(top, head);
  const worktreeTree = worktreeTreeHash(top);
  const headTree = tryCommitTree(top, head);
  const dirtyWorktree = headTree !== null && worktreeTree !== headTree;

  const db = openDb();
  try {
    let resolvedGateDefHash: string | null = null;
    let resolvedConfigHash = "none";
    let requiredGateNames: string[] = [];
    let auditPaths: string[] = [];
    if (!configInfo.error) {
      const resolved = resolveGates(top, baseSha, []);
      resolvedGateDefHash = resolved.gateDefHash;
      resolvedConfigHash = resolved.worktree.rawHash;
      requiredGateNames = [BUILTIN_INTEGRITY_GATE, ...resolved.gates.map((g) => g.name)];
      auditPaths = resolved.auditPaths;
    }

    const candidates = findVerificationsForTree(db, top, worktreeTree);
    const matched = candidates.find((v) => {
      if (v.repo_config_hash !== resolvedConfigHash) return false;
      if (resolvedGateDefHash && v.gate_def_hash === resolvedGateDefHash && v.base_sha === baseSha) return true;
      const passed = new Set(parsePassedGates(v.passed_gates_json));
      return (
        v.base_sha === baseSha && requiredGateNames.length > 0 && requiredGateNames.every((name) => passed.has(name))
      );
    });
    const verified = Boolean(matched);

    const next = !configInfo.exists
      ? "jigu setup"
      : verified
        ? dirtyWorktree
          ? "git commit && git push"
          : "git push"
        : "jigu gate";

    if (opts.brief) {
      const gateSummary = [
        configInfo.gateNames.length > 0 ? configInfo.gateNames.join(",") : "none",
        configInfo.addonCount > 0 ? `+${configInfo.addonCount} addons` : "",
      ]
        .filter(Boolean)
        .join(" ");
      const sourceTag = configInfo.source === "external" ? "external, " : "";
      const stateTag = verified ? "verified" : "unverified";
      console.log(
        `jigu: configured (${sourceTag}gates=${gateSummary}) | branch=${branch} tree=${worktreeTree.slice(0, 8)} ${stateTag} | next: ${next}`,
      );
      return 0;
    }

    const { diffSummary, oracleDiff } = computeDiffAndOracle(top, baseSha, auditPaths, dirtyWorktree);
    const recentGates = cd
      ? db
          .prepare(
            "SELECT gate_name, outcome, exit_code, duration_ms, tree_hash, created_at FROM gate_results WHERE (git_common_dir = ? OR repo_root = ?) AND branch = ? ORDER BY id DESC LIMIT 20",
          )
          .all(cd, top, branch)
      : db
          .prepare(
            "SELECT gate_name, outcome, exit_code, duration_ms, tree_hash, created_at FROM gate_results WHERE repo_root = ? AND branch = ? ORDER BY id DESC LIMIT 20",
          )
          .all(top, branch);

    const out = {
      configured: configInfo.exists,
      config_source: configInfo.source,
      config_path: configInfo.path,
      config_error: configInfo.error,
      branch,
      base_sha: baseSha,
      head_sha: head,
      worktree_tree: worktreeTree,
      head_tree: headTree,
      dirty_worktree: dirtyWorktree,
      verified,
      matched_verification_at: matched?.created_at ?? null,
      diff_summary: diffSummary,
      oracle_diff: oracleDiff,
      recent_gates: recentGates,
      next,
    };

    if (opts.asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      const tag = verified ? "VERIFIED" : "UNVERIFIED";
      console.log(
        `${tag} branch=${branch} tree=${worktreeTree.slice(0, 8)} base=${baseSha.slice(0, 8)} dirty=${dirtyWorktree} | next: ${next}`,
      );
      console.log(
        `Diff: ${diffSummary.total_files} files (+${diffSummary.additions}/-${diffSummary.deletions}) | Tests: +${oracleDiff.added.length} added, ${oracleDiff.modified.length} modified, ${oracleDiff.deleted.length} deleted`,
      );
      for (const line of formatOracleLines(oracleDiff)) console.log(line);
    }
    return 0;
  } finally {
    db.close();
  }
}
