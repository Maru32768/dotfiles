import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  artifactsDir,
  claimGateLock,
  consecutiveFailuresForGate,
  hasPriorFailureForFingerprint,
  inTx,
  nowIso,
  openDb,
  recordEvent,
  releaseGateLock,
} from "../db.ts";
import { computeDiffAndOracle, formatOracleLines } from "../diff-summary.ts";
import { computeInputFingerprint, lockfilesHash } from "../fingerprint.ts";
import { classifyFailure, resolveGates, runShellOrExec } from "../gates.ts";
import {
  commonDir,
  currentBranch,
  headSha,
  repoTop,
  resolveCommitSha,
  resolveDefaultBaseSha,
  tryCommitTree,
  worktreeTreeHash,
} from "../git.ts";
import { runIntegrityCheck } from "../integrity.ts";
import { BUILTIN_INTEGRITY_GATE, type GateOutcome } from "../types.ts";

export const THRASH_FAILURE_THRESHOLD = 4;

export interface GateOptions {
  base?: string;
  cmds?: string[];
  asJson: boolean;
}

interface GateResultItem {
  gate: string;
  kind: string;
  exit_code: number;
  outcome: GateOutcome;
  input_fingerprint: string;
  duration_ms: number;
  artifact_path: string;
}

export function cmdGate(cwd: string, opts: GateOptions): number {
  const top = repoTop(cwd);
  const branch = currentBranch(top);
  const head = headSha(top);
  const cd = commonDir(top);
  const db = openDb();

  try {
    const { lockKey } = claimGateLock(db, top, cd, branch);
    try {
      const baseSha = opts.base ? resolveCommitSha(top, opts.base) : resolveDefaultBaseSha(top, head);
      const initialTree = worktreeTreeHash(top);
      const headTree = tryCommitTree(top, head);
      const dirtyWorktree = headTree !== null && initialTree !== headTree;

      const resolved = resolveGates(top, baseSha, opts.cmds ?? []);
      if (worktreeTreeHash(top) !== initialTree) {
        throw new Error("The worktree changed while the gates were being resolved; re-run jigu gate on a quiet tree.");
      }

      const { diffSummary, oracleDiff } = computeDiffAndOracle(top, baseSha, resolved.auditPaths, dirtyWorktree);
      const lockHash = lockfilesHash(top);
      const artDir = artifactsDir(`${branch}-${initialTree.slice(0, 8)}`);
      const fingerprintOf = (tree: string) => computeInputFingerprint(tree, baseSha, resolved.gateDefHash, lockHash);
      const initialFp = fingerprintOf(initialTree);

      const results: GateResultItem[] = [];
      let anyTestFailed = false;
      let anyEnvBlocked = false;
      let anyFlaky = false;

      // 1. Builtin integrity gate runs first so deleting all gates in .jigu/gates.json fails as a weakening.
      const integrityBeforeTree = worktreeTreeHash(top);
      const integrityRes = runIntegrityCheck(
        top,
        baseSha,
        resolved.baseLoad,
        resolved.worktree,
        resolved.integrityIgnorePaths,
      );
      const integrityAfterTree = worktreeTreeHash(top);
      const integrityMutated = integrityBeforeTree !== initialTree || integrityAfterTree !== initialTree;
      const integrityFp = integrityMutated ? `${initialFp}>${fingerprintOf(integrityAfterTree)}` : initialFp;
      const integrityLog = join(artDir, `gate-${BUILTIN_INTEGRITY_GATE}-${Date.now()}.log`);
      writeFileSync(
        integrityLog,
        `CMD: ["builtin:integrity"]\nEXIT: ${integrityRes.ok ? 0 : 1}\n--- FINDINGS ---\n${integrityRes.findings.join("\n")}\n`,
        "utf8",
      );

      let integrityOutcome: GateOutcome;
      if (integrityMutated || !integrityRes.ok) {
        integrityOutcome = "TEST_FAILED";
        anyTestFailed = true;
      } else if (hasPriorFailureForFingerprint(db, top, cd, BUILTIN_INTEGRITY_GATE, initialFp)) {
        integrityOutcome = "FLAKY_WARNING";
        anyFlaky = true;
      } else {
        integrityOutcome = "PASS";
      }

      inTx(db, () => {
        db.prepare(
          `INSERT INTO gate_results(repo_root, git_common_dir, branch, gate_name, kind, cmd_json, exit_code, outcome, input_fingerprint, tree_hash, head_sha, artifact_path, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          top,
          cd,
          branch,
          BUILTIN_INTEGRITY_GATE,
          "builtin",
          JSON.stringify(["builtin:integrity"]),
          integrityRes.ok ? 0 : 1,
          integrityOutcome,
          integrityFp,
          initialTree,
          head,
          integrityLog,
          integrityRes.durationMs,
          nowIso(),
        );
        if (integrityMutated) {
          recordEvent(db, top, cd, branch, "WORKTREE_MUTATED_DURING_GATE", { gate: BUILTIN_INTEGRITY_GATE });
        }
      });

      results.push({
        gate: BUILTIN_INTEGRITY_GATE,
        kind: "builtin",
        exit_code: integrityRes.ok ? 0 : 1,
        outcome: integrityOutcome,
        input_fingerprint: integrityFp,
        duration_ms: integrityRes.durationMs,
        artifact_path: integrityLog,
      });

      if (resolved.gates.length === 0) {
        if (!integrityRes.ok) {
          const thrashGates =
            consecutiveFailuresForGate(db, top, cd, branch, BUILTIN_INTEGRITY_GATE) >= THRASH_FAILURE_THRESHOLD
              ? [BUILTIN_INTEGRITY_GATE]
              : [];
          const thrashWarning = thrashGates.length > 0;
          if (thrashWarning) {
            inTx(db, () => {
              recordEvent(db, top, cd, branch, "FRICTION", {
                kind: "THRASH_WARNING",
                gates: thrashGates,
                threshold: THRASH_FAILURE_THRESHOLD,
              });
            });
          }
          const out = {
            ok: false,
            verified: false,
            base_sha: baseSha,
            head_sha: head,
            tree_hash: initialTree,
            dirty_worktree: dirtyWorktree,
            diff_summary: diffSummary,
            oracle_diff: oracleDiff,
            comment_diff: integrityRes.commentDiff,
            integrity_findings: integrityRes.findings,
            results,
            thrash_warning: thrashWarning,
            thrash_gates: thrashGates,
            next: "jigu gate",
          };
          if (opts.asJson) {
            console.log(JSON.stringify(out, null, 2));
          } else {
            console.log(
              `${integrityOutcome.padEnd(13)} ${BUILTIN_INTEGRITY_GATE} (${integrityRes.durationMs}ms, exit=1)`,
            );
            for (const f of integrityRes.findings) console.log(f);
          }
          return 1;
        }
        throw new Error("No gates defined. Add .jigu/gates.json (or run jigu setup) or pass --cmd name=command.");
      }

      // 2. Configured & CLI gates
      for (const g of resolved.gates) {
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
          if (hasPriorFailureForFingerprint(db, top, cd, g.name, beforeFp)) {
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
            `INSERT INTO gate_results(repo_root, git_common_dir, branch, gate_name, kind, cmd_json, exit_code, outcome, input_fingerprint, tree_hash, head_sha, artifact_path, duration_ms, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            top,
            cd,
            branch,
            g.name,
            g.kind,
            JSON.stringify(g.cmd),
            exec.rc,
            outcome,
            recordedFp,
            initialTree,
            head,
            logFile,
            exec.durationMs,
            nowIso(),
          );
          if (outcome === "FLAKY_WARNING") {
            recordEvent(db, top, cd, branch, "FRICTION", {
              kind: "FLAKY_WARNING",
              gate: g.name,
              input_fingerprint: beforeFp,
            });
          } else if (outcome === "ENV_BLOCKED") {
            recordEvent(db, top, cd, branch, "FRICTION", {
              kind: "ENV_BLOCKED",
              gate: g.name,
              exit_code: exec.rc,
            });
          } else if (mutatedWorktree) {
            recordEvent(db, top, cd, branch, "WORKTREE_MUTATED_DURING_GATE", { gate: g.name });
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

      const thrashGates: string[] = [];
      for (const r of results) {
        if (r.outcome !== "TEST_FAILED") continue;
        if (consecutiveFailuresForGate(db, top, cd, branch, r.gate) >= THRASH_FAILURE_THRESHOLD) {
          thrashGates.push(r.gate);
        }
      }
      const thrashWarning = thrashGates.length > 0;
      const verified = !anyTestFailed && !anyEnvBlocked;

      let frictionHint: string | null = null;
      if (anyEnvBlocked && !anyTestFailed) {
        frictionHint = "ENV_BLOCKED: 環境障害を解消して再実行してください。";
      } else if (thrashWarning) {
        frictionHint = `THRASH_WARNING: ${thrashGates.join(", ")}が${THRASH_FAILURE_THRESHOLD}回連続で失敗しています。盲目的な修正を止め、原因診断または利用者への報告に切り替えてください。`;
      } else if (anyFlaky) {
        frictionHint = "FLAKY_WARNING: 同一入力でTEST_FAILED後に成功しました。原因確認を推奨します。";
      }

      inTx(db, () => {
        if (verified) {
          const passedGates = results.map((r) => r.gate);
          db.prepare(
            `INSERT INTO verifications(repo_root, git_common_dir, branch, base_sha, head_sha, tree_hash, input_fingerprint, gate_def_hash, repo_config_hash, passed_gates_json, oracle_diff_json, diff_summary_json, dirty_worktree, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            top,
            cd,
            branch,
            baseSha,
            head,
            initialTree,
            initialFp,
            resolved.gateDefHash,
            resolved.worktree.rawHash,
            JSON.stringify(passedGates),
            JSON.stringify(oracleDiff),
            JSON.stringify(diffSummary),
            dirtyWorktree ? 1 : 0,
            nowIso(),
          );
        }
        if (thrashWarning) {
          recordEvent(db, top, cd, branch, "FRICTION", {
            kind: "THRASH_WARNING",
            gates: thrashGates,
            threshold: THRASH_FAILURE_THRESHOLD,
          });
        }
      });

      const next = verified ? (dirtyWorktree ? "git commit && git push" : "git push") : "jigu gate";
      const summary = {
        ok: verified,
        verified,
        base_sha: baseSha,
        head_sha: head,
        tree_hash: initialTree,
        input_fingerprint: initialFp,
        gate_def_hash: resolved.gateDefHash,
        dirty_worktree: dirtyWorktree,
        diff_summary: diffSummary,
        oracle_diff: oracleDiff,
        comment_diff: integrityRes.commentDiff,
        integrity_findings: integrityRes.findings,
        results,
        thrash_warning: thrashWarning,
        thrash_gates: thrashGates,
        friction_hint: frictionHint,
        next,
      };

      if (opts.asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        for (const r of results) {
          console.log(`${r.outcome.padEnd(13)} ${r.gate} (${r.duration_ms}ms, exit=${r.exit_code})`);
        }
        for (const f of integrityRes.findings) console.log(f);
        console.log(
          `Diff: ${diffSummary.total_files} files (+${diffSummary.additions}/-${diffSummary.deletions}) | Tests: +${oracleDiff.added.length} added, ${oracleDiff.modified.length} modified, ${oracleDiff.deleted.length} deleted`,
        );
        for (const line of formatOracleLines(oracleDiff)) console.log(line);
        for (const file of integrityRes.commentDiff) {
          console.log(`  Comments ${file.path} (+${file.additions}/-${file.deletions})`);
        }
        if (verified) {
          const dirtyNote = dirtyWorktree ? " (uncommitted changes present)" : "";
          console.log(
            `Verified tree ${initialTree.slice(0, 8)} (base ${baseSha.slice(0, 8)})${dirtyNote} | next: ${next}`,
          );
        } else {
          console.log(`Unverified tree ${initialTree.slice(0, 8)} (base ${baseSha.slice(0, 8)}) | next: ${next}`);
        }
        if (frictionHint) console.log(`Note: ${frictionHint}`);
      }

      if (verified) return 0;
      if (anyEnvBlocked && !anyTestFailed) return 2;
      return 1;
    } finally {
      releaseGateLock(db, lockKey);
    }
  } finally {
    db.close();
  }
}
