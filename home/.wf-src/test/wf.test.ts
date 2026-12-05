import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const WF_ENTRY = process.env.WF_TEST_ENTRY
  ? resolve(process.env.WF_TEST_ENTRY)
  : resolve(import.meta.dirname, "../src/cli.ts");

function runWf(
  cwd: string,
  stateDir: string,
  args: string[],
  extraEnv?: Record<string, string>,
): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [WF_ENTRY, ...args], {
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
            cmd: [
              process.execPath,
              "-e",
              "const fs=require('node:fs'); fs.writeFileSync(process.argv[1]+'/ui-proof.txt','ok');",
              "{artifacts_dir}",
            ],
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
    assert.equal((JSON.parse(chk1.stdout) as { ok: boolean }).ok, true);

    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    const chk2 = runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chk2.rc, 1);
    assert.equal((JSON.parse(chk2.stdout) as { gates: Array<{ state: string }> }).gates[0]?.state, "STALE");

    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r1", "--json"]).rc, 0);
    assert.equal(runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]).rc, 0);

    writeFileSync(join(env.repo, "spec.md"), "# Spec v2\nMust return 2.\n", "utf8");
    const chkSpec = runWf(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chkSpec.rc, 1);
    assert.equal((JSON.parse(chkSpec.stdout) as { gates: Array<{ state: string }> }).gates[0]?.state, "STALE");

    const polluted = runWf(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r1",
      "--cmd",
      `pollute=${process.execPath} -e "require('node:fs').writeFileSync('dirty.tmp','x')"`,
      "--json",
    ]);
    assert.equal(polluted.rc, 1);
    const polJson = JSON.parse(polluted.stdout) as {
      results: Array<{ gate: string; outcome: string; input_fingerprint: string }>;
    };
    const polGate = polJson.results.find((r) => r.gate === "pollute");
    assert.equal(polGate?.outcome, "TEST_FAILED");
    assert.match(polGate?.input_fingerprint ?? "", />/);
  } finally {
    env.cleanup();
  }
});

test("E1-2: ENV_BLOCKED does not burn retries or falsely trigger FLAKY_WARNING; TEST_FAILED and timeout consume retries", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r2", "--max-retries", "2", "--json"]).rc, 0);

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

    const rEnv = runWf(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r2",
      "--cmd",
      `svc="${process.execPath}" "${script}"`,
      "--json",
    ]);
    assert.equal(rEnv.rc, 2);
    const jEnv = JSON.parse(rEnv.stdout) as {
      status: string;
      retry_count: number;
      results: Array<{ gate: string; outcome: string }>;
    };
    assert.equal(jEnv.status, "BLOCKED");
    assert.equal(jEnv.retry_count, 0);
    assert.equal(jEnv.results.find((r) => r.gate === "svc")?.outcome, "ENV_BLOCKED");

    writeFileSync(flagFile, "ok", "utf8");
    const rRec = runWf(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r2",
      "--cmd",
      `svc="${process.execPath}" "${script}"`,
      "--json",
    ]);
    assert.equal(rRec.rc, 0);
    const jRec = JSON.parse(rRec.stdout) as { status: string; results: Array<{ gate: string; outcome: string }> };
    assert.equal(jRec.status, "GATED");
    assert.equal(jRec.results.find((r) => r.gate === "svc")?.outcome, "PASS");

    writeFileSync(flagFile, "test_err", "utf8");
    const rFail = runWf(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r2",
      "--cmd",
      `svc="${process.execPath}" "${script}"`,
      "--json",
    ]);
    assert.equal(rFail.rc, 1);
    assert.equal((JSON.parse(rFail.stdout) as { retry_count: number }).retry_count, 1);

    writeFileSync(flagFile, "ok", "utf8");
    const rFlaky = runWf(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r2",
      "--cmd",
      `svc="${process.execPath}" "${script}"`,
      "--json",
    ]);
    assert.equal(rFlaky.rc, 0);
    const jFlaky = JSON.parse(rFlaky.stdout) as { status: string; results: Array<{ gate: string; outcome: string }> };
    assert.equal(jFlaky.status, "GATED");
    assert.equal(jFlaky.results.find((r) => r.gate === "svc")?.outcome, "FLAKY_WARNING");

    const rTimeout = runWf(
      env.repo,
      env.stateDir,
      ["gate", "--run-id", "r2", "--cmd", `hang="${process.execPath}" -e "setTimeout(()=>{}, 1500)"`, "--json"],
      { WF_GATE_TIMEOUT_MS: "200" },
    );
    assert.equal(rTimeout.rc, 3);
    const jTo = JSON.parse(rTimeout.stdout) as { results: Array<{ gate: string; outcome: string }> };
    assert.equal(jTo.results.find((r) => r.gate === "hang")?.outcome, "TEST_FAILED");
  } finally {
    env.cleanup();
  }
});

test("E1-3: retry limit exhaustion transitions to WAITING_HUMAN, enforces state transitions, and blocks until reset", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r3", "--max-retries", "2", "--json"]).rc, 0);
    const failCmd = `bad=${process.execPath} -e "console.error('AssertionError'); process.exit(1)"`;

    const g1 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--cmd", failCmd, "--json"]);
    assert.equal(g1.rc, 1);
    assert.equal((JSON.parse(g1.stdout) as { status: string }).status, "RUNNING");

    const g2 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--cmd", failCmd, "--json"]);
    assert.equal(g2.rc, 3);
    assert.equal((JSON.parse(g2.stdout) as { status: string }).status, "WAITING_HUMAN");

    const g3 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g3.rc, 3);
    assert.equal((JSON.parse(g3.stdout) as { reason: string }).reason, "retry_limit_reached");

    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "LANDED"]).rc, 2);
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "GATED"]).rc, 2);
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "RUNNING"]).rc, 2);

    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "RUNNING", "--reason", "human fixed root cause"]).rc, 0);
    const g4 = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g4.rc, 0);
    assert.equal((JSON.parse(g4.stdout) as { status: string }).status, "GATED");
    assert.equal(runWf(env.repo, env.stateDir, ["state", "r3", "LANDED"]).rc, 0);
  } finally {
    env.cleanup();
  }
});

test("E1-4: owner_pid enforces concurrency, avoids idle false positives, and recovers crashed runs", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r4", "--json"]).rc, 0);
    const stClean = runWf(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(stClean.rc, 0);
    assert.equal((JSON.parse(stClean.stdout) as { stale_owner_detected: boolean }).stale_owner_detected, false);

    const dbLive = new DatabaseSync(join(env.stateDir, "wf.sqlite"));
    dbLive.prepare("UPDATE runs SET owner_pid = ? WHERE run_id = 'r4'").run(process.pid);
    dbLive.close();
    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r4", "--json"]).rc, 2);

    const db = new DatabaseSync(join(env.stateDir, "wf.sqlite"));
    db.prepare("UPDATE runs SET owner_pid = 99999999 WHERE run_id = 'r4'").run();
    db.close();

    const st = runWf(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(st.rc, 0);
    assert.equal((JSON.parse(st.stdout) as { stale_owner_detected: boolean }).stale_owner_detected, true);

    const g = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r4", "--json"]);
    assert.equal(g.rc, 0);
    assert.equal((JSON.parse(g.stdout) as { status: string }).status, "GATED");

    const stAfter = runWf(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal((JSON.parse(stAfter.stdout) as { stale_owner_detected: boolean }).stale_owner_detected, false);

    const db2 = new DatabaseSync(join(env.stateDir, "wf.sqlite"));
    const ev = db2
      .prepare("SELECT event_type FROM events WHERE run_id = 'r4' AND event_type = 'RECOVERED_STALE_OWNER'")
      .get();
    db2.close();
    assert.ok(ev, "RECOVERED_STALE_OWNER event must be recorded");
  } finally {
    env.cleanup();
  }
});

test("E1-5: path_addons are additive, protected acceptance tests cannot be bypassed with --base, and report aggregates", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r5", "--json"]).rc, 0);

    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 10;\n", "utf8");
    const g1 = JSON.parse(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]).stdout) as {
      results: Array<{ gate: string }>;
    };
    assert.deepEqual(
      g1.results.map((r) => r.gate),
      ["unit"],
    );

    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    const g2Res = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]);
    assert.equal(g2Res.rc, 0);
    const g2 = JSON.parse(g2Res.stdout) as { results: Array<{ gate: string }> };
    assert.deepEqual(
      g2.results.map((r) => r.gate),
      ["unit", "ui-verify"],
    );

    writeFileSync(join(env.repo, "src", "helper.test.js"), "// helper unit test\n", "utf8");
    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]).rc, 0);

    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// modified\n", "utf8");
    const gBlocked = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]);
    assert.equal(gBlocked.rc, 4);
    assert.equal((JSON.parse(gBlocked.stdout) as { status: string }).status, "WAITING_HUMAN");

    assert.equal(
      spawnSync("git", ["-C", env.repo, "add", "tests/acceptance/main.test.js"], { encoding: "utf8" }).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", env.repo, "commit", "-m", "touch acceptance"], { encoding: "utf8" }).status,
      0,
    );
    assert.equal(runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--base", "HEAD", "--json"]).rc, 2);
    assert.equal(runWf(env.repo, env.stateDir, ["check", "--run-id", "r5", "--base", "HEAD", "--json"]).rc, 2);

    const chkUnapproved = runWf(env.repo, env.stateDir, ["check", "--run-id", "r5", "--json"]);
    assert.equal(chkUnapproved.rc, 1);
    assert.deepEqual(
      (JSON.parse(chkUnapproved.stdout) as { unapproved_acceptance_tests: string[] }).unapproved_acceptance_tests,
      ["tests/acceptance/main.test.js"],
    );

    const gOk = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--approve-acceptance-change", "--json"]);
    assert.equal(gOk.rc, 0);
    assert.equal((JSON.parse(gOk.stdout) as { status: string }).status, "GATED");
    assert.equal(runWf(env.repo, env.stateDir, ["check", "--run-id", "r5", "--json"]).rc, 0);

    const rep = runWf(env.repo, env.stateDir, ["report", "--json"]);
    assert.equal(rep.rc, 0);
    assert.ok((JSON.parse(rep.stdout) as { gate_stats: unknown[] }).gate_stats.length >= 2);
  } finally {
    env.cleanup();
  }
});

test("E1-6: same-second same-size edit across a second boundary does not trigger false worktree mutation", () => {
  const env = makeTempRepo();
  try {
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    assert.equal(runWf(env.repo, env.stateDir, ["init", "--run-id", "r6", "--json"]).rc, 0);

    const sleepCmd = `sleep=${process.execPath} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100)"`;
    const g = runWf(env.repo, env.stateDir, ["gate", "--run-id", "r6", "--cmd", sleepCmd, "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    const parsed = JSON.parse(g.stdout) as { status: string; results: Array<{ outcome: string }> };
    assert.equal(parsed.status, "GATED");
    assert.equal(
      parsed.results.every((r) => r.outcome === "PASS"),
      true,
    );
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
