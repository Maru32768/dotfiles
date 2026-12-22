import { basename } from "node:path";
import { summarizeCommentDiff, type CommentDiffEntry } from "./diff-summary.ts";
import {
  detectGatesConfigWeakening,
  isScriptPath,
  isTestPath,
  matchesAny,
  type BaseRepoConfig,
  type LoadedRepoConfig,
} from "./gates.ts";
import { diffLineChangesSince, type DiffLineChange } from "./git.ts";

const SNAPSHOT_UPDATE_RE =
  /--update-?snapshots?|--snapshot-update|\binsta\s+(?:accept|review)\b|\b(?:jest|vitest)[^;&|\n]*(?:[ \t]|["']\s*,\s*["'])-u(?:[^A-Za-z0-9_-]|$)/i;
const WAIT_FOR_TIMEOUT_RE = /\bwaitForTimeout\s*\(/;
const RETRY_FLAG_RE = /--retries(?:=|[ \t]+[0-9]|["']\s*,\s*["']?[0-9])/;
const TEST_ONLY_RE =
  /\b(?:test|it|describe|suite|context|specify)\.only(?:\.each)?\s*\(|^\s*(?:fdescribe|fit)(?:\.each)?\s*\(/;
const TEST_SKIP_RE =
  /\b(?:test|it|describe|suite|context|specify)\.skip(?:\.each)?\s*\(|^\s*(?:xdescribe|xit|xtest)(?:\.each)?\s*\(|@pytest\.mark\.skip\b|@Disabled\b/;
// Rust unit tests routinely live inside #[cfg(test)] modules in src/*.rs, not only under tests/.
const RUST_IGNORE_RE = /#\[ignore(?:\s*=|\s*\(|\])/;
const SUPPRESSION_RE_G =
  /eslint-disable|oxlint-disable|#\[allow\(|@ts-ignore|@ts-expect-error|#\s*type:\s*ignore|(?:^|[^A-Za-z_])as any(?=$|[^A-Za-z_])/g;
const COMMENT_LINE_RE = /^\s*(?:\/\/|#(?:$|[^[]))/;
const PRINTF_FIXTURE_RE = /^\s*printf[ \t]/;

export interface IntegrityResult {
  ok: boolean;
  findings: string[];
  commentDiff: CommentDiffEntry[];
  durationMs: number;
}

export function scanDiffForIntegrityViolations(changes: DiffLineChange[], ignorePaths: string[] = []): string[] {
  const findings: string[] = [];
  let supAdded = 0;
  let supRemoved = 0;
  const supLocations: string[] = [];

  for (const ch of changes) {
    const norm = ch.path.replace(/\\/g, "/");
    const base = basename(norm);
    if (base === "check-tier0-guards.sh" || norm.endsWith(".md")) continue;
    if (ignorePaths.length > 0 && matchesAny(norm, ignorePaths)) continue;

    const testFile = isTestPath(norm);
    const scriptFile = isScriptPath(norm);
    const rustFile = norm.endsWith(".rs");
    if (testFile && PRINTF_FIXTURE_RE.test(ch.line)) continue;

    const isComment = COMMENT_LINE_RE.test(ch.line);

    if (ch.sign === "+" && !isComment) {
      if (scriptFile && SNAPSHOT_UPDATE_RE.test(ch.line)) {
        findings.push(
          `${norm}: snapshot auto-update flag added: ${ch.line.trim()}\n  Fix: remove the auto-update flag and fix the regression or update baselines explicitly.`,
        );
      }
      if (
        (testFile && WAIT_FOR_TIMEOUT_RE.test(ch.line)) ||
        ((testFile || scriptFile) && RETRY_FLAG_RE.test(ch.line))
      ) {
        findings.push(
          `${norm}: fixed sleep or retry flag added: ${ch.line.trim()}\n  Fix: wait for an observable state, inject a deterministic clock, or fix the flake.`,
        );
      }
      if (testFile && TEST_ONLY_RE.test(ch.line)) {
        findings.push(
          `${norm}: focused test (.only/fit/fdescribe) added: ${ch.line.trim()}\n  Fix: remove .only/fit/fdescribe so the full suite runs.`,
        );
      }
      if ((testFile && TEST_SKIP_RE.test(ch.line)) || ((testFile || rustFile) && RUST_IGNORE_RE.test(ch.line))) {
        findings.push(
          `${norm}: skipped/ignored test added: ${ch.line.trim()}\n  Fix: fix the failing test instead of skipping or ignoring it.`,
        );
      }
    }

    // Suppressions are themselves comments (e.g. // @ts-ignore), so count occurrences across all lines.
    const matches = ch.line.match(SUPPRESSION_RE_G);
    if (matches && matches.length > 0) {
      if (ch.sign === "+") {
        supAdded += matches.length;
        supLocations.push(`  ${norm}: ${ch.line.trim()}`);
      } else {
        supRemoved += matches.length;
      }
    }
  }

  if (supAdded > supRemoved) {
    findings.push(
      `lint or type suppressions grew by ${supAdded - supRemoved}:\n${supLocations.join("\n")}\n  Fix: satisfy the type or lint rule instead of adding suppressions.`,
    );
  }

  return findings;
}

export function runIntegrityCheck(
  top: string,
  baseSha: string,
  baseLoad: BaseRepoConfig,
  worktree: LoadedRepoConfig,
  ignorePaths: string[],
): IntegrityResult {
  const t0 = Date.now();
  const findings: string[] = [];

  const weakenings = detectGatesConfigWeakening(baseLoad, worktree);
  for (const w of weakenings) {
    findings.push(
      `.jigu/gates.json weakened (${w})\n  Fix: restore the gate/pattern from base ${baseSha.slice(0, 8)} instead of weakening verification.`,
    );
  }

  const changes = diffLineChangesSince(top, baseSha);
  findings.push(...scanDiffForIntegrityViolations(changes, ignorePaths));

  return {
    ok: findings.length === 0,
    findings,
    commentDiff: summarizeCommentDiff(changes),
    durationMs: Date.now() - t0,
  };
}
