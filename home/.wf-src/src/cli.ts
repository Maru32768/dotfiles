import { parseArgs } from "node:util";
import { cmdCheck } from "./commands/check.ts";
import { cmdFriction } from "./commands/friction.ts";
import { cmdGate } from "./commands/gate.ts";
import { cmdInit } from "./commands/init.ts";
import { cmdReport } from "./commands/report.ts";
import { cmdState } from "./commands/state.ts";
import { cmdStatus } from "./commands/status.ts";
import { WfExitError } from "./errors.ts";

const USAGE = [
  "Usage: wf <init|gate|check|status|state|friction|report> [options]",
  "  wf init     [--run-id <id>] [--stack <id>] [--base <sha>] [--spec <file>] [--risk low|medium|high] [--max-retries <n>] [--approve-acceptance-change] [--json]",
  "  wf gate     [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--approve-acceptance-change] [--json]",
  "  wf check    [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--json]",
  "  wf status   [--run-id <id>] [--json]",
  "  wf state    <run_id> <RUNNING|GATED|BLOCKED|WAITING_HUMAN|READY_TO_LAND|LANDED|ABORTED> [--reason <text>]",
  "  wf friction <run_id> <kind> <note>",
  "  wf report   [--since <days>] [--json]",
].join("\n");

function parsePositiveInt(raw: string | undefined, fallback: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid integer for ${flagName}: ${raw}`);
  }
  return n;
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
    case "status": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "run-id": { type: "string" },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdStatus(cwd, values["run-id"], Boolean(values.json));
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
    case "friction": {
      const { positionals } = parseArgs({
        args: rest,
        options: {},
        allowPositionals: true,
        strict: true,
      });
      return cmdFriction(positionals);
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
  if (err instanceof WfExitError) {
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ ok: false, exit_code: err.exitCode, error: err.message, ...err.payload }, null, 2));
    } else {
      console.error(`wf blocked: ${err.message}`);
    }
    process.exit(err.exitCode);
  }
  console.error(`wf error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
