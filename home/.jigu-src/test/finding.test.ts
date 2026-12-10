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
  env: Record<string, string>,
  args: string[],
): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [JIGU_ENTRY, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return { rc: res.status ?? -1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

function initGitRepo(dir: string, remoteUrl?: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  git(["config", "commit.gpgsign", "false"]);
  if (remoteUrl) {
    git(["remote", "add", "origin", remoteUrl]);
  }
}

test("finding add, deduplication, list, and refactor severity", () => {
  const root = mkdtempSync(join(tmpdir(), "jigu-finding-"));
  try {
    const repo = join(root, "repo");
    const harnessDir = join(root, "harness");
    const scopeFile = join(root, "scope");
    writeFileSync(scopeFile, "personal\n", "utf8");
    initGitRepo(repo, "git@github.com:Maru32768/demo.git");

    const env = {
      DOTFILES_SCOPE_FILE: scopeFile,
      JIGU_HARNESS_DIR: harnessDir,
      JIGU_HOST: "windows",
    };

    const add1 = runJigu(repo, env, [
      "finding",
      "add",
      "--severity",
      "should",
      "--stage",
      "review:astra",
      "--file",
      "src/auth/guard.ts",
      "--class",
      "missing-auth-check",
      "--missed-by",
      "lint",
      "--summary",
      "Endpoint skipped tenant check",
      "--idea",
      "Add lint requiring tenant guard",
      "--run-id",
      "run-1",
      "--json",
    ]);
    assert.equal(add1.rc, 0, add1.stderr);
    const parsed1 = JSON.parse(add1.stdout) as {
      ok: boolean;
      duplicate: boolean;
      record: { id: string; top_dir: string; scope: string; repo: string };
    };
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.duplicate, false);
    assert.equal(parsed1.record.repo, "maru32768__demo");
    assert.equal(parsed1.record.top_dir, "src/auth");
    assert.equal(parsed1.record.scope, "personal");

    // Re-adding the exact same finding is idempotent.
    const addDup = runJigu(repo, env, [
      "finding",
      "add",
      "--severity",
      "should",
      "--stage",
      "review:astra",
      "--file",
      "src/auth/guard.ts",
      "--summary",
      "Endpoint skipped tenant check",
      "--run-id",
      "run-1",
      "--json",
    ]);
    assert.equal(addDup.rc, 0, addDup.stderr);
    assert.equal((JSON.parse(addDup.stdout) as { duplicate: boolean }).duplicate, true);

    // Optional human-adopted Could refactor candidate is recorded with severity=refactor.
    const addRefactor = runJigu(repo, env, [
      "finding",
      "add",
      "--severity",
      "refactor",
      "--stage",
      "review:fable",
      "--file",
      "src/auth/parser.ts",
      "--summary",
      "Extract duplicated header parser",
      "--run-id",
      "run-2",
      "--json",
    ]);
    assert.equal(addRefactor.rc, 0, addRefactor.stderr);

    const filePath = join(harnessDir, "findings", "maru32768__demo.windows.jsonl");
    assert.equal(existsSync(filePath), true);
    const lines = readFileSync(filePath, "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 2);

    const list = runJigu(repo, env, ["finding", "list", "--severity", "refactor", "--json"]);
    assert.equal(list.rc, 0, list.stderr);
    const listData = JSON.parse(list.stdout) as { totalMatched: number; findings: Array<{ severity: string }> };
    assert.equal(listData.totalMatched, 1);
    assert.equal(listData.findings[0]?.severity, "refactor");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("finding triage triggers on immediate post-landing, recurring class, and area+gap", () => {
  const root = mkdtempSync(join(tmpdir(), "jigu-triage-"));
  try {
    const repo = join(root, "repo");
    const harnessDir = join(root, "harness");
    const scopeFile = join(root, "scope");
    writeFileSync(scopeFile, "personal\n", "utf8");
    initGitRepo(repo, "git@github.com:Maru32768/demo.git");

    const env = { DOTFILES_SCOPE_FILE: scopeFile, JIGU_HARNESS_DIR: harnessDir, JIGU_HOST: "wsl" };

    // 2 occurrences of same class across 2 distinct runs.
    assert.equal(
      runJigu(repo, env, [
        "finding",
        "add",
        "--severity",
        "should",
        "--class",
        "raw-control-char",
        "--file",
        "src/core/a.ts",
        "--missed-by",
        "lint",
        "--summary",
        "Literal tab in path A",
        "--run-id",
        "run-a",
      ]).rc,
      0,
    );
    assert.equal(
      runJigu(repo, env, [
        "finding",
        "add",
        "--severity",
        "should",
        "--class",
        "raw-control-char",
        "--file",
        "src/core/b.ts",
        "--missed-by",
        "lint",
        "--summary",
        "Literal tab in path B",
        "--run-id",
        "run-b",
      ]).rc,
      0,
    );
    // Immediate post-landing Must trigger.
    assert.equal(
      runJigu(repo, env, [
        "finding",
        "add",
        "--severity",
        "must",
        "--origin",
        "post-landing",
        "--stage",
        "post-landing",
        "--summary",
        "Production crash on empty payload",
        "--run-id",
        "run-c",
      ]).rc,
      0,
    );

    const triage = runJigu(repo, env, ["finding", "triage", "--json"]);
    assert.equal(triage.rc, 0, triage.stderr);
    const data = JSON.parse(triage.stdout) as {
      triggered: boolean;
      triggers: Array<{ kind: string; key: string }>;
      knownClasses: string[];
    };
    assert.equal(data.triggered, true);
    assert.deepEqual(data.knownClasses, ["raw-control-char"]);
    assert.ok(data.triggers.some((t) => t.kind === "immediate"));
    assert.ok(data.triggers.some((t) => t.kind === "recurring-class" && t.key === "raw-control-char"));
    assert.ok(data.triggers.some((t) => t.kind === "area-gap" && t.key.includes("src/core::lint")));

    const checkRes = runJigu(repo, env, ["finding", "triage", "--check"]);
    assert.equal(checkRes.rc, 0, checkRes.stderr);
    assert.match(checkRes.stdout, /^TRIGGERED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("work scope refuses to store findings inside any git repository", () => {
  const root = mkdtempSync(join(tmpdir(), "jigu-work-"));
  try {
    const repo = join(root, "corp-app");
    const gitHarness = join(root, "git-harness");
    const cleanHarness = join(root, "local-harness-work");
    const scopeFile = join(root, "scope");
    writeFileSync(scopeFile, "work\n", "utf8");
    initGitRepo(repo, "git@corp.example.com:team/app.git");
    initGitRepo(gitHarness, "git@github.com:Maru32768/harness-ledger.git");

    // Must fail-closed when harness dir is a git repo on work=true.
    const blocked = runJigu(repo, { DOTFILES_SCOPE_FILE: scopeFile, JIGU_HARNESS_DIR: gitHarness, JIGU_HOST: "mac" }, [
      "finding",
      "add",
      "--severity",
      "must",
      "--summary",
      "Should never write into git repo",
    ]);
    assert.notEqual(blocked.rc, 0);
    assert.match(blocked.stderr, /Refusing to store work findings inside a git/);

    // Must ALSO fail-closed when target is a non-existent subdirectory inside a git repo.
    const nestedMissing = join(repo, "sub", "new-dir");
    const blockedNested = runJigu(
      repo,
      { DOTFILES_SCOPE_FILE: scopeFile, JIGU_HARNESS_DIR: nestedMissing, JIGU_HOST: "mac" },
      ["finding", "add", "--severity", "must", "--summary", "Should never create subdir inside git repo"],
    );
    assert.notEqual(blockedNested.rc, 0);
    assert.match(blockedNested.stderr, /Refusing to store work findings inside a git/);
    assert.equal(existsSync(nestedMissing), false);

    // Missing scope file must fail closed to scope=work.
    const missingScope = join(root, "does-not-exist-scope");
    const failClosed = runJigu(
      repo,
      { DOTFILES_SCOPE_FILE: missingScope, JIGU_HARNESS_DIR: cleanHarness, JIGU_HOST: "mac" },
      ["finding", "add", "--severity", "must", "--summary", "Missing scope falls back to work", "--json"],
    );
    assert.equal(failClosed.rc, 0, failClosed.stderr);
    assert.equal((JSON.parse(failClosed.stdout) as { record: { scope: string } }).record.scope, "work");

    // Must succeed when harness dir is a non-git local directory.
    const allowed = runJigu(
      repo,
      { DOTFILES_SCOPE_FILE: scopeFile, JIGU_HARNESS_DIR: cleanHarness, JIGU_HOST: "mac" },
      ["finding", "add", "--severity", "must", "--summary", "Stored safely locally", "--json"],
    );
    assert.equal(allowed.rc, 0, allowed.stderr);
    const parsed = JSON.parse(allowed.stdout) as { record: { scope: string; repo: string } };
    assert.equal(parsed.record.scope, "work");
    assert.equal(parsed.record.repo, "team__app");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repo filter matches exact repo slug, deduplicates concurrent duplicates on read, and applies window to recurring-class", () => {
  const root = mkdtempSync(join(tmpdir(), "jigu-edge-"));
  try {
    const repo = join(root, "repo");
    const harnessDir = join(root, "harness");
    const scopeFile = join(root, "scope");
    writeFileSync(scopeFile, "personal\n", "utf8");
    initGitRepo(repo, "git@github.com:Maru32768/demo.git");

    mkdirSync(join(harnessDir, "findings"), { recursive: true });
    const base = {
      v: 1,
      host: "windows",
      scope: "personal",
      stage: "review",
      severity: "should",
      origin: "start",
      outcome: "fixed",
      file: "src/a.ts",
      top_dir: "src",
      missed_by: "lint",
      idea: null,
      fix_commit: null,
      status: "open",
      promoted_ref: null,
    };
    const oldTs = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date().toISOString();
    writeFileSync(
      join(harnessDir, "findings", "app.windows.jsonl"),
      [
        JSON.stringify({
          ...base,
          id: "f_dup_11111111",
          ts: freshTs,
          repo: "app",
          run_id: "r1",
          defect_class: "old-cls",
          summary: "Fresh one",
        }),
        JSON.stringify({
          ...base,
          id: "f_dup_11111111",
          ts: freshTs,
          repo: "app",
          run_id: "r1",
          defect_class: "old-cls",
          summary: "Fresh one",
        }),
        JSON.stringify({
          ...base,
          id: "f_old_22222222",
          ts: oldTs,
          repo: "app",
          run_id: "r0",
          defect_class: "old-cls",
          summary: "Stale one",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(harnessDir, "findings", "app.mobile.windows.jsonl"),
      JSON.stringify({
        ...base,
        id: "f_sib_33333333",
        ts: freshTs,
        repo: "app.mobile",
        run_id: "r2",
        defect_class: "old-cls",
        summary: "Sibling repo",
      }) + "\n",
      "utf8",
    );

    const env = { DOTFILES_SCOPE_FILE: scopeFile, JIGU_HARNESS_DIR: harnessDir, JIGU_HOST: "windows" };
    const list = runJigu(repo, env, ["finding", "list", "--repo", "app", "--json"]);
    assert.equal(list.rc, 0, list.stderr);
    const listData = JSON.parse(list.stdout) as { totalMatched: number; findings: Array<{ id: string; repo: string }> };
    assert.equal(listData.totalMatched, 2);
    assert.ok(listData.findings.every((f) => f.repo === "app"));

    const triage = runJigu(repo, env, ["finding", "triage", "--repo", "app", "--days", "60", "--json"]);
    assert.equal(triage.rc, 0, triage.stderr);
    const triageData = JSON.parse(triage.stdout) as { triggered: boolean };
    assert.equal(triageData.triggered, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
