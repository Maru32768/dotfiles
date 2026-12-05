import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const DOTFILES_ROOT = resolve(import.meta.dirname, "../..");
const WF_TS = join(DOTFILES_ROOT, "home", "dot_local", "bin", "wf.ts");

function runWf(
  cwd: string,
  stateDir: string,
  args: string[],
  extraEnv?: Record<string, string>,
): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [WF_TS, ...args], {
    cwd,
    env: { ...process.env, WF_STATE_DIR: stateDir, ...extraEnv },
    encoding: "utf8",
  });
  return { rc: res.status ?? -1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

function makeTempRepo(): { root: string; repo: string; stateDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "wf-e1-"));
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const git = (args: string[]) => {
    const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "tag.gpgsign", "false"]);

  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "tests", "acceptance"), { recursive: true });
  mkdirSync(join(repo, "ui"), { recursive: true });
  mkdirSync(join(repo, ".wf"), { recursive: true });

  writeFileSync(join(repo, "src", "app.js"), "export const x = 1;\n", "utf8");
  writeFileSync(join(repo, "tests", "acceptance", "main.test.js"), "// accepted\n", "utf8");
  writeFileSync(join(repo, "ui", "view.js"), "export const ui = 1;\n", "utf8");
  writeFileSync(join(repo, "spec.md"), "# Spec v1\nMust return 1.\n", "utf8");
  writeFileSync(
    join(repo, ".wf", "gates.json"),
    JSON.stringify(
      {
        default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(0)"] }],
        path_addons: [
          {
            name: "ui-verify",
            patterns: ["ui/**"],
            cmd: [process.execPath, "-e", "const fs=require('node:fs'); fs.writeFileSync(process.argv[1]+'/ui-proof.txt','ok');", "{artifacts_dir}"],
          },
        ],
        protected_acceptance_tests: ["tests/acceptance/**"],
      },
      null,
      2,
    ),
    "utf8",
  );
  git(["add", "-A"]);
  git(["commit", "-m", "initial"]);

  return {
    root,
    repo,
    stateDir,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  };
}

test("E1-1: stale tree, spec hash change, and worktree mutation during gate all invalidate evidence", () => {
  const env = makeTempRepo();
  try {
    const init = runWf(env.repo, env.stateDir, ["init", "--run-id", "r1", "--spec", "spec.md", "--json"]);
    assert.equal(init.rc, 0, init.stderr);

    const g1 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r1", "--json"]);
    assert.equal(g1.rc, 0, g1.stderr);
    const chk1 = runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chk1.rc, 0);
    assert.equal(JSON.parse(chk1.stdout).ok, true);

    // 1) Mutate source file -> STALE
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    const chk2 = runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chk2.rc, 1);
    assert.equal(JSON.parse(chk2.stdout).gates[0].state, "STALE");

    // Re-pass on new source
    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r1", "--json"]).rc, 0);
    assert.equal(runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]).rc, 0);

    // 2) Mutate ONLY spec file (source untouched!) -> input_fingerprint changes -> STALE
    writeFileSync(join(env.repo, "spec.md"), "# Spec v2\nMust return 2.\n", "utf8");
    const chkSpec = runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chkSpec.rc, 1);
    assert.equal(JSON.parse(chkSpec.stdout).gates[0].state, "STALE");

    // 3) Gate command that pollutes worktree -> must FAIL and record before>after fingerprint
    const polluted = runWf(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r1",
      "--cmd",
      `pollute=${process.execPath} -e "require('node:fs').writeFileSync('dirty.tmp','x')"`,
      "--json",
    ]);
    assert.equal(polluted.rc, 1);
    const polJson = JSON.parse(polluted.stdout);
    const polGate = polJson.results.find((r: { gate: string }) => r.gate === "pollute");
    assert.equal(polGate.outcome, "TEST_FAILED");
    assert.match(polGate.input_fingerprint, />/);
  } finally {
    env.cleanup();
  }
});

test("E1-2: ENV_BLOCKED does not burn retries or falsely trigger FLAKY_WARNING; TEST_FAILED recovery triggers FLAKY_WARNING", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r2", "--max-retries", "2", "--json"]).rc, 0);

    // Simulate ENV_BLOCKED (ECONNREFUSED)
    const flagFile = join(env.root, "toggle.txt");
    writeFileSync(flagFile, "env_err", "utf8");
    const script = join(env.root, "toggle-gate.js");
    writeFileSync(
      script,
      `const fs = require("node:fs");
const mode = fs.readFileSync(${JSON.stringify(flagFile)}, "utf8").trim();
if (mode === "env_err") { console.error("Error: connect ECONNREFUSED 127.0.0.1:5432"); process.exit(1); }
if (mode === "test_err") { console.error("AssertionError: expected 1 to equal 2"); process.exit(1); }
process.exit(0);
`,
      "utf8",
    );

    const rEnv = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r2", "--cmd", `svc="${process.execPath}" "${script}"`, "--json"]);
    assert.equal(rEnv.rc, 2); // BLOCKED
    const jEnv = JSON.parse(rEnv.stdout);
    assert.equal(jEnv.status, "BLOCKED");
    assert.equal(jEnv.retry_count, 0);
    assert.equal(jEnv.results.find((r: { gate: string }) => r.gate === "svc").outcome, "ENV_BLOCKED");

    // Recover environment without changing code -> must PASS cleanly (NOT FLAKY_WARNING)
    writeFileSync(flagFile, "ok", "utf8");
    const rRec = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r2", "--cmd", `svc="${process.execPath}" "${script}"`, "--json"]);
    assert.equal(rRec.rc, 0);
    const jRec = JSON.parse(rRec.stdout);
    assert.equal(jRec.status, "GATED");
    assert.equal(jRec.results.find((r: { gate: string }) => r.gate === "svc").outcome, "PASS");

    // Now inject real TEST_FAILED on same fingerprint, then pass without code change -> FLAKY_WARNING (not locked)
    writeFileSync(flagFile, "test_err", "utf8");
    const rFail = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r2", "--cmd", `svc="${process.execPath}" "${script}"`, "--json"]);
    assert.equal(rFail.rc, 1);
    assert.equal(JSON.parse(rFail.stdout).retry_count, 1);

    writeFileSync(flagFile, "ok", "utf8");
    const rFlaky = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r2", "--cmd", `svc="${process.execPath}" "${script}"`, "--json"]);
    assert.equal(rFlaky.rc, 0);
    const jFlaky = JSON.parse(rFlaky.stdout);
    assert.equal(jFlaky.status, "GATED");
    assert.equal(jFlaky.results.find((r: { gate: string }) => r.gate === "svc").outcome, "FLAKY_WARNING");

    // Gate timeout must be classified as TEST_FAILED (consumes retry), NOT ENV_BLOCKED
    const rTimeout = runWf(
      env.repo,
      env.stateDir,
      ["gate", "--run-id", "r2", "--cmd", `hang="${process.execPath}" -e "setTimeout(()=>{}, 1500)"`, "--json"],
      { WF_GATE_TIMEOUT_MS: "200" },
    );
    assert.equal(rTimeout.rc, 3); // retry_count was 1, timeout consumes 2nd retry -> max_retries(2) -> WAITING_HUMAN
    const jTo = JSON.parse(rTimeout.stdout);
    assert.equal(jTo.results.find((r: { gate: string }) => r.gate === "hang").outcome, "TEST_FAILED");
  } finally {
    env.cleanup();
  }
});

test("E1-3: retry limit exhaustion transitions to WAITING_HUMAN, records FRICTION, and blocks further runs until reset", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r3", "--max-retries", "2", "--json"]).rc, 0);
    const failCmd = `bad=${process.execPath} -e "console.error('AssertionError'); process.exit(1)"`;

    const g1 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--cmd", failCmd, "--json"]);
    assert.equal(g1.rc, 1);
    assert.equal(JSON.parse(g1.stdout).status, "RUNNING");

    const g2 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--cmd", failCmd, "--json"]);
    assert.equal(g2.rc, 3);
    assert.equal(JSON.parse(g2.stdout).status, "WAITING_HUMAN");

    // 3rd attempt even with passing command must remain blocked until human resets state
    const g3 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g3.rc, 3);
    assert.equal(JSON.parse(g3.stdout).reason, "retry_limit_reached");

    // Cannot bypass WAITING_HUMAN via direct transition to LANDED/GATED or RUNNING without --reason
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "LANDED"]).rc, 2);
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "GATED"]).rc, 2);
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "RUNNING"]).rc, 2);

    // Human resets state with --reason -> retries reset and gate passes
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "RUNNING", "--reason", "human fixed root cause"]).rc, 0);
    const g4 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g4.rc, 0);
    assert.equal(JSON.parse(g4.stdout).status, "GATED");
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "LANDED"]).rc, 0);
  } finally {
    env.cleanup();
  }
});

test("E1-4: crash recovery with stale dead owner_pid in SQLite recovers cleanly without DB corruption", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r4", "--json"]).rc, 0);
    // Idle run after init must NOT report a false-positive stale owner
    const stClean = runWf(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(stClean.rc, 0);
    assert.equal(JSON.parse(stClean.stdout).stale_owner_detected, false);

    // Live active owner_pid blocks concurrent wf gate
    const dbLive = new DatabaseSync(join(env.stateDir, "wf.sqlite"));
    dbLive.prepare("UPDATE runs SET owner_pid = ? WHERE run_id = 'r4'").run(process.pid);
    dbLive.close();
    const gBusy = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r4", "--json"]);
    assert.equal(gBusy.rc, 2);

    // Simulate crashed process by writing a guaranteed-dead PID into sqlite directly
    const db = new DatabaseSync(join(env.stateDir, "wf.sqlite"));
    db.prepare("UPDATE runs SET owner_pid = 99999999 WHERE run_id = 'r4'").run();
    db.close();

    const st = runWf(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(st.rc, 0);
    assert.equal(JSON.parse(st.stdout).stale_owner_detected, true);

    const g = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r4", "--json"]);
    assert.equal(g.rc, 0);
    assert.equal(JSON.parse(g.stdout).status, "GATED");

    // After normal completion, owner_pid is cleared back to 0
    const stAfter = runWf(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(JSON.parse(stAfter.stdout).stale_owner_detected, false);

    const db2 = new DatabaseSync(join(env.stateDir, "wf.sqlite"));
    const ev = db2.prepare("SELECT event_type FROM events WHERE run_id = 'r4' AND event_type = 'RECOVERED_STALE_OWNER'").get();
    db2.close();
    assert.ok(ev, "RECOVERED_STALE_OWNER event must be recorded");
  } finally {
    env.cleanup();
  }
});

test("E1-7: wf gate --json auto-initializes cleanly with a single valid JSON payload", () => {
  const env = makeTempRepo();
  try {
    const g = runWf(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stderr);
    const parsed = JSON.parse(g.stdout) as { auto_initialized: boolean; status: string; run_id: string };
    assert.equal(parsed.auto_initialized, true);
    assert.equal(parsed.status, "GATED");
    assert.ok(parsed.run_id.length > 0);
  } finally {
    env.cleanup();
  }
});

test("E1-5: path_addons are strictly additive, artifacts stay outside worktree, and protected acceptance tests require explicit approval", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r5", "--json"]).rc, 0);

    // 1) Touching src/ only -> default gate runs, addon does NOT
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 10;\n", "utf8");
    const g1 = JSON.parse(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]).stdout);
    assert.deepEqual(
      g1.results.map((r: { gate: string }) => r.gate),
      ["unit"],
    );

    // 2) Touching ui/ -> default gate STILL runs + ui-verify addon is ADDED, artifact written outside worktree
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    const g2Res = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]);
    assert.equal(g2Res.rc, 0);
    const g2 = JSON.parse(g2Res.stdout);
    assert.deepEqual(
      g2.results.map((r: { gate: string }) => r.gate),
      ["unit", "ui-verify"],
    );

    // 3) Helper unit test creation is allowed without special flag
    writeFileSync(join(env.repo, "src", "helper.test.js"), "// helper unit test\n", "utf8");
    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]).rc, 0);

    // 4) Modifying protected acceptance test blocks with WAITING_HUMAN until --approve-acceptance-change
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// modified\n", "utf8");
    const gBlocked = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]);
    assert.equal(gBlocked.rc, 4);
    assert.equal(JSON.parse(gBlocked.stdout).status, "WAITING_HUMAN");

    // Committing the acceptance test change and passing --base HEAD must NOT bypass detection
    const gitAdd = spawnSync("git", ["-C", env.repo, "add", "tests/acceptance/main.test.js"], { encoding: "utf8" });
    assert.equal(gitAdd.status, 0);
    const gitCommit = spawnSync("git", ["-C", env.repo, "commit", "-m", "touch acceptance"], { encoding: "utf8" });
    assert.equal(gitCommit.status, 0);
    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--base", "HEAD", "--json"]).rc, 2);
    assert.equal(runWf(env.repo, env.stateDir, ["check", "--run-id", "r5", "--base", "HEAD", "--json"]).rc, 2);
    // check also fails until acceptance test change is approved
    const chkUnapproved = runWf(env.repo, env.stateDir, ["check", "--run-id", "r5", "--json"]);
    assert.equal(chkUnapproved.rc, 1);
    assert.deepEqual(JSON.parse(chkUnapproved.stdout).unapproved_acceptance_tests, ["tests/acceptance/main.test.js"]);

    // Approve explicitly -> passes gate and check
    const gOk = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--approve-acceptance-change", "--json"]);
    assert.equal(gOk.rc, 0);
    assert.equal(JSON.parse(gOk.stdout).status, "GATED");
    assert.equal(runWf(env.repo, env.stateDir, ["check", "--run-id", "r5", "--json"]).rc, 0);

    // Report aggregates accurately
    const rep = runWf(env.repo, env.stateDir, ["report", "--json"]);
    assert.equal(rep.rc, 0);
    const repJson = JSON.parse(rep.stdout);
    assert.ok(repJson.gate_stats.length >= 2);
  } finally {
    env.cleanup();
  }
});

test("E1-6: same-second same-size edit across a second boundary does not trigger false worktree mutation", () => {
  const env = makeTempRepo();
  try {
    // Same byte length as initial ui/view.js (21 bytes), written immediately after initial commit
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r6", "--json"]).rc, 0);

    // Gate spans >1s so beforeTree and afterTree cross a whole-second boundary
    const sleepCmd = `sleep=${process.execPath} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100)"`;
    const g = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r6", "--cmd", sleepCmd, "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    const parsed = JSON.parse(g.stdout);
    assert.equal(parsed.status, "GATED");
    assert.equal(
      parsed.results.every((r: { outcome: string }) => r.outcome === "PASS"),
      true,
    );
  } finally {
    env.cleanup();
  }
});
