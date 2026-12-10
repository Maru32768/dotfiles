import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { repoExternalSlugs, tryRepoTop } from "./git.ts";

export const FindingSeveritySchema = z.enum(["must", "should", "refactor"]);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FindingOriginSchema = z.enum(["start", "pre-existing", "post-landing"]);
export type FindingOrigin = z.infer<typeof FindingOriginSchema>;

export const FindingOutcomeSchema = z.enum(["fixed", "handed-off", "rejected", "deferred"]);
export type FindingOutcome = z.infer<typeof FindingOutcomeSchema>;

export const FindingStatusSchema = z.enum(["open", "promoted", "archived", "dismissed"]);
export type FindingStatus = z.infer<typeof FindingStatusSchema>;

export const FindingScopeSchema = z.enum(["personal", "work"]);
export type FindingScope = z.infer<typeof FindingScopeSchema>;

export const FindingRecordSchema = z
  .object({
    v: z.literal(1),
    id: z.string().min(4),
    ts: z.string().min(10),
    host: z.string().min(1),
    scope: FindingScopeSchema,
    repo: z.string().min(1),
    run_id: z.string().min(1).nullable(),
    stage: z.string().min(1),
    severity: FindingSeveritySchema,
    origin: FindingOriginSchema,
    outcome: FindingOutcomeSchema,
    file: z.string().min(1).nullable(),
    top_dir: z.string().min(1).nullable(),
    defect_class: z.string().min(1).nullable(),
    missed_by: z.string().min(1).nullable(),
    summary: z.string().min(1),
    idea: z.string().min(1).nullable(),
    fix_commit: z.string().min(1).nullable(),
    status: FindingStatusSchema,
    promoted_ref: z.string().min(1).nullable(),
  })
  .strict();

export type FindingRecord = z.infer<typeof FindingRecordSchema>;

// Fail closed: only an explicit "personal" scope file grants personal mode; missing/empty/unknown defaults to "work".
export function detectScope(): FindingScope {
  const scopeFile = process.env.DOTFILES_SCOPE_FILE || join(homedir(), ".config", "dotfiles", "scope");
  if (existsSync(scopeFile)) {
    const raw = readFileSync(scopeFile, "utf8").trim().toLowerCase();
    if (raw === "personal") return "personal";
  }
  return "work";
}

export function detectHost(): string {
  const envHost = process.env.JIGU_HOST?.trim().toLowerCase();
  if (envHost) return envHost.replace(/[^a-z0-9._-]+/g, "-");
  const p = platform();
  if (p === "win32") return "windows";
  if (p === "darwin") return "mac";
  if (p === "linux" && release().toLowerCase().includes("microsoft")) return "wsl";
  return "linux";
}

function nearestExistingAncestor(dir: string): string | null {
  let cur = resolve(dir);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return cur;
}

export function resolveHarnessDir(scope: FindingScope): string {
  const explicit = process.env.JIGU_HARNESS_DIR?.trim();
  const dir = resolve(explicit || join(homedir(), ".local", "state", scope === "work" ? "harness-work" : "harness"));
  // Work-scoped findings must never be stored inside any git working tree, even if target subdir does not exist yet.
  if (scope === "work") {
    if (existsSync(join(dir, ".git"))) {
      throw new Error(`Refusing to store work findings inside a git repository: ${dir}`);
    }
    const ancestor = nearestExistingAncestor(dir);
    if (ancestor && tryRepoTop(ancestor) !== null) {
      throw new Error(`Refusing to store work findings inside a git working tree: ${dir}`);
    }
  }
  return dir;
}

export function deriveTopDir(filePath: string | null): string | null {
  if (!filePath) return null;
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const parts = normalized.split("/").filter((p) => p.length > 0);
  if (parts.length <= 1) return parts[0] ?? null;
  if (parts.length === 2) return parts[0] ?? null;
  return `${parts[0]}/${parts[1]}`;
}

export function computeFindingId(parts: {
  repo: string;
  run_id: string | null;
  stage: string;
  severity: FindingSeverity;
  file: string | null;
  summary: string;
}): string {
  const seed = [
    parts.repo,
    parts.run_id ?? "",
    parts.stage,
    parts.severity,
    parts.file ?? "",
    parts.summary.trim(),
  ].join("|");
  return `f_${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

export function resolveRepoSlug(cwd: string, explicitRepo?: string): string {
  if (explicitRepo?.trim()) {
    return explicitRepo
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-");
  }
  const top = tryRepoTop(cwd);
  if (top) {
    const slugs = repoExternalSlugs(top);
    if (slugs[0]) return slugs[0];
  }
  throw new Error("Cannot determine repository slug; run inside a git repository or pass --repo <slug>");
}

export function findingFilePath(harnessDir: string, repo: string, host: string): string {
  return join(harnessDir, "findings", `${repo}.${host}.jsonl`);
}

export function readFindingsFile(filePath: string): { records: FindingRecord[]; skippedLines: number } {
  if (!existsSync(filePath)) return { records: [], skippedLines: 0 };
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const records: FindingRecord[] = [];
  let skippedLines = 0;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = FindingRecordSchema.parse(JSON.parse(trimmed));
      records.push(parsed);
    } catch {
      skippedLines++;
    }
  }
  return { records, skippedLines };
}

export function readAllFindings(
  harnessDir: string,
  repoFilter?: string,
): { records: FindingRecord[]; skippedLines: number; files: string[] } {
  const findingsDir = join(harnessDir, "findings");
  if (!existsSync(findingsDir)) return { records: [], skippedLines: 0, files: [] };
  const allEntries = readdirSync(findingsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .toSorted();
  const matching = repoFilter
    ? allEntries.filter((name) => name === `${repoFilter}.jsonl` || name.startsWith(`${repoFilter}.`))
    : allEntries;
  const byId = new Map<string, FindingRecord>();
  let skippedLines = 0;
  const files: string[] = [];
  for (const entry of matching) {
    const full = join(findingsDir, entry);
    files.push(full);
    const res = readFindingsFile(full);
    skippedLines += res.skippedLines;
    for (const rec of res.records) {
      if (repoFilter && rec.repo !== repoFilter) continue;
      // Deduplicate by stable ID on read so concurrent appends never inflate counts.
      if (!byId.has(rec.id)) {
        byId.set(rec.id, rec);
      }
    }
  }
  return { records: [...byId.values()], skippedLines, files };
}

export function appendFinding(
  harnessDir: string,
  record: FindingRecord,
): { filePath: string; duplicate: boolean; record: FindingRecord } {
  const validated = FindingRecordSchema.parse(record);
  const filePath = findingFilePath(harnessDir, validated.repo, validated.host);
  mkdirSync(join(harnessDir, "findings"), { recursive: true });
  const existing = readFindingsFile(filePath);
  if (existing.records.some((r) => r.id === validated.id)) {
    return { filePath, duplicate: true, record: validated };
  }
  appendFileSync(filePath, `${JSON.stringify(validated)}\n`, "utf8");
  return { filePath, duplicate: false, record: validated };
}

export interface TriageTrigger {
  kind: "immediate" | "recurring-class" | "area-gap" | "cross-repo-class";
  key: string;
  repo: string;
  count: number;
  ids: string[];
  reason: string;
}

export interface TriageResult {
  scope: FindingScope;
  harnessDir: string;
  repoFilter: string | null;
  windowDays: number;
  totalOpen: number;
  knownClasses: string[];
  triggers: TriageTrigger[];
  triggered: boolean;
}

export function triageFindings(
  records: FindingRecord[],
  opts: { scope: FindingScope; harnessDir: string; repoFilter: string | null; windowDays: number; nowMs?: number },
): TriageResult {
  const nowMs = opts.nowMs ?? Date.now();
  const cutoffMs = nowMs - opts.windowDays * 24 * 60 * 60 * 1000;
  const open = records.filter((r) => r.status === "open" && r.outcome !== "rejected");
  const knownClasses = [
    ...new Set(records.map((r) => r.defect_class).filter((c): c is string => Boolean(c))),
  ].toSorted();
  const triggers: TriageTrigger[] = [];

  // 1. Immediate triggers (N = 1): post-landing defect or verify-only Must.
  for (const r of open) {
    if (r.origin === "post-landing" || (r.stage === "verify" && r.severity === "must")) {
      triggers.push({
        kind: "immediate",
        key: r.defect_class ?? r.id,
        repo: r.repo,
        count: 1,
        ids: [r.id],
        reason: r.origin === "post-landing" ? "post-landing escaped defect" : "must defect caught only by live verify",
      });
    }
  }

  // 2. Recurring defect_class within same repo across >= 2 distinct runs/days within windowDays.
  const byRepoClass = new Map<string, FindingRecord[]>();
  for (const r of open) {
    if (!r.defect_class) continue;
    const tsMs = Date.parse(r.ts);
    if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
    const k = `${r.repo}::${r.defect_class}`;
    const list = byRepoClass.get(k) ?? [];
    list.push(r);
    byRepoClass.set(k, list);
  }
  for (const [key, list] of byRepoClass.entries()) {
    const first = list[0];
    const distinctRuns = new Set(list.map((r) => r.run_id ?? r.ts.slice(0, 10)));
    if (first?.defect_class && list.length >= 2 && distinctRuns.size >= 2) {
      triggers.push({
        kind: "recurring-class",
        key: first.defect_class,
        repo: first.repo,
        count: list.length,
        ids: list.map((r) => r.id),
        reason: `same defect_class (${key}) occurred ${list.length} times across ${distinctRuns.size} runs within ${opts.windowDays}d`,
      });
    }
  }

  // 3. Fallback 3-axis trigger: same (repo, top_dir, missed_by) >= 2 within windowDays.
  const byAreaGap = new Map<string, FindingRecord[]>();
  for (const r of open) {
    if (!r.top_dir || !r.missed_by || r.missed_by === "none") continue;
    const tsMs = Date.parse(r.ts);
    if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
    const k = `${r.repo}::${r.top_dir}::${r.missed_by}`;
    const list = byAreaGap.get(k) ?? [];
    list.push(r);
    byAreaGap.set(k, list);
  }
  for (const [key, list] of byAreaGap.entries()) {
    const first = list[0];
    const distinctRuns = new Set(list.map((r) => r.run_id ?? r.ts.slice(0, 10)));
    if (first && list.length >= 2 && distinctRuns.size >= 2) {
      triggers.push({
        kind: "area-gap",
        key,
        repo: first.repo,
        count: list.length,
        ids: list.map((r) => r.id),
        reason: `same area+gap (${first.top_dir ?? ""} x ${first.missed_by ?? ""}) recurred ${list.length} times within ${opts.windowDays}d`,
      });
    }
  }

  // 4. Cross-repo class trigger (N >= 3 across >= 2 repos) when scanning all repos.
  if (!opts.repoFilter) {
    const byGlobalClass = new Map<string, FindingRecord[]>();
    for (const r of open) {
      if (!r.defect_class) continue;
      const list = byGlobalClass.get(r.defect_class) ?? [];
      list.push(r);
      byGlobalClass.set(r.defect_class, list);
    }
    for (const [cls, list] of byGlobalClass.entries()) {
      const repos = new Set(list.map((r) => r.repo));
      if (list.length >= 3 && repos.size >= 2) {
        triggers.push({
          kind: "cross-repo-class",
          key: cls,
          repo: "_global",
          count: list.length,
          ids: list.map((r) => r.id),
          reason: `defect_class ${cls} recurred ${list.length} times across ${repos.size} repos (dotfiles-level harness candidate)`,
        });
      }
    }
  }

  return {
    scope: opts.scope,
    harnessDir: opts.harnessDir,
    repoFilter: opts.repoFilter,
    windowDays: opts.windowDays,
    totalOpen: open.length,
    knownClasses,
    triggers,
    triggered: triggers.length > 0,
  };
}
