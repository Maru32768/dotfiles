import { isTestPath, matchesAny } from "./gates.ts";
import { diffFileStatsSince, type DiffLineChange } from "./git.ts";
import type { DiffSummary, OracleDiff } from "./types.ts";

export interface CommentDiffEntry {
  path: string;
  additions: number;
  deletions: number;
}

export function summarizeCommentDiff(changes: DiffLineChange[]): CommentDiffEntry[] {
  const files = new Map<string, CommentDiffEntry>();
  for (const { path, sign, line } of changes) {
    if (/\.(?:md|mdx)(?:\.tmpl)?$/i.test(path) || /^\s*#\s*shellcheck\b/.test(line)) continue;
    if (!/^\s*(?:\/\/|\/\*|\*\s+|#(?:\s|$)|\{\{-?\s*\/\*)/.test(line)) continue;
    const entry = files.get(path) ?? { path, additions: 0, deletions: 0 };
    if (sign === "+") entry.additions++;
    else entry.deletions++;
    files.set(path, entry);
  }
  return [...files.values()].toSorted((a, b) => a.path.localeCompare(b.path));
}

export function computeDiffAndOracle(
  top: string,
  baseSha: string,
  auditPaths: string[],
  dirtyWorktree: boolean,
): { diffSummary: DiffSummary; oracleDiff: OracleDiff } {
  const stats = diffFileStatsSince(top, baseSha);
  let additions = 0;
  let deletions = 0;
  const oracleDiff: OracleDiff = { added: [], modified: [], deleted: [] };

  for (const s of stats) {
    additions += s.additions;
    deletions += s.deletions;
    const isAudited = isTestPath(s.path) || (auditPaths.length > 0 && matchesAny(s.path, auditPaths));
    if (!isAudited) continue;
    const entry = { path: s.path, additions: s.additions, deletions: s.deletions };
    if (s.status === "A") oracleDiff.added.push(entry);
    else if (s.status === "D") oracleDiff.deleted.push(entry);
    else oracleDiff.modified.push(entry);
  }

  return {
    diffSummary: {
      total_files: stats.length,
      additions,
      deletions,
      dirty_worktree: dirtyWorktree,
    },
    oracleDiff,
  };
}

export function formatOracleLines(oracleDiff: OracleDiff): string[] {
  const lines: string[] = [];
  for (const e of oracleDiff.deleted) {
    lines.push(`  D ${e.path} (+0/-${e.deletions})`);
  }
  for (const e of oracleDiff.modified) {
    lines.push(`  M ${e.path} (+${e.additions}/-${e.deletions})`);
  }
  for (const e of oracleDiff.added) {
    lines.push(`  A ${e.path} (+${e.additions}/-0)`);
  }
  return lines;
}
