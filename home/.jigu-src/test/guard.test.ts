import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

test("G1: guard pre-push blocks unverified default-branch push, warns on feature branch, allows after gate, and rejects tree mismatch", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "unverified change"]);
    const newSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    const blocked = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blocked.rc, 1, blocked.stdout || blocked.stderr);
    const bJson = JSON.parse(blocked.stdout) as { decision: string; next: string };
    assert.equal(bJson.decision, "BLOCK");
    assert.equal(bJson.next, "jigu gate");

    // Feature branch push warns and allows (enables frequent checkpoint pushes)
    const warned = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/feat/x ${newSha} refs/heads/feat/x ${"0".repeat(40)}\n`,
    });
    assert.equal(warned.rc, 0, warned.stdout || warned.stderr);
    assert.equal((JSON.parse(warned.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision, "WARN");

    // Run gate -> default branch push now allowed
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    const allowed = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${newSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(allowed.rc, 0, allowed.stdout || allowed.stderr);
    assert.equal(
      (JSON.parse(allowed.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision,
      "ALLOW",
    );

    // Extra edit without re-gating -> blocked again
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 3;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "extra unverified commit"]);
    const sha2 = gitIn(env.repo, ["rev-parse", "HEAD"]);
    const blocked2 = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${sha2} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blocked2.rc, 1);
  } finally {
    env.cleanup();
  }
});

test("G2: guard enforces pr-create/pr-ready/pr-merge, allows pr-create-draft with WARN, and blocks --no-verify", () => {
  const env = makeRepoWithRemote(true);
  try {
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "change"]);

    for (const action of ["pr-create", "pr-ready", "pr-merge"]) {
      const r = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", action, "--json"]);
      assert.equal(r.rc, 1, `expected BLOCK for ${action}`);
    }
    const draft = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", "pr-create-draft", "--json"]);
    assert.equal(draft.rc, 0);
    assert.equal((JSON.parse(draft.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision, "WARN");

    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);

    // --no-verify is still blocked even after gate passes
    const nv = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--no-verify", "--json"]);
    assert.equal(nv.rc, 1);
    assert.equal((JSON.parse(nv.stdout) as { reason: string }).reason, "no_verify_disallowed");

    for (const action of ["pr-create", "pr-ready", "pr-merge"]) {
      const r = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", action, "--json"]);
      assert.equal(r.rc, 0, `expected ALLOW for ${action}: ${r.stdout}`);
    }
  } finally {
    env.cleanup();
  }
});

test("G3: unconfigured repo records UNGATED_PUSH and allows; jigu skip provides a one-time bypass with --peek-skip", () => {
  const uncfg = makeRepoWithRemote(false);
  try {
    writeFileSync(join(uncfg.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(uncfg.repo, ["commit", "-qam", "ungated"]);
    const r = runJigu(uncfg.repo, uncfg.stateDir, ["guard", "pre-push", "--json"]);
    assert.equal(r.rc, 0);
    assert.equal(
      (JSON.parse(r.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision,
      "UNGATED_PUSH",
    );
  } finally {
    uncfg.cleanup();
  }

  const env = makeRepoWithRemote(true);
  try {
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "emergency fix"]);
    assert.equal(runJigu(env.repo, env.stateDir, ["skip", "--reason", "hotfix", "--json"]).rc, 0);

    // --peek-skip allows without consuming the token
    const peek = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--peek-skip", "--json"]);
    assert.equal(peek.rc, 0);
    assert.equal((JSON.parse(peek.stdout) as { results: Array<{ decision: string }> }).results[0]?.decision, "SKIPPED");

    // Real push consumes it once
    const real = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--json"]);
    assert.equal(real.rc, 0);

    // Second attempt is blocked
    const second = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--json"]);
    assert.equal(second.rc, 1);
  } finally {
    env.cleanup();
  }
});

test("G4: guard catches missing path_addons when gate was run with a narrower --base than the push range", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "touch ui"]);
    const uiSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "touch src"]);
    const headSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // Run gate with --base uiSha so ui-check addon is skipped
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--base", uiSha, "--json"]).rc, 0);

    const blocked = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blocked.rc, 1);
    assert.match(blocked.stdout, /missing_path_addons_for_push_range:ui-check/);

    // Re-run gate with default merge-base -> ui-check runs and guard allows
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    const allowed = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(allowed.rc, 0, allowed.stdout);
  } finally {
    env.cleanup();
  }
});

test("G5: verification recorded in a linked worktree satisfies guard in the main worktree", () => {
  const env = makeRepoWithRemote(true);
  const wt = join(env.root, "wt-feature");
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    gitIn(env.repo, ["worktree", "add", "-b", "feat/wt", wt, "HEAD"]);
    writeFileSync(join(wt, "src", "app.js"), "export const x = 42;\n", "utf8");
    gitIn(wt, ["commit", "-qam", "from worktree"]);
    assert.equal(runJigu(wt, env.stateDir, ["gate", "--json"]).rc, 0);

    gitIn(env.repo, ["merge", "--ff-only", "feat/wt"]);
    const mergedSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    const allowed = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${mergedSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(allowed.rc, 0, allowed.stdout);
  } finally {
    env.cleanup();
  }
});

test("G6: status --brief and setup/doctor work cleanly", () => {
  const env = makeRepoWithRemote(false);
  try {
    writeFileSync(
      join(env.repo, "package.json"),
      JSON.stringify({ scripts: { check: "node -e 'process.exit(0)'" } }),
      "utf8",
    );
    const briefBefore = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.equal(briefBefore.rc, 0);
    assert.match(briefBefore.stdout, /not configured/);

    const setup = runJigu(env.repo, env.stateDir, ["setup", "--install-hook", "--json"]);
    assert.equal(setup.rc, 0, setup.stdout);
    const sJson = JSON.parse(setup.stdout) as { ok: boolean; config_path: string; hook: { status: string } };
    assert.equal(sJson.ok, true);
    assert.equal(existsSync(sJson.config_path), true);
    assert.equal(sJson.hook.status, "installed");
    const cfgRaw = readFileSync(sJson.config_path, "utf8");
    assert.ok(!cfgRaw.includes("protected_acceptance_tests"));

    const briefAfter = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.equal(briefAfter.rc, 0);
    assert.match(briefAfter.stdout, /configured.*unverified.*next: jigu gate/);

    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    const briefVerified = runJigu(env.repo, env.stateDir, ["status", "--brief"]);
    assert.equal(briefVerified.rc, 0);
    assert.match(briefVerified.stdout, /configured.*verified.*next: git commit && git push/);

    const doc = runJigu(env.repo, env.stateDir, ["doctor", "--json"]);
    const docJson = JSON.parse(doc.stdout) as { checks: Array<{ name: string; status: string }> };
    assert.ok(docJson.checks.some((c) => c.name === "repo_gates_config" && c.status === "PASS"));
    assert.ok(docJson.checks.some((c) => c.name === "latest_verification" && c.status === "PASS"));
  } finally {
    env.cleanup();
  }
});

test("G7: guard blocks --base HEAD bypass hiding integrity violations and rejects stale verification after external config edit", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    mkdirSync(join(env.repo, "tests"), { recursive: true });
    writeFileSync(join(env.repo, "tests", "cheat.test.ts"), "test.only('sneak', () => {});\n", "utf8");
    gitIn(env.repo, ["add", "-A"]);
    gitIn(env.repo, ["commit", "-qm", "sneak cheat"]);
    const cheatSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    // Running gate with --base HEAD hides the committed diff from gate, but guard must still block on push range
    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--base", "HEAD", "--json"]).rc, 0);
    const blocked = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${cheatSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blocked.rc, 1);
    assert.match(blocked.stdout, /unverified_integrity_violations_for_push_range/);
  } finally {
    env.cleanup();
  }

  // External config command edit invalidates both status and guard
  const ext = makeRepoWithRemote(false);
  try {
    const cfgDir = join(ext.stateDir, "..", "config", "repos");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "repo.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(0)"] }] }),
      "utf8",
    );
    const baseSha = gitIn(ext.repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(ext.repo, "src", "app.js"), "export const x = 9;\n", "utf8");
    gitIn(ext.repo, ["commit", "-qam", "ext change"]);
    const headSha = gitIn(ext.repo, ["rev-parse", "HEAD"]);

    assert.equal(runJigu(ext.repo, ext.stateDir, ["gate", "--json"]).rc, 0);
    assert.equal(
      (JSON.parse(runJigu(ext.repo, ext.stateDir, ["status", "--json"]).stdout) as { verified: boolean }).verified,
      true,
    );

    // Mutate command of the same gate name in external config
    writeFileSync(
      cfgPath,
      JSON.stringify({ default_gates: [{ name: "unit", cmd: [process.execPath, "-e", "process.exit(0); // v2"] }] }),
      "utf8",
    );
    assert.equal(
      (JSON.parse(runJigu(ext.repo, ext.stateDir, ["status", "--json"]).stdout) as { verified: boolean }).verified,
      false,
    );
    const blockedExt = runJigu(ext.repo, ext.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(blockedExt.rc, 1);
    assert.match(blockedExt.stdout, /gates_config_changed_since_verification/);
  } finally {
    ext.cleanup();
  }
});

test("G7b: guard accepts a verified tree whose committed gates.json ends with a newline", () => {
  const env = makeRepoWithRemote(true);
  try {
    const baseSha = gitIn(env.repo, ["rev-parse", "HEAD"]);
    const cfgPath = join(env.repo, ".jigu", "gates.json");
    writeFileSync(cfgPath, `${readFileSync(cfgPath, "utf8").trimEnd()}\n`, "utf8");
    writeFileSync(join(env.repo, "src", "app.js"), "export const x = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "change with newline-terminated config"]);
    const headSha = gitIn(env.repo, ["rev-parse", "HEAD"]);

    assert.equal(runJigu(env.repo, env.stateDir, ["gate", "--json"]).rc, 0);
    const pushed = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--stdin", "--json"], {
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(pushed.rc, 0, pushed.stdout);
  } finally {
    env.cleanup();
  }
});

test("G8: repo without refs/remotes/origin/HEAD still resolves origin/main for gate diffs and blocks deleted .jigu/gates.json on PR", () => {
  const env = makeRepoWithRemote(true);
  try {
    // Delete refs/remotes/origin/HEAD to simulate git init + git remote add + git push -u
    gitIn(env.repo, ["remote", "set-head", "origin", "-d"]);

    // 1. Committed change on main still triggers ui-check addon and diff_summary
    writeFileSync(join(env.repo, "ui", "view.js"), "export const ui = 2;\n", "utf8");
    gitIn(env.repo, ["commit", "-qam", "ui change"]);
    const g = runJigu(env.repo, env.stateDir, ["gate", "--json"]);
    assert.equal(g.rc, 0, g.stdout);
    const gJson = JSON.parse(g.stdout) as {
      diff_summary: { total_files: number };
      results: Array<{ gate: string }>;
    };
    assert.equal(gJson.diff_summary.total_files, 1);
    assert.ok(gJson.results.some((r) => r.gate === "ui-check"));

    // 2. Feature branch deleting .jigu/gates.json is blocked on pr-create (not UNGATED_PUSH)
    gitIn(env.repo, ["checkout", "-b", "feat/delete-cfg"]);
    rmSync(join(env.repo, ".jigu", "gates.json"));
    gitIn(env.repo, ["add", "-A"]);
    gitIn(env.repo, ["commit", "-qm", "delete gates config"]);
    const pr = runJigu(env.repo, env.stateDir, ["guard", "pre-push", "--action", "pr-create", "--json"]);
    assert.equal(pr.rc, 1, pr.stdout);
    assert.match(pr.stdout, /gates_config_deleted/);
  } finally {
    env.cleanup();
  }
});

test("G9: Windows jigu.cmd propagates non-zero exit codes", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only launcher test");
    return;
  }
  const cmdSrc = resolve(import.meta.dirname, "../../dot_local/bin/jigu.cmd");
  assert.equal(existsSync(cmdSrc), true);
  const raw = readFileSync(cmdSrc, "utf8");
  assert.match(raw, /exit \/b/);
});
