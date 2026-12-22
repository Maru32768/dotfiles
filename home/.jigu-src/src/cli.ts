import { parseArgs } from "node:util";
import { cmdDoctor } from "./commands/doctor.ts";
import { cmdFinding } from "./commands/finding.ts";
import { cmdGate } from "./commands/gate.ts";
import { cmdGuard, type GuardAction } from "./commands/guard.ts";
import { cmdReport } from "./commands/report.ts";
import { cmdSetup } from "./commands/setup.ts";
import { cmdSkip } from "./commands/skip.ts";
import { cmdSlice } from "./commands/slice.ts";
import { cmdStatus } from "./commands/status.ts";

const USAGE = [
  "Usage: jigu <gate|guard|check-push|status|skip|setup|doctor|finding|slice|report> [options]",
  "  jigu gate       [--base <ref>] [--cmd name=cmd] [--json]",
  "  jigu guard      pre-push [--action push|pr-create|pr-create-draft|pr-ready|pr-merge] [--remote <name>] [--ref <ref>] [--sha <sha>] [--remote-sha <sha>] [--no-verify] [--peek-skip] [--stdin] [--fail-open] [--json]",
  "  jigu check-push [--action push|pr-create|pr-create-draft|pr-ready|pr-merge] [--remote <name>] [--ref <ref>] [--sha <sha>] [--remote-sha <sha>] [--no-verify] [--peek-skip] [--stdin] [--fail-open] [--json]",
  "  jigu status     [--brief] [--json]",
  "  jigu skip       --reason <text> [--json]",
  "  jigu setup      [--external] [--install-hook] [--force] [--json]",
  "  jigu doctor     [--json]",
  "  jigu finding    <add|list|triage> [options]",
  "  jigu slice      (--commit <sha> | --pr <number>) [--json]",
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
    case "gate": {
      const { values } = parseArgs({
        args: rest,
        options: {
          base: { type: "string" },
          cmd: { type: "string", multiple: true },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdGate(cwd, {
        base: values.base,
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
          brief: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
        strict: true,
      });
      return cmdStatus(cwd, {
        brief: Boolean(values.brief),
        asJson: Boolean(values.json),
      });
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
    case "finding": {
      return cmdFinding(cwd, rest);
    }
    case "slice": {
      const { values } = parseArgs({
        args: rest,
        options: {
          commit: { type: "string", multiple: true },
          pr: { type: "string", multiple: true },
          json: { type: "boolean", default: false },
        },
      });
      const commits = values.commit ?? [];
      const prs = values.pr ?? [];
      if (commits.length + prs.length !== 1) throw new Error("Specify --commit or --pr exactly once");
      return cmdSlice(cwd, commits[0], prs[0], values.json);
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
  console.error(`jigu error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
