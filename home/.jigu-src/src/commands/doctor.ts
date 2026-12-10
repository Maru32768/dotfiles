import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { latestRunForRepo, openDb, stateRoot } from "../db.ts";
import { loadRepoConfig } from "../gates.ts";
import { currentBranch, git, tryRepoTop } from "../git.ts";

interface CheckItem {
  name: string;
  status: "PASS" | "WARN" | "FAIL";
  detail: string;
}

function isExecutable(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  if (process.platform === "win32") return true;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function cmdDoctor(cwd: string, asJson: boolean): number {
  const checks: CheckItem[] = [];

  // 1. Node version
  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  checks.push({
    name: "node_version",
    status: major >= 26 ? "PASS" : "FAIL",
    detail: `v${process.versions.node} (${process.execPath})`,
  });

  // 2. State DB
  try {
    const db = openDb();
    db.prepare("SELECT 1").get();
    db.close();
    checks.push({ name: "state_db", status: "PASS", detail: join(stateRoot(), "jigu.sqlite") });
  } catch (err) {
    checks.push({
      name: "state_db",
      status: "FAIL",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. CLI resolution & launcher exit-code propagation
  const expectedBinDir = resolve(join(homedir(), ".local", "bin"));
  const isWin = process.platform === "win32";
  const whichCmd = isWin ? "where.exe" : "which";
  const resolved = spawnSync(whichCmd, ["jigu"], { encoding: "utf8" });
  const firstHit = (resolved.stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (resolved.status === 0 && firstHit) {
    const inExpected = dirname(resolve(firstHit)).toLowerCase() === expectedBinDir.toLowerCase();
    checks.push({
      name: "cli_resolution",
      status: inExpected ? "PASS" : "WARN",
      detail: firstHit,
    });
  } else {
    checks.push({
      name: "cli_resolution",
      status: "FAIL",
      detail: `'jigu' not found on PATH (expected in ${expectedBinDir})`,
    });
  }

  if (isWin) {
    const cmdPath = join(expectedBinDir, "jigu.cmd");
    if (existsSync(cmdPath)) {
      const probe = spawnSync("cmd.exe", ["/c", cmdPath, "__doctor_exit_probe__"], { encoding: "utf8" });
      checks.push({
        name: "windows_launcher_exit_code",
        status: probe.status === 2 ? "PASS" : "FAIL",
        detail: `jigu.cmd unknown-subcommand exited ${probe.status ?? -1} (expected 2)`,
      });
    } else {
      checks.push({
        name: "windows_launcher_exit_code",
        status: "WARN",
        detail: `${cmdPath} not installed`,
      });
    }
  }

  // Legacy ~/.local/state/wf/wf.sqlite notice
  const legacyDb = join(homedir(), ".local", "state", "wf", "wf.sqlite");
  if (existsSync(legacyDb)) {
    checks.push({
      name: "legacy_wf_state",
      status: "WARN",
      detail: `Legacy wf DB exists at ${legacyDb} (jigu uses ${join(stateRoot(), "jigu.sqlite")})`,
    });
  }

  // 4. Git hooks & repo config
  const top = tryRepoTop(cwd);
  if (top) {
    const localHooks = git(top, ["config", "--local", "--get", "core.hooksPath"]);
    const effHooks = git(top, ["config", "--get", "core.hooksPath"]);
    if (effHooks.rc === 0 && effHooks.stdout) {
      const hooksDir = resolve(top, effHooks.stdout.replace(/^~(?=$|[\\/])/, homedir()));
      const prePush = join(hooksDir, "pre-push");
      const execOk = isExecutable(prePush);
      const hasJigu = execOk && readFileSync(prePush, "utf8").includes("jigu");
      checks.push({
        name: "git_pre_push_hook",
        status: hasJigu ? "PASS" : "WARN",
        detail: `core.hooksPath=${effHooks.stdout} (${localHooks.rc === 0 ? "local" : "global"}), executable=${execOk}, calls jigu=${hasJigu}`,
      });
    } else {
      checks.push({
        name: "git_pre_push_hook",
        status: "WARN",
        detail: "core.hooksPath is not configured",
      });
    }

    const legacyCfg = join(top, ".wf", "gates.json");
    if (existsSync(legacyCfg)) {
      checks.push({
        name: "legacy_wf_config",
        status: "WARN",
        detail: `Legacy ${legacyCfg} exists — migrate to .jigu/gates.json`,
      });
    }

    try {
      const cfg = loadRepoConfig(top);
      checks.push({
        name: "repo_gates_config",
        status: cfg.exists ? "PASS" : "WARN",
        detail: cfg.exists
          ? `${cfg.source} config valid at ${cfg.path} (default_gates=${(cfg.config.default_gates ?? []).length}, path_addons=${(cfg.config.path_addons ?? []).length})`
          : ".jigu/gates.json and external ~/.config/jigu/repos/<slug>.json not found (optional: run 'jigu setup')",
      });
    } catch (err) {
      checks.push({
        name: "repo_gates_config",
        status: "FAIL",
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      const db = openDb();
      const branch = currentBranch(top);
      const run = latestRunForRepo(db, top, branch);
      db.close();
      checks.push({
        name: "active_run",
        status: "PASS",
        detail: run ? `${run.run_id} (branch=${branch}, status=${run.status})` : `none on branch=${branch}`,
      });
    } catch {
      // already reported in state_db
    }
  } else {
    checks.push({ name: "repo_context", status: "WARN", detail: "Not inside a git repository" });
  }

  const ok = checks.every((c) => c.status !== "FAIL");
  if (asJson) {
    console.log(JSON.stringify({ ok, checks }, null, 2));
  } else {
    for (const c of checks) {
      console.log(`${c.status.padEnd(4)} ${c.name}: ${c.detail}`);
    }
  }
  return ok ? 0 : 1;
}
