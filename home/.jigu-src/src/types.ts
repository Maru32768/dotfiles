import { z } from "zod";

export type GateOutcome = "PASS" | "TEST_FAILED" | "ENV_BLOCKED" | "FLAKY_WARNING";

export const GateSpecSchema = z.object({
  name: z.string().min(1),
  cmd: z.array(z.string().min(1)).min(1),
  envBlockedExitCodes: z.array(z.number().int()).optional(),
});

export const PathAddonSpecSchema = z.object({
  name: z.string().min(1),
  patterns: z.array(z.string().min(1)).min(1),
  cmd: z.array(z.string().min(1)).min(1),
  envBlockedExitCodes: z.array(z.number().int()).optional(),
});

export const IntegrityConfigSchema = z
  .object({
    ignore_paths: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const BUILTIN_INTEGRITY_GATE = "integrity";

export const RepoGatesConfigSchema = z
  .object({
    default_gates: z.array(GateSpecSchema).optional(),
    path_addons: z.array(PathAddonSpecSchema).optional(),
    audit_paths: z.array(z.string().min(1)).optional(),
    integrity: IntegrityConfigSchema.optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    for (const g of [...(cfg.default_gates ?? []), ...(cfg.path_addons ?? [])]) {
      if (g.name === BUILTIN_INTEGRITY_GATE) {
        ctx.addIssue({ code: "custom", message: `Reserved gate name: ${BUILTIN_INTEGRITY_GATE}` });
      }
      if (seen.has(g.name)) ctx.addIssue({ code: "custom", message: `Duplicate gate name: ${g.name}` });
      seen.add(g.name);
    }
  });

export type RepoGatesConfig = z.infer<typeof RepoGatesConfigSchema>;

export interface GateSpec {
  name: string;
  cmd: string[];
  kind: "builtin" | "default" | "addon" | "cli";
  envBlockedExitCodes?: number[];
}

export interface OracleEntry {
  path: string;
  additions: number;
  deletions: number;
}

export interface OracleDiff {
  added: OracleEntry[];
  modified: OracleEntry[];
  deleted: OracleEntry[];
}

export interface DiffSummary {
  total_files: number;
  additions: number;
  deletions: number;
  dirty_worktree: boolean;
}

export interface VerificationRow {
  id: number;
  repo_root: string;
  git_common_dir: string | null;
  branch: string;
  base_sha: string;
  head_sha: string;
  tree_hash: string;
  input_fingerprint: string;
  gate_def_hash: string;
  repo_config_hash: string;
  passed_gates_json: string;
  oracle_diff_json: string;
  diff_summary_json: string;
  dirty_worktree: number;
  created_at: string;
}
