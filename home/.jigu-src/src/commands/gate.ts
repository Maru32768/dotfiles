import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { artifactsDir, getRun, inTx, latestRunForRepo, nowIso, openDb, parseSavedCmds, recordEvent } from "../db.ts";
import { computeInputFingerprint, fileHashOrNone, lockfilesHash } from "../fingerprint.ts";
import { classifyFailure, loadRepoConfig, resolveGates, runShellOrExec } from "../gates.ts";
import {
  commonDir,
  currentBranch,
  headSha,
  repoTop,
  resolveCommitSha,
  sameRepository,
  worktreeTreeHash,
} from "../git.ts";
import { computeNextCommand, reconcileLandedRuns } from "../reconcile.ts";
import {
  countConsecutiveEnvBlocked,
  isPidAlive,
  MAX_CONSECUTIVE_ENV_BLOCKED,
  requiredApprovalScopes,
} from "../state-machine.ts";
import type { GateOutcome, RunRow, RunStatus } from "../types.ts";
import { insertRunRecord, type InitOptions } from "./init.ts";

export interface GateOptions extends InitOptions {
  approveAcceptanceChange: boolean;
  asJson: boolean;
}

function isTerminal(status: RunStatus): boolean {
  return status === "LANDED" || status === "ABORTED";
}

export function cmdGate(cwd: string, opts: GateOptions): number {
  const top = repoTop(cwd);
  const branch = currentBranch(top);
  const head = headSha(top);
  const cd = commonDir(top);
  const db = openDb();

  try {
    reconcileLandedRuns(db, top);
    let run: RunRow | undefined;
    if (opts.runId) {
      run = getRun(db, opts.runId);
      if (!run) throw new Error(`Unknown run_id: ${opts.runId}`);
      if (!sameRepository(run.repo_root, top, run.git_common_dir)) {
        throw new Error(`Run ${run.run_id} belongs to ${run.repo_root}, not to this repository (${top}).`);
      }
      if (isTerminal(run.status)) {
        throw new Error(`Run ${run.run_id} is already ${run.status}; start a new run with jigu init.`);
      }
    } else {
      run = latestRunForRepo(db, top, branch);
    }

    let autoInitialized = false;
    let approvalConsumedForBase = false;
    if (!run || isTerminal(run.status)) {
      const created = insertRunRecord(db, cwd, opts);
      const inserted = getRun(db, created.run.run_id);
      if (!inserted) throw new Error(`Failed to load newly initialized run: ${created.run.run_id}`);
      run = inserted;
      autoInitialized = true;
      approvalConsumedForBase = created.approvalConsumedForBase;
    }
    // One --approve-acceptance-change approves one thing: a base advance it paid for here leaves the diff unapproved.
    const approved = opts.approveAcceptanceChange && !approvalConsumedForBase;

    const runId = run.run_id;
    let lockClaimed = false;
    const claim = inTx(db, () => {
      const fresh = getRun(db, runId);
      if (!fresh) throw new Error(`Run disappeared: ${runId}`);
      if (isTerminal(fresh.status)) {
        throw new Error(`Run ${fresh.run_id} is already ${fresh.status}; start a new run with jigu init.`);
      }
      if (fresh.retry_count >= fresh.max_retries) return { fresh, exhausted: true };
      if (fresh.owner_pid > 0 && fresh.owner_pid !== process.pid) {
        if (isPidAlive(fresh.owner_pid)) {
          throw new Error(
            `Another jigu gate process (pid=${fresh.owner_pid}) is already running for run ${fresh.run_id}.`,
          );
        }
        recordEvent(db, fresh.run_id, "RECOVERED_STALE_OWNER", {
          previous_pid: fresh.owner_pid,
          new_pid: process.pid,
        });
      }
      db.prepare(
        "UPDATE runs SET owner_pid = ?, git_common_dir = COALESCE(git_common_dir, ?), updated_at = ? WHERE run_id = ?",
      ).run(process.pid, cd, nowIso(), fresh.run_id);
      lockClaimed = true;
      return { fresh, exhausted: false };
    });
    const activeRun = claim.fresh;

    try {
      // Block whenever retry budget is exhausted, regardless of status manipulation
      if (claim.exhausted) {
        const msg = {
          run_id: activeRun.run_id,
          status: activeRun.status,
          reason: "retry_limit_reached",
          retry_count: activeRun.retry_count,
          max_retries: activeRun.max_retries,
          next: `jigu state ${activeRun.run_id} RUNNING --reason "<reason>"`,
        };
        console.log(
          opts.asJson
            ? JSON.stringify(msg, null, 2)
            : `BLOCKED: run ${activeRun.run_id} reached max retries (${activeRun.retry_count}/${activeRun.max_retries}). Reset state explicitly after human review.`,
        );
        return 3;
      }

      if (opts.base && resolveCommitSha(top, opts.base) !== activeRun.base_sha) {
        throw new Error(
          `Cannot override --base on existing run ${activeRun.run_id} (fixed base_sha=${activeRun.base_sha}). Start a new run with jigu init if base changed.`,
        );
      }
      const baseSha = activeRun.base_sha;
      const specPath = opts.spec ? resolve(cwd, opts.spec) : activeRun.spec_path;
      const specHash = fileHashOrNone(specPath);
      const initialTree = worktreeTreeHash(top);
      const effectiveCmds = opts.cmds ?? parseSavedCmds(activeRun.cli_cmds_json);
      const cliCmdsJson = effectiveCmds.length > 0 ? JSON.stringify(effectiveCmds) : null;
      const { gates, gateDefHash, gatesConfigHash, touchedAcceptance, gateConfigWeakenings } = resolveGates(
        top,
        baseSha,
        effectiveCmds,
      );
      if (worktreeTreeHash(top) !== initialTree) {
        throw new Error("The worktree changed while the gates were being resolved; re-run jigu gate on a quiet tree.");
      }
      const scopes = requiredApprovalScopes(touchedAcceptance, gateConfigWeakenings);
      if (scopes.length > 0 && !approved) {
        inTx(db, () => {
          db.prepare(
            "UPDATE runs SET status = 'WAITING_HUMAN', updated_at = ? WHERE run_id = ? AND status NOT IN ('LANDED', 'ABORTED')",
          ).run(nowIso(), activeRun.run_id);
          if (touchedAcceptance.length > 0) {
            recordEvent(db, activeRun.run_id, "PROTECTED_ACCEPTANCE_MODIFIED", {
              head_sha: head,
              files: touchedAcceptance,
            });
          }
          if (gateConfigWeakenings.length > 0) {
            recordEvent(db, activeRun.run_id, "GATE_CONFIG_WEAKENED", {
              base_sha: baseSha,
              head_sha: head,
              reasons: gateConfigWeakenings,
            });
          }
        });
        const reason =
          gateConfigWeakenings.length > 0 ? "gates_config_weakened" : "protected_acceptance_tests_modified";
        const out = {
          run_id: activeRun.run_id,
          status: "WAITING_HUMAN",
          reason,
          files: touchedAcceptance,
          weakenings: gateConfigWeakenings,
          next: "jigu gate --approve-acceptance-change",
        };
        console.log(
          opts.asJson
            ? JSON.stringify(out, null, 2)
            : `WAITING_HUMAN: ${reason} (${[...touchedAcceptance, ...gateConfigWeakenings].join(", ")}). Re-run with --approve-acceptance-change after human approval.`,
        );
        return 4;
      }
      if (scopes.length > 0) {
        inTx(db, () => {
          recordEvent(db, activeRun.run_id, "ACCEPTANCE_APPROVED", {
            scope: scopes,
            base_sha: baseSha,
            tree: initialTree,
            gates_config_hash: gatesConfigHash,
            files: touchedAcceptance,
            gate_config_weakenings: gateConfigWeakenings,
          });
        });
      }

      if (gates.length === 0) {
        throw new Error("No gates defined. Add .jigu/gates.json (or run jigu setup) or pass --cmd name=command.");
      }

      const lockHash = lockfilesHash(top);
      const artDir = artifactsDir(activeRun.run_id);
      const results: Array<{
        gate: string;
        kind: string;
        exit_code: number;
        outcome: GateOutcome;
        input_fingerprint: string;
        duration_ms: number;
        artifact_path: string;
      }> = [];

      let anyTestFailed = false;
      let anyEnvBlocked = false;
      let anyFlaky = false;
      const fingerprintOf = (tree: string) => computeInputFingerprint(tree, baseSha, specHash, gateDefHash, lockHash);
      const initialFp = fingerprintOf(initialTree);

      for (const g of gates) {
        const beforeTree = worktreeTreeHash(top);
        const beforeFp = fingerprintOf(beforeTree);
        const exec = runShellOrExec(g.cmd, top, artDir, baseSha);
        const afterTree = worktreeTreeHash(top);
        // A tree that moved during or between gates means no single tree passed every gate.
        const mutatedWorktree = beforeTree !== initialTree || afterTree !== initialTree;
        const recordedFp = mutatedWorktree ? `${initialFp}>${fingerprintOf(afterTree)}` : beforeFp;

        const logFile = join(artDir, `gate-${g.name.replace(/[^a-zA-Z0-9._-]/g, "_")}-${Date.now()}.log`);
        writeFileSync(
          logFile,
          `CMD: ${JSON.stringify(g.cmd)}\nEXIT: ${exec.rc}\n--- STDOUT ---\n${exec.stdout}\n--- STDERR ---\n${exec.stderr}\n`,
          "utf8",
        );

        let outcome: GateOutcome;
        if (mutatedWorktree) {
          outcome = "TEST_FAILED";
          anyTestFailed = true;
        } else if (exec.rc === 0) {
          const prevFail = db
            .prepare(
              "SELECT 1 FROM gate_results WHERE run_id = ? AND gate_name = ? AND input_fingerprint = ? AND outcome = 'TEST_FAILED' LIMIT 1",
            )
            .get(activeRun.run_id, g.name, beforeFp);
          if (prevFail) {
            outcome = "FLAKY_WARNING";
            anyFlaky = true;
          } else {
            outcome = "PASS";
          }
        } else {
          const cls = classifyFailure(exec.rc, exec.stderr, exec.spawnErrorCode, g.envBlockedExitCodes);
          outcome = cls;
          if (cls === "ENV_BLOCKED") anyEnvBlocked = true;
          else anyTestFailed = true;
        }

        inTx(db, () => {
          db.prepare(
            `INSERT INTO gate_results(run_id, gate_name, kind, cmd_json, exit_code, outcome, input_fingerprint, head_sha, artifact_path, duration_ms, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            activeRun.run_id,
            g.name,
            g.kind,
            JSON.stringify(g.cmd),
            exec.rc,
            outcome,
            recordedFp,
            head,
            logFile,
            exec.durationMs,
            nowIso(),
          );
          if (outcome === "FLAKY_WARNING") {
            recordEvent(db, activeRun.run_id, "FRICTION", {
              kind: "FLAKY_WARNING",
              gate: g.name,
              input_fingerprint: beforeFp,
            });
          } else if (outcome === "ENV_BLOCKED") {
            recordEvent(db, activeRun.run_id, "FRICTION", {
              kind: "ENV_BLOCKED",
              gate: g.name,
              exit_code: exec.rc,
            });
          } else if (mutatedWorktree) {
            recordEvent(db, activeRun.run_id, "WORKTREE_MUTATED_DURING_GATE", { gate: g.name });
          }
        });

        results.push({
          gate: g.name,
          kind: g.kind,
          exit_code: exec.rc,
          outcome,
          input_fingerprint: recordedFp,
          duration_ms: exec.durationMs,
          artifact_path: logFile,
        });
      }

      let nextStatus: RunStatus;
      let nextRetry = activeRun.retry_count;
      let frictionHint: string | null = null;

      if (anyEnvBlocked && !anyTestFailed) {
        const consecutiveBlocked = countConsecutiveEnvBlocked(db, activeRun.run_id);
        if (consecutiveBlocked >= MAX_CONSECUTIVE_ENV_BLOCKED) {
          nextStatus = "WAITING_HUMAN";
          frictionHint = "ENV_BLOCKED_LIMIT_REACHED: 環境障害が連続したため停止しました(reflect/correct起動候補)。";
        } else {
          nextStatus = "BLOCKED";
          frictionHint = "ENV_BLOCKED: 環境障害を解消して同じ入力で再実行してください(reflect/correct候補)。";
        }
      } else if (anyTestFailed) {
        nextRetry = activeRun.retry_count + 1;
        if (nextRetry >= activeRun.max_retries) {
          nextStatus = "WAITING_HUMAN";
          frictionHint = "RETRY_LIMIT_REACHED: リトライ上限に達しました(reflect/correct起動候補)。";
        } else {
          nextStatus = "RUNNING";
        }
      } else {
        nextStatus = "GATED";
        if (anyFlaky) {
          frictionHint = "FLAKY_WARNING: 同一入力でTEST_FAILED後に成功しました。原因確認を推奨(reflect/correct候補)。";
        }
      }

      inTx(db, () => {
        const fresh = getRun(db, activeRun.run_id);
        if (!fresh || isTerminal(fresh.status) || fresh.owner_pid !== process.pid) {
          throw new Error(
            `Run ${activeRun.run_id} changed while gating (status=${fresh?.status ?? "missing"}, owner_pid=${fresh?.owner_pid ?? "?"}); gate results are recorded but the run status was not updated.`,
          );
        }
        db.prepare(
          `UPDATE runs SET status = ?, spec_path = ?, spec_hash = ?, gate_def_hash = ?, cli_cmds_json = ?, retry_count = ?, owner_pid = 0, updated_at = ? WHERE run_id = ?`,
        ).run(nextStatus, specPath, specHash, gateDefHash, cliCmdsJson, nextRetry, nowIso(), activeRun.run_id);
        if (nextRetry >= activeRun.max_retries && anyTestFailed) {
          recordEvent(db, activeRun.run_id, "FRICTION", {
            kind: "RETRY_LIMIT_REACHED",
            retry_count: nextRetry,
            max_retries: activeRun.max_retries,
          });
        }
        recordEvent(db, activeRun.run_id, "GATE_SUMMARY", {
          status: nextStatus,
          retry_count: nextRetry,
          head_sha: head,
          verified_tree: nextStatus === "GATED" ? initialTree : null,
          results: results.map((r) => ({ gate: r.gate, outcome: r.outcome })),
        });
      });

      const hasConfig = loadRepoConfig(top).exists;
      const next = computeNextCommand({
        hasConfig,
        run: { run_id: activeRun.run_id, status: nextStatus },
        checkOk: nextStatus === "GATED",
      });
      const summary = {
        run_id: activeRun.run_id,
        auto_initialized: autoInitialized,
        status: nextStatus,
        retry_count: nextRetry,
        max_retries: activeRun.max_retries,
        spec_hash: specHash,
        gate_def_hash: gateDefHash,
        verified_tree: nextStatus === "GATED" ? initialTree : null,
        results,
        friction_hint: frictionHint,
        next,
      };

      if (opts.asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        for (const r of results) {
          console.log(`${r.outcome.padEnd(13)} ${r.gate} (${r.duration_ms}ms, exit=${r.exit_code})`);
        }
        console.log(`Run ${activeRun.run_id}: status=${nextStatus} (retries=${nextRetry}/${activeRun.max_retries})`);
        if (frictionHint) console.log(`Note: ${frictionHint}`);
      }

      if (nextStatus === "GATED") return 0;
      if (nextStatus === "BLOCKED") return 2;
      if (nextStatus === "WAITING_HUMAN") return 3;
      return 1;
    } finally {
      if (lockClaimed) {
        try {
          db.prepare("UPDATE runs SET owner_pid = 0 WHERE run_id = ? AND owner_pid = ?").run(
            activeRun.run_id,
            process.pid,
          );
        } catch {
          // ignore cleanup failure on exit
        }
      }
    }
  } finally {
    db.close();
  }
}
