import { parseArgs } from "node:util";
import { cmdCheck } from "./commands/check.ts";
import { cmdDoctor } from "./commands/doctor.ts";
import { cmdFinding } from "./commands/finding.ts";
import { cmdFriction } from "./commands/friction.ts";
import { cmdGate } from "./commands/gate.ts";
import { cmdGuard, type GuardAction } from "./commands/guard.ts";
import { cmdInit } from "./commands/init.ts";
import { cmdReport } from "./commands/report.ts";
import { cmdSetup } from "./commands/setup.ts";
import { cmdSkip } from "./commands/skip.ts";
import { cmdState } from "./commands/state.ts";
import { cmdStatus } from "./commands/status.ts";
import { JiguExitError } from "./errors.ts";

const USAGE = [
  "Usage: jigu <init|gate|check|guard|check-push|status|state|skip|setup|doctor|friction|finding|report> [options]",
  "  jigu init       [--run-id <id>] [--stack <id>] [--base <sha>] [--spec <file>] [--risk low|medium|high] [--max-retries <n>] [--cmd name=cmd] [--approve-acceptance-change] [--json]",
  "  jigu gate       [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--approve-acceptance-change] [--json]",
  "  jigu check      [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--json]",
  "  jigu guard      pre-push [--action push|pr-create|pr-create-draft|pr-ready|pr-merge] [--remote <name>] [--ref <ref>] [--sha <sha>] [--remote-sha <sha>] [--no-verify] [--peek-skip] [--stdin] [--fail-open] [--json]",
  "  jigu check-push [--action push|pr-create|pr-create-draft|pr-ready|pr-merge] [--remote <name>] [--ref <ref>] [--sha <sha>] [--remote-sha <sha>] [--no-verify] [--peek-skip] [--stdin] [--fail-open] [--json]",
  "  jigu status     [--run-id <id>] [--brief] [--json]",
  "  jigu state      <run_id> <RUNNING|GATED|BLOCKED|WAITING_HUMAN|READY_TO_LAND|LANDED|ABORTED> [--reason <text>]",
  "  jigu skip       --reason <text> [--json]",
  "  jigu setup      [--external] [--install-hook] [--force] [--json]",
  "  jigu doctor     [--json]",
  "  jigu friction   <run_id> <kind> <note>",
  "  jigu finding    <add|list|triage> [options]",
  "  jigu report     [--since <days>] [--json]",
].join("\n");

function parsePositiveInt(raw: string | undefined, fallback: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid integer for ${flagName}: ${raw}`);
  }
  return n;
}

function parseGuardAction(raw: string | undefined): GuardAction {
  if (!raw || raw === "push") return "push";
  if (raw === "pr-create" || raw === "pr-create-draft" || raw === "pr-ready" || raw === "pr-merge") return raw;
  throw new Error(`Invalid --action: ${raw}. Allowed: push, pr-create, pr-create-draft, pr-ready, pr-merge`);
}

function runGuardSubcommand(cwd: string, args: string[]): number {
  const { values } = parseArgs({
    args,
    options: {
      action: { type: "string" },
      remote: { type: "string" },
      ref: { type: "string" },
      sha: { type: "string" },
      "remote-sha": { type: "string" },
      "no-verify": { type: "boolean", default: false },
      "peek-skip": { type: "boolean", default: false },
      stdin: { type: "boolean", default: false },
      "fail-open": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });
  return cmdGuard(cwd, {
    action: parseGuardAction(values.action),
    remote: values.remote,
    ref: values.ref,
    sha: values.sha,
    remoteSha: values["remote-sha"],
    noVerify: Boolean(values["no-verify"]),
    peekSkip: Boolean(values["peek-skip"]),
    fromStdin: Boolean(values.stdin),
    failOpen: Boolean(values["fail-open"]),
    asJson: Boolean(values.json),
  });
}

function main(): number {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(USAGE);
    return 0;
  }
  const rest = argv.slice(1);
  const cwd = process.cwd();

  switch (sub) {
    case "init": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "run-id": { type: "string" },
          stack: { type: "string" },
          base: { type: "string" },
          spec: { type: "string" },
          risk: { type: "string" },
          "max-retries": { type: "string" },
          cmd: { type: "string", multiple: true },
          "approve-acceptance-change": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdInit(
        cwd,
        {
          runId: values["run-id"],
          stackId: values.stack,
          base: values.base,
          spec: values.spec,
          risk: values.risk,
          maxRetries: parsePositiveInt(values["max-retries"], 3, "--max-retries"),
          cmds: values.cmd,
          approveAcceptanceChange: Boolean(values["approve-acceptance-change"]),
        },
        Boolean(values.json),
      );
    }
    case "gate": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "run-id": { type: "string" },
          stack: { type: "string" },
          base: { type: "string" },
          spec: { type: "string" },
          risk: { type: "string" },
          "max-retries": { type: "string" },
          cmd: { type: "string", multiple: true },
          "approve-acceptance-change": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdGate(cwd, {
        runId: values["run-id"],
        stackId: values.stack,
        base: values.base,
        spec: values.spec,
        risk: values.risk,
        maxRetries: parsePositiveInt(values["max-retries"], 3, "--max-retries"),
        cmds: values.cmd,
        approveAcceptanceChange: Boolean(values["approve-acceptance-change"]),
        asJson: Boolean(values.json),
      });
    }
    case "check": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "run-id": { type: "string" },
          base: { type: "string" },
          spec: { type: "string" },
          cmd: { type: "string", multiple: true },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdCheck(cwd, {
        runId: values["run-id"],
        base: values.base,
        spec: values.spec,
        cmds: values.cmd,
        asJson: Boolean(values.json),
      });
    }
    case "guard": {
      const target = rest[0];
      if (target !== "pre-push") {
        throw new Error(`Unknown guard target: ${target ?? "(missing)"}. Expected: pre-push`);
      }
      return runGuardSubcommand(cwd, rest.slice(1));
    }
    case "check-push": {
      return runGuardSubcommand(cwd, rest);
    }
    case "status": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "run-id": { type: "string" },
          brief: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdStatus(cwd, {
        runId: values["run-id"],
        brief: Boolean(values.brief),
        asJson: Boolean(values.json),
      });
    }
    case "state": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          reason: { type: "string" },
        },
        allowPositionals: true,
        strict: true,
      });
      return cmdState(positionals, values.reason);
    }
    case "skip": {
      const { values } = parseArgs({
        args: rest,
        options: {
          reason: { type: "string" },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdSkip(cwd, values.reason, Boolean(values.json));
    }
    case "setup": {
      const { values } = parseArgs({
        args: rest,
        options: {
          external: { type: "boolean", default: false },
          "install-hook": { type: "boolean", default: false },
          force: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdSetup(cwd, {
        external: Boolean(values.external),
        installHook: Boolean(values["install-hook"]),
        force: Boolean(values.force),
        asJson: Boolean(values.json),
      });
    }
    case "doctor": {
      const { values } = parseArgs({
        args: rest,
        options: {
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdDoctor(cwd, Boolean(values.json));
    }
    case "friction": {
      const { positionals } = parseArgs({
        args: rest,
        options: {},
        allowPositionals: true,
        strict: true,
      });
      return cmdFriction(positionals);
    }
    case "finding": {
      return cmdFinding(cwd, rest);
    }
    case "report": {
      const { values } = parseArgs({
        args: rest,
        options: {
          since: { type: "string" },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdReport(parsePositiveInt(values.since, 30, "--since"));
    }
    default:
      console.error(`Unknown subcommand: ${sub}`);
      return 2;
  }
}

try {
  process.exit(main());
} catch (err: unknown) {
  if (err instanceof JiguExitError) {
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ ok: false, exit_code: err.exitCode, error: err.message, ...err.payload }, null, 2));
    } else {
      console.error(`jigu blocked: ${err.message}`);
    }
    process.exit(err.exitCode);
  }
  console.error(`jigu error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
