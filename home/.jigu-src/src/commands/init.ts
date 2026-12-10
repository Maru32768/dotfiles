import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTx, latestRunForRepo, latestVerifiedTree, nowIso, openDb, recordEvent } from "../db.ts";
import { JiguExitError } from "../errors.ts";
import { fileHashOrNone } from "../fingerprint.ts";
import { resolveGates } from "../gates.ts";
import {
  commitTree,
  commonDir,
  currentBranch,
  headSha,
  isAncestor,
  mergeBase,
  remoteDefaultHead,
  repoTop,
  resolveCommitSha,
} from "../git.ts";
import { reconcileLandedRuns } from "../reconcile.ts";
import type { RunRow, RunStatus } from "../types.ts";

export interface InitOptions {
  runId?: string;
  stackId?: string;
  base?: string;
  spec?: string;
  risk?: string;
  maxRetries?: number;
  cmds?: string[];
  approveAcceptanceChange?: boolean;
}

export interface InitResult {
  run_id: string;
  status: RunStatus;
  repo_root: string;
  git_common_dir: string | null;
  branch: string;
  base_sha: string;
  spec_hash: string;
  gate_def_hash: string;
  next: string;
}

// A new run on a branch resets base_sha, the retry count and the approvals, so it must not be a way to make
// committed changes to protected tests or .jigu/gates.json part of the base. Returns why the new base needs a human.
function baseChangeBlock(
  top: string,
  prev: RunRow | undefined,
  baseSha: string,
  verifiedTree: string | null,
): string | null {
  if (!prev) return null;
  if ((prev.status === "ABORTED" || prev.status === "LANDED") && prev.base_sha === baseSha) return null;
  if (prev.status === "ABORTED") return "base_sha_changed_after_abort";
  if (prev.status !== "LANDED") return "active_run_exists";
  if (verifiedTree !== null && commitTree(top, baseSha) === verifiedTree) return null;
  const remoteHead = remoteDefaultHead(top);
  if (remoteHead !== null && isAncestor(top, baseSha, remoteHead)) return null;
  return "base_not_verified_after_landing";
}

function resolveDefaultBaseSha(top: string, head: string): string {
  const remoteHead = remoteDefaultHead(top);
  if (!remoteHead) return head;
  return mergeBase(top, head, remoteHead) ?? head;
}

// approvalConsumedForBase: --approve-acceptance-change was spent on base_advance and covers nothing else in this call.
export function insertRunRecord(
  db: DatabaseSync,
  cwd: string,
  opts: InitOptions,
): { run: InitResult; approvalConsumedForBase: boolean } {
  const top = repoTop(cwd);
  reconcileLandedRuns(db, top);
  const cd = commonDir(top);
  const branch = currentBranch(top);
  const head = headSha(top);
  const baseSha = opts.base ? resolveCommitSha(top, opts.base) : resolveDefaultBaseSha(top, head);
  const runId = opts.runId || `${branch.replace(/[^a-zA-Z0-9._-]/g, "-")}-${randomBytes(4).toString("hex")}`;
  const stackId = opts.stackId ?? null;
  const risk = opts.risk || "medium";
  const maxRetries = opts.maxRetries ?? 3;
  const specPath = opts.spec ? resolve(cwd, opts.spec) : null;
  const specHash = fileHashOrNone(specPath);
  const cliCmdsJson = opts.cmds?.length ? JSON.stringify(opts.cmds) : null;
  const { gateDefHash } = resolveGates(top, baseSha, opts.cmds ?? []);

  // One transaction from reading the previous run to inserting the new one, so concurrent inits cannot both pass.
  const outcome = inTx(db, () => {
    const prev = latestRunForRepo(db, top, branch);
    const block = baseChangeBlock(top, prev, baseSha, prev ? latestVerifiedTree(db, prev.run_id) : null);
    if (prev && block && !opts.approveAcceptanceChange) {
      const payload = {
        reason: block,
        branch,
        previous_run_id: prev.run_id,
        previous_status: prev.status,
        existing_base_sha: prev.base_sha,
        requested_base_sha: baseSha,
        head_sha: head,
        next: `jigu init --approve-acceptance-change`,
      };
      recordEvent(db, prev.run_id, "BASE_SHA_ADVANCE_BLOCKED", payload);
      return { blocked: { prev, block, payload } };
    }
    const ts = nowIso();
    if (prev && block === "active_run_exists") {
      db.prepare(
        "UPDATE runs SET status = 'ABORTED', updated_at = ? WHERE run_id = ? AND status NOT IN ('LANDED', 'ABORTED')",
      ).run(ts, prev.run_id);
      recordEvent(db, prev.run_id, "STATE_CHANGE", {
        from: prev.status,
        to: "ABORTED",
        reason: `superseded by ${runId}`,
        retries_reset: false,
      });
    }
    db.prepare(
      `INSERT INTO runs(run_id, stack_id, repo_root, git_common_dir, branch, base_sha, status, spec_path, spec_hash, gate_def_hash, cli_cmds_json, risk, retry_count, max_retries, owner_pid, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?, 0, ?, 0, ?, ?)`,
    ).run(
      runId,
      stackId,
      top,
      cd,
      branch,
      baseSha,
      specPath,
      specHash,
      gateDefHash,
      cliCmdsJson,
      risk,
      maxRetries,
      ts,
      ts,
    );
    recordEvent(db, runId, "INIT", {
      repo_root: top,
      git_common_dir: cd,
      branch,
      base_sha: baseSha,
      risk,
      max_retries: maxRetries,
      spec_path: specPath,
    });
    if (prev && block) {
      recordEvent(db, runId, "ACCEPTANCE_APPROVED", {
        scope: ["base_advance"],
        reason: block,
        previous_run_id: prev.run_id,
        previous_base_sha: prev.base_sha,
        base_sha: baseSha,
      });
    }
    return { blocked: null, approvalConsumedForBase: Boolean(prev && block) };
  });

  if (outcome.blocked) {
    const { prev, block, payload } = outcome.blocked;
    throw new JiguExitError(
      `New run on ${branch} needs human approval (${block}); previous run ${prev.run_id} is ${prev.status} with base ${prev.base_sha.slice(0, 8)}. Re-run with --approve-acceptance-change after human approval.`,
      4,
      { status: "WAITING_HUMAN", ...payload },
    );
  }

  return {
    run: {
      run_id: runId,
      status: "RUNNING",
      repo_root: top,
      git_common_dir: cd,
      branch,
      base_sha: baseSha,
      spec_hash: specHash,
      gate_def_hash: gateDefHash,
      next: "jigu gate",
    },
    approvalConsumedForBase: outcome.approvalConsumedForBase,
  };
}

export function cmdInit(cwd: string, opts: InitOptions, asJson: boolean): number {
  const db = openDb();
  try {
    const out = insertRunRecord(db, cwd, opts).run;
    console.log(
      asJson
        ? JSON.stringify(out, null, 2)
        : `Initialized run ${out.run_id} (status=RUNNING, base=${out.base_sha.slice(0, 8)})`,
    );
    return 0;
  } finally {
    db.close();
  }
}
