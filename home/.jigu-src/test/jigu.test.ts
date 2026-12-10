import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const JIGU_ENTRY = process.env.JIGU_TEST_ENTRY
  ? resolve(process.env.JIGU_TEST_ENTRY)
  : resolve(import.meta.dirname, "../src/cli.ts");

function runJigu(
  cwd: string,
  stateDir: string,
  args: string[],
  extraEnv?: Record<string, string>,
): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [JIGU_ENTRY, ...args], {
    cwd,
    env: { ...process.env, JIGU_STATE_DIR: stateDir, JIGU_CONFIG_DIR: join(stateDir, "..", "config"), ...extraEnv },
    encoding: "utf8",
  });
  return { rc: res.status ?? -1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

function makeTempRepo(): { root: string; repo: string; stateDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "jigu-e1-"));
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
  mkdirSync(join(repo, ".jigu"), { recursive: true });

  writeFileSync(join(repo, "src", "app.js"), "export const x = 1;\n", "utf8");
  writeFileSync(join(repo, "tests", "acceptance", "main.test.js"), "// accepted\n", "utf8");
  writeFileSync(join(repo, "ui", "view.js"), "export const ui = 1;\n", "utf8");
  writeFileSync(join(repo, "spec.md"), "# Spec v1\nMust return 1.\n", "utf8");
  writeFileSync(
    join(repo, ".jigu", "gates.json"),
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
    const init = runJigu(env.repo, env.stateDir, ["init", "--run-id", "r1", "--spec", "spec.md", "--json"]);
    assert.equal(init.rc, 0, init.stderr);

    const g1 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r1", "--json"]);
    assert.equal(g1.rc, 0, g1.stderr);
    const chk1 = runJigu(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chk1.rc, 0);
    assert.equal((JSON.parse(chk1.stdout) as { ok: boolean }).ok, true);

    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    const chk2 = runJigu(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chk2.rc, 1);
    assert.equal((JSON.parse(chk2.stdout) as { gates: Array<{ state: string }> }).gates[0]?.state, "STALE");

    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r1", "--json"]).rc, 0);
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]).rc, 0);

    writeFileSync(join(env.repo, "spec.md"), "# Spec v2\nMust return 2.\n", "utf8");
    const chkSpec = runJigu(env.repo, env.stateDir, ["check", "--run-id", "r1", "--json"]);
    assert.equal(chkSpec.rc, 1);
    assert.equal((JSON.parse(chkSpec.stdout) as { gates: Array<{ state: string }> }).gates[0]?.state, "STALE");

    const polluted = runJigu(env.repo, env.stateDir, [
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
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r2", "--max-retries", "2", "--json"]).rc, 0);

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

    const rEnv = runJigu(env.repo, env.stateDir, [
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
    const rRec = runJigu(env.repo, env.stateDir, [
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
    const rFail = runJigu(env.repo, env.stateDir, [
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
    const rFlaky = runJigu(env.repo, env.stateDir, [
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

    const rTimeout = runJigu(
      env.repo,
      env.stateDir,
      ["gate", "--run-id", "r2", "--cmd", `hang="${process.execPath}" -e "setTimeout(()=>{}, 1500)"`, "--json"],
      { JIGU_GATE_TIMEOUT_MS: "200" },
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
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r3", "--max-retries", "2", "--json"]).rc, 0);
    const flagFile = join(env.root, "r3-flag.txt");
    writeFileSync(flagFile, "fail", "utf8");
    const script = join(env.root, "r3-gate.js");
    writeFileSync(
      script,
      `const fs = require("node:fs");
if (fs.readFileSync(${JSON.stringify(flagFile)}, "utf8").trim() === "fail") { console.error("AssertionError"); process.exit(1); }
process.exit(0);
`,
      "utf8",
    );
    const toggleCmd = `bad="${process.execPath}" "${script}"`;

    const g1 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--cmd", toggleCmd, "--json"]);
    assert.equal(g1.rc, 1);
    assert.equal((JSON.parse(g1.stdout) as { status: string }).status, "RUNNING");

    // Retrying without --cmd still runs the saved --cmd gate rather than dropping it
    const g2 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g2.rc, 3);
    assert.equal((JSON.parse(g2.stdout) as { status: string }).status, "WAITING_HUMAN");

    const g3 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g3.rc, 3);
    assert.equal((JSON.parse(g3.stdout) as { reason: string }).reason, "retry_limit_reached");

    assert.equal(runJigu(env.repo, env.stateDir, ["state", "r3", "LANDED"]).rc, 2);
    assert.equal(runJigu(env.repo, env.stateDir, ["state", "r3", "GATED"]).rc, 2);
    assert.equal(runJigu(env.repo, env.stateDir, ["state", "r3", "RUNNING"]).rc, 2);

    assert.equal(
      runJigu(env.repo, env.stateDir, ["state", "r3", "RUNNING", "--reason", "human fixed root cause"]).rc,
      0,
    );
    writeFileSync(flagFile, "ok", "utf8");
    const g4 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r3", "--json"]);
    assert.equal(g4.rc, 0);
    assert.equal((JSON.parse(g4.stdout) as { status: string }).status, "GATED");
    assert.equal(runJigu(env.repo, env.stateDir, ["state", "r3", "LANDED"]).rc, 0);
  } finally {
    env.cleanup();
  }
});

test("E1-4: owner_pid enforces concurrency, avoids idle false positives, and recovers crashed runs", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r4", "--json"]).rc, 0);
    const stClean = runJigu(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(stClean.rc, 0);
    assert.equal((JSON.parse(stClean.stdout) as { stale_owner_detected: boolean }).stale_owner_detected, false);

    const dbLive = new DatabaseSync(join(env.stateDir, "jigu.sqlite"));
    dbLive.prepare("UPDATE runs SET owner_pid = ? WHERE run_id = 'r4'").run(process.pid);
    dbLive.close();
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r4", "--json"]).rc, 2);

    const db = new DatabaseSync(join(env.stateDir, "jigu.sqlite"));
    db.prepare("UPDATE runs SET owner_pid = 99999999 WHERE run_id = 'r4'").run();
    db.close();

    const st = runJigu(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal(st.rc, 0);
    assert.equal((JSON.parse(st.stdout) as { stale_owner_detected: boolean }).stale_owner_detected, true);

    const g = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r4", "--json"]);
    assert.equal(g.rc, 0);
    assert.equal((JSON.parse(g.stdout) as { status: string }).status, "GATED");

    const stAfter = runJigu(env.repo, env.stateDir, ["status", "--run-id", "r4", "--json"]);
    assert.equal((JSON.parse(stAfter.stdout) as { stale_owner_detected: boolean }).stale_owner_detected, false);

    const db2 = new DatabaseSync(join(env.stateDir, "jigu.sqlite"));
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
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r5", "--json"]).rc, 0);

    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 10;\n", "utf8");
    const g1 = JSON.parse(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]).stdout) as {
      results: Array<{ gate: string }>;
    };
    assert.deepEqual(
      g1.results.map((r) => r.gate),
      ["unit"],
    );

    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    const g2Res = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]);
    assert.equal(g2Res.rc, 0);
    const g2 = JSON.parse(g2Res.stdout) as { results: Array<{ gate: string }> };
    assert.deepEqual(
      g2.results.map((r) => r.gate),
      ["unit", "ui-verify"],
    );

    writeFileSync(join(env.repo, "src", "helper.test.js"), "// helper unit test\n", "utf8");
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]).rc, 0);

    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// modified\n", "utf8");
    const gBlocked = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--json"]);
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
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--base", "HEAD", "--json"]).rc, 2);
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r5", "--base", "HEAD", "--json"]).rc, 2);

    const chkUnapproved = runJigu(env.repo, env.stateDir, ["check", "--run-id", "r5", "--json"]);
    assert.equal(chkUnapproved.rc, 1);
    assert.deepEqual(
      (JSON.parse(chkUnapproved.stdout) as { unapproved_acceptance_tests: string[] }).unapproved_acceptance_tests,
      ["tests/acceptance/main.test.js"],
    );

    const gOk = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r5", "--approve-acceptance-change", "--json"]);
    assert.equal(gOk.rc, 0);
    assert.equal((JSON.parse(gOk.stdout) as { status: string }).status, "GATED");
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r5", "--json"]).rc, 0);

    const rep = runJigu(env.repo, env.stateDir, ["report", "--json"]);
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
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r6", "--json"]).rc, 0);

    const sleepCmd = `sleep=${process.execPath} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100)"`;
    const g = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r6", "--cmd", sleepCmd, "--json"]);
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

test("E1-7: jigu gate --json auto-initializes cleanly with a single valid JSON payload", () => {
  const env = makeTempRepo();
  try {
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stderr);
    const parsed = JSON.parse(g.stdout) as { auto_initialized: boolean; status: string; run_id: string };
    assert.equal(parsed.auto_initialized, true);
    assert.equal(parsed.status, "GATED");
    assert.ok(parsed.run_id.length > 0);
  } finally {
    env.cleanup();
  }
});

function gitIn(repo: string, args: string[]): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function readGatesConfig(repo: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(repo, ".jigu", "gates.json"), "utf8")) as Record<string, unknown>;
}

function writeGatesConfig(repo: string, cfg: Record<string, unknown>): void {
  writeFileSync(join(repo, ".jigu", "gates.json"), JSON.stringify(cfg, null, 2), "utf8");
}

function runStatus(stateDir: string, runId: string): string | undefined {
  const db = new DatabaseSync(join(stateDir, "jigu.sqlite"));
  try {
    return (db.prepare("SELECT status FROM runs WHERE run_id = ?").get(runId) as { status: string } | undefined)
      ?.status;
  } finally {
    db.close();
  }
}

function eventCount(stateDir: string, eventType: string): number {
  const db = new DatabaseSync(join(stateDir, "jigu.sqlite"));
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = ?").get(eventType) as { n: number }).n;
  } finally {
    db.close();
  }
}

function runCount(stateDir: string): number {
  const db = new DatabaseSync(join(stateDir, "jigu.sqlite"));
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

test("E1-8: weakening .jigu/gates.json stops at exit 4 until a human approves this exact config", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r8", "--json"]).rc, 0);
    const original = readGatesConfig(env.repo);

    writeGatesConfig(env.repo, { ...original, protected_acceptance_tests: [] });
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// weakened\n", "utf8");
    const g1 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--json"]);
    assert.equal(g1.rc, 4, g1.stdout || g1.stderr);
    const j1 = JSON.parse(g1.stdout) as { reason: string; files: string[]; weakenings: string[] };
    assert.equal(j1.reason, "gates_config_weakened");
    assert.deepEqual(j1.files, ["tests/acceptance/main.test.js"]);
    assert.deepEqual(j1.weakenings, ["protected_pattern_removed:tests/acceptance/**"]);
    const c1 = runJigu(env.repo, env.stateDir, ["check", "--run-id", "r8", "--json"]);
    assert.equal(c1.rc, 1);
    assert.deepEqual(
      (JSON.parse(c1.stdout) as { unapproved_gate_config_weakenings: string[] }).unapproved_gate_config_weakenings,
      ["protected_pattern_removed:tests/acceptance/**"],
    );

    gitIn(env.repo, ["checkout", "--", "tests/acceptance/main.test.js"]);
    const weakUnit = {
      ...original,
      default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(0)", "weak"] }],
    };
    writeGatesConfig(env.repo, weakUnit);
    const g2 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--json"]);
    assert.equal(g2.rc, 4);
    assert.deepEqual((JSON.parse(g2.stdout) as { weakenings: string[] }).weakenings, ["default_gate_cmd_changed:unit"]);

    const g3 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--approve-acceptance-change", "--json"]);
    assert.equal(g3.rc, 0, g3.stdout || g3.stderr);
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r8", "--json"]).rc, 0);

    const db = new DatabaseSync(join(env.stateDir, "jigu.sqlite"));
    const ev = db
      .prepare("SELECT id, payload_json FROM events WHERE run_id = 'r8' AND event_type = 'ACCEPTANCE_APPROVED'")
      .all() as Array<{ id: number; payload_json: string }>;
    // The approval is bound to the config it saw: same tree, other gates_config_hash is not approved.
    for (const e of ev) {
      const p = JSON.parse(e.payload_json) as Record<string, unknown>;
      db.prepare("UPDATE events SET payload_json = ? WHERE id = ?").run(
        JSON.stringify({ ...p, gates_config_hash: "0".repeat(64) }),
        e.id,
      );
    }
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r8", "--json"]).rc, 1);

    // An approval recorded before scopes existed covers protected tests only, not config weakening.
    for (const e of ev) {
      const p = JSON.parse(e.payload_json) as Record<string, unknown>;
      db.prepare("UPDATE events SET payload_json = ? WHERE id = ?").run(
        JSON.stringify({ base_sha: p.base_sha, tree: p.tree, files: p.files }),
        e.id,
      );
    }
    db.close();
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r8", "--json"]).rc, 1);

    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--approve-acceptance-change"]).rc, 0);
    writeGatesConfig(env.repo, {
      ...weakUnit,
      default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(0)", "weaker"] }],
    });
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r8", "--json"]).rc, 1);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--json"]).rc, 4);

    // Removing every gate is a weakening (exit 4) before it is a missing config (exit 2).
    writeGatesConfig(env.repo, { protected_acceptance_tests: ["tests/acceptance/**"] });
    const g4 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--json"]);
    assert.equal(g4.rc, 4);
    assert.deepEqual((JSON.parse(g4.stdout) as { weakenings: string[] }).weakenings, [
      "default_gate_removed:unit",
      "path_addon_removed:ui-verify",
    ]);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--approve-acceptance-change"]).rc, 2);

    rmSync(join(env.repo, ".jigu", "gates.json"));
    const g5 = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r8", "--cmd", "x=true", "--json"]);
    assert.equal(g5.rc, 4);
    assert.deepEqual((JSON.parse(g5.stdout) as { weakenings: string[] }).weakenings, ["gates_config_deleted"]);
  } finally {
    env.cleanup();
  }
});

test("E1-9: a duplicate gate name cannot shadow a failing gate in jigu check", () => {
  const env = makeTempRepo();
  try {
    writeGatesConfig(env.repo, {
      ...readGatesConfig(env.repo),
      default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(1)"] }],
    });
    gitIn(env.repo, ["commit", "-qam", "failing unit"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r9"]).rc, 0);
    const g = runJigu(env.repo, env.stateDir, [
      "gate",
      "--run-id",
      "r9",
      "--cmd",
      `unit="${process.execPath}" -e "process.exit(0)"`,
    ]);
    assert.equal(g.rc, 2);
    assert.match(g.stderr, /Duplicate gate name: unit/);
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r9"]).rc, 1);
  } finally {
    env.cleanup();
  }
});

test("E1-10: a second jigu init on a branch with an active run is refused at exit 4", () => {
  const env = makeTempRepo();
  try {
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r10"]).rc, 0);
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// rewritten\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "rewrite acceptance"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 4);

    const i1 = runJigu(env.repo, env.stateDir, ["init", "--json"]);
    assert.equal(i1.rc, 4);
    const j1 = JSON.parse(i1.stdout) as { ok: boolean; reason: string; previous_run_id: string };
    assert.equal(j1.ok, false);
    assert.equal(j1.reason, "active_run_exists");
    assert.equal(j1.previous_run_id, "r10");
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r10b", "--base", "HEAD"]).rc, 4);
    assert.equal(runCount(env.stateDir), 1);
    assert.equal(runStatus(env.stateDir, "r10"), "WAITING_HUMAN");
    assert.equal(eventCount(env.stateDir, "BASE_SHA_ADVANCE_BLOCKED"), 2, "the refusal is recorded");

    assert.equal(
      runJigu(env.repo, env.stateDir, ["init", "--run-id", "r10c", "--approve-acceptance-change"]).rc,
      0,
      "a human can replace the run",
    );
    assert.equal(runStatus(env.stateDir, "r10"), "ABORTED");
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r10"]).rc, 1);
  } finally {
    env.cleanup();
  }
});

test("E1-11: after ABORTED only the same base_sha restarts without approval", () => {
  const env = makeTempRepo();
  try {
    const base = gitIn(env.repo, ["rev-parse", "HEAD"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r11"]).rc, 0);
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// rewritten\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "rewrite acceptance"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["state", "r11", "ABORTED"]).rc, 0);

    const i1 = runJigu(env.repo, env.stateDir, ["init", "--json"]);
    assert.equal(i1.rc, 4);
    assert.equal((JSON.parse(i1.stdout) as { reason: string }).reason, "base_sha_changed_after_abort");
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 4);
    assert.equal(runCount(env.stateDir), 1);

    const i2 = runJigu(env.repo, env.stateDir, ["init", "--run-id", "r11b", "--base", base]);
    assert.equal(i2.rc, 0, i2.stderr);
    const g = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r11b", "--json"]);
    assert.equal(g.rc, 4, "the rewritten acceptance test is still caught against the old base");
  } finally {
    env.cleanup();
  }
});

test("E1-12: after LANDED a new run starts only from the verified tree or the remote default branch", () => {
  const env = makeTempRepo();
  try {
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "missing"]).rc, 2);
    const g1 = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g1.rc, 0, g1.stderr);
    const r1 = (JSON.parse(g1.stdout) as { run_id: string }).run_id;
    gitIn(env.repo, ["commit", "-qam", "slice 1"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["state", r1, "LANDED"]).rc, 0);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", r1]).rc, 2);

    const g2 = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g2.rc, 0, g2.stdout || g2.stderr);
    const r2 = (JSON.parse(g2.stdout) as { run_id: string; auto_initialized: boolean }).run_id;
    assert.notEqual(r2, r1);

    // Gated, then the protected test rewritten and committed before landing.
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// rewritten\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "rewrite acceptance after gating"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["state", r2, "LANDED"]).rc, 0);
    const g3 = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g3.rc, 4);
    assert.equal((JSON.parse(g3.stdout) as { reason: string }).reason, "base_not_verified_after_landing");
    assert.equal(runJigu(env.repo, env.stateDir, ["init"]).rc, 4);

    gitIn(env.repo, ["update-ref", "refs/remotes/origin/HEAD", "HEAD"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init"]).rc, 0, "the remote default branch is trusted");
  } finally {
    env.cleanup();
  }
});

test("E1-13: stacked branches and a hotfix beside a waiting WIP branch start without approval", () => {
  const env = makeTempRepo();
  try {
    gitIn(env.repo, ["checkout", "-qb", "feat/slice-1"]);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 3;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "slice 1"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--base", "main"]).rc, 0);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate"]).rc, 0);
    gitIn(env.repo, ["checkout", "-qb", "feat/slice-2"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--base", "feat/slice-1"]).rc, 0);

    gitIn(env.repo, ["checkout", "-qb", "feat/wip", "main"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init"]).rc, 0);
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// wip\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "wip"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate"]).rc, 4);

    gitIn(env.repo, ["checkout", "-q", "main"]);
    writeFileSync(join(env.repo, "src", "other.js"), "export const y = 1;\n", "utf8");
    gitIn(env.repo, ["add", "-A"]);
    gitIn(env.repo, ["commit", "-qm", "main moves"]);
    gitIn(env.repo, ["checkout", "-qb", "hotfix/x"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init"]).rc, 0);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate"]).rc, 0);
  } finally {
    env.cleanup();
  }
});

test("E1-14: introducing .jigu/gates.json for the first time gates normally and {base_sha} reaches the gate", () => {
  const env = makeTempRepo();
  try {
    gitIn(env.repo, ["rm", "-q", "-r", ".jigu"]);
    gitIn(env.repo, ["commit", "-qm", "no config"]);
    const base = gitIn(env.repo, ["rev-parse", "HEAD"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r14"]).rc, 0);
    mkdirSync(join(env.repo, ".jigu"), { recursive: true });
    writeGatesConfig(env.repo, {
      default_gates: [
        {
          name: "base",
          cmd: [
            process.execPath,
            "-e",
            "process.exit(process.argv[1] === process.argv[2] ? 0 : 1)",
            "{base_sha}",
            base,
          ],
        },
      ],
      protected_acceptance_tests: ["tests/acceptance/**"],
    });
    const g = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r14", "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    assert.equal(runJigu(env.repo, env.stateDir, ["check", "--run-id", "r14"]).rc, 0);
  } finally {
    env.cleanup();
  }
});

test("E1-15: --run-id from another repository and a run aborted while gating are refused", () => {
  const a = makeTempRepo();
  const b = makeTempRepo();
  try {
    assert.equal(runJigu(a.repo, a.stateDir, ["init", "--run-id", "ra"]).rc, 0);
    const foreignGate = runJigu(b.repo, a.stateDir, ["gate", "--run-id", "ra"]);
    assert.equal(foreignGate.rc, 2);
    assert.match(foreignGate.stderr, /belongs to/);
    const foreignCheck = runJigu(b.repo, a.stateDir, ["check", "--run-id", "ra"]);
    assert.equal(foreignCheck.rc, 2);
    assert.match(foreignCheck.stderr, /belongs to/);

    const abort = `abort="${process.execPath}" "${JIGU_ENTRY}" state ra ABORTED`;
    const g = runJigu(a.repo, a.stateDir, ["gate", "--run-id", "ra", "--cmd", abort]);
    assert.equal(g.rc, 2);
    assert.match(g.stderr, /changed while gating/);
    assert.equal(runStatus(a.stateDir, "ra"), "ABORTED");
    const chk = runJigu(a.repo, a.stateDir, ["check", "--run-id", "ra", "--cmd", abort, "--json"]);
    assert.equal(chk.rc, 1);
    const chkJson = JSON.parse(chk.stdout) as { ok: boolean; run_status: string; gates: Array<{ state: string }> };
    assert.deepEqual(
      chkJson.gates.map((r) => r.state),
      ["PASS", "PASS"],
      "every gate passed, so only the ABORTED status fails the check",
    );
    assert.equal(chkJson.run_status, "ABORTED");
    assert.equal(chkJson.ok, false);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("E1-16: an approval spent on advancing the base after LANDED does not also approve protected test changes", () => {
  const env = makeTempRepo();
  try {
    const g1 = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g1.rc, 0, g1.stderr);
    assert.equal(
      runJigu(env.repo, env.stateDir, ["state", (JSON.parse(g1.stdout) as { run_id: string }).run_id, "LANDED"]).rc,
      0,
    );
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// rewritten\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "rewrite acceptance"]);
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// rewritten again\n", "utf8");

    const g2 = runJigu(env.repo, env.stateDir, ["gate", "--approve-acceptance-change", "--json"]);
    assert.equal(g2.rc, 4, g2.stdout || g2.stderr);
    const j2 = JSON.parse(g2.stdout) as { auto_initialized?: boolean; files: string[]; weakenings: string[] };
    assert.deepEqual(j2.files, ["tests/acceptance/main.test.js"]);
    assert.deepEqual(j2.weakenings, []);
    assert.equal(eventCount(env.stateDir, "ACCEPTANCE_APPROVED"), 1, "only base_advance was approved");

    const g3 = runJigu(env.repo, env.stateDir, ["gate", "--approve-acceptance-change", "--json"]);
    assert.equal(g3.rc, 0, g3.stdout || g3.stderr);
  } finally {
    env.cleanup();
  }
});

test("E1-17: after LANDED a new run on the same base_sha starts without approval", () => {
  const env = makeTempRepo();
  try {
    const base = gitIn(env.repo, ["rev-parse", "HEAD"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "l1"]).rc, 0);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "l1"]).rc, 0);
    assert.equal(runJigu(env.repo, env.stateDir, ["state", "l1", "LANDED"]).rc, 0);
    writeFileSync(join(env.repo, "tests", "acceptance", "main.test.js"), "// rewritten\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "rewrite acceptance"]);

    const i2 = runJigu(env.repo, env.stateDir, ["init", "--run-id", "l2", "--base", base]);
    assert.equal(i2.rc, 0, i2.stderr);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--run-id", "l2"]).rc, 4, "the rewrite is still caught");
  } finally {
    env.cleanup();
  }
});

test("E1-18: concurrent jigu init on one branch creates exactly one run", async () => {
  const env = makeTempRepo();
  try {
    const one = () =>
      new Promise<number>((done) => {
        const child = spawn(process.execPath, [JIGU_ENTRY, "init"], {
          cwd: env.repo,
          env: { ...process.env, JIGU_STATE_DIR: env.stateDir },
          stdio: "ignore",
        });
        child.on("close", (code) => done(code ?? -1));
      });
    const codes = await Promise.all([one(), one(), one(), one()]);
    assert.deepEqual(
      codes.toSorted((x, y) => x - y),
      [0, 4, 4, 4],
    );
    assert.equal(runCount(env.stateDir), 1);
  } finally {
    env.cleanup();
  }
});

test("E1-19: a worktree change between gates fails the run instead of passing with no verified tree", () => {
  const env = makeTempRepo();
  try {
    // gate a leaves a helper that edits the tree once a's log exists, i.e. after a's tree check; b waits for it.
    writeFileSync(
      join(env.repo, "drift-a.cjs"),
      `const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", \`
const fs = require("node:fs");
const t = setInterval(() => {
  if (fs.readdirSync(process.argv[1]).some((f) => f.startsWith("gate-a-"))) {
    fs.writeFileSync("drift.txt", "x");
    clearInterval(t);
  }
}, 5);\`, process.argv[2]], { detached: true, stdio: "ignore" }).unref();
`,
      "utf8",
    );
    writeFileSync(
      join(env.repo, "drift-b.cjs"),
      `const fs = require("node:fs");
const end = Date.now() + 10000;
setInterval(() => {
  if (fs.existsSync("drift.txt")) process.exit(0);
  if (Date.now() > end) process.exit(1);
}, 5);
`,
      "utf8",
    );
    writeGatesConfig(env.repo, {
      ...readGatesConfig(env.repo),
      default_gates: [
        { name: "unit", cmd: [process.execPath, "-e", "process.exit(0)"] },
        { name: "a", cmd: [process.execPath, "drift-a.cjs", "{artifacts_dir}"] },
        { name: "b", cmd: [process.execPath, "drift-b.cjs"] },
      ],
    });
    gitIn(env.repo, ["add", "-A"]);
    gitIn(env.repo, ["commit", "-qm", "drift gates"]);

    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--run-id", "r19"]).rc, 0);
    const g = runJigu(env.repo, env.stateDir, ["gate", "--run-id", "r19", "--json"]);
    assert.equal(g.rc, 1, g.stdout || g.stderr);
    const j = JSON.parse(g.stdout) as { status: string; results: Array<{ gate: string; outcome: string }> };
    assert.equal(j.status, "RUNNING");
    assert.equal(j.results.find((r) => r.gate === "b")?.outcome, "TEST_FAILED");
  } finally {
    env.cleanup();
  }
});
