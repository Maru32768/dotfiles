import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  opts?: { input?: string; extraEnv?: Record<string, string> },
): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [JIGU_ENTRY, ...args], {
    cwd,
    input: opts?.input,
    env: {
      ...process.env,
      JIGU_STATE_DIR: stateDir,
      JIGU_CONFIG_DIR: join(stateDir, "..", "config"),
      ...opts?.extraEnv,
    },
    encoding: "utf8",
  });
  return { rc: res.status ?? -1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

function gitIn(repo: string, args: string[]): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepoWithRemote(withConfig = true): {
  root: string;
  bare: string;
  repo: string;
  stateDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), "jigu-guard-"));
  const bare = join(root, "origin.git");
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  gitIn(bare, ["init", "--bare", "-b", "main"]);
  gitIn(repo, ["init", "-b", "main"]);
  gitIn(repo, ["config", "user.name", "Test"]);
  gitIn(repo, ["config", "user.email", "test@local"]);
  gitIn(repo, ["config", "commit.gpgsign", "false"]);
  gitIn(repo, ["config", "tag.gpgsign", "false"]);
  // Isolate test repos from the host machine's global core.hooksPath.
  gitIn(repo, ["config", "core.hooksPath", ".git/hooks"]);
  gitIn(repo, ["remote", "add", "origin", bare]);

  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "ui"), { recursive: true });
  writeFileSync(join(repo, "src", "app.js"), "export const x = 1;\n", "utf8");
  writeFileSync(join(repo, "ui", "view.js"), "export const ui = 1;\n", "utf8");

  if (withConfig) {
    mkdirSync(join(repo, ".jigu"), { recursive: true });
    writeFileSync(
      join(repo, ".jigu", "gates.json"),
      JSON.stringify(
        {
          default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(0)"] }],
          path_addons: [{ name: "ui-check", patterns: ["ui/**"], cmd: [process.execPath, "-e", "process.exit(0)"] }],
          protected_acceptance_tests: [".jigu/gates.json"],
        },
        null,
        2,
      ),
      "utf8",
    );
  }
  gitIn(repo, ["add", "-A"]);
  gitIn(repo, ["commit", "-m", "initial"]);
  gitIn(repo, ["push", "-u", "origin", "main"]);
  gitIn(repo, ["remote", "set-head", "origin", "main"]);

  return {
    root,
    bare,
    repo,
    stateDir,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  };
}

test("G1: guard pre-push blocks unverified push to default branch, warns on feature branch, allows after gate, and rejects tree mismatch", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "unverified change"]);
    const newSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // 1. Push to default branch without gate -> BLOCK (exit 1)
    const blocked = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blocked.rc, 1, blocked.stdout || blocked.stderr);
    const bJson = JSON.parse(blocked.stdout) as { decision: string; next: string };
    assert.equal(bJson.decision, "BLOCK");
    assert.equal(bJson.next, "jigu gate");

    // 2. Push to working branch without gate -> WARN (exit 0)
    const warned = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/feat/x ${newSha} refs/heads/feat/x ${"0".repeat(40)}\n`,
    });
    assert.equal(warned.rc, 0, warned.stdout || warned.stderr);
    const wJson = JSON.parse(warned.stdout) as { results: Array<{ decision: string }> };
    assert.equal(wJson.results[0]?.decision, "WARN");

    // 3. pr-ready / pr-merge without gate -> BLOCK (exit 1)
    const prReady = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", "pr-ready", "--json"]);
    assert.equal(prReady.rc, 1);

    // 4. Run jigu gate -> now push to main passes (ALLOW)
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    const allowed = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(allowed.rc, 0, allowed.stdout || allowed.stderr);
    const aJson = JSON.parse(allowed.stdout) as { results: Array<{ decision: string }> };
    assert.equal(aJson.results[0]?.decision, "ALLOW");

    // 5. Modify and commit another file (tree mismatch) -> BLOCK again
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 3;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "post-gate edit"]);
    const newerSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    const mismatch = runJigu(env.repo, env.stateDir, ["check-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newerSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(mismatch.rc, 1);

    // 6. --no-verify is blocked even on a verified commit
    const noVerify = runJigu(env.repo, env.stateDir, [
      "guard",
      "pre-push",
      "--sha",
      newSha,
      "--ref",
      "refs/heads/main",
      "--no-verify",
      "--json",
    ]);
    assert.equal(noVerify.rc, 1);
    assert.equal((JSON.parse(noVerify.stdout) as { reason: string }).reason, "no_verify_disallowed");
  } finally {
    env.cleanup();
  }
});

test("G2: cross-worktree gate passes guard in parent worktree and auto-lands once origin/HEAD advances", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    const wtDir = join(env.root, "wt-child");
    gitIn(env.repo, ["worktree", "add", "-b", "feat/child", wtDir, "main"]);

    writeFileSync(join(wtDir, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    const g = runJigu(wtDir, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    const gJson = JSON.parse(g.stdout) as { run_id: string; results: Array<{ gate: string }> };
    assert.deepEqual(
      gJson.results.map((r) => r.gate),
      ["unit", "ui-check"],
    );

    gitIn(wtDir, ["commit", "-qam", "child ui update"]);
    gitIn(env.repo, ["merge", "--ff-only", "feat/child"]);
    const mergedSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // Parent worktree guard recognizes verified_tree from child worktree via git_common_dir
    const guardRes = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${mergedSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(guardRes.rc, 0, guardRes.stdout || guardRes.stderr);

    // Push to bare origin and verify auto-LANDED transition
    gitIn(env.repo, ["push", "origin", "main"]);
    gitIn(env.repo, ["fetch", "origin"]);
    const st = runJigu(wtDir, env.stateDir, ["status", "--run-id", gJson.run_id, "--json"]);
    assert.equal(st.rc, 0);
    assert.equal((JSON.parse(st.stdout) as { run: { status: string } }).run.status, "LANDED");
  } finally {
    env.cleanup();
  }
});

test("G3: commit before init with --base HEAD is caught by guard when path_addons were skipped", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 99;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "ui change before init"]);
    const newSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // Explicitly bypass default merge-base with --base HEAD so ui-check does not run
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--base", "HEAD"]).rc, 0);
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0);
    assert.deepEqual(
      (JSON.parse(g.stdout) as { results: Array<{ gate: string }> }).results.map((r) => r.gate),
      ["unit"],
    );

    const guardRes = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(guardRes.rc, 1);
    assert.match(
      (JSON.parse(guardRes.stdout) as { reason: string }).reason,
      /missing_path_addons_for_push_range:ui-check/,
    );
  } finally {
    env.cleanup();
  }
});

test("G4: manual skip allows PreToolUse peek + one git pre-push without being consumed by feature-branch warn", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 42;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "emergency hotfix"]);
    const newSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    assert.equal(runJigu(env.repo, env.stateDir, ["skip", "--reason", "human approved hotfix"]).rc, 0);

    // Feature branch push (non-enforced) must NOT consume the skip token
    const featWarn = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--ref", "feat/x", "--json"]);
    assert.equal(featWarn.rc, 0);
    assert.equal(
      (JSON.parse(featWarn.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision,
      "WARN",
    );

    // PreToolUse peek (--peek-skip) allows WITHOUT consuming
    const peek = runJigu(env.repo, env.stateDir, [
      "guard",
      "pre-push",
      "--action",
      "push",
      "--ref",
      "HEAD",
      "--peek-skip",
      "--json",
    ]);
    assert.equal(peek.rc, 0, peek.stdout || peek.stderr);
    assert.equal((JSON.parse(peek.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision, "SKIPPED");

    // Real git pre-push consumes the token once
    const first = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(first.rc, 0, first.stdout || first.stderr);
    assert.equal(
      (JSON.parse(first.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision,
      "SKIPPED",
    );

    // Consumed on second attempt
    const second = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(second.rc, 1);
  } finally {
    env.cleanup();
  }
});

test("G10: deleting .jigu/gates.json on default branch is blocked, HEAD refspec is enforced, and pr-create/draft follow policy", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // 1. --ref HEAD on default branch is enforced (BLOCK, not WARN)
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 7;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "unverified edit"]);
    const headRefRes = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--ref", "HEAD", "--json"]);
    assert.equal(headRefRes.rc, 1);
    assert.equal((JSON.parse(headRefRes.stdout) as { decision: string }).decision, "BLOCK");

    // 2. --no-verify suggests 'git push' (not 'jigu gate')
    const nv = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--no-verify", "--json"]);
    assert.equal(nv.rc, 1);
    assert.equal((JSON.parse(nv.stdout) as { next: string }).next, "git push");

    // 3. pr-create (non-draft) is enforced; pr-create-draft warns only
    assert.equal(runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", "pr-create", "--json"]).rc, 1);
    const draft = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", "pr-create-draft", "--json"]);
    assert.equal(draft.rc, 0);
    assert.equal((JSON.parse(draft.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision, "WARN");

    // 4. Deleting .jigu/gates.json in a commit is blocked as gates_config_deleted (not UNGATED_PUSH)
    gitIn(env.repo, ["rm", "-q", "-r", ".jigu"]);
    gitIn(env.repo, ["commit", "-qm", "delete gates config"]);
    const delSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    const delGuard = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${delSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(delGuard.rc, 1, delGuard.stdout || delGuard.stderr);
    assert.equal((JSON.parse(delGuard.stdout) as { reason: string }).reason, "gates_config_deleted");
  } finally {
    env.cleanup();
  }
});

test("G5: unconfigured repo logs UNGATED_PUSH without blocking and report computes gated_push_rate", () => {
  const env = makeRepoWithRemote(false);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 5;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "change without config"]);
    const newSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    const brief = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.equal(brief.rc, 0);
    assert.match(brief.stdout, /not configured/);

    const guardRes = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(guardRes.rc, 0);
    assert.equal(
      (JSON.parse(guardRes.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision,
      "UNGATED_PUSH",
    );

    const rep = runJigu(env.repo, env.stateDir, ["report", "--json"]);
    assert.equal(rep.rc, 0);
    const repJson = JSON.parse(rep.stdout) as {
      guard_stats: Array<{ decision: string; cnt: number }>;
      gated_push_rate: number | null;
    };
    assert.equal(repJson.guard_stats.find((g) => g.decision === "UNGATED_PUSH")?.cnt, 1);
    assert.equal(repJson.gated_push_rate, 0);
  } finally {
    env.cleanup();
  }
});

test("G6: --cmd passed to init or gate persists across gate retries and check without repeating --cmd", () => {
  const env = makeRepoWithRemote(false);
  try {
    const customCmd = `smoke="${process.execPath}" -e "process.exit(0)"`;
    assert.equal(runJigu(env.repo, env.stateDir, ["init", "--cmd", customCmd, "--json"]).rc, 0);

    // Gate without --cmd inherits saved --cmd from init
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    assert.deepEqual(
      (JSON.parse(g.stdout) as { results: Array<{ gate: string }> }).results.map((r) => r.gate),
      ["smoke"],
    );

    const chk = runJigu(env.repo, env.stateDir, ["check", "--json"]);
    assert.equal(chk.rc, 0, chk.stdout || chk.stderr);
    const cJson = JSON.parse(chk.stdout) as { ok: boolean; gates: Array<{ gate: string; state: string }> };
    assert.equal(cJson.ok, true);
    assert.deepEqual(cJson.gates, [{ gate: "smoke", state: "PASS" }]);
  } finally {
    env.cleanup();
  }
});

test("G11: status --brief reflects uncommitted/stale trees and legacy .wf/gates.json, and doctor reports structured checks", () => {
  const env = makeRepoWithRemote(true);
  try {
    // Uncommitted change gated -> next must be 'git commit && git push'
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 11;\n", "utf8");
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    const uncommittedBrief = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.equal(uncommittedBrief.rc, 0);
    assert.match(uncommittedBrief.stdout, /next: git commit && git push/);

    // After committing -> next becomes 'git push'
    gitIn(env.repo, ["commit", "-qam", "commit gated tree"]);
    const committedBrief = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.match(committedBrief.stdout, /next: git push/);

    // After mutating again -> stale -> next becomes 'jigu gate'
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 12;\n", "utf8");
    const staleBrief = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.match(staleBrief.stdout, /next: jigu gate/);

    // Legacy .wf/gates.json warning when .jigu/gates.json is absent
    const legacyEnv = makeRepoWithRemote(false);
    try {
      mkdirSync(join(legacyEnv.repo, ".wf"), { recursive: true });
      writeFileSync(join(legacyEnv.repo, ".wf", "gates.json"), '{"default_gates":[]}\n', "utf8");
      const legacyBrief = runJigu(legacyEnv.repo, legacyEnv.stateDir, ["status", "--brief"]);
      assert.equal(legacyBrief.rc, 0);
      assert.match(legacyBrief.stdout, /legacy \.wf\/gates\.json/);

      const doc = runJigu(legacyEnv.repo, legacyEnv.stateDir, ["doctor", "--json"]);
      const docJson = JSON.parse(doc.stdout) as { checks: Array<{ name: string; status: string }> };
      assert.equal(docJson.checks.find((c) => c.name === "node_version")?.status, "PASS");
      assert.equal(docJson.checks.find((c) => c.name === "state_db")?.status, "PASS");
      assert.equal(docJson.checks.find((c) => c.name === "legacy_wf_config")?.status, "WARN");
    } finally {
      legacyEnv.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test("G7: jigu setup auto-detects repo config, TODO template fails gate, and installed pre-push hook preserves stdin and exit code", () => {
  const env = makeRepoWithRemote(false);
  try {
    // Unknown repo -> TODO template + exit 1, and running gate on TODO template fails
    const unknown = runJigu(env.repo, env.stateDir, ["setup", "--json"]);
    assert.equal(unknown.rc, 1);
    assert.equal(existsSync(join(env.repo, ".jigu", "gates.json")), true);
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--approve-acceptance-change", "--json"]).rc, 1);

    // Add package.json + local hooksPath -> --force --install-hook -> exit 0
    writeFileSync(
      join(env.repo, "package.json"),
      JSON.stringify({ name: "sample", scripts: { check: 'node -e "process.exit(0)"' } }),
      "utf8",
    );
    mkdirSync(join(env.repo, ".githooks"), { recursive: true });
    writeFileSync(
      join(env.repo, ".githooks", "pre-push"),
      '#!/usr/bin/env bash\nread -r line || true\necho "GOT:$line"\nexit 7\n',
      "utf8",
    );
    gitIn(env.repo, ["config", "--local", "core.hooksPath", ".githooks"]);

    const detected = runJigu(env.repo, env.stateDir, ["setup", "--force", "--install-hook", "--json"]);
    assert.equal(detected.rc, 0, detected.stdout || detected.stderr);
    const dJson = JSON.parse(detected.stdout) as { ok: boolean; hook: { status: string } };
    assert.equal(dJson.ok, true);
    assert.equal(dJson.hook.status, "installed");

    const hookPath = join(env.repo, ".githooks", "pre-push");
    const hookText = readFileSync(hookPath, "utf8");
    assert.match(hookText, /jigu guard pre-push/);

    // Execute generated hook without jigu on PATH: must preserve stdin and existing hook exit code 7
    const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";
    if (process.platform !== "win32" || existsSync(bash)) {
      const execRes = spawnSync(bash, [hookPath, "origin"], {
        cwd: env.repo,
        input: "refs/heads/main aaa refs/heads/main bbb\n",
        env: { PATH: process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin" : "/usr/bin:/bin" },
        encoding: "utf8",
      });
      assert.equal(execRes.status, 7, execRes.stderr);
      assert.match(execRes.stdout, /GOT:refs\/heads\/main aaa refs\/heads\/main bbb/);
    }

    // Second run is idempotent
    const second = runJigu(env.repo, env.stateDir, ["setup", "--install-hook", "--json"]);
    assert.equal(second.rc, 0);
    assert.equal((JSON.parse(second.stdout) as { hook: { status: string } }).hook.status, "already_present");
  } finally {
    env.cleanup();
  }
});

test("G8: Windows jigu.cmd propagates non-zero exit codes outside parenthesized blocks", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only launcher test");
    return;
  }
  const tmp = mkdtempSync(join(tmpdir(), "jigu-cmd-"));
  try {
    const cmdSrc = resolve(import.meta.dirname, "../../dot_local/bin/jigu.cmd");
    const cmdDst = join(tmp, "jigu.cmd");
    copyFileSync(cmdSrc, cmdDst);
    writeFileSync(join(tmp, "jigu.mjs"), "const code = Number(process.argv[2] ?? '0'); process.exit(code);\n", "utf8");
    for (const expected of [0, 1, 2, 3, 4]) {
      const res = spawnSync("cmd.exe", ["/c", cmdDst, String(expected)], { encoding: "utf8" });
      assert.equal(res.status, expected, `jigu.cmd must propagate exit code ${expected}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("G9: openDb migrates legacy runs table without git_common_dir or cli_cmds_json", () => {
  const env = makeRepoWithRemote(true);
  try {
    const dbPath = join(env.stateDir, "jigu.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        stack_id TEXT,
        repo_root TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        status TEXT NOT NULL,
        spec_path TEXT,
        spec_hash TEXT NOT NULL,
        gate_def_hash TEXT NOT NULL,
        risk TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        owner_pid INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
  } finally {
    env.cleanup();
  }
});

test("G12: external repo config enforces gates and guard without touching the repository tree", () => {
  const env = makeRepoWithRemote(false);
  try {
    const cfgDir = join(env.root, "config");
    mkdirSync(join(cfgDir, "repos"), { recursive: true });
    // Local bare remote has no SSH/HTTPS owner, so external config matches repo directory slug "repo"
    writeFileSync(
      join(cfgDir, "repos", "repo.json"),
      JSON.stringify({
        default_gates: [{ name: "ext-unit", cmd: [process.execPath, "-e", "process.exit(0)"] }],
        path_addons: [{ name: "ext-ui", patterns: ["ui/**"], cmd: [process.execPath, "-e", "process.exit(0)"] }],
      }),
      "utf8",
    );

    const brief = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.equal(brief.rc, 0);
    assert.match(brief.stdout, /configured \(external, gates=ext-unit \+1 addons\)/);

    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "ui change"]);
    const newSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // Unverified push to main is blocked using external config
    const blocked = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blocked.rc, 1);

    // Gate runs both default + path_addon from external config without dirtying repo
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stdout || g.stderr);
    assert.deepEqual(
      (JSON.parse(g.stdout) as { results: Array<{ gate: string }> }).results.map((r) => r.gate),
      ["ext-unit", "ext-ui"],
    );
    assert.equal(existsSync(join(env.repo, ".jigu")), false);

    // Now push is allowed
    const allowed = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(allowed.rc, 0, allowed.stdout || allowed.stderr);

    // setup --external writes into JIGU_CONFIG_DIR/repos without creating .jigu inside repo
    const setupDir = join(env.root, "config-setup");
    writeFileSync(
      join(env.repo, "package.json"),
      JSON.stringify({ name: "oss", scripts: { check: 'node -e "process.exit(0)"' } }),
      "utf8",
    );
    const setupRes = runJigu(env.repo, env.stateDir, ["setup", "--external", "--json"], {
      extraEnv: { JIGU_CONFIG_DIR: setupDir },
    });
    assert.equal(setupRes.rc, 0, setupRes.stdout || setupRes.stderr);
    assert.equal(existsSync(join(setupDir, "repos", "repo.json")), true);
    assert.equal(existsSync(join(env.repo, ".jigu")), false);
  } finally {
    env.cleanup();
  }
});
