import { readFileSync } from "node:fs";
import { findVerifiedRunForTree, inTx, nowIso, openDb, recordGuardEvent } from "../db.ts";
import { detectGatesConfigWeakening, loadBaseRepoConfig, loadRepoConfig, matchesAny } from "../gates.ts";
import {
  changedFilesBetween,
  commitTree,
  commonDir,
  currentBranch,
  defaultBranchName,
  headSha,
  isAncestor,
  mergeBase,
  remoteDefaultHead,
  repoTop,
  tryCommitTree,
  tryRepoTop,
  tryResolveCommitSha,
} from "../git.ts";
import { reconcileLandedRuns } from "../reconcile.ts";

const ZERO_SHA = "0".repeat(40);

export type GuardAction = "push" | "pr-create" | "pr-create-draft" | "pr-ready" | "pr-merge";

export interface GuardOptions {
  action: GuardAction;
  remote?: string;
  ref?: string;
  sha?: string;
  remoteSha?: string;
  noVerify: boolean;
  peekSkip: boolean;
  fromStdin: boolean;
  failOpen: boolean;
  asJson: boolean;
}

interface PushUpdate {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

function parsePrePushStdin(raw: string): PushUpdate[] {
  const updates: PushUpdate[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    if (!localRef || !localSha || !remoteRef || !remoteSha) continue;
    if (localSha === ZERO_SHA) continue;
    if (remoteRef.startsWith("refs/tags/")) continue;
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return updates;
}

function normalizeBranchRef(ref: string, current: string, remote: string): string {
  const trimmed = ref.trim();
  if (trimmed === "HEAD") return current;
  const escapedRemote = remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return trimmed
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/[^/]+\//, "")
    .replace(new RegExp(`^${escapedRemote}/`), "")
    .replace(/^origin\//, "");
}

function isDefaultTarget(targetRef: string, current: string, remote: string, defBranch: string): boolean {
  return normalizeBranchRef(targetRef, current, remote) === defBranch;
}

function runGuardInner(cwd: string, opts: GuardOptions): number {
  const top = tryRepoTop(cwd);
  if (!top) {
    if (opts.asJson) console.log(JSON.stringify({ ok: true, decision: "NOT_A_REPO" }));
    return 0;
  }
  const cd = commonDir(top) ?? top;
  const branch = currentBranch(top);
  const remote = opts.remote || "origin";
  const defBranch = defaultBranchName(top, remote);

  const db = openDb();
  try {
    reconcileLandedRuns(db, top);

    const updates: PushUpdate[] = [];
    if (opts.action === "push" && !opts.sha && !opts.ref && opts.fromStdin) {
      let raw = "";
      try {
        raw = readFileSync(0, "utf8");
      } catch {
        raw = "";
      }
      const parsed = parsePrePushStdin(raw);
      if (parsed.length > 0) {
        updates.push(...parsed);
      } else {
        if (opts.asJson) console.log(JSON.stringify({ ok: true, decision: "NO_UPDATES" }));
        return 0;
      }
    }

    if (updates.length === 0) {
      const localSha = opts.sha ? (tryResolveCommitSha(top, opts.sha) ?? opts.sha) : headSha(top);
      const targetRef = opts.ref || `refs/heads/${branch}`;
      const remoteSha = opts.remoteSha || ZERO_SHA;
      updates.push({
        localRef: `refs/heads/${branch}`,
        localSha,
        remoteRef: targetRef,
        remoteSha,
      });
    }

    const worktreeCfg = (() => {
      try {
        return loadRepoConfig(top);
      } catch {
        return { config: {}, rawHash: "none", exists: true, source: "none" as const, path: null };
      }
    })();

    const results: Array<{
      target_ref: string;
      local_sha: string;
      decision: string;
      reason: string;
      run_id?: string | null;
      next?: string;
    }> = [];

    for (const upd of updates) {
      const remoteRefSha =
        upd.remoteSha !== ZERO_SHA ? tryResolveCommitSha(top, upd.remoteSha) : remoteDefaultHead(top, remote);
      const commitCfg = loadBaseRepoConfig(top, upd.localSha);
      const remoteBaseCfg = remoteRefSha ? loadBaseRepoConfig(top, remoteRefSha) : { status: "missing" as const };
      const configured = commitCfg.status !== "missing" || worktreeCfg.exists || remoteBaseCfg.status !== "missing";
      const enforced =
        opts.action === "pr-create" ||
        opts.action === "pr-ready" ||
        opts.action === "pr-merge" ||
        opts.noVerify ||
        (opts.action === "push" && isDefaultTarget(upd.remoteRef, branch, remote, defBranch));

      if (!configured) {
        inTx(db, () => {
          recordGuardEvent(db, {
            repoRoot: top,
            gitCommonDir: cd,
            branch,
            action: opts.action,
            decision: "UNGATED_PUSH",
            reason: "no_gates_config",
            targetRef: upd.remoteRef,
            targetSha: upd.localSha,
          });
        });
        results.push({
          target_ref: upd.remoteRef,
          local_sha: upd.localSha,
          decision: "UNGATED_PUSH",
          reason: "no_gates_config",
          next: "jigu setup",
        });
        if (!opts.asJson) {
          console.error(`jigu: .jigu/gates.json not found (recorded UNGATED_PUSH). Run 'jigu setup' to enable gates.`);
        }
        continue;
      }

      if (opts.noVerify) {
        inTx(db, () => {
          recordGuardEvent(db, {
            repoRoot: top,
            gitCommonDir: cd,
            branch,
            action: opts.action,
            decision: "BLOCK",
            reason: "no_verify_disallowed",
            targetRef: upd.remoteRef,
            targetSha: upd.localSha,
          });
        });
        const next = "git push";
        const out = {
          ok: false,
          decision: "BLOCK",
          reason: "no_verify_disallowed",
          target_ref: upd.remoteRef,
          local_sha: upd.localSha,
          next,
        };
        if (opts.asJson) {
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.error(`jigu blocked: --no-verify is disallowed on configured repos.`);
          console.error(`Next: ${next} (run 'jigu gate' first if not yet verified)`);
        }
        return 1;
      }

      // Only check/consume a one-time manual skip for enforced operations; harness pre-checks peek without consuming
      // so the real Git pre-push hook consumes the token once on actual push.
      if (enforced) {
        const shouldConsume = !opts.peekSkip || opts.action !== "push";
        const skipRow = inTx(db, () => {
          const row = db
            .prepare(
              `SELECT id, reason FROM manual_skips
               WHERE git_common_dir = ? AND commit_sha = ? AND used_at IS NULL
               ORDER BY id ASC LIMIT 1`,
            )
            .get(cd, upd.localSha) as { id: number; reason: string } | undefined;
          if (!row) return null;
          if (shouldConsume) {
            db.prepare("UPDATE manual_skips SET used_at = ? WHERE id = ?").run(nowIso(), row.id);
            recordGuardEvent(db, {
              repoRoot: top,
              gitCommonDir: cd,
              branch,
              action: opts.action,
              decision: "SKIPPED",
              reason: row.reason,
              targetRef: upd.remoteRef,
              targetSha: upd.localSha,
            });
          }
          return row;
        });
        if (skipRow) {
          results.push({
            target_ref: upd.remoteRef,
            local_sha: upd.localSha,
            decision: "SKIPPED",
            reason: skipRow.reason,
          });
          if (!opts.asJson) {
            console.error(`jigu: one-time skip applied for ${upd.localSha.slice(0, 8)} (${skipRow.reason}).`);
          }
          continue;
        }
      }

      if (commitCfg.status === "invalid") {
        const reason = `invalid_gates_config:${commitCfg.reason}`;
        inTx(db, () => {
          recordGuardEvent(db, {
            repoRoot: top,
            gitCommonDir: cd,
            branch,
            action: opts.action,
            decision: enforced ? "BLOCK" : "WARN",
            reason,
            targetRef: upd.remoteRef,
            targetSha: upd.localSha,
          });
        });
        if (enforced) {
          const next = "jigu doctor";
          if (opts.asJson) {
            console.log(JSON.stringify({ ok: false, decision: "BLOCK", reason, next }, null, 2));
          } else {
            console.error(`jigu blocked: ${reason}`);
            console.error(`Next: ${next}`);
          }
          return 1;
        }
        results.push({ target_ref: upd.remoteRef, local_sha: upd.localSha, decision: "WARN", reason });
        continue;
      }

      const pushTree = tryCommitTree(top, upd.localSha) ?? commitTree(top, upd.localSha);
      const verified = findVerifiedRunForTree(db, top, pushTree);
      const verifiedRun = verified?.run;

      let blockReason: string | null = null;
      let nextCmd = "jigu gate";

      if (!verifiedRun) {
        if (commitCfg.status === "missing" && remoteBaseCfg.status !== "missing") {
          blockReason = "gates_config_deleted";
          nextCmd = "jigu gate --approve-acceptance-change";
        } else {
          blockReason = `no_verified_run_for_tree:${pushTree.slice(0, 8)}`;
          nextCmd = "jigu gate";
        }
      } else {
        // Ensure run.base_sha covered path_addons & gates.json weakening for the pushed range,
        // using ONLY the gates passed on this exact verified_tree.
        const mb = remoteRefSha ? mergeBase(top, upd.localSha, remoteRefSha) : null;
        if (mb && verifiedRun.base_sha !== mb && !isAncestor(top, verifiedRun.base_sha, mb)) {
          const baseCfgAtMb = loadBaseRepoConfig(top, mb);
          const worktreeForCheck =
            commitCfg.status === "ok" ? { config: commitCfg.config, exists: true } : { config: {}, exists: false };
          const weakenings = detectGatesConfigWeakening(baseCfgAtMb, worktreeForCheck);
          const effectiveCfg =
            commitCfg.status === "ok"
              ? commitCfg.config
              : worktreeCfg.source === "external"
                ? worktreeCfg.config
                : null;
          if (weakenings.length > 0) {
            blockReason = `unverified_gates_config_weakening:${weakenings.join(",")}`;
            nextCmd = `jigu init --base ${mb.slice(0, 8)} && jigu gate --approve-acceptance-change`;
          } else if (effectiveCfg) {
            const diffFiles = changedFilesBetween(top, mb, upd.localSha);
            const passedNames = new Set(verified.passedGates);
            const missingAddons = (effectiveCfg.path_addons ?? [])
              .filter((addon) => diffFiles.some((f) => matchesAny(f, addon.patterns)) && !passedNames.has(addon.name))
              .map((a) => a.name);
            if (missingAddons.length > 0) {
              blockReason = `missing_path_addons_for_push_range:${missingAddons.join(",")}`;
              nextCmd = `jigu init --base ${mb.slice(0, 8)} && jigu gate`;
            }
          }
        }
      }

      if (!blockReason && verifiedRun) {
        inTx(db, () => {
          recordGuardEvent(db, {
            repoRoot: top,
            gitCommonDir: cd,
            branch,
            action: opts.action,
            decision: "ALLOW",
            reason: "verified_tree_matched",
            targetRef: upd.remoteRef,
            targetSha: upd.localSha,
            runId: verifiedRun.run_id,
          });
        });
        results.push({
          target_ref: upd.remoteRef,
          local_sha: upd.localSha,
          decision: "ALLOW",
          reason: "verified_tree_matched",
          run_id: verifiedRun.run_id,
        });
        continue;
      }

      const reason = blockReason ?? "unverified";
      if (enforced) {
        inTx(db, () => {
          recordGuardEvent(db, {
            repoRoot: top,
            gitCommonDir: cd,
            branch,
            action: opts.action,
            decision: "BLOCK",
            reason,
            targetRef: upd.remoteRef,
            targetSha: upd.localSha,
            runId: verifiedRun?.run_id ?? null,
          });
        });
        if (opts.asJson) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                decision: "BLOCK",
                reason,
                target_ref: upd.remoteRef,
                local_sha: upd.localSha,
                next: nextCmd,
              },
              null,
              2,
            ),
          );
        } else {
          console.error(
            `jigu blocked ${opts.action} to ${normalizeBranchRef(upd.remoteRef, branch, remote)} (${upd.localSha.slice(0, 8)}): ${reason}`,
          );
          console.error(`Next: ${nextCmd}`);
        }
        return 1;
      }

      inTx(db, () => {
        recordGuardEvent(db, {
          repoRoot: top,
          gitCommonDir: cd,
          branch,
          action: opts.action,
          decision: "WARN",
          reason,
          targetRef: upd.remoteRef,
          targetSha: upd.localSha,
          runId: verifiedRun?.run_id ?? null,
        });
      });
      results.push({
        target_ref: upd.remoteRef,
        local_sha: upd.localSha,
        decision: "WARN",
        reason,
        next: nextCmd,
      });
      if (!opts.asJson) {
        console.error(
          `jigu warn: unverified ${opts.action} to ${normalizeBranchRef(upd.remoteRef, branch, remote)} (${reason}). Run '${nextCmd}' before landing.`,
        );
      }
    }

    if (opts.asJson) {
      console.log(JSON.stringify({ ok: true, results }, null, 2));
    }
    return 0;
  } finally {
    db.close();
  }
}

export function cmdGuard(cwd: string, opts: GuardOptions): number {
  if (!opts.failOpen) {
    // Ensure we validate git repo when called explicitly without --fail-open
    repoTop(cwd);
    return runGuardInner(cwd, opts);
  }
  try {
    return runGuardInner(cwd, opts);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`jigu guard warning (fail-open): ${msg}`);
    return 0;
  }
}
