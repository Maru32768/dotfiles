import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import { sha256 } from "./fingerprint.ts";
import { changedFilesSince } from "./git.ts";
import { RepoGatesConfigSchema, type GateSpec, type RepoGatesConfig } from "./types.ts";

const ENV_BLOCKED_RE =
  /(ECONNREFUSED|EADDRINUSE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|Cannot connect to the Docker daemon|docker daemon is not running|not recognized as an internal or external command|command not found|ENV_BLOCKED:|auth(entication)? expired|token expired)/i;

export function loadRepoConfig(top: string): { config: RepoGatesConfig; rawHash: string } {
  const cfgPath = join(top, ".wf", "gates.json");
  if (!existsSync(cfgPath)) {
    return { config: {}, rawHash: "none" };
  }
  const raw = readFileSync(cfgPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  const result = RepoGatesConfigSchema.safeParse(parsedJson);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid .wf/gates.json schema: ${details}`);
  }
  return { config: result.data, rawHash: sha256(raw) };
}

export function matchesAny(filePath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const norm = filePath.replace(/\\/g, "/");
  const isMatch = picomatch(patterns, { dot: true });
  return isMatch(norm);
}

export function parseCmdArg(spec: string): GateSpec {
  const eq = spec.indexOf("=");
  if (eq <= 0) {
    throw new Error(`Invalid --cmd format (expected name=command): ${spec}`);
  }
  const name = spec.slice(0, eq).trim();
  const cmdStr = spec.slice(eq + 1).trim();
  if (!cmdStr) {
    throw new Error(`Empty command in --cmd: ${spec}`);
  }
  return { name, cmd: [cmdStr], kind: "cli" };
}

export function resolveGates(
  top: string,
  baseSha: string,
  cliCmds: string[],
): { gates: GateSpec[]; gateDefHash: string; protectedPatterns: string[] } {
  const { config, rawHash } = loadRepoConfig(top);
  const changed = changedFilesSince(top, baseSha);
  const gates: GateSpec[] = [];

  for (const g of config.default_gates ?? []) {
    gates.push({ name: g.name, cmd: g.cmd, kind: "default", envBlockedExitCodes: g.envBlockedExitCodes });
  }
  for (const addon of config.path_addons ?? []) {
    if (changed.some((f) => matchesAny(f, addon.patterns))) {
      gates.push({
        name: addon.name,
        cmd: addon.cmd,
        kind: "addon",
        envBlockedExitCodes: addon.envBlockedExitCodes,
      });
    }
  }
  for (const c of cliCmds) {
    gates.push(parseCmdArg(c));
  }

  const gateDefHash = sha256(
    JSON.stringify({
      repoConfigHash: rawHash,
      resolvedGates: gates.map((g) => ({ name: g.name, cmd: g.cmd, kind: g.kind })),
    }),
  );
  return { gates, gateDefHash, protectedPatterns: config.protected_acceptance_tests ?? [] };
}

function gateTimeoutMs(): number {
  const raw = Number.parseInt(process.env.WF_GATE_TIMEOUT_MS || "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

export function runShellOrExec(
  cmd: string[],
  cwd: string,
  artDir: string,
): { rc: number; stdout: string; stderr: string; durationMs: number; spawnErrorCode: string | null } {
  const expanded = cmd.map((part) => part.replaceAll("{artifacts_dir}", artDir));
  const opts = { cwd, encoding: "utf8" as const, timeout: gateTimeoutMs(), maxBuffer: 64 * 1024 * 1024 };
  const t0 = Date.now();
  const first = expanded[0] ?? "";
  const res =
    expanded.length === 1
      ? spawnSync(first, { ...opts, shell: true })
      : spawnSync(first, expanded.slice(1), { ...opts, shell: false });
  const durationMs = Date.now() - t0;
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  let rc: number;
  if (res.error) {
    rc = errCode === "ENOENT" || errCode === "EACCES" ? 127 : 124;
  } else {
    rc = res.status ?? 1;
  }
  const stderr = (res.stderr ?? "") + (res.error ? `\n${res.error.message}` : "");
  return { rc, stdout: res.stdout ?? "", stderr, durationMs, spawnErrorCode: errCode };
}

export function classifyFailure(
  rc: number,
  stderr: string,
  spawnErrorCode: string | null,
  envBlockedCodes?: number[],
): "ENV_BLOCKED" | "TEST_FAILED" {
  // Timeouts and buffer overflows must consume retries rather than stalling as ENV_BLOCKED
  if (spawnErrorCode && spawnErrorCode !== "ENOENT" && spawnErrorCode !== "EACCES") {
    return "TEST_FAILED";
  }
  if (envBlockedCodes?.includes(rc)) return "ENV_BLOCKED";
  if (rc === 126 || rc === 127) return "ENV_BLOCKED";
  const stderrTail = stderr.split(/\r?\n/).slice(-20).join("\n");
  if (ENV_BLOCKED_RE.test(stderrTail)) return "ENV_BLOCKED";
  return "TEST_FAILED";
}
