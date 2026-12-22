import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function makeTempRepo(): {
  root: string;
  repo: string;
  stateDir: string;
  git: (args: string[]) => string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), "jigu-v4-"));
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
  writeFileSync(join(repo, "tests", "acceptance", "main.test.js"), "export const ok = true;\n", "utf8");
  writeFileSync(join(repo, "ui", "view.js"), "export const ui = 1;\n", "utf8");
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
        audit_paths: ["tests/acceptance/**", "contracts/**"],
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
    git,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  };
}

test("gate reports comment changes without copying their text or changing the verdict", () => {
  const env = makeTempRepo();
  try {
    const app = join(env.repo, "src", "app.js");
    writeFileSync(app, "// Keep this reason private.\nexport const x = 1;\n");
    env.git(["commit", "-am", "seed rationale"]);
    writeFileSync(app, "export const x = 1;\n");
    writeFileSync(join(env.repo, "src", "new.kt"), "/**\n * shortcut: temporary limit\n */\n");
    writeFileSync(join(env.repo, "run.sh"), "#!/bin/sh\n# shellcheck disable=SC2016\n# A reason\n");
    writeFileSync(join(env.repo, "guide.md.tmpl"), "# Heading\n");

    const result = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(result.rc, 0, result.stderr || result.stdout);
    assert.doesNotMatch(result.stdout, /private|temporary limit/);
    assert.deepEqual(JSON.parse(result.stdout).comment_diff, [
      { path: "run.sh", additions: 1, deletions: 0 },
      { path: "src/app.js", additions: 0, deletions: 1 },
      { path: "src/new.kt", additions: 2, deletions: 0 },
    ]);
    const plain = runJigu(env.repo, env.stateDir, ["gate"]);
    assert.equal(plain.rc, 0, plain.stderr || plain.stdout);
    assert.match(plain.stdout, /src\/app\.js \(\+0\/-1\)/);
  } finally {
    env.cleanup();
  }
});

test("slice counts each landing once across worktrees and signals every tenth per clone", () => {
  const env = makeTempRepo();
  try {
    const head = env.git(["rev-parse", "HEAD"]);
    const linked = join(env.root, "linked");
    env.git(["worktree", "add", "--detach", linked, head]);
    const other = join(env.root, "other");
    env.git(["clone", "--local", ".", other]);
    const slice = (cwd: string, ...args: string[]) => {
      const result = runJigu(cwd, env.stateDir, ["slice", ...args, "--json"]);
      assert.equal(result.rc, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    env.git(["tag", "-a", "release", "-m", "release"]);
    const tag = env.git(["rev-parse", "refs/tags/release"]);
    for (const args of [
      [],
      ["--pr", "0"],
      ["--commit", "bad"],
      ["--commit", tag],
      ["--commit", head, "--pr", "1"],
      ["--pr", "1", "--pr", "2"],
      ["--commit", head, "--commit", head],
    ]) {
      assert.notEqual(runJigu(env.repo, env.stateDir, ["slice", ...args]).rc, 0);
    }
    assert.equal(slice(env.repo, "--commit", head).count, 1);
    assert.equal(slice(linked, "--commit", head.slice(0, 10)).recorded, false);
    for (let n = 2; n <= 20; n++) {
      const result = slice(linked, "--pr", String(n));
      assert.equal(result.count, n);
      assert.equal(result.inventory_due, n === 10 || n === 20);
    }
    const replay = slice(env.repo, "--pr", "20");
    assert.equal(replay.count, 20);
    assert.equal(replay.recorded, false);
    assert.equal(replay.inventory_due, false);
    assert.equal(slice(other, "--pr", "20").count, 1);
    assert.equal(env.git(["status", "--porcelain"]), "");
  } finally {
    env.cleanup();
  }
});

test("E1-1: gate runs without init, separates added vs modified/deleted tests & audit_paths in oracle_diff, and never exits 4", () => {
  const env = makeTempRepo();
  try {
    // Modify existing acceptance test + delete a committed test + add a new E2E test + add non-test audit_path + touch ui/
    mkdirSync(join(env.repo, "contracts"), { recursive: true });
    writeFileSync(join(env.repo, "tests", "acceptance", "obsolete.test.js"), "export const old = 1;\n", "utf8");
    writeFileSync(join(env.repo, "contracts", "api.json"), '{"v":1}\n', "utf8");
    env.git(["add", "-A"]);
    env.git(["commit", "-qm", "seed contract and test"]);

    writeFileSync(
      join(env.repo, "tests", "acceptance", "main.test.js"),
      "export const ok = true;\nexport const extra = 2;\n",
      "utf8",
    );
    rmSync(join(env.repo, "tests", "acceptance", "obsolete.test.js"));
    writeFileSync(join(env.repo, "contracts", "api.json"), '{"v":2}\n', "utf8");
    mkdirSync(join(env.repo, "e2e"), { recursive: true });
    writeFileSync(join(env.repo, "e2e", "new.spec.ts"), "export const added = 1;\nexport const b = 2;\n", "utf8");
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");

    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stderr || g.stdout);
    const out = JSON.parse(g.stdout) as {
      ok: boolean;
      verified: boolean;
      dirty_worktree: boolean;
      results: Array<{ gate: string; outcome: string }>;
      oracle_diff: {
        added: Array<{ path: string; additions: number; deletions: number }>;
        modified: Array<{ path: string; additions: number; deletions: number }>;
        deleted: Array<{ path: string; additions: number; deletions: number }>;
      };
      next: string;
    };
    assert.equal(out.ok, true);
    assert.equal(out.verified, true);
    assert.equal(out.dirty_worktree, true);
    assert.equal(out.next, "git commit && git push");
    assert.deepEqual(
      out.results.map((r) => r.gate),
      ["integrity", "unit", "ui-verify"],
    );
    assert.deepEqual(out.oracle_diff.added, [{ path: "e2e/new.spec.ts", additions: 2, deletions: 0 }]);
    assert.deepEqual(out.oracle_diff.modified, [
      { path: "contracts/api.json", additions: 1, deletions: 1 },
      { path: "tests/acceptance/main.test.js", additions: 1, deletions: 0 },
    ]);
    assert.deepEqual(out.oracle_diff.deleted, [
      { path: "tests/acceptance/obsolete.test.js", additions: 0, deletions: 1 },
    ]);

    const st = runJigu(env.repo, env.stateDir, ["status", "--json"]);
    assert.equal(st.rc, 0, st.stderr);
    const stJson = JSON.parse(st.stdout) as { verified: boolean; dirty_worktree: boolean; next: string };
    assert.equal(stJson.verified, true);
    assert.equal(stJson.dirty_worktree, true);
    assert.equal(stJson.next, "git commit && git push");

    // Mutating any file invalidates status until gate re-runs
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 99;\n", "utf8");
    const stDirty = runJigu(env.repo, env.stateDir, ["status", "--json"]);
    assert.equal((JSON.parse(stDirty.stdout) as { verified: boolean }).verified, false);
  } finally {
    env.cleanup();
  }
});

test("E1-2: builtin integrity gate fails with exit 1 on config weakening, .only, waitForTimeout, and net suppression growth", () => {
  const env = makeTempRepo();
  try {
    // 1. Weakening .jigu/gates.json
    writeFileSync(join(env.repo, ".jigu", "gates.json"), JSON.stringify({ default_gates: [] }), "utf8");
    const weak = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(weak.rc, 1, weak.stdout);
    const weakJson = JSON.parse(weak.stdout) as { integrity_findings: string[] };
    assert.ok(weakJson.integrity_findings.some((f) => f.includes("default_gate_removed:unit")));

    // Restore config
    env.git(["checkout", "--", ".jigu/gates.json"]);

    // 2. Adding .only, waitForTimeout, and @ts-ignore
    writeFileSync(
      join(env.repo, "tests", "acceptance", "main.test.js"),
      "test.only('cheat', async () => { await page.waitForTimeout(100); });\n",
      "utf8",
    );
    writeFileSync(join(env.repo, "src", "app.js"), "// @ts-ignore\nexport const x = 2;\n", "utf8");
    const cheat = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(cheat.rc, 1, cheat.stdout);
    const cheatJson = JSON.parse(cheat.stdout) as {
      integrity_findings: string[];
      results: Array<{ gate: string; outcome: string }>;
    };
    assert.equal(cheatJson.results[0]?.gate, "integrity");
    assert.equal(cheatJson.results[0]?.outcome, "TEST_FAILED");
    assert.ok(cheatJson.integrity_findings.some((f) => f.includes("focused test")));
    assert.ok(cheatJson.integrity_findings.some((f) => f.includes("fixed sleep")));
    assert.ok(cheatJson.integrity_findings.some((f) => f.includes("suppressions grew")));
  } finally {
    env.cleanup();
  }
});

test("E1-3: worktree mutation during gate fails verification and records WORKTREE_MUTATED_DURING_GATE", () => {
  const env = makeTempRepo();
  try {
    const polluted = runJigu(env.repo, env.stateDir, [
      "gate",
      "--cmd",
      `pollute="${process.execPath}" -e "require('node:fs').writeFileSync('dirty.tmp','x')"`,
      "--json",
    ]);
    assert.equal(polluted.rc, 1);
    const pJson = JSON.parse(polluted.stdout) as {
      verified: boolean;
      results: Array<{ gate: string; outcome: string; input_fingerprint: string }>;
    };
    assert.equal(pJson.verified, false);
    const polRow = pJson.results.find((r) => r.gate === "pollute");
    assert.equal(polRow?.outcome, "TEST_FAILED");
    assert.ok(polRow?.input_fingerprint.includes(">"));

    const st = runJigu(env.repo, env.stateDir, ["status", "--json"]);
    assert.equal((JSON.parse(st.stdout) as { verified: boolean }).verified, false);
  } finally {
    env.cleanup();
  }
});

test("E1-4: ENV_BLOCKED exits 2 without polluting thrash count, and 4 consecutive TEST_FAILED emits THRASH_WARNING without locking DB", () => {
  const env = makeTempRepo();
  try {
    const failCmd = `fl="${process.execPath}" -e "process.exit(1)"`;
    const envCmd = `fl="${process.execPath}" -e "console.error('ECONNREFUSED'); process.exit(1)"`;

    // 3 failures -> no thrash yet
    for (let i = 0; i < 3; i++) {
      const r = runJigu(env.repo, env.stateDir, ["gate", "--cmd", failCmd, "--json"]);
      assert.equal(r.rc, 1);
      assert.equal((JSON.parse(r.stdout) as { thrash_warning: boolean }).thrash_warning, false);
    }

    // 18 ENV_BLOCKED runs in between (exceeding previous window of 20) still preserve failure streak
    for (let i = 0; i < 2; i++) {
      const envBlocked = runJigu(env.repo, env.stateDir, ["gate", "--cmd", envCmd, "--json"]);
      assert.equal(envBlocked.rc, 2);
      assert.equal((JSON.parse(envBlocked.stdout) as { thrash_warning: boolean }).thrash_warning, false);
    }
    const db = new DatabaseSync(join(env.stateDir, "jigu.sqlite"));
    const sample = db
      .prepare(
        "SELECT repo_root, git_common_dir, branch, cmd_json, input_fingerprint, tree_hash, head_sha FROM gate_results WHERE gate_name = 'fl' AND outcome = 'ENV_BLOCKED' LIMIT 1",
      )
      .get() as {
      repo_root: string;
      git_common_dir: string | null;
      branch: string;
      cmd_json: string;
      input_fingerprint: string;
      tree_hash: string;
      head_sha: string;
    };
    for (let i = 0; i < 16; i++) {
      db.prepare(
        `INSERT INTO gate_results(repo_root, git_common_dir, branch, gate_name, kind, cmd_json, exit_code, outcome, input_fingerprint, tree_hash, head_sha, artifact_path, duration_ms, created_at)
         VALUES (?, ?, ?, 'fl', 'cli', ?, 1, 'ENV_BLOCKED', ?, ?, ?, NULL, 1, ?)`,
      ).run(
        sample.repo_root,
        sample.git_common_dir,
        sample.branch,
        sample.cmd_json,
        sample.input_fingerprint,
        sample.tree_hash,
        sample.head_sha,
        new Date().toISOString(),
      );
    }
    db.close();

    // 4th TEST_FAILED triggers THRASH_WARNING (exit 1, DB NOT locked)
    const fourth = runJigu(env.repo, env.stateDir, ["gate", "--cmd", failCmd, "--json"]);
    assert.equal(fourth.rc, 1);
    const fJson = JSON.parse(fourth.stdout) as { thrash_warning: boolean; thrash_gates: string[] };
    assert.equal(fJson.thrash_warning, true);
    assert.deepEqual(fJson.thrash_gates, ["fl"]);

    // Subsequent passing run succeeds immediately (no manual reset required)
    const passCmd = `fl="${process.execPath}" -e "process.exit(0)"`;
    const recovered = runJigu(env.repo, env.stateDir, ["gate", "--cmd", passCmd, "--json"]);
    assert.equal(recovered.rc, 0, recovered.stdout);

    // Report records THRASH_WARNING and ENV_BLOCKED frictions
    const rep = runJigu(env.repo, env.stateDir, ["report", "--since", "7", "--json"]);
    assert.equal(rep.rc, 0);
    const repJson = JSON.parse(rep.stdout) as {
      verifications_count: number;
      frictions: Array<{ payload_json: string }>;
    };
    assert.ok(repJson.verifications_count >= 1);
    assert.ok(repJson.frictions.some((f) => f.payload_json.includes("THRASH_WARNING")));
    assert.ok(repJson.frictions.some((f) => f.payload_json.includes("ENV_BLOCKED")));
  } finally {
    env.cleanup();
  }
});

test("E1-5: FLAKY_WARNING triggers when the same fingerprint passes after a TEST_FAILED", () => {
  const env = makeTempRepo();
  try {
    const toggleFile = join(env.root, "toggle.txt");
    const cmd = `flaky="${process.execPath}" -e "const fs=require('node:fs'); if(fs.existsSync(process.argv[1])){process.exit(0)}else{fs.writeFileSync(process.argv[1],'1');process.exit(1)}" "${toggleFile}"`;
    const first = runJigu(env.repo, env.stateDir, ["gate", "--cmd", cmd, "--json"]);
    assert.equal(first.rc, 1);
    const second = runJigu(env.repo, env.stateDir, ["gate", "--cmd", cmd, "--json"]);
    assert.equal(second.rc, 0);
    const sJson = JSON.parse(second.stdout) as { results: Array<{ gate: string; outcome: string }> };
    assert.equal(sJson.results.find((r) => r.gate === "flaky")?.outcome, "FLAKY_WARNING");
  } finally {
    env.cleanup();
  }
});

test("E1-6: concurrent gate execution is rejected while dead owner_pid lock is recovered", async () => {
  const env = makeTempRepo();
  try {
    // 1. Stale PID lock recovery
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    const db = new DatabaseSync(join(env.stateDir, "jigu.sqlite"));
    db.prepare("INSERT OR REPLACE INTO gate_locks(lock_key, owner_pid, started_at) VALUES (?, ?, ?)").run(
      resolve(env.repo),
      999_999_999,
      new Date().toISOString(),
    );
    db.close();

    const recovered = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(recovered.rc, 0, recovered.stderr);

    // 2. Concurrent live lock rejection
    const marker = join(env.root, "started.txt");
    const slowScript = join(env.root, "slow.cjs");
    writeFileSync(
      slowScript,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setTimeout(() => process.exit(0), 2000);\n`,
      "utf8",
    );
    const slowCmd = `slow="${process.execPath}" "${slowScript}"`;
    const child = spawn(process.execPath, [JIGU_ENTRY, "gate", "--cmd", slowCmd, "--json"], {
      cwd: env.repo,
      env: { ...process.env, JIGU_STATE_DIR: env.stateDir, JIGU_CONFIG_DIR: join(env.stateDir, "..", "config") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const deadline = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(existsSync(marker), true, "slow gate did not start in time");

    const concurrent = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(concurrent.rc, 2);
    assert.match(concurrent.stderr, /already running/);

    const childExit = await new Promise<number | null>((res) => child.on("close", res));
    assert.equal(childExit, 0);
  } finally {
    env.cleanup();
  }
});

test("E1-7: legacy v3 sqlite DB upgrades cleanly to v4 schema while keeping guard_events", () => {
  const env = makeTempRepo();
  try {
    const dbPath = join(env.stateDir, "jigu.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL);
      INSERT INTO runs VALUES ('old-run', 'WAITING_HUMAN');
      CREATE TABLE guard_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_root TEXT NOT NULL, git_common_dir TEXT, branch TEXT,
        action TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT,
        target_ref TEXT, target_sha TEXT, run_id TEXT, created_at TEXT NOT NULL
      );
      INSERT INTO guard_events(repo_root, action, decision, created_at) VALUES ('/x', 'push', 'ALLOW', '2026-12-01T00:00:00.000Z');
    `);
    db.close();

    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stderr);

    const dbAfter = new DatabaseSync(dbPath);
    const guardCnt = (dbAfter.prepare("SELECT COUNT(*) AS cnt FROM guard_events").get() as { cnt: number }).cnt;
    assert.equal(guardCnt, 1);
    const ver = (dbAfter.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    assert.equal(ver, 4);
    dbAfter.close();
  } finally {
    env.cleanup();
  }
});

test("E1-8: removed v3 subcommands exit 2 cleanly and artifacts live outside worktree", () => {
  const env = makeTempRepo();
  try {
    for (const removed of ["init", "state", "check", "friction"]) {
      const r = runJigu(env.repo, env.stateDir, [removed]);
      assert.equal(r.rc, 2);
    }
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 3;\n", "utf8");
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0);
    const parsed = JSON.parse(g.stdout) as { results: Array<{ gate: string; artifact_path: string }> };
    const uiGate = parsed.results.find((r) => r.gate === "ui-verify");
    assert.ok(uiGate);
    assert.ok(uiGate.artifact_path.startsWith(env.stateDir));
    assert.equal(readFileSync(join(resolve(uiGate.artifact_path, ".."), "ui-proof.txt"), "utf8"), "ok");
  } finally {
    env.cleanup();
  }
});

test("E1-9: parallel detached-HEAD worktrees do not collide on gate_locks, and same-second same-size edit updates tree hash", async () => {
  const env = makeTempRepo();
  const wt = join(env.root, "wt-detached");
  try {
    env.git(["worktree", "add", "--detach", wt, "HEAD"]);
    const marker = join(env.root, "wt-started.txt");
    const slowScript = join(env.root, "wt-slow.cjs");
    writeFileSync(
      slowScript,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setTimeout(() => process.exit(0), 1500);\n`,
      "utf8",
    );
    const child = spawn(
      process.execPath,
      [JIGU_ENTRY, "gate", "--cmd", `slow="${process.execPath}" "${slowScript}"`, "--json"],
      {
        cwd: wt,
        env: { ...process.env, JIGU_STATE_DIR: env.stateDir, JIGU_CONFIG_DIR: join(env.stateDir, "..", "config") },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const deadline = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(existsSync(marker), true, "detached worktree slow gate did not start");

    // Main worktree (even detached too) runs concurrently without lock collision
    const other = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(other.rc, 0, other.stderr);
    const childExit = await new Promise<number | null>((res) => child.on("close", res));
    assert.equal(childExit, 0);

    // Same-second same-size edit after commit invalidates verified status (racy-git protection)
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 5;\n", "utf8");
    env.git(["commit", "-qam", "set x=5"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 6;\n", "utf8");
    const stAfter = runJigu(env.repo, env.stateDir, ["status", "--json"]);
    assert.equal((JSON.parse(stAfter.stdout) as { verified: boolean }).verified, false);
  } finally {
    env.cleanup();
  }
});

test("E1-10: deleting all gates triggers THRASH_WARNING after 4 failures even on early return", () => {
  const env = makeTempRepo();
  try {
    writeFileSync(join(env.repo, ".jigu", "gates.json"), JSON.stringify({ default_gates: [] }), "utf8");
    for (let i = 0; i < 3; i++) {
      const r = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
      assert.equal(r.rc, 1);
      assert.equal((JSON.parse(r.stdout) as { thrash_warning: boolean }).thrash_warning, false);
    }
    const fourth = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(fourth.rc, 1);
    const fJson = JSON.parse(fourth.stdout) as { thrash_warning: boolean; thrash_gates: string[] };
    assert.equal(fJson.thrash_warning, true);
    assert.deepEqual(fJson.thrash_gates, ["integrity"]);
  } finally {
    env.cleanup();
  }
});
