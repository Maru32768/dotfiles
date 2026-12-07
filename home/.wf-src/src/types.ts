import { z } from "zod";

export const RUN_STATUSES = [
  "RUNNING",
  "GATED",
  "BLOCKED",
  "WAITING_HUMAN",
  "READY_TO_LAND",
  "LANDED",
  "ABORTED",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];
export const RunStatusSchema = z.enum(RUN_STATUSES);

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

export const RepoGatesConfigSchema = z
  .object({
    default_gates: z.array(GateSpecSchema).optional(),
    path_addons: z.array(PathAddonSpecSchema).optional(),
    protected_acceptance_tests: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    for (const g of [...(cfg.default_gates ?? []), ...(cfg.path_addons ?? [])]) {
      if (seen.has(g.name)) ctx.addIssue({ code: "custom", message: `Duplicate gate name: ${g.name}` });
      seen.add(g.name);
    }
  });

export type RepoGatesConfig = z.infer<typeof RepoGatesConfigSchema>;

export interface GateSpec {
  name: string;
  cmd: string[];
  kind: "default" | "addon" | "cli";
  envBlockedExitCodes?: number[];
}

export interface RunRow {
  run_id: string;
  stack_id: string | null;
  repo_root: string;
  branch: string;
  base_sha: string;
  status: RunStatus;
  spec_path: string | null;
  spec_hash: string;
  gate_def_hash: string;
  risk: string;
  retry_count: number;
  max_retries: number;
  owner_pid: number;
  created_at: string;
  updated_at: string;
}

export interface ParsedCliArgs {
  pos: string[];
  flags: Record<string, string[]>;
  bools: Set<string>;
}
