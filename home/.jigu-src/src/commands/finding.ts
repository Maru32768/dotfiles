import { parseArgs } from "node:util";
import { nowIso } from "../db.ts";
import {
  appendFinding,
  computeFindingId,
  deriveTopDir,
  detectHost,
  detectScope,
  FindingOriginSchema,
  FindingOutcomeSchema,
  FindingSeveritySchema,
  FindingStatusSchema,
  readAllFindings,
  resolveHarnessDir,
  resolveRepoSlug,
  triageFindings,
} from "../findings.ts";

const FINDING_USAGE = [
  "Usage: jigu finding <add|list|triage> [options]",
  "  jigu finding add    --severity <must|should|refactor> --summary <text> [--stage <str>] [--origin <start|pre-existing|post-landing>] [--outcome <fixed|handed-off|rejected|deferred>] [--file <path>] [--class <slug>] [--missed-by <str>] [--idea <text>] [--fix-commit <sha>] [--run-id <id>] [--repo <slug>] [--host <name>] [--json]",
  "  jigu finding list   [--repo <slug>] [--all] [--status <open|promoted|archived|dismissed>] [--severity <must|should|refactor>] [--limit <n>] [--json]",
  "  jigu finding triage [--repo <slug>] [--all] [--days <n>] [--check] [--json]",
].join("\n");

function parsePositiveInt(raw: string | undefined, fallback: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid integer for ${flagName}: ${raw}`);
  }
  return n;
}

export function cmdFinding(cwd: string, args: string[]): number {
  const action = args[0];
  if (!action || action === "--help" || action === "-h") {
    console.log(FINDING_USAGE);
    return 0;
  }
  const rest = args.slice(1);
  const scope = detectScope();
  const harnessDir = resolveHarnessDir(scope);

  switch (action) {
    case "add": {
      const { values } = parseArgs({
        args: rest,
        options: {
          severity: { type: "string" },
          summary: { type: "string" },
          stage: { type: "string" },
          origin: { type: "string" },
          outcome: { type: "string" },
          file: { type: "string" },
          class: { type: "string" },
          "missed-by": { type: "string" },
          idea: { type: "string" },
          "fix-commit": { type: "string" },
          "run-id": { type: "string" },
          repo: { type: "string" },
          host: { type: "string" },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      if (!values.severity || !values.summary?.trim()) {
        throw new Error("jigu finding add requires --severity <must|should|refactor> and --summary <text>");
      }
      const severity = FindingSeveritySchema.parse(values.severity.trim().toLowerCase());
      const origin = FindingOriginSchema.parse((values.origin ?? "start").trim().toLowerCase());
      const outcome = FindingOutcomeSchema.parse((values.outcome ?? "fixed").trim().toLowerCase());
      const stage = (values.stage ?? "review").trim() || "review";
      const repo = resolveRepoSlug(cwd, values.repo);
      const host = (values.host?.trim().toLowerCase() || detectHost()).replace(/[^a-z0-9._-]+/g, "-");
      const file = values.file?.trim() || null;
      const runId = values["run-id"]?.trim() || null;
      const summary = values.summary.trim();

      const record = {
        v: 1 as const,
        id: computeFindingId({ repo, run_id: runId, stage, severity, file, summary }),
        ts: nowIso(),
        host,
        scope,
        repo,
        run_id: runId,
        stage,
        severity,
        origin,
        outcome,
        file,
        top_dir: deriveTopDir(file),
        defect_class: values.class?.trim() || null,
        missed_by: values["missed-by"]?.trim() || null,
        summary,
        idea: values.idea?.trim() || null,
        fix_commit: values["fix-commit"]?.trim() || null,
        status: "open" as const,
        promoted_ref: null,
      };

      const result = appendFinding(harnessDir, record);
      if (values.json) {
        console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      } else if (result.duplicate) {
        console.log(`Duplicate finding ${record.id} (already recorded in ${result.filePath})`);
      } else {
        console.log(`Recorded finding ${record.id} [${record.severity}/${record.origin}] -> ${result.filePath}`);
      }
      return 0;
    }
    case "list": {
      const { values } = parseArgs({
        args: rest,
        options: {
          repo: { type: "string" },
          all: { type: "boolean", default: false },
          status: { type: "string" },
          severity: { type: "string" },
          limit: { type: "string" },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      const repoFilter = values.all ? undefined : values.repo ? resolveRepoSlug(cwd, values.repo) : tryCurrentRepo(cwd);
      const statusFilter = values.status ? FindingStatusSchema.parse(values.status.trim().toLowerCase()) : null;
      const severityFilter = values.severity ? FindingSeveritySchema.parse(values.severity.trim().toLowerCase()) : null;
      const limit = parsePositiveInt(values.limit, 50, "--limit");

      const { records, skippedLines } = readAllFindings(harnessDir, repoFilter);
      const filtered = records
        .filter(
          (r) => (!statusFilter || r.status === statusFilter) && (!severityFilter || r.severity === severityFilter),
        )
        .toSorted((a, b) => b.ts.localeCompare(a.ts))
        .slice(0, limit);

      if (values.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              scope,
              harnessDir,
              repoFilter: repoFilter ?? null,
              totalMatched: filtered.length,
              skippedLines,
              findings: filtered,
            },
            null,
            2,
          ),
        );
      } else if (filtered.length === 0) {
        console.log(`No findings found (scope=${scope}, repo=${repoFilter ?? "all"})`);
      } else {
        for (const r of filtered) {
          const cls = r.defect_class ? ` class=${r.defect_class}` : "";
          console.log(`${r.id} [${r.repo}][${r.severity}/${r.status}/${r.origin}]${cls} ${r.summary}`);
        }
      }
      return 0;
    }
    case "triage": {
      const { values } = parseArgs({
        args: rest,
        options: {
          repo: { type: "string" },
          all: { type: "boolean", default: false },
          days: { type: "string" },
          check: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      const repoFilter = values.all
        ? null
        : values.repo
          ? resolveRepoSlug(cwd, values.repo)
          : (tryCurrentRepo(cwd) ?? null);
      const windowDays = parsePositiveInt(values.days, 60, "--days");
      const { records, skippedLines } = readAllFindings(harnessDir, repoFilter ?? undefined);
      const result = triageFindings(records, { scope, harnessDir, repoFilter, windowDays });

      if (values.json) {
        console.log(JSON.stringify({ ok: true, skippedLines, ...result }, null, 2));
      } else if (values.check) {
        if (result.triggered) {
          console.log(
            `TRIGGERED (${result.triggers.length} candidate(s), open=${result.totalOpen}): ${result.triggers
              .slice(0, 3)
              .map((t) => `${t.kind}:${t.key}(${t.count})`)
              .join(", ")} -> run /correct`,
          );
        } else {
          console.log(`OK (no harness promotion triggers; open=${result.totalOpen})`);
        }
      } else {
        console.log(
          `Harness triage (scope=${result.scope}, repo=${result.repoFilter ?? "all"}, open=${result.totalOpen})`,
        );
        if (result.knownClasses.length > 0) {
          console.log(`Known classes: ${result.knownClasses.join(", ")}`);
        }
        if (result.triggers.length === 0) {
          console.log("No promotion triggers fired.");
        } else {
          for (const t of result.triggers) {
            console.log(`- [${t.kind}] ${t.repo} :: ${t.key} (${t.count}) - ${t.reason} [${t.ids.join(",")}]`);
          }
        }
      }
      return 0;
    }
    default:
      throw new Error(`Unknown finding action: ${action}. Expected: add, list, triage`);
  }
}

function tryCurrentRepo(cwd: string): string | undefined {
  try {
    return resolveRepoSlug(cwd);
  } catch {
    return undefined;
  }
}
